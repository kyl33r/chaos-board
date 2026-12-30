#!/usr/bin/env bun
// Real-browser test of game mode's page controls on a throwaway board: while the mode is on, a button right of
// the Settings gear turns it off in one click and then hides; Settings → Misc turns it on and off and its sound,
// and follows a change made elsewhere (G).
// Usage: bun scripts/game-toggle-e2e.ts [browser-binary]   (default: CHAOS_BROWSER, then common install paths)
// GAME_SHOTS=<dir> saves screenshots.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const BROWSER = [process.argv[2], process.env.CHAOS_BROWSER,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/chromium", "/usr/bin/google-chrome"].filter(Boolean).find((p) => existsSync(p!));
if (!BROWSER) { console.error("no Chromium-family browser found; pass its path"); process.exit(2); }

const PORT = (() => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; })(), CDP = 9338;
const dir = mkdtempSync(`${tmpdir()}/chaos-game-toggle-`);
const env: Record<string, string> = { ...(process.env as Record<string, string>), CHAOS_DB: `${dir}/board.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_CLAUDE_DIR: dir, CHAOS_PORT: String(PORT), CHAOS_PARENT_PID: String(process.pid) };
for (const k of Object.keys(env)) if (/^(FOCUS_|OM_PANE$|CMUX_|CLAUDE)/.test(k)) delete env[k];
const cli = (args: string[]) => Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, ...args], { env }); // no pane: a plain shell is the owner
cli(["item", "add", "Work", "close me for XP"]);
cli(["settings", "set", "onboarding.done", "true"]);
cli(["game", "on"]);
const SHOTS = process.env.GAME_SHOTS;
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
const click = async (sel: string) => {
  const [x, y] = await ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.scrollIntoView({ block: "center" }); const b = e.getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; })()`);
  for (const type of ["mousePressed", "mouseReleased"]) await send("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
};
const game = async () => (await fetch(`http://127.0.0.1:${PORT}/api/game`)).json() as Promise<any>;
const shot = async (name: string) => {
  if (!SHOTS) return;
  const r = await send("Page.captureScreenshot", { format: "png" });
  const f = `${SHOTS}/game-toggle-${name}.png`;
  writeFileSync(f, Buffer.from(r.result.data, "base64"));
  console.log(`     screenshot ${f}`);
};
const shown = (sel: string) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && getComputedStyle(e).display !== "none" && e.getBoundingClientRect().width > 0; })()`);
const results: [string, boolean][] = [];
const check = (label: string, ok: boolean, got?: unknown) => { results.push([label, ok]); console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok || got === undefined ? "" : `  (got ${JSON.stringify(got)})`}`); };

try {
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/state`)).ok);
  const t = await until(async () => (await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()).find((x: any) => x.type === "page"));
  ws = new WebSocket(t.webSocketDebuggerUrl);
  ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); if (d.method === "Runtime.exceptionThrown") console.log("     page error:", d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); pending.get(d.id)?.(d); pending.delete(d.id); };
  await new Promise((r) => (ws.onopen = r));
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
  await until(async () => ev("!!globalThis.Game?.state()?.on"));

  check("on: the off button shows", await shown("#game-off-btn"));
  const gap = await ev(`(() => { const g = document.getElementById("settings-link").getBoundingClientRect(), b = document.getElementById("game-off-btn").getBoundingClientRect(); return Math.round(b.left - g.right); })()`);
  check("right beside the Settings gear", gap >= 0 && gap <= 16, gap);
  check("its tooltip names the key", (await ev(`document.getElementById("game-off-btn").title`)) === "Turn game mode off (G)", await ev(`document.getElementById("game-off-btn").title`));
  await shot("on-board");

  await click("#game-off-btn");
  await until(async () => (await game()).on === false, 5000).catch(() => {});
  check("one click turns game mode off", (await game()).on === false);
  await until(async () => !(await shown("#game-off-btn")), 5000).catch(() => {});
  check("and the button hides", !(await shown("#game-off-btn")));
  check("and the bar with it", (await ev(`document.getElementById("game-hud").hidden`)) === true);
  await shot("off-board");

  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/system/settings` });
  await until(async () => ev(`!!document.getElementById("set-game-on")`));
  await ev(`document.getElementById("set-misc").scrollIntoView({ block: "start" })`);
  check("Settings has a Misc section", (await ev(`document.getElementById("set-misc-h")?.textContent`)) === "Misc");
  check("Misc shows game mode off", (await ev(`document.getElementById("set-game-on").checked`)) === false);
  check("and its sound can't be set while off", (await ev(`document.getElementById("set-game-sound").disabled`)) === true);
  await shot("settings-off");

  await click("#set-game-on");
  await until(async () => (await game()).on === true, 5000).catch(() => {});
  check("the Misc checkbox turns game mode on", (await game()).on === true);
  await until(async () => ev(`!document.getElementById("set-game-sound").disabled`), 5000).catch(() => {});
  check("the sound checkbox comes alive", (await ev(`document.getElementById("set-game-sound").disabled`)) === false);
  check("the off button is back by the gear", await shown("#game-off-btn"));
  await click("#set-game-sound");
  await until(async () => (await game()).sound === true, 5000).catch(() => {});
  check("the sound checkbox turns sound on", (await game()).sound === true);
  await ev(`document.getElementById("set-misc").scrollIntoView({ block: "start" })`);
  await shot("settings-on");

  await ev(`document.activeElement?.blur()`);
  await pressG();
  await until(async () => ev(`document.getElementById("set-game-on")?.checked === false`), 5000).catch(() => {});
  check("G elsewhere: Misc follows (off)", (await ev(`document.getElementById("set-game-on").checked`)) === false && (await game()).on === false);
} finally {
  try { ws!?.close(); } catch {}
  browser.kill();
  server.kill();
  await sleep(300);
  rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
