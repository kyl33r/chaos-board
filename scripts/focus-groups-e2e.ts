#!/usr/bin/env bun
// Real-browser test of the Focus page's task groups and the jump palette on a throwaway board: at most
// focus.limit groups (5) with the rest under "N more groups", each with its next 3 steps, its landing line (gate
// steps; later steps off the bar) and "N more"; the sticky group pills (needs-you count, progress, click and keys
// 1–5 jump, the current pill follows the scroll, #g-<id> restores, tabs on a narrow screen); and Ctrl+J: open,
// filter, Enter jumps, Esc closes, other pages listed.
// Usage: bun scripts/focus-groups-e2e.ts [browser-binary]   (default: CHAOS_BROWSER, then common install paths)
// FOCUS_SHOTS=<dir> saves screenshots.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const BROWSER = [process.argv[2], process.env.CHAOS_BROWSER,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/chromium", "/usr/bin/google-chrome"].filter(Boolean).find((p) => existsSync(p!));
if (!BROWSER) { console.error("no Chromium-family browser found; pass its path"); process.exit(2); }

const PORT = (() => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; })(), CDP = 9341;
const dir = mkdtempSync(`${tmpdir()}/chaos-fgroups-`);
const env: Record<string, string> = { ...(process.env as Record<string, string>), CHAOS_DB: `${dir}/board.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_CLAUDE_DIR: dir, CHAOS_PORT: String(PORT), CHAOS_PARENT_PID: String(process.pid) };
for (const k of Object.keys(env)) if (/^(FOCUS_(?!SHOTS)|OM_PANE$|CMUX_|CLAUDE)/.test(k)) delete env[k];
const cli = (args: string[]) => {
  const r = Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, ...args, "--json"], { env });
  try { return JSON.parse(r.stdout.toString()); } catch { return null; }
};

// Seven goals made the short way (goal add --gate --later); the limit shows five, two fold.
const goal = (title: string, ...a: string[]) => cli(["goal", "add", title, ...a, "--reason", "e2e"])?.goal as number;
const g = [
  goal("Launch", "--gate", "run done", "--gate", "audit read", "--step", "write notes", "--step", "tidy", "--later", "policy compare"),
  goal("Beta launch", "--gate", "smoke"),
  goal("Docs pass", "--step", "readme"),
  goal("Perf budget", "--step", "measure"),
  goal("Cleanup", "--step", "old branches"),
  goal("Folded one", "--step", "later thing"),
  goal("Folded two", "--step", "another"),
];
const ask = cli(["item", "add", "Work", "Pick the demo host", "--needs-you", "--ask", "mini or emu?"])?.item?.id as number;
cli(["goal", "gate", String(g[0]), String(ask), "--reason", "e2e"]);
cli(["step", "done", "run done", "run 41 green", "--reason", "e2e"]);
cli(["focus", "pin", "Launch", "--reason", "e2e"]);
cli(["settings", "set", "onboarding.done", "true"]);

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
  writeFileSync(`${SHOTS}/fgroups-${name}.png`, Buffer.from(r.result.data, "base64"));
};
const open = async (path: string) => {
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}${path}` });
  await until(async () => (await ev("!!document.querySelector('#page-goals section.goals') && !document.querySelector('#page-goals .gempty')")) || undefined);
  await sleep(300);
};
const rows = () => ev("[...document.querySelectorAll('#page-goals .frow')].map(r => Number(r.dataset.id))");
const view = () => ev("document.querySelector('#page-goals section.goals').className");
const key = async (k: string, code: string, vk: number, modifiers = 0) => {
  await send("Input.dispatchKeyEvent", { type: "rawKeyDown", key: k, code, windowsVirtualKeyCode: vk, modifiers });
  if (!modifiers && k.length === 1) await send("Input.dispatchKeyEvent", { type: "char", text: k, key: k, code, modifiers });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: k, code, windowsVirtualKeyCode: vk, modifiers });
  await sleep(250);
};
const type = async (text: string) => { await send("Input.insertText", { text }); await sleep(200); };
// A group's top relative to the bottom of the pills row: a jump lands it just under the pills.
const top = (id: number) => ev(`Math.round((document.getElementById('g-${id}')?.getBoundingClientRect().top ?? -9999) - (document.querySelector('#page-goals .gpills')?.getBoundingClientRect().bottom ?? 0))`);

try {
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/state`)).ok);
  const t = await until(async () => (await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()).find((x: any) => x.type === "page"));
  ws = new WebSocket(t.webSocketDebuggerUrl);
  ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); if (d.method === "Runtime.exceptionThrown") console.log("     page error:", d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); else if (d.id && pending.has(d.id)) { pending.get(d.id)!(d); pending.delete(d.id); } };
  await new Promise((r) => (ws.onopen = r));
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });

  await open("/focus");
  await shot("groups");
  const cards = (await ev("[...document.querySelectorAll('#page-goals section.goal')].map(s => Number(s.dataset.id))")) as number[];
  check("at most 5 groups show, the pinned one first", cards.length === 5 && cards[0] === g[0], cards);
  check("the rest fold under \"2 more groups\" with a Full list link", String(await ev("document.querySelector('#page-goals .gmore summary')?.textContent")).includes("2 more groups"), await ev("document.querySelector('#page-goals .gmore summary')?.textContent"));
  // Which two fold depends on recency (seconds apart as the board was made): read them off the page.
  const folded = (await ev("[...document.querySelectorAll('#page-goals .gmore-row a')].map(a => ({ id: Number(a.getAttribute('href').slice(3)), title: a.textContent.replace(/^#\\d+ /, '') }))")) as { id: number; title: string }[];
  check("the two folded groups are listed by name", folded.length === 2 && folded.every((f) => g.includes(f.id)), folded);
  const demo = `document.getElementById('g-${g[0]}')`;
  check("a group shows its next 3 steps", (await ev(`${demo}.querySelectorAll('.gnext .gstep').length`)) === 3, await ev(`${demo}.querySelectorAll('.gnext .gstep').length`));
  check("the needs-you gate step is first among them", (await ev(`Number(${demo}.querySelector('.gnext .gstep').dataset.id)`)) === ask);
  check("its landing line counts gate steps, later steps apart", String(await ev(`${demo}.querySelector('.gcount').textContent`)) === "landing: 1 of 3 gate steps · 1 later", await ev(`${demo}.querySelector('.gcount').textContent`));
  check("the rest fold under \"N more\", the later step marked later", String(await ev(`${demo}.querySelector('.gmore-steps summary').textContent`)).startsWith("3 more") && (await ev(`!!${demo}.querySelector('.gmore-steps .g-later')`)) === true, await ev(`${demo}.querySelector('.gmore-steps summary').textContent`));
  check("each step has small badges: owner pane and age", (await ev(`${demo}.querySelector('.gnext .gstep .gbadge[title^="no pane"]') !== null`)) === true);

  const pills = (await ev("[...document.querySelectorAll('#page-goals .gpill[data-goal]')].map(p => ({ id: Number(p.dataset.goal), text: p.textContent }))")) as { id: number; text: string }[];
  check("one pill per visible group, in order", JSON.stringify(pills.map((p) => p.id)) === JSON.stringify(cards), pills);
  check("a pill shows its go keys (g 1), short name, needs-you count and progress", pills[0]?.text === "g 1Launch11/3", pills[0]);
  check("the folded groups get one \"+2 more\" pill", (await ev("document.querySelector('#page-goals .gpmore')?.textContent")) === "+2 more");
  check("the pills stay visible under the top bar after a jump", (await ev("Math.round(document.querySelector('#page-goals .gpills').getBoundingClientRect().top) >= Math.round(document.getElementById('top').getBoundingClientRect().bottom) - 1")) === true);
  check("the pills row is sticky", (await ev("getComputedStyle(document.querySelector('#page-goals .gpills')).position")) === "sticky");

  await ev(`document.querySelector('#page-goals .gpill[data-goal="${cards[3]}"]').click(); 1`);
  await sleep(900);
  check("clicking a pill jumps to its group and puts #g-<id> in the URL", (await ev("location.hash")) === `#g-${cards[3]}` && Math.abs((await top(cards[3])) as number) < 120, { hash: await ev("location.hash"), top: await top(cards[3]) });
  await shot("pill-jump");
  check("and its pill is the current one", (await ev(`document.querySelector('#page-goals .gpill.on')?.dataset.goal`)) === String(cards[3]));

  // Go mode: g, then a key. The which-key hint lists the targets; Esc, a pause or an unknown key cancels.
  const goOn = () => ev("!!document.querySelector('#gomode:not([hidden])')");
  await key("g", "KeyG", 71);
  const hint = (await ev("[...document.querySelectorAll('#gomode .gmrow')].map(r => r.textContent)")) as string[];
  check("g opens go mode with a which-key hint (Groups, Pages, Approvals lanes)", (await goOn()) === true && hint.includes("1Launch") && hint.includes("bBoard") && hint.includes("aApprovals") && hint.includes("dDecide") && (await ev("[...document.querySelectorAll('#gomode h4')].map(x => x.textContent).join()")) === "Groups,Pages,Approvals,Tools", hint);
  await shot("go-mode");
  await key("3", "Digit3", 51);
  await sleep(700);
  check("g then 3 jumps to the third group (not another page)", (await ev("location.pathname")) === "/work/goals" && (await ev("location.hash")) === `#g-${cards[2]}` && (await goOn()) === false, { path: await ev("location.pathname"), hash: await ev("location.hash") });
  await key("g", "KeyG", 71);
  await key("Escape", "Escape", 27);
  check("Esc cancels go mode and goes nowhere", (await goOn()) === false && (await ev("location.hash")) === `#g-${cards[2]}`);
  await key("g", "KeyG", 71);
  await sleep(1700);
  check("a 1.5 s pause cancels go mode", (await goOn()) === false);
  await key("g", "KeyG", 71);
  await key("q", "KeyQ", 81);
  check("an unknown key cancels with a short hint", (await goOn()) === false && String(await ev("document.getElementById('toast').textContent")).includes("g q: no target"), await ev("document.getElementById('toast').textContent"));
  await ev("(() => { const i = document.createElement('input'); i.id = 'e2e-field'; document.body.append(i); i.focus(); })(), 1");
  await key("g", "KeyG", 71);
  check("g in a field types a g", (await ev("document.getElementById('e2e-field').value")) === "g" && (await goOn()) === false, await ev("document.getElementById('e2e-field').value"));
  await ev("document.getElementById('e2e-field').remove(), document.body.focus(), 1");
  const third = (await ev("Object.keys(PAGE_META).find(p => Keymap.keyFor('page.' + p) === '3')")) as string;
  await key("3", "Digit3", 51);
  await sleep(500);
  check("plain 3 still opens nav page 3", (await ev("currentPage()")) === third && third !== "goals", { third, now: await ev("currentPage()") });
  await open("/focus");
  await key("g", "KeyG", 71);
  await key("l", "KeyL", 76);
  await sleep(700);
  check("g then l opens the Approvals page's Ledger lane", (await ev("currentPage()")) === "approvals" && (await ev("location.hash")) === "#ledger", { page: await ev("currentPage()"), hash: await ev("location.hash") });
  await open("/focus");
  await key("g", "KeyG", 71);
  await key("2", "Digit2", 50);
  await sleep(700);
  check("g then 2 jumps to the second group", (await ev("location.hash")) === `#g-${cards[1]}`, await ev("location.hash"));

  await ev(`document.getElementById('g-${cards[4]}').scrollIntoView({ block: 'start' }); 1`);
  await sleep(500);
  check("scroll-spy: scrolling to a group highlights its pill", (await ev(`document.querySelector('#page-goals .gpill.on')?.dataset.goal`)) === String(cards[4]), await ev(`document.querySelector('#page-goals .gpill.on')?.dataset.goal`));

  // The jump palette.
  await key("j", "KeyJ", 74, 2);
  check("Ctrl+J opens the jump palette", (await ev("!!document.querySelector('#jump.open')")) === true);
  const labels = (await ev("[...document.querySelectorAll('#jump li')].map(li => li.querySelector('.jlabel')?.textContent + ' | ' + li.querySelector('.jgroup')?.textContent)")) as string[];
  check("it lists the groups, their next steps and the other pages", labels.some((l) => l === "Launch | Task group") && labels.some((l) => l.includes("Pick the demo host | Launch")) && labels.some((l) => l === "Resources | Go to page") && labels.some((l) => l === `${folded[1].title} | More groups`), labels.slice(0, 12));
  await type(folded[1].title.toLowerCase().replace(/ /g, ""));
  await shot("palette");
  const first = await ev("document.querySelector('#jump li.on .jlabel')?.textContent");
  check("typing filters it (fuzzy)", first === folded[1].title && ((await ev("document.querySelectorAll('#jump li').length")) as number) < labels.length, first);
  await key("Enter", "Enter", 13);
  await sleep(800);
  check("Enter jumps: a folded group opens and scrolls into view", (await ev("!!document.querySelector('#jump.open')")) === false && (await ev("location.hash")) === `#g-${folded[1].id}` && Math.abs((await top(folded[1].id)) as number) < 160, { hash: await ev("location.hash"), top: await top(folded[1].id) });
  await key("j", "KeyJ", 74, 2);
  await key("ArrowDown", "ArrowDown", 40);
  check("arrows move the choice", (await ev("[...document.querySelectorAll('#jump li')].findIndex(li => li.classList.contains('on'))")) === 1);
  await key("Escape", "Escape", 27);
  check("Esc closes it", (await ev("!!document.querySelector('#jump.open')")) === false);
  await key("j", "KeyJ", 74, 2);
  await type("resources");
  await key("Enter", "Enter", 13);
  await sleep(600);
  check("a page jump goes to that page", (await ev("location.pathname")) === "/fleet/resources", await ev("location.pathname"));
  check("Ctrl+J is listed in the ? help", (await ev("Keymap.keyFor('jump.palette')")) === "Ctrl-j");

  await open(`/focus#g-${folded[0].id}`);
  await sleep(600);
  check("#g-<id> restores: a folded group opens and is in view", (await ev(`!!document.getElementById('g-${folded[0].id}')`)) === true && Math.abs((await top(folded[0].id)) as number) < 160, await top(folded[0].id));

  await open("/focus?groups=all");
  check("?groups=all (the Full list) shows every group", (await ev("document.querySelectorAll('#page-goals section.goal').length")) === 7);

  await send("Emulation.setDeviceMetricsOverride", { width: 480, height: 900, deviceScaleFactor: 1, mobile: true });
  await open("/focus");
  await shot("narrow");
  check("narrow screen: the pills are tabs and one group shows", String(await view()).includes("tabs") && (await ev("[...document.querySelectorAll('#page-goals section.goal')].filter(s => getComputedStyle(s).display !== 'none').length")) === 1, await view());
  await ev(`document.querySelector('#page-goals .gpill[data-goal="${cards[2]}"]').click(); 1`);
  await sleep(400);
  check("a tab shows its group", (await ev(`getComputedStyle(document.getElementById('g-${cards[2]}')).display`)) !== "none");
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
