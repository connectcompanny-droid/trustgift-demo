-- TRUSTGIFT: the active FIFO queue and the completed cycle history are separate views.
--
--   * Active FIFO (tg_fifo_state, fifo_queue, fifo_total): only rows of public.plan_queue_members
--     with completed_at and removed_at null, whose profile exists and is not blocked.
--   * History (completed_cycles_history): every row with completed_at set, one per finished cycle,
--     with its old queue number. Rows are still never deleted.
--   * Re-entry: a new row with queue_number = MAX + 1 (tg_place_confirmed_member, unchanged).
--     A member can hold only one active row per plan.
-- Builds on 20261212100000. Safe to run again.

lock table
  public.plan_boards,
  public.plan_board_centers,
  public.board_entries,
  public.board_events,
  public.plan_queue_members,
  public.plan_activity_events
in share row exclusive mode;

-- An administrator demotion ends a queue row without completing a cycle.
alter table public.plan_queue_members add column if not exists removed_at timestamptz;

update public.plan_queue_members as q
set removed_at = coalesce(a.rejected_at, now())
from public.plan_activity_events as a
where a.id = q.activity_id and a.entry_status = 'rejected'
  and q.completed_at is null and q.removed_at is null;

create or replace function public.tg_release_queue_row_on_rejection()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.plan_queue_members
  set removed_at = now()
  where plan_key = new.plan_key and user_id = new.user_id
    and completed_at is null and removed_at is null;
  return new;
end;
$$;

revoke all on function public.tg_release_queue_row_on_rejection() from public, anon, authenticated;

drop trigger if exists release_queue_row_on_rejection on public.plan_activity_events;
create trigger release_queue_row_on_rejection
after update of entry_status on public.plan_activity_events
for each row when (old.entry_status = 'confirmed' and new.entry_status = 'rejected')
execute function public.tg_release_queue_row_on_rejection();

-- ---------------------------------------------------------------------------
-- One active row per member and plan. Triggers (not a unique index) so that older data with two
-- paid entries for the same member is kept and both can still complete.
-- ---------------------------------------------------------------------------
create or replace function public.tg_reject_duplicate_active_queue_row()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1 from public.plan_queue_members as q
    where q.plan_key = new.plan_key and q.user_id = new.user_id
      and q.completed_at is null and q.removed_at is null
  ) then
    raise exception 'The member already holds a position in this plan';
  end if;
  return new;
end;
$$;

revoke all on function public.tg_reject_duplicate_active_queue_row() from public, anon, authenticated;

drop trigger if exists reject_duplicate_active_queue_row on public.plan_queue_members;
create trigger reject_duplicate_active_queue_row
before insert on public.plan_queue_members
for each row when (new.completed_at is null)
execute function public.tg_reject_duplicate_active_queue_row();

-- Refuse the request itself, so nobody pays for an entry that cannot be approved.
create or replace function public.tg_reject_request_while_queued()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1 from public.plan_queue_members as q
    where q.plan_key = new.plan_key and q.user_id = new.user_id
      and q.completed_at is null and q.removed_at is null
  ) then
    raise exception 'This account already has an active position or beneficiary in this plan';
  end if;
  return new;
end;
$$;

revoke all on function public.tg_reject_request_while_queued() from public, anon, authenticated;

drop trigger if exists reject_request_while_queued on public.plan_activity_events;
create trigger reject_request_while_queued
before insert on public.plan_activity_events
for each row when (new.event_type = 'entry_requested' and new.entry_status = 'pending')
execute function public.tg_reject_request_while_queued();

-- ---------------------------------------------------------------------------
-- Eligible for the next beneficiary seat: active rows only.
-- ---------------------------------------------------------------------------
create or replace function public.tg_center_eligible_queue(p_plan_key text)
returns table (entry_id uuid, user_id uuid, username text, queue_order bigint)
language sql
stable
security definer
set search_path = ''
as $$
  select q.id, q.user_id, q.username, q.queue_number::bigint
  from public.plan_queue_members as q
  where q.plan_key = p_plan_key
    and q.beneficiary_started_at is null
    and q.completed_at is null
    and q.removed_at is null
    and not exists (
      select 1 from public.plan_board_centers as b
      where b.plan_key = q.plan_key and b.center_user_id = q.user_id
    )
    and exists (select 1 from public.profiles as p where p.id = q.user_id)
    and not public.is_member_blocked(q.user_id);
$$;

revoke all on function public.tg_center_eligible_queue(text) from public, anon, authenticated;

-- The ACTIVE FIFO line of a plan.
create or replace function public.tg_fifo_state(p_plan_key text)
returns table (
  queue_number integer, user_id uuid, username text, role_status text,
  assigned_center smallint, assigned_cycle integer, assigned_slot smallint,
  approved_at timestamptz, activity_id uuid
)
language sql
stable
security definer
set search_path = ''
as $$
  with head as (
    select min(e.queue_order) as n from public.tg_center_eligible_queue(p_plan_key) as e
  )
  select q.queue_number, q.user_id, q.username,
         case
           when q.beneficiary_started_at is not null then 'center'
           when q.queue_number = (select n from head) then 'next_in_line'
           else 'in_line'
         end,
         case
           when q.beneficiary_started_at is not null then coalesce(
             (select c.center_number from public.plan_board_centers as c
               where c.plan_key = q.plan_key and c.center_user_id = q.user_id), q.beneficiary_center)
           else en.center_number
         end,
         case when q.beneficiary_started_at is null then en.cycle_number end,
         case when q.beneficiary_started_at is null then en.slot_number end,
         q.approved_at, q.activity_id
  from public.plan_queue_members as q
  left join lateral (
    select e.center_number, e.cycle_number, e.slot_number
    from public.board_entries as e
    where e.plan_key = q.plan_key
      and ((q.activity_id is not null and e.activity_id = q.activity_id)
           or (q.activity_id is null and e.user_id = q.user_id))
    order by e.cycle_number desc
    limit 1
  ) as en on true
  where q.plan_key = p_plan_key
    and q.completed_at is null
    and q.removed_at is null
    and exists (select 1 from public.profiles as p where p.id = q.user_id)
    and not public.is_member_blocked(q.user_id)
  order by q.queue_number;
$$;

revoke all on function public.tg_fifo_state(text) from public, anon, authenticated;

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

  -- The beneficiary keeps its old queue number in history and leaves the active line. A seat filled
  -- by the account-deletion replacement has no beneficiary stamp: take the member's oldest active row.
  update public.plan_queue_members
  set completed_at = now(), completed_center = c.center_number, completed_cycle = c.completed_cycles + 1,
      beneficiary_started_at = coalesce(beneficiary_started_at, now()),
      beneficiary_center = coalesce(beneficiary_center, c.center_number)
  where id = (
    select q.id from public.plan_queue_members as q
    where q.plan_key = c.plan_key and q.user_id = c.center_user_id
      and q.completed_at is null and q.removed_at is null
    order by (q.beneficiary_started_at is null), q.queue_number
    limit 1
  );

  update public.plan_board_centers
  set completed_cycles = completed_cycles + 1,
      entries_this_cycle = 0,
      center_points = 0,
      center_user_id = null,
      center_username = null,
      updated_at = now()
  where plan_key = c.plan_key and center_number = c.center_number;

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

-- ---------------------------------------------------------------------------
-- Repair: a closed cycle whose beneficiary row was never stamped leaves the active line now.
-- Then every vacant beneficiary seat is filled from the cleaned queue.
-- ---------------------------------------------------------------------------
do $$
declare
  ev record;
  p record;
begin
  for ev in
    select e.plan_key, e.center_number, e.cycle_number, e.center_user_id, e.created_at
    from public.board_events as e
    where e.event_kind = 'complete' and e.center_user_id is not null
    order by e.created_at, e.id
  loop
    update public.plan_queue_members
    set beneficiary_started_at = coalesce(beneficiary_started_at, ev.created_at),
        beneficiary_center = ev.center_number,
        completed_at = ev.created_at,
        completed_center = ev.center_number,
        completed_cycle = ev.cycle_number
    where id = (
      select q.id from public.plan_queue_members as q
      where q.plan_key = ev.plan_key and q.user_id = ev.center_user_id
        and q.completed_at is null and q.removed_at is null
        and q.approved_at <= ev.created_at
        and not exists (
          select 1 from public.plan_board_centers as seat
          where seat.plan_key = q.plan_key and seat.center_user_id = q.user_id
        )
        and not exists (
          select 1 from public.plan_queue_members as done
          where done.plan_key = ev.plan_key and done.user_id = ev.center_user_id
            and done.completed_center = ev.center_number and done.completed_cycle = ev.cycle_number
        )
      order by (q.beneficiary_started_at is null), q.queue_number
      limit 1
    );
  end loop;

  for p in select b.plan_key from public.plan_boards as b order by b.plan_key loop
    perform 1 from public.plan_boards where plan_key = p.plan_key for update;
    perform 1 from public.plan_board_centers where plan_key = p.plan_key order by center_number for update;
    perform public.tg_fill_vacant_beneficiaries(p.plan_key);
    perform public.tg_sync_plan_board_legacy(p.plan_key);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- get_boards_state: active fifo_queue / fifo_total, completed_cycles_history, and a member record
-- that always follows the active row.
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
      'fifo_total', (select count(*)::integer from public.tg_fifo_state(board.plan_key)),
      'fifo_queue', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'queue_number', f.queue_number,
            'username', regexp_replace(f.username, '^@', ''),
            'role_status', f.role_status,
            'assigned_center', f.assigned_center,
            'assigned_cycle', f.assigned_cycle,
            'assigned_slot', f.assigned_slot,
            'approved_at', f.approved_at,
            'is_current_user', f.user_id = (select auth.uid())
          ) order by f.queue_number
        )
        from public.tg_fifo_state(board.plan_key) as f
      ), '[]'::jsonb),
      'completed_cycles_history', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'queue_number', done.queue_number,
            'username', regexp_replace(done.username, '^@', ''),
            'center_number', done.completed_center,
            'cycle_number', done.completed_cycle,
            'completed_at', extract(epoch from done.completed_at) * 1000,
            'status', 'completed',
            'is_current_user', done.user_id = (select auth.uid())
          ) order by done.completed_at, done.queue_number
        )
        from public.plan_queue_members as done
        where done.plan_key = board.plan_key and done.completed_at is not null
      ), '[]'::jsonb),
      'completed_centers', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'center_number', ev.center_number,
            'cycle_number', ev.cycle_number,
            'beneficiary', regexp_replace(coalesce(ev.center_username, ''), '^@', ''),
            'received_points', ev.received_points,
            'completed_at', extract(epoch from ev.created_at) * 1000,
            'donors', (
              select coalesce(jsonb_agg(
                jsonb_build_object('place_number', en.slot_number, 'username', regexp_replace(en.username, '^@', ''))
                order by en.slot_number), '[]'::jsonb)
              from public.board_entries as en
              where en.plan_key = ev.plan_key and en.center_number = ev.center_number
                and en.cycle_number = ev.cycle_number
            )
          ) order by ev.created_at, ev.id
        )
        from public.board_events as ev
        where ev.plan_key = board.plan_key and ev.event_kind = 'complete'
      ), '[]'::jsonb),
      'member', jsonb_build_object(
        'permanent_queue_number', me.queue_number,
        'current_queue_position', me.role_status,
        'assigned_center', me.assigned_center,
        'status', me.role_status,
        'donations_sent', coalesce((
          select jsonb_agg(
            jsonb_build_object(
              'activity_id', a.id,
              'amount', board.entry_amount,
              'confirmed_at', a.confirmed_at,
              'center_number', (select en.center_number from public.board_entries as en where en.activity_id = a.id limit 1)
            ) order by a.confirmed_at desc nulls last
          )
          from public.plan_activity_events as a
          where a.user_id = (select auth.uid()) and a.plan_key = board.plan_key
            and a.event_type = 'entry_requested' and a.entry_status = 'confirmed'
        ), '[]'::jsonb),
        'donations_received', coalesce((
          select jsonb_agg(r.item order by r.created_at desc)
          from (
            select ev.created_at,
                   jsonb_build_object(
                     'from', regexp_replace(coalesce(ev.participant_username, ''), '^@', ''),
                     'amount', ev.received_points,
                     'center_number', ev.center_number,
                     'cycle_number', ev.cycle_number,
                     'received_at', ev.created_at
                   ) as item
            from public.board_events as ev
            where ev.plan_key = board.plan_key and ev.event_kind = 'entry'
              and ev.center_user_id = (select auth.uid())
            order by ev.created_at desc
            limit 100
          ) as r
        ), '[]'::jsonb),
        'transactions', coalesce((
          select jsonb_agg(t.item order by t.created_at desc)
          from (
            select a.created_at,
                   jsonb_build_object(
                     'activity_id', a.id,
                     'status', a.entry_status,
                     'amount', board.entry_amount,
                     'requested_at', a.created_at,
                     'confirmed_at', a.confirmed_at,
                     'rejected_at', a.rejected_at
                   ) as item
            from public.plan_activity_events as a
            where a.user_id = (select auth.uid()) and a.plan_key = board.plan_key
              and a.event_type = 'entry_requested'
            order by a.created_at desc
            limit 50
          ) as t
        ), '[]'::jsonb)
      ),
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
          and (
            entry.cycle_number = current_center.completed_cycles + 1
            or (me.queue_number is not null and (
              me.activity_id is null or entry.activity_id is null or entry.activity_id = me.activity_id
            ))
          )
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
    and primary_center.center_number = 1
  left join lateral (
    select f.*
    from public.tg_fifo_state(board.plan_key) as f
    where f.user_id = (select auth.uid())
    order by (f.role_status <> 'center'), f.queue_number
    limit 1
  ) as me on true;
$$;

revoke all on function public.get_boards_state() from public, anon;
grant execute on function public.get_boards_state() to authenticated;

-- Verification (run manually):
--   select plan_key, queue_number, username, completed_at, removed_at
--   from public.plan_queue_members order by plan_key, queue_number;
--   select plan_key, user_id, count(*) from public.plan_queue_members
--   where completed_at is null and removed_at is null group by 1, 2 having count(*) > 1;
--   -- rows returned here are older double entries; new ones are refused.
