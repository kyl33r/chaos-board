#!/usr/bin/env bun
// Real-browser check that the first paint is final (docs/layout.md, "Page state"): every full page load draws the
// saved page order, layout, theme and game mode at once, and nothing redraws them once settings arrive. A script
// injected before the page's own records each distinct shell state (the tabs in order, top bar or sidebar, folded
// sections, theme, game mode, the filter controls the page shows, the height of the shell above the page, the Board
// drawn as a grid or as rows); a flicker is a second state for one load.
// Usage: bun scripts/first-paint-e2e.ts [browser-binary]       a throwaway board: saves an order, reorders, reloads
//        bun scripts/first-paint-e2e.ts --url http://host:port  read-only: loads the pages of a running board
// FIRST_PAINT_SHOTS=<dir> saves a screenshot of each first paint.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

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
const dir = mkdtempSync(`${tmpdir()}/chaos-paint-`);
const env: Record<string, string> = { ...(process.env as Record<string, string>), CHAOS_DB: `${dir}/board.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_CLAUDE_DIR: dir, CHAOS_PORT: String(PORT), CHAOS_PARENT_PID: String(process.pid) };
for (const k of Object.keys(env)) if (/^(FOCUS_|OM_PANE$|CMUX_|CLAUDE)/.test(k)) delete env[k];
const cli = (args: string[]) => {
  const r = Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, ...args, "--json"], { env });
  try { return JSON.parse(r.stdout.toString()); } catch { return null; }
};

// The saved shell a throwaway board starts with: the top bar in reverse order, a theme, game mode on (Map shows), a
// project (the scope row shows), and a Board card moved (the grid draws it, not the page's own rows).
const TOP = ["stats", "jobs", "compute", "fleet", "schedules", "board", "goals", "approvals", "secrets", "map"];
let server: ReturnType<typeof Bun.spawn> | null = null;
if (!LIVE) {
  cli(["item", "add", "Work", "First item"]);
  cli(["item", "add", "Work", "Alpha", "--kind", "goal", "--key", "domain:alpha"]); // a project: the scope row shows
  cli(["settings", "set", "onboarding.done", "true"]);
  cli(["settings", "set", "ui.nav_order", JSON.stringify({ top: TOP })]);
  cli(["settings", "set", "ui.theme", "dark"]);
  cli(["game", "on"]);
  cli(["layout", "save", "desktop", "--diff", '{"goals":{"y":0,"x":0}}']);
  server = Bun.spawn(["bun", `${import.meta.dir}/../cli.ts`, "serve"], { env, stdout: "ignore", stderr: "ignore" });
}
const browser = Bun.spawn([BROWSER, "--headless=new", `--remote-debugging-port=${CDP}`, `--user-data-dir=${dir}/profile`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdout: "ignore", stderr: "ignore" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(f: () => Promise<T | undefined>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { try { const v = await f(); if (v) return v; } catch {} if (Date.now() > end) throw new Error("timed out"); await sleep(200); }
}
let ws: WebSocket, seq = 0;
const pending = new Map<number, (v: any) => void>();
const send = (method: string, params: object = {}): Promise<any> => { const id = ++seq; ws.send(JSON.stringify({ id, method, params })); return new Promise((r) => pending.set(id, r)); };
const ev = async (e: string) => (await send("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true })).result?.result?.value;
const results: [string, boolean][] = [];
const check = (label: string, ok: boolean, got?: unknown) => { results.push([label, ok]); console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok || got === undefined ? "" : `  (got ${JSON.stringify(got)})`}`); };
const SHOTS = process.env.FIRST_PAINT_SHOTS;

// Runs before any page script, on every load: one entry per distinct shell state, from the first frame that has tabs.
const RECORDER = `(() => {
  const trace = (window.__paint = []);
  const t0 = performance.now();
  const state = () => {
    const tabs = [...document.querySelectorAll('#topnav a[data-page], #sidebar a[data-page]:not([hidden])')].map((a) => a.dataset.page);
    if (!tabs.length) return null;
    const board = document.querySelector('#page-board:not([hidden])') ? (document.querySelector('#glance .grid-stack') ? 'grid' : document.querySelector('#focus > *') ? 'rows' : '') : '-';
    const row = document.getElementById('filterrow');
    const filters = !row || row.hidden ? [] : [row.querySelector('#filter-input') && 'search', row.querySelector('.fstatus') && 'is', row.querySelector('.fgroup:not(.fstatus)') && 'tags', ...[...row.querySelectorAll('select[aria-label]:not([aria-label="Add a tag"])')].map((s) => s.getAttribute('aria-label'))].filter(Boolean);
    const shell = Math.round(document.getElementById('top')?.getBoundingClientRect().height ?? 0); // the header, filter bar and HUD above the page
    return JSON.stringify({ tabs, filters, shell, nav: document.body.classList.contains('nav-top') ? 'top' : 'sidebar',
      folded: [...document.querySelectorAll('#sidebar .sbsec.folded')].map((s) => s.dataset.section),
      theme: document.documentElement.dataset.theme ?? 'system', game: !document.body.classList.contains('no-game'), board });
  };
  const note = () => { const s = state(); if (s && trace[trace.length - 1]?.s !== s) trace.push({ s, at: Math.round(performance.now() - t0) }); };
  new MutationObserver(note).observe(document, { subtree: true, childList: true, attributes: true, attributeFilter: ['class', 'data-theme', 'hidden'] });
})();`;

/** Load a URL fresh and wait for the page to settle; returns its distinct shell states, first to last. */
async function load(path: string, settle = 2500) {
  await send("Page.navigate", { url: `${BASE}${path}` });
  await until(async () => (await ev("document.readyState")) === "complete" || undefined);
  await sleep(settle);
  const trace = ((await ev("window.__paint")) ?? []) as { s: string; at: number }[];
  return trace.map((x) => ({ ...JSON.parse(x.s), at: x.at }));
}
/** One load's verdict: a single shell state, painted with tabs (and, on the Board, its cards drawn once). */
function final(label: string, states: any[], want?: (s: any) => string | null) {
  const boardStates = states.filter((s) => s.board !== "" && s.board !== "-").map((s) => s.board);
  const shells = [...new Set(states.map((s) => JSON.stringify({ ...s, board: undefined, at: undefined })))];
  check(`${label}: the first paint is the final one (${states.length} state${states.length === 1 ? "" : "s"})`, shells.length === 1 && new Set(boardStates).size <= 1, states);
  const why = want && states[0] ? want(states[0]) : null;
  if (want) check(`${label}: the first paint shows the saved shell`, !why, why ?? undefined);
}
const sameList = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);

try {
  if (!LIVE) await until(async () => (await fetch(`${BASE}/api/state`)).ok);
  const t = await until(async () => (await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()).find((x: any) => x.type === "page"));
  ws = new WebSocket(t.webSocketDebuggerUrl);
  ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); if (d.method === "Runtime.exceptionThrown") console.log("     page error:", d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); pending.get(d.id)?.(d); pending.delete(d.id); };
  await new Promise((r) => (ws.onopen = r));
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1500, height: 1000, deviceScaleFactor: 1, mobile: false });
  await send("Page.addScriptToEvaluateOnNewDocument", { source: RECORDER });

  const PAGES = ["/", "/work/goals", "/approvals", "/fleet/resources", "/fleet/spend", "/system/settings", "/work/board"];
  const shot = async (name: string) => { if (SHOTS) writeFileSync(`${SHOTS}/${name}.png`, Buffer.from((await send("Page.captureScreenshot", { format: "png" })).result.data, "base64")); };

  if (LIVE) {
    for (const p of PAGES) { final(p, await load(p)); await shot(`live${p.replace(/\//g, "_") || "_"}`); }
  } else {
    const wantTop = (order: string[]) => (s: any) => s.nav !== "top" ? `nav ${s.nav}` : !sameList(s.tabs, order) ? `tabs ${s.tabs.join(",")}` : s.theme !== "dark" ? `theme ${s.theme}` : !s.game ? "game mode off" : null;
    for (const p of PAGES) { final(`top bar ${p}`, await load(p), wantTop(TOP)); await shot(`top${p.replace(/\//g, "_")}`); }
    const boardFirst = (await load("/work/board")).find((s) => s.board && s.board !== "-");
    check("the Board's first drawing is the card grid, not the page's own rows", boardFirst?.board === "grid", boardFirst);

    // The filter bar shows only what the page takes, from the first paint; a page that takes none has no bar.
    const filtersOf = async (p: string) => (await load(p, 1500))[0]?.filters;
    check("Settings takes no filter: no bar", sameList(await filtersOf("/system/settings"), []), await filtersOf("/system/settings"));
    check("Secrets takes no filter: no bar", sameList(await filtersOf("/system/secrets"), []), await filtersOf("/system/secrets"));
    const board = await filtersOf("/work/board");
    check("the Board takes text, status, tags, pane state, pane and time, and nothing else", sameList(board, ["search", "is", "tags", "Pane state", "Pane", "Time"]), board);
    const res = await filtersOf("/fleet/resources");
    check("Resources takes tags, pane state, pane and time: no text box, no status, no risk", sameList(res, ["tags", "Pane state", "Pane", "Time"]), res);
    const appr = await filtersOf("/approvals");
    check("Approvals takes risk too", appr?.includes("Risk") && appr.includes("search"), appr);

    // Reorder on the page (Alt-Shift-→ moves the current tab right), then follow tabs and reload: the new order holds.
    await load("/work/goals");
    await ev(`document.querySelector('main.page:not([hidden])').focus(); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', altKey: true, shiftKey: true, bubbles: true }))`);
    const moved = TOP.slice(); moved.splice(moved.indexOf("goals"), 1); moved.splice(TOP.indexOf("goals") + 1, 0, "goals");
    await until(async () => sameList(cli(["settings", "get", "ui.nav_order"])?.value?.top ?? [], moved) || undefined, 5000).catch(() => {});
    check("the reorder is saved to ui.nav_order", sameList(cli(["settings", "get", "ui.nav_order"])?.value?.top ?? [], moved), cli(["settings", "get", "ui.nav_order"])?.value);
    const before = await ev("window.__clicks = 1, window.__paint.length");
    for (const p of ["approvals", "compute", "board"]) { await ev(`document.querySelector('#topnav a[data-page="${p}"]').click()`); await sleep(300); }
    const after = await ev(`({ same: window.__clicks === 1, orders: [...new Set(window.__paint.slice(${Number(before) - 1}).map((x) => JSON.parse(x.s).tabs.join(",")))], path: location.pathname })`);
    check("tab clicks route on the page: no reload, the tabs keep their order", after.same && after.orders.length === 1 && after.path === "/work/board", after);
    for (const p of ["/work/goals", "/fleet/jobs", "/"]) final(`after the reorder ${p}`, await load(p), wantTop(moved));
    await send("Page.reload", {});
    await sleep(2500);
    final("after the reorder, reload", ((await ev("window.__paint")) ?? []).map((x: any) => ({ ...JSON.parse(x.s), at: x.at })), wantTop(moved));

    // The sidebar, with a section moved and one folded.
    cli(["settings", "set", "ui.nav_layout", "sidebar"]);
    cli(["settings", "set", "ui.nav_labels", "full"]);
    cli(["settings", "set", "ui.nav_order", JSON.stringify({ top: moved, sections: ["fleet", "approvals", "work", "system", "game"] })]);
    cli(["settings", "set", "page.sidebar.folded", '["work"]']);
    const wantSide = (s: any) => s.nav !== "sidebar" ? `nav ${s.nav}` : s.tabs[0] !== "fleet" ? `first tab ${s.tabs[0]}` : !sameList(s.folded, ["work"]) ? `folded ${s.folded.join(",")}` : null;
    for (const p of ["/approvals", "/fleet/resources", "/work/board"]) { final(`sidebar ${p}`, await load(p), wantSide); await shot(`sidebar${p.replace(/\//g, "_")}`); }
  }
} finally {
  try { ws!?.close(); } catch {}
  browser.kill();
  server?.kill();
  await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed || !results.length ? 1 : 0);
