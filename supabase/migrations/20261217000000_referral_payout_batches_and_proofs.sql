-- TRUSTGIFT: referral commission payouts in batches of 6 referrals, admin payment validation,
-- anti-double-payment and private payment proofs.
--
-- Reuses public.referral_commissions (20261215170000): one row per confirmed $15 entry of a referred member.
-- A "referral" = a referred member with at least one confirmed commission row. Its payable amount in a
-- batch is its FIRST commission row (1.50 with the current 10% x $15 rule); later re-entries of the same
-- member are not added to a batch.
--
--   referral_commission_payouts      one row per batch of 6 referrals. status: eligible -> requested -> paid.
--                                    UNIQUE (referrer_id, batch_number) and UNIQUE (transaction_ref).
--   referral_commission_batch_items  referral_id (the referred member) is the PRIMARY KEY, so the same
--                                    referral can never belong to two batches.
--   Batches are created by a trigger on referral_commissions and by the member RPCs, under a per-member
--   advisory lock (idempotent). Request and payment lock the payout row FOR UPDATE.
--   Private bucket referral-payout-proofs: only administrators upload; only administrators and the
--   beneficiary of a PAID payout can read the file.
-- Requires 20261216050000 (member_notifications), 20261215170000 and 20261208160000-era profiles.
-- Safe to run again.

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------
create table if not exists public.referral_commission_payouts (
  id uuid primary key default gen_random_uuid(),
  transaction_ref text not null unique,
  referrer_id uuid not null references auth.users (id) on delete cascade,
  batch_number integer not null check (batch_number > 0),
  referral_count integer not null default 6 check (referral_count = 6),
  amount_usd numeric(12, 2) not null check (amount_usd >= 0),
  status text not null default 'eligible' check (status in ('eligible', 'requested', 'paid')),
  requested_at timestamptz,
  paid_at timestamptz,
  paid_by uuid references auth.users (id),
  payment_reference text,
  proof_storage_path text,
  proof_file_name text,
  proof_mime_type text,
  created_at timestamptz not null default now(),
  constraint referral_commission_payouts_batch_uniq unique (referrer_id, batch_number),
  constraint referral_commission_payouts_paid_consistent check (
    (status = 'paid') = (paid_at is not null)
  )
);

create index if not exists referral_commission_payouts_status_idx
  on public.referral_commission_payouts (status, requested_at);

create table if not exists public.referral_commission_batch_items (
  referral_id uuid primary key references auth.users (id) on delete cascade,
  payout_id uuid not null references public.referral_commission_payouts (id) on delete cascade,
  commission_id uuid,
  created_at timestamptz not null default now()
);

create index if not exists referral_commission_batch_items_payout_idx
  on public.referral_commission_batch_items (payout_id);

alter table public.referral_commission_payouts enable row level security;
alter table public.referral_commission_batch_items enable row level security;
revoke all on table public.referral_commission_payouts from public, anon, authenticated;
revoke all on table public.referral_commission_batch_items from public, anon, authenticated;
grant select on table public.referral_commission_payouts to authenticated;

drop policy if exists "Members read only their own payouts" on public.referral_commission_payouts;
create policy "Members read only their own payouts"
  on public.referral_commission_payouts for select to authenticated
  using ((select auth.uid()) = referrer_id);

-- ---------------------------------------------------------------------------
-- Audit action
-- ---------------------------------------------------------------------------
alter table public.admin_audit_log drop constraint if exists admin_audit_log_action_check;
alter table public.admin_audit_log
  add constraint admin_audit_log_action_check
  check (action in (
    'block', 'unblock', 'delete', 'move_position', 'promote_plan', 'demote_plan',
    'invite_admin', 'grant_admin', 'remove_admin', 'reset_system', 'reintegrate_board',
    'set_crypto_wallet', 'update_reminder_settings', 'send_payment_reminder',
    'pay_referral_commission'
  ));

-- ---------------------------------------------------------------------------
-- Batch creation (internal)
-- ---------------------------------------------------------------------------
create or replace function public.tg_sync_referral_batches(p_referrer uuid)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_refs uuid[];
  v_comms uuid[];
  v_amount numeric;
  v_id uuid;
  v_created integer := 0;
begin
  if p_referrer is null then
    return 0;
  end if;
  -- One synchroniser per referrer at a time.
  perform pg_advisory_xact_lock(hashtextextended('referral_batches:' || p_referrer::text, 0));

  loop
    select array_agg(s.referred_user_id), array_agg(s.commission_id), coalesce(sum(s.amount), 0)
    into v_refs, v_comms, v_amount
    from (
      select c.referred_user_id,
             (array_agg(c.id order by c.created_at, c.id))[1] as commission_id,
             (array_agg(c.commission_amount order by c.created_at, c.id))[1] as amount,
             min(c.created_at) as first_at
      from public.referral_commissions as c
      where c.referrer_id = p_referrer
        and not exists (
          select 1 from public.referral_commission_batch_items as i where i.referral_id = c.referred_user_id
        )
      group by c.referred_user_id
      order by min(c.created_at), c.referred_user_id
      limit 6
    ) as s;

    exit when coalesce(array_length(v_refs, 1), 0) < 6;

    insert into public.referral_commission_payouts (
      transaction_ref, referrer_id, batch_number, referral_count, amount_usd, status
    )
    select
      'RCP-' || upper(substr(md5(gen_random_uuid()::text), 1, 10)),
      p_referrer,
      coalesce(max(p.batch_number), 0) + 1,
      6,
      v_amount,
      'eligible'
    from public.referral_commission_payouts as p
    where p.referrer_id = p_referrer
    returning id into v_id;

    insert into public.referral_commission_batch_items (referral_id, payout_id, commission_id)
    select u.r, v_id, u.c from unnest(v_refs, v_comms) as u(r, c);

    v_created := v_created + 1;
  end loop;

  return v_created;
end;
$$;

revoke all on function public.tg_sync_referral_batches(uuid) from public, anon, authenticated;

-- A new confirmed commission may complete a batch. Never block the entry confirmation if this fails.
create or replace function public.tg_referral_commission_batch_trigger()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  begin
    perform public.tg_sync_referral_batches(new.referrer_id);
  exception when others then
    raise warning 'Could not build referral payout batches: %', sqlerrm;
  end;
  return new;
end;
$$;

revoke all on function public.tg_referral_commission_batch_trigger() from public, anon, authenticated;

drop trigger if exists referral_commission_batches_after_insert on public.referral_commissions;
create trigger referral_commission_batches_after_insert
after insert on public.referral_commissions
for each row execute function public.tg_referral_commission_batch_trigger();

-- Batches for commissions that already exist.
do $$
declare
  r record;
begin
  for r in select distinct referrer_id from public.referral_commissions loop
    perform public.tg_sync_referral_batches(r.referrer_id);
  end loop;
end;
$$;

-- ---------------------------------------------------------------------------
-- Member RPCs
-- ---------------------------------------------------------------------------
create or replace function public.sync_my_referral_commission_batches()
returns integer
language plpgsql
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'Sign in to view your referral payments' using errcode = '28000';
  end if;
  return public.tg_sync_referral_batches(auth.uid());
end;
$$;

revoke all on function public.sync_my_referral_commission_batches() from public, anon;
grant execute on function public.sync_my_referral_commission_batches() to authenticated;

create or replace function public.request_referral_commission_payout(p_payout_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
  p public.referral_commission_payouts%rowtype;
begin
  if v_me is null then
    raise exception 'Sign in to request a payment' using errcode = '28000';
  end if;

  select * into p
  from public.referral_commission_payouts
  where id = p_payout_id and referrer_id = v_me
  for update;
  if not found then
    raise exception 'This commission batch was not found' using errcode = 'P0002';
  end if;
  if p.status = 'paid' then
    raise exception 'This commission has already been paid';
  end if;
  if p.status = 'requested' then
    raise exception 'The payment of this commission has already been requested';
  end if;

  update public.referral_commission_payouts
  set status = 'requested', requested_at = now()
  where id = p.id
  returning * into p;

  return jsonb_build_object(
    'id', p.id, 'transaction_ref', p.transaction_ref, 'status', p.status,
    'amount_usd', p.amount_usd, 'requested_at', p.requested_at
  );
end;
$$;

revoke all on function public.request_referral_commission_payout(uuid) from public, anon;
grant execute on function public.request_referral_commission_payout(uuid) to authenticated;

create or replace function public.get_my_referral_payouts()
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_me uuid := auth.uid();
begin
  if v_me is null then
    raise exception 'Sign in to view your referral payments' using errcode = '28000';
  end if;
  perform public.tg_sync_referral_batches(v_me);

  return jsonb_build_object(
    'referrals_toward_next_batch', (
      select count(distinct c.referred_user_id)
      from public.referral_commissions as c
      where c.referrer_id = v_me
        and not exists (
          select 1 from public.referral_commission_batch_items as i where i.referral_id = c.referred_user_id
        )
    ),
    'payouts', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', p.id,
        'transaction_ref', p.transaction_ref,
        'batch_number', p.batch_number,
        'referral_count', p.referral_count,
        'amount_usd', p.amount_usd,
        'status', p.status,
        'requested_at', p.requested_at,
        'paid_at', p.paid_at,
        'payment_reference', p.payment_reference,
        'proof_storage_path', case when p.status = 'paid' then p.proof_storage_path end,
        'proof_file_name', case when p.status = 'paid' then p.proof_file_name end,
        'proof_mime_type', case when p.status = 'paid' then p.proof_mime_type end,
        'created_at', p.created_at
      ) order by p.batch_number desc)
      from public.referral_commission_payouts as p
      where p.referrer_id = v_me
    ), '[]'::jsonb)
  );
end;
$$;

revoke all on function public.get_my_referral_payouts() from public, anon;
grant execute on function public.get_my_referral_payouts() to authenticated;

-- ---------------------------------------------------------------------------
-- Admin RPCs
-- ---------------------------------------------------------------------------
create or replace function public.admin_list_referral_payouts(p_status text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  perform public.assert_trustgift_admin();
  if p_status is not null and p_status not in ('eligible', 'requested', 'paid') then
    raise exception 'Invalid status filter' using errcode = '22023';
  end if;

  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'id', p.id,
      'transaction_ref', p.transaction_ref,
      'referrer_id', p.referrer_id,
      'username', pr.username,
      'full_name', nullif(btrim(coalesce(pr.first_name, '') || ' ' || coalesce(pr.last_name, '')), ''),
      'batch_number', p.batch_number,
      'referral_count', p.referral_count,
      'amount_usd', p.amount_usd,
      'status', p.status,
      'requested_at', p.requested_at,
      'paid_at', p.paid_at,
      'paid_by', p.paid_by,
      'payment_reference', p.payment_reference,
      'proof_storage_path', p.proof_storage_path,
      'proof_file_name', p.proof_file_name,
      'proof_mime_type', p.proof_mime_type,
      'created_at', p.created_at
    ) order by
      case p.status when 'requested' then 0 when 'eligible' then 1 else 2 end,
      coalesce(p.requested_at, p.created_at) asc)
    from public.referral_commission_payouts as p
    left join public.profiles as pr on pr.id = p.referrer_id
    where p_status is null or p.status = p_status
  ), '[]'::jsonb);
end;
$$;

revoke all on function public.admin_list_referral_payouts(text) from public, anon;
grant execute on function public.admin_list_referral_payouts(text) to authenticated;

create or replace function public.admin_mark_referral_payout_paid(
  p_payout_id uuid,
  p_proof_storage_path text default null,
  p_proof_file_name text default null,
  p_proof_mime_type text default null,
  p_transaction_ref text default null
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_admin uuid := public.assert_trustgift_admin();
  p public.referral_commission_payouts%rowtype;
  v_username text;
  v_proof text := nullif(btrim(coalesce(p_proof_storage_path, '')), '');
  v_mime text := nullif(btrim(coalesce(p_proof_mime_type, '')), '');
  v_reference text := nullif(btrim(coalesce(p_transaction_ref, '')), '');
begin
  select * into p
  from public.referral_commission_payouts
  where id = p_payout_id
  for update;
  if not found then
    raise exception 'This commission batch was not found' using errcode = 'P0002';
  end if;
  if p.status = 'paid' then
    raise exception 'This commission has already been paid';
  end if;
  if p.status <> 'requested' then
    raise exception 'The member must request this payment first';
  end if;
  if v_reference is not null and length(v_reference) > 200 then
    raise exception 'The payment reference is too long' using errcode = '22023';
  end if;

  if v_proof is not null then
    if left(v_proof, length(p.referrer_id::text) + 1) <> p.referrer_id::text || '/' then
      raise exception 'The proof file does not belong to this member folder' using errcode = '22023';
    end if;
    if not exists (
      select 1 from storage.objects as o
      where o.bucket_id = 'referral-payout-proofs' and o.name = v_proof
    ) then
      raise exception 'The proof file was not found in storage' using errcode = '22023';
    end if;
    if v_mime is not null
       and v_mime not in ('image/png', 'image/jpeg', 'image/webp', 'application/pdf') then
      raise exception 'Unsupported proof file type' using errcode = '22023';
    end if;
  end if;

  update public.referral_commission_payouts
  set status = 'paid',
      paid_at = now(),
      paid_by = v_admin,
      payment_reference = v_reference,
      proof_storage_path = v_proof,
      proof_file_name = case when v_proof is null then null else left(coalesce(p_proof_file_name, ''), 200) end,
      proof_mime_type = case when v_proof is null then null else v_mime end
  where id = p.id
  returning * into p;

  insert into public.member_notifications (user_id, type, title, body, metadata)
  values (
    p.referrer_id,
    'referral_payout_paid',
    'Your referral commission was paid',
    'Your referral commission payment has been sent. Open "My referral payments" to see the details and the payment proof.',
    jsonb_build_object('payout_id', p.id, 'transaction_ref', p.transaction_ref, 'amount_usd', p.amount_usd, 'cta', 'referral_payments')
  );

  select username into v_username from public.profiles where id = p.referrer_id;
  insert into public.admin_audit_log (admin_id, action, target_user_id, target_username, details)
  values (v_admin, 'pay_referral_commission', p.referrer_id, v_username, jsonb_build_object(
    'payout_id', p.id, 'transaction_ref', p.transaction_ref, 'batch_number', p.batch_number,
    'amount_usd', p.amount_usd, 'has_proof', p.proof_storage_path is not null
  ));

  return jsonb_build_object(
    'id', p.id, 'transaction_ref', p.transaction_ref, 'status', p.status,
    'paid_at', p.paid_at, 'amount_usd', p.amount_usd
  );
end;
$$;

revoke all on function public.admin_mark_referral_payout_paid(uuid, text, text, text, text) from public, anon;
grant execute on function public.admin_mark_referral_payout_paid(uuid, text, text, text, text) to authenticated;

-- ---------------------------------------------------------------------------
-- Private storage bucket for payment proofs
-- ---------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'referral-payout-proofs', 'referral-payout-proofs', false, 8388608,
  array['image/png', 'image/jpeg', 'image/webp', 'application/pdf']
)
on conflict (id) do update
set public = false,
    file_size_limit = excluded.file_size_limit,
    allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists "Admins upload referral payout proofs" on storage.objects;
create policy "Admins upload referral payout proofs"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'referral-payout-proofs'
    and (select auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true'
  );

drop policy if exists "Admins and beneficiaries read referral payout proofs" on storage.objects;
create policy "Admins and beneficiaries read referral payout proofs"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'referral-payout-proofs'
    and (
      (select auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true'
      or exists (
        select 1 from public.referral_commission_payouts as p
        where p.proof_storage_path = name
          and p.referrer_id = (select auth.uid())
          and p.status = 'paid'
      )
    )
  );

drop policy if exists "Admins delete unattached referral payout proofs" on storage.objects;
create policy "Admins delete unattached referral payout proofs"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'referral-payout-proofs'
    and (select auth.jwt() -> 'app_metadata' ->> 'trustgift_admin') = 'true'
    and not exists (
      select 1 from public.referral_commission_payouts as p where p.proof_storage_path = name
    )
  );
