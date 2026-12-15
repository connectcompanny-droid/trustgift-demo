-- TRUSTGIFT: referral commission RPC, complete history rows.
--
-- The table, RLS, the automatic 10% trigger on confirmed $15 entries (idempotent per activity_id) and
-- the reset handling already exist in 20261215170000_referral_commission_15_board.sql. This only
-- redefines get_my_referral_commissions() so each history row also carries referred_user_id and
-- status. The shape is otherwise unchanged (additive), so the dashboard keeps working.
-- Requires 20261215170000. Safe to run again.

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
        'referred_user_id', c.referred_user_id,
        'referred_username', c.referred_username,
        'plan_key', c.plan_key,
        'entry_amount', c.entry_amount,
        'commission_rate', c.commission_rate,
        'commission_amount', c.commission_amount,
        'status', c.status,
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
