// The seven supported crypto payment options (token + network), shared by the member pages and the
// admin console. The database enforces the same list (crypto_pair_is_supported in
// 20261215200000_multi_token_crypto_wallets.sql); this file only drives the screens.
(function () {
  const NETWORKS = {
    BEP20: { label: "BNB Smart Chain (BEP-20)", chain: "BNB Smart Chain", family: "evm" },
    TRC20: { label: "TRON (TRC-20)", chain: "TRON", family: "tron" },
    POLYGON: { label: "Polygon", chain: "Polygon", family: "evm" },
    ERC20: { label: "Ethereum (ERC-20)", chain: "Ethereum", family: "evm" }
  };

  // Display order: USDT first (BEP20 stays the default), then USDC.
  const OPTIONS = [
    { token: "USDT", network: "BEP20" },
    { token: "USDT", network: "TRC20" },
    { token: "USDT", network: "POLYGON" },
    { token: "USDT", network: "ERC20" },
    { token: "USDC", network: "ERC20" },
    { token: "USDC", network: "POLYGON" },
    { token: "USDC", network: "TRC20" }
  ].map(option => ({ ...option, key: `${option.token}:${option.network}` }));

  const DEFAULT_KEY = "USDT:BEP20";

  const ADDRESS_PATTERNS = {
    evm: /^0x[A-Fa-f0-9]{40}$/,
    tron: /^T[1-9A-HJ-NP-Za-km-z]{33}$/
  };

  function parseKey(key) {
    const [token, network] = String(key ?? "").split(":");
    return OPTIONS.find(option => option.token === token && option.network === network) ?? null;
  }

  window.TRUSTGIFT_CRYPTO = Object.freeze({
    OPTIONS,
    DEFAULT_KEY,
    parseKey,
    optionsForToken: token => OPTIONS.filter(option => option.token === token),
    networkLabel: network => NETWORKS[network]?.label ?? network,
    chainName: network => NETWORKS[network]?.chain ?? network,
    family: network => NETWORKS[network]?.family ?? "evm",
    optionLabel: option => `${option.token} · ${NETWORKS[option.network].label}`,
    isValidAddress: (network, address) => {
      const family = NETWORKS[network]?.family;
      return Boolean(family) && ADDRESS_PATTERNS[family].test(String(address ?? ""));
    },
    addressLength: network => (NETWORKS[network]?.family === "tron" ? 34 : 42)
  });
})();
