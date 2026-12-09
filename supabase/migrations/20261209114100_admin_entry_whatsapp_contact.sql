drop function if exists public.admin_plan_entry_requests();

create function public.admin_plan_entry_requests()
returns table (
  activity_id uuid,
  user_id uuid,
  plan_key text,
  requested_at timestamptz,
  first_name text,
  last_name text,
  username text,
  email text,
  whatsapp_country_code text,
  whatsapp_number text,
  usdt_address text,
  attachment_path text,
  attachment_name text,
  attachment_mime text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null
     or not coalesce((auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true', false) then
    raise exception 'Only a TrustGift administrator can view entry requests';
  end if;

  return query
  select
    request.id,
    request.user_id,
    request.plan_key::text,
    request.created_at,
    profile.first_name::text,
    profile.last_name::text,
    profile.username::text,
    coalesce(auth_user.email::text, '')::text,
    contact.whatsapp_country_code::text,
    contact.whatsapp_number::text,
    request.usdt_address::text,
    proof.attachment_path::text,
    proof.attachment_name::text,
    proof.attachment_mime::text
  from public.plan_activity_events as request
  join auth.users as auth_user on auth_user.id = request.user_id
  left join public.profiles as profile on profile.id = request.user_id
  left join public.profile_contacts as contact on contact.user_id = request.user_id
  left join lateral (
    select
      submitted_file.attachment_path,
      submitted_file.attachment_name,
      submitted_file.attachment_mime
    from public.plan_activity_events as submitted_file
    where submitted_file.user_id = request.user_id
      and submitted_file.plan_key = request.plan_key
      and submitted_file.event_type = 'attachment_submitted'
    order by submitted_file.created_at desc, submitted_file.id desc
    limit 1
  ) as proof on true
  where request.event_type = 'entry_requested'
    and request.entry_status = 'pending'
  order by request.created_at asc;
end;
$$;

revoke all on function public.admin_plan_entry_requests() from public, anon;
grant execute on function public.admin_plan_entry_requests() to authenticated;
