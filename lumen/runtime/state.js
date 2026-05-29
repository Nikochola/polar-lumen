/* Lumen state sync - rundown, custom actions, operator buttons across tabs and LAN.
 * Channel: "lumen". HTTP relay: POST /lumen-state, GET /lumen-events (SSE).
 */
(function (global) {
  "use strict";
  const CHANNEL = "lumen";
  const STORAGE = "lumen_state";
  const HEARTBEAT_KEY = "lumen_heartbeat";
  const PROJECT_KEY = "lumen_project";

  const DEFAULT_STATE = {
    rundown: [],
    actions: [],
    operatorButtons: [],
    rosters: [],
    pageOrder: [],
    actionButtons: [], // legacy, migrated on load
    previewId: null,
    programIds: [],
    teamHome: "HOME",
    teamAway: "VISITORS",
    homeScore: 0,
    awayScore: 0,
    quarter: "Q1",
    clock: "00:00",
    clockSeconds: 0,
    clockRunning: false,
    clockDirection: "up",
    clockOwner: null,
    obsSceneMap: {
      adverts: "Before Match Adverts",
      black:   "Black Screen",
      intro:   "Intro Video",
      hosts:   "Hosts",
      lineups: "Lineups",
      anthem:  "National Anthem"
    },
    heartbeat: 0
  };

  const TAB_ID = Math.random().toString(36).slice(2, 10);
  const PROJECT_ID = currentProjectId();
  let state = loadState();
  let channel = null;
  let listeners = [];
  let clockTimer = null;
  let sse = null;
  let readyResolve = null;
  const ready = new Promise((resolve) => { readyResolve = resolve; });

  // In-flight keys: any key we've patched locally but whose server echo we haven't
  // seen yet. While a key is in flight we DON'T let an incoming remote/SSE state
  // overwrite our local value for that key — otherwise a clock-tick or unrelated
  // change from another tab can land between our setState and our own POST being
  // processed, and momentarily clobber whatever we just changed (e.g. programIds).
  const inFlight = new Map(); // key -> timestamp ms when it was last set locally
  const INFLIGHT_TTL_MS = 1500;
  function markInFlight(patch) {
    const now = Date.now();
    for (const k of Object.keys(patch)) inFlight.set(k, now);
  }
  // Per-key recent-touch ledger. Used by the initial attachServer() fetch so a
  // slow /lumen-project response can't overwrite a BroadcastChannel update that
  // arrived during the fetch.
  const touchedKeys = new Set();
  function markTouched(obj) { for (const k of Object.keys(obj || {})) touchedKeys.add(k); }
  function reconcileWithInFlight(serverState) {
    const now = Date.now();
    const merged = Object.assign({}, serverState);
    for (const [k, ts] of Array.from(inFlight.entries())) {
      if (now - ts > INFLIGHT_TTL_MS) { inFlight.delete(k); continue; }
      // Local value wins for any key we recently changed.
      if (k in state) merged[k] = state[k];
    }
    return merged;
  }

  try {
    channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = (e) => {
      if (!e || !e.data) return;
      if (e.data.project && e.data.project !== PROJECT_ID) return;
      if (e.data.tabId && e.data.tabId === TAB_ID) return;
      if (e.data.type === "state-patch" && e.data.patch) {
        const merged = Object.assign({}, state, e.data.patch);
        state = normalizeState(reconcileWithInFlight(merged));
        markTouched(e.data.patch);
        notify("remote");
        syncClock();
      } else if (e.data.type === "state") {
        // legacy full-state path (back-compat with older tabs)
        state = normalizeState(reconcileWithInFlight(e.data.payload));
        markTouched(e.data.payload || {});
        notify("remote");
        syncClock();
      }
      // Note: we deliberately don't respond to legacy {type:"request"} messages here.
      // New tabs load full state from /lumen-project on startup; replying via channel
      // would echo this tab's (possibly stale) view of state back into the server.
    };
  } catch (_) {}

  window.addEventListener("storage", (e) => {
    if (e.key !== storageKey() || !e.newValue) return;
    try {
      const parsed = JSON.parse(e.newValue);
      if (parsed && parsed.__tab !== TAB_ID) {
        state = normalizeState(reconcileWithInFlight(parsed.payload));
        notify("remote");
        syncClock();
      }
    } catch (_) {}
  });

  function attachServer() {
    if (location.protocol === "file:") {
      readyResolve(state);
      return;
    }
    fetch("/lumen-project?project=" + encodeURIComponent(PROJECT_ID), { cache: "no-cache" })
      .then((res) => res.ok ? res.json() : Promise.reject(new Error("Project load failed")))
      .then((project) => {
        const loaded = project && project.state ? project.state : {};
        // Only adopt the loaded value for keys we haven't already seen a
        // newer value for via BroadcastChannel/SSE during the fetch. Without
        // this, a slow GET can clobber updates received while it was in flight.
        const merged = Object.assign({}, loaded);
        for (const k of touchedKeys) if (k in state) merged[k] = state[k];
        state = normalizeState(merged);
        persist();
        notify("project");
        syncClock();
      })
      .catch(() => {})
      .finally(() => {
        readyResolve(state);
        attachEvents();
      });
  }

  function attachEvents() {
    try {
      sse = new EventSource("/lumen-events?project=" + encodeURIComponent(PROJECT_ID));
      sse.onmessage = (ev) => {
        try {
          const data = JSON.parse(ev.data);
          if (data && typeof data === "object") {
            state = normalizeState(reconcileWithInFlight(data));
            markTouched(data);
            notify("server");
            syncClock();
          }
        } catch (_) {}
      };
      sse.onerror = () => {};
    } catch (_) {}
  }

  function postToServer(patch) {
    if (location.protocol === "file:") return;
    if (!patch || typeof patch !== "object" || !Object.keys(patch).length) return;
    fetch("/lumen-project?project=" + encodeURIComponent(PROJECT_ID), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ patch: patch, tabId: TAB_ID })
    }).catch(() => {});
  }

  function currentProjectId() {
    const params = new URLSearchParams(location.search);
    const fromUrl = params.get("project");
    if (fromUrl) {
      try { localStorage.setItem(PROJECT_KEY, fromUrl); } catch (_) {}
      return fromUrl;
    }
    try { return localStorage.getItem(PROJECT_KEY) || "demo"; } catch (_) {}
    return "demo";
  }

  function loadState() {
    try {
      const raw = localStorage.getItem(storageKey());
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.payload) return normalizeState(parsed.payload);
      }
    } catch (_) {}
    return normalizeState({});
  }

  function normalizeState(payload) {
    const next = Object.assign({}, DEFAULT_STATE, payload || {});
    next.rundown = Array.isArray(next.rundown) ? next.rundown : [];
    next.actions = Array.isArray(next.actions) ? next.actions : [];
    next.operatorButtons = Array.isArray(next.operatorButtons) ? next.operatorButtons : [];
    next.rosters = Array.isArray(next.rosters) ? next.rosters : [];
    next.pageOrder = Array.isArray(next.pageOrder) ? next.pageOrder.filter((p) => typeof p === "string") : [];
    next.actionButtons = Array.isArray(next.actionButtons) ? next.actionButtons : [];
    if (next.actionButtons.length && !next.actions.length && !next.operatorButtons.length) {
      migrateLegacyActionButtons(next);
    }
    return next;
  }

  function migrateLegacyActionButtons(next) {
    const actions = [];
    const buttons = [];
    next.actionButtons.forEach((legacy, index) => {
      const actionId = "a_legacy_" + (legacy.id || index);
      actions.push({
        id: actionId,
        name: legacy.label || "Action",
        description: "",
        color: legacy.color || "default",
        icon: legacy.icon || "",
        defaultGroup: legacy.group || "Utility",
        steps: [legacyTriggerToStep(legacy.trigger)]
      });
      buttons.push({
        id: legacy.id || ("b_legacy_" + index),
        label: legacy.label || "Action",
        page: legacy.page || "Main",
        group: legacy.group || "Utility",
        color: legacy.color || "default",
        icon: legacy.icon || "",
        hotkey: legacy.hotkey || "",
        actionId,
        confirm: legacy.feedback && legacy.feedback.confirm ? legacy.feedback.confirm : "none",
        cooldownMs: legacy.feedback && legacy.feedback.cooldown_ms ? legacy.feedback.cooldown_ms : 0
      });
    });
    next.actions = actions;
    next.operatorButtons = buttons;
  }

  function legacyTriggerToStep(trigger) {
    if (!trigger) return { type: "cue.take", cueId: "" };
    if (trigger.type === "cue") return { type: "cue.take", cueId: trigger.target || "" };
    if (trigger.type === "action") return Object.assign({}, trigger.action || { type: "cue.take", cueId: "" });
    return { type: "cue.take", cueId: "" };
  }

  function persist() {
    try {
      localStorage.setItem(storageKey(), JSON.stringify({ __tab: TAB_ID, ts: Date.now(), payload: state }));
    } catch (_) {}
  }

  function broadcast(patch, persistFlag) {
    if (persistFlag !== false) persist();
    if (channel) { try { channel.postMessage({ type: "state-patch", project: PROJECT_ID, patch: patch, tabId: TAB_ID }); } catch (_) {} }
    postToServer(patch);
  }

  function notify(src) { listeners.forEach((fn) => { try { fn(state, src); } catch (e) { console.error(e); } }); }

  function storageKey() { return STORAGE + ":" + PROJECT_ID; }

  function setState(patch) {
    if (!patch || typeof patch !== "object") return;
    state = normalizeState(Object.assign({}, state, patch));
    markInFlight(patch);
    notify("local");
    broadcast(patch);
    if ("clockRunning" in patch || "clockDirection" in patch) syncClock();
  }
  function subscribe(fn) { listeners.push(fn); try { fn(state, "init"); } catch (_) {} return () => { listeners = listeners.filter((x) => x !== fn); }; }
  function getState() { return state; }

  function rundown() { return state.rundown || []; }
  function actions() { return state.actions || []; }
  function operatorButtons() { return state.operatorButtons || []; }
  function actionButtons() { return state.actionButtons || []; }
  function findCue(id) { return rundown().find((c) => c.id === id); }
  function findAction(id) { return actions().find((a) => a.id === id); }
  function findOperatorButton(id) { return operatorButtons().find((b) => b.id === id); }
  function findActionButton(id) { return actionButtons().find((b) => b.id === id); }

  function setRundown(cues) { setState({ rundown: cues.slice() }); }
  function addCue(cue) { setState({ rundown: rundown().concat(cue) }); }
  function updateCue(id, patch) {
    const rd = rundown().slice();
    const i = rd.findIndex((c) => c.id === id);
    if (i < 0) return;
    const mergedData = patch.data ? Object.assign({}, rd[i].data || {}, patch.data) : rd[i].data;
    rd[i] = Object.assign({}, rd[i], patch);
    if (patch.data) rd[i].data = mergedData;
    setState({ rundown: rd });
  }
  function moveCue(id, delta) {
    const rd = rundown().slice();
    const i = rd.findIndex((c) => c.id === id);
    if (i < 0) return;
    const j = Math.max(0, Math.min(rd.length - 1, i + delta));
    if (i === j) return;
    const [c] = rd.splice(i, 1);
    rd.splice(j, 0, c);
    setState({ rundown: rd });
  }
  function removeCue(id) {
    setState({
      rundown: rundown().filter((c) => c.id !== id),
      actions: actions().map((a) => Object.assign({}, a, {
        steps: (a.steps || []).map((s) => (s.cueId === id ? Object.assign({}, s, { cueId: "" }) : s))
      })),
      previewId: state.previewId === id ? null : state.previewId,
      programIds: (state.programIds || []).filter((p) => p !== id)
    });
  }

  function setActions(items) { setState({ actions: items.slice() }); }
  function addAction(action) { setState({ actions: actions().concat(action) }); }
  function updateAction(id, patch) {
    const items = actions().slice();
    const i = items.findIndex((a) => a.id === id);
    if (i < 0) return;
    items[i] = Object.assign({}, items[i], patch);
    if (patch.steps) items[i].steps = patch.steps.slice();
    setState({ actions: items });
  }
  function removeAction(id) {
    setState({
      actions: actions().filter((a) => a.id !== id),
      operatorButtons: operatorButtons().map((b) => b.actionId === id ? Object.assign({}, b, { actionId: "" }) : b)
    });
  }

  function setOperatorButtons(items) { setState({ operatorButtons: items.slice() }); }
  function addOperatorButton(button) { setState({ operatorButtons: operatorButtons().concat(button) }); }
  function updateOperatorButton(id, patch) {
    const items = operatorButtons().slice();
    const i = items.findIndex((b) => b.id === id);
    if (i < 0) return;
    items[i] = Object.assign({}, items[i], patch);
    setState({ operatorButtons: items });
  }
  function moveOperatorButton(id, delta) {
    const items = operatorButtons().slice();
    const i = items.findIndex((b) => b.id === id);
    if (i < 0) return;
    const j = Math.max(0, Math.min(items.length - 1, i + delta));
    if (i === j) return;
    const [b] = items.splice(i, 1);
    items.splice(j, 0, b);
    setState({ operatorButtons: items });
  }
  function removeOperatorButton(id) {
    setState({ operatorButtons: operatorButtons().filter((b) => b.id !== id) });
  }

  function rosters() { return state.rosters || []; }
  function findRoster(id) { return rosters().find((r) => r.id === id); }
  function setRosters(items) { setState({ rosters: items.slice() }); }
  function addRoster(roster) { setState({ rosters: rosters().concat(roster) }); }
  function updateRoster(id, patch) {
    const items = rosters().slice();
    const i = items.findIndex((r) => r.id === id);
    if (i < 0) return;
    items[i] = Object.assign({}, items[i], patch);
    if (patch.members) items[i].members = patch.members.slice();
    setState({ rosters: items });
  }
  function removeRoster(id) { setState({ rosters: rosters().filter((r) => r.id !== id) }); }

  // Legacy helpers retained for existing pages during migration.
  function setActionButtons(buttons) { setState({ actionButtons: buttons.slice() }); }
  function addActionButton(button) { setActionButtons(actionButtons().concat(button)); }
  function updateActionButton(id, patch) {
    const items = actionButtons().slice();
    const i = items.findIndex((b) => b.id === id);
    if (i < 0) return;
    items[i] = Object.assign({}, items[i], patch);
    setActionButtons(items);
  }
  function moveActionButton(id, delta) {
    const items = actionButtons().slice();
    const i = items.findIndex((b) => b.id === id);
    if (i < 0) return;
    const j = Math.max(0, Math.min(items.length - 1, i + delta));
    if (i === j) return;
    const [b] = items.splice(i, 1);
    items.splice(j, 0, b);
    setActionButtons(items);
  }
  function removeActionButton(id) { setActionButtons(actionButtons().filter((b) => b.id !== id)); }

  function setPreview(id) { setState({ previewId: id }); }
  function setProgram(ids) { setState({ programIds: Array.isArray(ids) ? ids.slice() : [] }); }
  function addProgram(id) {
    const cur = state.programIds || [];
    if (!cur.includes(id)) setState({ programIds: cur.concat(id) });
  }
  function removeProgram(id) {
    setState({ programIds: (state.programIds || []).filter((p) => p !== id) });
  }

  function formatClock(s) {
    s = Math.max(0, Math.floor(s));
    const m = Math.floor(s / 60), r = s % 60;
    return String(m).padStart(2, "0") + ":" + String(r).padStart(2, "0");
  }
  function startClock() { setState({ clockRunning: true, clockOwner: TAB_ID }); }
  function pauseClock() { setState({ clockRunning: false }); }
  function resetClock() { setState({ clockRunning: false, clockSeconds: 0, clock: "00:00" }); }
  function setClockSeconds(sec) {
    sec = Math.max(0, parseInt(sec, 10) || 0);
    setState({ clockSeconds: sec, clock: formatClock(sec) });
  }
  function setClockDirection(d) { setState({ clockDirection: d === "down" ? "down" : "up" }); }
  const CLOCK_HB_KEY = "lumen_clockowner_hb";
  const CLOCK_HB_STALE_MS = 3500;
  function clockOwnerAlive() {
    try {
      const raw = localStorage.getItem(CLOCK_HB_KEY);
      if (!raw) return false;
      const obj = JSON.parse(raw);
      return obj && obj.tab && obj.ts && (Date.now() - obj.ts) < CLOCK_HB_STALE_MS;
    } catch (_) { return false; }
  }
  function syncClock() {
    if (clockTimer) { clearInterval(clockTimer); clockTimer = null; }
    if (state.clockRunning && state.clockOwner === TAB_ID) {
      clockTimer = setInterval(tick, 1000);
      // Stamp ownership heartbeat immediately so other tabs can see us.
      try { localStorage.setItem(CLOCK_HB_KEY, JSON.stringify({ tab: TAB_ID, ts: Date.now() })); } catch (_) {}
    }
  }
  function tick() {
    try { localStorage.setItem(CLOCK_HB_KEY, JSON.stringify({ tab: TAB_ID, ts: Date.now() })); } catch (_) {}
    const dir = state.clockDirection === "down" ? -1 : 1;
    const next = (state.clockSeconds || 0) + dir;
    if (next < 0) { setState({ clockSeconds: 0, clock: "00:00", clockRunning: false }); return; }
    setState({ clockSeconds: next, clock: formatClock(next) });
  }
  // Background watcher: if clock should be running but no live owner is heartbeating,
  // take over here. Survives the original owner tab closing mid-show.
  setInterval(() => {
    if (!state.clockRunning) return;
    if (state.clockOwner === TAB_ID) return;
    if (clockOwnerAlive()) return;
    setState({ clockOwner: TAB_ID });
  }, 2000);
  function bumpScore(side, delta) {
    const key = side === "home" ? "homeScore" : "awayScore";
    setState({ [key]: Math.max(0, (state[key] || 0) + delta) });
  }

  function startHeartbeat() {
    setInterval(() => {
      try { localStorage.setItem(HEARTBEAT_KEY, String(Date.now())); } catch (_) {}
      if (channel) { try { channel.postMessage({ type: "heartbeat", ts: Date.now() }); } catch (_) {} }
    }, 1500);
  }
  function onHeartbeat(cb) {
    let last = 0;
    if (channel) {
      const prev = channel.onmessage;
      channel.onmessage = (e) => {
        if (prev) prev(e);
        if (e && e.data && e.data.type === "heartbeat") { last = e.data.ts || Date.now(); cb(last); }
      };
    }
    setInterval(() => {
      try {
        const v = parseInt(localStorage.getItem(HEARTBEAT_KEY) || "0", 10);
        if (v > last) { last = v; cb(last); }
      } catch (_) {}
    }, 800);
  }

  persist();
  syncClock();
  attachServer();

  global.LumenState = {
    TAB_ID, DEFAULT_STATE, PROJECT_ID, ready,
    getState, setState, subscribe,
    rundown, findCue, setRundown, addCue, updateCue, moveCue, removeCue,
    actions, findAction, setActions, addAction, updateAction, removeAction,
    operatorButtons, findOperatorButton, setOperatorButtons, addOperatorButton, updateOperatorButton, moveOperatorButton, removeOperatorButton,
    rosters, findRoster, setRosters, addRoster, updateRoster, removeRoster,
    actionButtons, findActionButton, setActionButtons, addActionButton, updateActionButton, moveActionButton, removeActionButton,
    setPreview, setProgram, addProgram, removeProgram,
    startClock, pauseClock, resetClock, setClockSeconds, setClockDirection, formatClock,
    bumpScore,
    startHeartbeat, onHeartbeat
  };
})(window);
