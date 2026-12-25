-- Shared AI, step 4: how a worker writes down what it paid for.

-- Stores an embedding. True when stored. False when
-- the worker no longer holds a job for the link, the text is not what was embedded, or
-- the owner has AI off: a late write would bring back an embedding of old text
-- that nothing notices. One link per call, so two calls can't deadlock. Locks are
-- taken in the order given in 20261225000002_ai_jobs.sql, and held until the write.
create function public.store_embedding(
  p_worker uuid,
  p_user uuid,
  p_link uuid,
  p_title text,
  p_note text,
  p_shared_text text,
  p_tags text[],
  p_url text,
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
  where l.id = p_link and l.user_id = p_user and l.deleted_at is null
    and (l.title, l.note, l.shared_text, l.tags, l.url)
      is not distinct from (p_title, p_note, p_shared_text, p_tags, p_url)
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
revoke all on function public.store_embedding(uuid, uuid, uuid, text, text, text, text[], text, extensions.halfvec, text, text) from public, anon, authenticated;
grant execute on function public.store_embedding(uuid, uuid, uuid, text, text, text, text[], text, extensions.halfvec, text, text) to service_role;

-- One more answer from the model for this job. An edit starts the count again.
create function public.count_model_call(p_worker uuid, p_id bigint)
returns void
language sql
security invoker
set search_path = ''
as $$
  update public.ai_jobs j set model_calls = j.model_calls + 1 where j.id = p_id and j.worker = p_worker;
$$;
revoke all on function public.count_model_call(uuid, bigint) from public, anon, authenticated;
grant execute on function public.count_model_call(uuid, bigint) to service_role;
