const t = (value, parameters) => window.TRUSTGIFT_I18N?.translate(value, parameters) ?? value;

const levels = [
  { key: "bronze", name: "Bronze", amount: 15, received: 150 },
  { key: "silver", name: "Prata", amount: 60, received: 600 },
  { key: "gold", name: "Ouro", amount: 240, received: 2400 },
  { key: "platinum", name: "Platinum", amount: 960, received: 9600 },
  { key: "palladium", name: "Palladium", amount: 3840, received: 38400 }
];
// Original USDT BEP20 address: only used as a fallback while the multi-network wallets cannot be read.
const planPaymentAddress = "0xeb19059D61092F21F87f3034a32dbE3E5f1Af961";
const CRYPTO = window.TRUSTGIFT_CRYPTO;
// "TOKEN:NETWORK" -> platform receiving address, as configured by an administrator.
let cryptoWallets = new Map([[CRYPTO.DEFAULT_KEY, planPaymentAddress]]);
const parallelCenterCount = 3;
const boardPositionCount = 10;

const grid = document.querySelector("#levels-grid");

function createEmptyParallelCenters() {
  return Array.from({ length: parallelCenterCount }, (_, index) => ({
    centerNumber: index + 1,
    centerUser: "",
    centerId: "",
    giftsReceivedCount: 0,
    isCurrentCenter: false,
    positions: Array.from({ length: boardPositionCount }, (_, positionIndex) => ({
      placeNumber: positionIndex + 1,
      username: "",
      isCurrentUser: false,
      status: "available"
    })),
    entriesThisCycle: 0,
    completedCycles: 0,
    centerPoints: 0,
    myContribution: 0,
    myCredits: 0,
    fifoQueue: []
  }));
}

function createEmptyTable() {
  return {
    isUnlocked: false,
    centerUser: "",
    centerId: "",
    giftsReceivedCount: 0,
    isCurrentCenter: false,
    entriesThisCycle: 0,
    cycleParticipants: [],
    centers: createEmptyParallelCenters(),
    activeCenterIndex: 0,
    fifoQueue: [],
    completedCycles: 0,
    centerPoints: 0,
    myEntryRequest: null,
    myPosition: null,
    fifoAll: [],
    fifoTotal: 0,
    completedCenters: [],
    completedTurns: [],
    member: null,
    history: []
  };
}

const boardState = {
  unlockedThrough: 0,
  activeBoardIndex: null,
  tables: levels.map(() => createEmptyTable())
};

const formatPoints = value => Number(value);

function formatNumber(value) {
  const numericValue = Number(value) || 0;
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: numericValue % 1 === 0 ? 0 : 2,
    maximumFractionDigits: 2
  }).format(numericValue);
}

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
}

function formatTimestamp(timestamp) {
  const locale = window.TRUSTGIFT_I18N?.getLocale() ?? "en-US";
  return new Intl.DateTimeFormat(locale, { dateStyle: "short", timeStyle: "short" }).format(timestamp);
}

function buildPublicAppUrl(searchParams = {}, hash = "") {
  const rawSiteUrl = window.TRUSTGIFT_SUPABASE_CONFIG?.siteUrl || window.location.href;
  const targetUrl = new URL(rawSiteUrl);
  targetUrl.search = "";
  targetUrl.hash = "";
  targetUrl.pathname = `${targetUrl.pathname.replace(/\/+$/, "")}/`;
  Object.entries(searchParams).forEach(([key, value]) => {
    if (value !== null && value !== undefined && String(value) !== "") {
      targetUrl.searchParams.set(key, String(value));
    }
  });
  if (hash) targetUrl.hash = hash.replace(/^#/, "");
  return targetUrl;
}

// Plan proof drafts live outside the DOM so re-renders (session refresh when returning
// from the Android camera, language change, board reload) never lose the selected photo.
const planProofDrafts = {};
const maxProofBytes = 8 * 1024 * 1024;
let planProofPickerActive = false;
let planProofRenderPending = false;
let planProofPickerTimer = null;

function getPlanProofDraft(index) {
  if (!planProofDrafts[index]) {
    planProofDrafts[index] = {
      blob: null, name: "", mime: "", size: 0, objectUrl: "", dataUrl: "",
      address: "", option: CRYPTO.DEFAULT_KEY, status: "", statusKind: "", hint: "", busy: false
    };
  }
  return planProofDrafts[index];
}

function releasePlanProofFile(draft) {
  if (draft.objectUrl) URL.revokeObjectURL(draft.objectUrl);
  draft.blob = null;
  draft.name = "";
  draft.mime = "";
  draft.size = 0;
  draft.objectUrl = "";
  draft.dataUrl = "";
}

function clearAllPlanProofDrafts() {
  Object.keys(planProofDrafts).forEach(key => {
    releasePlanProofFile(planProofDrafts[key]);
    delete planProofDrafts[key];
  });
}

function resetLocalBoardsState() {
  clearAllPlanProofDrafts();
  boardState.unlockedThrough = 0;
  boardState.activeBoardIndex = null;
  boardState.tables = levels.map(() => createEmptyTable());
  boardsLoadedForUserId = null;
}

function formatBeneficiaryUniqueId(rawId) {
  const cleaned = String(rawId ?? "").trim();
  return cleaned || t("Unassigned");
}

// Sequential waterfall: exactly one center per table is "filling" (1 -> 2 -> 3 -> 1 ...).
function getNextOpenCenterIndex(centers) {
  const fillingIndex = centers.findIndex(center => center.sequenceState === "filling");
  if (fillingIndex >= 0) return fillingIndex;
  const nextOpenIndex = centers.findIndex(center => center.entriesThisCycle < boardPositionCount);
  return nextOpenIndex < 0 ? 0 : nextOpenIndex;
}

function normalizeSequenceState(remoteCenter, centerNumber, activeCenterNumber) {
  const declared = remoteCenter.sequence_state;
  if (declared === "filling" || declared === "waiting_turn" || declared === "completed") return declared;
  if (Number(remoteCenter.entries_this_cycle) >= boardPositionCount) return "completed";
  return centerNumber === activeCenterNumber ? "filling" : "waiting_turn";
}

function buildParallelCentersFromRemote(remote) {
  const activeCenterNumber = Number(remote?.active_center_number) || (Array.isArray(remote?.centers)
    ? (remote.centers.find(c => Number(c.entries_this_cycle) < boardPositionCount)?.center_number ?? 1)
    : 1);
  if (!Array.isArray(remote?.centers) || remote.centers.length !== parallelCenterCount) {
    throw new Error(t("Parallel centers are unavailable. Apply the latest Supabase migration and refresh."));
  }

  return remote.centers.map((remoteCenter, centerIndex) => {
    const entries = remoteCenter.entries;
    const remotePositions = remoteCenter.positions;
    const fifoQueue = remoteCenter.fifo_queue;
    const entriesThisCycle = remoteCenter.entries_this_cycle;
    if (Number(remoteCenter.center_number) !== centerIndex + 1
        || !Array.isArray(entries)
        || (remotePositions !== undefined
          && (!Array.isArray(remotePositions) || remotePositions.length !== boardPositionCount))
        || !Array.isArray(fifoQueue)
        || typeof entriesThisCycle !== "number"
        || entriesThisCycle < 0
        || entriesThisCycle > boardPositionCount
        || entries.length !== entriesThisCycle
        || typeof remoteCenter.gifts_received_count !== "number"
        || typeof remoteCenter.completed_cycles !== "number"
        || typeof remoteCenter.center_points !== "number") {
      throw new Error(t("Parallel center data is incomplete or inconsistent."));
    }

    const validatedDonors = remoteCenter.validated_donors_count === undefined
      ? entriesThisCycle
      : Number(remoteCenter.validated_donors_count);
    if (!Number.isInteger(validatedDonors) || validatedDonors !== entriesThisCycle) {
      throw new Error(t("Parallel center data is incomplete or inconsistent."));
    }
    // The beneficiary is a separate seat: never one of the donor positions of the same center.
    const beneficiaryName = remoteCenter.beneficiary_username ?? remoteCenter.center_username ?? "";
    if (beneficiaryName && remotePositions?.some(position => position.username
        && position.username.replace(/^@/, "") === String(beneficiaryName).replace(/^@/, ""))) {
      throw new Error(t("Parallel center data is incomplete or inconsistent."));
    }

    const center = {
      centerNumber: centerIndex + 1,
      centerUser: remoteCenter.center_username ?? "",
      centerId: remoteCenter.beneficiary_unique_id || formatBeneficiaryUniqueId(remoteCenter.center_user_id),
      cycleNumber: Number(remoteCenter.cycle_number ?? (Number(remoteCenter.completed_cycles) + 1)),
      cycleStatus: remoteCenter.cycle_status === "awaiting_beneficiary" ? "awaiting_beneficiary" : "open",
      sequenceState: normalizeSequenceState(remoteCenter, centerIndex + 1, activeCenterNumber),
      validatedDonors,
      nextEligibleBeneficiary: remoteCenter.next_eligible_beneficiary ?? "",
      giftsReceivedCount: remoteCenter.gifts_received_count,
      isCurrentCenter: remoteCenter.is_current_center === true,
      positions: Array.from({ length: boardPositionCount }, (_, index) => ({
        placeNumber: index + 1,
        username: "",
        isCurrentUser: false,
        status: "available"
      })),
      entriesThisCycle,
      completedCycles: remoteCenter.completed_cycles,
      centerPoints: remoteCenter.center_points,
      fifoQueue: []
    };

    if (Array.isArray(remotePositions)) {
      let filledPositionCount = 0;
      remotePositions.forEach((position, positionIndex) => {
        const placeNumber = Number(position.place_number);
        const username = position.username || "";
        const correspondingEntry = entries[positionIndex];
        const isCurrentUser = position.is_current_user === true;
        const status = position.status || (username ? (isCurrentUser ? "validated" : "in_line") : "available");
        if (placeNumber !== positionIndex + 1
            || (username && placeNumber > entriesThisCycle)
            || (!username && placeNumber <= entriesThisCycle)
            || (username && (!correspondingEntry
              || Number(correspondingEntry.slot_number) !== placeNumber
              || correspondingEntry.username !== username))
            || !["available", "in_line", "validated", "completed"].includes(status)) {
          throw new Error(t("Parallel center positions are not in FIFO order."));
        }
        if (username) filledPositionCount += 1;
        center.positions[positionIndex] = {
          placeNumber,
          username,
          isCurrentUser,
          status
        };
      });
      if (filledPositionCount !== entriesThisCycle) {
        throw new Error(t("Parallel center data is incomplete or inconsistent."));
      }
    } else {
      entries.forEach((entry, entryIndex) => {
        const slotNumber = Number(entry.slot_number);
        if (slotNumber !== entryIndex + 1 || !entry.username) {
          throw new Error(t("Parallel center positions are not in FIFO order."));
        }
        const isCurrentUser = entry.is_current_user === true;
        const status = entry.status || (isCurrentUser ? "validated" : "in_line");
        if (!["in_line", "validated", "completed"].includes(status)) {
          throw new Error(t("Parallel center position has an invalid status."));
        }
        center.positions[entryIndex] = {
          placeNumber: slotNumber,
          username: entry.username,
          isCurrentUser,
          status
        };
      });
    }

    center.fifoQueue = fifoQueue.map((entry, entryIndex) => {
      if (entry.order !== entryIndex + 1 || !entry.username) {
        throw new Error(t("Parallel center queue is not in FIFO order."));
      }
      const isCurrentUser = entry.is_current_user === true;
      const status = entry.status || (isCurrentUser ? "validated" : "in_line");
      if (!["in_line", "validated", "completed"].includes(status)) {
        throw new Error(t("Parallel center queue has an invalid status."));
      }
      return {
        order: entry.order,
        username: entry.username,
        isCurrentUser,
        status
      };
    });

    if (center.fifoQueue.length !== center.entriesThisCycle) {
      throw new Error(t("Parallel center queue and positions are inconsistent."));
    }
    return center;
  });
}

async function loadBoardsState() {
  if (!supabaseClient || !schemaReady || !currentUser) {
    resetLocalBoardsState();
    renderTables();
    return;
  }

  const { data, error } = await supabaseClient.rpc("get_boards_state");
  if (error) throw error;

  if (!Array.isArray(data)
      || data.length !== levels.length
      || data.some(board => typeof board.my_contribution !== "number"
        || typeof board.my_credits !== "number"
        || !Array.isArray(board.centers)
        || board.centers.length !== parallelCenterCount)) {
    throw new Error(t("Parallel centers are unavailable. Apply the latest Supabase migration and refresh."));
  }

  const boardsByKey = new Map((Array.isArray(data) ? data : []).map(item => [item.plan_key, item]));
  let highestUnlockedIndex = 0;

  boardState.tables = levels.map((level, index) => {
    const remote = boardsByKey.get(level.key);
    if (!remote) {
      throw new Error(t("Parallel center data is incomplete or inconsistent."));
    }
    if (remote?.is_unlocked) highestUnlockedIndex = Math.max(highestUnlockedIndex, index);

    const centers = buildParallelCentersFromRemote(remote);
    const primaryCenter = centers[0];

    const history = (Array.isArray(remote?.history) ? remote.history : []).map(event => ({
      type: event.type,
      cycle: event.cycle,
      order: event.order,
      participant: event.participant,
      center: event.center,
      centerNumber: Number(event.center_number ?? 1),
      previousCenter: event.center,
      nextCenter: event.nextCenter,
      boardName: event.boardName,
      user: event.participant || event.center,
      sentPoints: Number(event.sentPoints ?? 0),
      receivedPoints: Number(event.receivedPoints ?? 0),
      totalPoints: Number(event.receivedPoints ?? 0),
      timestamp: Number(event.timestamp ?? Date.now())
    }));

    return {
      isUnlocked: remote.is_unlocked === true,
      beneficiaryQueue: Array.isArray(remote.beneficiary_queue) ? remote.beneficiary_queue : [],
      nextEligibleBeneficiary: remote.next_eligible_beneficiary ?? "",
      centerUser: primaryCenter.centerUser,
      centerId: primaryCenter.centerId,
      giftsReceivedCount: primaryCenter.giftsReceivedCount,
      isCurrentCenter: centers.some(center => center.isCurrentCenter),
      entriesThisCycle: primaryCenter.entriesThisCycle,
      cycleParticipants: primaryCenter.positions
        .filter(position => position.username)
        .map(position => position.username),
      centers,
      activeCenterIndex: getNextOpenCenterIndex(centers),
      fifoQueue: primaryCenter.fifoQueue,
      completedCycles: primaryCenter.completedCycles,
      centerPoints: primaryCenter.centerPoints,
      myContribution: remote.my_contribution,
      entryAmount: Number(remote.entry_amount),
      centerReward: Number(remote.center_reward),
      myCredits: remote.my_credits,
      myEntryRequest: remote?.my_entry_request ?? null,
      fifoAll: (Array.isArray(remote.fifo_queue) ? remote.fifo_queue : []).map(item => ({
        queueNumber: Number(item.queue_number),
        username: String(item.username ?? ""),
        roleStatus: String(item.role_status ?? "in_line"),
        assignedCenter: item.assigned_center === null || item.assigned_center === undefined ? null : Number(item.assigned_center),
        assignedCycle: item.assigned_cycle === null || item.assigned_cycle === undefined ? null : Number(item.assigned_cycle),
        isCurrentUser: item.is_current_user === true
      })),
      fifoTotal: Number(remote.fifo_total ?? (Array.isArray(remote.fifo_queue) ? remote.fifo_queue.length : 0)),
      // Completed cycle history and completed centers are admin-only: the public view keeps nothing
      // but whether the signed-in member has finished a cycle (used for a one-line hint).
      completedCenters: [],
      completedTurns: Array.isArray(remote.completed_cycles_history)
        ? remote.completed_cycles_history.filter(item => item.is_current_user === true).map(() => ({ isCurrentUser: true }))
        : [],
      member: remote.member && typeof remote.member === "object" ? {
        queueNumber: remote.member.permanent_queue_number ?? null,
        status: remote.member.status ?? null,
        assignedCenter: remote.member.assigned_center ?? null,
        donationsSent: Array.isArray(remote.member.donations_sent) ? remote.member.donations_sent : [],
        donationsReceived: Array.isArray(remote.member.donations_received) ? remote.member.donations_received : [],
        transactions: Array.isArray(remote.member.transactions) ? remote.member.transactions : []
      } : null,
      myPosition: remote?.my_position
        ? {
          cycleNumber: Number(remote.my_position.cycle_number),
          slotNumber: Number(remote.my_position.slot_number),
          centerNumber: Number(remote.my_position.center_number),
          isCurrentCycle: remote.my_position.is_current_cycle === true
        }
        : null,
      history
    };
  });

  boardState.unlockedThrough = highestUnlockedIndex;
  boardsLoadedForUserId = currentUser.id;
  restoreInterruptedProofPicker();
  renderTables();
}

async function recordPlanActivity(index, eventType, attachment = null) {
  if (!currentUser || !schemaReady) return;
  const { error } = await supabaseClient.from("plan_activity_events").insert({
    user_id: currentUser.id,
    plan_key: levels[index].key,
    event_type: eventType
  });
  if (error) throw error;
}

function renderBoardHistory(table) {
  if (!table.history.length) return `<p class="empty-copy">${t("No recorded entries yet.")}</p>`;
  return `<ol class="demo-history-list">${[...table.history].reverse().map(event => {
    let message;
    if (event.type === "entry") {
      message = t("Entry {order} of cycle {cycle}: {participant} joined CENTER {centerNumber}.", {
        order: event.order,
        cycle: event.cycle,
        participant: event.participant,
        centerNumber: event.centerNumber
      });
    } else if (event.type === "advance") {
      message = t("Next board unlocked for {user}: {board}.", {
        board: event.boardName,
        user: event.user
      });
    } else {
      message = t("Cycle {cycle} complete: {previous} left the center; {next} is now the center.", {
        cycle: event.cycle,
        previous: event.previousCenter || t("Unassigned"),
        next: event.nextCenter || t("Unassigned")
      });
    }
    return `<li><time>${formatTimestamp(event.timestamp)}</time><span>${escapeHtml(message)}</span></li>`;
  }).join("")}</ol>`;
}

function getMemberEntrySummary(table) {
  const status = table.myEntryRequest?.status
    ?? (table.isCurrentCenter || table.myPosition ? "confirmed" : null);
  if (!status) return null;

  const statusLabels = {
    confirmed: "Accepted",
    pending: "Pending acceptance",
    rejected: "Rejected"
  };
  let detail = "";
  if (table.isCurrentCenter) {
    detail = t("You are the current center beneficiary.");
  } else if (table.myPosition) {
    detail = t(table.myPosition.isCurrentCycle
      ? "Your position: #{number} in cycle {cycle}."
      : "Your last position: #{number} in cycle {cycle}.", {
      number: table.myPosition.slotNumber,
      cycle: table.myPosition.cycleNumber
    });
  } else if (status === "pending") {
    detail = t("Your position will appear after administrator approval.");
  } else if (status === "rejected") {
    detail = t("No position was assigned to the rejected request.");
  } else if (status === "confirmed") {
    const isQueued = table.member?.queueNumber !== null && table.member?.queueNumber !== undefined;
    detail = !isQueued && table.completedTurns.some(turn => turn.isCurrentUser)
      ? t("Your cycle is completed. Submit a new entry to join again.")
      : t("No numbered position was assigned to this approval.");
  }

  return {
    status,
    statusLabel: statusLabels[status] ? t(statusLabels[status]) : t("Status unavailable"),
    detail
  };
}

function renderDashboardSummary() {
  const personalDashboardReady = Boolean(
    currentUser && schemaReady && boardsLoadedForUserId === currentUser.id
  );
  document.querySelector("#dashboard-balance").textContent = t("Unavailable");
  if (!personalDashboardReady) {
    for (const selector of [
      "#dashboard-active-boards",
      "#dashboard-active-boards-note",
      "#dashboard-directs",
      "#dashboard-contributions",
      "#dashboard-next-progress",
      "#dashboard-next-note",
      "#dashboard-credits",
      "#dashboard-queue-number",
      "#dashboard-queue-status"
    ]) {
      document.querySelector(selector).textContent = "—";
    }
    const entrySummary = document.querySelector("#dashboard-entry-summary");
    entrySummary.hidden = true;
    entrySummary.className = "dashboard-entry-summary";
    document.querySelector("#dashboard-entry-board").textContent = "";
    document.querySelector("#dashboard-entry-state").textContent = "";
    document.querySelector("#dashboard-entry-detail").textContent = "";
    renderDashboardCharts();
    return;
  }

  const activeBoardCount = boardState.tables.filter(table => table.isUnlocked).length;
  const totalContribution = boardState.tables.reduce((total, table) => total + table.myContribution, 0);
  document.querySelector("#dashboard-active-boards").textContent = String(activeBoardCount);
  document.querySelector("#dashboard-active-boards-note").textContent = t("{count} locked", {
    count: levels.length - activeBoardCount
  });
  document.querySelector("#dashboard-contributions").textContent = formatNumber(totalContribution);
  const totalCredits = boardState.tables.reduce((total, table) => total + table.myCredits, 0);
  document.querySelector("#dashboard-credits").textContent = formatNumber(totalCredits);
  const queueIndex = boardState.tables.reduce((found, table, index) =>
    table.member?.queueNumber !== null && table.member?.queueNumber !== undefined ? index : found, -1);
  if (queueIndex >= 0) {
    const queued = boardState.tables[queueIndex].member;
    document.querySelector("#dashboard-queue-number").textContent = `#${queued.queueNumber}`;
    document.querySelector("#dashboard-queue-status").textContent = [
      levels[queueIndex].name,
      fifoStatusMeta({ roleStatus: queued.status, queueNumber: queued.queueNumber }).label,
      queued.assignedCenter ? t("Center {number}", { number: queued.assignedCenter }) : ""
    ].filter(Boolean).join(" · ");
  } else {
    document.querySelector("#dashboard-queue-number").textContent = "—";
    document.querySelector("#dashboard-queue-status").textContent =
      boardState.tables.some(table => table.completedTurns.some(turn => turn.isCurrentUser))
        ? t("Your cycle is completed. Submit a new entry to join again.")
        : t("No entry approved yet.");
  }

  const nextBoardIndex = boardState.unlockedThrough + 1;
  const progressValue = document.querySelector("#dashboard-next-progress");
  const progressNote = document.querySelector("#dashboard-next-note");
  if (nextBoardIndex < levels.length) {
    progressValue.textContent = `${activeBoardCount}/5`;
    progressNote.textContent = t("Get approval for {board} to unlock {nextBoard}.", {
      board: levels[nextBoardIndex - 1].name,
      nextBoard: levels[nextBoardIndex].name
    });
  } else {
    progressValue.textContent = "5/5";
    progressNote.textContent = t("All 5 boards are unlocked.");
  }

  const latestMemberEntry = boardState.tables
    .map((table, index) => {
      const summary = getMemberEntrySummary(table);
      const request = table.myEntryRequest;
      const activityAt = summary?.status === "confirmed"
        ? request?.confirmed_at ?? request?.requested_at
        : summary?.status === "rejected"
          ? request?.rejected_at ?? request?.requested_at
          : request?.requested_at;
      return {
        board: levels[index],
        table,
        summary,
        activityTimestamp: Date.parse(activityAt ?? "") || 0
      };
    })
    .filter(entry => entry.summary)
    .sort((a, b) => b.activityTimestamp - a.activityTimestamp)[0];
  const entrySummary = document.querySelector("#dashboard-entry-summary");
  entrySummary.hidden = !latestMemberEntry;
  if (latestMemberEntry) {
    entrySummary.className = `dashboard-entry-summary ${latestMemberEntry.summary.status}`;
    document.querySelector("#dashboard-entry-board").textContent =
      `${t("Latest entry")} · ${latestMemberEntry.board.name}`;
    document.querySelector("#dashboard-entry-state").textContent = latestMemberEntry.summary.statusLabel;
    document.querySelector("#dashboard-entry-detail").textContent = latestMemberEntry.summary.detail;
  }
  renderDashboardCharts();
  renderProgressTracker();
}

// Member progress charts (plain HTML/SVG, no external library). Only the member's own data.
function memberCenterFor(table) {
  const assigned = Number(table.member?.assignedCenter);
  if (Number.isInteger(assigned) && assigned >= 1 && assigned <= table.centers.length) return table.centers[assigned - 1];
  return table.centers[getNextOpenCenterIndex(table.centers)] ?? table.centers[0];
}

function renderDashboardCharts() {
  const boardsChart = document.querySelector("#dashboard-chart-boards");
  const activityChart = document.querySelector("#dashboard-chart-activity");
  const summary = document.querySelector("#dashboard-chart-summary");
  if (!boardsChart || !activityChart || !summary) return;
  boardsChart.replaceChildren();
  activityChart.replaceChildren();
  const ready = Boolean(currentUser && schemaReady && boardsLoadedForUserId === currentUser.id);
  if (!ready) {
    summary.textContent = "";
    const empty = document.createElement("p");
    empty.className = "empty-copy";
    empty.textContent = t("Sign in to view your progress.");
    boardsChart.append(empty);
    return;
  }

  levels.forEach((level, index) => {
    const table = boardState.tables[index];
    const center = memberCenterFor(table);
    const filled = Math.min(boardPositionCount, center?.entriesThisCycle ?? 0);
    const row = document.createElement("div");
    row.className = `board-progress-row ${table.isUnlocked ? "unlocked" : "locked"}`;
    row.setAttribute("role", "listitem");
    const name = document.createElement("strong");
    name.textContent = level.name;
    const track = document.createElement("div");
    track.className = "board-progress-track";
    track.setAttribute("role", "progressbar");
    track.setAttribute("aria-valuemin", "0");
    track.setAttribute("aria-valuemax", String(boardPositionCount));
    track.setAttribute("aria-valuenow", String(filled));
    for (let slot = 0; slot < boardPositionCount; slot += 1) {
      const segment = document.createElement("span");
      if (slot < filled) segment.className = "filled";
      track.append(segment);
    }
    const count = document.createElement("span");
    count.className = "board-progress-count";
    count.textContent = `${filled}/${boardPositionCount}`;
    const note = document.createElement("small");
    note.dataset.i18nIgnore = "";
    note.textContent = !table.isUnlocked
      ? t("Locked")
      : table.member?.queueNumber !== null && table.member?.queueNumber !== undefined
        ? `#${table.member.queueNumber} · ${t("Center {number}", { number: center?.centerNumber ?? 1 })}`
        : t("Center {number}", { number: center?.centerNumber ?? 1 });
    row.append(name, track, count, note);
    boardsChart.append(row);
  });

  const stats = levels.map((level, index) => {
    const member = boardState.tables[index].member;
    const transactions = member?.transactions ?? [];
    return {
      name: level.name,
      approved: (member?.donationsSent ?? []).length,
      pending: transactions.filter(item => item.status === "pending").length,
      rejected: transactions.filter(item => item.status === "rejected").length,
      received: (member?.donationsReceived ?? []).length
    };
  });
  const maxValue = Math.max(1, ...stats.flatMap(item => [item.approved, item.pending, item.received]));
  const width = 560;
  const height = 220;
  const margin = { top: 14, right: 8, bottom: 30, left: 28 };
  const innerWidth = width - margin.left - margin.right;
  const innerHeight = height - margin.top - margin.bottom;
  const groupWidth = innerWidth / stats.length;
  const barWidth = Math.min(18, (groupWidth - 10) / 3);
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
  svg.setAttribute("role", "img");
  svg.setAttribute("aria-label", t("Entries approved, pending and gifts received per board"));
  const add = (tag, attributes, text) => {
    const element = document.createElementNS(ns, tag);
    Object.entries(attributes).forEach(([key, value]) => element.setAttribute(key, String(value)));
    if (text !== undefined) element.textContent = text;
    svg.append(element);
    return element;
  };
  const yAt = value => margin.top + innerHeight - (value / maxValue) * innerHeight;
  [0, Math.ceil(maxValue / 2), maxValue].forEach(tick => {
    add("line", { x1: margin.left, x2: width - margin.right, y1: yAt(tick), y2: yAt(tick), class: "chart-grid" });
    add("text", { x: margin.left - 5, y: yAt(tick) + 4, "text-anchor": "end", class: "chart-label" }, tick);
  });
  stats.forEach((item, index) => {
    const groupX = margin.left + index * groupWidth + (groupWidth - barWidth * 3 - 4) / 2;
    [["approved", "bar-approved"], ["pending", "bar-pending"], ["received", "bar-received"]].forEach(([key, cssClass], barIndex) => {
      const value = item[key];
      const bar = add("rect", {
        x: groupX + barIndex * (barWidth + 2),
        y: yAt(value),
        width: barWidth,
        height: Math.max(0, margin.top + innerHeight - yAt(value)),
        rx: 3,
        class: cssClass
      });
      const title = document.createElementNS(ns, "title");
      title.textContent = `${item.name} — ${t(key === "approved" ? "Entries approved" : key === "pending" ? "Entries pending" : "Gifts received")}: ${value}`;
      bar.append(title);
    });
    add("text", { x: margin.left + index * groupWidth + groupWidth / 2, y: height - 10, "text-anchor": "middle", class: "chart-label" }, item.name);
  });
  activityChart.append(svg);

  const totals = stats.reduce((sum, item) => ({
    approved: sum.approved + item.approved,
    pending: sum.pending + item.pending,
    rejected: sum.rejected + item.rejected,
    received: sum.received + item.received
  }), { approved: 0, pending: 0, rejected: 0, received: 0 });
  const peopleInMyCycle = boardState.tables.reduce((sum, table) =>
    sum + (table.member?.assignedCenter ? (memberCenterFor(table)?.entriesThisCycle ?? 0) : 0), 0);
  summary.textContent = t("Approved {approved} · Pending {pending} · Rejected {rejected} · Gifts received {received} · People in your cycle {people}", {
    approved: totals.approved,
    pending: totals.pending,
    rejected: totals.rejected,
    received: totals.received,
    people: peopleInMyCycle
  });
}

function renderMemberEntryProgress(table) {
  const summary = getMemberEntrySummary(table);
  if (!summary) return "";

  return `<div class="member-entry-progress ${summary.status}" role="status">
    <span>${t("Your entry")}</span>
    <strong>${summary.statusLabel}</strong>
    ${summary.detail ? `<small>${summary.detail}</small>` : ""}
  </div>`;
}

function getPositionStatusMeta(statusKey) {
  switch (statusKey) {
    case "validated":
      return { label: t("Validated"), cssClass: "validated" };
    case "completed":
      return { label: t("Completed"), cssClass: "completed" };
    case "in_line":
      return { label: t("In Line"), cssClass: "in-line" };
    default:
      return { label: t("Available"), cssClass: "available" };
  }
}

function renderParallelCentersOverview(table) {
  const centers = table.centers;
  const activeIdx = Math.min(Math.max(Number(table.activeCenterIndex) || 0, 0), centers.length - 1);

  return `<section class="parallel-centers-panel" aria-label="${t("3 Active Centers")}">
    <div class="parallel-centers-header">
      <div>
        <h4>${t("3 Active Centers")} · ${t("Sequential queue")}</h4>
        <p>${t("Sequential queue: Center 1 fills completely before Center 2, then Center 3.")}</p>
      </div>
      <span class="parallel-center-badge">${t("Filling now")}: CENTER ${(centers.find(c => c.sequenceState === "filling") || centers[0]).centerNumber}</span>
    </div>
    <div class="parallel-centers-grid" role="tablist">
      ${centers.map((center, idx) => {
        const isSelected = idx === activeIdx;
        const barSegments = Array.from({ length: boardPositionCount }, (_, sIdx) => {
          const filled = sIdx < center.entriesThisCycle;
          return `<span class="center-segment ${filled ? "filled" : ""}" aria-hidden="true"></span>`;
        }).join("");
        return `<button
          type="button"
          role="tab"
          aria-selected="${isSelected}"
          data-select-center="${idx}"
          class="parallel-center-card state-${center.sequenceState} ${isSelected ? "selected" : ""}">
          <div class="parallel-center-top">
            <strong>CENTER ${center.centerNumber}</strong>
            <span class="center-status-pill ${center.sequenceState === "filling" ? "filling" : "waiting_turn"}">${center.sequenceState === "filling" ? t("Filling now") : t("Waiting turn")}</span>
          </div>
          <div class="parallel-center-beneficiary" data-i18n-ignore>${escapeHtml(center.centerUser || t("Awaiting assignment"))}</div>
          <small class="parallel-center-id" data-i18n-ignore>${escapeHtml(center.centerId)}</small>
          <div class="center-progress-bars">${barSegments}</div>
          <div class="parallel-center-meta">
            <span>${t("Cycle {number}", { number: center.cycleNumber })} · ${center.cycleStatus === "awaiting_beneficiary" ? t("Awaiting beneficiary") : t("Cycle open")}</span>
            <span>${t("{count}/10 validated donors", { count: center.validatedDonors })}</span>
            <span>${t("{count} gifts", { count: center.giftsReceivedCount })}</span>
          </div>
        </button>`;
      }).join("")}
    </div>
  </section>`;
}

function fifoStatusMeta(item) {
  switch (item.roleStatus) {
    case "center":
      return { cssClass: "fifo-center", label: t("Center") };
    case "next_in_line":
      return { cssClass: "fifo-next", label: t("Next in line (#{number})", { number: item.queueNumber }) };
    case "completed":
      return { cssClass: "fifo-completed", label: t("Completed") };
    case "removed":
      return { cssClass: "fifo-removed", label: t("Removed") };
    default:
      return { cssClass: "fifo-inline", label: `✓ ${t("In line")}` };
  }
}

function renderFifoListHtml(items) {
  if (!items.length) return `<p class="empty-copy">${t("No members waiting in queue yet.")}</p>`;
  return `<ol class="fifo-queue-list fifo-permanent-list">${items.map(item => {
    const meta = fifoStatusMeta(item);
    const centerTag = item.assignedCenter ? `<small class="fifo-assigned-center">${t("Center {number}", { number: item.assignedCenter })}</small>` : "";
    return `<li class="fifo-queue-item ${meta.cssClass} ${item.isCurrentUser ? "current-member-position" : ""}">
      <span class="fifo-order" title="${t("Current Queue Position")}">#${item.queueNumber}</span>
      <strong data-i18n-ignore>@${escapeHtml(item.username)}${item.isCurrentUser ? ` · ${t("Your position")}` : ""}</strong>
      ${centerTag}
      <span class="position-status-tag ${meta.cssClass}">${meta.label}</span>
    </li>`;
  }).join("")}</ol>`;
}

function renderFifoQueueSection(table) {
  return `<section class="fifo-queue-panel" aria-label="${t("Active FIFO Queue")}">
    <div class="fifo-queue-header">
      <h4>${t("Active FIFO Queue ({total} members)", { total: table.fifoTotal })}</h4>
    </div>
    <p class="fifo-rule-note">${t("Positions are live: when a member completes a cycle, everyone behind moves up. Joining again places you at the end of the line.")}</p>
    ${renderFifoListHtml(table.fifoAll)}
  </section>`;
}

function renderMemberPanel(table) {
  const member = table.member;
  if (!member) return "";
  const isQueued = member.queueNumber !== null && member.queueNumber !== undefined;
  if (!isQueued && !member.transactions.length) return "";
  const statusLabel = isQueued
    ? fifoStatusMeta({ roleStatus: member.status, queueNumber: member.queueNumber }).label
    : t("Not in the active queue");
  const money = value => formatNumber(value);
  const when = value => value ? formatTimestamp(new Date(value).getTime()) : "—";
  const statusName = { pending: "Pending", confirmed: "Confirmed", rejected: "Rejected" };
  return `<section class="member-queue-panel" aria-label="${t("Your queue record")}">
    <h4>${t("Your queue record")}</h4>
    <dl class="member-queue-facts">
      <div title="${t("Your live position in the active line. It moves up when members ahead of you complete their cycle.")}"><dt>${t("Current Queue Position")}</dt><dd>${isQueued ? `#${member.queueNumber}` : "—"}</dd></div>
      <div><dt>${t("Assigned Center")}</dt><dd>${member.assignedCenter ? t("Center {number}", { number: member.assignedCenter }) : "—"}</dd></div>
      <div><dt>${t("Current Status")}</dt><dd>${statusLabel}</dd></div>
    </dl>
    <details class="member-queue-details"><summary>${t("Donation History")} (${member.donationsSent.length})</summary>
      ${member.donationsSent.length ? `<ul>${member.donationsSent.map(item => `<li><time>${when(item.confirmed_at)}</time> <strong>${money(item.amount)}</strong> ${item.center_number ? `· ${t("Center {number}", { number: item.center_number })}` : ""}</li>`).join("")}</ul>` : `<p class="empty-copy">${t("No records yet.")}</p>`}
    </details>
    <details class="member-queue-details"><summary>${t("Received Donation History")} (${member.donationsReceived.length})</summary>
      ${member.donationsReceived.length ? `<ul>${member.donationsReceived.map(item => `<li><time>${when(item.received_at)}</time> <span data-i18n-ignore>@${escapeHtml(item.from)}</span> · ${t("Center {number}", { number: item.center_number })}</li>`).join("")}</ul>` : `<p class="empty-copy">${t("No records yet.")}</p>`}
    </details>
    <details class="member-queue-details"><summary>${t("Transaction Records")} (${member.transactions.length})</summary>
      ${member.transactions.length ? `<ul>${member.transactions.map(item => `<li><time>${when(item.requested_at)}</time> <strong>${money(item.amount)}</strong> · ${t(statusName[item.status] || "Pending")}${item.confirmed_at ? ` · ${when(item.confirmed_at)}` : ""}</li>`).join("")}</ul>` : `<p class="empty-copy">${t("No records yet.")}</p>`}
    </details>
    <p class="member-queue-disclaimer">${t("Contributions are voluntary gifts between members. There is no promise of guaranteed financial return or automatic payment for joining or referring someone.")}</p>
  </section>`;
}

function renderTablesNow() {
  document.body.classList.toggle("board-open", boardState.activeBoardIndex !== null);
  if (boardState.activeBoardIndex !== null) {
    renderBoard(boardState.activeBoardIndex);
    renderDashboardSummary();
    return;
  }

  grid.innerHTML = levels.map((level, index) => {
    const table = boardState.tables[index];
    const unlocked = table.isUnlocked;
    const entryPoints = formatPoints(level.amount);
    const nextTableCopy = index < levels.length - 1
      ? t("One approved entry unlocks the next table.")
      : t("This is the final configured table.");
    const centers = table.centers;
    const centerSummaryRows = centers.map(center =>
      `<div><span>CENTER ${center.centerNumber}</span><strong>${center.entriesThisCycle}/${boardPositionCount} · ${t("{count} gifts", { count: center.giftsReceivedCount })}</strong></div>`
    ).join("");
    const status = unlocked
      ? `<div class="line-info demo-progress" role="status">
          <div><span>${t("Current center")}</span><strong data-i18n-ignore>${escapeHtml(table.centerUser || t("Awaiting assignment"))}</strong></div>
          <div><span>${t("Beneficiary ID")}</span><strong data-i18n-ignore>${escapeHtml(table.centerId || t("Unassigned"))}</strong></div>
          ${centerSummaryRows}
          ${table.member?.queueNumber !== null && table.member?.queueNumber !== undefined ? `<div title="${t("Your live position in the active line. It moves up when members ahead of you complete their cycle.")}"><span>${t("Current Queue Position")}</span><strong>#${table.member.queueNumber}</strong></div>
          <div><span>${t("Current Status")}</span><strong>${fifoStatusMeta({ roleStatus: table.member.status, queueNumber: table.member.queueNumber }).label}</strong></div>
          <div><span>${t("Assigned Center")}</span><strong>${table.member.assignedCenter ? t("Center {number}", { number: table.member.assignedCenter }) : "—"}</strong></div>` : ""}
          <div><span>${t("Cycle progress")}</span><strong>${table.entriesThisCycle}/${boardPositionCount}</strong></div>
          <div><span>${t("Gifts received")}</span><strong>${table.giftsReceivedCount}</strong></div>
          <p>${nextTableCopy}</p>
        </div>`
      : `<div class="line-info"><p>${t("Waiting for the previous table to unlock this one.")}</p></div>`;
    return `<article class="level-card ${unlocked ? "active-level" : "locked"}">
      <div class="level-meta">
        <span class="level-label">✧&nbsp; ${escapeHtml(level.name)}</span>
        ${unlocked ? "" : `<span class="locked-label">♙&nbsp; ${t("LOCKED")}</span>`}
      </div>
      <p class="offer-label">${t("ENTRY VALUE")}</p>
      <h3 class="offer-amount">${formatNumber(entryPoints)}</h3>
      ${renderMemberEntryProgress(table)}
      ${status}
      <details class="demo-history">
        <summary>${t("Activity history ({count})", { count: table.history.length })}</summary>
        ${renderBoardHistory(table)}
      </details>
      <button class="button level-action ${unlocked ? "" : "locked-button"}" type="button" data-open-demo-board="${index}" ${unlocked ? "" : "disabled"}>${unlocked ? t("Open the board →") : t("Locked →")}</button>
    </article>`;
  }).join("");
  applyBoardSpotlight();
  renderDashboardSummary();
}

function renderTables() {
  // Do not rebuild the board card while the camera / file picker is open: Android would
  // deliver the chosen file to an input that no longer exists.
  if (planProofPickerActive && boardState.activeBoardIndex !== null) {
    planProofRenderPending = true;
    return;
  }
  planProofRenderPending = false;
  renderTablesNow();
}

function beginPlanProofPicker() {
  planProofPickerActive = true;
  clearTimeout(planProofPickerTimer);
  planProofPickerTimer = setTimeout(endPlanProofPicker, 120000);
}

function endPlanProofPicker() {
  clearTimeout(planProofPickerTimer);
  planProofPickerActive = false;
  if (planProofRenderPending) renderTables();
}

// Low-memory Android phones (and Samsung's memory manager) may close the page while the camera is in
// front. A marker written when the picker opens lets the reloaded page return to the same form.
const proofPickerKey = "trustgift-proof-picker";
let interruptedProofPicker = readProofPickerMarker();
let cameraAttempt = null;
let cameraHintTimer = null;

function readProofPickerMarker() {
  try {
    const marker = JSON.parse(sessionStorage.getItem(proofPickerKey));
    sessionStorage.removeItem(proofPickerKey);
    return marker && Date.now() - marker.at < 15 * 60 * 1000 ? marker : null;
  } catch {
    return null;
  }
}

function writeProofPickerMarker(marker) {
  try {
    if (marker) sessionStorage.setItem(proofPickerKey, JSON.stringify(marker));
    else sessionStorage.removeItem(proofPickerKey);
  } catch { /* private mode: recovery is only a convenience */ }
}

const cameraHint = "No photo was received. If the camera did not open or is blocked, tap “Choose from Gallery / Files”. You can also take the photo with your camera app first.";

function setPlanProofHint(index, hint) {
  getPlanProofDraft(index).hint = hint;
  syncPlanProofCard(getPlanProofCard(index), index);
}

function showCameraHint() {
  if (!cameraAttempt) return;
  const { index } = cameraAttempt;
  cameraAttempt = null;
  setPlanProofHint(index, cameraHint);
}

function openProofPicker(input) {
  const proofCard = input.closest(".plan-proof-card");
  const index = planProofIndex(proofCard);
  const source = input.dataset.proofSource;
  beginPlanProofPicker();
  setPlanProofHint(index, "");
  writeProofPickerMarker({
    index, source, userId: currentUser?.id ?? null,
    address: getPlanProofDraft(index).address, at: Date.now()
  });
  clearTimeout(cameraHintTimer);
  cameraAttempt = source === "camera" ? { index } : null;
  if (!cameraAttempt) return;
  // Still in the foreground after a few seconds: no camera app opened.
  cameraHintTimer = setTimeout(() => {
    if (document.visibilityState === "visible" && document.hasFocus()) showCameraHint();
  }, 5000);
}

function closeProofPicker() {
  clearTimeout(cameraHintTimer);
  cameraAttempt = null;
  writeProofPickerMarker(null);
}

function restoreInterruptedProofPicker() {
  const marker = interruptedProofPicker;
  interruptedProofPicker = null;
  if (!marker || marker.userId !== currentUser?.id || !boardState.tables[marker.index]?.isUnlocked) return;
  boardState.activeBoardIndex = marker.index;
  const draft = getPlanProofDraft(marker.index);
  draft.address = marker.address ?? "";
  draft.hint = marker.source === "camera"
    ? "Your phone closed this page while the camera was open. Take the photo with your camera app, then tap “Choose from Gallery / Files”."
    : "Your phone closed this page while the file picker was open. Please choose the file again.";
  window.setTimeout(() => getPlanProofCard(marker.index)?.scrollIntoView({ block: "center" }), 0);
}

// Newer browsers fire "cancel" on the input; older ones are covered by the return-to-page check below.
// When the page regains focus, give the picker result a few seconds to arrive before going on.
function schedulePlanProofPickerEnd() {
  if (!planProofPickerActive) return;
  clearTimeout(planProofPickerTimer);
  planProofPickerTimer = setTimeout(endPlanProofPicker, 10000);
  writeProofPickerMarker(null);
  if (cameraAttempt) {
    clearTimeout(cameraHintTimer);
    cameraHintTimer = setTimeout(showCameraHint, 4000);
  }
}
window.addEventListener("focus", schedulePlanProofPickerEnd);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") schedulePlanProofPickerEnd();
});

function renderPlanAttachment(index) {
  return `<div class="plan-proof-card">
    <div class="plan-payment-address" role="group" aria-label="${t("Payment address")}">
      <label class="plan-payment-option" for="plan-payment-option-${index}">
        <span>${t("Token and network")}</span>
        <select id="plan-payment-option-${index}" data-plan-payment-option autocomplete="off">
          ${CRYPTO.OPTIONS.map(option => `<option value="${option.key}">${CRYPTO.optionLabel(option)}</option>`).join("")}
        </select>
      </label>
      <strong data-plan-payment-title data-i18n-ignore></strong>
      <span data-plan-payment-amount></span>
      <code data-i18n-ignore data-plan-payment-wallet></code>
      <p data-plan-payment-warning></p>
      <p class="multiwallet-note" role="note"><strong>Multi-Wallet</strong> ${t("Multiple wallet addresses are supported: use a different address for each token (USDT or USDC) and network (BEP20, TRC20, ERC20, Polygon). Each pair has its own matching address: check it before you send funds or submit your proof.")}</p>
      <button class="button copy-plan-address" type="button" data-copy-plan-address>▢&nbsp; ${t("Copy address")}</button>
    </div>
    <div>
      <strong>${t("Add a proof for this entry")}</strong>
      <p>${t("Choose a photo or PDF. Large photos are reduced automatically; PDF files must be 8 MB or smaller. It will be uploaded privately and sent with your entry request for review.")}</p>
    </div>
    <label class="plan-usdt-address" for="plan-usdt-address-${index}">
      <span data-plan-address-label></span>
      <input id="plan-usdt-address-${index}" data-plan-usdt-address type="text" autocomplete="off" autocapitalize="off" spellcheck="false" required aria-describedby="plan-usdt-address-hint-${index}">
    </label>
    <small id="plan-usdt-address-hint-${index}" class="plan-usdt-address-hint" data-plan-address-hint></small>
    <div class="plan-proof-actions">
      <label class="button plan-proof-select" data-plan-proof-selector for="plan-proof-camera-${index}">📷&nbsp; ${t("Take photo")}
        <input id="plan-proof-camera-${index}" data-plan-proof-file data-proof-source="camera" type="file" accept="image/*" capture="environment">
      </label>
      <label class="button plan-proof-select secondary-copy" data-plan-proof-selector for="plan-proof-file-${index}">▤&nbsp; ${t("Choose from Gallery / Files")}
        <input id="plan-proof-file-${index}" data-plan-proof-file data-proof-source="files" type="file" accept="image/*,application/pdf">
      </label>
    </div>
    <p class="plan-proof-hint" data-plan-proof-hint role="status" hidden></p>
    <small data-plan-proof-name>${t("No file selected.")}</small>
    <a class="plan-proof-preview" data-plan-proof-preview target="_blank" rel="noopener noreferrer" hidden>
      <img data-plan-proof-image alt="${t("Preview of selected proof")}" hidden>
    </a>
    <progress class="plan-proof-progress" data-plan-proof-progress hidden aria-label="${t("Sending proof…")}"></progress>
    <button class="button level-action" type="button" data-send-plan-attachment="${index}" disabled>${t("Send proof and request entry")}</button>
    <p class="plan-proof-status" data-plan-proof-status role="status"></p>
  </div>`;
}

function planPaymentOption(index) {
  return CRYPTO.parseKey(getPlanProofDraft(index).option) ?? CRYPTO.parseKey(CRYPTO.DEFAULT_KEY);
}

// The platform wallet for exactly the selected token + network (empty when it is not configured).
function planPaymentWallet(index) {
  return cryptoWallets.get(planPaymentOption(index).key) ?? "";
}

function isValidReceivingAddress(index, value) {
  return CRYPTO.isValidAddress(planPaymentOption(index).network, value);
}

// Shows ONLY the wallet of the selected token + network, with its network warning and the matching
// receiving-address field (EVM 0x... or TRON T...).
function syncPlanPaymentOption(proofCard, index) {
  const option = planPaymentOption(index);
  const network = CRYPTO.networkLabel(option.network);
  const wallet = planPaymentWallet(index);
  const select = proofCard.querySelector("[data-plan-payment-option]");
  if (select.value !== option.key) select.value = option.key;
  proofCard.querySelector("[data-plan-payment-title]").textContent = `${option.token} · ${network}`;
  proofCard.querySelector("[data-plan-payment-amount]").textContent = t("Send exactly {amount} {token} on {network}.", {
    amount: levels[index].amount, token: option.token, network
  });
  const walletElement = proofCard.querySelector("[data-plan-payment-wallet]");
  walletElement.textContent = wallet || t("This option is not available yet. Choose another network.");
  walletElement.classList.toggle("is-unavailable", !wallet);
  proofCard.querySelector("[data-plan-payment-warning]").textContent = t(
    "Send only {currency} over {network}. A transfer on another network may be lost.",
    { currency: option.token, network }
  );
  proofCard.querySelector("[data-copy-plan-address]").disabled = !wallet;

  const isTron = CRYPTO.family(option.network) === "tron";
  const input = proofCard.querySelector("[data-plan-usdt-address]");
  input.minLength = input.maxLength = CRYPTO.addressLength(option.network);
  input.pattern = isTron ? "T[1-9A-HJ-NP-Za-km-z]{33}" : "0x[A-Fa-f0-9]{40}";
  input.placeholder = isTron ? "T..." : "0x...";
  proofCard.querySelector("[data-plan-address-label]").textContent = t("Your {token} receiving address ({network})", {
    token: option.token, network
  });
  proofCard.querySelector("[data-plan-address-hint]").textContent = isTron
    ? t("Enter the wallet address where you receive {token} on {network}. It must start with T and contain 34 characters.", { token: option.token, network })
    : t("Enter the wallet address where you receive {token} on {network}. It must start with 0x and contain 40 hexadecimal characters.", { token: option.token, network });
}

async function loadCryptoWallets() {
  if (!supabaseClient) return;
  try {
    const { data, error } = await supabaseClient.rpc("get_crypto_payment_wallets");
    if (error) throw error;
    cryptoWallets = new Map((data ?? []).map(wallet => [`${wallet.token_symbol}:${wallet.network_code}`, wallet.wallet_address]));
  } catch (error) {
    // Migration 20261215200000 not applied yet: only the original USDT BEP20 address stays available.
    console.error("Could not load the payment wallets.", error);
    cryptoWallets = new Map([[CRYPTO.DEFAULT_KEY, planPaymentAddress]]);
  }
  document.querySelectorAll(".plan-proof-card").forEach(card => updatePlanProofButton(card));
}

function getPlanProofCard(index) {
  return grid.querySelector(`[data-send-plan-attachment="${index}"]`)?.closest(".plan-proof-card") ?? null;
}

function planProofIndex(proofCard) {
  return Number(proofCard.querySelector("[data-send-plan-attachment]").dataset.sendPlanAttachment);
}

function syncPlanProofCard(proofCard, index) {
  if (!proofCard) return;
  const draft = getPlanProofDraft(index);
  syncPlanPaymentOption(proofCard, index);
  const previewLink = proofCard.querySelector("[data-plan-proof-preview]");
  const previewImage = proofCard.querySelector("[data-plan-proof-image]");
  const status = proofCard.querySelector("[data-plan-proof-status]");
  const sendButton = proofCard.querySelector("[data-send-plan-attachment]");
  const addressInput = proofCard.querySelector("[data-plan-usdt-address]");
  const nameLabel = proofCard.querySelector("[data-plan-proof-name]");

  nameLabel.textContent = draft.blob
    ? `${draft.name}${draft.mime === "application/pdf" ? ` · ${t("PDF selected")}` : ""}`
    : t("No file selected.");
  if (draft.blob && draft.mime.startsWith("image/")) {
    const source = draft.objectUrl || draft.dataUrl;
    if (previewImage.getAttribute("src") !== source) {
      delete previewImage.dataset.fallbackTried;
      previewImage.src = source;
    }
    previewLink.href = source;
    previewImage.hidden = false;
    previewLink.hidden = false;
  } else {
    previewLink.hidden = true;
    previewImage.hidden = true;
    previewImage.removeAttribute("src");
  }
  const hint = proofCard.querySelector("[data-plan-proof-hint]");
  hint.textContent = draft.hint ? t(draft.hint) : "";
  hint.hidden = !draft.hint;
  proofCard.querySelector('[data-proof-source="files"]').closest("label").classList.toggle("is-suggested", Boolean(draft.hint));
  proofCard.querySelector("[data-plan-proof-progress]").hidden = !draft.busy;
  status.textContent = draft.status;
  status.classList.toggle("is-error", draft.statusKind === "error");
  status.classList.toggle("is-success", draft.statusKind === "success");
  sendButton.disabled = draft.busy || !draft.blob || !planPaymentWallet(index)
    || !isValidReceivingAddress(index, addressInput.value.trim());
}

function setPlanProofStatus(index, text, kind = "") {
  const draft = getPlanProofDraft(index);
  draft.status = text;
  draft.statusKind = kind;
  syncPlanProofCard(getPlanProofCard(index), index);
}

function updatePlanProofButton(proofCard) {
  syncPlanProofCard(proofCard, planProofIndex(proofCard));
}

function hydratePlanProofCard(index) {
  const proofCard = getPlanProofCard(index);
  if (!proofCard) return;
  const draft = getPlanProofDraft(index);
  proofCard.querySelector("[data-plan-usdt-address]").value = draft.address;
  syncPlanProofCard(proofCard, index);
}

// Android camera / content:// files often report file.type === "". Detect the real type from the bytes.
function detectProofMime(bytes) {
  const startsWith = (signature, offset = 0) => signature.every((value, i) => bytes[offset + i] === value);
  if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith([0x47, 0x49, 0x46, 0x38]) && (bytes[4] === 0x37 || bytes[4] === 0x39) && bytes[5] === 0x61) return "image/gif";
  if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  let head = "";
  const headLength = Math.min(bytes.length, 1024);
  for (let i = 0; i < headLength; i += 1) head += String.fromCharCode(bytes[i]);
  if (head.includes("%PDF-")) return "application/pdf";
  return null;
}

function isHeicProof(bytes) {
  if (bytes.length < 12) return false;
  const box = String.fromCharCode(bytes[4], bytes[5], bytes[6], bytes[7]);
  const brand = String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]);
  return box === "ftyp" && ["heic", "heix", "hevc", "heim", "heis", "mif1", "msf1"].includes(brand);
}

function readBlobAs(blob, method) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error("The file could not be read."));
    reader[method](blob);
  });
}

async function readProofFileBuffer(file) {
  if (typeof file.arrayBuffer === "function") {
    try {
      return await file.arrayBuffer();
    } catch (error) {
      console.warn("file.arrayBuffer() failed; falling back to FileReader.", error);
    }
  }
  return readBlobAs(file, "readAsArrayBuffer");
}

function ensureProofFileName(name, mime) {
  const extension = ({
    "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp", "application/pdf": "pdf"
  })[mime];
  const base = (name || "proof").split(/[\\/]/).pop() || "proof";
  const current = base.includes(".") ? base.split(".").pop().toLowerCase() : "";
  const accepted = mime === "image/jpeg" ? ["jpg", "jpeg"] : [extension];
  return accepted.includes(current) ? base : `${base.replace(/\.+$/, "")}.${extension}`;
}

// ---- Client-side receipt compression (keeps Storage and egress low; receipts stay readable) ----
// 108 and 200 MP Android cameras write very large JPEGs; they are reduced before upload.
const maxProofInputBytes = 60 * 1024 * 1024;
const maxPdfProofBytes = 5 * 1024 * 1024;

// Width x height from the JPEG header, without decoding the picture.
async function readJpegPixelCount(file) {
  try {
    const bytes = new Uint8Array(await readBlobAs(file.slice(0, 256 * 1024), "readAsArrayBuffer"));
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return 0;
    let offset = 2;
    while (offset + 9 < bytes.length && bytes[offset] === 0xff) {
      const marker = bytes[offset + 1];
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return ((bytes[offset + 5] << 8) | bytes[offset + 6]) * ((bytes[offset + 7] << 8) | bytes[offset + 8]);
      }
      offset += 2 + ((bytes[offset + 2] << 8) | bytes[offset + 3]);
    }
  } catch (error) {
    console.warn("Could not read the image size.", error);
  }
  return 0;
}

async function decodeReceiptImage(file) {
  if (typeof createImageBitmap === "function") {
    try {
      const options = { imageOrientation: "from-image" };
      // Very large photos are decoded at a reduced size to spare the memory of low-end phones.
      if (await readJpegPixelCount(file) > 24e6) Object.assign(options, { resizeWidth: 2048, resizeQuality: "high" });
      const bitmap = await createImageBitmap(file, options);
      return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close?.() };
    } catch (error) {
      console.warn("createImageBitmap failed; falling back to FileReader + Image.", error);
    }
  }
  const dataUrl = await readBlobAs(file, "readAsDataURL");
  const image = await new Promise((resolve, reject) => {
    const element = new Image();
    element.onload = () => resolve(element);
    element.onerror = () => reject(new Error("The image could not be decoded."));
    element.src = dataUrl;
  });
  return { source: image, width: image.naturalWidth, height: image.naturalHeight, release: () => { image.src = ""; } };
}

function canvasToBlob(canvas, type, quality) {
  return new Promise(resolve => {
    try {
      canvas.toBlob(blob => resolve(blob), type, quality);
    } catch {
      resolve(null);
    }
  });
}

// Draws the picture on a canvas and returns a JPEG blob, or null when this browser cannot do it.
async function encodeJpeg(file, { maxDimension = 1280, targetBytes = 300 * 1024, qualities = [0.82, 0.72, 0.62] } = {}) {
  let decoded = null;
  let canvas = null;
  try {
    decoded = await decodeReceiptImage(file);
    if (!decoded.width || !decoded.height) return null;
    const scale = Math.min(1, maxDimension / Math.max(decoded.width, decoded.height));
    const width = Math.max(1, Math.round(decoded.width * scale));
    const height = Math.max(1, Math.round(decoded.height * scale));
    canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext("2d");
    if (!context) return null;
    context.fillStyle = "#FFFFFF";
    context.fillRect(0, 0, width, height);
    context.drawImage(decoded.source, 0, 0, width, height);

    let best = null;
    for (const quality of qualities) {
      const blob = await canvasToBlob(canvas, "image/jpeg", quality);
      if (!blob || blob.type !== "image/jpeg") break;
      best = blob;
      if (blob.size <= targetBytes) break;
    }
    return best;
  } catch (error) {
    console.warn("Image compression failed.", error);
    return null;
  } finally {
    if (canvas) { canvas.width = 0; canvas.height = 0; }
    try { decoded?.release(); } catch { /* ignore */ }
  }
}

// HEIC/HEIF (Samsung "High efficiency" photos) cannot be decoded by Android Chrome, and storage only
// accepts JPEG, PNG, GIF, WebP and PDF. The converter (heic-to, LGPL-3.0) is fetched only for HEIC files.
const heicConverter = {
  src: "https://cdn.jsdelivr.net/npm/heic-to@1.6.7/dist/iife/heic-to.js",
  integrity: "sha384-f0j56i/85T2+bZ9Y5sSaw7lvxHImEr3LuncAm2tNkfvJdhfcNBPj7ES//QWvXCYC"
};
let heicConverterPromise = null;

function loadHeicConverter() {
  heicConverterPromise ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    const fail = () => {
      script.remove();
      heicConverterPromise = null;
      reject(new Error("The HEIC converter could not be loaded."));
    };
    script.src = heicConverter.src;
    script.integrity = heicConverter.integrity;
    script.crossOrigin = "anonymous";
    script.onload = () => (window.HeicTo ? resolve(window.HeicTo) : fail());
    script.onerror = fail;
    document.head.append(script);
  });
  return heicConverterPromise;
}

function proofError(message) {
  const error = new Error(message);
  error.userMessage = message;
  return error;
}

async function convertHeicProof(blob) {
  // Safari and some phones decode HEIC themselves.
  const native = await encodeJpeg(blob);
  if (native) return native;
  try {
    const convert = await loadHeicConverter();
    return await convert({ blob, type: "image/jpeg", quality: 0.85 });
  } catch (error) {
    console.error("Could not convert the HEIC photo.", error);
    throw proofError("This HEIC photo could not be converted. Take a screenshot of it, or set your camera to JPEG, then try again.");
  }
}

// Returns a (usually much smaller) JPEG File for images, or the original file for PDFs, GIFs and on any failure.
async function compressReceiptImage(file, options = {}) {
  if (!["image/jpeg", "image/png", "image/webp"].includes(String(file.type || "").toLowerCase())) return file;
  const best = await encodeJpeg(file, options);
  if (!best || best.size >= file.size) return file;
  const base = (file.name || "receipt").split(/[\\/]/).pop().replace(/\.[^.]*$/, "")
    .replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80) || "receipt";
  return new File([best], `${base}.jpg`, { type: "image/jpeg", lastModified: Date.now() });
}

// One preparation path for entry proofs and support attachments: the real type comes from the bytes,
// never from the name or the type Android reports.
async function prepareProofFile(file, onStatus = () => {}) {
  if (file.size > maxProofInputBytes) {
    throw proofError("This file is too large to process. Choose a smaller photo or a screenshot.");
  }
  onStatus("Reading the selected file…");
  let buffer;
  try {
    // Copy the bytes into memory right away: Android content:// handles can become invalid later.
    buffer = await readProofFileBuffer(file);
  } catch (error) {
    console.error("Could not read the selected file.", error);
    throw proofError("Could not read this file. If it is stored in the cloud (Google Photos, Samsung Cloud), download it to your phone first, or take a screenshot of it.");
  }
  if (!buffer.byteLength) throw proofError("The selected file is empty or could not be read. Please try again.");

  const bytes = new Uint8Array(buffer);
  let mime = detectProofMime(bytes);
  let blob = new Blob([buffer], { type: mime ?? "image/heic" });
  if (!mime && isHeicProof(bytes)) {
    onStatus("Converting HEIC photo…");
    blob = await convertHeicProof(blob);
    mime = "image/jpeg";
  }
  if (!mime) throw proofError("This file type is not supported. Choose a photo (JPG, PNG, WebP, HEIC) or a PDF.");
  if (mime === "application/pdf" && blob.size > maxPdfProofBytes) throw proofError("PDF files can be up to 5 MB.");

  let name = file.name || "proof";
  if (["image/jpeg", "image/png", "image/webp"].includes(mime)) {
    onStatus("Optimizing image…");
    const source = new File([blob], name, { type: mime });
    let compressed = await compressReceiptImage(source);
    // A phone that is short of memory may still manage a smaller canvas.
    if (compressed.size > maxProofBytes) compressed = await compressReceiptImage(source, { maxDimension: 800 });
    if (compressed !== source) {
      blob = compressed;
      mime = "image/jpeg";
      name = compressed.name;
    }
  }
  if (blob.size > maxProofBytes) throw proofError("The proof is larger than the 8 MB limit.");
  return { blob: new Blob([await readProofFileBuffer(blob)], { type: mime }), mime, name: ensureProofFileName(name, mime) };
}

// Stored files are only signed and opened when somebody clicks: nothing is downloaded (egress) just by listing.
async function openStoredAttachment(path, button) {
  const popup = window.open("", "_blank");
  if (popup) popup.opener = null;
  button.disabled = true;
  try {
    const { data, error } = await supabaseClient.storage
      .from("support-attachments")
      .createSignedUrl(path, 300);
    if (error) throw error;
    if (popup) popup.location.href = data.signedUrl;
    else window.open(data.signedUrl, "_blank", "noopener");
  } catch (error) {
    popup?.close();
    console.error("Could not open the stored file.", error);
    showToast(t("Could not open the file: {error}", { error: authErrorMessage(error) }));
  } finally {
    button.disabled = false;
  }
}

function createAttachmentButton(path, label) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "proof-link-button";
  button.textContent = label;
  button.addEventListener("click", () => openStoredAttachment(path, button));
  return button;
}

async function acceptPlanProofFile(index, file) {
  const draft = getPlanProofDraft(index);
  draft.hint = "";
  try {
    const prepared = await prepareProofFile(file, message => setPlanProofStatus(index, t(message)));
    releasePlanProofFile(draft);
    draft.blob = prepared.blob;
    draft.mime = prepared.mime;
    draft.size = prepared.blob.size;
    draft.name = prepared.name;
    if (prepared.mime.startsWith("image/")) {
      try {
        draft.objectUrl = URL.createObjectURL(draft.blob);
      } catch (error) {
        console.warn("URL.createObjectURL failed; using a data URL preview.", error);
        draft.dataUrl = await readBlobAs(draft.blob, "readAsDataURL");
      }
    }
    setPlanProofStatus(index, t("Proof ready. Tap “Send proof and request entry”."), "success");
  } catch (error) {
    console.error("Could not prepare the selected proof file.", error);
    setPlanProofStatus(index, error.userMessage
      ? t(error.userMessage)
      : t("Could not read the selected file: {error}", { error: authErrorMessage(error) }), "error");
  }
}

// Mobile networks drop often: a transient failure is retried, and "already exists" on a retry means the
// first attempt did arrive.
async function uploadAttachment(path, blob, mime) {
  for (let attempt = 1; ; attempt += 1) {
    let failure;
    try {
      const { error } = await supabaseClient.storage
        .from("support-attachments")
        .upload(path, blob, { contentType: mime, upsert: false });
      failure = error;
    } catch (error) {
      failure = error;
    }
    if (!failure) return;
    const message = String(failure.message ?? "");
    const status = String(failure.statusCode ?? failure.status ?? "");
    if (attempt > 1 && (status === "409" || /already exists|duplicate/i.test(message))) return;
    const transient = failure instanceof TypeError || Number(status) >= 500
      || /failed to fetch|network|load failed|timeout/i.test(message);
    if (attempt >= 3 || !transient) throw failure;
    console.warn(`Upload attempt ${attempt} failed; retrying.`, failure);
    await new Promise(resolve => setTimeout(resolve, attempt * 1500));
  }
}

function describeProofUploadError(error) {
  const message = String(error?.message ?? "");
  if (error instanceof TypeError || /failed to fetch|networkerror|network request failed|load failed/i.test(message)) {
    return t("Network error while uploading. Check your connection and try again; your photo was kept.");
  }
  if (/payload too large|exceeded the maximum|too large|413/i.test(message) || error?.statusCode === "413") {
    return t("The proof is larger than the 8 MB limit.");
  }
  if (/row-level security|not authorized|unauthorized|forbidden|permission|jwt/i.test(message)
      || ["401", "403"].includes(String(error?.statusCode))) {
    return t("Permission denied while uploading the proof. Sign in again and retry; your photo was kept.");
  }
  return t("Could not upload proof: {error}", { error: authErrorMessage(error) });
}

function renderBoard(index) {
  const level = levels[index];
  const table = boardState.tables[index];
  const entryPoints = formatPoints(level.amount);
  const centers = table.centers;
  const activeIdx = Math.min(Math.max(Number(table.activeCenterIndex) || 0, 0), centers.length - 1);
  const activeCenter = centers[activeIdx];
  const centerBeneficiary = activeCenter.centerUser || t("Awaiting assignment");
  const centerBeneficiaryId = activeCenter.centerId;
  const giftsReceivedCount = Number(activeCenter.giftsReceivedCount ?? table.giftsReceivedCount ?? 0);

  const positionsHtml = Array.from({ length: boardPositionCount }, (_, positionIndex) => {
    const slot = activeCenter.positions?.[positionIndex] ?? {
      placeNumber: positionIndex + 1,
      username: "",
      isCurrentUser: false,
      status: "available"
    };
    const participant = slot.username || "";
    const isCurrentUser = slot.isCurrentUser === true;
    const statusMeta = getPositionStatusMeta(participant ? slot.status : "available");

    return `<li class="demo-board-place ${statusMeta.cssClass} ${isCurrentUser ? "current-member-position" : ""}">
      <div class="demo-place-heading">
        <strong>${t("Place #{number}", { number: positionIndex + 1 })}${isCurrentUser ? ` · ${t("Your position")}` : ""}</strong>
        <span>${formatNumber(entryPoints)}</span>
      </div>
      <div class="demo-place-status">
        <span class="position-status-tag ${statusMeta.cssClass}">${statusMeta.label}</span>
        <strong>${participant ? `<span data-i18n-ignore>@${escapeHtml(participant)}</span>` : ""}</strong>
      </div>
    </li>`;
  }).join("");

  const tenPositionsSection = `<section class="ten-positions-board" aria-label="${t("10 Gift Positions")}">
    <div class="demo-number-heading">
      <h4>CENTER ${activeCenter.centerNumber} · ${t("10 Gift Positions")}</h4>
      <span>${t("{count}/10 validated donors", { count: activeCenter.validatedDonors })} · ${t("Cycle {number}", { number: activeCenter.cycleNumber })}</span>
    </div>
    <ol class="demo-board-places ten-positions-grid">${positionsHtml}</ol>
  </section>`;

  const joinSection = `<section class="demo-join-board">
    <h4>${t("Join this board")}</h4>
    <p>${t("Multiple wallet addresses are supported. Choose your token and network, enter a valid address for that network, and add a proof so your request can be reviewed.")}</p>
    ${renderMemberEntryProgress(table)}
    ${renderPlanAttachment(index)}
  </section>`;

  grid.innerHTML = `<article class="level-card active-level demo-board-card">
    <div class="demo-board-heading">
      <div>
        <span class="level-label">✧&nbsp; ${escapeHtml(level.name)}</span>
        <h3>CENTER ${activeCenter.centerNumber} · ${t("10 positions")} &amp; FIFO</h3>
      </div>
      <button class="button demo-back-button" type="button" data-back-demo-tables>←&nbsp; ${t("Back to tables")}</button>
    </div>
    ${joinSection}
    ${renderParallelCentersOverview(table)}
    <section class="demo-beneficiary" aria-label="${t("BENEFICIARY AT THE CENTER")}">
      <span>${t("BENEFICIARY AT THE CENTER")} · CENTER ${activeCenter.centerNumber}</span>
      <strong data-i18n-ignore>${escapeHtml(centerBeneficiary)}</strong>
      <small class="beneficiary-unique-id" data-i18n-ignore>${t("Unique ID")}: ${escapeHtml(centerBeneficiaryId)}</small>
      <p>${t("Gifts received")}: <strong>${giftsReceivedCount}</strong></p>
    </section>
    <div class="demo-board-summary" role="status">
      <span>${t("{count}/10 positions filled", { count: activeCenter.entriesThisCycle })}</span>
      <span>${t("Gifts received")}: ${giftsReceivedCount}</span>
    </div>
    ${tenPositionsSection}
    ${renderMemberPanel(table)}
    ${renderFifoQueueSection(table)}
    <details class="demo-history">
      <summary>${t("Activity history ({count})", { count: table.history.length })}</summary>
      ${renderBoardHistory(table)}
    </details>
  </article>`;
  hydratePlanProofCard(index);
}

grid.addEventListener("click", async event => {
  const proofInput = event.target.closest("[data-plan-proof-file]");
  if (proofInput) {
    openProofPicker(proofInput);
    return;
  }
  const selectCenterButton = event.target.closest("[data-select-center]");
  if (selectCenterButton && boardState.activeBoardIndex !== null) {
    const centerIdx = Number(selectCenterButton.dataset.selectCenter);
    const activeTable = boardState.tables[boardState.activeBoardIndex];
    if (activeTable && Number.isInteger(centerIdx) && centerIdx >= 0 && centerIdx < parallelCenterCount) {
      activeTable.activeCenterIndex = centerIdx;
      renderBoard(boardState.activeBoardIndex);
      grid.querySelector(`[data-select-center="${centerIdx}"]`)?.focus();
    }
    return;
  }
  const copyPlanAddressButton = event.target.closest("[data-copy-plan-address]");
  if (copyPlanAddressButton) {
    const copyCard = copyPlanAddressButton.closest(".plan-proof-card");
    const copyWallet = copyCard ? planPaymentWallet(planProofIndex(copyCard)) : "";
    if (!copyWallet) return;
    try {
      await navigator.clipboard.writeText(copyWallet);
      showToast(t("Address copied to clipboard."));
    } catch (error) {
      console.error("Could not copy the plan payment address.", error);
      showToast(t("Could not copy payment address."));
    }
    return;
  }
  const sendPlanAttachmentButton = event.target.closest("[data-send-plan-attachment]");
  if (sendPlanAttachmentButton) {
    submitPlanAttachment(Number(sendPlanAttachmentButton.dataset.sendPlanAttachment), sendPlanAttachmentButton);
    return;
  }
  const openButton = event.target.closest("[data-open-demo-board]");
  if (openButton) {
    const index = Number(openButton.dataset.openDemoBoard);
    boardState.activeBoardIndex = index;
    boardState.tables[index].activeCenterIndex = getNextOpenCenterIndex(boardState.tables[index].centers);
    recordPlanActivity(index, "plan_selected").catch(error => {
      console.error("Could not record selected plan.", error);
      showToast(t("Could not record plan activity: {error}", { error: authErrorMessage(error) }));
    });
    renderTables();
    grid.querySelector("[data-back-demo-tables]")?.focus();
    return;
  }
  if (event.target.closest("[data-back-demo-tables]")) {
    const previousBoardIndex = boardState.activeBoardIndex;
    boardState.activeBoardIndex = null;
    renderTables();
    grid.querySelector(`[data-open-demo-board="${previousBoardIndex}"]`)?.focus();
  }
});

async function handlePlanProofSelection(event) {
  const fileInput = event.target.closest("[data-plan-proof-file]");
  if (!fileInput) return;
  const proofCard = fileInput.closest(".plan-proof-card");
  const index = planProofIndex(proofCard);
  const file = fileInput.files?.[0];
  // A cancelled picker (empty selection) or the duplicate "input"/"change" pair must not clear the draft.
  if (!file || fileInput.dataset.busy === "1") return;
  closeProofPicker();
  fileInput.dataset.busy = "1";
  try {
    await acceptPlanProofFile(index, file);
  } finally {
    try { fileInput.value = ""; } catch { /* some WebViews forbid resetting the value */ }
    delete fileInput.dataset.busy;
    endPlanProofPicker();
  }
}

grid.addEventListener("change", handlePlanProofSelection);
grid.addEventListener("cancel", event => {
  const input = event.target.closest?.("[data-plan-proof-file]");
  if (!input) return;
  if (input.dataset.proofSource === "camera") showCameraHint();
  closeProofPicker();
  endPlanProofPicker();
}, true);
grid.addEventListener("input", event => {
  if (event.target.closest("[data-plan-proof-file]")) handlePlanProofSelection(event);
});

grid.addEventListener("change", event => {
  const select = event.target.closest?.("[data-plan-payment-option]");
  if (!select) return;
  const proofCard = select.closest(".plan-proof-card");
  const index = planProofIndex(proofCard);
  const draft = getPlanProofDraft(index);
  const next = CRYPTO.parseKey(select.value);
  if (!next) return;
  // An address typed for another network family (0x... vs T...) is never carried over.
  if (CRYPTO.family(next.network) !== CRYPTO.family(planPaymentOption(index).network)) {
    draft.address = "";
    proofCard.querySelector("[data-plan-usdt-address]").value = "";
  }
  draft.option = next.key;
  setPlanProofStatus(index, t("Option changed to {token} on {network}. This wallet only works on that network: check it before you send.", {
    token: next.token, network: CRYPTO.networkLabel(next.network)
  }));
});

grid.addEventListener("input", event => {
  const addressInput = event.target.closest("[data-plan-usdt-address]");
  if (!addressInput) return;
  const proofCard = addressInput.closest(".plan-proof-card");
  const index = planProofIndex(proofCard);
  getPlanProofDraft(index).address = addressInput.value;
  if (getPlanProofDraft(index).statusKind === "error") setPlanProofStatus(index, "");
  updatePlanProofButton(proofCard);
});

// Preview fallback: if the blob URL fails in a WebView, retry once with a data URL.
grid.addEventListener("error", async event => {
  const image = event.target;
  if (!(image instanceof HTMLImageElement) || !image.matches("[data-plan-proof-image]") || image.dataset.fallbackTried) return;
  image.dataset.fallbackTried = "1";
  const proofCard = image.closest(".plan-proof-card");
  const draft = getPlanProofDraft(planProofIndex(proofCard));
  if (!draft.blob) return;
  try {
    draft.dataUrl = draft.dataUrl || await readBlobAs(draft.blob, "readAsDataURL");
    image.src = draft.dataUrl;
  } catch (error) {
    console.error("Could not build a fallback preview for the proof image.", error);
  }
}, true);

document.addEventListener("trustgift-language-change", renderTables);

const body = document.body;
const dashboardView = document.querySelector("#dashboard-view");
const joinView = document.querySelector("#join-view");
const signinView = document.querySelector("#signin-view");
const pageViews = {
  home: dashboardView,
  dashboard: dashboardView,
  gifts: document.querySelector("#gifts-view"),
  referrals: document.querySelector("#referrals-view"),
  leaderboard: document.querySelector("#leaderboard-view"),
  support: document.querySelector("#support-view"),
  payments: document.querySelector("#payments-view"),
  security: document.querySelector("#security-view"),
  profile: document.querySelector("#profile-view"),
  join: joinView,
  signin: signinView,
  "password-recovery": document.querySelector("#password-recovery-view"),
  "password-reset": document.querySelector("#password-reset-view"),
  terms: document.querySelector("#terms-view"),
  privacy: document.querySelector("#privacy-view")
};
const publicRoutes = new Set(["payments", "security", "leaderboard", "join", "signin", "password-recovery", "password-reset", "terms", "privacy"]);
const toast = document.querySelector(".toast");
const referralCodeInput = document.querySelector('[name="referralCode"]');
const referralFromUrl = new URLSearchParams(location.search).get("ref");
let pendingSupportInviteToken = new URLSearchParams(location.search).get("support_invite");
let passwordRecoveryRedirect = new URLSearchParams(location.hash.slice(1)).get("type") === "recovery"
  || new URLSearchParams(location.search).get("type") === "recovery";
let supportInviteAttemptedFor = null;
if (pendingSupportInviteToken && !location.hash) location.hash = "#join";
if (referralFromUrl) {
  referralCodeInput.value = referralFromUrl.trim().toUpperCase();
  if (!location.hash) location.hash = "#join";
}

let supabaseClient = null;
let schemaReady = false;
let currentUser = null;
let boardsLoadedForUserId = null;
let authReady = false;
let currentProfile = null;
let toastTimer;
let authRedirectUrl = "";
let referralsCache = [];
let selectedSupportThreadId = null;
let tierAvailability = null;
let spotlightShakenFor = null;
renderTables();

function isSupportAgent() {
  return currentUser?.app_metadata?.support_agent === true;
}

function isTrustGiftAdmin() {
  return currentUser?.app_metadata?.trustgift_admin === true;
}

function canManageSupportInbox() {
  return isSupportAgent() || isTrustGiftAdmin();
}

function showToast(message) {
  toast.textContent = message;
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), 2600);
}

function renderRoute() {
  // The administrator console lives in its own page; old admin hashes are forwarded to it.
  if (/^#(admin-tools|admin-panel|support-admin)(\/|$)/.test(location.hash) && currentUser && canManageSupportInbox()) {
    location.replace("admin.html");
    return;
  }
  const requestedRoute = location.hash.slice(1);
  const isSectionAnchor = Boolean(requestedRoute)
    && !Object.hasOwn(pageViews, requestedRoute)
    && Boolean(document.getElementById(requestedRoute));
  let route = isSectionAnchor
    ? "home"
    : Object.hasOwn(pageViews, requestedRoute)
      ? requestedRoute
      : currentUser ? "dashboard" : "signin";
  if (!currentUser && !publicRoutes.has(route)) route = "signin";
  if (authReady && requestedRoute && route !== requestedRoute
      && (!isSectionAnchor || route === "signin")) {
    const redirectUrl = new URL(window.location.href);
    redirectUrl.hash = route;
    window.history.replaceState(null, "", redirectUrl.toString());
  }
  const isJoin = route === "join";
  const isSignin = route === "signin";
  Object.values(pageViews).forEach(view => {
    view.hidden = true;
  });
  pageViews[route].hidden = false;

  body.classList.toggle("view-dashboard", route === "home" || route === "dashboard");
  body.classList.toggle("auth-view", isJoin || isSignin || route === "password-recovery" || route === "password-reset");
  body.classList.toggle("authenticated", Boolean(currentUser));
  body.classList.toggle("support-agent", isSupportAgent());
  body.classList.toggle("trustgift-admin", isTrustGiftAdmin());
  // Staff only get a discreet link that opens the separate admin console in a new tab.
  document.querySelector("#admin-console-link").hidden = !canManageSupportInbox();
  document.querySelector("#nav-menu-public").hidden = Boolean(currentUser);
  document.querySelector("#nav-menu-member").hidden = !currentUser;
  document.querySelector("#support-invite-notice").hidden = !(isJoin && pendingSupportInviteToken);
  const titles = {
    home: "TrustGift",
    dashboard: "TrustGift — Member area",
    gifts: "Gifts & rewards — TrustGift",
    referrals: "My referrals — TrustGift",
    leaderboard: "Top sponsors — TrustGift",
    support: "Support — TrustGift",
    profile: "My profile — TrustGift",
    payments: "Payments — TrustGift",
    security: "Security — TrustGift",
    join: "Join TrustGift",
    signin: "Sign in — TrustGift",
    "password-recovery": "Reset your password — TrustGift",
    "password-reset": "Choose a new password — TrustGift",
    terms: "Terms of Use — TrustGift",
    privacy: "Privacy Policy — TrustGift"
  };
  document.title = t(titles[route]);
  document.querySelectorAll(".main-nav a[href^='#']").forEach(link => {
    link.classList.toggle("active", link.getAttribute("href") === `#${route}`);
  });
  document.querySelector(".main-nav").classList.remove("open");
  document.querySelector(".menu-toggle").setAttribute("aria-expanded", "false");
  if (!isSectionAnchor) window.scrollTo(0, 0);
}

document.addEventListener("trustgift-language-change", () => {
  renderRoute();
  loadActiveRouteData().catch(error => {
    console.error("Could not reload this page after changing language.", error);
    showToast(`Could not load page data: ${authErrorMessage(error)}`);
  });
});

window.addEventListener("hashchange", () => {
  renderRoute();
  loadActiveRouteData().catch(error => {
    console.error("Could not load this page's data.", error);
    showToast(`Could not load page data: ${authErrorMessage(error)}`);
  });
});
renderRoute();

function setAuthStatus(id, message) {
  document.querySelector(`#${id}`).textContent = message;
}

function isEmailRateLimitError(error) {
  return error?.status === 429
    || error?.code === "over_email_send_rate_limit"
    || /rate limit|too many requests|security purposes/i.test(error?.message ?? "");
}

function authErrorMessage(error) {
  if (isEmailRateLimitError(error)) {
    return t("Too many confirmation e-mails were requested in a short time (e-mail rate limit exceeded). Please wait a few minutes before trying again, or contact support.");
  }
  if (error?.code === "23505" || /duplicate key|already registered/i.test(error?.message ?? "")) {
    return "That username or e-mail is already in use.";
  }
  if (/referral code is invalid/i.test(error?.message ?? "")) {
    return "That referral code was not found. Check it and try again.";
  }
  return error?.message || "An unexpected authentication error occurred.";
}

function setSignedOutView() {
  currentUser = null;
  currentProfile = null;
  resetLocalBoardsState();
  renderDashboardSummary();
  body.classList.remove("authenticated");
  document.querySelector("#welcome-heading").textContent = "Welcome to TrustGift";
  document.querySelector("#profile-full-name").textContent = "Guest";
  document.querySelector("#profile-username").textContent = "Not signed in";
  document.querySelector("#referral-link").textContent = "Sign in to view your referral link";
  document.querySelector("#referrals-link").textContent = "Sign in to view your invite link";
  document.querySelector("#dashboard-directs").textContent = "—";
  referralProgressCache = [];
  renderReferralNetwork();
  referralCommissions = null;
  renderReferralCommissions();
  referralPayouts = null;
  renderReferralPayouts();
  memberNotifications = [];
  renderMemberNotifications();
  stopMemberNotificationsLive();
  document.querySelector("#referrals-code").textContent = "—";
  document.querySelector("#referrals-paid").textContent = "0";
  document.querySelector("#referrals-awaiting-payment").textContent = "0";
  document.querySelector("#gifts-referral-count").textContent = "0";
  document.querySelector("#referrals-total").textContent = "0";
  document.querySelector("#referrals-active").textContent = "0";
  document.querySelector("#referrals-inactive").textContent = "0";
  document.querySelector("#profile-private-details").textContent = "Sign in to view your email and invite code.";
  document.querySelector("#profile-info-status").textContent = "";
  document.querySelector("#profile-info-form").reset();
  document.querySelector("#profile-contact-form").reset();
  document.querySelector("#profile-contact-status").textContent = "";
  document.querySelector("#leaderboard-opt-in").checked = false;
  referralsCache = [];
  resetLocalBoardsState();
  selectedSupportThreadId = null;
  profileMethods.length = 0;
  renderProfileMethods();
}

async function loadProfile(user) {
  const { data: profile, error } = await supabaseClient
    .from("profiles")
    .select("id, username, first_name, last_name, country, referral_code, leaderboard_opt_in")
    .eq("id", user.id)
    .single();
  if (error) throw error;

  const [
    { data: referralStats, error: referralStatsError },
    { data: referrals, error: referralsError },
    { data: referralProgress, error: referralProgressError },
    { data: contacts, error: contactsError },
    { data: methods, error: methodsError }
  ] = await Promise.all([
    supabaseClient.rpc("my_referral_stats"),
    supabaseClient.rpc("my_referrals"),
    supabaseClient.rpc("my_referral_progress"),
    supabaseClient.from("profile_contacts").select("*").eq("user_id", user.id).maybeSingle(),
    supabaseClient.from("member_payment_methods")
      .select("id, method_type, currency, display_label, status, is_default")
      .eq("user_id", user.id)
      .eq("method_type", "crypto")
      .order("created_at")
  ]);
  if (referralStatsError) throw referralStatsError;
  if (referralsError) throw referralsError;
  if (referralProgressError) throw referralProgressError;
  if (contactsError) throw contactsError;
  if (methodsError) throw methodsError;

  currentProfile = profile;
  const totalReferrals = referralStats?.[0]?.total_referrals ?? 0;
  const activeReferrals = referralStats?.[0]?.active_referrals ?? 0;
  document.querySelector("#welcome-heading").textContent = `Good to see you again, ${profile.first_name}`;
  document.querySelector("#profile-full-name").textContent = `${profile.first_name} ${profile.last_name}`;
  document.querySelector("#profile-username").textContent = `@${profile.username}`;
  document.querySelector(".member-account strong").textContent = `@${profile.username}`;
  document.querySelector(".member-account small").textContent = profile.referral_code;
  document.querySelector("#dashboard-directs").textContent = String(totalReferrals);
  renderDashboardSummary();
  document.querySelector("#gifts-referral-count").textContent = String(activeReferrals);
  document.querySelector("#milestone-count").textContent = String(activeReferrals);
  document.querySelector("#referrals-total").textContent = String(totalReferrals);
  document.querySelector("#referrals-active").textContent = String(activeReferrals);
  document.querySelector("#referrals-inactive").textContent = String(totalReferrals - activeReferrals);
  referralsCache = referrals ?? [];
  referralProgressCache = referralProgress ?? [];
  renderReferralNetwork();
  loadReferralCommissions();
  loadReferralPayouts();
  loadTeamPerformance();
  loadCryptoWallets();
  loadMemberNotifications();
  saveMemberLanguage();
  document.querySelector("#profile-info-form").elements.firstName.value = profile.first_name;
  document.querySelector("#profile-info-form").elements.lastName.value = profile.last_name;
  document.querySelector("#profile-info-form").elements.username.value = profile.username;
  document.querySelector("#profile-country").value = profile.country;
  document.querySelector("#leaderboard-opt-in").checked = profile.leaderboard_opt_in;
  const contactForm = document.querySelector("#profile-contact-form");
  contactForm.elements.phoneCountry.value = contacts?.phone_country_code ?? "+1";
  contactForm.elements.phone.value = contacts?.phone_number ?? "";
  contactForm.elements.whatsappCountry.value = contacts?.whatsapp_country_code ?? "+1";
  contactForm.elements.whatsapp.value = contacts?.whatsapp_number ?? "";
  applyCountryDialCode(contactForm, profile.country, { keepFilledNumbers: true });
  profileMethods.splice(0, profileMethods.length, ...(methods ?? []));
  renderProfileMethods();
  document.querySelector("#profile-private-details").textContent = `${user.email || ""} · Invite code ${profile.referral_code}`;

  const referralUrl = buildPublicAppUrl({ ref: profile.referral_code }, "join");
  document.querySelector("#referral-link").textContent = referralUrl.toString();
  document.querySelector("#referrals-link").textContent = referralUrl.toString();
  document.querySelector("#referrals-code").textContent = profile.referral_code;
  const shareText = `${t("Join me on TrustGift:")} ${referralUrl.toString()}`;
  document.querySelector("#referrals-share-whatsapp").href = `https://wa.me/?text=${encodeURIComponent(shareText)}`;
  document.querySelector("#referrals-share-native").hidden = !navigator.share;
}

async function applySession(session) {
  if (!session?.user) {
    setSignedOutView();
    renderRoute();
    await loadActiveRouteData();
    return;
  }

  if (currentUser?.id !== session.user.id) {
    resetLocalBoardsState();
  }
  currentUser = session.user;
  body.classList.add("authenticated");
  renderDashboardSummary();
  renderRoute();
  showBoardsSkeleton();
  try {
    await loadProfile(session.user);
    await loadBoardsState();
    await loadActiveRouteData();
    await redeemSupportInvitation();
  } catch (error) {
    console.error("Could not load the signed-in profile.", error);
    showToast(t("Could not load your profile: {error}", { error: authErrorMessage(error) }));
  } finally {
    // Never leave the loading placeholders on screen if loading failed half-way.
    if (grid.querySelector(".boards-skeleton")) grid.replaceChildren();
  }
}

// Shimmer placeholders while the boards load, so the screen never flashes empty.
function showBoardsSkeleton() {
  if (grid.children.length) return;
  grid.innerHTML = Array.from({ length: 3 }, () => `<div class="boards-skeleton" aria-hidden="true">
    <span class="skeleton skeleton-line short"></span>
    <span class="skeleton skeleton-line"></span>
    <span class="skeleton skeleton-line"></span>
    <span class="skeleton skeleton-block"></span>
  </div>`).join("");
}

async function throwSupportFunctionError(error) {
  if (error?.context instanceof Response) {
    let responseBody = null;
    try {
      responseBody = await error.context.clone().json();
    } catch (parseError) {
      console.warn("Could not parse the support invitation error response.", parseError);
    }
    if (typeof responseBody?.error === "string") throw new Error(responseBody.error);
  }
  throw error;
}

async function redeemSupportInvitation() {
  if (!pendingSupportInviteToken || !currentUser || !currentUser.email_confirmed_at
      || supportInviteAttemptedFor === currentUser.id) return;

  supportInviteAttemptedFor = currentUser.id;
  try {
    const { data, error } = await supabaseClient.functions.invoke("support-invitations", {
      body: { action: "redeem", token: pendingSupportInviteToken }
    });
    if (error) await throwSupportFunctionError(error);
    if (data?.ok !== true) throw new Error("The support invitation could not be verified.");

    const { data: refreshed, error: refreshError } = await supabaseClient.auth.refreshSession();
    if (refreshError) throw refreshError;
    currentUser = refreshed.session?.user ?? currentUser;
    pendingSupportInviteToken = null;
    const cleanUrl = new URL(window.location.href);
    cleanUrl.searchParams.delete("support_invite");
    window.history.replaceState(null, "", cleanUrl.toString());
    // The refreshed token carries the new role, so the admin / support menus appear right away.
    renderRoute();
    if (isTrustGiftAdmin()) {
      showToast(t("Administrator access activated. Use “Open Admin Console” in the menu."));
    } else if (isSupportAgent()) {
      showToast(t("Support access activated. Use “Open Admin Console” in the menu."));
    } else {
      showToast(t("Support access activated."));
    }
    await loadActiveRouteData();
    showSupportInviteBanner("");
  } catch (error) {
    console.error("Could not redeem the support invitation.", error);
    // Allow a retry (button or next session load) and keep the error on screen until it is read.
    supportInviteAttemptedFor = null;
    showSupportInviteBanner(t("Could not activate support access: {error}", { error: authErrorMessage(error) }));
  }
}

function showSupportInviteBanner(message) {
  const banner = document.querySelector("#support-invite-banner");
  banner.hidden = !message;
  banner.querySelector("[data-invite-message]").textContent = message;
}

document.querySelector("#support-invite-banner").addEventListener("click", event => {
  if (event.target.closest("[data-invite-retry]")) {
    showSupportInviteBanner("");
    redeemSupportInvitation();
  } else if (event.target.closest("[data-invite-dismiss]")) {
    showSupportInviteBanner("");
  }
});

const CONNECTION_ERROR = "Could not connect. Check your internet connection and try again.";
let supabaseReady = false;
let supabaseSchemaMissing = false;
let supabaseStarting = null;
let recoveryListenerAdded = false;

function startSupabase() {
  supabaseStarting ??= initializeSupabase().finally(() => {
    if (!supabaseReady) supabaseStarting = null;
  });
  return supabaseStarting;
}

// Resolves to true once sign-in, sign-up and password recovery can run. Waits for a slow connection
// and starts over after a failed one.
async function waitForSupabase(timeoutMs = 45000) {
  if (supabaseReady) return true;
  let timer;
  await Promise.race([startSupabase(), new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
  clearTimeout(timer);
  return supabaseReady;
}

// Keeps a submit button disabled and labelled while the connection is being established.
async function connectForSubmit(button) {
  if (supabaseReady) return true;
  const label = button.textContent;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  button.textContent = t("Connecting…");
  try {
    return await waitForSupabase();
  } finally {
    button.textContent = label;
    button.removeAttribute("aria-busy");
  }
}

async function initializeSupabase() {
  supabaseSchemaMissing = false;
  const config = window.TRUSTGIFT_SUPABASE_CONFIG;
  if (!config?.url || !config?.publishableKey || !config?.siteUrl) {
    const message = "Supabase is not configured. Add its project URL, publishable key, and public site URL to supabase-config.js.";
    setAuthStatus("signup-status", message);
    setAuthStatus("signin-status", message);
    return;
  }

  try {
    const publicSiteUrl = new URL(config.siteUrl);
    if (publicSiteUrl.protocol !== "https:" || ["localhost", "127.0.0.1", "::1"].includes(publicSiteUrl.hostname)) {
      throw new Error("The Supabase email redirect must use the public HTTPS site URL.");
    }
    authRedirectUrl = buildPublicAppUrl(
      pendingSupportInviteToken ? { support_invite: pendingSupportInviteToken } : {}
    ).toString();

    supabaseClient = await ensureSupabaseClient(8000, { detectSessionInUrl: true });
    if (!supabaseClient) throw new Error("supabase-js could not be loaded");
    if (!recoveryListenerAdded) {
      recoveryListenerAdded = true;
      supabaseClient.auth.onAuthStateChange(event => {
        if (event === "PASSWORD_RECOVERY") passwordRecoveryRedirect = true;
      });
    }

    const health = await fetch(`${config.url.replace(/\/+$/, "")}/auth/v1/health`, {
      headers: { apikey: config.publishableKey }
    });
    if (!health.ok) throw new Error(`Supabase returned HTTP ${health.status}`);

    const [
      { data: workflowsReady, error: workflowsError },
      { data: supportManagementReady, error: supportManagementError }
    ] = await Promise.all([
      supabaseClient.rpc("member_workflows_ready"),
      supabaseClient.rpc("support_agent_management_ready")
    ]);
    if (workflowsError || workflowsReady !== true
        || supportManagementError || supportManagementReady !== true) {
      console.error("Supabase is reachable, but required migrations are not ready.", {
        workflowsError,
        supportManagementError
      });
      setAuthStatus("signup-status", "Supabase is reachable, but required database migrations are missing. Run all SQL migrations before creating accounts.");
      setAuthStatus("signin-status", "Supabase is reachable, but required database migrations are missing. Run all SQL migrations before signing in.");
      supabaseSchemaMissing = true;
      return;
    }
    schemaReady = true;

    const { data, error } = await supabaseClient.auth.getSession();
    if (error) throw error;
    authReady = true;
    await applySession(data.session);
    if (passwordRecoveryRedirect) {
      passwordRecoveryRedirect = false;
      location.hash = "#password-reset";
    }
    setAuthStatus("signup-status", "Supabase is connected and the database schema is ready.");
    setAuthStatus("signin-status", "Sign-in is handled by Supabase Auth.");

    supabaseClient.auth.onAuthStateChange((event, session) => {
      window.setTimeout(() => {
        if (event === "PASSWORD_RECOVERY") location.hash = "#password-reset";
        applySession(session).catch(error => {
          console.error("Could not update the signed-in profile.", error);
          showToast(t("Could not load your profile: {error}", { error: authErrorMessage(error) }));
        });
      }, 0);
    });
    supabaseReady = true;
    startSignupFeed();
  } catch (error) {
    console.error("Could not initialize Supabase.", error);
    setAuthStatus("signup-status", t(CONNECTION_ERROR));
    setAuthStatus("signin-status", t(CONNECTION_ERROR));
  }
}

startSupabase();

document.querySelector(".menu-toggle").addEventListener("click", event => {
  const nav = document.querySelector(".main-nav");
  nav.classList.toggle("open");
  event.currentTarget.setAttribute("aria-expanded", String(nav.classList.contains("open")));
});

document.querySelector(".copy-button").addEventListener("click", async event => {
  const referralLink = document.querySelector("#referral-link").textContent;
  if (!currentProfile) {
    showToast("Sign in to get your personal referral link.");
    return;
  }
  try {
    await navigator.clipboard.writeText(referralLink);
    event.currentTarget.innerHTML = "✓&nbsp; Copied";
    showToast("Referral link copied to clipboard.");
  } catch {
    showToast(referralLink);
  }
});

document.querySelector(".back-to-top").addEventListener("click", () => window.scrollTo({ top: 0, behavior: "smooth" }));
document.querySelectorAll(".language").forEach(button => button.addEventListener("click", () => {
  window.TRUSTGIFT_I18N?.setLanguage(button.dataset.lang);
  updateNetworkWarning();
}));

const paymentTabs = document.querySelectorAll("#payments .payment-tab");
const paymentOptions = document.querySelector("#payment-options");
const cryptoFields = document.querySelector("#crypto-fields");
const paymentNetwork = document.querySelector("#payment-network");
const cryptoAddress = document.querySelector("#crypto-address");
const networkWarning = document.querySelector("#network-warning");
let selectedPaymentCurrency = "USDT";

// Fills a network <select> with the networks that exist for the token (USDT: 4, USDC: 3).
// The current network is kept when the new token supports it, otherwise the first one is used.
function fillNetworkSelect(select, token) {
  const previous = select.value;
  const networks = CRYPTO.optionsForToken(token).map(option => option.network);
  select.replaceChildren(...networks.map(network => {
    const option = document.createElement("option");
    option.value = network;
    option.textContent = CRYPTO.networkLabel(network);
    return option;
  }));
  select.value = networks.includes(previous) ? previous : networks[0];
}

function updateNetworkWarning() {
  const network = CRYPTO.networkLabel(paymentNetwork.value);
  networkWarning.textContent = t("Send only {currency} over {network}. A transfer on another network may be lost.", {
    currency: selectedPaymentCurrency,
    network
  }) + " " + t("Each token and network has its own wallet address: never mix them.");
  cryptoAddress.placeholder = CRYPTO.family(paymentNetwork.value) === "tron" ? "T..." : "0x...";
}

function updatePaymentFields() {
  const selectedChoice = document.querySelector("#payment-options .choice.selected");
  selectedPaymentCurrency = selectedChoice?.textContent.includes("USDC") ? "USDC" : "USDT";
  fillNetworkSelect(paymentNetwork, selectedPaymentCurrency);
  updateNetworkWarning();
}

updatePaymentFields();

paymentTabs.forEach(button => button.addEventListener("click", () => {
  paymentTabs.forEach(tab => tab.classList.toggle("active", tab === button));
  updatePaymentFields();
}));

document.querySelectorAll("#payment-options .choice").forEach(button => button.addEventListener("click", () => {
  document.querySelectorAll("#payment-options .choice").forEach(choice => choice.classList.toggle("selected", choice === button));
  document.querySelectorAll("#payment-options .choice").forEach(choice => choice.setAttribute("aria-pressed", String(choice === button)));
  selectedPaymentCurrency = button.textContent.includes("USDC") ? "USDC" : "USDT";
  fillNetworkSelect(paymentNetwork, selectedPaymentCurrency);
  updateNetworkWarning();
}));

paymentNetwork.addEventListener("change", () => {
  // A 0x... address typed for an EVM network is never kept for TRON, and the other way round.
  if (cryptoAddress.value && !CRYPTO.isValidAddress(paymentNetwork.value, cryptoAddress.value.trim())) {
    cryptoAddress.value = "";
  }
  updateNetworkWarning();
});

function isValidCryptoAddress(network, address) {
  return CRYPTO.isValidAddress(network, address);
}

document.querySelector(".secondary-copy").addEventListener("click", async event => {
  if (!currentProfile) {
    showToast("Sign in to get your personal referral link.");
    return;
  }
  try {
    await navigator.clipboard.writeText(document.querySelector("#referrals-link").textContent);
    event.currentTarget.textContent = "✓ Copied";
    showToast("Referral link copied to clipboard.");
  } catch {
    showToast("Could not copy the referral link.");
  }
});

// ---------------------------------------------------------------------------------------------
// Localised notification text. The database stores English text plus structured metadata; the
// milestone and referral notifications are rendered from that metadata in the member's language.
// ---------------------------------------------------------------------------------------------
const NOTIFICATION_ICONS = {
  board_progress: "📈",
  referral_registered: "👥",
  referral_payment_confirmed: "✅",
  entry_approved: "🎉",
  next_tier_available: "🚀",
  referral_payout_paid: "💸"
};

function notificationCopy(item) {
  const meta = item?.metadata && typeof item.metadata === "object" ? item.metadata : {};
  const planName = meta.plan_key ? String(meta.plan_key).charAt(0).toUpperCase() + String(meta.plan_key).slice(1) : "";
  if (item?.type === "board_progress" && Number.isFinite(Number(meta.remaining))) {
    const remaining = Number(meta.remaining);
    return {
      title: t("Board progress"),
      body: remaining === 0
        ? t("Your {plan} board is complete: all 10 positions are filled.", { plan: planName })
        : remaining === 1
          ? t("1 person left to complete the {plan} board.", { plan: planName })
          : t("{count} people left to complete the {plan} board.", { count: remaining, plan: planName })
    };
  }
  if (item?.type === "referral_registered" && meta.username) {
    return {
      title: t("A new member joined your team"),
      body: t("@{username} signed up with your referral link.", { username: String(meta.username) })
    };
  }
  if (item?.type === "referral_payment_confirmed" && meta.username) {
    return {
      title: t("A referral payment was confirmed"),
      body: t("@{username}'s payment was confirmed. {done} of {size} toward your next payout.", {
        username: String(meta.username),
        done: Number(meta.batch_progress ?? 0),
        size: Number(meta.batch_size ?? 6)
      })
    };
  }
  return { title: t(item?.title ?? ""), body: t(item?.body ?? "") };
}

// ---------------------------------------------------------------------------------------------
// Board progress tracker: one card per board the member takes part in, from the real board state.
// ---------------------------------------------------------------------------------------------
const formatUsdAmount = value => `$${Number(value).toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

function renderProgressTracker() {
  const list = document.querySelector("#progress-tracker-list");
  if (!list) return;
  list.replaceChildren();
  const ready = Boolean(currentUser && schemaReady && boardsLoadedForUserId === currentUser.id);
  const bars = [];
  if (ready) {
    levels.forEach((level, index) => {
      const table = boardState.tables[index];
      const member = table.member;
      const queueNumber = member?.queueNumber ?? null;
      const inQueue = queueNumber !== null && queueNumber !== undefined;
      const confirmed = table.myEntryRequest?.status === "confirmed";
      if (!(table.isCurrentCenter || inQueue || table.myPosition || confirmed)) return;

      const center = (table.isCurrentCenter && table.centers.find(item => item.isCurrentCenter)) || memberCenterFor(table);
      const filled = Math.max(0, Math.min(boardPositionCount, center?.entriesThisCycle ?? 0));
      const remaining = boardPositionCount - filled;
      let state = "completed";
      if (table.isCurrentCenter) state = filled >= boardPositionCount ? "ready" : "filling";
      else if (inQueue) state = "in_queue";
      const stateLabels = {
        in_queue: t("In queue"), filling: t("Filling"), ready: t("Ready"), completed: t("Completed")
      };

      const card = document.createElement("article");
      card.className = `progress-tracker-card state-${state}`;
      const head = document.createElement("header");
      const name = document.createElement("h3");
      name.textContent = level.name;
      const badge = document.createElement("span");
      badge.className = `tracker-badge tracker-badge-${state}`;
      badge.textContent = stateLabels[state];
      head.append(name, badge);

      const counters = document.createElement("div");
      counters.className = "tracker-counters";
      const filledText = document.createElement("strong");
      filledText.className = "tracker-filled";
      filledText.textContent = t("{filled} / {total} positions filled", { filled, total: boardPositionCount });
      counters.append(filledText);
      if (inQueue) {
        const queue = document.createElement("span");
        queue.className = "tracker-queue";
        queue.textContent = t("Queue position #{number}", { number: queueNumber });
        counters.append(queue);
      }

      const track = document.createElement("div");
      track.className = "tracker-bar";
      track.setAttribute("role", "progressbar");
      track.setAttribute("aria-valuemin", "0");
      track.setAttribute("aria-valuemax", String(boardPositionCount));
      track.setAttribute("aria-valuenow", String(filled));
      track.setAttribute("aria-label", `${level.name}: ${filled} / ${boardPositionCount}`);
      const fill = document.createElement("span");
      fill.className = "tracker-bar-fill";
      fill.style.setProperty("--p", "0");
      track.append(fill);
      bars.push([fill, filled / boardPositionCount]);

      const left = document.createElement("p");
      left.className = "tracker-left";
      left.textContent = remaining === 0
        ? t("Board complete — ready to receive")
        : remaining === 1
          ? t("1 person left to complete this board and receive")
          : t("{count} people left to complete this board and receive", { count: remaining });

      card.append(head, counters, track, left);

      const money = document.createElement("dl");
      money.className = "tracker-money";
      if (Number.isFinite(table.entryAmount) && remaining > 0) {
        const dt = document.createElement("dt");
        dt.textContent = t("Still to be contributed");
        const dd = document.createElement("dd");
        dd.textContent = formatUsdAmount(remaining * table.entryAmount);
        money.append(dt, dd);
      }
      if (Number.isFinite(table.centerReward) && table.centerReward > 0) {
        const dt = document.createElement("dt");
        dt.textContent = t("Payout when complete");
        const dd = document.createElement("dd");
        dd.textContent = formatUsdAmount(table.centerReward);
        money.append(dt, dd);
      }
      if (money.childElementCount) card.append(money);
      list.append(card);
    });
  }
  if (!list.childElementCount) {
    const empty = document.createElement("p");
    empty.className = "empty-copy";
    empty.textContent = ready ? t("Join a board to follow your progress here.") : t("Sign in to view your progress.");
    list.append(empty);
  }
  requestAnimationFrame(() => requestAnimationFrame(() => {
    bars.forEach(([fill, ratio]) => fill.style.setProperty("--p", String(ratio)));
  }));
}

// ---------------------------------------------------------------------------------------------
// My Team: KPIs + direct referrals from get_my_team_performance() (usernames, dates, status only).
// ---------------------------------------------------------------------------------------------
let teamPerformance = null;

async function loadTeamPerformance() {
  if (!supabaseClient || !currentUser) return;
  try {
    const { data, error } = await supabaseClient.rpc("get_my_team_performance");
    if (error) throw error;
    teamPerformance = data;
  } catch (error) {
    // Migration 20261220020000 not applied yet: the section just shows its empty state.
    console.error("Could not load the team.", error);
    teamPerformance = null;
  }
  renderTeamPerformance();
}

function renderTeamPerformance() {
  const kpis = document.querySelector("#team-kpis");
  const batch = document.querySelector("#team-batch");
  const list = document.querySelector("#team-list");
  if (!kpis || !batch || !list) return;
  kpis.replaceChildren();
  batch.replaceChildren();
  list.replaceChildren();
  if (!teamPerformance) {
    const empty = document.createElement("li");
    empty.className = "empty-copy";
    empty.textContent = t("Sign in to view your team.");
    list.append(empty);
    return;
  }
  const team = teamPerformance;
  [
    [t("Total referrals"), team.total_referrals],
    [t("Confirmed referrals"), team.confirmed_referrals],
    [t("Pending referrals"), team.pending_referrals]
  ].forEach(([label, value]) => {
    const tile = document.createElement("div");
    tile.className = "team-kpi";
    const number = document.createElement("strong");
    number.textContent = String(Number(value ?? 0));
    const caption = document.createElement("span");
    caption.textContent = label;
    tile.append(number, caption);
    kpis.append(tile);
  });

  const size = Number(team.batch_size ?? 6);
  const done = Number(team.batch_progress ?? 0);
  const label = document.createElement("p");
  label.className = "team-batch-label";
  label.textContent = t("{done} / {size} confirmed — {left} left to unlock “Request my payment”", {
    done, size, left: Number(team.batch_remaining ?? size - done)
  });
  const track = document.createElement("div");
  track.className = "tracker-bar";
  track.setAttribute("role", "progressbar");
  track.setAttribute("aria-valuemin", "0");
  track.setAttribute("aria-valuemax", String(size));
  track.setAttribute("aria-valuenow", String(done));
  track.setAttribute("aria-label", t("Next payout batch"));
  const fill = document.createElement("span");
  fill.className = "tracker-bar-fill";
  fill.style.setProperty("--p", "0");
  track.append(fill);
  batch.append(label, track);
  requestAnimationFrame(() => requestAnimationFrame(() => fill.style.setProperty("--p", String(size ? done / size : 0))));

  const members = Array.isArray(team.members) ? team.members : [];
  if (!members.length) {
    const empty = document.createElement("li");
    empty.className = "empty-copy";
    empty.textContent = t("No referrals yet. Share your link to build your team.");
    list.append(empty);
    return;
  }
  const statusLabels = { registered: t("Registered"), pending_proof: t("Pending proof"), confirmed: t("Confirmed") };
  members.forEach(member => {
    const row = document.createElement("li");
    row.className = "team-member";
    const who = document.createElement("strong");
    who.dataset.i18nIgnore = "";
    who.textContent = `@${member.username}`;
    const when = document.createElement("small");
    when.textContent = formatTimestamp(new Date(member.joined_at).getTime());
    const status = document.createElement("span");
    const key = statusLabels[member.status] ? member.status : "registered";
    status.className = `tracker-badge team-status-${key}`;
    status.textContent = statusLabels[key];
    row.append(who, when, status);
    if (member.plan_name) {
      const plan = document.createElement("span");
      plan.className = "team-plan";
      plan.dataset.i18nIgnore = "";
      plan.textContent = member.plan_name;
      row.append(plan);
    }
    list.append(row);
  });
}

document.querySelector("#team-copy-link")?.addEventListener("click", async event => {
  const button = event.currentTarget;
  const link = document.querySelector("#referral-link")?.textContent ?? "";
  if (!currentProfile || !link.startsWith("http")) {
    showToast(t("Sign in to get your personal referral link."));
    return;
  }
  try {
    await navigator.clipboard.writeText(link);
    showToast(t("Referral link copied to clipboard."));
    button.classList.add("copied");
    setTimeout(() => button.classList.remove("copied"), 1800);
  } catch {
    showToast(link);
  }
});
let referralProgressCache = [];
let referralProgressFilter = "all";

// "My referral commissions": the RPC only ever returns the signed-in member's own rows.
let referralCommissions = null;
const formatCommission = value => `$${Number(value ?? 0).toFixed(2)}`;

// In-app notifications (payment proof reminders): a banner with a button to the upload area and a "mark as read".
let memberNotifications = [];

function renderMemberNotifications() {
  const container = document.querySelector("#member-notifications");
  if (!container) return;
  container.replaceChildren();
  container.hidden = !memberNotifications.length;
  // Board progress notifications live in the bell only (up to ten per cycle would flood the banner).
  memberNotifications.filter(item => item.type !== "board_progress").forEach(notification => {
    const card = document.createElement("article");
    card.className = "member-notification";
    card.dataset.notificationId = notification.id;
    const text = document.createElement("div");
    const title = document.createElement("strong");
    const copy = notificationCopy(notification);
    title.textContent = copy.title;
    const body = document.createElement("p");
    body.textContent = copy.body;
    text.append(title, body);
    const actions = document.createElement("div");
    actions.className = "member-notification-actions";
    const go = document.createElement("button");
    go.type = "button";
    go.className = "button";
    const isPayout = notification.type === "referral_payout_paid";
    const isApproved = notification.type === "entry_approved";
    const isNextTier = notification.type === "next_tier_available";
    const isTeam = notification.type === "referral_registered" || notification.type === "referral_payment_confirmed";
    go.dataset.notificationAction = isPayout ? "payments" : isNextTier ? "board" : isTeam ? "team" : "upload";
    go.textContent = isPayout ? t("View my payment") : isNextTier ? t("Open the available board") : isTeam ? t("View my team") : isApproved ? t("View my boards") : t("Upload my payment proof");
    const read = document.createElement("button");
    read.type = "button";
    read.className = "button secondary-copy";
    read.dataset.notificationAction = "read";
    read.textContent = t("Mark as read");
    actions.append(go, read);
    card.append(text, actions);
    container.append(card);
  });
}

async function loadMemberNotifications() {
  try {
    const { data, error } = await supabaseClient.rpc("get_my_unread_notifications");
    if (error) throw error;
    memberNotifications = data ?? [];
  } catch (error) {
    // Migration 20261216050000 not applied yet: no banner.
    console.error("Could not load notifications.", error);
    memberNotifications = [];
  }
  renderMemberNotifications();
  loadBell();
  loadTierAvailability();
  startMemberNotificationsLive();
}

// Next-tier spotlight: the board the administrator announced (unread admin alert) gets a light sweep and a
// short attention shake. The target board comes from the database (get_my_tier_availability_state).

async function loadTierAvailability() {
  try {
    const { data, error } = await supabaseClient.rpc("get_my_tier_availability_state");
    if (error) throw error;
    tierAvailability = data;
  } catch (error) {
    // Migration 20261220000000 not applied yet: no spotlight.
    console.warn("Could not load the tier availability state.", error);
    tierAvailability = null;
  }
  applyBoardSpotlight();
}

function applyBoardSpotlight() {
  grid.querySelectorAll(".board-available-spotlight").forEach(card => {
    card.classList.remove("board-available-spotlight", "board-attention-shake");
    card.querySelector(".board-spotlight-tag")?.remove();
  });
  const planKey = tierAvailability?.unread_notification ? tierAvailability.available_plan_key : null;
  if (!planKey || boardState.activeBoardIndex !== null) return;
  const index = levels.findIndex(level => level.key === planKey);
  const card = grid.querySelectorAll(".level-card")[index];
  if (!card || card.classList.contains("locked")) return;
  card.classList.add("board-available-spotlight");
  const tag = document.createElement("span");
  tag.className = "board-spotlight-tag";
  tag.textContent = t("Available for you");
  card.querySelector(".level-meta")?.append(tag);
  // One short shake per notification (not on every re-render), then only the calm light sweep remains.
  const noteId = tierAvailability.unread_notification.id;
  if (spotlightShakenFor !== noteId) {
    spotlightShakenFor = noteId;
    card.classList.add("board-attention-shake");
    card.addEventListener("animationend", event => {
      if (event.animationName === "board-attention-shake") card.classList.remove("board-attention-shake");
    });
  }
}

// Notification bell: the member's recent notifications (read and unread) with an unread badge.
let bellItems = [];
let memberNotificationsChannel = null;
let memberNotificationsPoll = null;
let knownNotificationIds = null;

function renderBell() {
  const unread = bellItems.filter(item => !item.is_read).length;
  const badge = document.querySelector("#bell-badge");
  if (!badge) return;
  badge.hidden = unread === 0;
  badge.textContent = unread > 9 ? "9+" : String(unread);
  const list = document.querySelector("#bell-list");
  list.replaceChildren();
  if (!bellItems.length) {
    const empty = document.createElement("li");
    empty.className = "bell-empty";
    empty.textContent = t("No notifications yet.");
    list.append(empty);
    return;
  }
  bellItems.forEach(item => {
    const row = document.createElement("li");
    row.className = `bell-item${item.is_read ? "" : " unread"}`;
    row.dataset.bellId = item.id;
    const copy = notificationCopy(item);
    const icon = document.createElement("span");
    icon.className = `bell-type-icon bell-type-${item.type}`;
    icon.setAttribute("aria-hidden", "true");
    icon.textContent = NOTIFICATION_ICONS[item.type] ?? "🔔";
    const content = document.createElement("div");
    content.className = "bell-item-content";
    const title = document.createElement("strong");
    title.textContent = copy.title;
    const text = document.createElement("p");
    text.textContent = copy.body;
    const when = document.createElement("small");
    when.textContent = formatTimestamp(new Date(item.created_at).getTime());
    content.append(title, text, when);
    if (!item.is_read) {
      const mark = document.createElement("button");
      mark.type = "button";
      mark.className = "bell-read";
      mark.textContent = t("Mark as read");
      content.append(mark);
    }
    row.append(icon, content);
    list.append(row);
  });
}

async function loadBell() {
  try {
    const { data, error } = await supabaseClient.rpc("get_my_notifications");
    if (error) throw error;
    bellItems = data ?? [];
    // Pop-up for notifications that arrived while the page was open (not for the first load).
    if (knownNotificationIds) {
      const fresh = bellItems.filter(item => !item.is_read && !knownNotificationIds.has(item.id));
      fresh.forEach(item => showToast(`${NOTIFICATION_ICONS[item.type] ?? "🔔"} ${notificationCopy(item).title}`));
      if (fresh.some(item => item.type === "referral_registered" || item.type === "referral_payment_confirmed")) loadTeamPerformance();
      if (fresh.length) document.querySelector("#bell-toggle")?.classList.add("fx-ring");
      if (fresh.some(item => item.type === "entry_approved")) document.dispatchEvent(new CustomEvent("trustgift:entry-approved"));
    }
    knownNotificationIds = new Set(bellItems.map(item => item.id));
  } catch (error) {
    console.error("Could not load the notification bell.", error);
    bellItems = [];
  }
  renderBell();
}

function stopMemberNotificationsLive() {
  if (memberNotificationsChannel) supabaseClient?.removeChannel(memberNotificationsChannel);
  memberNotificationsChannel = null;
  clearInterval(memberNotificationsPoll);
  memberNotificationsPoll = null;
  knownNotificationIds = null;
  tierAvailability = null;
  bellItems = [];
  renderBell();
}

function startMemberNotificationsLive() {
  if (memberNotificationsPoll || !currentUser || !supabaseClient) return;
  const refresh = () => { loadMemberNotifications(); };
  try {
    memberNotificationsChannel = supabaseClient
      .channel(`member-notifications-${currentUser.id}`)
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "member_notifications", filter: `user_id=eq.${currentUser.id}` }, refresh)
      .subscribe();
  } catch (error) {
    console.warn("Realtime notifications unavailable; polling instead.", error);
  }
  memberNotificationsPoll = setInterval(refresh, 60000);
}

const bellToggle = document.querySelector("#bell-toggle");
const bellPanel = document.querySelector("#bell-panel");
bellToggle?.addEventListener("click", () => {
  bellPanel.hidden = !bellPanel.hidden;
  bellToggle.setAttribute("aria-expanded", String(!bellPanel.hidden));
});
document.addEventListener("click", event => {
  if (bellPanel && !bellPanel.hidden && !event.target.closest("#notification-bell")) {
    bellPanel.hidden = true;
    bellToggle.setAttribute("aria-expanded", "false");
  }
});
document.querySelector("#bell-list")?.addEventListener("click", async event => {
  const row = event.target.closest("[data-bell-id]");
  const item = row && bellItems.find(entry => entry.id === row.dataset.bellId);
  if (!item || item.is_read) return;
  item.is_read = true;
  renderBell();
  const { error } = await supabaseClient.rpc("mark_my_notification_read", { p_notification_id: item.id });
  if (error) console.error("Could not mark the notification as read.", error);
  memberNotifications = memberNotifications.filter(entry => entry.id !== item.id);
  renderMemberNotifications();
  loadTierAvailability();
});
document.querySelector("#bell-mark-all")?.addEventListener("click", async () => {
  bellItems.forEach(item => { item.is_read = true; });
  renderBell();
  const { error } = await supabaseClient.rpc("mark_all_my_notifications_read");
  if (error) console.error("Could not mark all notifications as read.", error);
  memberNotifications = [];
  renderMemberNotifications();
  loadTierAvailability();
});

// Quick pop-up each time someone signs up (only a masked username and the country are published).
const signupPopupQueue = [];
let signupPopupBusy = false;
let signupFeedChannel = null;

function showNextSignupPopup() {
  const popup = document.querySelector("#signup-popup");
  if (signupPopupBusy || !signupPopupQueue.length || !popup) return;
  signupPopupBusy = true;
  const item = signupPopupQueue.shift();
  popup.textContent = item.country
    ? t("{user} from {country} just joined TrustGift", { user: item.masked_username, country: item.country })
    : t("{user} just joined TrustGift", { user: item.masked_username });
  popup.classList.add("show");
  setTimeout(() => {
    popup.classList.remove("show");
    setTimeout(() => { signupPopupBusy = false; showNextSignupPopup(); }, 400);
  }, 4000);
}

function startSignupFeed() {
  if (signupFeedChannel || !supabaseClient) return;
  try {
    signupFeedChannel = supabaseClient
      .channel("signup-feed")
      .on("postgres_changes", { event: "INSERT", schema: "public", table: "signup_announcements" }, payload => {
        if (signupPopupQueue.length < 3) signupPopupQueue.push(payload.new);
        showNextSignupPopup();
      })
      .subscribe();
  } catch (error) {
    console.warn("Signup feed unavailable.", error);
  }
}

function saveMemberLanguage() {
  const language = window.TRUSTGIFT_I18N?.getLanguage?.();
  if (!currentUser || !supabaseClient || !language) return;
  supabaseClient.rpc("set_my_preferred_language", { p_language: language })
    .then(({ error }) => { if (error) console.error("Could not save the language preference.", error); });
}

document.querySelector("#member-notifications")?.addEventListener("click", async event => {
  const button = event.target.closest("[data-notification-action]");
  if (!button) return;
  const card = button.closest("[data-notification-id]");
  if (button.dataset.notificationAction === "payments") {
    (document.querySelector("#referral-payments") ?? card).scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  if (button.dataset.notificationAction === "board") {
    const target = grid.querySelector(".board-available-spotlight") ?? grid;
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    target.querySelector("[data-open-demo-board]")?.focus({ preventScroll: true });
    return;
  }
  if (button.dataset.notificationAction === "team") {
    (document.querySelector("#team-section") ?? card).scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  if (button.dataset.notificationAction === "upload") {
    (document.querySelector("#levels-grid") ?? card).scrollIntoView({ behavior: "smooth", block: "start" });
    return;
  }
  button.disabled = true;
  try {
    const { error } = await supabaseClient.rpc("mark_my_notification_read", { p_notification_id: card.dataset.notificationId });
    if (error) throw error;
    memberNotifications = memberNotifications.filter(item => item.id !== card.dataset.notificationId);
    renderMemberNotifications();
    loadTierAvailability();
  } catch (error) {
    console.error("Could not mark the notification as read.", error);
    button.disabled = false;
    showToast(t("Could not update the notification."));
  }
});

document.addEventListener("trustgift-language-change", () => {
  renderMemberNotifications();
  saveMemberLanguage();
});

async function loadReferralCommissions() {
  try {
    const { data, error } = await supabaseClient.rpc("get_my_referral_commissions");
    if (error) throw error;
    referralCommissions = data;
  } catch (error) {
    console.warn("Could not load referral commissions.", error);
    referralCommissions = { error: true };
  }
  renderReferralCommissions();
}

function renderReferralCommissions() {
  const panel = document.querySelector("#commissions-panel");
  if (!panel) return;
  const data = referralCommissions && !referralCommissions.error ? referralCommissions : null;
  document.querySelector("#commissions-count").textContent = String(data?.total_referrals_count ?? 0);
  document.querySelector("#commissions-total").textContent = formatCommission(data?.total_commission_amount);

  const fill = (selector, title, rows, buildRow, emptyText) => {
    const box = document.querySelector(selector);
    box.replaceChildren();
    const heading = document.createElement("h3");
    heading.textContent = t(title);
    box.append(heading);
    if (!rows.length) {
      const empty = document.createElement("p");
      empty.className = "empty-copy";
      empty.textContent = t(referralCommissions?.error ? "Could not load your commissions. Try again later." : emptyText);
      box.append(empty);
      return;
    }
    rows.forEach(item => box.append(buildRow(item)));
  };
  const row = (name, detail, amount) => {
    const article = document.createElement("article");
    article.className = "commission-row";
    const identity = document.createElement("div");
    const strong = document.createElement("strong");
    strong.dataset.i18nIgnore = "";
    strong.textContent = `@${name}`;
    const small = document.createElement("small");
    small.dataset.i18nIgnore = "";
    small.textContent = detail;
    identity.append(strong, small);
    const value = document.createElement("span");
    value.className = "commission-amount";
    value.dataset.i18nIgnore = "";
    value.textContent = `+${formatCommission(amount)}`;
    article.append(identity, value);
    return article;
  };
  fill("#commissions-referrals", "Referred members and commission per member", data?.referrals ?? [],
    item => row(item.referred_username,
      `${item.entries} × ${t("confirmed entry")} · ${formatTimestamp(new Date(item.last_at).getTime())}`,
      item.commission_amount),
    "No referred member has been confirmed on the $15 board yet.");
  fill("#commissions-history", "Commission history", data?.commissions ?? [],
    item => row(item.referred_username,
      `${item.plan_key} · ${formatCommission(item.entry_amount)} × ${Math.round(item.commission_rate * 100)}% · ${formatTimestamp(new Date(item.created_at).getTime())}`,
      item.commission_amount),
    "No commission has been credited yet.");
}

// ---- Referral payments (batches of 6 referrals) ----
let referralPayouts = null;

async function loadReferralPayouts() {
  try {
    const { data, error } = await supabaseClient.rpc("get_my_referral_payouts");
    if (error) throw error;
    referralPayouts = data;
  } catch (error) {
    console.warn("Could not load referral payments.", error);
    referralPayouts = { error: true };
  }
  renderReferralPayouts();
}

function payoutStatusMeta(status) {
  if (status === "paid") return { label: t("Paid"), cssClass: "paid" };
  if (status === "requested") return { label: t("Pending"), cssClass: "requested" };
  return { label: t("Eligible"), cssClass: "eligible" };
}

function renderReferralPayouts() {
  const list = document.querySelector("#referral-payments-list");
  const progress = document.querySelector("#referral-payments-progress");
  if (!list || !progress) return;
  list.replaceChildren();
  const data = referralPayouts && !referralPayouts.error ? referralPayouts : null;
  if (!data) {
    progress.textContent = referralPayouts?.error ? t("Could not load your referral payments. Try again later.") : "";
    return;
  }
  const toward = Number(data.referrals_toward_next_batch ?? 0);
  progress.textContent = t("Referrals toward your next payment: {count}/6", { count: toward });
  if (!data.payouts.length) {
    const empty = document.createElement("p");
    empty.className = "empty-copy";
    empty.textContent = t("No payment yet. A payment becomes available for every 6 referrals confirmed on the $15 board.");
    list.append(empty);
    return;
  }
  data.payouts.forEach(item => {
    const meta = payoutStatusMeta(item.status);
    const card = document.createElement("article");
    card.className = "referral-payout-card";
    const head = document.createElement("div");
    head.className = "referral-payout-head";
    const amount = document.createElement("strong");
    amount.dataset.i18nIgnore = "";
    amount.textContent = formatCommission(item.amount_usd);
    const badge = document.createElement("span");
    badge.className = `referral-payout-badge ${meta.cssClass}`;
    badge.textContent = meta.label;
    head.append(amount, badge);
    const details = document.createElement("small");
    details.dataset.i18nIgnore = "";
    details.textContent = `${item.transaction_ref} · ${t("Batch {number}", { number: item.batch_number })} · ${item.referral_count} ${t("referrals")}`;
    card.append(head, details);
    if (item.paid_at) {
      const paid = document.createElement("small");
      paid.textContent = `${t("Paid on")}: ${formatTimestamp(new Date(item.paid_at).getTime())}`;
      card.append(paid);
    } else if (item.requested_at) {
      const requested = document.createElement("small");
      requested.textContent = `${t("Requested on")}: ${formatTimestamp(new Date(item.requested_at).getTime())}`;
      card.append(requested);
    }
    if (item.status === "eligible") {
      const request = document.createElement("button");
      request.type = "button";
      request.className = "button";
      request.dataset.payoutRequest = item.id;
      request.textContent = t("Request my payment");
      card.append(request);
    }
    if (item.status === "paid" && item.proof_storage_path) {
      const actions = document.createElement("div");
      actions.className = "referral-payout-actions";
      const view = document.createElement("button");
      view.type = "button";
      view.className = "button secondary-copy";
      view.dataset.payoutProof = item.proof_storage_path;
      view.dataset.payoutProofName = item.proof_file_name || "payment-proof";
      view.dataset.payoutProofMode = "view";
      view.textContent = t("View proof");
      const download = view.cloneNode(true);
      download.dataset.payoutProofMode = "download";
      download.textContent = t("Download proof");
      actions.append(view, download);
      card.append(actions);
    }
    list.append(card);
  });
}

document.querySelector("#referral-payments")?.addEventListener("click", async event => {
  const requestButton = event.target.closest("[data-payout-request]");
  if (requestButton) {
    requestButton.disabled = true;
    try {
      const { error } = await supabaseClient.rpc("request_referral_commission_payout", { p_payout_id: requestButton.dataset.payoutRequest });
      if (error) throw error;
      showToast(t("Payment requested. An administrator will process it."));
      await loadReferralPayouts();
    } catch (error) {
      console.error("Could not request the payment.", error);
      showToast(t("Could not request the payment: {message}", { message: error.message ?? "" }));
      requestButton.disabled = false;
    }
    return;
  }
  const proofButton = event.target.closest("[data-payout-proof]");
  if (!proofButton) return;
  // Open the tab synchronously so the popup blocker allows it, then point it at the signed URL.
  const viewing = proofButton.dataset.payoutProofMode === "view";
  const tab = viewing ? window.open("", "_blank") : null;
  proofButton.disabled = true;
  try {
    const { data, error } = await supabaseClient.storage
      .from("referral-payout-proofs")
      .createSignedUrl(proofButton.dataset.payoutProof, 120, viewing ? undefined : { download: proofButton.dataset.payoutProofName });
    if (error) throw error;
    if (viewing && tab) {
      tab.opener = null;
      tab.location.href = data.signedUrl;
    } else if (!viewing) {
      window.location.href = data.signedUrl;
    }
  } catch (error) {
    tab?.close();
    console.error("Could not open the payment proof.", error);
    showToast(t("Could not open the payment proof."));
  } finally {
    proofButton.disabled = false;
  }
});

function renderReferralNetwork() {
  const list = document.querySelector("#referral-list");
  if (!list) return;
  const query = (document.querySelector("#referral-search")?.value ?? "").trim().replace(/^@/, "").toLowerCase();
  const all = referralProgressCache;
  const paid = all.filter(item => item.payment_confirmed).length;
  document.querySelector("#referrals-paid").textContent = String(paid);
  document.querySelector("#referrals-awaiting-payment").textContent = String(all.length - paid);

  const rows = all.filter(item => {
    if (query && !String(item.username).toLowerCase().includes(query)) return false;
    if (referralProgressFilter === "entered") return item.is_joined_confirmed;
    if (referralProgressFilter === "paid") return item.payment_confirmed;
    if (referralProgressFilter === "awaiting") return !item.payment_confirmed;
    if (referralProgressFilter === "unconfirmed") return !item.is_joined_confirmed;
    return true;
  });
  list.replaceChildren();
  if (!rows.length) {
    const empty = document.createElement("p");
    empty.className = "empty-copy";
    empty.textContent = t(all.length ? "No invited members match this filter." : "No invited members yet. Share your referral link.");
    list.append(empty);
    return;
  }
  rows.forEach(item => {
    const row = document.createElement("article");
    row.className = "referral-progress-row";
    const identity = document.createElement("div");
    identity.className = "referral-progress-identity";
    const name = document.createElement("strong");
    name.dataset.i18nIgnore = "";
    name.textContent = `@${item.username}`;
    const when = document.createElement("small");
    when.textContent = `${t("Registered")}: ${formatTimestamp(new Date(item.joined_at).getTime())}`;
    identity.append(name, when);

    const entered = document.createElement("span");
    entered.className = `referral-badge ${item.is_joined_confirmed ? "ok" : "wait"}`;
    entered.textContent = item.is_joined_confirmed ? `✓ ${t("Joined · e-mail confirmed")}` : t("Awaiting confirmation");

    const payment = document.createElement("span");
    const status = ["confirmed", "pending", "rejected"].includes(item.entry_status) ? item.entry_status : "none";
    payment.className = `referral-badge pay-${status}`;
    payment.textContent = status === "confirmed" ? `✓ ${t("Payment confirmed")}`
      : status === "pending" ? t("Payment pending")
      : status === "rejected" ? t("Payment rejected")
      : t("No payment confirmed yet");
    row.append(identity, entered, payment);

    if (status === "confirmed") {
      const detail = document.createElement("small");
      detail.className = "referral-progress-detail";
      detail.dataset.i18nIgnore = "";
      detail.textContent = `${item.confirmed_plan_name} · ${formatNumber(item.confirmed_amount)}${item.payment_confirmed_at ? ` · ${formatTimestamp(new Date(item.payment_confirmed_at).getTime())}` : ""}`;
      row.append(detail);
    }
    list.append(row);
  });
}

document.querySelectorAll(".ref-filter").forEach(button => button.addEventListener("click", () => {
  referralProgressFilter = button.dataset.refFilter;
  document.querySelectorAll(".ref-filter").forEach(other => {
    other.classList.toggle("active", other === button);
    other.setAttribute("aria-pressed", String(other === button));
  });
  renderReferralNetwork();
}));
document.querySelector("#referral-search")?.addEventListener("input", renderReferralNetwork);
document.querySelector("#referrals-share-native")?.addEventListener("click", async () => {
  const link = document.querySelector("#referrals-link").textContent;
  if (!/^https?:/.test(link) || !navigator.share) return;
  try {
    await navigator.share({ title: "TrustGift", text: t("Join me on TrustGift:"), url: link });
  } catch {
    // Sharing cancelled by the member.
  }
});

const supportMessage = document.querySelector("#support-message");
const sendSupportMessage = document.querySelector("#send-support-message");
const supportAttachment = document.querySelector("#support-attachment");
const supportStatus = document.querySelector("#support-status");
const acceptedAttachmentTypes = ["image/jpeg", "image/png", "image/gif", "image/webp", "application/pdf"];

function createAttachmentId() {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();

  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

supportMessage.addEventListener("input", () => {
  sendSupportMessage.disabled = supportMessage.value.trim().length === 0 && !supportAttachment.files[0];
});

async function renderSupportMessages(container, messages, ownUserId) {
  container.replaceChildren();
  if (!messages.length) {
    const empty = document.createElement("p");
    empty.textContent = "No messages yet. Send your question to Support.";
    container.append(empty);
    return;
  }
  for (const message of messages) {
    const bubble = document.createElement("article");
    bubble.className = `chat-message${message.sender_id === ownUserId ? " own" : ""}`;
    if (message.body) {
      const bodyText = document.createElement("p");
      bodyText.textContent = message.body;
      bubble.append(bodyText);
    }
    if (message.attachment_path) {
      bubble.append(createAttachmentButton(message.attachment_path, message.attachment_name || t("Open attachment")));
    }
    const timestamp = document.createElement("small");
    timestamp.textContent = new Date(message.created_at).toLocaleString(
      window.TRUSTGIFT_I18N?.getLocale() ?? navigator.language
    );
    bubble.append(timestamp);
    container.append(bubble);
  }
  container.scrollTop = container.scrollHeight;
}

async function loadSupportThread() {
  if (!currentUser) {
    supportStatus.textContent = "Sign in to send a private message to Support.";
    document.querySelector("#chat-messages").replaceChildren();
    return;
  }
  const { data: thread, error: threadError } = await supabaseClient
    .from("support_threads")
    .select("id, status")
    .eq("user_id", currentUser.id)
    .in("status", ["open", "waiting"])
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (threadError) throw threadError;
  selectedSupportThreadId = thread?.id ?? null;
  if (!thread) {
    document.querySelector("#chat-messages").innerHTML = "";
    supportStatus.textContent = "Messages are private to you and authorized support agents.";
    return;
  }
  const { data: messages, error: messagesError } = await supabaseClient
    .from("support_messages")
    .select("id, sender_id, body, attachment_path, attachment_name, created_at")
    .eq("thread_id", thread.id)
    .order("created_at")
    .limit(100);
  if (messagesError) throw messagesError;
  await renderSupportMessages(document.querySelector("#chat-messages"), messages ?? [], currentUser.id);
  supportStatus.textContent = thread.status === "waiting"
    ? "Support has replied. Send a message if you need more help."
    : "Messages are private to you and authorized support agents.";
}

async function ensureSupportThread() {
  if (selectedSupportThreadId) return selectedSupportThreadId;
  const { data: existing, error: lookupError } = await supabaseClient
    .from("support_threads")
    .select("id")
    .eq("user_id", currentUser.id)
    .in("status", ["open", "waiting"])
    .limit(1)
    .maybeSingle();
  if (lookupError) throw lookupError;
  if (existing) {
    selectedSupportThreadId = existing.id;
    return existing.id;
  }
  const { data: created, error: createError } = await supabaseClient
    .from("support_threads")
    .insert({ user_id: currentUser.id })
    .select("id")
    .single();
  if (createError) throw createError;
  selectedSupportThreadId = created.id;
  return created.id;
}

async function submitPlanAttachment(index, button) {
  const draft = planProofDrafts[index];
  if (!draft?.blob || !levels[index] || draft.busy) return;
  const proofCard = getPlanProofCard(index);
  const usdtAddress = (proofCard?.querySelector("[data-plan-usdt-address]")?.value ?? draft.address).trim();
  const paymentOption = planPaymentOption(index);
  if (!planPaymentWallet(index)) {
    setPlanProofStatus(index, t("This option is not available yet. Choose another network."), "error");
    return;
  }
  if (!isValidReceivingAddress(index, usdtAddress)) {
    setPlanProofStatus(index, t("Enter a valid {token} address on {network}.", {
      token: paymentOption.token, network: CRYPTO.networkLabel(paymentOption.network)
    }), "error");
    proofCard?.querySelector("[data-plan-usdt-address]")?.focus();
    return;
  }
  if (!acceptedAttachmentTypes.includes(draft.mime) || draft.blob.size > maxProofBytes) {
    setPlanProofStatus(index, t("Choose a JPG, PNG, GIF, WebP or PDF file up to 8 MB."), "error");
    return;
  }
  if (!currentUser) {
    showToast(t("Sign in before submitting an entry request."));
    location.hash = "#signin";
    return;
  }
  if (!supabaseClient || !schemaReady) {
    setPlanProofStatus(index, t("Entry requests are unavailable until the database is configured."), "error");
    return;
  }

  draft.busy = true;
  setPlanProofStatus(index, t("Uploading proof and submitting entry request…"));
  let uploadedPath = null;
  let requestRecorded = false;
  let requestSubmissionStarted = false;
  try {
    const safeName = draft.name.replace(/[^A-Za-z0-9._-]/g, "_").slice(-120);
    uploadedPath = `${currentUser.id}/plan-${levels[index].key}/${createAttachmentId()}-${safeName}`;
    await uploadAttachment(uploadedPath, draft.blob, draft.mime);

    requestSubmissionStarted = true;
    const proofArguments = {
      p_plan_key: levels[index].key,
      p_attachment_path: uploadedPath,
      p_attachment_name: draft.name,
      p_attachment_mime: draft.mime,
      p_usdt_address: usdtAddress
    };
    let { data: requestId, error: requestError } = await supabaseClient.rpc("submit_plan_entry_proof", {
      ...proofArguments,
      p_payment_token: paymentOption.token,
      p_payment_network: paymentOption.network
    });
    // Database without the multi-network migration: only the original USDT BEP20 request exists.
    if (requestError?.code === "PGRST202" && paymentOption.key === CRYPTO.DEFAULT_KEY) {
      ({ data: requestId, error: requestError } = await supabaseClient.rpc("submit_plan_entry_proof", proofArguments));
    }
    if (requestError) throw requestError;
    if (typeof requestId !== "string" || !requestId) {
      throw new Error(t("Could not create an entry request."));
    }
    requestRecorded = true;
  } catch (error) {
    if (uploadedPath && requestSubmissionStarted && !requestRecorded) {
      try {
        const { data: proofRecord, error: lookupError } = await supabaseClient
          .from("plan_activity_events")
          .select("id")
          .eq("user_id", currentUser.id)
          .eq("plan_key", levels[index].key)
          .eq("event_type", "attachment_submitted")
          .eq("attachment_path", uploadedPath)
          .maybeSingle();
        if (lookupError) throw lookupError;
        requestRecorded = Boolean(proofRecord);
      } catch (lookupError) {
        console.error("Could not verify whether the plan proof request was recorded.", lookupError);
      }
    }
    if (uploadedPath && !requestSubmissionStarted && !requestRecorded) {
      const { error: cleanupError } = await supabaseClient.storage.from("support-attachments").remove([uploadedPath]);
      if (cleanupError) console.error("Could not clean up an unused plan attachment.", cleanupError);
    }
    console.error("Could not upload proof and submit a plan entry request.", error);
    if (!requestRecorded) {
      draft.busy = false;
      // The photo stays in the preview so the member can retry without taking another one.
      setPlanProofStatus(index, requestSubmissionStarted
        ? t("Could not confirm whether your request was recorded. The proof file was kept; refresh the admin queue before retrying: {error}", {
          error: authErrorMessage(error)
        })
        : describeProofUploadError(error), "error");
      return;
    }
  }
  draft.busy = false;
  releasePlanProofFile(draft);
  setPlanProofStatus(index, t("Proof uploaded. Your entry request is awaiting administrator review."), "success");
}

async function submitSupportMessage() {
  const message = supportMessage.value.trim();
  let file = supportAttachment.files[0];
  if (!currentUser) {
    showToast("Sign in before messaging Support.");
    location.hash = "#signin";
    return;
  }
  if (!message && !file) return;
  sendSupportMessage.disabled = true;
  let uploadedPath = null;
  let mimeType = null;
  try {
    if (file) {
      const prepared = await prepareProofFile(file, status => { supportStatus.textContent = t(status); });
      mimeType = prepared.mime;
      file = new File([prepared.blob], prepared.name, { type: prepared.mime });
    }
    supportStatus.textContent = "Sending securely…";
    const threadId = await ensureSupportThread();
    if (file) {
      const safeName = file.name.replace(/[^A-Za-z0-9._-]/g, "_").slice(-120);
      uploadedPath = `${currentUser.id}/${threadId}/${createAttachmentId()}-${safeName}`;
      await uploadAttachment(uploadedPath, file, mimeType);
    }
    const { error } = await supabaseClient.from("support_messages").insert({
      thread_id: threadId,
      sender_id: currentUser.id,
      body: message,
      attachment_path: uploadedPath,
      attachment_name: file?.name ?? null,
      attachment_mime: mimeType
    });
    if (error) throw error;
    supportMessage.value = "";
    supportAttachment.value = "";
    sendSupportMessage.disabled = true;
    await loadSupportThread();
  } catch (error) {
    if (uploadedPath) {
      const { error: cleanupError } = await supabaseClient.storage.from("support-attachments").remove([uploadedPath]);
      if (cleanupError) console.error("Could not clean up an unused support attachment.", cleanupError);
    }
    console.error("Could not send support message.", error);
    supportStatus.textContent = error.userMessage
      ? t(error.userMessage)
      : `Could not send message: ${authErrorMessage(error)}`;
    sendSupportMessage.disabled = false;
  }
}

sendSupportMessage.addEventListener("click", submitSupportMessage);
supportMessage.addEventListener("keydown", event => {
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
    event.preventDefault();
    submitSupportMessage();
  }
});

supportAttachment.addEventListener("change", event => {
  const file = event.currentTarget.files[0];
  supportStatus.textContent = file ? file.name : "";
  sendSupportMessage.disabled = supportMessage.value.trim().length === 0 && !event.currentTarget.files[0];
});

function renderLeaderboard(records) {
  const rows = document.querySelector("#leaderboard-rows");
  rows.replaceChildren();
  const hallOfFame = document.querySelector("#reward-leaderboard");
  hallOfFame.replaceChildren();
  if (!records.length) {
    const emptyRow = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 4;
    cell.className = "leaderboard-empty";
    cell.textContent = "No members have opted in to the ranking.";
    emptyRow.append(cell);
    rows.append(emptyRow);
    const emptyItem = document.createElement("li");
    emptyItem.className = "leaderboard-empty";
    emptyItem.textContent = "No members have opted in to the ranking.";
    hallOfFame.append(emptyItem);
    return;
  }
  records.forEach(record => {
    const positionNumber = Number(record.position);
    const row = document.createElement("tr");
    const position = document.createElement("td");
    position.className = positionNumber <= 3 ? "medal" : "";
    position.textContent = positionNumber === 1 ? "♛" : positionNumber <= 3 ? "♢" : `#${positionNumber}`;
    const username = document.createElement("td");
    username.dataset.i18nIgnore = "";
    username.textContent = `@${record.username}`;
    const country = document.createElement("td");
    country.textContent = `${window.TRUSTGIFT_COUNTRIES?.isoFor(record.country) ?? ""} ${record.country}`.trim();
    const referrals = document.createElement("td");
    referrals.textContent = `♧ ${record.active_referrals}`;
    row.append(position, username, country, referrals);
    rows.append(row);

    const listItem = document.createElement("li");
    const rank = document.createElement("span");
    rank.className = `rank-number ${positionNumber === 1 ? "gold" : positionNumber === 2 ? "silver" : "bronze"}`;
    rank.textContent = String(positionNumber);
    const identity = document.createElement("span");
    const listName = document.createElement("strong");
    listName.dataset.i18nIgnore = "";
    listName.textContent = `@${record.username}`;
    const listCountry = document.createElement("small");
    listCountry.textContent = record.country;
    identity.append(listName, listCountry);
    const count = document.createElement("strong");
    count.textContent = String(record.active_referrals);
    const countLabel = document.createElement("small");
    countLabel.textContent = "CONFIRMED REFERRALS";
    count.append(countLabel);
    listItem.append(rank, identity, count);
    hallOfFame.append(listItem);
  });
}

async function loadLeaderboard() {
  const { data, error } = await supabaseClient.rpc("public_leaderboard");
  if (error) throw error;
  renderLeaderboard(data ?? []);
}

// ---------------------------------------------------------------------------
// Admin analytics, clients entering list and settings
// ---------------------------------------------------------------------------
const ADMIN_SETTINGS_KEY = "trustgift.admin.settings.v1";
async function loadActiveRouteData() {
  if (!supabaseClient || !schemaReady) return;
  const route = location.hash.slice(1);
  if (route === "leaderboard") {
    await loadLeaderboard();
  } else if (route === "support" && currentUser) {
    await loadSupportThread();
  }
}

const profileInfoForm = document.querySelector("#profile-info-form");
profileInfoForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (!supabaseClient || !schemaReady || !currentUser) {
    document.querySelector("#profile-info-status").textContent = "Sign in and apply the database migration to save profile changes.";
    return;
  }
  const formData = new FormData(profileInfoForm);
  const changes = {
    first_name: String(formData.get("firstName")).trim(),
    last_name: String(formData.get("lastName")).trim(),
    country: String(formData.get("country")).trim(),
    leaderboard_opt_in: formData.get("leaderboardOptIn") === "on"
  };
  const saveButton = profileInfoForm.querySelector('button[type="submit"]');
  saveButton.disabled = true;
  document.querySelector("#profile-info-status").textContent = "Saving…";
  try {
    const { data: profile, error } = await supabaseClient
      .from("profiles")
      .update(changes)
      .eq("id", currentUser.id)
      .select("id, username, first_name, last_name, country, referral_code, leaderboard_opt_in")
      .single();
    if (error) throw error;
    currentProfile = profile;
    await loadProfile(currentUser);
    document.querySelector("#profile-info-status").textContent = "Profile updated.";
  } catch (error) {
    console.error("Could not save profile changes.", error);
    document.querySelector("#profile-info-status").textContent = `Could not save profile: ${authErrorMessage(error)}`;
  } finally {
    saveButton.disabled = false;
  }
});

// Guadeloupe (+590): the calling code is stored apart from the number, so the number must
// not repeat it, nor keep the French national leading 0 (0690 12 34 56 -> 690123456).
const CONTACT_FIELDS = [["phoneCountry", "phone"], ["whatsappCountry", "whatsapp"]];
const autoDialPrevious = new WeakMap();

function applyPhonePrefix(select, input) {
  const compact = input.value.replace(/[\s().-]/g, "");
  if (/^(\+|00)590/.test(compact)) select.value = "+590";
  if (select.value !== "+590" || !compact) return;
  input.value = compact
    .replace(/^(\+|00)590/, "")
    .replace(/^590(?=\d{9,10}$)/, "")
    .replace(/^0/, "");
}

function normalizeContactNumbers(form) {
  CONTACT_FIELDS.forEach(([select, input]) => applyPhonePrefix(form.elements[select], form.elements[input]));
}

// Applies the country's calling code, and restores the earlier choice when the member
// switches to another country without having changed the code themselves.
function applyCountryDialCode(form, country, { keepFilledNumbers = false } = {}) {
  const dial = window.TRUSTGIFT_COUNTRIES?.autoDialFor(country) ?? "";
  CONTACT_FIELDS.forEach(([selectName, inputName]) => {
    const select = form.elements[selectName];
    const input = form.elements[inputName];
    const applied = autoDialPrevious.get(select);
    autoDialPrevious.delete(select);
    if (keepFilledNumbers && input.value.trim()) return;
    if (dial) {
      autoDialPrevious.set(select, { dial, previous: applied ? applied.previous : select.value });
      select.value = dial;
      applyPhonePrefix(select, input);
    } else if (applied && select.value === applied.dial) {
      select.value = applied.previous;
    }
  });
}

["#join-form", "#profile-contact-form"].forEach(selector => {
  const form = document.querySelector(selector);
  CONTACT_FIELDS.forEach(([selectName, inputName]) => {
    const select = form.elements[selectName];
    const input = form.elements[inputName];
    [select, input].forEach(field => field.addEventListener("change", () => applyPhonePrefix(select, input)));
  });
});
document.querySelector("#country-select").addEventListener("change", event => {
  applyCountryDialCode(event.target.form, event.target.value);
});
document.querySelector("#profile-country").addEventListener("change", event => {
  applyCountryDialCode(document.querySelector("#profile-contact-form"), event.target.value, { keepFilledNumbers: true });
});

document.querySelector("#profile-contact-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  normalizeContactNumbers(form);
  const formData = new FormData(form);
  const phone = String(formData.get("phone")).trim();
  const whatsapp = String(formData.get("whatsapp")).trim();
  const phoneCountry = String(formData.get("phoneCountry")).trim();
  const whatsappCountry = String(formData.get("whatsappCountry")).trim();
  const status = document.querySelector("#profile-contact-status");
  if (!currentUser || !schemaReady) {
    status.textContent = "Sign in and apply the member-data migration to save contact details.";
    return;
  }
  if ((phone && !phoneCountry) || (whatsapp && !whatsappCountry)) {
    status.textContent = "Choose a country calling code for each number.";
    return;
  }
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  status.textContent = "Saving…";
  try {
    const { error } = await supabaseClient.from("profile_contacts").upsert({
      user_id: currentUser.id,
      phone_country_code: phone ? phoneCountry : null,
      phone_number: phone || null,
      whatsapp_country_code: whatsapp ? whatsappCountry : null,
      whatsapp_number: whatsapp || null,
      updated_at: new Date().toISOString()
    }, { onConflict: "user_id" });
    if (error) throw error;
    status.textContent = "Contact details saved privately.";
  } catch (error) {
    console.error("Could not save contact details.", error);
    status.textContent = `Could not save contact details: ${authErrorMessage(error)}`;
  } finally {
    button.disabled = false;
  }
});

const profilePaymentOptions = document.querySelector("#profile-payment-options");
const profileMethods = [];

function renderProfileMethods() {
  const list = document.querySelector("#profile-method-list");
  list.replaceChildren();
  if (profileMethods.length === 0) {
    const empty = document.createElement("p");
    empty.className = "profile-empty";
    empty.textContent = "No payment methods added.";
    list.append(empty);
    return;
  }
  profileMethods.forEach((method, index) => {
    const row = document.createElement("div");
    row.className = `profile-method${method.is_default ? " default" : ""}`;
    const icon = document.createElement("span");
    icon.textContent = { crypto: "₿", zelle: "ϟ", cash_app: "$", moncash: "▣", natcash: "▣", pix: "▣" }[method.method_type];
    const info = document.createElement("div");
    info.className = "profile-method-info";
    const name = document.createElement("strong");
    name.textContent = method.display_label;
    if (method.is_default) {
      const badge = document.createElement("small");
      badge.textContent = "Default";
      name.append("  ", badge);
    }
    const detail = document.createElement("small");
    detail.textContent = method.status === "ready"
      ? "Provider connected"
      : method.status === "disabled"
        ? "Unavailable for the selected country"
        : "Provider setup required";
    info.append(name, detail);
    row.append(icon, info);
    if (method.status === "pending_setup") {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.setAttribute("aria-label", `Remove ${method.display_label}`);
      remove.textContent = "♲";
      remove.addEventListener("click", async () => {
        remove.disabled = true;
        try {
          const { error } = await supabaseClient
            .from("member_payment_methods")
            .delete()
            .eq("id", method.id)
            .eq("user_id", currentUser.id);
          if (error) throw error;
          profileMethods.splice(index, 1);
          renderProfileMethods();
        } catch (error) {
          console.error("Could not remove payment preference.", error);
          showToast(`Could not remove payment preference: ${authErrorMessage(error)}`);
          remove.disabled = false;
        }
      });
      row.append(remove);
    }
    list.append(row);
  });
}

renderProfileMethods();

const profilePaymentNetwork = document.querySelector("#profile-payment-network");
fillNetworkSelect(profilePaymentNetwork, "USDT");
document.querySelectorAll("#profile-payment-options .choice").forEach(button => button.addEventListener("click", () => {
  document.querySelectorAll("#profile-payment-options .choice").forEach(choice => choice.classList.toggle("selected", choice === button));
  document.querySelectorAll("#profile-payment-options .choice").forEach(choice => choice.setAttribute("aria-pressed", String(choice === button)));
  fillNetworkSelect(profilePaymentNetwork, button.textContent.includes("USDC") ? "USDC" : "USDT");
}));

document.querySelector("#add-profile-method").addEventListener("click", async event => {
  if (!currentUser || !schemaReady) {
    showToast("Sign in and apply the member-data migration to save a payment preference.");
    return;
  }
  const currency = document.querySelector("#profile-payment-options .choice.selected")?.textContent.includes("USDC")
    ? "USDC"
    : "USDT";
  const network = document.querySelector("#profile-payment-network").value;
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const { error } = await supabaseClient.rpc("add_member_payment_method_preference", {
      p_method_type: "crypto",
      p_currency: currency,
      p_network: network
    });
    if (error) throw error;
    const { data: methods, error: methodsError } = await supabaseClient
      .from("member_payment_methods")
      .select("id, method_type, currency, display_label, status, is_default")
      .eq("user_id", currentUser.id)
      .eq("method_type", "crypto")
      .order("created_at");
    if (methodsError) throw methodsError;
    profileMethods.splice(0, profileMethods.length, ...(methods ?? []));
    renderProfileMethods();
    showToast("Preference saved. A payment provider is required before receiving funds.");
  } catch (error) {
    console.error("Could not save payment preference.", error);
    showToast(`Could not save payment preference: ${authErrorMessage(error)}`);
  } finally {
    button.disabled = false;
  }
});

document.querySelector("#password-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const currentPassword = form.elements.currentPassword.value;
  const newPassword = form.elements.newPassword.value;
  if (newPassword !== form.elements.confirmPassword.value) {
    showToast("The new passwords do not match.");
    return;
  }
  if (!supabaseClient || !schemaReady || !currentUser?.email) {
    showToast("Sign in and connect Supabase before changing your password.");
    return;
  }
  if (!/[A-Za-z]/.test(newPassword) || !/\d/.test(newPassword)) {
    showToast("The new password must include a letter and a number.");
    return;
  }
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  try {
    const { error: verifyError } = await supabaseClient.auth.signInWithPassword({
      email: currentUser.email,
      password: currentPassword
    });
    if (verifyError) throw verifyError;
    const { error } = await supabaseClient.auth.updateUser({ password: newPassword });
    if (error) throw error;
    form.reset();
    showToast("Password updated.");
  } catch (error) {
    console.error("Could not update password.", error);
    showToast(`Could not update password: ${authErrorMessage(error)}`);
  } finally {
    button.disabled = false;
  }
});

document.querySelector("#join-view .add-method").addEventListener("click", () => {
  const currency = selectedPaymentCurrency;
  const methodCode = "crypto";
  if (document.querySelector(`.added-method[data-method="${methodCode}"][data-currency="${currency}"][data-network="${paymentNetwork.value}"]`)) {
    showToast("That payment preference is already selected.");
    return;
  }
  const address = cryptoAddress.value.trim();
  if (!address) {
    showToast("Network and receiving address are required.");
    cryptoAddress.focus();
    return;
  }
  if (!isValidCryptoAddress(paymentNetwork.value, address)) {
    const networkName = paymentNetwork.options[paymentNetwork.selectedIndex].textContent;
    const wantsTron = CRYPTO.family(paymentNetwork.value) === "tron";
    if (wantsTron && /^0x/i.test(address)) {
      showToast(t("This is an EVM (0x…) address. {network} needs a TRON address starting with T.", { network: networkName }));
    } else if (!wantsTron && /^T/.test(address)) {
      showToast(t("This is a TRON (T…) address. {network} needs an address starting with 0x.", { network: networkName }));
    } else {
      showToast(t("Enter a valid {network} receiving address.").replace("{network}", networkName));
    }
    cryptoAddress.focus();
    return;
  }
  const label = `Crypto · ${currency} · ${paymentNetwork.options[paymentNetwork.selectedIndex].textContent} · ${address}`;
  const row = document.createElement("div");
  row.className = "added-method";
  row.dataset.method = methodCode;
  row.dataset.currency = currency;
  row.dataset.network = paymentNetwork.value;
  const text = document.createElement("span");
  text.textContent = label;
  const remove = document.createElement("button");
  remove.type = "button";
  remove.textContent = "Remove";
  remove.addEventListener("click", () => row.remove());
  row.append(text, remove);
  document.querySelector("#added-methods").append(row);
  cryptoAddress.value = "";
  showToast("Preference added. Review and submit the form to create your account.");
});

document.querySelectorAll(".show-password").forEach(button => button.addEventListener("click", () => {
  const input = button.parentElement.querySelector("input");
  input.type = input.type === "password" ? "text" : "password";
  button.setAttribute("aria-label", input.type === "password" ? "Show password" : "Hide password");
}));

const USERNAME_PATTERN = /^[a-z0-9_]{3,24}$/;
const usernameStatus = document.querySelector("#username-availability");
let usernameCheckTimer = null;
let usernameCheckSeq = 0;

function showUsernameStatus(key, state) {
  usernameStatus.textContent = key ? t(key) : "";
  usernameStatus.dataset.state = state ?? "";
}

// Returns true (free), false (taken) or null (could not be checked: network/RPC problem).
async function checkUsernameAvailable(username) {
  try {
    const { data, error } = await supabaseClient.rpc("is_username_available", { candidate: username });
    if (error) throw error;
    return data === false ? false : true;
  } catch (error) {
    console.warn("Could not check username availability.", error);
    return null;
  }
}

async function runLiveUsernameCheck() {
  const username = joinForm.elements.username.value.trim().toLowerCase();
  const seq = ++usernameCheckSeq;
  if (!username) {
    showUsernameStatus("", "");
    return;
  }
  if (!USERNAME_PATTERN.test(username)) {
    showUsernameStatus("Use 3 to 24 characters: lowercase letters, numbers, or underscore (_).", "invalid");
    return;
  }
  if (!supabaseClient) return;
  showUsernameStatus("Checking availability…", "checking");
  const available = await checkUsernameAvailable(username);
  if (seq !== usernameCheckSeq) return;
  if (available === false) showUsernameStatus("This username is already in use. Choose another one.", "taken");
  else if (available === true) showUsernameStatus("Username available.", "ok");
  else showUsernameStatus("", "");
}

const joinForm = document.querySelector("#join-form");
const createAccount = joinForm.querySelector('button[type="submit"]');
const terms = [...document.querySelectorAll(".check-row input")];
let signupInFlight = false;
let signupCooldownUntil = 0;
let signupCooldownTimer = null;
const createAccountLabel = createAccount.textContent;
function startSignupCooldown(seconds) {
  signupCooldownUntil = Date.now() + seconds * 1000;
  clearInterval(signupCooldownTimer);
  const tick = () => {
    const left = Math.ceil((signupCooldownUntil - Date.now()) / 1000);
    if (left <= 0) {
      clearInterval(signupCooldownTimer);
      signupCooldownUntil = 0;
      createAccount.textContent = createAccountLabel;
    } else {
      createAccount.textContent = `${t("Try again in")} ${left}s`;
    }
    updateSubmitState();
  };
  tick();
  signupCooldownTimer = setInterval(tick, 1000);
}
// Lists what is missing or wrong in the sign-up form, as [message, field] pairs.
function getSignupProblems() {
  const el = joinForm.elements;
  const problems = [];
  const add = (message, field) => problems.push([message, field]);
  if (!el.firstName.value.trim()) add("First name is missing.", el.firstName);
  if (!el.lastName.value.trim()) add("Last name is missing.", el.lastName);
  const username = el.username.value.trim().toLowerCase();
  if (!username) add("Username is missing.", el.username);
  else if (!USERNAME_PATTERN.test(username)) add("Username must have 3 to 24 characters: lowercase letters, numbers, or underscore (_).", el.username);
  else if (usernameStatus.dataset.state === "taken") add("This username is already in use. Choose another one.", el.username);
  const email = el.email.value.trim();
  if (!email) add("E-mail address is missing.", el.email);
  else if (!el.email.validity.valid) add("The e-mail address is not valid.", el.email);
  const password = el.password.value;
  if (!password) add("Password is missing.", el.password);
  else if (password.length < 8) add("The password must have at least 8 characters.", el.password);
  else if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) add("Password must include at least one letter and one digit.", el.password);
  if (!el.confirmPassword.value) add("Please confirm the password.", el.confirmPassword);
  else if (password !== el.confirmPassword.value) add("The passwords do not match.", el.confirmPassword);
  if (!el.country.value) add("Country is missing.", el.country);
  if (el.phone.value.trim() && !el.phoneCountry.value) add("Choose a country calling code for the phone number.", el.phoneCountry);
  if (el.whatsapp.value.trim() && !el.whatsappCountry.value) add("Choose a country calling code for the WhatsApp number.", el.whatsappCountry);
  if (!terms[0]?.checked) add("Confirm that you are at least 18 years old.", terms[0]);
  if (!terms[1]?.checked) add("Accept the gift risk acknowledgement.", terms[1]);
  if (!terms[2]?.checked) add("Accept the Terms of Use and the Privacy Policy.", terms[2]);
  return problems;
}

function showSignupProblems(problems) {
  const box = document.querySelector("#signup-status");
  box.replaceChildren();
  const title = document.createElement("strong");
  title.textContent = t("Your account could not be created yet. Please fix:");
  const list = document.createElement("ul");
  list.className = "signup-problems";
  problems.forEach(([message]) => {
    const item = document.createElement("li");
    item.textContent = t(message);
    list.append(item);
  });
  box.append(title, list);
  box.classList.add("has-errors");
  box.scrollIntoView({ block: "center", behavior: "smooth" });
  problems[0][1]?.focus({ preventScroll: true });
}

function updateSubmitState() {
  const ready = getSignupProblems().length === 0
    && !signupInFlight && Date.now() >= signupCooldownUntil;
  // The button stays clickable so that a click can explain what is missing.
  createAccount.disabled = signupInFlight || Date.now() < signupCooldownUntil;
  createAccount.classList.toggle("ready", ready);
  if (ready) {
    const box = document.querySelector("#signup-status");
    if (box.classList.contains("has-errors")) {
      box.classList.remove("has-errors");
      box.replaceChildren();
    }
  }
}
joinForm.addEventListener("input", updateSubmitState);
joinForm.elements.username.addEventListener("input", () => {
  clearTimeout(usernameCheckTimer);
  usernameCheckTimer = setTimeout(runLiveUsernameCheck, 400);
});
joinForm.elements.username.addEventListener("blur", () => {
  clearTimeout(usernameCheckTimer);
  runLiveUsernameCheck();
});
joinForm.addEventListener("change", updateSubmitState);
updateSubmitState();

const signinForm = document.querySelector("#signin-form");
const signinSubmit = signinForm.querySelector('button[type="submit"]');
let signinInFlight = false;
function updateSigninSubmitState() {
  const ready = signinForm.checkValidity() && !signinInFlight;
  signinSubmit.disabled = !ready;
  signinSubmit.classList.toggle("ready", ready);
}
signinForm.addEventListener("input", updateSigninSubmitState);
signinForm.addEventListener("change", updateSigninSubmitState);
updateSigninSubmitState();

joinForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (signupInFlight || Date.now() < signupCooldownUntil) return;
  const signupProblems = getSignupProblems();
  if (signupProblems.length) {
    showSignupProblems(signupProblems);
    return;
  }
  const normalizedUsername = joinForm.elements.username.value.trim().toLowerCase();
  if (!USERNAME_PATTERN.test(normalizedUsername)) {
    showUsernameStatus("Use 3 to 24 characters: lowercase letters, numbers, or underscore (_).", "invalid");
    showToast("Use 3 to 24 characters: lowercase letters, numbers, or underscore (_).");
    joinForm.elements.username.focus();
    return;
  }
  const password = joinForm.elements.password.value;
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    showToast("Password must include at least one letter and one digit.");
    joinForm.elements.password.focus();
    return;
  }
  if (password !== joinForm.elements.confirmPassword.value) {
    showToast("The passwords do not match.");
    joinForm.elements.confirmPassword.focus();
    return;
  }
  normalizeContactNumbers(joinForm);
  if ((joinForm.elements.phone.value.trim() && !joinForm.elements.phoneCountry.value)
      || (joinForm.elements.whatsapp.value.trim() && !joinForm.elements.whatsappCountry.value)) {
    showToast("Choose a country calling code for each contact number.");
    return;
  }
  // Snapshot before any waiting, so later edits cannot change what was submitted.
  const formData = new FormData(joinForm);
  const acceptedTerms = terms.map(input => input.checked);
  const paymentPreferences = [...document.querySelectorAll("#added-methods .added-method")].map(method => ({
    method_type: method.dataset.method,
    currency: method.dataset.currency || null,
    network: method.dataset.network || null
  }));
  signupInFlight = true;
  setAuthStatus("signup-status", "");
  if (!await connectForSubmit(createAccount)) {
    const message = supabaseSchemaMissing
      ? "Apply the Supabase database migration before creating an account."
      : CONNECTION_ERROR;
    setAuthStatus("signup-status", t(message));
    showToast(message);
    signupInFlight = false;
    updateSubmitState();
    return;
  }
  createAccount.disabled = true;
  createAccount.setAttribute("aria-busy", "true");
  createAccount.textContent = t("Creating your account…");
  setAuthStatus("signup-status", "Creating your account…");
  usernameCheckSeq += 1;
  const usernameAvailable = await checkUsernameAvailable(normalizedUsername);
  if (usernameAvailable === false) {
    showUsernameStatus("This username is already in use. Choose another one.", "taken");
    setAuthStatus("signup-status", t("This username is already in use. Choose another one."));
    showToast("This username is already in use. Choose another one.");
    signupInFlight = false;
    createAccount.removeAttribute("aria-busy");
    createAccount.textContent = createAccountLabel;
    updateSubmitState();
    joinForm.elements.username.focus();
    return;
  }
  supabaseClient.auth.signUp({
    email: String(formData.get("email")).trim(),
    password,
    options: {
      emailRedirectTo: authRedirectUrl,
      data: {
        first_name: String(formData.get("firstName")).trim(),
        last_name: String(formData.get("lastName")).trim(),
        username: normalizedUsername,
        country: String(formData.get("country")).trim(),
        referral_code: String(formData.get("referralCode")).trim().toUpperCase(),
        phone: String(formData.get("phone") ?? "").trim(),
        phone_country_code: String(formData.get("phoneCountry") ?? "").trim(),
        whatsapp: String(formData.get("whatsapp") ?? "").trim(),
        whatsapp_country_code: String(formData.get("whatsappCountry") ?? "").trim(),
        payment_preferences: paymentPreferences,
        legal_acceptance: {
          age_confirmed: acceptedTerms[0],
          gift_risk_acknowledged: acceptedTerms[1],
          terms_accepted: acceptedTerms[2]
        }
      }
    }
  }).then(({ data, error }) => {
    if (error) throw error;
    if (data.session) {
      location.hash = "#dashboard";
      showToast("Account created successfully.");
    } else {
      location.hash = "#signin";
      showToast("Account created. Check your email to confirm it before signing in.");
    }
  }).catch(error => {
    console.error("Account creation failed.", error);
    setAuthStatus("signup-status", authErrorMessage(error));
    showToast(`Could not create your account: ${authErrorMessage(error)}`);
    if (isEmailRateLimitError(error)) startSignupCooldown(60);
  }).finally(() => {
    signupInFlight = false;
    createAccount.removeAttribute("aria-busy");
    if (!signupCooldownUntil) createAccount.textContent = createAccountLabel;
    updateSubmitState();
  });
});

signinForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (signinInFlight) return;
  const formData = new FormData(signinForm);
  signinInFlight = true;
  updateSigninSubmitState();
  try {
    setAuthStatus("signin-status", "");
    if (!await connectForSubmit(signinSubmit)) {
      const message = supabaseSchemaMissing
        ? "Apply the Supabase database migration before signing in."
        : CONNECTION_ERROR;
      setAuthStatus("signin-status", t(message));
      showToast(message);
      return;
    }
    setAuthStatus("signin-status", "Signing in…");
    const { error } = await supabaseClient.auth.signInWithPassword({
      email: String(formData.get("email")).trim(),
      password: String(formData.get("password"))
    });
    if (error) throw error;
    location.hash = "#dashboard";
  } catch (error) {
    console.error("Sign-in failed.", error);
    setAuthStatus("signin-status", authErrorMessage(error));
    showToast(`Could not sign in: ${authErrorMessage(error)}`);
  } finally {
    signinInFlight = false;
    updateSigninSubmitState();
  }
});

document.querySelector("#password-recovery-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const status = document.querySelector("#password-recovery-status");
  const button = form.querySelector('button[type="submit"]');
  const email = String(new FormData(form).get("email")).trim();
  button.disabled = true;
  status.textContent = "";
  if (!await connectForSubmit(button)) {
    status.textContent = t(CONNECTION_ERROR);
    button.disabled = false;
    return;
  }
  button.disabled = true;
  status.textContent = t("Sending recovery link…");
  try {
    const { error } = await supabaseClient.auth.resetPasswordForEmail(
      email,
      { redirectTo: authRedirectUrl }
    );
    if (error) throw error;
    status.textContent = t("If an account matches that address, a recovery link has been sent.");
  } catch (error) {
    console.error("Could not request a password recovery link.", error);
    status.textContent = t("Could not send recovery link: {error}", { error: authErrorMessage(error) });
  } finally {
    button.disabled = false;
  }
});

document.querySelector("#password-reset-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const status = document.querySelector("#password-reset-status");
  const values = new FormData(form);
  const password = String(values.get("password"));
  if (password !== values.get("confirmPassword")) {
    status.textContent = t("The new passwords do not match.");
    return;
  }
  if (password.length < 8 || !/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    status.textContent = t("The new password must be at least 8 characters and include a letter and a number.");
    return;
  }
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  status.textContent = "";
  const connected = await connectForSubmit(button);
  if (!connected || !currentUser) {
    status.textContent = t(connected ? "Open the password recovery link before choosing a new password." : CONNECTION_ERROR);
    button.disabled = false;
    return;
  }
  button.disabled = true;
  status.textContent = t("Updating password…");
  try {
    const { error } = await supabaseClient.auth.updateUser({ password });
    if (error) throw error;
    form.reset();
    status.textContent = t("Password updated.");
    location.hash = "#dashboard";
  } catch (error) {
    console.error("Could not reset the password.", error);
    status.textContent = t("Could not update password: {error}", { error: authErrorMessage(error) });
  } finally {
    button.disabled = false;
  }
});

document.querySelectorAll("#password-recovery-form button[type='submit'], #password-reset-form button[type='submit']")
  .forEach(button => { button.disabled = false; });

document.querySelector("#sign-out").addEventListener("click", async () => {
  if (!supabaseClient) return;
  const { error } = await supabaseClient.auth.signOut();
  if (error) {
    console.error("Sign-out failed.", error);
    showToast(`Could not sign out: ${authErrorMessage(error)}`);
  }
});