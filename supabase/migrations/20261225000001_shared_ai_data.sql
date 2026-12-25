-- Shared AI, step 1: who agreed to it, and embeddings in their own table. Only
-- the server writes embeddings, and links no longer carries them.

-- ---------------------------------------------------------------- choices
-- A row means the person agreed.
create table public.user_ai (
  user_id             uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  agreed_at           timestamptz not null default now(),
  ai_enabled          boolean not null default true,
  weekly_sort         boolean not null default true,
  -- Random, so the weekly sorts spread over the week.
  next_sort_at        timestamptz not null default now() + random() * interval '7 days',
  account_created_at  timestamptz
);

-- Copied here so the limits for new accounts need not read auth.users.
create function public.bp_user_ai_account()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.account_created_at := (select u.created_at from auth.users u where u.id = new.user_id);
  return new;
end;
$$;
revoke all on function public.bp_user_ai_account() from public, anon, authenticated;

create trigger user_ai_account before insert on public.user_ai
  for each row execute function public.bp_user_ai_account();

-- ---------------------------------------------------------------- embeddings
create table public.link_embeddings (
  user_id        uuid not null,
  link_id        uuid not null references public.links (id) on delete cascade,
  embedding      extensions.halfvec(768),
  -- Hash of the text that was embedded, so stale embeddings can be spotted.
  hash           text,
  model          text,
  -- When the weekly sort last tried this link. Not on links, so it never syncs.
  sort_tried_at  timestamptz,
  primary key (user_id, link_id)
);
-- Vectors don't compress, so don't spend time trying.
alter table public.link_embeddings alter column embedding set storage plain;
-- For the cascade: the primary key starts with user_id.
create index link_embeddings_link on public.link_embeddings (link_id);

-- ---------------------------------------------------------------- who may do what
alter table public.user_ai enable row level security;
alter table public.link_embeddings enable row level security;

revoke all on public.user_ai, public.link_embeddings from public, anon, authenticated;
grant select on public.user_ai, public.link_embeddings to authenticated;
grant insert (user_id, ai_enabled, weekly_sort), update (ai_enabled, weekly_sort) on public.user_ai to authenticated;
grant select, insert, update, delete on public.user_ai, public.link_embeddings to service_role;

create policy "own ai choices: select" on public.user_ai for select to authenticated using (user_id = (select auth.uid()));
create policy "own ai choices: insert" on public.user_ai for insert to authenticated with check (user_id = (select auth.uid()));
create policy "own ai choices: update" on public.user_ai for update to authenticated using (user_id = (select auth.uid())) with check (user_id = (select auth.uid()));
create policy "own embeddings: select" on public.link_embeddings for select to authenticated using (user_id = (select auth.uid()));

-- ---------------------------------------------------------------- search
-- For the server, which passes the person it has signed in. No vector index on
-- purpose: an exact scan of one person's rows misses nothing.
create function public.search_links(
  p_user uuid,
  p_query extensions.halfvec(768),
  p_filters jsonb,
  p_count integer
)
returns table (id uuid, similarity double precision)
language sql
stable
security invoker
set search_path = ''
as $$
  select l.id, 1 - (e.embedding operator(extensions.<=>) p_query)
  from public.link_embeddings e
  join public.links l on l.id = e.link_id and l.user_id = e.user_id
  where e.user_id = p_user
    and e.embedding is not null
    and l.deleted_at is null
    and (p_filters->>'platform' is null or l.platform = p_filters->>'platform')
    and (p_filters->>'after' is null or l.created_at >= (p_filters->>'after')::timestamptz)
    and (p_filters->>'before' is null or l.created_at < (p_filters->>'before')::timestamptz)
  order by e.embedding operator(extensions.<=>) p_query
  limit least(greatest(coalesce(p_count, 30), 1), 100);
$$;
revoke all on function public.search_links(uuid, extensions.halfvec, jsonb, integer) from public, anon, authenticated;
grant execute on function public.search_links(uuid, extensions.halfvec, jsonb, integer) to service_role;

create or replace function public.related_links(
  p_link uuid,
  match_count integer default 12
)
returns table (id uuid, similarity double precision)
language sql
stable
security invoker
set search_path = ''
as $$
  with src as (
    select e.embedding
    from public.link_embeddings e
    where e.user_id = (select auth.uid())
      and e.link_id = p_link
      and e.embedding is not null
  )
  select l.id, 1 - (e.embedding operator(extensions.<=>) src.embedding) as similarity
  from src, public.link_embeddings e
  join public.links l on l.id = e.link_id and l.user_id = e.user_id
  where e.user_id = (select auth.uid())
    and e.link_id <> p_link
    and e.embedding is not null
    and l.deleted_at is null
  order by e.embedding operator(extensions.<=>) src.embedding
  limit least(greatest(coalesce(match_count, 12), 1), 50);
$$;

create or replace function public.revisit_picks(
  p_min_age_days integer default 7,
  p_recent integer default 10,
  match_count integer default 10
)
returns table (id uuid, similarity double precision)
language sql
stable
security invoker
set search_path = ''
as $$
  with recent as (
    select e.embedding
    from public.link_embeddings e
    join public.links l on l.id = e.link_id and l.user_id = e.user_id
    where e.user_id = (select auth.uid())
      and e.embedding is not null
      and l.deleted_at is null
    order by l.created_at desc
    limit least(greatest(coalesce(p_recent, 10), 1), 50)
  ),
  centre as (
    -- pgvector's avg lives in the extensions schema (search_path is empty).
    select extensions.avg(embedding) as v from recent
  )
  select l.id, 1 - (e.embedding operator(extensions.<=>) centre.v) as similarity
  from centre, public.link_embeddings e
  join public.links l on l.id = e.link_id and l.user_id = e.user_id
  where centre.v is not null
    and e.user_id = (select auth.uid())
    and e.embedding is not null
    and l.deleted_at is null
    and l.opened_at is null
    and l.status <> 'done'
    and l.created_at <= now() - make_interval(days => greatest(coalesce(p_min_age_days, 7), 0))
  order by e.embedding operator(extensions.<=>) centre.v
  limit least(greatest(coalesce(match_count, 10), 1), 50);
$$;

-- ---------------------------------------------------------------- old app versions
-- Installed apps still call these two. They answer as before, but store and
-- find nothing.
create or replace function public.set_link_embeddings(items jsonb)
returns integer
language plpgsql
security invoker
set search_path = ''
as $$
begin
  if not public.bp_json_numbers_ok(items) then
    raise exception using errcode = '23514', message = 'A number in items is out of range.';
  end if;
  return 0;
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
end;
$$;

-- Old vectors come from another model and can't be compared with new ones. The
-- size check on the hash goes with its column.
alter table public.links
  drop column embedding,
  drop column embedding_hash;
