-- TRUSTGIFT: permanent, continuous FIFO queue (never deletes members).
--
--   * public.plan_queue_members: one row per approved entry, with a permanent queue_number
--     (#1, #2, #3 ... per plan, MAX + 1 under the plan lock, never reused, never deleted).
--   * Closing a center only stamps completed_at on its beneficiary; board_entries of the closed
--     cycle are kept (their cycle_number stays), so the 10 donors remain visible as history.
--   * Status per member (tg_fifo_state): center | next_in_line | in_line | completed | removed.
--   * The FIFO of beneficiaries is now this table (queue_number order): a center's beneficiary is
--     the oldest member that is not a beneficiary, not completed, not blocked.
-- Builds on 20261211140000 (sequential waterfall 1 -> 2 -> 3).

lock table
  public.plan_boards,
  public.plan_board_centers,
  public.board_entries,
  public.board_events,
  public.plan_activity_events
in share row exclusive mode;

create table if not exists public.plan_queue_members (
  id uuid primary key default gen_random_uuid(),
  plan_key text not null references public.plan_boards (plan_key),
  queue_number integer not null check (queue_number > 0),
  user_id uuid not null,
  username text not null,
  activity_id uuid,
  approved_at timestamptz not null default now(),
  beneficiary_started_at timestamptz,
  beneficiary_center smallint check (beneficiary_center is null or beneficiary_center between 1 and 3),
  completed_at timestamptz,
  completed_center smallint check (completed_center is null or completed_center between 1 and 3),
  completed_cycle integer,
  created_at timestamptz not null default now(),
  unique (plan_key, queue_number)
);

create unique index if not exists plan_queue_members_activity_uidx
  on public.plan_queue_members (activity_id) where activity_id is not null;
create index if not exists plan_queue_members_user_idx on public.plan_queue_members (plan_key, user_id);

alter table public.plan_queue_members enable row level security;
revoke all on table public.plan_queue_members from public, anon, authenticated;

-- Permanent: rows are never deleted and queue numbers never change.
create or replace function public.tg_plan_queue_members_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    raise exception 'FIFO queue rows are permanent and cannot be deleted';
  end if;
  if new.queue_number <> old.queue_number or new.plan_key <> old.plan_key or new.user_id <> old.user_id then
    raise exception 'The permanent queue number cannot be changed';
  end if;
  return new;
end;
$$;

revoke all on function public.tg_plan_queue_members_guard() from public, anon, authenticated;

drop trigger if exists plan_queue_members_guard on public.plan_queue_members;
create trigger plan_queue_members_guard
before update or delete on public.plan_queue_members
for each row execute function public.tg_plan_queue_members_guard();

-- ---------------------------------------------------------------------------
-- Backfill (idempotent): one queue row per confirmed approval, chronological.
-- ---------------------------------------------------------------------------
insert into public.plan_queue_members (plan_key, queue_number, user_id, username, activity_id, approved_at)
select s.plan_key,
       coalesce((select max(q.queue_number) from public.plan_queue_members as q where q.plan_key = s.plan_key), 0)
         + row_number() over (partition by s.plan_key order by s.approved_at, s.created_at, s.id),
       s.user_id, s.username, s.id, s.approved_at
from (
  select a.id, a.plan_key, a.user_id, a.created_at,
         coalesce(a.confirmed_at, a.created_at) as approved_at,
         '@' || p.username as username
  from public.plan_activity_events as a
  join public.profiles as p on p.id = a.user_id
  where a.event_type = 'entry_requested' and a.entry_status = 'confirmed'
    and not exists (select 1 from public.plan_queue_members as q where q.activity_id = a.id)
) as s;

-- Donor rows and beneficiaries that have no confirmed approval row (older data).
insert into public.plan_queue_members (plan_key, queue_number, user_id, username, activity_id, approved_at)
select s.plan_key,
       coalesce((select max(q.queue_number) from public.plan_queue_members as q where q.plan_key = s.plan_key), 0)
         + row_number() over (partition by s.plan_key order by s.approved_at, s.id),
       s.user_id, s.username, null, s.approved_at
from (
  select e.id, e.plan_key, e.user_id, e.username, e.created_at as approved_at
  from public.board_entries as e
  where not exists (
    select 1 from public.plan_queue_members as q
    where q.plan_key = e.plan_key and q.user_id = e.user_id
  )
) as s;

insert into public.plan_queue_members (plan_key, queue_number, user_id, username, activity_id, approved_at)
select s.plan_key,
       coalesce((select max(q.queue_number) from public.plan_queue_members as q where q.plan_key = s.plan_key), 0)
         + row_number() over (partition by s.plan_key order by s.approved_at, s.center_number),
       s.user_id, s.username, null, s.approved_at
from (
  select c.plan_key, c.center_number, c.center_user_id as user_id,
         coalesce(c.center_username, '') as username, c.updated_at as approved_at
  from public.plan_board_centers as c
  where c.center_user_id is not null
    and not exists (
      select 1 from public.plan_queue_members as q
      where q.plan_key = c.plan_key and q.user_id = c.center_user_id
    )
) as s;

-- Current beneficiaries: the oldest row of the member becomes its beneficiary turn.
update public.plan_queue_members as q
set beneficiary_started_at = coalesce(q.beneficiary_started_at, q.approved_at),
    beneficiary_center = c.center_number
from public.plan_board_centers as c
where c.plan_key = q.plan_key and c.center_user_id = q.user_id
  and q.completed_at is null
  and q.id = (
    select q2.id from public.plan_queue_members as q2
    where q2.plan_key = q.plan_key and q2.user_id = q.user_id
    order by q2.queue_number limit 1
  );

-- Past beneficiaries (closed cycles): mark their oldest unfinished row as completed.
do $$
declare
  ev record;
  v_id uuid;
begin
  for ev in
    select e.plan_key, e.center_number, e.cycle_number, e.center_user_id, e.created_at
    from public.board_events as e
    where e.event_kind = 'complete' and e.center_user_id is not null
    order by e.created_at, e.id
  loop
    select q.id into v_id
    from public.plan_queue_members as q
    where q.plan_key = ev.plan_key and q.user_id = ev.center_user_id
      and q.completed_at is null and q.beneficiary_started_at is null
    order by q.queue_number
    limit 1;
    if v_id is not null then
      update public.plan_queue_members
      set beneficiary_started_at = coalesce(beneficiary_started_at, ev.created_at),
          beneficiary_center = ev.center_number,
          completed_at = ev.created_at,
          completed_center = ev.center_number,
          completed_cycle = ev.cycle_number
      where id = v_id;
    end if;
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------
-- Eligible for the next beneficiary seat: not a beneficiary yet, not completed, not blocked.
create or replace function public.tg_center_eligible_queue(p_plan_key text)
returns table (entry_id uuid, user_id uuid, username text, queue_order bigint)
language sql
stable
security definer
set search_path = ''
as $$
  select q.id, q.user_id, q.username, q.queue_number::bigint
  from public.plan_queue_members as q
  where q.plan_key = p_plan_key
    and q.beneficiary_started_at is null
    and q.completed_at is null
    and not exists (
      select 1 from public.plan_board_centers as b
      where b.plan_key = q.plan_key and b.center_user_id = q.user_id
    )
    and exists (select 1 from public.profiles as p where p.id = q.user_id)
    and not public.is_member_blocked(q.user_id);
$$;

revoke all on function public.tg_center_eligible_queue(text) from public, anon, authenticated;

-- The complete, continuous FIFO list of a plan with the status of every member.
create or replace function public.tg_fifo_state(p_plan_key text)
returns table (
  queue_number integer, user_id uuid, username text, role_status text,
  assigned_center smallint, assigned_cycle integer, assigned_slot smallint,
  approved_at timestamptz, activity_id uuid
)
language sql
stable
security definer
set search_path = ''
as $$
  with head as (
    select min(e.queue_order) as n from public.tg_center_eligible_queue(p_plan_key) as e
  )
  select q.queue_number, q.user_id, q.username,
         case
           when q.completed_at is not null then 'completed'
           when not exists (select 1 from public.profiles as p where p.id = q.user_id) then 'removed'
           when q.beneficiary_started_at is not null then 'center'
           when q.queue_number = (select n from head) then 'next_in_line'
           else 'in_line'
         end,
         case
           when q.completed_at is not null then q.completed_center
           when q.beneficiary_started_at is not null then coalesce(
             (select c.center_number from public.plan_board_centers as c
               where c.plan_key = q.plan_key and c.center_user_id = q.user_id), q.beneficiary_center)
           else en.center_number
         end,
         case
           when q.completed_at is not null then q.completed_cycle
           when q.beneficiary_started_at is not null then null
           else en.cycle_number
         end,
         case when q.completed_at is null and q.beneficiary_started_at is null then en.slot_number end,
         q.approved_at, q.activity_id
  from public.plan_queue_members as q
  left join lateral (
    select e.center_number, e.cycle_number, e.slot_number
    from public.board_entries as e
    where e.plan_key = q.plan_key
      and ((q.activity_id is not null and e.activity_id = q.activity_id)
           or (q.activity_id is null and e.user_id = q.user_id))
    order by e.cycle_number desc
    limit 1
  ) as en on true
  where q.plan_key = p_plan_key
  order by q.queue_number;
$$;

revoke all on function public.tg_fifo_state(text) from public, anon, authenticated;

-- Beneficiary seat: the queue head (queue_number order), never one of the center's own donors.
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
    update public.plan_queue_members
    set beneficiary_started_at = now(), beneficiary_center = p_center_number
    where id = v_next.entry_id;
    update public.plan_board_centers
    set center_user_id = v_next.user_id, center_username = v_next.username, updated_at = now()
    where plan_key = p_plan_key and center_number = p_center_number;
    perform public.tg_audit_center(p_plan_key, p_center_number, v_cycle, 'beneficiary_assigned',
      v_next.user_id, null, jsonb_build_object('source', 'fifo_queue', 'queue_member_id', v_next.entry_id));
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

-- Close the active center: nothing is deleted, the beneficiary turn is stamped as completed.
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
  v_next smallint;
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

  v_next := (c.center_number % 3) + 1;

  perform public.tg_audit_center(c.plan_key, c.center_number, c.completed_cycles + 1, 'cycle_closed',
    c.center_user_id, null,
    jsonb_build_object('donors', v_donors, 'center_points', c.center_points, 'next_center', v_next));

  -- The beneficiary keeps its permanent queue number; it only becomes "completed".
  update public.plan_queue_members
  set completed_at = now(), completed_center = c.center_number, completed_cycle = c.completed_cycles + 1
  where plan_key = c.plan_key and user_id = c.center_user_id
    and beneficiary_started_at is not null and completed_at is null;

  update public.plan_board_centers
  set completed_cycles = completed_cycles + 1,
      entries_this_cycle = 0,
      center_points = 0,
      center_user_id = null,
      center_username = null,
      updated_at = now()
  where plan_key = c.plan_key and center_number = c.center_number;

  update public.plan_boards set active_center_number = v_next, updated_at = now()
  where plan_key = c.plan_key;
  perform public.tg_fill_vacant_beneficiaries(c.plan_key);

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

-- Place one validated member: permanent queue number + sequential waterfall.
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
  v_queue integer;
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

  perform public.tg_fill_vacant_beneficiaries(p_plan_key);

  select * into center_record
  from public.plan_board_centers as c
  where c.plan_key = p_plan_key and c.center_number = board_record.active_center_number;

  if center_record.entries_this_cycle >= 10 then
    raise exception 'The filling center is already complete';
  end if;

  -- Permanent FIFO number: monotonic, never reused (the plan row is locked above).
  select coalesce(max(q.queue_number), 0) + 1 into v_queue
  from public.plan_queue_members as q where q.plan_key = p_plan_key;

  if center_record.center_user_id is null then
    if center_record.entries_this_cycle <> 0 then
      raise exception 'A center without a beneficiary cannot hold donor positions';
    end if;
    insert into public.plan_queue_members (
      plan_key, queue_number, user_id, username, activity_id, beneficiary_started_at, beneficiary_center
    ) values (
      p_plan_key, v_queue, p_user_id, p_username, p_activity_id, now(), center_record.center_number
    );
    update public.plan_board_centers
    set center_user_id = p_user_id, center_username = p_username, updated_at = now()
    where plan_key = p_plan_key and center_number = center_record.center_number;
    perform public.tg_audit_center(p_plan_key, center_record.center_number,
      center_record.completed_cycles + 1, 'beneficiary_assigned', p_user_id, null,
      jsonb_build_object('source', 'new_member', 'activity_id', p_activity_id, 'queue_number', v_queue));
    v_role := 'beneficiary';
  else
    v_cycle := center_record.completed_cycles + 1;
    v_slot := center_record.entries_this_cycle + 1;
    select count(*)::integer, coalesce(max(e.slot_number), 0)
      into v_count, v_last
    from public.board_entries as e
    where e.plan_key = p_plan_key and e.center_number = center_record.center_number
      and e.cycle_number = v_cycle;
    if v_count <> center_record.entries_this_cycle or v_last <> center_record.entries_this_cycle then
      raise exception 'The filling center positions are not contiguous';
    end if;

    insert into public.plan_queue_members (plan_key, queue_number, user_id, username, activity_id)
    values (p_plan_key, v_queue, p_user_id, p_username, p_activity_id);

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
      p_user_id, v_slot, jsonb_build_object('activity_id', p_activity_id, 'queue_number', v_queue));
    v_role := 'donor';

    if v_slot = 10 then
      perform public.tg_close_center_cycle(p_plan_key, center_record.center_number);
      v_closed := true;
    end if;
  end if;

  perform public.tg_sync_plan_board_legacy(p_plan_key);
  return jsonb_build_object(
    'role', v_role,
    'queue_number', v_queue,
    'center_number', center_record.center_number,
    'slot_number', case when v_role = 'donor' then v_slot end,
    'cycle_closed', v_closed
  );
end;
$$;

revoke all on function public.tg_place_confirmed_member(text, uuid, text, uuid) from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- get_boards_state: adds fifo_queue (continuous, all members), fifo_total, completed_centers
-- (closed cycles with their 10 donors) and the logged-in member's own record.
-- ---------------------------------------------------------------------------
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
      'active_center_number', board.active_center_number,
      'sequence_rule', 'sequential_waterfall',
      'fifo_total', (select count(*)::integer from public.plan_queue_members as qm where qm.plan_key = board.plan_key),
      'fifo_queue', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'queue_number', f.queue_number,
            'username', regexp_replace(f.username, '^@', ''),
            'role_status', f.role_status,
            'assigned_center', f.assigned_center,
            'assigned_cycle', f.assigned_cycle,
            'assigned_slot', f.assigned_slot,
            'approved_at', f.approved_at,
            'is_current_user', f.user_id = (select auth.uid())
          ) order by f.queue_number
        )
        from public.tg_fifo_state(board.plan_key) as f
      ), '[]'::jsonb),
      'completed_centers', coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'center_number', ev.center_number,
            'cycle_number', ev.cycle_number,
            'beneficiary', regexp_replace(coalesce(ev.center_username, ''), '^@', ''),
            'received_points', ev.received_points,
            'completed_at', extract(epoch from ev.created_at) * 1000,
            'donors', (
              select coalesce(jsonb_agg(
                jsonb_build_object('place_number', en.slot_number, 'username', regexp_replace(en.username, '^@', ''))
                order by en.slot_number), '[]'::jsonb)
              from public.board_entries as en
              where en.plan_key = ev.plan_key and en.center_number = ev.center_number
                and en.cycle_number = ev.cycle_number
            )
          ) order by ev.created_at, ev.id
        )
        from public.board_events as ev
        where ev.plan_key = board.plan_key and ev.event_kind = 'complete'
      ), '[]'::jsonb),
      'member', jsonb_build_object(
        'permanent_queue_number', me.queue_number,
        'current_queue_position', me.role_status,
        'assigned_center', me.assigned_center,
        'status', me.role_status,
        'donations_sent', coalesce((
          select jsonb_agg(
            jsonb_build_object(
              'activity_id', a.id,
              'amount', board.entry_amount,
              'confirmed_at', a.confirmed_at,
              'center_number', (select en.center_number from public.board_entries as en where en.activity_id = a.id limit 1)
            ) order by a.confirmed_at desc nulls last
          )
          from public.plan_activity_events as a
          where a.user_id = (select auth.uid()) and a.plan_key = board.plan_key
            and a.event_type = 'entry_requested' and a.entry_status = 'confirmed'
        ), '[]'::jsonb),
        'donations_received', coalesce((
          select jsonb_agg(r.item order by r.created_at desc)
          from (
            select ev.created_at,
                   jsonb_build_object(
                     'from', regexp_replace(coalesce(ev.participant_username, ''), '^@', ''),
                     'amount', ev.received_points,
                     'center_number', ev.center_number,
                     'cycle_number', ev.cycle_number,
                     'received_at', ev.created_at
                   ) as item
            from public.board_events as ev
            where ev.plan_key = board.plan_key and ev.event_kind = 'entry'
              and ev.center_user_id = (select auth.uid())
            order by ev.created_at desc
            limit 100
          ) as r
        ), '[]'::jsonb),
        'transactions', coalesce((
          select jsonb_agg(t.item order by t.created_at desc)
          from (
            select a.created_at,
                   jsonb_build_object(
                     'activity_id', a.id,
                     'status', a.entry_status,
                     'amount', board.entry_amount,
                     'requested_at', a.created_at,
                     'confirmed_at', a.confirmed_at,
                     'rejected_at', a.rejected_at
                   ) as item
            from public.plan_activity_events as a
            where a.user_id = (select auth.uid()) and a.plan_key = board.plan_key
              and a.event_type = 'entry_requested'
            order by a.created_at desc
            limit 50
          ) as t
        ), '[]'::jsonb)
      ),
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
            'sequence_state', case
              when center.center_number = board.active_center_number then 'filling'
              when center.entries_this_cycle >= 10 then 'completed'
              else 'waiting_turn'
            end,
            'is_active_center', center.center_number = board.active_center_number,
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
    and primary_center.center_number = 1
  left join lateral (
    select f.*
    from public.tg_fifo_state(board.plan_key) as f
    where f.user_id = (select auth.uid())
    order by f.queue_number desc
    limit 1
  ) as me on true;
$$;

revoke all on function public.get_boards_state() from public, anon;
grant execute on function public.get_boards_state() to authenticated;

-- Verification (run manually):
--   select plan_key, queue_number, username, completed_at is not null as completed
--   from public.plan_queue_members order by plan_key, queue_number;   -- no gaps, nothing removed
--   delete from public.plan_queue_members;                            -- must fail
