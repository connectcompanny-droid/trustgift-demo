-- TRUSTGIFT: queue numbers are live positions (1, 2, 3 ... N), not permanent IDs.
--
--   * tg_active_queue is the only definition of the active line of a plan: who is in it and in which
--     order (approval time). The position is computed on every read, so when a member completes a
--     cycle (or is demoted, blocked or deleted) everyone behind moves up, with no gaps and nothing to
--     re-number.
--   * The beneficiary selection and the displayed line read the same function, for all 3 centers.
--   * plan_queue_members.queue_number stays untouched: it is now only the entry number of a row
--     (arrival sequence, shown in history). id / user_id remain the identity.
-- Builds on 20261213150000. Safe to run again. get_boards_state needs no change: fifo_queue and
-- member.permanent_queue_number come from tg_fifo_state and now carry the live position.

lock table
  public.plan_boards,
  public.plan_board_centers,
  public.plan_queue_members
in share row exclusive mode;

-- now() is the transaction start: an approval that waited for the plan lock could sort ahead of one
-- already placed. The insert time keeps approval order equal to arrival order.
alter table public.plan_queue_members alter column approved_at set default clock_timestamp();

create or replace function public.tg_active_queue(p_plan_key text)
returns table (
  entry_id uuid, user_id uuid, username text, live_position integer,
  beneficiary_started_at timestamptz, beneficiary_center smallint,
  approved_at timestamptz, activity_id uuid
)
language sql
stable
security definer
set search_path = ''
as $$
  select q.id, q.user_id, q.username,
         (row_number() over (order by q.approved_at, q.queue_number, q.id))::integer,
         q.beneficiary_started_at, q.beneficiary_center, q.approved_at, q.activity_id
  from public.plan_queue_members as q
  where q.plan_key = p_plan_key
    and q.completed_at is null
    and q.removed_at is null
    and exists (select 1 from public.profiles as p where p.id = q.user_id)
    and not public.is_member_blocked(q.user_id);
$$;

revoke all on function public.tg_active_queue(text) from public, anon, authenticated;

-- Next beneficiary seats, in line order. queue_order is the member's live position in the line.
create or replace function public.tg_center_eligible_queue(p_plan_key text)
returns table (entry_id uuid, user_id uuid, username text, queue_order bigint)
language sql
stable
security definer
set search_path = ''
as $$
  select a.entry_id, a.user_id, a.username, a.live_position::bigint
  from public.tg_active_queue(p_plan_key) as a
  where a.beneficiary_started_at is null
    and not exists (
      select 1 from public.plan_board_centers as b
      where b.plan_key = p_plan_key and b.center_user_id = a.user_id
    );
$$;

revoke all on function public.tg_center_eligible_queue(text) from public, anon, authenticated;

-- The active line shown to members and administrators. queue_number is the live position.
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
  select a.live_position, a.user_id, a.username,
         case
           when a.beneficiary_started_at is not null then 'center'
           when a.live_position = (select n from head) then 'next_in_line'
           else 'in_line'
         end,
         case
           when a.beneficiary_started_at is not null then coalesce(
             (select c.center_number from public.plan_board_centers as c
               where c.plan_key = p_plan_key and c.center_user_id = a.user_id), a.beneficiary_center)
           else en.center_number
         end,
         case when a.beneficiary_started_at is null then en.cycle_number end,
         case when a.beneficiary_started_at is null then en.slot_number end,
         a.approved_at, a.activity_id
  from public.tg_active_queue(p_plan_key) as a
  left join lateral (
    select e.center_number, e.cycle_number, e.slot_number
    from public.board_entries as e
    where e.plan_key = p_plan_key
      and ((a.activity_id is not null and e.activity_id = a.activity_id)
           or (a.activity_id is null and e.user_id = a.user_id))
    order by e.cycle_number desc
    limit 1
  ) as en on true
  order by a.live_position;
$$;

revoke all on function public.tg_fifo_state(text) from public, anon, authenticated;

-- Verification (run manually): every line must be 1..N, and the last number must equal N.
--   select b.plan_key, count(f.*) as n, min(f.queue_number), max(f.queue_number)
--   from public.plan_boards b left join lateral public.tg_fifo_state(b.plan_key) f on true
--   group by 1 order by 1;
