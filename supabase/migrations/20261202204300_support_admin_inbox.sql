create or replace function public.is_support_agent()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    coalesce((auth.jwt() -> 'app_metadata' ->> 'support_agent') = 'true', false)
    or coalesce((auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true', false)
    or exists (
      select 1
      from public.support_agents as agent
      where agent.user_id = (select auth.uid())
    );
$$;

revoke all on function public.is_support_agent() from public, anon;
grant execute on function public.is_support_agent() to authenticated;

drop policy if exists "Support staff can view member usernames" on public.profiles;
create policy "Support staff can view member usernames"
  on public.profiles for select to authenticated
  using ((select public.is_support_agent()));
