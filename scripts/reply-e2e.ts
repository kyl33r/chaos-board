#!/usr/bin/env bun
// Real-browser test of the reply box against one fake live Claude pane: a throwaway board on a temp DB,
// a fake `cmux` on PATH that logs every call (the paste and the Enter land there, never in a real pane),
// and a fake session file that says the pane is idle at its prompt.
// Usage: bun scripts/reply-e2e.ts [browser-binary]   (default: CHAOS_BROWSER, then common install paths)
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const BROWSER = [process.argv[2], process.env.CHAOS_BROWSER,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/chromium", "/usr/bin/google-chrome"].filter(Boolean).find((p) => existsSync(p!));
if (!BROWSER) { console.error("no Chromium-family browser found; pass its path"); process.exit(2); }

const PORT = (() => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; })(), CDP = 9335;
const dir = mkdtempSync(`${tmpdir()}/chaos-reply-`);
const bin = `${dir}/bin`, LOG = `${dir}/cmux.log`, PID = 4242424;
mkdirSync(bin); mkdirSync(`${dir}/sessions`);
const tree = { windows: [{ workspaces: [{ title: "ws", panes: [{ surfaces: [{ ref: "surface:9", id: "SURF-9", type: "terminal", tty: "ttys999", title: "fakepane" }] }] }] }] };
writeFileSync(`${bin}/cmux`, `#!/bin/sh\necho "$@" >> ${LOG}\ncase "$1" in tree) cat <<'EOF'\n${JSON.stringify(tree)}\nEOF\n;; esac\nexit 0\n`);
writeFileSync(`${bin}/ps`, `#!/bin/sh\necho "${PID} ttys999"\n`);
chmodSync(`${bin}/cmux`, 0o755); chmodSync(`${bin}/ps`, 0o755);
writeFileSync(`${dir}/sessions/${PID}.json`, JSON.stringify({ kind: "interactive", pid: PID, sessionId: "sess-1", name: "fakepane", status: "idle" }));
const env: Record<string, string> = { ...(process.env as Record<string, string>), PATH: `${bin}:${process.env.PATH}`, CHAOS_DB: `${dir}/board.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_CLAUDE_DIR: dir, CHAOS_PORT: String(PORT), CHAOS_PARENT_PID: String(process.pid) };
for (const k of Object.keys(env)) if (/^(FOCUS_|OM_PANE$|CMUX_)/.test(k)) delete env[k];
const cli = (args: string[]) => Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, ...args], { env });
cli(["table", "new", "Roadmap"]);
cli(["item", "add", "Roadmap", "pick a plan", "--owner", "fakepane", "--needs-you", "--ask", "go with plan A"]);
cli(["item", "add", "Roadmap", "a plain task", "--owner", "fakepane"]);
cli(["import"]); // the pane sync, so the page loads with fakepane live
cli(["settings", "set", "onboarding.done", "true"]); // no start guide: it would take the cursor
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
const pastes = () => (existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").filter((l) => l.startsWith("send --paste")) : []);
const ENTER = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
const pressEnter = async () => { await send("Input.dispatchKeyEvent", { type: "keyDown", ...ENTER, text: "\r" }); await send("Input.dispatchKeyEvent", { type: "keyUp", ...ENTER }); };
const results: [string, boolean][] = [];
const check = (label: string, ok: boolean) => { results.push([label, ok]); console.log(`${ok ? "ok  " : "FAIL"} ${label}`); };
const BOX = ".nchoice .nreply";

try {
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/state`)).ok);
  const t = await until(async () => (await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()).find((x: any) => x.type === "page"));
  ws = new WebSocket(t.webSocketDebuggerUrl);
  ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); pending.get(d.id)?.(d); pending.delete(d.id); };
  await new Promise((r) => (ws.onopen = r));
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/approvals` });
  await until(async () => (await ev(`!!document.querySelector('${BOX}') && !document.querySelector('${BOX}').disabled`)) === true);

  await ev(`document.querySelector('${BOX}').focus()`);
  await send("Input.insertText", { text: "no" });
  await sleep(31_500); // the Approvals page reloads its rows every 30 s
  check("a typed reply survives the page's 30 s reload", (await ev(`document.querySelector('${BOX}').value`)) === "no");
  check("the cursor stays in the reply box across the reload", (await ev(`document.activeElement === document.querySelector('${BOX}')`)) === true);
  await pressEnter();
  await until(async () => pastes().length >= 1, 5000).catch(() => {});
  check("Enter submits the typed reply into the pane, naming what it answers, with the track footer", pastes().at(-1) === "send --paste --surface SURF-9 -- Re #1 go with plan A: no — track: board item report 1 \"<progress>\" · board item done 1 \"<evidence>\"");
  check("and presses Enter there", (readFileSync(LOG, "utf8").trim().split("\n").at(-1) ?? "") === "send-key --surface SURF-9 enter");
  check("the row says where it went", /sent to fakepane/.test(await ev("document.querySelector('.nchoice .rflash')?.textContent ?? ''")));
  check("the box is empty after a submit", (await ev(`document.querySelector('${BOX}').value`)) === "");

  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/` });
  // Typed text holds the live refresh (the draft and the cursor stay); an empty box doesn't.
  await until(async () => (await ev("!!document.querySelector('.item[data-id=\"1\"] .nreply:not([disabled])')")) === true);
  const other = await ev("op('item.add', { table: 'Roadmap', title: 'leaves while I type' }, { quiet: true }).then((r) => r.result.item.id)");
  await until(async () => (await ev(`!!document.querySelector('.item[data-id="${other}"]')`)) === true);
  await ev("document.querySelector('.item[data-id=\"1\"] .nreply').focus()");
  await send("Input.insertText", { text: "half a reply" });
  await ev("window.__box = document.activeElement; 1");
  await ev(`op('item.archive', { id: ${other} }, { quiet: true, refresh: false }); 1`);
  await sleep(1500);
  check("typed text in a reply box holds the live refresh: the same box keeps the draft and the cursor", (await ev("window.__box.isConnected && document.activeElement === window.__box && window.__box.value === 'half a reply'")) === true);
  await ev("document.activeElement.value = ''; document.activeElement.dispatchEvent(new Event('input', { bubbles: true })); 1");
  await ev(`op('item.restore', { id: ${other} }, { quiet: true, refresh: false }).then(() => op('item.archive', { id: ${other} }, { quiet: true, refresh: false })); 1`);
  await sleep(1500);
  check("an empty reply box with the cursor doesn't hold it: the archived row leaves", (await ev(`!document.querySelector('.item:not(.drow-deleted)[data-id="${other}"]')`)) === true);

  await until(async () => (await ev("document.querySelectorAll('.item .nreply:not([disabled])').length")) >= 2);
  check("every board row has ✓, ✗ and the reply box, and no LGTM or Yes/No", (await ev("[...document.querySelectorAll('.item')].every((r) => r.querySelector('[data-act=approve]')?.textContent === '✓' && r.querySelector('[data-act=trash]')?.textContent === '✗' && !!r.querySelector('.nreply') && !/LGTM|Yes|No\\b/.test(r.querySelector('.cta').textContent))")) === true);
  check("the box names the row's pane", (await ev("document.querySelector('.item .nreply').ariaLabel")) === "Reply in fakepane");
  await ev("[...document.querySelectorAll('.item')].find((r) => /a plain task/.test(r.textContent)).querySelector('[data-act=approve]').click()");
  await until(async () => pastes().length >= 2, 5000).catch(() => {});
  check("✓ on a plain task sends Approved: {what} to its pane", (pastes().at(-1) ?? "").startsWith("send --paste --surface SURF-9 -- Approved: #2 a plain task"));
  const before = pastes().length;
  await ev("[...document.querySelectorAll('.item')].find((r) => /a plain task/.test(r.textContent)).querySelector('[data-act=trash]').click()");
  await sleep(1500);
  check("✗ sends nothing to any pane", pastes().length === before);

  await ev("[...document.querySelectorAll('.item')].find((r) => /pick a plan/.test(r.textContent)).click()");
  await until(async () => (await ev("!!document.querySelector('#drawer .cta')")) === true, 5000).catch(() => {});
  check("the drawer has the reply box too", (await ev("!!document.querySelector('#drawer .nreply')")) === true);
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
