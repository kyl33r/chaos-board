#!/usr/bin/env bun
// What one process-poller pass costs, measured on this machine and each host in compute.host_ssh: wall time
// and CPU time (ours and the children's) of the host read, ssh with and without a shared master
// connection, the bytes read, the board's own work on them (tag, tree, adapt, markdown), what the page
// fetches, and the server's CPU per hour so far. Works on a copy of the board database; nothing live changes.
// Usage: bun scripts/procs-cost.ts [--server-pid PID] [--reps N]
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { DB_PATH } from "../config";

const arg = (k: string) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : undefined; };
const REPS = Number(arg("--reps") ?? 3);
const dir = mkdtempSync(`${tmpdir()}/chaos-cost-`);
process.env.CHAOS_DATA_DIR = dir;
copyFileSync(DB_PATH, `${dir}/board.db`);
const { open } = await import("../store");
const procs = await import("../procs");
const db = open(`${dir}/board.db`);

const cpuMs = (u?: { cpuTime: { user: number; system: number } }) => (u ? Number(BigInt(u.cpuTime.user) + BigInt(u.cpuTime.system)) / 1000 : NaN);
const med = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];
function spawn(argv: string[]) {
  const t = performance.now();
  const r = Bun.spawnSync(argv, { stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: 20_000 });
  return { wall: performance.now() - t, cpu: cpuMs(r.resourceUsage as any), out: r.exitCode === 0 ? r.stdout.toString() : null };
}
const row = (label: string, xs: { wall: number; cpu: number; out: string | null }[]) => {
  const ok = xs.filter((x) => x.out != null);
  if (!ok.length) return console.log(`${label.padEnd(44)} no answer`);
  console.log(`${label.padEnd(44)} wall ${med(ok.map((x) => x.wall)).toFixed(0).padStart(6)} ms   child cpu ${med(ok.map((x) => x.cpu)).toFixed(0).padStart(5)} ms   ${(ok[0].out!.length / 1024).toFixed(0).padStart(4)} KB`);
  return ok[0].out!;
};
const reps = (f: () => ReturnType<typeof spawn>) => Array.from({ length: REPS }, f);

console.log(`reps ${REPS}, median shown\n`);
const outs: { host: string; local: boolean; out: string }[] = [];
for (const t of procs.targets()) {
  const out = row(`${t.host}: the read as polled`, reps(() => spawn(t.argv)));
  if (out) outs.push({ host: t.host, local: t.local, out });
  const side = reps(() => spawn([...t.argv.slice(0, -1), `${t.argv.at(-1)}; echo "#times"; times`])).map((x) => {
    const m = /#times\n.*\n(\d+)m([\d.]+)s (\d+)m([\d.]+)s/.exec(x.out ?? "");
    return { ...x, cpu: m ? (Number(m[1]) * 60 + Number(m[2]) + Number(m[3]) * 60 + Number(m[4])) * 1000 : NaN };
  });
  row(`${t.host}: CPU on that machine (ps, cwd read)`, side);
  if (!t.local) {
    const ssh = t.argv.slice(0, -2), target = t.argv.at(-2)!;
    row(`${t.host}: ssh 'true', no shared connection`, reps(() => spawn([...ssh.filter((w, i) => !/^Control/.test(w) && !/^Control/.test(ssh[i + 1] ?? "")), "-o", "ControlMaster=no", "-o", "ControlPath=none", target, "true"])));
    row(`${t.host}: ssh 'true', as polled`, reps(() => spawn([...ssh, target, "true"])));
  }
}
const fq = reps(() => spawn(["fleetq", "--json", "jobs"]));
row("fleetq --json jobs (tagContext, every pass)", fq);

const nowS = Math.floor(Date.now() / 1000);
const time = (f: () => unknown, n = 5) => { const xs: number[] = []; let v: unknown; for (let i = 0; i < n; i++) { const t = performance.now(); v = f(); xs.push(performance.now() - t); } return { ms: med(xs), v }; };
const hosts = outs.map((o) => ({ host: o.host, local: o.local, reachable: true, error: null, at: Date.now(), procs: procs.parse(o.out, nowS) }));
console.log("");
console.log(`parse                                        ${time(() => outs.map((o) => procs.parse(o.out, nowS))).ms.toFixed(1)} ms for ${hosts.reduce((s, h) => s + h.procs.length, 0)} processes`);
const c = procs.tagContext(db);
console.log(`tagContext (incl. fleetq spawn)              ${time(() => procs.tagContext(db), 3).ms.toFixed(1)} ms`);
const v = time(() => procs.view(db, hosts, c));
console.log(`view (tags + tree)                           ${v.ms.toFixed(1)} ms`);
const views = v.v as ReturnType<typeof procs.view>;
const { adapt } = await import("../runs");
console.log(`runs.adapt                                   ${time(() => adapt(db, { hosts: views, jobs: c.jobs, jobsOk: !!c.jobsOk })).ms.toFixed(1)} ms`);
const md = time(() => procs.markdown(views));
console.log(`markdown                                     ${md.ms.toFixed(1)} ms, ${((md.v as string).length / 1024).toFixed(0)} KB`);
for (const q of ["", "?show=all&scope=all"]) {
  const api = await procs.handle(db, new URL(`http://x/api/procs${q}`), new Request(`http://x/api/procs${q}`));
  const body = api ? await api.text() : "";
  console.log(`GET /api/procs${q.padEnd(31)}${(body.length / 1024).toFixed(0)} KB`);
}
const cpu0 = process.cpuUsage();
procs.view(db, hosts, procs.tagContext(db));
const u = process.cpuUsage(cpu0);
console.log(`one in-process pass (tagContext + view)      ${((u.user + u.system) / 1000).toFixed(0)} ms CPU`);

const spid = arg("--server-pid");
if (spid) {
  const r = spawn(["ps", "-o", "etime=,time=", "-p", spid]);
  const [et, tm] = (r.out ?? "").trim().split(/\s+/);
  const secs = (s: string) => s.split(/[-:]/).map(Number).reverse().reduce((a, x, i) => a + x * [1, 60, 3600, 86400][i], 0);
  if (et && tm) console.log(`\nserver ${spid}: ${secs(tm.split(".")[0]) + Number("0." + (tm.split(".")[1] ?? "0"))} s CPU over ${(secs(et) / 3600).toFixed(2)} h up = ${((secs(tm.split(".")[0]) / secs(et)) * 3600).toFixed(0)} s CPU per hour (own process only)`);
}
db.close();
rmSync(dir, { recursive: true, force: true });
