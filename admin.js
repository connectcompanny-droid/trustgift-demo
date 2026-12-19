// TrustGift administrator console (admin.html). Generated from the shared application code so the
// admin tools run here independently of the member area (index.html / app.js).
// Access is limited to accounts with app_metadata.trustgift_admin (full console) or
// app_metadata.support_agent (support inbox only); everybody else is sent back to index.html.

// Member-area hooks that the shared board loader calls; the console has no member boards to draw.
function renderTables() {}
function resetLocalBoardsState() {
  boardState.unlockedThrough = 0;
  boardState.activeBoardIndex = null;
  boardState.tables = levels.map(() => createEmptyTable());
  boardsLoadedForUserId = null;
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


const t = (value, parameters) => window.TRUSTGIFT_I18N?.translate(value, parameters) ?? value;

const levels = [
  { key: "bronze", name: "Bronze", amount: 15, received: 150 },
  { key: "silver", name: "Prata", amount: 60, received: 600 },
  { key: "gold", name: "Ouro", amount: 240, received: 2400 },
  { key: "platinum", name: "Platinum", amount: 960, received: 9600 },
  { key: "palladium", name: "Palladium", amount: 3840, received: 38400 }
];
const parallelCenterCount = 3;
const boardPositionCount = 10;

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
      completedTurns: Array.isArray(remote.completed_cycles_history) ? remote.completed_cycles_history.map(item => ({
        queueNumber: Number(item.queue_number),
        username: String(item.username ?? ""),
        centerNumber: Number(item.center_number),
        cycleNumber: Number(item.cycle_number),
        completedAt: Number(item.completed_at ?? 0),
        isCurrentUser: item.is_current_user === true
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

function renderCompletedTurnsHtml(items) {
  if (!items.length) return `<p class="empty-copy">${t("No completed cycles yet.")}</p>`;
  return `<ol class="fifo-queue-list fifo-permanent-list">${[...items].reverse().map(item => `<li class="fifo-queue-item fifo-completed ${item.isCurrentUser ? "current-member-position" : ""}">
      <span class="fifo-order">${t("Entry no. {number}", { number: item.queueNumber })}</span>
      <strong data-i18n-ignore>@${escapeHtml(item.username)}</strong>
      <small class="fifo-assigned-center">${t("Center {number}", { number: item.centerNumber })} · ${t("Cycle {number}", { number: item.cycleNumber })}${item.completedAt ? ` · <time>${formatTimestamp(item.completedAt)}</time>` : ""}</small>
      <span class="position-status-tag fifo-completed">${t("Completed")}</span>
    </li>`).join("")}</ol>`;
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

const body = document.body;
const toast = document.querySelector(".toast");
let supabaseClient = null;
let schemaReady = false;
let currentUser = null;
let boardsLoadedForUserId = null;
let authReady = false;
let toastTimer;
let selectedSupportThreadId = null;
let selectedAdminThreadId = null;
let selectedAdminThreadStatus = null;
let supportThreadsCache = [];
let supportProfilesCache = new Map();
let supportInboxChannel = null;
let supportInboxTimer = null;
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
const CRYPTO = window.TRUSTGIFT_CRYPTO;
let adminMemberPaymentChoices = new Map();
const adminSectionNames = ["overview", "clients", "sponsorship", "signups", "nexttier", "review", "centers", "support", "settings"];
function authErrorMessage(error) {
  if (error?.code === "23505" || /duplicate key|already registered/i.test(error?.message ?? "")) {
    return "That username or e-mail is already in use.";
  }
  if (/referral code is invalid/i.test(error?.message ?? "")) {
    return "That referral code was not found. Check it and try again.";
  }
  return error?.message || "An unexpected authentication error occurred.";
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
    if (!document.hidden && currentAdminSection === "support") {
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
  badge.textContent = t(request.attachment_path ? "Awaiting review" : "Waiting for proof");
  heading.append(identity);
  info.append(heading);

  const details = document.createElement("div");
  details.className = "admin-entry-request-details";
  [
    [t("Email"), request.email || t("Unavailable")],
    [t("Board"), levels.find(level => level.key === request.plan_key)?.name ?? request.plan_key],
    [t("Payment"), `${request.payment_token || "USDT"} · ${CRYPTO.networkLabel(request.payment_network || "BEP20")}`],
    [t("Expected amount"), request.expected_amount == null ? t("Unavailable") : `${request.expected_amount} ${request.payment_token || "USDT"}`],
    [t("Platform wallet shown to the member"), request.payment_wallet_address || t("Unavailable")],
    [t("{token} receiving address", { token: request.payment_token || "USDT" }), request.usdt_address || t("Unavailable")],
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
  if (request.attachment_path) {
    proof.append(createAttachmentButton(request.attachment_path, t("Open proof: {name}", {
      name: request.attachment_name || t("Open attachment")
    })));
  } else {
    const note = document.createElement("p");
    note.className = "admin-entry-proof-note";
    note.textContent = proofError
      ? t("Proof link unavailable. Refresh to try again.")
      : t("No proof uploaded yet.");
    proof.append(note);
  }

  const actions = createAdminEntryReviewActions(request.activity_id, {
    acceptDisabled: !request.attachment_path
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
  const choices = adminMemberPaymentChoices.get(member.id ?? member.user_id);
  if (choices) {
    const preferenceText = (choices.preferences ?? [])
      .map(item => `${item.token} · ${CRYPTO.networkLabel(item.network)}`)
      .join(", ");
    if (preferenceText) {
      const line = document.createElement("p");
      line.className = "admin-member-no-plans";
      line.textContent = t("Multi-Wallet choice: {choice}", { choice: preferenceText });
      plans.append(line);
    }
  }
  if (member.usdt_address) {
    const wallet = document.createElement("div");
    wallet.className = "admin-member-wallet";
    const walletLabel = document.createElement("span");
    walletLabel.textContent = choices?.request_network
      ? t("Multi-Wallet receiving wallet ({choice})", { choice: `${choices.request_token} · ${CRYPTO.networkLabel(choices.request_network)}` })
      : t("Receiving wallet");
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
  // Re-enters a member who already completed a cycle in the chosen board: separate from demotion.
  const reintegrate = document.createElement("div");
  reintegrate.className = "admin-user-reintegrate";
  const reintegratePlan = document.createElement("select");
  reintegratePlan.className = "admin-user-reintegrate-plan";
  reintegratePlan.setAttribute("aria-label", t("Board to reintegrate into"));
  levels.forEach(level => reintegratePlan.append(new Option(level.name, level.key)));
  const reintegrateButton = createAdminActionButton("Reintegrate into board", "reintegrate", "admin-user-reintegrate-button");
  reintegrateButton.disabled = member.is_blocked;
  reintegrate.append(reintegratePlan, reintegrateButton);
  actions.append(promote, demote, reintegrate, block, remove);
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
    adminMemberPaymentChoices = new Map();
    try {
      const { data: choiceRows, error: choiceError } = await supabaseClient.rpc("admin_member_payment_choices", {
        p_user_ids: result.map(member => member.id ?? member.user_id).filter(Boolean)
      });
      if (choiceError) throw choiceError;
      (choiceRows ?? []).forEach(row => adminMemberPaymentChoices.set(row.user_id, row));
    } catch (choiceError) {
      // Migration 20261216000000 not applied yet: the cards simply omit the chosen network.
      console.error("Could not load the members' payment choices.", choiceError);
    }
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

    adminEntryRequests = (requests ?? []).map(request => ({ request, proofUrl: null, proofError: null }));
    renderAdminEntryRequests();
    if (!requests?.length) {
      status.textContent = "";
      return;
    }
    status.textContent = t("Showing {count} pending entry requests.", { count: requests.length });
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
          fileRow.append(createAttachmentButton(file.attachment_path, file.attachment_name || t("Open attachment")));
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
    status.textContent = t("Showing {count} member-board records from the latest 200 activity events.", { count: groups.size });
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
      <details class="admin-fifo-full"><summary>${t("Active FIFO Queue ({total} members)", { total: table.fifoTotal })}</summary>
        ${renderFifoListHtml(table.fifoAll)}
      </details>
      <details class="admin-fifo-full"><summary>${t("Completed Cycle History")} (${table.completedTurns.length})</summary>
        ${renderCompletedTurnsHtml(table.completedTurns)}
      </details>`;
    plan.append(completedBlock);
    summary.append(plan);
  });
}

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
  currentAdminSection = tabName;
  window.history.replaceState(null, "", `#${tabName}`);
  if (tabName === "sponsorship") { loadAdminSponsorship(); loadAdminPayouts().catch(error => console.error("Could not load the payouts.", error)); }
  if (tabName === "centers") loadAdminReentries();
  if (tabName === "signups") loadAdminReminders().catch(error => console.error("Could not load the reminders.", error));
  if (tabName === "nexttier") loadNextTierAlerts(true).catch(error => console.error("Could not load the next tier alerts.", error));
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

// ---------------------------------------------------------------------------
// Sponsorships: read-only overview (admin_get_sponsorship_overview). All text goes through textContent.
// ---------------------------------------------------------------------------
let adminSponsorView = "total";
let adminSponsorSelected = null;
let adminSponsorSequence = 0;
let adminSponsorTimer = null;
const sponsorMoney = value => `$${Number(value ?? 0).toFixed(2)}`;
const sponsorDate = value => (value
  ? new Date(value).toLocaleString(window.TRUSTGIFT_I18N?.getLocale() ?? navigator.language)
  : "—");

function sponsorEl(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}

function sponsorInspectButton(userId) {
  const button = sponsorEl("button", "button secondary-copy admin-sponsor-inspect", t("View details"));
  button.type = "button";
  button.dataset.inspectId = userId;
  return button;
}

function renderSponsorTotals(data) {
  const totals = data?.totals ?? {};
  document.querySelector("#admin-sponsor-kpi-sponsors").textContent = String(totals.total_sponsors ?? 0);
  document.querySelector("#admin-sponsor-kpi-referrals").textContent = String(totals.total_referrals ?? 0);
  document.querySelector("#admin-sponsor-kpi-paid").textContent = String(totals.confirmed_15_referrals ?? 0);
  document.querySelector("#admin-sponsor-kpi-commissions").textContent = sponsorMoney(totals.total_commissions_amount);
}

function renderSponsorList(data) {
  const list = document.querySelector("#admin-sponsor-list");
  list.replaceChildren();
  const sponsors = data?.sponsors ?? [];
  if (!sponsors.length) {
    list.append(sponsorEl("p", "empty-copy", t("No members match these filters.")));
    return;
  }
  const head = sponsorEl("div", "admin-sponsor-row admin-sponsor-head");
  ["Member", "Sponsored by", "Referred members", "Confirmed $15", "Commission", ""].forEach(label =>
    head.append(sponsorEl("span", "", label ? t(label) : "")));
  list.append(head);
  sponsors.forEach(item => {
    const row = sponsorEl("div", "admin-sponsor-row");
    const member = sponsorEl("span", "admin-sponsor-member");
    const name = sponsorEl("strong", "", `@${item.username}`);
    name.dataset.i18nIgnore = "";
    const id = sponsorEl("small", "", item.user_id);
    id.dataset.i18nIgnore = "";
    member.append(name, id);
    const sponsor = sponsorEl("span", "", item.sponsor_username ? `@${item.sponsor_username}` : t("Direct / none"));
    sponsor.dataset.i18nIgnore = item.sponsor_username ? "" : undefined;
    if (!item.sponsor_username) delete sponsor.dataset.i18nIgnore;
    const counts = sponsorEl("span", "", String(item.referrals_count));
    const paid = sponsorEl("span", "", String(item.confirmed_15_count));
    const commission = sponsorEl("span", "admin-sponsor-money", sponsorMoney(item.commission_total));
    [counts, paid, commission].forEach(cell => { cell.dataset.i18nIgnore = ""; });
    row.append(member, sponsor, counts, paid, commission, sponsorInspectButton(item.user_id));
    list.append(row);
  });
}

function renderSponsorPerson(data) {
  const view = document.querySelector("#admin-sponsor-person-view");
  view.replaceChildren();
  const person = data?.selected_member;
  if (!person) {
    view.append(sponsorEl("p", "empty-copy", t("Choose a member in the Total list, or search for one.")));
    return;
  }
  const header = sponsorEl("div", "admin-sponsor-person-head");
  const title = sponsorEl("h3", "", `@${person.username}`);
  title.dataset.i18nIgnore = "";
  const meta = sponsorEl("p", "", `${person.full_name || ""} · ${person.country || ""} · ${t("Joined")}: ${sponsorDate(person.joined_at)}`);
  meta.dataset.i18nIgnore = "";
  const code = sponsorEl("small", "", person.user_id);
  code.dataset.i18nIgnore = "";
  header.append(title, meta, code);

  const sponsorBox = sponsorEl("section", "surface-card admin-sponsor-block");
  sponsorBox.append(sponsorEl("h4", "", t("Sponsor (who sponsored this person)")));
  if (person.sponsored_by) {
    const line = sponsorEl("div", "admin-sponsor-line");
    const who = sponsorEl("strong", "", `@${person.sponsored_by.username}`);
    who.dataset.i18nIgnore = "";
    const when = sponsorEl("small", "", `${t("Joined")}: ${sponsorDate(person.sponsored_by.joined_at)}`);
    line.append(who, when, sponsorInspectButton(person.sponsored_by.user_id));
    sponsorBox.append(line);
  } else {
    sponsorBox.append(sponsorEl("p", "empty-copy", t("Direct / none")));
  }

  const totals = person.totals ?? {};
  const totalsBox = sponsorEl("div", "admin-sponsor-kpis");
  [
    [String(totals.total_referred ?? 0), "Referred members"],
    [String(totals.confirmed_15_referrals ?? 0), "Confirmed on the $15 board"],
    [sponsorMoney(totals.commission_total), "Commission earned"]
  ].forEach(([value, label]) => {
    const card = sponsorEl("article", "surface-card");
    const strong = sponsorEl("strong", "", value);
    strong.dataset.i18nIgnore = "";
    card.append(strong, sponsorEl("span", "", t(label)));
    totalsBox.append(card);
  });

  const referralsBox = sponsorEl("section", "surface-card admin-sponsor-block");
  referralsBox.append(sponsorEl("h4", "", t("Referred members (who this person sponsored)")));
  const referrals = person.referrals ?? [];
  if (!referrals.length) referralsBox.append(sponsorEl("p", "empty-copy", t("This member has not referred anyone.")));
  const statusLabels = {
    confirmed: "$15 entry confirmed", pending: "$15 entry pending", rejected: "$15 entry rejected", none: "No $15 entry"
  };
  referrals.forEach(item => {
    const row = sponsorEl("div", "admin-sponsor-referral");
    const identity = sponsorEl("div", "admin-sponsor-member");
    const name = sponsorEl("strong", "", `@${item.username}`);
    name.dataset.i18nIgnore = "";
    const small = sponsorEl("small", "", `${item.user_id} · ${t("Joined")}: ${sponsorDate(item.joined_at)}`);
    small.dataset.i18nIgnore = "";
    identity.append(name, small);
    const status = ["confirmed", "pending", "rejected"].includes(item.entry_15_status) ? item.entry_15_status : "none";
    const badge = sponsorEl("span", `referral-badge ${status === "confirmed" ? "ok" : "wait"}`, t(statusLabels[status]));
    const plan = sponsorEl("small", "", item.highest_plan_name
      ? `${t("Highest plan")}: ${item.highest_plan_name}` : t("No confirmed plan yet."));
    const commission = sponsorEl("span", "admin-sponsor-money",
      Number(item.commission_amount) > 0
        ? `+${sponsorMoney(item.commission_amount)} · ${sponsorDate(item.commission_at)}`
        : sponsorMoney(0));
    commission.dataset.i18nIgnore = "";
    row.append(identity, badge, plan, commission, sponsorInspectButton(item.user_id));
    referralsBox.append(row);
  });
  view.append(header, sponsorBox, totalsBox, referralsBox);
}

async function loadAdminSponsorship() {
  if (!isTrustGiftAdmin() || !supabaseClient) return;
  const sequence = ++adminSponsorSequence;
  const status = document.querySelector("#admin-sponsor-status");
  const search = document.querySelector("#admin-sponsor-search").value.trim();
  status.textContent = t("Loading…");
  try {
    const { data, error } = await supabaseClient.rpc("admin_get_sponsorship_overview", {
      p_search: search || null,
      p_filter: document.querySelector("#admin-sponsor-filter").value,
      p_member_user_id: adminSponsorView === "person" ? adminSponsorSelected : null
    });
    if (error) throw error;
    if (sequence !== adminSponsorSequence) return;
    renderSponsorTotals(data);
    renderSponsorList(data);
    if (adminSponsorView === "person") {
      adminSponsorSelected = data?.selected_member?.user_id ?? adminSponsorSelected;
      renderSponsorPerson(data);
    }
    status.textContent = data?.commissions_available === false
      ? t("Commissions are not set up yet: apply the referral commission migration.")
      : t("{count} members match.", { count: data?.matched_count ?? 0 });
  } catch (error) {
    console.error("Could not load the sponsorship overview.", error);
    if (sequence === adminSponsorSequence) {
      status.textContent = t("Could not load sponsorships: {error}", { error: authErrorMessage(error) });
    }
  }
}

function setAdminSponsorView(view) {
  adminSponsorView = view;
  document.querySelectorAll("[data-sponsor-view]").forEach(button =>
    button.setAttribute("aria-pressed", String(button.dataset.sponsorView === view)));
  document.querySelector("#admin-sponsor-total-view").hidden = view !== "total";
  document.querySelector("#admin-sponsor-person-view").hidden = view !== "person";
  loadAdminSponsorship();
}

document.querySelectorAll("[data-sponsor-view]").forEach(button =>
  button.addEventListener("click", () => setAdminSponsorView(button.dataset.sponsorView)));
document.querySelector("#admin-sponsor-search").addEventListener("input", () => {
  clearTimeout(adminSponsorTimer);
  // Typing picks a new person: the first match is shown unless one is chosen from the list.
  adminSponsorSelected = null;
  adminSponsorTimer = setTimeout(loadAdminSponsorship, 300);
});
document.querySelector("#admin-sponsor-filter").addEventListener("change", loadAdminSponsorship);
document.querySelector("#admin-panel-sponsorship").addEventListener("click", event => {
  const button = event.target.closest("[data-inspect-id]");
  if (!button) return;
  adminSponsorSelected = button.dataset.inspectId;
  setAdminSponsorView("person");
});

// Where a re-entered member now sits, from the RPC result: FIFO position plus board slot or seat.
function describeReentryPlacement(result) {
  const place = result?.slot_number
    ? t("Center {center}, position {slot}", { center: result.center_number, slot: result.slot_number })
    : t("beneficiary seat of Center {center}", { center: result?.center_number ?? "?" });
  return t("FIFO position {position} and {place}", { position: result?.live_position ?? "?", place });
}

async function runAdminUserAction(card, button, task, successMessage) {
  const status = document.querySelector("#admin-members-status");
  const controls = card.querySelectorAll("button, select");
  controls.forEach(control => { control.disabled = true; });
  status.textContent = t("Working…");
  try {
    await task();
    if (typeof successMessage === "function") successMessage = successMessage();
    status.textContent = successMessage;
    try {
      await loadBoardsState();
      renderAdminCenterSummary();
    } catch (boardError) {
      console.error("The user action succeeded, but the board view could not be refreshed.", boardError);
    }
    await loadAdminPlanActivity();
    await loadAdminConfirmedTotals();
    loadAdminReentries().catch(error => console.error("Could not refresh the re-entry list.", error));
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
  } else if (action === "reintegrate") {
    const planKey = button.parentElement.querySelector(".admin-user-reintegrate-plan").value;
    const plan = levels.find(level => level.key === planKey);
    if (!plan) return;
    if (!window.confirm(t("Reintegrate {user} into {plan}? No new payment or proof is required. They are added at the end of the {plan} queue without moving anyone already waiting, and their plan, unlocks and history stay unchanged.", { user: label, plan: plan.name }))) return;
    let result = null;
    await runAdminUserAction(card, button, async () => {
      const { data, error } = await supabaseClient.rpc("admin_reintegrate_member_in_board", {
        p_user_id: userId, p_plan_key: plan.key
      });
      if (error) throw error;
      result = data;
    }, () => t("{user} was reintegrated into {plan}: {placement}.", {
      user: label, plan: plan.name, placement: describeReentryPlacement(result)
    }));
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
    if (document.hidden || !isTrustGiftAdmin() || refresh.disabled) return;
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
  activateAdminTab("settings");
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


const supportInvitationForm = document.querySelector("#support-invitation-form");

let canManageAdmins = false;

function applyAdminManagementAccess(allowed) {
  canManageAdmins = Boolean(allowed);
  const adminOption = document.querySelector('#support-invitation-role option[value="admin"]');
  if (adminOption) {
    adminOption.hidden = !canManageAdmins;
    adminOption.disabled = !canManageAdmins;
  }
  const roleSelect = document.querySelector("#support-invitation-role");
  if (roleSelect && !canManageAdmins && roleSelect.value === "admin") roleSelect.value = "support";
}

function renderSupportAccess(data) {
  applyAdminManagementAccess(data.canManageAdmins);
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
    } else if ((admin.email || "").toLowerCase() === String(data.ownerEmail || "").toLowerCase()) {
      remove.disabled = true;
      remove.title = t("The owner account cannot be removed.");
    }
    if (!canManageAdmins) {
      remove.hidden = true;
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


// ---------------------------------------------------------------------------
// Admin console bootstrap: guard, session, navigation, account, audit log.
// ---------------------------------------------------------------------------
function adminRedirect(target) {
  window.location.replace(target);
}

function showAdminFatal(message) {
  const box = document.querySelector("#admin-fatal");
  box.textContent = message;
  box.hidden = false;
  document.body.classList.add("admin-ready");
}

function adminRoleLabel() {
  if (isTrustGiftAdmin()) return isSupportAgent() ? t("Administrator + Support agent") : t("Administrator");
  return t("Support agent (support inbox only)");
}

function fillAdminAccount(session) {
  document.querySelector("#admin-account-email").textContent = session.user.email ?? "—";
  document.querySelector("#admin-account-role").textContent = adminRoleLabel();
  document.querySelector("#admin-account-session").textContent = session.user.last_sign_in_at
    ? formatTimestamp(new Date(session.user.last_sign_in_at).getTime())
    : "—";
  document.querySelector("#admin-header-role").textContent = isTrustGiftAdmin() ? t("ADMIN") : t("SUPPORT");
  document.querySelector("#admin-header-user").textContent = session.user.email ?? "";
}

async function loadAdminAuditLog() {
  const list = document.querySelector("#admin-audit-log");
  if (!list) return;
  const { data, error } = await supabaseClient
    .from("admin_audit_log")
    .select("id, action, target_username, created_at")
    .order("created_at", { ascending: false })
    .limit(25);
  list.replaceChildren();
  if (error) {
    const failed = document.createElement("li");
    failed.textContent = t("Could not load the action log: {error}", { error: authErrorMessage(error) });
    list.append(failed);
    return;
  }
  if (!data.length) {
    const empty = document.createElement("li");
    empty.textContent = t("No administrator actions recorded yet.");
    list.append(empty);
    return;
  }
  data.forEach(row => {
    const item = document.createElement("li");
    const time = document.createElement("time");
    time.textContent = formatTimestamp(new Date(row.created_at).getTime());
    const action = document.createElement("strong");
    action.textContent = row.action;
    const target = document.createElement("span");
    target.dataset.i18nIgnore = "";
    target.textContent = row.target_username ? `@${row.target_username}` : "";
    item.append(time, action, target);
    list.append(item);
  });
}

// ---- Payment proof reminders -------------------------------------------------------------
function splitDuration(minutes) {
  const value = Number(minutes);
  if (value % 1440 === 0) return { amount: value / 1440, unit: 1440 };
  if (value % 60 === 0) return { amount: value / 60, unit: 60 };
  return { amount: value, unit: 1 };
}

function readDuration(valueId, unitId) {
  return Math.round(Number(document.querySelector(valueId).value) * Number(document.querySelector(unitId).value));
}

function elapsedLabel(from) {
  const minutes = Math.max(0, Math.floor((Date.now() - new Date(from).getTime()) / 60000));
  if (minutes < 60) return t("{n} min", { n: minutes });
  if (minutes < 1440) return t("{n} h", { n: Math.floor(minutes / 60) });
  return t("{n} d", { n: Math.floor(minutes / 1440) });
}

async function loadAdminReminders() {
  const list = document.querySelector("#admin-reminder-list");
  if (!list || !isTrustGiftAdmin()) return;
  const search = document.querySelector("#reminder-search")?.value.trim() || null;
  const { data, error } = await supabaseClient.rpc("admin_get_payment_reminder_dashboard", { p_search: search });
  list.replaceChildren();
  if (error) {
    const failed = document.createElement("p");
    failed.textContent = t("Could not load the reminders: {error}", { error: authErrorMessage(error) });
    list.append(failed);
    return;
  }
  const settings = data.settings;
  document.querySelector("#reminder-auto").checked = Boolean(settings.auto_enabled);
  const initial = splitDuration(settings.initial_delay_minutes);
  document.querySelector("#reminder-initial-value").value = initial.amount;
  document.querySelector("#reminder-initial-unit").value = String(initial.unit);
  const repeat = splitDuration(settings.repeat_interval_minutes);
  document.querySelector("#reminder-repeat-value").value = repeat.amount;
  document.querySelector("#reminder-repeat-unit").value = String(repeat.unit);
  document.querySelector("#reminder-max").value = settings.max_reminders;
  setSignupsBadge(data.pending_count);
  const counts = document.querySelector("#reminder-counts");
  if (counts) counts.textContent = t("{pending} members without a proof · {eligible} eligible for a reminder now", { pending: data.pending_count, eligible: data.eligible_count });

  if (!data.members.length) {
    const empty = document.createElement("p");
    empty.textContent = t("No member is waiting to submit a payment proof.");
    list.append(empty);
    return;
  }
  data.members.forEach(member => {
    const row = document.createElement("div");
    row.className = "admin-reminder-row";
    const who = document.createElement("div");
    const name = document.createElement("strong");
    name.dataset.i18nIgnore = "";
    name.textContent = `@${member.username}`;
    const mail = document.createElement("small");
    mail.dataset.i18nIgnore = "";
    mail.textContent = member.email ?? "";
    who.append(name, mail);
    if (!member.email_confirmed) {
      const flag = document.createElement("span");
      flag.className = "admin-reminder-flag";
      flag.textContent = t("E-mail not confirmed yet");
      who.append(flag);
    }
    const stats = document.createElement("div");
    const registered = document.createElement("small");
    registered.textContent = `${t("Registered")}: ${formatTimestamp(new Date(member.registered_at).getTime())} · ${t("{elapsed} since sign-up", { elapsed: elapsedLabel(member.registered_at) })}`;
    const sent = document.createElement("small");
    sent.textContent = `${t("Reminders sent")}: ${member.reminder_count}`
      + (member.last_reminded_at ? ` · ${t("Last reminder")}: ${formatTimestamp(new Date(member.last_reminded_at).getTime())}` : "");
    stats.append(registered, sent);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button secondary-copy";
    button.dataset.reminderUser = member.user_id;
    button.textContent = t("Send notification");
    if (!member.email_confirmed) button.title = t("In-app notification only until the e-mail is confirmed");
    row.append(who, stats, button);
    list.append(row);
  });
}

// The Edge Function creates the in-app notification AND sends the e-mail. Only when the function cannot be
// reached at all (not deployed / network) do we fall back to the admin RPC (in-app only). A function that
// answered with an error is NOT retried, because it may already have created the notification.
async function describeFunctionError(error) {
  const status = error?.context?.status;
  let detail = "";
  try {
    const body = await error.context.json();
    detail = body?.error ?? "";
  } catch { /* no JSON body */ }
  return { status, detail };
}

async function sendPaymentReminders(userId) {
  const status = document.querySelector("#reminder-status");
  status.textContent = t("Working…");
  const { data, error } = await supabaseClient.functions.invoke("send-payment-proof-reminders", {
    body: userId ? { user_id: userId } : {}
  });
  if (!error) {
    const total = data.in_app ?? 0;
    if (total === 0) {
      status.textContent = t("No reminder was sent: nobody is eligible right now.");
    } else if (data.failed > 0) {
      status.textContent = t("In-app reminders created: {total}. E-mail failed for {failed}: {error}", {
        total, failed: data.failed, error: data.first_error || "—"
      });
    } else if (data.email_provider_not_configured > 0) {
      status.textContent = t("In-app reminders created: {total}. No e-mail sent: the e-mail provider secrets (RESEND_API_KEY, REMINDER_FROM_EMAIL) are not configured in Supabase.", { total });
    } else {
      status.textContent = t("Reminders sent: {total} in-app and {sent} e-mail.", { total, sent: data.sent });
    }
    await loadAdminReminders();
    return;
  }

  console.error("The reminder function returned an error.", error);
  const { status: httpStatus, detail } = await describeFunctionError(error);
  const notDeployed = httpStatus === 404;
  const unreachable = httpStatus === undefined || error.name === "FunctionsFetchError" || error.name === "FunctionsRelayError";
  if (!notDeployed && !unreachable) {
    status.textContent = t("The e-mail function refused the request ({code}): {error}", { code: httpStatus, error: detail || error.message });
    return;
  }
  const fallback = await supabaseClient.rpc("admin_queue_payment_proof_reminders", {
    p_user_id: userId, p_trigger_mode: "manual"
  });
  if (fallback.error) {
    status.textContent = t("Could not send: {error}", { error: authErrorMessage(fallback.error) });
    return;
  }
  status.textContent = notDeployed
    ? t("In-app reminders created: {total}. The e-mail function is not deployed (404), so no e-mail was sent.", { total: (fallback.data ?? []).length })
    : t("In-app reminders created: {total}. The e-mail function could not be reached (network or CORS error), so no e-mail was sent.", { total: (fallback.data ?? []).length });
  await loadAdminReminders();
}

document.querySelector("#admin-reminder-form")?.addEventListener("submit", async event => {
  event.preventDefault();
  const status = document.querySelector("#reminder-status");
  const button = event.currentTarget.querySelector("button[type=submit]");
  button.disabled = true;
  try {
    const { error } = await supabaseClient.rpc("admin_update_payment_reminder_settings", {
      p_auto_enabled: document.querySelector("#reminder-auto").checked,
      p_initial_delay_minutes: readDuration("#reminder-initial-value", "#reminder-initial-unit"),
      p_repeat_interval_minutes: readDuration("#reminder-repeat-value", "#reminder-repeat-unit"),
      p_max_reminders: Number(document.querySelector("#reminder-max").value)
    });
    if (error) throw error;
    status.textContent = t("Reminder settings saved.");
    loadAdminAuditLog().catch(auditError => console.error("Could not refresh the action log.", auditError));
  } catch (error) {
    console.error("Could not save the reminder settings.", error);
    status.textContent = t("Could not save the settings: {error}", { error: authErrorMessage(error) });
  } finally {
    button.disabled = false;
  }
});

document.querySelector("#reminder-send-all")?.addEventListener("click", async event => {
  if (!window.confirm(t("Send a payment proof reminder now to every eligible member?"))) return;
  event.currentTarget.disabled = true;
  try {
    await sendPaymentReminders(null);
  } finally {
    event.currentTarget.disabled = false;
  }
});

document.querySelector("#reminder-refresh")?.addEventListener("click", () => {
  loadAdminReminders().catch(error => console.error("Could not refresh the reminders.", error));
});

document.querySelector("#admin-reminder-list")?.addEventListener("click", async event => {
  const button = event.target.closest("button[data-reminder-user]");
  if (!button) return;
  button.disabled = true;
  try {
    await sendPaymentReminders(button.dataset.reminderUser);
  } finally {
    button.disabled = false;
  }
});

// ---- Next tier availability: members who can enter their next board, with manual admin dispatch ----
let nextTierAlerts = [];
let nextTierTimer = null;

function setNextTierBadge(count) {
  const badge = document.querySelector("#nexttier-badge");
  if (!badge) return;
  const total = Number(count) || 0;
  badge.textContent = total > 99 ? "99+" : String(total);
  badge.hidden = total === 0;
}

const planAmountLabel = amount => `$${Number(amount).toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

async function loadNextTierAlerts(syncFirst = false) {
  if (!isTrustGiftAdmin()) return;
  if (syncFirst) {
    const synced = await supabaseClient.rpc("sync_tier_availability_eligibility");
    if (synced.error) console.error("Could not sync next tier eligibility.", synced.error);
  }
  const { data, error } = await supabaseClient.rpc("admin_list_next_tier_alerts");
  const list = document.querySelector("#admin-nexttier-list");
  if (error) {
    console.error("Could not list next tier alerts.", error);
    if (list) {
      list.replaceChildren();
      const failed = document.createElement("p");
      failed.textContent = t("Could not load the list: {error}", { error: authErrorMessage(error) });
      list.append(failed);
    }
    return;
  }
  nextTierAlerts = data ?? [];
  setNextTierBadge(nextTierAlerts.filter(item => item.status === "pending_admin").length);
  renderNextTierAlerts();
}

function renderNextTierAlerts() {
  const list = document.querySelector("#admin-nexttier-list");
  if (!list) return;
  list.replaceChildren();
  const pending = nextTierAlerts.filter(item => item.status === "pending_admin").length;
  document.querySelector("#nexttier-counts").textContent = t("{pending} waiting for a notification · {total} eligible in total", { pending, total: nextTierAlerts.length });
  if (!nextTierAlerts.length) {
    const empty = document.createElement("p");
    empty.textContent = t("No member is waiting for a next tier.");
    list.append(empty);
    return;
  }
  nextTierAlerts.forEach(item => {
    const row = document.createElement("div");
    row.className = "admin-reminder-row admin-nexttier-row";
    row.dataset.alertUser = item.user_id;
    const who = document.createElement("div");
    const name = document.createElement("strong");
    name.dataset.i18nIgnore = "";
    name.textContent = `@${item.username}`;
    const mail = document.createElement("small");
    mail.dataset.i18nIgnore = "";
    mail.textContent = `${item.email ?? ""} · ID ${String(item.user_id).slice(0, 8)}`;
    who.append(name, mail);
    const tier = document.createElement("div");
    const step = document.createElement("strong");
    step.dataset.i18nIgnore = "";
    step.className = "admin-nexttier-step";
    step.textContent = item.from_plan_key
      ? `${planAmountLabel(item.from_amount)} → ${planAmountLabel(item.entry_amount)}`
      : `${t("Start")} → ${planAmountLabel(item.entry_amount)}`;
    const detail = document.createElement("small");
    detail.textContent = `${item.from_plan_name ? `${t("Confirmed")}: ${item.from_plan_name} · ` : ""}${t("Next")}: ${item.to_plan_name} · ${t("Eligible since")}: ${formatTimestamp(new Date(item.eligible_at).getTime())}`;
    const state = document.createElement("small");
    state.className = `admin-nexttier-state ${item.status}`;
    state.textContent = item.status === "notified"
      ? `${t("Notified")}: ${formatTimestamp(new Date(item.notified_at).getTime())}${item.notified_by_username ? ` · @${item.notified_by_username}` : ""}${item.notification_unread ? ` · ${t("unread")}` : ` · ${t("read")}`}`
      : t("Not notified yet");
    tier.append(step, detail, state);
    const button = document.createElement("button");
    button.type = "button";
    button.className = item.status === "notified" ? "button secondary-copy" : "button";
    button.dataset.nexttierUser = item.user_id;
    button.dataset.nexttierPlan = item.to_plan_key;
    button.dataset.nexttierResend = item.status === "notified" ? "1" : "";
    button.textContent = item.status === "notified" ? t("Send again") : t("Notify member");
    row.append(who, tier, button);
    list.append(row);
  });
}

async function sendNextTierNotification(userId, planKey, resend) {
  const { data, error } = await supabaseClient.rpc("admin_send_next_tier_notification", {
    p_user_id: userId, p_target_plan_key: planKey, p_resend: resend
  });
  if (error) throw error;
  return data;
}

document.querySelector("#admin-nexttier-list")?.addEventListener("click", async event => {
  const button = event.target.closest("button[data-nexttier-user]");
  if (!button) return;
  const status = document.querySelector("#nexttier-status");
  button.disabled = true;
  try {
    const result = await sendNextTierNotification(button.dataset.nexttierUser, button.dataset.nexttierPlan, button.dataset.nexttierResend === "1");
    status.textContent = result.status === "already_notified"
      ? t("This member already has an unread notification for this board.")
      : t("Notification sent.");
    await loadNextTierAlerts();
    loadAdminAuditLog().catch(auditError => console.error("Could not refresh the action log.", auditError));
  } catch (error) {
    console.error("Could not notify the member.", error);
    status.textContent = t("Could not send: {error}", { error: authErrorMessage(error) });
    button.disabled = false;
  }
});

document.querySelector("#nexttier-send-all")?.addEventListener("click", async event => {
  const targets = nextTierAlerts.filter(item => item.status === "pending_admin");
  if (!targets.length) return;
  if (!window.confirm(t("Notify {n} members that their next board is available?", { n: targets.length }))) return;
  const status = document.querySelector("#nexttier-status");
  event.currentTarget.disabled = true;
  let sent = 0;
  let failed = 0;
  for (const item of targets) {
    try {
      await sendNextTierNotification(item.user_id, item.to_plan_key, false);
      sent += 1;
    } catch (error) {
      console.error("Could not notify a member.", error);
      failed += 1;
    }
    status.textContent = t("Sending… {sent}/{total}", { sent, total: targets.length });
  }
  status.textContent = t("Notifications sent: {sent}. Failed: {failed}.", { sent, failed });
  event.currentTarget.disabled = false;
  await loadNextTierAlerts();
  loadAdminAuditLog().catch(auditError => console.error("Could not refresh the action log.", auditError));
});

document.querySelector("#nexttier-refresh")?.addEventListener("click", () => {
  loadNextTierAlerts(true).catch(error => console.error("Could not refresh the next tier alerts.", error));
});

function startNextTierBadgePolling() {
  if (nextTierTimer || !isTrustGiftAdmin()) return;
  loadNextTierAlerts(true).catch(error => console.error("Could not load the next tier alerts.", error));
  nextTierTimer = window.setInterval(() => {
    loadNextTierAlerts().catch(error => console.error("Could not refresh the next tier alerts.", error));
  }, 60000);
}

function setSignupsBadge(count) {
  const badge = document.querySelector("#signups-badge");
  if (!badge) return;
  const total = Number(count) || 0;
  badge.textContent = total > 99 ? "99+" : String(total);
  badge.hidden = total === 0;
}

let reminderSearchTimer;
document.querySelector("#reminder-search")?.addEventListener("input", () => {
  clearTimeout(reminderSearchTimer);
  reminderSearchTimer = setTimeout(() => {
    loadAdminReminders().catch(error => console.error("Could not search the members.", error));
  }, 300);
});

// ---- Live payment proof alerts (sound + toast) -----------------------------------------------
const ADMIN_SOUND_KEY = "trustgift_admin_sound_enabled";
const PROOF_POLL_MS = 15000;
let adminAudioContext = null;
let proofAlertsStarted = false;
let proofCursor = null;
const seenProofIds = new Set();

function isAdminSoundEnabled() {
  try { return window.localStorage.getItem(ADMIN_SOUND_KEY) !== "false"; } catch { return true; }
}

function renderAdminSoundToggle() {
  const toggle = document.querySelector("#admin-sound-toggle");
  if (!toggle) return;
  const on = isAdminSoundEnabled();
  toggle.setAttribute("aria-pressed", String(on));
  toggle.textContent = on ? t("Sound alerts: On") : t("Sound alerts: Off");
}

function getAdminAudioContext() {
  const AudioCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtor) return null;
  adminAudioContext ??= new AudioCtor();
  if (adminAudioContext.state === "suspended") adminAudioContext.resume().catch(() => {});
  return adminAudioContext;
}

// Two soft sine tones (A5 then E6), generated with the Web Audio API; no audio file needed.
function playAdminChime() {
  try {
    const context = getAdminAudioContext();
    if (!context) return;
    const start = context.currentTime + 0.02;
    [[880, 0], [1318.5, 0.18]].forEach(([frequency, offset]) => {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = "sine";
      oscillator.frequency.value = frequency;
      gain.gain.setValueAtTime(0.0001, start + offset);
      gain.gain.exponentialRampToValueAtTime(0.25, start + offset + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, start + offset + 0.45);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(start + offset);
      oscillator.stop(start + offset + 0.5);
    });
  } catch (error) {
    console.error("Could not play the alert sound.", error);
  }
}

function handleNewPaymentProof(proof) {
  if (!proof?.activity_id || seenProofIds.has(proof.activity_id)) return;
  seenProofIds.add(proof.activity_id);
  if (proof.created_at && (!proofCursor || proof.created_at > proofCursor)) proofCursor = proof.created_at;
  if (isAdminSoundEnabled()) playAdminChime();
  showToast(t("New payment proof received from @{username}", { username: proof.username || "?" }));
  loadAdminPlanActivity().catch(error => console.error("Could not refresh the entry queue.", error));
  loadAdminReminders().catch(error => console.error("Could not refresh the reminders.", error));
}

async function pollPaymentProofs() {
  if (!isTrustGiftAdmin()) return;
  const { data, error } = await supabaseClient.rpc("admin_recent_payment_proofs", { p_since: proofCursor });
  if (error) {
    console.error("Could not check for new payment proofs.", error);
    return;
  }
  (data ?? []).forEach(handleNewPaymentProof);
}

async function startPaymentProofAlerts() {
  if (proofAlertsStarted || !isTrustGiftAdmin()) return;
  proofAlertsStarted = true;
  // Baseline: proofs that already exist must never ring.
  const { data, error } = await supabaseClient.rpc("admin_recent_payment_proofs", { p_since: null });
  if (error) {
    console.error("Could not read the existing payment proofs.", error);
    proofCursor = new Date().toISOString();
  } else {
    (data ?? []).forEach(proof => {
      seenProofIds.add(proof.activity_id);
      if (!proofCursor || proof.created_at > proofCursor) proofCursor = proof.created_at;
    });
    proofCursor ??= new Date().toISOString();
  }
  supabaseClient
    .channel("admin-payment-proofs")
    .on("postgres_changes", { event: "INSERT", schema: "public", table: "plan_activity_events" }, payload => {
      if (payload.new?.event_type === "attachment_submitted") pollPaymentProofs();
    })
    .subscribe();
  setInterval(pollPaymentProofs, PROOF_POLL_MS);
}

document.querySelector("#admin-sound-toggle")?.addEventListener("click", () => {
  try { window.localStorage.setItem(ADMIN_SOUND_KEY, String(!isAdminSoundEnabled())); } catch { /* storage unavailable */ }
  if (isAdminSoundEnabled()) getAdminAudioContext();
  renderAdminSoundToggle();
});

document.querySelector("#admin-sound-test")?.addEventListener("click", () => {
  playAdminChime();
});

renderAdminSoundToggle();
document.addEventListener("trustgift-language-change", renderAdminSoundToggle);

// ---- Referral commission payouts (batches of 6) ----
const PAYOUT_PROOF_TYPES = { "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "application/pdf": "pdf" };
const PAYOUT_PROOF_MAX_BYTES = 8 * 1024 * 1024;

function payoutStatusLabel(status) {
  if (status === "paid") return t("Paid");
  if (status === "requested") return t("Pending");
  return t("Eligible");
}

async function loadAdminPayouts() {
  const list = document.querySelector("#admin-payouts-list");
  if (!list || !isTrustGiftAdmin()) return;
  const filter = document.querySelector("#admin-payouts-filter").value || null;
  const { data, error } = await supabaseClient.rpc("admin_list_referral_payouts", { p_status: filter });
  list.replaceChildren();
  if (error) {
    const failed = document.createElement("p");
    failed.textContent = t("Could not load the payouts: {error}", { error: authErrorMessage(error) });
    list.append(failed);
    return;
  }
  if (!data.length) {
    const empty = document.createElement("p");
    empty.textContent = t("No commission payout in this list.");
    list.append(empty);
    return;
  }
  data.forEach(item => {
    const row = document.createElement("article");
    row.className = "admin-payout-row";
    row.dataset.payoutId = item.id;
    row.dataset.referrerId = item.referrer_id;

    const who = document.createElement("div");
    const name = document.createElement("strong");
    name.dataset.i18nIgnore = "";
    name.textContent = `@${item.username ?? "?"}${item.full_name ? ` · ${item.full_name}` : ""}`;
    const ids = document.createElement("small");
    ids.dataset.i18nIgnore = "";
    ids.textContent = `${t("User ID")}: ${item.referrer_id}`;
    const ref = document.createElement("small");
    ref.dataset.i18nIgnore = "";
    ref.textContent = `${item.transaction_ref} · ${t("Batch {number}", { number: item.batch_number })}`;
    who.append(name, ids, ref);

    const money = document.createElement("div");
    const amount = document.createElement("strong");
    amount.dataset.i18nIgnore = "";
    amount.textContent = `$${Number(item.amount_usd).toFixed(2)}`;
    const covered = document.createElement("small");
    covered.textContent = `${item.referral_count} ${t("referrals")}`;
    const badge = document.createElement("span");
    badge.className = `referral-payout-badge ${item.status}`;
    badge.textContent = payoutStatusLabel(item.status);
    const when = document.createElement("small");
    if (item.paid_at) when.textContent = `${t("Paid on")}: ${formatTimestamp(new Date(item.paid_at).getTime())}`;
    else if (item.requested_at) when.textContent = `${t("Requested on")}: ${formatTimestamp(new Date(item.requested_at).getTime())}`;
    money.append(amount, covered, badge, when);

    const actions = document.createElement("div");
    actions.className = "admin-payout-actions";
    if (item.status === "requested") {
      const fileLabel = document.createElement("label");
      fileLabel.className = "admin-payout-file";
      const fileText = document.createElement("span");
      fileText.textContent = t("Attach a payment proof");
      const file = document.createElement("input");
      file.type = "file";
      file.accept = "image/png,image/jpeg,image/webp,application/pdf";
      file.dataset.payoutFile = item.id;
      fileLabel.append(fileText, file);
      const reference = document.createElement("input");
      reference.type = "text";
      reference.maxLength = 200;
      reference.dataset.payoutReference = item.id;
      reference.placeholder = t("Payment reference (optional)");
      reference.setAttribute("aria-label", t("Payment reference (optional)"));
      const pay = document.createElement("button");
      pay.type = "button";
      pay.className = "button";
      pay.dataset.payoutPay = item.id;
      pay.textContent = t("Payment made");
      actions.append(fileLabel, reference, pay);
    } else if (item.status === "eligible") {
      const note = document.createElement("small");
      note.textContent = t("Waiting for the member to request the payment.");
      actions.append(note);
    } else if (item.proof_storage_path) {
      const view = document.createElement("button");
      view.type = "button";
      view.className = "button secondary-copy";
      view.dataset.payoutProof = item.proof_storage_path;
      view.textContent = t("View proof");
      actions.append(view);
    }
    row.append(who, money, actions);
    list.append(row);
  });
}

document.querySelector("#admin-payouts-filter")?.addEventListener("change", () => {
  loadAdminPayouts().catch(error => console.error("Could not load the payouts.", error));
});
document.querySelector("#admin-payouts-refresh")?.addEventListener("click", () => {
  loadAdminPayouts().catch(error => console.error("Could not load the payouts.", error));
});

document.querySelector("#admin-payouts-list")?.addEventListener("click", async event => {
  const status = document.querySelector("#admin-payouts-status");
  const proofButton = event.target.closest("[data-payout-proof]");
  if (proofButton) {
    const tab = window.open("", "_blank");
    proofButton.disabled = true;
    try {
      const { data, error } = await supabaseClient.storage
        .from("referral-payout-proofs").createSignedUrl(proofButton.dataset.payoutProof, 120);
      if (error) throw error;
      if (tab) { tab.opener = null; tab.location.href = data.signedUrl; }
    } catch (error) {
      tab?.close();
      console.error("Could not open the payment proof.", error);
      status.textContent = t("Could not open the payment proof.");
    } finally {
      proofButton.disabled = false;
    }
    return;
  }

  const payButton = event.target.closest("[data-payout-pay]");
  if (!payButton) return;
  const row = payButton.closest("[data-payout-id]");
  const file = row.querySelector("[data-payout-file]")?.files?.[0] ?? null;
  const reference = row.querySelector("[data-payout-reference]")?.value.trim() || null;
  if (file) {
    if (!PAYOUT_PROOF_TYPES[file.type]) { status.textContent = t("The proof must be a PNG, JPG, WEBP image or a PDF."); return; }
    if (file.size > PAYOUT_PROOF_MAX_BYTES) { status.textContent = t("The proof file is too large (8 MB maximum)."); return; }
  }
  if (!window.confirm(t("Confirm that this commission has been paid? This cannot be undone."))) return;

  payButton.disabled = true;
  status.textContent = t("Working…");
  let uploadedPath = null;
  try {
    if (file) {
      uploadedPath = `${row.dataset.referrerId}/${row.dataset.payoutId}-${Date.now()}.${PAYOUT_PROOF_TYPES[file.type]}`;
      const { error: uploadError } = await supabaseClient.storage
        .from("referral-payout-proofs").upload(uploadedPath, file, { contentType: file.type, upsert: false });
      if (uploadError) throw uploadError;
    }
    const { error } = await supabaseClient.rpc("admin_mark_referral_payout_paid", {
      p_payout_id: row.dataset.payoutId,
      p_proof_storage_path: uploadedPath,
      p_proof_file_name: file?.name ?? null,
      p_proof_mime_type: file?.type ?? null,
      p_transaction_ref: reference
    });
    if (error) throw error;
    status.textContent = t("Payment recorded. The member was notified.");
    await loadAdminPayouts();
    loadAdminAuditLog().catch(auditError => console.error("Could not refresh the action log.", auditError));
  } catch (error) {
    // The payment failed after the upload: drop the unattached file (policy allows it).
    if (uploadedPath) supabaseClient.storage.from("referral-payout-proofs").remove([uploadedPath]).catch(() => {});
    console.error("Could not record the payment.", error);
    status.textContent = t("Could not record the payment: {error}", { error: authErrorMessage(error) });
    payButton.disabled = false;
  }
});

async function loadAdminReentries() {
  const list = document.querySelector("#admin-reentry-list");
  if (!list || !isTrustGiftAdmin()) return;
  const planKey = document.querySelector("#admin-reentry-plan").value || null;
  const { data, error } = await supabaseClient.rpc("admin_list_beneficiary_reentries", { p_plan_key: planKey });
  list.replaceChildren();
  if (error) {
    const failed = document.createElement("p");
    failed.textContent = t("Could not load the re-entry list: {error}", { error: authErrorMessage(error) });
    list.append(failed);
    return;
  }
  if (!data?.length) {
    const empty = document.createElement("p");
    empty.textContent = t("No beneficiary is waiting to return to the boards.");
    list.append(empty);
    return;
  }
  data.forEach(item => {
    const plan = levels.find(level => level.key === item.plan_key);
    const row = document.createElement("div");
    row.className = "admin-reentry-row";
    const info = document.createElement("div");
    const name = document.createElement("strong");
    name.dataset.i18nIgnore = "";
    name.textContent = item.username;
    const detail = document.createElement("small");
    detail.textContent = `${plan?.name ?? item.plan_key} · ${t("Cycle {cycle} completed", { cycle: item.completed_cycle ?? "?" })}`
      + (item.completed_at ? ` · ${formatTimestamp(new Date(item.completed_at).getTime())}` : "");
    info.append(name, detail);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "button admin-user-reintegrate-button";
    button.dataset.requestId = item.request_id;
    button.dataset.username = item.username;
    button.dataset.planName = plan?.name ?? item.plan_key;
    button.disabled = !item.can_reintegrate;
    button.textContent = t("Structure / Reintegrate into board");
    row.append(info, button);
    list.append(row);
  });
}

document.querySelector("#admin-reentry-plan")?.addEventListener("change", () => {
  loadAdminReentries().catch(error => console.error("Could not load the re-entry list.", error));
});

document.querySelector("#admin-reentry-list")?.addEventListener("click", async event => {
  const button = event.target.closest("button[data-request-id]");
  if (!button) return;
  const status = document.querySelector("#admin-reentry-status");
  const user = button.dataset.username;
  const planName = button.dataset.planName;
  if (!window.confirm(t("Structure {user} back into {plan}? No new payment or proof is required. They join the end of the {plan} queue and nobody already waiting moves.", { user, plan: planName }))) return;
  button.disabled = true;
  status.textContent = t("Saving…");
  try {
    const { data, error } = await supabaseClient.rpc("admin_approve_beneficiary_reentry", { p_request_id: button.dataset.requestId });
    if (error) throw error;
    status.textContent = t("{user} was structured back into {plan}: {placement}.", {
      user, plan: planName, placement: describeReentryPlacement(data)
    });
    await loadAdminReentries();
    await loadBoardsState();
    renderAdminCenterSummary();
    loadAdminPlatformMembers().catch(error => console.error("Could not refresh the members.", error));
  } catch (error) {
    console.error("Could not structure the beneficiary back into the board.", error);
    status.textContent = t("Could not reintegrate: {error}", { error: authErrorMessage(error) });
    button.disabled = false;
  }
});

function createAdminWalletRow(wallet) {
  const option = CRYPTO.parseKey(`${wallet.token_symbol}:${wallet.network_code}`);
  const network = CRYPTO.networkLabel(wallet.network_code);
  const isTron = CRYPTO.family(wallet.network_code) === "tron";
  const row = document.createElement("form");
  row.className = "admin-wallet-row";
  row.dataset.token = wallet.token_symbol;
  row.dataset.network = wallet.network_code;
  row.dataset.current = wallet.wallet_address ?? "";
  row.noValidate = false;

  const heading = document.createElement("div");
  heading.className = "admin-wallet-row-heading";
  const title = document.createElement("strong");
  title.dataset.i18nIgnore = "";
  title.textContent = option ? CRYPTO.optionLabel(option) : `${wallet.token_symbol} · ${network}`;
  const state = document.createElement("span");
  const isOn = Boolean(wallet.is_active && wallet.wallet_address);
  state.className = `admin-wallet-state${isOn ? "" : " is-off"}`;
  state.textContent = t(isOn ? "Active" : "Not set");
  heading.append(title, state);

  const label = document.createElement("label");
  label.className = "visually-hidden";
  const inputId = `admin-wallet-${wallet.token_symbol}-${wallet.network_code}`.toLowerCase();
  label.htmlFor = inputId;
  label.textContent = t("{token} receiving address ({network})", { token: wallet.token_symbol, network });

  const controls = document.createElement("div");
  controls.className = "admin-wallet-controls";
  const input = document.createElement("input");
  input.id = inputId;
  input.name = "address";
  input.type = "text";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("autocapitalize", "off");
  input.value = wallet.wallet_address ?? "";
  input.placeholder = isTron ? "T..." : "0x...";
  input.maxLength = CRYPTO.addressLength(wallet.network_code);
  const save = document.createElement("button");
  save.className = "button";
  save.type = "submit";
  save.textContent = t("Save");
  controls.append(input, save);

  const note = document.createElement("p");
  note.className = "admin-wallet-note";
  note.textContent = t(isTron
    ? "TRON address: starts with T, 34 characters."
    : "EVM address: starts with 0x, 42 characters. Check that it supports this network.");
  if (wallet.network_code === "POLYGON") {
    note.textContent += ` ${t("USDT and USDC on Polygon are separate entries, even if they use the same address.")}`;
  }
  if (wallet.updated_at) {
    note.textContent += ` · ${t("Updated")} ${formatTimestamp(new Date(wallet.updated_at).getTime())}`;
  }
  row.append(heading, label, controls, note);
  return row;
}

async function loadAdminWallets() {
  const list = document.querySelector("#admin-wallet-list");
  if (!list) return;
  const { data, error } = await supabaseClient.rpc("admin_list_crypto_wallets");
  list.replaceChildren();
  if (error) {
    const failed = document.createElement("p");
    failed.textContent = t("Could not load the payment wallets: {error}", { error: authErrorMessage(error) });
    list.append(failed);
    return;
  }
  (data ?? []).forEach(wallet => list.append(createAdminWalletRow(wallet)));
}

document.querySelector("#admin-wallet-list")?.addEventListener("submit", async event => {
  event.preventDefault();
  const row = event.target.closest(".admin-wallet-row");
  if (!row) return;
  const status = document.querySelector("#admin-wallet-status");
  const token = row.dataset.token;
  const network = row.dataset.network;
  const address = row.elements.address.value.trim();
  const networkLabel = CRYPTO.networkLabel(network);
  if (address && !CRYPTO.isValidAddress(network, address)) {
    status.textContent = t("That address is not valid for {token} on {network}.", { token, network: networkLabel });
    row.elements.address.focus();
    return;
  }
  if (address === row.dataset.current) {
    status.textContent = t("No change to save.");
    return;
  }
  const question = address
    ? t("Set the {token} address on {network} to {address}? Members will be shown it immediately.", { token, network: networkLabel, address })
    : t("Switch off {token} on {network}? Members will no longer be able to choose it.", { token, network: networkLabel });
  if (!window.confirm(question)) return;
  const submit = row.querySelector("button[type=submit]");
  submit.disabled = true;
  status.textContent = t("Saving…");
  try {
    const { error } = await supabaseClient.rpc("admin_set_crypto_wallet", {
      p_token: token,
      p_network: network,
      p_address: address,
      p_is_active: true
    });
    if (error) throw error;
    status.textContent = t("Saved: {token} on {network}.", { token, network: networkLabel });
    await loadAdminWallets();
    loadAdminAuditLog().catch(auditError => console.error("Could not refresh the admin action log.", auditError));
  } catch (error) {
    console.error("Could not save the payment wallet.", error);
    status.textContent = t("Could not save the wallet: {error}", { error: authErrorMessage(error) });
    submit.disabled = false;
  }
});

async function loadAdminConsoleData() {
  if (isTrustGiftAdmin()) {
    loadAdminWallets().catch(error => console.error("Could not load the payment wallets.", error));
    loadAdminReentries().catch(error => console.error("Could not load the re-entry list.", error));
    loadAdminReminders().catch(error => console.error("Could not load the reminders.", error));
    startPaymentProofAlerts().catch(error => console.error("Could not start the payment proof alerts.", error));
    startNextTierBadgePolling();
    await loadBoardsState();
    renderAdminCenterSummary();
    await loadSupportAccess();
    await loadAdminSupportSummary();
    await loadAdminPlanActivity();
    await loadAdminPlatformMembers();
    await loadAdminConfirmedTotals();
    loadAdminAuditLog().catch(error => console.error("Could not load the admin action log.", error));
  }
  if (canManageSupportInbox()) {
    startSupportInboxUpdates();
    await loadSupportInbox();
  }
}

async function startAdminSession(session) {
  currentUser = session.user;
  if (!isTrustGiftAdmin() && !isSupportAgent()) {
    adminRedirect("index.html#dashboard");
    return false;
  }
  schemaReady = true;
  authReady = true;
  const fullAccess = isTrustGiftAdmin();
  document.body.classList.toggle("admin-support-only", !fullAccess);
  document.querySelectorAll("[data-admin-only]").forEach(element => { element.hidden = !fullAccess; });
  fillAdminAccount(session);
  document.body.classList.add("admin-ready");

  const requested = location.hash.slice(1);
  const visible = fullAccess ? adminSectionNames : ["support"];
  const stored = readAdminSettings().defaultTab;
  const first = visible.includes(requested) ? requested : (visible.includes(stored) ? stored : visible[0]);
  activateAdminTab(first);
  await loadAdminConsoleData();
  return true;
}

async function initializeAdminConsole() {
  const config = window.TRUSTGIFT_SUPABASE_CONFIG;
  if (!config?.url || !config?.publishableKey) {
    showAdminFatal("Supabase is not configured. Add its project URL and publishable key to supabase-config.js.");
    return;
  }
  try {
    supabaseClient = await ensureSupabaseClient(8000, { detectSessionInUrl: false });
    if (!supabaseClient) {
      showAdminFatal(t("Could not connect. Check your internet connection and try again."));
      return;
    }
    const { data, error } = await supabaseClient.auth.getSession();
    if (error) throw error;
    if (!data.session?.user) {
      adminRedirect("index.html#signin");
      return;
    }
    supabaseClient.auth.onAuthStateChange(event => {
      if (event === "SIGNED_OUT") adminRedirect("index.html#signin");
    });
    await startAdminSession(data.session);
  } catch (error) {
    console.error("Could not start the admin console.", error);
    showAdminFatal(`${t("Could not start the admin console")}: ${authErrorMessage(error)}`);
  }
}

document.querySelectorAll("[data-admin-tab-link]").forEach(link => link.addEventListener("click", event => {
  event.preventDefault();
  activateAdminTab(link.dataset.adminTabLink);
}));

async function endAdminSession() {
  if (!supabaseClient) return adminRedirect("index.html#signin");
  const { error } = await supabaseClient.auth.signOut();
  if (error) {
    console.error("Sign-out failed.", error);
    showToast(`${t("Could not sign out")}: ${authErrorMessage(error)}`);
    return;
  }
  adminRedirect("index.html#signin");
}
document.querySelector("#admin-sign-out").addEventListener("click", endAdminSession);

document.querySelector("#admin-account-sign-out").addEventListener("click", endAdminSession);

document.querySelector("#admin-menu-toggle").addEventListener("click", event => {
  const sidebar = document.querySelector("#admin-sidebar");
  sidebar.classList.toggle("open");
  event.currentTarget.setAttribute("aria-expanded", String(sidebar.classList.contains("open")));
});

document.querySelector(".admin-tabs").addEventListener("click", () => {
  document.querySelector("#admin-sidebar").classList.remove("open");
  document.querySelector("#admin-menu-toggle").setAttribute("aria-expanded", "false");
});

document.querySelectorAll(".language").forEach(button => button.addEventListener("click", () => {
  window.TRUSTGIFT_I18N?.setLanguage(button.dataset.lang);
}));

initializeAdminConsole();

// Keep sticky/fixed admin elements below the header even when it wraps onto two rows.
(function trackAdminHeaderHeight() {
  const header = document.querySelector(".admin-header");
  if (!header) return;
  const apply = () => document.documentElement.style.setProperty("--admin-header-h", `${header.offsetHeight}px`);
  apply();
  if (window.ResizeObserver) new ResizeObserver(apply).observe(header);
  else window.addEventListener("resize", apply);
})();
