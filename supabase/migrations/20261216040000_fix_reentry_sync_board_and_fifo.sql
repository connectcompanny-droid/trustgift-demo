-- TRUSTGIFT: board re-entry must appear in the filling board AND in the FIFO line, atomically.
--
-- ROOT CAUSE. admin_reintegrate_member_in_board (20261215160000) only inserted a plan_queue_members row
-- (the FIFO line). The filling board is drawn from board_entries (one donor slot per member per cycle in the
-- filling center) and the center counters. tg_fifo_state looks for the member's board_entries row to
-- show its center/slot, so a re-entered member sat in the FIFO line with no slot in the board they were
-- supposed to be filling. Every normal entry goes through tg_place_confirmed_member, which writes the queue
-- row, the donor slot, the center counters and the board event in one step; re-entry skipped that path.
--
-- FIX.
--   1. admin_reintegrate_member_in_board now calls tg_place_confirmed_member, the single placement path:
--      * FIFO line: a new active row at the end (MAX(queue_number) + 1), nobody already waiting moves;
--      * filling board: the next donor slot of the filling center (or the beneficiary seat when that
--        center has none and nobody is ahead), center counters updated, the center closes at 10 as usual;
--      * tg_fill_vacant_beneficiaries / tg_sync_plan_board_legacy run inside it.
--      All in one transaction under the plan and center row locks, so both views change together or not
--      at all. No payment is recorded: the board event written for the slot is stored with sent_points = 0
--      and no plan_activity_events row exists. Completed-cycle history, tier and unlocks are untouched.
--      Duplicates are refused: an active FIFO row, a center seat or a current-cycle donor slot blocks it.
--   2. admin_approve_beneficiary_reentry still delegates to it (unchanged).
--   3. One-off repair of members re-entered with the old version (active FIFO row, no seat, no donor
--      slot in the current cycle): they get their donor slot in the filling center now.
-- Requires 20261215160000 and 20261216020000. Safe to run again.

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
  v_placed jsonb;
  v_event_id uuid;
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

  -- Same lock order as the other queue operations.
  perform pg_advisory_xact_lock(hashtext('plan_board'), hashtext(p_plan_key));
  perform pg_advisory_xact_lock(hashtext(p_user_id::text), hashtext(p_plan_key));
  perform 1 from public.plan_boards as board where board.plan_key = p_plan_key for update;
  perform 1 from public.plan_board_centers as center
  where center.plan_key = p_plan_key order by center.center_number for update;
  perform 1 from public.plan_queue_members as q where q.plan_key = p_plan_key for update;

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

  -- One placement path: FIFO row + donor slot (or seat) + counters + event + vacant-seat fill + legacy sync.
  v_placed := public.tg_place_confirmed_member(p_plan_key, p_user_id, '@' || target_name, null);

  -- Re-entry is free: the slot's board event must not read as a payment.
  select e.id into v_event_id
  from public.board_events as e
  where e.plan_key = p_plan_key
    and e.event_kind = 'entry'
    and e.activity_id is null
    and e.participant_username = '@' || target_name
  order by e.created_at desc, e.id desc
  limit 1;
  if v_event_id is not null then
    update public.board_events set sent_points = 0 where id = v_event_id;
  end if;

  select f.queue_number, f.role_status, f.assigned_center, f.assigned_slot
    into v_state
  from public.tg_fifo_state(p_plan_key) as f
  where f.user_id = p_user_id;

  insert into public.admin_audit_log (admin_id, action, target_user_id, target_username, details)
  values (
    administrator_id, 'reintegrate_board', p_user_id, target_name,
    jsonb_build_object(
      'plan_key', p_plan_key,
      'entry_number', (v_placed ->> 'queue_number')::integer,
      'live_position', v_state.queue_number,
      'role_status', v_state.role_status,
      'role', v_placed ->> 'role',
      'center_number', v_state.assigned_center,
      'slot_number', coalesce(v_state.assigned_slot, (v_placed ->> 'slot_number')::integer),
      'cycle_closed', (v_placed ->> 'cycle_closed')::boolean,
      'zero_payment', true
    )
  );

  return jsonb_build_object(
    'plan_key', p_plan_key,
    'entry_number', (v_placed ->> 'queue_number')::integer,
    'live_position', v_state.queue_number,
    'role', v_placed ->> 'role',
    'role_status', v_state.role_status,
    'center_number', v_state.assigned_center,
    'slot_number', coalesce(v_state.assigned_slot, (v_placed ->> 'slot_number')::integer)
  );
end;
$$;

revoke all on function public.admin_reintegrate_member_in_board(uuid, text) from public, anon;
grant execute on function public.admin_reintegrate_member_in_board(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- One-off repair: members re-entered with the previous version are in the FIFO line but have no donor
-- slot. Give each one the next donor slot of the filling center. Rows that are beneficiaries, rows backed
-- by a payment request, and members who already hold a slot are never touched.
-- ---------------------------------------------------------------------------
create or replace function public.tg_repair_reentry_donor_slots(p_plan_key text)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  board_record public.plan_boards%rowtype;
  center_record public.plan_board_centers%rowtype;
  q record;
  v_cycle integer;
  v_slot integer;
  v_received numeric;
  v_event_id uuid;
  v_fixed integer := 0;
begin
  select * into board_record from public.plan_boards where plan_key = p_plan_key for update;
  if not found then
    return 0;
  end if;
  perform 1 from public.plan_board_centers as c
  where c.plan_key = p_plan_key order by c.center_number for update;

  for q in
    select m.id, m.user_id, m.username
    from public.plan_queue_members as m
    where m.plan_key = p_plan_key
      and m.completed_at is null and m.removed_at is null
      and m.activity_id is null
      and m.beneficiary_started_at is null
      and exists (
        select 1 from public.plan_queue_members as done
        where done.plan_key = m.plan_key and done.user_id = m.user_id and done.completed_at is not null
      )
      and not exists (
        select 1 from public.plan_board_centers as c
        where c.plan_key = m.plan_key and c.center_user_id = m.user_id
      )
      and not exists (
        select 1
        from public.board_entries as e
        join public.plan_board_centers as c
          on c.plan_key = e.plan_key and c.center_number = e.center_number
         and e.cycle_number = c.completed_cycles + 1
        where e.plan_key = m.plan_key and e.user_id = m.user_id
      )
    order by m.approved_at, m.queue_number, m.id
  loop
    select * into center_record
    from public.plan_board_centers as c
    where c.plan_key = p_plan_key and c.center_number = board_record.active_center_number;

    -- A filling center without a beneficiary or already full cannot take a donor: leave the row for
    -- the normal waterfall (it becomes a beneficiary candidate) and stop.
    exit when center_record.center_user_id is null or center_record.entries_this_cycle >= 10;

    v_cycle := center_record.completed_cycles + 1;
    v_slot := center_record.entries_this_cycle + 1;
    v_received := board_record.center_reward / 10.0;

    insert into public.board_entries (plan_key, center_number, cycle_number, slot_number, user_id, username, activity_id)
    values (p_plan_key, center_record.center_number, v_cycle, v_slot, q.user_id, q.username, null);

    update public.plan_board_centers
    set entries_this_cycle = v_slot, center_points = center_points + v_received, updated_at = now()
    where plan_key = p_plan_key and center_number = center_record.center_number
    returning * into center_record;

    insert into public.board_events (
      plan_key, center_number, activity_id, event_kind, cycle_number, entry_order,
      participant_username, center_username, center_user_id, sent_points, received_points
    ) values (
      p_plan_key, center_record.center_number, null, 'entry', v_cycle, v_slot,
      q.username, center_record.center_username, center_record.center_user_id, 0, v_received
    );

    perform public.tg_audit_center(p_plan_key, center_record.center_number, v_cycle, 'donor_validated',
      q.user_id, v_slot, jsonb_build_object('source', 'reentry_repair', 'queue_member_id', q.id));

    v_fixed := v_fixed + 1;
    if v_slot = 10 then
      perform public.tg_close_center_cycle(p_plan_key, center_record.center_number);
      exit;
    end if;
  end loop;

  if v_fixed > 0 then
    perform public.tg_fill_vacant_beneficiaries(p_plan_key);
    perform public.tg_sync_plan_board_legacy(p_plan_key);
  end if;
  return v_fixed;
end;
$$;

revoke all on function public.tg_repair_reentry_donor_slots(text) from public, anon, authenticated;

do $$
declare
  v_plan text;
begin
  foreach v_plan in array array['bronze', 'silver', 'gold', 'platinum', 'palladium'] loop
    perform public.tg_repair_reentry_donor_slots(v_plan);
  end loop;
end;
$$;
