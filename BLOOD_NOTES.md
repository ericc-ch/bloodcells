# Upstream Issues & Limitations: `anomalyco/blood` & `anomalyco/blood-web`

Upstream compiler, runtime, and framework bugs or missing capabilities observed while targeting `anomalyco/blood` (`v0.0.26`) and audited against `anomalyco/blood-web` (`fe2e553` / `7455e0e`) on Linux x86-64. Everything here is scoped to upstream GitHub issues (not application architecture).

---

## `anomalyco/blood` (`v0.0.26`)

### 1. Prebuilt Linux binary requires `x86-64-v3` without clear startup error
- Prebuilt releases assume AVX2/BMI2/FMA/MOVBE unless `BLOOD_CPU=generic` is set. Older CPUs or virtualized CI/container runners hit illegal-instruction failures with no actionable hint.

### 2. `wasm32-unknown-unknown` target requires Clang 16+ and `wasm-ld` with no fallback or actionable diagnostics
- The Linux release cannot link WASM with system `gcc`/`ld`; environments without LLVM must separately install `clang` and `wasm-ld` and configure `BLOOD_CC` and `BLOOD_WASM_LD`.

### 3. Recursion stack overflow in `0.0.26` leaves `std.hot` box handles silently dead
- Deep recursion (~2,050 frames in WASM) overflows the call stack and leaves the active `std.hot` box handle permanently empty so subsequent calls silently return nothing (in `0.0.27` this is documented to trap on re-entry instead). Apps processing deep graphs (DAGs, ASTs) must use explicit iterative stacks rather than recursion.

### 4. `str` / `view str` ownership mismatch, closure borrows, and untyped float literal inference
- Calling `.to_owned()` on `str` fails with `no method .to_owned on str` (only defined on `view str`; `str` uses `.clone()`).
- Capturing a `str` in a view event closure and passing it to a `move` enum constructor fails with `moved_read_param` unless manually cloned inside the closure.
- Passing an interpolated string directly in `Attrs` (e.g., `key: "tab-${tab.id}"`) triggers `view_escapes` (`the view borrows local __fmt0 past its scope`); it must be bound to a local variable first.
- Local float variables initialized with untyped literals (e.g. `let p = 1.0`) fail with `untyped_literal` / `type_mismatch: found ?1` even when later combined with explicit `f64` operands (`(b - 48u8).to_f64()` or returned as `Option<f64>`), requiring explicit `: f64` annotations on every accumulator.
- Struct field defaults cannot call `@derive(Default)` trait methods (e.g. `pub grid: GridState = GridState.default()` fails with `field_default: a field or parameter default must be a closed value`); they must be wrapped in a plain helper `fn`.

### 5. Confusing arity error for empty element bodies
- Writing `v.div(class: "sep") {}` fails with `argument_arity_mismatch` instead of suggesting `v.leaf(...)` (the body closure expects `(mut View<M>) -> ()`).

### 6. Local/vendored package deps still require `blood pkg lock`
- Even when vendoring `pkg/web` locally, `blood check` refuses to run until `blood pkg lock` resolves transitive `Dep { source: .Blood }` entries (e.g. `motion`).

*(Note: compiler timeouts on very large ~5,000-line single functions are already tracked upstream in `anomalyco/blood#2668`; WASM threads are tracked in `#1754` / `#12208`.)*

---

## `anomalyco/blood-web` (audited against `7455e0e`)

### 1. `Cmds.fetch` leaks 5× response body size permanently in WASM memory + byte-by-byte input copy
- Fetching large payloads into an island consumes ~5× the body size in WASM linear memory and never releases it (`10 MB` → `51 MB`, `100 MB` → `501 MB`, `400 MB` → `2,001 MB`, hitting wasm32's 4 GB ceiling around ~800 MB).
- `dispatch_table` in `pkg/web/host.blood` copies the incoming buffer one byte at a time, amplifying main-thread freezes (`0.93 s` at 100 MB, `3.8 s` at 400 MB). No upstream issue filed yet.

### 2. Live SSE bursts trigger unbatched full draw + diff + patch per event
- Each incoming server-sent event runs a full WASM draw/diff/patch cycle with no microtask/frame coalescing (`1,000` events in one chunk = `1,005` WASM calls, `445 ms` on a 5,000-element page). Feature request: batch queued SSE/event bursts per animation frame or microtask.

### 3. `blood-boot.min.js` encapsulates `WebAssembly.Instance` and hides additional `@export` symbols
- A Blood package can export both `bw_call` and custom `@export` entry points (e.g. `bc_calc`) in the same `.wasm` binary via `ffi.symbols`, but `blood-boot.min.js` keeps the instantiated `WebAssembly.Instance` private inside a closure with no host API to invoke sibling exports or share linear memory. Hybrid apps must instantiate the `.wasm` a second time (duplicating linear memory) or hijack `Cmds.canvas2d` + hidden `<input>` channels.

### 4. Missing DOM events (`scroll`, `paste`, `drop`, `contextmenu`, `resize`), layout reads, and SVG elements
- Checked against `7455e0e`: `dblclick` is now supported, but `EV_NAMES` still omits `scroll`, `dragover`/`drop`, `copy`/`paste`, `contextmenu`, and `resize`, and there is no API to read layout/scroll metrics (`scrollTop`, `clientHeight`) or construct SVG elements (`createElementNS`; `web.Html` is also sealed). Virtualized scrolling, clipboard TSV, custom context menus, drag-and-drop file upload, and inline SVG icons cannot be implemented purely in `blood-web`.
- Downloading island-generated files (e.g. CSV export) is already tracked in open upstream issue `anomalyco/blood-web#38`.

### 5. `dispatch_bare` (formerly `serve_lite`) still drops most `Cmds`
- In `7455e0e`, `serve_lite` was renamed to `dispatch_bare` and now runs `on_mount`, but still silently ignores most side-effect commands (`Cmds.*`). Full `web.abi.serve` is required for real apps.

### 6. JS runtime files are not shipped alongside `pkg/web`
- Depending on `pkg/web` (cross-repo dependency `#39` is now closed) does not bundle `blood-boot.min.js`, `blood-motion.min.js`, or `blood-net.min.js`. They must still be manually copied from the matching `blood-web/js/` revision and co-located because `blood-boot.min.js` dynamically imports `./blood-motion.min.js` and `./blood-net.min.js` by relative URL.

### 7. Positional diff replaces unkeyed imperative host siblings when conditional siblings toggle
- Inserting an unkeyed conditional sibling (`if cond { v.div(...) }`) *before* an imperative host element (`Cmds.canvas2d` target) causes the reconciler to replace the host node on toggle, wiping mounted children. Keying the host and placing conditional overlays after it works around the issue.

### 8. No bundler/Vite plugin for `.blood` → `.wasm`
- Vite cannot compile `.blood` sources directly; `.wasm` artifacts must be prebuilt via `blood build` and served as static files alongside `blood-*.min.js`.
