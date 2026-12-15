-- TRUSTGIFT: pre-configure USDT on ERC20 (Ethereum) with its initial receiving address.
--
-- (USDT, ERC20) is its own row in crypto_payment_wallets, separate from USDT POLYGON and USDT BEP20,
-- even though the address is the same EVM address. get_crypto_payment_wallets() (members) and
-- admin_list_crypto_wallets() (Admin wallet manager) read this table, so no other change is needed.
-- An address an administrator already saved (updated_by is set) is never overwritten, and neither
-- is an address that is already present. Requires 20261215200000. Safe to run again.

insert into public.crypto_payment_wallets (token_symbol, network_code, chain_name, wallet_address, is_active)
values ('USDT', 'ERC20', 'Ethereum', '0xeb19059D61092F21F87f3034a32dbE3E5f1Af961', true)
on conflict (token_symbol, network_code) do update
set wallet_address = excluded.wallet_address,
    is_active = true
where public.crypto_payment_wallets.wallet_address is null
  and public.crypto_payment_wallets.updated_by is null;
