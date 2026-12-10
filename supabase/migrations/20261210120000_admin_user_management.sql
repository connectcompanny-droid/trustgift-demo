-- Administrator user management: list users, block/unblock, delete, move board
-- position and promote plan. Every function is SECURITY DEFINER, re-checks the
-- administrator claim inside the function and writes an audit trail.

-- ---------------------------------------------------------------------------
-- 1. Tables
-- ---------------------------------------------------------------------------
create table if not exists public.member_blocks (
  user_id uuid primary key references auth.users (id) on delete cascade,
  blocked_at timestamptz not null default now(),
  blocked_by uuid,
  reason text check (reason is null or length(reason) <= 300)
);

alter table public.member_blocks enable row level security;
revoke all on table public.member_blocks from public, anon, authenticated;

create table if not exists public.admin_audit_log (
  id bigint generated always as identity primary key,
  admin_id uuid not null,
  action text not null check (action in ('block', 'unblock', 'delete', 'move_position', 'promote_plan')),
  target_user_id uuid,
  target_username text,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists admin_audit_log_created_idx on public.admin_audit_log (created_at desc);
create index if not exists admin_audit_log_target_idx on public.admin_audit_log (target_user_id, created_at desc);

alter table public.admin_audit_log enable row level security;
revoke all on table public.admin_audit_log from public, anon, authenticated;
grant select on table public.admin_audit_log to authenticated;

drop policy if exists "Administrators can read the audit log" on public.admin_audit_log;
create policy "Administrators can read the audit log"
  on public.admin_audit_log for select to authenticated
  using (coalesce((select auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true', false));

-- ---------------------------------------------------------------------------
-- 2. Helpers
-- ---------------------------------------------------------------------------
create or replace function public.assert_trustgift_admin()
returns uuid
language plpgsql
stable
set search_path = ''
as $$
declare
  administrator_id uuid := auth.uid();
begin
  if administrator_id is null
     or not coalesce((auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true', false) then
    raise exception 'Only a TrustGift administrator can perform this action' using errcode = '42501';
  end if;
  return administrator_id;
end;
$$;

revoke all on function public.assert_trustgift_admin() from public, anon, authenticated;

create or replace function public.is_member_blocked(p_user_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (select 1 from public.member_blocks as block where block.user_id = p_user_id);
$$;

revoke all on function public.is_member_blocked(uuid) from public, anon, authenticated;

-- Blocked members cannot create plan activity or support messages, even through
-- SECURITY DEFINER member RPCs, while a still-valid access token exists.
create or replace function public.reject_blocked_member_activity()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  actor_id uuid := (
    to_jsonb(new) ->> case when tg_table_name = 'support_messages' then 'sender_id' else 'user_id' end
  )::uuid;
begin
  if public.is_member_blocked(actor_id) then
    raise exception 'This account is blocked' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function public.reject_blocked_member_activity() from public, anon, authenticated;

drop trigger if exists reject_blocked_plan_activity on public.plan_activity_events;
create trigger reject_blocked_plan_activity
before insert on public.plan_activity_events
for each row execute function public.reject_blocked_member_activity();

drop trigger if exists reject_blocked_support_message on public.support_messages;
create trigger reject_blocked_support_message
before insert on public.support_messages
for each row execute function public.reject_blocked_member_activity();

-- ---------------------------------------------------------------------------
-- 3. Listing
-- ---------------------------------------------------------------------------
create or replace function public.admin_list_users(
  p_search text default null,
  p_state text default 'all',
  p_limit integer default 50,
  p_offset integer default 0
)
returns table (
  user_id uuid,
  username text,
  full_name text,
  email text,
  phone text,
  usdt_address text,
  whatsapp_country_code text,
  whatsapp_number text,
  created_at timestamptz,
  last_sign_in_at timestamptz,
  is_blocked boolean,
  blocked_at timestamptz,
  blocked_reason text,
  is_protected boolean,
  highest_plan_key text,
  next_plan_key text,
  positions jsonb,
  latest_attachment jsonb,
  total_count bigint
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  search_term text := lower(regexp_replace(btrim(coalesce(p_search, '')), '^@', ''));
  search_digits text := regexp_replace(coalesce(p_search, ''), '\D', '', 'g');
  selected_state text := lower(btrim(coalesce(p_state, 'all')));
  page_limit integer := greatest(1, least(coalesce(p_limit, 50), 100));
  page_offset integer := greatest(0, coalesce(p_offset, 0));
  administrator_id uuid;
begin
  administrator_id := public.assert_trustgift_admin();

  if selected_state not in ('all', 'active', 'blocked', 'with_attachment') then
    raise exception 'The requested state filter is invalid';
  end if;

  return query
  with base as (
    select
      account.id as m_id,
      profile.username::text as m_username,
      nullif(btrim(concat_ws(' ', profile.first_name, profile.last_name)), '')::text as m_full_name,
      account.email::text as m_email,
      nullif(concat(contact.phone_country_code, contact.phone_number), '')::text as m_phone,
      wallet.usdt_address::text as m_usdt,
      contact.whatsapp_country_code::text as m_wa_code,
      contact.whatsapp_number::text as m_wa_number,
      account.created_at as m_created_at,
      account.last_sign_in_at as m_last_sign_in_at,
      (block.user_id is not null) as m_blocked,
      block.blocked_at as m_blocked_at,
      block.reason::text as m_reason,
      (
        account.id = administrator_id
        or coalesce(account.raw_app_meta_data ->> 'trustgift_admin', '') = 'true'
      ) as m_protected,
      highest.plan_key::text as m_highest,
      case
        when highest.plan_key is null then 'bronze'
        when highest.plan_key = 'bronze' then 'silver'
        when highest.plan_key = 'silver' then 'gold'
        when highest.plan_key = 'gold' then 'platinum'
        when highest.plan_key = 'platinum' then 'palladium'
        else null
      end::text as m_next,
      coalesce(positions.items, '[]'::jsonb) as m_positions,
      attachment.item as m_attachment
    from auth.users as account
    left join public.profiles as profile on profile.id = account.id
    left join public.profile_contacts as contact on contact.user_id = account.id
    left join public.member_blocks as block on block.user_id = account.id
    left join lateral (
      select request.usdt_address
      from public.plan_activity_events as request
      where request.user_id = account.id
        and request.event_type = 'entry_requested'
        and request.usdt_address is not null
      order by request.created_at desc, request.id desc
      limit 1
    ) as wallet on true
    left join lateral (
      select board.plan_key
      from public.plan_activity_events as request
      join public.plan_boards as board on board.plan_key = request.plan_key
      where request.user_id = account.id
        and request.event_type = 'entry_requested'
        and request.entry_status = 'confirmed'
      order by board.entry_amount desc
      limit 1
    ) as highest on true
    left join lateral (
      select jsonb_agg(item.value order by item.sort_amount, item.sort_key) as items
      from (
        select
          board.entry_amount as sort_amount,
          board.plan_key as sort_key,
          jsonb_build_object(
            'plan_key', board.plan_key,
            'plan_name', board.plan_name,
            'role', 'beneficiary',
            'center_number', center.center_number,
            'slot_number', null,
            'position', null
          ) as value
        from public.plan_board_centers as center
        join public.plan_boards as board on board.plan_key = center.plan_key
        where center.center_user_id = account.id
        union all
        select
          board.entry_amount,
          board.plan_key,
          jsonb_build_object(
            'plan_key', board.plan_key,
            'plan_name', board.plan_name,
            'role', 'member',
            'center_number', entry.center_number,
            'slot_number', entry.slot_number,
            'position', (entry.center_number - 1) * 10 + entry.slot_number
          )
        from public.board_entries as entry
        join public.plan_board_centers as center
          on center.plan_key = entry.plan_key
          and center.center_number = entry.center_number
          and entry.cycle_number = center.completed_cycles + 1
        join public.plan_boards as board on board.plan_key = entry.plan_key
        where entry.user_id = account.id
      ) as item
    ) as positions on true
    left join lateral (
      select jsonb_build_object(
        'source', found.source,
        'path', found.path,
        'name', found.name,
        'mime', found.mime,
        'plan_key', found.plan_key,
        'created_at', found.created_at
      ) as item
      from (
        select 'entry_proof' as source, proof.attachment_path as path, proof.attachment_name as name,
               proof.attachment_mime as mime, proof.plan_key, proof.created_at
        from public.plan_activity_events as proof
        where proof.user_id = account.id
          and proof.event_type = 'attachment_submitted'
        union all
        select 'support', message.attachment_path, message.attachment_name,
               message.attachment_mime, null, message.created_at
        from public.support_messages as message
        where message.sender_id = account.id
          and message.attachment_path is not null
      ) as found
      order by found.created_at desc
      limit 1
    ) as attachment on true
    where (
      search_term = ''
      or strpos(lower(coalesce(profile.username, '')), search_term) > 0
      or strpos(lower(coalesce(profile.first_name, '') || ' ' || coalesce(profile.last_name, '')), search_term) > 0
      or strpos(lower(coalesce(account.email, '')), search_term) > 0
      or (
        length(search_digits) >= 3
        and (
          strpos(regexp_replace(coalesce(contact.phone_country_code, '') || coalesce(contact.phone_number, ''), '\D', '', 'g'), search_digits) > 0
          or strpos(regexp_replace(coalesce(contact.whatsapp_country_code, '') || coalesce(contact.whatsapp_number, ''), '\D', '', 'g'), search_digits) > 0
        )
      )
    )
  )
  select
    base.m_id, base.m_username, base.m_full_name, base.m_email, base.m_phone, base.m_usdt,
    base.m_wa_code, base.m_wa_number, base.m_created_at, base.m_last_sign_in_at,
    base.m_blocked, base.m_blocked_at, base.m_reason, base.m_protected,
    base.m_highest, base.m_next, base.m_positions, base.m_attachment,
    (count(*) over ())::bigint
  from base
  where case selected_state
    when 'active' then not base.m_blocked
    when 'blocked' then base.m_blocked
    when 'with_attachment' then base.m_attachment is not null
    else true
  end
  order by base.m_full_name nulls last, base.m_username nulls last, base.m_id
  limit page_limit
  offset page_offset;
end;
$$;

revoke all on function public.admin_list_users(text, text, integer, integer) from public, anon;
grant execute on function public.admin_list_users(text, text, integer, integer) to authenticated;

-- ---------------------------------------------------------------------------
-- 4. Block / unblock
-- ---------------------------------------------------------------------------
create or replace function public.admin_set_user_blocked(
  p_user_id uuid,
  p_blocked boolean,
  p_reason text default null
)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  administrator_id uuid;
  target_flags jsonb;
  target_name text;
  clean_reason text := nullif(left(btrim(coalesce(p_reason, '')), 300), '');
  already_blocked boolean;
begin
  administrator_id := public.assert_trustgift_admin();

  if p_user_id is null or p_blocked is null then
    raise exception 'A user and a block state are required';
  end if;
  if p_user_id = administrator_id then
    raise exception 'You cannot block your own account';
  end if;

  perform pg_advisory_xact_lock(hashtext('admin_user_action'), hashtext(p_user_id::text));

  select account.raw_app_meta_data
    into target_flags
  from auth.users as account
  where account.id = p_user_id
  for update;

  if not found then
    raise exception 'The user no longer exists';
  end if;
  if coalesce(target_flags ->> 'trustgift_admin', '') = 'true' then
    raise exception 'Administrator accounts cannot be blocked';
  end if;

  select profile.username into target_name from public.profiles as profile where profile.id = p_user_id;
  select exists (select 1 from public.member_blocks as block where block.user_id = p_user_id)
    into already_blocked;

  if already_blocked = p_blocked then
    return false;
  end if;

  if p_blocked then
    insert into public.member_blocks (user_id, blocked_by, reason)
    values (p_user_id, administrator_id, clean_reason);

    update auth.users
    set banned_until = now() + interval '100 years'
    where id = p_user_id;

    begin
      delete from auth.sessions where user_id = p_user_id;
    exception when undefined_table then
      null;
    end;
  else
    delete from public.member_blocks where user_id = p_user_id;
    update auth.users set banned_until = null where id = p_user_id;
  end if;

  insert into public.admin_audit_log (admin_id, action, target_user_id, target_username, details)
  values (
    administrator_id,
    case when p_blocked then 'block' else 'unblock' end,
    p_user_id,
    target_name,
    jsonb_build_object('reason', clean_reason)
  );

  return true;
end;
$$;

revoke all on function public.admin_set_user_blocked(uuid, boolean, text) from public, anon;
grant execute on function public.admin_set_user_blocked(uuid, boolean, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 5. Delete (the existing auth.users trigger repacks the center queues)
-- ---------------------------------------------------------------------------
create or replace function public.admin_delete_user(p_user_id uuid, p_confirm_username text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  administrator_id uuid;
  target_flags jsonb;
  target_name text;
begin
  administrator_id := public.assert_trustgift_admin();

  if p_user_id is null then
    raise exception 'A user is required';
  end if;
  if p_user_id = administrator_id then
    raise exception 'You cannot delete your own account';
  end if;

  perform pg_advisory_xact_lock(hashtext('admin_user_action'), hashtext(p_user_id::text));

  select account.raw_app_meta_data
    into target_flags
  from auth.users as account
  where account.id = p_user_id
  for update;

  if not found then
    return false;
  end if;
  if coalesce(target_flags ->> 'trustgift_admin', '') = 'true' then
    raise exception 'Administrator accounts cannot be deleted';
  end if;

  select profile.username into target_name from public.profiles as profile where profile.id = p_user_id;

  if target_name is not null
     and lower(regexp_replace(btrim(coalesce(p_confirm_username, '')), '^@', '')) <> lower(target_name) then
    raise exception 'The confirmation username does not match this member';
  end if;

  insert into public.admin_audit_log (admin_id, action, target_user_id, target_username, details)
  values (administrator_id, 'delete', p_user_id, target_name, '{}'::jsonb);

  begin
    delete from auth.users where id = p_user_id;
  exception when foreign_key_violation then
    raise exception 'This member still has linked records that prevent deletion: %', sqlerrm;
  end;

  return true;
end;
$$;

revoke all on function public.admin_delete_user(uuid, text) from public, anon;
grant execute on function public.admin_delete_user(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 6. Move position inside the active queue of a plan
--    Global position = (center - 1) * 10 + slot, so CENTER 1..3 x slot 1..10
--    never duplicates and stays contiguous (no gaps).
-- ---------------------------------------------------------------------------
create or replace function public.admin_move_user_position(
  p_user_id uuid,
  p_plan_key text,
  p_center_number integer,
  p_slot_number integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  administrator_id uuid;
  ids uuid[];
  stamps timestamptz[];
  others uuid[];
  new_ids uuid[];
  moving_id uuid;
  current_position integer;
  target_position integer;
  active_count integer;
  k integer;
  next_stamp timestamptz;
  previous_stamp timestamptz;
  target_name text;
  result_center integer;
  result_slot integer;
begin
  administrator_id := public.assert_trustgift_admin();

  if p_user_id is null
     or p_plan_key is null
     or p_plan_key not in ('bronze', 'silver', 'gold', 'platinum', 'palladium')
     or p_center_number is null or p_center_number not between 1 and 3
     or p_slot_number is null or p_slot_number not between 1 and 10 then
    raise exception 'Choose a valid plan, center (1-3) and position (1-10)';
  end if;

  perform pg_advisory_xact_lock(hashtext('plan_board'), hashtext(p_plan_key));

  perform 1 from public.plan_boards as board where board.plan_key = p_plan_key for update;
  perform 1 from public.plan_board_centers as center
  where center.plan_key = p_plan_key order by center.center_number for update;

  select
    array_agg(active.id order by active.created_at, active.id),
    array_agg(active.created_at order by active.created_at, active.id)
    into ids, stamps
  from (
    select entry.id, entry.created_at
    from public.board_entries as entry
    join public.plan_board_centers as center
      on center.plan_key = entry.plan_key
      and center.center_number = entry.center_number
      and entry.cycle_number = center.completed_cycles + 1
    where entry.plan_key = p_plan_key
    for update of entry
  ) as active;

  active_count := coalesce(cardinality(ids), 0);
  if active_count = 0 then
    raise exception 'This plan has no active queue positions';
  end if;

  select u.ord::integer
    into current_position
  from unnest(ids) with ordinality as u(entry_id, ord)
  join public.board_entries as entry on entry.id = u.entry_id
  where entry.user_id = p_user_id;

  if current_position is null then
    raise exception 'This member has no movable queue position in this plan (center beneficiaries cannot be moved)';
  end if;

  target_position := (p_center_number - 1) * 10 + p_slot_number;
  if target_position > active_count then
    raise exception 'Only positions 1 to % are filled in this plan; choose one of them', active_count;
  end if;
  if target_position = current_position then
    raise exception 'The member is already in that position';
  end if;

  moving_id := ids[current_position];
  others := ids[1:current_position - 1] || ids[current_position + 1:active_count];
  new_ids := others[1:target_position - 1] || moving_id || others[target_position:active_count];

  -- Re-assign the same sorted timestamps (kept strictly increasing) in the new order.
  for k in 1..active_count loop
    next_stamp := case
      when k = 1 then stamps[1]
      else greatest(stamps[k], previous_stamp + interval '1 microsecond')
    end;
    update public.board_entries set created_at = next_stamp where id = new_ids[k];
    previous_stamp := next_stamp;
  end loop;

  perform public.repack_active_plan_after_member_delete(p_plan_key);

  select entry.center_number, entry.slot_number
    into result_center, result_slot
  from public.board_entries as entry
  where entry.id = moving_id;

  select profile.username into target_name from public.profiles as profile where profile.id = p_user_id;

  insert into public.admin_audit_log (admin_id, action, target_user_id, target_username, details)
  values (
    administrator_id, 'move_position', p_user_id, target_name,
    jsonb_build_object(
      'plan_key', p_plan_key,
      'from_position', current_position,
      'to_position', target_position,
      'center_number', result_center,
      'slot_number', result_slot
    )
  );

  return jsonb_build_object(
    'plan_key', p_plan_key,
    'from_position', current_position,
    'to_position', target_position,
    'center_number', result_center,
    'slot_number', result_slot
  );
end;
$$;

revoke all on function public.admin_move_user_position(uuid, text, integer, integer) from public, anon;
grant execute on function public.admin_move_user_position(uuid, text, integer, integer) to authenticated;

-- ---------------------------------------------------------------------------
-- 7. Promote to the next plan (places the member exactly like an accepted entry)
-- ---------------------------------------------------------------------------
create or replace function public.admin_promote_user_plan(p_user_id uuid, p_plan_key text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  administrator_id uuid;
  plan_order constant text[] := array['bronze', 'silver', 'gold', 'platinum', 'palladium'];
  highest_plan text;
  target_plan text;
  member_username text;
  wallet text;
  request_id uuid;
  board_record public.plan_boards%rowtype;
  center_record public.plan_board_centers%rowtype;
  v_cycle integer;
  v_slot integer;
  v_count integer;
  v_last integer;
  v_received numeric;
begin
  administrator_id := public.assert_trustgift_admin();

  if p_user_id is null then
    raise exception 'A user is required';
  end if;
  if p_plan_key is not null and p_plan_key <> all (plan_order) then
    raise exception 'The requested plan is invalid';
  end if;
  if public.is_member_blocked(p_user_id) then
    raise exception 'Unblock this member before promoting the plan';
  end if;

  select '@' || profile.username into member_username
  from public.profiles as profile
  where profile.id = p_user_id;
  if member_username is null then
    raise exception 'The member profile is unavailable';
  end if;

  select request.plan_key
    into highest_plan
  from public.plan_activity_events as request
  where request.user_id = p_user_id
    and request.event_type = 'entry_requested'
    and request.entry_status = 'confirmed'
  order by array_position(plan_order, request.plan_key) desc
  limit 1;

  target_plan := case
    when highest_plan is null then plan_order[1]
    else plan_order[array_position(plan_order, highest_plan) + 1]
  end;

  if target_plan is null then
    raise exception 'This member is already on the highest plan';
  end if;
  if p_plan_key is not null and p_plan_key <> target_plan then
    raise exception 'Only the next plan in the sequence (%) can be selected', target_plan;
  end if;

  perform pg_advisory_xact_lock(hashtext(p_user_id::text), hashtext(target_plan));

  if exists (
    select 1 from public.plan_board_centers as center
    where center.plan_key = target_plan and center.center_user_id = p_user_id
  ) or exists (
    select 1
    from public.board_entries as entry
    join public.plan_board_centers as center
      on center.plan_key = entry.plan_key
      and center.center_number = entry.center_number
      and center.completed_cycles + 1 = entry.cycle_number
    where entry.plan_key = target_plan and entry.user_id = p_user_id
  ) then
    raise exception 'The member already holds a position in %', target_plan;
  end if;

  select request.usdt_address
    into wallet
  from public.plan_activity_events as request
  where request.user_id = p_user_id
    and request.event_type = 'entry_requested'
    and request.usdt_address is not null
  order by (request.plan_key = target_plan) desc, request.created_at desc, request.id desc
  limit 1;

  if wallet is null then
    raise exception 'This member has no USDT wallet address on file; they must submit one with a plan request first';
  end if;

  select * into board_record from public.plan_boards where plan_key = target_plan for update;
  if not found then
    raise exception 'The target plan does not exist';
  end if;

  -- Reuse a pending request for the target plan, otherwise create a confirmed one.
  select request.id into request_id
  from public.plan_activity_events as request
  where request.user_id = p_user_id
    and request.plan_key = target_plan
    and request.event_type = 'entry_requested'
    and request.entry_status = 'pending'
  for update;

  if request_id is not null then
    update public.plan_activity_events
    set entry_status = 'confirmed',
        confirmed_at = now(),
        confirmed_by = administrator_id,
        usdt_address = coalesce(usdt_address, wallet)
    where id = request_id;
  else
    insert into public.plan_activity_events (
      user_id, plan_key, event_type, entry_status, confirmed_at, confirmed_by, usdt_address
    ) values (
      p_user_id, target_plan, 'entry_requested', 'confirmed', now(), administrator_id, wallet
    )
    returning id into request_id;
  end if;

  select * into center_record
  from public.plan_board_centers as center
  where center.plan_key = target_plan and center.entries_this_cycle < 10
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
    set center_user_id = p_user_id, center_username = member_username, updated_at = now()
    where plan_key = center_record.plan_key and center_number = center_record.center_number;
  else
    v_cycle := center_record.completed_cycles + 1;
    v_slot := center_record.entries_this_cycle + 1;

    select count(*)::integer, coalesce(max(entry.slot_number), 0)
      into v_count, v_last
    from public.board_entries as entry
    where entry.plan_key = center_record.plan_key
      and entry.center_number = center_record.center_number
      and entry.cycle_number = v_cycle;

    if v_count <> center_record.entries_this_cycle or v_last <> center_record.entries_this_cycle then
      raise exception 'The selected center positions are not contiguous';
    end if;

    v_received := board_record.center_reward / 10.0;

    insert into public.board_entries (
      plan_key, center_number, cycle_number, slot_number, user_id, username, activity_id
    ) values (
      target_plan, center_record.center_number, v_cycle, v_slot, p_user_id, member_username, request_id
    );

    update public.plan_board_centers
    set entries_this_cycle = v_slot,
        center_points = center_points + v_received,
        updated_at = now()
    where plan_key = center_record.plan_key and center_number = center_record.center_number
    returning * into center_record;

    insert into public.board_events (
      plan_key, center_number, activity_id, event_kind, cycle_number, entry_order,
      participant_username, center_username, center_user_id, sent_points, received_points
    ) values (
      target_plan, center_record.center_number, request_id, 'entry', v_cycle, v_slot,
      member_username, center_record.center_username, center_record.center_user_id,
      board_record.entry_amount, v_received
    );

    if v_slot = 10 and not exists (
      select 1 from public.plan_board_centers as center
      where center.plan_key = target_plan and center.entries_this_cycle < 10
    ) then
      insert into public.board_events (
        plan_key, center_number, event_kind, cycle_number, center_username,
        center_user_id, next_center_username, received_points
      )
      select
        center.plan_key, center.center_number, 'complete', center.completed_cycles + 1,
        center.center_username, center.center_user_id, first_entry.username, center.center_points
      from public.plan_board_centers as center
      join public.board_entries as first_entry
        on first_entry.plan_key = center.plan_key
        and first_entry.center_number = center.center_number
        and first_entry.cycle_number = center.completed_cycles + 1
        and first_entry.slot_number = 1
      where center.plan_key = target_plan;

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
        and center.plan_key = target_plan;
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
    and board.plan_key = target_plan;

  insert into public.admin_audit_log (admin_id, action, target_user_id, target_username, details)
  values (
    administrator_id, 'promote_plan', p_user_id, ltrim(member_username, '@'),
    jsonb_build_object('from_plan', highest_plan, 'to_plan', target_plan, 'activity_id', request_id)
  );

  return jsonb_build_object('from_plan', highest_plan, 'plan_key', target_plan, 'activity_id', request_id);
end;
$$;

revoke all on function public.admin_promote_user_plan(uuid, text) from public, anon;
grant execute on function public.admin_promote_user_plan(uuid, text) to authenticated;

create or replace function public.admin_user_management_ready()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select to_regprocedure('public.admin_list_users(text,text,integer,integer)') is not null
     and to_regprocedure('public.admin_set_user_blocked(uuid,boolean,text)') is not null
     and to_regprocedure('public.admin_delete_user(uuid,text)') is not null
     and to_regprocedure('public.admin_move_user_position(uuid,text,integer,integer)') is not null
     and to_regprocedure('public.admin_promote_user_plan(uuid,text)') is not null;
$$;

revoke all on function public.admin_user_management_ready() from public, anon, authenticated;
grant execute on function public.admin_user_management_ready() to service_role;
