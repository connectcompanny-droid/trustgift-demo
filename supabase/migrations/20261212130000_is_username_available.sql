-- Pre-check used by the sign-up form so a taken username never reaches auth.signUp
-- (which would otherwise fail with the generic "Database error saving new user").
-- Callable before sign-in (anon) and returns only a boolean: no profile data is exposed.
create or replace function public.is_username_available(candidate text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    lower(trim(coalesce(candidate, ''))) ~ '^[a-z0-9_]{3,24}$'
    and not exists (
      select 1 from public.profiles as profile
      where profile.username = lower(trim(candidate))
    );
$$;

revoke all on function public.is_username_available(text) from public;
grant execute on function public.is_username_available(text) to anon, authenticated;
