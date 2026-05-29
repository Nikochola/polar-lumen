# Polar Lumen

> Open-source broadcast graphics + control system that runs entirely in your browser. Build the show in **Editor**, run it from **Operator**, composite it through **OBS**. No build step, no Node, no JavaScript framework. Just HTML, a small Python LAN server, and SVG.

<p align="center"><em>Editor · Operator · Overlay — three URLs, one show.</em></p>

---

## ✨ Why Polar Lumen

Most CG/broadcast-graphics stacks ask you to install a runtime, buy a dongle, or learn a node graph. Polar Lumen takes the opposite bet: **the browser is already a CG renderer**. SVG, CSS animations, web fonts, and `postMessage` give you everything CasparCG once needed a native binary for. The whole system is a few thousand lines of plain JS, plus a 400-line Python file that does nothing but serve files and merge state.

- 🪶 **Zero dependencies.** `python3 serve.py` and you're live. No npm, no Docker, no Electron.
- 🎛️ **Editor / Operator split.** Design the show on one screen, run it on another (or the same — both are browser tabs).
- 📺 **OBS-native.** The overlay is a single Browser Source URL. Drop it into your scene at 1920×1080, transparent.
- 🎨 **Graphics are just folders.** Each graphic is a self-contained HTML/SVG page with a `manifest.json`. Make one in 20 lines.
- 🔁 **Live cross-tab sync.** Edit a cue in the Editor, see it instantly in Operator and OBS. State syncs via SSE + a per-key merge protocol that survives flaky networks and stale tabs.
- 🧠 **First-class roster prompts.** Bind an action to "pick a player from the roster" → token-substitute their name into a lower-third → take it on air. One operator press, done.
- 🔌 **OBS WebSocket built in.** Scene switches, source toggles, full credential storage. Click the OBS pill in Operator to connect.
- ⚡ **Tuned for live shows.** Hold-to-confirm buttons, double-click guard, clock-owner handoff if the operator tab dies, non-blocking toast on action failure.

---

## Quick start

```sh
git clone https://github.com/your-org/polar-lumen.git
cd polar-lumen
python3 serve.py
```

Then open three tabs:

| URL                              | What it is                                          |
| -------------------------------- | --------------------------------------------------- |
| `http://localhost:3000/editor`   | Build the show — rundown, custom actions, buttons. |
| `http://localhost:3000/operator` | Run the show — TAKE, PREVIEW, hotkeys, OBS connect. |
| `http://localhost:3000/overlay`  | Drop this into OBS as a Browser Source (1920×1080, transparent). |

Want to run the Operator on a phone or iPad? Use your computer's LAN IP instead of `localhost` — `python3 serve.py` prints it on startup. The Operator is touch-friendly.

---

## Concepts

### Cues
A **cue** is one instance of a graphic with data baked in. Example: `Lower Third · Player Card · {name: "Iago Aspas", label: "GOAL", number: 17}`. Cues live in the **rundown**, grouped by act (`Opening`, `Match`, `Closing`…).

### Graphics
A **graphic** is a folder under `lumen/graphics/<id>/` containing:
- `manifest.json` — id, anchor, viewport, schema, lifecycle (in/out/auto-out timings).
- `index.html` — the HTML/SVG that gets rendered into an iframe. Calls `Lumen.register({ load, play, update, stop })` and you're a citizen of the system.
- whatever assets you want — SVGs, web fonts, images.

Built-in graphics:

- **scorebug** — top-left bug with team colours, scores, and a live clock.
- **scoreboard** — bottom-center variant used during stoppages.
- **lower-third** — name + label, supports multi-line text and any Unicode (✅ Georgian, CJK, RTL).
- **banner** — top-center title card.
- **alert** — full-screen flash for goals / timeouts.
- **team-card** — fullscreen team artwork for intros.

### Actions
An **action** is an ordered list of **steps**. Steps include:

| Step type           | What it does                                                       |
| ------------------- | ------------------------------------------------------------------ |
| `cue.take`          | Put a cue on air (with the graphic's in-animation).                |
| `cue.out`           | Take a cue off air (with the out-animation). `*` clears everything. |
| `cue.update`        | Patch a cue's data live — change a name or label without re-taking. |
| `prompt.select`     | Open a modal so the operator picks an entry from a roster.         |
| `state.set` / `state.increment` | Set or bump a shared state value (score, clock, anything). |
| `obs.switchScene` / `obs.toggleSource` | Drive OBS over WebSocket.                       |
| `webhook.fire`      | POST to an external URL.                                           |
| `delay`             | Pause N ms — combine with `cue.take` for sequenced reveals.        |

Steps support **token substitution**: anywhere you can type a string, `{{player.name}}` resolves to the value stashed by an earlier `prompt.select` step. So a "Goal" action looks like:

1. `prompt.select` from the Home roster → output key `player`.
2. `state.increment` `homeScore` by 1.
3. `cue.update` the Player Card cue with `{ name: "{{player.name}}", number: "{{player.number}}", label: "GOAL" }`.
4. `cue.take` the Player Card.

One operator press. Roster modal opens. Pick player. Scoreboard ticks up, lower-third comes on with the player's name.

### Operator buttons
Bind any action to a labelled button. Buttons live on **pages** (drag-reorder, lockable so you can't fat-finger the tabs mid-show) and **groups**. Each button has:

- Confirm mode (`none` / `tap` / `hold` — hold-to-confirm is 700 ms).
- Cooldown after fire.
- A colour and label.
- A keyboard hotkey.

### Rosters
A roster is a named list of `{ name, number }` entries (players, contestants, presenters, countries — anything you'd pick from live). Rosters are managed in the Editor's `Rosters` library tab and consumed by `prompt.select` steps.

---

## OBS integration

In OBS: `Tools → WebSocket Server Settings` → enable, set a password.

In Operator: click the red `OBS` pill in the top bar. Enter host / port / password. Connect. The dot turns green and the live scene list appears. Credentials persist locally and auto-reconnect on reload.

After that, `obs.switchScene` and `obs.toggleSource` steps Just Work.

---

## State model

Polar Lumen runs on a single shared state object per project. Tabs sync through:

1. **Server-Sent Events** for cross-machine sync (Operator on iPad ↔ Overlay in OBS on Mac).
2. **BroadcastChannel** for instant intra-browser sync between tabs.
3. **localStorage events** as a fallback for stricter sandboxes.
4. A **patch + merge** protocol: writes only send the keys that changed, the server merges under a project-wide lock, and clients keep recently-touched keys local for a short TTL so a clock tick in tab A can't clobber a rundown edit in tab B.

If the clock-owner tab dies mid-show, another tab takes over within 2 seconds.

---

## Make your own graphic

```text
lumen/graphics/my-bug/
  manifest.json
  index.html
```

`manifest.json`:

```json
{
  "id": "my-bug",
  "name": "My Bug",
  "anchor": "top-right",
  "viewport": { "width": 420, "height": 80 },
  "entry": "index.html",
  "schema": {
    "headline": { "type": "string", "default": "BREAKING" }
  },
  "lifecycle": { "inMs": 400, "outMs": 300, "autoOutMs": null }
}
```

`index.html`:

```html
<!DOCTYPE html>
<script src="../../runtime/lumen.js"></script>
<style>
  #wrap { opacity: 0; transition: opacity .4s ease; }
  #wrap.live { opacity: 1; }
</style>
<div id="wrap"><h1 id="hl"></h1></div>
<script>
  const wrap = document.getElementById("wrap");
  const hl = document.getElementById("hl");
  Lumen.manifestId("my-bug");
  Lumen.register({
    load(d)   { hl.textContent = d.headline || ""; },
    play()    { wrap.classList.add("live"); },
    update(d) { hl.textContent = d.headline || ""; },
    stop()    { wrap.classList.remove("live"); }
  });
</script>
```

Register it in `lumen/registry.json`:

```json
{ "id": "my-bug", "path": "graphics/my-bug" }
```

Reload Editor — `My Bug` shows up in the Graphics library, ready to drag into your rundown.

---

## File layout

```text
.
├── serve.py                    # LAN server + SSE state relay (~400 LOC, stdlib only)
├── obs.js                      # OBS WebSocket v5 client (browser)
├── lumen/
│   ├── editor.html             # rundown / actions / operator buttons / rosters
│   ├── operator.html           # live triggering surface + OBS connect modal
│   ├── overlay.html            # OBS Browser Source — composites all on-air graphics
│   ├── monitor.html            # preview/program monitor iframe
│   ├── registry.json           # list of installed graphics
│   ├── runtime/
│   │   ├── lumen.js            # graphic ↔ host postMessage protocol
│   │   ├── state.js            # shared state, patch/merge, SSE, in-flight protection
│   │   └── actions.js          # action runner, step executors, token substitution
│   └── graphics/
│       ├── scorebug/           # top-left score + clock
│       ├── scoreboard/         # bottom-center stoppage bug
│       ├── lower-third/        # name / label / multi-line
│       ├── banner/             # top-center title card
│       ├── alert/              # fullscreen flash
│       └── team-card/          # fullscreen team artwork
└── projects/
    └── <project-id>/project.json   # rundown, actions, buttons, rosters
```

---

## Production notes

- **One LAN, one show.** Everyone (operator, switcher, overlay) on the same Wi-Fi/LAN reaches the server by its IP. The server prints its LAN IP on startup.
- **The overlay is the one you point OBS at.** Width 1920, height 1080, set the Browser Source to refresh on scene change and to act when active (off).
- **Backups.** The project JSON is your show — copy it. It's just one file in `projects/<id>/`.
- **Multiple projects.** Pass `?project=eurovision-2027` to any URL to switch projects.

---

## Roadmap

- [ ] Hotkey assignment from the Operator itself (record-a-key UX).
- [ ] Per-cue auto-out override in the Editor inspector.
- [ ] Built-in countdown/clock-up graphic with milestone fires.
- [ ] Per-roster avatars / team crests in the picker modal.
- [ ] One-click `.lumen-pack` import/export for sharing show templates.

PRs welcome.

---

## License

MIT — do what you want. Credit appreciated.
