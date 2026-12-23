#!/usr/bin/env bun
// Real-browser test of the run record on the Compute page, on a throwaway board whose server can't run
// fleetq (it's left off its PATH), so every count comes from the record. A fake ssh (compute.host_probe)
// answers for fixture-a with a fixture process table; fixture-b never answers. Runs come from a pane
// (`board run start`), from the process adapter (a long-running process tagged by its directory) and one
// goes stale. A 47-hour process at 100% CPU with no run or tag shows as untracked heavy.
// Usage: bun scripts/runs-e2e.ts [browser-binary]   (default: CHAOS_BROWSER, then common install paths)
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const BROWSER = [process.argv[2], process.env.CHAOS_BROWSER,
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/chromium", "/usr/bin/google-chrome"].filter(Boolean).find((p) => existsSync(p!));
if (!BROWSER) { console.error("no Chromium-family browser found; pass its path"); process.exit(2); }

const PORT = (() => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; })(), CDP = 9345;
const dir = mkdtempSync(`${tmpdir()}/chaos-runs-`);
const noFleetq = (process.env.PATH ?? "").split(":").filter((d) => d && !existsSync(`${d}/fleetq`)).join(":");
const env: Record<string, string> = { ...(process.env as Record<string, string>), PATH: noFleetq, CHAOS_DB: `${dir}/board.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_CLAUDE_DIR: dir, CHAOS_PORT: String(PORT), CHAOS_PARENT_PID: String(process.pid) };
for (const k of Object.keys(env)) if (/^(FOCUS_|OM_PANE$|CMUX_|CLAUDE)/.test(k)) delete env[k];
const cli = (args: string[], json = true) => {
  const r = Bun.spawnSync([process.execPath, `${import.meta.dir}/../cli.ts`, ...args, ...(json ? ["--json"] : [])], { env });
  if (!json) return r.stdout.toString().trim();
  try { return JSON.parse(r.stdout.toString()); } catch { return null; }
};

writeFileSync(`${dir}/ps-a.txt`, `#ps
    1     0 root       9-00:00:00   0.0   9000 Ss   /sbin/init
   10     1 runner       02:00:00  30.0 409600 R    bun run demo --cases events
   30     1 runner     1-23:00:00 100.0 204800 R    bun eval-loop.ts --forever
   40     1 runner       03:00:00  95.0 204800 R    python3 train.py --epochs 3
#cwd
10 /work/demo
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
const paneRun = Number(cli(["run", "start", "--item", String(train), "--machine", "fixture-a", "--pid", "40", "--", "python3", "train.py", "--epochs", "3"], false));
const staleRun = Number(cli(["run", "start", "--item", String(train), "--machine", "laptop-x", "--", "nohup", "eval", "--all"], false));
const raw = new Database(`${dir}/board.db`);
raw.run("UPDATE runs SET last_beat = last_beat - 3600 WHERE id = ?", [staleRun]);
raw.close();

const server = Bun.spawn([process.execPath, `${import.meta.dir}/../cli.ts`, "serve"], { env, stdout: "ignore", stderr: "ignore" });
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
const machine = (m: string) => ev(`document.querySelector('#runs .rmachine[data-machine="${m}"]')?.textContent ?? null`);
const runRows = () => ev("[...document.querySelectorAll('#runs tr[data-run]')].map(r => r.dataset.run + ':' + r.className)") as Promise<string[]>;

try {
  await until(async () => (await fetch(`http://127.0.0.1:${PORT}/api/state`)).ok);
  // the poller's first passes: fixture-a read, its tagged process adopted as a run
  await until(async () => ((await (await fetch(`http://127.0.0.1:${PORT}/api/runs`)).json()).runs.some((r: any) => r.source === "process")) || undefined, 30_000);
  const t = await until(async () => (await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json()).find((x: any) => x.type === "page"));
  ws = new WebSocket(t.webSocketDebuggerUrl);
  ws.onmessage = (m) => { const d = JSON.parse(String(m.data)); if (d.method === "Runtime.exceptionThrown") console.log("     page error:", d.params.exceptionDetails.exception?.description ?? d.params.exceptionDetails.text); pending.get(d.id)?.(d); pending.delete(d.id); };
  await new Promise((r) => (ws.onopen = r));
  await send("Page.enable");
  await send("Runtime.enable");
  await send("Emulation.setDeviceMetricsOverride", { width: 1400, height: 1200, deviceScaleFactor: 1, mobile: false });

  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/compute` });
  await until(async () => (await ev("!!document.querySelector('#runs .rmachine[data-machine=\"fixture-a\"]')")) || undefined);
  await sleep(300);
  check("fleetq is absent: the page says so, as the fleetq adapter's", String(await ev("document.querySelector('#page-compute .cbad')?.textContent ?? ''")).startsWith("fleetq adapter:"), await ev("document.querySelector('#page-compute .cbad')?.textContent"));
  const a = String(await machine("fixture-a"));
  check("fixture-a counts 2 running from the record (a pane run, a tagged process) and 1 untracked heavy", /2 running/.test(a) && /1 untracked heavy/.test(a), a);
  const x = String(await machine("laptop-x"));
  check("a run with no heartbeat for runs.stale_min shows as stale", /0 running/.test(x) && /1 stale/.test(x), x);
  const rows = await runRows();
  check("each open run is a row: the pane run, the process run, the stale one", rows.length === 3 && rows.some((r) => r === `${staleRun}:run-stale`) && rows.some((r) => r === `${paneRun}:run-running`), rows);
  check("the process run came from the adapter, tagged to its item", String(await ev(`[...document.querySelectorAll('#runs tr[data-run]')].find(r => r.textContent.includes('process'))?.textContent ?? ''`)).includes(`#${demo}`));
  check("runs link to their items", (await ev(`[...document.querySelectorAll('#runs a.runitem')].map(a => a.getAttribute('href')).sort().join(' ')`)) === [`/item/${demo}`, `/item/${train}`, `/item/${train}`].sort().join(" "), await ev(`[...document.querySelectorAll('#runs a.runitem')].map(a => a.getAttribute('href'))`));
  // This machine's own processes are read too; the checks look at the fixture host only.
  const un = ((await ev("[...document.querySelectorAll('#runs tr[data-untracked]')].map(r => r.dataset.untracked)")) as string[]).filter((u) => u.startsWith("fixture-a:"));
  check("untracked heavy: the 47h process at 100% with no run or tag; not the one a run covers", JSON.stringify(un) === JSON.stringify(["fixture-a:30"]), un);
  check("fixture-b, unreachable, has no counts made up for it", (await machine("fixture-b")) === null || /0 running/.test(String(await machine("fixture-b"))));

  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/compute?item=${demo}#runs` });
  await until(async () => (await ev("document.querySelectorAll('#runs tr[data-run]').length")) || undefined);
  await sleep(300);
  check("?item= shows that item's runs only", (await ev("document.querySelectorAll('#runs tr[data-run]').length")) === 1);

  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/board` });
  await until(async () => (await ev("document.querySelectorAll('.spill.runs').length")) || undefined).catch(() => {});
  const pills = (await ev("[...document.querySelectorAll('.spill.runs')].map(a => a.textContent + ' ' + a.getAttribute('href'))")) as string[];
  check("Board rows show their open runs, linking to the Compute page", pills.includes(`▶ 1 run /fleet/machines?item=${demo}#runs`) && pills.includes(`▶ 1 run /fleet/machines?item=${train}#runs`), pills);

  cli(["run", "end", String(paneRun), "--state", "done", "--note", "cost 0.40 USD"]);
  await send("Page.navigate", { url: `http://127.0.0.1:${PORT}/compute` });
  await until(async () => /1 running/.test(String(await machine("fixture-a"))) || undefined, 10_000).catch(() => {});
  check("ending a run drops it from the counts", /1 running/.test(String(await machine("fixture-a"))), await machine("fixture-a"));

  const p = cli(["procs"]);
  const w = ((p?.warnings ?? []) as string[]).filter((x) => x.includes(" fixture-a "));
  check("board procs warns (and still answers): the 47h process, and now the one whose run ended", w.length === 2 && /fixture-a pid 30 bun at 100% CPU for 47\.0h/.test(w.join("\n")) && /fixture-a pid 40 python3/.test(w.join("\n")) && Array.isArray(p.hosts), p?.warnings);
  await until(async () => existsSync(`${dir}/PROCESSES.md`) || undefined, 10_000).catch(() => {});
  check("PROCESSES.md lists it under Untracked heavy", existsSync(`${dir}/PROCESSES.md`) && /## Untracked heavy \(\d+\)[\s\S]*\| fixture-a \| 30 \|/.test(readFileSync(`${dir}/PROCESSES.md`, "utf8")));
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
