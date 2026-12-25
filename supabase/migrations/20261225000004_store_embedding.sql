-- Shared AI, step 4: how a worker stores an embedding. True when stored. False when
-- the worker no longer holds a job for the link, the link changed since it was read,
-- or its owner has AI off: a late write would bring back an embedding of old text
-- that nothing notices. One link per call, so two calls can't deadlock. Locks are
-- taken in the order given in 20261225000002_ai_jobs.sql, and held until the write.
create function public.store_embedding(
  p_worker uuid,
  p_user uuid,
  p_link uuid,
  p_seen timestamptz,
  p_embedding extensions.halfvec(768),
  p_hash text,
  p_model text
)
returns boolean
language plpgsql
security invoker
set search_path = ''
as $$
begin
  perform 1 from public.user_ai a where a.user_id = p_user and a.ai_enabled for share;
  if not found then
    return false;
  end if;
  perform 1 from public.links l
  where l.id = p_link and l.user_id = p_user and l.deleted_at is null and l.updated_at = p_seen
  for share;
  if not found then
    return false;
  end if;
  perform 1 from public.ai_jobs j where j.link_id = p_link and j.worker = p_worker order by j.id for share;
  if not found then
    return false;
  end if;

  insert into public.link_embeddings as e (user_id, link_id, embedding, hash, model)
  values (p_user, p_link, p_embedding, p_hash, p_model)
  on conflict (user_id, link_id) do update
    set embedding = excluded.embedding, hash = excluded.hash, model = excluded.model;
  return true;
end;
$$;
revoke all on function public.store_embedding(uuid, uuid, uuid, timestamptz, extensions.halfvec, text, text) from public, anon, authenticated;
grant execute on function public.store_embedding(uuid, uuid, uuid, timestamptz, extensions.halfvec, text, text) to service_role;
