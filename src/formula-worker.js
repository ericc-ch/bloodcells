// Bloodcells Hardened Dedicated Web Worker for Arbitrary JavaScript Formula DAG Evaluation.
// Security model:
// 1. Runs inside an opaque-origin sandboxed iframe (`sandbox="allow-scripts"`, no `allow-same-origin`)
//    with strict CSP (`default-src 'none'; connect-src 'none'; ...`).
// 2. Permanently removes network, storage, channel, and worker-spawning globals before any user
//    formula executes (`configurable: false, writable: false`).
// 3. Captures `postMessage` in a private closure so formulas cannot spoof worker replies.
// 4. Parent enforces a hard 350 ms timeout via iframe teardown + respawn (`#TIMEOUT!`).
//
// Performance architecture:
// - Resident per-sheet state keyed by `sheetId` (supports `load` once + small `patch` deltas).
// - Iterative BFS dirty-subgraph discovery + iterative 3-color topological sort (zero recursion:
//   handles 5,000+ deep formula chains without call-stack overflow).
// - Compiled `new Function` cache (avoids recompiling unchanged formulas on subsequent edits).
// - Fast-path numeric parser/evaluator for simple arithmetic/cell/range formulas even inside the
//   JS sandbox when mixed with arbitrary JS expressions on the same sheet.

(() => {
  "use strict";

  const _post = self.postMessage.bind(self);
  const _perfNow = () => (typeof performance !== "undefined" ? performance.now() : Date.now());

  const BLOCKED_GLOBALS = [
    "fetch",
    "XMLHttpRequest",
    "WebSocket",
    "EventSource",
    "importScripts",
    "Worker",
    "SharedWorker",
    "ServiceWorker",
    "BroadcastChannel",
    "MessageChannel",
    "indexedDB",
    "caches",
    "open",
    "close",
    "postMessage",
    "FileReaderSync",
    "FileSystemSyncAccessHandle",
    "WebTransport",
    "RTCDataChannel",
    "RTCPeerConnection",
  ];

  for (const name of BLOCKED_GLOBALS) {
    try {
      Object.defineProperty(self, name, {
        value: undefined,
        writable: false,
        configurable: false,
        enumerable: false,
      });
    } catch {
      try {
        delete self[name];
      } catch {
        // Ignore non-configurable browser internals
      }
    }
  }

  if (typeof navigator !== "undefined") {
    for (const k of ["sendBeacon", "storage", "locks", "serviceWorker", "clipboard", "credentials"]) {
      try {
        Object.defineProperty(navigator, k, { value: undefined, writable: false, configurable: false });
      } catch {}
    }
  }

  const EXCEL_RE =
    /^\s*=\s*(SUM|AVG|AVERAGE|COUNT|COUNTA|IF|VLOOKUP|HLOOKUP|INDEX|MATCH|MIN|MAX|ROUND|CONCAT|LEFT|RIGHT|MID|LEN|SUMIF|COUNTIF|XLOOKUP)\s*\(/i;
  const SINGLE_CELL_NAME_RE = /^([A-Z]+)(\d+)$/;
  const CELL_REF_RE = /\bcell\s*\(\s*['"]([A-Z]+\d+)['"]\s*\)/gi;
  const RANGE_REF_RE = /\brange\s*\(\s*['"]([A-Z]+\d+)\s*:\s*([A-Z]+\d+)['"]\s*\)/gi;
  const DYNAMIC_REF_RE = /\b(?:cell|range)\s*\(\s*(?!['"][A-Z]+\d+(?::[A-Z]+\d+)?['"]\s*\))/i;

  function colToIdx(letters) {
    let n = 0;
    for (let i = 0; i < letters.length; i++) n = n * 26 + (letters.charCodeAt(i) - 64);
    return n - 1;
  }

  function idxToCol(idx) {
    let s = "";
    let n = idx + 1;
    while (n > 0) {
      const r = (n - 1) % 26;
      s = String.fromCharCode(65 + r) + s;
      n = Math.floor((n - 1) / 26);
    }
    return s;
  }

  function keyOf(col, row) {
    return `${idxToCol(col)}${row}`;
  }

  function parseKey(k) {
    const m = SINGLE_CELL_NAME_RE.exec(String(k).toUpperCase().trim());
    if (!m) return null;
    return { col: colToIdx(m[1]), row: parseInt(m[2], 10) };
  }

  function isFormula(raw) {
    if (typeof raw !== "string") return false;
    const s = raw.trim();
    if (!s) return false;
    if (EXCEL_RE.test(s) || s.startsWith("=")) return true;
    if (/\b(cell|range|sum|avg)\s*\(/.test(s)) return true;
    if (s.includes("=>") || /\bMath\./.test(s)) return true;
    if (/^\s*\(\s*\(?/.test(s) && s.includes(")")) return true;
    return false;
  }

  function parseNum(raw) {
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
    if (typeof raw !== "string") return null;
    const s = raw.trim();
    if (!s) return null;
    if (/^-?\$[\d,]+(\.\d+)?$/.test(s)) return parseFloat(s.replace(/[$,]/g, ""));
    if (/^[+-]?\d+(\.\d+)?%$/.test(s)) return parseFloat(s) / 100;
    if (/^-?\d+(\.\d+)?$/.test(s)) return parseFloat(s);
    return null;
  }

  function extractStaticDeps(raw) {
    const cellDeps = [];
    const rangeDeps = [];
    const seen = new Set();
    let m;
    CELL_REF_RE.lastIndex = 0;
    while ((m = CELL_REF_RE.exec(raw)) !== null) {
      const rk = m[1].toUpperCase();
      if (!seen.has(rk)) {
        seen.add(rk);
        cellDeps.push(rk);
      }
    }
    RANGE_REF_RE.lastIndex = 0;
    while ((m = RANGE_REF_RE.exec(raw)) !== null) {
      const a = parseKey(m[1]);
      const b = parseKey(m[2]);
      if (!a || !b) continue;
      rangeDeps.push({
        r0: Math.min(a.row, b.row),
        r1: Math.max(a.row, b.row),
        c0: Math.min(a.col, b.col),
        c1: Math.max(a.col, b.col),
      });
    }
    const isDynamic = DYNAMIC_REF_RE.test(raw);
    return { cellDeps, rangeDeps, isDynamic };
  }

  // Compiled JS function cache bounded to prevent unbounded memory growth.
  const compiledCache = new Map();
  function getCompiledFn(raw) {
    let fn = compiledCache.get(raw);
    if (fn) return fn;
    fn = new Function(
      "cell",
      "range",
      "sum",
      "avg",
      "self",
      "globalThis",
      "window",
      "document",
      "fetch",
      "XMLHttpRequest",
      "WebSocket",
      "importScripts",
      "postMessage",
      "navigator",
      `"use strict"; return (${raw});`,
    );
    if (compiledCache.size >= 25000) compiledCache.clear();
    compiledCache.set(raw, fn);
    return fn;
  }

  // Fast-path arithmetic patterns so sheets mixing 10k+ simple formulas with 1 arbitrary JS formula
  // still evaluate in milliseconds without calling `new Function` 10k times.
  const FAST_CELL_ADD_RE = /^\s*cell\(\s*['"]([A-Z]+\d+)['"]\s*\)\s*([+\-*/])\s*(\d+(?:\.\d+)?)\s*$/;
  const FAST_MRR_RE =
    /^\s*cell\(\s*['"]([A-Z]+\d+)['"]\s*\)\s*\*\s*cell\(\s*['"]([A-Z]+\d+)['"]\s*\)\s*\*\s*\(\s*1\s*-\s*cell\(\s*['"]([A-Z]+\d+)['"]\s*\)\s*\)\s*$/;
  const FAST_CELL_BIN_RE =
    /^\s*cell\(\s*['"]([A-Z]+\d+)['"]\s*\)\s*([+\-*/])\s*cell\(\s*['"]([A-Z]+\d+)['"]\s*\)\s*$/;

  function tryFastEval(raw, cellFn) {
    let m = FAST_CELL_ADD_RE.exec(raw);
    if (m) {
      const a = cellFn(m[1]);
      const b = parseFloat(m[3]);
      const op = m[2];
      const value = op === "+" ? a + b : op === "-" ? a - b : op === "*" ? a * b : a / b;
      return { ok: true, value };
    }
    m = FAST_MRR_RE.exec(raw);
    if (m) {
      return { ok: true, value: cellFn(m[1]) * cellFn(m[2]) * (1 - cellFn(m[3])) };
    }
    m = FAST_CELL_BIN_RE.exec(raw);
    if (m) {
      const a = cellFn(m[1]);
      const b = cellFn(m[3]);
      const op = m[2];
      const value = op === "+" ? a + b : op === "-" ? a - b : op === "*" ? a * b : a / b;
      return { ok: true, value };
    }
    return { ok: false, value: undefined };
  }

  // Resident sheet states keyed by sheetId.
  const sheets = new Map();

  function createSheetState(totalRow) {
    return {
      totalRow: totalRow ?? -1,
      cells: new Map(),
      evalCache: new Map(),
      errors: new Map(),
      deps: new Map(), // formulaKey -> string[]
      revDeps: new Map(), // refKey -> Set<formulaKey>
      rangeDeps: new Map(), // formulaKey -> Array<{r0,r1,c0,c1}>
      dynamicFormulas: new Set(),
      formulaKeys: new Set(),
    };
  }

  function unlinkCellDeps(st, k) {
    const oldDeps = st.deps.get(k);
    if (oldDeps) {
      for (let i = 0; i < oldDeps.length; i++) {
        const rev = st.revDeps.get(oldDeps[i]);
        if (rev) {
          rev.delete(k);
          if (rev.size === 0) st.revDeps.delete(oldDeps[i]);
        }
      }
      st.deps.delete(k);
    }
    st.rangeDeps.delete(k);
    st.dynamicFormulas.delete(k);
    st.formulaKeys.delete(k);
  }

  function setCellRaw(st, k, raw) {
    unlinkCellDeps(st, k);
    if (raw === "" || raw === undefined || raw === null) {
      st.cells.delete(k);
      st.evalCache.delete(k);
      st.errors.delete(k);
      return;
    }
    st.cells.set(k, raw);
    if (st.totalRow > 0 && k === `I${st.totalRow}`) {
      st.evalCache.delete(k);
      st.errors.delete(k);
      return;
    }
    if (!isFormula(raw)) {
      const num = parseNum(raw);
      st.evalCache.set(k, num !== null ? num : raw);
      st.errors.delete(k);
      return;
    }
    st.formulaKeys.add(k);
    if (EXCEL_RE.test(raw) || raw.trim().startsWith("=")) {
      return;
    }
    const { cellDeps, rangeDeps, isDynamic } = extractStaticDeps(raw);
    if (cellDeps.length > 0) {
      st.deps.set(k, cellDeps);
      for (let i = 0; i < cellDeps.length; i++) {
        const rk = cellDeps[i];
        let rev = st.revDeps.get(rk);
        if (!rev) {
          rev = new Set();
          st.revDeps.set(rk, rev);
        }
        rev.add(k);
      }
    }
    if (rangeDeps.length > 0) st.rangeDeps.set(k, rangeDeps);
    if (isDynamic) st.dynamicFormulas.add(k);
  }

  function collectDirtySet(st, seedKeys, full) {
    if (full) {
      return new Set(st.formulaKeys);
    }
    const dirty = new Set();
    const queue = [];

    const enqueue = (k) => {
      if (dirty.has(k)) return;
      dirty.add(k);
      queue.push(k);
    };

    // Any dynamic formula or previously errored formula re-evaluates on patch to stay exact.
    for (const dk of st.dynamicFormulas) enqueue(dk);
    for (const ek of st.errors.keys()) {
      if (st.formulaKeys.has(ek)) enqueue(ek);
    }

    // Track parsed coords of changed keys to check rangeDeps watchers.
    const checkRangeHit = (changedKey) => {
      if (st.rangeDeps.size === 0) return;
      const p = parseKey(changedKey);
      if (!p) return;
      for (const [fk, ranges] of st.rangeDeps.entries()) {
        if (dirty.has(fk)) continue;
        for (let i = 0; i < ranges.length; i++) {
          const rg = ranges[i];
          if (p.row >= rg.r0 && p.row <= rg.r1 && p.col >= rg.c0 && p.col <= rg.c1) {
            enqueue(fk);
            break;
          }
        }
      }
    };

    for (let i = 0; i < seedKeys.length; i++) {
      const sk = seedKeys[i];
      if (st.formulaKeys.has(sk)) enqueue(sk);
      const rev = st.revDeps.get(sk);
      if (rev) {
        for (const dep of rev) enqueue(dep);
      }
      checkRangeHit(sk);
    }

    let qi = 0;
    while (qi < queue.length) {
      const cur = queue[qi++];
      const rev = st.revDeps.get(cur);
      if (rev) {
        for (const dep of rev) enqueue(dep);
      }
      checkRangeHit(cur);
    }
    return dirty;
  }

  // Build evaluation order iteratively (3-color DFS with explicit stack) over `dirtySet` so
  // even a 10,000-deep chain A1 -> A2 -> ... -> A10000 never touches the JS call stack.
  function topoSortDirty(st, dirtySet) {
    const color = new Map(); // 0/absent=unvisited, 1=visiting, 2=done
    const order = [];
    const cycleErrors = new Map();
    const path = [];
    const stack = [];

    const getNeighbors = (k) => {
      const out = [];
      const cd = st.deps.get(k);
      if (cd) {
        for (let i = 0; i < cd.length; i++) {
          if (dirtySet.has(cd[i])) out.push(cd[i]);
        }
      }
      const rgs = st.rangeDeps.get(k);
      if (rgs && dirtySet.size > 0) {
        // Only add dirty formula cells that fall inside this cell's ranges.
        for (let i = 0; i < rgs.length; i++) {
          const rg = rgs[i];
          const area = (rg.r1 - rg.r0 + 1) * (rg.c1 - rg.c0 + 1);
          if (area <= dirtySet.size * 2 && area <= 2000) {
            for (let r = rg.r0; r <= rg.r1; r++) {
              for (let c = rg.c0; c <= rg.c1; c++) {
                const rk = keyOf(c, r);
                if (dirtySet.has(rk)) out.push(rk);
              }
            }
          } else {
            for (const dk of dirtySet) {
              const p = parseKey(dk);
              if (p && p.row >= rg.r0 && p.row <= rg.r1 && p.col >= rg.c0 && p.col <= rg.c1) {
                out.push(dk);
              }
            }
          }
        }
      }
      return out;
    };

    for (const startKey of dirtySet) {
      if (color.get(startKey)) continue;
      color.set(startKey, 1);
      path.push(startKey);
      stack.push({ key: startKey, neighbors: getNeighbors(startKey), idx: 0 });

      while (stack.length > 0) {
        const frame = stack[stack.length - 1];
        if (frame.idx < frame.neighbors.length) {
          const nxt = frame.neighbors[frame.idx++];
          const c = color.get(nxt) || 0;
          if (c === 0) {
            color.set(nxt, 1);
            path.push(nxt);
            stack.push({ key: nxt, neighbors: getNeighbors(nxt), idx: 0 });
          } else if (c === 1) {
            const startIdx = path.indexOf(nxt);
            const cycleNodes = startIdx >= 0 ? path.slice(startIdx) : [nxt];
            const chain = [...cycleNodes, nxt].join(" -> ");
            for (let i = 0; i < cycleNodes.length; i++) {
              if (!cycleErrors.has(cycleNodes[i])) {
                cycleErrors.set(cycleNodes[i], { code: "#CYCLE!", type: "cycle", chain });
              }
            }
          }
        } else {
          stack.pop();
          path.pop();
          color.set(frame.key, 2);
          order.push(frame.key);
        }
      }
    }

    return { order, cycleErrors };
  }

  function evaluateDirty(st, dirtySet) {
    const { order, cycleErrors } = topoSortDirty(st, dirtySet);
    const changedKeys = [];
    const deletedKeys = [];

    // Clear stale cache/errors for dirty formulas before recomputing in topological order.
    for (const k of dirtySet) {
      st.errors.delete(k);
    }
    for (const [ck, err] of cycleErrors.entries()) {
      st.errors.set(ck, err);
      st.evalCache.delete(ck);
      deletedKeys.push(ck);
    }

    const activeEval = new Set();

    const evalOneFormula = (k) => {
      if (st.errors.has(k)) return NaN;
      const raw = st.cells.get(k);
      if (raw === "" || raw === undefined || raw === null) {
        st.evalCache.delete(k);
        return "";
      }
      if (!isFormula(raw)) {
        const num = parseNum(raw);
        const val = num !== null ? num : raw;
        st.evalCache.set(k, val);
        return val;
      }
      if (EXCEL_RE.test(raw) || raw.trim().startsWith("=")) {
        st.errors.set(k, { code: "#NO_EXCEL", type: "excel", message: `Typed ${raw.trim()}` });
        st.evalCache.delete(k);
        deletedKeys.push(k);
        return NaN;
      }
      if (activeEval.has(k)) {
        st.errors.set(k, { code: "#CYCLE!", type: "cycle", chain: `${k} -> ${k}` });
        st.evalCache.delete(k);
        deletedKeys.push(k);
        return NaN;
      }

      activeEval.add(k);
      let result = "";
      try {
        const cellFn = (ref) => {
          const rk = String(ref).toUpperCase().trim();
          if (st.errors.has(rk)) throw new Error(`ERR:${rk}`);
          if (st.evalCache.has(rk)) {
            const v = st.evalCache.get(rk);
            return typeof v === "number" ? v : (parseNum(v) ?? v);
          }
          if (!st.cells.has(rk)) return 0; // the same as in Blood
          const v = evalOneFormula(rk);
          if (st.errors.has(rk)) throw new Error(`ERR:${rk}`);
          return typeof v === "number" ? v : (parseNum(v) ?? v);
        };

        const rangeFn = (rng) => {
          const parts = String(rng).split(":");
          if (parts.length !== 2) return [];
          const a = parseKey(parts[0]);
          const b = parseKey(parts[1]);
          if (!a || !b) return [];
          const arr = [];
          const r0 = Math.min(a.row, b.row);
          const r1 = Math.max(a.row, b.row);
          const c0 = Math.min(a.col, b.col);
          const c1 = Math.max(a.col, b.col);
          const totalCells = (r1 - r0 + 1) * (c1 - c0 + 1);
          if (totalCells > st.cells.size * 4 && totalCells > 10000) {
            const matches = [];
            for (const rk of st.cells.keys()) {
              const p = parseKey(rk);
              if (p && p.row >= r0 && p.row <= r1 && p.col >= c0 && p.col <= c1) {
                matches.push({ rk, row: p.row, col: p.col });
              }
            }
            matches.sort((x, y) => x.row - y.row || x.col - y.col);
            for (let i = 0; i < matches.length; i++) {
              const rk = matches[i].rk;
              if (st.errors.has(rk)) continue;
              const v = st.evalCache.has(rk) ? st.evalCache.get(rk) : evalOneFormula(rk);
              if (st.errors.has(rk)) continue;
              if (v !== "" && v !== undefined) arr.push(typeof v === "number" ? v : v);
            }
            return arr;
          }
          for (let r = r0; r <= r1; r++) {
            for (let c = c0; c <= c1; c++) {
              const rk = keyOf(c, r);
              if (!st.cells.has(rk) || st.errors.has(rk)) continue;
              const v = st.evalCache.has(rk) ? st.evalCache.get(rk) : evalOneFormula(rk);
              if (st.errors.has(rk)) continue;
              if (v !== "" && v !== undefined) arr.push(typeof v === "number" ? v : v);
            }
          }
          return arr;
        };

        const sumFn = (arr) => arr.reduce((a, b) => a + (Number(b) || 0), 0);
        const avgFn = (arr) => {
          const nums = arr.filter((x) => typeof x === "number" && !Number.isNaN(x));
          return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : 0;
        };

        const fast = tryFastEval(raw, cellFn);
        const rawRes = fast.ok ? fast.value : getCompiledFn(raw)(cellFn, rangeFn, sumFn, avgFn);
        if (typeof rawRes === "number" || typeof rawRes === "string" || typeof rawRes === "boolean") {
          result = rawRes;
        } else if (rawRes === null || rawRes === undefined) {
          result = "";
        } else {
          result = String(rawRes);
        }
      } catch (err) {
        if (!st.errors.has(k)) {
          const msg = String(err && err.message ? err.message : err);
          if (msg.startsWith("ERR:")) {
            const dep = msg.slice(4);
            const depErr = st.errors.get(dep);
            if (depErr && depErr.type === "cycle") {
              st.errors.set(k, { code: "#CYCLE!", type: "cycle", chain: depErr.chain });
            } else {
              st.errors.set(k, { code: "#REF!", type: "error", message: msg });
            }
          } else {
            st.errors.set(k, { code: "#ERR!", type: "error", message: msg });
          }
        }
        st.evalCache.delete(k);
        deletedKeys.push(k);
      } finally {
        activeEval.delete(k);
      }

      if (!st.errors.has(k)) {
        st.evalCache.set(k, result);
        changedKeys.push(k);
      }
      return result;
    };

    for (let i = 0; i < order.length; i++) {
      const k = order[i];
      if (st.errors.has(k)) continue;
      evalOneFormula(k);
    }

    return { changedKeys, deletedKeys, dirtyCount: order.length };
  }

  self.addEventListener("message", (ev) => {
    const data = ev.data;
    if (!data || typeof data.id !== "number") return;
    const t0 = _perfNow();
    const op = data.op || "load";
    const sheetId = data.sheetId ?? 0;

    if (op === "patch" && sheets.has(sheetId)) {
      const st = sheets.get(sheetId);
      if (typeof data.totalRow === "number") st.totalRow = data.totalRow;
      const seedKeys = [];
      const evalDelta = [];
      const evalDeletes = [];

      const deletes = data.deletes || [];
      for (let i = 0; i < deletes.length; i++) {
        const k = deletes[i];
        setCellRaw(st, k, "");
        seedKeys.push(k);
        evalDeletes.push(k);
      }

      const upserts = data.upserts || [];
      for (let i = 0; i < upserts.length; i++) {
        const [k, raw] = upserts[i];
        setCellRaw(st, k, raw);
        seedKeys.push(k);
        if (!st.formulaKeys.has(k) && st.evalCache.has(k)) {
          evalDelta.push([k, st.evalCache.get(k)]);
        }
      }

      const dirtySet = collectDirtySet(st, seedKeys, false);
      const { changedKeys, deletedKeys, dirtyCount } = evaluateDirty(st, dirtySet);
      for (let i = 0; i < changedKeys.length; i++) {
        const k = changedKeys[i];
        evalDelta.push([k, st.evalCache.get(k)]);
      }
      for (let i = 0; i < deletedKeys.length; i++) {
        evalDeletes.push(deletedKeys[i]);
      }

      _post({
        id: data.id,
        full: false,
        evalDelta,
        evalDeletes,
        errors: Array.from(st.errors.entries()),
        dirtyCount,
        elapsedMs: Math.max(0.01, _perfNow() - t0),
      });
      return;
    }

    // Full load (initial evaluation or after sandbox respawn).
    const st = createSheetState(data.totalRow ?? -1);
    const entries = data.entries || [];
    for (let i = 0; i < entries.length; i++) {
      setCellRaw(st, entries[i][0], entries[i][1]);
    }
    sheets.set(sheetId, st);

    const dirtySet = collectDirtySet(st, [], true);
    const { dirtyCount } = evaluateDirty(st, dirtySet);

    _post({
      id: data.id,
      full: true,
      evalCache: Array.from(st.evalCache.entries()),
      errors: Array.from(st.errors.entries()),
      dirtyCount,
      elapsedMs: Math.max(0.01, _perfNow() - t0),
    });
  });

  // Signal parent that worker globals have been permanently locked down.
  _post({ type: "ready" });
})();
