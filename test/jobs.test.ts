// The Jobs page (docs/runs.md, "The Jobs page"): fleetq's jobs and the board's runs as rows, reasons in plain
// words, the queue strip, the last good read when fleetq is down, and only read commands sent to fleetq.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open } from "../store";
import { fromBoard, fromFleetq, jobsView, projectRollup, queueStrip, read, reason, rollup } from "../jobs";
import { deps as pluginDeps, grant } from "../plugins";

const dir = mkdtempSync(`${tmpdir()}/chaos-jobs-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const NOW = 1_800_000_000_000, MIN = 60_000;
const job = (o: any = {}) => ({ id: "j1", state: "running", host: "host-a", labels: ["host-a", "pane=pane-a"], kind: "command", queue_limit_ms: 30 * MIN, submitted_at_ms: NOW - 20 * MIN, started_at_ms: NOW - 10 * MIN, stats: { peak_sampled_footprint_bytes: 2 ** 30 }, ...o });

describe("reasons in plain words", () => {
  test("each way a job can end without success", () => {
    expect(reason(job({ state: "failed", outcome: { state: "failed", exit_code: 1 } }))).toBe("exited 1");
    expect(reason(job({ state: "timed_out", outcome: { state: "timed_out" } }))).toBe("hit its 30 min limit");
    expect(reason(job({ state: "stalled", outcome: { state: "stalled", message: "no output for 10 min" } }))).toBe("stalled: no progress, so fleetq stopped it: no output for 10 min");
    expect(reason(job({ state: "cancelled", cancellation_requested: true, outcome: { state: "cancelled" } }))).toBe("cancelled on request");
    expect(reason(job({ state: "failed", outcome: { state: "failed", signal: 9 } }))).toBe("killed by signal 9");
    expect(reason(job({ state: "spawn_failed", outcome: { state: "spawn_failed", stage: "setup", message: "bun not found" } }))).toBe("couldn't start during setup: bun not found");
    expect(reason(job({ state: "succeeded", outcome: { state: "succeeded", exit_code: 0 } }))).toBeNull();
  });
});

describe("rows", () => {
  test("a fleetq job: pane from its label, CPU as cores, peak memory, the run's items and disk delta, the log and result commands", () => {
    const runs = [{ id: 7, source: "fleetq", ext: "j2", items: [42], pane: null, disk: { start: 10, end: 4, delta: -6 } }] as any;
    const [r] = fromFleetq([job({ id: "j2", state: "succeeded", outcome: { state: "succeeded", exit_code: 0, finished_at_ms: NOW - 5 * MIN, command_user_cpu_seconds: 300, command_system_cpu_seconds: 0 } })], runs, NOW);
    expect(r).toMatchObject({ source: "fleetq", class: "job", group: "done", host: "host-a", pane: "pane-a", items: [42], queue: "≤ 30 min", duration_s: 300, wait_s: 600,
      cpu_cores: 1, peak_mem: 2 ** 30, exit: 0, disk_delta: -6, logs: "fleetq logs j2", result: "fleetq result j2", reason: null });
    expect(fromFleetq([job({ kind: "probe" })], [], NOW)[0].class).toBe("probe");
  });
  test("a board run that skipped fleetq is a row too, with why it failed", () => {
    const [r] = fromBoard([{ id: 3, source: "pane", machine: "host-b", pane: "pane-b", items: [5], label: "bun test", started_at: NOW / 1000 - 600, ended_at: NOW / 1000, state: "failed", exit_code: 2, note: "", disk: null }] as any);
    expect(r).toMatchObject({ id: "run-3", source: "board", group: "failed", reason: "failed (exit 2)", logs: null });
  });
  test("the queue strip: depth, running, and the oldest wait per queue", () => {
    const s = queueStrip({ ordinary: [{ limit_ms: 30 * MIN, queued: 2, running: 1, accepting: true }], maintenance: { admission_open: true, dispatch_open: true } },
      [job({ state: "queued", submitted_at_ms: NOW - 45 * MIN }), job({ id: "j3", state: "queued", submitted_at_ms: NOW - 5 * MIN })], NOW);
    expect(s.queues).toEqual([{ queue: "≤ 30 min", queued: 2, running: 1, accepting: true, oldest_wait_s: 45 * 60 }]);
  });
});

describe("reading fleetq", () => {
  test("only read commands; when fleetq stops answering, the last good read with its age and why", async () => {
    const seen: string[][] = [];
    let up = true;
    const call = async (argv: string[]) => { seen.push(argv); if (!up) return null; return argv[1] === "jobs" ? JSON.stringify({ jobs: [{ job: job() }] }) : JSON.stringify({ ordinary: [] }); };
    const a = await read(call, NOW);
    expect(a).toMatchObject({ ok: true, age_s: 0 });
    up = false;
    const b = await read(call, NOW + 5 * MIN);
    expect(b).toMatchObject({ ok: false, age_s: 300, error: "fleetq didn't answer (not installed, down, or the daemon timed out)" });
    expect(b.raw?.jobs).toHaveLength(1);
    expect(new Set(seen.map((x) => x.slice(1, 2).join("")))).toEqual(new Set(["jobs", "queues"]));
    expect(seen.every((x) => x.includes("--json"))).toBe(true);
  });
  test("the view: running and queued first, then the last 24 h, newest first", async () => {
    const call = async (argv: string[]) => (argv[1] === "jobs" ? JSON.stringify({ jobs: [
      { job: job({ id: "old", state: "succeeded", outcome: { state: "succeeded", finished_at_ms: NOW - 3 * 86_400_000 } }) },
      { job: job({ id: "done", state: "failed", outcome: { state: "failed", exit_code: 1, finished_at_ms: NOW - MIN } }) },
      { job: job({ id: "q", state: "queued", started_at_ms: null }) },
      { job: job({ id: "r", state: "running" }) },
    ] }) : JSON.stringify({ ordinary: [] }));
    pluginDeps.locate = () => ({ path: "/opt/fleetq", digest: "d1", version: "0.1.8" });
    const before = await jobsView(db, call, NOW + 10 * MIN);
    expect(before.rows.filter((x) => x.source === "fleetq")).toEqual([]);
    expect(before.fleetq).toMatchObject({ granted: false, error: null });
    expect(before.plugin.text).toBe("fleetq found, not granted · chaos plugin grant fleetq jobs.read queues.read");
    grant(db, { actor: "cli:owner", role: "owner" }, "fleetq", ["jobs.read", "queues.read"]);
    const v = await jobsView(db, call, NOW + 10 * MIN);
    expect(v.rows.filter((x) => x.source === "fleetq").map((x) => x.id)).toEqual(["r", "q", "done"]);
  });
});

describe("the rollup on the Spend page", () => {
  const done = (o: any) => job({ state: "succeeded", outcome: { state: "succeeded", exit_code: 0, command_user_cpu_seconds: 600, command_system_cpu_seconds: 0, finished_at_ms: NOW - 5 * MIN }, ...o });
  test("per pane and per class in the window: jobs, failed, CPU, wall, wait, peak memory; older jobs only in the trend", () => {
    const jobs = [
      done({ id: "a", kind: "check:tests" }),
      done({ id: "b", kind: "check:tests", state: "failed", outcome: { state: "failed", exit_code: 1, command_user_cpu_seconds: 100, command_system_cpu_seconds: 20, finished_at_ms: NOW - MIN } }),
      done({ id: "c", labels: ["host-a"], kind: undefined }),
      done({ id: "old", outcome: { state: "succeeded", command_user_cpu_seconds: 999, finished_at_ms: NOW - 3 * 86_400_000 } }),
      job({ id: "q", state: "queued", started_at_ms: null }),
    ];
    const r = rollup(jobs, 86_400, NOW);
    expect(r.by_pane).toEqual([
      { name: "pane-a", jobs: 2, failed: 1, cpu_s: 720, wall_s: 300 + 540, wait_s: 1200, peak_mem: 2 ** 30 },
      { name: "no pane", jobs: 1, failed: 0, cpu_s: 600, wall_s: 300, wait_s: 600, peak_mem: 2 ** 30 },
    ]);
    expect(r.by_class.map((x) => [x.name, x.jobs, x.cpu_s])).toEqual([["check:tests", 2, 720], ["command", 1, 600]]);
    expect(r.total).toMatchObject({ jobs: 3, failed: 1, cpu_s: 1320 });
    const a = r.trend.panes.find((x) => x.pane === "pane-a")!;
    expect(a.cpu_s).toEqual([0, 0, 0, 999, 0, 0, 720]); // three days ago, and today
  });
  test("per project: each pane's row counts in every project it is in; panes in none are left out", () => {
    const row = (name: string, cpu_s: number, peak_mem: number | null = null) => ({ name, jobs: 1, failed: 0, cpu_s, wall_s: 10, wait_s: 1, peak_mem });
    const r = projectRollup([row("a", 100, 5), row("b", 40, 9), row("c", 7)], { a: ["atlas"], b: ["atlas", "beacon"] });
    expect(r).toEqual([
      { name: "atlas", jobs: 2, failed: 0, cpu_s: 140, wall_s: 20, wait_s: 2, peak_mem: 9 },
      { name: "beacon", jobs: 1, failed: 0, cpu_s: 40, wall_s: 10, wait_s: 1, peak_mem: 9 },
    ]);
  });
  test("more than 5 panes: the top 5 by CPU and the rest as other", () => {
    const jobs = Array.from({ length: 7 }, (_, n) => done({ id: `p${n}`, labels: [`pane=p${n}`], outcome: { state: "succeeded", command_user_cpu_seconds: (n + 1) * 10, finished_at_ms: NOW - MIN } }));
    const t = rollup(jobs, 86_400, NOW).trend.panes;
    expect(t.map((x) => x.pane)).toEqual(["p6", "p5", "p4", "p3", "p2", "other (2)"]);
    expect(t.at(-1)!.cpu_s.at(-1)).toBe(30);
  });
});
