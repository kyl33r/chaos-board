// Plugins (docs/plugins.md): fleetq's built-in manifest, grants typed by the owner at a terminal and bound to the
// manifest and binary digests, the gate the adapter reads, the strip and the Needs You row, and the contract fixtures.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { BUILTIN, deps, grant, held, list, needsRows, revoke, strip } from "../plugins";
import { gate, read } from "../executor-fleetq";

const dir = mkdtempSync(`${tmpdir()}/chaos-plugins-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const NOW = 1_800_000_000;
let binary: { path: string; digest: string; version: string } | null;
beforeEach(() => { binary = { path: "/opt/fleetq", digest: "aaa", version: "0.1.8" }; deps.locate = () => binary; list(db); db.run("DELETE FROM plugin_grants WHERE 1"); });

describe("grants", () => {
  test("only the owner at a terminal grants; an agent, a browser and an allow-rule run are refused", () => {
    for (const ctx of [{ actor: "cli:pane-a", role: "agent" }, { ...OWNER, browser: true }, { ...OWNER, granted: "rule 3" }, { actor: "cli", role: "owner" }] as Ctx[])
      expect(() => grant(db, ctx, "fleetq", ["jobs.read"])).toThrow("only the owner, at a terminal");
  });
  test("a grant names permissions the manifest asks for, and lasts at most grants.max_duration", () => {
    expect(() => grant(db, OWNER, "fleetq", ["jobs.submit"])).toThrow("doesn't ask for jobs.submit");
    expect(grant(db, OWNER, "fleetq", ["jobs.read"], "120d").grant.until).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 90 * 86_400 + 60); // clamped to grants.max_duration
    expect(() => grant(db, OWNER, "fleetq", ["jobs.read"], "soon")).toThrow("a duration (30d, 3mo) or none");
    expect(() => grant(db, OWNER, "nope", ["jobs.read"])).toThrow("no plugin nope");
    binary = null;
    expect(() => grant(db, OWNER, "fleetq", ["jobs.read"])).toThrow("isn't installed");
  });
  test("a live grant opens the gate; a new binary, expiry or revoke closes it", () => {
    const now = Date.now();
    expect(gate(db, now)).toEqual({ jobs: false, queues: false });
    const g = grant(db, OWNER, "fleetq", ["jobs.read queues.read"], "30d");
    expect(gate(db, now)).toEqual({ jobs: true, queues: true });
    binary = { ...binary!, digest: "bbb" };
    expect(held(db, "fleetq", now + 20_000).size).toBe(0);
    binary = { ...binary!, digest: "aaa" };
    expect(held(db, "fleetq", now + 40_000).has("jobs.read")).toBe(true);
    expect(held(db, "fleetq", now + 31 * 86_400_000).size).toBe(0);
    revoke(db, { actor: "cli:pane-a", role: "agent" }, g.grant.id);
    expect(gate(db, now)).toEqual({ jobs: false, queues: false });
  });
  test("a grant row edited outside the board stops counting", () => {
    grant(db, OWNER, "fleetq", ["jobs.read"]);
    db.run("UPDATE plugin_grants SET permissions = 'jobs.read,queues.read'");
    expect(held(db, "fleetq", Date.now() + 20_000).size).toBe(0);
  });
});

describe("what the pages show", () => {
  test("the strip and the Needs You row follow the grant; absent fleetq shows nothing", () => {
    expect(strip(db, "fleetq", NOW).text).toBe("fleetq found, not granted · chaos plugin grant fleetq jobs.read queues.read");
    expect(needsRows(db)).toMatchObject([{ key: "plugin:fleetq:grant", needs_you: 1, done: false, meta: "chaos plugin grant fleetq jobs.read queues.read" }]);
    grant(db, OWNER, "fleetq", ["jobs.read", "queues.read"]);
    expect(strip(db, "fleetq").text).toMatch(/^fleetq 0\.1\.8 · executor\/v1 ✓ · granted until \d+ \w+$/);
    expect(needsRows(db)[0].done).toBe(true);
    expect(list(db)[0]).toMatchObject({ id: "fleetq", builtin: true, contract_ok: true, granted: ["jobs.read", "queues.read"], grant_line: null });
    binary = null;
    expect(strip(db, "fleetq").text).toBeNull();
    expect(needsRows(db)).toEqual([]);
  });
  test("jobs.read without queues.read: jobs, no queue facts", async () => {
    const call = async (argv: string[]) => (argv[1] === "jobs" ? '{"jobs":[]}' : '{"ordinary":[{"limit_ms":1}]}');
    const r = await read(call, 1, { jobs: true, queues: false });
    expect(r.granted).toBe(true);
    expect(r.raw?.queues).toBeNull();
    expect(await read(call, 2, { jobs: false, queues: false })).toEqual({ raw: null, ok: false, error: null, age_s: null, granted: false });
  });
});

describe("the executor/v1 contract", () => {
  const fx = (n: string) => JSON.parse(readFileSync(`${import.meta.dir}/../contracts/fixtures/executor-v1/${n}.json`, "utf8"));
  const schema = JSON.parse(readFileSync(`${import.meta.dir}/../contracts/executor-v1.schema.json`, "utf8")).$defs;
  const hasRequired = (o: any, def: any) => (def.required ?? []).every((k: string) => k in o);
  test("each fixture carries its definition's required fields, and fleetq's manifest names the contract", () => {
    expect(hasRequired(fx("hello"), schema.hello)).toBe(true);
    expect(fx("hello").contracts).toContain(BUILTIN.fleetq.contracts[0]);
    expect(fx("jobs").jobs.every((j: any) => hasRequired(j, schema.job))).toBe(true);
    expect(hasRequired(fx("queues"), schema.queues)).toBe(true);
  });
  test("the board reads the fixtures into rows and a queue strip", async () => {
    const { fromFleetq, queueStrip } = await import("../jobs");
    const rows = fromFleetq(fx("jobs").jobs, [], 1_800_000_400_000);
    expect(rows.map((r) => [r.id, r.pane, r.group])).toEqual([["a1b2c3d4", "release-notes", "running"], ["b2c3d4e5", "backtest", "queued"], ["c3d4e5f6", "release-notes", "done"]]);
    expect(queueStrip(fx("queues"), fx("jobs").jobs, 1_800_000_400_000).queues[0]).toMatchObject({ queue: "≤ 30 min", queued: 1, running: 1 });
  });
});
