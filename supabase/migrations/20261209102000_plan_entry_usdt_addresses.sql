alter table public.plan_activity_events
  add column if not exists usdt_address text;

alter table public.plan_activity_events
  drop constraint if exists plan_activity_usdt_address_check;

alter table public.plan_activity_events
  add constraint plan_activity_usdt_address_check check (
    usdt_address is null
    or (
      event_type = 'entry_requested'
      and usdt_address ~ '^0x[A-Fa-f0-9]{40}$'
    )
  );

drop function if exists public.submit_plan_entry_proof(text, text, text, text);

create function public.submit_plan_entry_proof(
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
     or length(trim(p_attachment_name)) = 0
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

create or replace function public.require_usdt_address_before_entry_confirmation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.event_type = 'entry_requested'
     and new.entry_status = 'confirmed'
     and old.entry_status is distinct from new.entry_status
     and new.usdt_address is null then
    raise exception 'A USDT wallet address is required before accepting this request';
  end if;

  return new;
end;
$$;

revoke all on function public.require_usdt_address_before_entry_confirmation() from public, anon, authenticated;

drop trigger if exists require_usdt_address_before_entry_confirmation on public.plan_activity_events;
create trigger require_usdt_address_before_entry_confirmation
  before update of entry_status on public.plan_activity_events
  for each row execute function public.require_usdt_address_before_entry_confirmation();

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
    request.plan_key,
    request.created_at,
    profile.first_name,
    profile.last_name,
    profile.username,
    coalesce(auth_user.email, ''),
    request.usdt_address,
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
    and to_regprocedure('public.submit_plan_entry_proof(text,text,text,text,text)') is not null
    and to_regprocedure('public.confirm_plan_entry(uuid)') is not null
    and to_regprocedure('public.get_boards_state()') is not null
    and to_regprocedure('public.my_referral_stats()') is not null
    and to_regprocedure('public.my_referrals()') is not null
    and to_regprocedure('public.public_leaderboard()') is not null;
$$;

revoke all on function public.member_workflows_ready() from public;
grant execute on function public.member_workflows_ready() to anon, authenticated;

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  new_profile_id uuid := new.id;
  new_username text := lower(trim(coalesce(new.raw_user_meta_data ->> 'username', '')));
  new_first_name text := trim(coalesce(new.raw_user_meta_data ->> 'first_name', ''));
  new_last_name text := trim(coalesce(new.raw_user_meta_data ->> 'last_name', ''));
  new_country text := trim(coalesce(new.raw_user_meta_data ->> 'country', ''));
  entered_referral_code text := upper(trim(coalesce(new.raw_user_meta_data ->> 'referral_code', '')));
  referring_profile_id uuid;
  new_referral_code text;
  legal_data jsonb := coalesce(new.raw_user_meta_data -> 'legal_acceptance', '{}'::jsonb);
begin
  if legal_data ->> 'age_confirmed' is distinct from 'true'
     or legal_data ->> 'gift_risk_acknowledged' is distinct from 'true'
     or legal_data ->> 'terms_accepted' is distinct from 'true' then
    raise exception 'Required legal acknowledgements are missing';
  end if;

  if entered_referral_code <> '' then
    select p.id
      into referring_profile_id
      from public.profiles as p
      where p.referral_code = entered_referral_code;

    if referring_profile_id is null then
      raise exception 'Referral code is invalid';
    end if;
  end if;

  loop
    new_referral_code := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 8));
    exit when not exists (
      select 1 from public.profiles as p where p.referral_code = new_referral_code
    );
  end loop;

  insert into public.profiles (
    id, username, first_name, last_name, country, referral_code, referred_by
  ) values (
    new_profile_id,
    new_username,
    new_first_name,
    new_last_name,
    new_country,
    new_referral_code,
    referring_profile_id
  );

  insert into public.legal_acceptances (
    user_id,
    terms_version,
    privacy_version,
    age_confirmed,
    gift_risk_acknowledged,
    terms_accepted
  ) values (
    new_profile_id,
    '2026-12-v1',
    '2026-12-v2',
    true,
    true,
    true
  );

  return new;
end;
$$;
