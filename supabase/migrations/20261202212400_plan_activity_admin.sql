create table if not exists public.plan_activity_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users (id) on delete cascade,
  plan_key text not null check (plan_key in ('bronze', 'silver', 'gold', 'platinum', 'palladium')),
  event_type text not null check (event_type in ('plan_selected', 'demo_entry', 'attachment_submitted')),
  attachment_path text,
  attachment_name text,
  attachment_mime text,
  created_at timestamptz not null default now(),
  constraint plan_activity_attachment_details check (
    (
      event_type = 'attachment_submitted'
      and attachment_path is not null
      and attachment_name is not null
      and attachment_mime in ('image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf')
    )
    or (
      event_type in ('plan_selected', 'demo_entry')
      and attachment_path is null
      and attachment_name is null
      and attachment_mime is null
    )
  )
);

create index if not exists plan_activity_events_created_at_idx
  on public.plan_activity_events (created_at desc);
create index if not exists plan_activity_events_user_created_idx
  on public.plan_activity_events (user_id, created_at desc);

alter table public.plan_activity_events enable row level security;
revoke all on table public.plan_activity_events from public, anon, authenticated;
grant select, insert on table public.plan_activity_events to authenticated;

drop policy if exists "Members can record their own plan activity" on public.plan_activity_events;
create policy "Members can record their own plan activity"
  on public.plan_activity_events for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and (
      (
        event_type in ('plan_selected', 'demo_entry')
        and attachment_path is null
        and attachment_name is null
        and attachment_mime is null
      )
      or (
        event_type = 'attachment_submitted'
        and attachment_path like (select auth.uid())::text || '/%'
      )
    )
  );

drop policy if exists "Members and platform owner can view plan activity" on public.plan_activity_events;
create policy "Members and platform owner can view plan activity"
  on public.plan_activity_events for select to authenticated
  using (
    user_id = (select auth.uid())
    or coalesce((select auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true', false)
  );

drop policy if exists "Platform owner can view profiles for plan activity" on public.profiles;
create policy "Platform owner can view profiles for plan activity"
  on public.profiles for select to authenticated
  using (
    coalesce((select auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true', false)
  );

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
    and exists (
      select 1
      from storage.buckets as bucket
      where bucket.id = 'support-attachments' and bucket.public is false
    )
    and to_regprocedure('public.my_referral_stats()') is not null
    and to_regprocedure('public.my_referrals()') is not null
    and to_regprocedure('public.public_leaderboard()') is not null;
$$;

revoke all on function public.member_workflows_ready() from public;
grant execute on function public.member_workflows_ready() to anon, authenticated;
