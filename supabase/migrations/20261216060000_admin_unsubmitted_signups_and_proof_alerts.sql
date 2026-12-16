-- TRUSTGIFT: Admin "signups without proof" view and live payment-proof alerts.
--
--   * payment_reminder_pending_members(p_include_unconfirmed): same list as before (reminders still go
--     only to e-mail-confirmed members), plus an email_confirmed flag. The Admin view asks for the
--     unconfirmed ones too, so a member who just registered appears at once.
--   * admin_get_payment_reminder_dashboard(p_search): settings, counts (everyone without a proof,
--     members a batch send would reach now) and the list, searchable by @username or e-mail.
--   * admin_recent_payment_proofs(p_since): the payment proofs (attachment_submitted events) the Admin
--     console polls to ring the sound alert; Realtime events only trigger an earlier poll.
--   * plan_activity_events joins the supabase_realtime publication so the Admin console is notified
--     the moment a proof is uploaded (RLS still decides who receives the event).
-- Requires 20261216050000. Safe to run again.

drop function if exists public.payment_reminder_pending_members();

create or replace function public.payment_reminder_pending_members(p_include_unconfirmed boolean default false)
returns table (
  user_id uuid,
  username text,
  email text,
  language text,
  registered_at timestamptz,
  reminder_count integer,
  last_reminded_at timestamptz,
  email_confirmed boolean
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
    l.last_at,
    (u.email_confirmed_at is not null)
  from public.profiles as p
  join auth.users as u on u.id = p.id
  left join lateral (
    select count(*) as n, max(log.created_at) as last_at
    from public.payment_reminder_logs as log
    where log.user_id = p.id
  ) as l on true
  where u.email is not null
    and (p_include_unconfirmed or u.email_confirmed_at is not null)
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

revoke all on function public.payment_reminder_pending_members(boolean) from public, anon, authenticated;
grant execute on function public.payment_reminder_pending_members(boolean) to service_role;

drop function if exists public.admin_get_payment_reminder_dashboard();

create or replace function public.admin_get_payment_reminder_dashboard(p_search text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  s public.payment_reminder_settings%rowtype;
  v_search text := nullif(btrim(coalesce(p_search, '')), '');
  v_pattern text;
begin
  perform public.assert_trustgift_admin();
  select * into s from public.payment_reminder_settings where id = 1;
  if v_search is not null then
    v_pattern := '%' || replace(replace(replace(lower(ltrim(v_search, '@')), '\', '\\'), '%', '\%'), '_', '\_') || '%';
  end if;

  return jsonb_build_object(
    'settings', jsonb_build_object(
      'auto_enabled', s.auto_enabled,
      'initial_delay_minutes', s.initial_delay_minutes,
      'repeat_interval_minutes', s.repeat_interval_minutes,
      'max_reminders', s.max_reminders,
      'updated_at', s.updated_at
    ),
    'pending_count', (select count(*) from public.payment_reminder_pending_members(true)),
    'eligible_count', (
      select count(*) from public.payment_reminder_pending_members(false) as pm
      where pm.reminder_count < s.max_reminders
        and (pm.last_reminded_at is null
             or pm.last_reminded_at + make_interval(mins => s.repeat_interval_minutes) <= now())
    ),
    'members', coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'user_id', pm.user_id,
          'username', pm.username,
          'email', pm.email,
          'registered_at', pm.registered_at,
          'reminder_count', pm.reminder_count,
          'last_reminded_at', pm.last_reminded_at,
          'email_confirmed', pm.email_confirmed,
          'maxed_out', pm.reminder_count >= s.max_reminders
        ) order by pm.registered_at desc
      )
      from (
        select * from public.payment_reminder_pending_members(true) as x
        where v_pattern is null
           or lower(x.username) like v_pattern escape '\'
           or lower(x.email) like v_pattern escape '\'
        order by x.registered_at desc
        limit 200
      ) as pm
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.admin_get_payment_reminder_dashboard(text) from public, anon;
grant execute on function public.admin_get_payment_reminder_dashboard(text) to authenticated;

create or replace function public.admin_recent_payment_proofs(p_since timestamptz default null)
returns table (
  activity_id uuid,
  user_id uuid,
  username text,
  plan_key text,
  created_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform public.assert_trustgift_admin();

  if p_since is null then
    return query
    select ev.id, ev.user_id, pr.username::text, ev.plan_key::text, ev.created_at
    from public.plan_activity_events as ev
    left join public.profiles as pr on pr.id = ev.user_id
    where ev.event_type = 'attachment_submitted'
    order by ev.created_at desc
    limit 50;
  else
    return query
    select ev.id, ev.user_id, pr.username::text, ev.plan_key::text, ev.created_at
    from public.plan_activity_events as ev
    left join public.profiles as pr on pr.id = ev.user_id
    where ev.event_type = 'attachment_submitted' and ev.created_at > p_since
    order by ev.created_at asc
    limit 50;
  end if;
end;
$$;

revoke all on function public.admin_recent_payment_proofs(timestamptz) from public, anon;
grant execute on function public.admin_recent_payment_proofs(timestamptz) to authenticated;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime')
     and not exists (
       select 1 from pg_publication_tables
       where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'plan_activity_events'
     ) then
    alter publication supabase_realtime add table public.plan_activity_events;
  end if;
end;
$$;
