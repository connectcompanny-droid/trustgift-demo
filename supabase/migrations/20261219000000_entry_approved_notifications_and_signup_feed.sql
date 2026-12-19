-- TRUSTGIFT: (1) notify a member when an administrator approves their entry/payment proof;
--            (2) bell: list of the member's recent notifications + "mark all as read";
--            (3) signup feed: a masked, public announcement row for each new member (quick pop-up).
-- Safe to run again.

-- (1) Entry approved -> in-app notification --------------------------------------------------------
create or replace function public.tg_notify_entry_approved()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.member_notifications (user_id, type, title, body, metadata)
  values (
    new.user_id,
    'entry_approved',
    'Your entry was approved',
    'The administrator approved your payment proof. Your entry on the ' || initcap(coalesce(new.plan_key, '')) || ' board is confirmed.',
    jsonb_build_object('activity_id', new.id, 'plan_key', new.plan_key, 'cta', 'boards')
  );
  return new;
end;
$$;

revoke all on function public.tg_notify_entry_approved() from public, anon, authenticated;

drop trigger if exists notify_entry_approved_on_insert on public.plan_activity_events;
create trigger notify_entry_approved_on_insert
after insert on public.plan_activity_events
for each row when (new.event_type = 'entry_requested' and new.entry_status = 'confirmed')
execute function public.tg_notify_entry_approved();

drop trigger if exists notify_entry_approved_on_confirm on public.plan_activity_events;
create trigger notify_entry_approved_on_confirm
after update of entry_status on public.plan_activity_events
for each row when (
  new.event_type = 'entry_requested' and new.entry_status = 'confirmed'
  and old.entry_status is distinct from 'confirmed'
)
execute function public.tg_notify_entry_approved();

-- (2) Bell RPCs ------------------------------------------------------------------------------------
create or replace function public.get_my_notifications()
returns table (
  id uuid,
  type text,
  title text,
  body text,
  metadata jsonb,
  is_read boolean,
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
  select n.id, n.type::text, n.title::text, n.body::text, n.metadata, n.is_read, n.created_at
  from public.member_notifications as n
  where n.user_id = auth.uid()
  order by n.created_at desc
  limit 30;
end;
$$;

revoke all on function public.get_my_notifications() from public, anon;
grant execute on function public.get_my_notifications() to authenticated;

create or replace function public.mark_all_my_notifications_read()
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'Sign in is required' using errcode = '28000';
  end if;
  update public.member_notifications set is_read = true where user_id = auth.uid() and not is_read;
end;
$$;

revoke all on function public.mark_all_my_notifications_read() from public, anon;
grant execute on function public.mark_all_my_notifications_read() to authenticated;

-- (3) Signup feed: only a masked username and the country are published ----------------------------
create table if not exists public.signup_announcements (
  id uuid primary key default gen_random_uuid(),
  masked_username text not null,
  country text,
  created_at timestamptz not null default now()
);

create index if not exists signup_announcements_created_idx on public.signup_announcements (created_at desc);

alter table public.signup_announcements enable row level security;
revoke all on table public.signup_announcements from public, anon, authenticated;
grant select on table public.signup_announcements to anon, authenticated;
grant all on table public.signup_announcements to service_role;

drop policy if exists "Anyone can read signup announcements" on public.signup_announcements;
create policy "Anyone can read signup announcements"
  on public.signup_announcements for select to anon, authenticated
  using (true);

create or replace function public.tg_announce_signup()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.signup_announcements (masked_username, country)
  values (left(coalesce(new.username, 'new'), 2) || '***', new.country);
  return new;
end;
$$;

revoke all on function public.tg_announce_signup() from public, anon, authenticated;

drop trigger if exists announce_signup_on_profile on public.profiles;
create trigger announce_signup_on_profile
after insert on public.profiles
for each row execute function public.tg_announce_signup();

-- Realtime: deliver both tables live (member_notifications is filtered per user by RLS).
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    begin
      alter publication supabase_realtime add table public.signup_announcements;
    exception when duplicate_object then null;
    end;
    begin
      alter publication supabase_realtime add table public.member_notifications;
    exception when duplicate_object then null;
    end;
  end if;
end $$;
