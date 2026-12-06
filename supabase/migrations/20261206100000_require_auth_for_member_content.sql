revoke all on table public.plan_boards, public.board_entries, public.board_events
  from public, anon;
grant select on table public.plan_boards, public.board_entries, public.board_events
  to authenticated;

revoke all on function public.get_boards_state() from public, anon;
grant execute on function public.get_boards_state() to authenticated;

revoke all on function public.public_leaderboard() from public, anon;
grant execute on function public.public_leaderboard() to authenticated;
