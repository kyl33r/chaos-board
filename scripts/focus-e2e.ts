#!/usr/bin/env bun
// Real-browser test of the Focus page's list view on a throwaway board: with a tag filter the page lists every
// open step of that tag as its own row (owner, state, phase and needs-you chips), under phase headers P1, P2, …
// in order, nothing folded; a step linked to two goals shows once; a folded phase stays folded across a poll;
// without a tag filter the page shows one card per goal; ?view= and the List/Cards buttons pick either.
// Usage: bun scripts/focus-e2e.ts [browser-binary]   (default: CHAOS_BROWSER, then common install paths)
// FOCUS_SHOTS=<dir> saves screenshots.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const BROWSER = [process.argv[2], process.env.CHAOS_BROWSER,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/chromium", "/usr/bin/google-chrome"].filter(Boolean).find((p) => existsSync(p!));
if (!BROWSER) { console.error("no Chromium-family browser found; pass its path"); process.exit(2); }

const PORT = (() => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; })(), CDP = 9339;
const dir = mkdtempSync(`${tmpdir()}/chaos-focus-`);
const env: Record<string, string> = { ...(process.env as Record<string, string>), CHAOS_DB: `${dir}/board.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_CLAUDE_DIR: dir, CHAOS_PORT: String(PORT), CHAOS_PARENT_PID: String(process.pid) };
for (const k of Object.keys(env)) if (/^(FOCUS_(?!SHOTS)|OM_PANE$|CMUX_|CLAUDE)/.test(k)) delete env[k];
const cli = (args: string[]) => {
  const r = Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, ...args, "--json"], { env });
  try { return JSON.parse(r.stdout.toString()); } catch { return null; }
};
const add = (title: string, ...extra: string[]) => cli(["item", "add", "Work", title, ...extra])?.item?.id as number;

// The board: an umbrella goal, two phase goals, steps in each phase (one needs-you, one done, one in both goals),
// one step with no phase, and an unrelated goal whose step must not show under tag:rel.
const umbrella = add("Ship v2", "--kind", "goal");
const p1 = add("v2 P1: the seam", "--kind", "goal");
const p2 = add("v2 P2: prep", "--kind", "goal");
const other = add("Unrelated goal", "--kind", "goal");
const s = {
  a: add("Seam audit", "--owner", "pane-a"),
  b: add("Seam MR", "--owner", "pane-a"),
  c: add("Owner merges", "--needs-you", "--ask", "merge it"),
  d: add("Old step, done", "--owner", "pane-a"),
  e: add("Prep run", "--owner", "pane-b"),
  f: add("Om ask", "--owner", "pane-b"),
  g: add("Close two panes"),
  x: add("Elsewhere", "--owner", "pane-c"),
};
for (const [id, tags] of [[umbrella, "+rel"], [p1, "+rel +rel-p1"], [p2, "+rel +rel-p2"], [s.a, "+rel +rel-p1"], [s.b, "+rel +rel-p1"], [s.c, "+rel +rel-p1"], [s.d, "+rel +rel-p1"],
  [s.e, "+rel +rel-p2"], [s.f, "+rel +rel-p2"], [s.g, "+rel"], [other, "+misc"], [s.x, "+misc"]] as [number, string][]) cli(["item", "tag", String(id), tags]);
for (const id of [s.a, s.b, s.c, s.d]) cli(["goal", "link", String(p1), String(id), "--contributes", "P1 step"]);
for (const id of [s.e, s.f]) cli(["goal", "link", String(p2), String(id), "--contributes", "P2 step"]);
cli(["goal", "link", String(umbrella), String(s.g), "--contributes", "cleanup"]);
cli(["goal", "link", String(umbrella), String(s.e), "--contributes", "also here"]); // in two goals: one row
cli(["goal", "link", String(other), String(s.x), "--contributes", "not rel"]);
cli(["item", "done", String(s.d), "merged"]);
cli(["settings", "set", "onboarding.done", "true"]);
const OPEN_REL = [s.a, s.b, s.c, s.e, s.f, s.g];

const server = Bun.spawn(["bun", `${import.meta.dir}/../cli.ts`, "serve"], { env, stdout: "ignore", stderr: "ignore" });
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
const SHOTS = process.env.FOCUS_SHOTS;
const shot = async (name: string) => {
  if (!SHOTS) return;
  const r = await send("Page.captureScreenshot", { format: "png" });
  writeFileSync(`${SHOTS}/focus-${name}.png`, Buffer.from(r.result.data, "base64"));
};
const open = async (path: string) => {
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}${path}` });
  await until(async () => (await ev("!!document.querySelector('#page-goals section.goals') && !document.querySelector('#page-goals .gempty')")) || undefined);
  await sleep(300);
};
const rows = () => ev("[...document.querySelectorAll('#page-goals .frow')].map(r => Number(r.dataset.id))");
const view = () => ev("document.querySelector('#page-goals section.goals').className");

try {
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/state`)).ok);
  const t = await until(async () => (await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()).find((x: any) => x.type === "page"));
  ws = new WebSocket(t.webSocketDebuggerUrl);
  ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); if (d.method === "Runtime.exceptionThrown") console.log("     page error:", d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); pending.get(d.id)?.(d); pending.delete(d.id); };
  await new Promise((r) => (ws.onopen = r));
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1360, height: 1400, deviceScaleFactor: 1, mobile: false });

  await open("/focus?f=tag:rel");
  await shot("list");
  check("a tag filter opens the list view", String(await view()).includes("view-list"), await view());
  const r = (await rows()) as number[];
  check("every open step of the tag is its own row, once", OPEN_REL.every((id) => r.filter((x) => x === id).length === 1), r);
  check("no step of another tag shows", !r.includes(s.x), r);
  check("the done step is listed after the open ones in its phase", r.includes(s.d) && r.indexOf(s.d) > r.indexOf(s.c), r);
  check("phase headers in order: P1, P2, then the steps with no phase",
    JSON.stringify(await ev("[...document.querySelectorAll('#page-goals .fphase-group')].map(g => g.dataset.phase)")) === JSON.stringify(["1", "2", ""]),
    await ev("[...document.querySelectorAll('#page-goals .fphase-group')].map(g => g.dataset.phase)"));
  check("every phase is open (nothing folded)", (await ev("[...document.querySelectorAll('#page-goals .fphase-group')].every(g => g.open)")) === true);
  check("the P1 header names its phase goal", String(await ev("document.querySelector('#page-goals .fphase-group[data-phase=\"1\"] summary').textContent")).includes(`#${p1}`));
  const chips = async (id: number) => ev(`(() => { const r = document.querySelector('#page-goals .frow[data-id="${id}"]'); return { phase: r.querySelector('.fphase')?.textContent ?? null, needs: !!r.querySelector('.fneeds'), owner: r.querySelector('.fowner')?.textContent, state: r.querySelector('.spill')?.textContent ?? '' }; })()`);
  const ca = await chips(s.a), cc = await chips(s.c), cg = await chips(s.g), ce = await chips(s.e);
  check("a row shows its phase, owner and state", ca.phase === "P1" && ca.owner === "pane-a" && ca.needs === false && ca.state.length > 0, ca);
  check("a needs-you row carries the needs-you chip", cc.needs === true && cc.phase === "P1", cc);
  check("a P2 row says P2; a step with no phase has no phase chip", ce.phase === "P2" && cg.phase === null, { ce, cg });
  check("the umbrella goal's title shows above the phases", String(await ev("document.querySelector('#page-goals .fintro h3')?.textContent ?? ''")).includes("Ship v2"));

  await ev("(() => { const g = document.querySelector('#page-goals .fphase-group[data-phase=\"2\"]'); g.open = false; return 1; })()");
  await sleep(100);
  await ev("Pages.goals.reload().then(() => 1)");
  await sleep(300);
  check("a folded phase stays folded after the page reloads its data", (await ev("document.querySelector('#page-goals .fphase-group[data-phase=\"2\"]').open")) === false);

  await ev("document.querySelector('#page-goals .fview button[data-view=\"cards\"]').click(); 1");
  await sleep(200);
  check("the Cards button switches to one card per goal", String(await view()).includes("view-cards") && (await ev("document.querySelectorAll('#page-goals section.goal').length")) >= 3);
  check("and puts view=cards in the URL", String(await ev("location.search")).includes("view=cards"));

  await open("/focus");
  check("no tag filter: cards", String(await view()).includes("view-cards"), await view());
  await open("/focus?view=list");
  check("?view=list lists even without a tag", String(await view()).includes("view-list") && ((await rows()) as number[]).includes(s.x));

  cli(["settings", "set", "filter.tags", '["rel"]']);
  await open("/focus");
  await shot("default-tag");
  const r2 = (await rows()) as number[];
  check("the settings' tag filter opens the list too, every step a row", String(await view()).includes("view-list") && OPEN_REL.every((id) => r2.includes(id)), r2);
} finally {
  try { ws!?.close(); } catch {}
  browser.kill();
  server.kill();
  await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed || !results.length ? 1 : 0);
