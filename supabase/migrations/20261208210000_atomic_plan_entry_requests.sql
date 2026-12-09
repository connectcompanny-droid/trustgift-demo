with latest_proofs as (
  select distinct on (proof.user_id, proof.plan_key)
    proof.user_id,
    proof.plan_key,
    proof.created_at
  from public.plan_activity_events as proof
  where proof.event_type = 'attachment_submitted'
  order by proof.user_id, proof.plan_key, proof.created_at desc, proof.id desc
)
insert into public.plan_activity_events (user_id, plan_key, event_type, entry_status)
select proof.user_id, proof.plan_key, 'entry_requested', 'pending'
from latest_proofs as proof
where not exists (
  select 1
  from public.plan_activity_events as request
  where request.user_id = proof.user_id
    and request.plan_key = proof.plan_key
    and request.event_type = 'entry_requested'
    and request.entry_status = 'pending'
)
and not exists (
  select 1
  from public.plan_activity_events as request
  where request.user_id = proof.user_id
    and request.plan_key = proof.plan_key
    and request.event_type = 'entry_requested'
    and request.entry_status in ('confirmed', 'rejected')
    and request.created_at >= proof.created_at
);

create or replace function public.submit_plan_entry_proof(
  p_plan_key text,
  p_attachment_path text,
  p_attachment_name text,
  p_attachment_mime text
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
    insert into public.plan_activity_events (user_id, plan_key, event_type, entry_status)
    values (member_id, p_plan_key, 'entry_requested', 'pending')
    returning id into request_id;
  end if;

  return request_id;
end;
$$;

revoke all on function public.submit_plan_entry_proof(text, text, text, text) from public, anon;
grant execute on function public.submit_plan_entry_proof(text, text, text, text) to authenticated;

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
    and to_regprocedure('public.submit_plan_entry_proof(text,text,text,text)') is not null
    and to_regprocedure('public.confirm_plan_entry(uuid)') is not null
    and to_regprocedure('public.get_boards_state()') is not null
    and to_regprocedure('public.my_referral_stats()') is not null
    and to_regprocedure('public.my_referrals()') is not null
    and to_regprocedure('public.public_leaderboard()') is not null;
$$;

revoke all on function public.member_workflows_ready() from public;
grant execute on function public.member_workflows_ready() to anon, authenticated;
