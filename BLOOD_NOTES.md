# Upstream Issues & Limitations: `anomalyco/blood` & `anomalyco/blood-web`

Issues observed while targeting `anomalyco/blood` (`v0.0.26`) and `anomalyco/blood-web` (`fe2e5533e2b62fe3bba2ee3dc16521279a2ce63a`) on Linux x86-64. Items below are scoped to upstream compiler/runtime/framework bugs and missing capabilities worth filing on GitHub.

---

## `anomalyco/blood` (`v0.0.26`)

### 1. Prebuilt Linux binary requires `x86-64-v3` without clear startup error
- Prebuilt releases assume AVX2/BMI2/FMA/MOVBE unless `BLOOD_CPU=generic` is set. Older CPUs or virtualized CI/container runners hit illegal-instruction failures unless users know to override the env var.

### 2. `wasm32-unknown-unknown` target requires Clang 16+ and `wasm-ld` with no fallback or actionable diagnostics
- The Linux release cannot link WASM with system `gcc`/`ld`; environments without LLVM must install `clang` and `wasm-ld` separately and configure `BLOOD_CC` and `BLOOD_WASM_LD`.

### 3. `str` / `view str` ownership mismatch and closure borrow ergonomics
- Calling `.to_owned()` on `str` fails with `no method .to_owned on str` (only defined on `view str`, whereas `str` uses `.clone()`).
- Capturing a `str` in a view event closure and passing it to a `move` enum constructor fails with `moved_read_param` unless manually cloned inside the closure.
- Passing an interpolated string directly in `Attrs` (e.g. `key: "tab-${tab.id}"`) triggers `view_escapes` (`the view borrows local __fmt0 past its scope`); it must be bound to a local variable first.

### 4. Confusing arity error for empty element bodies
- Writing `v.div(class: "sep") {}` fails with `argument_arity_mismatch` instead of suggesting `v.leaf(...)` (the body closure expects `(mut View<M>) -> ()`).

### 5. Local/vendored package deps still require `blood pkg lock`
- Even when vendoring `pkg/web` locally, `blood check` refuses to run until `blood pkg lock` resolves transitive `Dep { source: .Blood }` entries (e.g., `motion`).

---

## `anomalyco/blood-web` (`fe2e5533e2b62fe3bba2ee3dc16521279a2ce63a`)

### 1. No custom JS-bridge capability or custom event channel for hybrid WASM+JS apps
- `blood-web` islands compile with zero WASM imports and export only `bw_call`, with no general-purpose host call or custom event bridge. Apps needing browser APIs (`FileReader`, `Blob`, `Clipboard`, `DragEvent`, `getBoundingClientRect`, scroll offsets, etc.) have to hijack existing capabilities (like `Cmds.canvas2d` / `OP_CMD_CAP`) and hidden inputs to pass messages.

### 2. `web.Html` is sealed and there is no SVG / `createElementNS` helper
- `web.Html { text: "<svg ...>" }` fails with `privacy_violation: priv struct literal is sealed to its own package and namespace`, and `View` lacks an SVG element constructor (`createElementNS`), preventing inline vector icons directly in Blood views.

### 3. Missing DOM events in `EV_NAMES`
- Built-in event bindings omit `scroll`, `dragover`/`drop`, `copy`/`paste`, `contextmenu`, and `resize`, and there is no API to read layout/scroll metrics (`scrollTop`, `clientHeight`). Virtualized scrolling, drag-and-drop file upload, and clipboard handling cannot be built purely in Blood WASM.

### 4. JS runtime files are not shipped alongside `pkg/web`
- Adding `pkg/web` does not provide `blood-boot.min.js`, `blood-motion.min.js`, or `blood-net.min.js`. They must be manually copied from the matching `blood-web/js/` commit and kept co-located because `blood-boot.min.js` dynamically imports `./blood-motion.min.js` and `./blood-net.min.js` by relative URL.

### 5. Positional diff replaces unkeyed imperative host siblings when conditional siblings toggle
- Inserting an unkeyed conditional sibling (`if cond { v.div(...) }`) *before* an imperative host element (e.g. `<main id="...">` populated via `Cmds.canvas2d`) causes the reconciler to replace the host node on toggle, wiping out mounted children. Adding explicit `key:` attributes and keeping conditional overlays after the host node works around it.

### 6. `serve_lite` silently drops `on_mount` and most `Cmds`
- Using `web.abi.serve_lite` instead of `web.abi.serve` ignores `on_mount` and most side-effect commands (`Cmds.*`). Switching to `web.abi.serve` works, producing a ~208 KB uncompressed `.wasm` (`--opt z --lto full`, before `wasm-opt`/brotli).

### 7. No bundler/Vite integration for `.blood` -> `.wasm`
- Vite cannot compile `.blood` sources directly, so `.wasm` artifacts must be prebuilt via `blood build` and served as static files alongside `blood-*.min.js`.
