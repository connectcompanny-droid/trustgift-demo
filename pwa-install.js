// Invites visitors to install the site as an app on their home screen.
(() => {
  const t = (v) => window.TRUSTGIFT_I18N?.translate(v) ?? v;
  const DISMISS_KEY = "trustgift-install-dismissed";
  const DISMISS_DAYS = 7;

  if ("serviceWorker" in navigator && location.protocol !== "file:") {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }

  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
  if (standalone) return;
  const dismissedAt = Number(localStorage.getItem(DISMISS_KEY) || 0);
  if (Date.now() - dismissedAt < DISMISS_DAYS * 864e5) return;

  const isIos = /iphone|ipad|ipod/i.test(navigator.userAgent)
    || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  let deferredPrompt = null;

  function showBanner(withButton, message) {
    if (document.querySelector("#install-banner")) return;
    const banner = document.createElement("div");
    banner.id = "install-banner";
    banner.setAttribute("role", "dialog");
    const text = document.createElement("p");
    text.innerHTML = `<strong></strong><span></span>`;
    text.querySelector("strong").textContent = t("Install the TrustGift app");
    text.querySelector("span").textContent = withButton
      ? t("Add it to your home screen for faster, direct access.")
      : t(message || "On iPhone/iPad: tap the Share button, then “Add to Home Screen”.");
    banner.append(text);
    if (withButton) {
      const install = document.createElement("button");
      install.type = "button";
      install.className = "button install-yes";
      install.textContent = t("Install");
      install.addEventListener("click", async () => {
        banner.remove();
        deferredPrompt.prompt();
        await deferredPrompt.userChoice.catch(() => {});
        deferredPrompt = null;
      });
      banner.append(install);
    }
    const close = document.createElement("button");
    close.type = "button";
    close.className = "install-close";
    close.setAttribute("aria-label", t("Close"));
    close.textContent = "×";
    close.addEventListener("click", () => {
      localStorage.setItem(DISMISS_KEY, String(Date.now()));
      banner.remove();
    });
    banner.append(close);
    document.body.append(banner);
  }

  window.addEventListener("beforeinstallprompt", event => {
    event.preventDefault();
    deferredPrompt = event;
    setTimeout(() => showBanner(true), 3000);
  });
  window.addEventListener("appinstalled", () => document.querySelector("#install-banner")?.remove());

  if (isIos) setTimeout(() => showBanner(false), 3000);

  // Android fallback: when the browser does not offer the install prompt (in-app browsers such as
  // WhatsApp/Instagram/Facebook, Chrome that already declined it, other browsers), explain how to install.
  const isAndroid = /android/i.test(navigator.userAgent);
  const inAppBrowser = /FBAN|FBAV|Instagram|WhatsApp|Line\/|Snapchat|; wv\)/i.test(navigator.userAgent);
  if (isAndroid) {
    setTimeout(() => {
      if (deferredPrompt) return;
      showBanner(false, inAppBrowser
        ? "Open this site in Chrome (⋮ menu → Open in browser), then choose “Install app”."
        : "Tap the ⋮ menu of your browser, then “Install app” or “Add to Home screen”.");
    }, 4000);
  }
})();
