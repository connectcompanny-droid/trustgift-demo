-- Administrator "Reset System to Zero".
--
-- DELETED (operational history):
--   board_events, board_entries (positions in the 3 centers), plan_queue_members (permanent FIFO queue),
--   plan_center_audit, plan_activity_events (plan selections, entry requests, proofs metadata, confirmations).
-- RESET to the initial state:
--   plan_boards / plan_board_centers (no beneficiary, 0 entries, 0 cycles, 0 points, Center 1 filling);
--   only Bronze stays unlocked (every other unlock is derived from confirmed entries, which are now gone).
-- PRESERVED (never touched):
--   auth.users, profiles, profile_contacts (accounts, usernames, referral codes/links, e-mail confirmation),
--   support_threads / support_messages / support agents / invitations, member_blocks, legal_acceptances,
--   member_payment_methods, payment_intents/provider events, admin_audit_log (a 'reset_system' row is added),
--   and the files in Storage (support-attachments): SQL must not delete storage objects, so uploaded proof
--   files stay orphaned in the bucket and can be removed from the Supabase dashboard if desired.
-- DELETE/UPDATE carry an explicit WHERE (Supabase enforces a WHERE clause on them).
-- The administrator's own session and account are never affected.

alter table public.admin_audit_log drop constraint if exists admin_audit_log_action_check;
alter table public.admin_audit_log
  add constraint admin_audit_log_action_check
  check (action in (
    'block', 'unblock', 'delete', 'move_position', 'promote_plan', 'demote_plan',
    'invite_admin', 'grant_admin', 'remove_admin', 'reset_system'
  ));

create or replace function public.admin_reset_system_to_zero(p_confirmation text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin uuid := public.assert_trustgift_admin();
  v_events bigint;
  v_entries bigint;
  v_queue bigint;
  v_audit bigint;
  v_activity bigint;
begin
  if p_confirmation is distinct from 'RESET ALL' then
    raise exception 'Type RESET ALL to confirm the system reset' using errcode = '22023';
  end if;

  lock table
    public.plan_boards,
    public.plan_board_centers,
    public.board_entries,
    public.board_events,
    public.plan_queue_members,
    public.plan_center_audit,
    public.plan_activity_events
  in access exclusive mode;

  -- Protective triggers (permanent FIFO rows, append-only audit) are lifted only inside this transaction.
  alter table public.plan_queue_members disable trigger plan_queue_members_guard;
  alter table public.plan_center_audit disable trigger plan_center_audit_no_change;

  delete from public.board_events where true;
  get diagnostics v_events = row_count;
  delete from public.board_entries where true;
  get diagnostics v_entries = row_count;
  delete from public.plan_queue_members where true;
  get diagnostics v_queue = row_count;
  delete from public.plan_center_audit where true;
  get diagnostics v_audit = row_count;
  delete from public.plan_activity_events where true;
  get diagnostics v_activity = row_count;

  alter table public.plan_queue_members enable trigger plan_queue_members_guard;
  alter table public.plan_center_audit enable trigger plan_center_audit_no_change;

  update public.plan_board_centers
  set center_user_id = null,
      center_username = null,
      entries_this_cycle = 0,
      completed_cycles = 0,
      center_points = 0,
      updated_at = now()
  where true;

  update public.plan_boards
  set center_user_id = null,
      center_username = null,
      entries_this_cycle = 0,
      completed_cycles = 0,
      center_points = 0,
      active_center_number = 1,
      is_unlocked = (plan_key = 'bronze'),
      updated_at = now()
  where true;

  insert into public.admin_audit_log (admin_id, action, details)
  values (
    v_admin,
    'reset_system',
    jsonb_build_object(
      'board_events', v_events,
      'board_entries', v_entries,
      'queue_members', v_queue,
      'center_audit', v_audit,
      'plan_activity_events', v_activity
    )
  );

  return jsonb_build_object(
    'ok', true,
    'board_events', v_events,
    'board_entries', v_entries,
    'queue_members', v_queue,
    'center_audit', v_audit,
    'plan_activity_events', v_activity
  );
end;
$$;

revoke all on function public.admin_reset_system_to_zero(text) from public, anon;
grant execute on function public.admin_reset_system_to_zero(text) to authenticated;
