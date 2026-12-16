-- TRUSTGIFT: board re-entry queue ("volta nos quadros") for all 5 tiers.
--
-- The placement itself already exists: admin_reintegrate_member_in_board (20261215160000) appends a new
-- active row at the END of the plan's FIFO line (MAX(queue_number) + 1), with no payment and no change to
-- history, tier or other members, then runs tg_fill_vacant_beneficiaries. This migration adds what was
-- missing around it:
--   * public.beneficiary_reentry_requests: one row per completed beneficiary cycle (zero_payment_verified
--     is always true: re-entry never needs a payment or proof). Closed to clients; only the RPCs read it.
--   * An AFTER UPDATE trigger on plan_queue_members: when tg_close_center_cycle (any version) stamps
--     completed_at, a pending request is queued automatically. tg_close_center_cycle itself is untouched.
--   * An AFTER INSERT trigger on plan_queue_members: when that member gets a new active row (re-entry by
--     an administrator, or any other path), the pending request is closed as approved.
--   * admin_list_beneficiary_reentries(p_plan_key) and admin_approve_beneficiary_reentry(p_request_id),
--     which delegates to admin_reintegrate_member_in_board so there is one placement code path.
--   * admin_reset_system_to_zero also empties the requests (everything else of its latest version kept).
-- Requires 20261215160000 and 20261215170000. Safe to run again.

create table if not exists public.beneficiary_reentry_requests (
  id uuid primary key default gen_random_uuid(),
  plan_key text not null references public.plan_boards (plan_key),
  user_id uuid not null,
  username text not null,
  queue_member_id uuid not null,
  completed_cycle integer,
  completed_center smallint,
  completed_at timestamptz,
  status text not null default 'pending' check (status in ('pending', 'approved')),
  zero_payment_verified boolean not null default true check (zero_payment_verified),
  created_at timestamptz not null default now(),
  approved_at timestamptz,
  approved_by uuid,
  unique (queue_member_id)
);

create index if not exists beneficiary_reentry_requests_plan_status_idx
  on public.beneficiary_reentry_requests (plan_key, status, created_at desc);
create index if not exists beneficiary_reentry_requests_user_idx
  on public.beneficiary_reentry_requests (user_id, plan_key);

alter table public.beneficiary_reentry_requests enable row level security;
revoke all on table public.beneficiary_reentry_requests from public, anon, authenticated;
grant all on table public.beneficiary_reentry_requests to service_role;

-- ---------------------------------------------------------------------------
-- Automatic enqueue on cycle close
-- ---------------------------------------------------------------------------
create or replace function public.tg_enqueue_beneficiary_reentry()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.beneficiary_reentry_requests (
    plan_key, user_id, username, queue_member_id, completed_cycle, completed_center, completed_at
  ) values (
    new.plan_key, new.user_id, new.username, new.id,
    new.completed_cycle, new.completed_center, new.completed_at
  )
  on conflict (queue_member_id) do nothing;
  return new;
end;
$$;

revoke all on function public.tg_enqueue_beneficiary_reentry() from public, anon, authenticated;

drop trigger if exists enqueue_beneficiary_reentry on public.plan_queue_members;
create trigger enqueue_beneficiary_reentry
  after update of completed_at on public.plan_queue_members
  for each row
  when (old.completed_at is null and new.completed_at is not null)
  execute function public.tg_enqueue_beneficiary_reentry();

-- A new active row for the member (re-entry or a new paid entry) closes their pending requests.
create or replace function public.tg_close_beneficiary_reentry_on_queue_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  update public.beneficiary_reentry_requests
  set status = 'approved',
      approved_at = now(),
      approved_by = auth.uid()
  where plan_key = new.plan_key
    and user_id = new.user_id
    and status = 'pending';
  return new;
end;
$$;

revoke all on function public.tg_close_beneficiary_reentry_on_queue_insert() from public, anon, authenticated;

drop trigger if exists close_beneficiary_reentry_on_queue_insert on public.plan_queue_members;
create trigger close_beneficiary_reentry_on_queue_insert
  after insert on public.plan_queue_members
  for each row execute function public.tg_close_beneficiary_reentry_on_queue_insert();

-- Backfill: every completed cycle already in history gets a row. Only the member's latest completed
-- cycle is pending, and only when they have no active row now; the others are already settled.
insert into public.beneficiary_reentry_requests (
  plan_key, user_id, username, queue_member_id, completed_cycle, completed_center, completed_at, status
)
select
  q.plan_key, q.user_id, q.username, q.id, q.completed_cycle, q.completed_center, q.completed_at,
  case
    when q.id = (
           select l.id from public.plan_queue_members as l
           where l.plan_key = q.plan_key and l.user_id = q.user_id and l.completed_at is not null
           order by l.completed_at desc, l.id desc limit 1
         )
         and not exists (
           select 1 from public.plan_queue_members as a
           where a.plan_key = q.plan_key and a.user_id = q.user_id
             and a.completed_at is null and a.removed_at is null
         )
      then 'pending'
    else 'approved'
  end
from public.plan_queue_members as q
where q.completed_at is not null
on conflict (queue_member_id) do nothing;

-- ---------------------------------------------------------------------------
-- Admin RPCs
-- ---------------------------------------------------------------------------
create or replace function public.admin_list_beneficiary_reentries(p_plan_key text default null)
returns table (
  request_id uuid,
  plan_key text,
  user_id uuid,
  username text,
  completed_cycle integer,
  completed_center smallint,
  completed_at timestamptz,
  status text,
  can_reintegrate boolean
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform public.assert_trustgift_admin();

  if p_plan_key is not null
     and p_plan_key not in ('bronze', 'silver', 'gold', 'platinum', 'palladium') then
    raise exception 'Unknown plan';
  end if;

  return query
  select
    r.id,
    r.plan_key::text,
    r.user_id,
    r.username::text,
    r.completed_cycle,
    r.completed_center,
    r.completed_at,
    r.status::text,
    (
      r.status = 'pending'
      and not public.is_member_blocked(r.user_id)
      and not exists (
        select 1 from public.plan_queue_members as q
        where q.plan_key = r.plan_key and q.user_id = r.user_id
          and q.completed_at is null and q.removed_at is null
      )
    )
  from public.beneficiary_reentry_requests as r
  where (p_plan_key is null or r.plan_key = p_plan_key)
    and r.status = 'pending'
  order by r.completed_at asc nulls last, r.created_at asc
  limit 500;
end;
$$;

revoke all on function public.admin_list_beneficiary_reentries(text) from public, anon;
grant execute on function public.admin_list_beneficiary_reentries(text) to authenticated;

create or replace function public.admin_approve_beneficiary_reentry(p_request_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_request public.beneficiary_reentry_requests%rowtype;
begin
  perform public.assert_trustgift_admin();

  select * into v_request
  from public.beneficiary_reentry_requests as r
  where r.id = p_request_id
  for update;
  if not found then
    raise exception 'Re-entry request not found';
  end if;
  if v_request.status <> 'pending' then
    raise exception 'This re-entry request was already handled';
  end if;

  -- Single placement path (end of the FIFO line, no payment, history untouched). Its insert
  -- closes this request through close_beneficiary_reentry_on_queue_insert.
  return public.admin_reintegrate_member_in_board(v_request.user_id, v_request.plan_key);
end;
$$;

revoke all on function public.admin_approve_beneficiary_reentry(uuid) from public, anon;
grant execute on function public.admin_approve_beneficiary_reentry(uuid) to authenticated;

-- ---------------------------------------------------------------------------
-- "Reset System to Zero": same as 20261215170000, plus the re-entry requests.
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
  v_reentries bigint;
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
    public.referral_commissions,
    public.beneficiary_reentry_requests
  in access exclusive mode;

  -- Protective triggers (permanent FIFO rows, append-only audit) are lifted only inside this transaction.
  alter table public.plan_queue_members disable trigger plan_queue_members_guard;
  alter table public.plan_center_audit disable trigger plan_center_audit_no_change;

  delete from public.board_events where true;
  get diagnostics v_events = row_count;
  delete from public.board_entries where true;
  get diagnostics v_entries = row_count;
  delete from public.beneficiary_reentry_requests where true;
  get diagnostics v_reentries = row_count;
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
      'referral_commissions', v_commissions,
      'beneficiary_reentry_requests', v_reentries
    )
  );

  return jsonb_build_object(
    'ok', true,
    'board_events', v_events,
    'board_entries', v_entries,
    'queue_members', v_queue,
    'center_audit', v_audit,
    'plan_activity_events', v_activity,
    'referral_commissions', v_commissions,
    'beneficiary_reentry_requests', v_reentries
  );
end;
$$;

revoke all on function public.admin_reset_system_to_zero(text) from public, anon;
grant execute on function public.admin_reset_system_to_zero(text) to authenticated;
