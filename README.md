# Bloodcells

A strictly client-side sparse spreadsheet with JavaScript formulas, built with **zero React** using **Blood (`v0.0.26`)** + **`blood-web` v4** compiled to WebAssembly (`public/bloodcells.wasm`), paired with an ES-module virtualized grid engine and a sandboxed formula evaluator.

No backend server, database, auth, or API keys are used — all data and computation stay in the browser.

## Architecture

- **UI shell (`bloodcells/bloodcells.blood` -> `public/bloodcells.wasm`):**
  - Compiled with Blood `0.0.26` + `wasi-sdk` (`clang` / `wasm-ld`) to a zero-import `wasm32-unknown-unknown` module (`~208 KB` uncompressed) using `web.abi.serve`.
  - Runs the top menu bar, toolbar, formula bar, sheet tabs, conditional overlays, and status bar.
  - Because `blood-web` v4 lacks inline SVG constructors, icons use CSS `mask-image` data-URI SVGs that inherit `currentColor`.
  - Imperative host container `#bc-grid-host` is keyed at a fixed sibling index, with conditional overlays placed in a trailing keyed wrapper (`key: "bc-overlays"`), so menu toggles do not remount the grid.
- **WASM ↔ JS bridge:**
  - WASM → JS: `Cmds.canvas2d("#bc-grid-host", bytes)` (`OP_CMD_CAP` → `window.__bw_caps.canvas2d`).
  - JS → WASM: hidden `<input id="bc-sync-input">` firing synthetic `input` events with `\x1f`-delimited payloads.
- **Grid & DAG engine (`public/bloodcells-engine.js`):**
  - Sparse cell store, dependency extraction & cycle/error detection (`#CYCLE!`, `#NO_EXCEL`, `#TIMEOUT!`), fill-handle row shifting, undo/redo history, sort/filter, CSV import/export, and a virtualized DOM scroller keeping rendered cell count bounded even at 50,000 rows.
- **Sandboxed formula evaluator (`#bc-formula-sandbox` + `public/formula-worker.js`):**
  - User formulas run in the browser's native JS engine (Blood has no built-in JS interpreter).
  - Execution is isolated inside a browser-enforced opaque-origin iframe (`sandbox="allow-scripts"`, no `allow-same-origin`, `location.origin === "null"`).
  - Strict CSP on the iframe: `default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:; connect-src 'none'; img-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none';`.
  - Inside the iframe runs a dedicated `blob:` Web Worker that strips and freezes ambient APIs (`fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `importScripts`, `Worker`, `BroadcastChannel`, `indexedDB`, `caches`, `postMessage`, `navigator.sendBeacon`, etc.) as defense-in-depth.
  - Both sides validate `ev.source` on `postMessage`.
  - A **350 ms watchdog** destroys and respawns the entire sandboxed iframe + worker on infinite loops (`#TIMEOUT!`) without freezing the UI.
  - Caveat: a formula can still consume CPU/RAM inside the isolated iframe/worker until terminated at 350 ms.

## Scripts

- `npm run dev` — start Vite dev server (port 3000)
- `npm run build` — production build
- `npm run build:blood` — recompile `bloodcells/bloodcells.blood` to `public/bloodcells.wasm` (only needed when editing `.blood` sources; requires `blood` + `clang`/`wasm-ld`)
- `npm run test:e2e` — run real headless Chromium E2E & stress test suite (`e2e/bloodcells.e2e.mjs`) against `http://127.0.0.1:3000/`

## E2E & Stress Tests

All tests in `e2e/bloodcells.e2e.mjs` drive the live app in headless Chromium (`playwright-core`) — no unit tests. Current coverage includes:

1. Zero-React WASM boot, Q4_Metrics DAG, and dependency highlighting
2. Formula bar commit, inline edit, keyboard navigation, and undo/redo
3. Error modes (`#CYCLE!`, `#NO_EXCEL`), revert/replace actions, and fill-handle drag
4. Sandbox security: `sandbox="allow-scripts"` opaque origin (`"null"`), blocked `document`/`window`/`fetch`/`XHR`/`WebSocket`/`importScripts` (including constructor escape), `#TIMEOUT!` termination under 2s (350 ms watchdog), and clean respawn recovery
5. Real CSV file upload, CSV download export, tabs, sort, filter, and formatting
6. **Stress — 50,000-row virtualized grid:** rapid scroll jumps across 50,000 rows (`0` → `320k` → `800k` → `1.599M` → `500k` → `0` → bottom row `>= 49,990`), asserting rendered DOM stays `< 320` `.bc-cell` nodes
7. **Stress — 120-cell deep DAG & 2,500-row CSV import:** chained `A1 -> A2 -> ... -> A120` formula recalc (`< 300 ms`), root mutation cascade to `1119`, real file upload of a 2,500-row CSV, and live `range("E2:E2501").reduce(...)` aggregation (`8625000`)
8. **Stress — UI/reconciler churn:** 15 rapid edits, toggling all 5 menus + dismiss, 5 tab switches, and 15 undo steps back to `$5,184.00` / `$57,538.20`
9. **Stress — 500,000-row virtualized grid & sparse 500k range:** rapid jumps across `16,000,028 px` `scrollHeight` (`maxCells=225`), exact `0 px` sticky-header and bottom-row alignment at row `500,000`, live edit at `E500000`, and `range("E2:E500001").reduce(...)` (`55.7 ms`). Chromium clamps CSS height at `33,554,428 px` (~1.04M rows at 32 px/row); dense 500k populated rows with formulas currently hit `#TIMEOUT!` because `recalc()` clones the full `cells` map via `postMessage`.

See [`BLOOD_NOTES.md`](./BLOOD_NOTES.md) for upstream `anomalyco/blood` and `anomalyco/blood-web` issues worth filing on GitHub.
