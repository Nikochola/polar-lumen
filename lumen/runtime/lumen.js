/*  Lumen — broadcast graphics engine (browser, no deps)
 *  =====================================================
 *  Two roles share this file:
 *
 *  1. GRAPHIC role  — included inside a single graphic page (in an iframe).
 *     The graphic calls   Lumen.register({ load, play, update, stop })
 *     and Lumen replies to commands from the host over postMessage.
 *
 *  2. HOST role     — included in overlay.html (renderer host) and
 *                     monitor.html (preview/program). The host loads manifests,
 *                     mounts graphics in iframes, and drives them.
 *
 *  The two roles are auto-detected by `window.parent !== window`.
 *
 *  Protocol (host ↔ graphic, postMessage):
 *
 *    host → graphic   { v:1, type:"lumen:load",   data:{...}, cueId }
 *                     { v:1, type:"lumen:play",   cueId }
 *                     { v:1, type:"lumen:update", data:{...}, cueId }
 *                     { v:1, type:"lumen:stop",   cueId }
 *
 *    graphic → host   { v:1, type:"lumen:ready",   manifestId }
 *                     { v:1, type:"lumen:loaded",  cueId }
 *                     { v:1, type:"lumen:played",  cueId }
 *                     { v:1, type:"lumen:updated", cueId }
 *                     { v:1, type:"lumen:stopped", cueId }
 *                     { v:1, type:"lumen:error",   error }
 */
(function (global) {
  "use strict";
  const PROTO_VERSION = 1;
  // Role detection: pages can force themselves into a role via
  //   window.__LUMEN_ROLE__ = "host" | "graphic"
  // before loading this script. This lets monitor.html act as a host
  // even though it's inside an iframe in the control panel.
  const explicit = global.__LUMEN_ROLE__;
  const isGraphic = explicit === "graphic" ||
    (explicit !== "host" && global.parent && global.parent !== global);

  // ============================================================
  // GRAPHIC ROLE
  // ============================================================
  if (isGraphic) {
    const Lumen = {
      _handlers: null,
      _manifestId: null,
      register(handlers) {
        this._handlers = handlers || {};
        // Tell host we are alive. Host will reply with load/play.
        post({ type: "lumen:ready", manifestId: this._manifestId });
      },
      manifestId(id) { this._manifestId = id; }
    };

    function post(msg) {
      try {
        global.parent.postMessage(Object.assign({ v: PROTO_VERSION }, msg), "*");
      } catch (e) {}
    }

    global.addEventListener("message", async (ev) => {
      const m = ev.data;
      if (!m || m.v !== PROTO_VERSION) return;
      if (!Lumen._handlers) return;
      const cueId = m.cueId;
      try {
        if (m.type === "lumen:load") {
          await (Lumen._handlers.load && Lumen._handlers.load(m.data || {}));
          post({ type: "lumen:loaded", cueId });
        } else if (m.type === "lumen:play") {
          await (Lumen._handlers.play && Lumen._handlers.play());
          post({ type: "lumen:played", cueId });
        } else if (m.type === "lumen:update") {
          await (Lumen._handlers.update && Lumen._handlers.update(m.data || {}));
          post({ type: "lumen:updated", cueId });
        } else if (m.type === "lumen:stop") {
          await (Lumen._handlers.stop && Lumen._handlers.stop());
          post({ type: "lumen:stopped", cueId });
        }
      } catch (err) {
        post({ type: "lumen:error", error: String(err && err.message || err), cueId });
      }
    });

    global.Lumen = Lumen;
    return;
  }

  // ============================================================
  // HOST ROLE  (overlay.html + monitor.html)
  // ============================================================

  const Host = {
    manifests: {},          // id -> manifest
    instances: {},          // instanceKey -> { iframe, manifestId, ready, lastData }
    container: null,
    listeners: [],
    _msgQueues: {}          // instanceKey -> [{msg, resolve}]
  };

  function emit(ev) { Host.listeners.forEach((fn) => { try { fn(ev); } catch (_) {} }); }

  async function loadRegistry(baseUrl) {
    const url = (baseUrl || "") + "registry.json";
    const res = await fetch(url, { cache: "no-cache" });
    if (!res.ok) throw new Error("registry.json not found at " + url);
    const reg = await res.json();
    for (const g of reg.graphics || []) {
      const mfUrl = (baseUrl || "") + g.path + "/manifest.json";
      const mfRes = await fetch(mfUrl, { cache: "no-cache" });
      if (!mfRes.ok) continue;
      const manifest = await mfRes.json();
      manifest.__baseUrl = (baseUrl || "") + g.path + "/";
      Host.manifests[manifest.id] = manifest;
    }
    return Host.manifests;
  }

  function mount(manifestId, instanceKey) {
    instanceKey = instanceKey || manifestId;
    if (Host.instances[instanceKey]) return Host.instances[instanceKey];
    const mf = Host.manifests[manifestId];
    if (!mf) throw new Error("Unknown graphic: " + manifestId);
    if (!Host.container) throw new Error("Lumen host not initialised (no container)");

    const wrap = document.createElement("div");
    wrap.className = "lumen-mount";
    wrap.dataset.lumenId = manifestId;
    wrap.dataset.lumenKey = instanceKey;
    // Anchor positioning is honoured via CSS classes "lumen-anchor-<anchor>"
    if (mf.anchor) wrap.classList.add("lumen-anchor-" + mf.anchor);
    if (mf.viewport && mf.viewport.width)  wrap.style.width  = mf.viewport.width  + "px";
    if (mf.viewport && mf.viewport.height) wrap.style.height = mf.viewport.height + "px";

    const iframe = document.createElement("iframe");
    iframe.src = mf.__baseUrl + (mf.entry || "index.html") + "?lumen=1&id=" + encodeURIComponent(manifestId);
    iframe.setAttribute("frameborder", "0");
    iframe.setAttribute("scrolling", "no");
    iframe.allow = "autoplay";
    iframe.style.width = "100%";
    iframe.style.height = "100%";
    iframe.style.border = "0";
    iframe.style.background = "transparent";
    wrap.appendChild(iframe);
    Host.container.appendChild(wrap);

    const inst = {
      iframe, wrap, manifestId, instanceKey,
      ready: false, onAir: false, lastData: null,
      readyPromise: null, _resolveReady: null
    };
    inst.readyPromise = new Promise((res) => { inst._resolveReady = res; });
    Host.instances[instanceKey] = inst;
    emit({ type: "mount", instance: inst });
    return inst;
  }

  function send(instanceKey, msg) {
    const inst = Host.instances[instanceKey];
    if (!inst) return Promise.reject(new Error("Not mounted: " + instanceKey));
    return inst.readyPromise.then(() => {
      try {
        inst.iframe.contentWindow.postMessage(Object.assign({ v: PROTO_VERSION }, msg), "*");
      } catch (e) { /* ignore */ }
    });
  }

  // High-level commands
  async function cue(instanceKey, data) {
    const inst = Host.instances[instanceKey];
    if (!inst) throw new Error("Not mounted: " + instanceKey);
    inst.lastData = data || {};
    await send(instanceKey, { type: "lumen:load", data: inst.lastData });
  }
  async function take(instanceKey) {
    const inst = Host.instances[instanceKey];
    if (!inst) throw new Error("Not mounted: " + instanceKey);
    inst.onAir = true;
    await send(instanceKey, { type: "lumen:play" });
    emit({ type: "take", instance: inst });
  }
  async function update(instanceKey, data) {
    const inst = Host.instances[instanceKey];
    if (!inst) throw new Error("Not mounted: " + instanceKey);
    inst.lastData = Object.assign({}, inst.lastData || {}, data);
    await send(instanceKey, { type: "lumen:update", data: inst.lastData });
  }
  async function out(instanceKey) {
    const inst = Host.instances[instanceKey];
    if (!inst) return;
    inst.onAir = false;
    await send(instanceKey, { type: "lumen:stop" });
    emit({ type: "out", instance: inst });
  }

  // Receive replies from graphics
  global.addEventListener("message", (ev) => {
    const m = ev.data;
    if (!m || m.v !== PROTO_VERSION) return;
    // Find which instance sent it
    const inst = Object.values(Host.instances).find(
      (i) => i.iframe && i.iframe.contentWindow === ev.source
    );
    if (!inst) return;
    if (m.type === "lumen:ready") {
      inst.ready = true;
      if (inst._resolveReady) { inst._resolveReady(); inst._resolveReady = null; }
      emit({ type: "ready", instance: inst });
    } else if (m.type === "lumen:played") {
      emit({ type: "played", instance: inst });
    } else if (m.type === "lumen:stopped") {
      emit({ type: "stopped", instance: inst });
    } else if (m.type === "lumen:error") {
      emit({ type: "error", instance: inst, error: m.error });
    }
  });

  function init(container, opts) {
    Host.container = container;
    return loadRegistry((opts && opts.baseUrl) || "");
  }
  function onEvent(fn) { Host.listeners.push(fn); return () => { Host.listeners = Host.listeners.filter((x) => x !== fn); }; }

  global.Lumen = {
    PROTO_VERSION,
    init, mount, cue, take, update, out,
    onEvent,
    get manifests() { return Host.manifests; },
    get instances() { return Host.instances; }
  };

})(window);
