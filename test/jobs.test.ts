// The Jobs page (docs/runs.md, "The Jobs page"): fleetq's jobs and the board's runs as rows, reasons in plain
// words, the queue strip, the last good read when fleetq is down, and only read commands sent to fleetq.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open } from "../store";
import { fromBoard, fromFleetq, jobsView, queueStrip, read, reason } from "../jobs";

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
    const v = await jobsView(db, call, NOW + 10 * MIN);
    expect(v.rows.filter((x) => x.source === "fleetq").map((x) => x.id)).toEqual(["r", "q", "done"]);
  });
});
