create or replace function public.admin_platform_members(
  p_search text default null,
  p_plan_key text default null,
  p_limit integer default 50,
  p_offset integer default 0
)
returns table (
  user_id uuid,
  username text,
  full_name text,
  whatsapp_country_code text,
  whatsapp_number text,
  plans jsonb,
  total_count bigint
)
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  search_term text := lower(btrim(coalesce(p_search, '')));
  selected_plan text := nullif(lower(btrim(coalesce(p_plan_key, ''))), '');
  page_limit integer := greatest(1, least(coalesce(p_limit, 50), 100));
  page_offset integer := greatest(0, coalesce(p_offset, 0));
begin
  if auth.uid() is null
     or not coalesce((auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true', false) then
    raise exception 'Only a TrustGift administrator can view platform members';
  end if;

  if selected_plan is not null
     and selected_plan not in ('bronze', 'silver', 'gold', 'platinum', 'palladium', 'none') then
    raise exception 'The requested plan filter is invalid';
  end if;

  return query
  with members as (
    select
      account.id as member_id,
      profile.username::text as member_username,
      nullif(btrim(concat_ws(' ', profile.first_name, profile.last_name)), '')::text as member_full_name,
      contact.whatsapp_country_code::text as member_whatsapp_country_code,
      contact.whatsapp_number::text as member_whatsapp_number,
      coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'plan_key', selected.plan_key,
            'plan_name', board.plan_name,
            'entry_status', latest_request.entry_status,
            'usdt_address', latest_wallet.usdt_address
          )
          order by board.entry_amount, board.plan_key
        )
        from (
          select activity.plan_key
          from public.plan_activity_events as activity
          where activity.user_id = account.id
            and activity.event_type in ('plan_selected', 'entry_requested')
          group by activity.plan_key
        ) as selected
        join public.plan_boards as board on board.plan_key = selected.plan_key
        left join lateral (
          select request.entry_status
          from public.plan_activity_events as request
          where request.user_id = account.id
            and request.plan_key = selected.plan_key
            and request.event_type = 'entry_requested'
          order by request.created_at desc, request.id desc
          limit 1
        ) as latest_request on true
        left join lateral (
          select request.usdt_address
          from public.plan_activity_events as request
          where request.user_id = account.id
            and request.plan_key = selected.plan_key
            and request.event_type = 'entry_requested'
            and request.usdt_address is not null
          order by request.created_at desc, request.id desc
          limit 1
        ) as latest_wallet on true
      ), '[]'::jsonb) as member_plans
    from auth.users as account
    left join public.profiles as profile on profile.id = account.id
    left join public.profile_contacts as contact on contact.user_id = account.id
    where (
      search_term = ''
      or strpos(lower(coalesce(profile.username, '')), search_term) > 0
      or strpos(lower(coalesce(profile.first_name, '') || ' ' || coalesce(profile.last_name, '')), search_term) > 0
    )
      and (
        selected_plan is null
        or (
          selected_plan = 'none'
          and not exists (
            select 1
            from public.plan_activity_events as activity
            where activity.user_id = account.id
              and activity.event_type in ('plan_selected', 'entry_requested')
          )
        )
        or (
          selected_plan <> 'none'
          and exists (
            select 1
            from public.plan_activity_events as activity
            where activity.user_id = account.id
              and activity.event_type in ('plan_selected', 'entry_requested')
              and activity.plan_key = selected_plan
          )
        )
      )
  )
  select
    member.member_id,
    member.member_username,
    member.member_full_name,
    member.member_whatsapp_country_code,
    member.member_whatsapp_number,
    member.member_plans,
    (count(*) over ())::bigint
  from members as member
  order by member.member_full_name nulls last, member.member_username nulls last, member.member_id
  limit page_limit
  offset page_offset;
end;
$$;

revoke all on function public.admin_platform_members(text, text, integer, integer) from public, anon;
grant execute on function public.admin_platform_members(text, text, integer, integer) to authenticated;
