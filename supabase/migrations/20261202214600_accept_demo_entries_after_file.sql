-- Garante entrada pendente de produção para anexos enviados sem solicitação correspondente
insert into public.plan_activity_events (user_id, plan_key, event_type, entry_status)
select distinct submitted_file.user_id, submitted_file.plan_key, 'entry_requested', 'pending'
from public.plan_activity_events as submitted_file
where submitted_file.event_type = 'attachment_submitted'
  and not exists (
    select 1
    from public.plan_activity_events as existing_request
    where existing_request.user_id = submitted_file.user_id
      and existing_request.plan_key = submitted_file.plan_key
      and existing_request.event_type in ('entry_requested', 'demo_entry')
  );

-- Função de produção exigindo comprovante/anexo enviado antes de confirmar
create or replace function public.confirm_plan_entry(p_activity_id uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  administrator_id uuid := auth.uid();
begin
  if administrator_id is null
     or not coalesce((auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true', false) then
    raise exception 'Only the platform owner can accept plan entries';
  end if;

  update public.plan_activity_events as pending_request
  set entry_status = 'confirmed',
      confirmed_at = now(),
      confirmed_by = administrator_id
  where pending_request.id = p_activity_id
    and pending_request.event_type = 'entry_requested'
    and pending_request.entry_status = 'pending'
    and exists (
      select 1
      from public.plan_activity_events as submitted_file
      where submitted_file.user_id = pending_request.user_id
        and submitted_file.plan_key = pending_request.plan_key
        and submitted_file.event_type = 'attachment_submitted'
    );

  return found;
end;
$$;

revoke all on function public.confirm_plan_entry(uuid) from public, anon;
grant execute on function public.confirm_plan_entry(uuid) to authenticated;