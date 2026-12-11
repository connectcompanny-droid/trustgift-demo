-- The ranking only lists members who explicitly opted in ("Show my username and
-- country in the public leaderboard"), and the function returns just position,
-- username, country and a referral count. The visitor menu links to it, so
-- re-allow the anonymous role to execute it (it was restricted to signed-in
-- members by 20261206100000_require_auth_for_member_content.sql).
revoke all on function public.public_leaderboard() from public;
grant execute on function public.public_leaderboard() to anon, authenticated;
