// Probe times (probes.ts, docs/processes.md "Probe times"): per machine and kind of read, the last attempt,
// ok or the error, the cadence and why, and the next attempt (a retry while backing off). Fixtures only.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI } from "../store";
import { call } from "../api";
import { answer, noteWatch, pollOnce, stopPoller, view as procView, type Target } from "../procs";
import * as probes from "../probes";
import { probeHost, clearProbeCache, snapshot } from "../compute";
import { brief } from "../brief";
import { ensure } from "../runs";

const dir = mkdtempSync(`${tmpdir()}/chaos-probes-`);
process.env.CHAOS_DATA_DIR = dir;
const db = open(`${dir}/t.db`);
afterAll(() => { stopPoller(); closeDb(db); rmSync(dir, { recursive: true, force: true }); delete process.env.CHAOS_DATA_DIR; });

const T = Date.now();
const OUT = "#ps\n  10     1 me   01:00:00  1.0 1024 S    bun eval.ts\n#cwd\n#end\n";
const HOSTS: Target[] = [{ host: "alpha", local: false, argv: ["ssh", "alpha"] }, { host: "beta", local: false, argv: ["ssh", "beta"] }];
const run = async (argv: string[]) => (argv.includes("beta") ? null : OUT);
const row = (kind: string, host: string) => probes.view(db, T).find((p) => p.kind === kind && p.host === host)!;
beforeEach(async () => {
  stopPoller(); ensure(db); probes.ensure(db);
  db.exec("DELETE FROM probes; DELETE FROM runs");
  await call(db, "settings.set", { key: "procs.poll_s", value: "30" }, UI);
  await call(db, "settings.set", { key: "procs.idle_poll_s", value: "300" }, UI);
});

describe("the process read", () => {
  test("each read records its time, ok, cadence and why, and the next read; an unreachable machine its error and retry", async () => {
    await pollOnce(db, run, T, HOSTS);
    expect(row("process", "alpha")).toMatchObject({ at: T, ok: true, error: null, cadence_s: 300, why: "idle: no page open, no run", next_at: T + 300_000 });
    expect(row("process", "beta")).toMatchObject({ at: T, ok: false, error: "ssh did not answer", cadence_s: 300, why: "backing off (1 missed)", next_at: T + 600_000 });
    expect(probes.line(row("process", "beta"), T + 5_000)).toMatch(/^process \d\d:\d\d:\d\d, 5 s ago, error: ssh did not answer; retry in 10 min \(every 300 s: backing off \(1 missed\)\)$/);
  });

  test("a page opening moves every machine's next read at once, with the reason", async () => {
    await pollOnce(db, run, T, HOSTS);
    noteWatch(T + 1_000);
    await pollOnce(db, run, T + 5_000, HOSTS); // nothing due yet: only the schedule moves
    expect(row("process", "alpha")).toMatchObject({ at: T, cadence_s: 30, why: "page open", next_at: T + 30_000 });
    expect(row("process", "beta")).toMatchObject({ cadence_s: 30, why: "backing off (1 missed)", next_at: T + 60_000 });
  });

  test("board procs --json carries last_probe_at, last_probe_ok, next_probe_at, cadence_s per machine, and every read", async () => {
    await pollOnce(db, run, T, HOSTS);
    const r = answer(db, procView(db, [{ host: "alpha", local: false, reachable: true, error: null, at: T, procs: [] }]), { show: "all" });
    expect(r.hosts[0]).toMatchObject({ last_probe_at: T, last_probe_ok: true, next_probe_at: T + 300_000, cadence_s: 300, cadence_why: "idle: no page open, no run" });
    expect(r.hosts[0].reads[0]).toMatchObject({ kind: "process", host: "alpha", at: T }); // then fleetq, where the machine has it
  });
});

describe("on-demand reads", () => {
  test("the health probe: a next time only while a Compute page asks; fleetq shows on every machine", async () => {
    clearProbeCache();
    await probeHost("alpha", async () => "load 1 2 3\n", T, { hostProbe: ["ssh"], hostSsh: { alpha: "alpha" } });
    expect(row("health", "alpha")).toMatchObject({ ok: true, cadence_s: 60, next_at: null, why: "on demand, cached 60 s; nobody asking" });
    probes.notePage(T);
    expect(row("health", "alpha")).toMatchObject({ next_at: T + 60_000, why: "on demand, cached 60 s; page open" });
    await snapshot({ run: async () => null, now: T });
    const fq = probes.forHost(probes.view(db, T), "alpha").find((p) => p.kind === "fleetq")!;
    expect(fq).toMatchObject({ ok: false, error: "fleetq --json didn't answer" });
    expect(fq.why).toContain(`fleetq on ${probes.here()}`);
  });
});

describe("where the times show", () => {
  test("board brief lists every machine's read; PROCESSES.md has a probe-times section", async () => {
    await pollOnce(db, run, T, HOSTS);
    const id = ((await call(db, "item.add", { table: "Work", title: "Probe" }, UI)) as any).item.id;
    const text = brief(db, id).compact;
    expect(text).toMatch(/\nmachines:\n {2}alpha: read \d\d:\d\d:\d\d, \d+ s ago, ok; next in .+ \(every 300 s: idle: no page open, no run\)\n {2}beta: read .+error: ssh did not answer; retry in/);
    const md = readFileSync(`${dir}/PROCESSES.md`, "utf8");
    expect(md).toMatch(/## Probe times[\s\S]*- \*\*beta\*\*: process .+error: ssh did not answer; retry in/);
  });
});
