-- One private sync signal per write. The old row triggers bumped sync_state
-- once per row, so a 200-row push cost 200 updates and 200 Realtime events.
-- These run once per statement and broadcast "changed" on the account's private
-- topic 'sync:<user id>'. sync_state is still bumped and published: polling and
-- older app versions rely on it.

drop trigger folders_touch on public.folders;
drop trigger links_touch on public.links;
drop trigger plans_touch on public.plans;
drop function public.bp_touch_sync_state();

-- ---------------------------------------------------------------- signal
-- Security definer (all three) so clients cannot write sync_state or send
-- signals themselves.
create function public.bp_signal_users(p_users uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid;
begin
  -- In user id order, which prevents deadlocks only within one statement's signal,
  -- so batch jobs that write for many users should commit per user.
  insert into public.sync_state (user_id, changed_at)
  select u, clock_timestamp() from unnest(p_users) as u order by u
  on conflict (user_id) do update set changed_at = excluded.changed_at;

  foreach v_user in array p_users loop
    -- The signal only speeds sync up, so it must never fail the save itself.
    begin
      perform realtime.send('{}'::jsonb, 'changed', 'sync:' || v_user::text, true);
    exception when others then
      null;
    end;
  end loop;
end;
$$;

create function public.bp_touch_inserted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.bp_signal_users(array(select distinct n.user_id from new_rows n));
  return null;
end;
$$;

-- synced_at only moves for changes other devices need (see bp_sync_row), so
-- embedding writes stay silent.
create function public.bp_touch_updated()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  perform public.bp_signal_users(array(
    select distinct n.user_id
    from new_rows n
    join old_rows o on o.id = n.id
    where n.synced_at is distinct from o.synced_at
  ));
  return null;
end;
$$;

revoke all on function public.bp_signal_users(uuid[]) from public, anon, authenticated;
revoke all on function public.bp_touch_inserted() from public, anon, authenticated;
revoke all on function public.bp_touch_updated() from public, anon, authenticated;

-- ---------------------------------------------------------------- triggers
-- Two per table: a trigger with transition tables can only cover one event.
create trigger folders_touch_insert after insert on public.folders
  referencing new table as new_rows
  for each statement execute function public.bp_touch_inserted();
create trigger folders_touch_update after update on public.folders
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.bp_touch_updated();

create trigger links_touch_insert after insert on public.links
  referencing new table as new_rows
  for each statement execute function public.bp_touch_inserted();
create trigger links_touch_update after update on public.links
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.bp_touch_updated();

create trigger plans_touch_insert after insert on public.plans
  referencing new table as new_rows
  for each statement execute function public.bp_touch_inserted();
create trigger plans_touch_update after update on public.plans
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.bp_touch_updated();

-- ---------------------------------------------------------------- who may listen
-- Realtime checks this when a device joins a private channel. Devices only
-- receive, so there is no insert policy. Skipped where Realtime isn't installed.
do $$
begin
  if to_regclass('realtime.messages') is not null then
    create policy "own sync signal" on realtime.messages for select to authenticated
      using (extension = 'broadcast' and (select realtime.topic()) = 'sync:' || (select auth.uid())::text);
  end if;
end;
$$;
