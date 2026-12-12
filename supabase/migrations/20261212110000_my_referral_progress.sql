-- TRUSTGIFT: referral progress for the member dashboard.
-- For every member invited with the caller's referral code (profiles.referred_by = auth.uid())
-- returns: whether the invitee joined/confirmed the account and whether a plan payment (entry
-- request) was confirmed, pending, rejected or never sent. Only the caller's direct network is
-- readable; only username and plan/status data are returned (no name, e-mail or wallet).

create or replace function public.my_referral_progress()
returns table (
  invited_user_id uuid,
  username text,
  joined_at timestamptz,
  is_joined_confirmed boolean,
  email_confirmed_at timestamptz,
  payment_confirmed boolean,
  entry_status text,
  payment_status_label text,
  confirmed_plan_key text,
  confirmed_plan_name text,
  confirmed_amount numeric,
  payment_confirmed_at timestamptz
)
language sql
stable
security definer
set search_path = ''
as $$
  select
    referral.id,
    referral.username,
    referral.created_at,
    invitee.email_confirmed_at is not null,
    invitee.email_confirmed_at,
    paid.plan_key is not null,
    case
      when paid.plan_key is not null then 'confirmed'
      when latest.entry_status = 'pending' then 'pending'
      when latest.entry_status = 'rejected' then 'rejected'
      else 'none'
    end,
    case
      when paid.plan_key is not null then 'Payment confirmed'
      when latest.entry_status = 'pending' then 'Payment pending'
      when latest.entry_status = 'rejected' then 'Payment rejected'
      else 'No payment confirmed yet'
    end,
    paid.plan_key,
    paid.plan_name,
    paid.entry_amount,
    paid.confirmed_at
  from public.profiles as referral
  left join auth.users as invitee on invitee.id = referral.id
  -- Highest confirmed plan of the invitee (largest entry amount, then most recent).
  left join lateral (
    select request.plan_key, board.plan_name, board.entry_amount, request.confirmed_at
    from public.plan_activity_events as request
    join public.plan_boards as board on board.plan_key = request.plan_key
    where request.user_id = referral.id
      and request.event_type = 'entry_requested'
      and request.entry_status = 'confirmed'
    order by board.entry_amount desc, request.confirmed_at desc nulls last
    limit 1
  ) as paid on true
  -- Most recent request, used when nothing is confirmed yet.
  left join lateral (
    select request.entry_status
    from public.plan_activity_events as request
    where request.user_id = referral.id
      and request.event_type = 'entry_requested'
    order by request.created_at desc, request.id desc
    limit 1
  ) as latest on true
  where referral.referred_by = (select auth.uid())
  order by referral.created_at desc;
$$;

revoke all on function public.my_referral_progress() from public, anon;
grant execute on function public.my_referral_progress() to authenticated;
