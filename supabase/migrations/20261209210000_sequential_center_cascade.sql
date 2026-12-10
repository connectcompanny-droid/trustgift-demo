lock table
  public.plan_boards,
  public.plan_board_centers,
  public.board_entries,
  public.board_events,
  public.plan_activity_events
in share row exclusive mode;

do $$
declare
  overflowing_plan text;
begin
  with ranked_active_entries as (
    select
      entry.plan_key,
      row_number() over (
        partition by entry.plan_key
        order by entry.created_at, entry.id
      ) as active_order
    from public.board_entries as entry
    join public.plan_board_centers as center
      on center.plan_key = entry.plan_key
      and center.center_number = entry.center_number
      and entry.cycle_number = center.completed_cycles + 1
  )
  select plan_key
    into overflowing_plan
  from ranked_active_entries
  where active_order > 30
  limit 1;

  if overflowing_plan is not null then
    raise exception 'Plan % has more than 30 active center positions; refusing to reorder inconsistent data',
      overflowing_plan;
  end if;
end;
$$;

drop table if exists pg_temp.sequential_center_reassignment;
create temporary table sequential_center_reassignment
on commit drop
as
with ranked_active_entries as (
  select
    entry.id as entry_id,
    entry.activity_id,
    entry.plan_key,
    entry.center_number as previous_center_number,
    entry.cycle_number as previous_cycle_number,
    entry.slot_number as previous_slot_number,
    row_number() over (
      partition by entry.plan_key
      order by entry.created_at, entry.id
    )::integer as active_order
  from public.board_entries as entry
  join public.plan_board_centers as current_center
    on current_center.plan_key = entry.plan_key
    and current_center.center_number = entry.center_number
    and entry.cycle_number = current_center.completed_cycles + 1
)
select
  active.entry_id,
  active.activity_id,
  active.plan_key,
  active.previous_center_number,
  active.previous_cycle_number,
  active.previous_slot_number,
  active.active_order,
  target_center.center_number as target_center_number,
  target_center.completed_cycles + 1 as target_cycle_number,
  ((active.active_order - 1) % 10 + 1)::integer as target_slot_number,
  target_center.center_user_id as target_center_user_id,
  target_center.center_username as target_center_username,
  board.entry_amount,
  board.center_reward
from ranked_active_entries as active
join public.plan_board_centers as target_center
  on target_center.plan_key = active.plan_key
  and target_center.center_number = ((active.active_order - 1) / 10 + 1)::smallint
join public.plan_boards as board on board.plan_key = active.plan_key;

do $$
declare
  missing_beneficiary_plan text;
begin
  select plan_key
    into missing_beneficiary_plan
  from pg_temp.sequential_center_reassignment
  where target_center_user_id is null
  limit 1;

  if missing_beneficiary_plan is not null then
    raise exception 'Plan % has active positions without a center beneficiary; refusing to reorder inconsistent data',
      missing_beneficiary_plan;
  end if;
end;
$$;

update public.board_entries as entry
set cycle_number = -assignment.active_order
from pg_temp.sequential_center_reassignment as assignment
where entry.id = assignment.entry_id;

update public.board_events as event
set center_number = assignment.target_center_number,
    cycle_number = assignment.target_cycle_number,
    entry_order = assignment.target_slot_number,
    center_username = assignment.target_center_username,
    center_user_id = assignment.target_center_user_id,
    sent_points = assignment.entry_amount,
    received_points = assignment.center_reward / 10.0
from pg_temp.sequential_center_reassignment as assignment
where event.event_kind = 'entry'
  and event.plan_key = assignment.plan_key
  and (
    (assignment.activity_id is not null and event.activity_id = assignment.activity_id)
    or (
      assignment.activity_id is null
      and event.center_number = assignment.previous_center_number
      and event.cycle_number = assignment.previous_cycle_number
      and event.entry_order = assignment.previous_slot_number
    )
  );

update public.board_entries as entry
set center_number = assignment.target_center_number,
    cycle_number = assignment.target_cycle_number,
    slot_number = assignment.target_slot_number
from pg_temp.sequential_center_reassignment as assignment
where entry.id = assignment.entry_id;

update public.plan_board_centers as center
set entries_this_cycle = (
      select count(*)::integer
      from public.board_entries as entry
      where entry.plan_key = center.plan_key
        and entry.center_number = center.center_number
        and entry.cycle_number = center.completed_cycles + 1
    ),
    center_points = (
      select count(*)::numeric * board.center_reward / 10.0
      from public.board_entries as entry
      where entry.plan_key = center.plan_key
        and entry.center_number = center.center_number
        and entry.cycle_number = center.completed_cycles + 1
    ),
    updated_at = now()
from public.plan_boards as board
where center.plan_key = board.plan_key
;

update public.plan_boards as board
set center_user_id = center.center_user_id,
    center_username = center.center_username,
    entries_this_cycle = center.entries_this_cycle,
    completed_cycles = center.completed_cycles,
    center_points = center.center_points,
    updated_at = now()
from public.plan_board_centers as center
where center.plan_key = board.plan_key
  and center.center_number = 1;

create or replace function public.confirm_plan_entry(p_activity_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  administrator_id uuid := auth.uid();
  request_user_id uuid;
  request_plan_key text;
  request_record public.plan_activity_events%rowtype;
  board_record public.plan_boards%rowtype;
  center_record public.plan_board_centers%rowtype;
  member_username text;
  proof_path text;
  previous_plan_key text;
  cycle_number integer;
  next_slot integer;
  existing_slot_count integer;
  last_slot_number integer;
  received_points numeric;
begin
  if administrator_id is null
     or not coalesce((auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true', false) then
    raise exception 'Only a TrustGift administrator can accept plan entries';
  end if;

  select request.user_id, request.plan_key
    into request_user_id, request_plan_key
  from public.plan_activity_events as request
  where request.id = p_activity_id
    and request.event_type = 'entry_requested'
    and request.entry_status = 'pending';

  if not found then
    return false;
  end if;

  perform pg_advisory_xact_lock(hashtext(request_user_id::text), hashtext(request_plan_key));

  select * into request_record
  from public.plan_activity_events
  where id = p_activity_id
    and event_type = 'entry_requested'
    and entry_status = 'pending'
  for update;

  if not found then
    return false;
  end if;

  if request_record.usdt_address is null then
    return false;
  end if;

  select object.name into proof_path
  from public.plan_activity_events as proof
  join storage.objects as object
    on object.bucket_id = 'support-attachments'
    and object.name = proof.attachment_path
  where proof.user_id = request_record.user_id
    and proof.plan_key = request_record.plan_key
    and proof.event_type = 'attachment_submitted'
  order by proof.created_at desc, proof.id desc
  limit 1;

  if proof_path is null then
    return false;
  end if;

  previous_plan_key := case request_record.plan_key
    when 'silver' then 'bronze'
    when 'gold' then 'silver'
    when 'platinum' then 'gold'
    when 'palladium' then 'platinum'
    else null
  end;

  if previous_plan_key is not null and not exists (
    select 1
    from public.plan_activity_events as previous_entry
    where previous_entry.user_id = request_record.user_id
      and previous_entry.plan_key = previous_plan_key
      and previous_entry.event_type = 'entry_requested'
      and previous_entry.entry_status = 'confirmed'
  ) then
    return false;
  end if;

  if exists (
    select 1
    from public.plan_board_centers as center
    where center.plan_key = request_record.plan_key
      and center.center_user_id = request_record.user_id
  ) or exists (
    select 1
    from public.board_entries as entry
    join public.plan_board_centers as center
      on center.plan_key = entry.plan_key
      and center.center_number = entry.center_number
      and center.completed_cycles + 1 = entry.cycle_number
    where entry.plan_key = request_record.plan_key
      and entry.user_id = request_record.user_id
  ) then
    return false;
  end if;

  select '@' || profile.username into member_username
  from public.profiles as profile
  where profile.id = request_record.user_id;

  if member_username is null then
    raise exception 'The member profile is unavailable';
  end if;

  select * into board_record
  from public.plan_boards
  where plan_key = request_record.plan_key
  for update;

  if not found then
    return false;
  end if;

  select * into center_record
  from public.plan_board_centers as center
  where center.plan_key = request_record.plan_key
    and center.entries_this_cycle < 10
  order by center.center_number asc
  limit 1
  for update;

  if not found then
    raise exception 'All centers are full but the current sequential cycle was not reset';
  end if;

  if center_record.center_user_id is null then
    if center_record.entries_this_cycle <> 0 then
      raise exception 'The selected center has positions but no beneficiary';
    end if;

    update public.plan_board_centers
    set center_user_id = request_record.user_id,
        center_username = member_username,
        updated_at = now()
    where plan_key = center_record.plan_key
      and center_number = center_record.center_number;
  else
    cycle_number := center_record.completed_cycles + 1;
    next_slot := center_record.entries_this_cycle + 1;

    select count(*)::integer, coalesce(max(entry.slot_number), 0)
      into existing_slot_count, last_slot_number
    from public.board_entries as entry
    where entry.plan_key = center_record.plan_key
      and entry.center_number = center_record.center_number
      and entry.cycle_number = cycle_number;

    if existing_slot_count <> center_record.entries_this_cycle
       or last_slot_number <> center_record.entries_this_cycle then
      raise exception 'The selected center positions are not contiguous';
    end if;

    received_points := board_record.center_reward / 10.0;

    insert into public.board_entries (
      plan_key,
      center_number,
      cycle_number,
      slot_number,
      user_id,
      username,
      activity_id
    ) values (
      request_record.plan_key,
      center_record.center_number,
      cycle_number,
      next_slot,
      request_record.user_id,
      member_username,
      request_record.id
    );

    update public.plan_board_centers
    set entries_this_cycle = next_slot,
        center_points = center_points + received_points,
        updated_at = now()
    where plan_key = center_record.plan_key
      and center_number = center_record.center_number
    returning * into center_record;

    insert into public.board_events (
      plan_key,
      center_number,
      activity_id,
      event_kind,
      cycle_number,
      entry_order,
      participant_username,
      center_username,
      center_user_id,
      sent_points,
      received_points
    ) values (
      request_record.plan_key,
      center_record.center_number,
      request_record.id,
      'entry',
      cycle_number,
      next_slot,
      member_username,
      center_record.center_username,
      center_record.center_user_id,
      board_record.entry_amount,
      received_points
    );

    if next_slot = 10 and not exists (
      select 1
      from public.plan_board_centers as center
      where center.plan_key = request_record.plan_key
        and center.entries_this_cycle < 10
    ) then
      insert into public.board_events (
        plan_key,
        center_number,
        event_kind,
        cycle_number,
        center_username,
        center_user_id,
        next_center_username,
        received_points
      )
      select
        center.plan_key,
        center.center_number,
        'complete',
        center.completed_cycles + 1,
        center.center_username,
        center.center_user_id,
        first_entry.username,
        center.center_points
      from public.plan_board_centers as center
      join public.board_entries as first_entry
        on first_entry.plan_key = center.plan_key
        and first_entry.center_number = center.center_number
        and first_entry.cycle_number = center.completed_cycles + 1
        and first_entry.slot_number = 1
      where center.plan_key = request_record.plan_key;

      update public.plan_board_centers as center
      set center_user_id = first_entry.user_id,
          center_username = first_entry.username,
          entries_this_cycle = 0,
          completed_cycles = center.completed_cycles + 1,
          center_points = 0,
          updated_at = now()
      from public.board_entries as first_entry
      where first_entry.plan_key = center.plan_key
        and first_entry.center_number = center.center_number
        and first_entry.cycle_number = center.completed_cycles + 1
        and first_entry.slot_number = 1
        and center.plan_key = request_record.plan_key;
    end if;
  end if;

  update public.plan_boards as board
  set center_user_id = center.center_user_id,
      center_username = center.center_username,
      entries_this_cycle = center.entries_this_cycle,
      completed_cycles = center.completed_cycles,
      center_points = center.center_points,
      updated_at = now()
  from public.plan_board_centers as center
  where center.plan_key = board.plan_key
    and center.center_number = 1
    and board.plan_key = request_record.plan_key;

  update public.plan_activity_events
  set entry_status = 'confirmed',
      confirmed_at = now(),
      confirmed_by = administrator_id
  where id = request_record.id
    and entry_status = 'pending';

  if not found then
    raise exception 'The entry request changed before it could be accepted';
  end if;

  return true;
end;
$$;

revoke all on function public.confirm_plan_entry(uuid) from public, anon;
grant execute on function public.confirm_plan_entry(uuid) to authenticated;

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
            'center_user_id', center.center_user_id,
            'center_username', coalesce(center.center_username, ''),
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
