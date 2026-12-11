-- 1. Staff invitations can grant either Support or Administrator access.
alter table public.support_agent_invitations
  add column if not exists role text not null default 'support';

alter table public.support_agent_invitations
  drop constraint if exists support_agent_invitations_role_check;
alter table public.support_agent_invitations
  add constraint support_agent_invitations_role_check check (role in ('support', 'admin'));

-- 2. Audit actions for the new operations (the edge function writes the staff ones).
alter table public.admin_audit_log drop constraint if exists admin_audit_log_action_check;
alter table public.admin_audit_log
  add constraint admin_audit_log_action_check check (action in (
    'block', 'unblock', 'delete', 'move_position', 'promote_plan', 'demote_plan',
    'invite_admin', 'grant_admin', 'remove_admin'
  ));
grant insert on table public.admin_audit_log to service_role;

-- 3. Demote a member to the plan below: remove their active position in their highest
--    confirmed plan and revoke that confirmed entry, then re-pack the remaining queue.
create or replace function public.admin_demote_user_plan(p_user_id uuid, p_reason text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  administrator_id uuid;
  plan_order constant text[] := array['bronze', 'silver', 'gold', 'platinum', 'palladium'];
  highest_plan text;
  lower_plan text;
  entry_record public.board_entries%rowtype;
  target_name text;
  clean_reason text := nullif(left(btrim(coalesce(p_reason, '')), 300), '');
begin
  administrator_id := public.assert_trustgift_admin();

  if p_user_id is null then
    raise exception 'A user is required';
  end if;

  select request.plan_key
    into highest_plan
  from public.plan_activity_events as request
  where request.user_id = p_user_id
    and request.event_type = 'entry_requested'
    and request.entry_status = 'confirmed'
  order by array_position(plan_order, request.plan_key) desc, request.created_at desc
  limit 1;

  if highest_plan is null then
    raise exception 'This member has no confirmed plan to demote';
  end if;
  if highest_plan = 'bronze' then
    raise exception 'This member is already on the lowest plan (bronze)';
  end if;
  lower_plan := plan_order[array_position(plan_order, highest_plan) - 1];

  perform pg_advisory_xact_lock(hashtext('plan_board'), hashtext(highest_plan));
  perform pg_advisory_xact_lock(hashtext(p_user_id::text), hashtext(highest_plan));

  perform 1 from public.plan_boards as board where board.plan_key = highest_plan for update;
  perform 1 from public.plan_board_centers as center
  where center.plan_key = highest_plan order by center.center_number for update;

  if exists (
    select 1 from public.plan_board_centers as center
    where center.plan_key = highest_plan and center.center_user_id = p_user_id
  ) then
    raise exception 'This member is the current center beneficiary of %; they cannot be demoted until the cycle advances', highest_plan;
  end if;

  select entry.*
    into entry_record
  from public.board_entries as entry
  join public.plan_board_centers as center
    on center.plan_key = entry.plan_key
    and center.center_number = entry.center_number
    and entry.cycle_number = center.completed_cycles + 1
  where entry.plan_key = highest_plan
    and entry.user_id = p_user_id
  for update of entry;

  if not found then
    raise exception 'This member has no active queue position in % to remove', highest_plan;
  end if;

  delete from public.board_events as event
  where event.event_kind = 'entry'
    and event.plan_key = highest_plan
    and (
      (entry_record.activity_id is not null and event.activity_id = entry_record.activity_id)
      or (
        entry_record.activity_id is null
        and event.center_number = entry_record.center_number
        and event.cycle_number = entry_record.cycle_number
        and event.entry_order = entry_record.slot_number
      )
    );

  delete from public.board_entries where id = entry_record.id;

  update public.plan_activity_events
  set entry_status = 'rejected',
      confirmed_at = null,
      confirmed_by = null,
      rejected_at = now(),
      rejected_by = administrator_id
  where user_id = p_user_id
    and plan_key = highest_plan
    and event_type = 'entry_requested'
    and entry_status = 'confirmed';

  perform public.repack_active_plan_after_member_delete(highest_plan);

  select profile.username into target_name from public.profiles as profile where profile.id = p_user_id;

  insert into public.admin_audit_log (admin_id, action, target_user_id, target_username, details)
  values (
    administrator_id, 'demote_plan', p_user_id, target_name,
    jsonb_build_object('from_plan', highest_plan, 'to_plan', lower_plan, 'reason', clean_reason)
  );

  return jsonb_build_object('from_plan', highest_plan, 'plan_key', lower_plan);
end;
$$;

revoke all on function public.admin_demote_user_plan(uuid, text) from public, anon;
grant execute on function public.admin_demote_user_plan(uuid, text) to authenticated;
