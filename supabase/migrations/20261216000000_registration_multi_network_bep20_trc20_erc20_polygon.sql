-- TRUSTGIFT: registration receiving network (BEP20 / TRC20 / ERC20 / Polygon, USDT and USDC).
--
-- Where BEP20 lived: the sign-up form "How you receive gifts" (currency + network + address). The
-- choice is sent in auth.signUp metadata as payment_preferences and stored in member_payment_methods
-- by handle_signup_payment_preferences(). That trigger, add_member_payment_method_preference() and the
-- network column/constraints were widened in 20261215200000_multi_token_crypto_wallets.sql (all 7 pairs;
-- rows saved before it were backfilled as USDT BEP20, nothing was removed). The address the member types
-- at sign-up is a browser-session value and is not stored; the platform receiving wallets are only shown
-- to signed-in members (get_crypto_payment_wallets), never to visitors.
--
-- This migration adds the administrator view of each member's choice, and re-checks the data:
--   * admin_member_payment_choices(p_user_ids): per member, the saved receiving preferences
--     (token + network) and the token/network of their latest entry request that carries a wallet.
--   * Safety net: a crypto preference without a network (older rows) is read as USDT BEP20.
-- Requires 20261215200000. Safe to run again.

update public.member_payment_methods
set network = 'BEP20'
where method_type = 'crypto' and network is null and currency = 'USDT';

create or replace function public.admin_member_payment_choices(p_user_ids uuid[])
returns table (
  user_id uuid,
  preferences jsonb,
  request_token text,
  request_network text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform public.assert_trustgift_admin();

  if p_user_ids is null or cardinality(p_user_ids) = 0 then
    return;
  end if;
  if cardinality(p_user_ids) > 500 then
    raise exception 'Too many members requested at once';
  end if;

  return query
  select
    member.id,
    coalesce((
      select jsonb_agg(
        jsonb_build_object(
          'token', method.currency,
          'network', coalesce(method.network, 'BEP20'),
          'is_default', method.is_default
        )
        order by method.created_at
      )
      from public.member_payment_methods as method
      where method.user_id = member.id
        and method.method_type = 'crypto'
        and method.status <> 'disabled'
    ), '[]'::jsonb),
    latest.payment_token::text,
    latest.payment_network::text
  from unnest(p_user_ids) as member (id)
  left join lateral (
    select
      coalesce(request.payment_token, 'USDT') as payment_token,
      coalesce(request.payment_network, 'BEP20') as payment_network
    from public.plan_activity_events as request
    where request.user_id = member.id
      and request.event_type = 'entry_requested'
      and request.usdt_address is not null
    order by request.created_at desc, request.id desc
    limit 1
  ) as latest on true;
end;
$$;

revoke all on function public.admin_member_payment_choices(uuid[]) from public, anon;
grant execute on function public.admin_member_payment_choices(uuid[]) to authenticated;
