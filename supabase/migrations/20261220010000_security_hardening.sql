-- TRUSTGIFT: security hardening (audit of 2026-12-20). Safe to run again. Run AFTER 20261220000000.
--
--   1. Primary administrator: public.assert_primary_admin() (owner e-mail from public.security_settings,
--      mirrors the OWNER_ADMIN_EMAIL secret of the support-invitations Edge Function). admin_delete_user now
--      requires it; secondary administrators can no longer delete accounts through the RPC.
--   2. Completed-cycle privacy at the SQL layer: get_boards_state() is now a wrapper around the original
--      function (renamed get_boards_state_full, internal). For anyone who is not an administrator it removes
--      completed_centers (beneficiaries, donors, timestamps) and reduces completed_cycles_history to the
--      caller's own entries without usernames, entry numbers or timestamps.
--   3. Immutability: admin_audit_log rows cannot be updated or deleted; a PAID referral payout cannot be
--      changed or moved back to another status.
--   4. Storage: private buckets re-asserted; uploads must carry an allowed file extension
--      (png, jpg, jpeg, webp, pdf; gif for support attachments only), so .html/.svg/.js names are refused.
--   5. admin_reset_system_to_zero stays disabled; its EXECUTE privilege is re-revoked.
-- NOTE: re-running an OLDER migration that re-creates get_boards_state() or admin_delete_user() would
-- overwrite these wrappers; run this file again afterwards.

-- ---------------------------------------------------------------------------
-- 1. Primary administrator
-- ---------------------------------------------------------------------------
create table if not exists public.security_settings (
  key text primary key,
  value text not null,
  updated_at timestamptz not null default now()
);

alter table public.security_settings enable row level security;
revoke all on table public.security_settings from public, anon, authenticated;
grant all on table public.security_settings to service_role;

-- Same default as the Edge Function. Change it with:
--   update public.security_settings set value = 'owner@example.com' where key = 'owner_admin_email';
insert into public.security_settings (key, value)
values ('owner_admin_email', 'trustgifts00@gmail.com')
on conflict (key) do nothing;

create or replace function public.assert_primary_admin()
returns uuid
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_admin uuid := public.assert_trustgift_admin();
  v_email text;
  v_owner text;
begin
  select lower(btrim(u.email)) into v_email
  from auth.users as u
  where u.id = v_admin and u.email_confirmed_at is not null;

  select lower(btrim(s.value)) into v_owner
  from public.security_settings as s
  where s.key = 'owner_admin_email';

  if v_email is null or v_owner is null or v_email <> v_owner then
    raise exception 'Only the primary administrator can perform this action' using errcode = '42501';
  end if;
  return v_admin;
end;
$$;

revoke all on function public.assert_primary_admin() from public, anon, authenticated;

do $$
begin
  if to_regprocedure('public.admin_delete_user_impl(uuid, text)') is null
     and to_regprocedure('public.admin_delete_user(uuid, text)') is not null then
    alter function public.admin_delete_user(uuid, text) rename to admin_delete_user_impl;
  end if;
end $$;

revoke all on function public.admin_delete_user_impl(uuid, text) from public, anon, authenticated;

create or replace function public.admin_delete_user(p_user_id uuid, p_confirm_username text)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_primary uuid := public.assert_primary_admin();
begin
  return public.admin_delete_user_impl(p_user_id, p_confirm_username);
end;
$$;

revoke all on function public.admin_delete_user(uuid, text) from public, anon;
grant execute on function public.admin_delete_user(uuid, text) to authenticated;

-- ---------------------------------------------------------------------------
-- 2. Completed cycles never leave the database for non-administrators
-- ---------------------------------------------------------------------------
do $$
begin
  if to_regprocedure('public.get_boards_state_full()') is null
     and to_regprocedure('public.get_boards_state()') is not null then
    alter function public.get_boards_state() rename to get_boards_state_full;
  end if;
end $$;

revoke all on function public.get_boards_state_full() from public, anon, authenticated;

create or replace function public.get_boards_state()
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_full jsonb := public.get_boards_state_full();
  v_is_admin boolean := coalesce((auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true', false);
begin
  if v_is_admin or v_full is null or jsonb_typeof(v_full) <> 'array' then
    return v_full;
  end if;
  return coalesce((
    select jsonb_agg(
      jsonb_set(
        jsonb_set(b.board, '{completed_centers}', '[]'::jsonb),
        '{completed_cycles_history}',
        coalesce((
          select jsonb_agg(jsonb_build_object('is_current_user', true))
          from jsonb_array_elements(coalesce(b.board -> 'completed_cycles_history', '[]'::jsonb)) as h(item)
          where h.item ->> 'is_current_user' = 'true'
        ), '[]'::jsonb)
      )
      order by b.ord
    )
    from jsonb_array_elements(v_full) with ordinality as b(board, ord)
  ), '[]'::jsonb);
end;
$$;

revoke all on function public.get_boards_state() from public, anon;
grant execute on function public.get_boards_state() to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Immutable audit trail and paid payouts
-- ---------------------------------------------------------------------------
create or replace function public.tg_admin_audit_log_immutable()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  raise exception 'The administrator audit log is append-only' using errcode = '42501';
end;
$$;

revoke all on function public.tg_admin_audit_log_immutable() from public, anon, authenticated;

drop trigger if exists admin_audit_log_append_only on public.admin_audit_log;
create trigger admin_audit_log_append_only
before update or delete on public.admin_audit_log
for each row execute function public.tg_admin_audit_log_immutable();

create or replace function public.tg_referral_payout_paid_immutable()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if old.status = 'paid' and (
       new.status is distinct from old.status
    or new.amount_usd is distinct from old.amount_usd
    or new.referrer_id is distinct from old.referrer_id
    or new.batch_number is distinct from old.batch_number
    or new.transaction_ref is distinct from old.transaction_ref
    or new.paid_at is distinct from old.paid_at
    or new.paid_by is distinct from old.paid_by
    or new.payment_reference is distinct from old.payment_reference
    or new.proof_storage_path is distinct from old.proof_storage_path
  ) then
    raise exception 'A paid referral payout can no longer be changed' using errcode = '42501';
  end if;
  if old.status = 'requested' and new.status = 'eligible' then
    raise exception 'A requested referral payout cannot go back to eligible' using errcode = '42501';
  end if;
  return new;
end;
$$;

revoke all on function public.tg_referral_payout_paid_immutable() from public, anon, authenticated;

drop trigger if exists referral_payout_paid_immutable on public.referral_commission_payouts;
create trigger referral_payout_paid_immutable
before update on public.referral_commission_payouts
for each row execute function public.tg_referral_payout_paid_immutable();

-- ---------------------------------------------------------------------------
-- 4. Storage: private buckets, allowed extensions only
-- ---------------------------------------------------------------------------
update storage.buckets set public = false
where id in ('support-attachments', 'referral-payout-proofs');

drop policy if exists "Users upload their own support attachments" on storage.objects;
create policy "Users upload their own support attachments"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'support-attachments'
    and (storage.foldername(name))[1] = (select auth.uid())::text
    and lower(name) ~ '\.(png|jpe?g|gif|webp|pdf)$'
  );

drop policy if exists "Admins upload referral payout proofs" on storage.objects;
create policy "Admins upload referral payout proofs"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'referral-payout-proofs'
    and (select auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true'
    and lower(name) ~ '\.(png|jpe?g|webp|pdf)$'
  );

-- ---------------------------------------------------------------------------
-- 5. System reset stays disabled
-- ---------------------------------------------------------------------------
revoke all on function public.admin_reset_system_to_zero(text) from public, anon, authenticated;
