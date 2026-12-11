-- Totals of the currently confirmed plan entries, per plan and overall (administrators only).
create or replace function public.admin_confirmed_plan_totals()
returns table (
  plan_key text,
  plan_name text,
  entry_amount numeric,
  confirmed_count bigint,
  confirmed_total numeric,
  last_confirmed_at timestamptz
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform public.assert_trustgift_admin();

  return query
  select
    board.plan_key::text,
    board.plan_name::text,
    board.entry_amount,
    count(request.id)::bigint,
    (count(request.id) * board.entry_amount)::numeric,
    max(request.confirmed_at)
  from public.plan_boards as board
  left join public.plan_activity_events as request
    on request.plan_key = board.plan_key
    and request.event_type = 'entry_requested'
    and request.entry_status = 'confirmed'
  group by board.plan_key, board.plan_name, board.entry_amount
  order by board.entry_amount;
end;
$$;

revoke all on function public.admin_confirmed_plan_totals() from public, anon;
grant execute on function public.admin_confirmed_plan_totals() to authenticated;
