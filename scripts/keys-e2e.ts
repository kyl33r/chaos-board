#!/usr/bin/env bun
// Real-browser keyboard test: starts a throwaway server on a temp DB, launches a Chromium-family
// browser headless, and sends real key events through the DevTools input pipeline (not synthetic
// DOM events). Asserts j, Enter, Esc, /, Ctrl-K and ? each take effect.
// Usage: bun scripts/keys-e2e.ts [browser-binary]   (default: CHAOS_BROWSER, then common install paths)
import { existsSync, mkdtempSync, rmSync } from "node:fs";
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

const PORT = 4796, CDP = 9333;
const dir = mkdtempSync(`${tmpdir()}/chaos-keys-`);
const env = { ...process.env, CHAOS_DB: `${dir}/board.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_PORT: String(PORT) };
for (const k of Object.keys(env)) if (/^(FOCUS_|OM_PANE$|CMUX_)/.test(k)) delete (env as any)[k];
const cli = (args: string[]) => Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, ...args], { env });
cli(["table", "new", "Roadmap"]);
cli(["item", "add", "Roadmap", "first item"]);
cli(["item", "add", "Roadmap", "second item"]);
cli(["item", "add", "Roadmap", "item with many long tags", "--note", "a brief that should stay readable at any width"]);
cli(["item", "tag", "3", Array.from({ length: 15 }, (_, n) => `+long-topic-name-${String(n).padStart(2, "0")}`).join(" ")]);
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
  ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); pending.get(d.id)?.(d); pending.delete(d.id); };
  await new Promise((r) => (ws.onopen = r));
  await send("Page.enable");
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
  await until(async () => (await evaluate("document.querySelectorAll('.item').length")) >= 2);

  // First run: the start guide opens on a fresh board; Esc skips it and the skip persists.
  await until(async () => (await evaluate("!!document.querySelector('#tour .tour-spot')?.dataset.for")) === true);
  await check("start guide opens on a fresh board at step 1 (the ? button)", "document.querySelector('#tour .tour-spot').dataset.for === '#help-btn' && /^1 \\/ /.test(document.querySelector('#tour .tour-count').textContent)");
  await check("every guide step's target exists on the board", "['#help-btn', '#nav', '.item .st', '.item > .title', '#filterbar .frow', '#filterbar select', '.item .cta', '#search-btn'].every((s) => document.querySelector(s))");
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
