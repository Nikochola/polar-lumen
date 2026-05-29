# Contributing to Polar Lumen

Thanks for your interest. Polar Lumen is intentionally small — a few HTML pages, three runtime JS files, and one Python server. That's deliberate: anyone with a browser and a text editor should be able to read it end-to-end in an afternoon.

## Ground rules

- **No build step.** Don't introduce bundlers, transpilers, or frameworks. The whole point is that you `python3 serve.py` and it works.
- **No runtime dependencies.** Browser-side: vanilla JS only. Server-side: Python stdlib only.
- **Patches over rewrites.** State changes go through the patch/merge protocol in `lumen/runtime/state.js`. Don't introduce code paths that POST or broadcast full state — the test fleet of operator tabs and the OBS browser source rely on per-key merge.
- **Backwards-compatible project JSON.** Adding a new step type, schema key, or button field is fine — just make sure older projects still load.

## Filing an issue

Include:
- The path you were on (`/editor`, `/operator`, `/overlay`).
- A short reproduction (action steps, what you expected, what happened).
- Console output if the browser logged anything red.
- Server output (`python3 serve.py` prints request lines).

## Pull requests

1. Fork, branch from `main`.
2. Keep the change focused — one bug fix or one feature per PR.
3. If you touch the action runner, the state module, or the host/graphic protocol, please add a brief description of the race or edge case you're fixing in the PR body. The system is full of small race-fix landmines and the commit history is the only documentation we have.
4. Smoke-test before pushing:
   - Open `/editor` and `/operator` side-by-side. Click a button. State should update in both.
   - Open `/overlay` in a third tab. Take a cue. It should appear.
   - Press *Clear Air*. Everything should leave.
   - Refresh `/operator`. The clock should continue ticking.

## Adding a graphic

See the *Make your own graphic* section in [README.md](README.md). The shortest possible graphic is ~20 lines. Don't forget to register it in `lumen/registry.json`.

## Code style

- 2-space indent, semicolons, double quotes.
- Prefer named functions over arrow assignments when something is non-trivial.
- Comments explain *why*, not *what*. Race-condition comments especially welcome.

## Licensing of contributions

By submitting a PR you agree to license your contribution under the MIT license, matching the rest of the project.
