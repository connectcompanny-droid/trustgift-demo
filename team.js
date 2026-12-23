// team.html: My Team. Data comes from public.get_my_team_performance() (usernames, dates, status and
// board only: no e-mail, wallet or proof of anyone). Dynamic strings are assigned with textContent.
(() => {
  const shell = window.TRUSTGIFT_SHELL;
  const notify = window.TRUSTGIFT_NOTIFY;
  const t = (value, parameters) => window.TRUSTGIFT_I18N?.translate(value, parameters) ?? value;
  let client = null;
  let team = null;
  let referralLink = "";
  const formatDate = value => new Intl.DateTimeFormat(window.TRUSTGIFT_I18N?.getLocale() ?? "en-US", { dateStyle: "short", timeStyle: "short" }).format(new Date(value));

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function bar(done, size, label) {
    const track = make("div", "tracker-bar");
    track.setAttribute("role", "progressbar");
    track.setAttribute("aria-valuemin", "0");
    track.setAttribute("aria-valuemax", String(size));
    track.setAttribute("aria-valuenow", String(done));
    track.setAttribute("aria-label", label);
    const fill = make("span", "tracker-bar-fill");
    fill.style.setProperty("--p", "0");
    track.append(fill);
    requestAnimationFrame(() => requestAnimationFrame(() => fill.style.setProperty("--p", String(size ? done / size : 0))));
    return track;
  }

  function render() {
    const kpis = document.querySelector("#team-kpis");
    const batch = document.querySelector("#team-batch");
    const list = document.querySelector("#team-list");
    kpis.replaceChildren();
    batch.replaceChildren();
    list.replaceChildren();
    const kpiCard = kpis.closest(".surface-card");
    if (kpiCard) kpiCard.hidden = !team;
    if (!team) {
      list.append(make("li", "empty-copy", t("Could not load your team. Refresh the page.")));
      return;
    }
    [
      [t("Total referrals"), team.total_referrals],
      [t("Confirmed referrals"), team.confirmed_referrals],
      [t("Pending referrals"), team.pending_referrals]
    ].forEach(([label, value]) => {
      const tile = make("div", "team-kpi");
      tile.append(make("strong", "", String(Number(value ?? 0))), make("span", "", label));
      kpis.append(tile);
    });
    const size = Number(team.batch_size ?? 6);
    const done = Number(team.batch_progress ?? 0);
    batch.append(
      make("p", "team-batch-label", t("{done} / {size} confirmed — {left} left to unlock “Request my payment”", {
        done, size, left: Number(team.batch_remaining ?? size - done)
      })),
      bar(done, size, t("Next payout batch"))
    );

    const members = Array.isArray(team.members) ? team.members : [];
    if (!members.length) {
      list.append(make("li", "empty-copy", t("No referrals yet. Share your link to build your team.")));
      return;
    }
    const labels = { registered: t("Registered"), pending_proof: t("Pending proof"), confirmed: t("Confirmed") };
    members.forEach(member => {
      const key = labels[member.status] ? member.status : "registered";
      const row = make("li", "team-member");
      const who = make("strong", "", `@${member.username}`);
      who.dataset.i18nIgnore = "";
      row.append(who, make("small", "", formatDate(member.joined_at)), make("span", `tracker-badge team-status-${key}`, labels[key]));
      if (member.plan_name) {
        const plan = make("span", "team-plan", member.plan_name);
        plan.dataset.i18nIgnore = "";
        row.append(plan);
      }
      list.append(row);
    });
  }

  function renderAlerts(items) {
    const feed = document.querySelector("#team-alerts");
    feed.replaceChildren();
    const rows = items.filter(item => item.type === "referral_registered" || item.type === "referral_payment_confirmed").slice(0, 12);
    if (!rows.length) {
      feed.append(make("li", "empty-copy", t("No referral alerts yet.")));
      return;
    }
    rows.forEach(item => {
      const copy = notify.copy(item);
      const row = make("li", `feed-item${item.is_read ? "" : " unread"}`);
      row.append(make("span", "bell-type-icon", notify.ICONS[item.type] ?? "🔔"));
      const content = make("div", "bell-item-content");
      content.append(make("strong", "", copy.title), make("p", "", copy.body), make("small", "", formatDate(item.created_at)));
      if (!item.is_read) {
        const button = make("button", "bell-read", t("Mark as read"));
        button.type = "button";
        button.addEventListener("click", () => shell.markRead(item.id));
        content.append(button);
      }
      row.append(content);
      feed.append(row);
    });
  }

  async function loadTeam() {
    try {
      const { data, error } = await client.rpc("get_my_team_performance");
      if (error) throw error;
      team = data;
    } catch (error) {
      console.error("Could not load the team.", error);
      team = null;
    }
    render();
  }

  document.querySelector("#team-copy-link").addEventListener("click", async event => {
    const button = event.currentTarget;
    if (!referralLink) {
      shell.toast(t("Sign in to get your personal referral link."));
      return;
    }
    try {
      await navigator.clipboard.writeText(referralLink);
      shell.toast(t("Referral link copied to clipboard."));
      button.classList.add("copied");
      setTimeout(() => button.classList.remove("copied"), 1800);
    } catch {
      shell.toast(referralLink);
    }
  });

  shell.ready.then(async context => {
    client = context.client;
    if (context.profile?.referral_code) {
      const site = new URL(window.TRUSTGIFT_SUPABASE_CONFIG?.siteUrl || location.origin);
      site.search = "";
      site.pathname = `${site.pathname.replace(/\/+$/, "")}/`;
      site.searchParams.set("ref", context.profile.referral_code);
      site.hash = "join";
      referralLink = site.toString();
      document.querySelector("#team-link").textContent = referralLink;
    }
    let lastSeen = new Set();
    let calls = 0;
    shell.onNotifications(items => {
      renderAlerts(items);
      const fresh = items.filter(item => !lastSeen.has(item.id)
        && (item.type === "referral_registered" || item.type === "referral_payment_confirmed"));
      calls += 1;
      const first = calls <= 2;
      lastSeen = new Set(items.map(item => item.id));
      if (!first && fresh.length) loadTeam();
    });
    document.addEventListener("trustgift-language-change", render);
    await loadTeam();
  });
})();
