#!/usr/bin/env bun
// Real-browser check of the Board's rule (docs/board-glance.md, "The rule: a card is a door, not a destination"): a
// click on every card on the Board lands on the page the one mapping names (public/card-routes.js), a click on a row
// of each card lands on that row's link, each target page draws with no script error, and every retired card URL
// (/work/board/<card>) redirects to its card's page. test/card-routes.test.ts checks the mapping in the suite.
// Usage: bun scripts/board-cards-e2e.ts [browser-binary]        a throwaway board with a table, a goal and an item
//        bun scripts/board-cards-e2e.ts --url http://host:port   read-only: every card of a running board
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
const dir = mkdtempSync(`${tmpdir()}/chaos-boardcards-`);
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

// Where the page is, leaving out the filter and project scope a page adds to its URL for this viewer (?f=, ?p=).
const AT = `(() => { const u = new URL(location.href); u.searchParams.delete("f"); u.searchParams.delete("p"); return u.pathname + u.search + u.hash; })()`;
let page: Page | null = null;
try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(`${BASE}/api/health`)).ok) break; } catch {} await sleep(200); }
  page = await Page.launch({ width: 1500, height: 1000, scale: 1, port: CDP, bin: BROWSER });
  const p = page;
  const errors: string[] = [];
  p.on("Runtime.exceptionThrown", (e) => errors.push((e.exceptionDetails.exception?.description ?? e.exceptionDetails.text).split("\n")[0]));
  await p.goto(`${BASE}/work/board`, 3000);
  // Every card on the Board: its door and the first row link in it.
  const cards: { card: string; href: string; row: string | null }[] = await p.eval(`[...document.querySelectorAll("#glance [data-card]")].map((e) => ({
    card: e.dataset.widget ?? e.dataset.table, href: e.dataset.card,
    row: [...e.querySelectorAll("a[href]")].map((a) => a.getAttribute("href")).find((h) => h !== e.dataset.card) ?? null }))`);
  const doors: string[] = await p.eval("CardRoutes.CARDS");
  check("the Board shows its built-in cards", doors.filter((c) => c !== "panes").every((c) => cards.some((x) => x.card === c)), cards.map((x) => x.card));
  /** Open a link from the Board as a person does (a click), and say what went wrong, or null. */
  const follow = async (sel: string, href: string) => {
    errors.length = 0;
    await p.goto(`${BASE}/work/board`, 2500);
    await p.click(sel);
    await sleep(2500);
    const at: string = await p.eval(AT);
    const drew: number = await p.eval(`(document.querySelector("main.page:not([hidden])")?.innerText ?? "").trim().length`);
    return errors.length ? `threw: ${errors[0]}` : at !== href ? `landed on ${at}` : drew < 20 ? "the page drew nothing" : null;
  };
  for (const c of cards) {
    const css = `#glance [data-card="${c.href}"]`;
    const why = await follow(`${css} a[href="${c.href}"]`, c.href);
    check(`${c.card} card opens ${c.href}`, !why && !/^\/work\/board\/(?!t\/)[a-z]+/.test(c.href), why ?? c.href);
    if (c.row) { const w = await follow(`${css} a[href="${c.row}"]`, c.row); check(`a ${c.card} row opens ${c.row}`, !w, w ?? undefined); }
  }
  // A machine's cleanup page, nested under that machine on Resources: it draws with its one Apply and its trail.
  const machine = cards.find((c) => c.card === "compute")?.row?.match(/[?&]m=([^&#]+)/)?.[1];
  if (machine) {
    errors.length = 0;
    await p.goto(`${BASE}/work/compute/${machine}/cleanup`, 4000);
    const got = JSON.parse(await p.eval(`JSON.stringify({ title: document.querySelector("#glance .cv-cleanup h2")?.textContent ?? null, apply: !!document.querySelector('#glance button[data-op="storage.apply"]'),
      trail: [...document.querySelectorAll("#crumbs a, #crumbs .crhere")].map((a) => a.textContent) })`));
    const why = errors.length ? `threw: ${errors[0]}` : !got.title ? "no cleanup page" : !got.apply ? "no Apply" : got.trail[0] !== "Resources" ? `trail ${got.trail.join(" › ")}` : null;
    check(`${decodeURIComponent(machine)}'s cleanup page draws with its Apply, under Resources`, !why, why ?? undefined);
  }
  // A retired card URL redirects to its card's page.
  for (const c of doors) {
    errors.length = 0;
    await p.goto(`${BASE}/work/board/${c}`, 2500);
    const at: string = await p.eval(AT), want: string = await p.eval(`CardRoutes.retired("/work/board/${c}")`);
    check(`/work/board/${c} redirects to ${want}`, at === want && !errors.length, errors[0] ?? at);
  }
} finally {
  page?.close();
  server?.kill();
  rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
