-- TRUSTGIFT: the "Reset system to zero" operation is permanently disabled.
-- admin_reset_system_to_zero(text) keeps its signature but now only raises an exception; it deletes
-- nothing. Execute permission is revoked from every client role. No table, row, queue, cycle, wallet or
-- audit log is touched by this migration.
-- Run it AFTER 20261216050000 (which defines the last working version). Do not re-run an older migration
-- that re-creates the function afterwards; this one must stay the last definition.

create or replace function public.admin_reset_system_to_zero(p_confirmation text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
begin
  raise exception 'System reset is disabled' using errcode = 'P0001';
end;
$$;

revoke all on function public.admin_reset_system_to_zero(text) from public, anon, authenticated;
