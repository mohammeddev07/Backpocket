#!/usr/bin/env bash
# Looks for deadlocks between saves, AI switches and workers, which PGlite can't show:
# it has one connection. Not part of npm test. Needs Postgres 16 or newer:
#   PG_BIN=/opt/homebrew/opt/postgresql@16/bin supabase/tests/race/ai-jobs.sh [seconds]
# Runs in its own temporary cluster, without TCP, and removes it. Vectors are stubbed.
set -euo pipefail
export LC_ALL=${LC_ALL:-en_US.UTF-8}
bin=${PG_BIN:-$(pg_config --bindir)}
supabase=$(cd "$(dirname "$0")/../.." && pwd)
dir=$(mktemp -d /tmp/bp-race.XXXXXX)
trap '"$bin/pg_ctl" -D "$dir/data" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$dir"' EXIT
export PGHOST=$dir PGPORT=5432 PGUSER=postgres PGDATABASE=postgres
"$bin/initdb" -D "$dir/data" -A trust -U postgres >/dev/null
"$bin/pg_ctl" -D "$dir/data" -o "-k $dir -c listen_addresses=''" -l "$dir/log" -w start >/dev/null
cd "$dir"

{
  sed -n '/^const SUPABASE = `/,/^`;/p' "$supabase/tests/db.ts" | sed '1d;$d'
  echo "create domain extensions.vector as real[];
    create function extensions.dist(real[], real[]) returns float8 language sql immutable as 'select 0::float8';
    create operator extensions.<=> (leftarg = real[], rightarg = real[], function = extensions.dist);
    create aggregate extensions.avg(real[]) (sfunc = array_cat, stype = real[]);"
  cat "$supabase"/migrations/*.sql | sed -E '/^create extension/d; /^create index links_embedding_hnsw/d
    s/extensions\.(halfvec|vector)(\(768\))?/real[]/g'
  echo "insert into auth.users (id) select ('00000000-0000-4000-8000-00000000000' || i)::uuid from generate_series(1, 3) i;
    insert into public.folders (id, user_id, name) select md5(id::text)::uuid, id, 'F' from auth.users;
    insert into public.links (id, user_id, folder_id, url, normalized_url, updated_at)
      select md5(u.id::text || i)::uuid, u.id, u.id, 'u', 'u', '2020-01-01' from auth.users u, generate_series(1, 60) i;
    insert into public.user_ai (user_id) select id from auth.users;"
} | "$bin/psql" -q -v ON_ERROR_STOP=1 >/dev/null 2>setup.err || { cat setup.err; exit 1; }

user="('00000000-0000-4000-8000-00000000000' || :u)::uuid"
worker="('10000000-0000-4000-8000-00000000000' || :w)::uuid"
# Now and then an old row without the sorting result. A device's upload sets the id too, which takes the strongest row lock. In id order, or
# two uploads for one person could deadlock on links alone.
cat > save.sql <<SQL
\set u random(1, 3)
\set k random(0, 3)
insert into public.links (id, user_id, folder_id, url, normalized_url, title, opened_at, updated_at, deleted_at, ai_meta)
select id, user_id, user_id, url, url, case when :k < 2 then random()::text else title end, now(),
  clock_timestamp() + interval '1 s', case when :k = 3 then now() end,
  case when :k in (1, 2) then jsonb_build_object('a', random()) when random() < 0.7 then ai_meta end
from (select * from public.links where user_id = $user order by random() limit 8) r order by id
on conflict (id) do update set id = excluded.id, folder_id = excluded.folder_id, title = excluded.title,
  opened_at = excluded.opened_at, updated_at = excluded.updated_at, deleted_at = excluded.deleted_at,
  ai_meta = excluded.ai_meta;
SQL
cat > switch.sql <<SQL
\set u random(1, 3)
update public.user_ai set ai_enabled = not ai_enabled where user_id = $user;
SQL
cat > worker.sql <<SQL
\set w random(1, 9)
\set d random(0, 2)
select coalesce(array_agg(id order by random()), '{}')::text as ids from public.claim_ai_jobs($worker, 20) \gset
\if :d
select public.finish_ai_jobs($worker, ':ids'::bigint[]);
\else
select public.delay_ai_jobs($worker, ':ids'::bigint[], now(), true, 'x');
\endif
SQL
cat > sort.sql <<SQL
\set u random(1, 3)
select public.queue_sort($user, array(select id from public.links where user_id = $user order by random() limit 5));
select public.apply_sort(l.user_id, l.id, l.updated_at, md5(l.user_id::text)::uuid, 't', null, jsonb_build_object('a', random()))
from (select * from public.links where deleted_at is null order by random() limit 1) l;
select public.delay_user_embeds($user, now());
SQL
cat > embed.sql <<SQL
insert into public.link_embeddings (user_id, link_id, embedding, hash)
select user_id, id, '{1}', 'h' from public.links order by random() limit 1
on conflict (user_id, link_id) do update set embedding = excluded.embedding;
SQL
cat > crash.sql <<SQL
update public.ai_jobs set leased_until = now() where id = (
  select id from public.ai_jobs where leased_until > now() limit 1 for update skip locked);
SQL

: > log
"$bin/pgbench" -n -c 24 -j 4 -T "${1:-30}" --failures-detailed \
  -f save.sql@5 -f switch.sql@2 -f worker.sql@4 -f sort.sql@2 -f embed.sql@2 -f crash.sql@1 > out 2>err || true
grep -E '^(number of transactions actually|SQL script)|number of failed' out || cat err
echo "deadlocks: $(grep -c 'ERROR:  deadlock' log || true), queue warnings: $(grep -c 'WARNING:  queueing' log || true)"
grep -A4 'ERROR:  deadlock' log | cut -c1-160 || true
other=$(grep 'ERROR:' log | grep -vc 'deadlock detected' || true)
[ "$other" = 0 ] || { echo "other errors: $other"; grep -m5 'ERROR:' log; }
# A deadlock may end a worker's call or a switch, which are retried, but never a save.
if grep -A8 'ERROR:  deadlock' log | grep -q 'STATEMENT:  insert into public.links'; then
  echo 'FAILED: a save was ended'; exit 1
fi
[ "$other" = 0 ]
