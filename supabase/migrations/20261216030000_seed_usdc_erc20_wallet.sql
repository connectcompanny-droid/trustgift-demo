-- TRUSTGIFT: pre-configure USDC on ERC20 (Ethereum) with its initial receiving address.
--
-- (USDC, ERC20) is its own row in crypto_payment_wallets, separate from USDT ERC20 and USDC POLYGON.
-- The table's checks keep it bound to token USDC / network ERC20 and require 0x + 40 hex characters
-- (crypto_wallet_address_format, crypto_wallet_supported_pair). Members read it through
-- get_crypto_payment_wallets() and the Admin wallet manager through admin_list_crypto_wallets(), so no
-- other change is needed. An address an administrator already saved (updated_by is set) or any address
-- already present is never overwritten. admin_reset_system_to_zero does not touch this table, so the
-- address survives a reset. Requires 20261215200000. Safe to run again.

insert into public.crypto_payment_wallets (token_symbol, network_code, chain_name, wallet_address, is_active)
values ('USDC', 'ERC20', 'Ethereum', '0xeb19059d61092f21f87f3034a32dbe3e5f1af961', true)
on conflict (token_symbol, network_code) do update
set wallet_address = excluded.wallet_address,
    is_active = true
where public.crypto_payment_wallets.wallet_address is null
  and public.crypto_payment_wallets.updated_by is null;
