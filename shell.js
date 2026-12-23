// Shared shell for the member pages that live outside index.html (progress.html, team.html):
// header + navigation (desktop and mobile drawer), language switcher, session guard, sign-out,
// notification bell with unread badge. index.html keeps its own copy of the same header, driven by app.js.
// Exposes window.TRUSTGIFT_SHELL = { ready, toast, markRead, refreshNotifications, onNotifications }.
(() => {
  const t = (value, parameters) => window.TRUSTGIFT_I18N?.translate(value, parameters) ?? value;
  const notify = window.TRUSTGIFT_NOTIFY;
  const page = document.body.dataset.page || "";

  const MENU = [
    ["dashboard", "index.html#dashboard", "▦ Dashboard"],
    ["progress", "progress.html", "◔ Board Progress"],
    ["team", "team.html", "☷ My Team"],
    ["gifts", "index.html#gifts", "♙ Gifts"],
    ["referrals", "index.html#referrals", "♧ Referrals"],
    ["leaderboard", "index.html#leaderboard", "♧ Leaderboard"],
    ["support", "index.html#support", "◎ Support"],
    ["profile", "index.html#profile", "♙ Profile"]
  ];

  function el(tag, props = {}, children = []) {
    const node = document.createElement(tag);
    Object.entries(props).forEach(([key, value]) => {
      if (key === "text") node.textContent = value;
      else if (key === "class") node.className = value;
      else node.setAttribute(key, value);
    });
    node.append(...children);
    return node;
  }

  function buildHeader() {
    const header = document.querySelector("#app-header");
    header.className = "site-header";
    const brand = el("a", { class: "brand", href: "index.html#dashboard", "aria-label": "TrustGift home" }, [
      el("img", { class: "brand-mark", src: "logo.png?v=2", alt: "", width: "36", height: "36" }),
      el("span", { text: "TrustGift" })
    ]);
    const menu = el("div", { class: "nav-menu nav-menu-member", role: "group", "aria-label": "Member menu" });
    MENU.forEach(([key, href, label]) => {
      const link = el("a", { href, text: label });
      if (key === page) {
        link.classList.add("active", "is-active");
        link.setAttribute("aria-current", "page");
      }
      menu.append(link);
    });
    const nav = el("nav", { class: "main-nav", "aria-label": "Main navigation" }, [menu]);

    const languages = el("div", { class: "language-switch", "aria-label": "Choose language" },
      [el("span", { "aria-hidden": "true", text: "◎" })]);
    [["FR", "FR"], ["EN", "EN"], ["ES", "ES"], ["PT-BR", "PT"]].forEach(([code, label]) => {
      languages.append(el("button", { type: "button", class: "language", "data-lang": code, text: label }));
    });

    const account = el("div", { class: "member-account dashboard-only" }, [
      el("strong", { id: "shell-username", "data-i18n-ignore": "", text: "@" }),
      el("small", { id: "shell-code", text: "" })
    ]);
    const bellButton = el("button", {
      class: "icon-button", id: "bell-toggle", type: "button", "aria-label": "Notifications",
      "aria-expanded": "false", "aria-haspopup": "true"
    }, [document.createTextNode("\u{1F514}"), el("span", { class: "bell-badge", id: "bell-badge", hidden: "" , text: "0" })]);
    const panel = el("div", { class: "bell-panel", id: "bell-panel", role: "region", "aria-label": "Notifications", hidden: "" }, [
      el("div", { class: "bell-panel-head" }, [
        el("strong", { text: "Notifications" }),
        el("button", { type: "button", class: "bell-mark-all", id: "bell-mark-all", text: "Mark all as read" })
      ]),
      el("ul", { class: "bell-list", id: "bell-list" })
    ]);
    const bell = el("div", { class: "notification-bell dashboard-only", id: "notification-bell" }, [bellButton, panel]);
    const signOut = el("button", { class: "icon-button dashboard-only", id: "sign-out", type: "button", "aria-label": "Sign out", text: "↪" });
    const toggle = el("button", { class: "menu-toggle", type: "button", "aria-label": "Toggle navigation", "aria-expanded": "false", text: "☰" });
    header.replaceChildren(brand, nav, el("div", { class: "header-actions" }, [languages, account, bell, signOut, toggle]));

    toggle.addEventListener("click", () => {
      nav.classList.toggle("open");
      toggle.setAttribute("aria-expanded", String(nav.classList.contains("open")));
    });
    header.querySelectorAll(".language").forEach(button => button.addEventListener("click", () => {
      window.TRUSTGIFT_I18N?.setLanguage(button.dataset.lang);
    }));
    window.TRUSTGIFT_I18N?.setLanguage(window.TRUSTGIFT_I18N.getLanguage(), false);
  }

  let toastTimer;
  function toast(message) {
    const node = document.querySelector(".toast");
    if (!node) return;
    node.textContent = message;
    node.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => node.classList.remove("show"), 2600);
  }

  // ---- notification bell ----------------------------------------------------------------------
  let client = null;
  let userId = null;
  let items = [];
  let known = null;
  const listeners = new Set();

  function onNotifications(callback) {
    listeners.add(callback);
    callback(items);
  }

  function renderBell() {
    const unread = items.filter(item => !item.is_read).length;
    const badge = document.querySelector("#bell-badge");
    badge.hidden = unread === 0;
    badge.textContent = unread > 9 ? "9+" : String(unread);
    const list = document.querySelector("#bell-list");
    list.replaceChildren();
    if (!items.length) {
      list.append(el("li", { class: "bell-empty", text: t("No notifications yet.") }));
      return;
    }
    items.forEach(item => {
      const copy = notify.copy(item);
      const row = el("li", { class: `bell-item${item.is_read ? "" : " unread"}`, "data-bell-id": item.id });
      const content = el("div", { class: "bell-item-content" }, [
        el("strong", { text: copy.title }),
        el("p", { text: copy.body }),
        el("small", { text: new Intl.DateTimeFormat(window.TRUSTGIFT_I18N?.getLocale() ?? "en-US", { dateStyle: "short", timeStyle: "short" }).format(new Date(item.created_at)) })
      ]);
      if (!item.is_read) content.append(el("button", { type: "button", class: "bell-read", text: t("Mark as read") }));
      row.append(el("span", { class: "bell-type-icon", "aria-hidden": "true", text: notify.ICONS[item.type] ?? "🔔" }), content);
      list.append(row);
    });
  }

  async function refreshNotifications() {
    if (!client) return;
    try {
      const { data, error } = await client.rpc("get_my_notifications");
      if (error) throw error;
      items = data ?? [];
      if (known) {
        items.filter(item => !item.is_read && !known.has(item.id))
          .forEach(item => toast(`${notify.ICONS[item.type] ?? "🔔"} ${notify.copy(item).title}`));
      }
      known = new Set(items.map(item => item.id));
    } catch (error) {
      console.error("Could not load the notification bell.", error);
      items = [];
    }
    renderBell();
    listeners.forEach(callback => callback(items));
  }

  async function markRead(id) {
    const item = items.find(entry => entry.id === id);
    if (item) item.is_read = true;
    renderBell();
    listeners.forEach(callback => callback(items));
    const { error } = await client.rpc("mark_my_notification_read", { p_notification_id: id });
    if (error) console.error("Could not mark the notification as read.", error);
  }

  function wireBell() {
    const toggle = document.querySelector("#bell-toggle");
    const panel = document.querySelector("#bell-panel");
    toggle.addEventListener("click", () => {
      panel.hidden = !panel.hidden;
      toggle.setAttribute("aria-expanded", String(!panel.hidden));
    });
    document.addEventListener("click", event => {
      const inside = event.composedPath().some(node => node.id === "notification-bell");
      if (!panel.hidden && !inside) {
        panel.hidden = true;
        toggle.setAttribute("aria-expanded", "false");
      }
    });
    document.querySelector("#bell-list").addEventListener("click", event => {
      const row = event.target.closest("[data-bell-id]");
      if (row && client) markRead(row.dataset.bellId);
    });
    document.querySelector("#bell-mark-all").addEventListener("click", async () => {
      if (!client) return;
      items.forEach(item => { item.is_read = true; });
      renderBell();
      listeners.forEach(callback => callback(items));
      const { error } = await client.rpc("mark_all_my_notifications_read");
      if (error) console.error("Could not mark all notifications as read.", error);
    });
    document.addEventListener("trustgift-language-change", renderBell);
  }

  function startLive() {
    try {
      client.channel(`member-notifications-${userId}-${page}`)
        .on("postgres_changes", { event: "INSERT", schema: "public", table: "member_notifications", filter: `user_id=eq.${userId}` }, refreshNotifications)
        .subscribe();
    } catch (error) {
      console.warn("Realtime notifications unavailable; polling instead.", error);
    }
    setInterval(refreshNotifications, 60000);
  }

  // ---- bootstrap -----------------------------------------------------------------------------
  const ready = (async () => {
    buildHeader();
    wireBell();
    document.querySelector("#sign-out").addEventListener("click", async () => {
      if (!client) return;
      const { error } = await client.auth.signOut();
      if (error) toast(error.message);
    });
    document.body.classList.add("authenticated");
    client = await window.ensureSupabaseClient?.();
    if (!client) {
      toast(t("Could not connect. Check your connection and refresh."));
      return new Promise(() => {});
    }
    const { data: { session } } = await client.auth.getSession();
    if (!session?.user) {
      location.replace("index.html#signin");
      return new Promise(() => {});
    }
    userId = session.user.id;
    client.auth.onAuthStateChange(event => {
      if (event === "SIGNED_OUT") location.replace("index.html#signin");
    });
    const { data: profile } = await client.from("profiles")
      .select("username, referral_code").eq("id", userId).maybeSingle();
    if (profile) {
      document.querySelector("#shell-username").textContent = `@${profile.username}`;
      document.querySelector("#shell-code").textContent = profile.referral_code;
    }
    refreshNotifications();
    startLive();
    return { client, user: session.user, profile };
  })();

  window.TRUSTGIFT_SHELL = { ready, toast, markRead, refreshNotifications, onNotifications };
})();
