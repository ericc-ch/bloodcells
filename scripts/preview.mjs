// Takes the picture that links to the site show: the About sheet in the app itself. Run `bun run build` first.
import { spawn } from "node:child_process";
import path from "node:path";
import { chromium } from "playwright-core";

const PORT = 3218;
const root = path.resolve(import.meta.dirname, "..");
const server = spawn("node", [path.join(root, "server.ts")], {
  env: { ...process.env, NODE_ENV: "production", PORT: String(PORT) },
  stdio: ["ignore", "pipe", "inherit"],
});
await new Promise((resolve) => server.stdout.once("data", resolve)); // it prints one line when it is ready

const browser = await chromium.launch({
  channel: "chromium",
  env: { ...process.env, WAYLAND_DISPLAY: undefined },
});
try {
  // A small window at a large scale, and without the toolbar and the line of totals, so that all five lines fit
  // and can be read in a small card.
  const page = await browser.newPage({ viewport: { width: 640, height: 336 }, deviceScaleFactor: 1.875 });
  await page.goto(`http://127.0.0.1:${PORT}/`);
  await page.waitForSelector('#app[data-bw-hydrated="1"]');
  await page.addStyleTag({ content: ".bc-toolbar, .bc-status { display: none !important }" });
  await page.click(".bc-brand__name");
  await page.waitForFunction(() => window.__bloodcells.getCellDisplayText("B5") === "yes");
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(500); // the last redraw
  await page.screenshot({ path: path.join(root, "public/preview.png") });
} finally {
  await browser.close();
  server.kill();
}
