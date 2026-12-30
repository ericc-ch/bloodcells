// Head-to-head spreadsheet calculation engine benchmark harness.
// Runs each (engine, rows) cell in an isolated child process with a strict timeout
// so slow/OOM competitors report honestly instead of hanging the whole suite.
//
// Canonical workload (N rows -> 3*N + 1 live formulas):
//   B(r) = 10 + (r % 90)
//   C(r) = 5 + (r % 45)
//   D(r) = 0.05 * (r % 4)
//   E(r) = B(r) * C(r) * (1 - D(r))
//   F(r) = E(r) + (r > 1 ? F(r-1) : 0)     // full dependency chain through all N rows!
//   G(r) = F(r) / r
//   E(N+1) = SUM(E1:E{N})
//
// Usage:
//   node benchmarks/calc-bench.mjs
//   node benchmarks/calc-bench.mjs --engine=blood-struct --rows=50000

import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { performance } from "node:perf_hooks";
import { HyperFormula } from "hyperformula";
import * as ironcalc from "@ironcalc/wasm";

const WASM_PATH = path.resolve("public/bloodcells.wasm");
const IRONCALC_WASM_PATH = path.resolve("node_modules/@ironcalc/wasm/wasm_bg.wasm");
const OUT_JSON = path.resolve("benchmarks/calc-results.json");
const TIMEOUT_MS = 20000;

const OP_INIT = 1;
const OP_LOAD = 2;
const OP_PATCH = 3;
const OP_CLOSE = 5;
const OP_GET_RANGE = 9;
const OP_LOAD_STRUCT = 10;

function expectedValues(rows, b1Override = null, bLastOverride = null) {
  let sum = 0;
  let f = 0;
  for (let r = 1; r <= rows; r++) {
    let b = 10 + (r % 90);
    if (r === 1 && b1Override !== null) b = b1Override;
    if (r === rows && bLastOverride !== null) b = bLastOverride;
    const c = 5 + (r % 45);
    const d = (r % 4) * 0.05;
    const e = b * c * (1 - d);
    sum += e;
    f += e;
  }
  return { sum, lastF: f };
}

function mb(bytes) {
  return Number((bytes / (1024 * 1024)).toFixed(1));
}
function r2(n) { return Number(n.toFixed(2)); }
function r3(n) { return Number(n.toFixed(3)); }
function gcIfAvail() { if (typeof global.gc === "function") global.gc(); }

async function benchBloodStruct(rows) {
  const bytes = fs.readFileSync(WASM_PATH);
  const mod = await WebAssembly.compile(bytes);
  const inst = await WebAssembly.instantiate(mod, {});
  const ex = inst.exports;
  if (ex.__wasm_call_ctors) ex.__wasm_call_ctors();

  const h = ex.bc_calc(OP_INIT, 0n, 0, 0, 0, 0, 0);
  const inPtr = ex.blood_alloc(128, 16) >>> 0;
  const outPtr = ex.blood_alloc(4096, 16) >>> 0;

  new DataView(ex.memory.buffer, inPtr, 4).setUint32(0, rows, true);
  const t0 = performance.now();
  const n = Number(ex.bc_calc(OP_LOAD_STRUCT, h, 1, inPtr, 4, outPtr, 4096));
  const buildMs = performance.now() - t0;
  const dv = new DataView(ex.memory.buffer, outPtr, n);
  const formulas = dv.getUint32(1, true);
  const sum = dv.getFloat64(9, true);
  const lastF = dv.getFloat64(17, true);
  const wasmMB = mb(ex.memory.buffer.byteLength);

  const enc = new TextEncoder();
  const patchCell = (row, col, text) => {
    const sb = enc.encode(text);
    const pbuf = new Uint8Array(16 + sb.length);
    const pdv = new DataView(pbuf.buffer);
    pdv.setUint32(0, rows + 1, true);
    pdv.setUint32(4, 1, true);
    pdv.setUint32(8, row, true);
    pdv.setUint16(12, col, true);
    pdv.setUint16(14, sb.length, true);
    pbuf.set(sb, 16);
    new Uint8Array(ex.memory.buffer, inPtr, pbuf.length).set(pbuf);
    const pt0 = performance.now();
    const pn = Number(ex.bc_calc(OP_PATCH, h, 1, inPtr, pbuf.length, outPtr, 4096));
    const dt = performance.now() - pt0;
    const dirty = new DataView(ex.memory.buffer, outPtr, pn).getUint32(5, true);
    return { dt, dirty };
  };

  const readNum = (row, col) => {
    const rdv = new DataView(ex.memory.buffer, inPtr, 12);
    rdv.setUint32(0, row, true);
    rdv.setUint32(4, row, true);
    rdv.setUint16(8, col, true);
    rdv.setUint16(10, col, true);
    const rn = Number(ex.bc_calc(OP_GET_RANGE, h, 0, inPtr, 12, outPtr, 4096));
    return new DataView(ex.memory.buffer, outPtr, rn).getFloat64(11, true);
  };

  const root = patchCell(1, 1, "99");
  const rootSum = readNum(rows + 1, 4);
  const rootF = readNum(rows, 5);
  const leaf = patchCell(rows, 1, "99");
  const leafSum = readNum(rows + 1, 4);
  const leafF = readNum(rows, 5);
  ex.bc_calc(OP_CLOSE, h, 0, 0, 0, 0, 0);

  const exp0 = expectedValues(rows);
  const expRoot = expectedValues(rows, 99, null);
  const expLeaf = expectedValues(rows, 99, 99);
  const exact =
    Math.abs(sum - exp0.sum) < 1e-3 &&
    Math.abs(lastF - exp0.lastF) < 1e-3 &&
    Math.abs(rootSum - expRoot.sum) < 1e-3 &&
    Math.abs(rootF - expRoot.lastF) < 1e-3 &&
    Math.abs(leafSum - expLeaf.sum) < 1e-3 &&
    Math.abs(leafF - expLeaf.lastF) < 1e-3;

  return {
    engine: "Blood WASM (OP_LOAD_STRUCT)",
    rows, formulas,
    buildMs: r2(buildMs),
    rootEditMs: r2(root.dt),
    rootDirty: root.dirty,
    leafEditMs: r3(leaf.dt),
    leafDirty: leaf.dirty,
    memMB: wasmMB,
    exact,
  };
}

async function benchBloodTextLoad(rows) {
  const bytes = fs.readFileSync(WASM_PATH);
  const mod = await WebAssembly.compile(bytes);
  const inst = await WebAssembly.instantiate(mod, {});
  const ex = inst.exports;
  if (ex.__wasm_call_ctors) ex.__wasm_call_ctors();

  const h = ex.bc_calc(OP_INIT, 0n, 0, 0, 0, 0, 0);
  const enc = new TextEncoder();
  const recBytes = [];
  let totalBytes = 8;
  const push = (row, col, str) => {
    const b = enc.encode(str);
    recBytes.push(row, col, b);
    totalBytes += 8 + b.byteLength;
  };
  for (let r = 1; r <= rows; r++) {
    push(r, 1, String(10 + (r % 90)));
    push(r, 2, String(5 + (r % 45)));
    push(r, 3, String(((r % 4) * 5) / 100));
    push(r, 4, `cell("B${r}") * cell("C${r}") * (1 - cell("D${r}"))`);
    push(r, 5, r === 1 ? `cell("E1")` : `cell("E${r}") + cell("F${r - 1}")`);
    push(r, 6, `cell("F${r}") / ${r}`);
  }
  push(rows + 1, 4, `sum(range("E1:E${rows}"))`);

  const payload = new Uint8Array(totalBytes);
  const dv = new DataView(payload.buffer);
  dv.setUint32(0, rows + 1, true);
  dv.setUint32(4, recBytes.length / 3, true);
  let p = 8;
  for (let i = 0; i < recBytes.length; i += 3) {
    const row = recBytes[i], col = recBytes[i + 1], b = recBytes[i + 2];
    dv.setUint32(p, row, true); dv.setUint16(p + 4, col, true); dv.setUint16(p + 6, b.byteLength, true);
    p += 8; payload.set(b, p); p += b.byteLength;
  }

  const inPtr = ex.blood_alloc(payload.byteLength, 16) >>> 0;
  const outPtr = ex.blood_alloc(4096, 16) >>> 0;
  new Uint8Array(ex.memory.buffer, inPtr, payload.byteLength).set(payload);

  const t0 = performance.now();
  const n = Number(ex.bc_calc(OP_LOAD, h, 1, inPtr, payload.byteLength, outPtr, 4096));
  const buildMs = performance.now() - t0;
  const odv = new DataView(ex.memory.buffer, outPtr, n);
  const formulas = odv.getUint32(1, true);
  const wasmMB = mb(ex.memory.buffer.byteLength);

  const patchCell = (row, col, text) => {
    const sb = enc.encode(text);
    const pbuf = new Uint8Array(16 + sb.length);
    const pdv = new DataView(pbuf.buffer);
    pdv.setUint32(0, rows + 1, true); pdv.setUint32(4, 1, true);
    pdv.setUint32(8, row, true); pdv.setUint16(12, col, true); pdv.setUint16(14, sb.length, true);
    pbuf.set(sb, 16);
    new Uint8Array(ex.memory.buffer, inPtr, pbuf.length).set(pbuf);
    const pt0 = performance.now();
    const pn = Number(ex.bc_calc(OP_PATCH, h, 1, inPtr, pbuf.length, outPtr, 4096));
    const dt = performance.now() - pt0;
    return { dt, dirty: new DataView(ex.memory.buffer, outPtr, pn).getUint32(5, true) };
  };
  const readNum = (row, col) => {
    const rdv = new DataView(ex.memory.buffer, inPtr, 12);
    rdv.setUint32(0, row, true); rdv.setUint32(4, row, true);
    rdv.setUint16(8, col, true); rdv.setUint16(10, col, true);
    const rn = Number(ex.bc_calc(OP_GET_RANGE, h, 0, inPtr, 12, outPtr, 4096));
    return new DataView(ex.memory.buffer, outPtr, rn).getFloat64(11, true);
  };

  const sum0 = readNum(rows + 1, 4);
  const root = patchCell(1, 1, "99");
  const leaf = patchCell(rows, 1, "99");
  const leafSum = readNum(rows + 1, 4);
  ex.bc_calc(OP_CLOSE, h, 0, 0, 0, 0, 0);

  const exp0 = expectedValues(rows);
  const expLeaf = expectedValues(rows, 99, 99);
  return {
    engine: "Blood WASM (text OP_LOAD)",
    rows, formulas,
    buildMs: r2(buildMs),
    rootEditMs: r2(root.dt),
    rootDirty: root.dirty,
    leafEditMs: r3(leaf.dt),
    leafDirty: leaf.dirty,
    memMB: wasmMB,
    exact: Math.abs(sum0 - exp0.sum) < 1e-3 && Math.abs(leafSum - expLeaf.sum) < 1e-3,
  };
}

function benchTypedArrayJs(rows) {
  gcIfAvail();
  const t0 = performance.now();
  const B = new Float64Array(rows + 1);
  const C = new Float64Array(rows + 1);
  const D = new Float64Array(rows + 1);
  const E = new Float64Array(rows + 1);
  const F = new Float64Array(rows + 1);
  const G = new Float64Array(rows + 1);
  let sum = 0;
  let prevF = 0;
  for (let r = 1; r <= rows; r++) {
    const b = 10 + (r % 90), c = 5 + (r % 45), d = (r % 4) * 0.05;
    B[r] = b; C[r] = c; D[r] = d;
    const e = b * c * (1 - d);
    E[r] = e; prevF += e; F[r] = prevF; G[r] = prevF / r; sum += e;
  }
  const buildMs = performance.now() - t0;
  const memMB = mb(B.byteLength * 6);

  const rt0 = performance.now();
  const oldE1 = E[1];
  B[1] = 99; E[1] = B[1] * C[1] * (1 - D[1]); sum += E[1] - oldE1;
  let runF = 0;
  for (let r = 1; r <= rows; r++) { runF += E[r]; F[r] = runF; G[r] = runF / r; }
  const rootEditMs = performance.now() - rt0;

  const lt0 = performance.now();
  const oldEn = E[rows];
  B[rows] = 99; E[rows] = B[rows] * C[rows] * (1 - D[rows]); sum += E[rows] - oldEn;
  F[rows] = F[rows - 1] + E[rows]; G[rows] = F[rows] / rows;
  const leafEditMs = performance.now() - lt0;

  const expLeaf = expectedValues(rows, 99, 99);
  return {
    engine: "Typed-Array JS (baseline)",
    rows, formulas: rows * 3 + 1,
    buildMs: r2(buildMs),
    rootEditMs: r2(rootEditMs),
    rootDirty: rows * 2 + 2,
    leafEditMs: r3(leafEditMs),
    leafDirty: 4,
    memMB,
    exact: Math.abs(sum - expLeaf.sum) < 1e-3 && Math.abs(F[rows] - expLeaf.lastF) < 1e-3,
  };
}

function benchHyperFormula(rows) {
  gcIfAvail();
  const mem0 = process.memoryUsage().heapUsed;
  const data = new Array(rows + 1);
  for (let r = 1; r <= rows; r++) {
    data[r - 1] = [
      null,
      10 + (r % 90),
      5 + (r % 45),
      (r % 4) * 0.05,
      `=B${r}*C${r}*(1-D${r})`,
      r === 1 ? `=E1` : `=E${r}+F${r - 1}`,
      `=F${r}/${r}`,
    ];
  }
  data[rows] = [null, null, null, null, `=SUM(E1:E${rows})`, null, null];

  const t0 = performance.now();
  const hf = HyperFormula.buildFromArray(data, {
    licenseKey: "internal-use-in-handsontable",
    maxRows: rows + 10,
  });
  const buildMs = performance.now() - t0;
  const sum0 = Number(hf.getCellValue({ sheet: 0, row: rows, col: 4 }));
  const memMB = mb(Math.max(0, process.memoryUsage().heapUsed - mem0));

  const rt0 = performance.now();
  hf.setCellContents({ sheet: 0, row: 0, col: 1 }, [[99]]);
  const rootEditMs = performance.now() - rt0;

  const lt0 = performance.now();
  hf.setCellContents({ sheet: 0, row: rows - 1, col: 1 }, [[99]]);
  const leafEditMs = performance.now() - lt0;
  const leafSum = Number(hf.getCellValue({ sheet: 0, row: rows, col: 4 }));
  hf.destroy();

  const exp0 = expectedValues(rows);
  const expLeaf = expectedValues(rows, 99, 99);
  return {
    engine: "HyperFormula 4.0.0 (JS)",
    rows, formulas: rows * 3 + 1,
    buildMs: r2(buildMs),
    rootEditMs: r2(rootEditMs),
    rootDirty: rows * 2 + 2,
    leafEditMs: r3(leafEditMs),
    leafDirty: 4,
    memMB,
    exact: Math.abs(sum0 - exp0.sum) < 1e-3 && Math.abs(leafSum - expLeaf.sum) < 1e-3,
  };
}

function benchIronCalc(rows) {
  const wasmBytes = fs.readFileSync(IRONCALC_WASM_PATH);
  ironcalc.initSync({ module: wasmBytes });
  gcIfAvail();
  const mem0 = process.memoryUsage().heapUsed;
  const model = new ironcalc.Model("bench", "en", "UTC", "en");

  const t0 = performance.now();
  for (let r = 1; r <= rows; r++) {
    model.setUserInput(0, r, 2, String(10 + (r % 90)));
    model.setUserInput(0, r, 3, String(5 + (r % 45)));
    model.setUserInput(0, r, 4, String((r % 4) * 0.05));
    model.setUserInput(0, r, 5, `=B${r}*C${r}*(1-D${r})`);
    model.setUserInput(0, r, 6, r === 1 ? "=E1" : `=E${r}+F${r - 1}`);
    model.setUserInput(0, r, 7, `=F${r}/${r}`);
  }
  model.setUserInput(0, rows + 1, 5, `=SUM(E1:E${rows})`);
  model.evaluate();
  const buildMs = performance.now() - t0;
  const sum0 = Number(model.getFormattedCellValue(0, rows + 1, 5).replace(/,/g, ""));

  const rt0 = performance.now();
  model.setUserInput(0, 1, 2, "99");
  model.evaluate();
  const rootEditMs = performance.now() - rt0;

  const lt0 = performance.now();
  model.setUserInput(0, rows, 2, "99");
  model.evaluate();
  const leafEditMs = performance.now() - lt0;
  const leafSum = Number(model.getFormattedCellValue(0, rows + 1, 5).replace(/,/g, ""));
  const memMB = mb(Math.max(0, process.memoryUsage().heapUsed - mem0));
  if (typeof model.free === "function") model.free();

  const exp0 = expectedValues(rows);
  const expLeaf = expectedValues(rows, 99, 99);
  return {
    engine: "IronCalc 0.10.0 (Rust/WASM)",
    rows, formulas: rows * 3 + 1,
    buildMs: r2(buildMs),
    rootEditMs: r2(rootEditMs),
    rootDirty: rows * 2 + 2,
    leafEditMs: r3(leafEditMs),
    leafDirty: 4,
    memMB,
    exact: Math.abs(sum0 - exp0.sum) < 1e-1 && Math.abs(leafSum - expLeaf.sum) < 1e-1,
  };
}

const SINGLE_ENGINES = {
  "blood-struct": benchBloodStruct,
  "blood-text": benchBloodTextLoad,
  "typed-js": benchTypedArrayJs,
  "hyperformula": benchHyperFormula,
  "ironcalc": benchIronCalc,
};

const ENGINE_LABELS = {
  "blood-struct": "Blood WASM (OP_LOAD_STRUCT)",
  "blood-text": "Blood WASM (text OP_LOAD)",
  "typed-js": "Typed-Array JS (baseline)",
  "hyperformula": "HyperFormula 4.0.0 (JS)",
  "ironcalc": "IronCalc 0.10.0 (Rust/WASM)",
};

function printTable(results) {
  console.log("\n| Engine | Rows | Formulas | Build (ms) | Root Edit B1 (ms) | Leaf Edit (ms) | Mem (MB) | Exact |");
  console.log("|---|---:|---:|---:|---:|---:|---:|:---:|");
  for (const r of results) {
    if (r.skipped) {
      console.log(`| ${r.engine} | ${r.rows.toLocaleString()} | ${(r.rows * 3 + 1).toLocaleString()} | ${r.reason} | — | — | — | — |`);
    } else {
      console.log(
        `| ${r.engine} | ${r.rows.toLocaleString()} | ${r.formulas.toLocaleString()} | ${r.buildMs} | ${r.rootEditMs} | ${r.leafEditMs} | ${r.memMB} | ${r.exact ? "yes" : "NO"} |`,
      );
    }
  }
}

async function main() {
  const args = Object.fromEntries(
    process.argv.slice(2).map((a) => {
      const [k, v] = a.replace(/^--/, "").split("=");
      return [k, v];
    }),
  );

  // Worker mode: run exactly one (engine, rows) and emit JSON on stdout
  if (args.engine && args.rows) {
    const fn = SINGLE_ENGINES[args.engine];
    if (!fn) throw new Error(`Unknown engine: ${args.engine}`);
    const res = await fn(Number(args.rows));
    process.stdout.write(`__BENCH_JSON__${JSON.stringify(res)}\n`);
    return;
  }

  const plan = [
    ["blood-struct", 50000],
    ["blood-text", 50000],
    ["typed-js", 50000],
    ["hyperformula", 50000],
    ["ironcalc", 50000],
    ["blood-struct", 150000],
    ["blood-text", 150000],
    ["typed-js", 150000],
    ["hyperformula", 10000],
    ["ironcalc", 10000],
    ["blood-struct", 500000],
    ["typed-js", 500000],
  ];

  console.log("=== Bloodcells Head-to-Head Calc Engine Benchmark (isolated 20s timeout per run) ===");
  const results = [];
  for (const [eng, rows] of plan) {
    const label = ENGINE_LABELS[eng];
    const t0 = performance.now();
    const child = spawnSync(
      process.execPath,
      ["--expose-gc", "--max-old-space-size=3072", "benchmarks/calc-bench.mjs", `--engine=${eng}`, `--rows=${rows}`],
      { timeout: TIMEOUT_MS, encoding: "utf8" },
    );
    const marker = "__BENCH_JSON__";
    const line = (child.stdout || "").split("\n").find((l) => l.startsWith(marker));
    if (line) {
      const rec = JSON.parse(line.slice(marker.length));
      results.push(rec);
      console.log(`  ok  ${label} @ ${rows.toLocaleString()} -> build=${rec.buildMs}ms root=${rec.rootEditMs}ms leaf=${rec.leafEditMs}ms mem=${rec.memMB}MB exact=${rec.exact}`);
    } else if (child.error?.code === "ETIMEDOUT") {
      results.push({ engine: label, rows, skipped: true, reason: `timeout (>${TIMEOUT_MS / 1000}s)` });
      console.log(`  TIMEOUT ${label} @ ${rows.toLocaleString()} (>${TIMEOUT_MS / 1000}s)`);
    } else {
      const msg = ((child.stderr || child.error?.message || "failed").trim().split("\n").pop() || "failed").slice(0, 80);
      results.push({ engine: label, rows, skipped: true, reason: `err: ${msg}` });
      console.log(`  ERR ${label} @ ${rows.toLocaleString()}: ${msg} (${Math.round(performance.now() - t0)}ms)`);
    }
  }

  printTable(results);
  fs.writeFileSync(OUT_JSON, JSON.stringify({ timestamp: new Date().toISOString(), results }, null, 2));
  console.log(`\nSaved ${OUT_JSON}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
