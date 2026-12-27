// The Fleet page (docs/fleet.md): one row per agent with its state, item, open jobs and last report, grouped by
// table; the executor's jobs and queues only once the owner granted them; `chaos fleet --short`.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open } from "../store";
import { agents, fleetView, grouped, shortLines, stateOf } from "../fleet";
import { deps as pluginDeps, grant } from "../plugins";

const dir = mkdtempSync(`${tmpdir()}/chaos-fleet-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const NOW = 1_900_000_000_000, MIN = 60_000, S = NOW / 1000;
const job = (o: any = {}) => ({ id: "j", state: "running", labels: ["pane=alpha"], queue_limit_ms: 30 * MIN, submitted_at_ms: NOW - 9 * MIN, started_at_ms: NOW - 5 * MIN, ...o });
const none = () => null;

describe("an agent's one state", () => {
  test("waiting on the owner first, then limited, stale, running, idle or paused; exited is not an agent", () => {
    expect(stateOf(["moving", "denied"], true)).toBe("waiting");
    expect(stateOf(["moving", "limited"], true)).toBe("limited");
    expect(stateOf(["moving"], true)).toBe("stale");
    expect(stateOf(["moving"], false)).toBe("running");
    expect(stateOf(["paused"], false)).toBe("paused");
    expect(stateOf([], false)).toBe("idle");
    expect(stateOf(["exited", "denied"], false)).toBeNull();
  });
});

describe("rows", () => {
  test("open jobs by the pane= label with the oldest wait; finished jobs and other panes don't count", () => {
    const jobs = [job(), job({ id: "q1", state: "queued", submitted_at_ms: NOW - 4 * MIN }), job({ id: "q2", state: "queued", submitted_at_ms: NOW - 2 * MIN }),
      job({ id: "d", state: "succeeded" }), job({ id: "b", labels: ["pane=beta"] })];
    const [a] = agents([{ name: "alpha", table: "Launch", states: ["moving"] }], () => ({ id: 7, title: "Release notes" }), jobs, [], new Map([["alpha", S - 180]]), NOW);
    expect(a).toEqual({ pane: "alpha", table: "Launch", state: "running", item: { id: 7, title: "Release notes" }, jobs: 3, queued: 2, oldest_wait_s: 240, stale_s: null, reported_s: 180 });
  });
  test("a stale run makes its pane stale, with the age of its last beat; no report reads as null", () => {
    const [a] = agents([{ name: "delta", table: null, states: ["moving"] }], none, [], [{ pane: "delta", state: "stale", last_beat: S - 22 * 60 }], new Map(), NOW);
    expect(a).toMatchObject({ state: "stale", stale_s: 1320, table: "No table", reported_s: null });
  });
  test("grouped by table, No table last; the counts row", () => {
    const list = agents([
      { name: "a", table: null, states: ["idle"] }, { name: "b", table: "Alpha", states: ["waiting"] },
      { name: "c", table: "Alpha", states: ["moving"] }, { name: "d", table: "Beta", states: ["exited"] },
    ], none, [], [], new Map(), NOW);
    const g = grouped(list);
    expect(g.tables.map((t) => [t.name, t.agents.map((x) => x.pane)])).toEqual([["Alpha", ["b", "c"]], ["No table", ["a"]]]);
    expect(g.counts).toEqual({ agents: 3, running: 1, waiting: 1, limited: 0, stale: 0, idle: 1, paused: 0 });
  });
  test("1,000 agents and 3,000 jobs shape inside the render budget", () => {
    const panes = Array.from({ length: 1000 }, (_, i) => ({ name: `p${i}`, table: `t${i % 20}`, states: ["moving"] }));
    const jobs = Array.from({ length: 3000 }, (_, i) => job({ id: `j${i}`, labels: [`pane=p${i % 1000}`], state: i % 3 ? "running" : "queued" }));
    const t0 = performance.now();
    const g = grouped(agents(panes, none, jobs, [], new Map(), NOW));
    expect(performance.now() - t0).toBeLessThan(100);
    expect(g.counts.agents).toBe(1000);
    expect(g.tables).toHaveLength(20);
  });
});

describe("the view", () => {
  test("ungranted: agents with no jobs and no queue strip; granted: jobs and queues appear; --short lines", async () => {
    db.run("INSERT INTO panes (name, state) VALUES ('alpha', 'busy'), ('beta', 'waiting')");
    const call = async (argv: string[]) => (argv[1] === "jobs"
      ? JSON.stringify({ jobs: [{ job: job() }, { job: job({ id: "q", state: "queued", submitted_at_ms: NOW - 3 * MIN }) }] })
      : JSON.stringify({ ordinary: [{ limit_ms: 30 * MIN, queued: 1, running: 1, accepting: true }] }));
    pluginDeps.locate = () => ({ path: "/opt/fleetq", digest: "d1", version: "0.1.8" });
    const before = await fleetView(db, call, NOW);
    expect(before.fleetq.granted).toBe(false);
    expect(before.strip).toBeNull();
    expect(before.plugin.text).toBe("fleetq found, not granted · chaos plugin grant fleetq jobs.read queues.read");
    expect(before.tables.flatMap((t) => t.agents).map((a) => [a.pane, a.state, a.jobs])).toEqual([["alpha", "running", 0], ["beta", "waiting", 0]]);

    grant(db, { actor: "cli:owner", role: "owner" }, "fleetq", ["jobs.read", "queues.read"], "30d", S);
    const v = await fleetView(db, call, NOW + 20_000);
    expect(v.tables.flatMap((t) => t.agents).find((a) => a.pane === "alpha")).toMatchObject({ jobs: 2, queued: 1 });
    expect(v.strip?.queues.map((q) => [q.queued, q.running])).toEqual([[1, 1]]);
    const lines = shortLines(v);
    expect(lines[1]).toBe("2 agents · 1 running · 1 waiting on you");
    expect(lines).toContain("beta  -  waiting on you  reported -");
  });
});
