# Pushing Blood's limits with bloodcells

Measured Dec 30, 2026. Blood 0.0.26 (what blood-web pins), blood-web dev at 7455e0e, bloodcells at 039868f.
"PC" = Helium (Chrome 159) on gl503ge in a background tab, no game running. "Cloud" = Node 22 on a 4-core 2.3 GHz Xeon.

## Bad news first
- Bloodcells doesn't test Blood today. Blood draws the menus and bars; JavaScript holds the sheet, the formulas and the grid.
- Its own ceiling is low. PC: 5,000 formulas 225 ms per edit, 10,000 478 ms, 15,000 `#TIMEOUT!`. At 10,000 the worker spends 55 ms on the formulas. The rest is mostly the trip through the iframe and worker (inferred: one structured clone of the sheet takes only 10 ms, so it isn't the copy alone). A background tab may make that trip slower.
- Moving the sheet into Blood is not a speed win over good JavaScript. The same algorithm on typed arrays is level or slightly ahead on recalculation.

## 1. Everything in one Blood island (sheet-island/), PC
Sheet, formula parser, dependency order, recalculation and a 40 x 8 keyed grid, all Blood, through `web.host.dispatch_bare`. Columns: name, 3 numbers, B*C*(1-D), running total (one chain through every row), total/row, plus one SUM.
Times are event to finished layout, not paint.

| Rows | Formulas | Build | Recalculate all | Scroll 3 rows | Edit first row (worst case) | Edit last row | Wasm memory |
|---|---|---|---|---|---|---|---|
| 50,000 | 150,001 | 64 ms | 6.7 ms | 0.5 ms | 3.2 ms | 0.2 ms | 30 MB |
| 1,000,000 | 3,000,001 | 869 ms | 126 ms | 0.5 ms | 49 ms | 2.4 ms | 521 MB |
| 5,000,000 | 15,000,001 | 4.4 s | 624 ms | 0.4 ms | 240 ms | 12 ms | 2,769 MB |

It understands + - * / ( ) numbers, A1 references and SUM(range). It does not run JavaScript formulas, and has no undo, sort, editing UI or real scrollbar.

## 2. Blood wasm against the same thing in JavaScript (engine-vs-js/), Cloud
| Rows | Recalc Blood | Recalc JS | Load CSV Blood | Load CSV JS |
|---|---|---|---|---|
| 50,000 | 5.9 ms | 4.9 ms | 22 ms | 41 ms |
| 500,000 | 85 ms | 74 ms | 243 ms | 348 ms |
| 1,000,000 | 182 ms | 156 ms | 700 ms | 768 ms |
| 4,000,000 | 674 ms | 606 ms | 2.8 s | 3.3 s |

The 1M and 4M rows ran with the other engine on another core at the same time. Load times vary by about 100 ms between runs at 500,000.
**Where it broke:** 6M rows (18M formulas) worked: 1.1 s recalc, 4,131 MB. 7M trapped with `arena_out_of_memory`. That is wasm32's 4 GB address space, not a bug.
0.0.27 against 0.0.26, three alternating runs at 500,000 rows: no difference.

## 3. The obvious way to write it (map-version/), Cloud
Map from "E12" to a cell, boxed formula tree, recursion with a memo. 50,000 rows / 150,001 formulas recalculate in 63 ms.
**Where it broke:** recursion. A chain of about 2,050 cells evaluated from the end overflows the stack. Bloodcells' JavaScript worker has the same problem at about 2,270. After the overflow in Blood 0.0.26 the state handle is dead and every later call answers nothing; 0.0.27 traps on re-entry (documented). Our code: use a dependency order, not recursion.

## 4. Grid drawing (grid-lab/), PC
Every cell's text changes on every step:
| Cells | Blood draw + diff | Whole update | Browser layout | Plain JS update |
|---|---|---|---|---|
| 1,560 | 0.3 ms | 0.9 ms | 6 ms | 0.6 ms |
| 5,000 | 1.1 ms | 3.0 ms | 16 ms | 1.9 ms |
| 10,000 | 2.0 ms | 6.2 ms | 36 ms | 4.1 ms |

With rows keyed by row number, scrolling 3 rows costs 2.1 ms + 0.8 ms layout even at 10,000 cells. Canvas2d at 5,000 cells: 0.4 ms in Blood, 5 ms in all, mostly the JavaScript that replays the drawing commands; 10,000 cells: 31 ms.
**The limit is the browser's layout, not Blood.** Real frame rate wasn't measured: the background tab capped frames at 50 to 67 ms whatever ran in it. Paint isn't included.
20 million numbers sitting in the island's state don't slow an event down.

## 5. Big download into an island: blood-web problem (repro-fetch-memory/), PC
`Cmds.fetch` takes 5 times the body's size in wasm memory, and the memory never comes back.
| Body | Wasm memory | Longest freeze |
|---|---|---|
| 10 MB | 51 MB | 89 ms |
| 100 MB | 501 MB | 0.93 s |
| 400 MB | 2,001 MB | 3.8 s |

So roughly 800 MB should run out (worked out from the 4 GB limit, not run). Repro: 100 MB took 1.2 MB to 501 MB. `dispatch_table` in pkg/web/host.blood copies the input one byte at a time.
No open or closed issue found. PR #45 (binary fetches, written for the old API) touches the area.

## 6. Flood of live updates: blood-web limit (repro-live-events/), PC
Each server-sent event is a full draw, diff and patch, even when many arrive in one burst. Repro: 1,000 events in one chunk from a real server, 1,005 calls into wasm, 445 ms for a 5,000-element page.
| Cells | Per event | Most events a second (main thread 100% busy) |
|---|---|---|
| 50 | 0.03 ms | 33,000 |
| 1,560 | 0.23 ms | 4,400 |
| 5,000 | 0.70 ms | 1,400 |

No issue found. This may be a design choice, so it's a feature request more than a bug.

## 7. Every formula compiled as its own line of Blood (aot/), Cloud
10,000 formulas, 50 rows to a function: 7.7 s to build, 1.1 MB wasm, 0.14 ms recalc. One function with 5,000 lines did not finish in 90 s. Known: anomalyco/blood #2668 (open), so don't file it. 1,600 lines in one function: 5.3 s on 0.0.26, 10.4 s on 0.0.27 (one run each, others running beside them).

## BLOOD_NOTES.md, rechecked against blood-web 7455e0e (from source)
- Still true: no scroll, paste, drop, contextmenu or resize events, no way to read layout, no SVG elements. No issue asks for scroll or paste. Double-click exists now.
- Out of date: you can depend on pkg/web from another repo (#39, closed). `serve_lite` is now `dispatch_bare` and does run `on_mount`; it still ignores most commands.
- Open #38 asks for downloading data made in an island (your CSV export).

## Not tested, ideas only
- Two people editing one sheet: blood-web got pkg/sync today.
- Grid text on the GPU path. Splitting recalculation across workers: wasm threads are open requests (blood #1754, #12208), PR #51 adds workers to the old API.
- Clicking the sheet island by hand; it was driven by script.
