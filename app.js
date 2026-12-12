const t = (value, parameters) => window.TRUSTGIFT_I18N?.translate(value, parameters) ?? value;

const levels = [
  { key: "bronze", name: "Bronze", amount: 15, received: 150 },
  { key: "silver", name: "Prata", amount: 60, received: 600 },
  { key: "gold", name: "Ouro", amount: 240, received: 2400 },
  { key: "platinum", name: "Platinum", amount: 960, received: 9600 },
  { key: "palladium", name: "Palladium", amount: 3840, received: 38400 }
];
const planPaymentAddress = "0xeb19059D61092F21F87f3034a32dbE3E5f1Af961";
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
      address: "", status: "", statusKind: "", busy: false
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
      completedCenters: Array.isArray(remote.completed_centers) ? remote.completed_centers.map(item => ({
        centerNumber: Number(item.center_number),
        cycleNumber: Number(item.cycle_number),
        beneficiary: String(item.beneficiary ?? ""),
        receivedPoints: Number(item.received_points ?? 0),
        completedAt: Number(item.completed_at ?? 0),
        donors: Array.isArray(item.donors) ? item.donors : []
      })) : [],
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
    return `<li><time>${formatTimestamp(event.timestamp)}</time><span>${message}</span></li>`;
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
    detail = t("No numbered position was assigned to this approval.");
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
      "#dashboard-credits"
    ]) {
      document.querySelector(selector).textContent = "—";
    }
    const entrySummary = document.querySelector("#dashboard-entry-summary");
    entrySummary.hidden = true;
    entrySummary.className = "dashboard-entry-summary";
    document.querySelector("#dashboard-entry-board").textContent = "";
    document.querySelector("#dashboard-entry-state").textContent = "";
    document.querySelector("#dashboard-entry-detail").textContent = "";
    return;
  }

  const activeBoardCount = boardState.tables.filter(table => table.isUnlocked).length;
  const totalContribution = boardState.tables.reduce((total, table) => total + table.myContribution, 0);
  document.querySelector("#dashboard-active-boards").textContent = String(activeBoardCount);
  document.querySelector("#dashboard-active-boards-note").textContent = t("{count} locked", {
    count: levels.length - activeBoardCount
  });
  document.querySelector("#dashboard-contributions").textContent = formatNumber(totalContribution);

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
            <span class="center-status-pill ${center.sequenceState}">${center.sequenceState === "filling" ? t("Filling now") : center.sequenceState === "completed" ? t("Completed") : t("Waiting turn")}</span>
          </div>
          <div class="parallel-center-beneficiary" data-i18n-ignore>${center.centerUser || t("Awaiting assignment")}</div>
          <small class="parallel-center-id" data-i18n-ignore>${center.centerId}</small>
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
      <span class="fifo-order">#${item.queueNumber}</span>
      <strong data-i18n-ignore>@${escapeHtml(item.username)}${item.isCurrentUser ? ` · ${t("Your position")}` : ""}</strong>
      ${centerTag}
      <span class="position-status-tag ${meta.cssClass}">${meta.label}</span>
    </li>`;
  }).join("")}</ol>`;
}

function renderFifoQueueSection(table) {
  return `<section class="fifo-queue-panel" aria-label="${t("FIFO Queue")}">
    <div class="fifo-queue-header">
      <h4>${t("FIFO Queue ({total} members)", { total: table.fifoTotal })}</h4>
    </div>
    <p class="fifo-rule-note">${t("Queue numbers are permanent. When a center completes, no member is removed: completed members stay listed as Completed and the queue keeps advancing.")}</p>
    ${renderFifoListHtml(table.fifoAll)}
  </section>`;
}

function renderCompletedCentersHtml(table, showAmounts = false) {
  if (!table.completedCenters.length) return `<p class="empty-copy">${t("No completed centers yet.")}</p>`;
  return `<ul class="completed-centers-list">${table.completedCenters.map(item => `<li>
    <details>
      <summary><strong>${t("Center {number}", { number: item.centerNumber })} · ${t("Cycle {number}", { number: item.cycleNumber })}</strong>
        <span data-i18n-ignore>@${escapeHtml(item.beneficiary || "—")}</span>
        ${showAmounts ? `<span>${formatNumber(item.receivedPoints)}</span>` : ""}
        <time>${item.completedAt ? formatTimestamp(item.completedAt) : ""}</time></summary>
      <ol>${item.donors.map(donor => `<li><span>${t("Place #{number}", { number: donor.place_number })}</span> <span data-i18n-ignore>@${escapeHtml(donor.username)}</span></li>`).join("")}</ol>
    </details>
  </li>`).join("")}</ul>`;
}

function renderMemberPanel(table) {
  const member = table.member;
  if (!member || member.queueNumber === null || member.queueNumber === undefined) return "";
  const statusLabel = fifoStatusMeta({ roleStatus: member.status, queueNumber: member.queueNumber }).label;
  const money = value => formatNumber(value);
  const when = value => value ? formatTimestamp(new Date(value).getTime()) : "—";
  const statusName = { pending: "Pending", confirmed: "Confirmed", rejected: "Rejected" };
  return `<section class="member-queue-panel" aria-label="${t("Your queue record")}">
    <h4>${t("Your queue record")}</h4>
    <dl class="member-queue-facts">
      <div><dt>${t("Permanent Queue #")}</dt><dd>#${member.queueNumber}</dd></div>
      <div><dt>${t("Current Queue Position")}</dt><dd>${statusLabel}</dd></div>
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
          <div><span>${t("Current center")}</span><strong data-i18n-ignore>${table.centerUser || t("Awaiting assignment")}</strong></div>
          <div><span>${t("Beneficiary ID")}</span><strong data-i18n-ignore>${table.centerId || t("Unassigned")}</strong></div>
          ${centerSummaryRows}
          <div><span>${t("Cycle progress")}</span><strong>${table.entriesThisCycle}/${boardPositionCount}</strong></div>
          <div><span>${t("Gifts received")}</span><strong>${table.giftsReceivedCount}</strong></div>
          <div><span>${t("Completed cycles")}</span><strong>${table.completedCycles}</strong></div>
          <p>${nextTableCopy}</p>
        </div>`
      : `<div class="line-info"><p>${t("Waiting for the previous table to unlock this one.")}</p></div>`;
    return `<article class="level-card ${unlocked ? "active-level" : "locked"}">
      <div class="level-meta">
        <span class="level-label">✧&nbsp; ${level.name}</span>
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

// Android never fires a "cancel" event; when the page regains focus, give the picker result
// a few seconds to arrive and then allow deferred renders again.
function schedulePlanProofPickerEnd() {
  if (!planProofPickerActive) return;
  clearTimeout(planProofPickerTimer);
  planProofPickerTimer = setTimeout(endPlanProofPicker, 10000);
}
window.addEventListener("focus", schedulePlanProofPickerEnd);
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") schedulePlanProofPickerEnd();
});

function renderPlanAttachment(index) {
  return `<div class="plan-proof-card">
    <div class="plan-payment-address" role="group" aria-label="${t("Payment address")}">
      <strong>USDT · BNB Smart Chain (BEP-20)</strong>
      <span>${t("Preferred")}</span>
      <code data-i18n-ignore>${planPaymentAddress}</code>
      <p>${t("Only send USDT on BNB Smart Chain (BEP-20). A transfer on another network may be lost.")}</p>
      <button class="button copy-plan-address" type="button" data-copy-plan-address>▢&nbsp; ${t("Copy address")}</button>
    </div>
    <div>
      <strong>${t("Add a proof for this entry")}</strong>
      <p>${t("Choose a photo or PDF up to 8 MB. It will be uploaded privately and sent with your entry request for review.")}</p>
    </div>
    <label class="plan-usdt-address" for="plan-usdt-address-${index}">
      <span>${t("Your USDT receiving address (BEP-20)")}</span>
      <input id="plan-usdt-address-${index}" data-plan-usdt-address type="text" minlength="42" maxlength="42" pattern="0x[A-Fa-f0-9]{40}" autocomplete="off" spellcheck="false" required aria-describedby="plan-usdt-address-hint-${index}">
    </label>
    <small id="plan-usdt-address-hint-${index}" class="plan-usdt-address-hint">${t("Enter the wallet address where you receive USDT on BNB Smart Chain (BEP-20). It must start with 0x and contain 40 hexadecimal characters.")}</small>
    <div class="plan-proof-actions">
      <label class="button plan-proof-select" data-plan-proof-selector for="plan-proof-camera-${index}">📷&nbsp; ${t("Take photo")}
        <input id="plan-proof-camera-${index}" data-plan-proof-file type="file" accept="image/jpeg,image/png,image/webp" capture="environment">
      </label>
      <label class="button plan-proof-select secondary-copy" data-plan-proof-selector for="plan-proof-file-${index}">▤&nbsp; ${t("Choose image or PDF")}
        <input id="plan-proof-file-${index}" data-plan-proof-file type="file" accept="image/jpeg,image/png,image/gif,image/webp,application/pdf,.jpg,.jpeg,.png,.gif,.webp,.pdf">
      </label>
    </div>
    <small data-plan-proof-name>${t("No file selected.")}</small>
    <a class="plan-proof-preview" data-plan-proof-preview target="_blank" rel="noopener noreferrer" hidden>
      <img data-plan-proof-image alt="${t("Preview of selected proof")}" hidden>
    </a>
    <progress class="plan-proof-progress" data-plan-proof-progress hidden aria-label="${t("Sending proof…")}"></progress>
    <button class="button level-action" type="button" data-send-plan-attachment="${index}" disabled>${t("Send proof and request entry")}</button>
    <p class="plan-proof-status" data-plan-proof-status role="status"></p>
  </div>`;
}

function isValidBep20Address(value) {
  return /^0x[a-fA-F0-9]{40}$/.test(value);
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
  proofCard.querySelector("[data-plan-proof-progress]").hidden = !draft.busy;
  status.textContent = draft.status;
  status.classList.toggle("is-error", draft.statusKind === "error");
  status.classList.toggle("is-success", draft.statusKind === "success");
  sendButton.disabled = draft.busy || !draft.blob || !isValidBep20Address(addressInput.value.trim());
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
  const draft = planProofDrafts[index];
  if (!proofCard || !draft) return;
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

async function acceptPlanProofFile(index, file) {
  const draft = getPlanProofDraft(index);
  if (file.size > maxProofBytes) {
    setPlanProofStatus(index, t("Choose a JPG, PNG, GIF, WebP or PDF file up to 8 MB."), "error");
    return;
  }
  setPlanProofStatus(index, t("Reading the selected file…"));
  try {
    // Copy the bytes into memory right away: Android content:// handles can become invalid later.
    const buffer = await readProofFileBuffer(file);
    if (!buffer.byteLength) {
      setPlanProofStatus(index, t("The selected file is empty or could not be read. Please try again."), "error");
      return;
    }
    if (buffer.byteLength > maxProofBytes) {
      setPlanProofStatus(index, t("Choose a JPG, PNG, GIF, WebP or PDF file up to 8 MB."), "error");
      return;
    }
    const bytes = new Uint8Array(buffer);
    const mime = detectProofMime(bytes);
    if (!mime) {
      setPlanProofStatus(index, isHeicProof(bytes)
        ? t("HEIC/HEIF photos are not supported. Use the Take photo button or set the camera format to JPEG.")
        : t("Choose a JPG, PNG, GIF, WebP or PDF file up to 8 MB."), "error");
      return;
    }
    releasePlanProofFile(draft);
    draft.blob = new Blob([buffer], { type: mime });
    draft.mime = mime;
    draft.size = buffer.byteLength;
    draft.name = ensureProofFileName(file.name, mime);
    if (mime.startsWith("image/")) {
      try {
        draft.objectUrl = URL.createObjectURL(draft.blob);
      } catch (error) {
        console.warn("URL.createObjectURL failed; using a data URL preview.", error);
        draft.dataUrl = await readBlobAs(draft.blob, "readAsDataURL");
      }
    }
    setPlanProofStatus(index, "");
  } catch (error) {
    console.error("Could not read the selected proof file.", error);
    setPlanProofStatus(index, t("Could not read the selected file: {error}", { error: authErrorMessage(error) }), "error");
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
        <strong>${participant ? `<span data-i18n-ignore>@${participant}</span>` : ""}</strong>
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
    <p>${t("A valid BEP-20 USDT address and a proof are required before your request can be reviewed. Enter the address and select a file below.")}</p>
    ${renderMemberEntryProgress(table)}
    ${renderPlanAttachment(index)}
  </section>`;

  grid.innerHTML = `<article class="level-card active-level demo-board-card">
    <div class="demo-board-heading">
      <div>
        <span class="level-label">✧&nbsp; ${level.name}</span>
        <h3>CENTER ${activeCenter.centerNumber} · ${t("10 positions")} &amp; FIFO</h3>
      </div>
      <button class="button demo-back-button" type="button" data-back-demo-tables>←&nbsp; ${t("Back to tables")}</button>
    </div>
    ${renderParallelCentersOverview(table)}
    <section class="demo-beneficiary" aria-label="${t("BENEFICIARY AT THE CENTER")}">
      <span>${t("BENEFICIARY AT THE CENTER")} · CENTER ${activeCenter.centerNumber}</span>
      <strong data-i18n-ignore>${centerBeneficiary}</strong>
      <small class="beneficiary-unique-id" data-i18n-ignore>${t("Unique ID")}: ${centerBeneficiaryId}</small>
      <p>${t("Gifts received")}: <strong>${giftsReceivedCount}</strong></p>
    </section>
    <div class="demo-board-summary" role="status">
      <span>${t("{count}/10 positions filled", { count: activeCenter.entriesThisCycle })}</span>
      <span>${t("Gifts received")}: ${giftsReceivedCount}</span>
      <span>${t("Completed cycles")}: ${activeCenter.completedCycles}</span>
    </div>
    ${tenPositionsSection}
    ${renderMemberPanel(table)}
    ${renderFifoQueueSection(table)}
    <section class="completed-centers-panel"><h4>${t("Completed Centers")}</h4>${renderCompletedCentersHtml(table)}</section>
    ${joinSection}
    <details class="demo-history">
      <summary>${t("Activity history ({count})", { count: table.history.length })}</summary>
      ${renderBoardHistory(table)}
    </details>
  </article>`;
  hydratePlanProofCard(index);
}

grid.addEventListener("click", async event => {
  if (event.target.closest("[data-plan-proof-selector]")) beginPlanProofPicker();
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
    try {
      await navigator.clipboard.writeText(planPaymentAddress);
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
grid.addEventListener("input", event => {
  if (event.target.closest("[data-plan-proof-file]")) handlePlanProofSelection(event);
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
  "support-admin": document.querySelector("#support-admin-view"),
  "admin-tools": document.querySelector("#admin-tools-view"),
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
let selectedAdminThreadId = null;
let selectedAdminThreadStatus = null;
let supportThreadsCache = [];
let supportProfilesCache = new Map();
let supportInboxChannel = null;
let supportInboxTimer = null;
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

// "#admin-panel" (and "#admin-panel/<section>") is a friendly alias of "#admin-tools".
const adminSectionNames = ["overview", "clients", "review", "centers", "support", "settings"];
let pendingAdminSection = null;
function normalizeAdminPanelHash() {
  const match = /^#admin-panel(?:\/([a-z]+))?$/.exec(location.hash);
  if (!match) return;
  if (match[1] && adminSectionNames.includes(match[1])) pendingAdminSection = match[1];
  const url = new URL(window.location.href);
  url.hash = "admin-tools";
  window.history.replaceState(null, "", url.toString());
}

function renderRoute() {
  normalizeAdminPanelHash();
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
  if (route === "support-admin" && !canManageSupportInbox()) {
    route = currentUser ? "support" : "signin";
  }
  if (route === "admin-tools" && !isTrustGiftAdmin()) {
    route = currentUser ? "dashboard" : "signin";
  }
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
  document.querySelector("#support-admin-link").hidden = !canManageSupportInbox();
  document.querySelector("#admin-tools-link").hidden = !isTrustGiftAdmin();
  // Inside the admin area an administrator sees ONLY the admin menu; elsewhere the normal one.
  const inAdminArea = Boolean(currentUser) && isTrustGiftAdmin() && (route === "admin-tools" || route === "support-admin");
  body.classList.toggle("admin-mode", inAdminArea);
  document.querySelector("#nav-menu-public").hidden = Boolean(currentUser);
  document.querySelector("#nav-menu-member").hidden = !currentUser || inAdminArea;
  document.querySelector("#nav-menu-admin").hidden = !inAdminArea;
  document.querySelector("#support-invite-notice").hidden = !(isJoin && pendingSupportInviteToken);
  const titles = {
    home: "TrustGift",
    dashboard: "TrustGift — Member area",
    gifts: "Gifts & rewards — TrustGift",
    referrals: "My referrals — TrustGift",
    leaderboard: "Top sponsors — TrustGift",
    support: "Support — TrustGift",
    "support-admin": "Support inbox — TrustGift",
    profile: "My profile — TrustGift",
    "admin-tools": "Administrator — TrustGift",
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
    const isAdminShortcut = link.dataset.adminTabLink !== undefined;
    link.classList.toggle("active", !isAdminShortcut && link.getAttribute("href") === `#${route}`);
  });
  if (route === "admin-tools" && isTrustGiftAdmin()) {
    const wanted = pendingAdminSection ?? (adminTabInitialised ? currentAdminSection : readAdminSettings().defaultTab);
    pendingAdminSection = null;
    adminTabInitialised = true;
    if (wanted) activateAdminTab(wanted);
  }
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

function authErrorMessage(error) {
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
  renderDashboardReferrals();
  document.querySelector("#dashboard-referral-link-mirror").textContent = "Sign in to view your referral link";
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
  selectedAdminThreadId = null;
  selectedAdminThreadStatus = null;
  supportThreadsCache = [];
  supportProfilesCache = new Map();
  stopSupportInboxUpdates();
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
  renderReferralList();
  referralProgressCache = referralProgress ?? [];
  renderDashboardReferrals();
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
  profileMethods.splice(0, profileMethods.length, ...(methods ?? []));
  renderProfileMethods();
  document.querySelector("#profile-private-details").textContent = `${user.email || ""} · Invite code ${profile.referral_code}`;

  const referralUrl = buildPublicAppUrl({ ref: profile.referral_code }, "join");
  document.querySelector("#referral-link").textContent = referralUrl.toString();
  document.querySelector("#referrals-link").textContent = referralUrl.toString();
  document.querySelector("#dashboard-referral-link-mirror").textContent = referralUrl.toString();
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
  try {
    await loadProfile(session.user);
    await loadBoardsState();
    await loadActiveRouteData();
    await redeemSupportInvitation();
  } catch (error) {
    console.error("Could not load the signed-in profile.", error);
    showToast(t("Could not load your profile: {error}", { error: authErrorMessage(error) }));
  }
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
      location.hash = "#admin-tools";
      showToast(t("Administrator access activated."));
    } else if (isSupportAgent()) {
      location.hash = "#support-admin";
      showToast(t("Support access activated."));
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

async function initializeSupabase() {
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

    const { createClient } = await import("https://esm.sh/@supabase/supabase-js@2");
    supabaseClient = createClient(config.url, config.publishableKey, {
      auth: { autoRefreshToken: true, persistSession: true, detectSessionInUrl: true }
    });
    supabaseClient.auth.onAuthStateChange(event => {
      if (event === "PASSWORD_RECOVERY") passwordRecoveryRedirect = true;
    });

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
  } catch (error) {
    console.error("Could not initialize Supabase.", error);
    setAuthStatus("signup-status", "Could not connect to Supabase. Check the project URL, publishable key, and network connection.");
    setAuthStatus("signin-status", "Could not connect to Supabase. Check the project URL, publishable key, and network connection.");
  }
}

initializeSupabase();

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

function updateNetworkWarning() {
  const network = paymentNetwork.options[paymentNetwork.selectedIndex].textContent;
  networkWarning.textContent = t("Send only {currency} over {network}. A transfer on another network may be lost.")
    .replace("{currency}", selectedPaymentCurrency)
    .replace("{network}", network);
  cryptoAddress.placeholder = paymentNetwork.value === "solana" ? t("Solana address") : "0x...";
}

function updatePaymentFields() {
  const selectedChoice = document.querySelector("#payment-options .choice.selected");
  selectedPaymentCurrency = selectedChoice?.textContent.includes("USDC") ? "USDC" : "USDT";
  updateNetworkWarning();
}

updatePaymentFields();

paymentTabs.forEach(button => button.addEventListener("click", () => {
  paymentTabs.forEach(tab => tab.classList.toggle("active", tab === button));
  updatePaymentFields();
}));

document.querySelectorAll("#payment-options .choice").forEach(button => button.addEventListener("click", () => {
  document.querySelectorAll("#payment-options .choice").forEach(choice => choice.classList.toggle("selected", choice === button));
  selectedPaymentCurrency = button.textContent.includes("USDC") ? "USDC" : "USDT";
  updateNetworkWarning();
}));

paymentNetwork.addEventListener("change", updateNetworkWarning);

function isValidCryptoAddress(network, address) {
  if (network === "tron") return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address);
  if (network === "solana") return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address);
  return /^0x[a-fA-F0-9]{40}$/.test(address);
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

let referralProgressCache = [];
let referralProgressFilter = "all";

function renderDashboardReferrals() {
  const list = document.querySelector("#dashboard-referrals-list");
  if (!list) return;
  const query = (document.querySelector("#dashboard-referrals-search")?.value ?? "").trim().replace(/^@/, "").toLowerCase();
  const all = referralProgressCache;
  const joined = all.filter(item => item.is_joined_confirmed).length;
  const paid = all.filter(item => item.payment_confirmed).length;
  document.querySelector("#dashboard-ref-total").textContent = String(all.length);
  document.querySelector("#dashboard-ref-joined").textContent = String(joined);
  document.querySelector("#dashboard-ref-paid").textContent = String(paid);
  document.querySelector("#dashboard-ref-awaiting").textContent = String(all.length - paid);

  const rows = all.filter(item => {
    if (query && !String(item.username).toLowerCase().includes(query)) return false;
    if (referralProgressFilter === "entered") return item.is_joined_confirmed;
    if (referralProgressFilter === "paid") return item.payment_confirmed;
    if (referralProgressFilter === "awaiting") return !item.payment_confirmed;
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
  renderDashboardReferrals();
}));
document.querySelector("#dashboard-referrals-search")?.addEventListener("input", renderDashboardReferrals);
document.querySelector("#dashboard-referral-copy")?.addEventListener("click", async () => {
  const link = document.querySelector("#referral-link").textContent;
  if (!/^https?:/.test(link)) return;
  try {
    await navigator.clipboard.writeText(link);
    showToast(t("Referral link copied."));
  } catch {
    showToast(t("Could not copy the referral link."));
  }
});

function renderReferralList() {
  const list = document.querySelector("#referral-list");
  const filter = document.querySelector(".filter-tab.active")?.dataset.filter ?? "all";
  const rows = referralsCache.filter(referral =>
    filter === "all" || (filter === "active" ? referral.is_active : !referral.is_active)
  );
  list.replaceChildren();
  if (!rows.length) {
    const empty = document.createElement("p");
    empty.textContent = filter === "all"
      ? "No referrals yet. Share your invite link."
      : filter === "active"
        ? "No email-confirmed referrals yet."
        : "No referrals awaiting email confirmation.";
    list.append(empty);
    return;
  }
  rows.forEach(referral => {
    const row = document.createElement("div");
    row.className = "referral-row";
    const username = document.createElement("strong");
    username.dataset.i18nIgnore = "";
    username.textContent = `@${referral.username}`;
    const status = document.createElement("span");
    status.className = referral.is_active ? "status-active" : "status-pending";
    status.textContent = referral.is_active ? "Email confirmed" : "Awaiting confirmation";
    row.append(username, status);
    list.append(row);
  });
}

document.querySelectorAll(".filter-tab").forEach(button => button.addEventListener("click", () => {
  document.querySelectorAll(".filter-tab").forEach(tab => {
    const active = tab === button;
    tab.classList.toggle("active", active);
    tab.setAttribute("aria-selected", String(active));
  });
  renderReferralList();
}));

const supportMessage = document.querySelector("#support-message");
const sendSupportMessage = document.querySelector("#send-support-message");
const supportAttachment = document.querySelector("#support-attachment");
const supportStatus = document.querySelector("#support-status");
const acceptedAttachmentTypes = ["image/jpeg", "image/png", "image/gif", "image/webp", "application/pdf"];

function getAttachmentMimeType(file) {
  const mimeType = file.type.toLowerCase();
  if (acceptedAttachmentTypes.includes(mimeType)) return mimeType;
  const extension = file.name.split(".").pop()?.toLowerCase();
  const extensionMimeType = ({
    jpg: "image/jpeg",
    jpeg: "image/jpeg",
    png: "image/png",
    gif: "image/gif",
    webp: "image/webp",
    pdf: "application/pdf"
  })[extension] ?? null;
  if (!mimeType || ["application/octet-stream", "binary/octet-stream"].includes(mimeType)) {
    return extensionMimeType;
  }
  return null;
}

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
      const { data, error } = await supabaseClient.storage
        .from("support-attachments")
        .createSignedUrl(message.attachment_path, 600);
      if (error) throw error;
      const attachment = document.createElement("a");
      attachment.href = data.signedUrl;
      attachment.target = "_blank";
      attachment.rel = "noopener noreferrer";
      attachment.textContent = message.attachment_name || "Open attachment";
      bubble.append(attachment);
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
  if (!isValidBep20Address(usdtAddress)) {
    setPlanProofStatus(index, t("Enter a valid BEP-20 USDT address (0x followed by 40 hexadecimal characters)."), "error");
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
    const { error: uploadError } = await supabaseClient.storage
      .from("support-attachments")
      .upload(uploadedPath, draft.blob, { contentType: draft.mime, upsert: false });
    if (uploadError) throw uploadError;

    requestSubmissionStarted = true;
    const { data: requestId, error: requestError } = await supabaseClient.rpc("submit_plan_entry_proof", {
      p_plan_key: levels[index].key,
      p_attachment_path: uploadedPath,
      p_attachment_name: draft.name,
      p_attachment_mime: draft.mime,
      p_usdt_address: usdtAddress
    });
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
  const file = supportAttachment.files[0];
  if (!currentUser) {
    showToast("Sign in before messaging Support.");
    location.hash = "#signin";
    return;
  }
  if (!message && !file) return;
  const mimeType = file ? getAttachmentMimeType(file) : null;
  if (file && (!mimeType || file.size > 8 * 1024 * 1024)) {
    supportAttachment.value = "";
    showToast("Choose a JPG, PNG, GIF, WebP or PDF file up to 8 MB.");
    sendSupportMessage.disabled = supportMessage.value.trim().length === 0;
    return;
  }
  sendSupportMessage.disabled = true;
  supportStatus.textContent = "Sending securely…";
  let uploadedPath = null;
  try {
    const threadId = await ensureSupportThread();
    if (file) {
      const safeName = file.name.replace(/[^A-Za-z0-9._-]/g, "_").slice(-120);
      uploadedPath = `${currentUser.id}/${threadId}/${crypto.randomUUID()}-${safeName}`;
      const { error: uploadError } = await supabaseClient.storage
        .from("support-attachments")
        .upload(uploadedPath, file, { contentType: mimeType, upsert: false });
      if (uploadError) throw uploadError;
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
    supportStatus.textContent = `Could not send message: ${authErrorMessage(error)}`;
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
  const mimeType = file ? getAttachmentMimeType(file) : null;
  if (file && (!mimeType || file.size > 8 * 1024 * 1024)) {
    event.currentTarget.value = "";
    showToast("Choose a JPG, PNG, GIF, WebP or PDF file up to 8 MB.");
  }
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

let supportContactsCache = new Map();
function renderSupportThreadList(threads) {
  const list = document.querySelector("#support-thread-list");
  list.replaceChildren();
  const heading = document.createElement("div");
  heading.className = "support-thread-list-heading";
  const title = document.createElement("strong");
  title.textContent = "Conversations";
  const refresh = document.createElement("button");
  refresh.className = "icon-button";
  refresh.type = "button";
  refresh.textContent = "↻";
  refresh.setAttribute("aria-label", "Refresh conversations");
  refresh.addEventListener("click", () => loadSupportInbox().catch(error => {
    console.error("Could not refresh support conversations.", error);
    showToast(`Could not refresh inbox: ${authErrorMessage(error)}`);
  }));
  heading.append(title, refresh);
  list.append(heading);
  if (!threads.length) {
    const empty = document.createElement("p");
    empty.textContent = "No support conversations.";
    list.append(empty);
    return;
  }
  threads.forEach(thread => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `support-thread-choice${thread.id === selectedAdminThreadId ? " active" : ""}`;
    const memberName = supportProfilesCache.get(thread.user_id);
    const member = document.createElement("strong");
    member.textContent = memberName ? `@${memberName}` : `Member ${thread.user_id.slice(0, 8)}`;
    const meta = document.createElement("small");
    meta.textContent = `${thread.status} · ${new Date(thread.updated_at).toLocaleString(window.TRUSTGIFT_I18N?.getLocale() ?? navigator.language)}`;
    button.append(member, meta);
    button.addEventListener("click", () => loadAdminThread(thread).catch(error => {
      console.error("Could not load support conversation.", error);
      showToast(`Could not load conversation: ${authErrorMessage(error)}`);
    }));
    list.append(button);
  });
}

async function loadAdminThread(thread) {
  selectedAdminThreadId = thread.id;
  selectedAdminThreadStatus = thread.status;
  const memberName = supportProfilesCache.get(thread.user_id);
  document.querySelector("#admin-thread-title").textContent = memberName ? `@${memberName}` : `Member ${thread.user_id}`;
  document.querySelector("#admin-thread-whatsapp").replaceChildren(
    createWhatsAppContactControl(memberContactRecord(supportContactsCache, thread.user_id), memberName ? `@${memberName}` : t("Member"))
  );
  document.querySelector("#admin-support-reply").disabled = thread.status === "closed";
  document.querySelector("#send-support-reply").disabled = thread.status === "closed";
  document.querySelector("#close-support-thread").disabled = thread.status === "closed";
  document.querySelector("#close-support-thread").textContent = thread.status === "closed" ? "Closed" : "Close conversation";
  const { data: messages, error } = await supabaseClient
    .from("support_messages")
    .select("id, sender_id, body, attachment_path, attachment_name, created_at")
    .eq("thread_id", thread.id)
    .order("created_at")
    .limit(100);
  if (error) throw error;
  await renderSupportMessages(document.querySelector("#admin-chat-messages"), messages ?? [], currentUser.id);
  document.querySelector("#send-support-reply").disabled =
    thread.status === "closed" || document.querySelector("#admin-support-reply").value.trim().length === 0;
  renderSupportThreadList(supportThreadsCache);
}

async function loadSupportInbox() {
  if (!canManageSupportInbox()) return;
  const { data: threads, error } = await supabaseClient
    .from("support_threads")
    .select("id, user_id, status, created_at, updated_at")
    .order("updated_at", { ascending: false })
    .limit(100);
  if (error) throw error;
  const userIds = [...new Set((threads ?? []).map(thread => thread.user_id))];
  supportProfilesCache = new Map();
  if (userIds.length) {
    const { data: profiles } = await supabaseClient
      .from("profiles")
      .select("id, username")
      .in("id", userIds);
    (profiles ?? []).forEach(profile => supportProfilesCache.set(profile.id, profile.username));
  }
  supportContactsCache = await loadContactsByUser(userIds);
  supportThreadsCache = (threads ?? []).sort((first, second) => {
    if ((first.status === "closed") !== (second.status === "closed")) return first.status === "closed" ? 1 : -1;
    return new Date(second.updated_at).getTime() - new Date(first.updated_at).getTime();
  });
  renderSupportThreadList(supportThreadsCache);
  const selected = supportThreadsCache.find(thread => thread.id === selectedAdminThreadId)
    ?? supportThreadsCache[0];
  if (selected) {
    await loadAdminThread(selected);
  } else {
    selectedAdminThreadId = null;
    document.querySelector("#admin-thread-title").textContent = "No conversations";
    document.querySelector("#admin-chat-messages").replaceChildren();
    document.querySelector("#admin-support-reply").disabled = true;
    document.querySelector("#send-support-reply").disabled = true;
    document.querySelector("#close-support-thread").disabled = true;
  }
}

function stopSupportInboxUpdates() {
  if (supportInboxTimer) {
    window.clearInterval(supportInboxTimer);
    supportInboxTimer = null;
  }
  if (supportInboxChannel && supabaseClient?.removeChannel) {
    supabaseClient.removeChannel(supportInboxChannel);
    supportInboxChannel = null;
  }
}

function startSupportInboxUpdates() {
  stopSupportInboxUpdates();
  if (!supabaseClient || !canManageSupportInbox()) return;
  supportInboxTimer = window.setInterval(() => {
    if (location.hash.slice(1) === "support-admin") {
      loadSupportInbox().catch(error => {
        console.error("Could not refresh support inbox.", error);
      });
    }
  }, 15000);
  if (supabaseClient.channel) {
    supportInboxChannel = supabaseClient
      .channel("support-inbox-live")
      .on("postgres_changes", { event: "*", schema: "public", table: "support_threads" }, () => {
        loadSupportInbox().catch(error => console.error("Could not refresh live support inbox.", error));
      })
      .on("postgres_changes", { event: "*", schema: "public", table: "support_messages" }, () => {
        loadSupportInbox().catch(error => console.error("Could not refresh live support messages.", error));
      })
      .subscribe();
  }
}

document.querySelector("#admin-support-reply").addEventListener("input", event => {
  document.querySelector("#send-support-reply").disabled = event.currentTarget.value.trim().length === 0;
});

document.querySelector("#send-support-reply").addEventListener("click", async event => {
  const bodyText = document.querySelector("#admin-support-reply").value.trim();
  if (!selectedAdminThreadId || !bodyText || !canManageSupportInbox() || selectedAdminThreadStatus === "closed") return;
  event.currentTarget.disabled = true;
  try {
    const { error } = await supabaseClient.from("support_messages").insert({
      thread_id: selectedAdminThreadId,
      sender_id: currentUser.id,
      body: bodyText
    });
    if (error) throw error;
    document.querySelector("#admin-support-reply").value = "";
    await loadSupportInbox();
  } catch (error) {
    console.error("Could not send support reply.", error);
    document.querySelector("#admin-support-status").textContent = `Could not send reply: ${authErrorMessage(error)}`;
    event.currentTarget.disabled = false;
  }
});

document.querySelector("#close-support-thread").addEventListener("click", async event => {
  if (!selectedAdminThreadId || !canManageSupportInbox()) return;
  event.currentTarget.disabled = true;
  try {
    const { error } = await supabaseClient
      .from("support_threads")
      .update({ status: "closed" })
      .eq("id", selectedAdminThreadId);
    if (error) throw error;
    selectedAdminThreadId = null;
    await loadSupportInbox();
  } catch (error) {
    console.error("Could not close support conversation.", error);
    showToast(`Could not close conversation: ${authErrorMessage(error)}`);
    event.currentTarget.disabled = false;
  }
});

async function loadAdminSupportSummary() {
  const status = document.querySelector("#admin-support-inbox-status");
  const count = document.querySelector("#admin-support-open-count");
  if (!canManageSupportInbox()) return;
  try {
    const { count: openCount, error } = await supabaseClient
      .from("support_threads")
      .select("id", { count: "exact", head: true })
      .in("status", ["open", "waiting"]);
    if (error) throw error;
    count.textContent = String(openCount ?? 0);
    status.textContent = "";
  } catch (error) {
    console.error("Could not load support inbox summary.", error);
    count.textContent = "—";
    status.textContent = `Could not load support requests: ${authErrorMessage(error)}`;
  }
}

// userId -> { whatsapp_country_code, whatsapp_number } (readable by administrators and support agents).
async function loadContactsByUser(userIds) {
  const contacts = new Map();
  const ids = [...new Set(userIds.filter(Boolean))];
  for (let index = 0; index < ids.length; index += 200) {
    const { data, error } = await supabaseClient
      .from("profile_contacts")
      .select("user_id, whatsapp_country_code, whatsapp_number")
      .in("user_id", ids.slice(index, index + 200));
    if (error) {
      console.warn("Could not load member contact details.", error);
      return contacts;
    }
    (data ?? []).forEach(row => contacts.set(row.user_id, {
      whatsapp_country_code: row.whatsapp_country_code,
      whatsapp_number: row.whatsapp_number
    }));
  }
  return contacts;
}

function memberContactRecord(contacts, userId) {
  return contacts.get(userId) ?? { whatsapp_country_code: null, whatsapp_number: null };
}

function createWhatsAppContactControl(request, displayName, presetMessage = "") {
  const hasContactFields = Object.prototype.hasOwnProperty.call(request, "whatsapp_country_code")
    && Object.prototype.hasOwnProperty.call(request, "whatsapp_number");
  const hasCountryCode = /^\+[1-9]\d{0,2}$/.test(request.whatsapp_country_code ?? "");
  const number = `${request.whatsapp_country_code ?? ""}${request.whatsapp_number ?? ""}`;
  const digits = number.replace(/\D/g, "");
  const isValidNumber = hasCountryCode && digits.length >= 7 && digits.length <= 15;
  const control = document.createElement(isValidNumber ? "a" : "button");
  control.className = "admin-whatsapp-contact";
  if (isValidNumber) {
    control.href = `https://wa.me/${digits}${presetMessage ? `?text=${encodeURIComponent(presetMessage)}` : ""}`;
    control.target = "_blank";
    control.rel = "noopener noreferrer";
    const label = t("Contact {name} on WhatsApp", { name: displayName });
    control.setAttribute("aria-label", label);
    control.title = label;
  } else {
    control.type = "button";
    control.disabled = true;
    const label = !hasContactFields
      ? t("WhatsApp contact is unavailable until the latest database migration is applied.")
      : number.trim()
        ? t("WhatsApp number is not valid.")
        : t("This customer did not provide a WhatsApp number.");
    control.setAttribute("aria-label", label);
    control.title = label;
  }

  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  icon.setAttribute("viewBox", "0 0 32 32");
  icon.setAttribute("aria-hidden", "true");
  icon.setAttribute("focusable", "false");
  const background = document.createElementNS("http://www.w3.org/2000/svg", "circle");
  background.setAttribute("cx", "16");
  background.setAttribute("cy", "16");
  background.setAttribute("r", "15");
  background.setAttribute("fill", "#25D366");
  const bubble = document.createElementNS("http://www.w3.org/2000/svg", "path");
  bubble.setAttribute("d", "M16 5.2a10.7 10.7 0 0 0-9.2 16.2L5.5 26l4.8-1.3A10.7 10.7 0 1 0 16 5.2Z");
  bubble.setAttribute("fill", "none");
  bubble.setAttribute("stroke", "#fff");
  bubble.setAttribute("stroke-width", "1.7");
  const handset = document.createElementNS("http://www.w3.org/2000/svg", "path");
  handset.setAttribute("d", "M11.2 10.4c.4-.8.8-.8 1.2-.8h.8c.3 0 .6.1.8.6l1.1 2.5c.1.3.1.6-.1.9l-.8 1c-.2.2-.2.5 0 .8.7 1.2 1.8 2.3 3.1 3 .3.2.6.1.8-.1l1-1.2c.2-.3.6-.4.9-.2l2.4 1.1c.4.2.6.4.6.8 0 .4-.2 1.7-1 2.4-.8.8-1.8 1.1-3 .9-1.2-.2-3.1-1-5.3-2.9-2.7-2.3-4.3-5.2-4.5-6.1-.2-.9-.1-1.7.4-2.7.4-.7.9-1 1.6-1Z");
  handset.setAttribute("fill", "#fff");
  icon.append(background, bubble, handset);
  control.append(icon);
  return control;
}

function createAdminEntryRequestCard(request, proofUrl, proofError) {
  const card = document.createElement("article");
  card.className = "admin-entry-request-card";
  card.setAttribute("role", "listitem");

  const fullName = [request.first_name, request.last_name].filter(Boolean).join(" ");
  const displayName = fullName || t("Member");
  const info = document.createElement("div");
  info.className = "admin-entry-request-info";

  const heading = document.createElement("div");
  heading.className = "admin-entry-request-heading";
  const identity = document.createElement("div");
  identity.className = "admin-entry-request-identity";
  const name = document.createElement("h4");
  name.textContent = displayName;
  const nameRow = document.createElement("div");
  nameRow.className = "admin-entry-request-name-row";
  nameRow.append(name, createWhatsAppContactControl(request, displayName));
  identity.append(nameRow);
  if (request.username) {
    const username = document.createElement("small");
    username.className = "admin-entry-request-username";
    username.textContent = `@${request.username}`;
    identity.append(username);
  }
  const badge = document.createElement("span");
  badge.className = "admin-entry-request-status";
  badge.textContent = t(proofUrl ? "Awaiting review" : proofError ? "Proof link unavailable" : "Waiting for proof");
  heading.append(identity);
  info.append(heading);

  const details = document.createElement("div");
  details.className = "admin-entry-request-details";
  [
    [t("Email"), request.email || t("Unavailable")],
    [t("Board"), levels.find(level => level.key === request.plan_key)?.name ?? request.plan_key],
    [t("USDT receiving address"), request.usdt_address || t("Unavailable")],
    [
      t("Requested"),
      new Date(request.requested_at).toLocaleString(window.TRUSTGIFT_I18N?.getLocale() ?? navigator.language)
    ]
  ].forEach(([labelText, valueText]) => {
    const detail = document.createElement("div");
    detail.className = "admin-entry-request-detail";
    const label = document.createElement("span");
    label.textContent = labelText;
    const value = document.createElement("strong");
    value.textContent = valueText;
    detail.append(label, value);
    details.append(detail);
  });
  info.append(details);

  const proof = document.createElement("div");
  proof.className = "admin-entry-proof";
  const proofHeading = document.createElement("strong");
  proofHeading.textContent = t("Proof");
  proof.append(proofHeading, badge);
  if (proofUrl) {
    if (request.attachment_mime?.startsWith("image/")) {
      const preview = document.createElement("a");
      preview.className = "admin-entry-proof-image";
      preview.href = proofUrl;
      preview.target = "_blank";
      preview.rel = "noopener noreferrer";
      preview.setAttribute("aria-label", t("Open proof image: {name}", {
        name: request.attachment_name || t("Open attachment")
      }));
      const image = document.createElement("img");
      image.src = proofUrl;
      image.alt = t("Proof image from {name}", { name: displayName });
      image.loading = "lazy";
      preview.append(image);
      proof.append(preview);
    }
    const fileLink = document.createElement("a");
    fileLink.href = proofUrl;
    fileLink.target = "_blank";
    fileLink.rel = "noopener noreferrer";
    fileLink.textContent = t("Open proof: {name}", {
      name: request.attachment_name || t("Open attachment")
    });
    proof.append(fileLink);
  } else {
    const note = document.createElement("p");
    note.className = "admin-entry-proof-note";
    note.textContent = proofError
      ? t("Proof link unavailable. Refresh to try again.")
      : t("No proof uploaded yet.");
    proof.append(note);
  }

  const actions = createAdminEntryReviewActions(request.activity_id, {
    acceptDisabled: !proofUrl
  });
  card.append(info, proof, actions);
  return card;
}

function createAdminEntryReviewActions(activityId, { compact = false, acceptDisabled = false } = {}) {
  const actions = document.createElement("div");
  actions.className = compact ? "admin-plan-entry-actions" : "admin-entry-request-actions";
  actions.setAttribute("role", "group");
  actions.setAttribute("aria-label", t("Review this pending entry"));

  const accept = document.createElement("button");
  accept.type = "button";
  accept.className = "button admin-entry-accept";
  accept.dataset.entryReview = "accept";
  accept.dataset.activityId = activityId;
  accept.textContent = t(compact ? "Approve" : "Accept entry");
  accept.disabled = acceptDisabled;
  const reject = document.createElement("button");
  reject.type = "button";
  reject.className = "button admin-entry-reject";
  reject.dataset.entryReview = "reject";
  reject.dataset.activityId = activityId;
  reject.textContent = t(compact ? "Reject" : "Reject entry");
  actions.append(accept, reject);
  return actions;
}

let adminEntryRequests = [];
let adminEntryRequestLoadError = "";
const adminMembersPageSize = 50;
let adminMembersOffset = 0;
let adminMembersTotal = 0;
let adminMembersSearchTimer = null;
let adminMembersLoadSequence = 0;

const adminMemberAttachmentLabels = { entry_proof: "Entry proof", support: "Support attachment" };

function createAdminActionButton(label, action, extraClass = "") {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `button admin-user-action ${extraClass}`.trim();
  button.dataset.userAction = action;
  button.textContent = t(label);
  return button;
}

function createAdminMemberPosition(member, position) {
  const item = document.createElement("div");
  item.className = "admin-user-position";
  item.dataset.planKey = position.plan_key;

  const summary = document.createElement("div");
  summary.className = "admin-user-position-summary";
  const planName = document.createElement("strong");
  planName.textContent = position.plan_name || position.plan_key;
  const where = document.createElement("span");
  where.textContent = position.role === "beneficiary"
    ? t("Beneficiary of CENTER {number}", { number: position.center_number })
    : t("CENTER {center} · position {slot}/10", { center: position.center_number, slot: position.slot_number });
  summary.append(planName, where);
  item.append(summary);

  if (position.role !== "member") return item;

  const controls = document.createElement("div");
  controls.className = "admin-user-position-controls";
  const up = createAdminActionButton("Move up 1", "move-up", "secondary-copy");
  up.dataset.planKey = position.plan_key;
  up.dataset.center = String(position.center_number);
  up.dataset.slot = String(position.slot_number);
  up.disabled = position.slot_number <= 1;

  const centerSelect = document.createElement("select");
  centerSelect.setAttribute("aria-label", t("Target center"));
  centerSelect.dataset.moveCenter = position.plan_key;
  [1, 2, 3].forEach(number => {
    const option = new Option(t("CENTER {number}", { number }), String(number));
    option.selected = number === position.center_number;
    centerSelect.add(option);
  });
  const slotSelect = document.createElement("select");
  slotSelect.setAttribute("aria-label", t("Target position"));
  slotSelect.dataset.moveSlot = position.plan_key;
  for (let slot = 1; slot <= boardPositionCount; slot += 1) {
    const option = new Option(String(slot), String(slot));
    option.selected = slot === position.slot_number;
    slotSelect.add(option);
  }
  const down = createAdminActionButton("Move down 1", "move-down", "secondary-copy");
  down.dataset.planKey = position.plan_key;
  down.dataset.center = String(position.center_number);
  down.dataset.slot = String(position.slot_number);
  down.disabled = position.slot_number >= boardPositionCount;
  const apply = createAdminActionButton("Apply position", "move-to", "secondary-copy");
  apply.dataset.planKey = position.plan_key;
  controls.append(up, down, centerSelect, slotSelect, apply);
  item.append(controls);
  return item;
}

function createAdminMemberCard(member) {
  const card = document.createElement("article");
  card.className = `admin-platform-member-card admin-user-card${member.is_blocked ? " is-blocked" : ""}`;
  card.dataset.userId = member.user_id;
  card.dataset.username = member.username || "";
  const displayName = member.full_name || member.username || t("Member");

  // Column 1: identity, contact and state
  const heading = document.createElement("div");
  heading.className = "admin-platform-member-heading";
  const identity = document.createElement("div");
  identity.className = "admin-platform-member-identity";
  const nameRow = document.createElement("div");
  nameRow.className = "admin-entry-request-name-row";
  const name = document.createElement("h3");
  name.textContent = displayName;
  nameRow.append(name, createWhatsAppContactControl(
    member,
    displayName,
    t("Hello {name}, this is the TrustGift administration team contacting you about your account.", { name: displayName })
  ));
  identity.append(nameRow);
  if (member.username) {
    const username = document.createElement("small");
    username.className = "admin-entry-request-username";
    username.textContent = `@${member.username}`;
    identity.append(username);
  }
  const state = document.createElement("span");
  state.className = `admin-user-state ${member.is_blocked ? "blocked" : "active"}`;
  state.textContent = member.is_blocked ? t("Blocked") : t("Active");
  identity.append(state);
  heading.append(identity);

  const contact = document.createElement("dl");
  contact.className = "admin-user-contact";
  [
    [t("Email"), member.email],
    [t("Phone"), member.phone],
    [t("Joined"), member.created_at
      ? new Date(member.created_at).toLocaleDateString(window.TRUSTGIFT_I18N?.getLocale() ?? navigator.language)
      : null]
  ].forEach(([label, value]) => {
    const term = document.createElement("dt");
    term.textContent = label;
    const description = document.createElement("dd");
    description.textContent = value || t("Unavailable");
    contact.append(term, description);
  });
  if (member.is_blocked && member.blocked_reason) {
    const reason = document.createElement("p");
    reason.className = "admin-user-block-reason";
    reason.textContent = t("Block reason: {reason}", { reason: member.blocked_reason });
    heading.append(contact, reason);
  } else {
    heading.append(contact);
  }

  // Column 2: plan, board position, wallet
  const plans = document.createElement("div");
  plans.className = "admin-platform-member-plans";
  const planLine = document.createElement("p");
  planLine.className = "admin-user-plan-line";
  const highest = levels.find(level => level.key === member.highest_plan_key);
  planLine.textContent = highest
    ? t("Current plan: {plan}", { plan: highest.name })
    : t("No confirmed plan yet.");
  plans.append(planLine);
  if (!member.positions.length) {
    const none = document.createElement("p");
    none.className = "admin-member-no-plans";
    none.textContent = t("No board position yet.");
    plans.append(none);
  }
  member.positions.forEach(position => plans.append(createAdminMemberPosition(member, position)));
  if (member.usdt_address) {
    const wallet = document.createElement("div");
    wallet.className = "admin-member-wallet";
    const walletLabel = document.createElement("span");
    walletLabel.textContent = t("USDT wallet (BEP-20)");
    const walletRow = document.createElement("div");
    walletRow.className = "admin-member-wallet-row";
    const address = document.createElement("code");
    address.textContent = member.usdt_address;
    const copy = createAdminActionButton("Copy wallet", "copy-wallet", "secondary-copy");
    copy.dataset.wallet = member.usdt_address;
    walletRow.append(address, copy);
    wallet.append(walletLabel, walletRow);
    plans.append(wallet);
  }

  // Column 3: attachment and actions
  const side = document.createElement("div");
  side.className = "admin-user-side";
  const attachment = document.createElement("div");
  attachment.className = "admin-user-attachment";
  const attachmentTitle = document.createElement("strong");
  attachmentTitle.textContent = t("Latest attachment");
  attachment.append(attachmentTitle);
  if (member.latest_attachment?.path) {
    const meta = document.createElement("span");
    meta.textContent = `${t(adminMemberAttachmentLabels[member.latest_attachment.source] || "Attachment")} · ${member.latest_attachment.name || ""}`;
    const view = createAdminActionButton("View attachment", "view-attachment", "secondary-copy");
    view.dataset.path = member.latest_attachment.path;
    view.dataset.name = member.latest_attachment.name || "";
    view.dataset.mime = member.latest_attachment.mime || "";
    const preview = document.createElement("div");
    preview.className = "admin-user-attachment-preview";
    preview.hidden = true;
    attachment.append(meta, view, preview);
  } else {
    const none = document.createElement("span");
    none.textContent = t("No attachment uploaded.");
    attachment.append(none);
  }

  const actions = document.createElement("div");
  actions.className = "admin-user-actions";
  actions.setAttribute("role", "group");
  actions.setAttribute("aria-label", t("User actions"));
  const nextPlan = levels.find(level => level.key === member.next_plan_key);
  const promote = createAdminActionButton("Promote plan", "promote");
  if (nextPlan) promote.textContent = t("Promote to {plan}", { plan: nextPlan.name });
  promote.dataset.nextPlan = member.next_plan_key || "";
  promote.disabled = !nextPlan || member.is_blocked;
  const highestIndex = levels.findIndex(level => level.key === member.highest_plan_key);
  const lowerPlan = highestIndex > 0 ? levels[highestIndex - 1] : null;
  const demote = createAdminActionButton("Demote plan", "demote", "admin-user-demote");
  if (lowerPlan) demote.textContent = t("Demote to {plan}", { plan: lowerPlan.name });
  demote.dataset.fromPlan = highestIndex >= 0 ? levels[highestIndex].name : "";
  demote.dataset.toPlan = lowerPlan?.name ?? "";
  demote.disabled = !lowerPlan;
  const block = createAdminActionButton(member.is_blocked ? "Unblock user" : "Block user", member.is_blocked ? "unblock" : "block");
  const remove = createAdminActionButton("Delete user", "delete", "admin-user-delete");
  if (member.is_protected) {
    [block, remove].forEach(button => {
      button.disabled = true;
      button.title = t("Administrator accounts and your own account cannot be blocked or deleted.");
    });
  }
  actions.append(promote, demote, block, remove);
  side.append(attachment, actions);

  card.append(heading, plans, side);
  return card;
}

function renderAdminPlatformMembers(members) {
  const list = document.querySelector("#admin-platform-members");
  list.replaceChildren();
  if (!members.length) {
    const empty = document.createElement("p");
    empty.className = "admin-entry-empty";
    empty.textContent = t("No members match these filters.");
    list.append(empty);
    return;
  }
  list.append(...members.map(member => createAdminMemberCard({
    ...member,
    positions: Array.isArray(member.positions) ? member.positions : []
  })));
}

async function loadAdminPlatformMembers() {
  if (!isTrustGiftAdmin()) return;
  const loadSequence = ++adminMembersLoadSequence;
  const status = document.querySelector("#admin-members-status");
  const search = document.querySelector("#admin-members-search").value.trim().replace(/^@/, "");
  const planKey = document.querySelector("#admin-members-plan-filter").value; // user state filter
  const previous = document.querySelector("#admin-members-previous");
  const next = document.querySelector("#admin-members-next");
  previous.disabled = true;
  next.disabled = true;
  status.textContent = t("Loading platform members…");

  try {
    const { data: members, error } = await supabaseClient.rpc("admin_list_users", {
      p_search: search || null,
      p_state: planKey,
      p_limit: adminMembersPageSize,
      p_offset: adminMembersOffset
    });
    if (error) throw error;
    if (loadSequence !== adminMembersLoadSequence) return;

    const result = members ?? [];
    adminMembersTotal = Number(result[0]?.total_count ?? 0);
    renderAdminPlatformMembers(result);
    const firstItem = result.length ? adminMembersOffset + 1 : 0;
    const lastItem = adminMembersOffset + result.length;
    status.textContent = t("Showing {first}–{last} of {total} members.", {
      first: firstItem,
      last: lastItem,
      total: adminMembersTotal
    });
    document.querySelector("#admin-members-page").textContent = t("Page {page}", {
      page: Math.floor(adminMembersOffset / adminMembersPageSize) + 1
    });
    previous.disabled = adminMembersOffset === 0;
    next.disabled = adminMembersOffset + result.length >= adminMembersTotal;
  } catch (error) {
    if (loadSequence !== adminMembersLoadSequence) return;
    console.error("Could not load platform members for the administrator.", error);
    document.querySelector("#admin-platform-members").replaceChildren();
    status.textContent = t("Could not load platform members: {error}", { error: authErrorMessage(error) });
  }
}

function renderAdminEntryRequests() {
  const list = document.querySelector("#admin-entry-request-list");
  const planFilter = document.querySelector("#admin-entry-plan-filter").value;
  const search = document.querySelector("#admin-entry-search").value.trim().toLocaleLowerCase();
  const filteredRequests = adminEntryRequests.filter(({ request }) => {
    if (planFilter !== "all" && request.plan_key !== planFilter) return false;
    if (!search) return true;
    const searchText = [
      request.username ? `@${request.username}` : null,
      request.first_name,
      request.last_name,
      request.email
    ].filter(Boolean).join(" ").toLocaleLowerCase();
    return searchText.includes(search);
  });

  list.replaceChildren();
  if (!filteredRequests.length) {
    const empty = document.createElement("p");
    empty.className = "admin-entry-empty";
    empty.textContent = adminEntryRequestLoadError
      || (adminEntryRequests.length ? t("No requests match the current filters.") : t("No pending entry requests."));
    list.append(empty);
    return;
  }
  list.append(...filteredRequests.map(({ request, proofUrl, proofError }) =>
    createAdminEntryRequestCard(request, proofUrl, proofError)
  ));
}

async function loadAdminEntryRequests() {
  if (!isTrustGiftAdmin()) return;
  const status = document.querySelector("#admin-entry-review-status");
  status.textContent = t("Loading entry requests…");
  adminEntryRequestLoadError = "";

  try {
    const { data: requests, error } = await supabaseClient.rpc("admin_plan_entry_requests");
    if (error) throw error;

    let failedProofLinks = 0;
    adminEntryRequests = await Promise.all((requests ?? []).map(async request => {
      let proofUrl = null;
      let proofError = null;
      if (request.attachment_path) {
        try {
          const { data, error: signedUrlError } = await supabaseClient.storage
            .from("support-attachments")
            .createSignedUrl(request.attachment_path, 600);
          if (signedUrlError) throw signedUrlError;
          proofUrl = data.signedUrl;
        } catch (error) {
          proofError = error;
          failedProofLinks += 1;
          console.error("Could not create a signed URL for an entry proof.", error);
        }
      }
      return { request, proofUrl, proofError };
    }));
    renderAdminEntryRequests();
    if (!requests?.length) {
      status.textContent = "";
      return;
    }
    status.textContent = failedProofLinks
      ? t("{count} pending requests shown; {failed} proof links could not be opened. Refresh to retry.", {
        count: requests.length,
        failed: failedProofLinks
      })
      : t("Showing {count} pending entry requests.", { count: requests.length });
  } catch (error) {
    console.error("Could not load pending entry requests for the administrator.", error);
    adminEntryRequests = [];
    adminEntryRequestLoadError = t("Could not load entry requests: {error}", { error: authErrorMessage(error) });
    renderAdminEntryRequests();
    status.textContent = adminEntryRequestLoadError;
  }
}

function applyAdminActivityStatusFilter() {
  const rows = document.querySelector("#admin-plan-activity-rows");
  const selectedStatus = document.querySelector("#admin-activity-status-filter").value;
  const activityRows = [...rows.querySelectorAll("tr[data-entry-statuses]")];
  let visibleRows = 0;
  activityRows.forEach(row => {
    const statuses = row.dataset.entryStatuses.split(" ").filter(Boolean);
    const isVisible = selectedStatus === "all" || statuses.includes(selectedStatus);
    row.hidden = !isVisible;
    if (isVisible) visibleRows += 1;
    row.querySelectorAll(".admin-plan-entry").forEach(entry => {
      entry.hidden = selectedStatus !== "all" && entry.dataset.entryStatus !== selectedStatus;
    });
  });

  rows.querySelector(".admin-activity-filter-empty")?.remove();
  if (selectedStatus !== "all" && activityRows.length && !visibleRows) {
    const row = document.createElement("tr");
    row.className = "admin-activity-filter-empty";
    const empty = document.createElement("td");
    empty.colSpan = 6;
    empty.className = "leaderboard-empty";
    empty.textContent = t("No activity for the selected status.");
    row.append(empty);
    rows.append(row);
  }
}

async function loadAdminConfirmedTotals() {
  if (!isTrustGiftAdmin() || !supabaseClient) return;
  const rows = document.querySelector("#admin-confirmed-rows");
  const status = document.querySelector("#admin-confirmed-status");
  try {
    const { data, error } = await supabaseClient.rpc("admin_confirmed_plan_totals");
    if (error) throw error;
    const plans = data ?? [];
    rows.replaceChildren();
    let grandCount = 0;
    let grandTotal = 0;
    plans.forEach(plan => {
      const count = Number(plan.confirmed_count) || 0;
      const total = Number(plan.confirmed_total) || 0;
      grandCount += count;
      grandTotal += total;
      const row = document.createElement("tr");
      const cells = [
        plan.plan_name || plan.plan_key,
        formatNumber(plan.entry_amount),
        String(count),
        formatNumber(total)
      ];
      cells.forEach(text => {
        const cell = document.createElement("td");
        cell.textContent = text;
        row.append(cell);
      });
      rows.append(row);
    });
    if (!plans.length) {
      const row = document.createElement("tr");
      const cell = document.createElement("td");
      cell.colSpan = 4;
      cell.className = "leaderboard-empty";
      cell.textContent = t("No plans found.");
      row.append(cell);
      rows.append(row);
    }
    document.querySelector("#admin-confirmed-grand-count").textContent = String(grandCount);
    document.querySelector("#admin-confirmed-grand-total").textContent = formatNumber(grandTotal);
    document.querySelector("#admin-confirmed-total").textContent = formatNumber(grandTotal);
    document.querySelector("#admin-confirmed-count").textContent = t("{count} confirmed entries", { count: grandCount });
    status.textContent = "";
  } catch (error) {
    console.error("Could not load confirmed plan totals.", error);
    document.querySelector("#admin-confirmed-total").textContent = "—";
    status.textContent = t("Could not load confirmed plan totals: {error}", { error: authErrorMessage(error) });
  }
}

async function loadAdminPlanActivity() {
  if (!isTrustGiftAdmin()) return;
  const status = document.querySelector("#admin-plan-activity-status");
  const rows = document.querySelector("#admin-plan-activity-rows");
  const chart = document.querySelector("#admin-plan-chart");
  const refresh = document.querySelector("#refresh-plan-activity");
  refresh.disabled = true;
  status.textContent = t("Loading plan activity…");
  await loadAdminEntryRequests();
  await loadAdminClientAnalytics();
  try {
    const { data: activities, error } = await supabaseClient
      .from("plan_activity_events")
      .select("id, user_id, plan_key, event_type, entry_status, confirmed_at, rejected_at, attachment_path, attachment_name, created_at")
      .order("created_at", { ascending: false })
      .limit(200);
    if (error) throw error;

    const groups = new Map();
    const planCounts = new Map(levels.map(level => [level.key, 0]));
    let pendingCount = 0;
    let confirmedCount = 0;
    let rejectedCount = 0;
    let fileCount = 0;
    (activities ?? []).forEach(activity => {
      const groupKey = `${activity.user_id}:${activity.plan_key}`;
      let group = groups.get(groupKey);
      if (!group) {
        group = {
          userId: activity.user_id,
          planKey: activity.plan_key,
          selectedAt: null,
          latestActivityAt: activity.created_at,
          entries: [],
          files: []
        };
        groups.set(groupKey, group);
      }
      if (activity.event_type === "plan_selected") {
        group.selectedAt = group.selectedAt ?? activity.created_at;
      } else if (activity.event_type === "entry_requested" || activity.event_type === "demo_entry") {
        group.entries.push(activity);
        if (activity.entry_status === "confirmed") confirmedCount += 1;
        else if (activity.entry_status === "rejected") rejectedCount += 1;
        else if (activity.entry_status === "pending") pendingCount += 1;
      } else if (activity.event_type === "attachment_submitted") {
        group.files.push(activity);
        fileCount += 1;
      }
    });
    groups.forEach(group => {
      planCounts.set(group.planKey, (planCounts.get(group.planKey) ?? 0) + 1);
    });

    const userIds = [...new Set([...groups.values()].map(group => group.userId))];
    const profilesById = new Map();
    if (userIds.length) {
      const { data: profiles, error: profilesError } = await supabaseClient
        .from("profiles")
        .select("id, username, first_name, last_name, country")
        .in("id", userIds);
      if (profilesError) throw profilesError;
      (profiles ?? []).forEach(profile => profilesById.set(profile.id, profile));
    }
    const contactsById = userIds.length ? await loadContactsByUser(userIds) : new Map();

    const fileUrls = new Map();
    let failedFileLinks = 0;
    await Promise.all([...groups.values()].flatMap(group => group.files.map(async file => {
      try {
        const { data, error: signedUrlError } = await supabaseClient.storage
          .from("support-attachments")
          .createSignedUrl(file.attachment_path, 600);
        if (signedUrlError) throw signedUrlError;
        fileUrls.set(file.id, data.signedUrl);
      } catch (error) {
        failedFileLinks += 1;
        console.error("Could not create a signed URL for an activity attachment.", error);
      }
    })));

    document.querySelector("#admin-plan-members-count").textContent = String(groups.size);
    document.querySelector("#admin-plan-pending-count").textContent = String(pendingCount);
    document.querySelector("#admin-plan-confirmed-count").textContent = String(confirmedCount);
    document.querySelector("#admin-plan-rejected-count").textContent = String(rejectedCount);
    document.querySelector("#admin-plan-files-count").textContent = String(fileCount);
    chart.replaceChildren();
    const highestPlanCount = Math.max(1, ...planCounts.values());
    levels.forEach(level => {
      const count = planCounts.get(level.key) ?? 0;
      const item = document.createElement("div");
      item.className = "admin-plan-chart-row";
      const label = document.createElement("span");
      label.textContent = level.name;
      const track = document.createElement("div");
      track.className = "admin-plan-chart-track";
      const bar = document.createElement("span");
      bar.className = "admin-plan-chart-bar";
      bar.style.width = `${Math.round((count / highestPlanCount) * 100)}%`;
      track.append(bar);
      const value = document.createElement("strong");
      value.textContent = String(count);
      item.append(label, track, value);
      chart.append(item);
    });

    rows.replaceChildren();
    if (!groups.size) {
      const row = document.createElement("tr");
      const empty = document.createElement("td");
      empty.colSpan = 6;
      empty.className = "leaderboard-empty";
      empty.textContent = t("No plan activity yet.");
      row.append(empty);
      rows.append(row);
    }

    [...groups.values()].forEach(group => {
      const profile = profilesById.get(group.userId);
      const row = document.createElement("tr");
      row.dataset.entryStatuses = group.entries
        .map(entry => entry.entry_status)
        .filter(Boolean)
        .join(" ");
      const memberCell = document.createElement("td");
      const member = document.createElement("div");
      member.className = "admin-plan-member";
      const fullName = [profile?.first_name, profile?.last_name].filter(Boolean).join(" ");
      const name = document.createElement("strong");
      name.textContent = fullName || (profile?.username ? `@${profile.username}` : t("Member"));
      const details = document.createElement("small");
      details.textContent = [profile?.username ? `@${profile.username}` : null, profile?.country]
        .filter(Boolean)
        .join(" · ") || group.userId.slice(0, 8);
      member.append(name, details);
      memberCell.append(member, createWhatsAppContactControl(
        memberContactRecord(contactsById, group.userId), name.textContent
      ));

      const planCell = document.createElement("td");
      planCell.textContent = levels.find(level => level.key === group.planKey)?.name ?? group.planKey;

      const selectedCell = document.createElement("td");
      selectedCell.textContent = group.selectedAt
        ? new Date(group.selectedAt).toLocaleString(window.TRUSTGIFT_I18N?.getLocale() ?? navigator.language)
        : t("No plan selected");

      const entriesCell = document.createElement("td");
      if (!group.entries.length) {
        entriesCell.textContent = t("No entry request");
      } else {
        group.entries.forEach(entry => {
          const entryRow = document.createElement("div");
          entryRow.className = "admin-plan-entry";
          entryRow.dataset.entryStatus = entry.entry_status || "pending";
          const state = document.createElement("span");
          const isConfirmed = entry.entry_status === "confirmed";
          const isRejected = entry.entry_status === "rejected";
          state.className = `admin-plan-entry-state ${isConfirmed ? "confirmed" : isRejected ? "rejected" : "pending"}`;
          state.textContent = t(isConfirmed ? "Accepted" : isRejected ? "Rejected" : "Pending acceptance");
          const timestamp = document.createElement("small");
          const eventTime = entry.confirmed_at || entry.rejected_at || entry.created_at;
          timestamp.textContent = new Date(eventTime).toLocaleString(
            window.TRUSTGIFT_I18N?.getLocale() ?? navigator.language
          );
          entryRow.append(state, timestamp);
          entriesCell.append(entryRow);
        });
      }

      const filesCell = document.createElement("td");
      if (!group.files.length) {
        filesCell.textContent = t("No file");
      } else {
        const pendingEntry = group.entries.find(entry =>
          entry.event_type === "entry_requested" && entry.entry_status === "pending"
        );
        group.files.forEach(file => {
          const fileRow = document.createElement("div");
          fileRow.className = "admin-plan-file-row";
          const fileUrl = fileUrls.get(file.id);
          if (fileUrl) {
            const fileLink = document.createElement("a");
            fileLink.className = "admin-plan-file";
            fileLink.href = fileUrl;
            fileLink.target = "_blank";
            fileLink.rel = "noopener noreferrer";
            fileLink.textContent = file.attachment_name || t("Open attachment");
            fileRow.append(fileLink);
          } else {
            const unavailable = document.createElement("span");
            unavailable.textContent = t("Proof link unavailable. Refresh to try again.");
            fileRow.append(unavailable);
          }
          const timestamp = document.createElement("small");
          timestamp.textContent = new Date(file.created_at).toLocaleString(
            window.TRUSTGIFT_I18N?.getLocale() ?? navigator.language
          );
          fileRow.append(timestamp);
          if (pendingEntry && file === group.files[0]) {
            fileRow.append(createAdminEntryReviewActions(pendingEntry.id, { compact: true }));
          }
          filesCell.append(fileRow);
        });
      }

      const latestCell = document.createElement("td");
      latestCell.textContent = new Date(group.latestActivityAt).toLocaleString(
        window.TRUSTGIFT_I18N?.getLocale() ?? navigator.language
      );
      row.append(memberCell, planCell, selectedCell, entriesCell, filesCell, latestCell);
      rows.append(row);
    });
    applyAdminActivityStatusFilter();
    status.textContent = failedFileLinks
      ? t("Showing {count} member-board records; {failed} proof links could not be opened.", {
        count: groups.size,
        failed: failedFileLinks
      })
      : t("Showing {count} member-board records from the latest 200 activity events.", { count: groups.size });
  } catch (error) {
    console.error("Could not load plan activity for the administrator.", error);
    status.textContent = t("Could not load plan activity: {error}", { error: authErrorMessage(error) });
  } finally {
    refresh.disabled = false;
  }
}

function renderAdminCenterSummary() {
  const summary = document.querySelector("#admin-centers-summary");
  summary.replaceChildren();
  if (!currentUser || boardsLoadedForUserId !== currentUser.id) {
    const empty = document.createElement("p");
    empty.className = "admin-center-empty";
    empty.textContent = t("Center data is not available. Refresh to load persisted board state.");
    summary.append(empty);
    return;
  }

  boardState.tables.forEach((table, tableIndex) => {
    const level = levels[tableIndex];
    if (!level || !Array.isArray(table.centers) || table.centers.length !== parallelCenterCount) return;
    const plan = document.createElement("section");
    plan.className = "admin-center-plan";
    const heading = document.createElement("h3");
    heading.textContent = level.name;
    plan.append(heading);

    const centers = document.createElement("div");
    centers.className = "admin-parallel-centers-grid";
    table.centers.forEach(center => {
      const card = document.createElement("article");
      card.className = "admin-parallel-center-card";
      const centerHeading = document.createElement("div");
      centerHeading.className = "admin-center-card-heading";
      const title = document.createElement("h4");
      title.textContent = t("CENTER {number}", { number: center.centerNumber });
      centerHeading.append(title);
      if (table.isUnlocked) {
        const active = document.createElement("span");
        active.className = "admin-center-active";
        active.textContent = t("Active");
        centerHeading.append(active);
      }

      const beneficiary = document.createElement("div");
      beneficiary.className = "admin-center-beneficiary";
      const beneficiaryLabel = document.createElement("span");
      beneficiaryLabel.textContent = t("Beneficiary");
      const beneficiaryName = document.createElement("strong");
      beneficiaryName.textContent = center.centerUser || t("Unassigned");
      beneficiary.append(beneficiaryLabel, beneficiaryName);

      const uniqueId = document.createElement("div");
      uniqueId.className = "admin-center-unique-id";
      const uniqueIdLabel = document.createElement("span");
      uniqueIdLabel.textContent = t("Beneficiary ID");
      const uniqueIdValue = document.createElement("strong");
      uniqueIdValue.textContent = center.centerId || t("Unassigned");
      uniqueId.append(uniqueIdLabel, uniqueIdValue);

      const metrics = document.createElement("div");
      metrics.className = "admin-center-metrics";
      const giftsMetric = document.createElement("div");
      const giftsLabel = document.createElement("span");
      giftsLabel.textContent = t("Gifts received");
      const giftsCount = document.createElement("strong");
      giftsCount.textContent = String(center.giftsReceivedCount);
      giftsMetric.append(giftsLabel, giftsCount);
      const progressMetric = document.createElement("div");
      const progressLabel = document.createElement("span");
      progressLabel.textContent = `${t("Cycle {number}", { number: center.cycleNumber })} · ${t("{count}/10 validated donors", { count: center.validatedDonors })}`;
      const progressTrack = document.createElement("div");
      progressTrack.className = "admin-center-progress";
      progressTrack.setAttribute("role", "progressbar");
      progressTrack.setAttribute("aria-valuemin", "0");
      progressTrack.setAttribute("aria-valuemax", String(boardPositionCount));
      progressTrack.setAttribute("aria-valuenow", String(center.entriesThisCycle));
      const progressBar = document.createElement("span");
      progressBar.style.width = `${Math.round((center.entriesThisCycle / boardPositionCount) * 100)}%`;
      progressTrack.append(progressBar);
      progressMetric.append(progressLabel, progressTrack);
      const nextMetric = document.createElement("div");
      const nextLabel = document.createElement("span");
      nextLabel.textContent = t("Next eligible beneficiary");
      const nextValue = document.createElement("strong");
      nextValue.textContent = center.cycleStatus === "awaiting_beneficiary"
        ? t("Awaiting beneficiary")
        : (center.nextEligibleBeneficiary ? `@${center.nextEligibleBeneficiary}` : t("Pending"));
      nextMetric.append(nextLabel, nextValue);
      metrics.append(giftsMetric, progressMetric, nextMetric);

      const positionsHeading = document.createElement("h5");
      positionsHeading.textContent = t("10 Gift Positions");
      const positions = document.createElement("div");
      positions.className = "ten-positions-grid admin-ten-positions-grid";
      center.positions.forEach(position => {
        const positionCard = document.createElement("div");
        positionCard.className = "admin-center-position";
        const place = document.createElement("strong");
        place.textContent = t("Place {number}", { number: position.placeNumber });
        const member = document.createElement("span");
        member.className = "admin-center-position-member";
        member.textContent = position.username || t("Available");
        const status = document.createElement("span");
        const statusClass = position.status.replace("_", "-");
        status.className = `position-status-tag ${statusClass}`;
        const statusLabel = {
          available: "Available",
          "in-line": "In Line",
          validated: "Validated",
          completed: "Completed"
        }[statusClass];
        status.textContent = t(statusLabel);
        positionCard.append(place, member, status);
        positions.append(positionCard);
      });

      const queue = document.createElement("section");
      queue.className = "admin-center-queue";
      const queueHeading = document.createElement("h5");
      queueHeading.textContent = t("FIFO Waiting Queue");
      const queueCount = document.createElement("p");
      queueCount.textContent = t("Total members: {count}", { count: center.fifoQueue.length });
      const next = document.createElement("p");
      next.textContent = t("Next eligible member: {member}", {
        member: center.fifoQueue[0]?.username || t("None")
      });
      queue.append(queueHeading, queueCount, next);
      if (!center.fifoQueue.length) {
        const emptyQueue = document.createElement("p");
        emptyQueue.className = "admin-center-empty";
        emptyQueue.textContent = t("No members waiting in queue yet.");
        queue.append(emptyQueue);
      } else {
        const queueList = document.createElement("ol");
        queueList.className = "admin-center-fifo-list";
        center.fifoQueue.forEach(entry => {
          const item = document.createElement("li");
          const order = document.createElement("strong");
          order.textContent = String(entry.order);
          const username = document.createElement("span");
          username.textContent = entry.username;
          const queueStatus = document.createElement("span");
          const queueStatusClass = entry.status.replace("_", "-");
          queueStatus.className = `position-status-tag ${queueStatusClass}`;
          const queueStatusLabel = {
            available: "Available",
            "in-line": "In Line",
            validated: "Validated",
            completed: "Completed"
          }[queueStatusClass];
          queueStatus.textContent = t(queueStatusLabel);
          item.append(order, username, queueStatus);
          queueList.append(item);
        });
        queue.append(queueList);
      }

      card.append(centerHeading, beneficiary, uniqueId, metrics, positionsHeading, positions, queue);
      centers.append(card);
    });
    plan.append(centers);
    const completedBlock = document.createElement("section");
    completedBlock.className = "admin-center-history";
    const activeCenters = table.centers.filter(center => center.sequenceState !== "completed");
    completedBlock.innerHTML = `<h4>${t("Active & Pending Centers")}</h4>
      <p>${activeCenters.map(center => `${t("Center {number}", { number: center.centerNumber })}: ${center.sequenceState === "filling" ? t("Filling now") : t("Waiting turn")} (${center.entriesThisCycle}/${boardPositionCount})`).join(" · ")}</p>
      <h4>${t("Completed Centers")} (${table.completedCenters.length})</h4>
      ${renderCompletedCentersHtml(table, true)}
      <details class="admin-fifo-full"><summary>${t("FIFO Queue ({total} members)", { total: table.fifoTotal })} · ${t("Complete Member History")}</summary>
        ${renderFifoListHtml(table.fifoAll)}
      </details>`;
    plan.append(completedBlock);
    summary.append(plan);
  });
}

let adminTabInitialised = false;
let currentAdminSection = "overview";
const adminTabList = document.querySelector(".admin-tabs");
function activateAdminTab(tabName, moveFocus = false) {
  const tabs = [...adminTabList.querySelectorAll("[data-admin-tab]")];
  const selectedTab = tabs.find(tab => tab.dataset.adminTab === tabName);
  if (!selectedTab) return;
  tabs.forEach(tab => {
    const isSelected = tab === selectedTab;
    tab.setAttribute("aria-selected", String(isSelected));
    tab.tabIndex = isSelected ? 0 : -1;
    document.querySelector(`#${tab.getAttribute("aria-controls")}`).hidden = !isSelected;
  });
  document.querySelectorAll("#nav-menu-admin [data-admin-tab-link]").forEach(link => {
    const isCurrent = link.dataset.adminTabLink === tabName && location.hash === "#admin-tools";
    link.classList.toggle("active", isCurrent);
    if (isCurrent) link.setAttribute("aria-current", "page"); else link.removeAttribute("aria-current");
  });
  currentAdminSection = tabName;
  if (moveFocus) selectedTab.focus();
}

adminTabList.addEventListener("click", event => {
  const tab = event.target.closest("[data-admin-tab]");
  if (tab) activateAdminTab(tab.dataset.adminTab);
});

adminTabList.addEventListener("keydown", event => {
  const tabs = [...adminTabList.querySelectorAll("[data-admin-tab]")];
  const currentIndex = tabs.indexOf(event.target.closest("[data-admin-tab]"));
  if (currentIndex < 0) return;
  let nextIndex = currentIndex;
  if (event.key === "ArrowRight") nextIndex = (currentIndex + 1) % tabs.length;
  else if (event.key === "ArrowLeft") nextIndex = (currentIndex - 1 + tabs.length) % tabs.length;
  else if (event.key === "Home") nextIndex = 0;
  else if (event.key === "End") nextIndex = tabs.length - 1;
  else return;
  event.preventDefault();
  activateAdminTab(tabs[nextIndex].dataset.adminTab, true);
});

document.querySelector("#admin-entry-plan-filter").addEventListener("change", renderAdminEntryRequests);
document.querySelector("#admin-entry-search").addEventListener("input", renderAdminEntryRequests);
document.querySelector("#admin-activity-status-filter").addEventListener("change", applyAdminActivityStatusFilter);
document.querySelector("#admin-members-search").addEventListener("input", () => {
  clearTimeout(adminMembersSearchTimer);
  adminMembersSearchTimer = setTimeout(() => {
    adminMembersOffset = 0;
    loadAdminPlatformMembers();
  }, 250);
});
document.querySelector("#admin-members-plan-filter").addEventListener("change", () => {
  adminMembersOffset = 0;
  loadAdminPlatformMembers();
});
document.querySelector("#admin-members-previous").addEventListener("click", () => {
  if (adminMembersOffset === 0) return;
  adminMembersOffset = Math.max(0, adminMembersOffset - adminMembersPageSize);
  loadAdminPlatformMembers();
});
document.querySelector("#admin-members-next").addEventListener("click", () => {
  if (adminMembersOffset + adminMembersPageSize >= adminMembersTotal) return;
  adminMembersOffset += adminMembersPageSize;
  loadAdminPlatformMembers();
});

async function runAdminUserAction(card, button, task, successMessage) {
  const status = document.querySelector("#admin-members-status");
  const controls = card.querySelectorAll("button, select");
  controls.forEach(control => { control.disabled = true; });
  status.textContent = t("Working…");
  try {
    await task();
    status.textContent = successMessage;
    try {
      await loadBoardsState();
      renderAdminCenterSummary();
    } catch (boardError) {
      console.error("The user action succeeded, but the board view could not be refreshed.", boardError);
    }
    await loadAdminPlanActivity();
    await loadAdminConfirmedTotals();
    // Reloading the list replaces the card, restoring the correct enabled state.
    const keepMessage = successMessage;
    await loadAdminPlatformMembers();
    status.textContent = keepMessage;
  } catch (error) {
    console.error("Administrator user action failed.", error);
    status.textContent = t("Action failed: {error}", { error: authErrorMessage(error) });
    controls.forEach(control => { control.disabled = false; });
    // Re-evaluate states that must stay disabled (e.g. first position, protected accounts).
    await loadAdminPlatformMembers();
    status.textContent = t("Action failed: {error}", { error: authErrorMessage(error) });
  }
}


document.querySelector("#admin-platform-members").addEventListener("click", async event => {
  const button = event.target.closest("[data-user-action]");
  if (!button || !isTrustGiftAdmin() || !supabaseClient) return;
  const card = button.closest(".admin-user-card");
  if (!card) return;
  const action = button.dataset.userAction;
  const userId = card.dataset.userId;
  const username = card.dataset.username;
  const label = username ? `@${username}` : t("this member");
  const status = document.querySelector("#admin-members-status");

  if (action === "copy-wallet") {
    try {
      await navigator.clipboard.writeText(button.dataset.wallet);
      status.textContent = t("Wallet address copied.");
    } catch (error) {
      status.textContent = t("Could not copy wallet address: {error}", { error: authErrorMessage(error) });
    }
    return;
  }

  if (action === "view-attachment") {
    const preview = card.querySelector(".admin-user-attachment-preview");
    button.disabled = true;
    try {
      const { data, error } = await supabaseClient.storage
        .from("support-attachments")
        .createSignedUrl(button.dataset.path, 600);
      if (error) throw error;
      preview.replaceChildren();
      const mime = button.dataset.mime;
      if (mime.startsWith("image/")) {
        const link = document.createElement("a");
        link.href = data.signedUrl;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
        const image = document.createElement("img");
        image.src = data.signedUrl;
        image.alt = t("Attachment from {name}", { name: label });
        link.append(image);
        preview.append(link);
      }
      const open = document.createElement("a");
      open.href = data.signedUrl;
      open.target = "_blank";
      open.rel = "noopener noreferrer";
      open.textContent = mime === "application/pdf"
        ? t("Open PDF: {name}", { name: button.dataset.name })
        : t("Open file: {name}", { name: button.dataset.name });
      preview.append(open);
      preview.hidden = false;
      status.textContent = t("Attachment link is valid for 10 minutes.");
    } catch (error) {
      console.error("Could not open the member attachment.", error);
      status.textContent = t("Could not open attachment: {error}", { error: authErrorMessage(error) });
    } finally {
      button.disabled = false;
    }
    return;
  }

  if (action === "block") {
    if (!window.confirm(t("Block {user}? They will be signed out and will not be able to sign in or send requests.", { user: label }))) return;
    const reason = window.prompt(t("Reason for blocking (optional):"), "");
    if (reason === null) return;
    await runAdminUserAction(card, button, async () => {
      const { error } = await supabaseClient.rpc("admin_set_user_blocked", {
        p_user_id: userId, p_blocked: true, p_reason: reason.trim() || null
      });
      if (error) throw error;
    }, t("{user} was blocked.", { user: label }));
  } else if (action === "unblock") {
    if (!window.confirm(t("Unblock {user}?", { user: label }))) return;
    await runAdminUserAction(card, button, async () => {
      const { error } = await supabaseClient.rpc("admin_set_user_blocked", { p_user_id: userId, p_blocked: false });
      if (error) throw error;
    }, t("{user} was unblocked.", { user: label }));
  } else if (action === "delete") {
    if (!window.confirm(t("Permanently delete {user}? This removes the account, its data and its board positions, and cannot be undone.", { user: label }))) return;
    const typed = window.prompt(t("To confirm, type the username {user} exactly:", { user: label }), "");
    if (typed === null) return;
    if (typed.trim().replace(/^@/, "").toLowerCase() !== username.toLowerCase()) {
      status.textContent = t("The username did not match. Nothing was deleted.");
      return;
    }
    await runAdminUserAction(card, button, async () => {
      const { error } = await supabaseClient.rpc("admin_delete_user", { p_user_id: userId, p_confirm_username: typed.trim() });
      if (error) throw error;
    }, t("{user} was deleted.", { user: label }));
  } else if (action === "promote") {
    const nextPlan = levels.find(level => level.key === button.dataset.nextPlan);
    if (!nextPlan) return;
    if (!window.confirm(t("Promote {user} to {plan}? They will be placed in the plan queue as an accepted entry.", { user: label, plan: nextPlan.name }))) return;
    await runAdminUserAction(card, button, async () => {
      const { error } = await supabaseClient.rpc("admin_promote_user_plan", {
        p_user_id: userId, p_plan_key: nextPlan.key
      });
      if (error) throw error;
    }, t("{user} was promoted to {plan}.", { user: label, plan: nextPlan.name }));
  } else if (action === "demote") {
    const { fromPlan, toPlan } = button.dataset;
    if (!toPlan) return;
    if (!window.confirm(t("Demote {user} from {from} to {to}? Their position in {from} is removed and the entry is revoked; the rest of the queue moves up.", { user: label, from: fromPlan, to: toPlan }))) return;
    const demoteReason = window.prompt(t("Reason for demoting (optional):"), "");
    if (demoteReason === null) return;
    await runAdminUserAction(card, button, async () => {
      const { error } = await supabaseClient.rpc("admin_demote_user_plan", {
        p_user_id: userId, p_reason: demoteReason.trim() || null
      });
      if (error) throw error;
    }, t("{user} was demoted to {plan}.", { user: label, plan: toPlan }));
  } else if (action === "move-up" || action === "move-down" || action === "move-to") {
    const planKey = button.dataset.planKey;
    let target;
    if (action === "move-up" || action === "move-down") {
      // Centers are independent: "up/down" only changes the slot inside the same center.
      target = { center: Number(button.dataset.center), slot: Number(button.dataset.slot) + (action === "move-up" ? -1 : 1) };
    } else {
      const row = button.closest(".admin-user-position");
      target = {
        center: Number(row.querySelector("[data-move-center]").value),
        slot: Number(row.querySelector("[data-move-slot]").value)
      };
      const currentSpot = row.querySelector('[data-user-action="move-up"]').dataset;
      if (target.center === Number(currentSpot.center) && target.slot === Number(currentSpot.slot)) {
        status.textContent = t("The member is already in that position.");
        return;
      }
      if (!window.confirm(t("Move {user} to CENTER {center}, position {slot}?", { user: label, center: target.center, slot: target.slot }))) return;
    }
    await runAdminUserAction(card, button, async () => {
      const { error } = await supabaseClient.rpc("admin_move_user_position", {
        p_user_id: userId, p_plan_key: planKey, p_center_number: target.center, p_slot_number: target.slot
      });
      if (error) throw error;
    }, t("{user} moved to CENTER {center}, position {slot}.", { user: label, center: target.center, slot: target.slot }));
  }
});

document.querySelector("#nav-menu-admin").addEventListener("click", event => {
  const link = event.target.closest("a[data-admin-tab-link]");
  if (!link || !isTrustGiftAdmin()) return;
  activateAdminTab(link.dataset.adminTabLink);
  document.querySelector(".main-nav").classList.remove("open");
  document.querySelector(".menu-toggle").setAttribute("aria-expanded", "false");
});

document.querySelector("#refresh-plan-activity").addEventListener("click", async event => {
  const refresh = event.currentTarget;
  refresh.disabled = true;
  try {
    await Promise.all([
      loadAdminPlanActivity(),
      loadAdminSupportSummary(),
      loadBoardsState(),
      loadAdminPlatformMembers(),
      loadAdminConfirmedTotals()
    ]);
    renderAdminCenterSummary();
  } catch (error) {
    console.error("Could not refresh administrator data.", error);
    document.querySelector("#admin-plan-activity-status").textContent =
      t("Could not refresh administrator data: {error}", { error: authErrorMessage(error) });
  } finally {
    refresh.disabled = false;
  }
});

const handleAdminEntryReview = async event => {
  const reviewButton = event.target.closest("[data-entry-review]");
  if (!reviewButton || !isTrustGiftAdmin()) return;
  const action = reviewButton.dataset.entryReview;
  if (action === "reject" && !window.confirm(t("Reject this entry request?"))) return;

  const status = document.querySelector("#admin-plan-activity-status");
  const actionGroup = reviewButton.closest(".admin-entry-request-card, .admin-plan-entry-actions");
  if (!actionGroup) return;
  const buttons = actionGroup.querySelectorAll("[data-entry-review]");
  buttons.forEach(button => { button.disabled = true; });
  status.textContent = t(action === "accept" ? "Accepting entry…" : "Rejecting entry…");
  try {
    const functionName = action === "accept" ? "confirm_plan_entry" : "reject_plan_entry";
    const { data: updated, error } = await supabaseClient.rpc(functionName, {
      p_activity_id: reviewButton.dataset.activityId
    });
    if (error) throw error;
    if (updated !== true) throw new Error(t("This entry is no longer pending."));
    let boardRefreshError = null;
    if (action === "accept") {
      try {
        await loadBoardsState();
        renderAdminCenterSummary();
      } catch (error) {
        boardRefreshError = error;
        console.error("Entry was accepted, but the board view could not be refreshed.", error);
      }
    }
    await loadAdminPlanActivity();
    await loadAdminPlatformMembers();
    await loadAdminConfirmedTotals();
    status.textContent = boardRefreshError
      ? t("Entry accepted, but board refresh failed: {error}", { error: authErrorMessage(boardRefreshError) })
      : t(action === "accept" ? "Entry accepted." : "Entry rejected.");
  } catch (error) {
    console.error(`Could not ${action} plan entry.`, error);
    status.textContent = t(action === "accept" ? "Could not accept entry: {error}" : "Could not reject entry: {error}", {
      error: authErrorMessage(error)
    });
    buttons.forEach(button => { button.disabled = false; });
  }
};

document.querySelector("#admin-entry-request-list").addEventListener("click", handleAdminEntryReview);
document.querySelector("#admin-plan-activity-rows").addEventListener("click", handleAdminEntryReview);

// ---------------------------------------------------------------------------
// Admin analytics, clients entering list and settings
// ---------------------------------------------------------------------------
const ADMIN_SETTINGS_KEY = "trustgift.admin.settings.v1";
const adminSettingDefaults = Object.freeze({
  defaultTab: "overview",
  chartDays: 30,
  clientsStatus: "all",
  clientsPlan: "all",
  autoRefresh: 0,
  alertEnabled: true,
  alertHours: 24,
  compact: false
});

function readAdminSettings() {
  const defaults = { ...adminSettingDefaults };
  let stored = null;
  try {
    stored = JSON.parse(window.localStorage.getItem(ADMIN_SETTINGS_KEY) ?? "null");
  } catch (error) {
    stored = null;
  }
  if (!stored || typeof stored !== "object") return defaults;
  const pick = (value, allowed, fallback) => (allowed.includes(value) ? value : fallback);
  const statuses = ["all", "confirmed", "pending", "no_proof", "rejected"];
  const hours = Number(stored.alertHours);
  return {
    defaultTab: pick(stored.defaultTab, adminSectionNames.filter(name => name !== "settings"), defaults.defaultTab),
    chartDays: pick(Number(stored.chartDays), [7, 30, 90], defaults.chartDays),
    clientsStatus: pick(stored.clientsStatus, statuses, defaults.clientsStatus),
    clientsPlan: pick(stored.clientsPlan, ["all", ...levels.map(level => level.key)], defaults.clientsPlan),
    autoRefresh: pick(Number(stored.autoRefresh), [0, 30, 60, 120, 300], defaults.autoRefresh),
    alertEnabled: stored.alertEnabled !== false,
    alertHours: Number.isFinite(hours) && hours >= 1 && hours <= 720 ? Math.round(hours) : defaults.alertHours,
    compact: stored.compact === true
  };
}

function writeAdminSettings(settings) {
  try {
    window.localStorage.setItem(ADMIN_SETTINGS_KEY, JSON.stringify(settings));
    return true;
  } catch (error) {
    console.error("Could not save admin settings in this browser.", error);
    return false;
  }
}

const adminSvgNs = "http://www.w3.org/2000/svg";
function svgEl(tag, attributes = {}, text = "") {
  const node = document.createElementNS(adminSvgNs, tag);
  Object.entries(attributes).forEach(([name, value]) => node.setAttribute(name, String(value)));
  if (text) node.textContent = text;
  return node;
}

const adminChartColors = {
  requested: "#f5c451",
  proofs: "#60a5fa",
  confirmed: "#4ade80",
  rejected: "#f87171",
  advances: "#a78bfa"
};
const adminActivitySeries = [
  { key: "requested", label: "Entries requested" },
  { key: "proofs", label: "Proofs sent" },
  { key: "confirmed", label: "Approvals" },
  { key: "rejected", label: "Rejections" },
  { key: "advances", label: "Advances / cycles" }
];
const adminActivityHidden = new Set();
let adminClientEntries = [];
let adminAnalytics = null;
let adminAnalyticsSource = "";
let adminAnalyticsTruncated = false;

function adminLocale() {
  return window.TRUSTGIFT_I18N?.getLocale() ?? navigator.language;
}

function adminClientName(entry) {
  return [entry.firstName, entry.lastName].filter(Boolean).join(" ")
    || (entry.username ? `@${entry.username}` : t("Member"));
}

function adminClientState(entry) {
  if (entry.status === "confirmed") return "confirmed";
  if (entry.status === "rejected") return "rejected";
  return entry.proofPath ? "awaiting" : "no_proof";
}

function normalizeAdminClientRow(row) {
  return {
    id: row.activity_id,
    userId: row.user_id,
    planKey: row.plan_key,
    status: row.entry_status === "confirmed" || row.entry_status === "rejected" ? row.entry_status : "pending",
    requestedAt: row.requested_at,
    confirmedAt: row.confirmed_at ?? null,
    rejectedAt: row.rejected_at ?? null,
    firstName: row.first_name ?? "",
    lastName: row.last_name ?? "",
    username: row.username ?? "",
    email: row.email ?? "",
    raw: row,
    proofPath: row.attachment_path ?? null,
    proofName: row.attachment_name ?? "",
    proofMime: row.attachment_mime ?? "",
    proofAt: row.proof_at ?? null
  };
}

// Preferred source: admin_client_entries RPC. Fallback (migration not applied yet):
// read plan_activity_events + profiles directly, without e-mail/WhatsApp.
async function fetchAdminClientEntries() {
  const limit = 2000;
  const { data, error } = await supabaseClient.rpc("admin_client_entries", { p_limit: limit });
  if (!error) {
    const rows = data ?? [];
    adminAnalyticsTruncated = rows.length >= limit;
    return { entries: rows.map(normalizeAdminClientRow), source: "rpc" };
  }
  console.warn("admin_client_entries is unavailable; using the direct table fallback.", error);
  const { data: events, error: eventsError } = await supabaseClient
    .from("plan_activity_events")
    .select("id, user_id, plan_key, event_type, entry_status, confirmed_at, rejected_at, attachment_path, attachment_name, attachment_mime, created_at")
    .in("event_type", ["entry_requested", "attachment_submitted"])
    .order("created_at", { ascending: false })
    .limit(limit * 2);
  if (eventsError) throw eventsError;
  const proofs = new Map();
  (events ?? []).filter(event => event.event_type === "attachment_submitted").forEach(event => {
    const key = `${event.user_id}:${event.plan_key}`;
    if (!proofs.has(key)) proofs.set(key, event);
  });
  const requests = (events ?? []).filter(event => event.event_type === "entry_requested");
  adminAnalyticsTruncated = (events ?? []).length >= limit * 2;
  const userIds = [...new Set(requests.map(event => event.user_id))];
  const profilesById = new Map();
  for (let index = 0; index < userIds.length; index += 200) {
    const { data: profiles, error: profilesError } = await supabaseClient
      .from("profiles")
      .select("id, username, first_name, last_name")
      .in("id", userIds.slice(index, index + 200));
    if (profilesError) throw profilesError;
    (profiles ?? []).forEach(profile => profilesById.set(profile.id, profile));
  }
  return {
    source: "fallback",
    entries: requests.map(event => {
      const proof = proofs.get(`${event.user_id}:${event.plan_key}`);
      const profile = profilesById.get(event.user_id);
      return normalizeAdminClientRow({
        activity_id: event.id,
        user_id: event.user_id,
        plan_key: event.plan_key,
        entry_status: event.entry_status,
        requested_at: event.created_at,
        confirmed_at: event.confirmed_at,
        rejected_at: event.rejected_at,
        first_name: profile?.first_name,
        last_name: profile?.last_name,
        username: profile?.username,
        email: "",
        attachment_path: proof?.attachment_path,
        attachment_name: proof?.attachment_name,
        attachment_mime: proof?.attachment_mime,
        proof_at: proof?.created_at
      });
    })
  };
}

function adminDayKey(value) {
  const date = new Date(value);
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${date.getFullYear()}-${month}-${day}`;
}

// Used when admin_analytics_summary is not deployed: derive what we can from entries.
function deriveAdminAnalytics(entries, days) {
  const dayList = [];
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const date = new Date();
    date.setDate(date.getDate() - offset);
    dayList.push(adminDayKey(date));
  }
  const daily = new Map(dayList.map(day => [day, { day, requested: 0, proofs: 0, confirmed: 0, rejected: 0, advances: 0 }]));
  const bump = (value, field) => {
    if (!value) return;
    const bucket = daily.get(adminDayKey(value));
    if (bucket) bucket[field] += 1;
  };
  entries.forEach(entry => {
    bump(entry.requestedAt, "requested");
    bump(entry.proofAt, "proofs");
    bump(entry.confirmedAt, "confirmed");
    bump(entry.rejectedAt, "rejected");
  });
  const unique = predicate => new Set(entries.filter(predicate).map(entry => entry.userId)).size;
  return {
    days,
    daily: [...daily.values()],
    people: {
      registered: null,
      selected_plan: null,
      requested: unique(() => true),
      with_proof: unique(entry => Boolean(entry.proofPath)),
      confirmed: unique(entry => entry.status === "confirmed"),
      pending: unique(entry => entry.status === "pending"),
      rejected: unique(entry => entry.status === "rejected")
    }
  };
}

function adminChartDays() {
  const value = Number(document.querySelector("#admin-chart-range")?.value);
  return [7, 30, 90].includes(value) ? value : 30;
}

async function loadAdminClientAnalytics() {
  if (!isTrustGiftAdmin() || !supabaseClient) return;
  const status = document.querySelector("#admin-analytics-status");
  const clientsStatus = document.querySelector("#admin-clients-status-line");
  status.textContent = t("Loading analytics…");
  try {
    const { entries, source } = await fetchAdminClientEntries();
    adminClientEntries = entries;
    adminAnalyticsSource = source;
    const days = adminChartDays();
    const { data: summary, error: summaryError } = await supabaseClient.rpc("admin_analytics_summary", { p_days: days });
    if (summaryError || !summary) {
      if (summaryError) console.warn("admin_analytics_summary is unavailable; deriving analytics from entries.", summaryError);
      adminAnalytics = deriveAdminAnalytics(entries, days);
      adminAnalyticsSource = "fallback";
    } else {
      adminAnalytics = summary;
    }
    renderAdminAnalytics();
    renderAdminClients();
    const notes = [];
    if (adminAnalyticsSource === "fallback") notes.push(t("Apply the latest database migration to see e-mails, registered totals and board advances."));
    if (adminAnalyticsTruncated) notes.push(t("Only the most recent records are shown."));
    status.textContent = notes.join(" ");
    clientsStatus.textContent = "";
  } catch (error) {
    console.error("Could not load admin analytics.", error);
    status.textContent = t("Could not load analytics: {error}", { error: authErrorMessage(error) });
    clientsStatus.textContent = t("Could not load clients: {error}", { error: authErrorMessage(error) });
  }
}

function adminChartEmpty(container, message) {
  const note = document.createElement("p");
  note.className = "admin-chart-empty";
  note.textContent = message;
  container.replaceChildren(note);
}

function renderAdminActivityChart() {
  const container = document.querySelector("#admin-chart-activity");
  const legend = document.querySelector("#admin-activity-legend");
  const totalsBox = document.querySelector("#admin-activity-totals");
  const daily = adminAnalytics?.daily ?? [];
  legend.replaceChildren();
  totalsBox.replaceChildren();
  const totals = Object.fromEntries(adminActivitySeries.map(series => [series.key, daily.reduce((sum, day) => sum + (Number(day[series.key]) || 0), 0)]));
  adminActivitySeries.forEach(series => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "admin-legend-item";
    button.setAttribute("aria-pressed", String(!adminActivityHidden.has(series.key)));
    button.dataset.series = series.key;
    const swatch = document.createElement("i");
    swatch.style.background = adminChartColors[series.key];
    swatch.setAttribute("aria-hidden", "true");
    const label = document.createElement("span");
    label.textContent = `${t(series.label)} · ${totals[series.key]}`;
    button.append(swatch, label);
    legend.append(button);
  });
  if (!daily.length) {
    adminChartEmpty(container, t("No activity in this period."));
    return;
  }
  const visible = adminActivitySeries.filter(series => !adminActivityHidden.has(series.key));
  const width = 720;
  const height = 280;
  const margin = { top: 14, right: 16, bottom: 34, left: 40 };
  const innerWidth = width - margin.left - margin.right;
  const innerHeight = height - margin.top - margin.bottom;
  const peak = Math.max(1, ...visible.flatMap(series => daily.map(day => Number(day[series.key]) || 0)));
  const niceMax = peak <= 4 ? 4 : Math.ceil(peak / 4) * 4;
  const xAt = index => margin.left + (daily.length === 1 ? innerWidth / 2 : (index / (daily.length - 1)) * innerWidth);
  const yAt = value => margin.top + innerHeight - (value / niceMax) * innerHeight;
  const svg = svgEl("svg", { viewBox: `0 0 ${width} ${height}`, class: "admin-svg", preserveAspectRatio: "xMidYMid meet", role: "presentation" });
  for (let step = 0; step <= 4; step += 1) {
    const value = (niceMax / 4) * step;
    svg.append(svgEl("line", { x1: margin.left, x2: width - margin.right, y1: yAt(value), y2: yAt(value), class: "admin-svg-grid" }));
    svg.append(svgEl("text", { x: margin.left - 6, y: yAt(value) + 4, "text-anchor": "end", class: "admin-svg-label" }, String(Math.round(value))));
  }
  const tickCount = Math.min(6, daily.length);
  for (let tick = 0; tick < tickCount; tick += 1) {
    const index = tickCount === 1 ? 0 : Math.round((tick / (tickCount - 1)) * (daily.length - 1));
    const date = new Date(`${String(daily[index].day).slice(0, 10)}T12:00:00`);
    svg.append(svgEl("text", { x: xAt(index), y: height - 12, "text-anchor": "middle", class: "admin-svg-label" },
      date.toLocaleDateString(adminLocale(), { day: "2-digit", month: "short" })));
  }
  visible.forEach(series => {
    const points = daily.map((day, index) => `${xAt(index).toFixed(1)},${yAt(Number(day[series.key]) || 0).toFixed(1)}`);
    svg.append(svgEl("polyline", { points: points.join(" "), fill: "none", stroke: adminChartColors[series.key], "stroke-width": 2.5, "stroke-linejoin": "round", "stroke-linecap": "round" }));
    daily.forEach((day, index) => {
      const value = Number(day[series.key]) || 0;
      const dot = svgEl("circle", { cx: xAt(index), cy: yAt(value), r: daily.length > 45 ? 2 : 3.5, fill: adminChartColors[series.key] });
      dot.append(svgEl("title", {}, `${t(series.label)} — ${day.day}: ${value}`));
      svg.append(dot);
    });
  });
  container.replaceChildren(svg);
  const summary = document.createElement("p");
  summary.className = "admin-chart-sr";
  summary.textContent = adminActivitySeries.map(series => `${t(series.label)}: ${totals[series.key]}`).join(", ");
  totalsBox.append(summary);
}

function renderAdminPeopleChart() {
  const container = document.querySelector("#admin-chart-people");
  const totalsBox = document.querySelector("#admin-people-totals");
  const people = adminAnalytics?.people ?? {};
  totalsBox.replaceChildren();
  const rows = [
    { key: "registered", label: "Registered", color: "#a78bfa" },
    { key: "selected_plan", label: "Chose a plan", color: "#818cf8" },
    { key: "requested", label: "Requested entry", color: "#f5c451" },
    { key: "with_proof", label: "Sent proof", color: "#60a5fa" },
    { key: "confirmed", label: "Confirmed / Paid", color: "#4ade80" },
    { key: "pending", label: "Not confirmed yet", color: "#fbbf24" },
    { key: "rejected", label: "Rejected", color: "#f87171" }
  ].filter(row => people[row.key] !== null && people[row.key] !== undefined);
  if (!rows.length) {
    adminChartEmpty(container, t("No data yet."));
    return;
  }
  const values = rows.map(row => Number(people[row.key]) || 0);
  const peak = Math.max(1, ...values);
  const rowHeight = 38;
  const labelWidth = 150;
  const width = 560;
  const height = rows.length * rowHeight + 8;
  const barArea = width - labelWidth - 90;
  const svg = svgEl("svg", { viewBox: `0 0 ${width} ${height}`, class: "admin-svg", preserveAspectRatio: "xMidYMid meet", role: "presentation" });
  const base = Number(people.registered) || Number(people.requested) || peak;
  rows.forEach((row, index) => {
    const value = values[index];
    const y = index * rowHeight + 6;
    svg.append(svgEl("text", { x: 0, y: y + 20, class: "admin-svg-label admin-svg-label-strong" }, t(row.label)));
    svg.append(svgEl("rect", { x: labelWidth, y: y + 6, width: barArea, height: 18, rx: 6, class: "admin-svg-track" }));
    const bar = svgEl("rect", { x: labelWidth, y: y + 6, width: Math.max(value ? 4 : 0, (value / peak) * barArea), height: 18, rx: 6, fill: row.color });
    bar.append(svgEl("title", {}, `${t(row.label)}: ${value}`));
    svg.append(bar);
    const pct = base ? ` (${Math.round((value / base) * 100)}%)` : "";
    svg.append(svgEl("text", { x: labelWidth + barArea + 8, y: y + 20, class: "admin-svg-label admin-svg-label-strong" }, `${value}${pct}`));
  });
  container.replaceChildren(svg);
  const note = document.createElement("p");
  note.className = "admin-chart-sr";
  note.textContent = rows.map((row, index) => `${t(row.label)}: ${values[index]}`).join(", ");
  totalsBox.append(note);
}

function adminPlanValueRows() {
  return levels.map(level => {
    const planEntries = adminClientEntries.filter(entry => entry.planKey === level.key);
    const count = status => planEntries.filter(entry => entry.status === status).length;
    return {
      level,
      confirmed: count("confirmed"),
      pending: count("pending"),
      rejected: count("rejected"),
      confirmedValue: count("confirmed") * level.amount,
      pendingValue: count("pending") * level.amount,
      rejectedValue: count("rejected") * level.amount
    };
  });
}

function renderAdminValuesChart() {
  const container = document.querySelector("#admin-chart-values");
  const totalsBox = document.querySelector("#admin-values-totals");
  const rowsBody = document.querySelector("#admin-values-rows");
  const rows = adminPlanValueRows();
  totalsBox.replaceChildren();
  const sum = field => rows.reduce((total, row) => total + row[field], 0);
  document.querySelector("#admin-values-total-confirmed").textContent = `${formatNumber(sum("confirmedValue"))} (${sum("confirmed")})`;
  document.querySelector("#admin-values-total-pending").textContent = `${formatNumber(sum("pendingValue"))} (${sum("pending")})`;
  document.querySelector("#admin-values-total-rejected").textContent = `${formatNumber(sum("rejectedValue"))} (${sum("rejected")})`;
  rowsBody.replaceChildren();
  rows.forEach(row => {
    const tr = document.createElement("tr");
    [
      row.level.name,
      formatNumber(row.level.amount),
      `${formatNumber(row.confirmedValue)} (${row.confirmed})`,
      `${formatNumber(row.pendingValue)} (${row.pending})`,
      `${formatNumber(row.rejectedValue)} (${row.rejected})`
    ].forEach(text => {
      const td = document.createElement("td");
      td.textContent = text;
      tr.append(td);
    });
    rowsBody.append(tr);
  });
  const peak = Math.max(...rows.map(row => Math.max(row.confirmedValue, row.pendingValue)), 0);
  if (!peak) {
    adminChartEmpty(container, t("No plan values yet."));
  } else {
    const width = 560;
    const height = 280;
    const margin = { top: 16, right: 12, bottom: 38, left: 64 };
    const innerWidth = width - margin.left - margin.right;
    const innerHeight = height - margin.top - margin.bottom;
    const magnitude = 10 ** Math.floor(Math.log10(peak));
    const niceMax = Math.ceil(peak / magnitude) * magnitude;
    const yAt = value => margin.top + innerHeight - (value / niceMax) * innerHeight;
    const svg = svgEl("svg", { viewBox: `0 0 ${width} ${height}`, class: "admin-svg", preserveAspectRatio: "xMidYMid meet", role: "presentation" });
    for (let step = 0; step <= 4; step += 1) {
      const value = (niceMax / 4) * step;
      svg.append(svgEl("line", { x1: margin.left, x2: width - margin.right, y1: yAt(value), y2: yAt(value), class: "admin-svg-grid" }));
      svg.append(svgEl("text", { x: margin.left - 6, y: yAt(value) + 4, "text-anchor": "end", class: "admin-svg-label" }, formatNumber(value)));
    }
    const groupWidth = innerWidth / rows.length;
    const barWidth = Math.min(34, groupWidth / 2.6);
    rows.forEach((row, index) => {
      const center = margin.left + groupWidth * index + groupWidth / 2;
      [
        { value: row.confirmedValue, color: adminChartColors.confirmed, label: t("Confirmed / Paid"), offset: -barWidth - 2 },
        { value: row.pendingValue, color: "#fbbf24", label: t("Not confirmed"), offset: 2 }
      ].forEach(bar => {
        const barHeight = Math.max(bar.value ? 2 : 0, (bar.value / niceMax) * innerHeight);
        const rect = svgEl("rect", { x: center + bar.offset, y: margin.top + innerHeight - barHeight, width: barWidth, height: barHeight, rx: 4, fill: bar.color });
        rect.append(svgEl("title", {}, `${row.level.name} — ${bar.label}: ${formatNumber(bar.value)}`));
        svg.append(rect);
      });
      svg.append(svgEl("text", { x: center, y: height - 14, "text-anchor": "middle", class: "admin-svg-label admin-svg-label-strong" }, row.level.name));
    });
    container.replaceChildren(svg);
  }
  [
    { color: adminChartColors.confirmed, text: `${t("Confirmed / Paid")}: ${formatNumber(sum("confirmedValue"))}` },
    { color: "#fbbf24", text: `${t("Not confirmed")}: ${formatNumber(sum("pendingValue"))}` }
  ].forEach(item => {
    const chip = document.createElement("span");
    chip.className = "admin-total-chip";
    const swatch = document.createElement("i");
    swatch.style.background = item.color;
    swatch.setAttribute("aria-hidden", "true");
    chip.append(swatch, document.createTextNode(item.text));
    totalsBox.append(chip);
  });
}

function renderAdminAnalytics() {
  renderAdminActivityChart();
  renderAdminPeopleChart();
  renderAdminValuesChart();
}

function isAdminEntryStale(entry, settings) {
  if (!settings.alertEnabled || adminClientState(entry) !== "no_proof") return false;
  const ageHours = (Date.now() - new Date(entry.requestedAt).getTime()) / 3600000;
  return ageHours >= settings.alertHours;
}

function filteredAdminClients() {
  const query = document.querySelector("#admin-clients-search").value.trim().toLowerCase().replace(/^@/, "");
  const status = document.querySelector("#admin-clients-status").value;
  const plan = document.querySelector("#admin-clients-plan").value;
  return adminClientEntries.filter(entry => {
    const state = adminClientState(entry);
    if (status === "confirmed" && state !== "confirmed") return false;
    if (status === "pending" && state !== "awaiting" && state !== "no_proof") return false;
    if (status === "no_proof" && state !== "no_proof") return false;
    if (status === "rejected" && state !== "rejected") return false;
    if (plan !== "all" && entry.planKey !== plan) return false;
    if (!query) return true;
    const planName = levels.find(level => level.key === entry.planKey)?.name ?? entry.planKey;
    return [adminClientName(entry), entry.username, entry.email, planName, entry.planKey]
      .some(value => String(value ?? "").toLowerCase().includes(query));
  });
}

function renderAdminAlertBanner(settings) {
  const banner = document.querySelector("#admin-alert-banner");
  const stale = adminClientEntries.filter(entry => isAdminEntryStale(entry, settings));
  banner.hidden = !stale.length;
  if (!stale.length) {
    banner.replaceChildren();
    return;
  }
  const message = document.createElement("span");
  message.textContent = t("{count} pending entries have no proof after {hours} hours.", { count: stale.length, hours: settings.alertHours });
  const show = document.createElement("button");
  show.type = "button";
  show.className = "button admin-alert-action";
  show.dataset.adminAlertShow = "true";
  show.textContent = t("Show them");
  banner.replaceChildren(message, show);
}

function renderAdminClients() {
  const rowsBody = document.querySelector("#admin-clients-rows");
  const countLine = document.querySelector("#admin-clients-count");
  const settings = readAdminSettings();
  rowsBody.closest("table").classList.toggle("admin-clients-compact", settings.compact);
  renderAdminAlertBanner(settings);
  const entries = filteredAdminClients();
  countLine.textContent = t("Showing {shown} of {total} entries.", { shown: entries.length, total: adminClientEntries.length });
  rowsBody.replaceChildren();
  if (!entries.length) {
    const row = document.createElement("tr");
    const empty = document.createElement("td");
    empty.colSpan = 7;
    empty.className = "leaderboard-empty";
    empty.textContent = adminClientEntries.length ? t("No clients match the current filters.") : t("No clients have requested an entry yet.");
    row.append(empty);
    rowsBody.append(row);
    return;
  }
  const dateFormat = new Intl.DateTimeFormat(adminLocale(), { dateStyle: "medium", timeStyle: "short" });
  const fragment = document.createDocumentFragment();
  entries.forEach(entry => {
    const level = levels.find(item => item.key === entry.planKey);
    const state = adminClientState(entry);
    const row = document.createElement("tr");
    row.className = `admin-client-row state-${state}`;
    if (isAdminEntryStale(entry, settings)) row.classList.add("admin-client-alert");

    const clientCell = document.createElement("td");
    const name = document.createElement("strong");
    name.textContent = adminClientName(entry);
    const handle = document.createElement("small");
    handle.textContent = entry.username ? `@${entry.username}` : entry.userId.slice(0, 8);
    clientCell.append(name, handle);

    const contactCell = document.createElement("td");
    const email = document.createElement("span");
    email.className = "admin-client-email";
    email.textContent = entry.email || t("E-mail not available");
    contactCell.append(email);

    const planCell = document.createElement("td");
    const planName = document.createElement("strong");
    planName.textContent = level?.name ?? entry.planKey;
    const planValue = document.createElement("small");
    planValue.textContent = level ? formatNumber(level.amount) : "";
    planCell.append(planName, planValue);

    const statusCell = document.createElement("td");
    const badge = document.createElement("span");
    badge.className = `admin-client-badge ${state}`;
    badge.textContent = t({
      confirmed: "Confirmed / Paid",
      awaiting: "Awaiting payment confirmation",
      no_proof: "Pending proof",
      rejected: "Rejected"
    }[state]);
    statusCell.append(badge);

    const dateCell = document.createElement("td");
    const when = document.createElement("time");
    when.dateTime = entry.requestedAt;
    when.textContent = dateFormat.format(new Date(entry.requestedAt));
    dateCell.append(when);
    const finalAt = entry.confirmedAt || entry.rejectedAt;
    if (finalAt) {
      const decided = document.createElement("small");
      decided.textContent = `${t(state === "confirmed" ? "Accepted" : "Rejected")}: ${dateFormat.format(new Date(finalAt))}`;
      dateCell.append(decided);
    }

    const proofCell = document.createElement("td");
    if (entry.proofPath) {
      const view = document.createElement("button");
      view.type = "button";
      view.className = "button secondary-copy admin-client-proof";
      view.dataset.clientAction = "proof";
      view.dataset.path = entry.proofPath;
      view.textContent = t("View proof");
      view.title = entry.proofName || "";
      proofCell.append(view);
    } else {
      proofCell.textContent = t("No file");
    }

    const actionsCell = document.createElement("td");
    const actions = document.createElement("div");
    actions.className = "admin-client-actions";
    if (state === "awaiting" || state === "no_proof") {
      actions.append(createAdminEntryReviewActions(entry.id, { compact: true }));
    }
    const nextPlan = levels[levels.findIndex(item => item.key === entry.planKey) + 1];
    if (state === "confirmed" && nextPlan) {
      const promote = document.createElement("button");
      promote.type = "button";
      promote.className = "button secondary-copy";
      promote.dataset.clientAction = "promote";
      promote.dataset.userId = entry.userId;
      promote.dataset.nextPlan = nextPlan.key;
      promote.dataset.label = adminClientName(entry);
      promote.textContent = t("Promote to {plan}", { plan: nextPlan.name });
      actions.append(promote);
    }
    const manage = document.createElement("button");
    manage.type = "button";
    manage.className = "button secondary-copy";
    manage.dataset.clientAction = "manage";
    manage.dataset.search = entry.username || entry.email || "";
    manage.textContent = t("Position");
    actions.append(manage);
    actions.append(createWhatsAppContactControl(entry.raw, adminClientName(entry),
      t("Hello {name}, this is the TrustGift team about your plan entry.", { name: adminClientName(entry) })));
    actionsCell.append(actions);

    row.append(clientCell, contactCell, planCell, statusCell, dateCell, proofCell, actionsCell);
    fragment.append(row);
  });
  rowsBody.append(fragment);
}

// ---- Settings tab ----------------------------------------------------------
function fillAdminSettingsForm(settings) {
  document.querySelector("#admin-pref-default-tab").value = settings.defaultTab;
  document.querySelector("#admin-pref-chart-days").value = String(settings.chartDays);
  document.querySelector("#admin-pref-clients-status").value = settings.clientsStatus;
  document.querySelector("#admin-pref-clients-plan").value = settings.clientsPlan;
  document.querySelector("#admin-pref-autorefresh").value = String(settings.autoRefresh);
  document.querySelector("#admin-pref-alert-hours").value = String(settings.alertHours);
  document.querySelector("#admin-pref-alert-enabled").checked = settings.alertEnabled;
  document.querySelector("#admin-pref-compact").checked = settings.compact;
}

function applyAdminSettingsToControls(settings) {
  document.querySelector("#admin-clients-status").value = settings.clientsStatus;
  document.querySelector("#admin-clients-plan").value = settings.clientsPlan;
  document.querySelector("#admin-chart-range").value = String(settings.chartDays);
}

let adminAutoRefreshTimer = null;
function armAdminAutoRefresh() {
  window.clearInterval(adminAutoRefreshTimer);
  adminAutoRefreshTimer = null;
  const seconds = readAdminSettings().autoRefresh;
  if (!seconds) return;
  adminAutoRefreshTimer = window.setInterval(() => {
    const refresh = document.querySelector("#refresh-plan-activity");
    if (document.hidden || location.hash !== "#admin-tools" || !isTrustGiftAdmin() || refresh.disabled) return;
    loadAdminPlanActivity().catch(error => console.error("Admin auto-refresh failed.", error));
  }, seconds * 1000);
}

document.querySelector("#admin-settings-form").addEventListener("submit", event => {
  event.preventDefault();
  const hours = Number(document.querySelector("#admin-pref-alert-hours").value);
  const status = document.querySelector("#admin-settings-status");
  if (!Number.isFinite(hours) || hours < 1 || hours > 720) {
    status.textContent = t("Enter an alert time between 1 and 720 hours.");
    return;
  }
  const next = {
    defaultTab: document.querySelector("#admin-pref-default-tab").value,
    chartDays: Number(document.querySelector("#admin-pref-chart-days").value),
    clientsStatus: document.querySelector("#admin-pref-clients-status").value,
    clientsPlan: document.querySelector("#admin-pref-clients-plan").value,
    autoRefresh: Number(document.querySelector("#admin-pref-autorefresh").value),
    alertEnabled: document.querySelector("#admin-pref-alert-enabled").checked,
    alertHours: Math.round(hours),
    compact: document.querySelector("#admin-pref-compact").checked
  };
  if (!writeAdminSettings(next)) {
    status.textContent = t("Could not save settings in this browser.");
    return;
  }
  const saved = readAdminSettings();
  applyAdminSettingsToControls(saved);
  armAdminAutoRefresh();
  renderAdminClients();
  loadAdminClientAnalytics();
  status.textContent = t("Settings saved in this browser.");
});

document.querySelector("#admin-settings-reset").addEventListener("click", () => {
  try {
    window.localStorage.removeItem(ADMIN_SETTINGS_KEY);
  } catch (error) {
    console.error("Could not reset admin settings.", error);
  }
  const defaults = readAdminSettings();
  fillAdminSettingsForm(defaults);
  applyAdminSettingsToControls(defaults);
  armAdminAutoRefresh();
  renderAdminClients();
  document.querySelector("#admin-settings-status").textContent = t("Default settings restored.");
});

document.querySelector("#admin-panel-settings").addEventListener("click", event => {
  const shortcut = event.target.closest("[data-admin-shortcut]");
  if (!shortcut) return;
  activateAdminTab("support");
  const kind = shortcut.dataset.adminShortcut;
  if (kind === "invite-admin" || kind === "invite-support") {
    document.querySelector("#support-invitation-role").value = kind === "invite-admin" ? "admin" : "support";
    document.querySelector("#support-invitation-email").focus();
  } else {
    document.querySelector("#refresh-support-access").scrollIntoView({ behavior: "smooth", block: "center" });
  }
});

// ---- Clients tab events ----------------------------------------------------
document.querySelector("#admin-clients-search").addEventListener("input", renderAdminClients);
document.querySelector("#admin-clients-status").addEventListener("change", renderAdminClients);
document.querySelector("#admin-clients-plan").addEventListener("change", renderAdminClients);
document.querySelector("#admin-chart-range").addEventListener("change", () => { loadAdminClientAnalytics(); });
document.querySelector("#admin-activity-legend").addEventListener("click", event => {
  const item = event.target.closest("[data-series]");
  if (!item) return;
  const key = item.dataset.series;
  if (adminActivityHidden.has(key)) adminActivityHidden.delete(key); else adminActivityHidden.add(key);
  renderAdminActivityChart();
});
document.querySelector("#admin-alert-banner").addEventListener("click", event => {
  if (!event.target.closest("[data-admin-alert-show]")) return;
  document.querySelector("#admin-clients-status").value = "no_proof";
  document.querySelector("#admin-clients-plan").value = "all";
  document.querySelector("#admin-clients-search").value = "";
  activateAdminTab("clients");
  renderAdminClients();
});

document.querySelector("#admin-clients-rows").addEventListener("click", async event => {
  if (event.target.closest("[data-entry-review]")) return; // handled by handleAdminEntryReview
  const button = event.target.closest("[data-client-action]");
  if (!button || !isTrustGiftAdmin() || !supabaseClient) return;
  const status = document.querySelector("#admin-clients-status-line");
  const action = button.dataset.clientAction;
  if (action === "manage") {
    activateAdminTab("centers");
    const search = document.querySelector("#admin-members-search");
    search.value = button.dataset.search;
    search.dispatchEvent(new Event("input", { bubbles: true }));
    document.getElementById("admin-members-title")?.scrollIntoView({ behavior: "smooth", block: "start" });
  } else if (action === "proof") {
    const preview = window.open("", "_blank");
    if (preview) preview.opener = null;
    button.disabled = true;
    try {
      const { data, error } = await supabaseClient.storage.from("support-attachments").createSignedUrl(button.dataset.path, 600);
      if (error) throw error;
      if (preview) preview.location.href = data.signedUrl;
      else window.location.assign(data.signedUrl);
    } catch (error) {
      preview?.close();
      status.textContent = t("Could not open the proof: {error}", { error: authErrorMessage(error) });
    } finally {
      button.disabled = false;
    }
  } else if (action === "promote") {
    const nextPlan = levels.find(level => level.key === button.dataset.nextPlan);
    if (!nextPlan) return;
    const label = button.dataset.label;
    if (!window.confirm(t("Promote {user} to {plan}? They will be placed in the plan queue as an accepted entry.", { user: label, plan: nextPlan.name }))) return;
    button.disabled = true;
    status.textContent = t("Working…");
    try {
      const { error } = await supabaseClient.rpc("admin_promote_user_plan", { p_user_id: button.dataset.userId, p_plan_key: nextPlan.key });
      if (error) throw error;
      try {
        await loadBoardsState();
        renderAdminCenterSummary();
      } catch (boardError) {
        console.error("Promotion succeeded, but the board view could not be refreshed.", boardError);
      }
      await loadAdminPlanActivity();
      await loadAdminConfirmedTotals();
      await loadAdminPlatformMembers();
      status.textContent = t("{user} was promoted to {plan}.", { user: label, plan: nextPlan.name });
    } catch (error) {
      console.error("Could not promote the client.", error);
      status.textContent = t("Action failed: {error}", { error: authErrorMessage(error) });
      button.disabled = false;
    }
  }
});

document.querySelector("#admin-clients-rows").addEventListener("click", handleAdminEntryReview);

document.addEventListener("trustgift-language-change", () => {
  if (adminAnalytics) {
    renderAdminAnalytics();
    renderAdminClients();
  }
});

(() => {
  const settings = readAdminSettings();
  fillAdminSettingsForm(settings);
  applyAdminSettingsToControls(settings);
  armAdminAutoRefresh();
})();


async function loadActiveRouteData() {
  if (!supabaseClient || !schemaReady) return;
  const route = location.hash.slice(1);
  if (route === "leaderboard") {
    await loadLeaderboard();
  } else if (route === "support" && currentUser) {
    await loadSupportThread();
  } else if (route === "support-admin" && canManageSupportInbox()) {
    startSupportInboxUpdates();
    await loadSupportInbox();
  } else if (route === "admin-tools" && isTrustGiftAdmin()) {
    await loadBoardsState();
    renderAdminCenterSummary();
    await loadSupportAccess();
    await loadAdminSupportSummary();
    await loadAdminPlanActivity();
    await loadAdminPlatformMembers();
    await loadAdminConfirmedTotals();
  }
}

const supportInvitationForm = document.querySelector("#support-invitation-form");

function renderSupportAccess(data) {
  const agentList = document.querySelector("#support-agent-list");
  const invitationList = document.querySelector("#support-invitation-list");
  agentList.replaceChildren();
  invitationList.replaceChildren();

  const admins = Array.isArray(data.admins) ? data.admins : [];
  if (!data.agents.length && !admins.length) {
    agentList.textContent = t("No support agents.");
  }
  admins.forEach(admin => {
    const row = document.createElement("div");
    row.className = "support-access-row";
    const label = document.createElement("span");
    label.textContent = `${admin.email || admin.userId} · ${t("Administrator")}`;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "button";
    remove.textContent = t("Remove");
    if (admin.userId === currentUser?.id) {
      remove.disabled = true;
      remove.title = t("You cannot remove your own access.");
    }
    remove.addEventListener("click", async () => {
      if (!window.confirm(t("Remove administrator access for {email}?", { email: admin.email || admin.userId }))) return;
      remove.disabled = true;
      try {
        await invokeSupportAdminAction({ action: "remove_admin", userId: admin.userId });
        await loadSupportAccess();
      } catch (error) {
        console.error("Could not remove administrator access.", error);
        document.querySelector("#support-access-status").textContent =
          t("Could not remove administrator access: {error}", { error: authErrorMessage(error) });
        remove.disabled = false;
      }
    });
    row.append(label, remove);
    agentList.append(row);
  });
  data.agents.forEach(agent => {
    const row = document.createElement("div");
    row.className = "support-access-row";
    const label = document.createElement("span");
    label.textContent = agent.email || agent.userId;
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "button";
    remove.textContent = t("Remove");
    remove.addEventListener("click", async () => {
      remove.disabled = true;
      try {
        await invokeSupportAdminAction({ action: "remove_agent", userId: agent.userId });
        await loadSupportAccess();
      } catch (error) {
        console.error("Could not remove support access.", error);
        document.querySelector("#support-access-status").textContent =
          t("Could not remove support access: {error}", { error: authErrorMessage(error) });
        remove.disabled = false;
      }
    });
    row.append(label, remove);
    agentList.append(row);
  });

  if (!data.invitations.length) {
    invitationList.textContent = t("No support invitations.");
  }
  data.invitations.forEach(invitation => {
    const row = document.createElement("div");
    row.className = "support-access-row";
    const details = document.createElement("span");
    const expires = new Date(invitation.expires_at).toLocaleString(
      window.TRUSTGIFT_I18N?.getLocale() ?? navigator.language
    );
    details.textContent = `${invitation.email} · ${t(invitation.role === "admin" ? "Administrator" : "Support agent")} · ${t(invitation.status)} · ${expires}`;
    row.append(details);
    if (invitation.status === "pending") {
      const revoke = document.createElement("button");
      revoke.type = "button";
      revoke.className = "button";
      revoke.textContent = t("Revoke");
      revoke.addEventListener("click", async () => {
        revoke.disabled = true;
        try {
          await invokeSupportAdminAction({ action: "revoke", invitationId: invitation.id });
          await loadSupportAccess();
        } catch (error) {
          console.error("Could not revoke support invitation.", error);
          document.querySelector("#support-access-status").textContent =
            t("Could not revoke invitation: {error}", { error: authErrorMessage(error) });
          revoke.disabled = false;
        }
      });
      row.append(revoke);
    }
    invitationList.append(row);
  });
}

async function invokeSupportAdminAction(body) {
  const { data, error } = await supabaseClient.functions.invoke("support-invitations", { body });
  if (error) await throwSupportFunctionError(error);
  if (!data) throw new Error("The support access service returned no response.");
  return data;
}

async function loadSupportAccess() {
  const status = document.querySelector("#support-access-status");
  status.textContent = t("Loading support access…");
  try {
    const data = await invokeSupportAdminAction({ action: "list" });
    if (!Array.isArray(data.agents) || !Array.isArray(data.invitations)) {
      throw new Error("The support access service returned invalid data.");
    }
    renderSupportAccess(data);
    status.textContent = "";
  } catch (error) {
    console.error("Could not load support access.", error);
    status.textContent = t("Could not load support access: {error}", { error: authErrorMessage(error) });
  }
}

document.querySelector("#refresh-support-access").addEventListener("click", () => {
  loadSupportAccess();
});

supportInvitationForm.addEventListener("submit", async event => {
  event.preventDefault();
  const status = document.querySelector("#support-invitation-status");
  const result = document.querySelector("#support-invitation-result");
  const submitButton = supportInvitationForm.querySelector('button[type="submit"]');
  if (!supabaseClient || !schemaReady || !currentUser || !isTrustGiftAdmin()) {
    status.textContent = t("Only a TrustGift administrator can create support invitations.");
    return;
  }

  submitButton.disabled = true;
  result.hidden = true;
  status.textContent = t("Creating invitation link…");
  try {
    const data = await invokeSupportAdminAction({
      action: "create",
      email: String(new FormData(supportInvitationForm).get("email")).trim(),
      role: String(new FormData(supportInvitationForm).get("role")) === "admin" ? "admin" : "support"
    });
    if (typeof data?.token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(data.token)) {
      throw new Error("The invitation service returned an invalid link.");
    }

    const inviteUrl = buildPublicAppUrl({ support_invite: data.token }, "join");
    const link = document.querySelector("#support-invitation-link");
    link.href = inviteUrl.toString();
    link.textContent = inviteUrl.toString();
    result.hidden = false;
    status.textContent = t("Invitation link created. Share it with the invited person. It expires in 7 days.");
    supportInvitationForm.reset();
    await loadSupportAccess();
  } catch (error) {
    console.error("Could not create the support invitation.", error);
    status.textContent = t("Could not create support invitation: {error}", {
      error: authErrorMessage(error)
    });
  } finally {
    submitButton.disabled = false;
  }
});

document.querySelector("#copy-support-invitation").addEventListener("click", async () => {
  const status = document.querySelector("#support-invitation-status");
  const link = document.querySelector("#support-invitation-link").href;
  try {
    await navigator.clipboard.writeText(link);
    status.textContent = t("Invitation link copied.");
  } catch (error) {
    console.error("Could not copy the support invitation link.", error);
    status.textContent = t("Could not copy invitation link: {error}", {
      error: authErrorMessage(error)
    });
  }
});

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

document.querySelector("#profile-contact-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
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

document.querySelectorAll("#profile-payment-options .choice").forEach(button => button.addEventListener("click", () => {
  document.querySelectorAll("#profile-payment-options .choice").forEach(choice => choice.classList.toggle("selected", choice === button));
}));

document.querySelector("#add-profile-method").addEventListener("click", async event => {
  if (!currentUser || !schemaReady) {
    showToast("Sign in and apply the member-data migration to save a payment preference.");
    return;
  }
  const currency = document.querySelector("#profile-payment-options .choice.selected")?.textContent.includes("USDC")
    ? "USDC"
    : "USDT";
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const { error } = await supabaseClient.rpc("add_member_payment_method_preference", {
      p_method_type: "crypto",
      p_currency: currency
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
  if (document.querySelector(`.added-method[data-method="${methodCode}"][data-currency="${currency}"]`)) {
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
    showToast(t("Enter a valid {network} receiving address.")
      .replace("{network}", paymentNetwork.options[paymentNetwork.selectedIndex].textContent));
    cryptoAddress.focus();
    return;
  }
  const label = `Crypto · ${currency} · ${paymentNetwork.options[paymentNetwork.selectedIndex].textContent} · ${address}`;
  const row = document.createElement("div");
  row.className = "added-method";
  row.dataset.method = methodCode;
  row.dataset.currency = currency;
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

const joinForm = document.querySelector("#join-form");
const createAccount = joinForm.querySelector('button[type="submit"]');
const terms = [...document.querySelectorAll(".check-row input")];
function updateSubmitState() {
  const termsAccepted = terms.every(input => input.checked);
  const inputsValid = [...joinForm.querySelectorAll("input, select")].every(input => input.validity.valid);
  const password = joinForm.elements.password.value;
  const passwordValid = /[A-Za-z]/.test(password)
    && /\d/.test(password)
    && password === joinForm.elements.confirmPassword.value;
  const contactsValid = (!joinForm.elements.phone.value.trim() || joinForm.elements.phoneCountry.value)
    && (!joinForm.elements.whatsapp.value.trim() || joinForm.elements.whatsappCountry.value);
  const ready = termsAccepted && inputsValid && passwordValid && contactsValid;

  createAccount.disabled = !ready;
  createAccount.classList.toggle("ready", ready);
}
joinForm.addEventListener("input", updateSubmitState);
joinForm.addEventListener("change", updateSubmitState);
updateSubmitState();

const signinForm = document.querySelector("#signin-form");
const signinSubmit = signinForm.querySelector('button[type="submit"]');
function updateSigninSubmitState() {
  const ready = signinForm.checkValidity();
  signinSubmit.disabled = !ready;
  signinSubmit.classList.toggle("ready", ready);
}
signinForm.addEventListener("input", updateSigninSubmitState);
signinForm.addEventListener("change", updateSigninSubmitState);
updateSigninSubmitState();

joinForm.addEventListener("submit", event => {
  event.preventDefault();
  if (!supabaseClient) {
    showToast("Connect Supabase before creating an account.");
    return;
  }
  if (!schemaReady) {
    showToast("Apply the Supabase database migration before creating an account.");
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
  if ((joinForm.elements.phone.value.trim() && !joinForm.elements.phoneCountry.value)
      || (joinForm.elements.whatsapp.value.trim() && !joinForm.elements.whatsappCountry.value)) {
    showToast("Choose a country calling code for each contact number.");
    return;
  }
  const formData = new FormData(joinForm);
  createAccount.disabled = true;
  setAuthStatus("signup-status", "Creating your account…");
  supabaseClient.auth.signUp({
    email: String(formData.get("email")).trim(),
    password,
    options: {
      emailRedirectTo: authRedirectUrl,
      data: {
        first_name: String(formData.get("firstName")).trim(),
        last_name: String(formData.get("lastName")).trim(),
        username: String(formData.get("username")).trim().toLowerCase(),
        country: String(formData.get("country")).trim(),
        referral_code: String(formData.get("referralCode")).trim().toUpperCase(),
        phone: String(formData.get("phone") ?? "").trim(),
        phone_country_code: String(formData.get("phoneCountry") ?? "").trim(),
        whatsapp: String(formData.get("whatsapp") ?? "").trim(),
        whatsapp_country_code: String(formData.get("whatsappCountry") ?? "").trim(),
        payment_preferences: [...document.querySelectorAll("#added-methods .added-method")].map(method => ({
          method_type: method.dataset.method,
          currency: method.dataset.currency || null
        })),
        legal_acceptance: {
          age_confirmed: terms[0].checked,
          gift_risk_acknowledged: terms[1].checked,
          terms_accepted: terms[2].checked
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
  }).finally(() => {
    updateSubmitState();
  });
});

signinForm.addEventListener("submit", async event => {
  event.preventDefault();
  if (!supabaseClient) {
    showToast("Connect Supabase before signing in.");
    return;
  }
  if (!schemaReady) {
    showToast("Apply the Supabase database migration before signing in.");
    return;
  }

  const formData = new FormData(signinForm);
  signinSubmit.disabled = true;
  setAuthStatus("signin-status", "Signing in…");
  try {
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
    updateSigninSubmitState();
  }
});

document.querySelector("#password-recovery-form").addEventListener("submit", async event => {
  event.preventDefault();
  const form = event.currentTarget;
  const status = document.querySelector("#password-recovery-status");
  if (!supabaseClient || !schemaReady) {
    status.textContent = t("Connect Supabase before requesting a recovery link.");
    return;
  }
  const button = form.querySelector('button[type="submit"]');
  button.disabled = true;
  status.textContent = t("Sending recovery link…");
  try {
    const { error } = await supabaseClient.auth.resetPasswordForEmail(
      String(new FormData(form).get("email")).trim(),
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
  if (!currentUser || !supabaseClient) {
    status.textContent = t("Open the password recovery link before choosing a new password.");
    return;
  }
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

document.querySelector("#sign-out").addEventListener("click", async () => {
  if (!supabaseClient) return;
  const { error } = await supabaseClient.auth.signOut();
  if (error) {
    console.error("Sign-out failed.", error);
    showToast(`Could not sign out: ${authErrorMessage(error)}`);
  }
});