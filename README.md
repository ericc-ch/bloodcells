# Bloodcells

A sparse, multiplayer-capable spreadsheet with JavaScript formulas, built with **zero React** using **Blood (`v0.0.28`)** + **`blood-web` v4 (`ed3ea2a`)** compiled to a single zero-import WebAssembly module (`public/bloodcells.wasm`, `418 KB`), paired with a Google Sheets-style HTML5 `<canvas>` grid (plus Blood `BWC2` Canvas2D and keyed DOM modes), screen-reader accessibility (`blood-web` ARIA + `<canvas>` live announcer), a sync-ready `BCS1` operation log, end-to-end encrypted WebSocket multiplayer + `#s=bcz1_` URL snapshots (`bc_sync`), and an opaque-origin sandboxed JS formula worker.

Works completely offline locally, or pairs with the included blind E2EE WebSocket relay (`server.ts`, ready to deploy to Fly.io via Alchemy) where encryption keys stay in the URL `#hash` and never leave the browser.

## Architecture

- **Unified Blood `0.0.28` WASM module (`bloodcells/bloodcells.blood` + `calc.blood` + `sync.blood` → `public/bloodcells.wasm`):**
  - Single zero-import `wasm32-unknown-unknown` binary (`418 KB` uncompressed, `--opt z --lto full`, using `web.host.dispatch_prod` + `blood-boot-prod.min.js`) exporting `bw_call` (UI, menus, overlays, ARIA/live regions, `Subs.shortcut`, and `BWC2` binary canvas renderer), `bc_calc` (native calculation, CSV, and sort engine), and `bc_sync` (SHA-256 room capability auth, `BCER`/`BCR2` framing, `BCZ1` raw DEFLATE, and `#s=bcz1_` snapshots).
  - **Three selectable grid renderers** (switchable live under **View → Grid**):
    1. **Canvas 2D (`"canvas"`, default):** Google Sheets-style DPR-scaled `<canvas>` grid (`#bc-grid-canvas`) with sticky row/column headers, zero DOM row/cell nodes (`111` total DOM nodes even at 500,000 rows), binary-truncated text using `Plus Jakarta Sans` + `JetBrains Mono`, and positioned DOM overlays for `.bc-cell-editor`, `.bc-fill-knob`, `.bc-popover`, and `.bc-import-card`.
    2. **Blood `BWC2` Canvas (`"blood-bwc2"`):** `blood-web` v4 `web.Canvas2d` emits a real `BWC2` v1 binary command stream (~`24.1 KB` per viewport frame at 50k rows) directly from Blood WASM, replayed onto `#bc-grid-canvas` with zero DOM row/cell nodes (`110` total DOM nodes).
    3. **Keyed DOM (`"dom"`):** Blood WASM renders and diffs keyed `.bc-row` / `.bc-cell` elements inside `#bc-scroller` / `#bc-spacer` / `#bc-grid-layer` while preserving scroll identity and `scrollTop`.
  - **Flat-Arena Native Blood WASM Calc, CSV & Sort Engine (`bc_calc`, Tier 1):**
    - Resident sparse cell store backed by `web.U64Map` (packed `(row << 16) | col` keys) with flat contiguous arenas (`arena_ops`/`arena_nums`/`arena_a`/`arena_b`, `dep_pool`, `dep_slot_pool`, `range_pool`, shared `str_pool`), intrusive linked-list reverse adjacency (`rev_head`/`rev_child`/`rev_next`), generation-stamped `OP_PATCH`, `err_slots`, and **exact O(1) incremental `SUM` range caching** (`sum_cache_val`/`sum_cache_valid`) — zero hash lookups inside the dirty-evaluation DFS, scaling cleanly to **500,000 rows (1.5M live formulas)**.
    - Opcodes: `OP_INIT`, `OP_LOAD`, `OP_PATCH`, `OP_READ`, `OP_CLOSE`, `OP_PARSE_CSV`, `OP_EXPORT_CSV`, `OP_SORT_ROWS`, `OP_GET_RANGE (9)`, `OP_LOAD_STRUCT (10)`, and `OP_BENCH_INFO (11)`.
    - Flat RPN bytecode compiler & stack-machine VM (`+ - * / ()`, unary `-`, `cell()`, `sum(range())`, `avg(range())`, `range().reduce((a, b) => a + b, 0)`, `range().length`, `range().filter(x => x === "...").length`, trailing `+ " suffix"`, `Math.{abs,round,floor,ceil,min,max}`, `#CYCLE!`, `#NO_EXCEL`, `#REF!`, `#ERR!`), iterative BFS dirty-subgraph discovery, and **zero-recursion iterative 3-color topological sort**.
    - **Native Blood WASM CSV/TSV & Sort:** RFC-4180 CSV/TSV parser (UTF-8 BOM handling, quoted commas, `""` escaping, direct DAG evaluation), RFC-4180 CSV serializer, and zero-recursion bottom-up iterative merge sort.
- **Sync-Ready Operation Log (`public/sync-log.js`):**
  - Pure ES module with **zero React and zero network dependencies** ready for drop-in future `blood-web` `pkg/sync` transport wiring:
    - All workbook edits (`set_cell`, `set_cells_batch`, `set_style`, `add_sheet`, `rename_sheet`, `delete_sheet`) flow through `engine.commitOp()`.
    - Compact little-endian **`BCS1`** binary wire codec (`encodeOpsBinary` / `decodeOpsBinary`), Lamport logical clock, and per-key Last-Write-Wins (`LWW`) conflict resolution (`compareVersions` tie-broken by `clientId`).
    - Public hooks on `BloodcellsEngine`: `commitOp`, `subscribeOps`, `applyRemoteOp`, `applyRemoteOps`, `exportSnapshot`, `importSnapshot`, and `getSyncLog`.
    - Dropping in a live transport later takes ~3 lines:
      ```js
      const unsub = engine.subscribeOps((op) => transport.send(encodeOpsBinary([op])));
      transport.onMessage((bytes) => engine.applyRemoteOps(decodeOpsBinary(bytes)));
      transport.onJoin(() => transport.sendSnapshot(engine.exportSnapshot()));
      ```
- **Tier-2 Sandboxed JS Formula Evaluator (`#bc-formula-sandbox` + `public/formula-worker.js`):**
  - Arbitrary JavaScript outside Blood WASM's bytecode subset routes automatically to an opaque-origin iframe (`sandbox="allow-scripts"`, `location.origin === "null"`, strict CSP `default-src 'none'; ...`) running a dedicated `blob:` Web Worker with frozen ambient globals, `ev.source` validation, and a kill/respawn watchdog (`350 ms` for interactive edits/patches, `1200 ms` for bulk loads > 2,000 cells → `#TIMEOUT!`). Promotes seamlessly back to Blood WASM once arbitrary JS cells are cleared.
- **Thin Browser-API Adapter (`public/bloodcells-engine.js`):**
  - Bridges browser APIs `blood-web` v4 lacks (`canvas` pointer hit-testing, `scroll`, `contextmenu`, `copy`/`cut`/`paste`, `dragover`/`drop`, `resize`, global drag selection & auto-scroll, `FileReader`/`Blob`), and routes `BWC2` magic-byte frames in `window.__bw_caps.canvas2d`.

## Benchmarks

Run the reproducible harnesses yourself:

```bash
npm run bench:calc    # Isolated 20s-timeout calc benchmarks vs Typed-Array JS, HyperFormula 4.0.0 & IronCalc 0.10.0
npm run bench:render  # Real headless Chromium renderer benchmark (50,000 rows) across all 3 grid modes
```

### Calc Engine Benchmark (Canonical `3N + 1` Formula Workload)

Every row computes `E(r) = B(r)*C(r)*(1-D(r))`, running-total dependency chain `F(r) = E(r) + F(r-1)` across all `N` rows, `G(r) = F(r)/r`, and `SUM(E1:E{N})`. Measured via `benchmarks/calc-bench.mjs` (`benchmarks/calc-results.json`):

| Engine | Rows | Formulas | Build (ms) | Root Edit B1 (ms) | Leaf Edit (ms) | Mem (MB) | Exact |
|---|---:|---:|---:|---:|---:|---:|:---:|
| Blood WASM (`OP_LOAD_STRUCT`) | 50,000 | 150,001 | 577.45 | 56.10 | **0.027** | 90.3 | yes |
| Blood WASM (text `OP_LOAD`) | 50,000 | 150,001 | 1,092.70 | 23.31 | **0.029** | 98.6 | yes |
| Typed-Array JS (baseline) | 50,000 | 150,001 | 10.69 | 3.37 | 0.031 | 2.3 | yes |
| HyperFormula 4.0.0 (JS, `maxRows: 50010`) | 50,000 | 150,001 | 4,616.04 | 1,019.52 | 60.429 | 149.6 | yes |
| HyperFormula 4.0.0 (JS, default config) | 50,000 | 150,001 | `SheetSizeLimitExceededError` (40k cap) | — | — | — | — |
| IronCalc 0.10.0 (Rust/WASM) | 50,000 | 150,001 | timeout (>20s) | — | — | — | — |
| Blood WASM (`OP_LOAD_STRUCT`) | 150,000 | 450,001 | 1,301.65 | 117.79 | **0.039** | 197.8 | yes |
| Blood WASM (text `OP_LOAD`) | 150,000 | 450,001 | 4,179.05 | 116.81 | 0.177 | 221.9 | yes |
| Typed-Array JS (baseline) | 150,000 | 450,001 | 24.99 | 44.31 | 0.027 | 6.9 | yes |
| HyperFormula 4.0.0 (JS) | 10,000 | 30,001 | 1,430.92 | 417.08 | 3.062 | 53.7 | yes |
| IronCalc 0.10.0 (Rust/WASM) | 10,000 | 30,001 | timeout (>20s) | — | — | — | — |
| Blood WASM (`OP_LOAD_STRUCT`) | 500,000 | 1,500,001 | 4,754.35 | 365.28 | **0.031** | 795.8 | yes |
| Typed-Array JS (baseline) | 500,000 | 1,500,001 | 67.04 | 24.45 | 0.028 | 22.9 | yes |

*Honest note:* A hardcoded typed-array JS baseline has zero formula parser, DAG, bytecode VM, or WASM copy overhead, so it builds and propagates full-column roots faster than any general spreadsheet engine. Among real formula-parsing DAG engines, **Blood WASM beats HyperFormula 4.0.0 at 50k rows by ~8× on build, ~18–44× on 100k-cell root edit, ~2,238× on leaf edit (`0.027 ms` vs `60.429 ms`), and uses ~1.7× less memory**, and scales to 500k rows (1.5M formulas) where both HyperFormula (default cap 40k) and IronCalc (timed out >20s at 10k; ~63.9s build at 2,000 rows in a separate check) fall behind.

### Real-Chromium Renderer Benchmark (50,000 Rows)

Measured via `benchmarks/render-bench.mjs` (`benchmarks/render-results.json`, software SwiftShader Canvas2D in headless Chromium):

| Renderer | DOM Nodes | Grid Row/Cell Nodes | Scroll Sync avg / p95 (ms) | Scroll rAF avg / p95 (ms) | Update Sync avg / p95 (ms) | BWC2 Frame |
|---|---:|---:|---:|---:|---:|---:|
| **`canvas` (default)** | **111** | **0 / 0** | **24.56 / 35** | **23.31 / 37** | **20.77 / 30.6** | — |
| `blood-bwc2` (Blood WASM `web.Canvas2d`) | **110** | **0 / 0** | 39.64 / 56.9 | 70.81 / 97.7 | 31.16 / 56.4 | 24.1 KB |
| `dom` (Blood keyed DOM) | 582 | 23 / 207 | 52.36 / 108.5 | 72.76 / 128.3 | 32.73 / 57.4 | — |

On real GPU-accelerated displays Canvas2D paints significantly faster than software SwiftShader; even in headless Chromium, `canvas` cuts scroll p95 tail latency by **3.1×** (`35 ms` vs `108.5 ms`) and shrinks DOM count by **5.2×** (`111` vs `582`).

## Scripts

- `npm run dev` — start Express + Vite dev server and blind E2EE WebSocket relay (port 3000)
- `npm run start` — run production server directly on Node 22 (`NODE_ENV=production node server.ts`)
- `npm run build` — production Vite build (`dist/`)
- `npm run build:blood` — recompile `bloodcells/` (`bw_call` + `bc_calc` + `bc_sync`) to `public/bloodcells.wasm` (requires `blood` + `clang`/`wasm-ld`)
- `npm run plan` — preview Fly.io infrastructure changes via Alchemy (`alchemy plan --stage prod`)
- `npm run deploy` — build and deploy to Fly.io via Alchemy (`alchemy deploy --stage prod`)
- `npm run destroy` — tear down Fly.io resources via Alchemy (`alchemy destroy --stage prod`)
- `npm run test:e2e` — run real headless Chromium E2E & stress test suite (`e2e/bloodcells.e2e.mjs`) against `http://127.0.0.1:3000/`
- `npm run bench:calc` — run isolated calc engine benchmarks vs Typed-Array JS, HyperFormula 4.0.0, and IronCalc 0.10.0
- `npm run bench:render` — run real-Chromium 50k-row renderer benchmark across `canvas`, `blood-bwc2`, and `dom`

## Deploying to Fly.io (Alchemy)

Bloodcells deploys to [Fly.io](https://fly.io) using [Alchemy v2](https://alchemy.run) (`alchemy.run.ts`) and a multi-stage `Dockerfile` (stage 1 compiles `public/bloodcells.wasm` with Blood `v0.0.28`, stage 2 builds `dist/` and prunes devDependencies, stage 3 runs `server.ts` as a non-root user on Node 22).

1. Authenticate with Fly.io (either `npx alchemy profile edit --profile default --add Fly` or export `FLY_API_TOKEN` from `fly tokens create org`).
2. Optionally customize `.env` / environment variables (`FLY_APP_NAME`, `FLY_REGION`, `FLY_REMOTE_BUILD=true` if you don't have local Docker).
3. Plan and deploy:

```bash
FLY_API_TOKEN=... npm run plan
FLY_API_TOKEN=... npm run deploy
```

By default this provisions a single Fly Machine (`shared-cpu-1x`, 256 MB, `autostop: "suspend"`, `minMachinesRunning: 0`) with free shared IPv4 + IPv6, TLS/HTTPS + WebSocket support on ports 80/443, and `/api/health` checks. Keeping `count: 1` ensures all peers in the same E2EE room (`/ws/room/:roomId`) connect to the same in-memory blind relay.

## E2E & Stress Tests

All **22/22 tests** in `e2e/bloodcells.e2e.mjs` drive the live app in headless Chromium (`playwright-core`) — zero unit tests:

1. Zero-React WASM boot on default `<canvas>` grid (0 DOM row/cell nodes), Q4_Metrics DAG (`blood-wasm`), and live dependency highlighting
2. Formula bar commit, inline double-click edit on canvas, keyboard navigation, and undo/redo
3. Error modes (`#CYCLE!`, `#NO_EXCEL`), revert/replace actions, cycle-first status prioritization, and fill-handle drag
4. Sandbox security: `sandbox="allow-scripts"` opaque origin (`"null"`), blocked `document`/`window`/`fetch`/`XHR`/`WebSocket`/`importScripts` (including constructor escape), `#TIMEOUT!` termination (350 ms watchdog), and clean respawn recovery
5. Real CSV file upload, CSV download export, tabs, sort, filter, and formatting
6. **Stress — 50,000-row virtualized `<canvas>` grid:** rapid scroll jumps across 50,000 rows asserting `0` DOM `.bc-row`/`.bc-cell` nodes
7. **Stress — 120-cell deep DAG & 2,500-row CSV import**
8. **Stress — UI/reconciler churn** (15 rapid edits, menu toggles, tab switches, 15 undos)
9. **Stress — 500,000-row virtualized `<canvas>` grid (`16M px`) & sparse 500k `range()`**
10. Drag-to-select ranges on canvas, reverse drag, `Shift+Arrow`, TSV copy, and multi-cell delete/undo
11. Custom Google Sheets-style cell context menu on canvas, selection preservation, clamping, Cut/Undo, Filter, Bold & dismiss
12. Custom Google Sheets-style sheet-tab context menu (Delete, Duplicate, Rename, Move left/right)
13. Auto-grow sparse rows & edge auto-scroll on fill-handle drag, inline `Enter`, and `ArrowDown`
14. **Stress — Blood WASM native engine at 20,000 live formulas + 5,000-deep dependency chain** (zero recursion overflow, incremental `OP_PATCH` delta edit)
15. **Stress — Tier-2 JS sandbox worker at 15,000 live formulas + 3,000-deep dependency chain** (mixed with arbitrary JS expression, incremental `patch` delta edit, clean promotion back to Blood WASM)
16. **Stress — Blood WASM 150,000 live formulas (flat arenas) + native Blood CSV parse, iterative merge sort & RFC-4180 export**
17. **Blood `blood-web` v4 keyed DOM renderer mode** (switches via View menu, verifies `__bh` handles on `#bc-scroller`, `.bc-row`, `.bc-cell`, `.bc-fill-knob`, `.bc-popover`, and `.bc-import-card`, plus preserved scroll identity across edits)
18. **Sync-ready op log (`BCS1`):** `commitOp` → `subscribeOps` → binary `encodeOpsBinary` / `decodeOpsBinary` round-trip → Lamport LWW stale rejection & newer win → snapshot export/import convergence
19. **All 3 grid renderer modes:** switches cleanly between `canvas` (default), `blood-bwc2` (non-empty `BWC2` binary frames), and `dom` (keyed DOM rows/cells) with zero console or page errors
20. **Accessibility (a11y):** `blood-web` ARIA roles/states (`menubar`, `toolbar`, `tablist`, `aria-pressed`, `aria-expanded`, `aria-selected`, `aria-invalid`, `alertdialog`), polite & assertive `aria-live` regions mounted outside modal `inert` workspace, focusable `<canvas role="grid">` with `aria-activedescendant` fallback cell, `Escape` dismissal for menus and Share modal via `blood-web` `v.on_shortcut`, keyboard-navigable context menus with focus restoration, and full DOM `grid`/`columnheader`/`rowheader`/`gridcell` roles

See [`BLOOD_NOTES.md`](./BLOOD_NOTES.md) for audited upstream `anomalyco/blood` and `anomalyco/blood-web` bugs and limitations worth filing on GitHub.
