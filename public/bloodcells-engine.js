// Bloodcells Sparse JS-Formula DAG Engine & Virtualized Grid
// Pure ES module — zero React, zero frameworks. Paired with the Blood 0.0.26 blood-web v4 WASM shell.
// Communicates bidirectionally via window.__bw_caps.canvas2d (WASM -> JS) and #bc-sync-input (JS -> WASM).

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
    this.dragFill = null;
    this.dragSelect = null;
    this.autoScrollTimer = null;
    this.lastPointer = { clientX: 0, clientY: 0 };
    this.ctxMenuEl = null;
    this.mounted = false;
    this.lastScrollTop = 0;
    this.visibleStartRow = 1;
    this.visibleRowsCount = 26;
    this.rowOrderCache = null;
    this.syncSeq = 0;
    this.worker = null;
    this.sandboxFrame = null;
    this.workerCodePromise = null;
    this.workerReady = false;
    this.workerReadyPromise = Promise.resolve();
    this.workerSeq = 0;
    this.workerTimer = null;
    this.pendingRecalc = Promise.resolve();
    this._onSandboxMessage = (ev) => this.handleSandboxMessage(ev);
    this._pendingListeners = new Map();
    window.addEventListener("message", this._onSandboxMessage);
    this.initWorker();
    this.initHiddenFileInput();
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
    if (!this.mounted) {
      this.host = el;
      this.mounted = true;
      this.buildShell();
      this.recalc(this.sheet);
      this.render();
      this.bindGlobalKeys();
      // Sync after current call stack so Blood's island dispatch completes cleanly
      setTimeout(() => this.syncToBlood(), 0);
    } else if (el !== this.host || (this.scrollEl && !el.contains(this.scrollEl))) {
      this.host = el;
      if (this.scrollEl) {
        this.host.innerHTML = "";
        this.host.appendChild(this.scrollEl);
        this.bindHostDropEvents(this.host);
      }
    }
  }

  buildShell() {
    this.host.innerHTML = "";
    const scroller = document.createElement("div");
    scroller.className = "bc-scroller";

    const spacer = document.createElement("div");
    spacer.className = "bc-spacer";

    const content = document.createElement("div");
    content.className = "bc-grid-layer";

    const overlay = document.createElement("div");
    overlay.className = "bc-overlay-layer";

    spacer.appendChild(content);
    spacer.appendChild(overlay);
    scroller.appendChild(spacer);
    this.host.appendChild(scroller);

    this.scrollEl = scroller;
    this.spacerEl = spacer;
    this.contentEl = content;
    this.overlayEl = overlay;

    scroller.addEventListener("scroll", () => {
      this.closeContextMenu();
      const st = scroller.scrollTop;
      if (Math.abs(st - this.lastScrollTop) >= ROW_H / 2) {
        this.lastScrollTop = st;
        this.renderGridRowsOnly();
      }
    });

    content.addEventListener("dblclick", (ev) => {
      const cell = ev.target?.closest?.(".bc-cell[data-cell]");
      if (!cell || ev.target.classList?.contains("bc-fill-knob") || ev.target.classList?.contains("bc-cell-editor")) return;
      this.startInlineEdit(cell.dataset.cell);
    });

    content.addEventListener("contextmenu", (ev) => {
      if (this.sheet.showImportCard) return;
      const cell = ev.target?.closest?.(".bc-cell[data-cell]");
      if (!cell) return;
      ev.preventDefault();
      this.openContextMenu(cell.dataset.cell, ev.clientX, ev.clientY);
    });

    this.bindHostDropEvents(this.host);
    this._bindClipboardAndFill();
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
    return a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.isContentEditable) && a.id !== "bc-sync-input";
  }

  bindGlobalKeys() {
    window.addEventListener("keydown", (e) => {
      if (this.isTextInputFocused()) return;
      const mod = e.metaKey || e.ctrlKey;
      const sh = this.sheet;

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
        if (this.ctxMenuEl) {
          this.closeContextMenu();
          return;
        }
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
    if (cmd.startsWith("format:")) {
      const prop = cmd.slice(7);
      const sh = this.sheet;
      const cur = sh.styles.get(sh.activeCell) || {};
      const nextVal = !cur[prop];
      this.forEachSelectedCell(sh, (k) => {
        const s = sh.styles.get(k) || {};
        sh.styles.set(k, { ...s, [prop]: nextVal });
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
    const sh = this.sheet;
    switch (act) {
      case "mode-main": {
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
        this.sheets.push(createEmptySheet(name));
        this.activeSheetIdx = this.sheets.length - 1;
        this.mode = "import";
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
        this.forEachSelectedCell(sh, (k) => sh.formats.set(k, { type: "currency", decimals: 2 }));
        this.render();
        this.syncToBlood();
        break;
      case "fmt-percent":
        this.forEachSelectedCell(sh, (k) => sh.formats.set(k, { type: "percent", decimals: 1, signed: true }));
        this.render();
        this.syncToBlood();
        break;
      case "fmt-decimals": {
        const f = sh.formats.get(sh.activeCell) || { type: "number", decimals: 0 };
        const nextDec = f.decimals === 2 ? 0 : 2;
        this.forEachSelectedCell(sh, (k) => {
          const curF = sh.formats.get(k) || { type: "number", decimals: 0 };
          sh.formats.set(k, { ...curF, decimals: nextDec });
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
          sh.styles.set(k, { ...cur, align });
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
      case "copy-share": {
        navigator.clipboard?.writeText(window.location.href).catch(() => {});
        this.showToast("Workbook link copied");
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
    const rows = [];
    for (let r = 2; r <= endRow; r++) {
      if (!sh.cells.has(keyOf(0, r)) && !sh.cells.has(keyOf(colIdx, r))) continue;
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
    this.pushUndo();
    rows.forEach((row, i) => {
      const rn = i + 2;
      for (let c = 0; c < COLS; c++) {
        const k = keyOf(c, rn);
        const [v, f, st] = row.entries[c];
        if (v !== undefined) sh.cells.set(k, v);
        else sh.cells.delete(k);
        if (f) sh.formats.set(k, f);
        if (st) sh.styles.set(k, st);
      }
    });
    this.recalc(sh);
    this.render();
    this.syncToBlood();
  }

  pushUndo() {
    const sh = this.sheet;
    this.undoStack.push({
      sheetIdx: this.activeSheetIdx,
      cells: new Map(sh.cells),
      fillPreview: sh.fillPreview ? { ...sh.fillPreview } : null,
      revertedBackup: sh.revertedBackup ? new Map(sh.revertedBackup) : null,
    });
    if (this.undoStack.length > 40) this.undoStack.shift();
    this.redoStack.length = 0;
  }

  undo() {
    const snap = this.undoStack.pop();
    if (!snap) return;
    const sh = this.sheets[snap.sheetIdx];
    this.redoStack.push({
      sheetIdx: snap.sheetIdx,
      cells: new Map(sh.cells),
      fillPreview: sh.fillPreview ? { ...sh.fillPreview } : null,
      revertedBackup: sh.revertedBackup ? new Map(sh.revertedBackup) : null,
    });
    sh.cells = snap.cells;
    sh.fillPreview = snap.fillPreview;
    sh.revertedBackup = snap.revertedBackup;
    this.recalc(sh);
    this.render();
    this.syncToBlood();
  }

  redo() {
    const snap = this.redoStack.pop();
    if (!snap) return;
    const sh = this.sheets[snap.sheetIdx];
    this.undoStack.push({
      sheetIdx: snap.sheetIdx,
      cells: new Map(sh.cells),
      fillPreview: sh.fillPreview ? { ...sh.fillPreview } : null,
      revertedBackup: sh.revertedBackup ? new Map(sh.revertedBackup) : null,
    });
    sh.cells = snap.cells;
    sh.fillPreview = snap.fillPreview;
    sh.revertedBackup = snap.revertedBackup;
    this.recalc(sh);
    this.render();
    this.syncToBlood();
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

  setCellValue(k, val) {
    const sh = this.sheet;
    this.pushUndo();
    sh.showImportCard = false;
    if (val === "") sh.cells.delete(k);
    else sh.cells.set(k, val);
    this.recalc(sh);
    this.render();
    this.syncToBlood();
  }

  revertCell(k) {
    const sh = this.sheet;
    const prev = sh.revertedBackup?.get(k);
    this.pushUndo();
    if (prev !== undefined) sh.cells.set(k, prev);
    else sh.cells.delete(k);
    if (k === "E3" && sh.revertedBackup?.has("E4")) {
      sh.cells.set("E4", sh.revertedBackup.get("E4"));
      sh.cells.set("I3", "Volume tier");
      sh.cells.set("I4", "Annual prepay");
    }
    sh.fillPreview = null;
    this.recalc(sh);
    this.render();
    this.syncToBlood();
    this.showToast(`Reverted ${k}`);
  }

  replaceWithJs(k) {
    const sh = this.sheet;
    this.pushUndo();
    sh.cells.set(k, 'range("E2:E11").reduce((a, b) => a + b, 0)');
    sh.formats.set(k, { type: "currency", decimals: 2 });
    if (k === "F8") sh.cells.set("I8", "Converted to JS reduce");
    this.recalc(sh);
    this.render();
    this.syncToBlood();
    this.showToast(`Converted ${k} to plain JavaScript`);
  }

  recalc(sh) {
    // Immediate non-formula pass so static numbers/strings display on frame 0 without flicker.
    const nextCache = new Map();
    let hasFormula = false;
    for (const [k, raw] of sh.cells.entries()) {
      if (sh.totalRow > 0 && k === `I${sh.totalRow}`) continue;
      if (isFormula(raw)) {
        hasFormula = true;
      } else {
        const n = this.parseNum(raw);
        nextCache.set(k, n !== null ? n : raw);
      }
    }
    if (!hasFormula) {
      sh.evalCache = nextCache;
      sh.errors = new Map();
      sh.lastEvalMs = 0.01;
      this.pendingRecalc = Promise.resolve();
      return this.pendingRecalc;
    }

    // Off-main-thread opaque-origin sandboxed iframe + locked-down Web Worker with 350ms kill timeout.
    if (!this.sandboxFrame) this.initWorker();
    if (!this.sandboxFrame) {
      sh.evalCache = nextCache;
      sh.errors = new Map();
      this.pendingRecalc = Promise.resolve();
      return this.pendingRecalc;
    }

    const reqId = ++this.workerSeq;
    const entries = Array.from(sh.cells.entries());
    const activeAtSend = sh.activeCell;

    const p = this.workerReadyPromise.then(() => {
      if (reqId !== this.workerSeq || !this.sandboxFrame?.contentWindow) return;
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
          sh.evalCache = new Map(data.evalCache || []);
          sh.errors = new Map(data.errors || []);
          sh.lastEvalMs = typeof data.elapsedMs === "number" ? data.elapsedMs : 0.04;
          if (sh === this.sheet) {
            this.render();
            this.syncToBlood();
          }
          resolve();
        });

        this.workerTimer = setTimeout(() => {
          if (reqId !== this.workerSeq) {
            resolve();
            return;
          }
          this._pendingListeners.delete(reqId);
          // Tear down and respawn the entire sandboxed iframe + worker on timeout/hang.
          this.initWorker();
          sh.evalCache = nextCache;
          sh.errors = new Map();
          const errKey = isFormula(sh.cells.get(activeAtSend))
            ? activeAtSend
            : Array.from(sh.cells.keys()).find((k) => isFormula(sh.cells.get(k))) || activeAtSend;
          sh.errors.set(errKey, {
            code: "#TIMEOUT!",
            type: "timeout",
            message: "Formula exceeded 350ms execution limit and sandbox was terminated.",
          });
          sh.lastEvalMs = 350;
          if (sh === this.sheet) {
            this.render();
            this.syncToBlood();
          }
          resolve();
        }, 350);

        this.sandboxFrame.contentWindow.postMessage(
          { __bcHost: 1, type: "eval", payload: { id: reqId, entries, totalRow: sh.totalRow } },
          "*",
        );
      });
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
    this.pushUndo();
    sh.showImportCard = false;
    this.forEachSelectedCell(sh, (k) => sh.cells.delete(k));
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
      this.pushUndo();
      this.sheet.showImportCard = false;
      rows.forEach((cols, ri) => {
        cols.forEach((val, ci) => {
          if (ci < COLS) this.sheet.cells.set(keyOf(start.col + ci, start.row + ri), val);
        });
      });
      this.sheet.rowCount = Math.max(this.sheet.rowCount, start.row + rows.length);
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

  closeContextMenu() {
    if (this.ctxMenuEl) {
      this.ctxMenuEl.remove();
      this.ctxMenuEl = null;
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
    const menu = document.createElement("div");
    menu.className = `bc-ctx-menu${opts.className ? ` ${opts.className}` : ""}`;
    menu.setAttribute("role", "menu");
    menu.style.left = `${clientX}px`;
    menu.style.top = `${clientY}px`;
    menu.addEventListener("contextmenu", (ev) => ev.preventDefault());

    for (const item of items) {
      if (item.sep) {
        const sep = document.createElement("div");
        sep.className = "bc-ctx-sep";
        menu.appendChild(sep);
        continue;
      }
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "bc-ctx-item";
      btn.setAttribute("role", "menuitem");
      btn.dataset.ctxAction = item.id;
      if (item.disabled) btn.disabled = true;
      const icoHtml = item.icon ? `<span class="bc-ctx-ico">${item.icon}</span>` : "";
      const tailHtml = item.checked ? '<span class="bc-ctx-check">✓</span>' : item.kbd ? `<span class="bc-ctx-kbd">${item.kbd}</span>` : "";
      btn.innerHTML = `${icoHtml}<span class="bc-ctx-label">${item.label}</span>${tailHtml}`;
      btn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        if (item.disabled) return;
        this.closeContextMenu();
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
    this.mountContextMenu(items, clientX, clientY, { className: "is-sheet", aboveRect: rect });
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

  duplicateSheet(idx) {
    const src = this.sheets[idx];
    if (!src) return;
    const base = `Copy of ${src.name}`;
    let name = base;
    let n = 2;
    while (this.sheets.some((s) => s.name === name)) {
      name = `${base} ${n++}`;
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
    };
    const insertAt = idx + 1;
    this.sheets.splice(insertAt, 0, clone);
    for (const st of [this.undoStack, this.redoStack]) {
      for (const snap of st) {
        if (snap.sheetIdx >= insertAt) snap.sheetIdx++;
      }
    }
    this.activeSheetIdx = insertAt;
    this.editingCell = null;
    this.recalc(clone);
    this.render();
    this.syncToBlood();
    this.showToast(`Duplicated ${src.name}`);
  }

  deleteSheet(idx) {
    if (this.sheets.length <= 1) return;
    const removed = this.sheets[idx];
    if (!removed) return;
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
  }

  startInlineEdit(k, seedChar) {
    this.editingCell = k;
    this.sheet.activeCell = k;
    this.sheet.selection = null;
    this.render();
    const inp = this.contentEl?.querySelector(".bc-cell-editor");
    if (inp) {
      if (seedChar !== undefined) {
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

  importFile(file) {
    const reader = new FileReader();
    reader.onload = () => {
      const text = String(reader.result || "");
      const parsed = parseDelimited(text);
      if (!parsed.length) return;
      const sh = createEmptySheet(file.name.replace(/\.[^.]+$/, "").slice(0, 18) || "Imported");
      sh.showImportCard = false;
      sh.rowCount = parsed.length;
      parsed.forEach((row, ri) => {
        row.forEach((val, ci) => {
          if (ci < COLS && val !== "") sh.cells.set(keyOf(ci, ri + 1), val);
          if (ri === 0 && ci < COLS) sh.styles.set(keyOf(ci, 1), { bold: true });
        });
      });
      this.sheets[this.activeSheetIdx] = sh;
      this.docName = file.name;
      this.mode = "main";
      this.recalc(sh);
      this.render();
      this.syncToBlood();
      this.showToast(`Imported ${parsed.length.toLocaleString()} rows from ${file.name}`);
    };
    reader.readAsText(file);
  }

  exportCsv() {
    const sh = this.sheet;
    const rows = [];
    const maxR = sh.virtualRows > 0 ? Math.min(sh.virtualRows, 2000) : Math.max(1, sh.rowCount);
    for (let r = 1; r <= maxR; r++) {
      const line = [];
      let hasAny = false;
      for (let c = 0; c < COLS; c++) {
        const v = this.getDisplayText(sh, keyOf(c, r));
        if (v !== "") hasAny = true;
        line.push(csvEscape(v));
      }
      if (hasAny || r === 1) rows.push(line.join(","));
    }
    const blob = new Blob([rows.join("\n")], { type: "text/csv;charset=utf-8" });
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
      for (let r = startRow + 1; r <= endRow; r++) {
        const dstKey = keyOf(col, r);
        const val = isFormula(srcRaw) ? shiftFormulaRows(srcRaw, r - startRow) : srcRaw;
        sh.cells.set(dstKey, val);
        if (srcFmt) sh.formats.set(dstKey, { ...srcFmt });
      }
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
      const firstErrKey = sh.errors.keys().next().value;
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
    this.renderGridRowsOnly();
    this.renderOverlays();
  }

  renderGridRowsOnly() {
    if (!this.contentEl || !this.spacerEl || !this.scrollEl) return;
    const sh = this.sheet;
    const totalRows = this.getTotalRows();
    const widths = sh.widths.slice(0, 9);
    const totalW = ROW_HDR_W + widths.reduce((a, b) => a + b, 0);
    const zoom = sh.zoom || 1;
    const colLefts = [];
    let accX = ROW_HDR_W;
    for (let c = 0; c < widths.length; c++) {
      colLefts.push(accX);
      accX += widths[c];
    }

    this.spacerEl.style.width = `${totalW}px`;
    this.spacerEl.style.height = `${COL_HDR_H + totalRows * ROW_H}px`;
    this.contentEl.style.transform = zoom !== 1 ? `scale(${zoom})` : "";
    this.contentEl.style.transformOrigin = "top left";

    const viewH = Math.max(600, this.scrollEl.clientHeight || 640);
    const startRow = Math.max(1, Math.floor(this.scrollEl.scrollTop / ROW_H) + 1);
    const visCount = Math.min(totalRows - startRow + 1, Math.ceil(viewH / ROW_H) + 4);
    this.visibleStartRow = startRow;
    this.visibleRowsCount = visCount;

    const actPos = parseKey(sh.activeCell);
    const selBounds = this.getSelectionBounds(sh);
    const { map: refMap } = this.getActiveRefs();
    const frag = document.createDocumentFragment();

    // Column Header Row (sticky)
    const hdrRow = document.createElement("div");
    hdrRow.className = "bc-col-hdr-row";
    hdrRow.style.width = `${totalW}px`;
    const corner = document.createElement("div");
    corner.className = "bc-corner";
    hdrRow.appendChild(corner);

    for (let c = 0; c < widths.length; c++) {
      const ch = document.createElement("div");
      const colActive = selBounds.isRange ? (c >= selBounds.c0 && c <= selBounds.c1) : actPos?.col === c;
      ch.className = `bc-col-hdr${colActive ? " is-active" : ""}`;
      ch.style.width = `${widths[c]}px`;
      ch.textContent = COL_LETTERS[c];
      hdrRow.appendChild(ch);
    }
    frag.appendChild(hdrRow);

    // Visible Data Rows
    const endRow = Math.min(totalRows, startRow + visCount - 1);
    for (let r = startRow; r <= endRow; r++) {
      if (sh.filterActive && r > 1 && r !== sh.totalRow) {
        const st = String(this.getDisplayText(sh, `H${r}`));
        if (st && st !== "Active") continue;
      }

      const rowEl = document.createElement("div");
      rowEl.className = `bc-row${r === sh.totalRow ? " is-total" : ""}${sh.showGridlines ? "" : " no-grid"}`;
      rowEl.style.top = `${COL_HDR_H + (r - 1) * ROW_H}px`;
      rowEl.style.width = `${totalW}px`;

      const rh = document.createElement("div");
      const rowActive = selBounds.isRange ? (r >= selBounds.r0 && r <= selBounds.r1) : actPos?.row === r;
      rh.className = `bc-row-hdr${rowActive ? " is-active" : ""}`;
      rh.textContent = String(r);
      rowEl.appendChild(rh);

      for (let c = 0; c < widths.length; c++) {
        const k = keyOf(c, r);
        const cellEl = document.createElement("div");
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

        cellEl.className = cls;
        cellEl.style.width = `${widths[c]}px`;
        cellEl.dataset.cell = k;

        const txt = this.getDisplayText(sh, k);
        if (txt.startsWith("-") && txt.endsWith("%")) cellEl.classList.add("is-neg");
        if (txt === "At risk") cellEl.classList.add("is-neg");

        if (refCol) {
          cellEl.style.background = refCol.bg;
          cellEl.style.boxShadow = `inset 0 0 0 1.5px ${refCol.border}`;
        } else if (inRange && !err) {
          const shadows = [];
          if (r === selBounds.r0) shadows.push("inset 0 1.5px 0 var(--bc-ink)");
          if (r === selBounds.r1) shadows.push("inset 0 -1.5px 0 var(--bc-ink)");
          if (c === selBounds.c0) shadows.push("inset 1.5px 0 0 var(--bc-ink)");
          if (c === selBounds.c1) shadows.push("inset -1.5px 0 0 var(--bc-ink)");
          if (isAct) shadows.push("inset 0 0 0 1.8px var(--bc-ink)");
          if (shadows.length) cellEl.style.boxShadow = shadows.join(", ");
        }

        if (this.editingCell === k) {
          const inp = document.createElement("input");
          inp.type = "text";
          inp.className = "bc-cell-editor";
          inp.value = this.getRawCell(sh, k);
          inp.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter") {
              ev.preventDefault();
              this.editingCell = null;
              this.setCellValue(k, inp.value);
              const nextRow = Math.min(MAX_GRID_ROWS, r + 1);
              this.ensureRowCapacity(nextRow + 1);
              this.scrollToRow(nextRow);
              this.selectCell(keyOf(c, nextRow));
            } else if (ev.key === "Escape") {
              ev.preventDefault();
              this.editingCell = null;
              this.render();
            }
          });
          inp.addEventListener("blur", () => {
            if (this.editingCell === k) {
              this.editingCell = null;
              if (inp.value !== this.getRawCell(sh, k)) this.setCellValue(k, inp.value);
              else this.render();
            }
          });
          cellEl.appendChild(inp);
        } else {
          const span = document.createElement("span");
          span.className = "bc-cell-text";
          span.textContent = txt;
          cellEl.appendChild(span);
        }

        // Fill Handle knob on active cell (or last row of fill preview)
        if ((isAct && !sh.showImportCard && !this.editingCell) || (sh.fillPreview && c === sh.fillPreview.col && r === sh.fillPreview.endRow)) {
          const knob = document.createElement("div");
          knob.className = "bc-fill-knob";
          knob.addEventListener("pointerdown", (ev) => this.onFillStart(ev));
          cellEl.appendChild(knob);
        }

        cellEl.addEventListener("mousedown", (ev) => {
          if (ev.button !== 0) return;
          if (ev.target.classList.contains("bc-fill-knob") || ev.target.classList.contains("bc-cell-editor")) return;
          ev.preventDefault();
          this.onSelectStart(k, ev);
        });

        rowEl.appendChild(cellEl);
      }
      frag.appendChild(rowEl);
    }

    this.contentEl.innerHTML = "";
    this.contentEl.appendChild(frag);
  }

  renderOverlays() {
    if (!this.overlayEl) return;
    this.overlayEl.innerHTML = "";
    const sh = this.sheet;

    // Frame 3: Empty CSV / TSV Import Dropzone Card
    if (sh.showImportCard) {
      const card = document.createElement("div");
      card.className = "bc-import-card";
      card.innerHTML = `
        <h2 class="bc-import-title">Drop a CSV or TSV file</h2>
        <p class="bc-import-desc">Empty cells take no memory. Every cell evaluates as plain JavaScript.</p>
        <div class="bc-import-actions">
          <button type="button" class="bc-link-btn is-primary" id="bc-choose-file">Choose file</button>
          <button type="button" class="bc-link-btn is-muted" id="bc-load-50k">Load 50,000-row sample</button>
        </div>
        <div class="bc-import-rule"></div>
        <div class="bc-import-foot">
          <span>Sparse storage</span>
          <span>Dynamic dependency DAG</span>
          <span>TSV clipboard</span>
        </div>
      `;
      card.querySelector("#bc-choose-file").addEventListener("click", () => this.fileInput?.click());
      card.querySelector("#bc-load-50k").addEventListener("click", () => this.load50kSample());
      this.overlayEl.appendChild(card);
      return;
    }

    const widths = sh.widths.slice(0, 9);
    const cellRect = (k) => {
      const p = parseKey(k);
      if (!p) return null;
      let left = ROW_HDR_W;
      for (let i = 0; i < p.col; i++) left += widths[i] || 120;
      const top = COL_HDR_H + (p.row - 1) * ROW_H;
      return { left, top, w: widths[p.col] || 120, h: ROW_H };
    };

    // Frame 2: Anchored #CYCLE! popover
    for (const [k, err] of sh.errors.entries()) {
      if (err.type === "cycle" && k === "E3") {
        const rc = cellRect(k);
        if (!rc) continue;
        const pop = document.createElement("div");
        pop.className = "bc-popover is-cycle";
        pop.style.left = `${rc.left}px`;
        pop.style.top = `${rc.top + rc.h + 14}px`;

        const bar = document.createElement("div");
        bar.className = "bc-pop-bar is-red";
        const body = document.createElement("div");
        body.className = "bc-pop-body";

        const title = document.createElement("div");
        title.className = "bc-pop-title";
        title.textContent = `Circular reference in ${k}`;

        const chain = document.createElement("div");
        chain.className = "bc-pop-chain";
        chain.textContent = err.chain || `${k} -> E4 -> ${k}`;

        const desc = document.createElement("div");
        desc.className = "bc-pop-desc";
        desc.textContent = "Recalculation stopped for this branch.";

        const actions = document.createElement("div");
        actions.className = "bc-pop-actions";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "bc-link-btn is-primary";
        btn.textContent = "Revert cell";
        btn.addEventListener("click", () => this.revertCell(k));
        const esc = document.createElement("span");
        esc.className = "bc-pop-esc";
        esc.textContent = "or press Esc";
        actions.append(btn, esc);

        body.append(title, chain, desc, actions);
        pop.append(bar, body);
        this.overlayEl.appendChild(pop);
        break;
      }
    }

    // Frame 2: Anchored #NO_EXCEL popover
    for (const [k, err] of sh.errors.entries()) {
      if (err.type === "excel") {
        const rc = cellRect(k);
        if (!rc) continue;
        const pop = document.createElement("div");
        pop.className = "bc-popover is-excel";
        pop.style.left = `${rc.left}px`;
        pop.style.top = `${rc.top + rc.h + 12}px`;

        const bar = document.createElement("div");
        bar.className = "bc-pop-bar is-dark";
        const body = document.createElement("div");
        body.className = "bc-pop-body";

        const title = document.createElement("div");
        title.className = "bc-pop-title";
        title.textContent = "Bloodcells only runs JavaScript";

        const hint = document.createElement("div");
        hint.className = "bc-pop-hint";
        hint.textContent = 'Try: range("E2:E11").reduce((a, b) => a + b, 0)';

        const actions = document.createElement("div");
        actions.className = "bc-pop-actions";
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "bc-link-btn is-primary";
        btn.textContent = "Replace with JS";
        btn.addEventListener("click", () => this.replaceWithJs(k));
        actions.appendChild(btn);

        body.append(title, hint, actions);
        pop.append(bar, body);
        this.overlayEl.appendChild(pop);
        break;
      }
    }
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

  syncToBlood() {
    const syncEl = document.getElementById("bc-sync-input");
    if (!syncEl) return;
    const sh = this.sheet;
    const m = this.computeRowMetrics(sh);
    const st = sh.styles.get(sh.activeCell) || {};
    const raw = this.getRawCell(sh, sh.activeCell);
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
    ];
    syncEl.value = fields.join("\x1f");
    syncEl.dispatchEvent(new Event("input", { bubbles: true }));
  }
}

const engine = new BloodcellsEngine();
window.__bloodcells = engine;
window.__bw_caps = window.__bw_caps || {};
window.__bw_caps.canvas2d = (el, payloadBytes) => {
  engine.mount(el);
  if (payloadBytes && payloadBytes.byteLength) {
    engine.handleWasmCmd(payloadBytes);
  }
};
