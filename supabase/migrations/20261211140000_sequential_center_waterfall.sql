-- TRUSTGIFT: sequential "waterfall" filling of the 3 centers of a plan.
--
-- Business rule: only ONE center of a plan receives donors at a time, in the cyclic order
-- 1 -> 2 -> 3 -> 1 ... Center 2 starts only when Center 1 reached 10/10 (cycle closed), Center 3 only
-- when Center 2 reached 10/10, and after Center 3 the order restarts at Center 1.
--   * plan_boards.active_center_number is the single center in state FILLING.
--   * every other center is WAITING_TURN (0/10 of its next cycle, beneficiary may already be set).
--   * the 10th validated donor closes the active center atomically, assigns its next beneficiary
--     from the plan FIFO queue and unlocks the next center (assigning its beneficiary if vacant).
-- Donor slots are always slot_number = validated donors + 1 (1..10), the beneficiary never sits
-- in a donor slot of its own center, every donor credits center_reward / 10.
-- Serialisation: tg_place_confirmed_member locks the plan_boards row, then the 3 center rows.
--
-- FIFO queue change: it now lists every validated entry (also of closed cycles) that has not yet
-- received as beneficiary, so the donors of a closed center feed the next beneficiary seats.
-- Entries of cycles that were already closed before this migration are marked as consumed.

lock table
  public.plan_boards,
  public.plan_board_centers,
  public.board_entries,
  public.board_events,
  public.plan_activity_events
in share row exclusive mode;

alter table public.plan_boards
  add column if not exists active_center_number smallint not null default 1;

do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.plan_boards'::regclass
      and conname = 'plan_boards_active_center_number_check'
  ) then
    alter table public.plan_boards
      add constraint plan_boards_active_center_number_check check (active_center_number between 1 and 3);
  end if;
end;
$$;

-- Legacy: entries of already closed cycles belong to the past, they must not feed the new queue.
update public.board_entries as e
set beneficiary_assigned_at = coalesce(e.beneficiary_assigned_at, now())
from public.plan_board_centers as c
where c.plan_key = e.plan_key and c.center_number = e.center_number
  and e.cycle_number between 1 and c.completed_cycles
  and e.beneficiary_assigned_at is null;

-- FIFO queue: oldest validated entries that never received as beneficiary.
create or replace function public.tg_center_eligible_queue(p_plan_key text)
returns table (entry_id uuid, user_id uuid, username text, queue_order bigint)
language sql
stable
security definer
set search_path = ''
as $$
  select e.id, e.user_id, e.username,
         row_number() over (order by e.created_at asc, e.id asc)
  from public.board_entries as e
  where e.plan_key = p_plan_key
    and e.beneficiary_assigned_at is null
    and not exists (
      select 1 from public.plan_board_centers as b
      where b.plan_key = e.plan_key and b.center_user_id = e.user_id
    )
    and not public.is_member_blocked(e.user_id);
$$;

revoke all on function public.tg_center_eligible_queue(text) from public, anon, authenticated;

-- Fill every vacant beneficiary seat of the plan from the FIFO queue, active center first.
create or replace function public.tg_fill_vacant_beneficiaries(p_plan_key text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_active smallint;
  v_center smallint;
begin
  select active_center_number into v_active from public.plan_boards where plan_key = p_plan_key;
  loop
    select c.center_number into v_center
    from public.plan_board_centers as c
    where c.plan_key = p_plan_key and c.center_user_id is null
    order by ((c.center_number - v_active + 3) % 3), c.center_number
    limit 1;
    exit when v_center is null;
    exit when not exists (select 1 from public.tg_center_eligible_queue(p_plan_key));
    exit when public.tg_assign_next_beneficiary(p_plan_key, v_center) is null;
  end loop;
end;
$$;

revoke all on function public.tg_fill_vacant_beneficiaries(text) from public, anon, authenticated;

-- Close the ACTIVE center (10 distinct validated donors) and unlock the next one in the sequence.
create or replace function public.tg_close_center_cycle(p_plan_key text, p_center_number smallint)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  c public.plan_board_centers%rowtype;
  v_donors integer;
  v_new_username text;
  v_next smallint;
begin
  select * into c
  from public.plan_board_centers
  where plan_key = p_plan_key and center_number = p_center_number
  for update;
  if not found then
    raise exception 'Unknown center';
  end if;

  select count(distinct e.user_id)::integer into v_donors
  from public.board_entries as e
  where e.plan_key = c.plan_key and e.center_number = c.center_number
    and e.cycle_number = c.completed_cycles + 1;
  if c.entries_this_cycle <> 10 or v_donors <> 10 then
    raise exception 'A center closes only with 10 distinct validated donors (found %)', v_donors;
  end if;
  if exists (
    select 1 from public.board_entries as e
    where e.plan_key = c.plan_key and e.center_number = c.center_number
      and e.cycle_number = c.completed_cycles + 1 and e.user_id = c.center_user_id
  ) then
    raise exception 'The beneficiary cannot be one of its own donors';
  end if;

  v_next := (c.center_number % 3) + 1;

  perform public.tg_audit_center(c.plan_key, c.center_number, c.completed_cycles + 1, 'cycle_closed',
    c.center_user_id, null,
    jsonb_build_object('donors', v_donors, 'center_points', c.center_points, 'next_center', v_next));

  update public.plan_board_centers
  set completed_cycles = completed_cycles + 1,
      entries_this_cycle = 0,
      center_points = 0,
      center_user_id = null,
      center_username = null,
      updated_at = now()
  where plan_key = c.plan_key and center_number = c.center_number;

  -- The next center of the sequence starts filling; vacant seats come from the FIFO queue.
  update public.plan_boards set active_center_number = v_next, updated_at = now()
  where plan_key = c.plan_key;
  perform public.tg_fill_vacant_beneficiaries(c.plan_key);

  select center_username into v_new_username
  from public.plan_board_centers
  where plan_key = c.plan_key and center_number = c.center_number;

  insert into public.board_events (
    plan_key, center_number, event_kind, cycle_number, center_username, center_user_id,
    next_center_username, received_points
  ) values (
    c.plan_key, c.center_number, 'complete', c.completed_cycles + 1, c.center_username,
    c.center_user_id, v_new_username, c.center_points
  );
end;
$$;

revoke all on function public.tg_close_center_cycle(text, smallint) from public, anon, authenticated;

-- Place one validated member: sequential waterfall.
create or replace function public.tg_place_confirmed_member(
  p_plan_key text, p_user_id uuid, p_username text, p_activity_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  board_record public.plan_boards%rowtype;
  center_record public.plan_board_centers%rowtype;
  v_cycle integer;
  v_slot integer;
  v_count integer;
  v_last integer;
  v_received numeric;
  v_closed boolean := false;
  v_role text;
begin
  -- Plan-wide lock first, then the 3 centers in a fixed order: approvals queue up, never race.
  select * into board_record from public.plan_boards where plan_key = p_plan_key for update;
  if not found then
    raise exception 'The plan does not exist';
  end if;
  perform 1 from public.plan_board_centers as c
  where c.plan_key = p_plan_key order by c.center_number for update;

  if exists (
    select 1 from public.plan_board_centers as c
    where c.plan_key = p_plan_key and c.center_user_id = p_user_id
  ) or exists (
    select 1
    from public.board_entries as e
    join public.plan_board_centers as c
      on c.plan_key = e.plan_key and c.center_number = e.center_number
     and e.cycle_number = c.completed_cycles + 1
    where e.plan_key = p_plan_key and e.user_id = p_user_id
  ) then
    raise exception 'The member already holds a position in this plan';
  end if;

  perform public.tg_fill_vacant_beneficiaries(p_plan_key);

  -- The ONLY center allowed to receive this member is the one in state FILLING.
  select * into center_record
  from public.plan_board_centers as c
  where c.plan_key = p_plan_key and c.center_number = board_record.active_center_number;

  if center_record.entries_this_cycle >= 10 then
    raise exception 'The filling center is already complete';
  end if;

  if center_record.center_user_id is null then
    -- Nobody is waiting in the queue: the new member becomes the beneficiary of the filling center.
    if center_record.entries_this_cycle <> 0 then
      raise exception 'A center without a beneficiary cannot hold donor positions';
    end if;
    update public.plan_board_centers
    set center_user_id = p_user_id, center_username = p_username, updated_at = now()
    where plan_key = p_plan_key and center_number = center_record.center_number;
    perform public.tg_audit_center(p_plan_key, center_record.center_number,
      center_record.completed_cycles + 1, 'beneficiary_assigned', p_user_id, null,
      jsonb_build_object('source', 'new_member', 'activity_id', p_activity_id));
    v_role := 'beneficiary';
  else
    v_cycle := center_record.completed_cycles + 1;
    v_slot := center_record.entries_this_cycle + 1;
    select count(*)::integer, coalesce(max(e.slot_number), 0)
      into v_count, v_last
    from public.board_entries as e
    where e.plan_key = p_plan_key and e.center_number = center_record.center_number
      and e.cycle_number = v_cycle;
    if v_count <> center_record.entries_this_cycle or v_last <> center_record.entries_this_cycle then
      raise exception 'The filling center positions are not contiguous';
    end if;

    v_received := board_record.center_reward / 10.0;
    insert into public.board_entries (plan_key, center_number, cycle_number, slot_number, user_id, username, activity_id)
    values (p_plan_key, center_record.center_number, v_cycle, v_slot, p_user_id, p_username, p_activity_id);

    update public.plan_board_centers
    set entries_this_cycle = v_slot, center_points = center_points + v_received, updated_at = now()
    where plan_key = p_plan_key and center_number = center_record.center_number
    returning * into center_record;

    insert into public.board_events (
      plan_key, center_number, activity_id, event_kind, cycle_number, entry_order,
      participant_username, center_username, center_user_id, sent_points, received_points
    ) values (
      p_plan_key, center_record.center_number, p_activity_id, 'entry', v_cycle, v_slot,
      p_username, center_record.center_username, center_record.center_user_id,
      board_record.entry_amount, v_received
    );

    perform public.tg_audit_center(p_plan_key, center_record.center_number, v_cycle, 'donor_validated',
      p_user_id, v_slot, jsonb_build_object('activity_id', p_activity_id, 'sequence', 'waterfall'));
    v_role := 'donor';

    if v_slot = 10 then
      perform public.tg_close_center_cycle(p_plan_key, center_record.center_number);
      v_closed := true;
    end if;
  end if;

  perform public.tg_sync_plan_board_legacy(p_plan_key);
  return jsonb_build_object(
    'role', v_role,
    'center_number', center_record.center_number,
    'slot_number', case when v_role = 'donor' then v_slot end,
    'cycle_closed', v_closed
  );
end;
$$;

revoke all on function public.tg_place_confirmed_member(text, uuid, text, uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- Idempotent clean-up: consolidate donors that were spread over several centers.
-- Entries are replayed in chronological order (created_at, id) into the FILLING center
-- (1 -> 2 -> 3); a center that reaches 10 closes and the next one starts. A donor is only
-- skipped to the next center when it is the beneficiary of the filling center.
-- Plans where only Center 1 holds donors are left untouched.
-- ---------------------------------------------------------------------------
do $$
declare
  p record;
  v_ids uuid[];
  v_id uuid;
  v_user uuid;
  v_username text;
  v_act uuid;
  v_active smallint;
  v_try integer;
  v_target public.plan_board_centers%rowtype;
  v_slot integer;
begin
  for p in
    select b.plan_key
    from public.plan_boards as b
    where exists (
      select 1 from public.plan_board_centers as c
      where c.plan_key = b.plan_key and c.center_number > 1 and c.entries_this_cycle > 0
    )
    order by b.plan_key
  loop
    perform 1 from public.plan_boards where plan_key = p.plan_key for update;
    perform 1 from public.plan_board_centers where plan_key = p.plan_key order by center_number for update;

    select array_agg(e.id order by e.created_at, e.id) into v_ids
    from public.board_entries as e
    join public.plan_board_centers as c
      on c.plan_key = e.plan_key and c.center_number = e.center_number
     and e.cycle_number = c.completed_cycles + 1
    where e.plan_key = p.plan_key;

    -- Park all active donors on distinct negative cycles (dodges the unique slot index).
    update public.board_entries as e
    set cycle_number = -o.ord::integer
    from unnest(v_ids) with ordinality as o(entry_id, ord)
    where e.id = o.entry_id;

    update public.plan_board_centers
    set entries_this_cycle = 0, center_points = 0, updated_at = now()
    where plan_key = p.plan_key;
    update public.plan_boards set active_center_number = 1 where plan_key = p.plan_key;

    foreach v_id in array v_ids loop
      select user_id, username, activity_id into v_user, v_username, v_act
      from public.board_entries where id = v_id;

      v_target := null;
      select active_center_number into v_active from public.plan_boards where plan_key = p.plan_key;
      for v_try in 0..2 loop
        select * into v_target
        from public.plan_board_centers as c
        where c.plan_key = p.plan_key
          and c.center_number = ((v_active - 1 + v_try) % 3) + 1
          and c.entries_this_cycle < 10
          and c.center_user_id is not null
          and c.center_user_id <> v_user;
        exit when found;
      end loop;
      if v_target.center_number is null then
        raise exception 'Cannot consolidate plan %: no center can receive the entry %', p.plan_key, v_id;
      end if;

      v_slot := v_target.entries_this_cycle + 1;
      update public.board_entries
      set center_number = v_target.center_number,
          cycle_number = v_target.completed_cycles + 1,
          slot_number = v_slot
      where id = v_id;
      update public.plan_board_centers
      set entries_this_cycle = v_slot
      where plan_key = p.plan_key and center_number = v_target.center_number;
      perform public.tg_recount_center(p.plan_key, v_target.center_number);
      perform public.tg_audit_center(p.plan_key, v_target.center_number, v_target.completed_cycles + 1,
        'donor_moved', v_user, v_slot, jsonb_build_object('reason', 'sequential_waterfall_cleanup'));

      if v_slot = 10 then
        perform public.tg_close_center_cycle(p.plan_key, v_target.center_number);
      end if;
    end loop;

    perform public.tg_fill_vacant_beneficiaries(p.plan_key);
    perform public.tg_recount_center(p.plan_key, 1::smallint);
    perform public.tg_recount_center(p.plan_key, 2::smallint);
    perform public.tg_recount_center(p.plan_key, 3::smallint);
    perform public.tg_sync_entry_events(p.plan_key);
    perform public.tg_sync_plan_board_legacy(p.plan_key);
  end loop;
end;
$$;

-- The filling center of an untouched plan is the lowest center that is not full.
update public.plan_boards as b
set active_center_number = coalesce((
  select c.center_number
  from public.plan_board_centers as c
  where c.plan_key = b.plan_key and c.entries_this_cycle < 10
  order by c.center_number
  limit 1
), 1)
where not exists (
  select 1 from public.plan_board_centers as c2
  where c2.plan_key = b.plan_key and c2.center_number > 1 and c2.entries_this_cycle > 0
) and b.active_center_number = 1;

-- ---------------------------------------------------------------------------
-- get_boards_state: adds active_center_number and, per center, sequence_state
-- (filling | waiting_turn | completed), is_active_center. Everything else is unchanged.
-- ---------------------------------------------------------------------------
create or replace function public.get_boards_state()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(
    jsonb_build_object(
      'plan_key', board.plan_key,
      'plan_name', board.plan_name,
      'entry_amount', board.entry_amount,
      'center_reward', board.center_reward,
      'active_center_number', board.active_center_number,
      'sequence_rule', 'sequential_waterfall',
      'center_user_id', primary_center.center_user_id,
      'center_username', coalesce(primary_center.center_username, ''),
      'is_current_center', exists (
        select 1
        from public.plan_board_centers as current_center
        where current_center.plan_key = board.plan_key
          and current_center.center_user_id = (select auth.uid())
      ),
      'entries_this_cycle', primary_center.entries_this_cycle,
      'completed_cycles', primary_center.completed_cycles,
      'center_points', primary_center.center_points,
      'gifts_received_count', coalesce((
        select count(*)::integer
        from public.board_events as gift
        where gift.plan_key = board.plan_key
          and gift.center_number = primary_center.center_number
          and gift.cycle_number = primary_center.completed_cycles + 1
          and gift.center_user_id = primary_center.center_user_id
          and gift.event_kind = 'entry'
          and gift.received_points > 0
      ), 0),
      'beneficiary_queue', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'order', queue.queue_order,
            'username', regexp_replace(queue.username, '^@', ''),
            'is_current_user', queue.user_id = (select auth.uid())
          ) order by queue.queue_order
        )
        from public.tg_center_eligible_queue(board.plan_key) as queue
        where queue.queue_order <= 10
      ), '[]'::jsonb),
      'next_eligible_beneficiary', (
        select regexp_replace(queue.username, '^@', '')
        from public.tg_center_eligible_queue(board.plan_key) as queue
        order by queue.queue_order
        limit 1
      ),
      'is_unlocked', public.member_can_access_plan(board.plan_key),
      'my_contribution', coalesce((
        select count(*)::numeric * board.entry_amount
        from public.plan_activity_events as request
        where request.user_id = (select auth.uid())
          and request.plan_key = board.plan_key
          and request.event_type = 'entry_requested'
          and request.entry_status = 'confirmed'
      ), 0),
      'my_credits', coalesce((
        select sum(event.received_points)
        from public.board_events as event
        where event.plan_key = board.plan_key
          and event.event_kind = 'entry'
          and event.center_user_id = (select auth.uid())
      ), 0),
      'my_entry_request', (
        select jsonb_build_object(
          'status', request.entry_status,
          'requested_at', request.created_at,
          'confirmed_at', request.confirmed_at,
          'rejected_at', request.rejected_at
        )
        from public.plan_activity_events as request
        where request.user_id = (select auth.uid())
          and request.plan_key = board.plan_key
          and request.event_type = 'entry_requested'
        order by request.created_at desc, request.id desc
        limit 1
      ),
      'my_position', (
        select jsonb_build_object(
          'cycle_number', entry.cycle_number,
          'slot_number', entry.slot_number,
          'center_number', entry.center_number,
          'is_current_cycle', entry.cycle_number = current_center.completed_cycles + 1
        )
        from public.board_entries as entry
        join public.plan_board_centers as current_center
          on current_center.plan_key = entry.plan_key
          and current_center.center_number = entry.center_number
        where entry.plan_key = board.plan_key
          and entry.user_id = (select auth.uid())
        order by entry.created_at desc, entry.id desc
        limit 1
      ),
      'entries', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'slot_number', entry.slot_number,
            'username', regexp_replace(entry.username, '^@', ''),
            'created_at', entry.created_at,
            'is_current_user', entry.user_id = (select auth.uid()),
            'status', case
              when entry.user_id = (select auth.uid()) then 'validated'
              else 'in_line'
            end
          ) order by entry.slot_number asc
        )
        from public.board_entries as entry
        where entry.plan_key = board.plan_key
          and entry.center_number = primary_center.center_number
          and entry.cycle_number = primary_center.completed_cycles + 1
      ), '[]'::jsonb),
      'centers', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'center_number', center.center_number,
            'sequence_state', case
              when center.center_number = board.active_center_number then 'filling'
              when center.entries_this_cycle >= 10 then 'completed'
              else 'waiting_turn'
            end,
            'is_active_center', center.center_number = board.active_center_number,
            'center_user_id', center.center_user_id,
            'center_username', coalesce(center.center_username, ''),
            'cycle_number', center.completed_cycles + 1,
            'cycle_status', case when center.center_user_id is null then 'awaiting_beneficiary' else 'open' end,
            'beneficiary_user_id', center.center_user_id,
            'beneficiary_username', coalesce(regexp_replace(center.center_username, '^@', ''), ''),
            'beneficiary_unique_id', case
              when center.center_user_id is null then ''
              else upper(substr(replace(center.center_user_id::text, '-', ''), 1, 8))
            end,
            'validated_donors_count', center.entries_this_cycle,
            'donor_slots_total', 10,
            'next_eligible_beneficiary', (
              select regexp_replace(queue.username, '^@', '')
              from public.tg_center_eligible_queue(center.plan_key) as queue
              where not exists (
                select 1 from public.board_entries as own
                where own.plan_key = center.plan_key
                  and own.center_number = center.center_number
                  and own.cycle_number = center.completed_cycles + 1
                  and own.user_id = queue.user_id
              )
              order by queue.queue_order
              limit 1
            ),
            'is_current_center', center.center_user_id = (select auth.uid()),
            'entries_this_cycle', center.entries_this_cycle,
            'completed_cycles', center.completed_cycles,
            'center_points', center.center_points,
            'gifts_received_count', coalesce((
              select count(*)::integer
              from public.board_events as gift
              where gift.plan_key = center.plan_key
                and gift.center_number = center.center_number
                and gift.cycle_number = center.completed_cycles + 1
                and gift.center_user_id = center.center_user_id
                and gift.event_kind = 'entry'
                and gift.received_points > 0
            ), 0),
            'entries', coalesce((
              select jsonb_agg(
                jsonb_build_object(
                  'slot_number', entry.slot_number,
                  'username', regexp_replace(entry.username, '^@', ''),
                  'created_at', entry.created_at,
                  'is_current_user', entry.user_id = (select auth.uid()),
                  'status', case
                    when entry.user_id = (select auth.uid()) then 'validated'
                    else 'in_line'
                  end
                ) order by entry.slot_number asc
              )
              from public.board_entries as entry
              where entry.plan_key = center.plan_key
                and entry.center_number = center.center_number
                and entry.cycle_number = center.completed_cycles + 1
            ), '[]'::jsonb),
            'positions', (
              select jsonb_agg(
                jsonb_build_object(
                  'place_number', place.place_number,
                  'username', coalesce(regexp_replace(entry.username, '^@', ''), ''),
                  'created_at', entry.created_at,
                  'is_current_user', coalesce(entry.user_id = (select auth.uid()), false),
                  'status', case
                    when entry.id is null then 'available'
                    when entry.user_id = (select auth.uid()) then 'validated'
                    else 'in_line'
                  end
                ) order by place.place_number
              )
              from generate_series(1, 10) as place(place_number)
              left join public.board_entries as entry
                on entry.plan_key = center.plan_key
                and entry.center_number = center.center_number
                and entry.cycle_number = center.completed_cycles + 1
                and entry.slot_number = place.place_number
            ),
            'fifo_queue', coalesce((
              select jsonb_agg(
                jsonb_build_object(
                  'order', entry.slot_number,
                  'username', regexp_replace(entry.username, '^@', ''),
                  'is_current_user', entry.user_id = (select auth.uid()),
                  'status', case
                    when entry.user_id = (select auth.uid()) then 'validated'
                    else 'in_line'
                  end
                ) order by entry.slot_number asc
              )
              from public.board_entries as entry
              where entry.plan_key = center.plan_key
                and entry.center_number = center.center_number
                and entry.cycle_number = center.completed_cycles + 1
            ), '[]'::jsonb)
          ) order by center.center_number
        )
        from public.plan_board_centers as center
        where center.plan_key = board.plan_key
      ), '[]'::jsonb),
      'history', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'type', event.event_kind,
            'cycle', event.cycle_number,
            'order', event.entry_order,
            'participant', event.participant_username,
            'center', event.center_username,
            'center_number', event.center_number,
            'nextCenter', event.next_center_username,
            'boardName', event.unlocked_board_name,
            'sentPoints', event.sent_points,
            'receivedPoints', event.received_points,
            'timestamp', extract(epoch from event.created_at) * 1000
          ) order by event.created_at asc, event.id asc
        )
        from public.board_events as event
        where event.plan_key = board.plan_key
      ), '[]'::jsonb)
    ) order by board.entry_amount asc
  ), '[]'::jsonb)
  from public.plan_boards as board
  join public.plan_board_centers as primary_center
    on primary_center.plan_key = board.plan_key
    and primary_center.center_number = 1;
$$;

revoke all on function public.get_boards_state() from public, anon;
grant execute on function public.get_boards_state() to authenticated;

-- ---------------------------------------------------------------------------
-- Verification (run manually): at most ONE center per plan has donors... except the one filling.
--   select b.plan_key, b.active_center_number, c.center_number, c.entries_this_cycle
--   from public.plan_boards b join public.plan_board_centers c using (plan_key)
--   order by 1, 3;
-- ---------------------------------------------------------------------------
