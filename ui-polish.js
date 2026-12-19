// TrustGift UI polish (progressive enhancement). Everything here is optional: if a CDN is blocked or
// offline, the site keeps working with its text/emoji glyphs and without confetti.
(() => {
  const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

  // Pinned, integrity-checked third-party scripts, loaded lazily.
  const LIBS = {
    lucide: {
      src: "https://cdn.jsdelivr.net/npm/lucide@0.469.0/dist/umd/lucide.min.js",
      integrity: "sha384-hJnF5AwidE18GSWTAGHv3ByzzvfNZ1Tcx5y1UUV3WkauuMCEzBJBMSwSt/PUPXnM"
    },
    confetti: {
      src: "https://cdn.jsdelivr.net/npm/canvas-confetti@1.9.3/dist/confetti.browser.min.js",
      integrity: "sha384-sPwMflxqfAN+Q5mvlkLmHiX3PORGbZSXHiSGPTXT9VHCD/AB+b+r+vJWsqprv+7k"
    }
  };
  const loading = {};
  function loadLib(name) {
    if (loading[name]) return loading[name];
    loading[name] = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = LIBS[name].src;
      script.integrity = LIBS[name].integrity;
      script.crossOrigin = "anonymous";
      script.async = true;
      script.onload = resolve;
      script.onerror = reject;
      document.head.append(script);
    });
    return loading[name];
  }

  // Replace the text/emoji glyph of known buttons with a crisp Lucide icon (keeps badges and labels).
  const ICONS = [
    ["#bell-toggle", "bell"],
    ["#sign-out", "log-out"],
    [".menu-toggle", "menu"],
    ["#admin-menu-toggle", "menu"],
    [".back-to-top", "arrow-up"],
    [".show-password", "eye"]
  ];
  function applyIcons() {
    if (!window.lucide) return;
    ICONS.forEach(([selector, name]) => {
      document.querySelectorAll(selector).forEach(button => {
        if (button.querySelector("[data-lucide], svg.lucide")) return;
        [...button.childNodes].filter(node => node.nodeType === Node.TEXT_NODE && node.textContent.trim()).forEach(node => node.remove());
        const icon = document.createElement("i");
        icon.setAttribute("data-lucide", name);
        icon.setAttribute("aria-hidden", "true");
        button.prepend(icon);
      });
    });
    window.lucide.createIcons();
  }

  function start() {
    loadLib("lucide").then(applyIcons).catch(() => { /* keep the text glyphs */ });
  }
  if (document.readyState === "complete") start();
  else addEventListener("load", () => (window.requestIdleCallback ?? setTimeout)(start));

  // Light confetti, only for a positive confirmation (entry approved); never blocks the UI.
  document.addEventListener("trustgift:entry-approved", () => {
    if (reduceMotion()) return;
    loadLib("confetti").then(() => {
      window.confetti?.({ particleCount: 70, spread: 70, origin: { y: .25 }, disableForReducedMotion: true, scalar: .9 });
    }).catch(() => {});
  });

  // One-shot highlight helper other scripts can use: ui.pulse(element)
  window.TRUSTGIFT_UI = {
    pulse(element) {
      if (!element || reduceMotion()) return;
      element.classList.remove("fx-pulse");
      void element.offsetWidth;
      element.classList.add("fx-pulse");
      setTimeout(() => element.classList.remove("fx-pulse"), 3500);
    }
  };

  // Bell: stop ringing once opened.
  document.addEventListener("click", event => {
    if (event.target.closest("#bell-toggle")) document.querySelector("#bell-toggle")?.classList.remove("fx-ring");
  });
})();
