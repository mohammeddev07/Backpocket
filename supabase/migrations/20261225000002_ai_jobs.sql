-- Shared AI, step 2: the queue of AI work, one row per link and kind. Triggers
-- fill it in the same transaction as the save, and the server's workers empty it.
--
-- Locks, always taken in this order: user_ai, links, sync_state, ai_jobs,
-- link_embeddings. (Switching AI on takes links last, but never waits for one.)
-- Within ai_jobs, rows are locked in id order. A person's sync_state row is held
-- by every save until it commits, so it also puts saves and AI switches in turn.

-- ---------------------------------------------------------------- queue
create table public.ai_jobs (
  id            bigint generated always as identity primary key,
  -- A sort job embeds the link as well.
  kind          text not null check (kind in ('sort', 'embed')),
  user_id       uuid not null references auth.users (id) on delete cascade,
  link_id       uuid not null references public.links (id) on delete cascade,
  -- 0 new save, 1 changed text, 2 existing library.
  priority      smallint not null check (priority between 0 and 2),
  -- The person asked for it, so it runs even for a link that was sorted before.
  forced        boolean not null default false,
  created_at    timestamptz not null default now(),
  run_after     timestamptz not null default now(),
  attempts      integer not null default 0,
  -- Answers the model has given for the link's current text.
  model_calls   integer not null default 0,
  leased_until  timestamptz,
  worker        uuid,
  failed_at     timestamptz,
  last_error    text,
  -- Link first, so it also serves the cascade from links.
  unique (link_id, kind)
);
create index ai_jobs_due on public.ai_jobs (priority, run_after, id) where failed_at is null;
create index ai_jobs_leased on public.ai_jobs (leased_until) where leased_until is not null;
create index ai_jobs_user on public.ai_jobs (user_id, priority, run_after, id);

alter table public.ai_jobs enable row level security;
revoke all on public.ai_jobs from public, anon, authenticated;
revoke all on sequence public.ai_jobs_id_seq from public, anon, authenticated;
grant select, insert, update, delete on public.ai_jobs to service_role;

-- ---------------------------------------------------------------- adding jobs
-- One job per entry, only for people with AI on. A link that is already queued
-- starts afresh: whoever holds the old lease can no longer finish the job, so an
-- edit made while it ran is never lost. created_at stays, because it tells
-- workers whether the link was sorted after it was queued.
create function public.bp_queue_jobs(p_links uuid[], p_kinds text[], p_priorities integer[], p_forced boolean)
returns void
language sql
security invoker
set search_path = ''
as $$
  insert into public.ai_jobs as j (kind, user_id, link_id, priority, forced)
  select q.kind, l.user_id, l.id, q.priority, p_forced
  from unnest(p_links, p_kinds, p_priorities) as q (link_id, kind, priority)
  join public.links l on l.id = q.link_id
  join public.user_ai a on a.user_id = l.user_id and a.ai_enabled
  on conflict (link_id, kind) do update set
    priority = least(j.priority, excluded.priority),
    forced = j.forced or excluded.forced,
    run_after = excluded.run_after,
    attempts = 0,
    model_calls = 0,
    leased_until = null,
    worker = null,
    failed_at = null,
    last_error = null;
$$;

-- Links that are new, or back after a delete. Many at once is an import, which
-- waits behind new saves like the rest of a library. So does what one person
-- saves while 50 of their new saves are still waiting.
create function public.bp_queue_arrived(p_links uuid[])
returns void
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_links uuid[];
  v_kinds text[];
  v_priorities integer[];
begin
  select array_agg(t.id), array_agg(t.kind), array_agg(t.priority)
    into v_links, v_kinds, v_priorities
  from (
    select l.id,
           -- The Inbox's id is its owner's user id.
           case when recent.yes and l.ai_meta is null
                  and (l.folder_id = l.user_id or coalesce(btrim(l.title), '') = '')
             then 'sort' else 'embed' end as kind,
           case when recent.yes and cardinality(p_links) <= 20 and (
                  select count(*) from (
                    select 1 from public.ai_jobs j where j.user_id = l.user_id and j.priority = 0 and j.failed_at is null limit 50
                  ) waiting
                ) < 50
             then 0 else 2 end as priority
    from public.links l
    join public.user_ai a on a.user_id = l.user_id and a.ai_enabled
    cross join lateral (select l.created_at > now() - interval '7 days' as yes) recent
    where l.id = any (p_links)
  ) t;
  perform public.bp_queue_jobs(v_links, v_kinds, v_priorities, false);
end;
$$;

-- ---------------------------------------------------------------- triggers on links
-- AI work is a bonus, so it must never fail or hold up the save itself: any error
-- becomes a warning, and a lock is waited for only briefly. The limit is under
-- deadlock_timeout (1 s), so this side gives way before Postgres ends anyone's
-- transaction.
create function public.bp_queue_inserted()
returns trigger
language plpgsql
security definer
set search_path = ''
set lock_timeout = '500ms'
as $$
begin
  perform public.bp_queue_arrived(array(select n.id from new_rows n where n.deleted_at is null));
  return null;
exception when others then
  raise warning 'queueing AI work failed: %', sqlerrm;
  return null;
end;
$$;

create function public.bp_queue_updated()
returns trigger
language plpgsql
security definer
set search_path = ''
set lock_timeout = '500ms'
as $$
declare
  v_deleted uuid[];
  v_restored uuid[];
  v_edited uuid[];
  v_sorted uuid[];
  v_lost uuid[];
  v_resort uuid[];
  v_missed uuid[];
  v_jobs bigint[];
begin
  select array_agg(t.id) filter (where t.deleted),
         array_agg(t.id) filter (where t.restored),
         array_agg(t.id) filter (where t.edited),
         array_agg(t.id) filter (where t.sorted),
         array_agg(t.id) filter (where t.lost)
    into v_deleted, v_restored, v_edited, v_sorted, v_lost
  from (
    select n.id,
           n.deleted_at is not null as deleted,
           n.deleted_at is null and o.deleted_at is not null as restored,
           n.deleted_at is null and o.deleted_at is null
             and (n.title, n.note, n.shared_text, n.tags, n.url)
               is distinct from (o.title, o.note, o.shared_text, o.tags, o.url) as edited,
           n.ai_meta is not null and n.ai_meta is distinct from o.ai_meta as sorted,
           -- A device that hadn't seen the result yet pushed its whole old row over it,
           -- so the link is back in the Inbox (whose id is its owner's user id). Not
           -- after an Undo: that must hold even if its mark is wiped like this.
           n.ai_meta is null and o.ai_meta is not null and o.ai_meta->>'outcome' is distinct from 'undone'
             and n.folder_id = n.user_id
             and n.deleted_at is null and o.deleted_at is null as lost
    from new_rows n
    join old_rows o on o.id = n.id
  ) t;

  -- Usually none. Switching AI on skips links that a save holds at that moment, and
  -- a lock wait above 500 ms loses a job. Links without an embedding get one here.
  select array_agg(n.id) into v_missed
  from new_rows n
  join public.user_ai a on a.user_id = n.user_id and a.ai_enabled
  where n.deleted_at is null
    and not n.id = any (coalesce(v_restored || v_edited || v_lost, '{}'))
    and not exists (
      select 1 from public.link_embeddings e
      where e.user_id = n.user_id and e.link_id = n.id and e.embedding is not null
    )
    and not exists (select 1 from public.ai_jobs j where j.link_id = n.id);
  if v_missed is not null then
    perform public.bp_queue_jobs(
      v_missed,
      array_fill('embed'::text, array[cardinality(v_missed)]),
      array_fill(2, array[cardinality(v_missed)]),
      false);
  end if;
  if v_deleted is null and v_restored is null and v_edited is null and v_sorted is null and v_lost is null then
    return null;
  end if;

  v_jobs := array(
    select j.id from public.ai_jobs j
    where j.link_id = any (v_deleted || v_restored || v_edited || v_lost)
       or (j.link_id = any (v_sorted) and j.kind = 'sort' and j.forced)
    order by j.id
    for update
  );

  -- The link got a result, or an Undo, since the person asked: the waiting job must
  -- not sort it over that. Asking again sets forced again.
  if v_sorted is not null then
    update public.ai_jobs j set forced = false
    where j.id = any (v_jobs) and j.link_id = any (v_sorted) and j.kind = 'sort' and j.forced;
  end if;

  if v_deleted is not null then
    -- Only rows locked above: waiting for a newer one here would break the order.
    delete from public.ai_jobs j where j.id = any (v_jobs) and j.link_id = any (v_deleted);
    delete from public.link_embeddings e where e.link_id = any (v_deleted);
  end if;
  if v_restored is not null then
    perform public.bp_queue_arrived(v_restored);
  end if;
  if v_lost is not null then
    perform public.bp_queue_jobs(
      v_lost,
      array_fill('sort'::text, array[cardinality(v_lost)]),
      array_fill(1, array[cardinality(v_lost)]),
      false);
  end if;
  if v_edited is not null then
    -- A link waiting to be sorted gets its new text embedded by that job. Not
    -- when the same write brings a sorting result: then only the text is new, and
    -- restarting the job would sort the link twice.
    v_resort := array(
      select j.link_id from public.ai_jobs j
      where j.kind = 'sort' and j.link_id = any (v_edited)
        and not j.link_id = any (coalesce(v_sorted, '{}'))
    );
    perform public.bp_queue_jobs(
      v_edited,
      array(select case when e.id = any (v_resort) then 'sort' else 'embed' end
            from unnest(v_edited) with ordinality as e (id, n) order by e.n),
      -- Many at once waits like an import does.
      array_fill(case when cardinality(v_edited) > 20 then 2 else 1 end, array[cardinality(v_edited)]),
      false);
    -- With AI off nothing is queued, so forget the old text's embedding: switching
    -- AI on queues links without one.
    update public.link_embeddings e
    set embedding = null, hash = null
    from new_rows n
    where n.id = any (v_edited) and e.user_id = n.user_id and e.link_id = n.id
      and e.embedding is not null
      and not exists (select 1 from public.user_ai a where a.user_id = n.user_id and a.ai_enabled);
  end if;
  return null;
exception when others then
  raise warning 'queueing AI work failed: %', sqlerrm;
  return null;
end;
$$;

revoke all on function public.bp_queue_jobs(uuid[], text[], integer[], boolean) from public, anon, authenticated;
revoke all on function public.bp_queue_arrived(uuid[]) from public, anon, authenticated;
revoke all on function public.bp_queue_inserted() from public, anon, authenticated;
revoke all on function public.bp_queue_updated() from public, anon, authenticated;
grant execute on function public.bp_queue_jobs(uuid[], text[], integer[], boolean) to service_role;

-- Triggers fire in name order. These must come after links_touch_*, which lock the
-- person's sync_state row and refuse saves over the account's limits.
create trigger links_zz_queue_insert after insert on public.links
  referencing new table as new_rows
  for each statement execute function public.bp_queue_inserted();
create trigger links_zz_queue_update after update on public.links
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.bp_queue_updated();

-- ---------------------------------------------------------------- switching AI on or off
-- Errors do surface here: a silent failure would leave the library unsearchable.
create function public.bp_ai_switched()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_jobs bigint[];
begin
  if new.ai_enabled = (tg_op = 'UPDATE' and old.ai_enabled) then
    return null;
  end if;

  -- Waits for saves in progress, and makes later ones wait, so every save either
  -- is seen below or sees the new choice.
  insert into public.sync_state (user_id) values (new.user_id) on conflict (user_id) do nothing;
  perform 1 from public.sync_state s where s.user_id = new.user_id for update;

  if new.ai_enabled then
    -- Links are locked first, and skipped if a save holds them: that save may be
    -- waiting for us, and the foreign key would wait for it. Its own trigger runs
    -- after this and queues them (see v_missed).
    with todo as materialized (
      select l.id
      from public.links l
      where l.user_id = new.user_id
        and l.deleted_at is null
        and not exists (
          select 1 from public.link_embeddings e
          where e.user_id = l.user_id and e.link_id = l.id and e.embedding is not null
        )
      for key share of l skip locked
    )
    insert into public.ai_jobs (kind, user_id, link_id, priority)
    select 'embed', new.user_id, t.id, 2 from todo t
    on conflict (link_id, kind) do nothing;
  else
    v_jobs := array(select j.id from public.ai_jobs j where j.user_id = new.user_id order by j.id for update);
    delete from public.ai_jobs j where j.id = any (v_jobs);
  end if;
  return null;
end;
$$;
revoke all on function public.bp_ai_switched() from public, anon, authenticated;

create trigger user_ai_switched after insert or update of ai_enabled on public.user_ai
  for each row execute function public.bp_ai_switched();

-- ---------------------------------------------------------------- working through jobs
-- At most 100 at once; none means nothing is due. Always planned for the actual
-- p_user: with and without one need different indexes.
create function public.claim_ai_jobs(
  p_worker uuid,
  p_limit integer,
  p_user uuid default null,
  p_min_age interval default '0'
)
returns setof public.ai_jobs
language plpgsql
security invoker
set search_path = ''
set plan_cache_mode = 'force_custom_plan'
as $$
declare
  v_left integer := least(p_limit, 100);
  v_count integer;
begin
  -- A lease that ran out means the worker died. That counts as a failed try, so a job
  -- that kills its worker can't go round for ever, and the job waits as after any
  -- failure, so an outage doesn't use up every try at once.
  with dead as materialized (
    select j.id, j.attempts + 1 as attempts
    from public.ai_jobs j
    where j.leased_until <= now() and (p_user is null or j.user_id = p_user)
    order by j.id
    for update skip locked
  )
  update public.ai_jobs j
  set attempts = dead.attempts,
      run_after = now() + (1 + random() * 0.2) * case dead.attempts
        when 1 then interval '30 seconds'
        when 2 then interval '2 minutes'
        when 3 then interval '10 minutes'
        when 4 then interval '1 hour'
        else interval '6 hours'
      end,
      failed_at = case when dead.attempts >= 6 then now() end,
      last_error = 'The worker stopped before finishing.',
      leased_until = null,
      worker = null
  from dead
  where j.id = dead.id;

  -- One priority at a time, so jobs waiting for a later run_after are never read.
  for v_priority in 0..2 loop
    exit when v_left <= 0;
    return query
    with due as materialized (
      select j.id
      from public.ai_jobs j
      where j.priority = v_priority
        and j.failed_at is null
        and j.run_after <= now()
        and j.leased_until is null
        and (p_user is null or j.user_id = p_user)
        and j.created_at <= now() - p_min_age
        and (select a.ai_enabled from public.user_ai a where a.user_id = j.user_id)
      order by j.run_after, j.id
      limit v_left
      for update of j skip locked
    ),
    claimed as (
      update public.ai_jobs j
      set worker = p_worker, leased_until = now() + interval '3 minutes'
      from due
      where j.id = due.id
      returning j.*
    )
    select * from claimed c order by c.run_after, c.id;
    get diagnostics v_count = row_count;
    v_left := v_left - v_count;
  end loop;
end;
$$;

create function public.finish_ai_jobs(p_worker uuid, p_ids bigint[])
returns void
language sql
security invoker
set search_path = ''
as $$
  with held as materialized (
    select j.id from public.ai_jobs j
    where j.id = any (p_ids) and j.worker = p_worker
    order by j.id
    for update
  )
  delete from public.ai_jobs j using held where j.id = held.id;
$$;

-- Five retries: the sixth counted failure is final.
create function public.delay_ai_jobs(
  p_worker uuid,
  p_ids bigint[],
  p_run_after timestamptz,
  p_count_try boolean,
  p_error text
)
returns void
language sql
security invoker
set search_path = ''
as $$
  with held as materialized (
    select j.id, j.attempts + case when p_count_try then 1 else 0 end as attempts
    from public.ai_jobs j
    where j.id = any (p_ids) and j.worker = p_worker
    order by j.id
    for update
  )
  update public.ai_jobs j
  set run_after = p_run_after,
      attempts = held.attempts,
      failed_at = case when held.attempts >= 6 then now() end,
      last_error = left(p_error, 500),
      leased_until = null,
      worker = null
  from held
  where j.id = held.id;
$$;

-- Not for jobs a worker is busy with: it may have paid for them already, and puts off
-- by itself what it is refused.
create function public.delay_user_embeds(p_user uuid, p_run_after timestamptz)
returns void
language sql
security invoker
set search_path = ''
as $$
  with waiting as materialized (
    select j.id from public.ai_jobs j
    where j.user_id = p_user and j.kind = 'embed' and j.failed_at is null and j.run_after < p_run_after
      and (j.leased_until is null or j.leased_until <= now())
    order by j.id
    for update
  )
  update public.ai_jobs j
  set run_after = p_run_after, leased_until = null, worker = null
  from waiting
  where j.id = waiting.id;
$$;

-- Returns how many were queued. A link that is being saved at this very moment is
-- skipped, since waiting for it could deadlock with that save.
create function public.queue_sort(p_user uuid, p_links uuid[])
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_links uuid[];
  v_count integer;
begin
  -- Locked, so AI can't be switched off, and the jobs cleared, halfway through.
  perform 1 from public.user_ai a where a.user_id = p_user and a.ai_enabled for share;
  if not found then
    return 0;
  end if;
  v_links := array(
    select l.id from public.links l
    where l.id = any (p_links) and l.user_id = p_user and l.deleted_at is null
    order by array_position(p_links, l.id)
    limit 5
    for key share skip locked
  );
  v_count := cardinality(v_links);
  if v_count = 0 then
    return 0;
  end if;
  perform 1 from public.ai_jobs j where j.link_id = any (v_links) order by j.id for update;
  perform public.bp_queue_jobs(
    v_links, array_fill('sort'::text, array[v_count]), array_fill(0, array[v_count]), true);
  return v_count;
end;
$$;

-- ---------------------------------------------------------------- what sorting needs to know
-- Up to 150 folders, most recently used first, as "Parent › Child".
create function public.sort_context(p_user uuid)
returns table (id uuid, path text, examples text[])
language sql
stable
security invoker
set search_path = ''
as $$
  with recursive used as (
    select l.folder_id,
           max(l.created_at) as last_used,
           (array_agg(l.title order by l.created_at desc) filter (where btrim(l.title) <> ''))[1:3] as examples
    from public.links l
    where l.user_id = p_user and l.deleted_at is null
    group by l.folder_id
  ),
  picked as (
    select f.id, f.parent_id, f.name, coalesce(u.last_used, f.created_at) as last_used, u.examples
    from public.folders f
    left join used u on u.folder_id = f.id
    where f.user_id = p_user and f.deleted_at is null and not f.is_system
    order by 4 desc, f.id
    limit 150
  ),
  -- Folders can end up inside each other when two devices move them offline.
  up as (
    select p.id, p.parent_id, p.name as path, array[p.id] as seen from picked p
    union all
    select up.id, f.parent_id, f.name || ' › ' || up.path, up.seen || f.id
    from up
    join public.folders f on f.id = up.parent_id
    where f.user_id = p_user and f.deleted_at is null
      and not f.id = any (up.seen) and cardinality(up.seen) < 20
  ),
  paths as (
    select distinct on (up.id) up.id, up.path from up order by up.id, cardinality(up.seen) desc
  )
  select p.id, paths.path, coalesce(p.examples, '{}')
  from picked p
  join paths on paths.id = p.id
  order by p.last_used desc, p.id;
$$;

create function public.sort_neighbours(p_user uuid, p_link uuid)
returns table (folder_id uuid, similarity double precision)
language sql
stable
security invoker
set search_path = ''
as $$
  with src as (
    select e.embedding
    from public.link_embeddings e
    where e.user_id = p_user and e.link_id = p_link and e.embedding is not null
  )
  select l.folder_id, 1 - (e.embedding operator(extensions.<=>) src.embedding)
  from src, public.link_embeddings e
  join public.links l on l.id = e.link_id and l.user_id = e.user_id
  join public.folders f on f.id = l.folder_id and f.user_id = l.user_id
  where e.user_id = p_user
    and e.link_id <> p_link
    and e.embedding is not null
    and l.deleted_at is null
    and f.deleted_at is null
    and not f.is_system
  order by e.embedding operator(extensions.<=>) src.embedding
  limit 8;
$$;

-- ---------------------------------------------------------------- applying a result
-- 'applied', 'changed' (the link is not as the caller read it, or the folder can't
-- be used) or 'gone' (no such link, or the person has AI off). Writes nothing unless
-- it answers 'applied'. p_seen is the updated_at the caller read, in full precision.
-- Without p_folder the link stays where it is.
create function public.apply_sort(
  p_user uuid,
  p_link uuid,
  p_seen timestamptz,
  p_folder uuid,
  p_title text,
  p_tags text[],
  p_ai_meta jsonb
)
returns text
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_link public.links;
  v_title text := nullif(btrim(p_title), '');
begin
  perform 1 from public.user_ai a where a.user_id = p_user and a.ai_enabled for share;
  if not found then
    return 'gone';
  end if;
  select * into v_link from public.links l
  where l.id = p_link and l.user_id = p_user and l.deleted_at is null
  for no key update;
  if not found then
    return 'gone';
  end if;
  if v_link.updated_at is distinct from p_seen then
    return 'changed';
  end if;

  if p_folder is not null then
    -- The Inbox's id is its owner's user id.
    if v_link.folder_id <> p_user then
      return 'changed';
    end if;
    -- Locked, so the folder can't be deleted before the link is in it.
    perform 1 from public.folders f
    where f.id = p_folder and f.id <> p_user and f.user_id = p_user
      and f.deleted_at is null and not f.is_system
    for share;
    if not found then
      return 'changed';
    end if;
  end if;

  if btrim(v_link.title) <> '' then
    v_title := null;
  end if;
  update public.links l
  set folder_id = coalesce(p_folder, l.folder_id),
      title = coalesce(v_title, l.title),
      title_source = case when v_title is null then l.title_source else 'ai' end,
      tags = case when cardinality(l.tags) = 0 then coalesce(p_tags, l.tags) else l.tags end,
      ai_meta = coalesce(p_ai_meta, l.ai_meta),
      -- Not now: any edit a person made, even offline before this, is later and wins.
      updated_at = l.updated_at + interval '1 millisecond'
  where l.id = p_link;
  -- bp_sync_row drops an update it considers old, without an error.
  if not found then
    return 'changed';
  end if;
  return 'applied';
end;
$$;

-- ---------------------------------------------------------------- server only
revoke all on function public.claim_ai_jobs(uuid, integer, uuid, interval) from public, anon, authenticated;
revoke all on function public.finish_ai_jobs(uuid, bigint[]) from public, anon, authenticated;
revoke all on function public.delay_ai_jobs(uuid, bigint[], timestamptz, boolean, text) from public, anon, authenticated;
revoke all on function public.delay_user_embeds(uuid, timestamptz) from public, anon, authenticated;
revoke all on function public.queue_sort(uuid, uuid[]) from public, anon, authenticated;
revoke all on function public.sort_context(uuid) from public, anon, authenticated;
revoke all on function public.sort_neighbours(uuid, uuid) from public, anon, authenticated;
revoke all on function public.apply_sort(uuid, uuid, timestamptz, uuid, text, text[], jsonb) from public, anon, authenticated;
grant execute on function public.claim_ai_jobs(uuid, integer, uuid, interval) to service_role;
grant execute on function public.finish_ai_jobs(uuid, bigint[]) to service_role;
grant execute on function public.delay_ai_jobs(uuid, bigint[], timestamptz, boolean, text) to service_role;
grant execute on function public.delay_user_embeds(uuid, timestamptz) to service_role;
grant execute on function public.queue_sort(uuid, uuid[]) to service_role;
grant execute on function public.sort_context(uuid) to service_role;
grant execute on function public.sort_neighbours(uuid, uuid) to service_role;
grant execute on function public.apply_sort(uuid, uuid, timestamptz, uuid, text, text[], jsonb) to service_role;
