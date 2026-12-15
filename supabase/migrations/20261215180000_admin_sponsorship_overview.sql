-- TRUSTGIFT: administrator sponsorship / referral overview (read-only).
--
-- admin_get_sponsorship_overview(p_search, p_filter, p_member_user_id) returns one jsonb document:
--   totals          platform-wide: sponsors, referred sign-ups, referred members confirmed on the $15
--                   board, accumulated 10% commissions.
--   sponsors        the members matching the search/filter (at most 200, most referrals first) with their
--                   own sponsor, referral count, confirmed $15 referral count and commission total.
--   matched_count   how many members matched before the 200 limit.
--   selected_member the per-person breakdown of p_member_user_id (or, when only a search is given, of the
--                   first match): profile, who sponsored them, everyone they sponsored with the status of
--                   their $15 entry and the 10% commission it generated, and the person's totals.
-- Only reads profiles, plan_activity_events, plan_boards and (when it exists) referral_commissions. It
-- never writes, and never touches plan_queue_members, board_entries, plan_board_centers or the reset.
-- Administrators only: assert_trustgift_admin() runs first; anon and public cannot execute it.
-- Builds on 20261215170000, but works before it is applied (commissions then read as 0).

create or replace function public.admin_get_sponsorship_overview(
  p_search text default null,
  p_filter text default 'all',
  p_member_user_id uuid default null
)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_filter text := coalesce(nullif(btrim(p_filter), ''), 'all');
  v_query text := nullif(btrim(coalesce(p_search, '')), '');
  v_pattern text;
  v_comm jsonb := '[]'::jsonb;
  v_list jsonb;
  v_totals jsonb;
  v_target uuid := p_member_user_id;
  v_selected jsonb;
begin
  perform public.assert_trustgift_admin();

  if v_filter not in ('all', 'with_referrals', 'with_15_commissions') then
    raise exception 'Unknown sponsorship filter';
  end if;

  -- "@name", names and ids; LIKE wildcards typed by the administrator are matched literally.
  if v_query is not null then
    v_pattern := '%' || lower(replace(replace(replace(regexp_replace(v_query, '^@', ''), '\', '\\'), '%', '\%'), '_', '\_')) || '%';
  end if;

  -- Commissions exist only once 20261215170000 has been applied.
  if to_regclass('public.referral_commissions') is not null then
    execute $q$
      select coalesce(jsonb_agg(jsonb_build_object(
        'referrer_id', c.referrer_id,
        'referred_user_id', c.referred_user_id,
        'commission_amount', c.commission_amount,
        'created_at', c.created_at
      )), '[]'::jsonb)
      from public.referral_commissions as c
    $q$ into v_comm;
  end if;

  -- Members matching the search and filter, with their sponsorship counters.
  with comm as (
    select * from jsonb_to_recordset(v_comm)
      as c(referrer_id uuid, referred_user_id uuid, commission_amount numeric, created_at timestamptz)
  ),
  paid as (
    select distinct a.user_id
    from public.plan_activity_events as a
    join public.plan_boards as b on b.plan_key = a.plan_key and b.entry_amount = 15
    where a.event_type = 'entry_requested' and a.entry_status = 'confirmed'
  ),
  stats as (
    select p.id, p.username, p.first_name, p.last_name, p.created_at, p.referred_by,
           (select count(*) from public.profiles as r where r.referred_by = p.id)::integer as referrals_count,
           (select count(*) from public.profiles as r join paid on paid.user_id = r.id
             where r.referred_by = p.id)::integer as confirmed_15_count,
           coalesce((select sum(c.commission_amount) from comm as c where c.referrer_id = p.id), 0) as commission_total
    from public.profiles as p
  ),
  matched as (
    select s.*, sp.username as sponsor_username
    from stats as s
    left join public.profiles as sp on sp.id = s.referred_by
    where (v_pattern is null
           or lower(s.username) like v_pattern escape '\'
           or lower(coalesce(s.first_name, '')) like v_pattern escape '\'
           or lower(coalesce(s.last_name, '')) like v_pattern escape '\'
           or lower(coalesce(s.first_name, '') || ' ' || coalesce(s.last_name, '')) like v_pattern escape '\'
           or s.id::text like v_pattern escape '\')
      and (v_filter = 'all'
           or (v_filter = 'with_referrals' and s.referrals_count > 0)
           or (v_filter = 'with_15_commissions' and s.confirmed_15_count > 0))
  ),
  top as (
    select * from matched order by referrals_count desc, username limit 200
  )
  select jsonb_build_object(
    'matched_count', (select count(*) from matched),
    'first_id', (select t.id from top as t order by t.referrals_count desc, t.username limit 1),
    'sponsors', coalesce(jsonb_agg(jsonb_build_object(
      'user_id', t.id,
      'username', t.username,
      'full_name', btrim(coalesce(t.first_name, '') || ' ' || coalesce(t.last_name, '')),
      'joined_at', t.created_at,
      'sponsor_id', t.referred_by,
      'sponsor_username', t.sponsor_username,
      'referrals_count', t.referrals_count,
      'confirmed_15_count', t.confirmed_15_count,
      'commission_total', t.commission_total
    ) order by t.referrals_count desc, t.username), '[]'::jsonb)
  )
  into v_list
  from top as t;

  -- Platform-wide totals (independent of the search and filter).
  with comm as (
    select * from jsonb_to_recordset(v_comm)
      as c(referrer_id uuid, referred_user_id uuid, commission_amount numeric, created_at timestamptz)
  ),
  paid as (
    select distinct a.user_id
    from public.plan_activity_events as a
    join public.plan_boards as b on b.plan_key = a.plan_key and b.entry_amount = 15
    where a.event_type = 'entry_requested' and a.entry_status = 'confirmed'
  )
  select jsonb_build_object(
    'total_sponsors', (select count(distinct p.referred_by) from public.profiles as p where p.referred_by is not null),
    'total_referrals', (select count(*) from public.profiles as p where p.referred_by is not null),
    'confirmed_15_referrals', (select count(*) from public.profiles as p
                                join paid on paid.user_id = p.id where p.referred_by is not null),
    'total_commissions_amount', coalesce((select sum(c.commission_amount) from comm as c), 0)
  )
  into v_totals;

  -- Per-person breakdown: the chosen member, or the first match of a search.
  if v_target is null and v_query is not null then
    v_target := nullif(v_list ->> 'first_id', '')::uuid;
  end if;

  if v_target is not null then
    with comm as (
      select * from jsonb_to_recordset(v_comm)
        as c(referrer_id uuid, referred_user_id uuid, commission_amount numeric, created_at timestamptz)
    ),
    referred as (
      select r.id, r.username, r.created_at,
             req.entry_status as entry_15_status,
             req.confirmed_at as entry_15_confirmed_at,
             top_plan.plan_key as highest_plan_key,
             top_plan.plan_name as highest_plan_name,
             coalesce(cm.amount, 0) as commission_amount,
             cm.last_at as commission_at
      from public.profiles as r
      -- Latest request on the $15 board.
      left join lateral (
        select a.entry_status, a.confirmed_at
        from public.plan_activity_events as a
        join public.plan_boards as b on b.plan_key = a.plan_key and b.entry_amount = 15
        where a.user_id = r.id and a.event_type = 'entry_requested'
        order by (a.entry_status = 'confirmed') desc, a.created_at desc, a.id desc
        limit 1
      ) as req on true
      -- Highest confirmed plan overall.
      left join lateral (
        select a.plan_key, b.plan_name
        from public.plan_activity_events as a
        join public.plan_boards as b on b.plan_key = a.plan_key
        where a.user_id = r.id and a.event_type = 'entry_requested' and a.entry_status = 'confirmed'
        order by b.entry_amount desc, a.confirmed_at desc nulls last
        limit 1
      ) as top_plan on true
      left join lateral (
        select sum(c.commission_amount) as amount, max(c.created_at) as last_at
        from comm as c where c.referrer_id = v_target and c.referred_user_id = r.id
      ) as cm on true
      where r.referred_by = v_target
    )
    select jsonb_build_object(
      'user_id', me.id,
      'username', me.username,
      'full_name', btrim(coalesce(me.first_name, '') || ' ' || coalesce(me.last_name, '')),
      'country', me.country,
      'referral_code', me.referral_code,
      'joined_at', me.created_at,
      'sponsored_by', (
        select jsonb_build_object('user_id', sp.id, 'username', sp.username, 'joined_at', sp.created_at)
        from public.profiles as sp where sp.id = me.referred_by
      ),
      'referrals', coalesce((
        select jsonb_agg(jsonb_build_object(
          'user_id', x.id,
          'username', x.username,
          'joined_at', x.created_at,
          'entry_15_status', coalesce(x.entry_15_status, 'none'),
          'entry_15_confirmed_at', x.entry_15_confirmed_at,
          'highest_plan_key', x.highest_plan_key,
          'highest_plan_name', x.highest_plan_name,
          'commission_amount', x.commission_amount,
          'commission_at', x.commission_at
        ) order by x.created_at desc, x.username)
        from referred as x
      ), '[]'::jsonb),
      'totals', jsonb_build_object(
        'total_referred', (select count(*) from referred),
        'confirmed_15_referrals', (select count(*) from referred as x where x.entry_15_status = 'confirmed'),
        'commission_total', coalesce((select sum(x.commission_amount) from referred as x), 0)
      )
    )
    into v_selected
    from public.profiles as me
    where me.id = v_target;
  end if;

  return jsonb_build_object(
    'totals', v_totals,
    'sponsors', v_list -> 'sponsors',
    'matched_count', (v_list ->> 'matched_count')::integer,
    'commissions_available', to_regclass('public.referral_commissions') is not null,
    'selected_member', v_selected
  );
end;
$$;

revoke all on function public.admin_get_sponsorship_overview(text, text, uuid) from public, anon;
grant execute on function public.admin_get_sponsorship_overview(text, text, uuid) to authenticated;
