window.TRUSTGIFT_SUPABASE_CONFIG = {
  url: "https://brtjkonjrxtupgkshgij.supabase.co",
  publishableKey: "sb_publishable_oKoaSDYaa5dj7iqrJhl5LQ_2djM6Jef",
  siteUrl: "https://trustgift.shop/"
};

// Shared by index.html and admin.html: loads supabase-js and creates the page's only client.
(() => {
  // Single-file builds, used when esm.sh fails or does not answer.
  const backupScripts = [
    "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/dist/umd/supabase.js",
    "https://unpkg.com/@supabase/supabase-js@2/dist/umd/supabase.js"
  ];
  let client = null;
  let libraryPromise = null;

  function loadScript(src) {
    return new Promise((resolve, reject) => {
      const script = document.createElement("script");
      const fail = () => {
        script.remove();
        reject(new Error(`Could not load ${src}`));
      };
      script.src = src;
      script.async = true;
      script.onload = () => (window.supabase?.createClient ? resolve(window.supabase) : fail());
      script.onerror = fail;
      document.head.append(script);
    });
  }

  // The next source starts when one fails, or after `patienceMs` without an answer. A slow download is
  // never cancelled and the first library to arrive wins. If all fail, the next call starts over.
  function loadLibrary(patienceMs) {
    if (window.supabase?.createClient) return Promise.resolve(window.supabase);
    libraryPromise ??= new Promise((resolve, reject) => {
      const sources = [
        () => import("https://esm.sh/@supabase/supabase-js@2"),
        ...backupScripts.map(src => () => loadScript(src))
      ];
      let started = 0;
      let failed = 0;
      let settled = false;
      let timer;
      const startNext = () => {
        clearTimeout(timer);
        if (settled || started >= sources.length) return;
        const source = sources[started++];
        if (started < sources.length) timer = setTimeout(startNext, patienceMs);
        source().then(library => {
          settled = true;
          clearTimeout(timer);
          resolve(library);
        }, error => {
          console.warn("Could not load supabase-js from one source.", error);
          failed += 1;
          if (failed < sources.length) {
            startNext();
            return;
          }
          libraryPromise = null;
          reject(error);
        });
      };
      startNext();
    });
    return libraryPromise;
  }

  // Resolves to the client, or to null when no source delivered the library in time (3 x timeoutMs).
  // `auth` is only read by the call that creates the client.
  window.ensureSupabaseClient = async function ensureSupabaseClient(timeoutMs = 8000, auth = {}) {
    if (client) return client;
    const config = window.TRUSTGIFT_SUPABASE_CONFIG;
    if (!config?.url || !config?.publishableKey) return null;
    let timer;
    try {
      const library = await Promise.race([
        loadLibrary(timeoutMs),
        new Promise(resolve => { timer = setTimeout(resolve, timeoutMs * 3, null); })
      ]);
      if (!library) return null;
      client ??= library.createClient(config.url, config.publishableKey, {
        auth: { autoRefreshToken: true, persistSession: true, ...auth }
      });
      return client;
    } catch (error) {
      console.error("Could not load supabase-js.", error);
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
})();
