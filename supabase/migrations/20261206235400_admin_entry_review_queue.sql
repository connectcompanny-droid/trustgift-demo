alter table public.plan_activity_events
  add column if not exists entry_status text,
  add column if not exists confirmed_at timestamptz,
  add column if not exists confirmed_by uuid,
  add column if not exists rejected_at timestamptz,
  add column if not exists rejected_by uuid;

update public.plan_activity_events
set entry_status = 'pending'
where event_type = 'entry_requested'
  and entry_status is null;

alter table public.plan_activity_events
  drop constraint if exists plan_activity_entry_confirmation_state;

alter table public.plan_activity_events
  add constraint plan_activity_entry_confirmation_state check (
    (
      event_type = 'entry_requested'
      and (
        (
          entry_status = 'pending'
          and confirmed_at is null
          and confirmed_by is null
          and rejected_at is null
          and rejected_by is null
        )
        or (
          entry_status = 'confirmed'
          and confirmed_at is not null
          and confirmed_by is not null
          and rejected_at is null
          and rejected_by is null
        )
        or (
          entry_status = 'rejected'
          and confirmed_at is null
          and confirmed_by is null
          and rejected_at is not null
          and rejected_by is not null
        )
      )
    )
    or (
      event_type <> 'entry_requested'
      and entry_status is null
      and confirmed_at is null
      and confirmed_by is null
      and rejected_at is null
      and rejected_by is null
    )
  );

drop policy if exists "Users and support agents view support attachments" on storage.objects;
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

create or replace function public.admin_plan_entry_requests()
returns table (
  activity_id uuid,
  user_id uuid,
  plan_key text,
  requested_at timestamptz,
  first_name text,
  last_name text,
  username text,
  email text,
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
    request.plan_key,
    request.created_at,
    profile.first_name,
    profile.last_name,
    profile.username,
    coalesce(auth_user.email, ''),
    proof.attachment_path,
    proof.attachment_name,
    proof.attachment_mime
  from public.plan_activity_events as request
  join auth.users as auth_user on auth_user.id = request.user_id
  left join public.profiles as profile on profile.id = request.user_id
  left join lateral (
    select
      submitted_file.attachment_path,
      submitted_file.attachment_name,
      submitted_file.attachment_mime
    from public.plan_activity_events as submitted_file
    where submitted_file.user_id = request.user_id
      and submitted_file.plan_key = request.plan_key
      and submitted_file.event_type = 'attachment_submitted'
    order by submitted_file.created_at desc
    limit 1
  ) as proof on true
  where request.event_type = 'entry_requested'
    and request.entry_status = 'pending'
  order by request.created_at asc;
end;
$$;

create or replace function public.reject_plan_entry(p_activity_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  administrator_id uuid := auth.uid();
begin
  if administrator_id is null
     or not coalesce((auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true', false) then
    raise exception 'Only a TrustGift administrator can reject plan entries';
  end if;

  update public.plan_activity_events
  set entry_status = 'rejected',
      rejected_at = now(),
      rejected_by = administrator_id
  where id = p_activity_id
    and event_type = 'entry_requested'
    and entry_status = 'pending';

  return found;
end;
$$;

revoke all on function public.admin_plan_entry_requests() from public, anon;
grant execute on function public.admin_plan_entry_requests() to authenticated;

revoke all on function public.reject_plan_entry(uuid) from public, anon;
grant execute on function public.reject_plan_entry(uuid) to authenticated;
