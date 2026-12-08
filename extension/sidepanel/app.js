// ChromeUse Side Panel Multi-View Controller (Activity | Grouped tabs | Controls)

const routeButtons = Array.from(document.querySelectorAll(".route-tab"));
const panels = {
  activity: document.getElementById("panel-activity"),
  tabs: document.getElementById("panel-tabs"),
  controls: document.getElementById("panel-controls")
};

const bridgePill = document.getElementById("bridge-pill");
const bridgeStatusText = document.getElementById("bridge-status-text");
const tabsTabLabel = document.getElementById("tabs-tab-label");

const activityEmpty = document.getElementById("activity-empty");
const timelineList = document.getElementById("timeline-list");

const tabsEmpty = document.getElementById("tabs-empty");
const tabsContainer = document.getElementById("tabs-container");
const agentTabsList = document.getElementById("agent-tabs-list");

const dockBox = document.getElementById("dock-box");
const steerInput = document.getElementById("panel-steer-input");

const btnEmptyTakeover = document.getElementById("btn-empty-takeover");
const btnDockTakeover = document.getElementById("btn-dock-takeover");
const btnDockResume = document.getElementById("btn-dock-resume");
const btnDockStop = document.getElementById("btn-dock-stop");
const btnCloseAllTabs = document.getElementById("btn-close-all-tabs");
const selectAutoClose = document.getElementById("select-autoclose");
const btnToggleHud = document.getElementById("btn-toggle-hud");
const btnTogglePause = document.getElementById("btn-toggle-pause");
const btnClearTimeline = document.getElementById("btn-clear-timeline");

let port = null;
let currentState = {
  paused: false,
  showAmbientPill: false,
  autoCloseMinutes: 5,
  takeover: { active: false, tabId: null },
  agentTabs: [],
  timeline: []
};

function switchRoute(routeName) {
  for (const btn of routeButtons) {
    const selected = btn.dataset.route === routeName;
    btn.setAttribute("aria-selected", String(selected));
    btn.tabIndex = selected ? 0 : -1;
  }
  for (const [key, panel] of Object.entries(panels)) {
    panel.hidden = key !== routeName;
  }
}

routeButtons.forEach((btn, idx) => {
  btn.addEventListener("click", () => switchRoute(btn.dataset.route));
  btn.addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      e.preventDefault();
      const nextIdx = (idx + (e.key === "ArrowRight" ? 1 : routeButtons.length - 1)) % routeButtons.length;
      routeButtons[nextIdx].focus();
      switchRoute(routeButtons[nextIdx].dataset.route);
    }
  });
});

function formatTime(ts) {
  const d = new Date(ts);
  return d.toTimeString().slice(0, 8);
}

function renderState(st) {
  currentState = st;

  // Header status pill
  if (st.paused) {
    bridgePill.dataset.state = "paused";
    bridgeStatusText.textContent = "Paused";
  } else if (st.takeover?.active) {
    bridgePill.dataset.state = "locked";
    bridgeStatusText.textContent = st.takeover.heldCount > 0 ? "Tab locked (holding call)" : "Tab locked";
  } else {
    bridgePill.dataset.state = "ready";
    bridgeStatusText.textContent = st.connected ? "Ready" : "Standby";
  }

  // Dock takeover state
  const wasLocked = dockBox.dataset.locked === "true";
  const nowLocked = Boolean(st.takeover?.active);
  dockBox.dataset.locked = String(nowLocked);
  if (nowLocked && !wasLocked) {
    setTimeout(() => steerInput.focus(), 20);
  }

  // View 1: Timeline
  const items = Array.isArray(st.timeline) ? st.timeline : [];
  if (items.length === 0) {
    activityEmpty.hidden = false;
    timelineList.hidden = true;
    timelineList.textContent = "";
  } else {
    activityEmpty.hidden = true;
    timelineList.hidden = false;
    timelineList.textContent = "";
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      const li = document.createElement("li");
      li.className = "timeline-row";

      const tag = document.createElement("span");
      tag.className = "kind-tag";
      tag.dataset.kind = it.kind || "agent";
      tag.textContent = it.kind || "agent";

      const summary = document.createElement("span");
      summary.className = "row-summary";
      summary.textContent = it.summary;

      const meta = document.createElement("span");
      meta.className = "row-meta";
      meta.textContent = it.durationMs !== null && it.durationMs !== undefined
        ? `${it.durationMs}ms`
        : formatTime(it.ts);

      li.append(tag, summary, meta);
      timelineList.appendChild(li);
    }
  }

  // View 2: Grouped Tabs
  const aTabs = Array.isArray(st.agentTabs) ? st.agentTabs : [];
  tabsTabLabel.textContent = aTabs.length > 0 ? `Grouped tabs (${aTabs.length})` : "Grouped tabs";
  if (aTabs.length === 0) {
    tabsEmpty.hidden = false;
    tabsContainer.hidden = true;
    agentTabsList.textContent = "";
  } else {
    tabsEmpty.hidden = true;
    tabsContainer.hidden = false;
    agentTabsList.textContent = "";
    for (const t of aTabs) {
      const li = document.createElement("li");
      li.className = "tab-item";

      const info = document.createElement("div");
      info.className = "tab-info";
      const title = document.createElement("div");
      title.className = "tab-title";
      const idleLabel = typeof t.idleSec === "number" && t.idleSec >= 60 ? ` · idle ${Math.floor(t.idleSec / 60)}m` : "";
      title.textContent = `${t.locked ? "[Locked] " : ""}${t.title}${idleLabel}`;
      const url = document.createElement("div");
      url.className = "tab-url";
      url.textContent = t.url;
      info.append(title, url);

      const actions = document.createElement("div");
      actions.className = "tab-actions";

      const focusBtn = document.createElement("button");
      focusBtn.type = "button";
      focusBtn.className = "btn";
      focusBtn.textContent = "Focus";
      focusBtn.addEventListener("click", () => sendAction({ action: "focus_tab", tabId: t.id }));

      const lockBtn = document.createElement("button");
      lockBtn.type = "button";
      lockBtn.className = t.locked ? "btn btn-jade" : "btn btn-amber";
      lockBtn.textContent = t.locked ? "Resume" : "Lock";
      lockBtn.addEventListener("click", () =>
        sendAction({ action: t.locked ? "resume_takeover" : "engage_takeover", tabId: t.id })
      );

      const closeBtn = document.createElement("button");
      closeBtn.type = "button";
      closeBtn.className = "btn btn-coral";
      closeBtn.textContent = "Close";
      closeBtn.addEventListener("click", () => sendAction({ action: "close_tab", tabId: t.id }));

      actions.append(focusBtn, lockBtn, closeBtn);
      li.append(info, actions);
      agentTabsList.appendChild(li);
    }
  }

  // View 3: Controls
  if (typeof st.autoCloseMinutes === "number") {
    selectAutoClose.value = String(st.autoCloseMinutes);
  }
  btnToggleHud.textContent = st.showAmbientPill ? "On (auto-hides)" : "Off (clean page)";
  btnTogglePause.textContent = st.paused ? "Resume bridge" : "Pause bridge";
  btnTogglePause.className = st.paused ? "btn btn-jade" : "btn";
}

function sendAction(payload) {
  if (!port) return;
  try { port.postMessage(payload); } catch {}
}

function submitResume() {
  const message = steerInput.value.trim();
  steerInput.value = "";
  sendAction({ action: "resume_takeover", message });
}

btnEmptyTakeover.addEventListener("click", () => sendAction({ action: "engage_takeover" }));
btnDockTakeover.addEventListener("click", () => sendAction({ action: "engage_takeover" }));
btnDockResume.addEventListener("click", submitResume);
btnDockStop.addEventListener("click", () => sendAction({ action: "stop_agent" }));
btnCloseAllTabs.addEventListener("click", () => sendAction({ action: "close_agent_tabs" }));
selectAutoClose.addEventListener("change", () =>
  sendAction({ action: "set_autoclose", autoCloseMinutes: Number(selectAutoClose.value) })
);
btnToggleHud.addEventListener("click", () =>
  sendAction({ action: "toggle_hud", showAmbientPill: !currentState.showAmbientPill })
);
btnTogglePause.addEventListener("click", () => sendAction({ action: "toggle_pause" }));
btnClearTimeline.addEventListener("click", () => sendAction({ action: "clear_timeline" }));

steerInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    submitResume();
  }
});

function connectPanelPort() {
  port = chrome.runtime.connect({ name: "cext-sidepanel-port" });
  port.onMessage.addListener((msg) => {
    if (msg?.type === "cext_panel_state") renderState(msg);
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    port = null;
    setTimeout(connectPanelPort, 1000);
  });
}

connectPanelPort();
