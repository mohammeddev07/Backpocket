-- Shared AI, step 3: how much AI each person and everyone together may use, a
-- pause when Cloudflare is down, and the schedule. Days are UTC.
--
-- Lock order: the person's ai_usage row, the budget lock, the ai_breaker row (only
-- to hand out a test call), one ai_budget row. ai_settle takes only an ai_budget row,
-- ai_refund only the ai_usage row and ai_breaker_note only the ai_breaker row, so none
-- of these can deadlock.

-- ---------------------------------------------------------------- tables
create table public.ai_usage (
  user_id      uuid primary key references auth.users (id) on delete cascade,
  -- The counts belong to this day; tokens carry over midnight.
  day          date not null,
  model_calls  integer not null default 0,
  searches     integer not null default 0,
  embeds       integer not null default 0,
  -- What was left of the burst at tokens_at.
  tokens       double precision not null,
  tokens_at    timestamptz not null
);

-- Neurons. The day's total is the sum of its shards. One shard may be negative
-- after ai_settle.
create table public.ai_budget (
  day           date not null,
  shard         smallint not null check (shard between 0 and 15),
  live          numeric not null default 0,
  batch         numeric not null default 0,
  -- The part of live charged by accounts under 24 hours old.
  new_accounts  numeric not null default 0,
  primary key (day, shard)
);

-- At most one row, and none until the first failure.
create table public.ai_breaker (
  id          boolean primary key default true check (id),
  failures    integer not null default 0,
  -- Null: calls go through. Otherwise nobody may call before this time.
  open_until  timestamptz,
  -- A test call is under way. If it never reports back, another may start at open_until.
  testing     boolean not null default false
);

alter table public.ai_usage enable row level security;
alter table public.ai_budget enable row level security;
alter table public.ai_breaker enable row level security;
revoke all on public.ai_usage, public.ai_budget, public.ai_breaker from public, anon, authenticated;
grant select, insert, update, delete on public.ai_usage, public.ai_budget, public.ai_breaker to service_role;

-- ---------------------------------------------------------------- limits
-- Call before every request to Cloudflare. p_neurons is the estimate for all
-- p_units. Only an embed may ask for more than one unit, and it may be granted
-- fewer: then reason and retry_at are about the rest, so go by granted. Reasons:
-- user_rate, user_daily, service_daily, not_agreed, and paused while Cloudflare is
-- down. Report every granted call with ai_breaker_note, and pass day and new_account
-- on to ai_settle.
-- p_limits is SHARED_AI.limits from _shared/config.ts. Keys, all optional:
-- modelPerDay, modelBurst, modelRefillSeconds, searchesPerDay, embedsPerDay,
-- newAccountModelPerDay, newAccountLiveShare, liveNeurons, batchNeurons,
-- batchLeftoverHourUtc.
create function public.ai_charge(
  p_user uuid,
  p_kind text,
  p_units integer,
  p_neurons numeric,
  p_pool text,
  p_retry boolean,
  p_limits jsonb,
  p_now timestamptz default null
)
returns jsonb
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_burst double precision := coalesce((p_limits->>'modelBurst')::double precision, 5);
  v_refill double precision := coalesce((p_limits->>'modelRefillSeconds')::double precision, 6);
  v_live_max numeric := coalesce((p_limits->>'liveNeurons')::numeric, 6000);
  v_batch_max numeric := coalesce((p_limits->>'batchNeurons')::numeric, 4000);
  v_counted boolean := not coalesce(p_retry, false);
  v_now timestamptz;
  v_day date;
  v_midnight timestamptz;
  -- From here on batch may use what live left over.
  v_leftover timestamptz;
  v_usage public.ai_usage;
  v_created timestamptz;
  v_new boolean;
  v_left integer;
  v_granted integer := p_units;
  v_neurons numeric := p_neurons;
  v_live numeric;
  v_batch numeric;
  v_new_accounts numeric;
  v_open_until timestamptz;
  v_reply jsonb := '{"granted": 0, "reason": null, "retry_at": null, "day": null, "new_account": null}';
begin
  -- "is not true" also catches nulls. NaN counts as larger than any number.
  if (p_kind in ('model', 'search', 'embed') and p_pool in ('live', 'batch')
      and p_units >= 1 and (p_units = 1 or p_kind = 'embed')
      and p_neurons >= 0 and p_neurons < 1e9) is not true then
    raise exception using errcode = '22023', message = 'Unknown kind or pool, or a number out of range.';
  end if;

  -- Lock the person's row before reading anything, so calls at once take turns.
  -- Someone who never agreed gets no row.
  insert into public.ai_usage (user_id, day, tokens, tokens_at)
  select a.user_id, '-infinity', v_burst, '-infinity'
  from public.user_ai a
  where a.user_id = p_user and a.ai_enabled
  on conflict (user_id) do nothing;
  select * into v_usage from public.ai_usage u where u.user_id = p_user for update;

  select a.account_created_at into v_created
  from public.user_ai a
  where a.user_id = p_user and a.ai_enabled;
  if not found or v_usage.user_id is null then
    return v_reply || '{"reason": "not_agreed"}';
  end if;

  -- Read the clock only now: waiting for the lock may have crossed midnight. A
  -- clock that steps back must not bring the old day back.
  v_now := greatest(coalesce(p_now, clock_timestamp()), v_usage.tokens_at);
  v_day := (v_now at time zone 'UTC')::date;
  v_midnight := (v_day + 1)::timestamp at time zone 'UTC';
  v_leftover := least(v_midnight, v_day::timestamp at time zone 'UTC' + make_interval(
    secs => 3600 * coalesce((p_limits->>'batchLeftoverHourUtc')::double precision, 20)));
  -- An unknown age counts as new.
  v_new := coalesce(v_created > v_now - interval '24 hours', true);
  v_reply := v_reply || jsonb_build_object('day', v_day, 'new_account', v_new);

  if v_usage.day < v_day then
    v_usage.day := v_day;
    v_usage.model_calls := 0;
    v_usage.searches := 0;
    v_usage.embeds := 0;
  end if;
  if isfinite(v_usage.tokens_at) then
    v_usage.tokens := least(v_burst,
      v_usage.tokens + extract(epoch from v_now - v_usage.tokens_at)::double precision / v_refill);
  end if;
  v_usage.tokens_at := v_now;

  if v_counted then
    v_left := case p_kind
      when 'model' then case when v_new
        then coalesce((p_limits->>'newAccountModelPerDay')::integer, 10)
        else coalesce((p_limits->>'modelPerDay')::integer, 30) end - v_usage.model_calls
      when 'search' then coalesce((p_limits->>'searchesPerDay')::integer, 200) - v_usage.searches
      else coalesce((p_limits->>'embedsPerDay')::integer, 500) - v_usage.embeds
    end;
    v_granted := least(p_units, v_left);
    if v_granted <= 0 then
      return v_reply || jsonb_build_object('reason', 'user_daily', 'retry_at', v_midnight);
    end if;
    v_neurons := p_neurons * v_granted / p_units;

    if p_kind = 'model' then
      -- The tiny allowance is for rounding, so a call at retry_at always passes.
      if v_usage.tokens < 1 - 1e-6 then
        return v_reply || jsonb_build_object('reason', 'user_rate',
          'retry_at', v_now + make_interval(secs => (1 - v_usage.tokens) * v_refill));
      end if;
      v_usage.tokens := greatest(0, v_usage.tokens - 1);
      v_usage.model_calls := v_usage.model_calls + 1;
    elsif p_kind = 'search' then
      v_usage.searches := v_usage.searches + 1;
    else
      v_usage.embeds := v_usage.embeds + v_granted;
    end if;
  end if;

  -- One charge at a time from here to commit, so the sum below misses nothing and
  -- calls at once can't pass the budget. Held for a few short statements, against
  -- a budget of a few thousand calls a day.
  perform pg_advisory_xact_lock(hashtextextended('public.ai_budget', 0));
  select coalesce(sum(b.live), 0), coalesce(sum(b.batch), 0), coalesce(sum(b.new_accounts), 0)
    into v_live, v_batch, v_new_accounts
  from public.ai_budget b
  where b.day = v_day;

  if v_live + v_batch + v_neurons > v_live_max + v_batch_max
     or (p_pool = 'live' and v_live + v_neurons > v_live_max)
     or (p_pool = 'live' and v_new and v_new_accounts + v_neurons
         > v_live_max * coalesce((p_limits->>'newAccountLiveShare')::numeric, 0.25))
     or (p_pool = 'batch' and v_batch + v_neurons > v_batch_max
         and v_now < v_leftover) then
    return v_reply || jsonb_build_object('reason', 'service_daily', 'retry_at',
      case when p_pool = 'batch' and v_now < v_leftover and v_live + v_batch < v_live_max + v_batch_max
        then v_leftover else v_midnight end);
  end if;

  -- Last, so a test call is only handed out together with a grant.
  select b.open_until into v_open_until from public.ai_breaker b;
  if v_open_until <= v_now then
    update public.ai_breaker b
    set testing = true, open_until = v_now + interval '5 minutes'
    where b.open_until <= v_now;
    if found then
      v_open_until := null;
    else
      -- A report came in between.
      select b.open_until into v_open_until from public.ai_breaker b;
    end if;
  end if;
  if v_open_until is not null then
    return v_reply || jsonb_build_object('reason', 'paused', 'retry_at', v_open_until);
  end if;

  -- Nothing was charged until here, so a refusal costs nothing.
  if v_counted then
    update public.ai_usage u
    set day = v_usage.day, model_calls = v_usage.model_calls, searches = v_usage.searches,
        embeds = v_usage.embeds, tokens = v_usage.tokens, tokens_at = v_usage.tokens_at
    where u.user_id = p_user;
  end if;
  insert into public.ai_budget as b (day, shard, live, batch, new_accounts)
  values (v_day, floor(random() * 16)::smallint,
          case when p_pool = 'live' then v_neurons else 0 end,
          case when p_pool = 'batch' then v_neurons else 0 end,
          case when p_pool = 'live' and v_new then v_neurons else 0 end)
  on conflict (day, shard) do update set
    live = b.live + excluded.live,
    batch = b.batch + excluded.batch,
    new_accounts = b.new_accounts + excluded.new_accounts;

  return v_reply || jsonb_build_object(
    'granted', v_granted,
    'reason', case when v_granted < p_units then 'user_daily' end,
    'retry_at', case when v_granted < p_units then v_midnight end);
end;
$$;

-- p_delta is what the call really cost minus what was charged; p_day and
-- p_new_account come from ai_charge's reply. Never refuses: the neurons are spent.
create function public.ai_settle(p_pool text, p_delta numeric, p_day date, p_new_account boolean)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  -- One NaN would make the day's sum NaN and stop all AI until midnight.
  if (p_pool in ('live', 'batch') and p_delta > -1e9 and p_delta < 1e9 and isfinite(p_day)) is not true then
    raise exception using errcode = '22023', message = 'Unknown pool, no day, or a number out of range.';
  end if;
  insert into public.ai_budget as b (day, shard, live, batch, new_accounts)
  values (p_day, floor(random() * 16)::smallint,
          case when p_pool = 'live' then p_delta else 0 end,
          case when p_pool = 'batch' then p_delta else 0 end,
          case when p_pool = 'live' and p_new_account then p_delta else 0 end)
  on conflict (day, shard) do update set
    live = b.live + excluded.live,
    batch = b.batch + excluded.batch,
    new_accounts = b.new_accounts + excluded.new_accounts;
end;
$$;

-- Gives a person back one model call or search that failed without being billed. p_day
-- comes from ai_charge's reply. The burst isn't given back, so trying again at once
-- stays limited during an outage.
create function public.ai_refund(p_user uuid, p_kind text, p_day date)
returns void
language sql
security invoker
set search_path = ''
as $$
  update public.ai_usage u
  set model_calls = greatest(0, u.model_calls - case when p_kind = 'model' then 1 else 0 end),
      searches = greatest(0, u.searches - case when p_kind = 'search' then 1 else 0 end)
  where u.user_id = p_user and u.day = p_day;
$$;

-- ---------------------------------------------------------------- breaker
-- Whether Cloudflare answered a call. Five failures in a row pause all calls for 5
-- minutes, then ai_charge lets one test call through.
create function public.ai_breaker_note(p_ok boolean)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if p_ok then
    -- During a pause only the test call counts: a success now is from a call that
    -- started before it.
    update public.ai_breaker b
    set failures = 0, open_until = null, testing = false
    where b.testing or (b.open_until is null and b.failures > 0);
    return;
  end if;
  insert into public.ai_breaker as b (failures) values (1)
  on conflict (id) do update set
    failures = b.failures + 1,
    open_until = case
      -- Calls that started before the pause don't make it longer.
      when b.open_until is not null and not b.testing then b.open_until
      when b.testing or b.failures + 1 >= 5 then clock_timestamp() + interval '5 minutes'
    end,
    testing = false;
end;
$$;

-- ---------------------------------------------------------------- owner's view
create function public.ai_status()
returns jsonb
language sql
stable
security invoker
set search_path = ''
as $$
  select jsonb_build_object(
    'waiting', j.waiting,
    'oldest_waiting', j.oldest,
    'failed', j.failed,
    'last_error', j.last_error,
    'neurons_today', (
      select coalesce(sum(b.live + b.batch), 0) from public.ai_budget b
      where b.day = (now() at time zone 'UTC')::date),
    'breaker', jsonb_build_object(
      'failures', coalesce((select b.failures from public.ai_breaker b), 0),
      'open_until', (select b.open_until from public.ai_breaker b)))
  from (
    select count(*) filter (where a.failed_at is null) as waiting,
           min(a.created_at) filter (where a.failed_at is null) as oldest,
           count(*) filter (where a.failed_at is not null) as failed,
           -- The most common one, such as chat_not_configured.
           mode() within group (order by a.last_error) filter (where a.failed_at is null) as last_error
    from public.ai_jobs a
  ) j;
$$;

-- ---------------------------------------------------------------- schedule
-- Run every minute by pg_cron. Wakes the jobs function only when there is work.
create function public.bp_run_jobs(p_now timestamptz default null)
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_now timestamptz := coalesce(p_now, now());
  v_url text;
  v_token text;
begin
  if extract(minute from v_now at time zone 'UTC') = 0 then
    delete from public.ai_budget b where b.day < (v_now at time zone 'UTC')::date - 30;
    -- Locked in id order like everywhere else, and never waiting for a worker.
    with old as materialized (
      select j.id from public.ai_jobs j
      where j.failed_at < v_now - interval '30 days'
      order by j.id
      for update skip locked
    )
    delete from public.ai_jobs j using old where j.id = old.id;
    -- pg_cron logs every run and never cleans up. Its table isn't ours, so a problem
    -- there must not stop the jobs.
    if to_regclass('cron.job_run_details') is not null then
      begin
        delete from cron.job_run_details d where coalesce(d.end_time, d.start_time) < v_now - interval '7 days';
      exception when others then
        raise warning 'cleaning the schedule log failed: %', sqlerrm;
      end;
    end if;
  end if;

  -- 30 seconds, because the app usually runs its own new jobs right away.
  if not exists (
    select 1 from public.ai_jobs j
    where j.failed_at is null
      and j.run_after <= v_now
      and (j.leased_until is null or j.leased_until <= v_now)
      and j.created_at <= v_now - interval '30 seconds'
  ) then
    return;
  end if;

  -- Test databases have neither extension. plpgsql looks names up only when a
  -- statement runs, so the ones below are never reached there.
  if to_regclass('vault.decrypted_secrets') is null
     or to_regprocedure('net.http_post(text,jsonb,jsonb,jsonb,integer)') is null then
    return;
  end if;
  select max(s.decrypted_secret) filter (where s.name = 'project_url'),
         max(s.decrypted_secret) filter (where s.name = 'jobs_token')
    into v_url, v_token
  from vault.decrypted_secrets s
  where s.name in ('project_url', 'jobs_token');
  if coalesce(v_url, '') = '' or coalesce(v_token, '') = '' then
    return;
  end if;

  perform net.http_post(
    url := rtrim(v_url, '/') || '/functions/v1/jobs',
    body := '{}'::jsonb,
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-jobs-token', v_token),
    -- The function answers at once, but the default 2 seconds can miss a cold start.
    timeout_milliseconds := 5000);
end;
$$;

revoke all on function
  public.ai_charge(uuid, text, integer, numeric, text, boolean, jsonb, timestamptz),
  public.ai_settle(text, numeric, date, boolean),
  public.ai_refund(uuid, text, date),
  public.ai_breaker_note(boolean),
  public.ai_status(),
  public.bp_run_jobs(timestamptz)
from public, anon, authenticated;
grant execute on function
  public.ai_charge(uuid, text, integer, numeric, text, boolean, jsonb, timestamptz),
  public.ai_settle(text, numeric, date, boolean),
  public.ai_refund(uuid, text, date),
  public.ai_breaker_note(boolean),
  public.ai_status(),
  public.bp_run_jobs(timestamptz)
to service_role;

-- Last in the file, and safe to run again: a test runs this block on its own.
do $schedule$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_net') then
    create extension if not exists pg_net with schema extensions;
  end if;
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron with schema pg_catalog;
  end if;
  if to_regclass('cron.job') is null then
    return;
  end if;
  -- cron.unschedule fails for a name that doesn't exist.
  perform cron.unschedule(j.jobname) from cron.job j where j.jobname = 'backpocket-ai-jobs';
  perform cron.schedule('backpocket-ai-jobs', '* * * * *', 'select public.bp_run_jobs();');
end;
$schedule$;
