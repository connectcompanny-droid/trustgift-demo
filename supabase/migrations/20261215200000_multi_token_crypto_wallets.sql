-- TRUSTGIFT: multi-token / multi-network crypto payment wallets.
--
-- Seven supported (token, network) pairs, nothing else is accepted anywhere:
--   USDT: BEP20 (BNB Smart Chain), TRC20 (TRON), POLYGON, ERC20 (Ethereum)
--   USDC: ERC20 (Ethereum), POLYGON, TRC20 (TRON)
--
-- 1. public.crypto_payment_wallets: ONE platform receiving address per (token, network), global to all
--    plans (the previous USDT BEP20 address was a single constant for every plan). Seeded with all seven
--    pairs (USDT BEP20 keeps its old address; USDT TRC20, USDT POLYGON and USDC POLYGON get their initial
--    addresses; USDT ERC20, USDC ERC20 and USDC TRC20 stay empty until an admin saves them).
--    The table is closed to clients (RLS on, no policies, no grants): only the RPCs below touch it.
-- 2. admin_list_crypto_wallets / admin_set_crypto_wallet: administrator only (assert_trustgift_admin),
--    each save is validated for the network's address format and written to admin_audit_log.
-- 3. get_crypto_payment_wallets: signed-in members read only ACTIVE addresses with a configured value.
-- 4. plan_activity_events gets payment_token / payment_network / payment_wallet_address (the platform
--    address that was shown to the member, kept as a snapshot). submit_plan_entry_proof gets a 7-argument
--    version that validates the pair, the configured wallet and the member's receiving address format;
--    the old 5-argument version stays and means USDT BEP20, so cached pages keep working.
-- 5. admin_plan_entry_requests also returns token, network, the platform wallet shown, and the expected amount.
-- 6. member_payment_methods (the "how you receive gifts" preference) now records the network too.
-- admin_reset_system_to_zero is NOT changed on purpose: it never touches crypto_payment_wallets or
-- member_payment_methods (no foreign keys link them to the tables it empties), so wallets survive a reset.
-- Builds on 20261215160000 (audit constraint) and 20261209110000. Safe to run again.

-- ---------------------------------------------------------------------------------------------
-- Address format helper (one definition used by every check below)
-- ---------------------------------------------------------------------------------------------
create or replace function public.crypto_address_is_valid(p_network text, p_address text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  select case
    when p_address is null then false
    when p_network = 'TRC20' then p_address ~ '^T[1-9A-HJ-NP-Za-km-z]{33}$'
    when p_network in ('BEP20', 'ERC20', 'POLYGON') then p_address ~ '^0x[A-Fa-f0-9]{40}$'
    else false
  end;
$$;

revoke all on function public.crypto_address_is_valid(text, text) from public, anon;
grant execute on function public.crypto_address_is_valid(text, text) to authenticated;

create or replace function public.crypto_pair_is_supported(p_token text, p_network text)
returns boolean
language sql
immutable
set search_path = ''
as $$
  -- coalesce: a NULL token or network must read as "not supported", never as a passing CHECK.
  select coalesce((p_token, p_network) in (
    ('USDT', 'BEP20'), ('USDT', 'TRC20'), ('USDT', 'POLYGON'), ('USDT', 'ERC20'),
    ('USDC', 'ERC20'), ('USDC', 'POLYGON'), ('USDC', 'TRC20')
  ), false);
$$;

revoke all on function public.crypto_pair_is_supported(text, text) from public, anon;
grant execute on function public.crypto_pair_is_supported(text, text) to authenticated;

-- ---------------------------------------------------------------------------------------------
-- Platform receiving wallets
-- ---------------------------------------------------------------------------------------------
create table if not exists public.crypto_payment_wallets (
  token_symbol text not null check (token_symbol in ('USDT', 'USDC')),
  network_code text not null check (network_code in ('BEP20', 'TRC20', 'POLYGON', 'ERC20')),
  chain_name text not null,
  wallet_address text,
  is_active boolean not null default false,
  updated_by uuid references auth.users (id) on delete set null,
  updated_at timestamptz not null default now(),
  primary key (token_symbol, network_code),
  constraint crypto_wallet_supported_pair check (public.crypto_pair_is_supported(token_symbol, network_code)),
  constraint crypto_wallet_address_format check (
    wallet_address is null or public.crypto_address_is_valid(network_code, wallet_address)
  ),
  constraint crypto_wallet_active_needs_address check (not is_active or wallet_address is not null)
);

alter table public.crypto_payment_wallets enable row level security;
revoke all on table public.crypto_payment_wallets from public, anon, authenticated;
grant all on table public.crypto_payment_wallets to service_role;

-- Seed the seven pairs, one independent row per (token, network).
-- USDT BEP20 keeps the address that used to be hard-coded. The other addresses are the initial ones
-- provided for the platform. USDT POLYGON and USDC POLYGON hold the same EVM address on purpose, but
-- they stay two separate rows, so the chosen token and chain are always recorded and checked apart.
insert into public.crypto_payment_wallets (token_symbol, network_code, chain_name, wallet_address, is_active)
values
  ('USDT', 'BEP20', 'BNB Smart Chain', '0xeb19059D61092F21F87f3034a32dbE3E5f1Af961', true),
  ('USDT', 'TRC20', 'TRON', 'TVA9wogFKG2Ts6im3SRLD2W5gCY1GUi2MY', true),
  ('USDT', 'POLYGON', 'Polygon', '0xeb19059D61092F21F87f3034a32dbE3E5f1Af961', true),
  ('USDT', 'ERC20', 'Ethereum', '0xeb19059D61092F21F87f3034a32dbE3E5f1Af961', true),
  ('USDC', 'ERC20', 'Ethereum', null, false),
  ('USDC', 'POLYGON', 'Polygon', '0xeb19059d61092f21f87f3034a32dbe3e5f1af961', true),
  ('USDC', 'TRC20', 'TRON', null, false)
on conflict (token_symbol, network_code) do nothing;

-- If an earlier run created these rows empty, fill them, but never touch a row an administrator
-- has saved (updated_by is set by admin_set_crypto_wallet) and never touch USDT BEP20.
update public.crypto_payment_wallets as wallet
set wallet_address = seed.address,
    is_active = true
from (values
  ('USDT', 'TRC20', 'TVA9wogFKG2Ts6im3SRLD2W5gCY1GUi2MY'),
  ('USDT', 'POLYGON', '0xeb19059D61092F21F87f3034a32dbE3E5f1Af961'),
  ('USDC', 'POLYGON', '0xeb19059d61092f21f87f3034a32dbe3e5f1af961')
) as seed (token_symbol, network_code, address)
where wallet.token_symbol = seed.token_symbol
  and wallet.network_code = seed.network_code
  and wallet.wallet_address is null
  and wallet.updated_by is null;

-- ---------------------------------------------------------------------------------------------
-- Audit log: one more action
-- ---------------------------------------------------------------------------------------------
alter table public.admin_audit_log drop constraint if exists admin_audit_log_action_check;
alter table public.admin_audit_log
  add constraint admin_audit_log_action_check
  check (action in (
    'block', 'unblock', 'delete', 'move_position', 'promote_plan', 'demote_plan',
    'invite_admin', 'grant_admin', 'remove_admin', 'reset_system', 'reintegrate_board',
    'set_crypto_wallet'
  ));

-- ---------------------------------------------------------------------------------------------
-- Admin RPCs
-- ---------------------------------------------------------------------------------------------
create or replace function public.admin_list_crypto_wallets()
returns table (
  token_symbol text,
  network_code text,
  chain_name text,
  wallet_address text,
  is_active boolean,
  updated_at timestamptz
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
    wallet.token_symbol::text,
    wallet.network_code::text,
    wallet.chain_name::text,
    wallet.wallet_address::text,
    wallet.is_active,
    wallet.updated_at
  from public.crypto_payment_wallets as wallet
  order by
    wallet.token_symbol desc,  -- USDT first, then USDC
    array_position(array['BEP20', 'TRC20', 'POLYGON', 'ERC20'], wallet.network_code::text);
end;
$$;

revoke all on function public.admin_list_crypto_wallets() from public, anon;
grant execute on function public.admin_list_crypto_wallets() to authenticated;

create or replace function public.admin_set_crypto_wallet(
  p_token text,
  p_network text,
  p_address text,
  p_is_active boolean default true
)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  administrator_id uuid;
  v_token text := upper(btrim(coalesce(p_token, '')));
  v_network text := upper(btrim(coalesce(p_network, '')));
  v_address text := nullif(btrim(coalesce(p_address, '')), '');
  v_previous text;
  v_active boolean;
begin
  administrator_id := public.assert_trustgift_admin();

  if not public.crypto_pair_is_supported(v_token, v_network) then
    raise exception 'Unsupported token and network combination';
  end if;

  if v_address is not null and not public.crypto_address_is_valid(v_network, v_address) then
    raise exception 'That address is not valid for % on %', v_token, v_network;
  end if;

  select wallet.wallet_address into v_previous
  from public.crypto_payment_wallets as wallet
  where wallet.token_symbol = v_token and wallet.network_code = v_network
  for update;
  if not found then
    raise exception 'Wallet configuration row is missing for % %', v_token, v_network;
  end if;

  -- An empty address always means "not available": a member can never be shown a blank wallet.
  v_active := v_address is not null and coalesce(p_is_active, true);

  update public.crypto_payment_wallets
  set wallet_address = v_address,
      is_active = v_active,
      updated_by = administrator_id,
      updated_at = now()
  where token_symbol = v_token and network_code = v_network;

  insert into public.admin_audit_log (admin_id, action, details)
  values (
    administrator_id,
    'set_crypto_wallet',
    jsonb_build_object(
      'token', v_token,
      'network', v_network,
      'previous_address', v_previous,
      'new_address', v_address,
      'is_active', v_active
    )
  );

  return jsonb_build_object(
    'token', v_token,
    'network', v_network,
    'wallet_address', v_address,
    'is_active', v_active
  );
end;
$$;

revoke all on function public.admin_set_crypto_wallet(text, text, text, boolean) from public, anon;
grant execute on function public.admin_set_crypto_wallet(text, text, text, boolean) to authenticated;

-- Members: only the active, configured addresses.
create or replace function public.get_crypto_payment_wallets()
returns table (
  token_symbol text,
  network_code text,
  chain_name text,
  wallet_address text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if auth.uid() is null then
    raise exception 'Sign in to view payment addresses' using errcode = '28000';
  end if;

  return query
  select
    wallet.token_symbol::text,
    wallet.network_code::text,
    wallet.chain_name::text,
    wallet.wallet_address::text
  from public.crypto_payment_wallets as wallet
  where wallet.is_active and wallet.wallet_address is not null
  order by
    wallet.token_symbol desc,
    array_position(array['BEP20', 'TRC20', 'POLYGON', 'ERC20'], wallet.network_code::text);
end;
$$;

revoke all on function public.get_crypto_payment_wallets() from public, anon;
grant execute on function public.get_crypto_payment_wallets() to authenticated;

-- ---------------------------------------------------------------------------------------------
-- Entry requests record the exact token and network
-- ---------------------------------------------------------------------------------------------
alter table public.plan_activity_events
  add column if not exists payment_token text,
  add column if not exists payment_network text,
  add column if not exists payment_wallet_address text;

-- Requests made before this migration were all USDT on BEP20 to the original platform address.
update public.plan_activity_events as request
set payment_token = 'USDT',
    payment_network = 'BEP20',
    payment_wallet_address = (
      select wallet.wallet_address
      from public.crypto_payment_wallets as wallet
      where wallet.token_symbol = 'USDT' and wallet.network_code = 'BEP20'
    )
where request.event_type = 'entry_requested'
  and request.usdt_address is not null
  and request.payment_token is null;

alter table public.plan_activity_events drop constraint if exists plan_activity_payment_pair_check;
alter table public.plan_activity_events
  add constraint plan_activity_payment_pair_check check (
    (payment_token is null and payment_network is null and payment_wallet_address is null)
    or (
      event_type = 'entry_requested'
      and public.crypto_pair_is_supported(payment_token, payment_network)
      and (payment_wallet_address is null or public.crypto_address_is_valid(payment_network, payment_wallet_address))
    )
  );

-- The member's own receiving address must match the network of the payment (EVM 0x... or TRON T...).
alter table public.plan_activity_events drop constraint if exists plan_activity_usdt_address_check;
alter table public.plan_activity_events
  add constraint plan_activity_usdt_address_check check (
    usdt_address is null
    or (
      event_type = 'entry_requested'
      and public.crypto_address_is_valid(coalesce(payment_network, 'BEP20'), usdt_address)
    )
  );

create or replace function public.submit_plan_entry_proof(
  p_plan_key text,
  p_attachment_path text,
  p_attachment_name text,
  p_attachment_mime text,
  p_usdt_address text,
  p_payment_token text,
  p_payment_network text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  member_id uuid := auth.uid();
  request_id uuid;
  v_token text := upper(btrim(coalesce(p_payment_token, '')));
  v_network text := upper(btrim(coalesce(p_payment_network, '')));
  v_platform_wallet text;
begin
  if member_id is null then
    raise exception 'Sign in before submitting an entry request';
  end if;

  if p_plan_key not in ('bronze', 'silver', 'gold', 'platinum', 'palladium')
     or not public.member_can_access_plan(p_plan_key) then
    raise exception 'This plan is not available for your account';
  end if;

  if not public.crypto_pair_is_supported(v_token, v_network) then
    raise exception 'Choose one of the supported token and network combinations';
  end if;

  select wallet.wallet_address into v_platform_wallet
  from public.crypto_payment_wallets as wallet
  where wallet.token_symbol = v_token
    and wallet.network_code = v_network
    and wallet.is_active
    and wallet.wallet_address is not null;
  if v_platform_wallet is null then
    raise exception '% on % is not available for payments yet', v_token, v_network;
  end if;

  if p_usdt_address is null
     or not public.crypto_address_is_valid(v_network, btrim(p_usdt_address)) then
    raise exception 'A valid % address on the % network is required', v_token, v_network;
  end if;

  if p_attachment_path is null
     or p_attachment_name is null
     or length(btrim(p_attachment_name)) = 0
     or p_attachment_mime is null
     or p_attachment_mime not in ('image/jpeg', 'image/png', 'image/gif', 'image/webp', 'application/pdf')
     or p_attachment_path not like member_id::text || '/plan-' || p_plan_key || '/%' then
    raise exception 'The proof file details are invalid';
  end if;

  if not exists (
    select 1
    from storage.objects as object
    where object.bucket_id = 'support-attachments'
      and object.name = p_attachment_path
      and (storage.foldername(object.name))[1] = member_id::text
  ) then
    raise exception 'The uploaded proof file could not be found';
  end if;

  perform pg_advisory_xact_lock(hashtext(member_id::text), hashtext(p_plan_key));

  if exists (
    select 1
    from public.plan_board_centers as center
    where center.plan_key = p_plan_key
      and center.center_user_id = member_id
  ) or exists (
    select 1
    from public.board_entries as entry
    join public.plan_board_centers as center
      on center.plan_key = entry.plan_key
      and center.center_number = entry.center_number
      and center.completed_cycles + 1 = entry.cycle_number
    where entry.plan_key = p_plan_key
      and entry.user_id = member_id
  ) then
    raise exception 'This account already has an active position or beneficiary in this plan';
  end if;

  select request.id into request_id
  from public.plan_activity_events as request
  where request.user_id = member_id
    and request.plan_key = p_plan_key
    and request.event_type = 'entry_requested'
    and request.entry_status = 'pending'
  order by request.created_at desc, request.id desc
  limit 1
  for update;

  insert into public.plan_activity_events (
    user_id,
    plan_key,
    event_type,
    attachment_path,
    attachment_name,
    attachment_mime
  ) values (
    member_id,
    p_plan_key,
    'attachment_submitted',
    p_attachment_path,
    p_attachment_name,
    p_attachment_mime
  );

  if request_id is null then
    insert into public.plan_activity_events (
      user_id,
      plan_key,
      event_type,
      entry_status,
      usdt_address,
      payment_token,
      payment_network,
      payment_wallet_address
    ) values (
      member_id,
      p_plan_key,
      'entry_requested',
      'pending',
      btrim(p_usdt_address),
      v_token,
      v_network,
      v_platform_wallet
    )
    returning id into request_id;
  else
    -- The latest proof decides the token and network, so the reviewer checks the right chain.
    update public.plan_activity_events
    set usdt_address = btrim(p_usdt_address),
        payment_token = v_token,
        payment_network = v_network,
        payment_wallet_address = v_platform_wallet
    where id = request_id;
  end if;

  return request_id;
end;
$$;

revoke all on function public.submit_plan_entry_proof(text, text, text, text, text, text, text) from public, anon;
grant execute on function public.submit_plan_entry_proof(text, text, text, text, text, text, text) to authenticated;

-- Older pages that still send five arguments keep meaning "USDT on BEP20".
create or replace function public.submit_plan_entry_proof(
  p_plan_key text,
  p_attachment_path text,
  p_attachment_name text,
  p_attachment_mime text,
  p_usdt_address text
)
returns uuid
language sql
security definer
set search_path = ''
as $$
  select public.submit_plan_entry_proof(
    p_plan_key, p_attachment_path, p_attachment_name, p_attachment_mime, p_usdt_address, 'USDT', 'BEP20'
  );
$$;

revoke all on function public.submit_plan_entry_proof(text, text, text, text, text) from public, anon;
grant execute on function public.submit_plan_entry_proof(text, text, text, text, text) to authenticated;

-- A request that carries a token/network must also carry the platform wallet that was shown.
create or replace function public.require_usdt_address_before_entry_confirmation()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if new.event_type = 'entry_requested'
     and new.entry_status = 'confirmed'
     and old.entry_status is distinct from new.entry_status then
    if new.usdt_address is null then
      raise exception 'A USDT wallet address is required before accepting this request';
    end if;
    if (new.payment_token is not null or new.payment_network is not null)
       and (not public.crypto_pair_is_supported(new.payment_token, new.payment_network)
            or new.payment_wallet_address is null) then
      raise exception 'The payment token, network and wallet must be recorded before accepting this request';
    end if;
  end if;

  return new;
end;
$$;

revoke all on function public.require_usdt_address_before_entry_confirmation() from public, anon, authenticated;

-- ---------------------------------------------------------------------------------------------
-- Admin review queue: show the chain and the expected amount
-- ---------------------------------------------------------------------------------------------
drop function if exists public.admin_plan_entry_requests();

create function public.admin_plan_entry_requests()
returns table (
  activity_id uuid,
  user_id uuid,
  plan_key text,
  requested_at timestamptz,
  first_name text,
  last_name text,
  username text,
  email text,
  whatsapp_country_code text,
  whatsapp_number text,
  usdt_address text,
  attachment_path text,
  attachment_name text,
  attachment_mime text,
  payment_token text,
  payment_network text,
  payment_wallet_address text,
  expected_amount numeric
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
    request.id,
    request.user_id,
    request.plan_key::text,
    request.created_at,
    profile.first_name::text,
    profile.last_name::text,
    profile.username::text,
    coalesce(auth_user.email::text, '')::text,
    contact.whatsapp_country_code::text,
    contact.whatsapp_number::text,
    request.usdt_address::text,
    proof.attachment_path::text,
    proof.attachment_name::text,
    proof.attachment_mime::text,
    coalesce(request.payment_token, 'USDT')::text,
    coalesce(request.payment_network, 'BEP20')::text,
    request.payment_wallet_address::text,
    board.entry_amount::numeric
  from public.plan_activity_events as request
  join auth.users as auth_user on auth_user.id = request.user_id
  left join public.profiles as profile on profile.id = request.user_id
  left join public.profile_contacts as contact on contact.user_id = request.user_id
  left join public.plan_boards as board on board.plan_key = request.plan_key
  left join lateral (
    select
      submitted_file.attachment_path,
      submitted_file.attachment_name,
      submitted_file.attachment_mime
    from public.plan_activity_events as submitted_file
    where submitted_file.user_id = request.user_id
      and submitted_file.plan_key = request.plan_key
      and submitted_file.event_type = 'attachment_submitted'
    order by submitted_file.created_at desc, submitted_file.id desc
    limit 1
  ) as proof on true
  where request.event_type = 'entry_requested'
    and request.entry_status = 'pending'
  order by request.created_at asc;
end;
$$;

revoke all on function public.admin_plan_entry_requests() from public, anon;
grant execute on function public.admin_plan_entry_requests() to authenticated;

-- ---------------------------------------------------------------------------------------------
-- "How you receive gifts" preference: token + network
-- ---------------------------------------------------------------------------------------------
alter table public.member_payment_methods add column if not exists network text;

alter table public.member_payment_methods drop constraint if exists member_payment_methods_network_check;
alter table public.member_payment_methods
  add constraint member_payment_methods_network_check check (
    (method_type = 'crypto' and (network is null or public.crypto_pair_is_supported(currency, network)))
    or (method_type <> 'crypto' and network is null)
  );

-- Existing crypto preferences were all USDT on BEP20.
update public.member_payment_methods
set network = 'BEP20'
where method_type = 'crypto' and network is null and currency = 'USDT';

drop index if exists public.member_payment_methods_one_type_idx;
create unique index member_payment_methods_one_type_idx
  on public.member_payment_methods (user_id, method_type, coalesce(currency, ''), coalesce(network, ''))
  where status <> 'disabled';

drop function if exists public.add_member_payment_method_preference(text, text);

create or replace function public.add_member_payment_method_preference(
  p_method_type text,
  p_currency text default null,
  p_network text default null
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  caller_id uuid := auth.uid();
  member_country text;
  selected_currency text := upper(nullif(trim(p_currency), ''));
  selected_network text := upper(nullif(trim(p_network), ''));
  new_method_id uuid;
  label text;
begin
  if caller_id is null then
    raise exception 'Sign in is required';
  end if;

  select country into member_country
    from public.profiles
    where id = caller_id;
  if member_country is null then
    raise exception 'Member profile was not found';
  end if;

  if p_method_type not in ('crypto', 'zelle', 'cash_app', 'moncash', 'natcash', 'pix') then
    raise exception 'Unsupported payment method';
  end if;
  if p_method_type = 'crypto' then
    selected_network := coalesce(selected_network, 'BEP20');
    if not public.crypto_pair_is_supported(selected_currency, selected_network) then
      raise exception 'Choose one of the supported token and network combinations';
    end if;
  else
    if selected_currency is not null then
      raise exception 'Currency can only be set for crypto';
    end if;
    selected_network := null;
  end if;
  if p_method_type = 'pix' and member_country <> 'Brazil' then
    raise exception 'Pix is available only for members in Brazil';
  end if;

  select id into new_method_id
    from public.member_payment_methods
    where user_id = caller_id
      and method_type = p_method_type
      and coalesce(currency, '') = coalesce(selected_currency, '')
      and coalesce(network, '') = coalesce(selected_network, '')
      and status <> 'disabled';
  if new_method_id is not null then
    return new_method_id;
  end if;

  label := case p_method_type
    when 'crypto' then 'Crypto · ' || selected_currency || ' · ' || selected_network
    when 'cash_app' then 'Cash App'
    when 'pix' then 'Pix'
    else initcap(p_method_type)
  end;

  insert into public.member_payment_methods (
    user_id, method_type, currency, network, display_label, is_default
  )
  values (
    caller_id,
    p_method_type,
    selected_currency,
    selected_network,
    label,
    not exists (
      select 1
      from public.member_payment_methods
      where user_id = caller_id and status <> 'disabled'
    )
  )
  returning id into new_method_id;

  if new_method_id is null then
    raise exception 'Could not save payment method preference';
  end if;
  return new_method_id;
end;
$$;

revoke all on function public.add_member_payment_method_preference(text, text, text) from public, anon;
grant execute on function public.add_member_payment_method_preference(text, text, text) to authenticated;

create or replace function public.handle_signup_payment_preferences()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  preference jsonb;
  selected_method text;
  selected_currency text;
  selected_network text;
  member_country text;
begin
  select country into member_country
    from public.profiles
    where id = new.id;

  for preference in
    select value
    from jsonb_array_elements(
      coalesce(new.raw_user_meta_data -> 'payment_preferences', '[]'::jsonb)
    )
  loop
    selected_method := preference ->> 'method_type';
    selected_currency := upper(nullif(trim(preference ->> 'currency'), ''));
    selected_network := upper(nullif(trim(preference ->> 'network'), ''));

    if selected_method not in ('crypto', 'zelle', 'cash_app', 'moncash', 'natcash', 'pix') then
      raise exception 'Unsupported signup payment method';
    end if;
    if selected_method = 'crypto' then
      selected_network := coalesce(selected_network, 'BEP20');
      if not public.crypto_pair_is_supported(selected_currency, selected_network) then
        raise exception 'Choose one of the supported token and network combinations';
      end if;
    else
      if selected_currency is not null then
        raise exception 'Currency can only be set for crypto';
      end if;
      selected_network := null;
    end if;
    if selected_method = 'pix' and member_country <> 'Brazil' then
      raise exception 'Pix is available only for members in Brazil';
    end if;

    insert into public.member_payment_methods (
      user_id, method_type, currency, network, display_label, is_default
    )
    values (
      new.id,
      selected_method,
      selected_currency,
      selected_network,
      case selected_method
        when 'crypto' then 'Crypto · ' || selected_currency || ' · ' || selected_network
        when 'cash_app' then 'Cash App'
        when 'pix' then 'Pix'
        else initcap(selected_method)
      end,
      not exists (
        select 1
        from public.member_payment_methods
        where user_id = new.id and status <> 'disabled'
      )
    )
    on conflict do nothing;
  end loop;

  return new;
end;
$$;

revoke all on function public.handle_signup_payment_preferences() from public, anon, authenticated;
