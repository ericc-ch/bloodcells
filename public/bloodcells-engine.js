// Bloodcells Sparse JS-Formula DAG Engine & Virtualized Grid
// Pure ES module — zero React, zero frameworks. Paired with the Blood 0.0.26 blood-web v4 WASM shell.
// Communicates bidirectionally via window.__bw_caps.canvas2d (WASM -> JS) and #bc-sync-input (JS -> WASM).
// Supports 3 renderers: "canvas" (default DPR-scaled Canvas2D), "blood-bwc2" (Blood web.Canvas2d BWC2 v1), "dom" (keyed DOM).
// All workbook mutations route through commitOp() -> sync-log.js for drop-in future blood-web pkg/sync integration.
import { createSyncLog, OP_TYPES } from "./sync-log.js";
import { BloodcellsCollab, parseRoomHash, parseSnapshotHash } from "./bc-collab.js";

const COLS = 12; // A..L
const COL_LETTERS = Array.from({ length: COLS }, (_, i) => String.fromCharCode(65 + i));
const DEFAULT_WIDTHS = [200, 92, 116, 100, 140, 112, 120, 104, 240, 120, 120, 120];
const ROW_HDR_W = 48;
const ROW_H = 32;
const COL_HDR_H = 28;
const MIN_VISIBLE_ROWS = 22;
const MAX_GRID_ROWS = 1000000;
const REF_COLORS = [
  { border: "#2563EB", bg: "#EFF6FF" }, // ref 1 (B2)
  { border: "#B45309", bg: "#FFFBEB" }, // ref 2 (C2)
  { border: "#CFCFCF", bg: "#E8E8E8" }, // ref 3 (D2)
];
const EXCEL_RE = /^\s*=\s*(SUM|AVG|AVERAGE|COUNT|COUNTA|IF|VLOOKUP|HLOOKUP|INDEX|MATCH|MIN|MAX|ROUND|CONCAT|LEFT|RIGHT|MID|LEN|SUMIF|COUNTIF|XLOOKUP)\s*\(/i;
const CELL_REF_RE = /\bcell\s*\(\s*['"]([A-Z]+\d+)['"]\s*\)/gi;
const RANGE_REF_RE = /\brange\s*\(\s*['"]([A-Z]+\d+)\s*:\s*([A-Z]+\d+)['"]\s*\)/gi;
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

function shiftFormulaRows(expr, delta) {
  if (!delta) return expr;
  return expr.replace(/(['"])([A-Z]+)(\d+)(?::([A-Z]+)(\d+))?\1/gi, (full, q, c1, r1, c2, r2) => {
    const nr1 = Math.max(1, parseInt(r1, 10) + delta);
    if (c2 && r2) {
      const nr2 = Math.max(1, parseInt(r2, 10) + delta);
      return `${q}${c1.toUpperCase()}${nr1}:${c2.toUpperCase()}${nr2}${q}`;
    }
    return `${q}${c1.toUpperCase()}${nr1}${q}`;
  });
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

function extractDeps(raw) {
  if (typeof raw !== "string") return [];
  const seen = new Set();
  const ordered = [];
  let m;
  CELL_REF_RE.lastIndex = 0;
  while ((m = CELL_REF_RE.exec(raw)) !== null) {
    const ref = m[1].toUpperCase();
    if (!seen.has(ref)) {
      seen.add(ref);
      ordered.push(ref);
    }
  }
  RANGE_REF_RE.lastIndex = 0;
  while ((m = RANGE_REF_RE.exec(raw)) !== null) {
    const a = parseKey(m[1]);
    const b = parseKey(m[2]);
    if (!a || !b) continue;
    const r0 = Math.min(a.row, b.row);
    const r1 = Math.max(a.row, b.row);
    const c0 = Math.min(a.col, b.col);
    const c1 = Math.max(a.col, b.col);
    if ((r1 - r0 + 1) * (c1 - c0 + 1) > 200) continue;
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        const ref = keyOf(c, r);
        if (!seen.has(ref)) {
          seen.add(ref);
          ordered.push(ref);
        }
      }
    }
  }
  return ordered;
}

function fmtCurrency(v, decimals = 2) {
  return "$" + v.toLocaleString("en-US", { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
}

function fmtPercent(v, decimals = 1, signed = false) {
  const pct = (v * 100).toFixed(decimals);
  return (signed && v > 0 ? "+" : "") + pct + "%";
}

let _nextSheetId = 1;

function createSheetRuntimeFields() {
  return {
    id: _nextSheetId++,
    dirtyKeys: new Set(),
    wasmHandle: 0n,
    wasmSynced: false,
    workerSyncedGen: 0,
    lastEvalEngine: "blood-wasm",
    lastDirtyCount: 0,
    lastEvalMode: "load",
  };
}

function createQ4Sheet() {
  const cells = new Map();
  const formats = new Map();
  const styles = new Map();
  const headers = ["Account", "Seats", "Unit price", "Discount", "Net MRR", "YoY", "Renewal", "Status", "Notes"];
  headers.forEach((h, i) => {
    cells.set(keyOf(i, 1), h);
    styles.set(keyOf(i, 1), { bold: true });
  });

  const rows = [
    ["Northstar Labs", "48", "120", "0.10", 'cell("B2") * cell("C2") * (1 - cell("D2"))', "0.242", "2027-03-15", "Active", ""],
    ["Kestrel Freight", "120", "95", "0.15", 'cell("B3") * cell("C3") * (1 - cell("D3"))', "0.185", "2027-01-28", "Active", "Volume tier"],
    ["Harbor Health", "32", "140", "0.05", 'cell("B4") * cell("C4") * (1 - cell("D4"))', "0.31", "2027-04-02", "Active", "Annual prepay"],
    ["Redwood Robotics", "85", "110", "0.12", 'cell("B5") * cell("C5") * (1 - cell("D5"))', "0.148", "2027-02-11", "Renewing", "Confirm seat delta"],
    ["Solstice Energy", "16", "150", "0", 'cell("B6") * cell("C6") * (1 - cell("D6"))', "0.064", "2027-06-30", "Active", "Standard"],
    ["Monarch Bio", "64", "130", "0.08", 'cell("B7") * cell("C7") * (1 - cell("D7"))', "0.412", "2027-05-19", "Active", "Q1 expansion"],
    ["Cobalt Security", "24", "160", "0.05", 'cell("B8") * cell("C8") * (1 - cell("D8"))', "0.221", "2027-03-04", "Active", "Enterprise add-on"],
    ["Fieldline Survey", "40", "90", "0.10", 'cell("B9") * cell("C9") * (1 - cell("D9"))', "-0.023", "2027-01-12", "At risk", "Follow up"],
    ["Banyan Commerce", "52", "105", "0.07", 'cell("B10") * cell("C10") * (1 - cell("D10"))', "0.197", "2027-07-08", "Active", ""],
    ["Vesper Cloud", "96", "100", "0.15", 'cell("B11") * cell("C11") * (1 - cell("D11"))', "0.276", "2027-02-25", "Active", "Multi-year"],
  ];

  rows.forEach((r, idx) => {
    const rn = idx + 2;
    r.forEach((val, ci) => {
      if (val !== "") cells.set(keyOf(ci, rn), val);
    });
    formats.set(`C${rn}`, { type: "currency", decimals: 2 });
    formats.set(`D${rn}`, { type: "percent", decimals: 0 });
    formats.set(`E${rn}`, { type: "currency", decimals: 2 });
    formats.set(`F${rn}`, { type: "percent", decimals: 1, signed: true });
    styles.set(`I${rn}`, { muted: true });
  });

  // Total summary row (Row 12)
  cells.set("A12", "Total");
  cells.set("B12", 'range("B2:B11").reduce((a, b) => a + b, 0)');
  cells.set("C12", 'avg(range("C2:C11"))');
  cells.set("D12", 'avg(range("D2:D11"))');
  cells.set("E12", 'range("E2:E11").reduce((a, b) => a + b, 0)');
  cells.set("F12", 'avg(range("F2:F11"))');
  cells.set("G12", 'range("A2:A11").length + " accounts"');
  cells.set("H12", 'range("H2:H11").filter(x => x === "Active").length + " active"');
  cells.set("I12", "range('E2:E11').reduce(...)");
  formats.set("C12", { type: "currency", decimals: 2 });
  formats.set("D12", { type: "percent", decimals: 1 });
  formats.set("E12", { type: "currency", decimals: 2 });
  formats.set("F12", { type: "percent", decimals: 1, signed: true });
  for (let c = 0; c < 9; c++) styles.set(keyOf(c, 12), { bold: true });
  styles.set("I12", { bold: true, muted: true, mono: true });

  return {
    name: "Q4_Metrics",
    cells,
    formats,
    styles,
    rowCount: 19,
    virtualRows: 0,
    virtualGen: null,
    totalRow: 12,
    activeCell: "E2",
    widths: [...DEFAULT_WIDTHS],
    showImportCard: false,
    fillPreview: null,
    revertedBackup: null,
    sortCol: -1,
    sortAsc: true,
    filterActive: false,
    showGridlines: true,
    zoom: 1,
    evalCache: new Map(),
    errors: new Map(),
    lastEvalMs: 0.04,
    ...createSheetRuntimeFields(),
  };
}

function createCohortsSheet() {
  const cells = new Map();
  const formats = new Map();
  const styles = new Map();
  const headers = ["Cohort", "Accounts", "M1", "M2", "M3", "M6", "M12", "NRR", "Segment"];
  headers.forEach((h, i) => {
    cells.set(keyOf(i, 1), h);
    styles.set(keyOf(i, 1), { bold: true });
  });
  const rows = [
    ["2025-Q1", "42", "0.98", "0.96", "0.95", "0.93", "0.91", "1.18", "Enterprise"],
    ["2025-Q2", "58", "0.97", "0.95", "0.94", "0.92", "0.89", "1.14", "Mid-Market"],
    ["2025-Q3", "64", "0.99", "0.97", "0.96", "0.94", "0.92", "1.22", "Enterprise"],
    ["2025-Q4", "71", "0.96", "0.94", "0.92", "0.90", "0.88", "1.09", "Self-Serve"],
    ["2026-Q1", "85", "0.98", "0.96", "0.95", "0.93", "0.91", "1.16", "Mid-Market"],
  ];
  rows.forEach((r, idx) => {
    const rn = idx + 2;
    r.forEach((v, ci) => cells.set(keyOf(ci, rn), v));
    for (let c = 2; c <= 7; c++) formats.set(keyOf(c, rn), { type: "percent", decimals: 0 });
    styles.set(`I${rn}`, { muted: true });
  });
  cells.set("A7", "Weighted Avg");
  cells.set("B7", 'range("B2:B6").reduce((a, b) => a + b, 0)');
  cells.set("C7", 'avg(range("C2:C6"))');
  cells.set("D7", 'avg(range("D2:D6"))');
  cells.set("E7", 'avg(range("E2:E6"))');
  cells.set("F7", 'avg(range("F2:F6"))');
  cells.set("G7", 'avg(range("G2:G6"))');
  cells.set("H7", 'avg(range("H2:H6"))');
  cells.set("I7", "live DAG summary");
  for (let c = 0; c < 9; c++) styles.set(keyOf(c, 7), { bold: true });
  for (let c = 2; c <= 7; c++) formats.set(keyOf(c, 7), { type: "percent", decimals: 1 });
  styles.set("I7", { bold: true, muted: true, mono: true });

  return {
    name: "Cohorts",
    cells,
    formats,
    styles,
    rowCount: 19,
    virtualRows: 0,
    virtualGen: null,
    totalRow: 7,
    activeCell: "H2",
    widths: [...DEFAULT_WIDTHS],
    showImportCard: false,
    fillPreview: null,
    revertedBackup: null,
    sortCol: -1,
    sortAsc: true,
    filterActive: false,
    showGridlines: true,
    zoom: 1,
    evalCache: new Map(),
    errors: new Map(),
    lastEvalMs: 0.02,
    ...createSheetRuntimeFields(),
  };
}

function createEmptySheet(name = "Raw_Import") {
  return {
    name,
    cells: new Map(),
    formats: new Map(),
    styles: new Map(),
    rowCount: 19,
    virtualRows: 0,
    virtualGen: null,
    totalRow: -1,
    activeCell: "A1",
    widths: [...DEFAULT_WIDTHS],
    showImportCard: true,
    fillPreview: null,
    revertedBackup: null,
    sortCol: -1,
    sortAsc: true,
    filterActive: false,
    showGridlines: true,
    zoom: 1,
    evalCache: new Map(),
    errors: new Map(),
    lastEvalMs: 0,
    ...createSheetRuntimeFields(),
  };
}

function parseDelimited(text) {
  const lines = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n").filter((l) => l.length > 0);
  if (!lines.length) return [];
  const delim = lines[0].includes("\t") && !lines[0].includes(",") ? "\t" : ",";
  return lines.map((line) => {
    const out = [];
    let cur = "";
    let inQ = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (inQ) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i++;
        } else if (ch === '"') {
          inQ = false;
        } else cur += ch;
      } else if (ch === '"') {
        inQ = true;
      } else if (ch === delim) {
        out.push(cur);
        cur = "";
      } else cur += ch;
    }
    out.push(cur);
    return out;
  });
}

function csvEscape(v) {
  const s = String(v ?? "");
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function makeSample50kRow(row) {
  if (row === 1) return ["Account", "Seats", "Unit price", "Discount", "Net MRR", "YoY", "Renewal", "Status", "Notes"];
  const idx = row - 2;
  const prefixes = ["Northstar", "Kestrel", "Harbor", "Redwood", "Solstice", "Monarch", "Cobalt", "Fieldline", "Banyan", "Vesper", "Helios", "Cinder"];
  const suffixes = ["Labs", "Freight", "Health", "Robotics", "Energy", "Bio", "Security", "Survey", "Commerce", "Cloud", "Systems", "Data"];
  const statuses = ["Active", "Active", "Active", "Active", "Renewing", "At risk"];
  const notes = ["", "Volume tier", "Annual prepay", "Multi-year", "Q1 expansion", "Standard"];
  const seats = 12 + ((idx * 37) % 240);
  const price = 75 + ((idx * 19) % 125);
  const disc = ((idx * 7) % 20) / 100;
  const mrr = seats * price * (1 - disc);
  const yoy = ((idx * 13) % 55 - 8) / 100;
  const month = String(1 + (idx % 12)).padStart(2, "0");
  const day = String(1 + (idx % 28)).padStart(2, "0");
  return [
    `${prefixes[idx % prefixes.length]} ${suffixes[Math.floor(idx / prefixes.length) % suffixes.length]} #${idx + 1}`,
    String(seats),
    fmtCurrency(price),
    `${Math.round(disc * 100)}%`,
    fmtCurrency(mrr),
    `${yoy > 0 ? "+" : ""}${(yoy * 100).toFixed(1)}%`,
    `2027-${month}-${day}`,
    statuses[idx % statuses.length],
    notes[idx % notes.length],
  ];
}

const CALC_OP = { INIT: 1, LOAD: 2, PATCH: 3, READ: 4, CLOSE: 5, PARSE_CSV: 6, EXPORT_CSV: 7, SORT_ROWS: 8, GET_RANGE: 9, LOAD_STRUCT: 10, BENCH_INFO: 11 };
const CALC_ERR_TYPES = {
  1: { code: "#CYCLE!", type: "cycle" },
  2: { code: "#NO_EXCEL", type: "excel" },
  3: { code: "#REF!", type: "ref" },
  4: { code: "#ERR!", type: "eval" },
};

class BloodCalcBridge {
  constructor(exports) {
    this.ex = exports;
    this.enc = new TextEncoder();
    this.dec = new TextDecoder("utf-8", { ignoreBOM: true });
    this.inCap = 65536;
    this.inPtr = exports.blood_alloc(this.inCap, 16) >>> 0;
    this.outCap = 65536;
    this.outPtr = exports.blood_alloc(this.outCap, 16) >>> 0;
  }

  static async init(wasmUrl) {
    const resp = await fetch(wasmUrl);
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const ct = resp.headers?.get?.("content-type") || "";
    let mod;
    if (typeof WebAssembly.compileStreaming === "function" && ct.includes("application/wasm")) {
      try {
        mod = await WebAssembly.compileStreaming(resp);
      } catch {
        const ab = await (await fetch(wasmUrl)).arrayBuffer();
        mod = await WebAssembly.compile(ab);
      }
    } else {
      const ab = await resp.arrayBuffer();
      mod = await WebAssembly.compile(ab);
    }
    const inst = await WebAssembly.instantiate(mod, {});
    const ex = inst.exports;
    if (typeof ex.__wasm_call_ctors === "function") ex.__wasm_call_ctors();
    if (typeof ex.bc_calc !== "function") throw new Error("Missing bc_calc export");
    return new BloodCalcBridge(ex);
  }

  ensureIn(size) {
    if (size <= this.inCap) return;
    if (this.inPtr) this.ex.blood_free(this.inPtr, this.inCap);
    this.inCap = Math.max(size, this.inCap * 2);
    this.inPtr = this.ex.blood_alloc(this.inCap, 16) >>> 0;
  }

  ensureOut(size) {
    if (size <= this.outCap) return;
    if (this.outPtr) this.ex.blood_free(this.outPtr, this.outCap);
    this.outCap = Math.max(size, this.outCap * 2);
    this.outPtr = this.ex.blood_alloc(this.outCap, 16) >>> 0;
  }

  openSheet() {
    return this.ex.bc_calc(CALC_OP.INIT, 0n, 0, 0, 0, 0, 0);
  }

  closeSheet(handle) {
    if (!handle) return;
    try {
      this.ex.bc_calc(CALC_OP.CLOSE, handle, 0, 0, 0, 0, 0);
    } catch {}
  }

  encodeRecords(totalRow, records) {
    const encoded = [];
    let totalBytes = 8;
    for (let i = 0; i < records.length; i++) {
      const [k, raw] = records[i];
      const pos = parseKey(k);
      if (!pos) continue;
      const bytes = raw === "" || raw === undefined || raw === null ? new Uint8Array(0) : this.enc.encode(String(raw));
      if (bytes.byteLength > 65535) return null;
      encoded.push(pos.row, pos.col, bytes);
      totalBytes += 8 + bytes.byteLength;
    }
    const buf = new Uint8Array(totalBytes);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, totalRow > 0 ? totalRow : 0, true);
    dv.setUint32(4, encoded.length / 3, true);
    let p = 8;
    for (let i = 0; i < encoded.length; i += 3) {
      const row = encoded[i];
      const col = encoded[i + 1];
      const bytes = encoded[i + 2];
      dv.setUint32(p, row, true);
      dv.setUint16(p + 4, col, true);
      dv.setUint16(p + 6, bytes.byteLength, true);
      p += 8;
      if (bytes.byteLength) {
        buf.set(bytes, p);
        p += bytes.byteLength;
      }
    }
    return buf;
  }

  callRaw(op, handle, payload, arg = 0) {
    this.ensureIn(payload.byteLength);
    if (payload.byteLength > 0) {
      new Uint8Array(this.ex.memory.buffer, this.inPtr, payload.byteLength).set(payload);
    }
    let n = Number(this.ex.bc_calc(op, handle, arg, this.inPtr, payload.byteLength, this.outPtr, this.outCap));
    if (n > this.outCap) {
      this.ensureOut(n);
      n = Number(this.ex.bc_calc(CALC_OP.READ, handle, 0, 0, 0, this.outPtr, this.outCap));
    }
    if (n <= 0) return new Uint8Array(0);
    return new Uint8Array(this.ex.memory.buffer, this.outPtr, n);
  }

  decodeResponse(u8) {
    if (u8.byteLength < 17) return null;
    const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    let p = 0;
    const status = u8[p++];
    const formulaCount = dv.getUint32(p, true); p += 4;
    const dirtyCount = dv.getUint32(p, true); p += 4;
    const valCount = dv.getUint32(p, true); p += 4;
    const errCount = dv.getUint32(p, true); p += 4;
    if (status !== 0) {
      return { status, formulaCount, dirtyCount, updates: [], errors: new Map() };
    }
    const updates = [];
    for (let i = 0; i < valCount; i++) {
      const row = dv.getUint32(p, true); p += 4;
      const col = dv.getUint16(p, true); p += 2;
      const tag = u8[p++];
      const k = keyOf(col, row);
      if (tag === 1) {
        const num = dv.getFloat64(p, true); p += 8;
        updates.push([k, 1, num]);
      } else if (tag === 3) {
        const slen = dv.getUint16(p, true); p += 2;
        const str = this.dec.decode(u8.subarray(p, p + slen)); p += slen;
        updates.push([k, 3, str]);
      } else {
        updates.push([k, tag, null]);
      }
    }
    const errors = new Map();
    for (let i = 0; i < errCount; i++) {
      const row = dv.getUint32(p, true); p += 4;
      const col = dv.getUint16(p, true); p += 2;
      const codeNum = u8[p++];
      const mlen = dv.getUint16(p, true); p += 2;
      const msg = mlen ? this.dec.decode(u8.subarray(p, p + mlen)) : "";
      p += mlen;
      const k = keyOf(col, row);
      const info = CALC_ERR_TYPES[codeNum] || CALC_ERR_TYPES[4];
      if (codeNum === 1) {
        errors.set(k, { code: info.code, type: info.type, chain: msg, message: "Circular reference detected" });
      } else {
        errors.set(k, { code: info.code, type: info.type, message: msg });
      }
    }
    return { status, formulaCount, dirtyCount, updates, errors };
  }

  run(op, handle, totalRow, records, skipVals = false) {
    const t0 = performance.now();
    const payload = this.encodeRecords(totalRow, records);
    if (!payload) return null;
    const raw = this.callRaw(op, handle, payload, skipVals ? 1 : 0);
    const decoded = this.decodeResponse(raw);
    if (!decoded) return null;
    decoded.elapsedMs = Math.max(0.01, performance.now() - t0);
    return decoded;
  }

  loadStruct(handle, rows) {
    const t0 = performance.now();
    const buf = new Uint8Array(4);
    new DataView(buf.buffer).setUint32(0, rows >>> 0, true);
    const raw = this.callRaw(CALC_OP.LOAD_STRUCT, handle, buf, 1);
    if (raw.byteLength < 29) return null;
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    return {
      status: raw[0],
      formulaCount: dv.getUint32(1, true),
      dirtyCount: dv.getUint32(5, true),
      sum: dv.getFloat64(9, true),
      lastF: dv.getFloat64(17, true),
      slotCount: dv.getUint32(25, true),
      elapsedMs: Math.max(0.01, performance.now() - t0),
    };
  }

  getRange(handle, r0, r1, c0, c1) {
    const buf = new Uint8Array(12);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, r0, true);
    dv.setUint32(4, r1, true);
    dv.setUint16(8, c0, true);
    dv.setUint16(10, c1, true);
    const raw = this.callRaw(CALC_OP.GET_RANGE, handle, buf, 0);
    if (raw.byteLength < 4) return [];
    const rdv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const count = rdv.getUint32(0, true);
    const out = [];
    let p = 4;
    for (let i = 0; i < count && p + 7 <= raw.byteLength; i++) {
      const row = rdv.getUint32(p, true); p += 4;
      const col = rdv.getUint16(p, true); p += 2;
      const tag = raw[p++];
      if (tag === 1 && p + 8 <= raw.byteLength) {
        out.push([keyOf(col, row), 1, rdv.getFloat64(p, true)]); p += 8;
      } else if (tag === 3 && p + 2 <= raw.byteLength) {
        const slen = rdv.getUint16(p, true); p += 2;
        out.push([keyOf(col, row), 3, this.dec.decode(raw.subarray(p, p + slen))]); p += slen;
      } else if (tag === 4 && p + 1 <= raw.byteLength) {
        out.push([keyOf(col, row), 4, raw[p++]]);
      }
    }
    return out;
  }

  benchInfo(handle) {
    const raw = this.callRaw(CALC_OP.BENCH_INFO, handle, new Uint8Array(0), 0);
    if (raw.byteLength < 16) return null;
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    return {
      slots: dv.getUint32(0, true),
      formulas: dv.getUint32(4, true),
      arenaOps: dv.getUint32(8, true),
      revEdges: dv.getUint32(12, true),
      wasmBytes: this.ex.memory.buffer.byteLength,
    };
  }

  parseCsv(handle, csvBytes, maxCols = COLS) {
    const t0 = performance.now();
    const raw = this.callRaw(CALC_OP.PARSE_CSV, handle, csvBytes, maxCols);
    if (raw.byteLength < 15) return null;
    const dv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const status = raw[0];
    const rowCount = dv.getUint32(1, true);
    const colCount = dv.getUint16(5, true);
    const cellCount = dv.getUint32(7, true);
    const formulaCount = dv.getUint32(11, true);
    const cells = new Map();
    let p = 15;
    for (let i = 0; i < cellCount && p + 8 <= raw.byteLength; i++) {
      const row = dv.getUint32(p, true);
      const col = dv.getUint16(p + 4, true);
      const len = dv.getUint16(p + 6, true);
      p += 8;
      if (p + len > raw.byteLength) break;
      const str = this.dec.decode(raw.subarray(p, p + len));
      p += len;
      cells.set(keyOf(col, row), str);
    }
    return {
      status,
      rowCount,
      colCount,
      cellCount,
      formulaCount,
      cells,
      elapsedMs: Math.max(0.01, performance.now() - t0),
    };
  }

  exportCsv(handle, rows, cols, flatStrings) {
    const encArr = new Array(flatStrings.length);
    let totalBytes = 6;
    for (let i = 0; i < flatStrings.length; i++) {
      const b = this.enc.encode(String(flatStrings[i] ?? ""));
      encArr[i] = b.byteLength > 65535 ? b.subarray(0, 65535) : b;
      totalBytes += 2 + encArr[i].byteLength;
    }
    const buf = new Uint8Array(totalBytes);
    const dv = new DataView(buf.buffer);
    dv.setUint32(0, rows, true);
    dv.setUint16(4, cols, true);
    let p = 6;
    for (let i = 0; i < encArr.length; i++) {
      const b = encArr[i];
      dv.setUint16(p, b.byteLength, true);
      p += 2;
      if (b.byteLength) {
        buf.set(b, p);
        p += b.byteLength;
      }
    }
    return this.callRaw(CALC_OP.EXPORT_CSV, handle, buf, 0).slice();
  }

  sortRows(handle, col, startRow, endRow, asc, maxCols = COLS) {
    const buf = new Uint8Array(11);
    const dv = new DataView(buf.buffer);
    dv.setUint16(0, col, true);
    dv.setUint32(2, startRow, true);
    dv.setUint32(6, endRow, true);
    buf[10] = asc ? 1 : 0;
    const raw = this.callRaw(CALC_OP.SORT_ROWS, handle, buf, maxCols);
    if (raw.byteLength < 4) return null;
    const rdv = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    const count = rdv.getUint32(0, true);
    const out = new Array(count);
    for (let i = 0; i < count && 4 + (i + 1) * 4 <= raw.byteLength; i++) {
      out[i] = rdv.getUint32(4 + i * 4, true);
    }
    return out;
  }
}

class BloodcellsEngine {
  constructor() {
    this.host = null;
    this.docName = "q4_saas_metrics.csv";
    this.sheets = [createQ4Sheet(), createCohortsSheet(), createEmptySheet("Raw_Import")];
    this.activeSheetIdx = 0;
    this.undoStack = [];
    this.redoStack = [];
    this.editingCell = null;
    this.toast = "";
    this.toastTimer = null;
    this.mode = "main";
    this.fileInput = null;
    this.scrollEl = null;
    this.spacerEl = null;
    this.contentEl = null;
    this.overlayEl = null;
    this.canvasEl = null;
    this.canvasCtx = null;
    this.canvasOverlayEl = null;
    this.canvasEditorEl = null;
    this.canvasKnobEl = null;
    this.renderMode = "canvas"; // "canvas" | "blood-bwc2" | "dom"
    this.scrollRaf = 0;
    this.lastBwc2Bytes = 0;
    this.dragFill = null;
    this.dragSelect = null;
    this.autoScrollTimer = null;
    this.lastPointer = { clientX: 0, clientY: 0 };
    this.ctxMenuEl = null;
    this.mounted = false;
    this.lastScrollTop = 0;
    this.lastScrollLeft = 0;
    this.visibleStartRow = 1;
    this.visibleRowsCount = 26;
    this.rowOrderCache = null;
    this.syncSeq = 0;
    this.syncLog = createSyncLog();
    this._applyingRemote = false;
    this.collab = new BloodcellsCollab(this);
    this.worker = null;
    this.sandboxFrame = null;
    this.sandboxGen = 0;
    this.workerCodePromise = null;
    this.workerReady = false;
    this.workerReadyPromise = Promise.resolve();
    this.workerSeq = 0;
    this.workerTimer = null;
    this.pendingRecalc = Promise.resolve();
    this.calcBridge = null;
    this.calcWasmReady = false;
    this.calcBridgePromise = BloodCalcBridge.init("/bloodcells.wasm")
      .then((bridge) => {
        this.calcBridge = bridge;
        this.calcWasmReady = true;
        this.collab.attachWasmExports(bridge.ex);
        this.bootFromLocationHash();
        return bridge;
      })
      .catch((err) => {
        console.warn("Bloodcells native WASM calc bridge unavailable, using JS sandbox:", err);
        return null;
      });
    this._onSandboxMessage = (ev) => this.handleSandboxMessage(ev);
    this._pendingListeners = new Map();
    window.addEventListener("message", this._onSandboxMessage);
    window.addEventListener("hashchange", () => this.bootFromLocationHash());
    this.initWorker();
    this.initHiddenFileInput();
  }

  bootFromLocationHash() {
    if (this._bootingHash) return;
    const h = window.location.hash || "";
    if (parseRoomHash(h)) {
      if (this.collab.roomId) {
        const cur = parseRoomHash(h);
        if (cur && cur.roomId === this.collab.roomId) return;
      }
      this._bootingHash = true;
      this.collab.joinFromHash(h).catch((err) => console.warn("Failed to join room:", err)).finally(() => {
        this._bootingHash = false;
      });
    } else if (parseSnapshotHash(h)) {
      this._bootingHash = true;
      this.collab.loadSnapshotFromHash(h).catch((err) => console.warn("Failed to load snapshot:", err)).finally(() => {
        this._bootingHash = false;
      });
    }
  }

  getWorkerCode() {
    if (!this.workerCodePromise) {
      this.workerCodePromise = fetch("/formula-worker.js").then((r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.text();
      });
    }
    return this.workerCodePromise;
  }

  buildSandboxSrcdoc() {
    // Opaque null origin (no allow-same-origin) + strict CSP enforced by the browser engine.
    const csp =
      "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; worker-src blob:; connect-src 'none'; img-src 'none'; frame-src 'none'; form-action 'none'; base-uri 'none';";
    return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${csp}"></head><body><script>(()=>{let w=null,src="";const spawn=()=>{if(w){try{w.terminate();}catch{}}if(!src)return;const u=URL.createObjectURL(new Blob([src],{type:"text/javascript"}));w=new Worker(u);URL.revokeObjectURL(u);w.onmessage=(m)=>parent.postMessage({__bcSandbox:1,payload:m.data},"*");w.onerror=(e)=>parent.postMessage({__bcSandbox:1,payload:{type:"error",message:String(e.message||e)}},"*");};window.addEventListener("message",(e)=>{if(e.source!==parent)return;const d=e.data;if(!d||!d.__bcHost)return;if(d.type==="boot"){src=String(d.code||"");spawn();}else if(d.type==="eval"){if(!w)spawn();if(w)w.postMessage(d.payload);}else if(d.type==="reset"){spawn();}});parent.postMessage({__bcSandbox:1,payload:{type:"bridge-ready"}},"*");})();</script></body></html>`;
  }

  handleSandboxMessage(ev) {
    if (!this.sandboxFrame || ev.source !== this.sandboxFrame.contentWindow) return;
    const msg = ev.data;
    if (!msg || !msg.__bcSandbox) return;
    const payload = msg.payload;
    if (!payload) return;
    if (payload.type === "bridge-ready") {
      this.getWorkerCode()
        .then((code) => {
          if (this.sandboxFrame?.contentWindow) {
            this.sandboxFrame.contentWindow.postMessage({ __bcHost: 1, type: "boot", code }, "*");
          }
        })
        .catch(() => {});
      return;
    }
    if (payload.type === "ready") {
      this.workerReady = true;
      const fn = this._pendingListeners.get("ready");
      if (fn) {
        this._pendingListeners.delete("ready");
        fn();
      }
      return;
    }
    if (typeof payload.id === "number") {
      const fn = this._pendingListeners.get(payload.id);
      if (fn) {
        this._pendingListeners.delete(payload.id);
        fn(payload);
      }
    }
  }

  initWorker() {
    this._pendingListeners.clear();
    this.workerReady = false;
    this.sandboxGen++;
    if (this.sandboxFrame) {
      try {
        this.sandboxFrame.remove();
      } catch {}
      this.sandboxFrame = null;
    }
    if (typeof document !== "undefined") {
      const ifr = document.createElement("iframe");
      ifr.id = "bc-formula-sandbox";
      ifr.setAttribute("sandbox", "allow-scripts");
      ifr.setAttribute("aria-hidden", "true");
      ifr.tabIndex = -1;
      ifr.style.display = "none";
      ifr.srcdoc = this.buildSandboxSrcdoc();
      this.sandboxFrame = ifr;
      this.worker = ifr;
      this.workerReadyPromise = new Promise((resolve) => {
        const timer = setTimeout(() => {
          this._pendingListeners.delete("ready");
          this.workerReady = true;
          resolve();
        }, 4000);
        this._pendingListeners.set("ready", () => {
          clearTimeout(timer);
          resolve();
        });
      });
      document.body.appendChild(ifr);
    } else {
      this.workerReadyPromise = Promise.resolve();
    }
  }

  whenIdle() {
    return this.pendingRecalc;
  }

  initHiddenFileInput() {
    const inp = document.createElement("input");
    inp.type = "file";
    inp.accept = ".csv,.tsv,.txt,text/csv,text/tab-separated-values";
    inp.style.display = "none";
    inp.addEventListener("change", () => {
      const f = inp.files && inp.files[0];
      if (f) this.importFile(f);
      inp.value = "";
    });
    document.body.appendChild(inp);
    this.fileInput = inp;
  }

  get sheet() {
    return this.sheets[this.activeSheetIdx];
  }

  mount(el) {
    if (!el) return;
    this.host = el;
    this.refreshBloodGridRefs();
    if (!this.mounted) {
      this.mounted = true;
      this.bindGridEvents(this.host);
      this.bindHostDropEvents(this.host);
      this._bindClipboardAndFill();
      this.bindGlobalKeys();
      this.recalc(this.sheet);
      this.render();
      this.syncToBlood();
    } else {
      this.bindGridEvents(this.host);
      this.bindHostDropEvents(this.host);
    }
  }

  refreshBloodGridRefs() {
    this.scrollEl = document.getElementById("bc-scroller");
    this.spacerEl = document.getElementById("bc-spacer");
    this.contentEl = document.getElementById("bc-grid-layer");
    this.overlayEl = document.getElementById("bc-overlay-layer");
    this.canvasEl = document.getElementById("bc-grid-canvas");
    if (this.canvasEl) {
      this.canvasCtx = this.canvasEl.getContext("2d", { alpha: false });
      this.canvasEl.dataset.renderer = this.renderMode;
      this.canvasEl.dataset.activeCell = this.sheet.activeCell;
      this.canvasEl.dataset.activeText = this.getDisplayText(this.sheet, this.sheet.activeCell);
    } else {
      this.canvasCtx = null;
    }
    this.ensureCanvasOverlay();
    if (this.scrollEl && !this.scrollEl.__bcScrollBound) {
      this.scrollEl.__bcScrollBound = true;
      this.scrollEl.addEventListener("scroll", () => {
        this.closeContextMenu();
        const st = this.scrollEl.scrollTop;
        const sl = this.scrollEl.scrollLeft;
        if (this.renderMode === "canvas") {
          this.lastScrollTop = st;
          this.lastScrollLeft = sl;
          this.scheduleCanvasDraw();
          return;
        }
        if (this.renderMode === "blood-bwc2") {
          this.lastScrollTop = st;
          this.lastScrollLeft = sl;
          this.renderGridRowsOnly();
          return;
        }
        if (Math.abs(st - this.lastScrollTop) >= ROW_H / 2) {
          this.lastScrollTop = st;
          this.lastScrollLeft = sl;
          this.renderGridRowsOnly();
        }
      }, { passive: true });
    }
  }

  ensureCanvasOverlay() {
    if (this.renderMode === "dom" || !this.host) {
      if (this.canvasOverlayEl) {
        this.canvasOverlayEl.style.display = "none";
      }
      return;
    }
    if (!this.canvasOverlayEl || !this.host.contains(this.canvasOverlayEl)) {
      const ov = document.createElement("div");
      ov.id = "bc-canvas-overlay";
      ov.className = "bc-canvas-overlay";
      const knob = document.createElement("div");
      knob.id = "bc-canvas-knob";
      knob.className = "bc-canvas-knob bc-fill-knob";
      knob.setAttribute("aria-hidden", "true");
      knob.style.display = "none";
      const ed = document.createElement("input");
      ed.id = "bc-canvas-editor";
      ed.type = "text";
      ed.className = "bc-canvas-editor bc-cell-editor";
      ed.setAttribute("aria-label", "Edit cell");
      ed.spellcheck = false;
      ed.autocomplete = "off";
      ed.style.display = "none";
      ov.appendChild(knob);
      ov.appendChild(ed);
      this.host.appendChild(ov);
      this.canvasOverlayEl = ov;
      this.canvasKnobEl = knob;
      this.canvasEditorEl = ed;
    }
    this.canvasOverlayEl.style.display = "block";
    this.syncCanvasOverlayPositions();
  }

  getCellRect(k) {
    const sc = this.scrollEl;
    if (!sc) return null;
    const p = parseKey(k);
    if (!p) return null;
    const sh = this.sheet;
    const zoom = sh.zoom || 1;
    const widths = sh.widths.slice(0, 9);
    let x = ROW_HDR_W;
    for (let i = 0; i < p.col; i++) x += widths[i] || 120;
    const y = COL_HDR_H + (p.row - 1) * ROW_H;
    const w = widths[p.col] || 120;
    const h = ROW_H;
    const scrRect = sc.getBoundingClientRect();
    return {
      x: scrRect.left + x * zoom - sc.scrollLeft,
      y: scrRect.top + y * zoom - sc.scrollTop,
      w: w * zoom,
      h: h * zoom,
      localX: x * zoom - sc.scrollLeft,
      localY: y * zoom - sc.scrollTop,
    };
  }

  getCellDisplayText(k) {
    return this.getDisplayText(this.sheet, k);
  }

  getRendererMode() {
    return this.renderMode;
  }

  setRendererMode(mode) {
    const valid = mode === "dom" || mode === "blood-bwc2" ? mode : "canvas";
    if (this.renderMode === valid) return;
    this.renderMode = valid;
    this.syncToBlood();
    requestAnimationFrame(() => {
      this.refreshBloodGridRefs();
      this.render();
      this.syncToBlood();
    });
  }

  syncCanvasOverlayPositions() {
    if (this.renderMode === "dom" || !this.canvasKnobEl || !this.canvasEditorEl || !this.scrollEl) return;
    const sh = this.sheet;
    if (sh.showImportCard) {
      this.canvasKnobEl.style.display = "none";
      this.canvasEditorEl.style.display = "none";
      return;
    }
    const targetKnobKey = sh.fillPreview
      ? keyOf(sh.fillPreview.col, sh.fillPreview.endRow)
      : sh.activeCell;
    const kr = this.getCellRect(targetKnobKey);
    const scW = this.scrollEl.clientWidth || 1280;
    const scH = this.scrollEl.clientHeight || 640;
    const knobVisible =
      kr &&
      !this.editingCell &&
      kr.localX + kr.w >= ROW_HDR_W &&
      kr.localX <= scW &&
      kr.localY + kr.h >= COL_HDR_H &&
      kr.localY <= scH;
    if (knobVisible) {
      this.canvasKnobEl.style.display = "block";
      this.canvasKnobEl.style.left = `${Math.round(kr.localX + kr.w - 4)}px`;
      this.canvasKnobEl.style.top = `${Math.round(kr.localY + kr.h - 4)}px`;
    } else {
      this.canvasKnobEl.style.display = "none";
    }

    if (this.editingCell) {
      const er = this.getCellRect(this.editingCell);
      if (er) {
        this.canvasEditorEl.setAttribute("aria-label", `Edit cell ${this.editingCell}`);
        this.canvasEditorEl.style.display = "block";
        this.canvasEditorEl.style.left = `${Math.round(er.localX)}px`;
        this.canvasEditorEl.style.top = `${Math.round(er.localY)}px`;
        this.canvasEditorEl.style.width = `${Math.round(er.w)}px`;
        this.canvasEditorEl.style.height = `${Math.round(er.h)}px`;
      }
    } else {
      this.canvasEditorEl.style.display = "none";
    }
  }

  scheduleCanvasDraw() {
    if (this.scrollRaf) return;
    this.scrollRaf = requestAnimationFrame(() => {
      this.scrollRaf = 0;
      if (this.renderMode === "canvas") {
        this.drawGridCanvas();
        this.syncCanvasOverlayPositions();
      }
    });
  }

  drawGridCanvas() {
    const canvas = this.canvasEl;
    const sc = this.scrollEl;
    if (!canvas || !sc) return;
    const ctx = this.canvasCtx || canvas.getContext("2d", { alpha: false });
    if (!ctx) return;
    this.canvasCtx = ctx;

    const sh = this.sheet;
    const totalRows = this.getTotalRows();
    const widths = sh.widths.slice(0, 9);
    const totalW = ROW_HDR_W + widths.reduce((a, b) => a + b, 0);
    const zoom = sh.zoom || 1;
    const vw = Math.max(100, sc.clientWidth || 1280);
    const vh = Math.max(100, sc.clientHeight || 640);
    const dpr = Math.min(2, window.devicePixelRatio || 1);

    const spW = `${Math.round(totalW * zoom)}px`;
    const spH = `${Math.round((COL_HDR_H + totalRows * ROW_H) * zoom)}px`;
    if (this.spacerEl && (this._lastSpacerW !== spW || this._lastSpacerH !== spH)) {
      this.spacerEl.style.width = spW;
      this.spacerEl.style.height = spH;
      this._lastSpacerW = spW;
      this._lastSpacerH = spH;
    }

    const pxW = Math.round(vw * dpr);
    const pxH = Math.round(vh * dpr);
    if (canvas.width !== pxW || canvas.height !== pxH) {
      canvas.width = pxW;
      canvas.height = pxH;
      canvas.style.width = `${vw}px`;
      canvas.style.height = `${vh}px`;
    }

    const sl = sc.scrollLeft;
    const st = sc.scrollTop;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#FFFFFF";
    ctx.fillRect(0, 0, vw, vh);

    if (sh.showImportCard) {
      canvas.dataset.renderer = this.renderMode;
      canvas.dataset.activeCell = sh.activeCell;
      canvas.dataset.activeText = "";
      return;
    }

    ctx.save();
    ctx.scale(zoom, zoom);
    const logW = vw / zoom;
    const logH = vh / zoom;
    const logSL = sl / zoom;
    const logST = st / zoom;

    const startRow = Math.max(1, Math.floor(logST / ROW_H) + 1);
    const endRow = Math.min(totalRows, Math.ceil((logST + logH) / ROW_H) + 1);
    this.visibleStartRow = startRow;
    this.visibleRowsCount = endRow - startRow + 1;

    const actPos = parseKey(sh.activeCell);
    const selBounds = this.getSelectionBounds(sh);
    const { map: refMap } = this.getActiveRefs();

    // Compute visible columns
    const colX = new Array(widths.length);
    let accX = ROW_HDR_W - logSL;
    for (let c = 0; c < widths.length; c++) {
      colX[c] = accX;
      accX += widths[c];
    }

    // Body rows
    ctx.textBaseline = "middle";
    const rowHdrBg = "#FAFAFA";
    const gridCol = "#ECECEC";
    const ruleCol = "#D4D4D4";
    const inkCol = "#111111";
    const ink2 = "#555555";
    const ink3 = "#8C8C8C";
    const errCol = "#C81E1E";
    const errBg = "#FEF2F2";
    const errBdr = "#FCA5A5";

    const fontUi = "'Plus Jakarta Sans', system-ui, -apple-system, sans-serif";
    const fontMono = "'JetBrains Mono', ui-monospace, monospace";
    let lastFont = "";
    const setFont = (f) => {
      if (f !== lastFont) {
        ctx.font = f;
        lastFont = f;
      }
    };

    const drawY = [];
    for (let r = startRow; r <= endRow; r++) {
      if (sh.filterActive && r > 1 && r !== sh.totalRow) {
        const stTxt = String(this.getDisplayText(sh, `H${r}`));
        if (stTxt && stTxt !== "Active") continue;
      }
      drawY.push(r);
    }

    const activeCellOverlays = [];

    for (let ri = 0; ri < drawY.length; ri++) {
      const r = drawY[ri];
      const y = COL_HDR_H + (r - 1) * ROW_H - logST;
      const isTotal = r === sh.totalRow;

      if (isTotal) {
        ctx.fillStyle = rowHdrBg;
        ctx.fillRect(ROW_HDR_W, y, Math.max(0, logW - ROW_HDR_W), ROW_H);
        ctx.fillStyle = ruleCol;
        ctx.fillRect(ROW_HDR_W, y, Math.max(0, logW - ROW_HDR_W), 1);
      }

      if (sh.showGridlines) {
        ctx.fillStyle = gridCol;
        ctx.fillRect(0, y + ROW_H - 1, logW, 1);
      }

      for (let c = 0; c < widths.length; c++) {
        const x = colX[c];
        const w = widths[c];
        if (x + w < ROW_HDR_W || x > logW) continue;

        const k = keyOf(c, r);
        const stObj = sh.styles.get(k) || {};
        const err = sh.errors.get(k);
        const isAct = sh.activeCell === k;
        const inRange = selBounds.isRange && r >= selBounds.r0 && r <= selBounds.r1 && c >= selBounds.c0 && c <= selBounds.c1;
        const refCol = !err && !inRange ? refMap.get(k) : null;
        const inFill = sh.fillPreview && c === sh.fillPreview.col && r >= sh.fillPreview.startRow && r <= sh.fillPreview.endRow;

        // Cell fills
        if (err?.type === "excel") {
          ctx.fillStyle = errBg;
          ctx.fillRect(x, y, w, ROW_H - 1);
        } else if (refCol) {
          ctx.fillStyle = refCol.bg;
          ctx.fillRect(x, y, w, ROW_H - 1);
        } else if (inFill && !isAct) {
          ctx.fillStyle = rowHdrBg;
          ctx.fillRect(x, y, w, ROW_H - 1);
        } else if (inRange && !isAct) {
          ctx.fillStyle = "rgba(17, 17, 17, 0.06)";
          ctx.fillRect(x, y, w, ROW_H - 1);
        } else if (isAct && inRange) {
          ctx.fillStyle = "#FFFFFF";
          ctx.fillRect(x, y, w, ROW_H - 1);
        }

        // Vertical gridline
        if (sh.showGridlines) {
          ctx.fillStyle = gridCol;
          ctx.fillRect(x + w - 1, y, 1, ROW_H);
        }

        // Text
        if (this.editingCell !== k) {
          const txt = this.getDisplayText(sh, k);
          if (txt) {
            const isNumericCol = r > 1 && c >= 1 && c <= 5 && sh.name === "Q4_Metrics";
            const isMono = isNumericCol || (r > 1 && c === 6) || stObj.mono || !!err;
            const isBold = stObj.bold || r === 1 || isTotal || isAct || err?.type === "cycle";
            const isItalic = !!stObj.italic;
            const isMuted = !!stObj.muted || (inFill && !isAct);
            const isNeg = (txt.startsWith("-") && txt.endsWith("%")) || txt === "At risk";

            const sz = stObj.muted ? "11.5px" : "12px";
            const wt = isBold ? "600" : err?.type === "excel" ? "500" : "400";
            setFont(`${isItalic ? "italic " : ""}${wt} ${sz} ${isMono ? fontMono : fontUi}`);
            ctx.fillStyle = err || isNeg ? errCol : isMuted ? ink3 : inkCol;

            const padX = 10;
            const maxW = Math.max(4, w - padX * 2);
            let drawTxt = txt;
            if (drawTxt.length * 8.2 > maxW && ctx.measureText(drawTxt).width > maxW) {
              // Fast binary truncation with ellipsis
              let lo = 0;
              let hi = drawTxt.length;
              while (lo < hi) {
                const mid = (lo + hi + 1) >> 1;
                if (ctx.measureText(drawTxt.slice(0, mid) + "…").width <= maxW) lo = mid;
                else hi = mid - 1;
              }
              drawTxt = lo > 0 ? drawTxt.slice(0, lo) + "…" : "";
            }

            if (stObj.align === "right") {
              ctx.textAlign = "right";
              ctx.fillText(drawTxt, x + w - padX, y + ROW_H * 0.5);
            } else if (stObj.align === "center") {
              ctx.textAlign = "center";
              ctx.fillText(drawTxt, x + w * 0.5, y + ROW_H * 0.5);
            } else {
              ctx.textAlign = "left";
              ctx.fillText(drawTxt, x + padX, y + ROW_H * 0.5);
            }
          }
        }

        // Queue borders so they paint cleanly over gridlines
        if (err?.type === "cycle") {
          activeCellOverlays.push({ x, y, w, h: ROW_H, color: errCol, lw: 1.6 });
        } else if (err?.type === "excel") {
          activeCellOverlays.push({ x, y, w, h: ROW_H, color: errBdr, lw: 1.0 });
        } else if (refCol) {
          activeCellOverlays.push({ x, y, w, h: ROW_H, color: refCol.border, lw: 1.5 });
        } else if (inFill && !isAct) {
          activeCellOverlays.push({ x, y, w, h: ROW_H, color: inkCol, lw: 1.0, sidesOnly: true });
        } else if (inRange && !err) {
          if (r === selBounds.r0) activeCellOverlays.push({ edge: "t", x, y, w, h: ROW_H, color: inkCol, lw: 1.5 });
          if (r === selBounds.r1) activeCellOverlays.push({ edge: "b", x, y, w, h: ROW_H, color: inkCol, lw: 1.5 });
          if (c === selBounds.c0) activeCellOverlays.push({ edge: "l", x, y, w, h: ROW_H, color: inkCol, lw: 1.5 });
          if (c === selBounds.c1) activeCellOverlays.push({ edge: "r", x, y, w, h: ROW_H, color: inkCol, lw: 1.5 });
        }
        if (isAct && !err) {
          activeCellOverlays.push({ x, y, w, h: ROW_H, color: inkCol, lw: 1.8 });
        }
      }

      // Sticky row header
      const rowAct = selBounds.isRange ? (r >= selBounds.r0 && r <= selBounds.r1) : actPos?.row === r;
      ctx.fillStyle = rowAct ? gridCol : rowHdrBg;
      ctx.fillRect(0, y, ROW_HDR_W, ROW_H);
      ctx.fillStyle = gridCol;
      ctx.fillRect(ROW_HDR_W - 1, y, 1, ROW_H);
      if (sh.showGridlines) ctx.fillRect(0, y + ROW_H - 1, ROW_HDR_W, 1);
      setFont(`${rowAct ? "700" : "400"} 11px ${fontMono}`);
      ctx.fillStyle = rowAct ? inkCol : ink3;
      ctx.textAlign = "center";
      ctx.fillText(String(r), ROW_HDR_W * 0.5, y + ROW_H * 0.5);
    }

    // Crisp selection / ref / active / error borders
    for (let i = 0; i < activeCellOverlays.length; i++) {
      const b = activeCellOverlays[i];
      if (b.edge === "t") { ctx.fillStyle = b.color; ctx.fillRect(b.x, b.y, b.w, b.lw); continue; }
      if (b.edge === "b") { ctx.fillStyle = b.color; ctx.fillRect(b.x, b.y + b.h - b.lw, b.w, b.lw); continue; }
      if (b.edge === "l") { ctx.fillStyle = b.color; ctx.fillRect(b.x, b.y, b.lw, b.h); continue; }
      if (b.edge === "r") { ctx.fillStyle = b.color; ctx.fillRect(b.x + b.w - b.lw, b.y, b.lw, b.h); continue; }
      if (b.sidesOnly) {
        ctx.fillStyle = b.color;
        ctx.fillRect(b.x, b.y, b.lw, b.h);
        ctx.fillRect(b.x + b.w - b.lw, b.y, b.lw, b.h);
        continue;
      }
      ctx.strokeStyle = b.color;
      ctx.lineWidth = b.lw;
      const half = b.lw * 0.5;
      ctx.strokeRect(b.x + half, b.y + half, b.w - b.lw, b.h - b.lw);
    }

    // Remote collaborator presence: selection range fill, cell outline, editing ring, and name tag.
    const remotePeers = this.collab ? this.collab.getActiveSheetPeers(sh) : [];
    for (let pi = 0; pi < remotePeers.length; pi++) {
      const rp = remotePeers[pi];
      if (!rp.activeCell) continue;
      const pColor = rp.color || "#2f6fd6";
      if (Array.isArray(rp.sel) && rp.sel.length === 4) {
        const [c0, r0, c1, r1] = rp.sel;
        if (c0 >= 0 && c1 < widths.length) {
          const rx = colX[c0];
          let rw = 0;
          for (let cc = c0; cc <= c1; cc++) rw += widths[cc];
          const ry = COL_HDR_H + (r0 - 1) * ROW_H - logST;
          const rh = (r1 - r0 + 1) * ROW_H;
          if (rx + rw >= ROW_HDR_W && rx <= logW && ry + rh >= COL_HDR_H && ry <= logH) {
            ctx.save();
            ctx.fillStyle = pColor;
            ctx.globalAlpha = 0.09;
            ctx.fillRect(rx, ry, rw, rh);
            ctx.globalAlpha = 0.55;
            ctx.strokeStyle = pColor;
            ctx.lineWidth = 1.25;
            ctx.strokeRect(rx + 0.6, ry + 0.6, rw - 1.2, rh - 1.2);
            ctx.restore();
          }
        }
      }
      const rpos = parseKey(rp.activeCell);
      if (!rpos || rpos.col < 0 || rpos.col >= widths.length) continue;
      const px = colX[rpos.col];
      const pw = widths[rpos.col];
      const py = COL_HDR_H + (rpos.row - 1) * ROW_H - logST;
      if (px + pw < ROW_HDR_W || px > logW || py + ROW_H < COL_HDR_H || py > logH) continue;

      ctx.save();
      ctx.strokeStyle = pColor;
      ctx.lineWidth = rp.editing ? 2.5 : 2;
      if (rp.editing) ctx.setLineDash([4, 2]);
      ctx.strokeRect(px + 1, py + 1, pw - 2, ROW_H - 2);
      ctx.setLineDash([]);

      // Peer name flag (tucked just above cell, or inside top if on row 1)
      const tagTxt = rp.editing ? `${rp.name} (editing)` : rp.name;
      setFont(`600 10px ${fontUi}`);
      const tw = Math.min(180, ctx.measureText(tagTxt).width + 10);
      const th = 16;
      const ty = py - th >= COL_HDR_H ? py - th + 1 : py + 1;
      const tx = Math.max(ROW_HDR_W + 1, Math.min(logW - tw - 2, px));
      ctx.fillStyle = pColor;
      ctx.fillRect(tx, ty, tw, th);
      ctx.fillStyle = "#FFFFFF";
      ctx.textAlign = "left";
      ctx.fillText(tagTxt, tx + 5, ty + th * 0.5 + 0.5, tw - 10);
      ctx.restore();
    }

    // Sticky column header row
    ctx.fillStyle = rowHdrBg;
    ctx.fillRect(0, 0, logW, COL_HDR_H);
    ctx.textAlign = "center";
    for (let c = 0; c < widths.length; c++) {
      const x = colX[c];
      const w = widths[c];
      if (x + w < ROW_HDR_W || x > logW) continue;
      const colAct = selBounds.isRange ? (c >= selBounds.c0 && c <= selBounds.c1) : actPos?.col === c;
      if (colAct) {
        ctx.fillStyle = gridCol;
        ctx.fillRect(x, 0, w, COL_HDR_H);
        setFont(`700 11px ${fontUi}`);
        ctx.fillStyle = inkCol;
      } else {
        setFont(`500 11px ${fontUi}`);
        ctx.fillStyle = ink2;
      }
      ctx.fillText(COL_LETTERS[c], x + w * 0.5, COL_HDR_H * 0.5);
      ctx.fillStyle = gridCol;
      ctx.fillRect(x + w - 1, 0, 1, COL_HDR_H);
    }

    // Corner cell + bottom header rule
    ctx.fillStyle = rowHdrBg;
    ctx.fillRect(0, 0, ROW_HDR_W, COL_HDR_H);
    ctx.fillStyle = gridCol;
    ctx.fillRect(ROW_HDR_W - 1, 0, 1, COL_HDR_H);
    ctx.fillStyle = ruleCol;
    ctx.fillRect(0, COL_HDR_H - 1, logW, 1);

    ctx.restore();

    canvas.dataset.renderer = this.renderMode;
    canvas.dataset.activeCell = sh.activeCell;
    canvas.dataset.activeText = this.getDisplayText(sh, sh.activeCell);
  }

  replayBwc2(bytes) {
    const canvas = this.canvasEl || document.getElementById("bc-grid-canvas");
    if (!canvas || !(bytes instanceof Uint8Array) || bytes.byteLength < 16) return;
    if (bytes[0] !== 0x42 || bytes[1] !== 0x57 || bytes[2] !== 0x43 || bytes[3] !== 0x32) return;
    this.canvasEl = canvas;
    this.lastBwc2Bytes = bytes.byteLength;
    const ctx = this.canvasCtx || canvas.getContext("2d", { alpha: false });
    if (!ctx) return;
    this.canvasCtx = ctx;

    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const opsLen = dv.getUint32(8, true);
    const dataOff = 16 + opsLen;
    const dataLen = dv.getUint32(12, true);
    if (dataOff + dataLen > bytes.byteLength) return;
    const ops = bytes.subarray(16, dataOff);
    const data = bytes.subarray(dataOff, dataOff + dataLen);
    const dec = this._bwc2Dec || (this._bwc2Dec = new TextDecoder("utf-8", { ignoreBOM: true }));
    const odv = new DataView(ops.buffer, ops.byteOffset, ops.byteLength);

    let p = 0;
    const readF = () => { const v = odv.getFloat32(p, true); p += 4; return v; };
    const readVar = () => {
      let val = 0;
      let shift = 0;
      while (p < ops.length) {
        const b = ops[p++];
        val |= (b & 127) << shift;
        if ((b & 128) === 0) break;
        shift += 7;
      }
      return val >>> 0;
    };
    const readStr = () => {
      const off = readVar();
      const len = readVar();
      return dec.decode(data.subarray(off, off + len));
    };
    const ALIGNS = ["left", "center", "right"];
    const BASELINES = ["top", "middle", "bottom", "alphabetic"];

    while (p < ops.length) {
      const op = ops[p++];
      switch (op) {
        case 1: { // SIZE
          const cw = readF(); const ch = readF(); const dpr = readF() || 1;
          const pw = Math.max(1, Math.round(cw * dpr));
          const ph = Math.max(1, Math.round(ch * dpr));
          if (canvas.width !== pw || canvas.height !== ph) {
            canvas.width = pw;
            canvas.height = ph;
            canvas.style.width = `${cw}px`;
            canvas.style.height = `${ch}px`;
          }
          ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
          break;
        }
        case 2: ctx.clearRect(readF(), readF(), readF(), readF()); break;
        case 3: ctx.fillRect(readF(), readF(), readF(), readF()); break;
        case 4: ctx.strokeRect(readF(), readF(), readF(), readF()); break;
        case 5: ctx.beginPath(); break;
        case 6: ctx.closePath(); break;
        case 7: ctx.moveTo(readF(), readF()); break;
        case 8: ctx.lineTo(readF(), readF()); break;
        case 13: ctx.rect(readF(), readF(), readF(), readF()); break;
        case 15: ctx.fill(); break;
        case 16: ctx.stroke(); break;
        case 17: ctx.clip(); break;
        case 18: ctx.save(); break;
        case 19: ctx.restore(); break;
        case 20: ctx.translate(readF(), readF()); break;
        case 22: ctx.scale(readF(), readF()); break;
        case 25: { const r = ops[p++], g = ops[p++], b = ops[p++], a = readF(); ctx.fillStyle = `rgba(${r},${g},${b},${a})`; break; }
        case 26: { const r = ops[p++], g = ops[p++], b = ops[p++], a = readF(); ctx.strokeStyle = `rgba(${r},${g},${b},${a})`; break; }
        case 27: ctx.fillStyle = readStr(); break;
        case 28: ctx.strokeStyle = readStr(); break;
        case 29: ctx.lineWidth = readF(); break;
        case 33: ctx.globalAlpha = readF(); break;
        case 35: ctx.font = readStr(); break;
        case 36: ctx.textAlign = ALIGNS[ops[p++]] || "left"; break;
        case 37: ctx.textBaseline = BASELINES[ops[p++]] || "middle"; break;
        case 38: { const s = readStr(); const x = readF(); const y = readF(); ctx.fillText(s, x, y); break; }
        case 39: { const s = readStr(); const x = readF(); const y = readF(); ctx.strokeText(s, x, y); break; }
        case 47: {
          const n = readVar();
          for (let i = 0; i < n; i++) ctx.fillRect(readF(), readF(), readF(), readF());
          break;
        }
        default: p = ops.length; break;
      }
    }
    canvas.dataset.renderer = "blood-bwc2";
    canvas.dataset.activeCell = this.sheet.activeCell;
    canvas.dataset.activeText = this.getDisplayText(this.sheet, this.sheet.activeCell);
    canvas.dataset.bwc2Bytes = String(bytes.byteLength);
    this.syncCanvasOverlayPositions();
  }

  bindGridEvents(hostEl) {
    if (!hostEl || hostEl.__bcGridBound) return;
    hostEl.__bcGridBound = true;

    hostEl.addEventListener("mousedown", (ev) => {
      if (ev.button !== 0) return;
      if (ev.target?.classList?.contains("bc-fill-knob") || ev.target?.classList?.contains("bc-cell-editor")) return;
      if (ev.target?.id === "bc-grid-canvas" || ev.target?.classList?.contains("bc-grid-canvas")) {
        if (this.sheet.showImportCard) return;
        const k = this.cellKeyFromPointer(ev);
        if (!k) return;
        ev.preventDefault();
        this.onSelectStart(k, ev);
        return;
      }
      const cell = ev.target?.closest?.(".bc-cell[data-cell]");
      if (!cell) return;
      ev.preventDefault();
      this.onSelectStart(cell.dataset.cell, ev);
    });

    hostEl.addEventListener("pointerdown", (ev) => {
      if (ev.target?.classList?.contains("bc-fill-knob")) {
        this.onFillStart(ev);
      }
    });

    hostEl.addEventListener("dblclick", (ev) => {
      if (ev.target?.classList?.contains("bc-fill-knob") || ev.target?.classList?.contains("bc-cell-editor")) return;
      if (ev.target?.id === "bc-grid-canvas" || ev.target?.classList?.contains("bc-grid-canvas")) {
        if (this.sheet.showImportCard) return;
        const k = this.cellKeyFromPointer(ev);
        if (k) this.startInlineEdit(k);
        return;
      }
      const cell = ev.target?.closest?.(".bc-cell[data-cell]");
      if (!cell) return;
      this.startInlineEdit(cell.dataset.cell);
    });

    hostEl.addEventListener("contextmenu", (ev) => {
      if (this.sheet.showImportCard) return;
      if (ev.target?.id === "bc-grid-canvas" || ev.target?.classList?.contains("bc-grid-canvas")) {
        const k = this.cellKeyFromPointer(ev);
        if (!k) return;
        ev.preventDefault();
        this.openContextMenu(k, ev.clientX, ev.clientY);
        return;
      }
      const cell = ev.target?.closest?.(".bc-cell[data-cell]");
      if (!cell) return;
      ev.preventDefault();
      this.openContextMenu(cell.dataset.cell, ev.clientX, ev.clientY);
    });

    hostEl.addEventListener("keydown", (ev) => {
      const inp = ev.target;
      if (!inp || !inp.classList?.contains("bc-cell-editor")) return;
      const k = this.editingCell;
      if (!k) return;
      const pos = parseKey(k);
      if (ev.key === "Enter") {
        ev.preventDefault();
        ev.stopPropagation();
        const val = inp.value;
        this.editingCell = null;
        this.setCellValue(k, val);
        if (pos) {
          const nextRow = Math.min(MAX_GRID_ROWS, pos.row + 1);
          this.ensureRowCapacity(nextRow + 1);
          this.scrollToRow(nextRow);
          this.selectCell(keyOf(pos.col, nextRow));
        }
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        this.editingCell = null;
        this.render();
      }
    });

    hostEl.addEventListener("focusout", (ev) => {
      const inp = ev.target;
      if (!inp || !inp.classList?.contains("bc-cell-editor")) return;
      const k = this.editingCell;
      if (!k) return;
      const val = inp.value;
      this.editingCell = null;
      if (val !== this.getRawCell(this.sheet, k)) this.setCellValue(k, val);
      else this.render();
    });
  }

  bindHostDropEvents(hostEl) {
    if (!hostEl || hostEl.__bcDropBound) return;
    hostEl.__bcDropBound = true;
    hostEl.addEventListener("dragover", (e) => {
      e.preventDefault();
      hostEl.classList.add("is-dragover");
    });
    hostEl.addEventListener("dragleave", (e) => {
      if (!hostEl.contains(e.relatedTarget)) hostEl.classList.remove("is-dragover");
    });
    hostEl.addEventListener("drop", (e) => {
      e.preventDefault();
      hostEl.classList.remove("is-dragover");
      const file = e.dataTransfer?.files?.[0];
      if (file) this.importFile(file);
    });
  }

  _bindClipboardAndFill() {

    // Clipboard cut/copy/paste for TSV
    document.addEventListener("cut", (e) => {
      if (this.isTextInputFocused()) return;
      const sh = this.sheet;
      const bounds = this.getSelectionBounds(sh);
      const raw = this.getSelectionTsv(sh);
      e.clipboardData?.setData("text/plain", raw);
      e.preventDefault();
      this.clearSelectedCells();
      this.showToast(`Cut ${bounds.label}`);
    });
    document.addEventListener("copy", (e) => {
      if (this.isTextInputFocused()) return;
      const sh = this.sheet;
      const bounds = this.getSelectionBounds(sh);
      const raw = this.getSelectionTsv(sh);
      e.clipboardData?.setData("text/plain", raw);
      e.preventDefault();
      this.showToast(`Copied ${bounds.label}`);
    });
    document.addEventListener("paste", (e) => {
      if (this.isTextInputFocused()) return;
      const txt = e.clipboardData?.getData("text/plain");
      if (!txt) return;
      e.preventDefault();
      this.pasteText(txt);
    });

    // Dismiss custom context menu on outside mousedown or window resize; open sheet tab context menu on right-click
    document.addEventListener("contextmenu", (e) => {
      const tab = e.target?.closest?.(".bc-tab");
      if (!tab) return;
      e.preventDefault();
      const name = tab.textContent?.trim();
      const idx = this.sheets.findIndex((s) => s.name === name);
      if (idx >= 0) this.openSheetContextMenu(idx, tab, e.clientX, e.clientY);
    });
    document.addEventListener("mousedown", (e) => {
      if (this.ctxMenuEl && !this.ctxMenuEl.contains(e.target)) {
        this.closeContextMenu();
      }
    });
    window.addEventListener("resize", () => {
      this.closeContextMenu();
      this.closeTabRename();
    });

    // Global pointer move/up for range selection and fill-handle drag
    window.addEventListener("pointermove", (e) => {
      if (this.dragSelect) this.onSelectMove(e);
      if (this.dragFill) this.onFillMove(e);
    });
    window.addEventListener("pointerup", () => {
      if (this.dragSelect) this.onSelectEnd();
      if (this.dragFill) this.onFillEnd();
    });
  }

  isTextInputFocused() {
    const a = document.activeElement;
    return a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.isContentEditable) && a.id !== "bc-sync-input" && a.id !== "bc-grid-sync-input";
  }

  isInteractiveChromeFocused() {
    const a = document.activeElement;
    if (!a || a === document.body || a === this.canvasEl || a === this.scrollEl || a === this.host) return false;
    if (a.classList?.contains("bc-cell")) return false;
    if (a.tagName === "BUTTON" || a.tagName === "A" || a.tagName === "SELECT") return true;
    return !!a.closest?.(".bc-modal, .bc-menu-drop, .bc-ctx-menu, .bc-header, .bc-toolbar, .bc-tabbar, .bc-popover, .bc-import-card");
  }

  bindGlobalKeys() {
    window.addEventListener("keydown", (e) => {
      if (this.isTextInputFocused()) return;
      const mod = e.metaKey || e.ctrlKey;
      const sh = this.sheet;

      if (this.ctxMenuEl) {
        if (e.key === "Escape") {
          e.preventDefault();
          this.closeContextMenu(true);
          return;
        }
        if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
          const items = Array.from(this.ctxMenuEl.querySelectorAll('.bc-ctx-item:not([disabled])'));
          if (items.length) {
            e.preventDefault();
            const cur = items.indexOf(document.activeElement);
            let next = 0;
            if (e.key === "ArrowDown") next = cur < 0 ? 0 : (cur + 1) % items.length;
            else if (e.key === "ArrowUp") next = cur <= 0 ? items.length - 1 : cur - 1;
            else if (e.key === "End") next = items.length - 1;
            items[next].focus();
          }
          return;
        }
        return;
      }

      if (document.querySelector(".bc-modal")) return;

      if (mod && e.key.toLowerCase() === "z" && !e.shiftKey) {
        e.preventDefault();
        this.undo();
        return;
      }
      if ((mod && e.key.toLowerCase() === "y") || (mod && e.shiftKey && e.key.toLowerCase() === "z")) {
        e.preventDefault();
        this.redo();
        return;
      }
      if (e.key === "Escape") {
        if (sh.selection) {
          sh.selection = null;
          this.render();
          this.syncToBlood();
          return;
        }
        if (sh.errors.has(sh.activeCell) && sh.revertedBackup?.has(sh.activeCell)) {
          this.revertCell(sh.activeCell);
          return;
        }
        return;
      }
      if (this.isInteractiveChromeFocused()) return;

      const pos = parseKey(sh.activeCell);
      if (!pos) return;

      if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Tab", "Enter"].includes(e.key)) {
        if (e.key === "Enter" && !e.shiftKey && !this.editingCell) {
          e.preventDefault();
          this.startInlineEdit(sh.activeCell);
          return;
        }
        if (e.key === "F2") {
          e.preventDefault();
          this.startInlineEdit(sh.activeCell);
          return;
        }
        e.preventDefault();
        const isArrow = e.key.startsWith("Arrow");
        const maxC = 8; // visible columns A..I
        if (isArrow && e.shiftKey) {
          const curEnd = parseKey(sh.selection?.end || sh.activeCell) || pos;
          let nc = curEnd.col;
          let nr = curEnd.row;
          if (e.key === "ArrowUp") nr = Math.max(1, nr - 1);
          else if (e.key === "ArrowDown") nr = Math.min(MAX_GRID_ROWS, nr + 1);
          else if (e.key === "ArrowLeft") nc = Math.max(0, nc - 1);
          else if (e.key === "ArrowRight") nc = Math.min(maxC, nc + 1);
          if (nr > this.getTotalRows() - 1) this.ensureRowCapacity(nr + 1);
          const nextEnd = keyOf(nc, nr);
          sh.selection = nextEnd === sh.activeCell ? null : { start: sh.activeCell, end: nextEnd };
          this.scrollToRow(nr);
          this.render();
          this.syncToBlood();
          return;
        }
        let nc = pos.col;
        let nr = pos.row;
        if (e.key === "ArrowUp") nr = Math.max(1, nr - 1);
        else if (e.key === "ArrowDown") nr = Math.min(MAX_GRID_ROWS, nr + 1);
        else if (e.key === "ArrowLeft") nc = Math.max(0, nc - 1);
        else if (e.key === "ArrowRight" || e.key === "Tab") nc = Math.min(COLS - 1, nc + (e.shiftKey ? -1 : 1));
        if (nr > this.getTotalRows() - 1) this.ensureRowCapacity(nr + 1);
        this.scrollToRow(nr);
        this.selectCell(keyOf(Math.max(0, nc), nr));
      } else if (e.key === "F2") {
        e.preventDefault();
        this.startInlineEdit(sh.activeCell);
      } else if (e.key === "Backspace" || e.key === "Delete") {
        e.preventDefault();
        this.clearSelectedCells();
      } else if (!mod && e.key.length === 1) {
        this.startInlineEdit(sh.activeCell, e.key);
      }
    });
  }

  handleWasmCmd(rawBytes) {
    const cmd = new TextDecoder().decode(rawBytes);
    if (cmd === "init") {
      this.syncToBlood();
      return;
    }
    if (cmd.startsWith("tab:")) {
      this.closeContextMenu();
      const name = cmd.slice(4);
      const idx = this.sheets.findIndex((s) => s.name === name);
      if (idx >= 0) {
        this.activeSheetIdx = idx;
        this.editingCell = null;
        this.mode = this.sheet.showImportCard ? "import" : this.sheet.errors.size ? "errors" : "main";
        if (this.scrollEl) this.scrollEl.scrollTop = 0;
        this.lastScrollTop = 0;
        this.recalc(this.sheet);
        this.render();
        this.syncToBlood();
      }
      return;
    }
    if (cmd.startsWith("zoom:")) {
      const pct = parseInt(cmd.slice(5), 10) || 100;
      this.sheet.zoom = pct / 100;
      this.render();
      this.syncToBlood();
      return;
    }
    if (cmd.startsWith("renderer:")) {
      const next = cmd.slice(9);
      this.setRendererMode(next);
      return;
    }
    if (cmd.startsWith("peer-name:")) {
      this.collab?.setDisplayName(cmd.slice(10));
      return;
    }
    if (cmd.startsWith("format:")) {
      const prop = cmd.slice(7);
      const sh = this.sheet;
      const cur = sh.styles.get(sh.activeCell) || {};
      const nextVal = !cur[prop];
      this.forEachSelectedCell(sh, (k) => {
        const s = sh.styles.get(k) || {};
        const nextStyle = { ...s, [prop]: nextVal };
        sh.styles.set(k, nextStyle);
        this.commitOp(OP_TYPES.SET_STYLE, { cell: k, style: nextStyle });
      });
      this.render();
      this.syncToBlood();
      return;
    }
    if (cmd.startsWith("formula-commit:")) {
      const val = cmd.slice("formula-commit:".length);
      this.setCellValue(this.sheet.activeCell, val);
      return;
    }
    if (cmd === "formula-cancel") {
      this.syncToBlood();
      return;
    }
    if (cmd.startsWith("action:")) {
      this.runAction(cmd.slice(7));
    }
  }

  runAction(act) {
    if (act.startsWith("revert-cell:")) {
      this.revertCell(act.slice(12));
      return;
    }
    if (act.startsWith("replace-js:")) {
      this.replaceWithJs(act.slice(11));
      return;
    }
    const sh = this.sheet;
    switch (act) {
      case "mode-main": {
        this.releaseSheetState(this.sheets[0]);
        this.sheets[0] = createQ4Sheet();
        this.activeSheetIdx = 0;
        this.docName = "q4_saas_metrics.csv";
        this.mode = "main";
        this.recalc(this.sheet);
        this.render();
        this.syncToBlood();
        break;
      }
      case "mode-errors": {
        this.releaseSheetState(this.sheets[0]);
        this.sheets[0] = createQ4Sheet();
        this.activeSheetIdx = 0;
        this.docName = "q4_saas_metrics.csv";
        this.mode = "errors";
        const s = this.sheets[0];
        s.revertedBackup = new Map([
          ["E3", s.cells.get("E3")],
          ["E4", s.cells.get("E4")],
          ["F8", s.cells.get("F8")],
        ]);
        // Inject #CYCLE! (E3 -> E4 -> E3) & #NO_EXCEL (F8 =SUM(E2:E11)) matching Bleed Frame 2
        s.cells.set("E3", 'cell("E4") + cell("E5")');
        s.cells.set("E4", 'cell("E3") * 0.5');
        s.cells.set("I3", "E3 -> E4 -> E3");
        s.cells.set("I4", "Reads E3");
        s.cells.set("F8", "=SUM(E2:E11)");
        s.cells.set("I8", "Typed =SUM(E2:E11)");
        s.cells.set("I6", "Fill source");
        s.cells.set("I7", "Shifted formula");
        s.fillPreview = { startRow: 6, endRow: 9, col: 4 };
        s.activeCell = "E3";
        this.recalc(s);
        this.render();
        this.syncToBlood();
        break;
      }
      case "mode-import": {
        const emptyIdx = this.sheets.findIndex((s) => s.showImportCard);
        if (emptyIdx >= 0) {
          this.activeSheetIdx = emptyIdx;
        } else {
          this.sheets.push(createEmptySheet(`Sheet${this.sheets.length + 1}`));
          this.activeSheetIdx = this.sheets.length - 1;
        }
        this.sheet.showImportCard = true;
        this.docName = "untitled";
        this.mode = "import";
        this.render();
        this.syncToBlood();
        break;
      }
      case "load-50k": {
        this.load50kSample();
        break;
      }
      case "import-csv": {
        this.fileInput?.click();
        break;
      }
      case "export-csv": {
        this.exportCsv();
        break;
      }
      case "add-sheet": {
        const name = `Sheet${this.sheets.length + 1}`;
        const ns = createEmptySheet(name);
        this.sheets.push(ns);
        this.activeSheetIdx = this.sheets.length - 1;
        this.mode = "import";
        this.commitOp(OP_TYPES.ADD_SHEET, { name, sheetId: ns.id });
        this.render();
        this.syncToBlood();
        break;
      }
      case "undo":
        this.undo();
        break;
      case "redo":
        this.redo();
        break;
      case "clear-cell":
        this.clearSelectedCells();
        break;
      case "fmt-currency":
        this.forEachSelectedCell(sh, (k) => {
          const fmt = { type: "currency", decimals: 2 };
          sh.formats.set(k, fmt);
          this.commitOp(OP_TYPES.SET_FORMAT, { cell: k, format: fmt });
        });
        this.render();
        this.syncToBlood();
        break;
      case "fmt-percent":
        this.forEachSelectedCell(sh, (k) => {
          const fmt = { type: "percent", decimals: 1, signed: true };
          sh.formats.set(k, fmt);
          this.commitOp(OP_TYPES.SET_FORMAT, { cell: k, format: fmt });
        });
        this.render();
        this.syncToBlood();
        break;
      case "fmt-decimals": {
        const f = sh.formats.get(sh.activeCell) || { type: "number", decimals: 0 };
        const nextDec = f.decimals === 2 ? 0 : 2;
        this.forEachSelectedCell(sh, (k) => {
          const curF = sh.formats.get(k) || { type: "number", decimals: 0 };
          const fmt = { ...curF, decimals: nextDec };
          sh.formats.set(k, fmt);
          this.commitOp(OP_TYPES.SET_FORMAT, { cell: k, format: fmt });
        });
        this.render();
        this.syncToBlood();
        break;
      }
      case "align-left":
      case "align-center":
      case "align-right": {
        const align = act.slice(6);
        this.forEachSelectedCell(sh, (k) => {
          const cur = sh.styles.get(k) || {};
          const nextStyle = { ...cur, align };
          sh.styles.set(k, nextStyle);
          this.commitOp(OP_TYPES.SET_STYLE, { cell: k, style: nextStyle });
        });
        this.render();
        this.syncToBlood();
        break;
      }
      case "toggle-gridlines":
        sh.showGridlines = !sh.showGridlines;
        this.render();
        break;
      case "sort-toggle":
      case "sort-asc":
      case "sort-desc": {
        const p = parseKey(sh.activeCell);
        if (!p) break;
        sh.sortCol = p.col;
        sh.sortAsc = act === "sort-asc" ? true : act === "sort-desc" ? false : !sh.sortAsc;
        this.sortSheetRows(sh, p.col, sh.sortAsc);
        this.showToast(`Sorted by ${idxToCol(p.col)} (${sh.sortAsc ? "asc" : "desc"})`);
        break;
      }
      case "toggle-filter":
        sh.filterActive = !sh.filterActive;
        this.render();
        this.showToast(sh.filterActive ? "Showing Active rows only" : "Filter cleared");
        break;
      case "recalc":
        this.recalc(sh);
        this.render();
        this.syncToBlood();
        this.showToast(`Recalculated in ${sh.lastEvalMs.toFixed(2)} ms`);
        break;
      case "zoom-100":
        sh.zoom = 1;
        this.render();
        this.syncToBlood();
        break;
      case "zoom-115":
        sh.zoom = 1.15;
        this.render();
        this.syncToBlood();
        break;
      case "copy-tsv": {
        const bounds = this.getSelectionBounds(sh);
        const txt = this.getSelectionTsv(sh);
        navigator.clipboard?.writeText(txt).catch(() => {});
        this.showToast(`Copied ${bounds.label}`);
        break;
      }
      case "share-opened": {
        this.syncToBlood();
        break;
      }
      case "start-room": {
        this.collab.startNewRoom().then((link) => {
          navigator.clipboard?.writeText(link).catch(() => {});
          this.showToast("Live E2EE room started — link copied");
          this.syncToBlood();
        }).catch(() => this.showToast("Could not start live room"));
        break;
      }
      case "copy-share": {
        const link = this.collab.getShareLink();
        navigator.clipboard?.writeText(link).catch(() => {});
        this.showToast(this.collab.roomId ? "Room link copied" : "Workbook link copied");
        break;
      }
      case "copy-snapshot": {
        this.collab.encodeSnapshotLink().then((link) => {
          navigator.clipboard?.writeText(link).catch(() => {});
          this.showToast("Zero-server snapshot link copied");
        }).catch(() => this.showToast("Snapshot too large or failed"));
        break;
      }
      case "leave-room": {
        this.collab.leaveRoom();
        this.showToast("Left live room");
        break;
      }
      case "open-help":
        this.showToast("Keys: Arrows, Enter/F2 edit, Del clear, Ctrl+Z undo, Ctrl+C/V TSV");
        break;
      default:
        break;
    }
  }

  sortSheetRows(sh, colIdx, asc) {
    if (sh.virtualRows > 0) return;
    const endRow = sh.totalRow > 1 ? sh.totalRow - 1 : sh.rowCount;
    let orderedRowNums = null;
    if (this.calcBridge && sh.wasmHandle && sh.wasmSynced && sh.lastEvalEngine !== "js-sandbox") {
      orderedRowNums = this.calcBridge.sortRows(sh.wasmHandle, colIdx, 2, endRow, asc, COLS);
      sh.lastSortEngine = "blood-wasm";
    }
    let rows;
    if (orderedRowNums && orderedRowNums.length > 0) {
      rows = orderedRowNums.map((r) => {
        const entries = [];
        for (let c = 0; c < COLS; c++) entries.push([sh.cells.get(keyOf(c, r)), sh.formats.get(keyOf(c, r)), sh.styles.get(keyOf(c, r))]);
        return { entries };
      });
    } else {
      sh.lastSortEngine = "js-fallback";
      rows = [];
      for (let r = 2; r <= endRow; r++) {
        let any = false;
        for (let c = 0; c < COLS; c++) {
          if (sh.cells.has(keyOf(c, r))) { any = true; break; }
        }
        if (!any) continue;
        const entries = [];
        for (let c = 0; c < COLS; c++) entries.push([sh.cells.get(keyOf(c, r)), sh.formats.get(keyOf(c, r)), sh.styles.get(keyOf(c, r))]);
        const sortVal = this.evalCellValue(sh, keyOf(colIdx, r));
        rows.push({ sortVal, entries });
      }
      rows.sort((a, b) => {
        const av = typeof a.sortVal === "number" ? a.sortVal : String(a.sortVal ?? "");
        const bv = typeof b.sortVal === "number" ? b.sortVal : String(b.sortVal ?? "");
        if (typeof av === "number" && typeof bv === "number") return asc ? av - bv : bv - av;
        return asc ? String(av).localeCompare(String(bv)) : String(bv).localeCompare(String(av));
      });
    }
    const deltas = [];
    const batchEntries = [];
    rows.forEach((row, i) => {
      const rn = i + 2;
      for (let c = 0; c < COLS; c++) {
        const k = keyOf(c, rn);
        const [v, f, st] = row.entries[c];
        const before = sh.cells.has(k) ? sh.cells.get(k) : null;
        const after = v !== undefined ? v : null;
        if (before !== after) {
          deltas.push({ cell: k, before, after });
          batchEntries.push([k, after ?? ""]);
        }
        if (v !== undefined) sh.cells.set(k, v);
        else sh.cells.delete(k);
        if (f) sh.formats.set(k, f);
        else sh.formats.delete(k);
        if (st) sh.styles.set(k, st);
        else sh.styles.delete(k);
      }
    });
    if (deltas.length) {
      this.recordDeltaUndo(sh, deltas);
      this.commitOp(OP_TYPES.SORT_ROWS, { colIdx, asc, entries: batchEntries });
    }
    this.markFullDirty(sh);
    this.recalc(sh);
    this.render();
    this.syncToBlood();
  }

  markDirty(sh, k) {
    if (!sh) return;
    if (!sh.dirtyKeys) sh.dirtyKeys = new Set();
    sh.dirtyKeys.add(k);
  }

  markFullDirty(sh) {
    if (!sh) return;
    sh.wasmSynced = false;
    sh.workerSyncedGen = 0;
    if (sh.dirtyKeys) sh.dirtyKeys.clear();
  }

  releaseSheetState(sh) {
    if (!sh) return;
    if (sh.wasmHandle && this.calcBridge) {
      this.calcBridge.closeSheet(sh.wasmHandle);
    }
    sh.wasmHandle = 0n;
    sh.wasmSynced = false;
    sh.workerSyncedGen = 0;
  }

  pushUndo() {
    const sh = this.sheet;
    this.undoStack.push({
      kind: "snapshot",
      sheetIdx: this.activeSheetIdx,
      sheetId: sh.id,
      cells: new Map(sh.cells),
      fillPreview: sh.fillPreview ? { ...sh.fillPreview } : null,
      revertedBackup: sh.revertedBackup ? new Map(sh.revertedBackup) : null,
    });
    if (this.undoStack.length > 40) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  recordDeltaUndo(sh, deltas) {
    if (!deltas || !deltas.length) return;
    this.undoStack.push({
      kind: "delta",
      sheetIdx: this.sheets.indexOf(sh),
      sheetId: sh.id,
      deltas,
      fillPreview: sh.fillPreview ? { ...sh.fillPreview } : null,
    });
    if (this.undoStack.length > 80) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  _applyUndoEntry(entry, direction) {
    const sh = this.sheets.find((s) => s.id === entry.sheetId) || this.sheets[entry.sheetIdx];
    if (!sh) return;
    if (entry.kind === "delta") {
      const batch = [];
      for (const d of entry.deltas) {
        const targetVal = direction === "undo" ? d.before : d.after;
        if (targetVal === null || targetVal === undefined || targetVal === "") {
          sh.cells.delete(d.cell);
          batch.push([d.cell, ""]);
        } else {
          sh.cells.set(d.cell, String(targetVal));
          batch.push([d.cell, String(targetVal)]);
        }
        this.markDirty(sh, d.cell);
      }
      // Emit forward LWW ops so peers converge without reverting other users' cells.
      if (batch.length === 1) {
        this.commitOp(OP_TYPES.SET_CELL, { cell: batch[0][0], value: batch[0][1] });
      } else if (batch.length > 1) {
        this.commitOp(OP_TYPES.SET_CELLS_BATCH, { entries: batch });
      }
    } else {
      sh.cells = entry.cells;
      sh.fillPreview = entry.fillPreview;
      sh.revertedBackup = entry.revertedBackup;
      this.markFullDirty(sh);
    }
    this.recalc(sh);
    this.render();
    this.syncToBlood();
  }

  undo() {
    const entry = this.undoStack.pop();
    if (!entry) return;
    const sh = this.sheets.find((s) => s.id === entry.sheetId) || this.sheets[entry.sheetIdx];
    if (!sh) return;
    if (entry.kind === "delta") {
      this.redoStack.push(entry);
      this._applyUndoEntry(entry, "undo");
    } else {
      this.redoStack.push({
        kind: "snapshot",
        sheetIdx: entry.sheetIdx,
        sheetId: sh.id,
        cells: new Map(sh.cells),
        fillPreview: sh.fillPreview ? { ...sh.fillPreview } : null,
        revertedBackup: sh.revertedBackup ? new Map(sh.revertedBackup) : null,
      });
      this._applyUndoEntry(entry, "undo");
    }
  }

  redo() {
    const entry = this.redoStack.pop();
    if (!entry) return;
    const sh = this.sheets.find((s) => s.id === entry.sheetId) || this.sheets[entry.sheetIdx];
    if (!sh) return;
    if (entry.kind === "delta") {
      this.undoStack.push(entry);
      this._applyUndoEntry(entry, "redo");
    } else {
      this.undoStack.push({
        kind: "snapshot",
        sheetIdx: entry.sheetIdx,
        sheetId: sh.id,
        cells: new Map(sh.cells),
        fillPreview: sh.fillPreview ? { ...sh.fillPreview } : null,
        revertedBackup: sh.revertedBackup ? new Map(sh.revertedBackup) : null,
      });
      this._applyUndoEntry(entry, "redo");
    }
  }

  getRawCell(sh, k) {
    if (sh.cells.has(k)) return sh.cells.get(k);
    if (sh.virtualGen && sh.virtualRows > 0) {
      const p = parseKey(k);
      if (p && p.row >= 1 && p.row <= sh.virtualRows && p.col >= 0 && p.col < 9) {
        return sh.virtualGen(p.row)[p.col] ?? "";
      }
    }
    return "";
  }

  // --- Sync-Ready Operation Log & CRDT/LWW Hooks (future blood-web pkg/sync) ---
  getSyncLog() {
    return this.syncLog;
  }

  subscribeOps(fn) {
    return this.syncLog.subscribe(fn);
  }

  commitOp(type, payload, { record = true } = {}) {
    if (record && !this._applyingRemote) {
      const sh = this.sheet;
      return this.syncLog.recordLocal(sh?.id ?? 0, sh?.name ?? "", type, payload);
    }
    return null;
  }

  applyRemoteOp(op) {
    const res = this.syncLog.acceptRemote(op);
    if (!res.applied) return false;
    this._applyingRemote = true;
    try {
      const sh =
        (op.sheetId && this.sheets.find((s) => s.id === op.sheetId)) ||
        this.sheets.find((s) => s.name === op.sheetName) ||
        this.sheet;
      const p = op.payload || {};
      switch (op.type) {
        case OP_TYPES.SET_CELL:
          sh.showImportCard = false;
          if (p.value === "" || p.value === null || p.value === undefined) sh.cells.delete(p.cell);
          else sh.cells.set(p.cell, String(p.value));
          this.markDirty(sh, p.cell);
          this.recalc(sh);
          break;
        case OP_TYPES.SET_CELLS_BATCH:
        case OP_TYPES.SORT_ROWS:
          sh.showImportCard = false;
          for (const [k, v] of p.entries || []) {
            if (v === "" || v === null || v === undefined) sh.cells.delete(k);
            else sh.cells.set(k, String(v));
            this.markDirty(sh, k);
          }
          if (p.rowCount) sh.rowCount = Math.max(sh.rowCount, p.rowCount);
          this.recalc(sh);
          break;
        case OP_TYPES.SET_FORMAT:
          if (p.format) sh.formats.set(p.cell, { ...p.format });
          break;
        case OP_TYPES.SET_STYLE:
          if (p.style) sh.styles.set(p.cell, { ...p.style });
          break;
        case OP_TYPES.ADD_SHEET:
          if (p.name && !this.sheets.some((s) => s.name === p.name || (p.sheetId && s.id === p.sheetId))) {
            const ns = createEmptySheet(p.name);
            if (p.sheetId) {
              ns.id = p.sheetId;
              if (p.sheetId >= _nextSheetId) _nextSheetId = p.sheetId + 1;
            }
            this.sheets.push(ns);
          }
          break;
        case OP_TYPES.DUPLICATE_SHEET: {
          if (p.name && !this.sheets.some((s) => s.name === p.name)) {
            const src = this.sheets.find((s) => (p.srcId && s.id === p.srcId) || s.name === p.srcName);
            if (src) this.duplicateSheet(this.sheets.indexOf(src), { record: false, forcedName: p.name, forcedId: p.sheetId });
          }
          break;
        }
        case OP_TYPES.MOVE_SHEET: {
          const target = this.sheets.find((s) => (p.sheetId && s.id === p.sheetId) || s.name === p.name);
          if (target && typeof p.toIdx === "number") {
            const fromIdx = this.sheets.indexOf(target);
            const toIdx = Math.max(0, Math.min(this.sheets.length - 1, p.toIdx));
            if (fromIdx !== toIdx) {
              const [mv] = this.sheets.splice(fromIdx, 1);
              this.sheets.splice(toIdx, 0, mv);
              if (this.activeSheetIdx === fromIdx) this.activeSheetIdx = toIdx;
            }
          }
          break;
        }
        case OP_TYPES.RENAME_SHEET:
          if (p.newName) {
            const target = this.sheets.find((s) => (p.sheetId && s.id === p.sheetId) || s.name === p.oldName);
            if (target) target.name = p.newName;
          }
          break;
        case OP_TYPES.DELETE_SHEET:
          if (this.sheets.length > 1) {
            const idx = this.sheets.findIndex((s) => (p.sheetId && s.id === p.sheetId) || s.name === p.name);
            if (idx >= 0) this.deleteSheet(idx, { record: false });
          }
          break;
        default:
          break;
      }
      this.render();
      this.syncToBlood();
      return true;
    } finally {
      this._applyingRemote = false;
    }
  }

  applyRemoteOps(ops) {
    let applied = 0;
    for (let i = 0; i < ops.length; i++) {
      if (this.applyRemoteOp(ops[i])) applied++;
    }
    return applied;
  }

  exportSnapshot() {
    return {
      version: 2,
      docName: this.docName,
      activeSheetIdx: this.activeSheetIdx,
      clock: this.syncLog.clock,
      lww: this.syncLog.getVersionMap(),
      sheets: this.sheets.map((s) => ({
        id: s.id,
        name: s.name,
        rowCount: s.rowCount,
        totalRow: s.totalRow,
        activeCell: s.activeCell,
        showImportCard: s.showImportCard,
        cells: Array.from(s.cells.entries()),
        formats: Array.from(s.formats.entries()),
        styles: Array.from(s.styles.entries()),
      })),
    };
  }

  importSnapshot(snap) {
    if (!snap || !Array.isArray(snap.sheets) || !snap.sheets.length) return false;
    for (const s of this.sheets) this.releaseSheetState(s);
    this.docName = snap.docName || this.docName;
    this.sheets = snap.sheets.map((raw) => {
      const sh = createEmptySheet(raw.name || "Sheet1");
      if (raw.id) {
        sh.id = raw.id;
        if (raw.id >= _nextSheetId) _nextSheetId = raw.id + 1;
      }
      sh.rowCount = raw.rowCount || MIN_VISIBLE_ROWS;
      sh.totalRow = raw.totalRow ?? -1;
      sh.activeCell = raw.activeCell || "A1";
      sh.showImportCard = !!raw.showImportCard;
      sh.cells = new Map(raw.cells || []);
      sh.formats = new Map(raw.formats || []);
      sh.styles = new Map(raw.styles || []);
      return sh;
    });
    this.activeSheetIdx = Math.min(this.sheets.length - 1, Math.max(0, snap.activeSheetIdx || 0));
    this.syncLog.reset({ nextClock: snap.clock || 0, versionMap: snap.lww || null });
    this.editingCell = null;
    this.recalc(this.sheet);
    this.render();
    this.syncToBlood();
    return true;
  }

  setCellValue(k, val) {
    const sh = this.sheet;
    const before = sh.cells.has(k) ? sh.cells.get(k) : null;
    const after = val === "" ? null : val;
    if (before !== after) {
      this.recordDeltaUndo(sh, [{ cell: k, before, after }]);
    }
    sh.showImportCard = false;
    if (val === "") sh.cells.delete(k);
    else sh.cells.set(k, val);
    this.markDirty(sh, k);
    this.commitOp(OP_TYPES.SET_CELL, { cell: k, value: val });
    this.recalc(sh);
    this.render();
    this.syncToBlood();
  }

  revertCell(k) {
    const sh = this.sheet;
    const prev = sh.revertedBackup?.get(k);
    const deltas = [];
    const batch = [];
    const applyOne = (key, val) => {
      const before = sh.cells.has(key) ? sh.cells.get(key) : null;
      const after = val === undefined || val === null || val === "" ? null : val;
      if (before !== after) {
        deltas.push({ cell: key, before, after });
        batch.push([key, after ?? ""]);
      }
      if (after === null) sh.cells.delete(key);
      else sh.cells.set(key, after);
      this.markDirty(sh, key);
    };
    applyOne(k, prev);
    if (k === "E3" && sh.revertedBackup?.has("E4")) {
      applyOne("E4", sh.revertedBackup.get("E4"));
      applyOne("I3", "Volume tier");
      applyOne("I4", "Annual prepay");
    }
    if (deltas.length) {
      this.recordDeltaUndo(sh, deltas);
      this.commitOp(OP_TYPES.SET_CELLS_BATCH, { entries: batch });
    }
    sh.fillPreview = null;
    this.recalc(sh);
    this.render();
    this.syncToBlood();
    this.showToast(`Reverted ${k}`);
  }

  replaceWithJs(k) {
    const sh = this.sheet;
    const jsExpr = 'range("E2:E11").reduce((a, b) => a + b, 0)';
    const deltas = [{ cell: k, before: sh.cells.get(k) ?? null, after: jsExpr }];
    const batch = [[k, jsExpr]];
    sh.cells.set(k, jsExpr);
    const fmt = { type: "currency", decimals: 2 };
    sh.formats.set(k, fmt);
    this.markDirty(sh, k);
    this.commitOp(OP_TYPES.SET_FORMAT, { cell: k, format: fmt });
    if (k === "F8") {
      deltas.push({ cell: "I8", before: sh.cells.get("I8") ?? null, after: "Converted to JS reduce" });
      sh.cells.set("I8", "Converted to JS reduce");
      this.markDirty(sh, "I8");
      batch.push(["I8", "Converted to JS reduce"]);
    }
    this.recordDeltaUndo(sh, deltas);
    this.commitOp(OP_TYPES.SET_CELLS_BATCH, { entries: batch });
    this.recalc(sh);
    this.render();
    this.syncToBlood();
    this.showToast(`Converted ${k} to plain JavaScript`);
  }

  applyWasmCalc(sh, bridge, dirtyList) {
    if (!bridge) return null;
    if (!sh.wasmHandle) sh.wasmHandle = bridge.openSheet();
    const wasJsSandbox = sh.lastEvalEngine === "js-sandbox";
    let canPatch = sh.wasmSynced && dirtyList.length > 0 && dirtyList.length < Math.max(64, sh.cells.size / 4);
    let res;
    if (canPatch) {
      const records = dirtyList.map((k) => [k, sh.cells.has(k) ? sh.cells.get(k) : ""]);
      res = bridge.run(CALC_OP.PATCH, sh.wasmHandle, sh.totalRow, records);
    } else {
      const records = Array.from(sh.cells.entries());
      res = bridge.run(CALC_OP.LOAD, sh.wasmHandle, sh.totalRow, records);
    }
    if (!res) return null;
    sh.wasmSynced = true;
    if (res.status !== 0) {
      // Sheet contains arbitrary JS outside Blood WASM's bytecode subset -> route to Tier-2 JS sandbox.
      return { unsupported: true };
    }
    if (canPatch && wasJsSandbox) {
      // Sheet just removed its last arbitrary JS expression; run one full WASM load so every formula value is fresh.
      canPatch = false;
      res = bridge.run(CALC_OP.LOAD, sh.wasmHandle, sh.totalRow, Array.from(sh.cells.entries()));
      if (!res || res.status !== 0) return { unsupported: true };
    }
    if (canPatch) {
      for (let i = 0; i < res.updates.length; i++) {
        const [k, tag, val] = res.updates[i];
        if (tag === 1 || tag === 3) sh.evalCache.set(k, val);
        else if (tag === 2) sh.evalCache.set(k, sh.cells.get(k) ?? "");
        else sh.evalCache.delete(k);
      }
    } else {
      const nextCache = new Map();
      for (const [k, raw] of sh.cells.entries()) {
        if (sh.totalRow > 0 && k === `I${sh.totalRow}`) continue;
        if (!isFormula(raw)) nextCache.set(k, raw);
      }
      for (let i = 0; i < res.updates.length; i++) {
        const [k, tag, val] = res.updates[i];
        if (tag === 1 || tag === 3) nextCache.set(k, val);
      }
      sh.evalCache = nextCache;
    }
    sh.errors = res.errors;
    sh.lastEvalMs = res.elapsedMs;
    sh.lastEvalEngine = res.formulaCount > 0 ? "blood-wasm" : "static";
    sh.lastDirtyCount = res.dirtyCount;
    sh.lastEvalMode = canPatch ? "patch" : "load";
    sh.workerSyncedGen = 0; // Worker is now behind Blood WASM; will full-load if ever promoted to JS sandbox.
    if (sh.dirtyKeys) sh.dirtyKeys.clear();
    return { unsupported: false };
  }

  dispatchWorkerEval(sh, reqId, dirtyList) {
    if (!this.sandboxFrame) this.initWorker();
    if (!this.sandboxFrame) return Promise.resolve();

    const activeAtSend = sh.activeCell;
    const usePatch =
      sh.workerSyncedGen === this.sandboxGen &&
      dirtyList.length > 0 &&
      dirtyList.length < Math.max(64, sh.cells.size / 4);

    let payload;
    if (usePatch) {
      const upserts = [];
      const deletes = [];
      for (let i = 0; i < dirtyList.length; i++) {
        const k = dirtyList[i];
        if (sh.cells.has(k)) upserts.push([k, sh.cells.get(k)]);
        else deletes.push(k);
      }
      payload = { id: reqId, op: "patch", sheetId: sh.id, totalRow: sh.totalRow, upserts, deletes };
    } else {
      payload = { id: reqId, op: "load", sheetId: sh.id, totalRow: sh.totalRow, entries: Array.from(sh.cells.entries()) };
    }

    return this.workerReadyPromise.then(() => {
      if (reqId !== this.workerSeq || !this.sandboxFrame?.contentWindow) return;
      // If sandbox respawned while waiting for workerReadyPromise, force a full load.
      if (payload.op === "patch" && sh.workerSyncedGen !== this.sandboxGen) {
        payload = { id: reqId, op: "load", sheetId: sh.id, totalRow: sh.totalRow, entries: Array.from(sh.cells.entries()) };
      }
      const sendGen = this.sandboxGen;
      return new Promise((resolve) => {
        if (this.workerTimer) {
          clearTimeout(this.workerTimer);
          this.workerTimer = null;
        }

        this._pendingListeners.set(reqId, (data) => {
          if (this.workerTimer) {
            clearTimeout(this.workerTimer);
            this.workerTimer = null;
          }
          if (reqId !== this.workerSeq) {
            resolve();
            return;
          }
          if (data.full === false) {
            const dels = data.evalDeletes || [];
            for (let i = 0; i < dels.length; i++) sh.evalCache.delete(dels[i]);
            const delta = data.evalDelta || [];
            for (let i = 0; i < delta.length; i++) sh.evalCache.set(delta[i][0], delta[i][1]);
          } else {
            sh.evalCache = new Map(data.evalCache || []);
          }
          sh.errors = new Map(data.errors || []);
          sh.lastEvalMs = typeof data.elapsedMs === "number" ? data.elapsedMs : 0.04;
          sh.lastEvalEngine = "js-sandbox";
          sh.lastDirtyCount = typeof data.dirtyCount === "number" ? data.dirtyCount : 0;
          sh.lastEvalMode = data.full === false ? "patch" : "load";
          sh.workerSyncedGen = sendGen;
          if (sh.dirtyKeys) sh.dirtyKeys.clear();
          if (sh === this.sheet) {
            this.render();
            this.syncToBlood();
          }
          resolve();
        });

        const timeoutMs = payload.op === "load" && sh.cells.size > 2000 ? 1200 : 350;
        this.workerTimer = setTimeout(() => {
          if (reqId !== this.workerSeq) {
            resolve();
            return;
          }
          this._pendingListeners.delete(reqId);
          // Tear down and respawn the entire sandboxed iframe + worker on timeout/hang.
          this.initWorker();
          const staticCache = new Map();
          for (const [k, raw] of sh.cells.entries()) {
            if (sh.totalRow > 0 && k === `I${sh.totalRow}`) continue;
            if (!isFormula(raw)) {
              const n = this.parseNum(raw);
              staticCache.set(k, n !== null ? n : raw);
            }
          }
          sh.evalCache = staticCache;
          sh.errors = new Map();
          const errKey = isFormula(sh.cells.get(activeAtSend))
            ? activeAtSend
            : Array.from(sh.cells.keys()).find((k) => isFormula(sh.cells.get(k))) || activeAtSend;
          sh.errors.set(errKey, {
            code: "#TIMEOUT!",
            type: "timeout",
            message: `Formula exceeded ${timeoutMs}ms execution limit and sandbox was terminated.`,
          });
          sh.lastEvalMs = timeoutMs;
          sh.lastEvalEngine = "js-sandbox";
          sh.workerSyncedGen = 0;
          if (sh.dirtyKeys) sh.dirtyKeys.clear();
          if (sh === this.sheet) {
            this.render();
            this.syncToBlood();
          }
          resolve();
        }, timeoutMs);

        this.sandboxFrame.contentWindow.postMessage(
          { __bcHost: 1, type: "eval", payload },
          "*",
        );
      });
    });
  }

  recalc(sh) {
    const reqId = ++this.workerSeq;
    const dirtyList = sh.dirtyKeys ? Array.from(sh.dirtyKeys) : [];

    // Fast path: if sheet has zero cells, resolve immediately.
    if (sh.cells.size === 0) {
      sh.evalCache = new Map();
      sh.errors = new Map();
      sh.lastEvalMs = 0.01;
      sh.lastEvalEngine = "static";
      sh.lastDirtyCount = 0;
      sh.wasmSynced = false;
      sh.workerSyncedGen = 0;
      if (sh.dirtyKeys) sh.dirtyKeys.clear();
      this.pendingRecalc = Promise.resolve();
      return this.pendingRecalc;
    }

    // Tier 1: Native Blood 0.0.26 WASM calculation engine (bc_calc) — synchronous once instantiated!
    if (this.calcBridge) {
      // If we are already synced in Tier-2 JS sandbox and only patching cells that don't remove arbitrary JS,
      // still check Blood WASM first (O(dirty) patch!) so removing an arbitrary JS formula promotes back to WASM.
      const wasmRes = this.applyWasmCalc(sh, this.calcBridge, dirtyList);
      if (wasmRes && !wasmRes.unsupported) {
        if (this.workerTimer) {
          clearTimeout(this.workerTimer);
          this.workerTimer = null;
        }
        this.pendingRecalc = Promise.resolve();
        return this.pendingRecalc;
      }
      // Sheet has arbitrary JS expression(s) -> Tier-2 opaque-origin sandboxed iframe + delta worker.
      const p = this.dispatchWorkerEval(sh, reqId, dirtyList);
      this.pendingRecalc = p;
      return p;
    }

    // Boot path (first ~5ms while /bloodcells.wasm compiles): await BloodCalcBridge once, then run Tier 1 or Tier 2.
    const p = this.calcBridgePromise.then((bridge) => {
      if (reqId !== this.workerSeq) return;
      if (bridge) {
        const wasmRes = this.applyWasmCalc(sh, bridge, dirtyList);
        if (wasmRes && !wasmRes.unsupported) {
          if (sh === this.sheet) {
            this.render();
            this.syncToBlood();
          }
          return;
        }
      }
      return this.dispatchWorkerEval(sh, reqId, dirtyList);
    });
    this.pendingRecalc = p;
    return p;
  }

  evalCellValue(sh, k) {
    if (sh.evalCache.has(k)) return sh.evalCache.get(k);
    const raw = this.getRawCell(sh, k);
    const n = this.parseNum(raw);
    return n !== null ? n : raw;
  }

  parseNum(raw) {
    if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
    if (typeof raw !== "string") return null;
    const s = raw.trim();
    if (!s) return null;
    if (/^-?\$[\d,]+(\.\d+)?$/.test(s)) return parseFloat(s.replace(/[$,]/g, ""));
    if (/^[+-]?\d+(\.\d+)?%$/.test(s)) return parseFloat(s) / 100;
    if (/^-?\d+(\.\d+)?$/.test(s)) return parseFloat(s);
    return null;
  }

  getDisplayText(sh, k) {
    if (sh.errors.has(k)) return sh.errors.get(k).code;
    const raw = this.getRawCell(sh, k);
    if (sh.totalRow > 0 && k === `I${sh.totalRow}`) return raw;
    if (raw === "" || raw === undefined || raw === null) return "";
    const fmt = sh.formats.get(k);
    if (!fmt && typeof raw === "string" && !isFormula(raw) && (/^-?\$[\d,]+(\.\d+)?$/.test(raw.trim()) || /^[+-]?\d+(\.\d+)?%$/.test(raw.trim()))) {
      return raw.trim();
    }
    const val = sh.evalCache.has(k) ? sh.evalCache.get(k) : this.parseNum(raw) ?? raw;
    if (typeof val === "number" && Number.isFinite(val)) {
      if (fmt?.type === "currency") return fmtCurrency(val, fmt.decimals ?? 2);
      if (fmt?.type === "percent") return fmtPercent(val, fmt.decimals ?? 1, !!fmt.signed);
      if (fmt?.decimals !== undefined) return val.toFixed(fmt.decimals);
      return Number.isInteger(val) ? String(val) : val.toFixed(2);
    }
    return String(val ?? "");
  }

  getSelectionBounds(sh = this.sheet) {
    const a = parseKey(sh.selection?.start || sh.activeCell) || { col: 0, row: 1 };
    const b = parseKey(sh.selection?.end || sh.activeCell) || a;
    const r0 = Math.min(a.row, b.row);
    const r1 = Math.max(a.row, b.row);
    const c0 = Math.min(a.col, b.col);
    const c1 = Math.max(a.col, b.col);
    const isRange = r0 !== r1 || c0 !== c1;
    const label = isRange ? `${keyOf(c0, r0)}:${keyOf(c1, r1)}` : keyOf(a.col, a.row);
    return { r0, r1, c0, c1, isRange, label };
  }

  forEachSelectedCell(sh, fn, maxCells = 50000) {
    const { r0, r1, c0, c1 } = this.getSelectionBounds(sh);
    let n = 0;
    for (let r = r0; r <= r1; r++) {
      for (let c = c0; c <= c1; c++) {
        fn(keyOf(c, r), c, r);
        if (++n >= maxCells) return;
      }
    }
  }

  getSelectionTsv(sh = this.sheet) {
    const { r0, r1, c0, c1 } = this.getSelectionBounds(sh);
    const lines = [];
    const maxR = Math.min(r1, r0 + 5000);
    for (let r = r0; r <= maxR; r++) {
      const cols = [];
      for (let c = c0; c <= c1; c++) {
        cols.push(this.getDisplayText(sh, keyOf(c, r)));
      }
      lines.push(cols.join("\t"));
    }
    return lines.join("\n");
  }

  clearSelectedCells() {
    const sh = this.sheet;
    const bounds = this.getSelectionBounds(sh);
    if (!bounds.isRange) {
      this.setCellValue(sh.activeCell, "");
      return;
    }
    sh.showImportCard = false;
    const entries = [];
    const deltas = [];
    this.forEachSelectedCell(sh, (k) => {
      const before = sh.cells.has(k) ? sh.cells.get(k) : null;
      if (before !== null) deltas.push({ cell: k, before, after: null });
      sh.cells.delete(k);
      this.markDirty(sh, k);
      entries.push([k, ""]);
    });
    if (deltas.length) this.recordDeltaUndo(sh, deltas);
    this.commitOp(OP_TYPES.SET_CELLS_BATCH, { entries });
    this.recalc(sh);
    this.render();
    this.syncToBlood();
  }

  pasteText(txt) {
    if (!txt) return;
    if (txt.includes("\t") || txt.includes("\n")) {
      const rows = parseDelimited(txt);
      const start = parseKey(this.sheet.activeCell);
      if (!start) return;
      this.sheet.showImportCard = false;
      const entries = [];
      const deltas = [];
      rows.forEach((cols, ri) => {
        cols.forEach((val, ci) => {
          if (ci < COLS) {
            const dk = keyOf(start.col + ci, start.row + ri);
            const before = this.sheet.cells.has(dk) ? this.sheet.cells.get(dk) : null;
            if (before !== val) deltas.push({ cell: dk, before, after: val });
            this.sheet.cells.set(dk, val);
            this.markDirty(this.sheet, dk);
            entries.push([dk, val]);
          }
        });
      });
      if (deltas.length) this.recordDeltaUndo(this.sheet, deltas);
      this.sheet.rowCount = Math.max(this.sheet.rowCount, start.row + rows.length);
      this.commitOp(OP_TYPES.SET_CELLS_BATCH, { entries, rowCount: this.sheet.rowCount });
      this.recalc(this.sheet);
      this.render();
      this.syncToBlood();
      this.showToast(`Pasted ${rows.length} row(s)`);
    } else {
      this.setCellValue(this.sheet.activeCell, txt);
    }
  }

  cutSelection() {
    const sh = this.sheet;
    const bounds = this.getSelectionBounds(sh);
    const txt = this.getSelectionTsv(sh);
    navigator.clipboard?.writeText(txt).catch(() => {});
    this.clearSelectedCells();
    this.showToast(`Cut ${bounds.label}`);
  }

  closeContextMenu(restoreFocus = false) {
    if (this.ctxMenuEl) {
      const hadFocus = this.ctxMenuEl.contains(document.activeElement);
      this.ctxMenuEl.remove();
      this.ctxMenuEl = null;
      if ((restoreFocus || hadFocus) && this._ctxReturnFocus && document.contains(this._ctxReturnFocus)) {
        try { this._ctxReturnFocus.focus({ preventScroll: true }); } catch {}
      }
      this._ctxReturnFocus = null;
    }
  }

  openContextMenu(cellKey, clientX, clientY) {
    this.closeContextMenu();
    const sh = this.sheet;
    const p = parseKey(cellKey);
    const curBounds = this.getSelectionBounds(sh);
    const insideSel = p && curBounds.isRange && p.row >= curBounds.r0 && p.row <= curBounds.r1 && p.col >= curBounds.c0 && p.col <= curBounds.c1;
    if (!insideSel && (sh.activeCell !== cellKey || sh.selection)) {
      this.selectCell(cellKey);
    }

    const bounds = this.getSelectionBounds(sh);
    const st = sh.styles.get(sh.activeCell) || {};
    const sortDisabled = sh.virtualRows > 0;
    const clearLabel = bounds.isRange ? `Clear ${bounds.label}` : "Clear cell";
    const filterLabel = sh.filterActive ? "Remove filter" : "Create a filter";

    const ICONS = {
      cut: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="6" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M20 4 8.12 15.88"/><path d="M14.47 14.48 20 20"/><path d="M8.12 8.12 12 12"/></svg>',
      copy: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
      paste: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/></svg>',
      trash: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/></svg>',
      filter: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg>',
      sortAsc: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m3 8 4-4 4 4"/><path d="M7 4v16"/><path d="M11 12h4"/><path d="M11 16h7"/><path d="M11 20h10"/></svg>',
      sortDesc: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="m3 16 4 4 4-4"/><path d="M7 20V4"/><path d="M11 4h10"/><path d="M11 8h7"/><path d="M11 12h4"/></svg>',
      currency: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="2" x2="12" y2="22"/><path d="M17 5H9.5a3.5 3.5 0 0 0 0 7h5a3.5 3.5 0 0 1 0 7H6"/></svg>',
      percent: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="5" x2="5" y2="19"/><circle cx="6.5" cy="6.5" r="2.5"/><circle cx="17.5" cy="17.5" r="2.5"/></svg>',
      bold: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 4h8a4 4 0 0 1 0 8H6z"/><path d="M6 12h9a4 4 0 0 1 0 8H6z"/></svg>',
      italic: '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="19" y1="4" x2="10" y2="4"/><line x1="14" y1="20" x2="5" y2="20"/><line x1="15" y1="4" x2="9" y2="20"/></svg>',
    };

    const items = [
      { id: "cut", icon: ICONS.cut, label: "Cut", kbd: "Ctrl+X", run: () => this.cutSelection() },
      { id: "copy", icon: ICONS.copy, label: "Copy", kbd: "Ctrl+C", run: () => this.runAction("copy-tsv") },
      {
        id: "paste",
        icon: ICONS.paste,
        label: "Paste",
        kbd: "Ctrl+V",
        run: () => {
          if (navigator.clipboard?.readText) {
            navigator.clipboard.readText().then((t) => {
              if (t) this.pasteText(t);
              else this.showToast("Clipboard is empty");
            }).catch(() => this.showToast("Use Ctrl+V to paste"));
          } else {
            this.showToast("Use Ctrl+V to paste");
          }
        },
      },
      { sep: true },
      { id: "clear", icon: ICONS.trash, label: clearLabel, kbd: "Del", run: () => this.clearSelectedCells() },
      { sep: true },
      { id: "filter", icon: ICONS.filter, label: filterLabel, checked: sh.filterActive, run: () => this.runAction("toggle-filter") },
      { id: "sort-asc", icon: ICONS.sortAsc, label: `Sort column ${idxToCol(parseKey(sh.activeCell)?.col ?? 0)} A → Z`, disabled: sortDisabled, run: () => this.runAction("sort-asc") },
      { id: "sort-desc", icon: ICONS.sortDesc, label: `Sort column ${idxToCol(parseKey(sh.activeCell)?.col ?? 0)} Z → A`, disabled: sortDisabled, run: () => this.runAction("sort-desc") },
      { sep: true },
      { id: "fmt-currency", icon: ICONS.currency, label: "Format as currency", run: () => this.runAction("fmt-currency") },
      { id: "fmt-percent", icon: ICONS.percent, label: "Format as percent", run: () => this.runAction("fmt-percent") },
      {
        id: "bold",
        icon: ICONS.bold,
        label: "Bold",
        checked: !!st.bold,
        run: () => {
          const next = !st.bold;
          this.forEachSelectedCell(sh, (k) => {
            const cur = sh.styles.get(k) || {};
            sh.styles.set(k, { ...cur, bold: next });
          });
          this.render();
          this.syncToBlood();
        },
      },
      {
        id: "italic",
        icon: ICONS.italic,
        label: "Italic",
        checked: !!st.italic,
        run: () => {
          const next = !st.italic;
          this.forEachSelectedCell(sh, (k) => {
            const cur = sh.styles.get(k) || {};
            sh.styles.set(k, { ...cur, italic: next });
          });
          this.render();
          this.syncToBlood();
        },
      },
    ];

    this.mountContextMenu(items, clientX, clientY);
  }

  mountContextMenu(items, clientX, clientY, opts = {}) {
    this._ctxReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : this.canvasEl;
    const menu = document.createElement("div");
    menu.className = `bc-ctx-menu${opts.className ? ` ${opts.className}` : ""}`;
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", opts.label || "Cell actions");
    menu.style.left = `${clientX}px`;
    menu.style.top = `${clientY}px`;
    menu.addEventListener("contextmenu", (ev) => ev.preventDefault());

    for (const item of items) {
      if (item.sep) {
        const sep = document.createElement("div");
        sep.className = "bc-ctx-sep";
        sep.setAttribute("role", "separator");
        menu.appendChild(sep);
        continue;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "bc-ctx-item";
      btn.setAttribute("role", "menuitem");
      btn.dataset.ctxAction = item.id;
      if (item.disabled) btn.disabled = true;
      const icoHtml = item.icon ? `<span class="bc-ctx-ico" aria-hidden="true">${item.icon}</span>` : "";
      const tailHtml = item.checked ? '<span class="bc-ctx-check" aria-hidden="true">✓</span>' : item.kbd ? `<span class="bc-ctx-kbd" aria-hidden="true">${item.kbd}</span>` : "";
      btn.innerHTML = `${icoHtml}<span class="bc-ctx-label">${item.label}</span>${tailHtml}`;
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (item.disabled) return;
        this.closeContextMenu(false);
        item.run();
      });
      menu.appendChild(btn);
    }

    document.body.appendChild(menu);
    const mr = menu.getBoundingClientRect();
    const pad = 8;
    const rawX = opts.aboveRect ? opts.aboveRect.left : clientX;
    const rawY = opts.aboveRect ? opts.aboveRect.top - mr.height - 6 : clientY;
    const x = Math.min(Math.max(pad, rawX), Math.max(pad, window.innerWidth - mr.width - pad));
    const y = Math.min(Math.max(pad, rawY), Math.max(pad, window.innerHeight - mr.height - pad));
    menu.style.left = `${x}px`;
    menu.style.top = `${y}px`;
    this.ctxMenuEl = menu;
    const firstEnabled = menu.querySelector(".bc-ctx-item:not([disabled])");
    if (firstEnabled instanceof HTMLElement) {
      try { firstEnabled.focus({ preventScroll: true }); } catch {}
    }
  }

  openSheetContextMenu(idx, tabEl, clientX, clientY) {
    this.closeContextMenu();
    this.closeTabRename();
    const sh = this.sheets[idx];
    if (!sh) return;
    const rect = tabEl.getBoundingClientRect();
    const items = [
      { id: "sheet-delete", label: "Delete", disabled: this.sheets.length <= 1, run: () => this.deleteSheet(idx) },
      { id: "sheet-duplicate", label: "Duplicate", run: () => this.duplicateSheet(idx) },
      { id: "sheet-rename", label: "Rename", run: () => this.startTabRename(idx, tabEl) },
      { sep: true },
      { id: "sheet-move-right", label: "Move right", disabled: idx >= this.sheets.length - 1, run: () => this.moveSheet(idx, 1) },
      { id: "sheet-move-left", label: "Move left", disabled: idx <= 0, run: () => this.moveSheet(idx, -1) },
    ];
    this.mountContextMenu(items, clientX, clientY, { className: "is-sheet", aboveRect: rect, label: `Sheet ${sh.name} actions` });
  }

  closeTabRename() {
    if (this.tabRenameEl) {
      this.tabRenameEl.remove();
      this.tabRenameEl = null;
    }
  }

  startTabRename(idx, tabEl) {
    this.closeTabRename();
    const sh = this.sheets[idx];
    if (!sh || !tabEl) return;
    const rect = tabEl.getBoundingClientRect();
    const inp = document.createElement("input");
    inp.type = "text";
    inp.className = "bc-tab-rename-input";
    inp.value = sh.name;
    inp.style.left = `${Math.max(4, rect.left)}px`;
    inp.style.top = `${Math.max(4, rect.top + 2)}px`;
    inp.style.width = `${Math.max(96, rect.width + 16)}px`;
    inp.style.height = `${Math.max(24, rect.height - 4)}px`;

    let done = false;
    const finish = (commit) => {
      if (done) return;
      done = true;
      const raw = inp.value.trim();
      this.closeTabRename();
      if (!commit || raw === sh.name) return;
      if (!raw) {
        this.showToast("Sheet name cannot be empty");
        return;
      }
      if (raw.includes(",") || raw.includes("\x1f")) {
        this.showToast("Sheet name cannot contain commas");
        return;
      }
      if (this.sheets.some((s, i) => i !== idx && s.name === raw)) {
        this.showToast(`Sheet "${raw}" already exists`);
        return;
      }
      const old = sh.name;
      sh.name = raw;
      this.commitOp(OP_TYPES.RENAME_SHEET, { oldName: old, newName: raw, sheetId: sh.id });
      this.render();
      this.syncToBlood();
      this.showToast(`Renamed ${old} to ${raw}`);
    };

    inp.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        finish(true);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        finish(false);
      }
    });
    inp.addEventListener("blur", () => finish(true));

    document.body.appendChild(inp);
    this.tabRenameEl = inp;
    inp.focus();
    inp.select();
  }

  duplicateSheet(idx, { record = true, forcedName = "", forcedId = 0 } = {}) {
    const src = this.sheets[idx];
    if (!src) return;
    const base = `Copy of ${src.name}`;
    let name = forcedName || base;
    let n = 2;
    if (!forcedName) {
      while (this.sheets.some((s) => s.name === name)) {
        name = `${base} ${n++}`;
      }
    }
    const clone = {
      ...src,
      name,
      cells: new Map(src.cells),
      formats: new Map(Array.from(src.formats.entries()).map(([k, v]) => [k, { ...v }])),
      styles: new Map(Array.from(src.styles.entries()).map(([k, v]) => [k, { ...v }])),
      widths: [...src.widths],
      fillPreview: src.fillPreview ? { ...src.fillPreview } : null,
      revertedBackup: src.revertedBackup ? new Map(src.revertedBackup) : null,
      selection: null,
      evalCache: new Map(src.evalCache),
      errors: new Map(Array.from(src.errors.entries()).map(([k, v]) => [k, { ...v }])),
      ...createSheetRuntimeFields(),
    };
    if (forcedId) {
      clone.id = forcedId;
      if (forcedId >= _nextSheetId) _nextSheetId = forcedId + 1;
    }
    const insertAt = idx + 1;
    this.sheets.splice(insertAt, 0, clone);
    for (const st of [this.undoStack, this.redoStack]) {
      for (const snap of st) {
        if (snap.sheetIdx >= insertAt) snap.sheetIdx++;
      }
    }
    if (record) {
      this.commitOp(OP_TYPES.DUPLICATE_SHEET, { srcId: src.id, srcName: src.name, name: clone.name, sheetId: clone.id });
    }
    this.activeSheetIdx = insertAt;
    this.editingCell = null;
    this.recalc(clone);
    this.render();
    this.syncToBlood();
    this.showToast(`Duplicated ${src.name}`);
  }

  deleteSheet(idx, { record = true } = {}) {
    if (this.sheets.length <= 1) return;
    const removed = this.sheets[idx];
    if (!removed) return;
    this.releaseSheetState(removed);
    this.sheets.splice(idx, 1);
    const remap = (stack) => {
      for (let i = stack.length - 1; i >= 0; i--) {
        if (stack[i].sheetIdx === idx) stack.splice(i, 1);
        else if (stack[i].sheetIdx > idx) stack[i].sheetIdx--;
      }
    };
    remap(this.undoStack);
    remap(this.redoStack);
    if (this.activeSheetIdx >= this.sheets.length) this.activeSheetIdx = this.sheets.length - 1;
    else if (this.activeSheetIdx > idx) this.activeSheetIdx--;
    if (record) this.commitOp(OP_TYPES.DELETE_SHEET, { name: removed.name, sheetId: removed.id });
    this.editingCell = null;
    this.recalc(this.sheet);
    this.render();
    this.syncToBlood();
    this.showToast(`Deleted ${removed.name}`);
  }

  moveSheet(idx, delta) {
    const target = idx + delta;
    if (target < 0 || target >= this.sheets.length) return;
    const [moved] = this.sheets.splice(idx, 1);
    this.sheets.splice(target, 0, moved);
    const remapIdx = (cur) => {
      if (cur === idx) return target;
      if (delta > 0 && cur > idx && cur <= target) return cur - 1;
      if (delta < 0 && cur >= target && cur < idx) return cur + 1;
      return cur;
    };
    this.activeSheetIdx = remapIdx(this.activeSheetIdx);
    for (const st of [this.undoStack, this.redoStack]) {
      for (const snap of st) snap.sheetIdx = remapIdx(snap.sheetIdx);
    }
    this.commitOp(OP_TYPES.MOVE_SHEET, { sheetId: moved.id, name: moved.name, toIdx: target });
    this.syncToBlood();
  }

  cellKeyFromPointer(e) {
    if (!this.scrollEl) return null;
    const sh = this.sheet;
    const rect = this.scrollEl.getBoundingClientRect();
    const zoom = sh.zoom || 1;
    const widths = sh.widths.slice(0, 9);
    const x = (e.clientX - rect.left + this.scrollEl.scrollLeft) / zoom;
    const y = (e.clientY - rect.top + this.scrollEl.scrollTop) / zoom - COL_HDR_H;
    const row = Math.max(1, Math.min(this.getTotalRows(), Math.floor(y / ROW_H) + 1));
    let accX = ROW_HDR_W;
    let col = widths.length - 1;
    if (x <= ROW_HDR_W) {
      col = 0;
    } else {
      for (let c = 0; c < widths.length; c++) {
        if (x < accX + widths[c]) {
          col = c;
          break;
        }
        accX += widths[c];
      }
    }
    return keyOf(col, row);
  }

  onSelectStart(k, e) {
    const sh = this.sheet;
    if (document.activeElement && this.isTextInputFocused()) {
      document.activeElement.blur();
    }
    if (this.renderMode !== "dom" && this.canvasEl) {
      try { this.canvasEl.focus({ preventScroll: true }); } catch {}
    }
    const wasEditing = this.editingCell !== null;
    this.editingCell = null;
    if (e.shiftKey) {
      sh.selection = k === sh.activeCell ? null : { start: sh.activeCell, end: k };
      this.dragSelect = { startKey: sh.activeCell, lastKey: k };
    } else {
      const unchanged = !wasEditing && sh.activeCell === k && !sh.selection;
      sh.activeCell = k;
      sh.selection = null;
      this.dragSelect = { startKey: k, lastKey: k };
      if (unchanged) return;
    }
    this.render();
    this.syncToBlood();
  }

  startAutoScroll() {
    if (this.autoScrollTimer) return;
    this.autoScrollTimer = setInterval(() => {
      if (!this.dragFill && !this.dragSelect) {
        this.stopAutoScroll();
        return;
      }
      if (!this.scrollEl) return;
      const rect = this.scrollEl.getBoundingClientRect();
      const { clientY } = this.lastPointer;
      const edge = 28;
      if (clientY > rect.bottom - edge) {
        const step = Math.min(48, Math.max(16, Math.round((clientY - (rect.bottom - edge)) * 0.6 + 16)));
        const targetRow = Math.min(MAX_GRID_ROWS, Math.floor((this.scrollEl.scrollTop + this.scrollEl.clientHeight + step - COL_HDR_H) / ROW_H) + 2);
        this.ensureRowCapacity(targetRow);
        this.scrollEl.scrollTop += step;
        if (this.dragFill) this.updateFillFromPointer(this.lastPointer);
        if (this.dragSelect) this.updateSelectFromPointer(this.lastPointer);
      } else if (clientY < rect.top + COL_HDR_H + edge && this.scrollEl.scrollTop > 0) {
        const step = Math.min(48, Math.max(16, Math.round((rect.top + COL_HDR_H + edge - clientY) * 0.6 + 16)));
        this.scrollEl.scrollTop = Math.max(0, this.scrollEl.scrollTop - step);
        if (this.dragFill) this.updateFillFromPointer(this.lastPointer);
        if (this.dragSelect) this.updateSelectFromPointer(this.lastPointer);
      }
    }, 45);
  }

  stopAutoScroll() {
    if (this.autoScrollTimer) {
      clearInterval(this.autoScrollTimer);
      this.autoScrollTimer = null;
    }
  }

  ensureRowCapacity(minRow) {
    const sh = this.sheet;
    const clamped = Math.min(MAX_GRID_ROWS, Math.max(1, minRow));
    let changed = false;
    if (sh.virtualRows > 0) {
      if (clamped > sh.virtualRows) {
        sh.virtualRows = clamped;
        sh.rowCount = clamped;
        changed = true;
      }
    } else if (clamped > sh.rowCount) {
      sh.rowCount = clamped;
      changed = true;
    }
    if (changed && this.spacerEl) {
      this.spacerEl.style.height = `${COL_HDR_H + this.getTotalRows() * ROW_H}px`;
    }
  }

  scrollToRow(row) {
    if (!this.scrollEl) return;
    const rowTop = (row - 1) * ROW_H;
    const rowBot = row * ROW_H + COL_HDR_H;
    const viewH = this.scrollEl.clientHeight || 600;
    if (rowBot > this.scrollEl.scrollTop + viewH) {
      this.scrollEl.scrollTop = rowBot - viewH;
      this.lastScrollTop = this.scrollEl.scrollTop;
    } else if (rowTop < this.scrollEl.scrollTop) {
      this.scrollEl.scrollTop = rowTop;
      this.lastScrollTop = this.scrollEl.scrollTop;
    }
  }

  updateSelectFromPointer(e) {
    if (!this.dragSelect || !this.scrollEl) return;
    const rect = this.scrollEl.getBoundingClientRect();
    if (e.clientY > rect.bottom - 28) {
      const y = e.clientY - rect.top + this.scrollEl.scrollTop - COL_HDR_H;
      const desired = Math.min(MAX_GRID_ROWS, Math.floor(y / ROW_H) + 2);
      this.ensureRowCapacity(desired);
    }
    const k = this.cellKeyFromPointer(e);
    if (!k || k === this.dragSelect.lastKey) return;
    this.dragSelect.lastKey = k;
    const sh = this.sheet;
    sh.selection = k === this.dragSelect.startKey ? null : { start: this.dragSelect.startKey, end: k };
    this.renderGridRowsOnly();
    this.syncToBlood();
  }

  onSelectMove(e) {
    if (!this.dragSelect || !this.scrollEl) return;
    this.lastPointer = { clientX: e.clientX, clientY: e.clientY };
    const rect = this.scrollEl.getBoundingClientRect();
    if (e.clientY > rect.bottom - 28 || e.clientY < rect.top + COL_HDR_H + 28) {
      this.startAutoScroll();
    }
    this.updateSelectFromPointer(e);
  }

  onSelectEnd() {
    if (!this.dragSelect) return;
    this.dragSelect = null;
    if (!this.dragFill) this.stopAutoScroll();
    this.syncToBlood();
  }

  selectCell(k) {
    this.sheet.activeCell = k;
    this.sheet.selection = null;
    this.editingCell = null;
    this.render();
    this.syncToBlood();
    this.collab?.sendPresence();
  }

  startInlineEdit(k, seedChar) {
    this.editingCell = k;
    this.sheet.activeCell = k;
    this.sheet.selection = null;
    this.render();
    this.collab?.sendPresence();
    const inp = this.renderMode === "dom"
      ? this.contentEl?.querySelector(".bc-cell-editor")
      : this.canvasEditorEl;
    if (inp) {
      if (this.renderMode !== "dom") {
        inp.value = seedChar !== undefined ? seedChar : this.getRawCell(this.sheet, k);
        this.syncCanvasOverlayPositions();
      } else if (seedChar !== undefined) {
        inp.value = seedChar;
      }
      inp.focus();
      const len = inp.value.length;
      try { inp.setSelectionRange(len, len); } catch {}
    }
  }

  load50kSample() {
    const sh = createEmptySheet(this.sheet.name || "Raw_Import");
    sh.showImportCard = false;
    sh.virtualRows = 50000;
    sh.virtualGen = makeSample50kRow;
    sh.rowCount = 50000;
    sh.activeCell = "E2";
    this.releaseSheetState(this.sheets[this.activeSheetIdx]);
    this.sheets[this.activeSheetIdx] = sh;
    this.docName = "sample_50k_rows.csv";
    this.mode = "main";
    if (this.scrollEl) this.scrollEl.scrollTop = 0;
    this.lastScrollTop = 0;
    this.recalc(sh);
    this.render();
    this.syncToBlood();
    this.showToast("Loaded 50,000 rows (sparse virtualized)");
  }

  importCsvBytes(u8Bytes, fileName = "imported.csv") {
    const sh = createEmptySheet(fileName.replace(/\.[^.]+$/, "").slice(0, 18) || "Imported");
    sh.showImportCard = false;
    let parsedRows = 0;
    if (this.calcBridge) {
      sh.wasmHandle = this.calcBridge.openSheet();
      const res = this.calcBridge.parseCsv(sh.wasmHandle, u8Bytes, COLS);
      if (res && res.rowCount > 0) {
        parsedRows = res.rowCount;
        sh.rowCount = Math.max(MIN_VISIBLE_ROWS, res.rowCount);
        sh.cells = res.cells;
        for (let c = 0; c < Math.min(COLS, res.colCount); c++) {
          sh.styles.set(keyOf(c, 1), { bold: true });
        }
        sh.lastCsvEngine = "blood-wasm";
        sh.lastCsvParseMs = res.elapsedMs;
      }
    }
    if (parsedRows === 0) {
      const text = new TextDecoder("utf-8").decode(u8Bytes);
      const parsed = parseDelimited(text);
      if (!parsed.length) return null;
      parsedRows = parsed.length;
      sh.rowCount = Math.max(MIN_VISIBLE_ROWS, parsed.length);
      parsed.forEach((row, ri) => {
        row.forEach((val, ci) => {
          if (ci < COLS && val !== "") sh.cells.set(keyOf(ci, ri + 1), val);
          if (ri === 0 && ci < COLS) sh.styles.set(keyOf(ci, 1), { bold: true });
        });
      });
      sh.lastCsvEngine = "js-fallback";
    }
    this.releaseSheetState(this.sheets[this.activeSheetIdx]);
    this.sheets[this.activeSheetIdx] = sh;
    this.docName = fileName;
    this.mode = "main";
    if (this.scrollEl) this.scrollEl.scrollTop = 0;
    this.lastScrollTop = 0;
    this.markFullDirty(sh);
    this.recalc(sh);
    this.render();
    this.syncToBlood();
    this.showToast(`Imported ${parsedRows.toLocaleString()} rows from ${fileName}`);
    return sh;
  }

  importFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      const ab = reader.result;
      if (!(ab instanceof ArrayBuffer) || ab.byteLength === 0) return;
      this.importCsvBytes(new Uint8Array(ab), file.name);
    };
    reader.readAsArrayBuffer(file);
  }

  buildCsvBytes(sh = this.sheet) {
    const maxR = sh.virtualRows > 0 ? Math.min(sh.virtualRows, 2000) : Math.max(1, sh.rowCount);
    const flat = [];
    let outRows = 0;
    for (let r = 1; r <= maxR; r++) {
      const rowVals = [];
      let hasAny = false;
      for (let c = 0; c < COLS; c++) {
        const v = this.getDisplayText(sh, keyOf(c, r));
        if (v !== "") hasAny = true;
        rowVals.push(v);
      }
      if (hasAny || r === 1) {
        outRows++;
        for (let c = 0; c < COLS; c++) flat.push(rowVals[c]);
      }
    }
    if (this.calcBridge) {
      if (!sh.wasmHandle) sh.wasmHandle = this.calcBridge.openSheet();
      sh.lastExportEngine = "blood-wasm";
      return this.calcBridge.exportCsv(sh.wasmHandle, outRows, COLS, flat);
    }
    sh.lastExportEngine = "js-fallback";
    const lines = [];
    for (let r = 0; r < outRows; r++) {
      const line = [];
      for (let c = 0; c < COLS; c++) line.push(csvEscape(flat[r * COLS + c]));
      lines.push(line.join(","));
    }
    return new TextEncoder().encode(lines.join("\n"));
  }

  exportCsv() {
    const sh = this.sheet;
    const csvBytes = this.buildCsvBytes(sh);
    const blob = new Blob([csvBytes], { type: "text/csv;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${sh.name || "bloodcells"}.csv`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    this.showToast(`Exported ${sh.name}.csv`);
  }

  onFillStart(e) {
    e.preventDefault();
    e.stopPropagation();
    const pos = parseKey(this.sheet.activeCell);
    if (!pos) return;
    this.lastPointer = { clientX: e.clientX, clientY: e.clientY };
    this.dragFill = { col: pos.col, startRow: pos.row, endRow: pos.row };
  }

  updateFillFromPointer(e) {
    if (!this.dragFill || !this.scrollEl) return;
    const rect = this.scrollEl.getBoundingClientRect();
    const y = e.clientY - rect.top + this.scrollEl.scrollTop - COL_HDR_H;
    const rawRow = Math.floor(y / ROW_H) + 1;
    const row = Math.max(this.dragFill.startRow, Math.min(MAX_GRID_ROWS, rawRow));
    if (row >= this.getTotalRows() - 1) {
      this.ensureRowCapacity(row + 4);
    }
    if (row !== this.dragFill.endRow) {
      this.dragFill.endRow = row;
      this.sheet.fillPreview = { col: this.dragFill.col, startRow: this.dragFill.startRow, endRow: row };
      this.renderGridRowsOnly();
    }
  }

  onFillMove(e) {
    if (!this.dragFill || !this.scrollEl) return;
    this.lastPointer = { clientX: e.clientX, clientY: e.clientY };
    const rect = this.scrollEl.getBoundingClientRect();
    if (e.clientY > rect.bottom - 28 || e.clientY < rect.top + COL_HDR_H + 28) {
      this.startAutoScroll();
    }
    this.updateFillFromPointer(e);
  }

  onFillEnd() {
    if (!this.dragFill) return;
    const { col, startRow, endRow } = this.dragFill;
    this.dragFill = null;
    if (!this.dragSelect) this.stopAutoScroll();
    if (endRow > startRow) {
      const sh = this.sheet;
      const srcKey = keyOf(col, startRow);
      const srcRaw = this.getRawCell(sh, srcKey);
      const srcFmt = sh.formats.get(srcKey);
      this.pushUndo();
      this.ensureRowCapacity(endRow + 2);
      const batchEntries = [];
      for (let r = startRow + 1; r <= endRow; r++) {
        const dstKey = keyOf(col, r);
        const val = isFormula(srcRaw) ? shiftFormulaRows(srcRaw, r - startRow) : srcRaw;
        sh.cells.set(dstKey, val);
        this.markDirty(sh, dstKey);
        batchEntries.push([dstKey, val]);
        if (srcFmt) sh.formats.set(dstKey, { ...srcFmt });
      }
      this.commitOp(OP_TYPES.SET_CELLS_BATCH, { entries: batchEntries, rowCount: sh.rowCount });
      sh.fillPreview = null;
      this.recalc(sh);
      this.render();
      this.syncToBlood();
      this.showToast(`Filled ${keyOf(col, startRow)}:${keyOf(col, endRow)}`);
    } else {
      this.sheet.fillPreview = null;
      this.renderGridRowsOnly();
    }
  }

  getTotalRows() {
    return Math.max(MIN_VISIBLE_ROWS, this.sheet.virtualRows || this.sheet.rowCount);
  }

  getActiveRefs() {
    const sh = this.sheet;
    const raw = this.getRawCell(sh, sh.activeCell);
    const deps = extractDeps(raw);
    const map = new Map();
    deps.slice(0, 3).forEach((d, i) => map.set(d, REF_COLORS[i]));
    return { deps, map };
  }

  computeRowMetrics(sh) {
    if (sh.showImportCard) {
      return { rowLabel: "0 rows", meta: "0 cells allocated", status: "sparse grid ready", isErr: false, metaErr: false };
    }
    const totalRows = sh.virtualRows > 0 ? sh.virtualRows : (sh.cells.size > 0 ? Math.max(0, sh.rowCount - 9) : 0);
    const rowLabel = sh.virtualRows > 0 ? `${sh.virtualRows.toLocaleString()} rows` : (sh.name === "Q4_Metrics" ? "100,000 rows" : `${sh.cells.size} cells`);

    if (sh.errors.size > 0) {
      let firstErrKey = sh.errors.keys().next().value;
      for (const [ek, ev] of sh.errors.entries()) {
        if (ev?.type === "cycle") {
          firstErrKey = ek;
          break;
        }
      }
      const firstErr = sh.errors.get(firstErrKey);
      const actErr = sh.errors.get(sh.activeCell);
      const meta = actErr?.type === "cycle" ? "error: cycle detected" : (actErr?.type === "excel" ? "error: Excel syntax" : `${sh.errors.size} errors`);
      return {
        rowLabel,
        meta,
        status: `${sh.errors.size} error${sh.errors.size === 1 ? "" : "s"}   recalc paused on ${firstErrKey}`,
        isErr: true,
        metaErr: !!actErr || firstErr?.type === "cycle",
      };
    }

    const { deps } = this.getActiveRefs();
    const bounds = this.getSelectionBounds(sh);
    if (bounds.isRange) {
      let rSum = 0;
      let rCount = 0;
      let totalCells = 0;
      const cap = 5000;
      for (let r = bounds.r0; r <= bounds.r1 && totalCells < cap; r++) {
        for (let c = bounds.c0; c <= bounds.c1 && totalCells < cap; c++) {
          totalCells++;
          const v = this.evalCellValue(sh, keyOf(c, r));
          if (typeof v === "number" && Number.isFinite(v)) {
            rSum += v;
            rCount++;
          }
        }
      }
      const isCurrencyCol = sh.name === "Q4_Metrics" && bounds.c0 >= 2 && bounds.c1 <= 4;
      const fmtVal = (n) => isCurrencyCol ? fmtCurrency(n) : n.toLocaleString("en-US", { maximumFractionDigits: 2 });
      const status = rCount
        ? `sum ${fmtVal(rSum)}   avg ${fmtVal(rSum / rCount)}   count ${rCount}`
        : `selected ${bounds.label}   ${totalCells} cells`;
      return {
        rowLabel,
        meta: `${bounds.r1 - bounds.r0 + 1}R × ${bounds.c1 - bounds.c0 + 1}C selected  |  ${sh.lastEvalMs.toFixed(2)} ms`,
        status,
        isErr: false,
        metaErr: false,
      };
    }

    const meta = deps.length
      ? `deps: ${deps.slice(0, 4).join(", ")}${deps.length > 4 ? ` (+${deps.length - 4})` : ""}  |  ${sh.lastEvalMs.toFixed(2)} ms`
      : `0 deps  |  ${sh.lastEvalMs.toFixed(2)} ms`;

    // Live summary on column E for Q4_Metrics or numeric sum on active col
    let sum = 0;
    let count = 0;
    if (sh.name === "Q4_Metrics" && sh.virtualRows === 0) {
      for (let r = 2; r <= 11; r++) {
        const v = sh.evalCache.get(`E${r}`);
        if (typeof v === "number" && Number.isFinite(v)) {
          sum += v;
          count++;
        }
      }
      return {
        rowLabel,
        meta,
        status: `sum ${fmtCurrency(sum)}   avg ${fmtCurrency(count ? sum / count : 0)}   count ${count}`,
        isErr: false,
        metaErr: false,
      };
    }

    const p = parseKey(sh.activeCell);
    const col = p ? p.col : 4;
    if (sh.virtualRows > 0) {
      return {
        rowLabel,
        meta: `${sh.virtualRows.toLocaleString()} sparse rows  |  ${sh.lastEvalMs.toFixed(2)} ms`,
        status: `virtualized ${sh.virtualRows.toLocaleString()} rows   0 empty cells allocated`,
        isErr: false,
        metaErr: false,
      };
    }
    for (let r = 2; r < (sh.totalRow > 0 ? sh.totalRow : sh.rowCount); r++) {
      const v = sh.evalCache.get(keyOf(col, r));
      if (typeof v === "number" && Number.isFinite(v)) {
        sum += v;
        count++;
      }
    }
    return {
      rowLabel,
      meta,
      status: count ? `sum ${sum.toLocaleString("en-US", { maximumFractionDigits: 2 })}   avg ${(sum / count).toLocaleString("en-US", { maximumFractionDigits: 2 })}   count ${count}` : `${sh.cells.size} cells allocated`,
      isErr: false,
      metaErr: false,
    };
  }

  render() {
    if (this.renderMode === "canvas") {
      this.refreshBloodGridRefs();
      this.drawGridCanvas();
      this.syncCanvasOverlayPositions();
      this.syncCanvasPopoverState();
      return;
    }
    this.syncGridToBlood();
  }

  renderGridRowsOnly() {
    if (this.renderMode === "canvas") {
      this.drawGridCanvas();
      this.syncCanvasOverlayPositions();
      return;
    }
    this.syncGridToBlood();
  }

  renderOverlays() {
    if (this.renderMode === "canvas") {
      this.syncCanvasOverlayPositions();
      this.syncCanvasPopoverState();
      return;
    }
    this.syncGridToBlood();
  }

  syncCanvasPopoverState() {
    const sh = this.sheet;
    const widths = sh.widths.slice(0, 9);
    const totalW = ROW_HDR_W + widths.reduce((a, b) => a + b, 0);
    const totalRows = this.getTotalRows();
    const cellRect = (k) => {
      const p = parseKey(k);
      if (!p) return null;
      let left = ROW_HDR_W;
      for (let i = 0; i < p.col; i++) left += widths[i] || 120;
      const top = COL_HDR_H + (p.row - 1) * ROW_H;
      return { left, top, w: widths[p.col] || 120, h: ROW_H };
    };
    const needOverlay = sh.showImportCard || sh.errors.size > 0 || this._lastOverlayActive;
    if (!needOverlay) return;
    this._lastOverlayActive = sh.showImportCard || sh.errors.size > 0;
    const gridSyncEl = document.getElementById("bc-grid-sync-input");
    if (!gridSyncEl) return;
    const clean = (s) => String(s ?? "").replace(/[\x1c-\x1f]/g, "");
    let cycleKey = "", cycleChain = "", cycleStyle = "", excelKey = "", excelStyle = "";
    if (!sh.showImportCard) {
      for (const [k, err] of sh.errors.entries()) {
        if (err.type === "cycle" && k === "E3") {
          const rc = cellRect(k);
          if (rc) {
            cycleKey = k;
            cycleChain = clean(err.chain || `${k} -> E4 -> ${k}`);
            cycleStyle = `left: ${rc.left}px; top: ${rc.top + rc.h + 14}px`;
            break;
          }
        }
      }
      for (const [k, err] of sh.errors.entries()) {
        if (err.type === "excel") {
          const rc = cellRect(k);
          if (rc) {
            excelKey = k;
            excelStyle = `left: ${rc.left}px; top: ${rc.top + rc.h + 12}px`;
            break;
          }
        }
      }
    }
    const frame = [
      `width: ${totalW}px; height: ${COL_HDR_H + totalRows * ROW_H}px`,
      "transform-origin: top left",
      `width: ${totalW}px`,
      "",
      "",
      sh.showImportCard ? "1" : "0",
      cycleKey,
      cycleChain,
      cycleStyle,
      excelKey,
      excelStyle,
    ].join("\x1f");
    gridSyncEl.value = frame;
    gridSyncEl.dispatchEvent(new Event("input", { bubbles: true }));
    this.refreshBloodGridRefs();
  }

  syncGridToBlood() {
    this.refreshBloodGridRefs();
    const gridSyncEl = document.getElementById("bc-grid-sync-input");
    if (!gridSyncEl) return;

    const sh = this.sheet;
    const totalRows = this.getTotalRows();
    const widths = sh.widths.slice(0, 9);
    const totalW = ROW_HDR_W + widths.reduce((a, b) => a + b, 0);
    const zoom = sh.zoom || 1;

    const spacerStyle = `width: ${totalW}px; height: ${COL_HDR_H + totalRows * ROW_H}px`;
    const layerStyle = zoom !== 1 ? `transform: scale(${zoom}); transform-origin: top left` : "transform-origin: top left";
    const hdrStyle = `width: ${totalW}px`;

    const viewH = Math.max(600, this.scrollEl?.clientHeight || 640);
    const scrollTop = this.scrollEl?.scrollTop || 0;
    const startRow = Math.max(1, Math.floor(scrollTop / ROW_H) + 1);
    const visCount = Math.min(totalRows - startRow + 1, Math.ceil(viewH / ROW_H) + 4);
    this.visibleStartRow = startRow;
    this.visibleRowsCount = visCount;

    const actPos = parseKey(sh.activeCell);
    const selBounds = this.getSelectionBounds(sh);
    const { map: refMap } = this.getActiveRefs();
    const clean = (s) => String(s ?? "").replace(/[\x1c-\x1f]/g, "");

    const colParts = [];
    for (let c = 0; c < widths.length; c++) {
      const colActive = selBounds.isRange ? (c >= selBounds.c0 && c <= selBounds.c1) : actPos?.col === c;
      colParts.push(`${COL_LETTERS[c]}\x1cwidth: ${widths[c]}px\x1c${colActive ? "1" : "0"}`);
    }

    const rowParts = [];
    const endRow = Math.min(totalRows, startRow + visCount - 1);
    for (let r = startRow; r <= endRow; r++) {
      if (sh.filterActive && r > 1 && r !== sh.totalRow) {
        const st = String(this.getDisplayText(sh, `H${r}`));
        if (st && st !== "Active") continue;
      }

      const rowCls = `bc-row${r === sh.totalRow ? " is-total" : ""}${sh.showGridlines ? "" : " no-grid"}`;
      const rowStyle = `top: ${COL_HDR_H + (r - 1) * ROW_H}px; width: ${totalW}px`;
      const rowActive = selBounds.isRange ? (r >= selBounds.r0 && r <= selBounds.r1) : actPos?.row === r;
      const hdrCls = `bc-row-hdr${rowActive ? " is-active" : ""}`;

      const cellsEnc = [String(r), rowCls, rowStyle, hdrCls];
      for (let c = 0; c < widths.length; c++) {
        const k = keyOf(c, r);
        const st = sh.styles.get(k) || {};
        const err = sh.errors.get(k);
        const isAct = sh.activeCell === k;
        const inRange = selBounds.isRange && r >= selBounds.r0 && r <= selBounds.r1 && c >= selBounds.c0 && c <= selBounds.c1;
        const refCol = !sh.showImportCard && !err && !inRange ? refMap.get(k) : null;
        const inFill =
          sh.fillPreview &&
          c === sh.fillPreview.col &&
          r >= sh.fillPreview.startRow &&
          r <= sh.fillPreview.endRow;

        const isNumericCol = r > 1 && c >= 1 && c <= 5 && sh.name === "Q4_Metrics";
        const isMonoCell = isNumericCol || (r > 1 && c === 6) || st.mono || !!err;
        let cls = "bc-cell";
        if (isMonoCell) cls += " is-mono";
        if (st.bold || r === 1 || r === sh.totalRow) cls += " is-bold";
        if (st.italic) cls += " is-italic";
        if (st.muted) cls += " is-muted";
        if (st.align) cls += ` align-${st.align}`;
        if (inRange && !isAct) cls += " is-selected";
        if (isAct) cls += inRange ? " is-active in-range" : " is-active";
        if (err?.type === "cycle") cls += " is-cycle-err";
        else if (err?.type === "excel") cls += " is-excel-err";
        else if (err) cls += " is-cycle-err";
        if (inFill && !isAct) cls += " is-fill-preview";

        const txt = this.getDisplayText(sh, k);
        if (txt.startsWith("-") && txt.endsWith("%")) cls += " is-neg";
        if (txt === "At risk") cls += " is-neg";

        let style = `width: ${widths[c]}px`;
        if (refCol) {
          style += `; background: ${refCol.bg}; box-shadow: inset 0 0 0 1.5px ${refCol.border}`;
        } else if (inRange && !err) {
          const shadows = [];
          if (r === selBounds.r0) shadows.push("inset 0 1.5px 0 var(--bc-ink)");
          if (r === selBounds.r1) shadows.push("inset 0 -1.5px 0 var(--bc-ink)");
          if (c === selBounds.c0) shadows.push("inset 1.5px 0 0 var(--bc-ink)");
          if (c === selBounds.c1) shadows.push("inset -1.5px 0 0 var(--bc-ink)");
          if (isAct) shadows.push("inset 0 0 0 1.8px var(--bc-ink)");
          if (shadows.length) style += `; box-shadow: ${shadows.join(", ")}`;
        }

        const isEditing = this.editingCell === k;
        const cellText = clean(isEditing ? this.getRawCell(sh, k) : txt);
        const hasKnob =
          (isAct && !sh.showImportCard && !this.editingCell) ||
          (sh.fillPreview && c === sh.fillPreview.col && r === sh.fillPreview.endRow);

        cellsEnc.push(`${k}\x1c${cls}\x1c${style}\x1c${cellText}\x1c${isEditing ? "1" : "0"}\x1c${hasKnob ? "1" : "0"}`);
      }
      rowParts.push(cellsEnc.join("\x1d"));
    }

    const cellRect = (k) => {
      const p = parseKey(k);
      if (!p) return null;
      let left = ROW_HDR_W;
      for (let i = 0; i < p.col; i++) left += widths[i] || 120;
      const top = COL_HDR_H + (p.row - 1) * ROW_H;
      return { left, top, w: widths[p.col] || 120, h: ROW_H };
    };

    let cycleKey = "";
    let cycleChain = "";
    let cycleStyle = "";
    let excelKey = "";
    let excelStyle = "";

    if (!sh.showImportCard) {
      for (const [k, err] of sh.errors.entries()) {
        if (err.type === "cycle" && k === "E3") {
          const rc = cellRect(k);
          if (rc) {
            cycleKey = k;
            cycleChain = clean(err.chain || `${k} -> E4 -> ${k}`);
            cycleStyle = `left: ${rc.left}px; top: ${rc.top + rc.h + 14}px`;
            break;
          }
        }
      }
      for (const [k, err] of sh.errors.entries()) {
        if (err.type === "excel") {
          const rc = cellRect(k);
          if (rc) {
            excelKey = k;
            excelStyle = `left: ${rc.left}px; top: ${rc.top + rc.h + 12}px`;
            break;
          }
        }
      }
    }

    const vw = Math.max(100, this.scrollEl?.clientWidth || 1280);
    const vh = Math.max(100, this.scrollEl?.clientHeight || 640);
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const sl = this.scrollEl?.scrollLeft || 0;
    const st = this.scrollEl?.scrollTop || 0;
    const meta = [vw, vh, dpr, sl, st, sh.activeCell, sh.showGridlines ? "1" : "0", zoom].join(",");

    const frame = [
      spacerStyle,
      layerStyle,
      hdrStyle,
      colParts.join("\x1e"),
      rowParts.join("\x1e"),
      sh.showImportCard ? "1" : "0",
      cycleKey,
      cycleChain,
      cycleStyle,
      excelKey,
      excelStyle,
      meta,
      widths.join(","),
    ].join("\x1f");

    gridSyncEl.value = frame;
    gridSyncEl.dispatchEvent(new Event("input", { bubbles: true }));
    this.refreshBloodGridRefs();
  }

  showToast(msg) {
    this.toast = msg;
    if (this.toastTimer) clearTimeout(this.toastTimer);
    this.syncToBlood();
    this.toastTimer = setTimeout(() => {
      this.toast = "";
      this.syncToBlood();
    }, 2600);
  }

  computeA11yStatus(sh) {
    if (sh.showImportCard) {
      return { announce: `${sh.name}, empty sheet, drop a CSV or TSV file`, alert: "" };
    }
    const bounds = this.getSelectionBounds(sh);
    let announce = "";
    if (bounds.isRange) {
      const cellsCount = (bounds.r1 - bounds.r0 + 1) * (bounds.c1 - bounds.c0 + 1);
      announce = `${sh.name}, selected ${bounds.label}, ${cellsCount} cells`;
    } else {
      const k = sh.activeCell;
      const disp = this.getDisplayText(sh, k);
      const raw = this.getRawCell(sh, k);
      const err = sh.errors.get(k);
      const parts = [sh.name, k, disp || "empty"];
      if (isFormula(raw)) parts.push("formula");
      if (err) parts.push(`error ${err.code}`);
      announce = parts.join(", ");
    }

    let alert = "";
    const actErr = sh.errors.get(sh.activeCell);
    if (actErr) {
      alert = `Error in ${sh.activeCell}: ${actErr.code}${actErr.message ? `. ${actErr.message}` : ""}`;
    } else if (sh.errors.size > 0) {
      let firstKey = sh.errors.keys().next().value;
      for (const [ek, ev] of sh.errors.entries()) {
        if (ev?.type === "cycle") {
          firstKey = ek;
          break;
        }
      }
      const firstErr = sh.errors.get(firstKey);
      alert = `${sh.errors.size} error${sh.errors.size === 1 ? "" : "s"} in ${sh.name}, ${firstKey} ${firstErr?.code || ""}`.trim();
    }
    return { announce, alert };
  }

  syncToBlood() {
    const syncEl = document.getElementById("bc-sync-input");
    if (!syncEl) return;
    const sh = this.sheet;
    const m = this.computeRowMetrics(sh);
    const a11y = this.computeA11yStatus(sh);
    const st = sh.styles.get(sh.activeCell) || {};
    const raw = this.getRawCell(sh, sh.activeCell);
    const colUi = this.collab ? this.collab.getUiSummary() : {
      status: "local",
      roomId: "",
      peerCount: "0",
      peerAvatars: "",
      peerList: "",
      peerTabs: "",
      displayName: "",
      shareLink: "",
    };
    const fields = [
      this.docName,
      m.rowLabel,
      this.getSelectionBounds(sh).label,
      raw,
      m.meta,
      m.metaErr ? "1" : "0",
      m.status,
      m.isErr ? "1" : "0",
      sh.name,
      this.sheets.map((s) => s.name).join(","),
      `${Math.round((sh.zoom || 1) * 100)}%`,
      st.bold ? "1" : "0",
      st.italic ? "1" : "0",
      st.align || "left",
      this.undoStack.length > 0 ? "1" : "0",
      this.redoStack.length > 0 ? "1" : "0",
      this.mode,
      this.toast,
      this.renderMode,
      a11y.announce,
      a11y.alert,
      colUi.status,
      colUi.roomId,
      colUi.peerCount,
      colUi.peerAvatars,
      colUi.peerList,
      colUi.peerTabs,
      colUi.displayName,
      colUi.shareLink,
    ];
    syncEl.value = fields.join("\x1f");
    syncEl.dispatchEvent(new Event("input", { bubbles: true }));
    this.collab?.sendPresence();
  }
}

const engine = new BloodcellsEngine();
window.__bloodcells = engine;
window.__bw_caps = window.__bw_caps || {};
window.__bw_caps.canvas2d = (el, payloadBytes) => {
  engine.mount(el);
  if (payloadBytes && payloadBytes.byteLength) {
    if (
      payloadBytes.byteLength >= 4 &&
      payloadBytes[0] === 0x42 &&
      payloadBytes[1] === 0x57 &&
      payloadBytes[2] === 0x43 &&
      payloadBytes[3] === 0x32
    ) {
      engine.replayBwc2(payloadBytes);
    } else {
      engine.handleWasmCmd(payloadBytes);
    }
  }
};
