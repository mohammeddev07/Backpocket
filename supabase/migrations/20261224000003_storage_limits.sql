-- How much one account can store and change. A signed-in user can call the API
-- with a script, so the limits live here and not in the app:
--  * live rows: 10,000 links, 500 folders, 200 plans; twice that with deleted ones
--  * 50,000 inserted or updated rows per UTC day, all kinds together
--  * a size limit on every column that had none
-- They apply only to signed-in users (auth.uid() is set), not to the service
-- role or SQL run by the owner. Refusals: BP001 (full), BP002 (too many changes).

alter table public.sync_state
  add column change_day date,
  add column change_count integer not null default 0;

-- ---------------------------------------------------------------- daily counter
-- p_counts: rows written per user in p_users. p_changed: the users whose other
-- devices need to hear about it, the only ones whose changed_at moves.
-- Security definer so clients cannot write sync_state themselves.
create function public.bp_record_changes(p_users uuid[], p_counts integer[], p_changed uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limited boolean := auth.uid() is not null;
begin
  -- Always in user id order, so two writes covering the same accounts cannot deadlock.
  insert into public.sync_state as s (user_id, changed_at, change_day, change_count)
  select c.user_id, clock_timestamp(), (clock_timestamp() at time zone 'UTC')::date,
         case when v_limited then c.n else 0 end
  from unnest(p_users, p_counts) as c (user_id, n)
  where v_limited or c.user_id = any (p_changed)
  order by c.user_id
  on conflict (user_id) do update set
    changed_at = case when excluded.user_id = any (p_changed) then excluded.changed_at else s.changed_at end,
    -- A write that waited on the lock past midnight must not bring the old day back.
    change_day = greatest(s.change_day, excluded.change_day),
    change_count = excluded.change_count
      + case when s.change_day >= excluded.change_day then s.change_count else 0 end;

  if v_limited and exists (
    select 1 from public.sync_state s where s.user_id = any (p_users) and s.change_count > 50000
  ) then
    raise exception using errcode = 'BP002', message = 'Too many changes today. Syncing will continue tomorrow.';
  end if;
end;
$$;
revoke all on function public.bp_record_changes(uuid[], integer[], uuid[]) from public, anon, authenticated;

-- ---------------------------------------------------------------- signal
-- Only broadcasts now: bp_record_changes moves changed_at in the same upsert as
-- the counter.
create or replace function public.bp_signal_users(p_users uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid;
begin
  foreach v_user in array coalesce(p_users, '{}') loop
    -- The signal only speeds sync up, so it must never fail the save itself.
    begin
      perform realtime.send('{}'::jsonb, 'changed', 'sync:' || v_user::text, true);
    exception when others then
      null;
    end;
  end loop;
end;
$$;

-- ---------------------------------------------------------------- triggers
create or replace function public.bp_touch_inserted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_users uuid[];
  v_counts integer[];
  v_limit integer;
  v_total integer;
  v_live integer := 0;
begin
  select array_agg(t.user_id), array_agg(t.n) into v_users, v_counts
  from (select n.user_id, count(*)::integer as n from new_rows n group by n.user_id) t;
  -- An upsert whose rows all exist still fires this, with no rows.
  if v_users is null then
    return null;
  end if;

  -- Before counting: this locks the user's sync_state row until commit, so two
  -- pushes at once cannot both see room for the last row.
  perform public.bp_record_changes(v_users, v_counts, v_users);

  -- RLS only lets a signed-in user insert their own rows.
  if auth.uid() is not null then
    v_limit := case tg_table_name when 'links' then 10000 when 'folders' then 500 when 'plans' then 200 end;
    execute format('select count(*) from public.%I where user_id = $1', tg_table_name)
      into v_total using auth.uid();
    -- Counting live rows reads the table, so skip it while the index-only total already fits.
    if v_total > v_limit and exists (select 1 from new_rows n where n.deleted_at is null) then
      execute format('select count(*) from public.%I where user_id = $1 and deleted_at is null', tg_table_name)
        into v_live using auth.uid();
    end if;
    if v_live > v_limit or v_total > 2 * v_limit then
      raise exception using errcode = 'BP001', message = 'Your account is full. Delete some saves to make room.';
    end if;
  end if;

  perform public.bp_signal_users(v_users);
  return null;
end;
$$;

-- Counts every updated row, but only signals when synced_at moved: that is a
-- change other devices need (see bp_sync_row), so embedding writes stay silent.
-- Restoring deleted links is not checked against the live limit, so Undo works
-- on a full account. The total still caps it.
create or replace function public.bp_touch_updated()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_users uuid[];
  v_counts integer[];
  v_changed uuid[];
begin
  select array_agg(t.user_id), array_agg(t.n), array_agg(t.user_id) filter (where t.changed)
    into v_users, v_counts, v_changed
  from (
    select n.user_id, count(*)::integer as n, bool_or(n.synced_at is distinct from o.synced_at) as changed
    from new_rows n
    -- Left, so a row whose id was changed is still counted.
    left join old_rows o on o.id = n.id
    group by n.user_id
  ) t;
  if v_users is null then
    return null;
  end if;

  perform public.bp_record_changes(v_users, v_counts, v_changed);
  perform public.bp_signal_users(v_changed);
  return null;
end;
$$;

-- ---------------------------------------------------------------- column sizes
-- Not valid: only new writes are checked, so an existing row can't block the deploy.
alter table public.links
  add constraint links_tags_size
    check (cardinality(tags) <= 50 and char_length(array_to_string(tags, '')) <= 2000) not valid,
  add constraint links_ai_meta_size check (pg_column_size(ai_meta) <= 8192) not valid,
  add constraint links_platform_size check (char_length(platform) <= 100) not valid,
  add constraint links_embedding_hash_size check (char_length(embedding_hash) <= 100) not valid;

alter table public.plans
  add constraint plans_items_size check (pg_column_size(items) <= 262144) not valid,
  add constraint plans_model_size check (char_length(model) <= 100) not valid;
