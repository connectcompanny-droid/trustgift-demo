// progress.html: Board Progress Tracker. Reads the member's own state from get_boards_state()
// (completed cycles and centers are never returned to members by the database) plus the board_progress
// notifications for the milestone feed. Every dynamic string is assigned with textContent.
(() => {
  const shell = window.TRUSTGIFT_SHELL;
  const notify = window.TRUSTGIFT_NOTIFY;
  const t = (value, parameters) => window.TRUSTGIFT_I18N?.translate(value, parameters) ?? value;
  const POSITIONS = 10;
  const money = value => `$${Number(value).toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;
  let client = null;
  let boards = null;
  let loadFailed = false;

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function participation(board) {
    const centers = Array.isArray(board.centers) ? board.centers : [];
    const mine = centers.find(center => center.is_current_center === true);
    const queueNumber = board.member?.permanent_queue_number ?? null;
    const inQueue = queueNumber !== null && queueNumber !== undefined;
    const confirmed = board.my_entry_request?.status === "confirmed";
    if (!(mine || inQueue || board.my_position || confirmed)) return null;
    const assigned = Number(board.member?.assigned_center);
    const center = mine
      || (Number.isInteger(assigned) ? centers.find(item => Number(item.center_number) === assigned) : null)
      || centers.find(item => item.sequence_state === "filling")
      || centers.find(item => Number(item.entries_this_cycle) < POSITIONS)
      || centers[0];
    const filled = Math.max(0, Math.min(POSITIONS, Number(center?.entries_this_cycle ?? 0)));
    let state = "completed";
    if (mine) state = filled >= POSITIONS ? "ready" : "filling";
    else if (inQueue) state = "in_queue";
    return { filled, state, queueNumber: inQueue ? Number(queueNumber) : null };
  }

  function renderCards() {
    const list = document.querySelector("#progress-tracker-list");
    list.replaceChildren();
    const bars = [];
    const labels = { in_queue: t("In queue"), filling: t("Filling"), ready: t("Ready"), completed: t("Completed") };
    (boards ?? []).slice().sort((a, b) => Number(a.entry_amount) - Number(b.entry_amount)).forEach(board => {
      const info = participation(board);
      if (!info) return;
      const remaining = POSITIONS - info.filled;
      const card = make("article", `progress-tracker-card state-${info.state}`);
      const head = make("header");
      head.append(make("h3", "", `${board.plan_name ?? board.plan_key} · ${money(board.entry_amount)}`),
        make("span", `tracker-badge tracker-badge-${info.state}`, labels[info.state]));
      const counters = make("div", "tracker-counters");
      counters.append(make("strong", "tracker-filled", t("{filled} / {total} positions filled", { filled: info.filled, total: POSITIONS })));
      if (info.queueNumber !== null) counters.append(make("span", "tracker-queue", t("Queue position #{number}", { number: info.queueNumber })));
      const track = make("div", "tracker-bar");
      track.setAttribute("role", "progressbar");
      track.setAttribute("aria-valuemin", "0");
      track.setAttribute("aria-valuemax", String(POSITIONS));
      track.setAttribute("aria-valuenow", String(info.filled));
      track.setAttribute("aria-label", `${board.plan_name ?? board.plan_key}: ${info.filled} / ${POSITIONS}`);
      const fill = make("span", "tracker-bar-fill");
      fill.style.setProperty("--p", "0");
      track.append(fill);
      bars.push([fill, info.filled / POSITIONS]);
      const left = make("p", "tracker-left", remaining === 0
        ? t("Board complete — ready to receive")
        : remaining === 1
          ? t("1 person left to complete this board and receive")
          : t("{count} people left to complete this board and receive", { count: remaining }));
      card.append(head, counters, track, left);
      const amounts = make("dl", "tracker-money");
      if (Number.isFinite(Number(board.entry_amount)) && remaining > 0) {
        amounts.append(make("dt", "", t("Still to be contributed")), make("dd", "", money(remaining * Number(board.entry_amount))));
      }
      if (Number(board.center_reward) > 0) {
        amounts.append(make("dt", "", t("Payout when complete")), make("dd", "", money(board.center_reward)));
      }
      if (amounts.childElementCount) card.append(amounts);
      list.append(card);
    });
    if (!list.childElementCount) {
      const empty = make("section", "surface-card progress-empty");
      empty.append(make("p", "empty-copy", loadFailed
        ? t("Could not load your boards. Refresh the page.")
        : t("You have not joined a board yet. Pick the available board to start tracking your progress.")));
      if (!loadFailed) {
        const cta = make("a", "button", t("Go to the available board"));
        cta.href = "index.html#levels";
        empty.append(cta);
      }
      list.append(empty);
    }
    requestAnimationFrame(() => requestAnimationFrame(() => {
      bars.forEach(([fill, ratio]) => fill.style.setProperty("--p", String(ratio)));
    }));
  }

  function renderFeed(items) {
    const feed = document.querySelector("#milestone-feed");
    feed.replaceChildren();
    const rows = items.filter(item => item.type === "board_progress").slice(0, 12);
    if (!rows.length) {
      feed.append(make("li", "empty-copy", t("No milestones yet. They appear here as your board fills up.")));
      return;
    }
    rows.forEach(item => {
      const copy = notify.copy(item);
      const row = make("li", `feed-item${item.is_read ? "" : " unread"}`);
      row.append(make("span", "bell-type-icon", notify.ICONS.board_progress));
      const content = make("div", "bell-item-content");
      content.append(make("strong", "", copy.title), make("p", "", copy.body),
        make("small", "", new Intl.DateTimeFormat(window.TRUSTGIFT_I18N?.getLocale() ?? "en-US", { dateStyle: "short", timeStyle: "short" }).format(new Date(item.created_at))));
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

  async function loadBoards() {
    try {
      const { data, error } = await client.rpc("get_boards_state");
      if (error) throw error;
      boards = Array.isArray(data) ? data : [];
      loadFailed = false;
    } catch (error) {
      console.error("Could not load the boards.", error);
      boards = null;
      loadFailed = true;
    }
    renderCards();
  }

  shell.ready.then(async context => {
    client = context.client;
    shell.onNotifications(items => {
      renderFeed(items);
    });
    // A new board_progress / approval notification means the board moved: reload the live numbers.
    let lastSeen = new Set();
    let calls = 0;
    shell.onNotifications(items => {
      const fresh = items.filter(item => !lastSeen.has(item.id) && (item.type === "board_progress" || item.type === "entry_approved"));
      calls += 1;
      const first = calls <= 2;
      lastSeen = new Set(items.map(item => item.id));
      if (!first && fresh.length) loadBoards();
    });
    document.addEventListener("trustgift-language-change", () => { renderCards(); });
    await loadBoards();
  });
})();
