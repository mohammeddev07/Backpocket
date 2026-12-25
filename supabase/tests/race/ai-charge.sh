#!/usr/bin/env bash
# Races the AI limits with real parallel connections, which PGlite can't do.
# Not part of npm test. Run by hand after changing the limits migration:
#
#   bash supabase/tests/race/ai-charge.sh
#
# Needs Postgres 16 binaries (PG_BIN overrides where they are). Makes its own
# throwaway cluster on a socket only, and removes it afterwards.
set -euo pipefail
export LC_ALL=C
bin=${PG_BIN:-$(pg_config --bindir)}
migrations=$(cd "$(dirname "$0")/../../migrations" && pwd)
dir=$(mktemp -d /tmp/bp-race.XXXXXX)
cleanup() {
  "$bin/pg_ctl" -D "$dir/data" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$dir"
}
trap cleanup EXIT
"$bin/initdb" -D "$dir/data" -U postgres -A trust >/dev/null
"$bin/pg_ctl" -D "$dir/data" -l "$dir/log" -w start \
  -o "-p 55433 -k $dir -c listen_addresses='' -c max_connections=150" >/dev/null
sql() { "$bin/psql" -h "$dir" -p 55433 -U postgres -v ON_ERROR_STOP=1 -qAt "$@"; }

# Only what the limits migration uses, so pgvector isn't needed.
sql <<'SQL'
create role anon; create role authenticated; create role service_role bypassrls;
create schema auth; create schema extensions;
create table auth.users (id uuid primary key);
create table public.user_ai (user_id uuid primary key references auth.users, ai_enabled boolean, account_created_at timestamptz);
create table public.ai_jobs (id bigint primary key, failed_at timestamptz, run_after timestamptz default now(),
  leased_until timestamptz, last_error text, created_at timestamptz default now());
SQL
sql -f "$migrations/20261225000003_ai_limits.sql"
sql <<'SQL'
grant select on public.user_ai to service_role;
insert into auth.users select ('00000000-0000-4000-8000-' || lpad(i::text, 12, '0'))::uuid from generate_series(1, 60) i;
insert into public.user_ai select id, true, '2020-01-01' from auth.users;
SQL

# race <callers> <sql>: everyone waits at a gate, then goes at once. {i} is the
# caller's number. Prints each answer with how often it came.
race() {
  local gate pids='' i
  : >"$dir/out"
  sql -c 'select pg_advisory_lock(1); select pg_sleep(2)' >/dev/null & gate=$!
  sleep 0.5
  for ((i = 1; i <= $1; i++)); do
    # Piped in, so that each statement is its own transaction.
    echo "set role service_role; select pg_advisory_lock_shared(1); ${2//\{i\}/$(printf %012d "$i")}" | sql >>"$dir/out" & pids="$pids $!"
  done
  wait "$gate"
  for i in $pids; do wait "$i"; done
  grep . "$dir/out" | sort | uniq -c | awk '{ printf "%s%s x %s", sep, $1, $2; sep = ", " }'
}
expect() {
  if [ "$2" != "$3" ]; then echo "FAIL $1: got '$2', expected '$3'"; tail -20 "$dir/log"; exit 1; fi
  echo "ok   $1: $2"
}
charge() { # <user> <neurons> <limits>
  echo "select concat_ws('|', r->>'granted', r->>'reason') from public.ai_charge('00000000-0000-4000-8000-$1', 'model', 1, $2, 'live', false, $3, '2026-03-10T10:00Z') r;"
}
reset='truncate public.ai_usage, public.ai_budget, public.ai_breaker'
total='select round(sum(live)) from public.ai_budget'

expect 'one person, 50 calls' "$(race 50 "$(charge 000000000001 1 "'{\"modelBurst\":100}'")")" '20 x 0|user_daily, 30 x 1'
expect 'charged' "$(sql -c "$total")" 30

sql -c "$reset"
expect '60 people, budget for 6' "$(race 60 "$(charge '{i}' 1000 null)")" '54 x 0|service_daily, 6 x 1'
expect 'charged' "$(sql -c "$total")" 6000

sql -c "$reset; insert into public.ai_breaker values (true, 5, '2026-03-10T09:59Z')"
expect 'pause over, 60 people' "$(race 60 "$(charge '{i}' 1 null)")" '59 x 0|paused, 1 x 1'
expect 'charged' "$(sql -c "$total")" 1

# Every function at once. Errors matter here, and a deadlock is one. The pause always
# lies in the past, so calls are granted and every lock gets used.
sql -c "$reset; insert into public.ai_breaker values (true, 5, '2026-03-10T09:59Z')"
race 60 "do \$\$ begin
  for n in 1..20 loop
    perform public.ai_charge(('00000000-0000-4000-8000-' || lpad((1 + n % 3)::text, 12, '0'))::uuid, 'search', 1, 1, 'live', false, '{\"searchesPerDay\":100000}');
    commit;
    perform public.ai_refund(('00000000-0000-4000-8000-' || lpad((1 + n % 3)::text, 12, '0'))::uuid, 'search', (now() at time zone 'utc')::date);
    commit;
    perform public.ai_breaker_note(random() < 0.5);
    commit;
    update public.ai_breaker set open_until = '2026-03-10T09:59Z' where open_until is not null;
    commit;
    perform public.ai_settle('live', 0.5, '2026-03-10', false);
    commit;
  end loop;
end \$\$;" >/dev/null || true
expect 'errors with everything at once' "$(grep -c 'ERROR' "$dir/log" || true)" 0
granted=$(sql -c "$total where day <> '2026-03-10'")
expect "at least 300 of 1200 calls granted (${granted:-0})" "$((${granted:-0} >= 300))" 1
expect 'corrections kept' "$(sql -c "$total where day = '2026-03-10'")" 600

# The hourly cleanup passes by a failed job that someone holds.
sql -c "insert into public.ai_jobs (id, failed_at) values (1, '2026-01-01'), (2, '2026-01-01')"
sql -c 'begin; select 1 from public.ai_jobs where id = 1 for update; select pg_sleep(2); commit' >/dev/null & holder=$!
sleep 0.5
sql -c "set lock_timeout = '500ms'; select public.bp_run_jobs('2026-03-10T10:00Z')" >/dev/null
expect 'jobs left after the cleanup' "$(sql -c 'select string_agg(id::text, $$,$$) from public.ai_jobs')" 1
wait "$holder"
