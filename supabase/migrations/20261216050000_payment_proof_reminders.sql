-- TRUSTGIFT: payment proof reminders (in-app notification + email), automatic and manual.
--
-- A "pending member" is a registered, e-mail-confirmed, non-blocked, non-admin member who has NOT
-- submitted a payment proof (no attachment_submitted / entry_requested event) and holds no board
-- position (no queue row, donor slot or center seat). The moment a member uploads a proof or enters a
-- board they stop being pending, so reminders stop by themselves; their unread reminders are also
-- marked read by a trigger.
--
--   payment_reminder_settings  singleton: auto_enabled, initial_delay_minutes, repeat_interval_minutes,
--                              max_reminders. Preserved by admin_reset_system_to_zero.
--   member_notifications       in-app notifications; RLS: a member sees / marks only their own.
--   payment_reminder_logs      one row per reminder (channel flags, email_status, trigger_mode); closed to
--                              clients, written by the functions below and updated by the Edge Function.
--   queue_payment_proof_reminders   core (service role only): creates the notification + log rows and
--                              returns who must get an e-mail. Anti-spam: auto and batch sends honour
--                              max_reminders and repeat_interval_minutes; a pg advisory lock serialises runs.
--   admin_* RPCs               dashboard, settings, manual queueing (single member or all eligible).
--   get_my_unread_notifications / mark_my_notification_read / set_my_preferred_language   member side.
--
-- E-mail is sent by the Edge Function supabase/functions/send-payment-proof-reminders. Automatic mode
-- needs it scheduled; one-off setup in the Supabase SQL Editor (replace the two placeholders; requires the
-- pg_cron and pg_net extensions, Database > Extensions):
--
--   select cron.schedule(
--     'payment-proof-reminders', '*/15 * * * *',
--     $cron$ select net.http_post(
--       url := 'https://<PROJECT_REF>.supabase.co/functions/v1/send-payment-proof-reminders',
--       headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron-secret', '<CRON_SECRET>'),
--       body := '{"mode":"auto"}'::jsonb
--     ) $cron$
--   );
--   -- stop it later:  select cron.unschedule('payment-proof-reminders');
--
-- Requires 20261216020000 (latest admin_reset_system_to_zero) and 20261215200000 (audit actions).
-- Safe to run again.

-- ---------------------------------------------------------------------------
-- Language preference (used for the e-mail; the in-app text is translated in the browser)
-- ---------------------------------------------------------------------------
alter table public.profiles add column if not exists preferred_language text;
alter table public.profiles drop constraint if exists profiles_preferred_language_check;
alter table public.profiles
  add constraint profiles_preferred_language_check
  check (preferred_language is null or preferred_language in ('EN', 'FR', 'ES', 'PT'));

create or replace function public.set_my_preferred_language(p_language text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_language text := case upper(btrim(coalesce(p_language, '')))
    when 'EN' then 'EN' when 'FR' then 'FR' when 'ES' then 'ES'
    when 'PT' then 'PT' when 'PT-BR' then 'PT' else null end;
begin
  if auth.uid() is null then
    raise exception 'Sign in is required' using errcode = '28000';
  end if;
  if v_language is null then
    raise exception 'Unsupported language';
  end if;
  update public.profiles set preferred_language = v_language
  where id = auth.uid() and preferred_language is distinct from v_language;
end;
$$;

revoke all on function public.set_my_preferred_language(text) from public, anon;
grant execute on function public.set_my_preferred_language(text) to authenticated;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table if not exists public.payment_reminder_settings (
  id integer primary key default 1 check (id = 1),
  auto_enabled boolean not null default true,
  initial_delay_minutes integer not null default 60 check (initial_delay_minutes between 1 and 525600),
  repeat_interval_minutes integer not null default 1440 check (repeat_interval_minutes between 1 and 525600),
  max_reminders integer not null default 3 check (max_reminders between 1 and 20),
  updated_at timestamptz not null default now(),
  updated_by uuid
);

insert into public.payment_reminder_settings (id) values (1) on conflict (id) do nothing;

alter table public.payment_reminder_settings enable row level security;
revoke all on table public.payment_reminder_settings from public, anon, authenticated;
grant all on table public.payment_reminder_settings to service_role;

create table if not exists public.member_notifications (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  type text not null default 'payment_proof_reminder',
  title text not null,
  body text not null,
  metadata jsonb not null default '{}'::jsonb,
  is_read boolean not null default false,
  created_at timestamptz not null default now()
);

create index if not exists member_notifications_user_unread_idx
  on public.member_notifications (user_id, is_read, created_at desc);

alter table public.member_notifications enable row level security;
revoke all on table public.member_notifications from public, anon, authenticated;
grant select, update (is_read) on table public.member_notifications to authenticated;
grant all on table public.member_notifications to service_role;

drop policy if exists "Members read their own notifications" on public.member_notifications;
create policy "Members read their own notifications"
  on public.member_notifications for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "Members mark their own notifications read" on public.member_notifications;
create policy "Members mark their own notifications read"
  on public.member_notifications for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

create table if not exists public.payment_reminder_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  notification_id uuid references public.member_notifications (id) on delete set null,
  channel_in_app boolean not null default true,
  channel_email boolean not null default false,
  email_status text not null default 'pending',
  trigger_mode text not null check (trigger_mode in ('auto', 'manual')),
  triggered_by uuid,
  created_at timestamptz not null default now()
);

create index if not exists payment_reminder_logs_user_idx
  on public.payment_reminder_logs (user_id, created_at desc);

alter table public.payment_reminder_logs enable row level security;
revoke all on table public.payment_reminder_logs from public, anon, authenticated;
grant all on table public.payment_reminder_logs to service_role;

-- Audit actions
alter table public.admin_audit_log drop constraint if exists admin_audit_log_action_check;
alter table public.admin_audit_log
  add constraint admin_audit_log_action_check
  check (action in (
    'block', 'unblock', 'delete', 'move_position', 'promote_plan', 'demote_plan',
    'invite_admin', 'grant_admin', 'remove_admin', 'reset_system', 'reintegrate_board',
    'set_crypto_wallet', 'update_reminder_settings', 'send_payment_reminder'
  ));

-- ---------------------------------------------------------------------------
-- Pending members (internal)
-- ---------------------------------------------------------------------------
create or replace function public.payment_reminder_pending_members()
returns table (
  user_id uuid,
  username text,
  email text,
  language text,
  registered_at timestamptz,
  reminder_count integer,
  last_reminded_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    p.id,
    p.username::text,
    u.email::text,
    coalesce(
      p.preferred_language,
      case p.country
        when 'France' then 'FR' when 'Haiti' then 'FR'
        when 'Brazil' then 'PT' when 'Spain' then 'ES'
        else 'EN'
      end
    )::text,
    p.created_at,
    coalesce(l.n, 0)::integer,
    l.last_at
  from public.profiles as p
  join auth.users as u on u.id = p.id
  left join lateral (
    select count(*) as n, max(log.created_at) as last_at
    from public.payment_reminder_logs as log
    where log.user_id = p.id
  ) as l on true
  where u.email is not null
    and u.email_confirmed_at is not null
    and coalesce(u.raw_app_meta_data ->> 'trustgift_admin', '') <> 'true'
    and not public.is_member_blocked(p.id)
    and not exists (
      select 1 from public.plan_activity_events as ev
      where ev.user_id = p.id and ev.event_type in ('attachment_submitted', 'entry_requested')
    )
    and not exists (select 1 from public.plan_queue_members as q where q.user_id = p.id)
    and not exists (select 1 from public.board_entries as e where e.user_id = p.id)
    and not exists (select 1 from public.plan_board_centers as c where c.center_user_id = p.id);
$$;

revoke all on function public.payment_reminder_pending_members() from public, anon, authenticated;
grant execute on function public.payment_reminder_pending_members() to service_role;

-- ---------------------------------------------------------------------------
-- Core queueing (service role only; admins go through admin_queue_payment_proof_reminders)
-- ---------------------------------------------------------------------------
create or replace function public.queue_payment_proof_reminders(
  p_user_id uuid,
  p_trigger_mode text,
  p_triggered_by uuid
)
returns table (
  user_id uuid,
  username text,
  email text,
  language text,
  notification_id uuid,
  log_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  s public.payment_reminder_settings%rowtype;
  m record;
  v_notification uuid;
  v_log uuid;
begin
  if p_trigger_mode not in ('auto', 'manual') then
    raise exception 'Unknown trigger mode';
  end if;

  perform pg_advisory_xact_lock(hashtext('payment_proof_reminders'));
  select * into s from public.payment_reminder_settings where id = 1;
  if p_trigger_mode = 'auto' and not s.auto_enabled then
    return;
  end if;

  for m in
    select * from public.payment_reminder_pending_members() as pm
    where (
      p_user_id is not null and pm.user_id = p_user_id          -- one member: sent whatever the cooldown
    ) or (
      p_user_id is null and p_trigger_mode = 'auto'              -- scheduled: full due rule
      and pm.reminder_count < s.max_reminders
      and (
        (pm.reminder_count = 0 and pm.registered_at + make_interval(mins => s.initial_delay_minutes) <= now())
        or (pm.reminder_count > 0 and pm.last_reminded_at + make_interval(mins => s.repeat_interval_minutes) <= now())
      )
    ) or (
      p_user_id is null and p_trigger_mode = 'manual'            -- batch: everyone not reminded recently
      and pm.reminder_count < s.max_reminders
      and (pm.last_reminded_at is null
           or pm.last_reminded_at + make_interval(mins => s.repeat_interval_minutes) <= now())
    )
    order by pm.registered_at
  loop
    insert into public.member_notifications (user_id, type, title, body, metadata)
    values (
      m.user_id,
      'payment_proof_reminder',
      'Upload your payment proof',
      'Your account is ready, but we have not received your payment proof yet. Upload it to join a board.',
      jsonb_build_object('cta', 'dashboard')
    )
    returning id into v_notification;

    insert into public.payment_reminder_logs (user_id, notification_id, trigger_mode, triggered_by)
    values (m.user_id, v_notification, p_trigger_mode, p_triggered_by)
    returning id into v_log;

    user_id := m.user_id;
    username := m.username;
    email := m.email;
    language := m.language;
    notification_id := v_notification;
    log_id := v_log;
    return next;
  end loop;
end;
$$;

revoke all on function public.queue_payment_proof_reminders(uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.queue_payment_proof_reminders(uuid, text, uuid) to service_role;

-- ---------------------------------------------------------------------------
-- Admin RPCs
-- ---------------------------------------------------------------------------
create or replace function public.admin_get_payment_reminder_dashboard()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  s public.payment_reminder_settings%rowtype;
begin
  perform public.assert_trustgift_admin();
  select * into s from public.payment_reminder_settings where id = 1;

  return jsonb_build_object(
    'settings', jsonb_build_object(
      'auto_enabled', s.auto_enabled,
      'initial_delay_minutes', s.initial_delay_minutes,
      'repeat_interval_minutes', s.repeat_interval_minutes,
      'max_reminders', s.max_reminders,
      'updated_at', s.updated_at
    ),
    'pending_count', (select count(*) from public.payment_reminder_pending_members()),
    'members', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'user_id', pm.user_id,
          'username', pm.username,
          'email', pm.email,
          'registered_at', pm.registered_at,
          'reminder_count', pm.reminder_count,
          'last_reminded_at', pm.last_reminded_at,
          'maxed_out', pm.reminder_count >= s.max_reminders
        ) order by pm.registered_at desc
      )
      from (
        select * from public.payment_reminder_pending_members() order by registered_at desc limit 200
      ) as pm
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.admin_get_payment_reminder_dashboard() from public, anon;
grant execute on function public.admin_get_payment_reminder_dashboard() to authenticated;

create or replace function public.admin_update_payment_reminder_settings(
  p_auto_enabled boolean,
  p_initial_delay_minutes integer,
  p_repeat_interval_minutes integer,
  p_max_reminders integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  administrator_id uuid := public.assert_trustgift_admin();
begin
  if p_auto_enabled is null
     or p_initial_delay_minutes is null or p_initial_delay_minutes < 1 or p_initial_delay_minutes > 525600
     or p_repeat_interval_minutes is null or p_repeat_interval_minutes < 1 or p_repeat_interval_minutes > 525600
     or p_max_reminders is null or p_max_reminders < 1 or p_max_reminders > 20 then
    raise exception 'Delays must be at least 1 minute (at most one year) and the maximum between 1 and 20';
  end if;

  update public.payment_reminder_settings
  set auto_enabled = p_auto_enabled,
      initial_delay_minutes = p_initial_delay_minutes,
      repeat_interval_minutes = p_repeat_interval_minutes,
      max_reminders = p_max_reminders,
      updated_at = now(),
      updated_by = administrator_id
  where id = 1;

  insert into public.admin_audit_log (admin_id, action, details)
  values (administrator_id, 'update_reminder_settings', jsonb_build_object(
    'auto_enabled', p_auto_enabled,
    'initial_delay_minutes', p_initial_delay_minutes,
    'repeat_interval_minutes', p_repeat_interval_minutes,
    'max_reminders', p_max_reminders
  ));

  return jsonb_build_object(
    'auto_enabled', p_auto_enabled,
    'initial_delay_minutes', p_initial_delay_minutes,
    'repeat_interval_minutes', p_repeat_interval_minutes,
    'max_reminders', p_max_reminders
  );
end;
$$;

revoke all on function public.admin_update_payment_reminder_settings(boolean, integer, integer, integer) from public, anon;
grant execute on function public.admin_update_payment_reminder_settings(boolean, integer, integer, integer) to authenticated;

-- Manual sends. Admins can only trigger 'manual'; 'auto' is reserved for the scheduled run.
create or replace function public.admin_queue_payment_proof_reminders(
  p_user_id uuid default null,
  p_trigger_mode text default 'manual'
)
returns table (
  user_id uuid,
  username text,
  email text,
  language text,
  notification_id uuid,
  log_id uuid
)
language plpgsql
security definer
set search_path = ''
as $$
declare
  administrator_id uuid := public.assert_trustgift_admin();
  v_count integer;
begin
  if p_trigger_mode is distinct from 'manual' then
    raise exception 'Administrators can only send manual reminders';
  end if;

  if p_user_id is not null and not exists (
    select 1 from public.payment_reminder_pending_members() as pm where pm.user_id = p_user_id
  ) then
    raise exception 'This member is not eligible: a proof was submitted, a board position exists, or the account is not confirmed';
  end if;

  create temporary table if not exists pg_temp.reminder_queue_result (
    user_id uuid, username text, email text, language text, notification_id uuid, log_id uuid
  ) on commit drop;
  truncate pg_temp.reminder_queue_result;

  insert into pg_temp.reminder_queue_result
  select * from public.queue_payment_proof_reminders(p_user_id, 'manual', administrator_id);
  get diagnostics v_count = row_count;

  insert into public.admin_audit_log (admin_id, action, target_user_id, details)
  values (administrator_id, 'send_payment_reminder', p_user_id,
    jsonb_build_object('scope', case when p_user_id is null then 'all_eligible' else 'single' end, 'sent', v_count));

  return query select r.user_id, r.username, r.email, r.language, r.notification_id, r.log_id
  from pg_temp.reminder_queue_result as r;
end;
$$;

revoke all on function public.admin_queue_payment_proof_reminders(uuid, text) from public, anon;
grant execute on function public.admin_queue_payment_proof_reminders(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Member RPCs
-- ---------------------------------------------------------------------------
create or replace function public.get_my_unread_notifications()
returns table (
  id uuid,
  type text,
  title text,
  body text,
  metadata jsonb,
  created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'Sign in is required' using errcode = '28000';
  end if;
  return query
  select n.id, n.type::text, n.title::text, n.body::text, n.metadata, n.created_at
  from public.member_notifications as n
  where n.user_id = auth.uid() and not n.is_read
  order by n.created_at desc
  limit 20;
end;
$$;

revoke all on function public.get_my_unread_notifications() from public, anon;
grant execute on function public.get_my_unread_notifications() to authenticated;

create or replace function public.mark_my_notification_read(p_notification_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_rows integer;
begin
  if auth.uid() is null then
    raise exception 'Sign in is required' using errcode = '28000';
  end if;
  update public.member_notifications
  set is_read = true
  where id = p_notification_id and user_id = auth.uid() and not is_read;
  get diagnostics v_rows = row_count;
  return v_rows > 0;
end;
$$;

revoke all on function public.mark_my_notification_read(uuid) from public, anon;
grant execute on function public.mark_my_notification_read(uuid) to authenticated;

-- A submitted proof ends the reminders at once: their unread reminders are marked read.
create or replace function public.tg_stop_reminders_on_proof()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.member_notifications
  set is_read = true
  where user_id = new.user_id and type = 'payment_proof_reminder' and not is_read;
  return new;
end;
$$;

revoke all on function public.tg_stop_reminders_on_proof() from public, anon, authenticated;

drop trigger if exists stop_reminders_on_proof on public.plan_activity_events;
create trigger stop_reminders_on_proof
  after insert on public.plan_activity_events
  for each row
  when (new.event_type in ('attachment_submitted', 'entry_requested'))
  execute function public.tg_stop_reminders_on_proof();

-- ---------------------------------------------------------------------------
-- "Reset System to Zero": same as 20261216020000, plus notifications and reminder logs.
-- payment_reminder_settings is kept.
-- ---------------------------------------------------------------------------
create or replace function public.admin_reset_system_to_zero(p_confirmation text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin uuid := public.assert_trustgift_admin();
  v_events bigint;
  v_entries bigint;
  v_queue bigint;
  v_audit bigint;
  v_activity bigint;
  v_commissions bigint;
  v_reentries bigint;
  v_notifications bigint;
  v_reminder_logs bigint;
begin
  if p_confirmation is distinct from 'RESET ALL' then
    raise exception 'Type RESET ALL to confirm the system reset' using errcode = '22023';
  end if;

  lock table
    public.plan_boards,
    public.plan_board_centers,
    public.board_entries,
    public.board_events,
    public.plan_queue_members,
    public.plan_center_audit,
    public.plan_activity_events,
    public.referral_commissions,
    public.beneficiary_reentry_requests,
    public.member_notifications,
    public.payment_reminder_logs
  in access exclusive mode;

  -- Protective triggers (permanent FIFO rows, append-only audit) are lifted only inside this transaction.
  alter table public.plan_queue_members disable trigger plan_queue_members_guard;
  alter table public.plan_center_audit disable trigger plan_center_audit_no_change;

  delete from public.board_events where true;
  get diagnostics v_events = row_count;
  delete from public.board_entries where true;
  get diagnostics v_entries = row_count;
  delete from public.beneficiary_reentry_requests where true;
  get diagnostics v_reentries = row_count;
  delete from public.plan_queue_members where true;
  get diagnostics v_queue = row_count;
  delete from public.plan_center_audit where true;
  get diagnostics v_audit = row_count;
  delete from public.plan_activity_events where true;
  get diagnostics v_activity = row_count;
  delete from public.referral_commissions where true;
  get diagnostics v_commissions = row_count;
  delete from public.member_notifications where true;
  get diagnostics v_notifications = row_count;
  delete from public.payment_reminder_logs where true;
  get diagnostics v_reminder_logs = row_count;

  alter table public.plan_queue_members enable trigger plan_queue_members_guard;
  alter table public.plan_center_audit enable trigger plan_center_audit_no_change;

  update public.plan_board_centers
  set center_user_id = null,
      center_username = null,
      entries_this_cycle = 0,
      completed_cycles = 0,
      center_points = 0,
      updated_at = now()
  where true;

  update public.plan_boards
  set center_user_id = null,
      center_username = null,
      entries_this_cycle = 0,
      completed_cycles = 0,
      center_points = 0,
      active_center_number = 1,
      is_unlocked = (plan_key = 'bronze'),
      updated_at = now()
  where true;

  insert into public.admin_audit_log (admin_id, action, details)
  values (
    v_admin,
    'reset_system',
    jsonb_build_object(
      'board_events', v_events,
      'board_entries', v_entries,
      'queue_members', v_queue,
      'center_audit', v_audit,
      'plan_activity_events', v_activity,
      'referral_commissions', v_commissions,
      'beneficiary_reentry_requests', v_reentries,
      'member_notifications', v_notifications,
      'payment_reminder_logs', v_reminder_logs
    )
  );

  return jsonb_build_object(
    'ok', true,
    'board_events', v_events,
    'board_entries', v_entries,
    'queue_members', v_queue,
    'center_audit', v_audit,
    'plan_activity_events', v_activity,
    'referral_commissions', v_commissions,
    'beneficiary_reentry_requests', v_reentries,
    'member_notifications', v_notifications,
    'payment_reminder_logs', v_reminder_logs
  );
end;
$$;

revoke all on function public.admin_reset_system_to_zero(text) from public, anon;
grant execute on function public.admin_reset_system_to_zero(text) to authenticated;
