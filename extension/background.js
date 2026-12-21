// ChromeUse v1.4 MV3 Background Service Worker
// - Zero chrome.debugger usage (never triggers Chrome's "started debugging this browser" banner)
// - Non-blocking UI by default (showAmbientPill = false; top-center draggable + ×-dismissible Alt+S takeover)
// - Strict tab-group isolation: user Ctrl+T / '+' new tabs are auto-ungrouped if Chrome inherits the AI Agent group,
//   user's personal tabs are NEVER kidnapped into AI Agent, and closing the AI Agent group keeps it deleted
// - Built-in 5-minute idle auto-close timer cleans up abandoned AI Agent tabs automatically

const NATIVE_HOST = "com.chromeuse.bridge";
const AGENT_GROUP_TITLE = "AI Agent";
const AGENT_GROUP_COLOR = "cyan";
const DEFAULT_AUTOCLOSE_MINUTES = 5;
const MAX_RING = 200; // mytail: 200 network entries per tab ring buffer; raise if profiling heavy SPAs.
const MAX_TIMELINE = 80;

let nativePort = null;
let paused = false;
let showAmbientPill = false; // Default FALSE: never cover page Submit buttons!
let autoCloseMinutes = DEFAULT_AUTOCLOSE_MINUTES;
let reconnectTimer = null;
let saveSessionTimer = null;
let stepCounter = 0;

// Agent tab ownership & strict creation guards
const agentTabs = new Set(); // ONLY tabs created by the agent (or explicitly grouped via tabs action:'group')
const groupedTabIds = new Set();
const tabLastActiveTs = new Map(); // tabId -> timestamp (used by 5-min idle auto-close timer)
const lastAgentActionOnTab = new Map(); // tabId -> timestamp (distinguishes agent popup clicks from user Ctrl+T / clicks)
const consoleHookedUrl = new Map();
let creatingAgentTabDepth = 0;
let lastAgentTabId = null;
let lastUserClosedAllAgentTabsTs = 0;
const agentClosingTabs = new Set();

// Persistent DOM frame ports: `${tabId}:${frameId}` -> { port, tabId, frameId, pending: Map }
const domPorts = new Map();
const portWaiters = new Map();
let nextDomRpcId = 1;

// Side Panel UI ports & timeline
const sidePanelPorts = new Set();
const timeline = [];

// Instant Takeover Lock & Steering Queue
const takeover = {
  active: false,
  tabId: null,
  lockedAt: 0,
  waiters: []
};
let pendingSteeringPacket = null;

// Human activity ledger per tab & recently closed agent tabs
const userActivityByTab = new Map();
const closedAgentTabs = new Map();

// Passive network log per tab
const netLogs = new Map();
const pendingReq = new Map();

class ClosedTabNoticeSignal extends Error {
  constructor(noticeText, tabId) {
    super(noticeText);
    this.noticeText = noticeText;
    this.tabId = tabId;
  }
}

function touchAgentTab(tabId) {
  if (!tabId || !agentTabs.has(tabId)) return;
  tabLastActiveTs.set(tabId, Date.now());
  scheduleSaveAgentSession();
}

function scheduleSaveAgentSession() {
  if (saveSessionTimer) return;
  saveSessionTimer = setTimeout(() => {
    saveSessionTimer = null;
    const activityObj = {};
    for (const id of agentTabs) {
      activityObj[id] = tabLastActiveTs.get(id) || Date.now();
    }
    chrome.storage.session?.set?.({
      agentTabIds: [...agentTabs],
      tabLastActive: activityObj,
      lastAgentTabId
    })?.catch?.(() => {});
  }, 250);
}

async function loadState() {
  try {
    const stored = await chrome.storage.local.get(["paused", "showAmbientPill", "autoCloseMinutes"]);
    paused = Boolean(stored.paused);
    showAmbientPill = Boolean(stored.showAmbientPill); // false unless user explicitly opts in
    if (typeof stored.autoCloseMinutes === "number" && stored.autoCloseMinutes >= 0) {
      autoCloseMinutes = stored.autoCloseMinutes;
    }
  } catch {
    paused = false;
    showAmbientPill = false;
    autoCloseMinutes = DEFAULT_AUTOCLOSE_MINUTES;
  }
  try {
    const sess = await chrome.storage.session.get(["agentTabIds", "tabLastActive", "lastAgentTabId"]);
    if (Array.isArray(sess.agentTabIds)) {
      const openTabs = await chrome.tabs.query({});
      const openIds = new Set(openTabs.map((t) => t.id));
      const savedTimes = sess.tabLastActive || {};
      for (const id of sess.agentTabIds) {
        if (openIds.has(id)) {
          agentTabs.add(id);
          tabLastActiveTs.set(id, Number(savedTimes[id]) || Date.now());
        }
      }
    }
    if (sess.lastAgentTabId && agentTabs.has(sess.lastAgentTabId)) {
      lastAgentTabId = sess.lastAgentTabId;
    }
  } catch {}
  updateBadge();
}

function updateBadge() {
  if (paused) {
    chrome.action.setBadgeText({ text: "OFF" });
    chrome.action.setBadgeBackgroundColor({ color: "#D97706" });
    chrome.action.setTitle({ title: "ChromeUse: PAUSED (click to open Side Panel)" });
  } else if (takeover.active) {
    chrome.action.setBadgeText({ text: "LOCK" });
    chrome.action.setBadgeBackgroundColor({ color: "#D97706" });
    chrome.action.setTitle({ title: "ChromeUse: Tab locked by user (Alt+S to resume)" });
  } else if (nativePort) {
    chrome.action.setBadgeText({ text: "ON" });
    chrome.action.setBadgeBackgroundColor({ color: "#16A34A" });
    chrome.action.setTitle({ title: "ChromeUse: Ready (click for Side Panel · Alt+S to pause/steer)" });
  } else {
    chrome.action.setBadgeText({ text: "" });
    chrome.action.setTitle({ title: "ChromeUse: Standby" });
  }
}

function pushTimeline(kind, summary, { tabId = null, durationMs = null } = {}) {
  const item = {
    id: ++stepCounter,
    kind,
    summary,
    tabId,
    durationMs,
    ts: Date.now()
  };
  timeline.push(item);
  if (timeline.length > MAX_TIMELINE) timeline.shift();
  broadcastSidePanelState();
  return item;
}

function sendHudToTab(tabId, payload) {
  const entry = domPorts.get(`${tabId}:0`);
  if (!entry) return;
  try {
    entry.port.postMessage({
      type: "cext_hud_update",
      showAmbientPill,
      locked: takeover.active && takeover.tabId === tabId,
      ...payload
    });
  } catch {}
}

async function buildSidePanelSnapshot() {
  let openAgentTabs = [];
  if (agentTabs.size > 0) {
    try {
      const all = await chrome.tabs.query({});
      const now = Date.now();
      openAgentTabs = all
        .filter((t) => agentTabs.has(t.id))
        .map((t) => {
          const lastTs = tabLastActiveTs.get(t.id) || now;
          const idleSec = Math.max(0, Math.round((now - lastTs) / 1000));
          return {
            id: t.id,
            windowId: t.windowId,
            active: t.active,
            locked: takeover.active && takeover.tabId === t.id,
            idleSec,
            title: t.title || "(untitled)",
            url: t.url || ""
          };
        });
    } catch {}
  }
  return {
    type: "cext_panel_state",
    paused,
    showAmbientPill,
    autoCloseMinutes,
    connected: Boolean(nativePort),
    takeover: {
      active: takeover.active,
      tabId: takeover.tabId,
      lockedAt: takeover.lockedAt,
      heldCount: takeover.waiters.length
    },
    lastAgentTabId,
    agentTabs: openAgentTabs,
    timeline
  };
}

async function broadcastSidePanelState() {
  if (sidePanelPorts.size === 0) return;
  const state = await buildSidePanelSnapshot();
  for (const p of sidePanelPorts) {
    try { p.postMessage(state); } catch {}
  }
}

// ---- Idle Agent Tab Auto-Close Sweeper (Default: 5 Minutes of Inactivity) ----

async function sweepIdleAgentTabs() {
  if (!autoCloseMinutes || autoCloseMinutes <= 0 || agentTabs.size === 0) return 0;
  const cutoffMs = autoCloseMinutes * 60 * 1000;
  const now = Date.now();
  const toClose = [];

  for (const tabId of [...agentTabs]) {
    if (takeover.active && takeover.tabId === tabId) continue;
    const lastTs = tabLastActiveTs.get(tabId) || now;
    if (now - lastTs >= cutoffMs) {
      toClose.push(tabId);
    }
  }

  if (toClose.length > 0) {
    for (const id of toClose) {
      agentClosingTabs.add(id);
      agentTabs.delete(id);
      groupedTabIds.delete(id);
      tabLastActiveTs.delete(id);
    }
    try {
      await chrome.tabs.remove(toClose);
    } catch {}
    pushTimeline("system", `Auto-closed ${toClose.length} idle AI Agent tab(s) after ${autoCloseMinutes}m of inactivity`);
    scheduleSaveAgentSession();
    broadcastSidePanelState();
  }
  return toClose.length;
}

// ---- Instant Takeover & Steering Engine ----

async function resolveTakeoverTabId(explicitTabId = null) {
  if (explicitTabId) return explicitTabId;
  if (takeover.tabId) return takeover.tabId;
  if (lastAgentTabId && agentTabs.has(lastAgentTabId)) return lastAgentTabId;
  try {
    const focused = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (focused[0]?.id) return focused[0].id;
  } catch {}
  return lastAgentTabId;
}

async function engageTakeover(rawTabId = null, source = "shortcut") {
  const tabId = await resolveTakeoverTabId(rawTabId);
  takeover.active = true;
  takeover.tabId = tabId;
  takeover.lockedAt = Date.now();
  if (tabId) {
    touchAgentTab(tabId);
    await ensureDomPortReady(tabId, 0).catch(() => {});
    sendHudToTab(tabId, { visible: true, locked: true, stepLabel: "Tab locked — agent paused" });
  }
  updateBadge();
  pushTimeline("takeover", `User took manual control (${source})`, { tabId });
}

async function buildSteeringResponseText(kind, tabId, userMessage = "", completedSteps = []) {
  const priorNote = completedSteps.length
    ? `\nSteps completed right before user interrupted:\n${completedSteps.map((s) => `  - ${s}`).join("\n")}\n`
    : "";

  if (kind === "stop") {
    return [
      `[USER_STOPPED_AGENT on tab ${tabId ?? "active"}]`,
      `The user took manual control and clicked "Stop agent".${priorNote}`,
      `IMPORTANT: Stop all browser tool calls immediately, do NOT open or switch tabs, and ask/confirm next steps with the user in chat.`
    ].join("\n");
  }

  let snapBlock = "";
  if (tabId) {
    const unread = drainUnreadNoticesForTab(tabId);
    try {
      const snap = await runDomAgent(tabId, "read_page", { mode: "interactive", maxChars: 15000 }, 0);
      markTabReadByAgent(tabId);
      snapBlock = (unread ? `\n${unread}\n` : "") + `\nUpdated live snapshot of [tab ${tabId}]:\n${snap.text}`;
    } catch {
      if (unread) snapBlock = `\n${unread}`;
    }
  }

  const cleanMsg = (userMessage || "").trim();
  const instructionLine = cleanMsg
    ? `User instruction to you: "${cleanMsg}"`
    : `User note: "I manually updated the page/form — inspect the updated snapshot below and continue from this state."`;

  return [
    `[USER_TAKEOVER_FEEDBACK on tab ${tabId ?? "active"} — FOLLOW IMMEDIATELY]`,
    `The user paused you mid-task to take manual control and just handed control back.${priorNote}`,
    instructionLine,
    `CRITICAL RULES: Stay on [tab ${tabId ?? "active"}] (do NOT jump to another tab or open a new tab unless the user's instruction above asks you to), and do NOT overwrite fields the user already filled.${snapBlock}`
  ].join("\n");
}

async function resumeTakeover({ message = "", tabId: explicitTab = null } = {}) {
  const lockedTabId = explicitTab || takeover.tabId || lastAgentTabId;
  takeover.active = false;
  takeover.tabId = null;
  if (lockedTabId) {
    if (agentTabs.has(lockedTabId)) lastAgentTabId = lockedTabId;
    touchAgentTab(lockedTabId);
    sendHudToTab(lockedTabId, { visible: false, locked: false });
  }
  updateBadge();
  pushTimeline(
    "takeover",
    message ? `User resumed with note: “${message}”` : "User resumed agent",
    { tabId: lockedTabId }
  );

  const responseText = await buildSteeringResponseText("resume", lockedTabId, message);
  const waiters = takeover.waiters.splice(0);
  if (waiters.length > 0) {
    for (const w of waiters) w.resolve({ tabId: lockedTabId, text: responseText });
  } else {
    pendingSteeringPacket = { tabId: lockedTabId, text: responseText, ts: Date.now() };
  }
  broadcastSidePanelState();
}

async function stopAgentFromTakeover(explicitTab = null) {
  const lockedTabId = explicitTab || takeover.tabId || lastAgentTabId;
  takeover.active = false;
  takeover.tabId = null;
  if (lockedTabId) {
    sendHudToTab(lockedTabId, { visible: false, locked: false });
  }
  updateBadge();
  pushTimeline("takeover", "User stopped agent", { tabId: lockedTabId });

  const stopText = await buildSteeringResponseText("stop", lockedTabId);
  const waiters = takeover.waiters.splice(0);
  if (waiters.length > 0) {
    for (const w of waiters) w.resolve({ tabId: lockedTabId, text: stopText });
  } else {
    pendingSteeringPacket = { tabId: lockedTabId, text: stopText, ts: Date.now() };
  }
  broadcastSidePanelState();
}

function waitWhileTakeoverLocked(cmd, completedSteps = []) {
  return new Promise((resolve) => {
    const waiter = {
      cmd,
      resolve: async (packet) => {
        if (completedSteps.length > 0 && packet?.text) {
          resolve({
            ...packet,
            text: `Completed before user takeover:\n${completedSteps.map((s) => `  - ${s}`).join("\n")}\n\n${packet.text}`
          });
        } else {
          resolve(packet);
        }
      }
    };
    takeover.waiters.push(waiter);
    broadcastSidePanelState();
  });
}

chrome.commands?.onCommand?.addListener(async (command) => {
  if (command === "toggle-takeover") {
    if (takeover.active) await resumeTakeover({});
    else await engageTakeover(null, "Alt+S");
  }
});

// ---- Persistent Runtime Ports (DOM Frames + Side Panel) ----

chrome.runtime.onConnect?.addListener((port) => {
  if (port.name === "cext-dom-port") {
    const tabId = port.sender?.tab?.id;
    const frameId = port.sender?.frameId ?? 0;
    if (tabId === undefined) return;
    const key = `${tabId}:${frameId}`;
    const entry = { port, tabId, frameId, pending: new Map() };
    domPorts.set(key, entry);

    const waiting = portWaiters.get(key);
    if (waiting) {
      portWaiters.delete(key);
      for (const resolve of waiting) resolve(entry);
    }

    if (frameId === 0 && takeover.active && takeover.tabId === tabId) {
      sendHudToTab(tabId, { visible: true, locked: true });
    }

    port.onMessage.addListener((msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.rpcId !== undefined) {
        const req = entry.pending.get(msg.rpcId);
        if (!req) return;
        entry.pending.delete(msg.rpcId);
        clearTimeout(req.timer);
        if (msg.ok) req.resolve(msg.value);
        else req.reject(new Error(msg.error || "DOM RPC failed"));
        return;
      }
      if (msg.type === "cext_user_activity") {
        recordHumanActivity(tabId, msg, port.sender?.tab);
      } else if (msg.type === "cext_takeover_engage") {
        engageTakeover(tabId, "HUD");
      } else if (msg.type === "cext_takeover_resume") {
        resumeTakeover({ message: msg.message || "", tabId });
      } else if (msg.type === "cext_takeover_stop") {
        stopAgentFromTakeover(tabId);
      } else if (msg.type === "cext_hide_ambient_pill") {
        showAmbientPill = false;
        chrome.storage.local.set({ showAmbientPill: false }).catch(() => {});
        broadcastSidePanelState();
      } else if (msg.type === "cext_open_sidepanel") {
        const winId = port.sender?.tab?.windowId;
        if (winId && chrome.sidePanel?.open) {
          chrome.sidePanel.open({ windowId: winId }).catch(() => {});
        }
      }
    });

    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (domPorts.get(key) === entry) domPorts.delete(key);
      for (const [, req] of entry.pending) {
        clearTimeout(req.timer);
        req.reject(new Error(`Tab ${tabId} navigated or closed`));
      }
      entry.pending.clear();
    });
    return;
  }

  if (port.name === "cext-sidepanel-port") {
    sidePanelPorts.add(port);
    buildSidePanelSnapshot().then((st) => {
      try { port.postMessage(st); } catch {}
    });

    port.onMessage.addListener(async (msg) => {
      if (!msg || typeof msg !== "object") return;
      switch (msg.action) {
        case "engage_takeover":
          await engageTakeover(msg.tabId || null, "Side Panel");
          break;
        case "resume_takeover":
          await resumeTakeover({ message: msg.message || "", tabId: msg.tabId || null });
          break;
        case "stop_agent":
          await stopAgentFromTakeover(msg.tabId || null);
          break;
        case "focus_tab":
          if (msg.tabId) {
            const t = await chrome.tabs.update(Number(msg.tabId), { active: true }).catch(() => null);
            if (t?.windowId) await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
            broadcastSidePanelState();
          }
          break;
        case "close_tab":
          if (msg.tabId) {
            const id = Number(msg.tabId);
            agentClosingTabs.add(id);
            agentTabs.delete(id);
            groupedTabIds.delete(id);
            tabLastActiveTs.delete(id);
            await chrome.tabs.remove(id).catch(() => {});
            broadcastSidePanelState();
          }
          break;
        case "close_agent_tabs": {
          const ids = [...agentTabs];
          for (const id of ids) {
            agentClosingTabs.add(id);
            agentTabs.delete(id);
            groupedTabIds.delete(id);
            tabLastActiveTs.delete(id);
          }
          if (ids.length) await chrome.tabs.remove(ids).catch(() => {});
          broadcastSidePanelState();
          break;
        }
        case "toggle_pause":
          paused = !paused;
          await chrome.storage.local.set({ paused });
          if (paused) disconnectBridge();
          else { updateBadge(); connectBridge(); }
          broadcastSidePanelState();
          break;
        case "toggle_hud":
          showAmbientPill = Boolean(msg.showAmbientPill);
          await chrome.storage.local.set({ showAmbientPill });
          for (const tid of agentTabs) sendHudToTab(tid, { showAmbientPill, visible: showAmbientPill });
          broadcastSidePanelState();
          break;
        case "set_autoclose":
          autoCloseMinutes = Math.max(0, Number(msg.autoCloseMinutes) || 0);
          await chrome.storage.local.set({ autoCloseMinutes });
          await sweepIdleAgentTabs();
          broadcastSidePanelState();
          break;
        case "clear_timeline":
          timeline.length = 0;
          broadcastSidePanelState();
          break;
      }
    });

    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      sidePanelPorts.delete(port);
    });
  }
});

// ---- Native Messaging Bridge ----

async function ensureOffscreen() {
  try {
    if (chrome.offscreen.hasDocument && (await chrome.offscreen.hasDocument())) return;
    await chrome.offscreen.createDocument({
      url: "offscreen.html",
      reasons: ["BLOBS"],
      justification: "On-demand screenshot canvas cropping and compression"
    });
  } catch (err) {
    if (!String(err?.message || err).includes("Only a single offscreen")) {
      // ignore race
    }
  }
}

function scheduleReconnect(delay = 2500) {
  if (paused || reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectBridge();
  }, delay);
}

function connectBridge() {
  if (paused || nativePort) return;
  try {
    const port = chrome.runtime.connectNative(NATIVE_HOST);
    nativePort = port;
    updateBadge();
    broadcastSidePanelState();

    port.postMessage({
      type: "hello",
      extensionVersion: chrome.runtime.getManifest().version,
      userAgent: navigator.userAgent
    });

    port.onMessage.addListener(async (msg) => {
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "ping") {
        try { port.postMessage({ type: "pong", ts: Date.now() }); } catch {}
        return;
      }
      if (msg.id !== undefined && msg.cmd) {
        const t0 = performance.now();
        try {
          if (paused) throw new Error("ChromeUse is paused by user (resume via the ChromeUse Side Panel).");
          const result = await handleCommand(msg.cmd, msg.params || {});
          const elapsed = Math.round(performance.now() - t0);
          pushTimeline("agent", summarizeAgentCall(msg.cmd, msg.params), {
            tabId: result?.tabId ?? lastAgentTabId,
            durationMs: elapsed
          });
          if (nativePort === port) port.postMessage({ id: msg.id, ok: true, result });
        } catch (err) {
          if (err instanceof ClosedTabNoticeSignal) {
            if (nativePort === port) {
              port.postMessage({ id: msg.id, ok: true, result: { tabClosed: true, text: err.noticeText } });
            }
            return;
          }
          if (nativePort === port) port.postMessage({ id: msg.id, ok: false, error: String(err?.message || err) });
        }
      }
    });

    port.onDisconnect.addListener(() => {
      void chrome.runtime.lastError;
      if (nativePort === port) nativePort = null;
      updateBadge();
      broadcastSidePanelState();
      if (!paused) scheduleReconnect(2500);
    });
  } catch {
    nativePort = null;
    updateBadge();
    scheduleReconnect(3000);
  }
}

function disconnectBridge() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (nativePort) {
    try { nativePort.disconnect(); } catch {}
    nativePort = null;
  }
  updateBadge();
}

chrome.action.onClicked.addListener(async (tab) => {
  if (tab?.windowId && chrome.sidePanel?.open) {
    chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
  }
});

chrome.alarms.create("cext_heartbeat", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name === "cext_heartbeat") {
    if (!paused && !nativePort) connectBridge();
    await sweepIdleAgentTabs();
  }
});

function summarizeAgentCall(cmd, params = {}) {
  switch (cmd) {
    case "navigate": return `Navigate to ${String(params.url || "").slice(0, 48)}`;
    case "read_page": return `Read page (${params.mode || "interactive"})`;
    case "find": return `Find “${String(params.query || "").slice(0, 32)}”`;
    case "act": {
      if (Array.isArray(params.steps) && params.steps.length > 0) {
        return `Batch ${params.steps.length} actions (${params.steps.map((s) => s.action).join(", ")})`;
      }
      const target = params.ref ? `ref_${String(params.ref).replace(/^ref_/, "")}` : (params.text || params.selector || "");
      return `${params.action || "act"} ${target}`.trim();
    }
    case "form_input": return `Fill ${params.fields?.length || 0} form field(s)`;
    case "computer": return `Computer: ${params.action || "screenshot"}`;
    case "tabs": return `Tabs: ${params.action || "list"}`;
    default: return cmd;
  }
}

// ---- Human Activity Recording ----

function getOrInitTabActivity(tabId, url = "", title = "") {
  let st = userActivityByTab.get(tabId);
  if (!st) {
    st = {
      unreadEvents: [],
      allRecentLines: [],
      lastReadTs: 0,
      lastMutatingUserTs: 0,
      lastUrl: url,
      lastTitle: title
    };
    userActivityByTab.set(tabId, st);
  }
  if (url) st.lastUrl = url;
  if (title) st.lastTitle = title;
  return st;
}

function formatUserEventLine(msg) {
  switch (msg.kind) {
    case "input":
      return `User filled ${msg.role || "field"} "${msg.label || "input"}" ${msg.detail || ""}`.trim();
    case "submit_click":
      return `User clicked submit control ${msg.role || "button"} "${msg.label || "Submit"}"`;
    case "click":
      return `User clicked ${msg.role || "element"} "${msg.label || ""}"${msg.detail ? ` (${msg.detail})` : ""}`;
    case "submit":
      return `User submitted form "${msg.label || "form"}"`;
    case "dom_update":
      return `Page/component updated after user action (${msg.detail || "DOM changed"})`;
    default:
      return `User interacted with page (${msg.kind})`;
  }
}

function recordHumanActivity(tabId, msg, senderTab) {
  if (!tabId) return;
  touchAgentTab(tabId);
  const st = getOrInitTabActivity(tabId, msg.url || senderTab?.url, msg.title || senderTab?.title);
  const line = formatUserEventLine(msg);
  const ts = msg.ts || Date.now();

  const prev = st.unreadEvents[st.unreadEvents.length - 1];
  if (msg.kind === "input" && prev && prev.kind === "input" && prev.selector === msg.selector && ts - prev.ts < 5000) {
    prev.line = line;
    prev.ts = ts;
    st.allRecentLines[st.allRecentLines.length - 1] = line;
  } else {
    st.unreadEvents.push({ kind: msg.kind, selector: msg.selector || "", line, ts });
    if (st.unreadEvents.length > 40) st.unreadEvents.shift();
    st.allRecentLines.push(line);
    if (st.allRecentLines.length > 25) st.allRecentLines.shift();
    pushTimeline("human", line, { tabId });
  }
  st.lastMutatingUserTs = ts;
}

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || typeof msg !== "object") return false;
  const tabId = sender?.tab?.id;
  if (msg.type === "cext_user_activity") {
    recordHumanActivity(tabId, msg, sender?.tab);
  } else if (msg.type === "cext_takeover_engage") {
    engageTakeover(tabId || null, "HUD");
  } else if (msg.type === "cext_takeover_resume") {
    resumeTakeover({ message: msg.message || "", tabId: tabId || null });
  } else if (msg.type === "cext_takeover_stop") {
    stopAgentFromTakeover(tabId || null);
  } else if (msg.type === "cext_hide_ambient_pill") {
    showAmbientPill = false;
    chrome.storage.local.set({ showAmbientPill: false }).catch(() => {});
    broadcastSidePanelState();
  } else if (msg.type === "cext_open_sidepanel" && sender?.tab?.windowId && chrome.sidePanel?.open) {
    chrome.sidePanel.open({ windowId: sender.tab.windowId }).catch(() => {});
  }
  return false;
});

function buildClosedTabNotice(entry) {
  entry.reported = true;
  const ageSec = Math.max(0, Math.round((Date.now() - entry.closedAt) / 1000));
  if (entry.hadUserAction) {
    return [
      `[USER_COMPLETED_AND_TAB_CLOSED] Tab ${entry.tabId} ("${entry.title || "untitled"}", ${entry.url || ""}) closed ${ageSec}s ago AFTER manual user interaction:`,
      ...entry.events.map((l) => `  - ${l}`),
      `  - Tab ${entry.tabId} then closed cleanly.`,
      `IMPORTANT FOR AGENT: This tab did NOT crash. The user manually filled/submitted or completed the flow and the page closed. Do NOT re-open this URL or re-submit the form unless the user explicitly asks.`
    ].join("\n");
  }
  return [
    `[TAB_CLOSED_BY_USER] Tab ${entry.tabId} ("${entry.title || "untitled"}", ${entry.url || ""}) was closed ${ageSec}s ago.`,
    `IMPORTANT FOR AGENT: The user closed the AI Agent tab/group. Stop acting on that closed tab and do NOT re-open it unless explicitly requested.`
  ].join("\n");
}

function drainUnreadNoticesForTab(targetTabId) {
  const blocks = [];

  for (const entry of closedAgentTabs.values()) {
    if (!entry.reported) {
      blocks.push(buildClosedTabNotice(entry));
    }
  }

  if (targetTabId !== undefined && targetTabId !== null) {
    const st = userActivityByTab.get(targetTabId);
    if (st && st.unreadEvents.length > 0) {
      const lines = st.unreadEvents.splice(0).map((e) => `  - ${e.line}`);
      st.lastReadTs = Date.now();
      blocks.push(
        [
          `[USER_ACTIVITY_NOTICE on tab ${targetTabId}] The user manually interacted with this page:`,
          ...lines,
          `Review the latest page state before repeating any form fill or button click.`
        ].join("\n")
      );
    }
  }

  return blocks.length ? blocks.join("\n\n") : "";
}

function markTabReadByAgent(tabId) {
  const st = getOrInitTabActivity(tabId);
  st.lastReadTs = Date.now();
  touchAgentTab(tabId);
}

// ---- Strict "AI Agent" Tab Grouping (Never Leaks Onto User Ctrl+T or Personal Tabs!) ----

async function createAgentTab({ url = "about:blank", active = false } = {}) {
  creatingAgentTabDepth++;
  try {
    const created = await chrome.tabs.create({ url, active });
    await addCreatedTabToAgentGroup(created);
    return created;
  } finally {
    creatingAgentTabDepth = Math.max(0, creatingAgentTabDepth - 1);
  }
}

async function addCreatedTabToAgentGroup(tabOrId) {
  const tabId = typeof tabOrId === "number" ? tabOrId : tabOrId?.id;
  if (!tabId) return null;

  lastAgentTabId = tabId;
  lastUserClosedAllAgentTabsTs = 0;
  agentTabs.add(tabId);
  tabLastActiveTs.set(tabId, Date.now());
  scheduleSaveAgentSession();

  if (groupedTabIds.has(tabId)) {
    return typeof tabOrId === "object" ? tabOrId : null;
  }

  let tab = typeof tabOrId === "object" && tabOrId.windowId !== undefined ? tabOrId : null;
  if (!tab) {
    try { tab = await chrome.tabs.get(tabId); } catch { return null; }
  }
  getOrInitTabActivity(tab.id, tab.url, tab.title);

  if (tab.pinned) {
    groupedTabIds.add(tab.id);
    broadcastSidePanelState();
    return tab;
  }

  try {
    const win = await chrome.windows.get(tab.windowId);
    if (win && win.type && win.type !== "normal") {
      groupedTabIds.add(tab.id);
      broadcastSidePanelState();
      return tab;
    }

    if (chrome.tabGroups?.query) {
      const existingGroups = await chrome.tabGroups.query({ windowId: tab.windowId, title: AGENT_GROUP_TITLE });
      if (existingGroups.length > 0) {
        const targetGid = existingGroups[0].id;
        if (tab.groupId !== targetGid) {
          await chrome.tabs.group({ tabIds: [tab.id], groupId: targetGid });
        }
        groupedTabIds.add(tab.id);
        broadcastSidePanelState();
        return tab;
      }
    }

    const newGroupId = await chrome.tabs.group({ createProperties: { windowId: tab.windowId }, tabIds: [tab.id] });
    if (chrome.tabGroups?.update) {
      await chrome.tabGroups.update(newGroupId, {
        title: AGENT_GROUP_TITLE,
        color: AGENT_GROUP_COLOR
      });
    }
    groupedTabIds.add(tab.id);
  } catch {}

  broadcastSidePanelState();
  return tab;
}

async function isAgentGroupId(groupId, windowId) {
  if (!groupId || groupId === -1 || !chrome.tabGroups?.query) return false;
  try {
    const groups = await chrome.tabGroups.query({ windowId, title: AGENT_GROUP_TITLE });
    return groups.some((g) => g.id === groupId);
  } catch {
    return false;
  }
}

// CRITICAL FIX: Never suck user Ctrl+T / '+' tabs into "AI Agent", and actively ungroup them if Chrome inherited the groupId!
chrome.tabs.onCreated.addListener(async (tab) => {
  if (!tab || !tab.id) return;
  if (creatingAgentTabDepth > 0 || agentTabs.has(tab.id)) return;

  const rawUrl = tab.pendingUrl || tab.url || "";
  const isUserNewTab = isBlankNewTabUrl(rawUrl);

  // Only treat as an agent-spawned OAuth/target=_blank popup if it's NOT a blank Ctrl+T newtab
  // AND an agent command clicked on openerTabId within the last 2.5 seconds!
  const recentOpenerAct = tab.openerTabId ? (lastAgentActionOnTab.get(tab.openerTabId) || 0) : 0;
  const isAgentPopupClick =
    !isUserNewTab &&
    tab.openerTabId &&
    agentTabs.has(tab.openerTabId) &&
    Date.now() - recentOpenerAct < 2500;

  if (isAgentPopupClick) {
    await addCreatedTabToAgentGroup(tab).catch(() => {});
    return;
  }

  // Otherwise this tab was opened by the HUMAN USER (e.g. Ctrl+T, '+', or user link click)!
  // If Chrome auto-inherited the "AI Agent" groupId because an agent tab was active, immediately ungroup it!
  if (tab.groupId !== undefined && tab.groupId !== -1 && chrome.tabs.ungroup) {
    if (await isAgentGroupId(tab.groupId, tab.windowId)) {
      await chrome.tabs.ungroup(tab.id).catch(() => {});
    }
  }
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  // If the user manually drags a tab out of the "AI Agent" group, respect it permanently!
  if (changeInfo.groupId === -1 && agentTabs.has(tabId)) {
    agentTabs.delete(tabId);
    groupedTabIds.delete(tabId);
    tabLastActiveTs.delete(tabId);
    if (lastAgentTabId === tabId) {
      const rem = [...agentTabs];
      lastAgentTabId = rem.length ? rem[rem.length - 1] : null;
    }
    scheduleSaveAgentSession();
    broadcastSidePanelState();
    return;
  }

  if (!agentTabs.has(tabId)) return;
  const st = getOrInitTabActivity(tabId, tab?.url, tab?.title);
  if (changeInfo.url) {
    st.lastUrl = changeInfo.url;
    consoleHookedUrl.delete(tabId);
  }
  if (changeInfo.title) st.lastTitle = changeInfo.title;
  if (changeInfo.status === "complete" && tab?.url && !isRestrictedUrl(tab.url)) {
    ensureDomPortReady(tabId, 0).catch(() => {});
    broadcastSidePanelState();
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  netLogs.delete(tabId);
  groupedTabIds.delete(tabId);
  tabLastActiveTs.delete(tabId);
  lastAgentActionOnTab.delete(tabId);
  consoleHookedUrl.delete(tabId);

  if (takeover.active && takeover.tabId === tabId) {
    takeover.active = false;
    takeover.tabId = null;
    updateBadge();
  }

  const wasAgentTab = agentTabs.has(tabId);
  const wasAgentInitiatedClose = agentClosingTabs.has(tabId);
  const st = userActivityByTab.get(tabId);
  agentTabs.delete(tabId);
  userActivityByTab.delete(tabId);

  if (wasAgentTab && !wasAgentInitiatedClose) {
    const recentEvents = st ? st.allRecentLines.slice(-10) : [];
    closedAgentTabs.set(tabId, {
      tabId,
      closedAt: Date.now(),
      url: st?.lastUrl || "",
      title: st?.lastTitle || "",
      events: recentEvents,
      hadUserAction: recentEvents.length > 0,
      reported: false
    });
    if (closedAgentTabs.size > 30) {
      const oldest = closedAgentTabs.keys().next().value;
      closedAgentTabs.delete(oldest);
    }
    if (agentTabs.size === 0) {
      lastUserClosedAllAgentTabsTs = Date.now();
    }
  }
  agentClosingTabs.delete(tabId);

  if (lastAgentTabId === tabId) {
    const remaining = [...agentTabs];
    lastAgentTabId = remaining.length > 0 ? remaining[remaining.length - 1] : null;
  }
  scheduleSaveAgentSession();
  broadcastSidePanelState();
});

// Passive network tracking
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    if (details.tabId < 0 || details.url.startsWith("chrome-extension://")) return;
    const entry = {
      id: details.requestId,
      method: details.method,
      url: details.url,
      type: details.type,
      status: "pending",
      durationMs: null,
      error: null,
      ts: Math.round(details.timeStamp),
      _start: details.timeStamp
    };
    pendingReq.set(details.requestId, entry);
    let list = netLogs.get(details.tabId);
    if (!list) {
      list = [];
      netLogs.set(details.tabId, list);
    }
    list.push(entry);
    if (list.length > MAX_RING) list.shift();
  },
  { urls: ["<all_urls>"] }
);

chrome.webRequest.onCompleted.addListener(
  (details) => {
    const entry = pendingReq.get(details.requestId);
    if (!entry) return;
    pendingReq.delete(details.requestId);
    entry.status = details.statusCode;
    entry.durationMs = Math.max(0, Math.round(details.timeStamp - entry._start));
    delete entry._start;
  },
  { urls: ["<all_urls>"] }
);

chrome.webRequest.onErrorOccurred.addListener(
  (details) => {
    const entry = pendingReq.get(details.requestId);
    if (!entry) return;
    pendingReq.delete(details.requestId);
    entry.status = "ERR";
    entry.error = details.error || "Network error";
    entry.durationMs = Math.max(0, Math.round(details.timeStamp - entry._start));
    delete entry._start;
  },
  { urls: ["<all_urls>"] }
);

// ---- Fast Tab Resolution & Persistent Port RPC ----

function isRestrictedUrl(url = "") {
  return (
    !url ||
    url.startsWith("chrome://") ||
    url.startsWith("chrome-extension://") ||
    url.startsWith("edge://") ||
    url.startsWith("devtools://") ||
    url.startsWith("view-source:") ||
    url.startsWith("https://chromewebstore.google.com") ||
    url.startsWith("https://chrome.google.com/webstore")
  );
}

function isBlankNewTabUrl(url = "") {
  return !url || url === "about:blank" || url.startsWith("chrome://newtab") || url.startsWith("edge://newtab");
}

async function resolveTab(tabId, { allowCreate = false, preferNewAgentTab = false } = {}) {
  if (tabId !== undefined && tabId !== null) {
    const numericId = Number(tabId);
    try {
      const t = await chrome.tabs.get(numericId);
      if (t) {
        touchAgentTab(t.id);
        return t;
      }
    } catch {
      const closed = closedAgentTabs.get(numericId);
      if (closed) throw new ClosedTabNoticeSignal(buildClosedTabNotice(closed), numericId);
      throw new Error(`Tab ${numericId} is no longer open. Call 'tabs' to inspect open tabs.`);
    }
  }

  if (lastAgentTabId !== null) {
    try {
      const agentTab = await chrome.tabs.get(lastAgentTabId);
      if (agentTab) {
        touchAgentTab(agentTab.id);
        return agentTab;
      }
    } catch {
      const closed = closedAgentTabs.get(lastAgentTabId);
      lastAgentTabId = null;
      if (closed && !closed.reported) {
        throw new ClosedTabNoticeSignal(buildClosedTabNotice(closed), closed.tabId);
      }
    }
  }

  for (const closed of closedAgentTabs.values()) {
    if (!closed.reported && Date.now() - closed.closedAt < 120000) {
      throw new ClosedTabNoticeSignal(buildClosedTabNotice(closed), closed.tabId);
    }
  }

  // If the user just manually closed all AI Agent tabs within the last 15s, do NOT silently kidnap their personal tab!
  if (!preferNewAgentTab && lastUserClosedAllAgentTabsTs > 0 && Date.now() - lastUserClosedAllAgentTabsTs < 15000) {
    throw new ClosedTabNoticeSignal(
      "[TAB_CLOSED_BY_USER] All AI Agent tabs were closed by the user. Stop acting on closed tabs unless explicitly asked to open a new URL via 'navigate'.",
      0
    );
  }

  if (preferNewAgentTab) {
    // Open in background (active: false) inside AI Agent group when other tabs exist so user focus isn't hijacked!
    const existingAll = await chrome.tabs.query({});
    return await createAgentTab({ url: "about:blank", active: existingAll.length === 0 });
  }

  const focused = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  const normal = focused.find((t) => !t.url?.startsWith("devtools://"));
  if (normal) return normal;

  const anyActive = await chrome.tabs.query({ active: true });
  if (anyActive.length > 0) return anyActive[0];

  const all = await chrome.tabs.query({});
  if (all.length > 0) return all[0];

  if (allowCreate) {
    return await createAgentTab({ url: "about:blank", active: true });
  }
  throw new Error("No open Chrome tabs found. Use navigate or tabs action:'new'.");
}

function parseFrameFromRef(ref) {
  if (!ref) return 0;
  const s = String(ref).trim().replace(/^ref_/, "");
  const m = /^f(\d+)_/.exec(s);
  return m ? Number(m[1]) : 0;
}

async function wakeTabIfDiscarded(tabOrId) {
  let tab = typeof tabOrId === "object" && tabOrId ? tabOrId : null;
  const tabId = typeof tabOrId === "number" ? tabOrId : tab?.id;
  if (!tabId) return tab;
  if (!tab) {
    try { tab = await chrome.tabs.get(tabId); } catch { return null; }
  }
  if (tab && (tab.discarded || tab.status === "unloaded") && !isRestrictedUrl(tab.url)) {
    // mytail: Chrome Memory Saver unloaded tabs reject executeScript with a misleading host-permission error until reloaded.
    consoleHookedUrl.delete(tab.id);
    domPorts.delete(`${tab.id}:0`);
    const loadWait = chrome.tabs.onUpdated?.addListener
      ? new Promise((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            chrome.tabs.onUpdated.removeListener(onUpd);
            resolve();
          };
          const onUpd = (id, info) => {
            if (id === tab.id && info.status === "complete") finish();
          };
          const timer = setTimeout(finish, 12000);
          chrome.tabs.onUpdated.addListener(onUpd);
        })
      : Promise.resolve();
    await chrome.tabs.reload(tab.id);
    const immediate = await chrome.tabs.get(tab.id).catch(() => null);
    if (!immediate || immediate.discarded || immediate.status !== "complete") {
      await loadWait;
    }
    try { tab = await chrome.tabs.get(tab.id); } catch {}
  }
  return tab;
}

async function ensureDomPortReady(tabId, frameId = 0) {
  const key = `${tabId}:${frameId}`;
  const existing = domPorts.get(key);
  if (existing) return existing;

  const wokenTab = await wakeTabIfDiscarded(tabId);
  if (frameId === 0 && wokenTab?.url) ensureConsoleHookOnce(tabId, wokenTab.url);

  const waitPromise = new Promise((resolve) => {
    let list = portWaiters.get(key);
    if (!list) {
      list = [];
      portWaiters.set(key, list);
    }
    const timer = setTimeout(() => {
      const idx = list.indexOf(onReady);
      if (idx >= 0) list.splice(idx, 1);
      resolve(domPorts.get(key) || null);
    }, 110);
    const onReady = (entry) => {
      clearTimeout(timer);
      resolve(entry);
    };
    list.push(onReady);
  });

  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      world: "ISOLATED",
      files: ["dom-agent.js"]
    });
  } catch (err) {
    // Secondary guard: if Chrome threw host-permission error on a freshly-discarded/frozen http(s) tab, reload once & retry!
    const msg = String(err?.message || err);
    if (frameId === 0 && msg.includes("must request permission")) {
      const t = await chrome.tabs.get(tabId).catch(() => null);
      if (t && /^https?:\/\//i.test(t.url || "")) {
        await chrome.tabs.reload(tabId);
        await waitForTabLoad(tabId, "load", 12000);
        await chrome.scripting.executeScript({
          target: { tabId, frameIds: [0] },
          world: "ISOLATED",
          files: ["dom-agent.js"]
        });
        return await waitPromise;
      }
    }
    throw err;
  }

  return await waitPromise;
}

async function runDomAgent(tabId, method, params = {}, frameId = 0, knownTab = null) {
  touchAgentTab(tabId);
  if (method === "act" || method === "form_input" || method === "drag") {
    lastAgentActionOnTab.set(tabId, Date.now());
  }

  const key = `${tabId}:${frameId}`;
  let portEntry = domPorts.get(key);

  if (!portEntry) {
    let tab = knownTab;
    if (!tab) {
      try {
        tab = await chrome.tabs.get(tabId);
      } catch {
        const closed = closedAgentTabs.get(tabId);
        if (closed) throw new ClosedTabNoticeSignal(buildClosedTabNotice(closed), tabId);
        throw new Error(`Tab ${tabId} closed during '${method}'.`);
      }
    }
    if (isRestrictedUrl(tab.url)) {
      throw new Error(
        `Tab ${tabId} is on restricted browser URL "${tab.url}". Use 'navigate' to load an http(s) page or switch tabs via 'tabs'.`
      );
    }
    try {
      portEntry = await ensureDomPortReady(tabId, frameId);
    } catch (err) {
      const closed = closedAgentTabs.get(tabId);
      if (closed) throw new ClosedTabNoticeSignal(buildClosedTabNotice(closed), tabId);
      throw err;
    }
  }

  if (portEntry) {
    const rpcId = nextDomRpcId++;
    const timeoutMs = Math.max(15000, (Number(params?.timeoutMs) || 10000) + 5000);
    try {
      return await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          portEntry.pending.delete(rpcId);
          reject(new Error(`DOM command '${method}' timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        portEntry.pending.set(rpcId, { resolve, reject, timer });
        portEntry.port.postMessage({ rpcId, method, params });
      });
    } catch (err) {
      const closed = closedAgentTabs.get(tabId);
      if (closed) throw new ClosedTabNoticeSignal(buildClosedTabNotice(closed), tabId);
      throw err;
    }
  }

  const injected = await chrome.scripting.executeScript({
    target: { tabId, frameIds: [frameId] },
    world: "ISOLATED",
    func: async (m, p) => {
      try {
        return { ok: true, value: await globalThis.__cext.dispatch(m, p) };
      } catch (e) {
        return { ok: false, error: String(e?.message || e) };
      }
    },
    args: [method, params]
  });
  const res = injected?.[0]?.result;
  if (!res) throw new Error(`Script execution returned no result on tab ${tabId}`);
  if (!res.ok) throw new Error(res.error);
  return res.value;
}

function ensureConsoleHookOnce(tabId, url = "") {
  if (!url || isRestrictedUrl(url) || consoleHookedUrl.get(tabId) === url) return;
  consoleHookedUrl.set(tabId, url);
  chrome.scripting
    .executeScript({
      target: { tabId, frameIds: [0] },
      world: "MAIN",
      func: () => {
        if (window.__cextConsoleHooked) return;
        window.__cextConsoleHooked = true;
        const buf = (window.__cextConsoleBuf = []);
        const push = (level, args) => {
          const text = args
            .map((a) => {
              if (typeof a === "string") return a;
              if (a instanceof Error) return a.stack || a.message;
              try { return JSON.stringify(a); } catch { return String(a); }
            })
            .join(" ");
          buf.push({ level, text: text.slice(0, 2000), ts: Date.now() });
          if (buf.length > 200) buf.shift();
        };
        for (const lvl of ["log", "info", "warn", "error"]) {
          const orig = console[lvl]?.bind(console);
          if (!orig) continue;
          console[lvl] = (...args) => {
            try { push(lvl, args); } catch {}
            return orig(...args);
          };
        }
        window.addEventListener("error", (e) => push("pageerror", [e.error || e.message || "Error"]));
        window.addEventListener("unhandledrejection", (e) => push("unhandledrejection", [e.reason || "Unhandled rejection"]));
      }
    })
    .catch(() => {
      if (consoleHookedUrl.get(tabId) === url) consoleHookedUrl.delete(tabId);
    });
}

async function waitForTabLoad(tabId, waitUntil = "load", timeoutMs = 15000) {
  if (waitUntil === "none") return;
  let initial;
  try {
    initial = await chrome.tabs.get(tabId);
  } catch {
    const closed = closedAgentTabs.get(tabId);
    if (closed) throw new ClosedTabNoticeSignal(buildClosedTabNotice(closed), tabId);
    return;
  }
  if (initial.status === "complete") return;
  if (!chrome.tabs.onUpdated?.addListener) return;

  return new Promise((resolve, reject) => {
    let done = false;
    const cleanup = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdated);
      chrome.tabs.onRemoved.removeListener(onRemoved);
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === "complete") {
        cleanup();
        resolve();
      }
    };
    const onRemoved = (id) => {
      if (id === tabId) {
        cleanup();
        const closed = closedAgentTabs.get(tabId);
        if (closed) reject(new ClosedTabNoticeSignal(buildClosedTabNotice(closed), tabId));
        else resolve();
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, timeoutMs);
    chrome.tabs.onUpdated.addListener(onUpdated);
    chrome.tabs.onRemoved.addListener(onRemoved);
  });
}

function isMutatingActCall(params = {}) {
  const steps = Array.isArray(params.steps) && params.steps.length > 0 ? params.steps : [params];
  return steps.some((s) => s.action && s.action !== "wait" && s.action !== "scroll");
}

async function checkStaleHumanGuard(tab, force = false) {
  if (force) return null;
  const st = userActivityByTab.get(tab.id);
  if (!st || st.unreadEvents.length === 0 || st.lastMutatingUserTs <= st.lastReadTs) return null;

  const lines = st.unreadEvents.splice(0).map((e) => `  - ${e.line}`);
  st.lastReadTs = Date.now();

  let liveSnap = "";
  try {
    const snap = await runDomAgent(tab.id, "read_page", { mode: "interactive", maxChars: 14000 }, 0, tab);
    liveSnap = `\n\nCurrent live page snapshot ([tab ${tab.id}]):\n${snap.text}`;
  } catch {}

  return {
    tabId: tab.id,
    skippedDueToUserActivity: true,
    text: [
      `[USER_INTERACTION_DETECTED — PENDING ACTION SKIPPED]`,
      `The user manually interacted with [tab ${tab.id}] since your last page read:`,
      ...lines,
      `Your action was skipped to prevent overwriting user input, injecting into the wrong field, or double-submitting.`,
      `Inspect the updated page state below — if the user already finished/submitted this step, proceed without repeating it (pass force:true only if you still intentionally want to run the action).${liveSnap}`
    ].join("\n")
  };
}

function attachUnreadPrefix(tabId, resultObj) {
  const prefix = drainUnreadNoticesForTab(tabId);
  if (prefix && resultObj && typeof resultObj.text === "string") {
    resultObj.text = `${prefix}\n\n${resultObj.text}`;
  }
  return resultObj;
}

// ---- Command Router ----

async function handleCommand(cmd, params) {
  if (pendingSteeringPacket && Date.now() - pendingSteeringPacket.ts < 180000) {
    const pkt = pendingSteeringPacket;
    pendingSteeringPacket = null;
    return pkt;
  }

  if (takeover.active) {
    return await waitWhileTakeoverLocked(cmd);
  }

  switch (cmd) {
    case "tabs": {
      const res = await cmdTabs(params);
      return attachUnreadPrefix(null, res);
    }
    case "navigate": {
      const res = await cmdNavigate(params);
      return attachUnreadPrefix(res.tabId, res);
    }
    case "read_page": {
      const res = await cmdReadPage(params);
      return attachUnreadPrefix(res.tabId, res);
    }
    case "find": {
      const res = await cmdFind(params);
      return attachUnreadPrefix(res.tabId, res);
    }
    case "act": {
      const tab = await resolveTab(params.tabId);
      touchAgentTab(tab.id);
      if (showAmbientPill && agentTabs.has(tab.id)) {
        sendHudToTab(tab.id, {
          visible: true,
          stepLabel: summarizeAgentCall("act", params),
          stepCount: stepCounter + 1
        });
      }
      if (isMutatingActCall(params)) {
        const guarded = await checkStaleHumanGuard(tab, Boolean(params.force));
        if (guarded) return guarded;
      }
      const firstRef = params.ref ?? params.steps?.[0]?.ref;
      const frameId = parseFrameFromRef(firstRef);
      const res = await runDomAgent(tab.id, "act", params, frameId, tab);
      if (res?.abortedByTakeover || takeover.active) {
        return await waitWhileTakeoverLocked("act", res?.completedSteps || []);
      }
      if (params.returnSnapshot) markTabReadByAgent(tab.id);
      return attachUnreadPrefix(tab.id, { tabId: tab.id, ...res });
    }
    case "form_input": {
      const tab = await resolveTab(params.tabId);
      touchAgentTab(tab.id);
      if (showAmbientPill && agentTabs.has(tab.id)) {
        sendHudToTab(tab.id, {
          visible: true,
          stepLabel: `Filling ${params.fields?.length || 0} field(s)…`,
          stepCount: stepCounter + 1
        });
      }
      const guarded = await checkStaleHumanGuard(tab, Boolean(params.force));
      if (guarded) return guarded;
      const firstRef = params.fields?.[0]?.ref;
      const frameId = parseFrameFromRef(firstRef);
      const res = await runDomAgent(tab.id, "form_input", params, frameId, tab);
      if (res?.abortedByTakeover || takeover.active) {
        return await waitWhileTakeoverLocked("form_input", res?.completedSteps || []);
      }
      return attachUnreadPrefix(tab.id, { tabId: tab.id, ...res });
    }
    case "wait_for": {
      const tab = await resolveTab(params.tabId);
      touchAgentTab(tab.id);
      if (params.loadComplete) {
        await waitForTabLoad(tab.id, "load", params.timeoutMs || 15000);
        return attachUnreadPrefix(tab.id, { tabId: tab.id, text: `Tab ${tab.id} load complete (${tab.url})` });
      }
      const res = await runDomAgent(tab.id, "wait_for", params, 0, tab);
      if (takeover.active) return await waitWhileTakeoverLocked("wait_for");
      return attachUnreadPrefix(tab.id, { tabId: tab.id, ...res });
    }
    case "computer": {
      const res = await cmdComputer(params);
      return attachUnreadPrefix(res.tabId, res);
    }
    case "evaluate": {
      const res = await cmdEvaluate(params);
      return attachUnreadPrefix(res.tabId, res);
    }
    case "console_logs":
      return await cmdConsoleLogs(params);
    case "network_requests":
      return await cmdNetworkRequests(params);
    case "cookies":
      return await cmdCookies(params);
    case "upload_file":
    case "upload_chunk": {
      const tab = await resolveTab(params.tabId);
      touchAgentTab(tab.id);
      const guarded = await checkStaleHumanGuard(tab, Boolean(params.force));
      if (guarded) return guarded;
      const res = cmd === "upload_chunk"
        ? await runDomAgent(tab.id, "upload_chunk", params, parseFrameFromRef(params.ref), tab)
        : await cmdUploadFile({ ...params, tabId: tab.id }, tab);
      return attachUnreadPrefix(tab.id, { tabId: tab.id, ...res });
    }
    default:
      throw new Error(`Unknown command: ${cmd}`);
  }
}

async function cmdTabs({ action = "list", tabId, url = "about:blank", active = false, tabIds, groupTitle } = {}) {
  switch (action) {
    case "list": {
      const all = await chrome.tabs.query({});
      const focusedWin = await chrome.windows.getLastFocused().catch(() => null);
      const lines = all.map((t) => {
        const isCurrent = t.active && (!focusedWin || t.windowId === focusedWin.id);
        const agentTag = agentTabs.has(t.id) ? ` [${AGENT_GROUP_TITLE}]` : "";
        const sleepTag = t.discarded ? ", sleeping" : "";
        return `${isCurrent ? "* " : "  "}[tab ${t.id}]${agentTag} (win ${t.windowId}${t.pinned ? ", pinned" : ""}${t.audible ? ", audible" : ""}${sleepTag}) "${t.title || ""}" — ${t.url || ""}`;
      });
      const reminder = agentTabs.size > 0
        ? `\n\nReminder: ${agentTabs.size} [${AGENT_GROUP_TITLE}] tab(s) open (${[...agentTabs].join(", ")}). Close tabs you opened once done (tabs action:"close" or action:"close_agent_tabs").`
        : "";
      return {
        tabs: all.map((t) => ({ id: t.id, windowId: t.windowId, active: t.active, isAgentTab: agentTabs.has(t.id), title: t.title, url: t.url, status: t.status })),
        text: `Open tabs (${all.length}):\n${lines.join("\n")}${reminder}`
      };
    }
    case "new": {
      const created = await createAgentTab({ url, active });
      if (url && url !== "about:blank") await waitForTabLoad(created.id, "load", 12000);
      const updated = await chrome.tabs.get(created.id);
      markTabReadByAgent(updated.id);
      return {
        tabId: updated.id,
        text: `Opened [tab ${updated.id}] in "${AGENT_GROUP_TITLE}" group: "${updated.title || ""}" — ${updated.url}\n(Remember to close this tab via tabs action:"close" once your task is done.)`
      };
    }
    case "activate": {
      const t = await resolveTab(tabId);
      touchAgentTab(t.id);
      await chrome.tabs.update(t.id, { active: true });
      await chrome.windows.update(t.windowId, { focused: true }).catch(() => {});
      return { tabId: t.id, text: `Activated [tab ${t.id}]: "${t.title || ""}" — ${t.url}` };
    }
    case "close": {
      const ids = Array.isArray(tabIds) && tabIds.length ? tabIds.map(Number) : [(await resolveTab(tabId)).id];
      for (const id of ids) {
        agentClosingTabs.add(id);
        agentTabs.delete(id);
        groupedTabIds.delete(id);
        tabLastActiveTs.delete(id);
      }
      await chrome.tabs.remove(ids);
      return { text: `Closed tab(s): ${ids.join(", ")}` };
    }
    case "close_agent_tabs": {
      const ids = [...agentTabs];
      if (!ids.length) return { text: `No open "${AGENT_GROUP_TITLE}" tabs to close.` };
      for (const id of ids) {
        agentClosingTabs.add(id);
        agentTabs.delete(id);
        groupedTabIds.delete(id);
        tabLastActiveTs.delete(id);
      }
      await chrome.tabs.remove(ids);
      return { text: `Closed all ${ids.length} "${AGENT_GROUP_TITLE}" tab(s): ${ids.join(", ")}` };
    }
    case "reload": {
      const t = await resolveTab(tabId);
      touchAgentTab(t.id);
      await chrome.tabs.reload(t.id);
      await waitForTabLoad(t.id, "load", 15000);
      return { tabId: t.id, text: `Reloaded [tab ${t.id}] — ${t.url}` };
    }
    case "back": {
      const t = await resolveTab(tabId);
      touchAgentTab(t.id);
      await chrome.tabs.goBack(t.id);
      await waitForTabLoad(t.id, "load", 10000);
      const after = await chrome.tabs.get(t.id);
      return { tabId: after.id, text: `Navigated back in [tab ${t.id}] -> ${after.url}` };
    }
    case "forward": {
      const t = await resolveTab(tabId);
      touchAgentTab(t.id);
      await chrome.tabs.goForward(t.id);
      await waitForTabLoad(t.id, "load", 10000);
      const after = await chrome.tabs.get(t.id);
      return { tabId: after.id, text: `Navigated forward in [tab ${t.id}] -> ${after.url}` };
    }
    case "group": {
      const ids = Array.isArray(tabIds) && tabIds.length ? tabIds.map(Number) : [(await resolveTab(tabId)).id];
      const title = groupTitle || AGENT_GROUP_TITLE;
      const groupId = await chrome.tabs.group({ tabIds: ids });
      if (chrome.tabGroups?.update) {
        await chrome.tabGroups.update(groupId, { title, color: AGENT_GROUP_COLOR }).catch(() => {});
      }
      for (const id of ids) {
        agentTabs.add(id);
        groupedTabIds.add(id);
        tabLastActiveTs.set(id, Date.now());
      }
      scheduleSaveAgentSession();
      broadcastSidePanelState();
      return { text: `Grouped tabs [${ids.join(", ")}] under "${title}"` };
    }
    default:
      throw new Error(`Unsupported tabs action: ${action}`);
  }
}

async function cmdNavigate({ url, tabId, newTab = false, waitUntil = "load", timeoutMs = 15000, includeSnapshot = true } = {}) {
  if (!url) throw new Error("url is required");
  const normalizedUrl = /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(url) ? url : `https://${url}`;

  let tab;
  if (newTab) {
    const existingAll = await chrome.tabs.query({});
    tab = await createAgentTab({ url: normalizedUrl, active: existingAll.length === 0 });
  } else {
    tab = await resolveTab(tabId, { allowCreate: true, preferNewAgentTab: tabId === undefined || tabId === null });
    tab = await chrome.tabs.update(tab.id, { url: normalizedUrl });
    touchAgentTab(tab.id);
  }

  await waitForTabLoad(tab.id, waitUntil, timeoutMs);
  const finalTab = await chrome.tabs.get(tab.id);
  ensureConsoleHookOnce(finalTab.id, finalTab.url);

  let snap = "";
  if (includeSnapshot && !isRestrictedUrl(finalTab.url)) {
    try {
      const page = await cmdReadPage({ tabId: finalTab.id, mode: "interactive", maxChars: 16000 });
      snap = `\n\n${page.text}`;
    } catch {}
  } else {
    markTabReadByAgent(finalTab.id);
  }
  if (showAmbientPill && agentTabs.has(finalTab.id)) {
    sendHudToTab(finalTab.id, { visible: true, stepLabel: `Loaded ${finalTab.title || finalTab.url}`, stepCount: stepCounter + 1 });
  }
  return {
    tabId: finalTab.id,
    text: `Navigated [tab ${finalTab.id}]${agentTabs.has(finalTab.id) ? ` (group: "${AGENT_GROUP_TITLE}")` : ""} to ${finalTab.url}${snap}\n\n(Reminder: Close agent tabs via tabs action:"close" or action:"close_agent_tabs" once finished.)`
  };
}

async function cmdReadPage(params = {}) {
  const tab = await resolveTab(params.tabId);
  touchAgentTab(tab.id);
  const topRes = await runDomAgent(tab.id, "read_page", params, 0, tab);
  markTabReadByAgent(tab.id);
  let combined = `[tab ${tab.id}] ${topRes.text}`;

  if (topRes.crossOriginFrames?.length > 0 && !params.rootRef && !params.selector && params.mode !== "markdown") {
    try {
      const frames = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        world: "ISOLATED",
        func: () => (window === window.top ? null : location.href)
      });
      for (const f of frames || []) {
        if (!f.frameId || !f.result || f.result === "about:blank") continue;
        try {
          const sub = await runDomAgent(
            tab.id,
            "read_page",
            { ...params, maxChars: 4000, framePrefix: `f${f.frameId}_` },
            f.frameId
          );
          if (sub?.text) combined += `\n\n${sub.text}`;
        } catch {}
      }
    } catch {}
  }

  return { tabId: tab.id, text: combined };
}

async function cmdFind(params = {}) {
  const tab = await resolveTab(params.tabId);
  touchAgentTab(tab.id);
  const top = await runDomAgent(tab.id, "find", params, 0, tab);
  markTabReadByAgent(tab.id);
  return { tabId: tab.id, text: `[tab ${tab.id}] ${top.text}` };
}

async function cmdComputer(params = {}) {
  const { action = "screenshot" } = params;
  let tab = await resolveTab(params.tabId);
  touchAgentTab(tab.id);

  if (action === "screenshot") {
    await ensureOffscreen();
    tab = (await wakeTabIfDiscarded(tab)) || tab;

    // Ensure window is not minimized and tab group is not collapsed so Viz allocates a paintable compositor surface
    try {
      const win = await chrome.windows.get(tab.windowId);
      if (win?.state === "minimized") {
        await chrome.windows.update(tab.windowId, { state: "normal" });
      }
      if (tab.groupId && tab.groupId > 0 && chrome.tabGroups?.update) {
        await chrome.tabGroups.update(tab.groupId, { collapsed: false }).catch(() => {});
      }
    } catch {}

    let prevActiveTabId = null;
    if (!tab.active) {
      const curActive = await chrome.tabs.query({ active: true, windowId: tab.windowId });
      if (curActive[0]?.id && curActive[0].id !== tab.id) prevActiveTabId = curActive[0].id;
      await chrome.tabs.update(tab.id, { active: true });
      await new Promise((r) => setTimeout(r, 95));
    }

    let crop = params.region || null;
    let dpr = 1;
    let viewportWidth = tab.width || 1280;
    let viewportHeight = tab.height || 720;

    if (!isRestrictedUrl(tab.url)) {
      try {
        if (params.ref || params.selector) {
          const frameId = parseFrameFromRef(params.ref);
          const bbox = await runDomAgent(tab.id, "get_bbox", { ref: params.ref, selector: params.selector }, frameId, tab);
          crop = { x: bbox.x, y: bbox.y, width: bbox.width, height: bbox.height };
          dpr = bbox.dpr || 1;
          viewportWidth = bbox.viewportWidth || viewportWidth;
          viewportHeight = bbox.viewportHeight || viewportHeight;
        } else {
          const vp = await chrome.scripting.executeScript({
            target: { tabId: tab.id, frameIds: [0] },
            world: "ISOLATED",
            func: () => ({ dpr: window.devicePixelRatio || 1, w: window.innerWidth, h: window.innerHeight })
          });
          if (vp?.[0]?.result) {
            dpr = vp[0].result.dpr;
            viewportWidth = vp[0].result.w;
            viewportHeight = vp[0].result.h;
          }
        }
      } catch {}
    }

    const rawDataUrl = await chrome.tabs.captureVisibleTab(tab.windowId, { format: "png" });
    if (prevActiveTabId) {
      await chrome.tabs.update(prevActiveTabId, { active: true }).catch(() => {});
    }

    const format = params.format || "jpeg";
    const quality = typeof params.quality === "number" ? Math.max(0.1, Math.min(1, params.quality / 100)) : 0.82;
    const processed = await chrome.runtime.sendMessage({
      type: "cext_process_image",
      dataUrl: rawDataUrl,
      crop,
      maxWidth: params.maxWidth ?? 1280,
      format,
      quality,
      dpr
    });

    if (!processed?.ok) {
      throw new Error(processed?.error || "Image processing failed");
    }
    markTabReadByAgent(tab.id);

    return {
      tabId: tab.id,
      image: {
        base64: processed.base64,
        mimeType: processed.mimeType,
        width: processed.width,
        height: processed.height
      },
      viewport: { width: viewportWidth, height: viewportHeight },
      text: `Screenshot of [tab ${tab.id}] "${tab.title || ""}" (${processed.width}x${processed.height} image, CSS viewport ${viewportWidth}x${viewportHeight})`
    };
  }

  const guarded = await checkStaleHumanGuard(tab, Boolean(params.force));
  if (guarded) return guarded;

  if (action === "handle_dialog") {
    return { tabId: tab.id, text: "Native dialog notice: ChromeUse runs debugger-free (no debugging banner); ask user if a synchronous browser alert is open." };
  }

  if (action === "drag") {
    const startX = Number(params.startX ?? params.x ?? 0);
    const startY = Number(params.startY ?? params.y ?? 0);
    const endX = Number(params.endX ?? startX);
    const endY = Number(params.endY ?? startY);
    const dragRes = await runDomAgent(tab.id, "drag", { startX, startY, endX, endY }, 0, tab);
    return { tabId: tab.id, ...dragRes };
  }

  const mappedAction = action === "left_click" || action === "middle_click" ? "click" : action;
  const res = await runDomAgent(
    tab.id,
    "act",
    {
      action: mappedAction,
      x: params.x,
      y: params.y,
      direction: params.direction,
      amount: params.amount,
      key: params.key,
      value: params.text ?? params.value
    },
    0,
    tab
  );
  return { tabId: tab.id, ...res };
}

// Debugger-free JS evaluation (NEVER calls chrome.debugger.attach, so Chrome's debugging banner never appears!)
async function cmdEvaluate({ expression, args = [], tabId, world = "MAIN" } = {}) {
  if (!expression) throw new Error("expression is required");
  let tab = await resolveTab(tabId);
  tab = (await wakeTabIfDiscarded(tab)) || tab;
  touchAgentTab(tab.id);
  if (isRestrictedUrl(tab.url)) {
    throw new Error(`Cannot evaluate JS on restricted URL "${tab.url}"`);
  }

  const execWorld = String(world).toUpperCase() === "ISOLATED" ? "ISOLATED" : "MAIN";
  const injected = await chrome.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [0] },
    world: execWorld,
    func: async (code, passedArgs) => {
      try {
        const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
        let fn;
        try {
          fn = new AsyncFn("...args", `return (${code});`);
        } catch {
          fn = new AsyncFn("...args", code);
        }
        const val = await fn(...passedArgs);
        return { ok: true, value: val === undefined ? "undefined" : val };
      } catch (e) {
        if (e instanceof EvalError) {
          // Strict CSP fallback for common DOM reads without using unsafe-eval or chrome.debugger!
          const trimmed = code.trim().replace(/;$/, "");
          if (trimmed === "document.title") return { ok: true, value: document.title };
          if (trimmed === "location.href" || trimmed === "window.location.href") return { ok: true, value: location.href };
          if (trimmed === "document.body.innerText" || trimmed === "document.body.textContent") {
            return { ok: true, value: (document.body?.innerText || "").slice(0, 30000) };
          }
          return {
            ok: false,
            error: "Page Content-Security-Policy blocks raw eval() (and ChromeUse runs 100% debugger-free so no browser debugging banner appears). Use 'read_page', 'find', 'act', or 'form_input' instead."
          };
        }
        return { ok: false, error: String(e?.stack || e?.message || e) };
      }
    },
    args: [expression, Array.isArray(args) ? args : [args]]
  });

  const res = injected?.[0]?.result;
  if (res?.ok) {
    const formatted = typeof res.value === "string" ? res.value : JSON.stringify(res.value, null, 2);
    return { tabId: tab.id, value: res.value, text: formatted ?? "null" };
  }
  throw new Error(res?.error || "Evaluation failed");
}

async function cmdConsoleLogs({ tabId, level, search, clear = false, limit = 100 } = {}) {
  let tab = await resolveTab(tabId);
  tab = (await wakeTabIfDiscarded(tab)) || tab;
  if (isRestrictedUrl(tab.url)) return { text: `Restricted tab ${tab.id} (${tab.url}) — no console logs.` };
  ensureConsoleHookOnce(tab.id, tab.url);

  const injected = await chrome.scripting.executeScript({
    target: { tabId: tab.id, frameIds: [0] },
    world: "MAIN",
    func: (shouldClear) => {
      const logs = Array.isArray(window.__cextConsoleBuf) ? [...window.__cextConsoleBuf] : [];
      if (shouldClear && Array.isArray(window.__cextConsoleBuf)) window.__cextConsoleBuf.length = 0;
      return logs;
    },
    args: [Boolean(clear)]
  });

  let logs = injected?.[0]?.result || [];
  if (level) logs = logs.filter((l) => l.level === level);
  if (search) {
    const needle = String(search).toLowerCase();
    logs = logs.filter((l) => l.text.toLowerCase().includes(needle));
  }
  logs = logs.slice(-limit);
  if (!logs.length) return { text: `No captured console messages on [tab ${tab.id}].` };
  return {
    text: logs.map((l) => `[${new Date(l.ts).toISOString().slice(11, 23)}] [${l.level.toUpperCase()}] ${l.text}`).join("\n")
  };
}

async function cmdNetworkRequests({ tabId, urlFilter, method, status, resourceType, clear = false, limit = 80 } = {}) {
  const tab = await resolveTab(tabId);
  let entries = [...(netLogs.get(tab.id) || [])];
  if (clear) netLogs.set(tab.id, []);

  if (urlFilter) {
    const q = String(urlFilter).toLowerCase();
    entries = entries.filter((e) => e.url.toLowerCase().includes(q));
  }
  if (method) {
    const m = String(method).toUpperCase();
    entries = entries.filter((e) => e.method === m);
  }
  if (status !== undefined) {
    entries = entries.filter((e) => String(e.status) === String(status));
  }
  if (resourceType) {
    const rt = String(resourceType).toLowerCase();
    entries = entries.filter((e) => e.type.toLowerCase() === rt);
  }
  entries = entries.slice(-limit);
  if (!entries.length) return { text: `No matching network requests recorded for [tab ${tab.id}].` };

  const lines = entries.map(
    (e) => `${e.method.padEnd(6)} ${String(e.status).padEnd(4)} [${e.type}] ${e.durationMs !== null ? `${e.durationMs}ms` : "..."} ${e.url}${e.error ? ` (${e.error})` : ""}`
  );
  return { text: `Network requests for [tab ${tab.id}] (${entries.length}):\n${lines.join("\n")}` };
}

async function cmdCookies({ action = "list", url, domain, name, value, path = "/", secure, httpOnly, sameSite, expirationDate, tabId } = {}) {
  let targetUrl = url;
  if (!targetUrl && !domain) {
    const tab = await resolveTab(tabId);
    targetUrl = tab.url;
  }

  switch (action) {
    case "list": {
      const query = {};
      if (targetUrl && targetUrl.startsWith("http")) query.url = targetUrl;
      if (domain) query.domain = domain;
      if (name) query.name = name;
      const list = await chrome.cookies.getAll(query);
      if (!list.length) return { cookies: [], text: "No matching cookies found." };
      const summary = list.map(
        (c) => `${c.name}=${c.value.slice(0, 80)}${c.value.length > 80 ? "…" : ""} (domain=${c.domain}, path=${c.path}, httpOnly=${c.httpOnly}, secure=${c.secure})`
      );
      return { cookies: list, text: `Cookies (${list.length}):\n${summary.join("\n")}` };
    }
    case "get": {
      if (!name || !targetUrl) throw new Error("cookies 'get' requires name and url (or an active http tab)");
      const cookie = await chrome.cookies.get({ url: targetUrl, name });
      return { cookie, text: cookie ? JSON.stringify(cookie, null, 2) : `Cookie "${name}" not found for ${targetUrl}` };
    }
    case "set": {
      if (!name || !targetUrl) throw new Error("cookies 'set' requires name and url");
      const setDetails = { url: targetUrl, name, value: value ?? "", path };
      if (domain) setDetails.domain = domain;
      if (secure !== undefined) setDetails.secure = Boolean(secure);
      if (httpOnly !== undefined) setDetails.httpOnly = Boolean(httpOnly);
      if (sameSite) setDetails.sameSite = sameSite;
      if (expirationDate) setDetails.expirationDate = Number(expirationDate);
      const saved = await chrome.cookies.set(setDetails);
      return { cookie: saved, text: `Set cookie "${name}" on ${targetUrl}` };
    }
    case "delete": {
      if (!name || !targetUrl) throw new Error("cookies 'delete' requires name and url");
      await chrome.cookies.remove({ url: targetUrl, name });
      return { text: `Deleted cookie "${name}" from ${targetUrl}` };
    }
    default:
      throw new Error(`Unsupported cookies action: ${action}`);
  }
}

async function cmdUploadFile({ tabId, ref, selector, files = [] } = {}, knownTab = null) {
  const tab = knownTab || (await resolveTab(tabId));
  if (files.length > 0) {
    const frameId = parseFrameFromRef(ref);
    return await runDomAgent(tab.id, "set_files", { ref, selector, files }, frameId, tab);
  }
  throw new Error("No files provided to upload_file");
}

(async () => {
  await loadState();
  if (!paused) connectBridge();
})();
