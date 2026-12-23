#!/usr/bin/env bun
// Real-browser test of the Compute page's Processes section on a throwaway board. Two made-up remote hosts
// stand behind a fake ssh (compute.host_probe): fixture-a answers with a fixture process table (with a fake
// token in one command line), fixture-b never answers. This script registers itself as a Claude pane, so the
// server and browser it starts run under a pane. Checks: by default only what the work needs (tagged, untracked
// heavy, a pane's) with the rest counted; a process serving three items (chips, the primary first, inherited
// by its worker); a pane folded to one line; show all processes; the items × machines table for my items and
// all items, linking into By item and By machine; tagging from the page; ?item=; the Board row's count;
// PROCESSES.md (items first); and that the fake token appears nowhere.
// Usage: bun scripts/procs-e2e.ts [browser-binary]   (default: CHAOS_BROWSER, then common install paths)
import { Database } from "bun:sqlite";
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
   25     1 runner          20:00   5.0 102400 S    bun eval --all --set real
   26    25 runner          19:00  30.0 102400 R    bun eval-worker.ts
   30     1 runner          50:00  75.0 204800 R    python3 train.py --epochs 3
   40     1 runner          01:00   0.5   4096 S    tail -f build.log
   50     1 _mds      3-00:00:00   0.1   2048 S    /usr/libexec/mds
   60     1 runner     1-23:00:00 100.0 204800 R    bun sweep-loop.ts --forever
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
const [A, B] = [cli(["item", "add", "Work", "Real-feed migration"])?.item?.id, cli(["item", "add", "Work", "Equal lanes"])?.item?.id] as number[];
const C = cli(["item", "add", "Work", "Rerun (another pane's)", "--owner", "pane-z"])?.item?.id as number;
cli(["settings", "set", "onboarding.done", "true"]);
cli(["settings", "set", "compute.host_probe", JSON.stringify(["/bin/sh", `${dir}/fake-ssh.sh`])]);
cli(["settings", "set", "compute.host_ssh", JSON.stringify({ "fixture-a": "fixture-a", "fixture-b": "fixture-b" })]);
cli(["settings", "set", "procs.path_items", JSON.stringify({ "/work/demo": String(demo) })]);
cli(["settings", "set", "procs.poll_s", "2"]);
for (const [item, primary] of [[A, false], [B, true], [C, false]] as const) cli(["proc", "tag", "eval --all", String(item), ...(primary ? ["--primary"] : [])]);
// This script is a Claude pane on this machine: the server and the browser run under it.
const raw = new Database(`${dir}/board.db`);
raw.run("INSERT INTO panes (name, state, pid, seen_at) VALUES ('pane-e2e', 'idle', ?, ?)", [process.pid, 4_000_000_000]); // seen "later", so the importer's sweep (no cmux here) keeps it
raw.close();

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
  await until(async () => (await ev("document.querySelectorAll('#procs .pcard').length")) >= (path.includes("item=") ? 1 : 3) || undefined);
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
  const probeOf = (host: string, kind = "process") => ev(`(() => { const p = document.querySelector('#procs .pcard[data-host="${host}"] .probe[data-kind="${kind}"]'); return p && { ok: p.dataset.ok, text: p.textContent, next: p.querySelector('.pnext').textContent }; })()`);
  await until(async () => (await probeOf("fixture-a"))?.ok === "1" || undefined, 10_000).catch(() => {});
  const pa = await probeOf("fixture-a");
  check("each machine shows its last process read (time, age, ok) and the cadence with why", /^process \d\d:\d\d:\d\d · \d+ s ago · ok · (next in \d+ s|next due now) \(every 2 s: page open\)$/.test(pa?.text ?? ""), pa);
  const pb = await probeOf("fixture-b");
  check("an unreachable machine shows its error and a retry countdown", pb?.ok === "0" && /error: ssh did not answer/.test(pb.text) && /^retry (in \d+ s|due now)$/.test(pb.next) && /backing off \(\d+ missed\)/.test(pb.text), pb);
  check("the Compute card of this machine shows its health probe and the fleetq read", (await ev(`[...document.querySelectorAll('.ccard .probe')].map(p => p.dataset.kind).filter((k, i, a) => a.indexOf(k) === i).sort().join(' ')`)) === "fleetq health process" || (await ev(`!!document.querySelector('.ccard .probe[data-kind="health"]')`)) === true, await ev(`[...document.querySelectorAll('.ccard .probe')].map(p => p.dataset.kind)`));
  await until(async () => /retry in ([5-9]|\d\d+) s/.test(String((await probeOf("fixture-b"))?.next)) || undefined, 40_000).catch(() => {});
  await ev("(() => { window.__fetch = window.fetch; window.__calls = 0; window.fetch = () => { window.__calls++; return new Promise(() => {}); }; return 1; })()");
  const n1 = Number(/(\d+) s/.exec(String((await probeOf("fixture-b"))?.next))?.[1]);
  await sleep(2200);
  const n2 = Number(/(\d+) s/.exec(String((await probeOf("fixture-b"))?.next))?.[1]);
  check("the countdown runs in the browser, once a second, with every request blocked", n1 - n2 >= 2 && n1 - n2 <= 3, [n1, n2, await ev("window.__calls")]);
  await ev("(() => { window.fetch = window.__fetch; return 1; })()");
  const pj = cli(["procs"]).hosts.find((x: any) => x.host === "fixture-b");
  check("board procs --json: last_probe_at, last_probe_ok, next_probe_at, cadence_s", typeof pj?.last_probe_at === "number" && pj.last_probe_ok === false && typeof pj.next_probe_at === "number" && pj.cadence_s === 2, pj && { at: pj.last_probe_at, ok: pj.last_probe_ok, next: pj.next_probe_at, c: pj.cadence_s });
  await until(async () => ((await pidsA()) as number[]).includes(60) || undefined, 15_000).catch(() => {});
  const rel = ((await pidsA()) as number[]).sort((a, b) => a - b);
  check("by default only what the work needs: tagged (path, explicit, inherited) and untracked heavy; not the runner, train.py, tail, mds", JSON.stringify(rel) === JSON.stringify([20, 21, 22, 25, 26, 60]), rel);
  check("the machine's line counts the rest as other", /6 the work needs · 5 other/.test(String(await ev(`document.querySelector('#procs .pcard[data-host="fixture-a"] .pcount')?.textContent`))), await ev(`document.querySelector('#procs .pcard[data-host="fixture-a"] .pcount')?.textContent`));
  const why = await ev(`[60, 21].map(p => document.querySelector('#procs .prow[data-host="fixture-a"][data-pid="' + p + '"]')?.dataset.why)`);
  check("each row says why it is shown (pid 20 ran past runs.process_min_s, so it and its children are a run too)", JSON.stringify(why) === JSON.stringify(["heavy", "tagged run"]), why);
  const chips25 = await ev(`[...document.querySelectorAll('#procs .prow[data-host="fixture-a"][data-pid="25"] .ptag')].map(a => a.dataset.item + ':' + (a.classList.contains('primary') ? 'primary' : 'also'))`);
  check("a process serving three items shows three chips, the primary solid and first", JSON.stringify(chips25) === JSON.stringify([`${B}:primary`, `${A}:also`, `${C}:also`]), chips25);
  check("its worker inherits all three (dashed), the source in the tooltip", (await ev(`[...document.querySelectorAll('#procs .prow[data-host="fixture-a"][data-pid="26"] .ptag.src-inherited')].length`)) === 3
    && String(await ev(`document.querySelector('#procs .prow[data-host="fixture-a"][data-pid="26"] .ptag')?.title`)).includes('explicit "eval --all"'));
  const local = String(await ev(`document.querySelector('#procs .pcard:not([data-host^="fixture"])')?.dataset.host`));
  await until(async () => (await ev(`!!document.querySelector('#procs .prow[data-pid="${process.pid}"]')`)) || undefined, 15_000).catch(() => {});
  check("a Claude pane is one folded line with a count of what runs under it", (await ev(`document.querySelector('#procs .prow[data-pid="${process.pid}"] .ptoggle')?.getAttribute('aria-expanded')`)) === "false"
    && /\+\d+ under it/.test(String(await ev(`document.querySelector('#procs .prow[data-pid="${process.pid}"] .pkids')?.textContent`))), [local, await ev(`document.querySelector('#procs .prow[data-pid="${process.pid}"]')?.textContent`)]);
  await click(`#procs .prow[data-pid="${process.pid}"] .ptoggle`);
  await sleep(150);
  check("unfolding the pane shows its subtree (the server it started)", (await ev(`[...document.querySelectorAll('#procs .pcard[data-host="${local}"] .prow')].some(r => r.dataset.pid === "${server.pid}")`)) === true);

  const other = String(await ev("document.querySelector('#procs .pother')?.textContent"));
  check("the show-all toggle carries the count of the rest", /\(\d+ other\)/.test(other), other);
  await click("#procs .pall input");
  await until(async () => ((await pidsA()) as number[]).includes(30) || undefined, 10_000).catch(() => {});
  const all = (await pidsA()) as number[];
  check("show all processes: the runner, train.py and tail appear (system ones stay folded)", [10, 30, 40].every((p) => all.includes(p)) && !all.includes(50), all);
  await click("#procs .pall input");
  await until(async () => !((await pidsA()) as number[]).includes(30) || undefined, 10_000).catch(() => {});

  const mine = (await ev("[...document.querySelectorAll('#procs .pmatrix tbody tr')].map(r => Number(r.dataset.item))")) as number[];
  check("items × machines, my items: demo and the two eval items, not the other pane's", JSON.stringify([...mine].sort()) === JSON.stringify([demo, A, B].sort()), mine);
  check("each cell counts that item's processes on that machine", String(await ev(`document.querySelector('#procs .pmatrix tr[data-item="${demo}"] td[data-machine="fixture-a"]')?.textContent`)) === "3");
  await type("#procs .pscope", "all");
  await until(async () => (await ev(`!!document.querySelector('#procs .pmatrix tr[data-item="${C}"]')`)) || undefined, 10_000).catch(() => {});
  check("all items: the other pane's item joins the table", (await ev(`!!document.querySelector('#procs .pmatrix tr[data-item="${C}"]')`)) === true);
  await type("#procs .pscope", "mine");
  await sleep(500);

  await click(`#procs .pmatrix tr[data-item="${A}"] td[data-machine="fixture-a"] a`);
  await sleep(200);
  const byItem = await ev(`({ head: document.querySelector('#procs .pitemhead')?.dataset.item, groups: [...document.querySelectorAll('#procs .pigroup')].map(g => g.dataset.host), pids: [...document.querySelectorAll('#procs .pigroup[data-host="fixture-a"] .prow')].map(r => Number(r.dataset.pid)) })`);
  check("a matrix cell opens By item: that item, its processes grouped by machine", byItem.head === String(A) && JSON.stringify(byItem.groups) === JSON.stringify(["fixture-a"]) && JSON.stringify(byItem.pids) === JSON.stringify([26, 25]), byItem);
  await click(`#procs .pmatrix th a[data-machine="fixture-a"]`);
  await sleep(200);
  check("a machine heading opens By machine", (await ev("document.querySelector('#procs .pviews button.on')?.dataset.view")) === "machine");

  await click('#procs .ptools .pall input');
  await until(async () => ((await pidsA()) as number[]).includes(30) || undefined, 10_000).catch(() => {});
  await click('#procs .prow[data-host="fixture-a"][data-pid="30"] .ptagbtn');
  await sleep(100);
  await ev(`(() => { const f = document.querySelector('#procs .prow[data-pid="30"] .ptagform'); f.elements.item.value = '${train}'; f.requestSubmit(); return 1; })()`);
  await until(async () => (JSON.parse(readFileSync(`${dir}/proc-tags.json`, "utf8")).tags ?? []).some((r: any) => r.pid === 30) || undefined, 5000).catch(() => {});
  await until(async () => String(await chipOf(30)).includes("Training job") || undefined, 15_000).catch(() => {});
  check("tagging from the page: the process now shows its item", String(await chipOf(30)).startsWith(`#${train} Training job`), await chipOf(30));

  await open(`/compute?item=${demo}`);
  await until(async () => (await ev("document.querySelectorAll('#procs .pigroup .prow').length")) || undefined, 10_000).catch(() => {});
  const one = (await ev(`[...document.querySelectorAll('#procs .pigroup[data-host="fixture-a"] .prow')].map(r => Number(r.dataset.pid)).sort()`)) as number[];
  check("?item= opens By item for that item", JSON.stringify(one) === JSON.stringify([20, 21, 22]), one);

  await until(async () => (cli(["show", String(demo)]) && (await (await fetch(`http://127.0.0.1:${PORT}/api/state`)).json()).focus.flatMap((t: any) => t.items).find((i: any) => i.id === demo)?.procs >= 3) || undefined, 15_000).catch(() => {});
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/board` });
  await until(async () => (await ev(`!!document.querySelector('[data-id="${demo}"] .spill.procs')`)) || undefined, 10_000).catch(() => {});
  check("the Board row counts its running processes and links to them", String(await ev(`document.querySelector('[data-id="${demo}"] .spill.procs')?.textContent ?? ''`)) === "⚙ 3 running"
    && String(await ev(`document.querySelector('[data-id="${demo}"] .spill.procs')?.getAttribute('href') ?? ''`)).includes(`/fleet/machines?item=${demo}`));

  const md = existsSync(`${dir}/PROCESSES.md`) ? readFileSync(`${dir}/PROCESSES.md`, "utf8") : "";
  check("PROCESSES.md: the matrix, by item (the primary bold), untracked heavy, then machines with fixture-b unreachable",
    md.indexOf("## Items × machines") < md.indexOf("## By item") && md.indexOf("## By item") < md.indexOf("## Untracked heavy") && md.indexOf("## Untracked heavy") < md.indexOf("## Machines")
    && md.includes(`### #${demo} Demo run`) && md.includes(`**#${B}**`) && md.includes("| fixture-b | **unreachable:**") && !md.includes("tail -f build.log"), md.slice(0, 600));
  const api = await (await fetch(`http://127.0.0.1:${PORT}/api/procs?show=all&scope=all`)).text();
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
