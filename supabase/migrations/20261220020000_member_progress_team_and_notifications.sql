-- TRUSTGIFT: member progress notifications, referral notifications and the "My Team" RPC.
-- Run AFTER 20261220010000. Safe to run again.
--
--   1. member_notifications.dedupe_key (+ unique index per user): the same milestone is never notified twice.
--   2. Board progress: when plan_board_centers.entries_this_cycle goes up, the center beneficiary is told how many
--      people are left (every step); the donors of that cycle are told at 5, 2 and 1 remaining.
--      Key: board:<plan>:<center>:<cycle>:<remaining>.
--   3. Referral registered: a new profile with referred_by notifies the referrer (key ref_reg:<profile id>).
--   4. Referral payment confirmed: a confirmed entry_requested by a referred member notifies the referrer with
--      the progress toward the next 6-referral commission batch (key ref_paid:<activity id>).
--   5. get_my_team_performance(): KPIs + the direct referrals (username, date, status, board). No e-mail, wallet,
--      phone or proof is ever returned.
-- Notification texts are stored in English with structured metadata; the app renders them in FR/EN/ES/PT.
-- Triggers never block the board, FIFO or approval flow: any error inside them is swallowed.

alter table public.member_notifications add column if not exists dedupe_key text;
create unique index if not exists member_notifications_dedupe_uidx
  on public.member_notifications (user_id, dedupe_key) where dedupe_key is not null;

create or replace function public.tg_push_member_notification(
  p_user_id uuid, p_type text, p_title text, p_body text, p_metadata jsonb, p_dedupe_key text
)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_user_id is null then
    return;
  end if;
  insert into public.member_notifications (user_id, type, title, body, metadata, dedupe_key)
  values (p_user_id, p_type, p_title, p_body, coalesce(p_metadata, '{}'::jsonb), p_dedupe_key)
  on conflict (user_id, dedupe_key) where dedupe_key is not null do nothing;
end;
$$;

revoke all on function public.tg_push_member_notification(uuid, text, text, text, jsonb, text)
  from public, anon, authenticated;

-- ---------------------------------------------------------------------------
-- 2. Board progress milestones
-- ---------------------------------------------------------------------------
create or replace function public.tg_notify_board_progress()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_remaining integer := 10 - new.entries_this_cycle;
  v_cycle integer := new.completed_cycles + 1;
  v_key text;
  v_meta jsonb;
  v_donor uuid;
begin
  begin
    if new.entries_this_cycle <= coalesce(old.entries_this_cycle, 0)
       or new.entries_this_cycle < 1 or v_remaining < 0 then
      return new;
    end if;
    v_key := 'board:' || new.plan_key || ':' || new.center_number || ':' || v_cycle || ':' || v_remaining;
    v_meta := jsonb_build_object(
      'plan_key', new.plan_key, 'center_number', new.center_number, 'cycle_number', v_cycle,
      'filled', new.entries_this_cycle, 'remaining', v_remaining, 'cta', 'boards');

    -- The beneficiary of this center hears about every step.
    perform public.tg_push_member_notification(
      new.center_user_id, 'board_progress',
      case when v_remaining = 0 then 'Your board is complete' else 'Your board is moving' end,
      case when v_remaining = 0
        then 'All 10 positions are filled on your ' || initcap(new.plan_key) || ' board.'
        else v_remaining::text || ' more people are needed to complete your ' || initcap(new.plan_key) || ' board.'
      end,
      v_meta, v_key || ':b');

    -- Donors in the same cycle at 5, 2 and 1 remaining.
    if v_remaining in (5, 2, 1) then
      for v_donor in
        select distinct e.user_id
        from public.board_entries as e
        where e.plan_key = new.plan_key
          and e.center_number = new.center_number
          and e.cycle_number = v_cycle
          and e.user_id is distinct from new.center_user_id
      loop
        perform public.tg_push_member_notification(
          v_donor, 'board_progress', 'Your board is moving',
          v_remaining::text || ' more ' || case when v_remaining = 1 then 'person is' else 'people are' end
            || ' needed to complete the ' || initcap(new.plan_key) || ' board.',
          v_meta, v_key || ':d');
      end loop;
    end if;
  exception when others then
    null;
  end;
  return new;
end;
$$;

revoke all on function public.tg_notify_board_progress() from public, anon, authenticated;

drop trigger if exists notify_board_progress on public.plan_board_centers;
create trigger notify_board_progress
after update of entries_this_cycle on public.plan_board_centers
for each row execute function public.tg_notify_board_progress();

-- ---------------------------------------------------------------------------
-- 3. Referral registered
-- ---------------------------------------------------------------------------
create or replace function public.tg_notify_referral_registered()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  begin
    if new.referred_by is not null and new.referred_by <> new.id then
      perform public.tg_push_member_notification(
        new.referred_by, 'referral_registered', 'A new member joined your team',
        '@' || new.username || ' signed up with your referral link.',
        jsonb_build_object('username', new.username, 'referral_id', new.id, 'cta', 'team'),
        'ref_reg:' || new.id::text);
    end if;
  exception when others then
    null;
  end;
  return new;
end;
$$;

revoke all on function public.tg_notify_referral_registered() from public, anon, authenticated;

drop trigger if exists notify_referral_registered on public.profiles;
create trigger notify_referral_registered
after insert on public.profiles
for each row execute function public.tg_notify_referral_registered();

-- ---------------------------------------------------------------------------
-- 4. Referral payment confirmed (named zz_ so it fires after the commission trigger of the same event)
-- ---------------------------------------------------------------------------
create or replace function public.tg_notify_referral_payment_confirmed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_referrer uuid;
  v_username text;
  v_total integer;
  v_progress integer;
begin
  begin
    select p.referred_by, p.username into v_referrer, v_username
    from public.profiles as p where p.id = new.user_id;
    if v_referrer is null or v_referrer = new.user_id then
      return new;
    end if;
    -- Commission batches group the referrer's commissioned referrals six by six.
    select count(distinct c.referred_user_id)::integer into v_total
    from public.referral_commissions as c where c.referrer_id = v_referrer;
    v_progress := v_total % 6;
    perform public.tg_push_member_notification(
      v_referrer, 'referral_payment_confirmed', 'A referral payment was confirmed',
      '@' || v_username || '''s payment was confirmed. ' || v_progress::text || ' of 6 toward your next payout.',
      jsonb_build_object('username', v_username, 'plan_key', new.plan_key,
        'batch_progress', v_progress, 'batch_size', 6, 'batches_completed', v_total / 6, 'cta', 'team'),
      'ref_paid:' || new.id::text);
  exception when others then
    null;
  end;
  return new;
end;
$$;

revoke all on function public.tg_notify_referral_payment_confirmed() from public, anon, authenticated;

drop trigger if exists zz_notify_referral_payment_on_insert on public.plan_activity_events;
create trigger zz_notify_referral_payment_on_insert
after insert on public.plan_activity_events
for each row when (new.event_type = 'entry_requested' and new.entry_status = 'confirmed')
execute function public.tg_notify_referral_payment_confirmed();

drop trigger if exists zz_notify_referral_payment_on_confirm on public.plan_activity_events;
create trigger zz_notify_referral_payment_on_confirm
after update of entry_status on public.plan_activity_events
for each row when (
  new.event_type = 'entry_requested' and new.entry_status = 'confirmed'
  and old.entry_status is distinct from 'confirmed'
)
execute function public.tg_notify_referral_payment_confirmed();

-- ---------------------------------------------------------------------------
-- 5. My Team
-- ---------------------------------------------------------------------------
create or replace function public.get_my_team_performance()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_uid uuid := auth.uid();
  v_members jsonb;
  v_total integer;
  v_confirmed integer;
  v_pending integer;
  v_commissioned integer;
begin
  if v_uid is null then
    raise exception 'Sign in is required' using errcode = '28000';
  end if;

  with team as (
    select
      r.id, r.username, r.created_at,
      paid.plan_key as paid_plan_key, paid.plan_name as paid_plan_name,
      latest.entry_status as latest_status
    from public.profiles as r
    left join lateral (
      select e.plan_key, b.plan_name
      from public.plan_activity_events as e
      join public.plan_boards as b on b.plan_key = e.plan_key
      where e.user_id = r.id and e.event_type = 'entry_requested' and e.entry_status = 'confirmed'
      order by b.entry_amount desc, e.confirmed_at desc nulls last
      limit 1
    ) as paid on true
    left join lateral (
      select e.entry_status
      from public.plan_activity_events as e
      where e.user_id = r.id and e.event_type = 'entry_requested'
      order by e.created_at desc, e.id desc
      limit 1
    ) as latest on true
    where r.referred_by = v_uid
  )
  select
    coalesce(jsonb_agg(jsonb_build_object(
      'username', t.username,
      'joined_at', t.created_at,
      'status', case
        when t.paid_plan_key is not null then 'confirmed'
        when t.latest_status = 'pending' then 'pending_proof'
        else 'registered'
      end,
      'plan_key', t.paid_plan_key,
      'plan_name', t.paid_plan_name
    ) order by t.created_at desc), '[]'::jsonb),
    count(*)::integer,
    count(*) filter (where t.paid_plan_key is not null)::integer
  into v_members, v_total, v_confirmed
  from team as t;

  v_pending := v_total - v_confirmed;

  select count(distinct c.referred_user_id)::integer into v_commissioned
  from public.referral_commissions as c where c.referrer_id = v_uid;

  return jsonb_build_object(
    'total_referrals', v_total,
    'confirmed_referrals', v_confirmed,
    'pending_referrals', v_pending,
    'batch_size', 6,
    'batch_progress', v_commissioned % 6,
    'batch_remaining', 6 - (v_commissioned % 6),
    'batches_completed', v_commissioned / 6,
    'members', v_members
  );
end;
$$;

revoke all on function public.get_my_team_performance() from public, anon;
grant execute on function public.get_my_team_performance() to authenticated;
