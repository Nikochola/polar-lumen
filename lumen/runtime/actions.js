/* Lumen action runner - executes custom action macros from LumenState.actions. */
(function (global) {
  "use strict";

  let manifests = {};
  const listeners = [];
  const running = new Set();

  function configure(opts) {
    manifests = (opts && opts.manifests) || manifests || {};
  }

  function emit(ev) {
    listeners.forEach((fn) => { try { fn(ev); } catch (e) { console.error(e); } });
  }

  function onEvent(fn) {
    listeners.push(fn);
    return () => {
      const i = listeners.indexOf(fn);
      if (i >= 0) listeners.splice(i, 1);
    };
  }

  function getAction(id) {
    return global.LumenState && LumenState.findAction ? LumenState.findAction(id) : null;
  }

  function isSingleCueTake(action) {
    const steps = (action && action.steps) || [];
    return steps.length === 1 && steps[0].type === "cue.take";
  }

  async function run(actionId, opts) {
    const action = getAction(actionId);
    if (!action) throw new Error("Action not found");
    const options = opts || {};
    if (options.previewOnly && isSingleCueTake(action)) {
      const cueId = action.steps[0].cueId;
      if (cueId) LumenState.setPreview(cueId);
      return { ok: true, previewOnly: true };
    }

    running.add(actionId);
    emit({ type: "start", actionId, action });
    try {
      const steps = action.steps || [];
      const ctx = {};
      for (let i = 0; i < steps.length; i++) {
        emit({ type: "step", actionId, action, index: i, step: steps[i] });
        await runStep(steps[i], ctx);
      }
      emit({ type: "success", actionId, action });
      return { ok: true };
    } catch (err) {
      emit({ type: "error", actionId, action, error: err });
      throw err;
    } finally {
      running.delete(actionId);
      emit({ type: "finish", actionId, action });
    }
  }

  async function runStep(step, ctx) {
    if (!step || !step.type) throw new Error("Action step has no type");
    ctx = ctx || {};
    step = substituteTokens(step, ctx);
    if (step.type === "prompt.select") {
      if (!step.rosterId) throw new Error("Prompt step has no roster");
      if (!step.outputKey) throw new Error("Prompt step has no output key");
      const roster = LumenState.findRoster && LumenState.findRoster(step.rosterId);
      if (!roster) throw new Error("Roster not found");
      const handler = global.LumenPrompt && global.LumenPrompt.ask;
      if (!handler) throw new Error("No prompt UI available in this view");
      const choice = await handler({ roster, label: step.label || ("Select " + (step.outputKey || "item")) });
      if (!choice) throw new Error("Prompt cancelled");
      ctx[step.outputKey] = choice;
    } else if (step.type === "cue.take") {
      if (!step.cueId) throw new Error("Cue take has no cue");
      takeCue(step.cueId);
    } else if (step.type === "cue.out") {
      if (step.cueId === "*") LumenState.setProgram([]);
      else if (step.cueId) LumenState.removeProgram(step.cueId);
      else throw new Error("Cue out has no cue");
    } else if (step.type === "cue.update") {
      if (!step.cueId) throw new Error("Cue update has no cue");
      if (step.data && typeof step.data === "object") {
        LumenState.updateCue(step.cueId, { data: step.data });
      } else {
        LumenState.setState({ heartbeat: Date.now() });
      }
    } else if (step.type === "obs.switchScene") {
      if (!step.sceneName) throw new Error("OBS scene action has no scene");
      if (!global.OBS || !OBS.state.connected) throw new Error("OBS is not connected");
      await OBS.switchScene(step.sceneName);
    } else if (step.type === "obs.toggleSource") {
      if (!global.OBS || !OBS.state.connected) throw new Error("OBS is not connected");
      if (!step.sceneName || !step.sourceName) throw new Error("OBS source toggle needs scene and source");
      await OBS.request("SetSceneItemEnabled", {
        sceneName: step.sceneName,
        sceneItemId: step.sceneItemId,
        sceneItemEnabled: !!step.enabled
      });
    } else if (step.type === "state.set") {
      setStatePath(step.key, step.value);
    } else if (step.type === "state.increment") {
      incrementStatePath(step.key, step.delta == null ? 1 : step.delta);
    } else if (step.type === "webhook.fire") {
      if (!step.url) throw new Error("Webhook has no URL");
      await fetch(step.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: step.payload ? JSON.stringify(parsePayload(step.payload)) : "{}"
      });
    } else if (step.type === "delay") {
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, step.ms || 0)));
    } else {
      throw new Error("Unknown action type: " + step.type);
    }
  }

  function takeCue(cueId) {
    LumenState.setPreview(cueId);
    setTimeout(doTake, 0);
  }

  function doTake() {
    const st = LumenState.getState();
    const prevId = st.previewId;
    if (!prevId) return;
    const cue = LumenState.findCue(prevId);
    if (!cue) return;
    const mf = manifests[cue.graphic];
    const cur = (st.programIds || []).slice();
    const replaced = cur.filter((id) => {
      const c = LumenState.findCue(id);
      return !(c && c.graphic === cue.graphic);
    });
    replaced.push(prevId);
    LumenState.setProgram(replaced);

    const manifestAuto = mf && mf.lifecycle && mf.lifecycle.autoOutMs;
    const dur = cue.autoOutMs != null ? cue.autoOutMs : manifestAuto;
    if (dur && dur > 0) {
      setTimeout(() => {
        const now = LumenState.getState();
        if ((now.programIds || []).includes(prevId)) LumenState.removeProgram(prevId);
      }, dur);
    }

    const rd = LumenState.rundown();
    const i = rd.findIndex((c) => c.id === prevId);
    const next = rd[i + 1];
    LumenState.setPreview(next ? next.id : null);
  }

  function setStatePath(path, value) {
    if (!path) throw new Error("State action has no key");
    if (path === "clockRunning") {
      value ? LumenState.startClock() : LumenState.pauseClock();
      return;
    }
    if (!String(path).includes(".")) {
      LumenState.setState({ [path]: value });
      return;
    }
    const st = LumenState.getState();
    const parts = String(path).split(".");
    const rootKey = parts.shift();
    const root = clone(st[rootKey] || {});
    writePath(root, parts, value);
    LumenState.setState({ [rootKey]: root });
  }

  function incrementStatePath(path, delta) {
    if (!path) throw new Error("Increment action has no key");
    const cur = readPath(LumenState.getState(), path);
    setStatePath(path, (Number(cur) || 0) + (Number(delta) || 0));
  }

  function readPath(obj, path) {
    return String(path).split(".").reduce((acc, key) => acc && acc[key], obj);
  }

  function writePath(obj, parts, value) {
    let target = obj;
    while (parts.length > 1) {
      const key = parts.shift();
      target[key] = clone(target[key] || {});
      target = target[key];
    }
    target[parts[0]] = value;
  }

  function clone(value) {
    return JSON.parse(JSON.stringify(value == null ? {} : value));
  }

  function substituteTokens(step, ctx) {
    if (!step || typeof step !== "object") return step;
    const seen = new WeakSet();
    function walk(v) {
      if (typeof v === "string") return v.replace(/\{\{\s*([\w.-]+)\s*\}\}/g, (_, path) => {
        const val = readPath(ctx, path);
        return val == null ? "" : String(val);
      });
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === "object") {
        if (seen.has(v)) return v;
        seen.add(v);
        const out = {};
        for (const k of Object.keys(v)) out[k] = walk(v[k]);
        return out;
      }
      return v;
    }
    return walk(step);
  }

  function parsePayload(payload) {
    if (typeof payload !== "string") return payload;
    try { return JSON.parse(payload); } catch (_) { return { value: payload }; }
  }

  global.LumenActions = {
    configure,
    run,
    runStep,
    takeCue,
    doTake,
    isSingleCueTake,
    onEvent,
    get running() { return new Set(running); }
  };
})(window);
