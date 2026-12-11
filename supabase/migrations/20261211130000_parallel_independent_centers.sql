-- TRUSTGIFT: 3 independent parallel centers per plan.
--
-- Each plan (bronze, silver, gold, platinum, palladium) has 3 centers. Every center has
--   * exactly one beneficiary (plan_board_centers.center_user_id), stored OUTSIDE the donor slots, and
--   * up to 10 donor slots (board_entries.slot_number 1..10) for its active cycle.
-- A center closes its cycle on its own when it holds 10 distinct validated donors: the cycle is
-- closed atomically, the next beneficiary is the head of the plan FIFO queue
-- (board_entries.created_at, id) and a new cycle opens at 0/10. Other centers are never touched.
--
-- All board-changing functions serialise on the plan_boards row of the plan (SELECT ... FOR UPDATE)
-- and then lock the 3 center rows in center_number order, so parallel validations queue up
-- instead of racing. search_path is set to '' (stricter than 'public'): every object below is
-- schema-qualified.

lock table
  public.plan_boards,
  public.plan_board_centers,
  public.board_entries,
  public.board_events,
  public.plan_activity_events
in share row exclusive mode;

-- ---------------------------------------------------------------------------
-- 1. Pre-flight: refuse to continue if the current data already breaks the invariants.
-- ---------------------------------------------------------------------------
do $$
declare
  bad text;
begin
  select format('plan %s center %s cycle %s has %s donor rows', e.plan_key, e.center_number, e.cycle_number, count(*))
    into bad
  from public.board_entries as e
  join public.plan_board_centers as c
    on c.plan_key = e.plan_key and c.center_number = e.center_number
   and e.cycle_number = c.completed_cycles + 1
  group by e.plan_key, e.center_number, e.cycle_number
  having count(*) > 10 or count(*) <> count(distinct e.user_id)
  limit 1;
  if bad is not null then
    raise exception 'Cannot enforce the center invariants: %', bad;
  end if;

  select format('plan %s center %s: counter %s but %s active donors', c.plan_key, c.center_number,
                c.entries_this_cycle,
                (select count(*) from public.board_entries as e
                  where e.plan_key = c.plan_key and e.center_number = c.center_number
                    and e.cycle_number = c.completed_cycles + 1))
    into bad
  from public.plan_board_centers as c
  where c.entries_this_cycle <> (
    select count(*) from public.board_entries as e
    where e.plan_key = c.plan_key and e.center_number = c.center_number
      and e.cycle_number = c.completed_cycles + 1)
  limit 1;
  if bad is not null then
    raise exception 'Cannot enforce the center invariants: %', bad;
  end if;

  select format('plan %s center %s: the beneficiary also holds a donor slot', c.plan_key, c.center_number)
    into bad
  from public.plan_board_centers as c
  join public.board_entries as e
    on e.plan_key = c.plan_key and e.center_number = c.center_number
   and e.cycle_number = c.completed_cycles + 1 and e.user_id = c.center_user_id
  limit 1;
  if bad is not null then
    raise exception 'Cannot enforce the center invariants: %', bad;
  end if;
end;
$$;

-- ---------------------------------------------------------------------------
-- 2. Constraints
-- ---------------------------------------------------------------------------
alter table public.board_entries
  add column if not exists beneficiary_assigned_at timestamptz;

-- One donor row per member per center cycle (no duplicate validated entry).
create unique index if not exists board_entries_one_donor_per_center_cycle_uidx
  on public.board_entries (plan_key, center_number, cycle_number, user_id);

-- Donor slots stay in 1..10 and the center counter stays in 0..10 (already checked); make sure.
do $$
begin
  if not exists (
    select 1 from pg_constraint
    where conrelid = 'public.board_entries'::regclass
      and pg_get_constraintdef(oid) ilike '%slot_number%between 1 and 10%'
  ) then
    alter table public.board_entries
      add constraint board_entries_slot_range_check check (slot_number between 1 and 10);
  end if;
end;
$$;

-- Fast FIFO lookup of members that have not yet received as beneficiary.
create index if not exists board_entries_beneficiary_queue_idx
  on public.board_entries (plan_key, created_at, id)
  where beneficiary_assigned_at is null;

-- ---------------------------------------------------------------------------
-- 3. Immutable audit trail of validations, closures and beneficiary transitions
-- ---------------------------------------------------------------------------
create table if not exists public.plan_center_audit (
  id uuid primary key default gen_random_uuid(),
  plan_key text not null references public.plan_boards (plan_key),
  center_number smallint not null check (center_number between 1 and 3),
  cycle_number integer not null,
  event_type text not null check (event_type in (
    'donor_validated', 'cycle_closed', 'beneficiary_assigned', 'beneficiary_vacant',
    'donor_moved', 'donor_removed'
  )),
  user_id uuid,
  slot_number smallint check (slot_number is null or slot_number between 1 and 10),
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);

create index if not exists plan_center_audit_center_idx
  on public.plan_center_audit (plan_key, center_number, cycle_number, created_at);

alter table public.plan_center_audit enable row level security;
revoke all on table public.plan_center_audit from public, anon, authenticated;

create or replace function public.tg_plan_center_audit_immutable()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  raise exception 'plan_center_audit is append-only';
end;
$$;

revoke all on function public.tg_plan_center_audit_immutable() from public, anon, authenticated;

drop trigger if exists plan_center_audit_no_change on public.plan_center_audit;
create trigger plan_center_audit_no_change
before update or delete on public.plan_center_audit
for each row execute function public.tg_plan_center_audit_immutable();

drop trigger if exists plan_center_audit_no_truncate on public.plan_center_audit;
create trigger plan_center_audit_no_truncate
before truncate on public.plan_center_audit
for each statement execute function public.tg_plan_center_audit_immutable();

-- One-time backfill: the beneficiaries that exist right now.
insert into public.plan_center_audit (plan_key, center_number, cycle_number, event_type, user_id, details)
select c.plan_key, c.center_number, c.completed_cycles + 1, 'beneficiary_assigned', c.center_user_id,
       jsonb_build_object('backfill', true)
from public.plan_board_centers as c
where c.center_user_id is not null
  and not exists (select 1 from public.plan_center_audit);

-- ---------------------------------------------------------------------------
-- 4. Deferred invariant check: beneficiary != donor of the same center, counters match slots
-- ---------------------------------------------------------------------------
create or replace function public.tg_enforce_center_invariants()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  affected_plan text := coalesce(
    case when tg_op = 'DELETE' then old.plan_key else new.plan_key end, ''
  );
  bad text;
begin
  select format('plan %s center %s: the beneficiary cannot also be one of its donor slots', c.plan_key, c.center_number)
    into bad
  from public.plan_board_centers as c
  join public.board_entries as e
    on e.plan_key = c.plan_key and e.center_number = c.center_number
   and e.cycle_number = c.completed_cycles + 1 and e.user_id = c.center_user_id
  where c.plan_key = affected_plan
  limit 1;
  if bad is not null then
    raise exception '%', bad using errcode = '23514';
  end if;

  select format('plan %s center %s: counter %s does not match its active donor slots', c.plan_key, c.center_number, c.entries_this_cycle)
    into bad
  from public.plan_board_centers as c
  where c.plan_key = affected_plan
    and c.entries_this_cycle <> (
      select count(*) from public.board_entries as e
      where e.plan_key = c.plan_key and e.center_number = c.center_number
        and e.cycle_number = c.completed_cycles + 1)
  limit 1;
  if bad is not null then
    raise exception '%', bad using errcode = '23514';
  end if;
  return null;
end;
$$;

revoke all on function public.tg_enforce_center_invariants() from public, anon, authenticated;

drop trigger if exists board_entries_center_invariants on public.board_entries;
create constraint trigger board_entries_center_invariants
after insert or update or delete on public.board_entries
deferrable initially deferred
for each row execute function public.tg_enforce_center_invariants();

drop trigger if exists plan_board_centers_center_invariants on public.plan_board_centers;
create constraint trigger plan_board_centers_center_invariants
after insert or update on public.plan_board_centers
deferrable initially deferred
for each row execute function public.tg_enforce_center_invariants();

-- ---------------------------------------------------------------------------
-- 5. Internal helpers (never callable by members)
-- ---------------------------------------------------------------------------
-- The plan FIFO queue: donors of ACTIVE cycles that have not yet received as beneficiary,
-- are not beneficiaries right now and are not blocked. Order: created_at, id.
create or replace function public.tg_center_eligible_queue(p_plan_key text)
returns table (entry_id uuid, user_id uuid, username text, queue_order bigint)
language sql
stable
security definer
set search_path = ''
as $$
  select e.id, e.user_id, e.username,
         row_number() over (order by e.created_at asc, e.id asc)
  from public.board_entries as e
  join public.plan_board_centers as c
    on c.plan_key = e.plan_key and c.center_number = e.center_number
   and e.cycle_number = c.completed_cycles + 1
  where e.plan_key = p_plan_key
    and e.beneficiary_assigned_at is null
    and not exists (
      select 1 from public.plan_board_centers as b
      where b.plan_key = e.plan_key and b.center_user_id = e.user_id
    )
    and not public.is_member_blocked(e.user_id);
$$;

revoke all on function public.tg_center_eligible_queue(text) from public, anon, authenticated;

create or replace function public.tg_audit_center(
  p_plan_key text, p_center_number smallint, p_cycle integer, p_event text,
  p_user_id uuid default null, p_slot integer default null, p_details jsonb default '{}'::jsonb
)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.plan_center_audit (plan_key, center_number, cycle_number, event_type, user_id, slot_number, details)
  values (p_plan_key, p_center_number, p_cycle, p_event, p_user_id, p_slot::smallint, coalesce(p_details, '{}'::jsonb));
$$;

revoke all on function public.tg_audit_center(text, smallint, integer, text, uuid, integer, jsonb) from public, anon, authenticated;

create or replace function public.tg_sync_plan_board_legacy(p_plan_key text)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.plan_boards as board
  set center_user_id = center.center_user_id,
      center_username = center.center_username,
      entries_this_cycle = center.entries_this_cycle,
      completed_cycles = center.completed_cycles,
      center_points = center.center_points,
      updated_at = now()
  from public.plan_board_centers as center
  where center.plan_key = board.plan_key
    and center.center_number = 1
    and board.plan_key = p_plan_key;
$$;

revoke all on function public.tg_sync_plan_board_legacy(text) from public, anon, authenticated;

-- Recount one center from its real donor rows.
create or replace function public.tg_recount_center(p_plan_key text, p_center_number smallint)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.plan_board_centers as center
  set entries_this_cycle = (
        select count(*)::integer
        from public.board_entries as e
        where e.plan_key = center.plan_key and e.center_number = center.center_number
          and e.cycle_number = center.completed_cycles + 1
      ),
      center_points = (
        select count(*)::numeric
        from public.board_entries as e
        where e.plan_key = center.plan_key and e.center_number = center.center_number
          and e.cycle_number = center.completed_cycles + 1
      ) * board.center_reward / 10.0,
      updated_at = now()
  from public.plan_boards as board
  where center.plan_key = p_plan_key
    and center.center_number = p_center_number
    and board.plan_key = center.plan_key;
$$;

revoke all on function public.tg_recount_center(text, smallint) from public, anon, authenticated;

-- Give the donors in p_ids slots 1..n (in that order) inside one center's active cycle.
-- Rows may come from another center of the same plan (cross-center move).
create or replace function public.tg_apply_center_order(p_plan_key text, p_center_number smallint, p_ids uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cycle integer;
begin
  select center.completed_cycles + 1 into v_cycle
  from public.plan_board_centers as center
  where center.plan_key = p_plan_key and center.center_number = p_center_number;
  if v_cycle is null then
    raise exception 'Unknown center';
  end if;
  if coalesce(cardinality(p_ids), 0) = 0 then
    return;
  end if;
  if cardinality(p_ids) > 10 then
    raise exception 'A center cannot hold more than 10 donor positions';
  end if;
  -- Phase 1: park the rows on distinct negative cycles to dodge the unique slot index.
  update public.board_entries as e
  set cycle_number = -o.ord::integer
  from unnest(p_ids) with ordinality as o(entry_id, ord)
  where e.id = o.entry_id and e.plan_key = p_plan_key;
  -- Phase 2: put them back, slot = 1..n.
  update public.board_entries as e
  set center_number = p_center_number,
      cycle_number = v_cycle,
      slot_number = -e.cycle_number
  where e.id = any (p_ids) and e.plan_key = p_plan_key and e.cycle_number < 0;
end;
$$;

revoke all on function public.tg_apply_center_order(text, smallint, uuid[]) from public, anon, authenticated;

-- Close the gaps in one center (same order, slots 1..n).
create or replace function public.tg_compact_center(p_plan_key text, p_center_number smallint)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_ids uuid[];
begin
  select array_agg(e.id order by e.slot_number, e.created_at, e.id)
    into v_ids
  from public.board_entries as e
  join public.plan_board_centers as c
    on c.plan_key = e.plan_key and c.center_number = e.center_number
   and e.cycle_number = c.completed_cycles + 1
  where e.plan_key = p_plan_key and e.center_number = p_center_number;
  perform public.tg_apply_center_order(p_plan_key, p_center_number, v_ids);
end;
$$;

revoke all on function public.tg_compact_center(text, smallint) from public, anon, authenticated;

-- Keep the 'entry' history rows in step with the donor rows (slot, center, beneficiary).
create or replace function public.tg_sync_entry_events(p_plan_key text)
returns void
language sql
security definer
set search_path = ''
as $$
  update public.board_events as event
  set center_number = e.center_number,
      cycle_number = c.completed_cycles + 1,
      entry_order = e.slot_number,
      participant_username = e.username,
      center_username = c.center_username,
      center_user_id = c.center_user_id,
      sent_points = b.entry_amount,
      received_points = b.center_reward / 10.0
  from public.board_entries as e
  join public.plan_board_centers as c
    on c.plan_key = e.plan_key and c.center_number = e.center_number
   and e.cycle_number = c.completed_cycles + 1
  join public.plan_boards as b on b.plan_key = e.plan_key
  where e.plan_key = p_plan_key
    and event.plan_key = e.plan_key
    and event.event_kind = 'entry'
    and e.activity_id is not null
    and event.activity_id = e.activity_id;
$$;

revoke all on function public.tg_sync_entry_events(text) from public, anon, authenticated;

-- Make the head of the FIFO queue the beneficiary of one (cycle-fresh) center; vacant if empty.
create or replace function public.tg_assign_next_beneficiary(p_plan_key text, p_center_number smallint)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_cycle integer;
  v_next record;
begin
  select center.completed_cycles + 1 into v_cycle
  from public.plan_board_centers as center
  where center.plan_key = p_plan_key and center.center_number = p_center_number;

  select q.entry_id, q.user_id, q.username
    into v_next
  from public.tg_center_eligible_queue(p_plan_key) as q
  where not exists (
    select 1 from public.board_entries as own
    where own.plan_key = p_plan_key and own.center_number = p_center_number
      and own.cycle_number = v_cycle and own.user_id = q.user_id
  )
  order by q.queue_order
  limit 1;

  if found then
    update public.board_entries set beneficiary_assigned_at = now() where id = v_next.entry_id;
    update public.plan_board_centers
    set center_user_id = v_next.user_id, center_username = v_next.username, updated_at = now()
    where plan_key = p_plan_key and center_number = p_center_number;
    perform public.tg_audit_center(p_plan_key, p_center_number, v_cycle, 'beneficiary_assigned',
      v_next.user_id, null, jsonb_build_object('source', 'fifo_queue', 'entry_id', v_next.entry_id));
    return v_next.user_id;
  end if;

  update public.plan_board_centers
  set center_user_id = null, center_username = null, updated_at = now()
  where plan_key = p_plan_key and center_number = p_center_number;
  perform public.tg_audit_center(p_plan_key, p_center_number, v_cycle, 'beneficiary_vacant');
  return null;
end;
$$;

revoke all on function public.tg_assign_next_beneficiary(text, smallint) from public, anon, authenticated;

-- Atomically close one center's cycle (10 validated donors) and open the next one.
create or replace function public.tg_close_center_cycle(p_plan_key text, p_center_number smallint)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  c public.plan_board_centers%rowtype;
  v_donors integer;
  v_new_username text;
begin
  select * into c
  from public.plan_board_centers
  where plan_key = p_plan_key and center_number = p_center_number
  for update;
  if not found then
    raise exception 'Unknown center';
  end if;

  select count(distinct e.user_id)::integer into v_donors
  from public.board_entries as e
  where e.plan_key = c.plan_key and e.center_number = c.center_number
    and e.cycle_number = c.completed_cycles + 1;
  if c.entries_this_cycle <> 10 or v_donors <> 10 then
    raise exception 'A center closes only with 10 distinct validated donors (found %)', v_donors;
  end if;
  if exists (
    select 1 from public.board_entries as e
    where e.plan_key = c.plan_key and e.center_number = c.center_number
      and e.cycle_number = c.completed_cycles + 1 and e.user_id = c.center_user_id
  ) then
    raise exception 'The beneficiary cannot be one of its own donors';
  end if;

  perform public.tg_audit_center(c.plan_key, c.center_number, c.completed_cycles + 1, 'cycle_closed',
    c.center_user_id, null,
    jsonb_build_object('donors', v_donors, 'center_points', c.center_points));

  update public.plan_board_centers
  set completed_cycles = completed_cycles + 1,
      entries_this_cycle = 0,
      center_points = 0,
      center_user_id = null,
      center_username = null,
      updated_at = now()
  where plan_key = c.plan_key and center_number = c.center_number;

  perform public.tg_assign_next_beneficiary(c.plan_key, c.center_number);

  select center_username into v_new_username
  from public.plan_board_centers
  where plan_key = c.plan_key and center_number = c.center_number;

  insert into public.board_events (
    plan_key, center_number, event_kind, cycle_number, center_username, center_user_id,
    next_center_username, received_points
  ) values (
    c.plan_key, c.center_number, 'complete', c.completed_cycles + 1, c.center_username,
    c.center_user_id, v_new_username, c.center_points
  );
end;
$$;

revoke all on function public.tg_close_center_cycle(text, smallint) from public, anon, authenticated;

-- Place one validated member in the plan. Caller has already checked the business rules
-- (proof, previous plan, ...). Locks the plan, then its 3 centers, in a fixed order.
create or replace function public.tg_place_confirmed_member(
  p_plan_key text, p_user_id uuid, p_username text, p_activity_id uuid
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  board_record public.plan_boards%rowtype;
  center_record public.plan_board_centers%rowtype;
  v_cycle integer;
  v_slot integer;
  v_count integer;
  v_last integer;
  v_received numeric;
  v_closed boolean := false;
  v_role text;
begin
  select * into board_record from public.plan_boards where plan_key = p_plan_key for update;
  if not found then
    raise exception 'The plan does not exist';
  end if;
  perform 1 from public.plan_board_centers as c
  where c.plan_key = p_plan_key order by c.center_number for update;

  if exists (
    select 1 from public.plan_board_centers as c
    where c.plan_key = p_plan_key and c.center_user_id = p_user_id
  ) or exists (
    select 1
    from public.board_entries as e
    join public.plan_board_centers as c
      on c.plan_key = e.plan_key and c.center_number = e.center_number
     and e.cycle_number = c.completed_cycles + 1
    where e.plan_key = p_plan_key and e.user_id = p_user_id
  ) then
    raise exception 'The member already holds a position in this plan';
  end if;

  -- Vacant beneficiary seats are filled from the FIFO queue first.
  loop
    select * into center_record
    from public.plan_board_centers as c
    where c.plan_key = p_plan_key and c.center_user_id is null
    order by c.center_number
    limit 1;
    exit when not found;
    exit when not exists (select 1 from public.tg_center_eligible_queue(p_plan_key));
    exit when public.tg_assign_next_beneficiary(p_plan_key, center_record.center_number) is null;
  end loop;

  select * into center_record
  from public.plan_board_centers as c
  where c.plan_key = p_plan_key and c.center_user_id is null
  order by c.center_number
  limit 1;

  if found then
    -- Bootstrap: nobody is waiting, so the new member becomes this center's beneficiary.
    if center_record.entries_this_cycle <> 0 then
      raise exception 'A center without a beneficiary cannot hold donor positions';
    end if;
    update public.plan_board_centers
    set center_user_id = p_user_id, center_username = p_username, updated_at = now()
    where plan_key = p_plan_key and center_number = center_record.center_number;
    perform public.tg_audit_center(p_plan_key, center_record.center_number,
      center_record.completed_cycles + 1, 'beneficiary_assigned', p_user_id, null,
      jsonb_build_object('source', 'new_member', 'activity_id', p_activity_id));
    v_role := 'beneficiary';
  else
    -- Donor: the least-filled center (ties: lowest number). Centers never block each other.
    select * into center_record
    from public.plan_board_centers as c
    where c.plan_key = p_plan_key and c.entries_this_cycle < 10
    order by c.entries_this_cycle asc, c.center_number asc
    limit 1;
    if not found then
      raise exception 'All centers are full although full centers close immediately';
    end if;

    v_cycle := center_record.completed_cycles + 1;
    v_slot := center_record.entries_this_cycle + 1;
    select count(*)::integer, coalesce(max(e.slot_number), 0)
      into v_count, v_last
    from public.board_entries as e
    where e.plan_key = p_plan_key and e.center_number = center_record.center_number
      and e.cycle_number = v_cycle;
    if v_count <> center_record.entries_this_cycle or v_last <> center_record.entries_this_cycle then
      raise exception 'The selected center positions are not contiguous';
    end if;

    v_received := board_record.center_reward / 10.0;
    insert into public.board_entries (plan_key, center_number, cycle_number, slot_number, user_id, username, activity_id)
    values (p_plan_key, center_record.center_number, v_cycle, v_slot, p_user_id, p_username, p_activity_id);

    update public.plan_board_centers
    set entries_this_cycle = v_slot, center_points = center_points + v_received, updated_at = now()
    where plan_key = p_plan_key and center_number = center_record.center_number
    returning * into center_record;

    insert into public.board_events (
      plan_key, center_number, activity_id, event_kind, cycle_number, entry_order,
      participant_username, center_username, center_user_id, sent_points, received_points
    ) values (
      p_plan_key, center_record.center_number, p_activity_id, 'entry', v_cycle, v_slot,
      p_username, center_record.center_username, center_record.center_user_id,
      board_record.entry_amount, v_received
    );

    perform public.tg_audit_center(p_plan_key, center_record.center_number, v_cycle, 'donor_validated',
      p_user_id, v_slot, jsonb_build_object('activity_id', p_activity_id));
    v_role := 'donor';

    if v_slot = 10 then
      perform public.tg_close_center_cycle(p_plan_key, center_record.center_number);
      v_closed := true;
    end if;
  end if;

  perform public.tg_sync_plan_board_legacy(p_plan_key);
  return jsonb_build_object(
    'role', v_role,
    'center_number', center_record.center_number,
    'slot_number', case when v_role = 'donor' then v_slot end,
    'cycle_closed', v_closed
  );
end;
$$;

revoke all on function public.tg_place_confirmed_member(text, uuid, text, uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 6. Re-pack after a member leaves: per center only, centers never exchange members.
-- ---------------------------------------------------------------------------
create or replace function public.repack_active_plan_after_member_delete(p_plan_key text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_center smallint;
begin
  for v_center in
    select c.center_number from public.plan_board_centers as c
    where c.plan_key = p_plan_key order by c.center_number
  loop
    perform public.tg_compact_center(p_plan_key, v_center);
    perform public.tg_recount_center(p_plan_key, v_center);
  end loop;
  perform public.tg_sync_entry_events(p_plan_key);
  perform public.tg_sync_plan_board_legacy(p_plan_key);
end;
$$;

revoke all on function public.repack_active_plan_after_member_delete(text) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 7. Administrator move: change a donor's center and/or slot (centers 1-3, slots 1-10)
-- ---------------------------------------------------------------------------
create or replace function public.admin_move_user_position(
  p_user_id uuid,
  p_plan_key text,
  p_center_number integer,
  p_slot_number integer
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  administrator_id uuid;
  src public.board_entries%rowtype;
  tgt public.plan_board_centers%rowtype;
  v_ids uuid[];
  v_others uuid[];
  v_new uuid[];
  v_src_ids uuid[];
  v_n integer;
  target_name text;
begin
  administrator_id := public.assert_trustgift_admin();
  if p_user_id is null
     or p_plan_key is null
     or p_plan_key not in ('bronze', 'silver', 'gold', 'platinum', 'palladium')
     or p_center_number is null or p_center_number not between 1 and 3
     or p_slot_number is null or p_slot_number not between 1 and 10 then
    raise exception 'Choose a valid plan, center (1-3) and position (1-10)';
  end if;

  perform pg_advisory_xact_lock(hashtext('plan_board'), hashtext(p_plan_key));
  perform 1 from public.plan_boards as board where board.plan_key = p_plan_key for update;
  perform 1 from public.plan_board_centers as c where c.plan_key = p_plan_key order by c.center_number for update;

  select e.* into src
  from public.board_entries as e
  join public.plan_board_centers as c
    on c.plan_key = e.plan_key and c.center_number = e.center_number
   and e.cycle_number = c.completed_cycles + 1
  where e.plan_key = p_plan_key and e.user_id = p_user_id
  for update of e;
  if not found then
    raise exception 'This member has no movable donor position in this plan (center beneficiaries cannot be moved)';
  end if;

  select * into tgt from public.plan_board_centers as c
  where c.plan_key = p_plan_key and c.center_number = p_center_number;

  if tgt.center_user_id = p_user_id then
    raise exception 'A beneficiary cannot be a donor of its own center';
  end if;

  if src.center_number = p_center_number then
    select array_agg(e.id order by e.slot_number, e.created_at, e.id) into v_ids
    from public.board_entries as e
    where e.plan_key = p_plan_key and e.center_number = p_center_number
      and e.cycle_number = tgt.completed_cycles + 1;
    v_n := cardinality(v_ids);
    if p_slot_number > v_n then
      raise exception 'Only positions 1 to % are filled in this center; choose one of them', v_n;
    end if;
    if p_slot_number = src.slot_number then
      raise exception 'The member is already in that position';
    end if;
    v_others := array_remove(v_ids, src.id);
    v_new := v_others[1:p_slot_number - 1] || src.id || v_others[p_slot_number:v_n - 1];
    perform public.tg_apply_center_order(p_plan_key, p_center_number::smallint, v_new);
  else
    if tgt.entries_this_cycle >= 10 then
      raise exception 'Center % is full (10/10)', p_center_number;
    end if;
    if p_slot_number > tgt.entries_this_cycle + 1 then
      raise exception 'Center % has % donors; choose a position from 1 to %',
        p_center_number, tgt.entries_this_cycle, tgt.entries_this_cycle + 1;
    end if;
    select coalesce(array_agg(e.id order by e.slot_number, e.created_at, e.id), '{}'::uuid[]) into v_ids
    from public.board_entries as e
    where e.plan_key = p_plan_key and e.center_number = p_center_number
      and e.cycle_number = tgt.completed_cycles + 1;
    v_new := v_ids[1:p_slot_number - 1] || src.id || v_ids[p_slot_number:cardinality(v_ids)];
    perform public.tg_apply_center_order(p_plan_key, p_center_number::smallint, v_new);
    perform public.tg_compact_center(p_plan_key, src.center_number);
    perform public.tg_recount_center(p_plan_key, src.center_number);
  end if;

  perform public.tg_recount_center(p_plan_key, p_center_number::smallint);
  perform public.tg_sync_entry_events(p_plan_key);
  perform public.tg_sync_plan_board_legacy(p_plan_key);
  perform public.tg_audit_center(p_plan_key, p_center_number::smallint, tgt.completed_cycles + 1,
    'donor_moved', p_user_id, p_slot_number,
    jsonb_build_object('from_center', src.center_number, 'from_slot', src.slot_number));

  select profile.username into target_name from public.profiles as profile where profile.id = p_user_id;
  insert into public.admin_audit_log (admin_id, action, target_user_id, target_username, details)
  values (
    administrator_id, 'move_position', p_user_id, target_name,
    jsonb_build_object(
      'plan_key', p_plan_key,
      'from_center', src.center_number, 'from_slot', src.slot_number,
      'center_number', p_center_number, 'slot_number', p_slot_number
    )
  );
  return jsonb_build_object(
    'plan_key', p_plan_key,
    'from_center', src.center_number, 'from_slot', src.slot_number,
    'center_number', p_center_number, 'slot_number', p_slot_number
  );
end;
$$;

revoke all on function public.admin_move_user_position(uuid, text, integer, integer) from public, anon;
grant execute on function public.admin_move_user_position(uuid, text, integer, integer) to authenticated;

-- Administrator read access to the immutable audit trail.
create or replace function public.admin_center_audit(p_plan_key text default null, p_limit integer default 200)
returns table (
  created_at timestamptz, plan_key text, center_number smallint, cycle_number integer,
  event_type text, user_id uuid, slot_number smallint, details jsonb
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform public.assert_trustgift_admin();
  return query
  select a.created_at, a.plan_key, a.center_number, a.cycle_number, a.event_type, a.user_id, a.slot_number, a.details
  from public.plan_center_audit as a
  where p_plan_key is null or a.plan_key = p_plan_key
  order by a.created_at desc, a.id desc
  limit greatest(1, least(coalesce(p_limit, 200), 1000));
end;
$$;

revoke all on function public.admin_center_audit(text, integer) from public, anon;
grant execute on function public.admin_center_audit(text, integer) to authenticated;


-- ---------------------------------------------------------------------------
-- 8. Validation entry points now share one placement routine
-- ---------------------------------------------------------------------------
create or replace function public.confirm_plan_entry(p_activity_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  administrator_id uuid := auth.uid();
  request_user_id uuid;
  request_plan_key text;
  request_record public.plan_activity_events%rowtype;
  board_record public.plan_boards%rowtype;
  center_record public.plan_board_centers%rowtype;
  member_username text;
  proof_path text;
  previous_plan_key text;
  cycle_number integer;
  next_slot integer;
  existing_slot_count integer;
  last_slot_number integer;
  received_points numeric;
begin
  if administrator_id is null
     or not coalesce((auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true', false) then
    raise exception 'Only a TrustGift administrator can accept plan entries';
  end if;

  select request.user_id, request.plan_key
    into request_user_id, request_plan_key
  from public.plan_activity_events as request
  where request.id = p_activity_id
    and request.event_type = 'entry_requested'
    and request.entry_status = 'pending';

  if not found then
    return false;
  end if;

  perform pg_advisory_xact_lock(hashtext(request_user_id::text), hashtext(request_plan_key));

  select * into request_record
  from public.plan_activity_events
  where id = p_activity_id
    and event_type = 'entry_requested'
    and entry_status = 'pending'
  for update;

  if not found then
    return false;
  end if;

  if request_record.usdt_address is null then
    return false;
  end if;

  select object.name into proof_path
  from public.plan_activity_events as proof
  join storage.objects as object
    on object.bucket_id = 'support-attachments'
    and object.name = proof.attachment_path
  where proof.user_id = request_record.user_id
    and proof.plan_key = request_record.plan_key
    and proof.event_type = 'attachment_submitted'
  order by proof.created_at desc, proof.id desc
  limit 1;

  if proof_path is null then
    return false;
  end if;

  previous_plan_key := case request_record.plan_key
    when 'silver' then 'bronze'
    when 'gold' then 'silver'
    when 'platinum' then 'gold'
    when 'palladium' then 'platinum'
    else null
  end;

  if previous_plan_key is not null and not exists (
    select 1
    from public.plan_activity_events as previous_entry
    where previous_entry.user_id = request_record.user_id
      and previous_entry.plan_key = previous_plan_key
      and previous_entry.event_type = 'entry_requested'
      and previous_entry.entry_status = 'confirmed'
  ) then
    return false;
  end if;

  if exists (
    select 1
    from public.plan_board_centers as center
    where center.plan_key = request_record.plan_key
      and center.center_user_id = request_record.user_id
  ) or exists (
    select 1
    from public.board_entries as entry
    join public.plan_board_centers as center
      on center.plan_key = entry.plan_key
      and center.center_number = entry.center_number
      and center.completed_cycles + 1 = entry.cycle_number
    where entry.plan_key = request_record.plan_key
      and entry.user_id = request_record.user_id
  ) then
    return false;
  end if;

  select '@' || profile.username into member_username
  from public.profiles as profile
  where profile.id = request_record.user_id;

  if member_username is null then
    raise exception 'The member profile is unavailable';
  end if;

  -- Placement (beneficiary seat, least-filled center, 10-donor closure, FIFO rotation) lives in
  -- tg_place_confirmed_member so every entry path shares the same invariants.
  perform public.tg_place_confirmed_member(
    request_record.plan_key, request_record.user_id, member_username, request_record.id
  );

  update public.plan_activity_events
  set entry_status = 'confirmed',
      confirmed_at = now(),
      confirmed_by = administrator_id
  where id = request_record.id
    and entry_status = 'pending';

  if not found then
    raise exception 'The entry request changed before it could be accepted';
  end if;

  return true;
end;
$$;

revoke all on function public.confirm_plan_entry(uuid) from public, anon;
grant execute on function public.confirm_plan_entry(uuid) to authenticated;

create or replace function public.admin_promote_user_plan(p_user_id uuid, p_plan_key text default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  administrator_id uuid;
  plan_order constant text[] := array['bronze', 'silver', 'gold', 'platinum', 'palladium'];
  highest_plan text;
  target_plan text;
  member_username text;
  wallet text;
  request_id uuid;
  board_record public.plan_boards%rowtype;
  center_record public.plan_board_centers%rowtype;
  v_cycle integer;
  v_slot integer;
  v_count integer;
  v_last integer;
  v_received numeric;
begin
  administrator_id := public.assert_trustgift_admin();

  if p_user_id is null then
    raise exception 'A user is required';
  end if;
  if p_plan_key is not null and p_plan_key <> all (plan_order) then
    raise exception 'The requested plan is invalid';
  end if;
  if public.is_member_blocked(p_user_id) then
    raise exception 'Unblock this member before promoting the plan';
  end if;

  select '@' || profile.username into member_username
  from public.profiles as profile
  where profile.id = p_user_id;
  if member_username is null then
    raise exception 'The member profile is unavailable';
  end if;

  select request.plan_key
    into highest_plan
  from public.plan_activity_events as request
  where request.user_id = p_user_id
    and request.event_type = 'entry_requested'
    and request.entry_status = 'confirmed'
  order by array_position(plan_order, request.plan_key) desc
  limit 1;

  target_plan := case
    when highest_plan is null then plan_order[1]
    else plan_order[array_position(plan_order, highest_plan) + 1]
  end;

  if target_plan is null then
    raise exception 'This member is already on the highest plan';
  end if;
  if p_plan_key is not null and p_plan_key <> target_plan then
    raise exception 'Only the next plan in the sequence (%) can be selected', target_plan;
  end if;

  perform pg_advisory_xact_lock(hashtext(p_user_id::text), hashtext(target_plan));

  if exists (
    select 1 from public.plan_board_centers as center
    where center.plan_key = target_plan and center.center_user_id = p_user_id
  ) or exists (
    select 1
    from public.board_entries as entry
    join public.plan_board_centers as center
      on center.plan_key = entry.plan_key
      and center.center_number = entry.center_number
      and center.completed_cycles + 1 = entry.cycle_number
    where entry.plan_key = target_plan and entry.user_id = p_user_id
  ) then
    raise exception 'The member already holds a position in %', target_plan;
  end if;

  select request.usdt_address
    into wallet
  from public.plan_activity_events as request
  where request.user_id = p_user_id
    and request.event_type = 'entry_requested'
    and request.usdt_address is not null
  order by (request.plan_key = target_plan) desc, request.created_at desc, request.id desc
  limit 1;

  if wallet is null then
    raise exception 'This member has no USDT wallet address on file; they must submit one with a plan request first';
  end if;

  select * into board_record from public.plan_boards where plan_key = target_plan for update;
  if not found then
    raise exception 'The target plan does not exist';
  end if;

  -- Reuse a pending request for the target plan, otherwise create a confirmed one.
  select request.id into request_id
  from public.plan_activity_events as request
  where request.user_id = p_user_id
    and request.plan_key = target_plan
    and request.event_type = 'entry_requested'
    and request.entry_status = 'pending'
  for update;

  if request_id is not null then
    update public.plan_activity_events
    set entry_status = 'confirmed',
        confirmed_at = now(),
        confirmed_by = administrator_id,
        usdt_address = coalesce(usdt_address, wallet)
    where id = request_id;
  else
    insert into public.plan_activity_events (
      user_id, plan_key, event_type, entry_status, confirmed_at, confirmed_by, usdt_address
    ) values (
      p_user_id, target_plan, 'entry_requested', 'confirmed', now(), administrator_id, wallet
    )
    returning id into request_id;
  end if;

  perform public.tg_place_confirmed_member(target_plan, p_user_id, member_username, request_id);

  insert into public.admin_audit_log (admin_id, action, target_user_id, target_username, details)
  values (
    administrator_id, 'promote_plan', p_user_id, ltrim(member_username, '@'),
    jsonb_build_object('from_plan', highest_plan, 'to_plan', target_plan, 'activity_id', request_id)
  );

  return jsonb_build_object('from_plan', highest_plan, 'plan_key', target_plan, 'activity_id', request_id);
end;
$$;

revoke all on function public.admin_promote_user_plan(uuid, text) from public, anon;
grant execute on function public.admin_promote_user_plan(uuid, text) to authenticated;

create or replace function public.get_boards_state()
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(jsonb_agg(
    jsonb_build_object(
      'plan_key', board.plan_key,
      'plan_name', board.plan_name,
      'entry_amount', board.entry_amount,
      'center_reward', board.center_reward,
      'center_user_id', primary_center.center_user_id,
      'center_username', coalesce(primary_center.center_username, ''),
      'is_current_center', exists (
        select 1
        from public.plan_board_centers as current_center
        where current_center.plan_key = board.plan_key
          and current_center.center_user_id = (select auth.uid())
      ),
      'entries_this_cycle', primary_center.entries_this_cycle,
      'completed_cycles', primary_center.completed_cycles,
      'center_points', primary_center.center_points,
      'gifts_received_count', coalesce((
        select count(*)::integer
        from public.board_events as gift
        where gift.plan_key = board.plan_key
          and gift.center_number = primary_center.center_number
          and gift.cycle_number = primary_center.completed_cycles + 1
          and gift.center_user_id = primary_center.center_user_id
          and gift.event_kind = 'entry'
          and gift.received_points > 0
      ), 0),
      'beneficiary_queue', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'order', queue.queue_order,
            'username', regexp_replace(queue.username, '^@', ''),
            'is_current_user', queue.user_id = (select auth.uid())
          ) order by queue.queue_order
        )
        from public.tg_center_eligible_queue(board.plan_key) as queue
        where queue.queue_order <= 10
      ), '[]'::jsonb),
      'next_eligible_beneficiary', (
        select regexp_replace(queue.username, '^@', '')
        from public.tg_center_eligible_queue(board.plan_key) as queue
        order by queue.queue_order
        limit 1
      ),
      'is_unlocked', public.member_can_access_plan(board.plan_key),
      'my_contribution', coalesce((
        select count(*)::numeric * board.entry_amount
        from public.plan_activity_events as request
        where request.user_id = (select auth.uid())
          and request.plan_key = board.plan_key
          and request.event_type = 'entry_requested'
          and request.entry_status = 'confirmed'
      ), 0),
      'my_credits', coalesce((
        select sum(event.received_points)
        from public.board_events as event
        where event.plan_key = board.plan_key
          and event.event_kind = 'entry'
          and event.center_user_id = (select auth.uid())
      ), 0),
      'my_entry_request', (
        select jsonb_build_object(
          'status', request.entry_status,
          'requested_at', request.created_at,
          'confirmed_at', request.confirmed_at,
          'rejected_at', request.rejected_at
        )
        from public.plan_activity_events as request
        where request.user_id = (select auth.uid())
          and request.plan_key = board.plan_key
          and request.event_type = 'entry_requested'
        order by request.created_at desc, request.id desc
        limit 1
      ),
      'my_position', (
        select jsonb_build_object(
          'cycle_number', entry.cycle_number,
          'slot_number', entry.slot_number,
          'center_number', entry.center_number,
          'is_current_cycle', entry.cycle_number = current_center.completed_cycles + 1
        )
        from public.board_entries as entry
        join public.plan_board_centers as current_center
          on current_center.plan_key = entry.plan_key
          and current_center.center_number = entry.center_number
        where entry.plan_key = board.plan_key
          and entry.user_id = (select auth.uid())
        order by entry.created_at desc, entry.id desc
        limit 1
      ),
      'entries', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'slot_number', entry.slot_number,
            'username', regexp_replace(entry.username, '^@', ''),
            'created_at', entry.created_at,
            'is_current_user', entry.user_id = (select auth.uid()),
            'status', case
              when entry.user_id = (select auth.uid()) then 'validated'
              else 'in_line'
            end
          ) order by entry.slot_number asc
        )
        from public.board_entries as entry
        where entry.plan_key = board.plan_key
          and entry.center_number = primary_center.center_number
          and entry.cycle_number = primary_center.completed_cycles + 1
      ), '[]'::jsonb),
      'centers', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'center_number', center.center_number,
            'center_user_id', center.center_user_id,
            'center_username', coalesce(center.center_username, ''),
            'cycle_number', center.completed_cycles + 1,
            'cycle_status', case when center.center_user_id is null then 'awaiting_beneficiary' else 'open' end,
            'beneficiary_user_id', center.center_user_id,
            'beneficiary_username', coalesce(regexp_replace(center.center_username, '^@', ''), ''),
            'beneficiary_unique_id', case
              when center.center_user_id is null then ''
              else upper(substr(replace(center.center_user_id::text, '-', ''), 1, 8))
            end,
            'validated_donors_count', center.entries_this_cycle,
            'donor_slots_total', 10,
            'next_eligible_beneficiary', (
              select regexp_replace(queue.username, '^@', '')
              from public.tg_center_eligible_queue(center.plan_key) as queue
              where not exists (
                select 1 from public.board_entries as own
                where own.plan_key = center.plan_key
                  and own.center_number = center.center_number
                  and own.cycle_number = center.completed_cycles + 1
                  and own.user_id = queue.user_id
              )
              order by queue.queue_order
              limit 1
            ),
            'is_current_center', center.center_user_id = (select auth.uid()),
            'entries_this_cycle', center.entries_this_cycle,
            'completed_cycles', center.completed_cycles,
            'center_points', center.center_points,
            'gifts_received_count', coalesce((
              select count(*)::integer
              from public.board_events as gift
              where gift.plan_key = center.plan_key
                and gift.center_number = center.center_number
                and gift.cycle_number = center.completed_cycles + 1
                and gift.center_user_id = center.center_user_id
                and gift.event_kind = 'entry'
                and gift.received_points > 0
            ), 0),
            'entries', coalesce((
              select jsonb_agg(
                jsonb_build_object(
                  'slot_number', entry.slot_number,
                  'username', regexp_replace(entry.username, '^@', ''),
                  'created_at', entry.created_at,
                  'is_current_user', entry.user_id = (select auth.uid()),
                  'status', case
                    when entry.user_id = (select auth.uid()) then 'validated'
                    else 'in_line'
                  end
                ) order by entry.slot_number asc
              )
              from public.board_entries as entry
              where entry.plan_key = center.plan_key
                and entry.center_number = center.center_number
                and entry.cycle_number = center.completed_cycles + 1
            ), '[]'::jsonb),
            'positions', (
              select jsonb_agg(
                jsonb_build_object(
                  'place_number', place.place_number,
                  'username', coalesce(regexp_replace(entry.username, '^@', ''), ''),
                  'created_at', entry.created_at,
                  'is_current_user', coalesce(entry.user_id = (select auth.uid()), false),
                  'status', case
                    when entry.id is null then 'available'
                    when entry.user_id = (select auth.uid()) then 'validated'
                    else 'in_line'
                  end
                ) order by place.place_number
              )
              from generate_series(1, 10) as place(place_number)
              left join public.board_entries as entry
                on entry.plan_key = center.plan_key
                and entry.center_number = center.center_number
                and entry.cycle_number = center.completed_cycles + 1
                and entry.slot_number = place.place_number
            ),
            'fifo_queue', coalesce((
              select jsonb_agg(
                jsonb_build_object(
                  'order', entry.slot_number,
                  'username', regexp_replace(entry.username, '^@', ''),
                  'is_current_user', entry.user_id = (select auth.uid()),
                  'status', case
                    when entry.user_id = (select auth.uid()) then 'validated'
                    else 'in_line'
                  end
                ) order by entry.slot_number asc
              )
              from public.board_entries as entry
              where entry.plan_key = center.plan_key
                and entry.center_number = center.center_number
                and entry.cycle_number = center.completed_cycles + 1
            ), '[]'::jsonb)
          ) order by center.center_number
        )
        from public.plan_board_centers as center
        where center.plan_key = board.plan_key
      ), '[]'::jsonb),
      'history', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'type', event.event_kind,
            'cycle', event.cycle_number,
            'order', event.entry_order,
            'participant', event.participant_username,
            'center', event.center_username,
            'center_number', event.center_number,
            'nextCenter', event.next_center_username,
            'boardName', event.unlocked_board_name,
            'sentPoints', event.sent_points,
            'receivedPoints', event.received_points,
            'timestamp', extract(epoch from event.created_at) * 1000
          ) order by event.created_at asc, event.id asc
        )
        from public.board_events as event
        where event.plan_key = board.plan_key
      ), '[]'::jsonb)
    ) order by board.entry_amount asc
  ), '[]'::jsonb)
  from public.plan_boards as board
  join public.plan_board_centers as primary_center
    on primary_center.plan_key = board.plan_key
    and primary_center.center_number = 1;
$$;

revoke all on function public.get_boards_state() from public, anon;
grant execute on function public.get_boards_state() to authenticated;

-- ---------------------------------------------------------------------------
-- 9. Verification queries (run manually after applying)
-- ---------------------------------------------------------------------------
-- Every center: beneficiary outside the slots, counter == active donor rows, <= 10:
--   select c.plan_key, c.center_number, c.center_user_id, c.entries_this_cycle,
--          (select count(*) from public.board_entries e
--            where e.plan_key=c.plan_key and e.center_number=c.center_number
--              and e.cycle_number=c.completed_cycles+1) as donors
--   from public.plan_board_centers c order by 1, 2;
-- Audit trail is append-only (both must fail):
--   update public.plan_center_audit set details = '{}'::jsonb;
--   delete from public.plan_center_audit;
