// Bloodcells Hardened Dedicated Web Worker for JavaScript Formula DAG Evaluation.
// Security model:
// 1. Runs off-main-thread: no `window`, `document`, `localStorage`, `sessionStorage`, or `cookie`.
// 2. Permanently removes network, storage, channel, and worker-spawning globals before any user
//    formula executes (`configurable: false, writable: false`), leaving no secondary realm to
//    recover them from.
// 3. Captures `postMessage` in a private closure so formulas cannot spoof worker replies.
// 4. Parent enforces a hard execution timeout via `worker.terminate()`, turning infinite loops
//    into `#TIMEOUT!` without freezing the UI thread.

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

  // Also strip sendBeacon / storage / locks from navigator if present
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

  function evaluateSheet(entries, totalRow) {
    const t0 = _perfNow();
    const cells = new Map(entries);
    const evalCache = new Map();
    const errors = new Map();
    const visiting = [];
    const visitingSet = new Set();

    const evalOne = (k) => {
      if (evalCache.has(k)) return evalCache.get(k);
      if (errors.has(k)) return NaN;
      const raw = cells.has(k) ? cells.get(k) : "";
      if (raw === "" || raw === undefined || raw === null) {
        return "";
      }
      if (!isFormula(raw)) {
        const num = parseNum(raw);
        const val = num !== null ? num : raw;
        evalCache.set(k, val);
        return val;
      }
      if (EXCEL_RE.test(raw) || raw.trim().startsWith("=")) {
        errors.set(k, { code: "#NO_EXCEL", type: "excel", message: `Typed ${raw.trim()}` });
        return NaN;
      }
      if (visitingSet.has(k)) {
        const start = visiting.indexOf(k);
        const chain = [...visiting.slice(start), k].join(" -> ");
        errors.set(k, { code: "#CYCLE!", type: "cycle", chain });
        return NaN;
      }
      visiting.push(k);
      visitingSet.add(k);
      let result = "";
      try {
        const cellFn = (ref) => {
          const rk = String(ref).toUpperCase().trim();
          const v = evalOne(rk);
          if (errors.has(rk)) throw new Error(`ERR:${rk}`);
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
          // Fast path for huge sparse ranges: iterate only populated cells inside the rectangle.
          const totalCells = (r1 - r0 + 1) * (c1 - c0 + 1);
          if (totalCells > cells.size * 4 && totalCells > 10000) {
            const matches = [];
            for (const rk of cells.keys()) {
              const p = parseKey(rk);
              if (p && p.row >= r0 && p.row <= r1 && p.col >= c0 && p.col <= c1) {
                matches.push({ rk, row: p.row, col: p.col });
              }
            }
            matches.sort((x, y) => x.row - y.row || x.col - y.col);
            for (const item of matches) {
              const v = evalOne(item.rk);
              if (errors.has(item.rk)) continue;
              if (v !== "") arr.push(typeof v === "number" ? v : v);
            }
            return arr;
          }
          for (let r = r0; r <= r1; r++) {
            for (let c = c0; c <= c1; c++) {
              const rk = keyOf(c, r);
              if (!cells.has(rk)) continue;
              const v = evalOne(rk);
              if (errors.has(rk)) continue;
              if (v !== "") arr.push(typeof v === "number" ? v : v);
            }
          }
          return arr;
        };
        const sumFn = (arr) => arr.reduce((a, b) => a + (Number(b) || 0), 0);
        const avgFn = (arr) => {
          const nums = arr.filter((x) => typeof x === "number" && !Number.isNaN(x));
          return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : 0;
        };
        // Shadow ambient worker handles in addition to frozen self properties.
        const fn = new Function(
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
        const rawRes = fn(cellFn, rangeFn, sumFn, avgFn);
        // Sanitize non-cloneable return types (functions, symbols, etc.)
        if (typeof rawRes === "number" || typeof rawRes === "string" || typeof rawRes === "boolean") {
          result = rawRes;
        } else if (rawRes === null || rawRes === undefined) {
          result = "";
        } else {
          result = String(rawRes);
        }
      } catch (err) {
        if (!errors.has(k)) {
          const msg = String(err && err.message ? err.message : err);
          if (msg.startsWith("ERR:")) {
            const dep = msg.slice(4);
            const depErr = errors.get(dep);
            if (depErr && depErr.type === "cycle") {
              errors.set(k, { code: "#CYCLE!", type: "cycle", chain: depErr.chain });
            } else {
              errors.set(k, { code: "#REF!", type: "error", message: msg });
            }
          } else {
            errors.set(k, { code: "#ERR!", type: "error", message: msg });
          }
        }
      } finally {
        visiting.pop();
        visitingSet.delete(k);
      }
      if (!errors.has(k)) evalCache.set(k, result);
      return result;
    };

    for (const k of cells.keys()) {
      if (totalRow > 0 && k === `I${totalRow}`) continue;
      evalOne(k);
    }

    return {
      evalCache: Array.from(evalCache.entries()),
      errors: Array.from(errors.entries()),
      elapsedMs: Math.max(0.01, _perfNow() - t0),
    };
  }

  self.addEventListener("message", (ev) => {
    const data = ev.data;
    if (!data || typeof data.id !== "number") return;
    const out = evaluateSheet(data.entries || [], data.totalRow ?? -1);
    _post({ id: data.id, ...out });
  });

  _post({ type: "ready" });
})();
