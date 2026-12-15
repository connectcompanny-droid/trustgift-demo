-- TRUSTGIFT: automatic 10% referral commission on the $15 board (bronze).
--
--   * profiles.referred_by (set at sign-up from the referral code) links a referred member (filleul)
--     to the referrer (parrain).
--   * public.referral_commissions: one row per confirmed $15 entry, written ONLY by the database
--     trigger below. The unique index on activity_id makes the award idempotent: the same confirmed
--     entry can never credit twice. Clients can only read their own rows (RLS) and cannot write.
--   * The trigger fires on plan_activity_events when an 'entry_requested' row becomes (or is inserted
--     as) 'confirmed'. That covers confirm_plan_entry (administrator accepts a proof) and
--     admin_promote_user_plan, whichever version of those functions is installed, without editing them.
--     Amount = round(plan_boards.entry_amount * 0.10, 2) for the plan whose entry_amount is 15
--     (bronze): 1.50.
--   * get_my_referral_commissions() returns only the caller's own totals, referrals and history.
--   * Entries confirmed before this migration are not back-filled (see the optional block at the end).
-- Builds on 20261212120000. Safe to run again.

create table if not exists public.referral_commissions (
  id uuid primary key default gen_random_uuid(),
  referrer_id uuid not null references auth.users (id) on delete cascade,
  referred_user_id uuid not null references auth.users (id) on delete cascade,
  referred_username text not null,
  plan_key text not null,
  activity_id uuid,
  entry_amount numeric(12, 2) not null check (entry_amount > 0),
  commission_rate numeric(5, 4) not null default 0.1000 check (commission_rate > 0 and commission_rate <= 1),
  commission_amount numeric(12, 2) not null check (commission_amount >= 0),
  status text not null default 'confirmed' check (status in ('confirmed')),
  created_at timestamptz not null default now(),
  constraint referral_commissions_not_self check (referrer_id <> referred_user_id)
);

create unique index if not exists referral_commissions_activity_uidx
  on public.referral_commissions (activity_id) where activity_id is not null;
create index if not exists referral_commissions_referrer_idx
  on public.referral_commissions (referrer_id, created_at desc);

alter table public.referral_commissions enable row level security;
revoke all on table public.referral_commissions from public, anon, authenticated;
grant select on table public.referral_commissions to authenticated;

drop policy if exists "Members read only their own commissions" on public.referral_commissions;
create policy "Members read only their own commissions"
  on public.referral_commissions for select to authenticated
  using ((select auth.uid()) = referrer_id);

create or replace function public.tg_award_referral_commission()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_referrer uuid;
  v_username text;
  v_amount numeric;
begin
  select p.referred_by, p.username into v_referrer, v_username
  from public.profiles as p where p.id = new.user_id;
  if v_referrer is null or v_referrer = new.user_id then
    return new;
  end if;

  -- Only the $15 board earns a commission.
  select b.entry_amount into v_amount
  from public.plan_boards as b
  where b.plan_key = new.plan_key and b.entry_amount = 15;
  if v_amount is null then
    return new;
  end if;

  insert into public.referral_commissions (
    referrer_id, referred_user_id, referred_username, plan_key, activity_id,
    entry_amount, commission_rate, commission_amount, created_at
  ) values (
    v_referrer, new.user_id, v_username, new.plan_key, new.id,
    v_amount, 0.1000, round(v_amount * 0.1000, 2), coalesce(new.confirmed_at, now())
  )
  on conflict (activity_id) where activity_id is not null do nothing;
  return new;
end;
$$;

revoke all on function public.tg_award_referral_commission() from public, anon, authenticated;

drop trigger if exists award_referral_commission_on_insert on public.plan_activity_events;
create trigger award_referral_commission_on_insert
after insert on public.plan_activity_events
for each row when (new.event_type = 'entry_requested' and new.entry_status = 'confirmed')
execute function public.tg_award_referral_commission();

drop trigger if exists award_referral_commission_on_confirm on public.plan_activity_events;
create trigger award_referral_commission_on_confirm
after update of entry_status on public.plan_activity_events
for each row when (
  new.event_type = 'entry_requested' and new.entry_status = 'confirmed'
  and old.entry_status is distinct from 'confirmed'
)
execute function public.tg_award_referral_commission();

create or replace function public.get_my_referral_commissions()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null then
    raise exception 'Sign in to view your referral commissions' using errcode = '28000';
  end if;

  return jsonb_build_object(
    'total_referrals_count',
      (select count(distinct c.referred_user_id) from public.referral_commissions as c where c.referrer_id = v_me),
    'total_commission_amount',
      coalesce((select sum(c.commission_amount) from public.referral_commissions as c where c.referrer_id = v_me), 0),
    'referrals', coalesce((
      select jsonb_agg(r order by r.last_at desc)
      from (
        select c.referred_user_id, c.referred_username,
               count(*)::integer as entries,
               sum(c.commission_amount) as commission_amount,
               max(c.created_at) as last_at
        from public.referral_commissions as c
        where c.referrer_id = v_me
        group by c.referred_user_id, c.referred_username
      ) as r
    ), '[]'::jsonb),
    'commissions', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', c.id,
        'referred_username', c.referred_username,
        'plan_key', c.plan_key,
        'entry_amount', c.entry_amount,
        'commission_rate', c.commission_rate,
        'commission_amount', c.commission_amount,
        'created_at', c.created_at
      ) order by c.created_at desc, c.id)
      from public.referral_commissions as c
      where c.referrer_id = v_me
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.get_my_referral_commissions() from public, anon;
grant execute on function public.get_my_referral_commissions() to authenticated;

-- ---------------------------------------------------------------------------
-- "Reset System to Zero" also clears the commissions of the entries it erases.
-- profiles (and so referred_by / referral codes) are never touched.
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
    public.referral_commissions
  in access exclusive mode;

  -- Protective triggers (permanent FIFO rows, append-only audit) are lifted only inside this transaction.
  alter table public.plan_queue_members disable trigger plan_queue_members_guard;
  alter table public.plan_center_audit disable trigger plan_center_audit_no_change;

  delete from public.board_events where true;
  get diagnostics v_events = row_count;
  delete from public.board_entries where true;
  get diagnostics v_entries = row_count;
  delete from public.plan_queue_members where true;
  get diagnostics v_queue = row_count;
  delete from public.plan_center_audit where true;
  get diagnostics v_audit = row_count;
  delete from public.plan_activity_events where true;
  get diagnostics v_activity = row_count;
  -- Commissions belong to the confirmed entries that were just erased; profiles and referral links stay.
  delete from public.referral_commissions where true;
  get diagnostics v_commissions = row_count;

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
      'referral_commissions', v_commissions
    )
  );

  return jsonb_build_object(
    'ok', true,
    'board_events', v_events,
    'board_entries', v_entries,
    'queue_members', v_queue,
    'center_audit', v_audit,
    'plan_activity_events', v_activity,
    'referral_commissions', v_commissions
  );
end;
$$;

revoke all on function public.admin_reset_system_to_zero(text) from public, anon;
grant execute on function public.admin_reset_system_to_zero(text) to authenticated;

-- Optional, NOT run automatically: credit $15 entries confirmed before this migration.
-- insert into public.referral_commissions (referrer_id, referred_user_id, referred_username, plan_key,
--   activity_id, entry_amount, commission_amount, created_at)
-- select p.referred_by, a.user_id, p.username, a.plan_key, a.id, b.entry_amount,
--        round(b.entry_amount * 0.1000, 2), coalesce(a.confirmed_at, a.created_at)
-- from public.plan_activity_events a
-- join public.profiles p on p.id = a.user_id and p.referred_by is not null
-- join public.plan_boards b on b.plan_key = a.plan_key and b.entry_amount = 15
-- where a.event_type = 'entry_requested' and a.entry_status = 'confirmed'
-- on conflict (activity_id) where activity_id is not null do nothing;
