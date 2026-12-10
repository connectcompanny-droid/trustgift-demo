create or replace function public.repack_active_plan_after_member_delete(p_plan_key text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  overflowing_plan text;
begin
  create temporary table if not exists pg_temp.admin_member_reassignment (
    entry_id uuid primary key,
    activity_id uuid,
    plan_key text not null,
    previous_center_number smallint not null,
    previous_cycle_number integer not null,
    previous_slot_number integer not null,
    active_order integer not null,
    target_center_number smallint not null,
    target_cycle_number integer not null,
    target_slot_number integer not null,
    target_center_user_id uuid,
    target_center_username text,
    member_username text not null,
    entry_amount numeric not null,
    center_reward numeric not null
  ) on commit drop;

  truncate table pg_temp.admin_member_reassignment;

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
    where entry.plan_key = p_plan_key
  )
  select plan_key
    into overflowing_plan
  from ranked_active_entries
  where active_order > 30
  limit 1;

  if overflowing_plan is not null then
    raise exception 'Plan % has more than 30 active positions; account deletion would break the center queues',
      overflowing_plan;
  end if;

  insert into pg_temp.admin_member_reassignment (
    entry_id,
    activity_id,
    plan_key,
    previous_center_number,
    previous_cycle_number,
    previous_slot_number,
    active_order,
    target_center_number,
    target_cycle_number,
    target_slot_number,
    target_center_user_id,
    target_center_username,
    member_username,
    entry_amount,
    center_reward
  )
  select
    active.entry_id,
    active.activity_id,
    active.plan_key,
    active.previous_center_number,
    active.previous_cycle_number,
    active.previous_slot_number,
    active.active_order,
    target_center.center_number,
    target_center.completed_cycles + 1,
    ((active.active_order - 1) % 10 + 1)::integer,
    target_center.center_user_id,
    target_center.center_username,
    active.member_username,
    board.entry_amount,
    board.center_reward
  from (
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
      )::integer as active_order,
      entry.username as member_username
    from public.board_entries as entry
    join public.plan_board_centers as current_center
      on current_center.plan_key = entry.plan_key
      and current_center.center_number = entry.center_number
      and entry.cycle_number = current_center.completed_cycles + 1
    where entry.plan_key = p_plan_key
  ) as active
  join public.plan_board_centers as target_center
    on target_center.plan_key = active.plan_key
    and target_center.center_number = ((active.active_order - 1) / 10 + 1)::smallint
  join public.plan_boards as board on board.plan_key = active.plan_key;

  update public.board_entries as entry
  set cycle_number = -assignment.active_order
  from pg_temp.admin_member_reassignment as assignment
  where entry.id = assignment.entry_id;

  update public.board_events as event
  set center_number = assignment.target_center_number,
      cycle_number = assignment.target_cycle_number,
      entry_order = assignment.target_slot_number,
      participant_username = assignment.member_username,
      center_username = assignment.target_center_username,
      center_user_id = assignment.target_center_user_id,
      sent_points = assignment.entry_amount,
      received_points = assignment.center_reward / 10.0
  from pg_temp.admin_member_reassignment as assignment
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
  from pg_temp.admin_member_reassignment as assignment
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
    and center.plan_key = p_plan_key;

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
    and center.plan_key = p_plan_key;
end;
$$;

revoke all on function public.repack_active_plan_after_member_delete(text) from public, anon, authenticated;

create or replace function public.repack_before_auth_user_delete()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  affected_plan record;
  affected_center record;
  replacement record;
  member_username text;
begin
  select profile.username
    into member_username
  from public.profiles as profile
  where profile.id = old.id;

  create temporary table if not exists pg_temp.admin_member_affected_plans (
    plan_key text primary key
  ) on commit drop;
  create temporary table if not exists pg_temp.admin_member_affected_beneficiaries (
    plan_key text not null,
    center_number smallint not null,
    primary key (plan_key, center_number)
  ) on commit drop;

  truncate table pg_temp.admin_member_affected_plans;
  truncate table pg_temp.admin_member_affected_beneficiaries;

  insert into pg_temp.admin_member_affected_plans (plan_key)
  select request.plan_key
  from public.plan_activity_events as request
  where request.user_id = old.id
  union
  select entry.plan_key
  from public.board_entries as entry
  where entry.user_id = old.id
  union
  select center.plan_key
  from public.plan_board_centers as center
  where center.center_user_id = old.id
  union
  select event.plan_key
  from public.board_events as event
  where event.center_user_id = old.id;

  insert into pg_temp.admin_member_affected_beneficiaries (plan_key, center_number)
  select center.plan_key, center.center_number
  from public.plan_board_centers as center
  join pg_temp.admin_member_affected_plans as affected
    on affected.plan_key = center.plan_key
  where center.center_user_id = old.id;

  perform 1
  from public.plan_activity_events as request
  where request.user_id = old.id
  order by request.id
  for update;

  perform 1
  from public.plan_boards as board
  join pg_temp.admin_member_affected_plans as affected
    on affected.plan_key = board.plan_key
  order by board.plan_key
  for update of board;

  perform 1
  from public.plan_board_centers as center
  join pg_temp.admin_member_affected_plans as affected
    on affected.plan_key = center.plan_key
  order by center.plan_key, center.center_number
  for update of center;

  perform 1
  from public.board_entries as entry
  join pg_temp.admin_member_affected_plans as affected
    on affected.plan_key = entry.plan_key
  join public.plan_board_centers as center
    on center.plan_key = entry.plan_key
    and center.center_number = entry.center_number
    and center.completed_cycles + 1 = entry.cycle_number
  order by entry.plan_key, entry.center_number, entry.slot_number
  for update of entry;

  delete from public.board_events as event
  using public.board_entries as entry
  where entry.user_id = old.id
    and event.event_kind = 'entry'
    and event.plan_key = entry.plan_key
    and event.center_number = entry.center_number
    and event.cycle_number = entry.cycle_number
    and event.entry_order = entry.slot_number;

  update public.board_events as event
  set participant_username = case
        when lower(regexp_replace(coalesce(event.participant_username, ''), '^@', '')) = lower(coalesce(member_username, ''))
          then 'Deleted member'
        else event.participant_username
      end,
      center_username = case
        when event.center_user_id = old.id
          or lower(regexp_replace(coalesce(event.center_username, ''), '^@', '')) = lower(coalesce(member_username, ''))
          then 'Deleted member'
        else event.center_username
      end,
      next_center_username = case
        when lower(regexp_replace(coalesce(event.next_center_username, ''), '^@', '')) = lower(coalesce(member_username, ''))
          then 'Deleted member'
        else event.next_center_username
      end,
      center_user_id = case when event.center_user_id = old.id then null else event.center_user_id end
  where event.center_user_id = old.id
     or lower(regexp_replace(coalesce(event.participant_username, ''), '^@', '')) = lower(coalesce(member_username, ''))
     or lower(regexp_replace(coalesce(event.center_username, ''), '^@', '')) = lower(coalesce(member_username, ''))
     or lower(regexp_replace(coalesce(event.next_center_username, ''), '^@', '')) = lower(coalesce(member_username, ''));

  delete from public.board_entries
  where user_id = old.id;

  update public.plan_board_centers
  set center_user_id = null,
      center_username = null,
      entries_this_cycle = 0,
      center_points = 0,
      updated_at = now()
  where center_user_id = old.id;

  for affected_plan in
    select plan_key
    from pg_temp.admin_member_affected_plans
    order by plan_key
  loop
    perform public.repack_active_plan_after_member_delete(affected_plan.plan_key);

    for affected_center in
      select center.center_number
      from public.plan_board_centers as center
      where center.plan_key = affected_plan.plan_key
        and center.entries_this_cycle > 0
        and center.center_user_id is null
      order by center.center_number
      for update
    loop
      select entry.id, entry.user_id, entry.username
        into replacement
      from public.board_entries as entry
      join public.plan_board_centers as center
        on center.plan_key = entry.plan_key
        and center.center_number = entry.center_number
        and entry.cycle_number = center.completed_cycles + 1
      where entry.plan_key = affected_plan.plan_key
        and entry.center_number = affected_center.center_number
        and not exists (
          select 1
          from public.plan_board_centers as existing_beneficiary
          where existing_beneficiary.plan_key = entry.plan_key
            and existing_beneficiary.center_user_id = entry.user_id
        )
      order by entry.slot_number, entry.created_at, entry.id
      limit 1
      for update of entry;

      if not found then
        raise exception 'Could not reassign the beneficiary for plan % center % from its FIFO queue',
          affected_plan.plan_key,
          affected_center.center_number;
      end if;

      update public.plan_board_centers
      set center_user_id = replacement.user_id,
          center_username = replacement.username,
          center_points = 0,
          updated_at = now()
      where plan_key = affected_plan.plan_key
        and center_number = affected_center.center_number;

      delete from public.board_entries
      where id = replacement.id;
    end loop;

    perform public.repack_active_plan_after_member_delete(affected_plan.plan_key);

    if exists (
      select 1
      from public.plan_board_centers as center
      where center.plan_key = affected_plan.plan_key
        and center.entries_this_cycle > 0
        and center.center_user_id is null
    ) then
      raise exception 'Plan % still has active positions without a beneficiary after account deletion',
        affected_plan.plan_key;
    end if;
  end loop;

  return old;
end;
$$;

revoke all on function public.repack_before_auth_user_delete() from public, anon, authenticated;

drop trigger if exists repack_centers_before_auth_user_delete on auth.users;
create trigger repack_centers_before_auth_user_delete
before delete on auth.users
for each row
execute function public.repack_before_auth_user_delete();

create or replace function public.admin_member_deletion_ready()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select to_regprocedure('public.repack_active_plan_after_member_delete(text)') is not null
     and exists (
       select 1
       from pg_catalog.pg_trigger as trigger_record
       where trigger_record.tgrelid = 'auth.users'::regclass
         and trigger_record.tgname = 'repack_centers_before_auth_user_delete'
         and not trigger_record.tgisinternal
     );
$$;

revoke all on function public.admin_member_deletion_ready() from public, anon, authenticated;
grant execute on function public.admin_member_deletion_ready() to service_role;
