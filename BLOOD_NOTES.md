# Upstream Issues & Limitations: `anomalyco/blood` & `anomalyco/blood-web`

Upstream compiler, runtime, and framework notes observed while targeting **`anomalyco/blood` (`v0.0.28`)** and audited directly against **`anomalyco/blood-web` (`ed3ea2a`)** on Linux x86-64. Everything here is scoped to upstream GitHub issues and migration deltas (not application architecture).

---

## Resolved Since `v0.0.26` / `7455e0e` (Verified in `v0.0.28` & `ed3ea2a`)

- **`web.App` + `web.host.dispatch_prod` + `blood-boot-prod.min.js`:** Replacing `web.Part`/`web.abi.serve` with `web.host.dispatch_prod` omits HMR snapshot/restore and `Wire` codecs on `State` under `--lto full`, shrinking Bloodcells' unified zero-import `.wasm` (`bw_call` + `bc_calc` + `bc_sync`) from `608 KB` to **`417.8 KB` (`-31.3%`)**.
- **Declarative `Subs.shortcut` (`App.listen`):** Replaced `View.on_shortcut` with `Subs.shortcut("Escape", ..., ShortcutOptions { ignore_inputs: false })` cleanly separated from `View`.
- **WebSocket & `BroadcastChannel` (`#78`, `#91`, `#105`):** `pkg/web/socket.blood` and `pkg/web/browser*.blood` now add bidirectional WebSocket and `BroadcastChannel` bindings via `blood-net.min.js` / `blood-host.min.js`.
- **File reading, safe downloads, and sandboxed iframes (`#38`, `#79`, `#81`, `#108`):** Added in `pkg/web/files.blood`.
- **SVG & MathML namespaces (`#84`):** Reconciler now creates SVG and MathML elements via `createElementNS`.
- **Richer DOM events & layout reads (`#88`, `#91`, `#102`):** `SCROLL`, `CONTEXT_MENU`, `CLOSE`, `TOGGLE`, `Cmds.measure`, `Cmds.scroll_to`, `WindowKeyEvent.in_widget`, and per-frame `App.tick` hooks landed in `pkg/web/browser*.blood` (`blood-host.min.js`).
- **Embedded JS runtime (`#50`, `#98`):** `pkg/web/runtime` embeds content-hashed minified JS bundles for Blood-hosted servers (standalone Vite/Express apps still copy `js/*.min.js` manually).
- **Package-private `internal/` boundaries:** `web.U64Map` moved to `web.internal.U64Map` and `copy_last_out` became `priv`, so external packages (like `bloodcells/u64map.blood`) keep their own helpers.

---

## Remaining Notes: `anomalyco/blood` (`v0.0.28`)

### 1. Prebuilt Linux binary requires `x86-64-v3` without clear startup error
- Prebuilt releases assume AVX2/BMI2/FMA/MOVBE unless `BLOOD_CPU=generic` is set (note: unset `BLOOD_CPU` when compiling `wasm32-unknown-unknown`, as `BLOOD_CPU=generic` inflates `.wasm` size).

### 2. `wasm32-unknown-unknown` target requires Clang 16+ and `wasm-ld`
- The Linux release cannot link WASM with system `gcc`/`ld`; environments without LLVM must install `clang` + `lld` (or `wasi-sdk`) and set `BLOOD_CC` / `BLOOD_WASM_LD`.

### 3. Deep recursion in WASM traps `std.hot` handles
- Deep recursion (~2,050 frames in WASM) overflows the call stack and traps re-entry on `std.hot` handles. Deep graphs (spreadsheet DAGs, merge sort) still require explicit iterative stacks.

### 4. `str` / `view str` ownership ergonomics & untyped float literals
- `.to_owned()` is defined on `view str` while owned `str` uses `.clone()`.
- Capturing `str` in view event closures for `move` enum constructors requires explicit `.clone()`, and interpolated strings passed directly into `Attrs` must be bound to locals first.
- Local float variables initialized with untyped literals (e.g. `let p = 1.0`) require explicit `: f64` annotations.

### 5. `pkg/ui/web` embedding & Phase-1 grid roles
- `pkg/ui/web/js/host.js` still hardcodes global DOM IDs (`#surface`, `#access`, `#back`, `#labels`) and loads its own `surface.wasm` rather than mounting inside an existing `blood-web` island or exposing virtualized `role="grid"` semantics.

---

## Remaining Notes: `anomalyco/blood-web` (`ed3ea2a`)

### 1. Sharing one WASM instance needs `blood-core.min.js`
- `loadWasmInstance` and `mountIsland` from `blood-core.min.js` let a page use the exports next to `bw_call` in the same instance. Bloodcells does not do this yet: `blood-boot-prod.min.js` creates one instance for the UI and `src/engine.js` a second one for `bc_calc` and `bc_sync`.

### 2. ([#119](https://github.com/anomalyco/blood-web/issues/119)) Still missing clipboard (`copy`/`cut`/`paste`) and drag-and-drop (`dragover`/`drop`) DOM events
- `browser.blood` now covers `SCROLL` and `CONTEXT_MENU`, but clipboard TSV (`copy`/`cut`/`paste`) and drag-and-drop file import (`dragover`/`drop`) still require a thin JS adapter (`src/engine.js`).

### 3. WebCrypto (`crypto.subtle` AES-GCM) and WebRTC (`RTCPeerConnection`) not in `pkg/web`
- While WebSocket (`socket.blood`) and `BroadcastChannel` (`browser_subs.blood`) have now landed in `blood-web`, browser-native AES-256-GCM (`crypto.subtle`) and WebRTC data channels still require a thin JS shim (`src/net-shim.js`).

### 4. ([#121](https://github.com/anomalyco/blood-web/issues/121)) `web.Canvas2d` (`BWC2`) lacks `fill_text` `maxWidth`, `measureText`, and cross-frame interning
- `Canvas2d.fill_text(text: str, x: f32, y: f32)` still has no `maxWidth` argument or `measureText` feedback, and emits full viewport frames without scroll-blit or cross-frame string/font interning.

### 5. No canvas accessibility projection or built-in ARIA widget patterns in `pkg/web`
- `pkg/web` provides DOM ARIA primitives (`Attrs.role`, `label`, `tab`, `decorative`, `inert`, `View.aria`, `Cmds.focus`), but `web.Canvas2d` has no screen-reader accessibility mirror or roving-tabindex / virtualized `grid` helper.

### 6. No Vite/bundler plugin for `.blood` → `.wasm` and standalone JS copy
- Non-Blood servers (e.g. Vite/Express) still precompile `.blood` → `.wasm` via `blood build` (or Docker stage 1) and copy `blood-boot-prod.min.js` + lazy chunks (`blood-net.min.js`, `blood-motion.min.js`, `blood-host.min.js`) into `src/vendor/blood-web/`.
