alter table public.board_events
  add column if not exists center_user_id uuid references auth.users (id) on delete set null;

update public.board_events as event
set center_user_id = profile.id
from public.profiles as profile
where event.center_user_id is null
  and event.center_username = '@' || profile.username;

create index if not exists board_events_center_user_entry_idx
  on public.board_events (center_user_id, plan_key)
  where event_kind = 'entry';

create or replace function public.set_board_event_center_user()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.center_user_id is null and new.center_username is not null then
    select profile.id into new.center_user_id
    from public.profiles as profile
    where '@' || profile.username = new.center_username;
  end if;

  return new;
end;
$$;

revoke all on function public.set_board_event_center_user() from public, anon, authenticated;

drop trigger if exists set_board_event_center_user on public.board_events;
create trigger set_board_event_center_user
  before insert on public.board_events
  for each row execute function public.set_board_event_center_user();

revoke all on table public.plan_boards, public.board_entries, public.board_events
  from public, anon, authenticated;

drop policy if exists "Authenticated members can view boards" on public.plan_boards;
drop policy if exists "Authenticated members can view board entries" on public.board_entries;
drop policy if exists "Authenticated members can view board events" on public.board_events;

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
      'my_contribution', coalesce((
        select count(*)::numeric * b.entry_amount
        from public.plan_activity_events as request
        where request.user_id = (select auth.uid())
          and request.plan_key = b.plan_key
          and request.event_type = 'entry_requested'
          and request.entry_status = 'confirmed'
      ), 0),
      'my_credits', coalesce((
        select sum(event.received_points)
        from public.board_events as event
        where event.plan_key = b.plan_key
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
