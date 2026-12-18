#!/usr/bin/env bun
// Real-browser test of game mode's live path on a throwaway board: an agent pane closes items from its own
// shell (not the page), and the open page plays each one on its next refresh: the score banner says who
// closed it and the XP bar moves, on the Focus list view and on the Board. The last step of a goal plays the
// goal's milestone, once. The owner's terminal then gets the "since you last looked" digest, once.
// Usage: bun scripts/game-live-e2e.ts [browser-binary]   (default: CHAOS_BROWSER, then common install paths)
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const BROWSER = [process.argv[2], process.env.CHAOS_BROWSER,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/chromium", "/usr/bin/google-chrome"].filter(Boolean).find((p) => existsSync(p!));
if (!BROWSER) { console.error("no Chromium-family browser found; pass its path"); process.exit(2); }

const PORT = (() => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; })(), CDP = 9343;
const dir = mkdtempSync(`${tmpdir()}/chaos-gamelive-`);
const env: Record<string, string> = { ...(process.env as Record<string, string>), CHAOS_DB: `${dir}/board.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_CLAUDE_DIR: dir, CHAOS_PORT: String(PORT), CHAOS_PARENT_PID: String(process.pid) };
for (const k of Object.keys(env)) if (/^(FOCUS_|OM_PANE$|CMUX_|CLAUDE)/.test(k)) delete env[k];
const cli = (args: string[], pane?: string) => {
  const r = Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, ...args], { env: pane ? { ...env, OM_PANE: pane } : env });
  return { out: r.stdout.toString(), err: r.stderr.toString(), code: r.exitCode };
};
const id = (args: string[]) => JSON.parse(cli([...args, "--json"]).out).item.id as number;

const goal = id(["item", "add", "Work", "Ship the beta", "--kind", "goal"]);
const s1 = id(["item", "add", "Work", "Write the notes", "--owner", "worker"]);
const s2 = id(["item", "add", "Work", "Cut the build", "--owner", "worker"]);
const x = id(["item", "add", "Work", "Tidy the cache", "--owner", "worker"]);
for (const s of [s1, s2]) { cli(["item", "tag", String(s), "+rel"]); cli(["goal", "link", String(goal), String(s), "--contributes", "a step"]); }
cli(["item", "tag", String(goal), "+rel"]);
cli(["settings", "set", "onboarding.done", "true"]);
cli(["game", "on"]);
cli(["game", "theme", "plain"]);
cli(["game", "status"]); // the owner has looked: the digest starts empty

const server = Bun.spawn(["bun", `${import.meta.dir}/../cli.ts`, "serve"], { env, stdout: "ignore", stderr: "ignore" });
const browser = Bun.spawn([BROWSER, "--headless=new", `--remote-debugging-port=${CDP}`, `--user-data-dir=${dir}/profile`, "--no-first-run", "--no-default-browser-check", "about:blank"], { stdout: "ignore", stderr: "ignore" });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until<T>(f: () => Promise<T | undefined>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) { try { const v = await f(); if (v) return v; } catch {} if (Date.now() > end) throw new Error("timed out"); await sleep(200); }
}
let ws: WebSocket, seq = 0;
const pending = new Map<number, (v: any) => void>();
const send = (method: string, params: object = {}): Promise<any> => { const i = ++seq; ws.send(JSON.stringify({ id: i, method, params })); return new Promise((r) => pending.set(i, r)); };
const ev = async (e: string) => (await send("Runtime.evaluate", { expression: e, returnByValue: true, awaitPromise: true })).result?.result?.value;
const results: [string, boolean][] = [];
const check = (label: string, ok: boolean, got?: unknown) => { results.push([label, ok]); console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok || got === undefined ? "" : `  (got ${JSON.stringify(got)})`}`); };
const xp = () => ev("Game.state()?.xp ?? -1");
// Every banner the page shows, recorded as it appears (they fade after a few seconds).
const RECORD = "window.__seen = []; new MutationObserver((m) => m.forEach((r) => r.addedNodes.forEach((n) => { if (n.classList?.contains('g-announce')) window.__seen.push(n.className + ' | ' + n.textContent); }))).observe(document.body, { childList: true, subtree: true }); 1";
const seen = () => ev("window.__seen") as Promise<string[]>;
const open = async (path: string) => {
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}${path}` });
  await until(async () => (await ev("!!globalThis.Game?.state()?.on")) || undefined);
  await sleep(500);
  await ev(RECORD);
};

try {
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/state`)).ok);
  const t = await until(async () => (await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()).find((p: any) => p.type === "page"));
  ws = new WebSocket(t.webSocketDebuggerUrl);
  ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); if (d.method === "Runtime.exceptionThrown") console.log("     page error:", d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); pending.get(d.id)?.(d); pending.delete(d.id); };
  await new Promise((r) => (ws.onopen = r));
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1360, height: 900, deviceScaleFactor: 1, mobile: false });

  await open("/focus?f=tag:rel");
  check("the Focus page opens as the list view", String(await ev("document.querySelector('#page-goals section.goals')?.className ?? ''")).includes("view-list"));
  const xp0 = await xp();
  const r1 = cli(["item", "done", String(s1), "notes written"], "worker");
  check("the agent's done succeeds and prints no game lines in its own terminal", r1.code === 0 && !/XP/.test(r1.err), r1.err);
  await until(async () => (await seen()).some((b) => b.includes("Write the notes")) || undefined, 20_000).catch(() => {});
  const b1 = (await seen()).find((b) => b.includes("Write the notes")) ?? "";
  check("Focus list view: the agent's done plays its banner, saying who closed it", b1.includes("(closed by worker)"), await seen());
  await until(async () => ((await xp()) > xp0) || undefined, 5000).catch(() => {});
  check("and the XP bar moves", (await xp()) > xp0, [xp0, await xp()]);

  cli(["item", "done", String(s2), "build cut"], "worker");
  await until(async () => (await seen()).some((b) => b.includes("milestone goal")) || undefined, 20_000).catch(() => {});
  const goals = (await seen()).filter((b) => b.includes("milestone goal"));
  check("the goal's last step plays the goal's milestone, once", goals.length === 1 && goals[0].includes(`Goal done: #${goal} Ship the beta`), await seen());

  await open("/board");
  const xp1 = await xp();
  cli(["item", "done", String(x), "tidied"], "worker");
  await until(async () => (await seen()).some((b) => b.includes("Tidy the cache")) || undefined, 20_000).catch(() => {});
  check("the Board page plays it too", (await seen()).some((b) => b.includes("Tidy the cache") && b.includes("(closed by worker)")), await seen());
  await until(async () => ((await xp()) > xp1) || undefined, 5000).catch(() => {});
  check("the XP bar moves there too", (await xp()) > xp1);
  await sleep(1500);
  check("each done played once", (await seen()).filter((b) => b.includes("Tidy the cache")).length === 1, await seen());

  const d1 = cli(["game", "status"]).out;
  check("the owner's terminal: a digest of what agents closed since it last looked", /^Since you last looked: 3 done, \+\d+ XP/m.test(d1) && d1.includes("(closed by worker)") && d1.includes(`Goal done: #${goal}`), d1.split("\n").slice(0, 6));
  check("shown once", !cli(["game", "status"]).out.includes("Since you last looked"));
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
