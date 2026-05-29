/* Lumen — OBS WebSocket v5 client (browser, no deps).
 * Talks to OBS Studio 28+ via Tools → WebSocket Server Settings.
 * Defaults: ws://localhost:4455.  Auth supports the v5 challenge/salt scheme.
 */
(function (global) {
  "use strict";

  const STORAGE = "pbu_obs_conn";
  let ws = null;
  let identified = false;
  let listeners = [];
  let nextRid = 1;
  const pending = {};

  let scenes = [];
  let currentScene = "";
  let lastError = "";
  let connecting = false;

  function emit() {
    const snap = snapshot();
    listeners.forEach((fn) => {
      try { fn(snap); } catch (_) {}
    });
  }

  function snapshot() {
    return {
      connected: identified,
      connecting,
      scenes: scenes.slice(),
      currentScene,
      error: lastError
    };
  }

  async function sha256b64(text) {
    const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    let bin = "";
    const arr = new Uint8Array(buf);
    for (let i = 0; i < arr.length; i++) bin += String.fromCharCode(arr[i]);
    return btoa(bin);
  }

  function loadConn() {
    try {
      const raw = localStorage.getItem(STORAGE);
      if (raw) return JSON.parse(raw);
    } catch (_) {}
    return { host: "localhost", port: 4455, password: "" };
  }

  function saveConn(conn) {
    try { localStorage.setItem(STORAGE, JSON.stringify(conn)); } catch (_) {}
  }

  function disconnect() {
    if (ws) {
      try { ws.close(); } catch (_) {}
    }
    ws = null;
    identified = false;
    connecting = false;
    emit();
  }

  function connect(host, port, password) {
    disconnect();
    saveConn({ host, port, password });
    lastError = "";
    connecting = true;
    emit();

    return new Promise((resolve, reject) => {
      let url;
      try {
        url = `ws://${host}:${port || 4455}`;
        ws = new WebSocket(url);
      } catch (err) {
        connecting = false;
        lastError = String(err && err.message || err);
        emit();
        return reject(err);
      }

      let settled = false;
      const fail = (err) => {
        if (settled) return;
        settled = true;
        connecting = false;
        identified = false;
        lastError = (err && err.message) || "Connection failed";
        emit();
        reject(err);
      };

      ws.onerror = () => fail(new Error("WebSocket error — check host/port and that OBS WebSocket is enabled."));
      ws.onclose = (e) => {
        identified = false;
        connecting = false;
        if (!settled) {
          if (e.code === 1006) lastError = "Could not reach OBS at " + url;
          else if (e.reason) lastError = "Closed: " + e.reason;
          fail(new Error(lastError));
        }
        emit();
      };

      ws.onmessage = async (ev) => {
        let msg;
        try { msg = JSON.parse(ev.data); } catch (_) { return; }

        if (msg.op === 0) {
          // Hello
          const data = { rpcVersion: 1, eventSubscriptions: 0xFFFF };
          if (msg.d.authentication) {
            try {
              const { challenge, salt } = msg.d.authentication;
              const secret = await sha256b64((password || "") + salt);
              data.authentication = await sha256b64(secret + challenge);
            } catch (err) {
              return fail(new Error("Auth hash failed: " + err.message));
            }
          }
          ws.send(JSON.stringify({ op: 1, d: data }));
        } else if (msg.op === 2) {
          // Identified
          identified = true;
          connecting = false;
          settled = true;
          await fetchScenes().catch(() => {});
          emit();
          resolve(true);
        } else if (msg.op === 7) {
          // RequestResponse
          const p = pending[msg.d.requestId];
          if (!p) return;
          delete pending[msg.d.requestId];
          if (msg.d.requestStatus && msg.d.requestStatus.result) {
            p.resolve(msg.d.responseData || {});
          } else {
            p.reject(new Error((msg.d.requestStatus && msg.d.requestStatus.comment) || "OBS request failed"));
          }
        } else if (msg.op === 5) {
          // Event
          const t = msg.d.eventType;
          const d = msg.d.eventData || {};
          if (t === "CurrentProgramSceneChanged") {
            currentScene = d.sceneName || "";
            emit();
          } else if (t === "SceneCreated" || t === "SceneRemoved" || t === "SceneNameChanged" || t === "SceneListChanged") {
            await fetchScenes().catch(() => {});
          }
        }
      };
    });
  }

  function request(type, data) {
    if (!ws || !identified) return Promise.reject(new Error("OBS not connected"));
    const id = "r" + (nextRid++);
    return new Promise((resolve, reject) => {
      pending[id] = { resolve, reject };
      try {
        ws.send(JSON.stringify({
          op: 6,
          d: { requestType: type, requestId: id, requestData: data || {} }
        }));
      } catch (err) {
        delete pending[id];
        return reject(err);
      }
      setTimeout(() => {
        if (pending[id]) {
          delete pending[id];
          reject(new Error("OBS request timeout: " + type));
        }
      }, 5000);
    });
  }

  async function fetchScenes() {
    const res = await request("GetSceneList");
    // OBS returns scenes top→bottom in UI order reversed; normalise to "first listed at top"
    scenes = (res.scenes || []).map((s) => s.sceneName).reverse();
    currentScene = res.currentProgramSceneName || "";
    emit();
  }

  function switchScene(name) {
    if (!name) return Promise.reject(new Error("No scene name"));
    return request("SetCurrentProgramScene", { sceneName: name });
  }

  function subscribe(fn) {
    listeners.push(fn);
    try { fn(snapshot()); } catch (_) {}
    return () => { listeners = listeners.filter((x) => x !== fn); };
  }

  global.OBS = {
    connect,
    disconnect,
    switchScene,
    subscribe,
    request,
    loadConn,
    get state() { return snapshot(); }
  };
})(window);
