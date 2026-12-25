-- How much one account can store and change. A signed-in user can call the API
-- with a script, so the limits live here and not in the app:
--  * live rows: 10,000 links, 500 folders, 200 plans; twice that with deleted ones
--  * 30 MB stored
--  * per UTC day: 50,000 inserted or updated rows and 100 MB written, all kinds together
--  * a size limit on every column that had none
-- They apply only to signed-in users (auth.uid() is set), not to the service
-- role or SQL run by the owner. Refusals: BP001 (full), BP002 (too many changes).

-- A save locks its own table and then sync_state, so take the locks in that order
-- too, or a save during the deploy could deadlock with it. Inside a do block
-- because a bare lock table fails when the file isn't run in a transaction block.
-- Reads wait as well until the migration is done: the constraints below need that.
do $$
begin
  lock table public.folders, public.links, public.plans in access exclusive mode;
end;
$$;

alter table public.sync_state
  add column change_day date,
  add column change_count integer not null default 0,
  add column change_bytes bigint not null default 0,
  add column stored_bytes bigint not null default 0;

-- ---------------------------------------------------------------- row size
-- The SQL that measures one row: its free text and JSON plus 200 bytes for the rest.
-- Not pg_column_size of the stored value, which shrinks once it is compressed on
-- disk, so adding a row and removing it again would not cancel out. JSON is
-- rebuilt to undo that, and never turned into text (see bp_json_numbers_ok).
-- Leaves out embeddings (system data) and anything an edit can't make bigger.
create function public.bp_row_bytes(p_table text)
returns text
language sql
immutable
set search_path = ''
as $$
  select '200 + ' || case p_table
    when 'folders' then 'octet_length(concat(name, color))'
    when 'links' then 'octet_length(concat(url, normalized_url, platform, title, note, shared_text, thumbnail_url, tags))
      + pg_catalog.pg_column_size(pg_catalog.jsonb_build_array(ai_meta))'
    when 'plans' then 'octet_length(concat(title, summary, model))
      + pg_catalog.pg_column_size(pg_catalog.jsonb_build_array(items))'
  end;
$$;
revoke all on function public.bp_row_bytes(text) from public, anon, authenticated;

-- ---------------------------------------------------------------- counters
-- One entry per user in p_users, p_rows (rows written), p_written (their size)
-- and p_growth (change in stored size). p_changed: the users whose other devices
-- need to hear about it, the only ones whose changed_at moves.
-- Security definer so clients cannot write sync_state themselves.
create function public.bp_record_changes(
  p_users uuid[], p_rows integer[], p_written bigint[], p_growth bigint[], p_changed uuid[]
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limited boolean := auth.uid() is not null;
  v_too_many boolean;
  v_full boolean;
begin
  -- In user id order, so two such statements cannot deadlock. That holds within one
  -- statement only: a transaction with several writes can still lock in another order.
  insert into public.sync_state as s (user_id, changed_at, change_day, change_count, change_bytes, stored_bytes)
  select c.user_id, clock_timestamp(), (clock_timestamp() at time zone 'UTC')::date,
         -- Every write can send a signal, so even a one-row write costs 10.
         case when v_limited then greatest(c.n, 10) else 0 end,
         case when v_limited then c.written else 0 end,
         c.growth
  from unnest(p_users, p_rows, p_written, p_growth) as c (user_id, n, written, growth)
  where v_limited or c.growth <> 0 or c.user_id = any (p_changed)
  order by c.user_id
  on conflict (user_id) do update set
    changed_at = case when excluded.user_id = any (p_changed) then excluded.changed_at else s.changed_at end,
    -- A write that waited on the lock past midnight must not bring the old day back.
    change_day = greatest(s.change_day, excluded.change_day),
    change_count = excluded.change_count
      + case when s.change_day >= excluded.change_day then s.change_count else 0 end,
    change_bytes = excluded.change_bytes
      + case when s.change_day >= excluded.change_day then s.change_bytes else 0 end,
    stored_bytes = greatest(0, s.stored_bytes + excluded.stored_bytes);

  if not v_limited then
    return;
  end if;
  select bool_or(s.change_count > 50000 or s.change_bytes > 104857600),
         -- Only growing is refused, so a full account can still delete and edit down.
         bool_or(c.growth > 0 and s.stored_bytes > 31457280)
    into v_too_many, v_full
  from unnest(p_users, p_growth) as c (user_id, growth)
  join public.sync_state s on s.user_id = c.user_id;
  if v_too_many then
    raise exception using errcode = 'BP002', message = 'Too many changes today. Syncing will continue tomorrow.';
  end if;
  if v_full then
    raise exception using errcode = 'BP001', message = 'Your account is full. Delete some saves to make room.';
  end if;
end;
$$;
revoke all on function public.bp_record_changes(uuid[], integer[], bigint[], bigint[], uuid[]) from public, anon, authenticated;

-- ---------------------------------------------------------------- signal
-- Only broadcasts now: bp_record_changes moves changed_at in the same upsert as
-- the counters.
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
      raise warning 'sync signal failed: %', sqlerrm;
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
  v_rows integer[];
  v_bytes bigint[];
  v_limit integer;
  v_total integer;
  v_live integer := 0;
begin
  execute format(
    'select array_agg(t.user_id), array_agg(t.n), array_agg(t.bytes)
     from (select user_id, count(*)::integer as n, sum(%s)::bigint as bytes from new_rows group by user_id) t',
    public.bp_row_bytes(tg_table_name)
  ) into v_users, v_rows, v_bytes;
  -- An upsert whose rows all exist still fires this, with no rows.
  if v_users is null then
    return null;
  end if;

  -- An Inbox's id is its owner's user id, so taking it would block their Inbox.
  if tg_table_name = 'folders' and auth.uid() is not null and exists (
    select 1 from new_rows n join auth.users u on u.id = n.id where n.id <> auth.uid()
  ) then
    raise exception using errcode = '42501', message = 'You do not have access to this folder.';
  end if;

  -- Before counting: this locks the user's sync_state row until commit, so two
  -- pushes at once cannot both see room for the last row.
  perform public.bp_record_changes(v_users, v_rows, v_bytes, v_bytes, v_users);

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
  v_rows integer[];
  v_written bigint[];
  v_growth bigint[];
  v_changed uuid[];
begin
  -- Full join, so a row whose id was changed is still counted on both sides.
  execute format(
    'select array_agg(t.user_id), array_agg(t.n), array_agg(t.written), array_agg(t.growth),
            array_agg(t.user_id) filter (where t.changed)
     from (
       select coalesce(n.user_id, o.user_id) as user_id,
              count(n.id)::integer as n,
              coalesce(sum(n.bytes), 0)::bigint as written,
              (coalesce(sum(n.bytes), 0) - coalesce(sum(o.bytes), 0))::bigint as growth,
              bool_or(n.synced_at is distinct from o.synced_at) as changed
       from (select id, user_id, synced_at, %1$s as bytes from new_rows) n
       full join (select id, user_id, synced_at, %1$s as bytes from old_rows) o on o.id = n.id
       group by 1
     ) t',
    public.bp_row_bytes(tg_table_name)
  ) into v_users, v_rows, v_written, v_growth, v_changed;
  if v_users is null then
    return null;
  end if;

  -- Same check as on insert: an update can change a folder's id too.
  if tg_table_name = 'folders' and auth.uid() is not null and exists (
    select 1 from new_rows n join auth.users u on u.id = n.id where n.id <> auth.uid()
  ) then
    raise exception using errcode = '42501', message = 'You do not have access to this folder.';
  end if;

  perform public.bp_record_changes(v_users, v_rows, v_written, v_growth, v_changed);
  perform public.bp_signal_users(v_changed);
  return null;
end;
$$;

-- Deleting for good frees the space. Only ever updates sync_state: when a whole
-- account is deleted its row may already be gone and must not come back.
create function public.bp_touch_deleted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_users uuid[];
  v_bytes bigint[];
begin
  execute format(
    'select array_agg(t.user_id), array_agg(t.bytes)
     from (select user_id, sum(%s)::bigint as bytes from old_rows group by user_id) t',
    public.bp_row_bytes(tg_table_name)
  ) into v_users, v_bytes;
  if v_users is null then
    return null;
  end if;

  -- Locked in the same order as bp_record_changes.
  perform 1 from public.sync_state s where s.user_id = any (v_users) order by s.user_id for update;
  update public.sync_state s
  set stored_bytes = greatest(0, s.stored_bytes - c.bytes)
  from unnest(v_users, v_bytes) as c (user_id, bytes)
  where s.user_id = c.user_id;
  return null;
end;
$$;
revoke all on function public.bp_touch_deleted() from public, anon, authenticated;

create trigger folders_touch_delete after delete on public.folders
  referencing old table as old_rows
  for each statement execute function public.bp_touch_deleted();
create trigger links_touch_delete after delete on public.links
  referencing old table as old_rows
  for each statement execute function public.bp_touch_deleted();
create trigger plans_touch_delete after delete on public.plans
  referencing old table as old_rows
  for each statement execute function public.bp_touch_deleted();

-- ---------------------------------------------------------------- JSON numbers
-- False when any number in the JSON is 1e15 or more, or has over 40 decimals.
-- Postgres stores 1e131071 in a few bytes but prints it as 131,072 digits, so a
-- small write could make every read of the row use gigabytes. The app only stores
-- times in ms and a 0 to 1 confidence. Never converts to text, for the same reason.
create function public.bp_json_numbers_ok(p_json jsonb)
returns boolean
language plpgsql
immutable
set search_path = ''
as $$
begin
  return not exists (
    select 1
    from pg_catalog.jsonb_path_query(p_json, 'strict $.** ? (@.type() == "number")') as n (v)
    where pg_catalog.abs(n.v::numeric) >= 1e15 or pg_catalog.scale(n.v::numeric) > 40
  );
end;
$$;
-- Signed-in users need it: check constraints run as the caller.
revoke all on function public.bp_json_numbers_ok(jsonb) from public, anon;
grant execute on function public.bp_json_numbers_ok(jsonb) to authenticated, service_role;

-- These two turn parts of the caller's JSON into text, so they check it first.
create or replace function public.set_link_embeddings(items jsonb)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
declare
  v_count integer;
begin
  if not public.bp_json_numbers_ok(items) then
    raise exception using errcode = '23514', message = 'A number in items is out of range.';
  end if;
  update public.links l
  set embedding = (x->>'embedding')::extensions.vector(768),
      embedding_hash = x->>'hash'
  from jsonb_array_elements(items) as x
  where l.id = (x->>'id')::uuid
    and l.user_id = (select auth.uid());
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

create or replace function public.match_links(
  query_embedding extensions.vector(768),
  match_user uuid,
  filters jsonb default '{}'::jsonb,
  match_count integer default 30
)
returns table (id uuid, similarity double precision)
language plpgsql
stable
security invoker
set search_path = ''
as $$
begin
  if not public.bp_json_numbers_ok(filters) then
    raise exception using errcode = '23514', message = 'A number in filters is out of range.';
  end if;
  return query
  select l.id, 1 - (l.embedding operator(extensions.<=>) query_embedding)
  from public.links l
  where l.user_id = match_user
    and match_user = (select auth.uid())
    and l.deleted_at is null
    and l.embedding is not null
    and (filters->>'platform' is null or l.platform = filters->>'platform')
    and (filters->>'after' is null or l.created_at >= (filters->>'after')::timestamptz)
    and (filters->>'before' is null or l.created_at < (filters->>'before')::timestamptz)
  order by l.embedding operator(extensions.<=>) query_embedding
  limit least(greatest(coalesce(match_count, 30), 1), 100);
end;
$$;

-- ---------------------------------------------------------------- column rules
-- Not valid: only new writes are checked, so an existing row can't block the deploy.
-- Postgres checks these in name order, so _size stops a huge value before _values
-- has to walk through it.
alter table public.links
  add constraint links_tags_size
    check (cardinality(tags) <= 50 and char_length(array_to_string(tags, '')) <= 2000) not valid,
  add constraint links_ai_meta_size check (pg_column_size(ai_meta) <= 8192) not valid,
  add constraint links_ai_meta_values check (public.bp_json_numbers_ok(ai_meta)) not valid,
  add constraint links_platform_size check (char_length(platform) <= 100) not valid,
  add constraint links_embedding_hash_size check (char_length(embedding_hash) <= 100) not valid;

alter table public.plans
  add constraint plans_items_size check (pg_column_size(items) <= 262144) not valid,
  add constraint plans_items_values check (public.bp_json_numbers_ok(items)) not valid,
  add constraint plans_model_size check (char_length(model) <= 100) not valid;

-- ---------------------------------------------------------------- existing accounts
-- Last, with the triggers in place and writes held off, so no save made during
-- the deploy is missed. Overwrites, so it is right whatever was there before.
do $$
begin
  -- Already held when the whole file runs in one transaction.
  lock table public.folders, public.links, public.plans in share row exclusive mode;
  execute format(
    'insert into public.sync_state as s (user_id, stored_bytes)
     select t.user_id, sum(t.bytes)::bigint
     from (
       select user_id, %s as bytes from public.folders
       union all select user_id, %s from public.links
       union all select user_id, %s from public.plans
     ) t
     group by t.user_id
     order by t.user_id
     on conflict (user_id) do update set stored_bytes = excluded.stored_bytes',
    public.bp_row_bytes('folders'), public.bp_row_bytes('links'), public.bp_row_bytes('plans'));
end;
$$;
