insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'support-attachments',
  'support-attachments',
  false,
  8388608,
  array['image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf']
)
on conflict (id) do update
set public = excluded.public,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Users upload their own support attachments" on storage.objects;
create policy "Users upload their own support attachments"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'support-attachments'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

create or replace function public.member_can_access_plan(p_plan_key text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select auth.uid() is not null
    and case p_plan_key
      when 'bronze' then true
      when 'silver' then exists (
        select 1
        from public.plan_activity_events as request
        where request.user_id = (select auth.uid())
          and request.plan_key = 'bronze'
          and request.event_type = 'entry_requested'
          and request.entry_status = 'confirmed'
      )
      when 'gold' then exists (
        select 1
        from public.plan_activity_events as request
        where request.user_id = (select auth.uid())
          and request.plan_key = 'silver'
          and request.event_type = 'entry_requested'
          and request.entry_status = 'confirmed'
      )
      when 'platinum' then exists (
        select 1
        from public.plan_activity_events as request
        where request.user_id = (select auth.uid())
          and request.plan_key = 'gold'
          and request.event_type = 'entry_requested'
          and request.entry_status = 'confirmed'
      )
      when 'palladium' then exists (
        select 1
        from public.plan_activity_events as request
        where request.user_id = (select auth.uid())
          and request.plan_key = 'platinum'
          and request.event_type = 'entry_requested'
          and request.entry_status = 'confirmed'
      )
      else false
    end;
$$;

revoke all on function public.member_can_access_plan(text) from public, anon;
grant execute on function public.member_can_access_plan(text) to authenticated;

drop policy if exists "Members can record their own plan activity" on public.plan_activity_events;
create policy "Members can record their own plan activity"
  on public.plan_activity_events for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and public.member_can_access_plan(plan_key)
    and (
      (
        event_type = 'plan_selected'
        and attachment_path is null
        and attachment_name is null
        and attachment_mime is null
        and entry_status is null
        and confirmed_at is null
        and confirmed_by is null
      )
      or (
        event_type = 'entry_requested'
        and attachment_path is null
        and attachment_name is null
        and attachment_mime is null
        and entry_status = 'pending'
        and confirmed_at is null
        and confirmed_by is null
        and rejected_at is null
        and rejected_by is null
      )
      or (
        event_type = 'attachment_submitted'
        and attachment_path like (select auth.uid())::text || '/%'
        and attachment_name is not null
        and attachment_mime in ('image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf')
        and entry_status is null
        and confirmed_at is null
        and confirmed_by is null
        and rejected_at is null
        and rejected_by is null
      )
    )
  );

create or replace function public.get_boards_state()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_agg(
    jsonb_build_object(
      'plan_key', b.plan_key,
      'plan_name', b.plan_name,
      'entry_amount', b.entry_amount,
      'center_reward', b.center_reward,
      'center_username', coalesce(b.center_username, ''),
      'is_current_center', coalesce(b.center_user_id = (select auth.uid()), false),
      'entries_this_cycle', b.entries_this_cycle,
      'completed_cycles', b.completed_cycles,
      'center_points', b.center_points,
      'is_unlocked', public.member_can_access_plan(b.plan_key),
      'my_entry_request', (
        select jsonb_build_object(
          'status', request.entry_status,
          'requested_at', request.created_at,
          'confirmed_at', request.confirmed_at,
          'rejected_at', request.rejected_at
        )
        from public.plan_activity_events as request
        where request.user_id = (select auth.uid())
          and request.plan_key = b.plan_key
          and request.event_type = 'entry_requested'
        order by request.created_at desc, request.id desc
        limit 1
      ),
      'my_position', (
        select jsonb_build_object(
          'cycle_number', entry.cycle_number,
          'slot_number', entry.slot_number,
          'is_current_cycle', entry.cycle_number = b.completed_cycles + 1
        )
        from public.board_entries as entry
        where entry.plan_key = b.plan_key
          and entry.user_id = (select auth.uid())
        order by entry.cycle_number desc, entry.slot_number desc
        limit 1
      ),
      'entries', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'slot_number', entry.slot_number,
            'username', entry.username,
            'created_at', entry.created_at,
            'is_current_user', entry.user_id = (select auth.uid())
          ) order by entry.slot_number asc
        )
        from public.board_entries as entry
        where entry.plan_key = b.plan_key
          and entry.cycle_number = b.completed_cycles + 1
      ), '[]'::jsonb),
      'history', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'type', event.event_kind,
            'cycle', event.cycle_number,
            'order', event.entry_order,
            'participant', event.participant_username,
            'center', event.center_username,
            'nextCenter', event.next_center_username,
            'boardName', event.unlocked_board_name,
            'sentPoints', event.sent_points,
            'receivedPoints', event.received_points,
            'timestamp', extract(epoch from event.created_at) * 1000
          ) order by event.created_at asc
        )
        from public.board_events as event
        where event.plan_key = b.plan_key
      ), '[]'::jsonb)
    )
    order by b.entry_amount asc
  )
  from public.plan_boards as b;
$$;

revoke all on function public.get_boards_state() from public, anon;
grant execute on function public.get_boards_state() to authenticated;

create or replace function public.confirm_plan_entry(p_activity_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  administrator_id uuid := auth.uid();
  v_req record;
  v_board record;
  v_member_username text;
  v_next_slot integer;
  v_cycle integer;
  v_received numeric;
  v_next_plan_key text;
  v_next_plan_name text;
  v_previous_plan_key text;
  v_first_slot_user_id uuid;
  v_first_slot_username text;
begin
  if administrator_id is null
     or not coalesce((auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true', false) then
    raise exception 'Only the platform owner can accept plan entries';
  end if;

  select * into v_req
  from public.plan_activity_events
  where id = p_activity_id
    and event_type = 'entry_requested'
    and entry_status = 'pending'
  for update;

  if not found then
    return false;
  end if;

  if not exists (
    select 1
    from public.plan_activity_events as submitted_file
    where submitted_file.user_id = v_req.user_id
      and submitted_file.plan_key = v_req.plan_key
      and submitted_file.event_type = 'attachment_submitted'
  ) then
    return false;
  end if;

  v_previous_plan_key := case v_req.plan_key
    when 'silver' then 'bronze'
    when 'gold' then 'silver'
    when 'platinum' then 'gold'
    when 'palladium' then 'platinum'
    else null
  end;

  if v_previous_plan_key is not null and not exists (
    select 1
    from public.plan_activity_events as previous_entry
    where previous_entry.user_id = v_req.user_id
      and previous_entry.plan_key = v_previous_plan_key
      and previous_entry.event_type = 'entry_requested'
      and previous_entry.entry_status = 'confirmed'
  ) then
    return false;
  end if;

  select '@' || username into v_member_username
  from public.profiles
  where id = v_req.user_id;

  if v_member_username is null then
    v_member_username := '@member-' || left(v_req.user_id::text, 6);
  end if;

  select * into v_board
  from public.plan_boards
  where plan_key = v_req.plan_key
  for update;

  if not found then
    return false;
  end if;

  v_cycle := v_board.completed_cycles + 1;

  if v_board.center_user_id is null then
    update public.plan_boards
    set center_user_id = v_req.user_id,
        center_username = v_member_username,
        updated_at = now()
    where plan_key = v_board.plan_key;
  else
    v_next_slot := v_board.entries_this_cycle + 1;
    v_received := case when v_next_slot <= 4 then v_board.center_reward / 4.0 else 0 end;

    insert into public.board_entries (plan_key, cycle_number, slot_number, user_id, username, activity_id)
    values (v_board.plan_key, v_cycle, v_next_slot, v_req.user_id, v_member_username, p_activity_id);

    insert into public.board_events (
      plan_key, event_kind, cycle_number, entry_order, participant_username, center_username, sent_points, received_points
    ) values (
      v_board.plan_key, 'entry', v_cycle, v_next_slot, v_member_username, v_board.center_username, v_board.entry_amount, v_received
    );

    update public.plan_boards
    set entries_this_cycle = v_next_slot,
        center_points = center_points + v_received,
        updated_at = now()
    where plan_key = v_board.plan_key;

    if v_next_slot >= 10 then
      select user_id, username into v_first_slot_user_id, v_first_slot_username
      from public.board_entries
      where plan_key = v_board.plan_key
        and cycle_number = v_cycle
        and slot_number = 1;

      insert into public.board_events (
        plan_key, event_kind, cycle_number, center_username, next_center_username, received_points
      ) values (
        v_board.plan_key, 'complete', v_cycle, v_board.center_username, v_first_slot_username, v_board.center_points + v_received
      );

      update public.plan_boards
      set center_user_id = v_first_slot_user_id,
          center_username = v_first_slot_username,
          entries_this_cycle = 0,
          completed_cycles = completed_cycles + 1,
          center_points = 0,
          updated_at = now()
      where plan_key = v_board.plan_key;
    end if;
  end if;

  update public.plan_activity_events
  set entry_status = 'confirmed',
      confirmed_at = now(),
      confirmed_by = administrator_id
  where id = p_activity_id;

  v_next_plan_key := case v_req.plan_key
    when 'bronze' then 'silver'
    when 'silver' then 'gold'
    when 'gold' then 'platinum'
    when 'platinum' then 'palladium'
    else null
  end;

  if v_next_plan_key is not null then
    select plan_name into v_next_plan_name
    from public.plan_boards
    where plan_key = v_next_plan_key;

    update public.plan_boards
    set is_unlocked = true,
        updated_at = now()
    where plan_key = v_next_plan_key;

    insert into public.board_events (
      plan_key, event_kind, cycle_number, participant_username, center_username, unlocked_board_name
    ) values (
      v_board.plan_key, 'advance', v_cycle, v_member_username, v_member_username, v_next_plan_name
    );
  end if;

  return true;
end;
$$;

revoke all on function public.confirm_plan_entry(uuid) from public, anon;
grant execute on function public.confirm_plan_entry(uuid) to authenticated;

create or replace function public.member_workflows_ready()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    to_regclass('public.profile_contacts') is not null
    and to_regclass('public.support_threads') is not null
    and to_regclass('public.support_messages') is not null
    and to_regclass('public.member_payment_methods') is not null
    and to_regclass('public.payment_intents') is not null
    and to_regclass('public.plan_activity_events') is not null
    and to_regclass('public.plan_boards') is not null
    and to_regclass('public.board_entries') is not null
    and to_regclass('public.board_events') is not null
    and exists (
      select 1
      from storage.buckets as bucket
      where bucket.id = 'support-attachments' and bucket.public is false
    )
    and to_regprocedure('public.member_can_access_plan(text)') is not null
    and to_regprocedure('public.confirm_plan_entry(uuid)') is not null
    and to_regprocedure('public.get_boards_state()') is not null
    and to_regprocedure('public.my_referral_stats()') is not null
    and to_regprocedure('public.my_referrals()') is not null
    and to_regprocedure('public.public_leaderboard()') is not null;
$$;

revoke all on function public.member_workflows_ready() from public;
grant execute on function public.member_workflows_ready() to anon, authenticated;
