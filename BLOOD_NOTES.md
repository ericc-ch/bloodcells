# Blood (`0.0.26`) & `blood-web` v4 — Issues, Gotchas & Limitations

Field notes recorded while building **Bloodcells** directly against `anomalyco/blood` (`v0.0.26`) and `anomalyco/blood-web` (`fe2e5533e2b62fe3bba2ee3dc16521279a2ce63a`).

---

## 1. Toolchain & Environment Requirements

- **Clang 16+ and `wasm-ld` are mandatory for `wasm32-unknown-unknown`:** Blood's prebuilt Linux binary cannot link WebAssembly modules using system `gcc`/`ld`. Containers without LLVM need `clang` and `wasm-ld` installed separately (we fetched `wasi-sdk-25.0-x86_64-linux` and pointed `BLOOD_CC` and `BLOOD_WASM_LD` at it).
- **CPU ISA floor (`x86-64-v3`):** Prebuilt Linux x86-64 releases expect AVX2/BMI2/FMA/MOVBE unless `BLOOD_CPU=generic` is set.
- **No JS engine in `anomalyco/blood`:** Blood's standard repo includes `pkg/lua`, `pkg/sql`, `pkg/http`, `pkg/mcp`, etc., but has **no embedded JavaScript interpreter**. Running user-written JavaScript formulas (`cell("B2") * cell("C2")`) therefore has to execute in the browser's native JS engine (V8 / SpiderMonkey / JavaScriptCore via `new Function`), not inside the WASM module.
- **Pre-alpha stability:** Blood `0.0.26` explicitly warns of breaking syntax/stdlib changes before `1.0`.

---

## 2. Blood Language & Compiler Friction Encountered

- **`str` vs `view str` ownership conversions:** Calling `.to_owned()` on a `str` fails with `no method .to_owned on str` — `.to_owned()` is only for `view str`, whereas `str` uses `.clone()` (or direct move).
- **Closure captures are read-borrows by default:** Passing a captured `str` into a `move` enum constructor inside `v.el(...) { v => v.on_click(.Action(act)) }` fails with `moved_read_param`; you must write `act.clone()` inside the closure.
- **Interpolated strings borrow locals in `Attrs`:** Passing `key: "tab-${tab.id}"` directly to `v.el("button", key: ...)` triggers `view_escapes` (`the view borrows local __fmt0 past its scope`). Workaround: bind `let tkey = "tab-${tab.id}"` in a local variable first, then pass `key: tkey`.
- **Empty element bodies aren't `{}`:** Writing `v.div(class: "sep") {}` fails with `argument_arity_mismatch` because the body closure expects `(mut View<M>) -> ()`. Empty elements must use `v.leaf("div", class: "sep")` instead.
- **External dependency lockfile requirement:** Even when vendoring `pkg/web` locally, its `Dep { name: "motion", source: .Blood }` requires running `blood pkg lock` before `blood check` will run.

---

## 3. `blood-web` v4 Framework Limitations

- **Zero-import WASM sandbox (`wasm32-unknown-unknown`) has no direct JS interop / FFI:**
  - A `blood-web` island exports only `bw_call` and imports **zero** host functions.
  - That keeps islands tiny and portable, but means Blood code cannot directly call browser APIs (`FileReader`, `Blob`, `URL.createObjectURL`, `Clipboard`, `DragEvent`, `new Function`, scroll metrics, or `getBoundingClientRect`).
  - **Workaround used:** Outbound commands piggyback on `Cmds.canvas2d(selector, bytes)` (`OP_CMD_CAP` -> `window.__bw_caps.canvas2d`), and inbound state updates from JS back into Blood go through a hidden `<input id="bc-sync-input">` firing synthetic `input` events with `\x1f`-delimited payloads. A first-class custom JS-bridge capability or custom event channel in `blood-web` would make hybrid WASM+JS apps much cleaner.
- **No public constructor for `web.Html` (sealed struct):**
  - `web.Html { text: "<svg ...>" }` is rejected by the compiler with `privacy_violation: priv struct literal is sealed to its own package and namespace`.
  - There is no SVG element helper (`createElementNS`) in `blood-web` v4's `View`, so rendering inline vector icons directly from Blood is blocked.
  - **Workaround used:** Render `v.leaf("span", class: "bc-ico bc-ico-...")` and style icons via CSS `mask-image` data-URI SVGs so they still inherit `currentColor`.
- **Missing browser events in `blood-web` `EV_NAMES`:**
  - Built-in DOM events cover `click`, `pointer*`, `keydown`/`keyup`, `input`, `change`, `focusin`/`focusout`, `submit`, and `dblclick`, but **not** `scroll`, `dragover`/`drop`, `copy`/`paste`, `contextmenu`, or `resize`.
  - Because of this (plus the lack of `scrollTop`/`clientHeight` measurement), a 50,000-row virtualized grid, drag-and-drop CSV importer, and TSV clipboard handler cannot be implemented purely inside Blood WASM yet.
- **JS runtime is not packaged with `pkg/web`:**
  - Adding `pkg/web` as a Blood dependency does not install `blood-boot.min.js`, `blood-motion.min.js`, or `blood-net.min.js`. They must be manually copied from the matching commit of `blood-web/js/` and kept side-by-side because `blood-boot.min.js` dynamically imports `./blood-motion.min.js` and `./blood-net.min.js` by relative URL.
- **WASM bundle size for `web.abi.serve`:**
  - Using full `web.abi.serve` (required for `on_mount` + `Cmds.*` effects; `serve_lite` ignores `on_mount` and most `Cmds`) produced a **208 KB** uncompressed `.wasm` (`--opt z --lto full`, before `wasm-opt` / brotli), which is reasonable (~70–85 KB brotli), though larger than a `web.slots` island.
- **No Vite plugin / bundler integration:**
  - Vite cannot compile `.blood` files on the fly; `.wasm` artifacts must be prebuilt via `blood build` into `public/` and served as static assets alongside the copied `vendor/blood-*.min.js` files.
