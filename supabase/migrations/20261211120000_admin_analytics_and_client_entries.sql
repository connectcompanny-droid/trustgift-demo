-- Admin analytics + per-client entry list. Admin only (JWT app_metadata.trustgift_admin).
-- Safe to re-run.

drop function if exists public.admin_client_entries(integer);
create function public.admin_client_entries(p_limit integer default 2000)
returns table (
  activity_id uuid,
  user_id uuid,
  plan_key text,
  entry_status text,
  requested_at timestamptz,
  confirmed_at timestamptz,
  rejected_at timestamptz,
  first_name text,
  last_name text,
  username text,
  email text,
  whatsapp_country_code text,
  whatsapp_number text,
  usdt_address text,
  attachment_path text,
  attachment_name text,
  attachment_mime text,
  proof_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform public.assert_trustgift_admin();

  return query
  select
    request.id,
    request.user_id,
    request.plan_key::text,
    coalesce(request.entry_status, 'pending')::text,
    request.created_at,
    request.confirmed_at,
    request.rejected_at,
    profile.first_name::text,
    profile.last_name::text,
    profile.username::text,
    coalesce(auth_user.email::text, '')::text,
    contact.whatsapp_country_code::text,
    contact.whatsapp_number::text,
    request.usdt_address::text,
    proof.attachment_path::text,
    proof.attachment_name::text,
    proof.attachment_mime::text,
    proof.created_at
  from public.plan_activity_events as request
  left join auth.users as auth_user on auth_user.id = request.user_id
  left join public.profiles as profile on profile.id = request.user_id
  left join public.profile_contacts as contact on contact.user_id = request.user_id
  left join lateral (
    select f.attachment_path, f.attachment_name, f.attachment_mime, f.created_at
    from public.plan_activity_events as f
    where f.user_id = request.user_id
      and f.plan_key = request.plan_key
      and f.event_type = 'attachment_submitted'
    order by f.created_at desc, f.id desc
    limit 1
  ) as proof on true
  where request.event_type = 'entry_requested'
  order by request.created_at desc
  limit greatest(1, least(coalesce(p_limit, 2000), 5000));
end;
$$;

revoke all on function public.admin_client_entries(integer) from public, anon;
grant execute on function public.admin_client_entries(integer) to authenticated;

drop function if exists public.admin_analytics_summary(integer);
create function public.admin_analytics_summary(p_days integer default 30)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_days integer := greatest(7, least(coalesce(p_days, 30), 180));
  v_since date := current_date - (greatest(7, least(coalesce(p_days, 30), 180)) - 1);
  v_people jsonb;
  v_daily jsonb;
  v_board jsonb;
begin
  perform public.assert_trustgift_admin();

  select jsonb_build_object(
    'registered', (select count(*) from public.profiles),
    'selected_plan', (select count(distinct user_id) from public.plan_activity_events where event_type = 'plan_selected'),
    'requested', (select count(distinct user_id) from public.plan_activity_events where event_type = 'entry_requested'),
    'with_proof', (select count(distinct user_id) from public.plan_activity_events where event_type = 'attachment_submitted'),
    'confirmed', (select count(distinct user_id) from public.plan_activity_events where event_type = 'entry_requested' and entry_status = 'confirmed'),
    'pending', (select count(distinct user_id) from public.plan_activity_events where event_type = 'entry_requested' and coalesce(entry_status, 'pending') = 'pending'),
    'rejected', (select count(distinct user_id) from public.plan_activity_events where event_type = 'entry_requested' and entry_status = 'rejected')
  ) into v_people;

  select coalesce(jsonb_agg(jsonb_build_object(
    'day', d.day,
    'requested', (select count(*) from public.plan_activity_events e where e.event_type = 'entry_requested' and e.created_at::date = d.day),
    'proofs', (select count(*) from public.plan_activity_events e where e.event_type = 'attachment_submitted' and e.created_at::date = d.day),
    'confirmed', (select count(*) from public.plan_activity_events e where e.event_type = 'entry_requested' and e.confirmed_at::date = d.day),
    'rejected', (select count(*) from public.plan_activity_events e where e.event_type = 'entry_requested' and e.rejected_at::date = d.day),
    'advances', (select count(*) from public.board_events b where b.event_kind in ('advance', 'complete') and b.created_at::date = d.day)
  ) order by d.day), '[]'::jsonb)
  into v_daily
  from (select generate_series(v_since, current_date, interval '1 day')::date as day) as d;

  select coalesce(jsonb_agg(jsonb_build_object(
    'plan_key', p.plan_key,
    'pending', (select count(*) from public.plan_activity_events e where e.plan_key = p.plan_key and e.event_type = 'entry_requested' and coalesce(e.entry_status, 'pending') = 'pending'),
    'confirmed', (select count(*) from public.plan_activity_events e where e.plan_key = p.plan_key and e.event_type = 'entry_requested' and e.entry_status = 'confirmed'),
    'rejected', (select count(*) from public.plan_activity_events e where e.plan_key = p.plan_key and e.event_type = 'entry_requested' and e.entry_status = 'rejected'),
    'advances', (select count(*) from public.board_events b where b.plan_key = p.plan_key and b.event_kind = 'advance'),
    'cycles', (select count(*) from public.board_events b where b.plan_key = p.plan_key and b.event_kind = 'complete')
  )), '[]'::jsonb)
  into v_board
  from public.plan_boards as p;

  return jsonb_build_object('days', v_days, 'people', v_people, 'daily', v_daily, 'plans', v_board);
end;
$$;

revoke all on function public.admin_analytics_summary(integer) from public, anon;
grant execute on function public.admin_analytics_summary(integer) to authenticated;
