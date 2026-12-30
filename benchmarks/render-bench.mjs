// Real headless Chromium renderer benchmark harness.
// Compares all 3 Bloodcells grid renderers on a 50,000-row virtualized sheet:
//   1. Direct Canvas2D ("canvas" — default)
//   2. Blood BWC2 Canvas2D ("blood-bwc2" — web.Canvas2d binary command buffer)
//   3. Blood Keyed DOM ("dom" — blood-web v4 keyed DOM rows)
//
// Usage: node benchmarks/render-bench.mjs

import fs from "node:fs";
import path from "node:path";
import { chromium } from "playwright-core";

const BASE_URL = process.env.BLOODCELLS_URL || "http://127.0.0.1:3000";
const OUT_JSON = path.resolve("benchmarks/render-results.json");

function stats(arr) {
  if (!arr.length) return { avg: 0, p95: 0, max: 0, total: 0 };
  const s = arr.slice().sort((a, b) => a - b);
  const total = s.reduce((a, b) => a + b, 0);
  const avg = total / s.length;
  const p95 = s[Math.min(s.length - 1, Math.floor(s.length * 0.95))];
  return {
    avg: Number(avg.toFixed(2)),
    p95: Number(p95.toFixed(2)),
    max: Number(s[s.length - 1].toFixed(2)),
    total: Number(total.toFixed(1)),
  };
}

async function benchMode(page, mode) {
  await page.evaluate((m) => {
    window.__bloodcells.lastBwc2Bytes = 0;
    window.__bloodcells.setRendererMode(m);
  }, mode);
  await page.waitForFunction(
    (m) => {
      if (m === "dom") return !!document.getElementById("bc-grid-layer") && !document.getElementById("bc-grid-canvas");
      const cv = document.getElementById("bc-grid-canvas");
      return !!cv && cv.dataset.renderer === m;
    },
    mode,
    { timeout: 10000 },
  );
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));

  const domCounts = await page.evaluate(() => ({
    totalDomNodes: document.querySelectorAll("*").length,
    gridRowNodes: document.querySelectorAll(".bc-row").length,
    gridCellNodes: document.querySelectorAll(".bc-cell").length,
    bwc2Bytes: window.__bloodcells.lastBwc2Bytes || 0,
  }));

  // 1) Pure synchronous scroll frame cost (60 rapid scroll jumps, zero rAF throttling)
  const scrollSyncTimes = await page.evaluate(() => {
    const sc = document.getElementById("bc-scroller");
    const eng = window.__bloodcells;
    const times = [];
    for (let i = 0; i < 60; i++) {
      const target = (i * 22400) % (50000 * 32 - 600);
      const t0 = performance.now();
      sc.scrollTop = target;
      eng.lastScrollTop = target;
      eng.renderGridRowsOnly();
      times.push(performance.now() - t0);
    }
    sc.scrollTop = 0;
    eng.lastScrollTop = 0;
    eng.renderGridRowsOnly();
    return times;
  });

  // 2) End-to-end rAF-paced scroll bursts (60 jumps)
  const scrollTimes = await page.evaluate(async () => {
    const sc = document.getElementById("bc-scroller");
    const times = [];
    for (let i = 0; i < 60; i++) {
      const target = (i * 22400) % (50000 * 32 - 600);
      const t0 = performance.now();
      sc.scrollTop = target;
      sc.dispatchEvent(new Event("scroll"));
      await new Promise((r) => requestAnimationFrame(r));
      times.push(performance.now() - t0);
    }
    sc.scrollTop = 0;
    sc.dispatchEvent(new Event("scroll"));
    await new Promise((r) => requestAnimationFrame(r));
    return times;
  });

  // 3) 30 live cell updates (pure sync render cost)
  const updateSyncTimes = await page.evaluate(() => {
    const eng = window.__bloodcells;
    const sh = eng.sheet;
    const times = [];
    for (let i = 0; i < 30; i++) {
      const t0 = performance.now();
      sh.cells.set(`B${2 + (i % 10)}`, String(100 + i));
      eng.render();
      times.push(performance.now() - t0);
    }
    return times;
  });

  return {
    mode,
    ...domCounts,
    scrollSync: stats(scrollSyncTimes),
    scrollRaf: stats(scrollTimes),
    updateSync: stats(updateSyncTimes),
  };
}

async function main() {
  const CHROME_PATH =
    process.env.CHROME_PATH ||
    "/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell";
  const browser = await chromium.launch({
    executablePath: fs.existsSync(CHROME_PATH) ? CHROME_PATH : undefined,
    headless: true,
    args: ["--no-sandbox", "--disable-setuid-sandbox"],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));

  await page.goto(BASE_URL, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => !!window.__bloodcells?.mounted && !!document.getElementById("bc-scroller"), null, { timeout: 15000 });
  // Load 50,000-row virtualized sheet
  await page.evaluate(() => window.__bloodcells.load50kSample());
  await page.waitForFunction(() => window.__bloodcells.sheet.virtualRows === 50000);

  const results = [];
  for (const mode of ["canvas", "blood-bwc2", "dom"]) {
    results.push(await benchMode(page, mode));
  }

  await browser.close();

  console.log("\n=== Bloodcells Real-Chromium Renderer Benchmark (50,000 rows) ===");
  console.log("| Renderer | DOM Nodes | Grid Row/Cell Nodes | Scroll Sync avg / p95 (ms) | Scroll rAF avg / p95 (ms) | Update Sync avg / p95 (ms) | BWC2 Frame |");
  console.log("|---|---:|---:|---:|---:|---:|---:|");
  for (const r of results) {
    console.log(
      `| ${r.mode} | ${r.totalDomNodes} | ${r.gridRowNodes} / ${r.gridCellNodes} | ${r.scrollSync.avg} / ${r.scrollSync.p95} | ${r.scrollRaf.avg} / ${r.scrollRaf.p95} | ${r.updateSync.avg} / ${r.updateSync.p95} | ${r.bwc2Bytes ? `${(r.bwc2Bytes / 1024).toFixed(1)} KB` : "—"} |`,
    );
  }
  if (errors.length) console.log("\nPage errors:", errors);

  fs.writeFileSync(OUT_JSON, JSON.stringify({ timestamp: new Date().toISOString(), errors, results }, null, 2));
  console.log(`\nSaved ${OUT_JSON}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
