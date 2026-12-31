// Drives the built app in Chromium. Run `bun run build` first, then `bun run test`.
// Starts its own server; set E2E_URL to test one that is already running. E2E_ONLY is a pattern for test names,
// and with a different E2E_PORT each, several parts of the suite can run at the same time.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import WebSocket from "ws";
import { OP_TYPES, decodeOpsBinary, encodeOpsBinary } from "../src/sync-log.js";

const PORT = Number(process.env.E2E_PORT) || 3217;
const BASE_URL = process.env.E2E_URL || `http://127.0.0.1:${PORT}/`;
const servers = new Map(); // port -> process

async function startServer(port) {
  servers.set(
    port,
    spawn("node", [path.resolve(import.meta.dirname, "../server.ts")], {
      env: { ...process.env, NODE_ENV: "production", PORT: String(port) },
      stdio: ["ignore", "ignore", "inherit"],
    }),
  );
  for (let i = 0; i < 100; i++) {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`).catch(() => null);
    if (res?.ok) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`The server on port ${port} did not start`);
}

function stopServer(port) {
  servers.get(port)?.kill("SIGTERM");
  servers.delete(port);
}

const results = [];

async function runCase(name, fn) {
  if (!new RegExp(process.env.E2E_ONLY || "").test(name)) return;
  const t0 = performance.now();
  try {
    await fn();
    const ms = (performance.now() - t0).toFixed(0);
    results.push({ name, ok: true, ms });
    console.log(`  PASS  ${name} (${ms} ms)`);
  } catch (err) {
    const ms = (performance.now() - t0).toFixed(0);
    results.push({ name, ok: false, ms, err });
    console.error(`  FAIL  ${name} (${ms} ms)\n        ${err.stack || err.message}`);
  }
}

// Canvas-first UI helpers (drive real mouse coordinates against #bc-grid-canvas)
async function cellRect(page, k) {
  return page.evaluate((key) => window.__bloodcells.getCellRect(key), k);
}

async function cellText(page, k) {
  return page.evaluate((key) => window.__bloodcells.getCellDisplayText(key), k);
}

async function waitCellText(page, k, expected, timeout = 5000) {
  await page.waitForFunction(
    ([key, exp]) => window.__bloodcells.getCellDisplayText(key) === exp,
    [k, expected],
    { timeout },
  );
}

async function clickCell(page, k, opts = {}) {
  const r = await cellRect(page, k);
  assert.ok(r, `Cell rect should exist for ${k}`);
  await page.mouse.click(r.x + r.w / 2, r.y + r.h / 2, opts);
}

async function dblClickCell(page, k) {
  const r = await cellRect(page, k);
  assert.ok(r, `Cell rect should exist for ${k}`);
  await page.mouse.dblclick(r.x + r.w / 2, r.y + r.h / 2);
}

async function dragCells(page, fromKey, toKey, steps = 8) {
  const a = await cellRect(page, fromKey);
  const b = await cellRect(page, toKey);
  assert.ok(a && b, `Cell rects should exist for drag ${fromKey} -> ${toKey}`);
  await page.mouse.move(a.x + a.w / 2, a.y + a.h / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.w / 2, b.y + b.h / 2, { steps });
  await page.mouse.up();
}

async function switchRenderer(page, mode) {
  const label =
    mode === "dom"
      ? "Grid: Keyed DOM"
      : mode === "blood-bwc2"
        ? "Grid: Blood BWC2 Canvas"
        : "Grid: Canvas 2D";
  await page.click('.bc-menu-btn:has-text("View")');
  await page.click(`.bc-menu-item:has-text("${label}")`);
  await page.waitForFunction(
    (m) => {
      if (m === "dom") {
        return !!document.getElementById("bc-grid-layer") && !document.getElementById("bc-grid-canvas");
      }
      const cv = document.getElementById("bc-grid-canvas");
      return !!cv && cv.dataset.renderer === m;
    },
    mode,
    { timeout: 10000 },
  );
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
}

async function waitNameBox(page, expected) {
  await page.waitForFunction((exp) => document.querySelector(".bc-name-box")?.textContent === exp, expected, { timeout: 5000 });
}

function launchBrowser() {
  return chromium.launch({
    channel: "chromium", // the full browser, not the cut-down headless one
    args: ["--no-sandbox"],
    env: { ...process.env, WAYLAND_DISPLAY: undefined }, // headless Chromium fails on a Wayland desktop otherwise
  });
}

async function openFreshPage(browser, { url = BASE_URL, ...options } = {}) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    acceptDownloads: true,
    ...options,
  });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text());
  });
  page.on("pageerror", (e) => pageErrors.push(e.message));

  await page.goto(url, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('#app[data-bw-hydrated="1"]', { timeout: 10000 });
  await page.waitForSelector('#bc-grid-canvas[data-renderer="canvas"]', { timeout: 10000 });
  await page.waitForFunction(
    () => window.__bloodcells?.getCellDisplayText?.("E2")?.startsWith("$"),
    null,
    { timeout: 10000 },
  );
  return { context, page, consoleErrors, pageErrors };
}

async function waitConnected(page) {
  await page.waitForFunction(() => window.__bloodcells.collab.status === "connected", null, { timeout: 30000 });
}

/** Opens a room with several people in it. */
async function openRoom(browser, url, people) {
  const first = await openFreshPage(browser, { url });
  const link = await first.page.evaluate(() => window.__bloodcells.collab.startNewRoom());
  await waitConnected(first.page);
  const opened = [first];
  while (opened.length < people) {
    const next = await openFreshPage(browser, { url: link });
    await waitConnected(next.page);
    opened.push(next);
  }
  return {
    link,
    pages: opened.map((o) => o.page),
    get errors() {
      return opened.flatMap((o) => [...o.consoleErrors, ...o.pageErrors]);
    },
    close: () => Promise.all(opened.map((o) => o.context.close())),
  };
}

/** Everything people in a room share, as text that can be compared. */
function workbookState(page) {
  return page.evaluate(() => {
    const byKey = (map) => Array.from(map).sort(([x], [y]) => (x < y ? -1 : 1));
    const eng = window.__bloodcells;
    return JSON.stringify(
      [
        eng.docName,
        eng.sheets.map((s) => ({
          id: s.id,
          name: s.name,
          virtualRows: s.virtualRows,
          cells: byKey(s.cells),
          formats: byKey(s.formats),
          styles: byKey(s.styles),
        })),
      ],
      (key, val) => (val && typeof val === "object" && !Array.isArray(val) ? Object.fromEntries(byKey(new Map(Object.entries(val)))) : val),
    );
  });
}

async function waitConverged(pages, what) {
  const deadline = Date.now() + 20000;
  let last;
  do {
    await new Promise((r) => setTimeout(r, 250));
    for (const p of pages) await waitConnected(p);
    const states = await Promise.all(pages.map(workbookState));
    // Twice the same, because the state before a change also looks converged.
    if (new Set(states).size === 1 && last === states[0]) return;
    last = states[0];
  } while (Date.now() < deadline);
  assert.fail(`People in the room see different workbooks: ${what}`);
}

async function main() {
  console.log(`\nBloodcells Real-Browser E2E & Stress Suite -> ${BASE_URL}\n`);
  if (!process.env.E2E_URL) await startServer(PORT);
  const browser = await launchBrowser();

  try {
    // 1. WASM Boot, Zero React, Canvas Default & Live Dependency Highlights
    await runCase("01. Boots zero-React Blood WASM island on <canvas> default & renders Q4_Metrics DAG", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        const hasReact = await page.evaluate(() => Boolean(window.React || window.__REACT_DEVTOOLS_GLOBAL_HOOK__));
        assert.equal(hasReact, false, "React should not be present");
        assert.equal(await page.textContent(".bc-brand__name"), "Bloodcells");
        assert.equal(await page.textContent(".bc-brand__doc"), "q4_saas_metrics.csv");
        assert.equal(await page.textContent(".bc-name-box"), "E2");
        assert.equal(await page.inputValue("#bc-formula-input"), 'cell("B2") * cell("C2") * (1 - cell("D2"))');
        assert.equal(await cellText(page, "E2"), "$5,184.00");
        assert.equal(await cellText(page, "E12"), "$57,538.20");
        assert.match(await page.textContent(".bc-status"), /sum \$57,538\.20\s+avg \$5,753\.82\s+count 10/);

        // Default renderer is <canvas> with zero DOM row/cell nodes
        const gridStats = await page.evaluate(() => ({
          mode: window.__bloodcells.getRendererMode(),
          hasCanvas: !!document.getElementById("bc-grid-canvas"),
          rowNodes: document.querySelectorAll(".bc-row").length,
          cellNodes: document.querySelectorAll(".bc-cell").length,
          refs: Array.from(window.__bloodcells.getActiveRefs().map.entries()).map(([k, v]) => [k, v.bg]),
        }));
        assert.equal(gridStats.mode, "canvas");
        assert.equal(gridStats.hasCanvas, true);
        assert.equal(gridStats.rowNodes, 0);
        assert.equal(gridStats.cellNodes, 0);
        const refMap = Object.fromEntries(gridStats.refs);
        assert.equal(refMap.B2, "#EFF6FF");
        assert.equal(refMap.C2, "#FFFBEB");
        assert.equal(refMap.D2, "#E8E8E8");
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 2. Formula Bar Edit, Inline Double-Click Edit on Canvas, Keyboard Nav, Undo/Redo
    await runCase("02. Formula bar commit, inline edit, keyboard navigation, and Ctrl+Z/Ctrl+Y", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        await clickCell(page, "B2");
        assert.equal(await page.textContent(".bc-name-box"), "B2");
        await page.fill("#bc-formula-input", "100");
        await page.press("#bc-formula-input", "Enter");

        await waitCellText(page, "E2", "$10,800.00");
        assert.equal(await cellText(page, "E12"), "$63,154.20");
        assert.match(await page.textContent(".bc-status"), /sum \$63,154\.20/);

        // Double-click C2 on canvas -> positioned .bc-cell-editor overlay
        await clickCell(page, "C2");
        await dblClickCell(page, "C2");
        await page.waitForSelector(".bc-cell-editor");
        await page.fill(".bc-cell-editor", "200");
        await page.press(".bc-cell-editor", "Enter");
        await waitCellText(page, "E2", "$18,000.00");

        // Undo twice via toolbar WASM button + keyboard Ctrl+Z
        await page.click('button[aria-label="Undo"]');
        await waitCellText(page, "E2", "$10,800.00");
        await page.keyboard.press("Control+z");
        await waitCellText(page, "E2", "$5,184.00");

        // Redo via Ctrl+Y
        await page.keyboard.press("Control+y");
        await waitCellText(page, "E2", "$10,800.00");
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 3. Errors & Fill Handle Demo + Real Fill Handle Pointer Drag on Canvas
    await runCase("03. Errors demo (#CYCLE!, #NO_EXCEL), Revert/Replace actions, and Fill Handle drag", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        await page.click('.bc-menu-btn:has-text("View")');
        await page.click('.bc-menu-item:has-text("Errors & Fill Handle")');

        await waitCellText(page, "E3", "#CYCLE!");
        assert.equal(await cellText(page, "F8"), "#NO_EXCEL");
        assert.equal(await page.locator(".bc-popover").count(), 2);
        assert.match(await page.textContent(".bc-status"), /recalc paused on E3/);

        await page.click('.bc-popover.is-cycle button:has-text("Revert cell")');
        await waitCellText(page, "E3", "$9,690.00");
        await page.click('.bc-popover.is-excel button:has-text("Replace with JS")');
        await waitCellText(page, "F8", "$57,538.20");
        assert.equal(await page.locator(".bc-popover").count(), 0);

        // Clear E7..E9, select E6, drag canvas overlay fill knob down to E9
        for (const k of ["E7", "E8", "E9"]) {
          await clickCell(page, k);
          await page.keyboard.press("Delete");
        }
        await waitCellText(page, "E7", "");

        await clickCell(page, "E6");
        const knob = await page.locator(".bc-fill-knob").boundingBox();
        const target = await cellRect(page, "E9");
        assert.ok(knob && target, "Fill knob and target cell bounds should exist");

        await page.mouse.move(knob.x + knob.width / 2, knob.y + knob.height / 2);
        await page.mouse.down();
        await page.mouse.move(target.x + target.w / 2, target.y + target.h / 2, { steps: 10 });
        await page.mouse.up();

        await page.waitForFunction(
          () =>
            window.__bloodcells.getCellDisplayText("E7") === "$7,654.40" &&
            window.__bloodcells.getCellDisplayText("E8") === "$3,648.00" &&
            window.__bloodcells.getCellDisplayText("E9") === "$3,240.00",
          null,
          { timeout: 5000 },
        );
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 4. Security Sandbox E2E: Malicious Formula Isolation & Infinite Loop Kill
    await runCase("04. Security: blocks DOM/cookie/fetch access and terminates infinite loops (#TIMEOUT!)", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        let externalFetchHit = false;
        await page.route("**/exfil-test**", (route) => {
          externalFetchHit = true;
          route.fulfill({ status: 200, body: "nope" });
        });

        const sandboxAttr = await page.getAttribute("#bc-formula-sandbox", "sandbox");
        assert.equal(sandboxAttr, "allow-scripts", "Sandbox iframe must only grant allow-scripts");

        await clickCell(page, "A13");
        await page.fill("#bc-formula-input", '(() => location.origin + ":" + typeof document + ":" + typeof window + ":" + typeof fetch + ":" + typeof XMLHttpRequest)()');
        await page.press("#bc-formula-input", "Enter");
        await waitCellText(page, "A13", "null:undefined:undefined:undefined:undefined");

        await clickCell(page, "B13");
        await page.fill(
          "#bc-formula-input",
          '(() => { const g = ({}).constructor.constructor("return this")(); return typeof g.fetch + ":" + typeof g.XMLHttpRequest + ":" + typeof g.WebSocket + ":" + typeof g.importScripts + ":" + typeof g.document; })()',
        );
        await page.press("#bc-formula-input", "Enter");
        await waitCellText(page, "B13", "undefined:undefined:undefined:undefined:undefined");
        assert.equal(externalFetchHit, false, "Sandboxed formula must never trigger network fetches");

        await clickCell(page, "C13");
        await page.fill("#bc-formula-input", "(() => { while (true) {} })()");
        const t0 = performance.now();
        await page.press("#bc-formula-input", "Enter");
        await waitCellText(page, "C13", "#TIMEOUT!", 3000);
        const killMs = performance.now() - t0;
        assert.ok(killMs < 2000, `Watchdog should terminate infinite loop quickly (took ${killMs.toFixed(0)}ms)`);

        await clickCell(page, "C13");
        await page.keyboard.press("Delete");
        await clickCell(page, "B2");
        await page.fill("#bc-formula-input", "50");
        await page.press("#bc-formula-input", "Enter");
        await waitCellText(page, "E2", "$5,400.00");
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 5. Real CSV Upload, CSV Export Download, Sheet Tabs & Live Formula
    await runCase("05. Real CSV file upload, CSV download export, tabs, sort, filter & formatting", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      const tmpCsv = path.join(os.tmpdir(), `bloodcells_e2e_${Date.now()}.csv`);
      fs.writeFileSync(
        tmpCsv,
        "Account,Seats,Unit price,Discount,Net MRR\nAlpha Corp,10,50,0,500\nBeta Inc,25,80,0.1,1800\nGamma LLC,40,100,0.2,3200\n",
      );
      try {
        const [download] = await Promise.all([
          page.waitForEvent("download"),
          page.click('.bc-tb-export:has-text("Export CSV")'),
        ]);
        assert.equal(download.suggestedFilename(), "Q4_Metrics.csv");
        const dlPath = await download.path();
        const dlContent = fs.readFileSync(dlPath, "utf8");
        assert.ok(dlContent.includes("Northstar Labs"));
        assert.ok(dlContent.includes("$5,184.00"));

        await page.click('.bc-tab:has-text("Cohorts")');
        await waitCellText(page, "A2", "2025-Q1");

        await page.click('.bc-tab:has-text("Raw_Import")');
        await page.waitForSelector(".bc-import-card");

        const [chooser] = await Promise.all([
          page.waitForEvent("filechooser"),
          page.click("#bc-choose-file"),
        ]);
        await chooser.setFiles(tmpCsv);
        await waitCellText(page, "A2", "Alpha Corp");
        assert.equal(await cellText(page, "E4"), "3200");

        await clickCell(page, "E5");
        await page.fill("#bc-formula-input", 'range("E2:E4").reduce((a, b) => a + b, 0)');
        await page.press("#bc-formula-input", "Enter");
        await waitCellText(page, "E5", "5500");

        await page.click(".bc-tab-add");
        await page.waitForSelector('.bc-tab:has-text("Sheet4")');
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        fs.rmSync(tmpCsv, { force: true });
        await context.close();
      }
    });

    // 6. STRESS TEST 1: 50,000-Row Virtualized Canvas Grid Scroll Thrashing
    await runCase("06. STRESS: 50,000-row virtualized <canvas> grid rapid scroll (0 DOM cell nodes)", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        await page.click('.bc-tab:has-text("Raw_Import")');
        await page.waitForSelector("#bc-load-50k");
        await page.click("#bc-load-50k");
        await page.waitForFunction(
          () => document.querySelector(".bc-row-meta")?.textContent === "50,000 rows",
          { timeout: 5000 },
        );
        assert.match(await cellText(page, "E2"), /^\$/);

        const checkpoints = [0, 320000, 800000, 1599000, 500000, 0];
        for (const top of checkpoints) {
          const stats = await page.evaluate((y) => {
            const sc = document.querySelector(".bc-scroller");
            sc.scrollTop = y;
            window.__bloodcells.renderGridRowsOnly();
            return {
              cellNodes: document.querySelectorAll(".bc-cell").length,
              rowNodes: document.querySelectorAll(".bc-row").length,
              visibleStart: window.__bloodcells.visibleStartRow,
            };
          }, top);
          assert.equal(stats.cellNodes, 0, "Canvas mode must create 0 DOM .bc-cell nodes");
          assert.equal(stats.rowNodes, 0, "Canvas mode must create 0 DOM .bc-row nodes");
          assert.ok(stats.visibleStart >= 1);
        }

        const bottomRow = await page.evaluate(() => {
          const sc = document.querySelector(".bc-scroller");
          sc.scrollTop = sc.scrollHeight;
          window.__bloodcells.renderGridRowsOnly();
          return window.__bloodcells.visibleStartRow + window.__bloodcells.visibleRowsCount - 1;
        });
        assert.ok(bottomRow >= 49990, `Expected bottom row >= 49990, got ${bottomRow}`);
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 7. STRESS TEST 2: Deep 120-Cell Formula DAG Cascade + Large 2,500-Row CSV Import
    await runCase("07. STRESS: 120-cell deep DAG cascade & 2,500-row CSV import + live aggregation", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      const bigCsv = path.join(os.tmpdir(), `bloodcells_big_${Date.now()}.csv`);
      const lines = ["Account,Seats,Price,Discount,Total"];
      for (let i = 1; i <= 2500; i++) {
        lines.push(`Org_${i},${10 + (i % 50)},100,0,${(10 + (i % 50)) * 100}`);
      }
      fs.writeFileSync(bigCsv, lines.join("\n"));
      try {
        await page.click(".bc-tab-add");
        await page.waitForSelector('.bc-tab:has-text("Sheet4")');
        const chainMs = await page.evaluate(async () => {
          const eng = window.__bloodcells;
          const sh = eng.sheet;
          sh.showImportCard = false;
          sh.rowCount = 130;
          sh.cells.set("A1", "1");
          for (let r = 2; r <= 120; r++) {
            sh.cells.set(`A${r}`, `cell("A${r - 1}") + 1`);
          }
          const t0 = performance.now();
          await eng.recalc(sh);
          return { ms: performance.now() - t0, a120: sh.evalCache.get("A120"), errs: sh.errors.size };
        });
        assert.equal(chainMs.a120, 120);
        assert.equal(chainMs.errs, 0);
        assert.ok(chainMs.ms < 300, `120-deep DAG should recalc in <300ms (got ${chainMs.ms.toFixed(1)}ms)`);

        await clickCell(page, "A1");
        await page.fill("#bc-formula-input", "1000");
        await page.press("#bc-formula-input", "Enter");
        await page.waitForFunction(() => window.__bloodcells.sheet.evalCache.get("A120") === 1119, { timeout: 5000 });

        await page.click('.bc-tab:has-text("Raw_Import")');
        await page.waitForSelector("#bc-choose-file");
        const [chooser] = await Promise.all([
          page.waitForEvent("filechooser"),
          page.click("#bc-choose-file"),
        ]);
        await chooser.setFiles(bigCsv);
        await waitCellText(page, "A2", "Org_1", 10000);

        await clickCell(page, "F2");
        await page.fill("#bc-formula-input", 'range("E2:E2501").reduce((a, b) => a + b, 0)');
        await page.press("#bc-formula-input", "Enter");
        await waitCellText(page, "F2", "8625000");
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        fs.rmSync(bigCsv, { force: true });
        await context.close();
      }
    });

    // 8. STRESS TEST 3: Rapid Edit + Menu Toggle + Tab Switch + Undo/Redo Churn
    await runCase("08. STRESS: 30 rapid edits, menu toggles, tab switches & full undo/redo rollback", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        for (let i = 1; i <= 15; i++) {
          await clickCell(page, "B2");
          await page.fill("#bc-formula-input", String(48 + i));
          await page.press("#bc-formula-input", "Enter");
        }
        await waitCellText(page, "E2", "$6,804.00");

        for (const menu of ["File", "Edit", "View", "Data", "Help"]) {
          await page.click(`.bc-menu-btn:has-text("${menu}")`);
          assert.ok((await page.locator(".bc-menu-item").count()) >= 3, `${menu} menu must open`);
        }
        await page.click(".bc-menu-dismiss");
        assert.equal(await page.locator(".bc-menu-drop").count(), 0);

        for (const tab of ["Cohorts", "Raw_Import", "Q4_Metrics", "Cohorts", "Q4_Metrics"]) {
          await page.click(`.bc-tab:has-text("${tab}")`);
        }
        await waitCellText(page, "E2", "$6,804.00");

        for (let i = 0; i < 15; i++) {
          await page.click('button[aria-label="Undo"]');
        }
        await waitCellText(page, "E2", "$5,184.00");
        assert.equal(await cellText(page, "E12"), "$57,538.20");
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 9. STRESS TEST 4: 500,000-Row Virtualized Canvas Grid (16M px scrollHeight) + Sparse 500k Range Formula
    await runCase("09. STRESS: 500,000-row <canvas> scroll (16M px) & sparse 500k range()", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        const res = await page.evaluate(async () => {
          const eng = window.__bloodcells;
          eng.load50kSample();
          const sh = eng.sheet;
          sh.virtualRows = 500000;
          sh.rowCount = 500000;
          eng.render();
          eng.syncToBlood();

          const sc = document.querySelector(".bc-scroller");
          const checkpoints = [0, 3200000, 8000000, 12800000, 15999000, 0];
          let maxRenderedCells = 0;
          for (const top of checkpoints) {
            sc.scrollTop = top;
            eng.renderGridRowsOnly();
            const count = document.querySelectorAll(".bc-cell").length;
            if (count > maxRenderedCells) maxRenderedCells = count;
          }

          sc.scrollTop = sc.scrollHeight;
          eng.renderGridRowsOnly();
          const maxRow = eng.visibleStartRow + eng.visibleRowsCount - 1;

          sh.cells.set("E2", "1250");
          sh.cells.set("B500000", "40");
          sh.cells.set("E500000", 'cell("B500000") * 100');
          sh.cells.set("F2", 'range("E2:E500001").reduce((a, b) => a + b, 0)');
          const t0 = performance.now();
          await eng.recalc(sh);
          const evalMs = performance.now() - t0;

          return {
            rowMeta: document.querySelector(".bc-row-meta")?.textContent,
            scrollHeight: sc.scrollHeight,
            maxRenderedCells,
            maxRow,
            e500k: sh.evalCache.get("E500000"),
            f2Sum: sh.evalCache.get("F2"),
            errCount: sh.errors.size,
            evalMs: +evalMs.toFixed(1),
          };
        });

        assert.equal(res.rowMeta, "500,000 rows");
        assert.equal(res.scrollHeight, 16000028);
        assert.equal(res.maxRenderedCells, 0);
        assert.equal(res.maxRow, 500000);
        assert.equal(res.errCount, 0);
        assert.equal(res.e500k, 4000);
        assert.equal(res.f2Sum, 5250);
        assert.ok(res.evalMs < 300, `Expected sparse 500k range eval <300ms, got ${res.evalMs}ms`);
        console.log(`        [500k canvas metrics: scrollHeight=${res.scrollHeight}px, domCells=${res.maxRenderedCells}, rangeEval=${res.evalMs}ms]`);
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 10. Drag-to-Select Range, Reverse Drag, Shift+Arrow, Live Stats, TSV Copy & Multi-Cell Delete/Undo
    await runCase("10. Drag-to-select range, reverse drag, Shift+Arrow, TSV copy & multi-cell delete/undo", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        await dragCells(page, "B2", "C4", 8);
        assert.equal(await page.textContent(".bc-name-box"), "B2:C4");
        assert.match(await page.textContent(".bc-status"), /count 6/);

        const copiedTsv = await page.evaluate(() => {
          let captured = "";
          const dt = {
            setData: (type, val) => {
              if (type === "text/plain") captured = val;
            },
          };
          const ev = new Event("copy", { bubbles: true, cancelable: true });
          Object.defineProperty(ev, "clipboardData", { value: dt });
          document.dispatchEvent(ev);
          return captured;
        });
        assert.equal(copiedTsv, "48\t$120.00\n120\t$95.00\n32\t$140.00");

        await page.keyboard.press("Shift+ArrowDown");
        assert.equal(await page.textContent(".bc-name-box"), "B2:C5");

        await dragCells(page, "D5", "B3", 8);
        assert.equal(await page.textContent(".bc-name-box"), "B3:D5");

        await page.keyboard.press("Escape");
        assert.equal(await page.textContent(".bc-name-box"), "D5");

        await dragCells(page, "B2", "B3", 5);
        await page.keyboard.press("Delete");
        await page.waitForFunction(
          () =>
            window.__bloodcells.getCellDisplayText("B2") === "" &&
            window.__bloodcells.getCellDisplayText("B3") === "",
          null,
          { timeout: 5000 },
        );
        await page.keyboard.press("Control+z");
        await page.waitForFunction(
          () =>
            window.__bloodcells.getCellDisplayText("B2") === "48" &&
            window.__bloodcells.getCellDisplayText("B3") === "120",
          null,
          { timeout: 5000 },
        );

        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 11. Custom Context Menu on Canvas
    await runCase("11. Custom context menu: selection preservation, clamping, Cut/Undo, Filter, Bold & dismiss", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        await dragCells(page, "B2", "C4", 6);
        assert.equal(await page.textContent(".bc-name-box"), "B2:C4");

        await clickCell(page, "C3", { button: "right" });
        await page.waitForSelector(".bc-ctx-menu");
        assert.equal(await page.textContent(".bc-name-box"), "B2:C4");

        const menuText = await page.textContent(".bc-ctx-menu");
        assert.match(menuText, /Cut/);
        assert.match(menuText, /Copy/);
        assert.match(menuText, /Paste/);
        assert.match(menuText, /Clear B2:C4/);
        assert.match(menuText, /Create a filter/);
        assert.match(menuText, /Sort column B A → Z/);
        assert.doesNotMatch(menuText, /Insert 1 row|Delete row|Smart chips|Dropdown|Comment|Paste special/);

        await page.click('.bc-ctx-item[data-ctx-action="bold"]');
        assert.equal(await page.locator(".bc-ctx-menu").count(), 0);
        const boldApplied = await page.evaluate(() => ({
          b2: !!window.__bloodcells.sheet.styles.get("B2")?.bold,
          c4: !!window.__bloodcells.sheet.styles.get("C4")?.bold,
        }));
        assert.deepEqual(boldApplied, { b2: true, c4: true });

        await clickCell(page, "C3", { button: "right" });
        await page.click('.bc-ctx-item[data-ctx-action="cut"]');
        await page.waitForFunction(
          () =>
            window.__bloodcells.getCellDisplayText("B2") === "" &&
            window.__bloodcells.getCellDisplayText("C4") === "",
          null,
          { timeout: 5000 },
        );
        await page.keyboard.press("Control+z");
        await page.waitForFunction(
          () =>
            window.__bloodcells.getCellDisplayText("B2") === "48" &&
            window.__bloodcells.getCellDisplayText("C4") === "$140.00",
          null,
          { timeout: 5000 },
        );

        await clickCell(page, "I11", { button: "right" });
        await page.waitForSelector(".bc-ctx-menu");
        assert.equal(await page.textContent(".bc-name-box"), "I11");
        const box = await page.locator(".bc-ctx-menu").boundingBox();
        assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= 1280 && box.y + box.height <= 800, `Menu clipped: ${JSON.stringify(box)}`);

        await page.keyboard.press("Escape");
        assert.equal(await page.locator(".bc-ctx-menu").count(), 0);

        await clickCell(page, "A2", { button: "right" });
        await page.click('.bc-ctx-item[data-ctx-action="filter"]');
        await clickCell(page, "A2", { button: "right" });
        assert.match(await page.textContent('.bc-ctx-item[data-ctx-action="filter"]'), /Remove filter/);
        await page.mouse.click(20, 20);
        assert.equal(await page.locator(".bc-ctx-menu").count(), 0);

        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 12. Sheet Tab Context Menu
    await runCase("12. Sheet tab context menu: Duplicate, Rename, Move right/left & Delete", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        const q4Box = await page.locator('.bc-tab:has-text("Q4_Metrics")').boundingBox();
        await page.click('.bc-tab:has-text("Q4_Metrics")', { button: "right" });
        await page.waitForSelector(".bc-ctx-menu.is-sheet");
        const menuBox = await page.locator(".bc-ctx-menu.is-sheet").boundingBox();
        assert.ok(menuBox.y + menuBox.height <= q4Box.y, "Sheet menu must open above the tab");
        const text = await page.textContent(".bc-ctx-menu.is-sheet");
        assert.match(text, /Delete/);
        assert.match(text, /Duplicate/);
        assert.match(text, /Rename/);
        assert.match(text, /Move right/);
        assert.match(text, /Move left/);
        assert.doesNotMatch(text, /Copy to|Change color|Protect sheet|Hide sheet|View comments|Create a canvas/);
        assert.equal(await page.isDisabled('.bc-ctx-item[data-ctx-action="sheet-move-left"]'), true);
        assert.equal(await page.isDisabled('.bc-ctx-item[data-ctx-action="sheet-move-right"]'), false);

        await page.click('.bc-ctx-item[data-ctx-action="sheet-duplicate"]');
        await page.waitForSelector('.bc-tab:has-text("Copy of Q4_Metrics")');
        assert.equal(await cellText(page, "E2"), "$5,184.00");

        await page.click('.bc-tab:has-text("Copy of Q4_Metrics")', { button: "right" });
        await page.click('.bc-ctx-item[data-ctx-action="sheet-rename"]');
        await page.waitForSelector(".bc-tab-rename-input");
        await page.fill(".bc-tab-rename-input", "Q4_Backup");
        await page.press(".bc-tab-rename-input", "Enter");
        await page.waitForSelector('.bc-tab:has-text("Q4_Backup")');

        await page.click('.bc-tab:has-text("Q4_Backup")', { button: "right" });
        await page.click('.bc-ctx-item[data-ctx-action="sheet-move-right"]');
        let tabs = await page.locator(".bc-tab").allTextContents();
        assert.deepEqual(tabs, ["Q4_Metrics", "Cohorts", "Q4_Backup", "Raw_Import"]);

        await page.click('.bc-tab:has-text("Q4_Backup")', { button: "right" });
        await page.click('.bc-ctx-item[data-ctx-action="sheet-move-left"]');
        tabs = await page.locator(".bc-tab").allTextContents();
        assert.deepEqual(tabs, ["Q4_Metrics", "Q4_Backup", "Cohorts", "Raw_Import"]);

        await page.click('.bc-tab:has-text("Q4_Backup")', { button: "right" });
        await page.click('.bc-ctx-item[data-ctx-action="sheet-delete"]');
        tabs = await page.locator(".bc-tab").allTextContents();
        assert.deepEqual(tabs, ["Q4_Metrics", "Cohorts", "Raw_Import"]);

        await page.click('.bc-tab:has-text("Raw_Import")', { button: "right" });
        await page.click('.bc-ctx-item[data-ctx-action="sheet-delete"]');
        await page.click('.bc-tab:has-text("Cohorts")', { button: "right" });
        await page.click('.bc-ctx-item[data-ctx-action="sheet-delete"]');
        tabs = await page.locator(".bc-tab").allTextContents();
        assert.deepEqual(tabs, ["Q4_Metrics"]);
        await page.click('.bc-tab:has-text("Q4_Metrics")', { button: "right" });
        assert.equal(await page.isDisabled('.bc-ctx-item[data-ctx-action="sheet-delete"]'), true);

        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 13. Auto-Grow Rows on Fill-Handle Drag, Inline Enter & ArrowDown Past Row 22
    await runCase("13. Auto-grow rows past row 22 on ArrowDown, inline Enter & fill-handle edge drag", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        await clickCell(page, "A13");
        await page.keyboard.press("Enter");
        await page.fill(".bc-cell-editor", "Northstar Labs");
        await page.press(".bc-cell-editor", "Enter");
        await waitNameBox(page, "A14");

        for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowDown");
        await waitNameBox(page, "A26");

        await page.keyboard.press("Enter");
        await page.fill(".bc-cell-editor", "Row 26 val");
        await page.press(".bc-cell-editor", "Enter");
        await waitNameBox(page, "A27");
        assert.equal(await cellText(page, "A26"), "Row 26 val");

        await page.evaluate(() => {
          const sc = document.querySelector(".bc-scroller");
          sc.scrollTop = 0;
          window.__bloodcells.renderGridRowsOnly();
        });
        await clickCell(page, "A13");
        const scBox = await page.locator(".bc-scroller").boundingBox();
        const knob = await page.locator(".bc-fill-knob").boundingBox();
        assert.ok(knob && scBox, "Fill knob and scroller bounds should exist");
        await page.mouse.move(knob.x + knob.width / 2, knob.y + knob.height / 2);
        await page.mouse.down();
        await page.mouse.move(knob.x + knob.width / 2, scBox.y + scBox.height - 4, { steps: 10 });
        await page.waitForTimeout(350);
        await page.mouse.up();

        const filledInfo = await page.evaluate(() => {
          const sh = window.__bloodcells.sheet;
          let maxFilled = 13;
          for (let r = 14; r <= 200; r++) {
            if (sh.cells.get(`A${r}`) === "Northstar Labs") maxFilled = r;
          }
          return { maxFilled, rowCount: sh.rowCount };
        });
        assert.ok(filledInfo.maxFilled >= 25, `Expected fill-handle drag to auto-grow and fill past row 24, got maxFilled=${filledInfo.maxFilled} (rowCount=${filledInfo.rowCount})`);
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 14. Stress — Blood WASM Native Engine (Q4/Errors + 20,000 Live Formulas + 5,000-Deep Chain + OP_PATCH Delta)
    await runCase("14. Stress: Blood WASM native calc (20,000 live formulas + 5,000-deep chain + delta patch)", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        const bootInfo = await page.evaluate(async () => {
          const eng = window.__bloodcells;
          await eng.whenIdle();
          const sh = eng.sheet;
          return {
            calcWasmReady: eng.calcWasmReady,
            engine: sh.lastEvalEngine,
            e2: sh.evalCache.get("E2"),
            g12: sh.evalCache.get("G12"),
            h12: sh.evalCache.get("H12"),
            errs: sh.errors.size,
          };
        });
        assert.equal(bootInfo.calcWasmReady, true);
        assert.equal(bootInfo.engine, "blood-wasm");
        assert.equal(bootInfo.e2, 5184);
        assert.equal(bootInfo.g12, "10 accounts");
        assert.equal(bootInfo.h12, "8 active");
        assert.equal(bootInfo.errs, 0);

        await page.click('.bc-menu-btn:has-text("View")');
        await page.click('.bc-menu-item:has-text("Errors & Fill Handle")');
        await page.waitForSelector(".bc-popover.is-cycle");
        const errEngine = await page.evaluate(() => ({
          engine: window.__bloodcells.sheet.lastEvalEngine,
          e3: window.__bloodcells.sheet.errors.get("E3")?.code,
          f8: window.__bloodcells.sheet.errors.get("F8")?.code,
        }));
        assert.equal(errEngine.engine, "blood-wasm");
        assert.equal(errEngine.e3, "#CYCLE!");
        assert.equal(errEngine.f8, "#NO_EXCEL");

        const stress = await page.evaluate(async () => {
          const eng = window.__bloodcells;
          const sh = eng.sheet;
          sh.cells.clear();
          sh.totalRow = -1;
          sh.rowCount = 15005;
          sh.cells.set("A1", "1");
          for (let r = 2; r <= 5000; r++) sh.cells.set(`A${r}`, `cell("A${r - 1}") + 1`);
          for (let r = 1; r <= 15000; r++) sh.cells.set(`B${r}`, `cell("A${((r - 1) % 5000) + 1}") * 2 + 1`);
          sh.cells.set("C1", `sum(range("B1:B15000"))`);
          sh.wasmSynced = false;
          sh.workerSyncedGen = 0;

          const t0 = performance.now();
          await eng.recalc(sh);
          const loadMs = performance.now() - t0;
          const loadSnap = {
            loadMs,
            engine: sh.lastEvalEngine,
            mode: sh.lastEvalMode,
            dirty: sh.lastDirtyCount,
            a5000: sh.evalCache.get("A5000"),
            b15000: sh.evalCache.get("B15000"),
            c1: sh.evalCache.get("C1"),
            errs: sh.errors.size,
          };

          const t1 = performance.now();
          eng.setCellValue("B15000", "999999");
          await eng.whenIdle();
          const leafMs = performance.now() - t1;
          const leafSnap = {
            leafMs,
            engine: sh.lastEvalEngine,
            mode: sh.lastEvalMode,
            dirty: sh.lastDirtyCount,
            c1: sh.evalCache.get("C1"),
            errs: sh.errors.size,
          };

          const t2 = performance.now();
          eng.setCellValue("A1", "10");
          await eng.whenIdle();
          const rootMs = performance.now() - t2;
          const rootSnap = {
            rootMs,
            engine: sh.lastEvalEngine,
            mode: sh.lastEvalMode,
            dirty: sh.lastDirtyCount,
            a5000: sh.evalCache.get("A5000"),
            c1: sh.evalCache.get("C1"),
            errs: sh.errors.size,
          };

          return { loadSnap, leafSnap, rootSnap };
        });

        console.log(
          `        [Blood WASM 20k+5k-chain: load=${stress.loadSnap.loadMs.toFixed(1)}ms, leafPatch=${stress.leafSnap.leafMs.toFixed(1)}ms (dirty=${stress.leafSnap.dirty}), rootPatch=${stress.rootSnap.rootMs.toFixed(1)}ms (dirty=${stress.rootSnap.dirty})]`,
        );
        assert.equal(stress.loadSnap.engine, "blood-wasm");
        assert.equal(stress.loadSnap.errs, 0);
        assert.equal(stress.loadSnap.a5000, 5000);
        assert.equal(stress.loadSnap.b15000, 10001);
        assert.equal(stress.loadSnap.c1, 75030000);
        assert.equal(stress.leafSnap.engine, "blood-wasm");
        assert.equal(stress.leafSnap.mode, "patch");
        assert.equal(stress.leafSnap.dirty, 1);
        assert.equal(stress.leafSnap.c1, 76019998);
        assert.ok(stress.leafSnap.leafMs < 100);
        assert.equal(stress.rootSnap.engine, "blood-wasm");
        assert.equal(stress.rootSnap.mode, "patch");
        assert.equal(stress.rootSnap.dirty, 19999);
        assert.equal(stress.rootSnap.a5000, 5009);
        assert.equal(stress.rootSnap.c1, 76289980);
        assert.ok(stress.rootSnap.rootMs < 350);

        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 15. Stress — Tier-2 JS Sandbox Delta Worker (15,000 Live Formulas + 3,000-Deep Chain + Promotion Back to WASM)
    await runCase("15. Stress: Tier-2 JS sandbox delta worker (15,000 formulas + 3,000-deep chain + WASM promotion)", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        const res = await page.evaluate(async () => {
          const eng = window.__bloodcells;
          await eng.whenIdle();
          const sh = eng.sheet;
          sh.cells.clear();
          sh.totalRow = -1;
          sh.rowCount = 12005;
          sh.cells.set("A1", "1");
          for (let r = 2; r <= 3000; r++) sh.cells.set(`A${r}`, `cell("A${r - 1}") + 1`);
          for (let r = 1; r <= 12000; r++) sh.cells.set(`B${r}`, `cell("A${((r - 1) % 3000) + 1}") * 2`);
          sh.cells.set("C1", `sum(range("B1:B12000"))`);
          sh.cells.set("D1", `(() => "js-ok")()`);
          sh.wasmSynced = false;
          sh.workerSyncedGen = 0;

          const t0 = performance.now();
          await eng.recalc(sh);
          const loadMs = performance.now() - t0;
          const loadSnap = {
            loadMs,
            engine: sh.lastEvalEngine,
            mode: sh.lastEvalMode,
            a3000: sh.evalCache.get("A3000"),
            c1: sh.evalCache.get("C1"),
            d1: sh.evalCache.get("D1"),
            errs: sh.errors.size,
          };

          const t1 = performance.now();
          eng.setCellValue("B12000", "100000");
          await eng.whenIdle();
          const patchMs = performance.now() - t1;
          const patchSnap = {
            patchMs,
            engine: sh.lastEvalEngine,
            mode: sh.lastEvalMode,
            dirty: sh.lastDirtyCount,
            c1: sh.evalCache.get("C1"),
            d1: sh.evalCache.get("D1"),
            errs: sh.errors.size,
          };

          eng.setCellValue("D1", "");
          await eng.whenIdle();
          const promoteSnap = {
            engine: sh.lastEvalEngine,
            a3000: sh.evalCache.get("A3000"),
            c1: sh.evalCache.get("C1"),
            errs: sh.errors.size,
          };

          return { loadSnap, patchSnap, promoteSnap };
        });

        console.log(
          `        [JS Sandbox 15k+3k-chain: load=${res.loadSnap.loadMs.toFixed(1)}ms, leafPatch=${res.patchSnap.patchMs.toFixed(1)}ms (dirty=${res.patchSnap.dirty}), promoted=${res.promoteSnap.engine}]`,
        );
        assert.equal(res.loadSnap.engine, "js-sandbox");
        assert.equal(res.loadSnap.errs, 0);
        assert.equal(res.loadSnap.a3000, 3000);
        assert.equal(res.loadSnap.c1, 36012000);
        assert.equal(res.loadSnap.d1, "js-ok");
        assert.equal(res.patchSnap.engine, "js-sandbox");
        assert.equal(res.patchSnap.mode, "patch");
        assert.equal(res.patchSnap.dirty, 1);
        assert.equal(res.patchSnap.c1, 36106000);
        assert.equal(res.patchSnap.d1, "js-ok");
        assert.ok(res.patchSnap.patchMs < 200);
        assert.equal(res.promoteSnap.engine, "blood-wasm");
        assert.equal(res.promoteSnap.a3000, 3000);
        assert.equal(res.promoteSnap.c1, 36106000);
        assert.equal(res.promoteSnap.errs, 0);

        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 16. Stress — Blood WASM 150,000 Live Formulas (Flat Arenas) + Native Blood CSV Parse, Sort & Export
    await runCase("16. Stress: Blood WASM 150,000 live formulas + native Blood CSV parse, sort & export", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        const res = await page.evaluate(async () => {
          const eng = window.__bloodcells;
          await eng.whenIdle();
          const sh = eng.sheet;
          const ROWS = 50000;
          sh.cells.clear();
          sh.totalRow = -1;
          sh.rowCount = ROWS + 5;
          for (let r = 1; r <= ROWS; r++) {
            sh.cells.set(`A${r}`, String(r));
            sh.cells.set(`B${r}`, `cell("A${r}") * 2`);
            sh.cells.set(`C${r}`, `cell("B${r}") + 10`);
            sh.cells.set(`D${r}`, r === 1 ? `cell("C1")` : `cell("C${r}") - cell("A${r}")`);
          }
          sh.cells.set(`B${ROWS + 1}`, `range("B1:B${ROWS}").reduce((a, b) => a + b, 0)`);
          sh.wasmSynced = false;
          sh.workerSyncedGen = 0;

          const t0 = performance.now();
          await eng.recalc(sh);
          const loadMs = performance.now() - t0;
          const loadSnap = {
            loadMs,
            engine: sh.lastEvalEngine,
            dirty: sh.lastDirtyCount,
            sum: sh.evalCache.get(`B${ROWS + 1}`),
            d50000: sh.evalCache.get("D50000"),
            errs: sh.errors.size,
          };

          const t1 = performance.now();
          sh.cells.set("A25000", "100000");
          eng.markDirty(sh, "A25000");
          await eng.recalc(sh);
          const patchMs = performance.now() - t1;
          const patchSnap = {
            patchMs,
            engine: sh.lastEvalEngine,
            mode: sh.lastEvalMode,
            dirty: sh.lastDirtyCount,
            b25000: sh.evalCache.get("B25000"),
            sum: sh.evalCache.get(`B${ROWS + 1}`),
            errs: sh.errors.size,
          };

          const lines = ["Name,Price,Qty,Total"];
          for (let i = 1; i <= 5000; i++) {
            lines.push(`"Acme, ""#${i}""",${5001 - i},3,cell("B${i + 1}") * cell("C${i + 1}")`);
          }
          const csvBytes = new TextEncoder().encode(lines.join("\n"));
          const tCsv0 = performance.now();
          const csvSheet = eng.importCsvBytes(csvBytes, "stress_5k.csv");
          await eng.whenIdle();
          const csvMs = performance.now() - tCsv0;
          const csvSnap = {
            csvMs,
            csvEngine: csvSheet.lastCsvEngine,
            calcEngine: csvSheet.lastEvalEngine,
            a2: csvSheet.cells.get("A2"),
            d2: csvSheet.evalCache.get("D2"),
            d5001: csvSheet.evalCache.get("D5001"),
            errs: csvSheet.errors.size,
          };

          const tSort0 = performance.now();
          eng.sortSheetRows(csvSheet, 1, true);
          await eng.whenIdle();
          const sortMs = performance.now() - tSort0;
          const sortSnap = {
            sortMs,
            sortEngine: csvSheet.lastSortEngine,
            firstPrice: csvSheet.cells.get("B2"),
            lastPrice: csvSheet.cells.get("B5001"),
            firstName: csvSheet.cells.get("A2"),
          };

          const expBytes = eng.buildCsvBytes(csvSheet);
          const expLines = new TextDecoder().decode(expBytes).split("\n");
          const expSnap = {
            exportEngine: csvSheet.lastExportEngine,
            header: expLines[0],
            firstDataLine: expLines[1],
            lineCount: expLines.length,
          };

          return { loadSnap, patchSnap, csvSnap, sortSnap, expSnap };
        });

        console.log(
          `        [Blood WASM 150k flat-arena: load=${res.loadSnap.loadMs.toFixed(1)}ms, leafPatch=${res.patchSnap.patchMs.toFixed(1)}ms (dirty=${res.patchSnap.dirty}) | 5k CSV: parse=${res.csvSnap.csvMs.toFixed(1)}ms, sort=${res.sortSnap.sortMs.toFixed(1)}ms]`,
        );
        assert.equal(res.loadSnap.engine, "blood-wasm");
        assert.equal(res.loadSnap.dirty, 150001);
        assert.equal(res.loadSnap.errs, 0);
        assert.equal(res.loadSnap.sum, 2500050000);
        assert.equal(res.loadSnap.d50000, 50010);
        assert.equal(res.patchSnap.engine, "blood-wasm");
        assert.equal(res.patchSnap.mode, "patch");
        assert.equal(res.patchSnap.dirty, 4);
        assert.equal(res.patchSnap.b25000, 200000);
        assert.equal(res.patchSnap.sum, 2500200000);
        assert.ok(res.patchSnap.patchMs < 100);

        assert.equal(res.csvSnap.csvEngine, "blood-wasm");
        assert.equal(res.csvSnap.calcEngine, "blood-wasm");
        assert.equal(res.csvSnap.a2, 'Acme, "#1"');
        assert.equal(res.csvSnap.d2, 15000);
        assert.equal(res.csvSnap.d5001, 3);
        assert.equal(res.csvSnap.errs, 0);

        assert.equal(res.sortSnap.sortEngine, "blood-wasm");
        assert.equal(res.sortSnap.firstPrice, "1");
        assert.equal(res.sortSnap.lastPrice, "5000");
        assert.equal(res.sortSnap.firstName, 'Acme, "#5000"');

        assert.equal(res.expSnap.exportEngine, "blood-wasm");
        assert.equal(res.expSnap.lineCount, 5001);
        assert.ok(res.expSnap.firstDataLine.startsWith('"Acme, ""#5000""",1,3,'));

        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 17. Blood blood-web v4 Keyed DOM Renderer Mode (DOM handles, keyed scroll & Blood-owned overlays)
    await runCase("17. Blood blood-web v4 keyed DOM renderer mode (DOM handles, keyed scroll & overlays)", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        await switchRenderer(page, "dom");
        const handles = await page.evaluate(() => {
          const check = (sel) => typeof document.querySelector(sel)?.__bh === "number";
          return {
            scroller: check("#bc-scroller"),
            spacer: check("#bc-spacer"),
            layer: check("#bc-grid-layer"),
            hdrRow: check(".bc-col-hdr-row"),
            firstRow: check(".bc-row"),
            e2: check('.bc-cell[data-cell="E2"]'),
            knob: check(".bc-fill-knob"),
          };
        });
        assert.deepEqual(handles, {
          scroller: true,
          spacer: true,
          layer: true,
          hdrRow: true,
          firstRow: true,
          e2: true,
          knob: true,
        });

        await page.click('.bc-menu-btn:has-text("File")');
        await page.click('.bc-menu-item:has-text("Load 50,000-row sample")');
        await page.waitForTimeout(60);
        const scrollCheck = await page.evaluate(() => {
          const scBefore = document.getElementById("bc-scroller");
          scBefore.scrollTop = 320000;
          window.__bloodcells.renderGridRowsOnly();
          const scAfterScroll = document.getElementById("bc-scroller");
          const topAfterScroll = scAfterScroll.scrollTop;
          window.__bloodcells.setCellValue("A10005", "Edited by Blood");
          const scAfterEdit = document.getElementById("bc-scroller");
          const cellEl = document.querySelector('.bc-cell[data-cell="A10005"]');
          return {
            sameAfterScroll: scBefore === scAfterScroll,
            sameAfterEdit: scBefore === scAfterEdit,
            topAfterScroll,
            topAfterEdit: scAfterEdit.scrollTop,
            editedText: cellEl?.textContent?.trim(),
            cellHasBloodHandle: typeof cellEl?.__bh === "number",
          };
        });
        assert.equal(scrollCheck.sameAfterScroll, true);
        assert.equal(scrollCheck.sameAfterEdit, true);
        assert.equal(scrollCheck.topAfterScroll, 320000);
        assert.equal(scrollCheck.topAfterEdit, 320000);
        assert.equal(scrollCheck.editedText, "Edited by Blood");
        assert.equal(scrollCheck.cellHasBloodHandle, true);

        await page.click('.bc-menu-btn:has-text("View")');
        await page.click('.bc-menu-item:has-text("Errors & Fill Handle")');
        await page.waitForSelector(".bc-popover.is-cycle");
        const popHandles = await page.evaluate(() => ({
          cycle: typeof document.querySelector(".bc-popover.is-cycle")?.__bh === "number",
          excel: typeof document.querySelector(".bc-popover.is-excel")?.__bh === "number",
        }));
        assert.deepEqual(popHandles, { cycle: true, excel: true });

        await page.click('.bc-tab:has-text("Raw_Import")');
        await page.waitForSelector(".bc-import-card");
        const importHandle = await page.evaluate(() => typeof document.querySelector(".bc-import-card")?.__bh === "number");
        assert.equal(importHandle, true);

        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 18. Versioned operations: wire format, conflicts and snapshots
    await runCase("18. Operations: binary round-trip, newest version wins per cell, snapshot restore", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      const edit = (clock, cells) => ({
        clientId: "peer",
        clock,
        sheetId: 1,
        type: OP_TYPES.EDIT_CELLS,
        payload: { cells, formats: [], styles: [], rowCount: 0 },
      });
      const applyRemote = async (op) => {
        const [decoded] = decodeOpsBinary(encodeOpsBinary([op]));
        assert.deepEqual(decoded, op);
        return page.evaluate((o) => window.__bloodcells.applyRemoteOps([o]), decoded);
      };
      const raw = (k) => page.evaluate((key) => window.__bloodcells.sheets[0].cells.get(key), k);
      try {
        const op = await page.evaluate(() => {
          const eng = window.__bloodcells;
          let captured;
          const unsubscribe = eng.subscribeOps((o) => (captured = o));
          eng.setCellValue("B2", "75");
          unsubscribe();
          return captured;
        });
        assert.deepEqual(op.payload.cells, [["B2", "75"]]);

        // An older change to B2 loses, but the same message still changes B3.
        assert.equal(await applyRemote(edit(0, [["B2", "9999"]])), 0);
        assert.equal(await raw("B2"), "75");
        assert.equal(await applyRemote(edit(op.clock + 10, [["B2", "100"]])), 1);
        assert.equal(await applyRemote(edit(op.clock + 5, [["B2", "1"], ["B3", "7"]])), 1);
        assert.equal(await raw("B2"), "100");
        assert.equal(await raw("B3"), "7");
        await waitCellText(page, "E2", "$10,800.00");

        await page.evaluate(() => {
          const eng = window.__bloodcells;
          const snap = eng.exportSnapshot();
          eng.setCellValue("B2", "1");
          eng.importSnapshot(JSON.parse(JSON.stringify(snap)));
        });
        assert.equal(await raw("B2"), "100");
        await waitCellText(page, "E2", "$10,800.00");
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 19. All 3 Renderer Modes Switch Cleanly (Canvas2D / Blood BWC2 Binary Canvas / Keyed DOM)
    await runCase("19. Switches cleanly between all 3 grid renderers: canvas, blood-bwc2 (BWC2 bytes) & dom", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        // Default: Direct Canvas2D
        const mCanvas = await page.evaluate(() => ({
          mode: window.__bloodcells.getRendererMode(),
          rendererAttr: document.getElementById("bc-grid-canvas")?.dataset?.renderer,
          rows: document.querySelectorAll(".bc-row").length,
        }));
        assert.deepEqual(mCanvas, { mode: "canvas", rendererAttr: "canvas", rows: 0 });

        // Blood WASM BWC2 binary Canvas2D mode
        await switchRenderer(page, "blood-bwc2");
        const mBwc2 = await page.evaluate(() => ({
          mode: window.__bloodcells.getRendererMode(),
          rendererAttr: document.getElementById("bc-grid-canvas")?.dataset?.renderer,
          bytes: window.__bloodcells.lastBwc2Bytes || 0,
          rows: document.querySelectorAll(".bc-row").length,
        }));
        assert.equal(mBwc2.mode, "blood-bwc2");
        assert.equal(mBwc2.rendererAttr, "blood-bwc2");
        assert.ok(mBwc2.bytes > 1000, `Expected non-empty BWC2 frame, got ${mBwc2.bytes} bytes`);
        assert.equal(mBwc2.rows, 0);

        // Keyed DOM mode
        await switchRenderer(page, "dom");
        const mDom = await page.evaluate(() => ({
          mode: window.__bloodcells.getRendererMode(),
          hasCanvas: !!document.getElementById("bc-grid-canvas"),
          rows: document.querySelectorAll(".bc-row").length,
          cells: document.querySelectorAll(".bc-cell").length,
        }));
        assert.equal(mDom.mode, "dom");
        assert.equal(mDom.hasCanvas, false);
        assert.ok(mDom.rows > 0 && mDom.cells > 0);

        // Round-trip back to Canvas2D default
        await switchRenderer(page, "canvas");
        const mBack = await page.evaluate(() => ({
          mode: window.__bloodcells.getRendererMode(),
          hasCanvas: !!document.getElementById("bc-grid-canvas"),
          rows: document.querySelectorAll(".bc-row").length,
        }));
        assert.deepEqual(mBack, { mode: "canvas", hasCanvas: true, rows: 0 });

        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 20. Accessibility (a11y): blood-web ARIA, <canvas> live-region announcer, modal inert + Escape, context menu keyboard nav & DOM grid roles
    await runCase("20. Accessibility: ARIA roles/states, <canvas> live announcer, modal inert + Esc & keyboard nav", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        // 1. Core blood-web ARIA roles, live regions outside .bc-workspace, and <canvas> fallback node
        const initialA11y = await page.evaluate(() => {
          const canvas = document.getElementById("bc-grid-canvas");
          const polite = document.getElementById("bc-a11y-polite");
          const assertive = document.getElementById("bc-a11y-assertive");
          const workspace = document.querySelector(".bc-workspace");
          const activeCellFallback = document.getElementById("bc-a11y-active-cell");
          return {
            menubar: document.querySelector(".bc-menus")?.getAttribute("role"),
            toolbar: document.querySelector(".bc-toolbar")?.getAttribute("role"),
            tablist: document.querySelector(".bc-tabs")?.getAttribute("role"),
            activeTabSelected: document.querySelector('.bc-tab.is-active')?.getAttribute("aria-selected"),
            inactiveTabSelected: document.querySelector('.bc-tab:not(.is-active)')?.getAttribute("aria-selected"),
            canvasRole: canvas?.getAttribute("role"),
            canvasTabIndex: canvas?.getAttribute("tabindex"),
            canvasActiveDesc: canvas?.getAttribute("aria-activedescendant"),
            fallbackRole: activeCellFallback?.getAttribute("role"),
            fallbackText: activeCellFallback?.textContent,
            politeLive: polite?.getAttribute("aria-live"),
            politeOutsideWorkspace: !!polite && !!workspace && !workspace.contains(polite),
            assertiveLive: assertive?.getAttribute("aria-live"),
            assertiveOutsideWorkspace: !!assertive && !!workspace && !workspace.contains(assertive),
          };
        });
        assert.equal(initialA11y.menubar, "menubar");
        assert.equal(initialA11y.toolbar, "toolbar");
        assert.equal(initialA11y.tablist, "tablist");
        assert.equal(initialA11y.activeTabSelected, "true");
        assert.equal(initialA11y.inactiveTabSelected, "false");
        assert.equal(initialA11y.canvasRole, "grid");
        assert.equal(initialA11y.canvasTabIndex, "0");
        assert.equal(initialA11y.canvasActiveDesc, "bc-a11y-active-cell");
        assert.equal(initialA11y.fallbackRole, "gridcell");
        assert.match(initialA11y.fallbackText, /Q4_Metrics, E2, \$5,184\.00/);
        assert.equal(initialA11y.politeLive, "polite");
        assert.equal(initialA11y.politeOutsideWorkspace, true);
        assert.equal(initialA11y.assertiveLive, "assertive");
        assert.equal(initialA11y.assertiveOutsideWorkspace, true);

        // 2. Clicking a cell focuses #bc-grid-canvas, and ArrowDown updates the polite live announcer
        await clickCell(page, "B2");
        const focusedAfterClick = await page.evaluate(() => document.activeElement?.id);
        assert.equal(focusedAfterClick, "bc-grid-canvas");
        await page.waitForFunction(
          () => document.getElementById("bc-a11y-polite")?.textContent?.includes("B2, 48"),
          null,
          { timeout: 5000 },
        );
        await page.keyboard.press("ArrowDown");
        await page.waitForFunction(
          () => document.getElementById("bc-a11y-polite")?.textContent?.includes("B3, 120"),
          null,
          { timeout: 5000 },
        );

        // 3. Toolbar aria-pressed toggle + menubar aria-expanded + Escape closes menu via blood-web shortcut
        await page.click('button[aria-label="Bold"]');
        assert.equal(await page.getAttribute('button[aria-label="Bold"]', "aria-pressed"), "true");
        await page.click('.bc-menu-btn:has-text("File")');
        assert.equal(await page.getAttribute('.bc-menu-btn:has-text("File")', "aria-expanded"), "true");
        assert.equal(await page.getAttribute(".bc-menu-drop", "role"), "menu");
        await page.keyboard.press("Escape");
        await page.waitForFunction(() => !document.querySelector(".bc-menu-drop"), null, { timeout: 5000 });
        assert.equal(await page.getAttribute('.bc-menu-btn:has-text("File")', "aria-expanded"), "false");

        // 4. Share modal sets role="dialog", aria-modal="true", inert on .bc-workspace, and Escape closes it
        await page.click(".bc-share-btn");
        await page.waitForSelector('.bc-modal[role="dialog"]');
        const modalA11y = await page.evaluate(() => ({
          modal: document.querySelector(".bc-modal")?.getAttribute("aria-modal"),
          workspaceInert: document.querySelector(".bc-workspace")?.hasAttribute("inert"),
        }));
        assert.deepEqual(modalA11y, { modal: "true", workspaceInert: true });
        await page.keyboard.press("Escape");
        await page.waitForFunction(() => !document.querySelector(".bc-modal"), null, { timeout: 5000 });
        const inertAfterClose = await page.evaluate(() => document.querySelector(".bc-workspace")?.hasAttribute("inert"));
        assert.equal(inertAfterClose, false);

        // 5. Context menu keyboard navigation (focus enters menu, ArrowDown moves, Escape restores canvas focus)
        await clickCell(page, "B2");
        await clickCell(page, "B2", { button: "right" });
        await page.waitForSelector('.bc-ctx-menu[role="menu"]');
        const firstCtxItem = await page.evaluate(() => document.activeElement?.getAttribute("data-ctx-action"));
        assert.equal(firstCtxItem, "cut");
        await page.keyboard.press("ArrowDown");
        const secondCtxItem = await page.evaluate(() => document.activeElement?.getAttribute("data-ctx-action"));
        assert.equal(secondCtxItem, "copy");
        await page.keyboard.press("Escape");
        await page.waitForFunction(() => !document.querySelector(".bc-ctx-menu"), null, { timeout: 5000 });
        const restoredFocus = await page.evaluate(() => document.activeElement?.id);
        assert.equal(restoredFocus, "bc-grid-canvas");

        // 6. Assertive live alert & alertdialog popovers on #CYCLE! / #NO_EXCEL
        await page.click('.bc-menu-btn:has-text("View")');
        await page.click('.bc-menu-item:has-text("Errors & Fill Handle")');
        await page.waitForSelector('.bc-popover.is-cycle[role="alertdialog"]');
        await page.waitForSelector('.bc-popover.is-excel[role="alertdialog"]');
        await page.waitForFunction(
          () => document.getElementById("bc-a11y-assertive")?.textContent?.includes("#CYCLE!"),
          null,
          { timeout: 5000 },
        );
        await clickCell(page, "E3");
        assert.equal(await page.getAttribute("#bc-formula-input", "aria-invalid"), "true");

        // 7. Keyed DOM renderer exposes full semantic grid roles
        await switchRenderer(page, "dom");
        const domRoles = await page.evaluate(() => ({
          grid: document.getElementById("bc-grid-layer")?.getAttribute("role"),
          colHdr: document.querySelector(".bc-col-hdr")?.getAttribute("role"),
          rowHdr: document.querySelector(".bc-row-hdr")?.getAttribute("role"),
          cell: document.querySelector('.bc-cell[data-cell="E3"]')?.getAttribute("role"),
          cellSelected: document.querySelector('.bc-cell[data-cell="E3"]')?.getAttribute("aria-selected"),
        }));
        assert.deepEqual(domRoles, {
          grid: "grid",
          colHdr: "columnheader",
          rowHdr: "rowheader",
          cell: "gridcell",
          cellSelected: "true",
        });

        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    await runCase("21. Real 2-browser E2EE multiplayer (room auth, BCER sync, WASM recalc, presence, per-peer undo)", async () => {
      const a = await openFreshPage(browser);
      const b = await openFreshPage(browser);
      const capturedWsFrames = [];
      try {
        // Track outgoing WS binary frames on Tab A to confirm zero plaintext crosses the relay
        a.page.on("websocket", (ws) => {
          ws.on("framesent", (ev) => {
            if (Buffer.isBuffer(ev.payload)) capturedWsFrames.push(ev.payload);
          });
        });

        // 1. Alice starts an E2EE live room via the Share modal
        await a.page.click(".bc-share-btn");
        await a.page.waitForSelector('.bc-modal[role="dialog"]');
        await a.page.fill("#bc-share-name-input", "Alice");
        await a.page.click('button:has-text("Start live room")');
        await a.page.waitForFunction(
          () => location.hash.includes("room=") && location.hash.includes("key=") && window.__bloodcells?.collab?.status === "connected",
          null,
          { timeout: 10000 },
        );
        const roomUrl = a.page.url();
        const roomId = await a.page.evaluate(() => window.__bloodcells.collab.roomId);
        assert.ok(roomId && roomId.length >= 16, `Expected derived roomId, got ${roomId}`);
        await a.page.keyboard.press("Escape");

        // 2. Unauthorized WebSocket client with a bogus capability must be rejected (1008)
        const wsUrl = roomUrl.replace(/^http/, "ws").split("#")[0] + `ws/room/${encodeURIComponent(roomId)}`;
        const rejectCode = await new Promise((resolve, reject) => {
          const sock = new WebSocket(wsUrl);
          const timer = setTimeout(() => { sock.terminate(); reject(new Error("Auth reject timed out")); }, 5000);
          sock.on("open", () => {
            sock.send(JSON.stringify({ type: "auth", cap: "0".repeat(64) }));
          });
          sock.on("close", (code) => {
            clearTimeout(timer);
            resolve(code);
          });
          sock.on("error", () => {});
        });
        assert.equal(rejectCode, 1008, `Expected WS close code 1008 for bogus cap, got ${rejectCode}`);

        // 3. Bob joins the exact same room link in a separate browser context
        await b.page.goto(roomUrl, { waitUntil: "domcontentloaded" });
        await b.page.waitForSelector('#app[data-bw-hydrated="1"]', { timeout: 10000 });
        await b.page.waitForFunction(
          () => window.__bloodcells?.collab?.status === "connected" && window.__bloodcells?.collab?.peers?.size >= 1,
          null,
          { timeout: 10000 },
        );
        await b.page.click(".bc-share-btn");
        await b.page.waitForSelector("#bc-share-name-input");
        await b.page.fill("#bc-share-name-input", "Bob");
        await b.page.keyboard.press("Escape");

        await a.page.waitForFunction(
          () => Array.from(window.__bloodcells.collab.peers.values()).some((p) => p.name === "Bob"),
          null,
          { timeout: 10000 },
        );

        // 4. Alice edits B2 -> 100; Bob receives encrypted frame and recalculates E2 locally in Blood WASM
        await dblClickCell(a.page, "B2");
        await a.page.keyboard.press("Control+A");
        await a.page.keyboard.type("100");
        await a.page.keyboard.press("Enter");
        await waitCellText(a.page, "E2", "$10,800.00", 8000);
        await waitCellText(b.page, "B2", "100", 8000);
        await waitCellText(b.page, "E2", "$10,800.00", 8000);

        // 5. Remote cursor presence: Alice moves to F5, Bob sees Alice's presence record & header dot
        await clickCell(a.page, "F5");
        await b.page.waitForFunction(
          () => Array.from(window.__bloodcells.collab.peers.values()).some((p) => p.name === "Alice" && p.activeCell === "F5"),
          null,
          { timeout: 8000 },
        );
        const bobPeerDot = await b.page.evaluate(() => document.querySelector(".bc-peer-dot")?.textContent);
        assert.equal(bobPeerDot, "A");

        // 6. Per-peer delta undo isolation: Alice edits A2, Bob edits A3, Alice undoes -> A2 reverts, A3 stays!
        await dblClickCell(a.page, "A2");
        await a.page.keyboard.press("Control+A");
        await a.page.keyboard.type("AliceSecret");
        await a.page.keyboard.press("Enter");
        await waitCellText(b.page, "A2", "AliceSecret", 8000);

        await dblClickCell(b.page, "A3");
        await b.page.keyboard.press("Control+A");
        await b.page.keyboard.type("BobKeepMe");
        await b.page.keyboard.press("Enter");
        await waitCellText(a.page, "A3", "BobKeepMe", 8000);

        await a.page.evaluate(() => window.__bloodcells.undo());
        await waitCellText(a.page, "A2", "Northstar Labs", 8000);
        await waitCellText(b.page, "A2", "Northstar Labs", 8000);
        assert.equal(await cellText(a.page, "A3"), "BobKeepMe");
        assert.equal(await cellText(b.page, "A3"), "BobKeepMe");

        // 7. Verify relay bytes were encrypted BCER frames with zero plaintext leakage
        const health = await (await fetch(`${BASE_URL}api/health`)).json();
        assert.ok(health.ok && health.bytesRelayed > 0, `Expected bytesRelayed > 0, got ${JSON.stringify(health)}`);
        assert.ok(capturedWsFrames.length > 0, "Expected binary WS frames sent from Tab A");
        for (const buf of capturedWsFrames) {
          assert.equal(buf.subarray(0, 4).toString("ascii"), "BCER", "Relay frame must have BCER magic");
          const asText = buf.toString("latin1");
          assert.equal(asText.includes("AliceSecret"), false, "Plaintext leaked in relayed WS frame");
          assert.equal(asText.includes("10800"), false, "Computed value leaked in relayed WS frame");
        }

        // Leave room cleanly in both tabs
        await a.page.click(".bc-share-btn");
        await a.page.click('button:has-text("Leave")');
        await b.page.click(".bc-share-btn");
        await b.page.click('button:has-text("Leave")');

        assert.deepEqual(a.consoleErrors, []);
        assert.deepEqual(a.pageErrors, []);
        assert.deepEqual(b.consoleErrors, []);
        assert.deepEqual(b.pageErrors, []);
      } finally {
        await a.context.close();
        await b.context.close();
      }
    });

    await runCase("22. Zero-server #s=bcz1_ DEFLATE snapshot link via pure-Blood bc_sync", async () => {
      const a = await openFreshPage(browser);
      const b = await openFreshPage(browser);
      try {
        await dblClickCell(a.page, "A2");
        await a.page.keyboard.press("Control+A");
        await a.page.keyboard.type("SnapCorp");
        await a.page.keyboard.press("Enter");
        await waitCellText(a.page, "A2", "SnapCorp", 5000);

        const snapLink = await a.page.evaluate(() => window.__bloodcells.collab.encodeSnapshotLink());
        assert.ok(snapLink.includes("#s=bcz1_"), `Expected #s=bcz1_ fragment, got ${snapLink.slice(0, 80)}`);

        await b.page.goto(snapLink, { waitUntil: "domcontentloaded" });
        await b.page.waitForSelector('#app[data-bw-hydrated="1"]', { timeout: 10000 });
        await waitCellText(b.page, "A2", "SnapCorp", 8000);
        const statusB = await b.page.evaluate(() => window.__bloodcells.collab.status);
        assert.equal(statusB, "local", "Snapshot link should load purely client-side with zero room connection");

        assert.deepEqual(a.consoleErrors, []);
        assert.deepEqual(b.consoleErrors, []);
        assert.deepEqual(a.pageErrors, []);
        assert.deepEqual(b.pageErrors, []);
      } finally {
        await a.context.close();
        await b.context.close();
      }
    });

    await runCase("23. Rooms: every kind of change reaches the others, and undo only takes back your own", async () => {
      const room = await openRoom(browser, BASE_URL, 2);
      const [a, b] = room.pages;
      try {
        // What each step changes used to stay on one side.
        const steps = {
          "bold from the context menu": async () => {
            await clickCell(a, "A3");
            await clickCell(a, "A3", { button: "right" });
            await a.click('[data-ctx-action="bold"]');
          },
          "format over a selection": () =>
            a.evaluate(() => {
              const eng = window.__bloodcells;
              eng.sheet.selection = { start: "B2", end: "C5" };
              eng.runAction("fmt-percent");
              eng.sheet.selection = null;
            }),
          "sorted rows with their formats": () => b.evaluate(() => window.__bloodcells.runAction("sort-desc")),
          undo: () => b.evaluate(() => window.__bloodcells.undo()),
          "imported CSV": () =>
            b.evaluate(() => {
              const eng = window.__bloodcells;
              eng.activeSheetIdx = 2;
              eng.importCsvBytes(new TextEncoder().encode("city,people\nJakarta,10\nOslo,2"), "a,b.csv");
            }),
          "50,000-row sample": () =>
            a.evaluate(() => {
              window.__bloodcells.activeSheetIdx = 1;
              window.__bloodcells.load50kSample();
            }),
          "error demo": () => a.evaluate(() => window.__bloodcells.runAction("mode-errors")),
          "sheets added by both at once": () =>
            Promise.all([a, b].map((p) => p.evaluate(() => window.__bloodcells.runAction("add-sheet")))),
          "duplicated, moved, renamed and deleted sheets": () =>
            a.evaluate(() => {
              const eng = window.__bloodcells;
              eng.duplicateSheet(0);
              eng.moveSheet(1, 1);
              eng.deleteSheet(0);
            }),
        };
        for (const [name, step] of Object.entries(steps)) {
          const before = await workbookState(a);
          await step();
          await waitConverged(room.pages, name);
          assert.notEqual(await workbookState(a), before, `${name} should change something`);
        }
        const names = await a.evaluate(() => window.__bloodcells.sheetLabels());
        assert.equal(new Set(names).size, names.length, `Tab names must differ: ${names}`);
        assert.ok(names.every((n) => !n.includes(",")), `Tab names must not contain commas: ${names}`);

        await a.evaluate(() => window.__bloodcells.collab.leaveRoom());
        await b.waitForFunction(() => window.__bloodcells.collab.peers.size === 0, null, { timeout: 5000 });
        assert.deepEqual(room.errors, []);
      } finally {
        await room.close();
      }
    });

    await runCase("24. Rooms: edits made while the relay restarts are not lost, and a late joiner sees them", async () => {
      const port = PORT + 1;
      const url = `http://127.0.0.1:${port}/`;
      await startServer(port);
      const room = await openRoom(browser, url, 3);
      const [a, b, c] = room.pages;
      try {
        stopServer(port);
        for (const p of room.pages) {
          await p.waitForFunction(() => window.__bloodcells.collab.status !== "connected", null, { timeout: 10000 });
        }
        const set = (p, k, v) => p.evaluate(([key, val]) => window.__bloodcells.setCellValue(key, val), [k, v]);
        await set(a, "A2", "from A");
        await set(b, "A3", "from B");
        await set(c, "A4", "from C");
        await set(a, "A5", "clash A");
        await set(b, "A5", "clash B");
        await c.evaluate(() => window.__bloodcells.runAction("add-sheet"));
        await startServer(port);
        await waitConverged(room.pages, "after the restart");

        const late = await openFreshPage(browser, { url: room.link });
        room.pages.push(late.page);
        await waitConverged(room.pages, "late joiner");
        const seen = await late.page.evaluate(() => ["A2", "A3", "A4"].map((k) => window.__bloodcells.sheets[0].cells.get(k)));
        assert.deepEqual(seen, ["from A", "from B", "from C"]);
        await late.context.close();
        assert.deepEqual(late.pageErrors, []);
      } finally {
        await room.close();
        stopServer(port);
      }
    });

    await runCase("25. Rooms: a workbook from before joining stays private", async () => {
      const room = await openRoom(browser, BASE_URL, 1);
      const other = await openFreshPage(browser);
      try {
        await other.page.evaluate(() => window.__bloodcells.setCellValue("A2", "private"));
        await other.page.evaluate((hash) => (location.hash = hash), new URL(room.link).hash);
        await waitConnected(other.page);
        await room.pages[0].evaluate(() => window.__bloodcells.setCellValue("A3", "shared"));
        await waitConverged([room.pages[0], other.page], "after joining");
        assert.equal(await cellText(room.pages[0], "A2"), "Northstar Labs");
      } finally {
        await other.context.close();
        await room.close();
      }
    });

    await runCase("26. Phone: nothing runs off the screen, and menus, sharing and editing work", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser, {
        viewport: { width: 390, height: 844 },
        isMobile: true,
        hasTouch: true,
      });
      try {
        const inside = async (selector) => {
          for (const el of await page.locator(selector).all()) {
            const box = await el.boundingBox();
            assert.ok(box && box.x >= 0 && box.x + box.width <= 390, `${selector} is off the screen: ${JSON.stringify(box)}`);
          }
        };
        await inside(".bc-menu-btn");
        await inside(".bc-share-btn");
        for (const menu of ["File", "Help"]) {
          await page.tap(`.bc-menu-btn:has-text("${menu}")`);
          await inside(".bc-menu-drop");
          await page.tap(`.bc-menu-btn:has-text("${menu}")`);
        }
        await page.tap(".bc-share-btn");
        await inside(".bc-modal");
        await page.tap('.bc-modal button:has-text("Close")');
        const b3 = await cellRect(page, "B3");
        await page.touchscreen.tap(b3.x + b3.w / 2, b3.y + b3.h / 2);
        await waitNameBox(page, "B3");
        await page.fill("#bc-formula-input", "10");
        await page.press("#bc-formula-input", "Enter");
        await waitCellText(page, "B3", "10");
        assert.equal(await page.evaluate(() => document.documentElement.scrollLeft + document.body.scrollLeft), 0);
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    await runCase("28. Formulas that read text, and pasted blank cells", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        const evaluate = (cells) =>
          page.evaluate(async (entries) => {
            const eng = window.__bloodcells;
            eng.editCells(eng.sheet, { cells: entries });
            await eng.whenIdle();
            return ["B1", "B2", "B3"].map((k) => eng.getCellDisplayText(k));
          }, cells);
        await page.evaluate(() => window.__bloodcells.runAction("add-sheet"));
        const formulas = [["B1", 'cell("A1")'], ["B2", 'cell("A1") + " x"'], ["B3", 'cell("Z9") + 5']];
        assert.deepEqual(await evaluate([["A1", "Jakarta"], ...formulas]), ["Jakarta", "Jakarta x", "5"]);
        assert.deepEqual(await evaluate([["A1", "3"]]), ["3", "3 x", "5"]);
        assert.deepEqual(await evaluate([["A1", "Oslo"]]), ["Oslo", "Oslo x", "5"]);
        assert.deepEqual(await evaluate([["A5", "1"]]), ["Oslo", "Oslo x", "5"]);

        const pasted = await page.evaluate(() => {
          const eng = window.__bloodcells;
          eng.sheet.activeCell = "D1";
          eng.pasteText('one\t"two\nlines"\n\t\nthree\ta,b\n');
          return ["D1", "E1", "D2", "D3", "E3", "D4"].map((k) => eng.sheet.cells.get(k) ?? "");
        });
        assert.deepEqual(pasted, ["one", "two\nlines", "", "three", "a,b", ""]);
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    await runCase("27. The canvas follows the window size", async () => {
      const { context, page } = await openFreshPage(browser);
      try {
        await page.setViewportSize({ width: 900, height: 600 });
        await page.waitForFunction(
          () => document.getElementById("bc-grid-canvas").clientWidth === document.getElementById("bc-scroller").clientWidth,
          null,
          { timeout: 3000 },
        );
      } finally {
        await context.close();
      }
    });

    await runCase("30. The About sheet is honest, and reaches the others", async () => {
      const room = await openRoom(browser, BASE_URL, 2);
      try {
        const [a, b] = room.pages;
        await a.click(".bc-brand__name");
        for (const page of [a, b]) {
          await page.click('.bc-tab:has-text("About")');
          await waitCellText(page, "A1", "Oh, this is a shitty Google Sheets clone");
          await waitCellText(page, "B5", "yes");
          assert.equal((await cellRect(page, "A1")).w, 300);
        }
        await a.evaluate(() => {
          const eng = window.__bloodcells;
          eng.editCells(eng.sheet, { cells: [["B4", "no"]] });
        });
        await waitCellText(a, "B5", "no");
        await waitCellText(b, "B5", "no");

        await a.click('.bc-tab:has-text("Cohorts")');
        await a.click('.bc-menu-btn:has-text("Help")');
        await a.click('.bc-menu-item:has-text("Is this a Google Sheets clone?")');
        await waitCellText(a, "B4", "no");
        assert.equal(await a.locator('.bc-tab:has-text("About")').count(), 1);
        assert.deepEqual(room.errors, []);
      } finally {
        await room.close();
      }
    });

    await runCase("29. The relay disconnects whoever stops reading, and nobody else", async () => {
      const cap = crypto.randomBytes(32).toString("hex");
      const roomId = crypto
        .createHash("sha256")
        .update(`bloodcells-room-id-v1:${cap}`)
        .digest()
        .subarray(0, 16)
        .toString("base64url");
      const join = async () => {
        const ws = new WebSocket(`${BASE_URL.replace(/^http/, "ws")}ws/room/${roomId}`);
        const client = { ws, peers: 0, frames: 0, closed: false };
        ws.on("message", (data, isBinary) => {
          if (isBinary) client.frames += 1;
          else client.peers = JSON.parse(data.toString()).peers ?? client.peers;
        });
        ws.on("close", () => (client.closed = true));
        await new Promise((resolve, reject) => ws.once("open", resolve).once("error", reject));
        ws.send(JSON.stringify({ type: "auth", cap }));
        return client;
      };
      const waitFor = async (what, check) => {
        for (let i = 0; i < 100; i++) {
          if (check()) return;
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error(`Timed out: ${what}`);
      };
      const clients = [await join(), await join(), await join()];
      const [sender, reader, stuck] = clients;
      try {
        await waitFor("three people in the room", () => clients.every((c) => c.peers === 3));
        stuck.ws.pause();
        const frame = Buffer.alloc(4 * 1024 * 1024);
        frame.write("BCER");
        frame[12] = 1; // sync
        // One at a time, so that the reader always keeps up. 48 MB is well over the limit plus what the
        // operating system holds for the connection.
        for (let sent = 1; sent <= 12; sent++) {
          sender.ws.send(frame);
          await waitFor(`frame ${sent}`, () => reader.frames === sent);
        }
        await waitFor("the stuck person is gone", () => sender.peers === 2 && reader.peers === 2);
        assert.equal(sender.closed || reader.closed, false);
      } finally {
        for (const c of clients) c.ws.terminate();
      }
    });
  } finally {
    await browser.close();
    for (const port of [...servers.keys()]) stopServer(port);
  }

  const passed = results.filter((r) => r.ok).length;
  const failed = results.length - passed;
  console.log(`\nSummary: ${passed}/${results.length} E2E & stress tests passed${failed ? ` (${failed} failed)` : ""}.\n`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
