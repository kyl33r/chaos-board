#!/usr/bin/env bun
// Real-browser keyboard test: starts a throwaway server on a temp DB, launches a Chromium-family
// browser headless, and sends real key events through the DevTools input pipeline (not synthetic
// DOM events). Asserts j, Enter, Esc, /, Ctrl-K and ? each take effect.
// Usage: bun scripts/keys-e2e.ts [browser-binary]   (default: CHAOS_BROWSER, then common install paths)
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { UI_ONLY } from "../test/ui-only";
import { tmpdir } from "node:os";

const CANDIDATES = [
  process.argv[2], process.env.CHAOS_BROWSER,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/chromium", "/usr/bin/google-chrome",
].filter(Boolean) as string[];
const BROWSER = CANDIDATES.find((p) => existsSync(p));
if (!BROWSER) { console.error("no Chromium-family browser found; pass its path"); process.exit(2); }

// A free port, never the live board's (test/ports.test.ts guards this).
const PORT = (() => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; })(), CDP = 9333;
const dir = mkdtempSync(`${tmpdir()}/chaos-keys-`);
// CHAOS_CLAUDE_DIR isolates the test board from this machine's real agent sessions and panes.
const env = { ...process.env, CHAOS_DB: `${dir}/board.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_CLAUDE_DIR: dir, CHAOS_PORT: String(PORT), CHAOS_PARENT_PID: String(process.pid) }; // the server dies with this run
for (const k of Object.keys(env)) if (/^(FOCUS_|OM_PANE$|CMUX_)/.test(k)) delete (env as any)[k];
const cli = (args: string[]) => Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, ...args], { env });
cli(["table", "new", "Roadmap"]);
cli(["item", "add", "Roadmap", "first item"]);
cli(["item", "add", "Roadmap", "second item"]);
cli(["item", "add", "Roadmap", "item with many long tags", "--note", "a brief that should stay readable at any width"]);
cli(["item", "tag", "3", Array.from({ length: 15 }, (_, n) => `+long-topic-name-${String(n).padStart(2, "0")}`).join(" ")]);
// Synthetic denied tool calls for /approvals (docs/permissions.md): a risky push, a long command, a wide Write diff.
{
  const t = Date.now() - 120_000; // inside the 10-minute grace, so the closed-session rule leaves them new
  let k = 0;
  const pair = (name: string, input: object, text: string) => {
    const id = `toolu_e2e${++k}`, at = new Date(t + k * 1000).toISOString();
    return JSON.stringify({ type: "assistant", cwd: dir, timestamp: at, message: { content: [{ type: "tool_use", id, name, input }] } }) + "\n"
      + JSON.stringify({ type: "user", timestamp: at, message: { content: [{ type: "tool_result", tool_use_id: id, content: text, is_error: true }] } }) + "\n";
  };
  const no = "Permission for this action has been denied by the auto mode classifier. Reason: synthetic.";
  mkdirSync(`${dir}/projects/p`, { recursive: true });
  writeFileSync(`${dir}/projects/p/s-e2e.jsonl`,
    pair("Bash", { command: "git push origin main", description: "Push" }, no)
    + pair("Bash", { command: `bun run build -- ${"--flag value ".repeat(24)}`, description: "A long command that must wrap" }, no)
    + pair("Write", { file_path: `${dir}/notes.md`, content: `${"a wide line ".repeat(40)}\nsecond line\n` }, "Blocked by the PreToolUse hook: denied"));
}
const server = Bun.spawn(["bun", `${import.meta.dir}/../cli.ts`, "serve"], { env, stdout: "ignore", stderr: "ignore" });
const browser = Bun.spawn([BROWSER, "--headless=new", `--remote-debugging-port=${CDP}`, `--user-data-dir=${dir}/profile`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdout: "ignore", stderr: "ignore" });

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(f: () => Promise<T | undefined>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { try { const v = await f(); if (v) return v; } catch {} if (Date.now() > end) throw new Error("timed out"); await sleep(150); }
}

let ws: WebSocket, seq = 0;
const pending = new Map<number, (v: any) => void>();
function send(method: string, params: object = {}): Promise<any> {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params }));
  return new Promise((r) => pending.set(id, r));
}
const evaluate = async (expr: string) => (await send("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true })).result?.result?.value;

const KEYS: Record<string, { key: string; code: string; vk: number; text?: string; shift?: boolean }> = {
  j: { key: "j", code: "KeyJ", vk: 74, text: "j" },
  Enter: { key: "Enter", code: "Enter", vk: 13, text: "\r" },
  Escape: { key: "Escape", code: "Escape", vk: 27 },
  "/": { key: "/", code: "Slash", vk: 191, text: "/" },
  "?": { key: "?", code: "Slash", vk: 191, text: "?", shift: true },
  k: { key: "k", code: "KeyK", vk: 75, text: "k" },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", vk: 39 },
};
async function press(name: string, mods: { ctrl?: boolean } = {}) {
  const k = KEYS[name];
  const modifiers = (mods.ctrl ? 2 : 0) | (k.shift ? 8 : 0);
  const base = { key: k.key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk, modifiers };
  await send("Input.dispatchKeyEvent", { type: mods.ctrl || !k.text ? "rawKeyDown" : "keyDown", ...base, ...(k.text && !mods.ctrl ? { text: k.text } : {}) });
  await send("Input.dispatchKeyEvent", { type: "keyUp", ...base });
  await sleep(250);
}

const results: [string, boolean][] = [];
const check = async (label: string, expr: string) => { const ok = !!(await evaluate(expr)); results.push([label, ok]); console.log(`${ok ? "ok  " : "FAIL"} ${label}`); };

try {
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/state`)).ok);
  const target = await until(async () => {
    const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
    return list.find((t: any) => t.type === "page");
  });
  ws = new WebSocket(target.webSocketDebuggerUrl);
  ws.onmessage = (m) => {
    const d = JSON.parse(String(m.data));
    if (process.env.NETLOG && d.method?.startsWith("Network.") && JSON.stringify(d.params).includes("/api/detail")) console.log("NET", d.method, d.params.request?.url ?? "", d.params.errorText ?? "", d.params.blockedReason ?? "");
    pending.get(d.id)?.(d); pending.delete(d.id);
  };
  await new Promise((r) => (ws.onopen = r));
  await send("Page.enable");
  if (process.env.NETLOG) await send("Network.enable");
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
  await until(async () => (await evaluate("document.querySelectorAll('.item').length")) >= 2);

  // First run: the start guide opens on a fresh board; Esc skips it and the skip persists.
  await until(async () => (await evaluate("!!document.querySelector('#tour .tour-spot')?.dataset.for")) === true);
  await check("start guide opens on a fresh board at step 1 (the ? button)", "document.querySelector('#tour .tour-spot').dataset.for === '#help-btn' && /^1 \\/ /.test(document.querySelector('#tour .tour-count').textContent)");
  await check("every guide step's target exists on the board", "['#help-btn', '#nav', '.item .st', '.item > .title', '#filterrow', '#filterbar select', '.item .cta', '#search-btn'].every((s) => document.querySelector(s))");
  await press("Escape");
  await sleep(400);
  await check("Esc skips the guide", "!document.getElementById('tour')");
  await check("the skip is stored (onboarding.done)", "fetch('/api/state').then((r) => r.json()).then((s) => s.prefs.onboarding_done === true)");

  await press("j");
  await check("j selects a row", "!!document.querySelector('.item.sel')");
  await press("Enter");
  await check("Enter opens the drawer", "document.getElementById('drawer').classList.contains('open')");
  await press("Escape");
  await check("Esc closes the drawer", "!document.getElementById('drawer').classList.contains('open')");
  await press("/");
  await check("/ opens search", "document.getElementById('palette').classList.contains('open')");
  await press("Escape");
  await check("Esc closes search", "!document.getElementById('palette').classList.contains('open')");
  await press("k", { ctrl: true });
  await check("Ctrl-K opens search", "document.getElementById('palette').classList.contains('open')");
  await press("Escape");
  await press("?");
  await check("? opens help", "document.getElementById('help').classList.contains('open')");
  await check("? help starts with Play start guide and the legend", "document.querySelector('#help .hbody').firstElementChild.classList.contains('hplay') && document.querySelector('#help .hbody').children[1].classList.contains('hlegend') && document.querySelectorAll('#help .hlegend .lrow .st').length >= 7");
  await evaluate("document.querySelector('#help .hplay button').click()");
  await sleep(500);
  await check("Play start guide closes help and highlights step 1's target", "!document.getElementById('help').classList.contains('open') && document.querySelector('#tour .tour-spot').dataset.for === '#help-btn'");
  await press("ArrowRight");
  await check("→ moves to step 2", "/^2 \\/ /.test(document.querySelector('#tour .tour-count').textContent)");
  for (const width of [360, 640]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await until(async () => (await evaluate("innerWidth")) === width);
    await evaluate("dispatchEvent(new Event('resize'))");
    await sleep(300);
    await check(`${width}px: the guide card fits the viewport`, "(() => { const b = document.querySelector('#tour .tour-card').getBoundingClientRect(); return b.left >= 0 && b.right <= innerWidth && document.documentElement.scrollWidth <= innerWidth; })()");
  }
  await send("Emulation.clearDeviceMetricsOverride");
  await press("Escape");
  await check("every status icon on rows has a tooltip and aria-label", "[...document.querySelectorAll('.item .st')].every((e) => e.title && e.getAttribute('aria-label'))");

  // Layout: 15 long tags stay at 2 pill lines plus "+N", and titles stay readable, at 360 px and at 640 px (200% zoom at 1280).
  for (const width of [360, 640, 1440]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    // DevTools viewport emulation fires no resize event (a real window resize or zoom does), so send the one a window would.
    await until(async () => (await evaluate("innerWidth")) === width);
    await sleep(200);
    await evaluate("dispatchEvent(new Event('resize'))");
    await sleep(500);
    await check(`${width}px: no horizontal overflow`, "document.documentElement.scrollWidth <= innerWidth");
    await check(`${width}px: 15 tags clamp to 2 lines + "+N"`, `(() => { const row = [...document.querySelectorAll('.item')].find((r) => r.querySelector('.title').textContent.includes('many long tags')); const vis = [...row.querySelectorAll('.tagpills .tag:not(.more)')].filter((p) => !p.hidden); const more = row.querySelector('.tagpills .more'); const tops = new Set([...vis, more].map((p) => p.offsetTop)); return more && more.textContent.startsWith('+') && tops.size <= 2; })()`);
    if (process.env.DEBUG) console.log(await evaluate(`(() => { const row = [...document.querySelectorAll('.item')].find((r) => r.querySelector('.title').textContent.includes('many long tags')); const p = [...row.querySelectorAll('.tagpills .tag')]; return JSON.stringify({ n: p.length, hidden: p.filter((x) => x.hidden).length, tops: [...new Set(p.filter((x) => !x.hidden).map((x) => x.offsetTop))], more: row.querySelector('.more')?.textContent }); })()`));
    await check(`${width}px: every title is visible and at least a line tall`, "[...document.querySelectorAll('.item > .title')].every((t) => { const b = t.getBoundingClientRect(); return b.width >= Math.min(160, innerWidth * 0.4) && b.height >= 12; })");
  }

  // ---- status chips: filter every visible table (Work included), counts, collapse, done ----
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
  await until(async () => (await evaluate("document.querySelectorAll('.item').length")) >= 2);
  await check("the nav carries no state counts", "!document.getElementById('pcounts') && !document.querySelector('header .hcount')");
  await check("the stamp says when the data was updated and whether live sync is on", "/updated \\d/.test(document.getElementById('clock').textContent) && /last refreshed/.test(document.getElementById('clock').title)");
  await check("the filter bar's status chips show the Board's counts", "document.querySelectorAll('#filterrow .fchip').length === 6 && [...document.querySelectorAll('#filterrow .fchip b')].every((b) => /^\\d+$/.test(b.textContent))");
  await evaluate("document.querySelector('#filterrow .fchip.st-running').click()");
  await sleep(300);
  await check("a status chip filters every table: none running, so each collapses to 0 of N match", "/is:running/.test(Filter.query()) && [...document.querySelectorAll('#focus > .table')].every((t) => t.classList.contains('collapsed') && / of \\d+ match/.test(t.querySelector('.count').textContent))");
  await evaluate("Filter.setFilter(''); op('item.done', { id: 2, on: true })");
  await sleep(800);
  await evaluate("document.querySelector('#filterrow .fchip.st-done').click()");
  await sleep(400);
  await check("is:done shows a table's recently finished items", "[...document.querySelectorAll('.item .title')].some((t) => t.textContent === 'second item')");
  await evaluate("Filter.setFilter(''); op('item.done', { id: 2, on: false })");
  await sleep(500);

  // ---- views: list, columns (by table and by tag), split; large screens and narrow ----
  for (const [path, label] of [["/board", "list"], ["/board?view=columns", "columns"], ["/board?view=columns&group=tag", "columns by tag"], ["/board?view=split", "split"]] as const)
    for (const width of [360, 1920, 2560, 3440]) {
      await send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
      await send("Page.navigate", { url: `http://127.0.0.1:${PORT}${path}` });
      await until(async () => (await evaluate("document.querySelectorAll('.item').length")) >= 2 && (await evaluate("innerWidth")) === width);
      await sleep(400);
      await check(`${label} @ ${width}px: no page overflow, titles readable`, "document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.item > .title')].filter((t) => t.getBoundingClientRect().width > 0).every((t) => { const b = t.getBoundingClientRect(); return b.width >= Math.min(160, innerWidth * 0.4) && b.height >= 12; })");
    }
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/board?view=split` });
  await until(async () => (await evaluate("document.querySelectorAll('.item').length")) >= 2);
  await sleep(500);
  await check("split: the drawer is open and stays open on Esc", "document.getElementById('drawer').classList.contains('open')");
  await press("j");
  await sleep(400);
  await check("split: j moves the selection and the pinned drawer follows", "drawerFor === selEntry()?.id");
  // A pop-out is a fresh window: drop this tab's connections first (many navigations leave live streams draining).
  await send("Page.navigate", { url: "about:blank" });
  await sleep(800);
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/item/1` });
  await until(async () => (await evaluate("location.pathname")) === "/item/1").catch(async () => { throw new Error("item page: still at " + (await evaluate("location.pathname"))); });
  await until(async () => (await evaluate("!!document.querySelector('#drawer h2')")) === true, 20_000).catch(async () => {
    if (process.env.NETLOG) {
      const t0 = Date.now();
      const r = await fetch(`http://127.0.0.1:${PORT}/api/detail?item=1`, { signal: AbortSignal.timeout(5000) }).then((x) => `${x.status} in ${Date.now() - t0}ms`).catch((e) => `node fetch: ${e.name} after ${Date.now() - t0}ms`);
      const st = await fetch(`http://127.0.0.1:${PORT}/api/state`, { signal: AbortSignal.timeout(5000) }).then((x) => `state ${x.status}`).catch((e) => `state ${e.name}`);
      console.log("SRV", r, st);
    } throw new Error("item page: no title; drawer html " + (await evaluate("document.getElementById('drawer').innerHTML.length + ' solo=' + document.documentElement.dataset.solo + ' S=' + !!S + ' res=' + JSON.stringify(performance.getEntriesByType('resource').filter((e) => e.name.includes('/api/')).map((e) => e.name.replace(location.origin, '') + ':' + Math.round(e.duration))) + ' live=' + (live?.readyState)"))); });
  await check("/item/1 is the item's own page", "document.documentElement.dataset.solo === 'item' && document.querySelector('#drawer h2').textContent === 'first item'");
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/board?table=Roadmap&view=columns` });
  await until(async () => (await evaluate("document.querySelectorAll('#focus > .table').length")) >= 1);
  await check("?table= scopes the board to one table", "[...document.querySelectorAll('#focus > .table .tname')].map((t) => t.textContent).join() === 'Roadmap'");
  await check("one live stream for all windows: this tab holds the chaos-live lock", "navigator.locks.query().then((q) => q.held.some((l) => l.name === 'chaos-live'))");
  await check("pop-out URLs carry the view", "viewUrl({ table: 'Roadmap' }).includes('table=Roadmap') && viewUrl().includes('view=columns')");
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
  await until(async () => (await evaluate("document.querySelectorAll('.item').length")) >= 2);

  // ---- Approvals page: Your choice + Permission denied, key 5 opens it, no overflow at 360 px and 200% zoom (640 px at 1280) ----
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
  await until(async () => (await evaluate("document.querySelectorAll('.item').length")) >= 2);
  await evaluate("op('item.add', { table: 'Work', title: 'choose a colour', needs_you: true })");
  await evaluate("op('item.add', { table: 'Work', title: 'unpublish the bad version', needs_you: true, owner_runs: true, ask: 'run: `pkg unpublish x@1`' })");
  await sleep(400);
  await check("the Approvals nav link's badge counts your choices plus new denied calls, red for a risky one", "(async () => { await refreshNeedsBadge(); const b = document.getElementById('needs-badge'); const n = (await (await fetch('/api/needs?since=')).json()).total; return n >= 1 && !b.hidden && b.textContent === String(n + 3) && b.classList.contains('risky'); })()");
  await evaluate("document.querySelector('main.page:not([hidden])').focus()");
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "6", code: "Digit6", windowsVirtualKeyCode: 54, text: "6" });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "6", code: "Digit6", windowsVirtualKeyCode: 54 });
  await sleep(300);
  await check("6 opens Approvals", "location.pathname === '/approvals' && !document.getElementById('page-approvals').hidden");
  await until(async () => (await evaluate("document.querySelectorAll('.needs .nrow').length")) >= 1 && (await evaluate("document.querySelectorAll('.needs .drow').length")) === 3);
  await check("an owner-run row: 'run it yourself', 📋 Copy command and Open terminal, no ✓", "(() => { const r = [...document.querySelectorAll('.nchoice .nrow')].find((x) => x.textContent.includes('unpublish the bad version')); return !!r && /run it yourself/.test(r.textContent) && [...r.querySelectorAll('button')].some((b) => b.textContent === '📋 Copy command') && !!r.querySelector('button[data-act=terminal]:not(.off)') && !r.querySelector('button[data-act=approve]'); })()");
  await check("Approvals: Permission denied on the left, Your choice on the right, the left focused first", "(() => { const l = document.querySelector('.ndenied').getBoundingClientRect(), r = document.querySelector('.nchoice').getBoundingClientRect(); return l.right <= r.left && /Permission denied/.test(document.querySelector('.ndenied h2').textContent) && /Your choice/.test(document.querySelector('.nchoice .tname').textContent) && [...document.querySelectorAll('.nchoice .item > .title')].some((t) => t.textContent.includes('choose a colour')) && document.querySelector('.ndenied').classList.contains('focused') && !document.querySelector('.ntable').classList.contains('focused'); })()");
  for (const key of ["]", "j"]) {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, text: key });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key });
    await sleep(100);
  }
  await check("] focuses the right table (Your choice), j moves inside it", "document.querySelector('.ntable').classList.contains('focused') && !document.querySelector('.ndenied').classList.contains('focused') && document.querySelectorAll('.nrow.sel').length === 1");
  for (const key of ["[", "j"]) {
    await send("Input.dispatchKeyEvent", { type: "keyDown", key, text: key });
    await send("Input.dispatchKeyEvent", { type: "keyUp", key });
    await sleep(100);
  }
  await check("[ focuses the left table (Permission denied), j moves inside it", "document.querySelector('.ndenied').classList.contains('focused') && !document.querySelector('.ntable').classList.contains('focused') && document.querySelectorAll('.drow.sel').length === 1 && !document.querySelector('.nrow.sel')");
  await check("? help lists the Approvals keys", "/Permission denied/.test([...document.querySelectorAll('#help h3')].find((x) => x.textContent === 'Approvals')?.nextElementSibling.textContent ?? '')");
  await check("each table keeps its own sort; filters (text included) live only in the bar under the nav", `!!document.querySelector('.ntable select[aria-label="Sort your choices"]') && !!document.querySelector('.denied select[aria-label="Sort denied calls"]') && !document.querySelector('.ntable .ntext') && ![...document.querySelectorAll('.denied .dfilter')].some((l) => /^(Pane|Risk|Time)/.test(l.textContent.trim()))`);
  await check("every Your choice row can be selected, whatever its pane", "[...document.querySelectorAll('.nchoice .nrow input[type=checkbox]')].length >= 1 && ![...document.querySelectorAll('.nchoice .nrow input[type=checkbox]')].some((b) => b.disabled)");
  await evaluate("[...document.querySelectorAll('.nchoice .nrow input[type=checkbox]')].forEach((b) => b.click()); 1");
  await sleep(200);
  await evaluate("document.querySelector('.nchoice .nrow .title').click(); 1");
  await until(async () => !!(await evaluate("document.querySelector('#drawer.open .dhead h2') !== null")));
  await check("clicking a Your choice row's title opens the shared drawer", "document.querySelector('#drawer').classList.contains('open') && !!document.querySelector('#drawer .dhead h2')?.textContent");
  await evaluate("closeDrawer(); drawerFor = null; 1");
  await evaluate("document.querySelector('.ndenied .drow .dbtn').click(); 1");
  await until(async () => !!(await evaluate("/denied/.test(document.querySelector('#drawer.open .dhead h2')?.textContent ?? '')")));
  await check("ⓘ on a denied row opens the drawer with its call, reason, retries, session and history", "(() => { const d = document.querySelector('#drawer'); return d.classList.contains('open') && !!d.querySelector('pre.dcmd') && /Reason/.test(d.textContent) && /Retries/.test(d.textContent) && /Session/.test(d.textContent) && /History/.test(d.textContent); })()");
  await evaluate("closeDrawer(); 1");
  await evaluate("(() => { const b = [...document.querySelectorAll('.nchoice .nrow button.off')][0]; b.click(); return 1; })()");
  await sleep(150);
  await check("a refused button says why on its own row (not a toast)", "(() => { const f = document.querySelector('.nchoice .nrow .rflash.err'); return !!f && /✗/.test(f.textContent) && !document.querySelector('#toast .t'); })()");
  await evaluate("toast('top check'); 1");
  await check("toasts stack at the top center, just under the sticky nav and filter bar, and let clicks through", "(() => { const t = document.querySelector('#toast .t').getBoundingClientRect(), top = document.getElementById('top').getBoundingClientRect(); const box = getComputedStyle(document.getElementById('toast')); return t.top >= top.bottom && t.top < top.bottom + 40 && Math.abs((t.left + t.right) / 2 - innerWidth / 2) < 4 && box.pointerEvents === 'none'; })()");
  await check("the selection bar counts each action: ✓, ✗ and Done, no Continue or Yes/No", "(() => { const bar = document.querySelector('.nbulk'); return !!bar && /selected/.test(bar.textContent) && !!bar.querySelector('[data-act=approve]') && !!bar.querySelector('[data-act=trash]') && !bar.querySelector('[data-act=submit]') && !!bar.querySelector('[data-act=done]') && !/LGTM|Yes|No\\b/.test(bar.textContent) && !/Continue/.test(document.querySelector('.nchoice').textContent); })()");
  await evaluate("document.querySelector('.nbulk button[aria-label=\"Clear the selection\"]').click(); 1");
  await check("/denied redirects to /approvals", "(async () => (await fetch('/denied', { redirect: 'manual' })).status === 301 || new URL((await fetch('/denied')).url).pathname === '/approvals')()");
  for (const width of [360, 640, 1440]) {
    await send("Emulation.setDeviceMetricsOverride", { width, height: 900, deviceScaleFactor: 1, mobile: false });
    await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/approvals` });
    await until(async () => (await evaluate("document.querySelectorAll('.denied .drow').length")) === 3 && (await evaluate("innerWidth")) === width);
    await evaluate("[...document.querySelectorAll('.dbar .dfilter')].find((l) => /all shown/.test(l.textContent)).querySelector('input').click(); 1");
    await sleep(200);
    if (process.env.DEBUG) console.log(await evaluate("JSON.stringify({ risky: document.querySelectorAll('.denied .drow.risky .drisk').length, h3: document.querySelector('.dreview h3')?.textContent, dis: document.querySelector('.dreview .dacts button')?.disabled, sel: [...document.querySelectorAll('.dsel')].map((x) => x.checked) })"));
    if (width <= 640) await check(`/approvals @ ${width}px: the tables stack, Permission denied first`, "document.querySelector('.ndenied').getBoundingClientRect().bottom <= document.querySelector('.nchoice').getBoundingClientRect().top + 1");
    await check(`/approvals @ ${width}px: 3 denied rows grouped by pane, risky one labelled red, ticking all offers Send 3 (no batches)`, "document.querySelectorAll('.denied .drow.risky .drisk').length === 1 && [...document.querySelectorAll('.dbar button')].some((b) => b.textContent === 'Send 3' && !b.disabled) && !document.querySelector('.dreview')");
    await check(`/approvals @ ${width}px: no horizontal overflow`, "document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.needs *')].every((e) => { const b = e.getBoundingClientRect(); return !b.width || b.right <= innerWidth + 1 || e.closest('.ddiff, .dcmd'); })");
  }
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
  await until(async () => (await evaluate("document.querySelectorAll('.item').length")) >= 2);

  // ---- Schedules (page 6): key 6 opens it; this Mac is a source; read-only; fits at 360 px ----
  await evaluate("document.querySelector('main.page:not([hidden])').focus()");
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "7", code: "Digit7", windowsVirtualKeyCode: 55, text: "7" });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "7", code: "Digit7", windowsVirtualKeyCode: 55 });
  await until(async () => !!(await evaluate("/this Mac/.test(document.querySelector('.schedules .ssources')?.textContent ?? '')")));
  await check("7 opens Schedules: result chips, this Mac as a source, a table or an empty note, nothing editable", "location.pathname === '/schedules' && !document.getElementById('page-schedules').hidden && document.querySelectorAll('.schedules .schip').length === 5 && /this Mac/.test(document.querySelector('.schedules .ssources').textContent) && !!(document.querySelector('.schedules .stable') || /No schedules|Nothing matches/.test(document.querySelector('.schedules').textContent)) && !document.querySelector('.schedules input, .schedules textarea')");
  await send("Emulation.setDeviceMetricsOverride", { width: 360, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(200);
  await check("Schedules @ 360px: no page overflow", "document.documentElement.scrollWidth <= innerWidth");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  // ---- 2: Focus: goals with progress and their steps in order, each saying what it contributes ----
  await evaluate(`(async () => {
    const g = (await op('item.add', { table: 'Roadmap', title: 'Ship demo 9', kind: 'goal', note: 'the demo runs end to end' }, { quiet: true })).result.item.id;
    const add = async (title, contributes, more = {}) => { const id = (await op('item.add', { table: 'Roadmap', title, ...more }, { quiet: true })).result.item.id; await op('goal.link', { goal: g, item: id, contributes }, { quiet: true }); return id; };
    const a = await add('merge the fix', 'a green build');
    await add('say go for the run', 'the owner says go', { needs_you: true });
    const rel = await add('cut the release', 'what the demo pins');
    await op('item.report', { id: rel, text: 'tagged v1.2, building' }, { quiet: true });
    await op('item.done', { id: a, evidence: 'MR !1 merged' }, { quiet: true });
    return 1;
  })()`);
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "2", code: "Digit2", windowsVirtualKeyCode: 50, text: "2" });
  await send("Input.dispatchKeyEvent", { type: "keyUp", key: "2", code: "Digit2", windowsVirtualKeyCode: 50 });
  await until(async () => (await evaluate("location.pathname === '/focus' && /Ship demo 9/.test(document.querySelector('.goals')?.textContent ?? '')")));
  await check("2 opens Focus: the goal, 1 of 3 done, its progress bar", "(() => { const g = [...document.querySelectorAll('.goals .goal')].find((x) => /Ship demo 9/.test(x.textContent)); return !!g && /1 of 3 done/.test(g.querySelector('.gcount').textContent) && g.querySelector('.gbar').getAttribute('aria-valuenow') === '33'; })()");
  await check("its steps in order (done, needs you, unowned: their run states), each with what it contributes", "(() => { const g = [...document.querySelectorAll('.goals .goal')].find((x) => /Ship demo 9/.test(x.textContent)); const st = [...g.querySelectorAll('.gstep')]; return st.map((x) => x.className.match(/s-(\\w+)/)[1]).join() === 'done,needs,unowned' && /MR !1 merged/.test(st[0].textContent) && st.map((x) => x.querySelector('.gcontrib').textContent).join('|') === 'a green build|the owner says go|what the demo pins'; })()");
  await check("open steps have ✓, ✗ and the reply box; the done step has none", "(() => { const g = [...document.querySelectorAll('.goals .goal')].find((x) => /Ship demo 9/.test(x.textContent)); const st = [...g.querySelectorAll('.gstep')]; return !st[0].querySelector('.cta button, .cta input') && st.slice(1).every((x) => x.querySelector('[data-act=approve]') && x.querySelector('[data-act=trash]') && x.querySelector('.nreply')); })()");
  await check("a step shows its latest report with its age", "/📝 \\d+s ago.*tagged v1.2, building/.test([...document.querySelectorAll('.goals .gstep')].find((x) => /cut the release/.test(x.textContent))?.querySelector('.rreport')?.textContent ?? '')");
  await check("Focus: the status pills apply and count its steps", "(() => { const c = document.querySelector('#filterrow [data-status=done]'); return !!c && !/doesn't apply/.test(c.title) && Number(c.querySelector('b')?.textContent) >= 1; })()");
  await evaluate("document.querySelector('#filterrow [data-status=needs]').click(); 1");
  await sleep(400);
  await check("Focus: clicking needs you shows only the steps waiting on you", "(() => { const g = [...document.querySelectorAll('.goals .goal')].find((x) => /Ship demo 9/.test(x.textContent)); return !!g && [...g.querySelectorAll('.gstep')].map((x) => x.className.match(/s-(\\w+)/)[1]).join() === 'needs'; })()");
  await evaluate("document.querySelector('#filterrow [data-status=needs]').click(); 1");
  await sleep(300);
  // Focus follows live changes like the Board: a step archived from the drawer leaves at once (it used to wait for the 30 s reload).
  await evaluate("[...document.querySelectorAll('.goals .gstep')].find((x) => /cut the release/.test(x.textContent)).querySelector('.brief').click(); 1");
  await until(async () => (await evaluate("document.querySelector('#drawer h2')?.textContent === 'cut the release' && !!document.querySelector('#drawer [data-act=archive]:not(.off)')")));
  await evaluate("document.querySelector('#drawer [data-act=archive]').click(); 1");
  {
    const t0 = Date.now(); let gone = false;
    while (Date.now() - t0 < 2000) { if (!(await evaluate("[...document.querySelectorAll('.goals .gstep')].some((x) => /cut the release/.test(x.textContent))"))) { gone = true; break; } await sleep(100); }
    await check("Focus: a step archived from the drawer leaves within 2 s", gone ? "true" : "false");
  }
  await evaluate("closeDrawer(); op('trash', {}, { quiet: true, refresh: false }).then(() => 1); 1");
  await evaluate("(async () => { const r = await op('trash', {}, { quiet: true, refresh: false }); const it = r.result.archived.find((x) => x.title === 'cut the release'); if (it) await op('item.restore', { id: it.id }, { quiet: true }); })(); 1");
  await until(async () => (await evaluate("[...document.querySelectorAll('.goals .gstep')].some((x) => /cut the release/.test(x.textContent))")), 3000).catch(() => {});
  await check("Focus: and a restore from elsewhere brings it back within a few seconds", "[...document.querySelectorAll('.goals .gstep')].some((x) => /cut the release/.test(x.textContent))");
  await check("the goal is not a Board row", "fetch('/api/state').then((r) => r.text()).then((t) => !t.includes('Ship demo 9'))");
  // The Row owns click-to-open: a goal, a step (with its actions) open the shared drawer on Focus.
  const drawerOn = async (title: string) => until(async () => (await evaluate(`document.getElementById('drawer').classList.contains('open') && document.querySelector('#drawer h2')?.textContent === ${JSON.stringify(title)}`)), 5000).then(() => true).catch(() => false);
  await evaluate("[...document.querySelectorAll('.goals .goal')].find((x) => /Ship demo 9/.test(x.textContent)).querySelector('.ghead h3').click(); 1");
  await check("Focus: clicking a goal opens the drawer on it", await drawerOn("Ship demo 9") ? "true" : "false");
  await evaluate("closeDrawer(); [...document.querySelectorAll('.goals .gstep')].find((x) => /cut the release/.test(x.textContent)).querySelector('.brief').click(); 1");
  await check("Focus: clicking a step opens the drawer on it, with its actions", await drawerOn("cut the release") ? "!!document.querySelector('#drawer [data-act=approve]:not(.off)')" : "false");
  await evaluate("closeDrawer(); 1");
  await send("Emulation.setDeviceMetricsOverride", { width: 360, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(300);
  await check("360px: Focus fits the viewport", "document.documentElement.scrollWidth <= innerWidth");
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

  await evaluate("showPage('board', true); 1");

  // ---- one filter for every page: each field set on one page holds on every other ----
  await evaluate("showPage('board', true); Filter.setFilter('is:queued tag:long-topic-name-00 pane:nobody pstate:idle since:7d risk:any words'); 1");
  await sleep(300);
  const want = "is:queued tag:long-topic-name-00 pane:nobody pstate:idle since:7d risk:any words";
  await check("the filter bar sits right under the nav, sticky with it; the Board has no filter controls of its own", "(() => { const n = document.querySelector('header').getBoundingClientRect(), b = document.getElementById('filterrow').getBoundingClientRect(); return Math.abs(b.top - n.bottom) <= 1 && getComputedStyle(document.getElementById('top')).position === 'sticky' && !document.querySelector('#filterbar input, .statusrow, main .tagfilter'); })()");
  for (const pg of ["stats", "compute", "approvals", "secrets", "settings", "board"]) {
    await evaluate(`showPage('${pg}', true); 1`);
    await until(async () => (await evaluate(`location.pathname === '${pg === "board" ? "/board" : `/${pg}`}' || (${pg === "board"} && location.pathname === '/')`)));
    await sleep(200);
    await check(`${pg}: every filter is still set (URL, and each control the page shows)`, `new URL(location.href).searchParams.get('f') === ${JSON.stringify(want)} && (!document.getElementById('filter-input') || document.getElementById('filter-input').value === ${JSON.stringify(want)}) && (!document.querySelector('#filterrow .tf-chip, #filterrow select[aria-label="Add a tag"]') || document.querySelectorAll('#filterrow .tf-chip').length === 1) && (!document.querySelector('#filterrow .fstatus') || document.querySelector('#filterrow .fchip.st-queued').classList.contains('on'))`);
  }
  await evaluate("showPage('secrets', true); 1");
  await sleep(200);
  await check("Secrets: no filter applies, so there is no bar (the filter stays set in the URL)", "document.getElementById('filterrow').hidden && getComputedStyle(document.getElementById('filterrow')).display === 'none' && !!new URL(location.href).searchParams.get('f')");
  await evaluate("op('settings.set', { key: 'compute.host_ssh', value: JSON.stringify({ alpha: 'alpha.example' }) }, { quiet: true, refresh: false }).then(() => op('secrets.need', { name: 'DEMO_KEY', host: 'alpha', path: '~/svc/demo.env' }, { quiet: true, refresh: false })).then(() => { showPage('board', true); showPage('secrets', true); }); 1");
  await until(async () => (await evaluate("!!document.querySelector('.secrets .central tr[data-name=DEMO_KEY]')")), 5000).catch(() => {});
  await check("Secrets: Central lists where each goes and how it stands, with copy-the-command buttons", "(() => { const r = document.querySelector('.secrets .central tr[data-name=DEMO_KEY]'); return !!r && /alpha/.test(r.textContent) && /never pushed/.test(r.textContent) && /not set/.test(r.textContent) && [...r.querySelectorAll('button')].map((b) => b.title).join('|') === 'Copy: chaos secrets set DEMO_KEY|Copy: chaos secrets push DEMO_KEY|Copy: chaos secrets verify DEMO_KEY'; })()");
  await check("Secrets: the page has no field that could take a value", "!document.querySelector('.secrets input[type=password], .secrets textarea, .secrets .central input')");
  await evaluate("showPage('compute', true); 1");
  await sleep(200);
  await check("Compute: only tags, pane, pane state and time show; no text box, status or risk", "!document.getElementById('filter-input') && !document.querySelector('#filterrow .fstatus') && !!document.querySelector('#filterrow .fgroup') && [...document.querySelectorAll('#filterrow select[aria-label]')].map((s) => s.getAttribute('aria-label')).join() === 'Add a tag,Pane state,Pane,Time'");
  await evaluate("showPage('board', true); 1");
  await sleep(200);
  await evaluate("[...document.querySelectorAll('#filterrow button')].find((b) => b.textContent === 'clear all').click(); 1");
  await sleep(300);
  await check("clear all clears every filter, on every page at once", "Filter.query() === '' && !new URL(location.href).searchParams.get('f') && document.querySelectorAll('#focus > .table.collapsed').length === 0");
  await evaluate("document.querySelector('.item .tagpills a[data-filter-link]')?.click(); 1");
  await sleep(300);
  await check("clicking a tag on a row filters by it (a link the filter module sets in place)", "/^tag:/.test(Filter.query()) && location.pathname !== '/stats'");
  await evaluate("Filter.setFilter(''); 1");
  await sleep(200);

  // ---- the drawer: reports (newest first) and inline docs, rendered without raw HTML ----
  await evaluate("op('item.report', { id: 1, text: 'first report' }).then(() => op('item.report', { id: 1, text: 'second report' })); 1");
  await sleep(500);
  await evaluate("select({ type: 'item', id: 1 }); openDrawer(); 1");
  await until(async () => (await evaluate("!!document.querySelector('#drawer .reports li')")));
  await evaluate("closeDrawer(); refresh(true); 1");
  await until(async () => (await evaluate("/second report/.test(document.querySelector('.item[data-id=\"1\"] .rreport')?.textContent ?? '')")), 5000).catch(() => {});
  await check("a Board row shows its latest report", "/📝 .*second report/.test(document.querySelector('.item[data-id=\"1\"] .rreport')?.textContent ?? '')");
  await evaluate("select({ type: 'item', id: 1 }); openDrawer(); 1");
  await until(async () => (await evaluate("document.querySelectorAll('#drawer .reports li').length === 2")), 5000).catch(() => {});
  await check("the drawer lists the item's reports, newest first", "[...document.querySelectorAll('#drawer .reports li')].map((l) => l.textContent.includes('second report') ? 2 : l.textContent.includes('first report') ? 1 : 0).join() === '2,1'");
  await check("markdown renders as elements, and HTML in a doc stays text", "(() => { const n = Markdown.render('# T\\n\\n<script>window.__x = 1</script> **bold** [l](javascript:alert(1))'); const box = document.createElement('div'); box.append(...n); return !box.querySelector('script') && !!box.querySelector('strong') && !box.querySelector('a') && box.textContent.includes('<script>'); })()");
  await evaluate("closeDrawer(); 1");

  // ---- an archived row leaves at once, even with the cursor in an (empty) reply box; typed text holds the refresh ----
  {
    const live = (id: number) => `!!document.querySelector('.item:not(.drow-deleted)[data-id="${id}"]')`;
    const goneWithin = async (id: number, ms: number) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (!(await evaluate(live(id)))) return true; await sleep(100); } return false; };
    const ids = await evaluate(`(async () => { const a = (await op('item.add', { table: 'Roadmap', title: 'archive me from elsewhere' }, { quiet: true })).result.item.id; const b = (await op('item.add', { table: 'Roadmap', title: 'archive me by click' }, { quiet: true })).result.item.id; const c = (await op('item.add', { table: 'Roadmap', title: 'keep typing here' }, { quiet: true })).result.item.id; await refresh(true); return [a, b, c]; })()`);
    const [a, b, c] = ids as number[];
    await until(async () => (await evaluate(live(c))));
    await evaluate(`document.querySelector('.item[data-id="${c}"] .nreply').focus(); 1`);
    await evaluate(`op('item.archive', { id: ${a} }, { quiet: true, refresh: false }); 1`); // a write from elsewhere: only live sync refreshes
    await check("a row archived elsewhere leaves the Board within 2 s while an empty reply box has the cursor", await goneWithin(a, 2000) ? "true" : "false");
    await evaluate(`document.querySelector('.item[data-id="${b}"] [data-act=trash]').click(); 1`);
    await check("a row's own ✗ removes it within 1 s, no forced refresh", await goneWithin(b, 1000) ? "true" : "false");
    await evaluate("document.querySelectorAll('#toast .t').forEach((t) => t.remove()); 1");
    await evaluate(`Promise.all([${a}, ${b}, ${c}].map((id) => op('item.restore', { id }, { quiet: true, refresh: false }).then(() => op('item.trash', { id }, { quiet: true, refresh: false })).then(() => op('item.purge', { id }, { quiet: true, refresh: false })))).then(() => refresh(true)); 1`);
    await sleep(800);
  }

  // ---- ✗ deletes: the row leaves every view, Undo in the top note restores it; so does Restore under Deleted ----
  const LIVE2 = `.item:not(.drow-deleted)[data-id="2"]`;
  await evaluate("select({ type: 'item', id: 2 }); openDrawer(); 1");
  await until(async () => (await evaluate("document.querySelector('#drawer h2')?.textContent === 'second item' && !!document.querySelector('#drawer [data-act=trash]')")));
  await check("the drawer offers ✓, ✗, Dismiss and Archive", "['approve', 'trash', 'dismiss', 'archive'].every((a) => document.querySelector(`#drawer [data-act=${a}]`)) && document.querySelector('#drawer [data-act=trash]').textContent === '✗'");
  await evaluate("document.querySelector('#drawer [data-act=trash]').click(); 1");
  await until(async () => (await evaluate("!!document.querySelector('#toast .undo')")));
  await evaluate("refresh(true); 1");
  await until(async () => (await evaluate(`!document.querySelector('${LIVE2}')`)));
  await check("✗ hides the row and says so at the top, with Undo", `!document.querySelector('${LIVE2}') && /deleted/.test(document.querySelector('#toast .t:last-child').textContent) && !document.getElementById('drawer').classList.contains('open')`);
  await until(async () => (await evaluate("/Deleted \\(1\\)/.test(document.querySelector('#deleted-board summary')?.textContent ?? '')")));
  await check("a collapsed Deleted (1) section at the bottom of the board lists it with Restore", "!document.querySelector('#deleted-board details').open && !!document.querySelector('#deleted-board .item[data-id=\"2\"] [data-act=restore]')");
  await evaluate("[...document.querySelectorAll('#toast .undo')].at(-1).click(); 1");
  await until(async () => (await evaluate(`!!document.querySelector('${LIVE2}')`)));
  await check("Undo restores it, and the Deleted section empties", "!document.querySelector('#deleted-board details')");
  await evaluate("op('item.trash', { id: 2 }).then(() => refresh(true)); 1");
  await until(async () => (await evaluate("!!document.querySelector('#deleted-board .item[data-id=\"2\"] [data-act=restore]')")));
  await evaluate("document.querySelector('#deleted-board details').open = true; document.querySelector('#deleted-board .item[data-id=\"2\"] [data-act=restore]').click(); 1");
  await until(async () => (await evaluate(`!!document.querySelector('${LIVE2}')`)));
  await check("Restore under Deleted brings it back", `!!document.querySelector('${LIVE2}')`);
  await evaluate("closeDrawer(); op('item.trash', { id: 3 }).then(() => refresh(true)); 1");
  await until(async () => (await evaluate("!!document.querySelector('#deleted-board .item[data-id=\"3\"]')")));
  await evaluate("document.querySelector('#deleted-board details').open = true; document.querySelector('#deleted-board .item[data-id=\"3\"] .title').click(); 1");
  await until(async () => (await evaluate("document.querySelector('#drawer h2')?.textContent === 'item with many long tags'")), 5000).catch(() => {});
  await check("Deleted section: clicking a row opens the drawer on it", "document.getElementById('drawer').classList.contains('open') && document.querySelector('#drawer h2')?.textContent === 'item with many long tags'");
  await evaluate("closeDrawer(); op('item.restore', { id: 3 }).then(() => refresh(true)); 1");
  await sleep(500);
  await evaluate("[...document.querySelectorAll('.item:not(.drow-deleted)')].find((r) => /first item/.test(r.textContent)).querySelector('.title').click(); 1");
  await until(async () => (await evaluate("document.querySelector('#drawer h2')?.textContent === 'first item'")), 5000).catch(() => {});
  await check("Board: clicking a row opens the drawer on it", "document.getElementById('drawer').classList.contains('open') && document.querySelector('#drawer h2')?.textContent === 'first item'");
  await evaluate("closeDrawer(); 1");

  // ---- a stale page token (the server restarted): the page fetches a fresh one and retries, silently ----
  await check("an action with a stale token still works: the page refreshes its token and retries", "(async () => { UI_TOKEN = 'stale-from-before-a-restart'; const d = (await (await fetch('/api/denials')).json()).denials[0]; const r = await Actions.run('dismiss', { kind: 'denial', id: d.id }); return !!r && UI_TOKEN !== 'stale-from-before-a-restart'; })()");
  await check("no UI text talks about the gate", "!/human only/i.test(document.body.innerText)");

  // ---- UI → CLI audit on the live DOM: every interactive element names a registry op or an allowlisted UI-only reason ----
  await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const ops: string[] = (await (await fetch(`http://127.0.0.1:${PORT}/api/ops`)).json()).ops;
  const allow = Object.keys(UI_ONLY);
  const COLLECT = `(() => { const sel = 'button, a[href], input:not([type=hidden]), select, textarea, [role=menuitem], [role=menuitemradio], .item, .hit, .pane[draggable]';
    return [...document.querySelectorAll(sel)].filter((e) => { const b = e.getBoundingClientRect(); return b.width > 0 && b.height > 0; })
      .map((e) => ({ op: e.getAttribute('data-op') || '', drag: e.getAttribute('data-drag-op') || '', tag: e.tagName.toLowerCase(), label: (e.getAttribute('aria-label') || e.getAttribute('title') || e.getAttribute('placeholder') || e.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60) })); })()`;
  const states: [string, string][] = [
    ["Board", "showPage('board', true); 1"],
    ["Board: row menu", "document.querySelector('.item .more-btn').click(); 1"],
    ["Board: drawer", "document.getElementById('rowmenu')?.remove(); select({ type: 'item', id: 1 }); openDrawer(); 1"],
    ["Search palette", "closeDrawer(); openPalette('tag:'); 1"],
    ["Help", "closePalette(); help.classList.add('open'); 1"],
    ["Tag menu (#)", "help.classList.remove('open'); openTagPicker(selItem()); 1"],
    ["Tags manager", "closeTagMenu(); openTagManager(); 1"],
    ["Theme picker", "tagman.classList.remove('open'); document.getElementById('theme-btn').click(); 1"],
    ["Compute", "document.getElementById('theme-btn').click(); showPage('compute', true); 1"],
    ["Stats", "showPage('stats', true); 1"],
    ["Secrets", "showPage('secrets', true); 1"],
    ["Settings", "showPage('settings', true); 1"],
    ["Denied", "showPage('denied', true); 1"],
    ["Denied: review and rule", "document.querySelector('.drow .dsel').click(); [...document.querySelectorAll('.dbar button')].find((b) => b.textContent.startsWith('Review')).click(); document.querySelectorAll('.drow .dacts button')[2].click(); 1"],
  ];
  const rows: { state: string; label: string; tag: string; op: string; drag: string }[] = [];
  for (const [state, js] of states) {
    await evaluate(js);
    await sleep(700);
    for (const c of (await evaluate(COLLECT)) as any[]) rows.push({ state, ...c });
  }
  const bad = rows.filter((r) => !r.op || (!ops.includes(r.op) && !allow.includes(r.op)) || (r.drag && !ops.includes(r.drag)));
  if (bad.length) console.log(bad.slice(0, 12).map((b) => `  ${b.state}: <${b.tag}> "${b.label}" op=${b.op || "(none)"}`).join("\n"));
  results.push([`UI audit: ${rows.length} controls on ${states.length} screens all name an op`, !bad.length]);
  console.log(`${bad.length ? "FAIL" : "ok  "} UI audit: ${rows.length} controls on ${states.length} screens all name an op`);
  if (process.env.WRITE_PARITY) {
    // One row per screen and op: how many controls, and a few example labels.
    const groups = new Map<string, { state: string; op: string; drag: Set<string>; n: number; labels: Set<string> }>();
    for (const r of rows) {
      const k = `${r.state}|${r.op}`;
      const g = groups.get(k) ?? groups.set(k, { state: r.state, op: r.op, drag: new Set(), n: 0, labels: new Set() }).get(k)!;
      g.n++;
      if (r.drag) g.drag.add(r.drag);
      if (r.label && g.labels.size < 3) g.labels.add(r.label.replace(/\|/g, "/").slice(0, 40));
    }
    const allOps = new Set(rows.map((r) => r.op));
    const cli = (op: string) => (op.startsWith("ui:") ? `— ${UI_ONLY[op]}` : `\`chaos ${op.split(".").join(" ")}\``);
    const md = ["# UI → CLI parity", "", "Generated by `WRITE_PARITY=1 bun scripts/keys-e2e.ts` from the live DOM of every screen. Do not edit by hand.", "",
      `${rows.length} interactive controls on ${states.length} screens, using ${allOps.size} ops (${[...allOps].filter((o) => o.startsWith("ui:")).length} of them UI-only, each with its reason).`,
      "Each control's `data-op` names the registry op that does the same from the CLI; the browser audit and test/parity.test.ts fail on a control without one. JSON shapes: AGENTS.md and `chaos help <op>`.", "",
      "| Screen | Controls | Op | CLI | Examples | Tested |", "| --- | --- | --- | --- | --- | --- |",
      ...[...groups.values()].map((g) => `| ${g.state} | ${g.n} | \`${g.op}\`${g.drag.size ? ` (drag: ${[...g.drag].map((d) => `\`${d}\``).join(", ")})` : ""} | ${cli(g.op)} | ${[...g.labels].join("; ")} | browser audit |`),
      "", "## Keyboard", "", "Every keymap action (public/keymap.js) names an op; test/parity.test.ts checks each against the registry and the UI-only list.", ""].join("\n");
    writeFileSync(`${import.meta.dir}/../docs/agent-parity.md`, md + "\n");
    console.log(`wrote docs/agent-parity.md (${groups.size} rows)`);
  }
} finally {
  try { ws!?.close(); } catch {}
  browser.kill();
  server.kill();
  await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`${results.length - failed}/${results.length} passed (${BROWSER.split("/").pop()})`);
process.exit(failed ? 1 : 0);
