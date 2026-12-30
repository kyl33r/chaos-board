#!/usr/bin/env bun
// Real-browser check that every card on the Board opens its own view (docs/board-glance.md, "Card views"), cold (the
// URL loaded fresh, the page the server serves with its seed) and warm (clicked from the Board): an overview card's
// view draws its own frame and none of the overview's cards, a table card opens its table, a card that links to a page
// opens that page, and no page script throws. test/card-views.test.ts runs the views' own check in the suite.
// Usage: bun scripts/card-views-e2e.ts [browser-binary]        a throwaway board with a table, a goal and an item
//        bun scripts/card-views-e2e.ts --url http://host:port   read-only: every card of a running board
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { Page, sleep } from "./media/cdp";

const urlArg = process.argv.indexOf("--url");
const LIVE = urlArg > 0 ? process.argv[urlArg + 1].replace(/\/$/, "") : null;
const BROWSER = [urlArg === 2 ? undefined : process.argv[2], process.env.CHAOS_BROWSER,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/chromium", "/usr/bin/google-chrome"].filter(Boolean).find((p) => existsSync(p!));
if (!BROWSER) { console.error("no Chromium-family browser found; pass its path"); process.exit(2); }

const free = () => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; };
const PORT = free(), CDP = free();
const BASE = LIVE ?? `http://127.0.0.1:${PORT}`;
const dir = mkdtempSync(`${tmpdir()}/chaos-cardviews-`);
const env: Record<string, string> = { ...(process.env as Record<string, string>), CHAOS_DB: `${dir}/board.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_CLAUDE_DIR: dir, CHAOS_PORT: String(PORT), CHAOS_PARENT_PID: String(process.pid) };
for (const k of Object.keys(env)) if (/^(FOCUS_|OM_PANE$|CMUX_|CLAUDE)/.test(k)) delete env[k];
const cli = (args: string[]) => Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, ...args, "--json"], { env });

let server: ReturnType<typeof Bun.spawn> | null = null;
if (!LIVE) {
  cli(["item", "add", "Work", "First item"]);
  cli(["item", "add", "Work", "Alpha", "--kind", "goal", "--key", "domain:alpha"]);
  cli(["settings", "set", "onboarding.done", "true"]);
  server = Bun.spawn(["bun", `${import.meta.dir}/../cli.ts`, "serve"], { env, stdout: "ignore", stderr: "ignore" });
}
const results: [string, boolean][] = [];
const check = (label: string, ok: boolean, got?: unknown) => { results.push([label, ok]); console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok || got === undefined ? "" : `  (got ${JSON.stringify(got)})`}`); };

// What the page drew: its route, the page shown, an overview card's view (its frame's title) or the overview's cards.
const DRAWN = `JSON.stringify({ path: location.pathname, hash: location.hash, page: currentPage(), view: document.querySelector("#glance .cv h2")?.textContent ?? null,
  cards: document.querySelectorAll("#glance [data-widget]").length, table: document.querySelector("#crumbs:not([hidden])")?.textContent ?? null })`;
let page: Page | null = null;
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {} await sleep(200); }
  page = await Page.launch({ width: 1500, height: 1000, scale: 1, port: CDP, bin: BROWSER });
  const p = page;
  const errors: string[] = [];
  p.on("Runtime.exceptionThrown", (e) => errors.push((e.exceptionDetails.exception?.description ?? e.exceptionDetails.text).split("\n")[0]));
  await p.goto(`${BASE}/work/board`, 3000);
  const CARDS: Record<string, string> = await p.eval("Route.CARDS");
  const hrefs: string[] = await p.eval(`[...new Set([...document.querySelectorAll("#glance [data-card]")].map((e) => e.dataset.card))]`);
  check("the Board shows its overview cards", Object.keys(CARDS).every((c) => hrefs.includes(`/work/board/${c}`)), hrefs);
  for (const href of hrefs) {
    const card = /^\/work\/board\/([a-z]+)$/.exec(href)?.[1];
    const table = /^\/work\/board\/t\/(.+)$/.exec(href)?.[1];
    for (const how of ["cold", "warm"] as const) {
      errors.length = 0;
      if (how === "cold") await p.goto(`${BASE}${href}`, 2500);
      else { await p.goto(`${BASE}/work/board`, 2500); await p.click(`#glance [data-card="${href}"] a`); await sleep(2500); }
      const d = JSON.parse(await p.eval(DRAWN));
      const why = errors.length ? `threw: ${errors[0]}`
        : card ? (d.view !== CARDS[card] ? `view ${d.view}` : d.cards ? `${d.cards} overview cards drawn` : null)
        : table ? (d.path !== href || !d.table?.includes(decodeURIComponent(table)) ? `at ${d.path}, trail ${d.table}` : null)
        : d.path + d.hash !== href ? `at ${d.path}${d.hash}` : null;
      check(`${how} ${href}: ${card ? `the ${CARDS[card]} view` : table ? "its table" : "its page"}`, !why, why ?? undefined);
    }
  }
} finally {
  page?.close();
  server?.kill();
  rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
