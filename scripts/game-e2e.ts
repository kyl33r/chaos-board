#!/usr/bin/env bun
// Real-browser test of game mode on a throwaway board: off shows nothing; G turns it on; a done from the
// page raises the XP bar, plays confetti and a "+XP" toast; G turns it off again.
// Usage: bun scripts/game-e2e.ts [browser-binary]   (default: CHAOS_BROWSER, then common install paths)
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const BROWSER = [process.argv[2], process.env.CHAOS_BROWSER,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/chromium", "/usr/bin/google-chrome"].filter(Boolean).find((p) => existsSync(p!));
if (!BROWSER) { console.error("no Chromium-family browser found; pass its path"); process.exit(2); }

const PORT = (() => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; })(), CDP = 9337;
const dir = mkdtempSync(`${tmpdir()}/chaos-game-`);
const env: Record<string, string> = { ...(process.env as Record<string, string>), CHAOS_DB: `${dir}/board.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_CLAUDE_DIR: dir, CHAOS_PORT: String(PORT), CHAOS_PARENT_PID: String(process.pid) };
for (const k of Object.keys(env)) if (/^(FOCUS_|OM_PANE$|CMUX_|CLAUDE)/.test(k)) delete env[k];
const cli = (args: string[]) => Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, ...args], { env }); // no pane: a plain shell is the owner
cli(["item", "add", "Work", "close me for XP"]);
cli(["item", "add", "Work", "and me"]);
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
const G = { key: "G", code: "KeyG", windowsVirtualKeyCode: 71, modifiers: 8, text: "G" };
const pressG = async () => { await send("Input.dispatchKeyEvent", { type: "keyDown", ...G }); await send("Input.dispatchKeyEvent", { type: "keyUp", ...G }); };
const results: [string, boolean][] = [];
const check = (label: string, ok: boolean) => { results.push([label, ok]); console.log(`${ok ? "ok  " : "FAIL"} ${label}`); };

try {
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/state`)).ok);
  const t = await until(async () => (await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()).find((x: any) => x.type === "page"));
  ws = new WebSocket(t.webSocketDebuggerUrl);
  ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); pending.get(d.id)?.(d); pending.delete(d.id); };
  await new Promise((r) => (ws.onopen = r));
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
  await until(async () => (await ev("!!document.querySelector('.item')")) === true);
  await sleep(500);
  check("off: no game bar", (await ev("document.getElementById('game-hud').hidden")) === true);
  const Q = { key: "?", code: "Slash", windowsVirtualKeyCode: 191, modifiers: 8, text: "?" };
  await send("Input.dispatchKeyEvent", { type: "keyDown", ...Q }); await send("Input.dispatchKeyEvent", { type: "keyUp", ...Q });
  await sleep(400);
  check("the ? help lists G: game mode on / off", /G\s*game mode on \/ off/.test(await ev("document.body.innerText")));
  await send("Input.dispatchKeyEvent", { type: "keyDown", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 }); await send("Input.dispatchKeyEvent", { type: "keyUp", key: "Escape", code: "Escape", windowsVirtualKeyCode: 27 });
  await sleep(300);

  await ev("document.body.focus(); 1");
  await pressG();
  await until(async () => (await ev("!document.getElementById('game-hud').hidden")) === true, 5000).catch(() => {});
  check("G turns it on: the bar shows level 1", /Lv 1 · Rookie/.test(await ev("document.getElementById('game-hud').textContent")));

  await ev("window.__confetti = 0; new MutationObserver((m) => m.forEach((r) => r.addedNodes.forEach((n) => { if (n.classList?.contains('game-confetti')) window.__confetti++; }))).observe(document.body, { childList: true }); 1");
  await ev("op('item.done', { id: 1 }, { quiet: true }); 1");
  await until(async () => (await ev("window.__confetti")) > 0, 5000).catch(() => {});
  check("a done from the page plays confetti", (await ev("window.__confetti")) > 0);
  check("and a +XP toast", /^\+\d+ XP$/.test(await ev("[...document.querySelectorAll('#toast .t')].map((t) => t.textContent).find((x) => /XP/.test(x)) ?? ''")));
  check("the bar shows the new XP", /^[1-9]\d*\/100 XP$/.test(await ev("document.querySelector('#game-hud .xp').textContent")));

  await pressG();
  await until(async () => (await ev("document.getElementById('game-hud').hidden")) === true, 5000).catch(() => {});
  check("G turns it off: the bar is gone", (await ev("document.getElementById('game-hud').hidden")) === true);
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
