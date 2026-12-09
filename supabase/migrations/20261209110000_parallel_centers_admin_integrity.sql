alter table public.board_entries
  add column if not exists center_number smallint not null default 1;

alter table public.board_entries
  drop constraint if exists board_entries_plan_key_cycle_number_slot_number_key;

alter table public.board_entries
  drop constraint if exists board_entries_center_slot_key;

alter table public.board_entries
  drop constraint if exists board_entries_center_number_check;

alter table public.board_entries
  add constraint board_entries_center_number_check
  check (center_number between 1 and 3);

alter table public.board_entries
  add constraint board_entries_center_slot_key
  unique (plan_key, center_number, cycle_number, slot_number);

create index if not exists board_entries_center_cycle_idx
  on public.board_entries (plan_key, center_number, cycle_number, slot_number);

create table if not exists public.plan_board_centers (
  plan_key text not null references public.plan_boards (plan_key) on delete cascade,
  center_number smallint not null check (center_number between 1 and 3),
  center_user_id uuid references auth.users (id) on delete set null,
  center_username text,
  entries_this_cycle integer not null default 0 check (entries_this_cycle between 0 and 10),
  completed_cycles integer not null default 0 check (completed_cycles >= 0),
  center_points numeric not null default 0 check (center_points >= 0),
  updated_at timestamptz not null default now(),
  primary key (plan_key, center_number)
);

insert into public.plan_board_centers (
  plan_key,
  center_number,
  center_user_id,
  center_username,
  entries_this_cycle,
  completed_cycles,
  center_points,
  updated_at
)
select
  board.plan_key,
  center.center_number,
  case when center.center_number = 1 then board.center_user_id end,
  case when center.center_number = 1 then board.center_username end,
  case when center.center_number = 1 then board.entries_this_cycle else 0 end,
  case when center.center_number = 1 then board.completed_cycles else 0 end,
  case when center.center_number = 1 then board.center_points else 0 end,
  board.updated_at
from public.plan_boards as board
cross join generate_series(1, 3) as center(center_number)
on conflict (plan_key, center_number) do nothing;

alter table public.board_entries
  drop constraint if exists board_entries_center_reference;

alter table public.board_entries
  add constraint board_entries_center_reference
  foreign key (plan_key, center_number)
  references public.plan_board_centers (plan_key, center_number)
  on delete cascade;

alter table public.board_events
  add column if not exists center_number smallint not null default 1,
  add column if not exists activity_id uuid references public.plan_activity_events (id) on delete set null;

alter table public.board_events
  drop constraint if exists board_events_center_number_check;

alter table public.board_events
  add constraint board_events_center_number_check
  check (center_number between 1 and 3);

update public.board_events as event
set activity_id = entry.activity_id
from public.board_entries as entry
where event.event_kind = 'entry'
  and event.activity_id is null
  and entry.activity_id is not null
  and entry.plan_key = event.plan_key
  and entry.center_number = event.center_number
  and entry.cycle_number = event.cycle_number
  and entry.slot_number = event.entry_order;

create unique index if not exists board_events_activity_entry_uidx
  on public.board_events (activity_id)
  where event_kind = 'entry' and activity_id is not null;

alter table public.board_events
  drop constraint if exists board_events_center_reference;

alter table public.board_events
  add constraint board_events_center_reference
  foreign key (plan_key, center_number)
  references public.plan_board_centers (plan_key, center_number)
  on delete cascade;

create index if not exists plan_board_centers_beneficiary_idx
  on public.plan_board_centers (plan_key, center_user_id);

create unique index if not exists plan_activity_one_pending_entry_per_member_plan_idx
  on public.plan_activity_events (user_id, plan_key)
  where event_type = 'entry_requested' and entry_status = 'pending';

alter table public.plan_board_centers enable row level security;
revoke all on table public.plan_board_centers from public, anon, authenticated;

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

create or replace function public.submit_plan_entry_proof(
  p_plan_key text,
  p_attachment_path text,
  p_attachment_name text,
  p_attachment_mime text,
  p_usdt_address text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  member_id uuid := auth.uid();
  request_id uuid;
begin
  if member_id is null then
    raise exception 'Sign in before submitting an entry request';
  end if;

  if p_plan_key not in ('bronze', 'silver', 'gold', 'platinum', 'palladium')
     or not public.member_can_access_plan(p_plan_key) then
    raise exception 'This plan is not available for your account';
  end if;

  if p_usdt_address is null
     or btrim(p_usdt_address) !~ '^0x[A-Fa-f0-9]{40}$' then
    raise exception 'A valid BNB Smart Chain (BEP-20) USDT address is required';
  end if;

  if p_attachment_path is null
     or p_attachment_name is null
     or length(btrim(p_attachment_name)) = 0
     or p_attachment_mime is null
     or p_attachment_mime not in ('image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf')
     or p_attachment_path not like member_id::text || '/plan-' || p_plan_key || '/%' then
    raise exception 'The proof file details are invalid';
  end if;

  if not exists (
    select 1
    from storage.objects as object
    where object.bucket_id = 'support-attachments'
      and object.name = p_attachment_path
      and (storage.foldername(object.name))[1] = member_id::text
  ) then
    raise exception 'The uploaded proof file could not be found';
  end if;

  perform pg_advisory_xact_lock(hashtext(member_id::text), hashtext(p_plan_key));

  if exists (
    select 1
    from public.plan_board_centers as center
    where center.plan_key = p_plan_key
      and center.center_user_id = member_id
  ) or exists (
    select 1
    from public.board_entries as entry
    join public.plan_board_centers as center
      on center.plan_key = entry.plan_key
      and center.center_number = entry.center_number
      and center.completed_cycles + 1 = entry.cycle_number
    where entry.plan_key = p_plan_key
      and entry.user_id = member_id
  ) then
    raise exception 'This account already has an active position or beneficiary in this plan';
  end if;

  select request.id into request_id
  from public.plan_activity_events as request
  where request.user_id = member_id
    and request.plan_key = p_plan_key
    and request.event_type = 'entry_requested'
    and request.entry_status = 'pending'
  order by request.created_at desc, request.id desc
  limit 1
  for update;

  insert into public.plan_activity_events (
    user_id,
    plan_key,
    event_type,
    attachment_path,
    attachment_name,
    attachment_mime
  ) values (
    member_id,
    p_plan_key,
    'attachment_submitted',
    p_attachment_path,
    p_attachment_name,
    p_attachment_mime
  );

  if request_id is null then
    insert into public.plan_activity_events (
      user_id,
      plan_key,
      event_type,
      entry_status,
      usdt_address
    ) values (
      member_id,
      p_plan_key,
      'entry_requested',
      'pending',
      btrim(p_usdt_address)
    )
    returning id into request_id;
  else
    update public.plan_activity_events
    set usdt_address = btrim(p_usdt_address)
    where id = request_id;
  end if;

  return request_id;
end;
$$;

revoke all on function public.submit_plan_entry_proof(text, text, text, text, text) from public, anon;
grant execute on function public.submit_plan_entry_proof(text, text, text, text, text) to authenticated;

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
  next_center_user_id uuid;
  next_center_username text;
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
  order by (center.center_user_id is not null), center.entries_this_cycle, center.center_number
  limit 1
  for update;

  if not found then
    return false;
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
      and center_number = center_record.center_number
    returning * into center_record;
  else
    cycle_number := center_record.completed_cycles + 1;
    next_slot := center_record.entries_this_cycle + 1;
    if next_slot > 10 then
      raise exception 'The selected center has an invalid position count';
    end if;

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

    received_points := case
      when next_slot <= 4 then board_record.center_reward / 4.0
      else 0
    end;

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

    update public.plan_board_centers
    set entries_this_cycle = next_slot,
        center_points = center_points + received_points,
        updated_at = now()
    where plan_key = center_record.plan_key
      and center_number = center_record.center_number
    returning * into center_record;

    if next_slot = 10 then
      select entry.user_id, entry.username
        into next_center_user_id, next_center_username
      from public.board_entries as entry
      where entry.plan_key = center_record.plan_key
        and entry.center_number = center_record.center_number
        and entry.cycle_number = cycle_number
        and entry.slot_number = 1;

      insert into public.board_events (
        plan_key,
        center_number,
        event_kind,
        cycle_number,
        center_username,
        center_user_id,
        next_center_username,
        received_points
      ) values (
        request_record.plan_key,
        center_record.center_number,
        'complete',
        cycle_number,
        center_record.center_username,
        center_record.center_user_id,
        next_center_username,
        center_record.center_points
      );

      update public.plan_board_centers
      set center_user_id = next_center_user_id,
          center_username = next_center_username,
          entries_this_cycle = 0,
          completed_cycles = completed_cycles + 1,
          center_points = 0,
          updated_at = now()
      where plan_key = center_record.plan_key
        and center_number = center_record.center_number
      returning * into center_record;
    end if;
  end if;

  if center_record.center_number = 1 then
    update public.plan_boards
    set center_user_id = center_record.center_user_id,
        center_username = center_record.center_username,
        entries_this_cycle = center_record.entries_this_cycle,
        completed_cycles = center_record.completed_cycles,
        center_points = center_record.center_points,
        updated_at = now()
    where plan_key = center_record.plan_key;
  end if;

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

create or replace function public.reject_plan_entry(p_activity_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  administrator_id uuid := auth.uid();
  request_id uuid;
begin
  if administrator_id is null
     or not coalesce((auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true', false) then
    raise exception 'Only a TrustGift administrator can reject plan entries';
  end if;

  select request.id into request_id
  from public.plan_activity_events as request
  where request.id = p_activity_id
    and request.event_type = 'entry_requested'
    and request.entry_status = 'pending'
  for update;

  if not found then
    return false;
  end if;

  update public.plan_activity_events
  set entry_status = 'rejected',
      rejected_at = now(),
      rejected_by = administrator_id
  where id = request_id
    and entry_status = 'pending';

  return found;
end;
$$;

revoke all on function public.reject_plan_entry(uuid) from public, anon;
grant execute on function public.reject_plan_entry(uuid) to authenticated;

drop policy if exists "Members can record their own plan activity" on public.plan_activity_events;
drop policy if exists "Members and platform owner can view plan activity" on public.plan_activity_events;

alter table public.plan_activity_events enable row level security;
revoke all on table public.plan_activity_events from public, anon, authenticated;
grant select, insert on table public.plan_activity_events to authenticated;

create policy "Members can record their own plan activity"
  on public.plan_activity_events for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and event_type = 'plan_selected'
    and public.member_can_access_plan(plan_key)
    and attachment_path is null
    and attachment_name is null
    and attachment_mime is null
    and entry_status is null
    and confirmed_at is null
    and confirmed_by is null
    and rejected_at is null
    and rejected_by is null
    and usdt_address is null
  );

create policy "Members and platform owner can view plan activity"
  on public.plan_activity_events for select to authenticated
  using (
    user_id = (select auth.uid())
    or coalesce((select auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true', false)
  );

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
drop policy if exists "Users and support agents view support attachments" on storage.objects;
drop policy if exists "Users delete their own support attachments" on storage.objects;

create policy "Users upload their own support attachments"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'support-attachments'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

create policy "Users and support agents view support attachments"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'support-attachments'
    and (
      (storage.foldername(name))[1] = (select auth.uid())::text
      or (select public.is_support_agent())
      or coalesce((select auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true', false)
    )
  );

create policy "Users delete their own support attachments"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'support-attachments'
    and (storage.foldername(name))[1] = (select auth.uid())::text
  );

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
    and to_regclass('public.plan_board_centers') is not null
    and to_regclass('public.board_entries') is not null
    and to_regclass('public.board_events') is not null
    and exists (
      select 1
      from storage.buckets as bucket
      where bucket.id = 'support-attachments' and bucket.public is false
    )
    and to_regprocedure('public.member_can_access_plan(text)') is not null
    and to_regprocedure('public.submit_plan_entry_proof(text,text,text,text,text)') is not null
    and to_regprocedure('public.confirm_plan_entry(uuid)') is not null
    and to_regprocedure('public.reject_plan_entry(uuid)') is not null
    and to_regprocedure('public.get_boards_state()') is not null
    and to_regprocedure('public.my_referral_stats()') is not null
    and to_regprocedure('public.my_referrals()') is not null
    and to_regprocedure('public.public_leaderboard()') is not null;
$$;

revoke all on function public.member_workflows_ready() from public;
grant execute on function public.member_workflows_ready() to anon, authenticated;
