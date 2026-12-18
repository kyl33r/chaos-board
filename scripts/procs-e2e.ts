#!/usr/bin/env bun
// Real-browser test of the Compute page's Processes section on a throwaway board. Two made-up remote hosts
// stand behind a fake ssh (compute.host_probe): fixture-a answers with a fixture process table (with a fake
// token in one command line), fixture-b never answers. Checks: a section per machine, fixture-b shown as
// unreachable, the tree with inherited tags and folding, rows by CPU, search and the unassigned filter, tagging
// from the page, ?item= for one item, the Board row's running count, PROCESSES.md, and that the fake token
// appears nowhere: not in the page, not in /api/procs, not in the markdown.
// Usage: bun scripts/procs-e2e.ts [browser-binary]   (default: CHAOS_BROWSER, then common install paths)
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const BROWSER = [process.argv[2], process.env.CHAOS_BROWSER,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/chromium", "/usr/bin/google-chrome"].filter(Boolean).find((p) => existsSync(p!));
if (!BROWSER) { console.error("no Chromium-family browser found; pass its path"); process.exit(2); }

const PORT = (() => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; })(), CDP = 9341;
const dir = mkdtempSync(`${tmpdir()}/chaos-procs-`);
const env: Record<string, string> = { ...(process.env as Record<string, string>), CHAOS_DB: `${dir}/board.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_CLAUDE_DIR: dir, CHAOS_PORT: String(PORT), CHAOS_PARENT_PID: String(process.pid) };
for (const k of Object.keys(env)) if (/^(FOCUS_|OM_PANE$|CMUX_|CLAUDE)/.test(k)) delete env[k];
const cli = (args: string[]) => {
  const r = Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, ...args, "--json"], { env });
  try { return JSON.parse(r.stdout.toString()); } catch { return null; }
};

// A made-up token, built at run time so no token-shaped literal sits in the repo.
const FAKE = "ghp_" + Array.from({ length: 36 }, (_, i) => "aZ3kQ9mX7pL2vR8tW5yB4nC6"[(i * 7 + 3) % 24]).join("");
writeFileSync(`${dir}/ps-a.txt`, `#ps
    1     0 root       9-00:00:00   0.0   9000 Ss   /sbin/init
   10     1 runner       03:00:00   1.0  20480 S    fleetq-runner serve
   20    10 runner          10:00  40.0 409600 R    bun run demo --cases events --token ${FAKE}
   21    20 runner          09:59  20.0 102400 S    node lane.js --lane a
   22    20 runner          09:59  10.0 102400 S    node lane.js --lane b
   30     1 runner          50:00  75.0 204800 R    python3 train.py --epochs 3
   40     1 runner          01:00   0.5   4096 S    tail -f build.log
#cwd
20 /work/demo
21 /work/demo
22 /work/demo
30 /srv/train
#end
`);
writeFileSync(`${dir}/fake-ssh.sh`, `case "$1" in fixture-a) cat "${dir}/ps-a.txt";; *) exit 255;; esac\n`);

const demo = cli(["item", "add", "Work", "Demo run"])?.item?.id as number;
const train = cli(["item", "add", "Work", "Training job"])?.item?.id as number;
cli(["settings", "set", "onboarding.done", "true"]);
cli(["settings", "set", "compute.host_probe", JSON.stringify(["/bin/sh", `${dir}/fake-ssh.sh`])]);
cli(["settings", "set", "compute.host_ssh", JSON.stringify({ "fixture-a": "fixture-a", "fixture-b": "fixture-b" })]);
cli(["settings", "set", "procs.path_items", JSON.stringify({ "/work/demo": String(demo) })]);
cli(["settings", "set", "procs.poll_s", "2"]);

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
const open = async (path: string) => {
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}${path}` });
  await until(async () => (await ev("document.querySelectorAll('#procs .pcard').length")) >= 3 || undefined);
  await sleep(300);
};
const pidsA = () => ev("[...document.querySelectorAll('#procs .pcard[data-host=\"fixture-a\"] .prow')].map(r => Number(r.dataset.pid))");
const chipOf = (pid: number) => ev(`document.querySelector('#procs .pcard[data-host="fixture-a"] .prow[data-pid="${pid}"] td:nth-child(3)')?.textContent ?? null`);
const click = (sel: string) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return false; e.click(); return true; })()`);
const type = async (sel: string, value: string) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); e.value = ${JSON.stringify(value)}; e.dispatchEvent(new Event(e.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true })); return 1; })()`);

try {
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/state`)).ok);
  const t = await until(async () => (await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()).find((x: any) => x.type === "page"));
  ws = new WebSocket(t.webSocketDebuggerUrl);
  ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); if (d.method === "Runtime.exceptionThrown") console.log("     page error:", d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); pending.get(d.id)?.(d); pending.delete(d.id); };
  await new Promise((r) => (ws.onopen = r));
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 1200, deviceScaleFactor: 1, mobile: false });

  await open("/compute");
  const hosts = (await ev("[...document.querySelectorAll('#procs .pcard')].map(c => c.dataset.host)")) as string[];
  check("a section per machine: this one, fixture-a, fixture-b", hosts.length === 3 && hosts.includes("fixture-a") && hosts.includes("fixture-b"), hosts);
  check("fixture-b is shown as unreachable, with no rows", (await ev("(() => { const c = document.querySelector('#procs .pcard[data-host=\"fixture-b\"]'); return c.classList.contains('unreachable') && /Unreachable/.test(c.textContent) && !c.querySelector('.prow'); })()")) === true);
  const tree = (await pidsA()) as number[];
  check("the tree folds the system root, puts the tagged subtree first, then by CPU", JSON.stringify(tree) === JSON.stringify([10, 20, 30, 40]) || JSON.stringify(tree) === JSON.stringify([10, 20, 21, 22, 30, 40]), tree);
  await until(async () => String(await chipOf(20)).includes("Demo run") || undefined, 10_000).catch(() => {});
  check("the run is tagged to its item by its directory: #id title", String(await chipOf(20)) === `#${demo} Demo run`, await chipOf(20));
  if (!tree.includes(21)) await click('#procs .pcard[data-host="fixture-a"] .prow[data-pid="20"] .ptoggle');
  await sleep(150);
  check("its children show under it, tagged by inheritance", String(await chipOf(21)).includes(`#${demo}`) && (await ev(`!!document.querySelector('#procs .prow[data-pid="21"] .ptag.src-inherited, #procs .prow[data-pid="21"] .ptag.src-path')`)) === true);
  check("a parent shows its subtree's count", String(await ev(`document.querySelector('#procs .prow[data-pid="20"] .psub')?.textContent ?? ''`)).trim().startsWith("3 ·"));
  await click('#procs .pcard[data-host="fixture-a"] .prow[data-pid="20"] .ptoggle');
  await sleep(150);
  check("folding hides the children", !((await pidsA()) as number[]).includes(21));

  await click('#procs .ptools button[data-mode="rows"]');
  await sleep(150);
  const rows = (await pidsA()) as number[];
  check("rows: every process, by CPU", JSON.stringify(rows.slice(0, 3)) === JSON.stringify([30, 20, 21]), rows);
  await type("#procs .psearch", "lane.js");
  await sleep(150);
  check("search narrows to matching commands", JSON.stringify(((await pidsA()) as number[]).sort()) === JSON.stringify([21, 22]), await pidsA());
  await type("#procs .psearch", "");
  await type("#procs .ptools select", "unassigned");
  await sleep(150);
  const free = (await pidsA()) as number[];
  check("unassigned: only processes with no item", free.includes(30) && !free.includes(20), free);

  await click('#procs .prow[data-pid="30"] .ptagbtn');
  await sleep(100);
  await ev(`(() => { const f = document.querySelector('#procs .prow[data-pid="30"] .ptagform'); f.elements.item.value = '${train}'; f.requestSubmit(); return 1; })()`);
  await until(async () => (JSON.parse(readFileSync(`${dir}/proc-tags.json`, "utf8")).tags ?? []).some((r: any) => r.pid === 30) || undefined, 5000).catch(() => {});
  await type("#procs .ptools select", "all");
  await until(async () => String(await chipOf(30)).includes("Training job") || undefined, 15_000).catch(() => {});
  check("tagging from the page: the process now shows its item", String(await chipOf(30)) === `#${train} Training job`, await chipOf(30));

  await open(`/compute?item=${demo}&procs=rows`);
  const one = (await pidsA()) as number[];
  check("?item= shows that item's processes only", JSON.stringify(one.sort()) === JSON.stringify([20, 21, 22]), one);

  await until(async () => (cli(["show", String(demo)]) && (await (await fetch(`http://127.0.0.1:${PORT}/api/state`)).json()).focus.flatMap((t: any) => t.items).find((i: any) => i.id === demo)?.procs >= 3) || undefined, 15_000).catch(() => {});
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/board` });
  await until(async () => (await ev(`!!document.querySelector('[data-id="${demo}"] .spill.procs')`)) || undefined, 10_000).catch(() => {});
  check("the Board row counts its running processes and links to them", String(await ev(`document.querySelector('[data-id="${demo}"] .spill.procs')?.textContent ?? ''`)) === "⚙ 3 running"
    && String(await ev(`document.querySelector('[data-id="${demo}"] .spill.procs')?.getAttribute('href') ?? ''`)).includes(`/compute?item=${demo}`));

  const md = existsSync(`${dir}/PROCESSES.md`) ? readFileSync(`${dir}/PROCESSES.md`, "utf8") : "";
  check("PROCESSES.md: a section per machine, the item, unreachable shown", md.includes("## fixture-a") && md.includes(`### #${demo} Demo run`) && /## fixture-b\n\n\*\*Unreachable/.test(md));
  const api = await (await fetch(`http://127.0.0.1:${PORT}/api/procs`)).text();
  await open("/compute");
  const html = String(await ev("document.documentElement.outerHTML"));
  check("the fake token is nowhere: page, /api/procs, markdown, tag file", !html.includes(FAKE) && !api.includes(FAKE) && !md.includes(FAKE) && !readFileSync(`${dir}/proc-tags.json`, "utf8").includes(FAKE) && api.includes("--token [redacted]"));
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
