// The run record (docs/runs.md): one table of what runs on each machine, whatever started it. Panes and
// launchers submit runs; adapters feed fleetq jobs and tagged long-running processes into the same table;
// the counters read only the table. Fixtures and a scratch board only; the fake token is built at run time.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import { adapt, beat, end, fromFleetq, fromProcesses, get, handle, heavy, list, machines, start, summary, upsert, ensure, ensureToken } from "../runs";

const dir = mkdtempSync(`${tmpdir()}/chaos-runs-`);
process.env.CHAOS_DATA_DIR = dir;
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });

const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const agent: Ctx = { actor: "cli:worker", role: "agent" };
const FAKE = "ghp_" + Array.from({ length: 36 }, (_, i) => "aZ3kQ9mX7pL2vR8tW5yB4nC6"[(i * 5 + 1) % 24]).join("");
const T = 1_800_000_000;
let item = 0;
beforeEach(async () => {
  ensure(db); db.exec("DELETE FROM runs");
  item = ((await call(db, "item.add", { table: "Work", title: "Train the model", owner: "worker" }, OWNER)) as any).item.id;
});

type N = { pid: number; started: number; elapsed_s: number; cpu: number; exe: string; cmd: string; tag: any; tags: any[]; children: N[] };
const node = (pid: number, o: Partial<N> = {}): N => ({ pid, started: T - (o.elapsed_s ?? 7200), elapsed_s: 7200, cpu: 1, exe: "bun", cmd: `bun job-${pid}.ts`, children: [], ...o, tag: o.tag ?? null, tags: o.tags ?? (o.tag ? [o.tag] : []) });

describe("a run's life", () => {
  test("start (label redacted, item from the pane), beat, end with a note and exit code; ending twice is a no-op", () => {
    const r = start(db, agent, { label: `python3 train.py --token ${FAKE} API_KEY=${FAKE}` }, T);
    expect(r).toMatchObject({ source: "pane", state: "running", item, pane: "worker", started_at: T, last_beat: T });
    expect(r.label).toBe("python3 train.py --token [redacted] API_KEY=[redacted]");
    expect(beat(db, r.id, T + 60).last_beat).toBe(T + 60);
    const e = end(db, agent, r.id, { state: "failed", note: "cost 1.20 USD", exit: 3 }, T + 90);
    expect(e).toMatchObject({ state: "failed", exit_code: 3, note: "cost 1.20 USD", ended_at: T + 90 });
    expect(end(db, agent, r.id, { state: "done" }, T + 99)).toMatchObject({ state: "failed", ended_at: T + 90 });
    expect(() => beat(db, r.id, T + 100)).toThrow(/has ended/);
    expect(() => end(db, agent, r.id, { state: "stale" })).toThrow(/done or failed/);
    expect(() => start(db, agent, { label: "x", item: 99999 })).toThrow(/no item/);
    expect(JSON.stringify(list(db, { state: "all" }, T + 100))).not.toContain(FAKE);
  });

  test("no heartbeat for runs.stale_min reads as stale, is listed and counted; a beat brings it back", () => {
    const r = start(db, agent, { label: "long eval", machine: "mini" }, T);
    expect(get(db, r.id, T + 9 * 60).state).toBe("running");
    expect(get(db, r.id, T + 11 * 60).state).toBe("stale");
    expect(list(db, { state: "stale" }, T + 11 * 60).map((x) => x.id)).toEqual([r.id]);
    expect(machines(list(db, {}, T + 11 * 60), [], ["mini"], T + 11 * 60)[0]).toMatchObject({ machine: "mini", running: 0, stale: 1 });
    beat(db, r.id, T + 11 * 60);
    expect(get(db, r.id, T + 11 * 60).state).toBe("running");
  });
});

describe("adapters into the same record", () => {
  const job = (id: string, host = "mini", pane: string | null = "worker") => ({ id, host, pane, label: "pane=worker", started_s: T - 600 });

  test("fleetq: each running job is one run (source fleetq, item from its pane); a gone job ends only where fleetq could see", () => {
    upsert(db, "fleetq", fromFleetq([job("aaaa1111"), job("bbbb2222", "emu")], () => [item]), ["mini", "emu"], T);
    upsert(db, "fleetq", fromFleetq([job("aaaa1111"), job("bbbb2222", "emu")], () => [item]), ["mini", "emu"], T + 30);
    const rows = list(db, {}, T + 30);
    expect(rows.map((r) => [r.source, r.ext, r.machine, r.item, r.last_beat]).sort()).toEqual([["fleetq", "aaaa1111", "mini", item, T + 30], ["fleetq", "bbbb2222", "emu", item, T + 30]]);
    upsert(db, "fleetq", [], ["mini"], T + 60);
    expect(list(db, { state: "all" }, T + 60).map((r) => [r.ext, r.state])).toEqual([["bbbb2222", "running"], ["aaaa1111", "done"]]);
    expect(() => end(db, agent, list(db, {}, T + 60)[0].id, { state: "done" })).toThrow(/comes from fleetq/);
  });

  test("processes: a long-running process with its own explicit or path tag is a run; inherited, pane and young ones aren't", () => {
    const tag = (source: string) => ({ item, source, pane: null });
    const tree = [{ host: "mini", roots: [
      node(10, { tag: tag("explicit"), children: [node(11, { tag: tag("inherited") })] }),
      node(20, { tag: tag("path") }),
      node(30, { tag: tag("pane") }),
      node(40, { tag: tag("explicit"), elapsed_s: 60 }),
      node(50, { tag: tag("explicit") }),
    ] }];
    const seen = fromProcesses(tree, 300, new Set(["mini:50"]));
    expect(seen.map((s) => [s.ext, s.pid, s.items])).toEqual([[`mini:10:${T - 7200}`, 10, [item]], [`mini:20:${T - 7200}`, 20, [item]]]);
    upsert(db, "process", seen, ["mini"], T);
    upsert(db, "process", seen.slice(1), ["mini"], T + 30);
    expect(list(db, { state: "all" }, T + 30).map((r) => [r.pid, r.state])).toEqual([[20, "running"], [10, "done"]]);
  });

  test("a pane run that named a pid heartbeats itself while that pid lives", () => {
    const r = start(db, agent, { label: "nohup eval", machine: "mini", pid: 77 }, T);
    adapt(db, { hosts: [{ host: "mini", reachable: true, roots: [node(77)] }], jobs: [], jobsOk: false }, T + 20 * 60);
    expect(get(db, r.id, T + 20 * 60)).toMatchObject({ state: "running", last_beat: T + 20 * 60 });
    adapt(db, { hosts: [{ host: "mini", reachable: true, roots: [] }], jobs: [], jobsOk: false }, T + 40 * 60);
    expect(get(db, r.id, T + 40 * 60).state).toBe("stale");
  });
});

describe("heavy processes", () => {
  test("over the CPU and age thresholds: untracked unless tagged or under a run's pid", () => {
    const runs = [start(db, agent, { label: "tracked", machine: "MINI", pid: 60 }, T)];
    const h = heavy([{ host: "mini", roots: [node(1, { cpu: 100, elapsed_s: 47 * 3600 }), node(2, { cpu: 99, tag: { item, source: "path", pane: null } }), node(60, { cpu: 5, children: [node(61, { cpu: 95 })] }), node(3, { cpu: 100, elapsed_s: 600 }), node(4, { cpu: 20 })] }], runs, 80, 3600);
    expect(h.map((x) => [x.pid, x.tracked])).toEqual([[1, false], [2, true], [61, true]]);
    expect(machines(runs, h, ["mini"], T)[0]).toMatchObject({ machine: "mini", running: 1, heavy: 3, untracked: 1 });
  });
});

describe("the counters never touch fleetq", () => {
  test("with no fleetq on PATH, run.list counts runs per machine from the record alone", async () => {
    const path = process.env.PATH;
    process.env.PATH = dir;
    try {
      start(db, agent, { label: "eval a", machine: "laptop" });
      start(db, agent, { label: "eval b", machine: "laptop" });
      upsert(db, "fleetq", fromFleetq([{ id: "cccc3333", host: "mini", pane: null, label: null, started_s: Math.floor(Date.now() / 1000) - 60 }], () => []), ["mini"]);
      const s = (await call(db, "run.list", {}, agent)) as ReturnType<typeof summary>;
      expect(s.machines.map((m) => [m.machine, m.running]).sort()).toEqual([["laptop", 2], ["mini", 1]]);
    } finally { process.env.PATH = path; }
    expect(readFileSync(`${import.meta.dir}/../runs.ts`, "utf8")).not.toMatch(/spawn|fleetq --json|Bun\.\$/);
    expect(readFileSync(`${import.meta.dir}/../public/pages/compute.js`, "utf8")).toMatch(/stat\("Runs"/);
  });
});

describe("launchers over HTTP", () => {
  test("POST /api/runs/* needs this machine's run token; GET /api/runs is the summary", async () => {
    ensureToken();
    const token = readFileSync(`${dir}/run-token`, "utf8").trim();
    const post = (path: string, body: object, t?: string) => handle(db, new URL(`http://x${path}`), new Request(`http://x${path}`, { method: "POST", headers: t ? { "x-chaos-run-token": t } : {}, body: JSON.stringify(body) }));
    expect((await post("/api/runs/start", { label: "eval" }))!.status).toBe(401);
    expect((await post("/api/runs/start", { label: "eval" }, "x".repeat(token.length)))!.status).toBe(401);
    const s = await (await post("/api/runs/start", { label: "eval", item, pane: "launcher-1" }, token))!.json();
    expect(s.run).toMatchObject({ item, pane: "launcher-1", state: "running" });
    expect((await (await post("/api/runs/end", { id: s.run.id, state: "done", exit: 0 }, token))!.json()).run.state).toBe("done");
    expect((await post("/api/runs/beat", { id: 424242 }, token))!.status).toBe(404);
    const g = await (await handle(db, new URL("http://x/api/runs"), new Request("http://x/api/runs")))!.json();
    expect(g).toHaveProperty("machines");
  });
});

describe("board run exec (the wrapper)", () => {
  test("records, runs and ends the command with its exit code; argv secrets are never printed or stored", () => {
    const env: Record<string, string> = { ...(process.env as Record<string, string>), CHAOS_DB: `${dir}/w.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir };
    for (const k of Object.keys(env)) if (/^(FOCUS_|OM_PANE$|CMUX_|CLAUDE)/.test(k)) delete env[k];
    const r = Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, "run", "exec", "--", "sh", "-c", "echo out; exit 3", "x", "--token", FAKE], { env });
    expect(r.exitCode).toBe(3);
    expect(r.stdout.toString()).toBe("out\n");
    expect(r.stderr.toString()).toMatch(/run #1 started[\s\S]*run #1 failed \(exit 3\)/);
    expect(r.stdout.toString() + r.stderr.toString()).not.toContain(FAKE);
    const w = open(`${dir}/w.db`);
    const row = w.query<any, []>("SELECT * FROM runs").get();
    expect(row).toMatchObject({ state: "failed", exit_code: 3, label: "sh -c echo out; exit 3 x --token [redacted]" });
    expect(row.pid).toBeGreaterThan(0);
  });
});
