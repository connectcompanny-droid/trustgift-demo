-- TRUSTGIFT: administrator action "Reintegrate into board" (all 5 plans).
--
-- A member who finished a cycle as beneficiary of a plan (plan_queue_members.completed_at is set)
-- can be put back in line for that same plan by an administrator, with no new payment:
--   * a NEW active row is appended at the end of the plan's FIFO line (queue_number = MAX + 1,
--     approved_at = insertion time), so nobody already waiting is moved, removed or re-ordered;
--     live positions 1..N stay contiguous because tg_active_queue numbers the line on every read;
--   * no payment request, proof, board_entries donor slot or board_events row is created, and no
--     existing row (completed cycle history, plan_activity_events, board_events, queue rows) is
--     updated or deleted. The member's plan unlocks are untouched: they come from confirmed entries.
--   * a vacant beneficiary seat is then filled by tg_fill_vacant_beneficiaries, in the sequential
--     waterfall order (3 centers), so the member becomes beneficiary only if they are next in line.
-- This is unrelated to admin_demote_user_plan, which revokes a confirmed entry and lowers the tier.
-- Builds on 20261213160000. Safe to run again.

alter table public.admin_audit_log drop constraint if exists admin_audit_log_action_check;
alter table public.admin_audit_log
  add constraint admin_audit_log_action_check
  check (action in (
    'block', 'unblock', 'delete', 'move_position', 'promote_plan', 'demote_plan',
    'invite_admin', 'grant_admin', 'remove_admin', 'reset_system', 'reintegrate_board'
  ));

create or replace function public.admin_reintegrate_member_in_board(p_user_id uuid, p_plan_key text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  administrator_id uuid;
  plan_order constant text[] := array['bronze', 'silver', 'gold', 'platinum', 'palladium'];
  target_name text;
  v_completed integer;
  v_queue integer;
  v_state record;
begin
  administrator_id := public.assert_trustgift_admin();

  if p_user_id is null then
    raise exception 'A user is required';
  end if;
  if p_plan_key is null or not (p_plan_key = any (plan_order)) then
    raise exception 'Unknown plan';
  end if;

  select profile.username into target_name from public.profiles as profile where profile.id = p_user_id;
  if not found then
    raise exception 'The member does not exist';
  end if;
  if public.is_member_blocked(p_user_id) then
    raise exception 'A blocked member cannot be reintegrated; unblock the account first';
  end if;

  -- Same lock order as the other queue operations, so the end of the line is read atomically.
  perform pg_advisory_xact_lock(hashtext('plan_board'), hashtext(p_plan_key));
  perform pg_advisory_xact_lock(hashtext(p_user_id::text), hashtext(p_plan_key));
  perform 1 from public.plan_boards as board where board.plan_key = p_plan_key for update;
  perform 1 from public.plan_board_centers as center
  where center.plan_key = p_plan_key order by center.center_number for update;

  select count(*)::integer into v_completed
  from public.plan_queue_members as q
  where q.plan_key = p_plan_key and q.user_id = p_user_id and q.completed_at is not null;
  if v_completed = 0 then
    raise exception 'This member has not completed a cycle in %; there is nothing to reintegrate', p_plan_key;
  end if;

  if exists (
    select 1 from public.plan_queue_members as q
    where q.plan_key = p_plan_key and q.user_id = p_user_id
      and q.completed_at is null and q.removed_at is null
  ) or exists (
    select 1 from public.plan_board_centers as center
    where center.plan_key = p_plan_key and center.center_user_id = p_user_id
  ) or exists (
    select 1
    from public.board_entries as entry
    join public.plan_board_centers as center
      on center.plan_key = entry.plan_key and center.center_number = entry.center_number
     and entry.cycle_number = center.completed_cycles + 1
    where entry.plan_key = p_plan_key and entry.user_id = p_user_id
  ) then
    raise exception 'The member already holds an active position or beneficiary seat in %', p_plan_key;
  end if;

  select coalesce(max(q.queue_number), 0) + 1 into v_queue
  from public.plan_queue_members as q where q.plan_key = p_plan_key;

  insert into public.plan_queue_members (plan_key, queue_number, user_id, username, activity_id)
  values (p_plan_key, v_queue, p_user_id, '@' || target_name, null);

  perform public.tg_fill_vacant_beneficiaries(p_plan_key);
  perform public.tg_sync_plan_board_legacy(p_plan_key);

  select f.queue_number, f.role_status, f.assigned_center
    into v_state
  from public.tg_fifo_state(p_plan_key) as f
  where f.user_id = p_user_id;

  insert into public.admin_audit_log (admin_id, action, target_user_id, target_username, details)
  values (
    administrator_id, 'reintegrate_board', p_user_id, target_name,
    jsonb_build_object(
      'plan_key', p_plan_key,
      'entry_number', v_queue,
      'live_position', v_state.queue_number,
      'role_status', v_state.role_status,
      'center_number', v_state.assigned_center,
      'zero_payment', true
    )
  );

  return jsonb_build_object(
    'plan_key', p_plan_key,
    'entry_number', v_queue,
    'live_position', v_state.queue_number,
    'role_status', v_state.role_status,
    'center_number', v_state.assigned_center
  );
end;
$$;

revoke all on function public.admin_reintegrate_member_in_board(uuid, text) from public, anon;
grant execute on function public.admin_reintegrate_member_in_board(uuid, text) to authenticated;
