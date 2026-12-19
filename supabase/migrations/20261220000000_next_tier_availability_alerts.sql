-- TRUSTGIFT: next-tier availability alerts.
--
--   Tier ladder (ordered by plan_boards.entry_amount): bronze $15 -> silver $60 -> gold $240 ->
--   platinum $960 -> palladium $3,840. A member's TARGET board is the first tier in that order for which
--   they have no confirmed entry (entry_requested + entry_status = 'confirmed'), i.e. the board they can
--   enter next. Computed in SQL from plan_activity_events; never decided by the client.
--
--   public.tier_availability_alerts: one row per (member, target tier) transition.
--     pending_admin : eligible, the administrator has not notified the member yet
--     notified      : an administrator sent the in-app notification (notified_by / notified_at / notification_id)
--     entered       : the member already has a pending or confirmed entry on that tier
--   Rows are created by triggers (new profile; entry requested/confirmed/rejected) and kept in sync by
--   public.sync_tier_availability_eligibility() (administrator). Triggers never block signup or approval.
--
--   admin_send_next_tier_notification inserts a member_notifications row (type 'next_tier_available'),
--   marks the alert 'notified' and writes admin_audit_log ('notify_next_tier'). It will not create a second
--   UNREAD notification for the same transition unless the administrator explicitly re-sends (p_resend).
--
-- The "Reset system to zero" function is permanently disabled (20261216080000) and is not touched.
-- Safe to run again. Run after 20261219000000.

-- ---------------------------------------------------------------------------
-- Audit action
-- ---------------------------------------------------------------------------
alter table public.admin_audit_log drop constraint if exists admin_audit_log_action_check;
alter table public.admin_audit_log
  add constraint admin_audit_log_action_check
  check (action in (
    'block', 'unblock', 'delete', 'move_position', 'promote_plan', 'demote_plan',
    'invite_admin', 'grant_admin', 'remove_admin', 'reset_system', 'reintegrate_board',
    'set_crypto_wallet', 'update_reminder_settings', 'send_payment_reminder',
    'pay_referral_commission', 'notify_next_tier'
  ));

-- ---------------------------------------------------------------------------
-- Table
-- ---------------------------------------------------------------------------
create table if not exists public.tier_availability_alerts (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  from_plan_key text references public.plan_boards (plan_key) on delete set null,
  to_plan_key text not null references public.plan_boards (plan_key) on delete cascade,
  status text not null default 'pending_admin' check (status in ('pending_admin', 'notified', 'entered')),
  eligible_at timestamptz not null default now(),
  notified_at timestamptz,
  notified_by uuid references auth.users (id) on delete set null,
  notification_id uuid references public.member_notifications (id) on delete set null,
  notify_count integer not null default 0,
  updated_at timestamptz not null default now(),
  constraint tier_alert_unique_transition unique (user_id, to_plan_key)
);

create index if not exists tier_availability_alerts_status_idx
  on public.tier_availability_alerts (status, eligible_at);

alter table public.tier_availability_alerts enable row level security;
revoke all on table public.tier_availability_alerts from public, anon, authenticated;
grant all on table public.tier_availability_alerts to service_role;
-- No client policies: everything goes through the SECURITY DEFINER RPCs below.

-- ---------------------------------------------------------------------------
-- Internal helpers (not callable by clients)
-- ---------------------------------------------------------------------------
create or replace function public.tg_member_target_plan(p_user_id uuid)
returns text
language sql
stable
security definer
set search_path = ''
as $$
  select b.plan_key
  from public.plan_boards as b
  where not exists (
    select 1 from public.plan_activity_events as e
    where e.user_id = p_user_id and e.plan_key = b.plan_key
      and e.event_type = 'entry_requested' and e.entry_status = 'confirmed'
  )
  order by b.entry_amount asc
  limit 1;
$$;

revoke all on function public.tg_member_target_plan(uuid) from public, anon, authenticated;

create or replace function public.tg_sync_member_tier_alert(p_user_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_target text;
  v_previous text;
  v_has_open boolean;
begin
  if p_user_id is null then return; end if;
  v_target := public.tg_member_target_plan(p_user_id);

  -- Alerts whose tier the member already requested (pending or confirmed) are done.
  update public.tier_availability_alerts as a
  set status = 'entered', updated_at = now()
  where a.user_id = p_user_id and a.status <> 'entered'
    and exists (
      select 1 from public.plan_activity_events as e
      where e.user_id = p_user_id and e.plan_key = a.to_plan_key
        and e.event_type = 'entry_requested' and e.entry_status in ('pending', 'confirmed')
    );

  if v_target is null then return; end if;

  v_has_open := exists (
    select 1 from public.plan_activity_events as e
    where e.user_id = p_user_id and e.plan_key = v_target
      and e.event_type = 'entry_requested' and e.entry_status in ('pending', 'confirmed')
  );
  if v_has_open then return; end if;

  select b.plan_key into v_previous
  from public.plan_boards as b
  where b.entry_amount < (select entry_amount from public.plan_boards where plan_key = v_target)
  order by b.entry_amount desc
  limit 1;

  insert into public.tier_availability_alerts (user_id, from_plan_key, to_plan_key)
  values (p_user_id, v_previous, v_target)
  on conflict (user_id, to_plan_key) do update
    set status = case when public.tier_availability_alerts.notified_at is not null then 'notified' else 'pending_admin' end,
        updated_at = now()
    where public.tier_availability_alerts.status = 'entered';
end;
$$;

revoke all on function public.tg_sync_member_tier_alert(uuid) from public, anon, authenticated;

create or replace function public.tg_sync_all_tier_alerts()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_user uuid;
  v_count integer := 0;
begin
  for v_user in select p.id from public.profiles as p loop
    perform public.tg_sync_member_tier_alert(v_user);
    v_count := v_count + 1;
  end loop;
  return v_count;
end;
$$;

revoke all on function public.tg_sync_all_tier_alerts() from public, anon, authenticated;

-- Triggers: never allowed to break signup or an approval.
create or replace function public.tg_tier_alert_on_profile()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  begin
    perform public.tg_sync_member_tier_alert(new.id);
  exception when others then
    raise warning 'tier alert sync failed for profile %: %', new.id, sqlerrm;
  end;
  return new;
end;
$$;

revoke all on function public.tg_tier_alert_on_profile() from public, anon, authenticated;

drop trigger if exists tier_alert_on_profile_insert on public.profiles;
create trigger tier_alert_on_profile_insert
after insert on public.profiles
for each row execute function public.tg_tier_alert_on_profile();

create or replace function public.tg_tier_alert_on_entry()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  begin
    perform public.tg_sync_member_tier_alert(new.user_id);
  exception when others then
    raise warning 'tier alert sync failed for entry %: %', new.id, sqlerrm;
  end;
  return new;
end;
$$;

revoke all on function public.tg_tier_alert_on_entry() from public, anon, authenticated;

drop trigger if exists tier_alert_on_entry_insert on public.plan_activity_events;
create trigger tier_alert_on_entry_insert
after insert on public.plan_activity_events
for each row when (new.event_type = 'entry_requested')
execute function public.tg_tier_alert_on_entry();

drop trigger if exists tier_alert_on_entry_status on public.plan_activity_events;
create trigger tier_alert_on_entry_status
after update of entry_status on public.plan_activity_events
for each row when (new.event_type = 'entry_requested' and old.entry_status is distinct from new.entry_status)
execute function public.tg_tier_alert_on_entry();

-- ---------------------------------------------------------------------------
-- Administrator RPCs
-- ---------------------------------------------------------------------------
create or replace function public.sync_tier_availability_eligibility()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin uuid := public.assert_trustgift_admin();
begin
  return public.tg_sync_all_tier_alerts();
end;
$$;

revoke all on function public.sync_tier_availability_eligibility() from public, anon;
grant execute on function public.sync_tier_availability_eligibility() to authenticated;

create or replace function public.admin_list_next_tier_alerts()
returns table (
  alert_id uuid,
  user_id uuid,
  username text,
  email text,
  email_confirmed boolean,
  from_plan_key text,
  from_plan_name text,
  to_plan_key text,
  to_plan_name text,
  entry_amount numeric,
  from_amount numeric,
  status text,
  eligible_at timestamptz,
  notified_at timestamptz,
  notified_by uuid,
  notified_by_username text,
  notify_count integer,
  notification_unread boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_admin uuid := public.assert_trustgift_admin();
begin
  return query
  select a.id, a.user_id, p.username::text, u.email::text, (u.email_confirmed_at is not null),
         a.from_plan_key, fb.plan_name::text, a.to_plan_key, tb.plan_name::text,
         tb.entry_amount, fb.entry_amount,
         a.status::text, a.eligible_at, a.notified_at, a.notified_by, nb.username::text, a.notify_count,
         coalesce((select not n.is_read from public.member_notifications as n where n.id = a.notification_id), false)
  from public.tier_availability_alerts as a
  join public.profiles as p on p.id = a.user_id
  join auth.users as u on u.id = a.user_id
  join public.plan_boards as tb on tb.plan_key = a.to_plan_key
  left join public.plan_boards as fb on fb.plan_key = a.from_plan_key
  left join public.profiles as nb on nb.id = a.notified_by
  where a.status in ('pending_admin', 'notified')
    and not exists (select 1 from public.member_blocks as blk where blk.user_id = a.user_id)
  order by (a.status = 'pending_admin') desc, a.eligible_at desc;
end;
$$;

revoke all on function public.admin_list_next_tier_alerts() from public, anon;
grant execute on function public.admin_list_next_tier_alerts() to authenticated;

create or replace function public.admin_send_next_tier_notification(
  p_user_id uuid,
  p_target_plan_key text default null,
  p_resend boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin uuid := public.assert_trustgift_admin();
  v_target text;
  v_alert public.tier_availability_alerts;
  v_board public.plan_boards;
  v_username text;
  v_notification uuid;
begin
  if p_user_id is null then
    raise exception 'A member is required' using errcode = '22023';
  end if;
  if exists (select 1 from public.member_blocks as blk where blk.user_id = p_user_id) then
    raise exception 'This member is blocked' using errcode = 'P0001';
  end if;

  perform public.tg_sync_member_tier_alert(p_user_id);
  v_target := coalesce(p_target_plan_key, public.tg_member_target_plan(p_user_id));
  if v_target is null then
    raise exception 'This member has no next board available' using errcode = 'P0001';
  end if;

  select * into v_alert from public.tier_availability_alerts
  where user_id = p_user_id and to_plan_key = v_target
  for update;
  if not found or v_alert.status = 'entered' then
    raise exception 'This member is not waiting for that board' using errcode = 'P0001';
  end if;

  -- No duplicate unread notification for the same transition unless the administrator re-sends.
  if v_alert.notification_id is not null and not coalesce(p_resend, false)
     and exists (select 1 from public.member_notifications as n where n.id = v_alert.notification_id and not n.is_read) then
    return jsonb_build_object('status', 'already_notified', 'alert_id', v_alert.id, 'to_plan_key', v_target);
  end if;

  select * into v_board from public.plan_boards where plan_key = v_target;
  select username into v_username from public.profiles where id = p_user_id;

  insert into public.member_notifications (user_id, type, title, body, metadata)
  values (
    p_user_id,
    'next_tier_available',
    'Your next board is available',
    'The administrator confirmed that the ' || v_board.plan_name || ' board ($' || trim(to_char(v_board.entry_amount, 'FM999999990.##')) || ') is now available for you. Open it and submit your payment proof.',
    jsonb_build_object('plan_key', v_target, 'alert_id', v_alert.id, 'amount_usd', v_board.entry_amount, 'cta', 'boards')
  )
  returning id into v_notification;

  update public.tier_availability_alerts
  set status = 'notified', notified_at = now(), notified_by = v_admin,
      notification_id = v_notification, notify_count = notify_count + 1, updated_at = now()
  where id = v_alert.id;

  insert into public.admin_audit_log (admin_id, action, target_user_id, target_username, details)
  values (v_admin, 'notify_next_tier', p_user_id, v_username, jsonb_build_object(
    'alert_id', v_alert.id, 'from_plan_key', v_alert.from_plan_key, 'to_plan_key', v_target,
    'notification_id', v_notification, 'resend', coalesce(p_resend, false)
  ));

  return jsonb_build_object('status', 'sent', 'alert_id', v_alert.id, 'to_plan_key', v_target, 'notification_id', v_notification);
end;
$$;

revoke all on function public.admin_send_next_tier_notification(uuid, text, boolean) from public, anon;
grant execute on function public.admin_send_next_tier_notification(uuid, text, boolean) to authenticated;

-- ---------------------------------------------------------------------------
-- Member RPC
-- ---------------------------------------------------------------------------
create or replace function public.get_my_tier_availability_state()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  v_target text;
  v_board public.plan_boards;
  v_alert public.tier_availability_alerts;
  v_note record;
begin
  if v_me is null then
    raise exception 'Sign in is required' using errcode = '28000';
  end if;
  v_target := public.tg_member_target_plan(v_me);
  if v_target is null then
    return jsonb_build_object('available_plan_key', null, 'unread_notification', null);
  end if;
  select * into v_board from public.plan_boards where plan_key = v_target;
  select * into v_alert from public.tier_availability_alerts where user_id = v_me and to_plan_key = v_target;

  select n.id, n.title, n.body, n.created_at into v_note
  from public.member_notifications as n
  where n.user_id = v_me and n.type = 'next_tier_available' and not n.is_read
    and n.metadata ->> 'plan_key' = v_target
  order by n.created_at desc
  limit 1;

  return jsonb_build_object(
    'available_plan_key', v_target,
    'available_plan_name', v_board.plan_name,
    'entry_amount', v_board.entry_amount,
    'alert_status', v_alert.status,
    'notified_at', v_alert.notified_at,
    'unread_notification', case when v_note.id is null then null else jsonb_build_object(
      'id', v_note.id, 'title', v_note.title, 'body', v_note.body, 'created_at', v_note.created_at) end
  );
end;
$$;

revoke all on function public.get_my_tier_availability_state() from public, anon;
grant execute on function public.get_my_tier_availability_state() to authenticated;

-- Back-fill: queue every existing member for the tier they can enter next.
select public.tg_sync_all_tier_alerts();
