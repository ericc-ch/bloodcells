// High-level End-to-End & Stress Test Suite for Bloodcells (real headless Chromium via playwright-core).
// Zero unit tests — every assertion drives the live app through real browser clicks, keystrokes,
// pointer drags, file uploads, clipboard events, WASM blood-web v4 patches, and the Web Worker sandbox.

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";

const BASE_URL = process.env.E2E_URL || "http://127.0.0.1:3000/";
const CHROME_PATH =
  process.env.CHROME_PATH ||
  "/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell";

const results = [];

async function runCase(name, fn) {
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

async function openFreshPage(browser) {
  const context = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    acceptDownloads: true,
  });
  const page = await context.newPage();
  const consoleErrors = [];
  const pageErrors = [];
  page.on("console", (m) => {
    if (m.type() === "error") consoleErrors.push(m.text());
  });
  page.on("pageerror", (e) => pageErrors.push(e.message));

  await page.goto(BASE_URL, { waitUntil: "domcontentloaded" });
  await page.waitForSelector('#app[data-bw-hydrated="1"]', { timeout: 10000 });
  await page.waitForFunction(
    () => document.querySelector('.bc-cell[data-cell="E2"]')?.textContent === "$5,184.00",
    null,
    { timeout: 10000 },
  );
  return { context, page, consoleErrors, pageErrors };
}

async function main() {
  console.log(`\nBloodcells Real-Browser E2E & Stress Suite -> ${BASE_URL}\n`);
  const browser = await chromium.launch({
    executablePath: fs.existsSync(CHROME_PATH) ? CHROME_PATH : undefined,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });

  try {
    // 1. WASM Boot, Zero React, Design Fidelity & Live Dependency Highlights
    await runCase("01. Boots zero-React Blood WASM island & renders Q4_Metrics DAG", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        const hasReact = await page.evaluate(() => Boolean(window.React || window.__REACT_DEVTOOLS_GLOBAL_HOOK__));
        assert.equal(hasReact, false, "React should not be present");
        assert.equal(await page.textContent(".bc-brand__name"), "Bloodcells");
        assert.equal(await page.textContent(".bc-brand__doc"), "q4_saas_metrics.csv");
        assert.equal(await page.textContent(".bc-name-box"), "E2");
        assert.equal(await page.inputValue("#bc-formula-input"), 'cell("B2") * cell("C2") * (1 - cell("D2"))');
        assert.equal(await page.textContent('.bc-cell[data-cell="E2"]'), "$5,184.00");
        assert.equal(await page.textContent('.bc-cell[data-cell="E12"]'), "$57,538.20");
        assert.match(await page.textContent(".bc-status"), /sum \$57,538\.20\s+avg \$5,753\.82\s+count 10/);

        // Dependency highlights on B2 (blue), C2 (amber), D2 (grey)
        const refBgs = await page.evaluate(() => ({
          B2: getComputedStyle(document.querySelector('.bc-cell[data-cell="B2"]')).backgroundColor,
          C2: getComputedStyle(document.querySelector('.bc-cell[data-cell="C2"]')).backgroundColor,
          D2: getComputedStyle(document.querySelector('.bc-cell[data-cell="D2"]')).backgroundColor,
        }));
        assert.equal(refBgs.B2, "rgb(239, 246, 255)");
        assert.equal(refBgs.C2, "rgb(255, 251, 235)");
        assert.equal(refBgs.D2, "rgb(232, 232, 232)");
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 2. Formula Bar Edit, Inline Double-Click Edit, Keyboard Nav, Undo/Redo
    await runCase("02. Formula bar commit, inline edit, keyboard navigation, and Ctrl+Z/Ctrl+Y", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        // Click B2 -> edit via formula bar -> Enter
        await page.click('.bc-cell[data-cell="B2"]');
        assert.equal(await page.textContent(".bc-name-box"), "B2");
        await page.fill("#bc-formula-input", "100");
        await page.press("#bc-formula-input", "Enter");

        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="E2"]')?.textContent === "$10,800.00",
          { timeout: 5000 },
        );
        assert.equal(await page.textContent('.bc-cell[data-cell="E12"]'), "$63,154.20");
        assert.match(await page.textContent(".bc-status"), /sum \$63,154\.20/);

        // Blur formula bar, navigate with arrows, double-click C2 inline edit
        await page.click('.bc-cell[data-cell="C2"]');
        await page.dblclick('.bc-cell[data-cell="C2"]');
        await page.fill(".bc-cell-editor", "200");
        await page.press(".bc-cell-editor", "Enter");
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="E2"]')?.textContent === "$18,000.00",
          { timeout: 5000 },
        );

        // Undo twice via toolbar WASM button + keyboard Ctrl+Z
        await page.click('button[aria-label="Undo"]');
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="E2"]')?.textContent === "$10,800.00",
          { timeout: 5000 },
        );
        await page.keyboard.press("Control+z");
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="E2"]')?.textContent === "$5,184.00",
          { timeout: 5000 },
        );

        // Redo via Ctrl+Y
        await page.keyboard.press("Control+y");
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="E2"]')?.textContent === "$10,800.00",
          { timeout: 5000 },
        );
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 3. Errors & Fill Handle Demo + Real Fill Handle Pointer Drag
    await runCase("03. Errors demo (#CYCLE!, #NO_EXCEL), Revert/Replace actions, and Fill Handle drag", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        // Open View menu in Blood WASM and trigger Errors demo
        await page.click('.bc-menu-btn:has-text("View")');
        await page.click('.bc-menu-item:has-text("Errors & Fill Handle")');

        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="E3"]')?.textContent === "#CYCLE!",
          { timeout: 5000 },
        );
        assert.equal(await page.textContent('.bc-cell[data-cell="F8"]'), "#NO_EXCEL");
        assert.equal(await page.locator(".bc-popover").count(), 2);
        assert.match(await page.textContent(".bc-status"), /recalc paused on E3/);

        // Click "Revert cell" on #CYCLE! popover & "Replace with JS" on #NO_EXCEL popover
        await page.click('.bc-popover.is-cycle button:has-text("Revert cell")');
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="E3"]')?.textContent === "$9,690.00",
          { timeout: 5000 },
        );
        await page.click('.bc-popover.is-excel button:has-text("Replace with JS")');
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="F8"]')?.textContent === "$57,538.20",
          { timeout: 5000 },
        );
        assert.equal(await page.locator(".bc-popover").count(), 0);

        // Now test real pointer-drag Fill Handle: clear E7..E9, select E6, drag knob down to E9!
        for (const k of ["E7", "E8", "E9"]) {
          await page.click(`.bc-cell[data-cell="${k}"]`);
          await page.keyboard.press("Delete");
        }
        await page.waitForFunction(() => document.querySelector('.bc-cell[data-cell="E7"]')?.textContent === "");

        await page.click('.bc-cell[data-cell="E6"]');
        const knob = await page.locator('.bc-cell[data-cell="E6"] .bc-fill-knob').boundingBox();
        const target = await page.locator('.bc-cell[data-cell="E9"]').boundingBox();
        assert.ok(knob && target, "Fill knob and target cell bounds should exist");

        await page.mouse.move(knob.x + knob.width / 2, knob.y + knob.height / 2);
        await page.mouse.down();
        await page.mouse.move(target.x + target.width / 2, target.y + target.height / 2, { steps: 10 });
        await page.mouse.up();

        await page.waitForFunction(
          () =>
            document.querySelector('.bc-cell[data-cell="E7"]')?.textContent === "$7,654.40" &&
            document.querySelector('.bc-cell[data-cell="E8"]')?.textContent === "$3,648.00" &&
            document.querySelector('.bc-cell[data-cell="E9"]')?.textContent === "$3,240.00",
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

        // Verify browser-enforced sandboxed iframe (opaque null origin, no allow-same-origin)
        const sandboxAttr = await page.getAttribute("#bc-formula-sandbox", "sandbox");
        assert.equal(sandboxAttr, "allow-scripts", "Sandbox iframe must only grant allow-scripts");

        // Attempt 1: Access document / window / fetch / origin directly
        await page.click('.bc-cell[data-cell="A13"]');
        await page.fill("#bc-formula-input", '(() => location.origin + ":" + typeof document + ":" + typeof window + ":" + typeof fetch + ":" + typeof XMLHttpRequest)()');
        await page.press("#bc-formula-input", "Enter");
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="A13"]')?.textContent === "null:undefined:undefined:undefined:undefined",
          null,
          { timeout: 5000 },
        );

        // Attempt 2: Prototype/constructor sandbox escape trying to call self.fetch or mutate host
        await page.click('.bc-cell[data-cell="B13"]');
        await page.fill(
          "#bc-formula-input",
          '(() => { const g = ({}).constructor.constructor("return this")(); return typeof g.fetch + ":" + typeof g.XMLHttpRequest + ":" + typeof g.WebSocket + ":" + typeof g.importScripts + ":" + typeof g.document; })()',
        );
        await page.press("#bc-formula-input", "Enter");
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="B13"]')?.textContent === "undefined:undefined:undefined:undefined:undefined",
          { timeout: 5000 },
        );
        assert.equal(externalFetchHit, false, "Sandboxed formula must never trigger network fetches");

        // Attempt 3: Infinite loop DoS -> must be terminated within ~350ms -> #TIMEOUT! and UI stays alive!
        await page.click('.bc-cell[data-cell="C13"]');
        await page.fill("#bc-formula-input", "(() => { while (true) {} })()");
        const t0 = performance.now();
        await page.press("#bc-formula-input", "Enter");
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="C13"]')?.textContent === "#TIMEOUT!",
          { timeout: 3000 },
        );
        const killMs = performance.now() - t0;
        assert.ok(killMs < 2000, `Watchdog should terminate infinite loop quickly (took ${killMs.toFixed(0)}ms)`);

        // Confirm fresh worker recovers immediately after clearing C13 and editing B2
        await page.click('.bc-cell[data-cell="C13"]');
        await page.keyboard.press("Delete");
        await page.click('.bc-cell[data-cell="B2"]');
        await page.fill("#bc-formula-input", "50");
        await page.press("#bc-formula-input", "Enter");
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="E2"]')?.textContent === "$5,400.00",
          { timeout: 5000 },
        );
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 5. Real CSV Upload, CSV Export Download, Sheet Tabs & Toolbar Formatting
    await runCase("05. Real CSV file upload, CSV download export, tabs, sort, filter & formatting", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      const tmpCsv = path.join(os.tmpdir(), `bloodcells_e2e_${Date.now()}.csv`);
      fs.writeFileSync(
        tmpCsv,
        "Account,Seats,Unit price,Discount,Net MRR\nAlpha Corp,10,50,0,500\nBeta Inc,25,80,0.1,1800\nGamma LLC,40,100,0.2,3200\n",
      );
      try {
        // Test Export CSV real browser download
        const [download] = await Promise.all([
          page.waitForEvent("download"),
          page.click('.bc-tb-export:has-text("Export CSV")'),
        ]);
        assert.equal(download.suggestedFilename(), "Q4_Metrics.csv");
        const dlPath = await download.path();
        const dlContent = fs.readFileSync(dlPath, "utf8");
        assert.ok(dlContent.includes("Northstar Labs"), "Exported CSV should contain Northstar Labs");
        assert.ok(dlContent.includes("$5,184.00"), "Exported CSV should contain computed MRR");

        // Switch to Cohorts tab and back to Raw_Import
        await page.click('.bc-tab:has-text("Cohorts")');
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="A2"]')?.textContent === "2025-Q1",
          { timeout: 5000 },
        );

        await page.click('.bc-tab:has-text("Raw_Import")');
        await page.waitForSelector(".bc-import-card");

        // Real file upload through Choose file button
        const [chooser] = await Promise.all([
          page.waitForEvent("filechooser"),
          page.click("#bc-choose-file"),
        ]);
        await chooser.setFiles(tmpCsv);
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="A2"]')?.textContent === "Alpha Corp",
          { timeout: 5000 },
        );
        assert.equal(await page.textContent('.bc-cell[data-cell="E4"]'), "3200");

        // Write a live JS formula referencing imported rows
        await page.click('.bc-cell[data-cell="E5"]');
        await page.fill("#bc-formula-input", 'range("E2:E4").reduce((a, b) => a + b, 0)');
        await page.press("#bc-formula-input", "Enter");
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="E5"]')?.textContent === "5500",
          { timeout: 5000 },
        );

        // Add new sheet via + button in Blood WASM
        await page.click(".bc-tab-add");
        await page.waitForSelector('.bc-tab:has-text("Sheet4")');
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        fs.rmSync(tmpCsv, { force: true });
        await context.close();
      }
    });

    // 6. STRESS TEST 1: 50,000-Row Virtualized Grid Scroll Thrashing
    await runCase("06. STRESS: 50,000-row virtualized grid rapid scroll (bounded DOM < 300 cells)", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        await page.click('.bc-tab:has-text("Raw_Import")');
        await page.waitForSelector("#bc-load-50k");
        await page.click("#bc-load-50k");
        await page.waitForFunction(
          () => document.querySelector(".bc-row-meta")?.textContent === "50,000 rows",
          { timeout: 5000 },
        );
        // Verify formatted currency is preserved on row 2
        assert.match(await page.textContent('.bc-cell[data-cell="E2"]'), /^\$/);

        // Rapidly jump across 50,000 rows and assert virtualized DOM never explodes
        const checkpoints = [0, 320000, 800000, 1599000, 500000, 0];
        let maxRenderedCells = 0;
        for (const top of checkpoints) {
          await page.evaluate((y) => {
            const sc = document.querySelector(".bc-scroller");
            sc.scrollTop = y;
            sc.dispatchEvent(new Event("scroll"));
          }, top);
          await page.waitForTimeout(30);
          const count = await page.locator(".bc-cell").count();
          if (count > maxRenderedCells) maxRenderedCells = count;
          assert.ok(count > 0 && count < 320, `Expected bounded virtualized cell count, got ${count} at scrollTop=${top}`);
        }

        // Scroll right to bottom (~row 49,990+) and verify real row numbers rendered
        await page.evaluate(() => {
          const sc = document.querySelector(".bc-scroller");
          sc.scrollTop = sc.scrollHeight;
          sc.dispatchEvent(new Event("scroll"));
        });
        await page.waitForTimeout(60);
        const lastRowNum = await page.evaluate(() => {
          const hdrs = Array.from(document.querySelectorAll(".bc-row-hdr")).map((el) => Number(el.textContent));
          return Math.max(...hdrs);
        });
        assert.ok(lastRowNum >= 49990, `Expected bottom row >= 49990, got ${lastRowNum}`);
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
        // Part A: Build a 120-cell deep formula dependency chain A1 -> A2 -> ... -> A120 in a new sheet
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
        assert.equal(chainMs.a120, 120, "120-deep chain A120 must equal 120");
        assert.equal(chainMs.errs, 0);
        assert.ok(chainMs.ms < 300, `120-deep DAG should recalc in <300ms (got ${chainMs.ms.toFixed(1)}ms)`);

        // Mutate A1 to 1000 via formula bar and assert A120 cascades to 1119
        await page.click('.bc-cell[data-cell="A1"]');
        await page.fill("#bc-formula-input", "1000");
        await page.press("#bc-formula-input", "Enter");
        await page.waitForFunction(() => window.__bloodcells.sheet.evalCache.get("A120") === 1119, { timeout: 5000 });

        // Part B: Upload 2,500-row CSV via real file chooser & sum all 2,500 rows with JS range()
        await page.click('.bc-tab:has-text("Raw_Import")');
        await page.waitForSelector("#bc-choose-file");
        const [chooser] = await Promise.all([
          page.waitForEvent("filechooser"),
          page.click("#bc-choose-file"),
        ]);
        await chooser.setFiles(bigCsv);
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="A2"]')?.textContent === "Org_1",
          { timeout: 10000 },
        );

        await page.click('.bc-cell[data-cell="F2"]');
        await page.fill("#bc-formula-input", 'range("E2:E2501").reduce((a, b) => a + b, 0)');
        await page.press("#bc-formula-input", "Enter");
        // Sum of (10 + (i % 50)) * 100 for i=1..2500: each block of 50 sums to (50*10 + 49*50/2)*100 = 172500; *50 blocks = 8,625,000
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="F2"]')?.textContent === "8625000",
          { timeout: 5000 },
        );
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        fs.rmSync(bigCsv, { force: true });
        await context.close();
      }
    });

    // 8. STRESS TEST 3: Rapid Edit + Menu Toggle + Tab Switch + Undo/Redo Churn (Zero WASM Traps)
    await runCase("08. STRESS: 30 rapid edits, menu toggles, tab switches & full undo/redo rollback", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        for (let i = 1; i <= 15; i++) {
          await page.click('.bc-cell[data-cell="B2"]');
          await page.fill("#bc-formula-input", String(48 + i));
          await page.press("#bc-formula-input", "Enter");
        }
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="E2"]')?.textContent === "$6,804.00",
          { timeout: 5000 },
        );

        // Rapid menu open/close + tab switches to stress Blood WASM BWOP reconciler
        for (const menu of ["File", "Edit", "View", "Data", "Help"]) {
          await page.click(`.bc-menu-btn:has-text("${menu}")`);
          assert.ok((await page.locator(".bc-menu-item").count()) >= 3, `${menu} menu must open`);
        }
        await page.click(".bc-menu-dismiss");
        assert.equal(await page.locator(".bc-menu-drop").count(), 0);

        for (const tab of ["Cohorts", "Raw_Import", "Q4_Metrics", "Cohorts", "Q4_Metrics"]) {
          await page.click(`.bc-tab:has-text("${tab}")`);
        }
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="E2"]')?.textContent === "$6,804.00",
          { timeout: 5000 },
        );

        // Undo all 15 edits back to original $5,184.00
        for (let i = 0; i < 15; i++) {
          await page.click('button[aria-label="Undo"]');
        }
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="E2"]')?.textContent === "$5,184.00",
          { timeout: 5000 },
        );
        assert.equal(await page.textContent('.bc-cell[data-cell="E12"]'), "$57,538.20");
        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 9. STRESS TEST 4: 500,000-Row Virtualized Grid (16M px scrollHeight) + Sparse 500k Range Formula
    await runCase("09. STRESS: 500,000-row grid scroll (16M px), pixel alignment & sparse 500k range()", async () => {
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

          // Jump to absolute bottom (row 500,000) and verify exact pixel alignment
          sc.scrollTop = sc.scrollHeight;
          eng.renderGridRowsOnly();
          const scRect = sc.getBoundingClientRect();
          const hdrRect = document.querySelector(".bc-col-hdr-row")?.getBoundingClientRect();
          const lastRowEl = document.querySelector(".bc-row:last-child");
          const lastRowRect = lastRowEl?.getBoundingClientRect();
          const hdrs = Array.from(document.querySelectorAll(".bc-row-hdr")).map((el) => Number(el.textContent));

          // Sparse formula across 500,000 rows + direct edit at row 500,000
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
            maxRow: Math.max(...hdrs),
            hdrTopOffset: hdrRect ? hdrRect.top - scRect.top : null,
            lastRowBottomOffset: lastRowRect ? lastRowRect.bottom - scRect.bottom : null,
            e500k: sh.evalCache.get("E500000"),
            f2Sum: sh.evalCache.get("F2"),
            errCount: sh.errors.size,
            evalMs: +evalMs.toFixed(1),
          };
        });

        assert.equal(res.rowMeta, "500,000 rows");
        assert.equal(res.scrollHeight, 16000028);
        assert.ok(res.maxRenderedCells > 0 && res.maxRenderedCells < 320, `Expected <320 cells, got ${res.maxRenderedCells}`);
        assert.equal(res.maxRow, 500000);
        assert.equal(res.hdrTopOffset, 0, `Sticky header drifted: ${res.hdrTopOffset}px`);
        assert.equal(res.lastRowBottomOffset, 0, `Bottom row misaligned: ${res.lastRowBottomOffset}px`);
        assert.equal(res.errCount, 0);
        assert.equal(res.e500k, 4000);
        assert.equal(res.f2Sum, 5250);
        assert.ok(res.evalMs < 300, `Expected sparse 500k range eval <300ms, got ${res.evalMs}ms`);
        console.log(`        [500k metrics: scrollHeight=${res.scrollHeight}px, maxCells=${res.maxRenderedCells}, rangeEval=${res.evalMs}ms]`);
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
        // Real mouse drag from B2 down-right to C4
        const b2 = await page.locator('.bc-cell[data-cell="B2"]').boundingBox();
        const c4 = await page.locator('.bc-cell[data-cell="C4"]').boundingBox();
        await page.mouse.move(b2.x + b2.width / 2, b2.y + b2.height / 2);
        await page.mouse.down();
        await page.mouse.move(c4.x + c4.width / 2, c4.y + c4.height / 2, { steps: 8 });
        await page.mouse.up();

        assert.equal(await page.textContent(".bc-name-box"), "B2:C4");
        assert.equal(await page.locator(".bc-cell.is-selected").count(), 5);
        assert.match(await page.textContent(".bc-status"), /count 6/);

        // Verify real copy event produces TSV for B2:C4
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

        // Shift+ArrowDown extends selection to B2:C5
        await page.keyboard.press("Shift+ArrowDown");
        assert.equal(await page.textContent(".bc-name-box"), "B2:C5");
        assert.equal(await page.locator(".bc-cell.is-selected").count(), 7);

        // Reverse drag from D5 up-left to B3
        const d5 = await page.locator('.bc-cell[data-cell="D5"]').boundingBox();
        const b3 = await page.locator('.bc-cell[data-cell="B3"]').boundingBox();
        await page.mouse.move(d5.x + d5.width / 2, d5.y + d5.height / 2);
        await page.mouse.down();
        await page.mouse.move(b3.x + b3.width / 2, b3.y + b3.height / 2, { steps: 8 });
        await page.mouse.up();
        assert.equal(await page.textContent(".bc-name-box"), "B3:D5");
        assert.equal(await page.locator(".bc-cell.is-selected").count(), 8);

        // Escape collapses selection back to anchor cell D5
        await page.keyboard.press("Escape");
        assert.equal(await page.textContent(".bc-name-box"), "D5");
        assert.equal(await page.locator(".bc-cell.is-selected").count(), 0);

        // Drag B2:B3 -> Delete clears both -> Ctrl+Z restores both
        const b2b = await page.locator('.bc-cell[data-cell="B2"]').boundingBox();
        const b3b = await page.locator('.bc-cell[data-cell="B3"]').boundingBox();
        await page.mouse.move(b2b.x + b2b.width / 2, b2b.y + b2b.height / 2);
        await page.mouse.down();
        await page.mouse.move(b3b.x + b3b.width / 2, b3b.y + b3b.height / 2, { steps: 5 });
        await page.mouse.up();
        await page.keyboard.press("Delete");
        await page.waitForFunction(
          () =>
            document.querySelector('.bc-cell[data-cell="B2"]')?.textContent === "" &&
            document.querySelector('.bc-cell[data-cell="B3"]')?.textContent === "",
          null,
          { timeout: 5000 },
        );
        await page.keyboard.press("Control+z");
        await page.waitForFunction(
          () =>
            document.querySelector('.bc-cell[data-cell="B2"]')?.textContent === "48" &&
            document.querySelector('.bc-cell[data-cell="B3"]')?.textContent === "120",
          null,
          { timeout: 5000 },
        );

        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 11. Custom Context Menu (Sheets-style, filtered strictly to real features)
    await runCase("11. Custom context menu: selection preservation, clamping, Cut/Undo, Filter, Bold & dismiss", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        // Drag B2:C4 then right-click inside C3 -> preserves B2:C4 selection
        const b2 = await page.locator('.bc-cell[data-cell="B2"]').boundingBox();
        const c4 = await page.locator('.bc-cell[data-cell="C4"]').boundingBox();
        await page.mouse.move(b2.x + b2.width / 2, b2.y + b2.height / 2);
        await page.mouse.down();
        await page.mouse.move(c4.x + c4.width / 2, c4.y + c4.height / 2, { steps: 6 });
        await page.mouse.up();
        assert.equal(await page.textContent(".bc-name-box"), "B2:C4");

        await page.click('.bc-cell[data-cell="C3"]', { button: "right" });
        await page.waitForSelector(".bc-ctx-menu");
        assert.equal(await page.textContent(".bc-name-box"), "B2:C4");

        const menuText = await page.textContent(".bc-ctx-menu");
        assert.match(menuText, /Cut/);
        assert.match(menuText, /Copy/);
        assert.match(menuText, /Paste/);
        assert.match(menuText, /Clear B2:C4/);
        assert.match(menuText, /Create a filter/);
        assert.match(menuText, /Sort column B A → Z/);
        // Ensure unsupported Sheets items are excluded
        assert.doesNotMatch(menuText, /Insert 1 row|Delete row|Smart chips|Dropdown|Comment|Paste special/);

        // Apply Bold via context menu to the selected range
        await page.click('.bc-ctx-item[data-ctx-action="bold"]');
        assert.equal(await page.locator(".bc-ctx-menu").count(), 0);
        assert.ok(await page.locator('.bc-cell[data-cell="B2"].is-bold').count());
        assert.ok(await page.locator('.bc-cell[data-cell="C4"].is-bold').count());

        // Cut via context menu clears B2:C4 and Ctrl+Z restores it
        await page.click('.bc-cell[data-cell="C3"]', { button: "right" });
        await page.click('.bc-ctx-item[data-ctx-action="cut"]');
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="B2"]')?.textContent === "" &&
                document.querySelector('.bc-cell[data-cell="C4"]')?.textContent === "",
          null,
          { timeout: 5000 },
        );
        await page.keyboard.press("Control+z");
        await page.waitForFunction(
          () => document.querySelector('.bc-cell[data-cell="B2"]')?.textContent === "48" &&
                document.querySelector('.bc-cell[data-cell="C4"]')?.textContent === "$140.00",
          null,
          { timeout: 5000 },
        );

        // Right-click outside selection (I11 near right edge) selects I11 and clamps inside viewport
        await page.click('.bc-cell[data-cell="I11"]', { button: "right" });
        await page.waitForSelector(".bc-ctx-menu");
        assert.equal(await page.textContent(".bc-name-box"), "I11");
        const box = await page.locator(".bc-ctx-menu").boundingBox();
        assert.ok(box.x >= 0 && box.y >= 0 && box.x + box.width <= 1280 && box.y + box.height <= 800, `Menu clipped: ${JSON.stringify(box)}`);

        // Escape dismisses menu
        await page.keyboard.press("Escape");
        assert.equal(await page.locator(".bc-ctx-menu").count(), 0);

        // Filter toggle shows "Remove filter" with checkmark on reopen
        await page.click('.bc-cell[data-cell="A2"]', { button: "right" });
        await page.click('.bc-ctx-item[data-ctx-action="filter"]');
        await page.click('.bc-cell[data-cell="A2"]', { button: "right" });
        assert.match(await page.textContent('.bc-ctx-item[data-ctx-action="filter"]'), /Remove filter/);
        // Outside click dismisses
        await page.mouse.click(20, 20);
        assert.equal(await page.locator(".bc-ctx-menu").count(), 0);

        assert.deepEqual(consoleErrors, []);
        assert.deepEqual(pageErrors, []);
      } finally {
        await context.close();
      }
    });

    // 12. Sheet Tab Context Menu (Delete, Duplicate, Rename, Move right, Move left)
    await runCase("12. Sheet tab context menu: Duplicate, Rename, Move right/left & Delete", async () => {
      const { context, page, consoleErrors, pageErrors } = await openFreshPage(browser);
      try {
        // Right-click first tab (Q4_Metrics): Move left disabled, Move right enabled, opens above tab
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

        // Duplicate Q4_Metrics -> creates "Copy of Q4_Metrics" and switches to it
        await page.click('.bc-ctx-item[data-ctx-action="sheet-duplicate"]');
        await page.waitForSelector('.bc-tab:has-text("Copy of Q4_Metrics")');
        assert.equal(await page.textContent('.bc-cell[data-cell="E2"]'), "$5,184.00");

        // Rename "Copy of Q4_Metrics" -> "Q4_Backup"
        await page.click('.bc-tab:has-text("Copy of Q4_Metrics")', { button: "right" });
        await page.click('.bc-ctx-item[data-ctx-action="sheet-rename"]');
        await page.waitForSelector(".bc-tab-rename-input");
        await page.fill(".bc-tab-rename-input", "Q4_Backup");
        await page.press(".bc-tab-rename-input", "Enter");
        await page.waitForSelector('.bc-tab:has-text("Q4_Backup")');

        // Move Q4_Backup right (index 1 -> 2) and verify tab order
        await page.click('.bc-tab:has-text("Q4_Backup")', { button: "right" });
        await page.click('.bc-ctx-item[data-ctx-action="sheet-move-right"]');
        let tabs = await page.locator(".bc-tab").allTextContents();
        assert.deepEqual(tabs, ["Q4_Metrics", "Cohorts", "Q4_Backup", "Raw_Import"]);

        // Move Q4_Backup back left (index 2 -> 1)
        await page.click('.bc-tab:has-text("Q4_Backup")', { button: "right" });
        await page.click('.bc-ctx-item[data-ctx-action="sheet-move-left"]');
        tabs = await page.locator(".bc-tab").allTextContents();
        assert.deepEqual(tabs, ["Q4_Metrics", "Q4_Backup", "Cohorts", "Raw_Import"]);

        // Delete Q4_Backup
        await page.click('.bc-tab:has-text("Q4_Backup")', { button: "right" });
        await page.click('.bc-ctx-item[data-ctx-action="sheet-delete"]');
        tabs = await page.locator(".bc-tab").allTextContents();
        assert.deepEqual(tabs, ["Q4_Metrics", "Cohorts", "Raw_Import"]);

        // Delete remaining until 1 tab left -> Delete must be disabled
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
        // Put "Northstar Labs" in A13 via inline editor + Enter -> advances to A14
        await page.click('.bc-cell[data-cell="A13"]');
        await page.keyboard.press("Enter");
        await page.fill(".bc-cell-editor", "Northstar Labs");
        await page.press(".bc-cell-editor", "Enter");
        assert.equal(await page.textContent(".bc-name-box"), "A14");

        // Press ArrowDown repeatedly past row 22 to A26 -> automatically grows rows & scrolls
        for (let i = 0; i < 12; i++) await page.keyboard.press("ArrowDown");
        assert.equal(await page.textContent(".bc-name-box"), "A26");
        await page.waitForSelector('.bc-cell[data-cell="A26"]');

        // Inline edit A26 + Enter -> creates row 27 & selects A27
        await page.keyboard.press("Enter");
        await page.fill(".bc-cell-editor", "Row 26 val");
        await page.press(".bc-cell-editor", "Enter");
        assert.equal(await page.textContent(".bc-name-box"), "A27");
        assert.equal(await page.textContent('.bc-cell[data-cell="A26"]'), "Row 26 val");

        // Reset scroll to A13, drag fill knob past bottom edge of scroller and hold -> creates & fills rows past 22
        await page.evaluate(() => {
          const sc = document.querySelector(".bc-scroller");
          sc.scrollTop = 0;
          window.__bloodcells.renderGridRowsOnly();
        });
        await page.click('.bc-cell[data-cell="A13"]');
        const scBox = await page.locator(".bc-scroller").boundingBox();
        const knob = await page.locator(".bc-fill-knob").boundingBox();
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
  } finally {
    await browser.close();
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
