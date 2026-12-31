# Bloodcells

> Oh, this is a shitty Google Sheets clone, yes.
> I won't use it, yes.
> I just wanted to push [blood-web](https://github.com/anomalyco/blood-web) to its limits,
> and I did find [some issues](./BLOOD_NOTES.md), so yes, it does what it's supposed to do.

A spreadsheet with JavaScript formulas, a canvas grid and end-to-end encrypted live rooms. **Live at https://bloodcells.ericc.ch**

The calculation engine, the CSV and sort code, the encryption framing and everything around the grid are written in [Blood](https://github.com/anomalyco/blood) `v0.0.28` with `blood-web` v4 (`ed3ea2a`), compiled to one WebAssembly file of 429 KB. The grid itself, the input handling and the sandbox for formulas are JavaScript. There is no React.

It works without a server. The included server (`server.ts`) only passes encrypted messages between the people in a room; the key stays in the part of the address after `#`, which browsers do not send.

## Run it

```sh
nix develop          # Blood 0.0.28, wasm-ld, bun, Node and Chromium
bun install
bun run build        # Blood to src/bloodcells.wasm, then the page to dist/
bun run start        # http://127.0.0.1:3000
bun run test         # 30 tests in a real browser, with a server of their own
```

Without Nix you need Blood 0.0.28, `clang` 16 or newer, `wasm-ld`, bun and Node 24.

- `bun run dev` serves the page from source through Vite. It needs `bun run build:blood` first, and again after changes to `bloodcells/`.
- `bun run bench:calc` and `bun run bench:render` measure the calculation engine and the grid.
- `bun run preview` takes the picture for links to the site, `public/preview.png`, from the built app.
- `bun run plan`, `deploy` and `destroy` manage the public site. See [docs/deployment.md](./docs/deployment.md).

## Architecture

- **Unified Blood `0.0.28` WASM module (`bloodcells/bloodcells.blood` + `calc.blood` + `sync.blood` → `src/bloodcells.wasm`):**
  - Single zero-import `wasm32-unknown-unknown` binary (`429 KB` uncompressed, `--opt z --lto full`, using `web.host.dispatch_prod` + `blood-boot-prod.min.js`) exporting `bw_call` (UI, menus, overlays, ARIA/live regions, `Subs.shortcut`, and `BWC2` binary canvas renderer), `bc_calc` (native calculation, CSV, and sort engine), and `bc_sync` (SHA-256 room capability auth, `BCER`/`BCR2` framing, `BCZ1` raw DEFLATE, and `#s=bcz1_` snapshots).
  - **Three selectable grid renderers** (switchable live under **View → Grid**):
    1. **Canvas 2D (`"canvas"`, default):** Google Sheets-style DPR-scaled `<canvas>` grid (`#bc-grid-canvas`) with sticky row/column headers, zero DOM row/cell nodes (`111` total DOM nodes even at 500,000 rows), binary-truncated text using `Plus Jakarta Sans` + `JetBrains Mono`, and positioned DOM overlays for `.bc-cell-editor`, `.bc-fill-knob`, `.bc-popover`, and `.bc-import-card`.
    2. **Blood `BWC2` Canvas (`"blood-bwc2"`):** `blood-web` v4 `web.Canvas2d` emits a real `BWC2` v1 binary command stream (~`24.1 KB` per viewport frame at 50k rows) directly from Blood WASM, replayed onto `#bc-grid-canvas` with zero DOM row/cell nodes (`110` total DOM nodes).
    3. **Keyed DOM (`"dom"`):** Blood WASM renders and diffs keyed `.bc-row` / `.bc-cell` elements inside `#bc-scroller` / `#bc-spacer` / `#bc-grid-layer` while preserving scroll identity and `scrollTop`.
  - **Flat-Arena Native Blood WASM Calc, CSV & Sort Engine (`bc_calc`, Tier 1):**
    - Resident sparse cell store backed by `web.U64Map` (packed `(row << 16) | col` keys) with flat contiguous arenas (`arena_ops`/`arena_nums`/`arena_a`/`arena_b`, `dep_pool`, `dep_slot_pool`, `range_pool`, shared `str_pool`), intrusive linked-list reverse adjacency (`rev_head`/`rev_child`/`rev_next`), generation-stamped `OP_PATCH`, `err_slots`, and **exact O(1) incremental `SUM` range caching** (`sum_cache_val`/`sum_cache_valid`) — zero hash lookups inside the dirty-evaluation DFS, scaling cleanly to **500,000 rows (1.5M live formulas)**.
    - Opcodes: `OP_INIT`, `OP_LOAD`, `OP_PATCH`, `OP_READ`, `OP_CLOSE`, `OP_PARSE_CSV`, `OP_EXPORT_CSV`, `OP_SORT_ROWS`, `OP_GET_RANGE (9)`, `OP_LOAD_STRUCT (10)`, and `OP_BENCH_INFO (11)`.
    - Flat RPN bytecode compiler & stack-machine VM (`+ - * / ()`, unary `-`, `cell()`, `sum(range())`, `avg(range())`, `range().reduce((a, b) => a + b, 0)`, `range().length`, `range().filter(x => x === "...").length`, trailing `+ " suffix"`, `Math.{abs,round,floor,ceil,min,max}`, `#CYCLE!`, `#NO_EXCEL`, `#REF!`, `#ERR!`), iterative BFS dirty-subgraph discovery, and **zero-recursion iterative 3-color topological sort**.
    - **Native Blood WASM CSV/TSV & Sort:** RFC-4180 CSV/TSV parser (UTF-8 BOM handling, quoted commas, `""` escaping, direct DAG evaluation), RFC-4180 CSV serializer, and zero-recursion bottom-up iterative merge sort.
- **Rooms (`src/collab.js`, `src/sync-log.js`):**
  - Every cell value, format, style, sheet name, sheet deletion, the tab order and the document name has a version: a Lamport clock and the id of whoever wrote it. The highest version wins, in whatever order changes arrive.
  - Live changes travel as small operations in the binary `BCS1` format. Whoever connects also sends their whole workbook and gets the others' back, and both sides merge. So edits made while offline, or while the server restarts, are kept.
  - All changes go through `editCells` and the sheet functions next to it in `src/engine.js`, which also record undo history. Undo only takes back your own changes.
  - Messages are AES-256-GCM encrypted, up to 4 MB each. A workbook that is larger after compression cannot be shared live.
- **Tier-2 Sandboxed JS Formula Evaluator (`#bc-formula-sandbox` + `src/formula-worker.js`):**
  - Arbitrary JavaScript outside Blood WASM's bytecode subset routes automatically to an opaque-origin iframe (`sandbox="allow-scripts"`, `location.origin === "null"`, strict CSP `default-src 'none'; ...`) running a dedicated `blob:` Web Worker with frozen ambient globals, `ev.source` validation, and a kill/respawn watchdog (`350 ms` for interactive edits/patches, `1200 ms` for bulk loads > 2,000 cells → `#TIMEOUT!`). A sheet with a formula that reads a text cell goes the same way, because Blood's engine only calculates with numbers. The sheet returns to Blood once no formula needs JavaScript. One difference remains: `range(…).reduce((a, b) => a + b, 0)` skips text in Blood and joins it in JavaScript, so use `sum(range(…))` for ranges with text.
- **Thin Browser-API Adapter (`src/engine.js`):**
  - Bridges browser APIs `blood-web` v4 lacks (`canvas` pointer hit-testing, `scroll`, `contextmenu`, `copy`/`cut`/`paste`, `dragover`/`drop`, `resize`, global drag selection & auto-scroll, `FileReader`/`Blob`), and routes `BWC2` magic-byte frames in `window.__bw_caps.canvas2d`.

## Benchmarks

Run the reproducible harnesses yourself:

```bash
bun run bench:calc    # Isolated 20s-timeout calc benchmarks vs Typed-Array JS, HyperFormula 4.0.0 & IronCalc 0.10.0
bun run bench:render  # Real headless Chromium renderer benchmark (50,000 rows) across all 3 grid modes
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

## E2E & Stress Tests

The 28 tests in `e2e/bloodcells.e2e.mjs` drive the built app in Chromium. There are no unit tests:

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
18. **Operations:** binary round-trip, the newest version wins for each cell, snapshot restore
19. **All 3 grid renderer modes:** switches cleanly between `canvas` (default), `blood-bwc2` (non-empty `BWC2` binary frames), and `dom` (keyed DOM rows/cells) with zero console or page errors
20. **Accessibility (a11y):** `blood-web` ARIA roles/states (`menubar`, `toolbar`, `tablist`, `aria-pressed`, `aria-expanded`, `aria-selected`, `aria-invalid`, `alertdialog`), polite & assertive `aria-live` regions mounted outside modal `inert` workspace, focusable `<canvas role="grid">` with `aria-activedescendant` fallback cell, `Escape` dismissal for menus and Share modal via `blood-web` `v.on_shortcut`, keyboard-navigable context menus with focus restoration, and full DOM `grid`/`columnheader`/`rowheader`/`gridcell` roles
21. **Rooms, two browsers:** refused without the right key, only encrypted messages, presence, undo per person
22. **Snapshot links** that hold the whole workbook, without a server
23. **Every kind of change reaches the others:** formats, sorting, undo, CSV import, samples, and sheets added by both at once
24. **The server restarts while three people edit:** nothing is lost, and a late joiner sees the same workbook
25. **A workbook from before joining stays private**
26. **Phone layout**
27. **The canvas follows the window size**
28. **Formulas that read text cells**, and pasting blank cells and quoted text
29. **The server disconnects whoever stops reading**, so that they cannot fill its memory, and nobody else in the room
30. **The About sheet**, which opens from the name in the corner or the Help menu

See [`BLOOD_NOTES.md`](./BLOOD_NOTES.md) for what Blood and blood-web lack, with links to the issues, and [`docs/blood-limits.md`](./docs/blood-limits.md) for how far Blood itself can go.
