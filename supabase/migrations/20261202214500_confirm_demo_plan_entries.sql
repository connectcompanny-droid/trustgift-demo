-- Migra eventos antigos de demo para o estado de produção, caso existam
update public.plan_activity_events
set event_type = 'entry_requested'
where event_type = 'demo_entry';

-- Recria a constraint exigindo entry_requested para entradas pendentes/confirmadas
alter table public.plan_activity_events
  drop constraint if exists plan_activity_entry_confirmation_state;

alter table public.plan_activity_events
  add constraint plan_activity_entry_confirmation_state check (
    (
      event_type = 'entry_requested'
      and (
        (entry_status = 'pending' and confirmed_at is null and confirmed_by is null)
        or (entry_status = 'confirmed' and confirmed_at is not null and confirmed_by is not null)
      )
    )
    or (
      event_type <> 'entry_requested'
      and entry_status is null
      and confirmed_at is null
      and confirmed_by is null
    )
  );

-- Recria a policy de insert para membros autenticados em modo produção
drop policy if exists "Members can record their own plan activity" on public.plan_activity_events;

create policy "Members can record their own plan activity"
  on public.plan_activity_events for insert to authenticated
  with check (
    user_id = (select auth.uid())
    and (
      (
        event_type = 'plan_selected'
        and attachment_path is null
        and attachment_name is null
        and attachment_mime is null
        and entry_status is null
        and confirmed_at is null
        and confirmed_by is null
      )
      or (
        event_type = 'entry_requested'
        and attachment_path is null
        and attachment_name is null
        and attachment_mime is null
        and entry_status = 'pending'
        and confirmed_at is null
        and confirmed_by is null
      )
      or (
        event_type = 'attachment_submitted'
        and attachment_path like (select auth.uid())::text || '/%'
        and entry_status is null
        and confirmed_at is null
        and confirmed_by is null
      )
    )
  );

-- Função de confirmação de entrada em produção (apenas admin via JWT)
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
    raise exception 'Only the platform owner can confirm plan entries';
  end if;

  update public.plan_activity_events
  set entry_status = 'confirmed',
      confirmed_at = now(),
      confirmed_by = administrator_id
  where id = p_activity_id
    and event_type = 'entry_requested'
    and entry_status = 'pending';

  return found;
end;
$$;

revoke all on function public.confirm_plan_entry(uuid) from public, anon;
grant execute on function public.confirm_plan_entry(uuid) to authenticated;

-- Atualiza verificação de prontidão para a função de produção
create or replace function public.member_workflows_ready()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select
    to_regclass('public.profile_contacts') is not null
    and to_regclass('public.support_threads') is not null
    and to_regclass('public.support_messages') is not null
    and to_regclass('public.member_payment_methods') is not null
    and to_regclass('public.payment_intents') is not null
    and to_regclass('public.plan_activity_events') is not null
    and exists (
      select 1
      from storage.buckets as bucket
      where bucket.id = 'support-attachments' and bucket.public is false
    )
    and to_regprocedure('public.confirm_plan_entry(uuid)') is not null
    and to_regprocedure('public.my_referral_stats()') is not null
    and to_regprocedure('public.my_referrals()') is not null
    and to_regprocedure('public.public_leaderboard()') is not null;
$$;

revoke all on function public.member_workflows_ready() from public;
grant execute on function public.member_workflows_ready() to anon, authenticated;