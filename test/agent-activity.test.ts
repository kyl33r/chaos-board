// Agent activity in the ledger (decisions.ts, docs/decisions.md "Agent activity"): decide start opens a row in
// progress for the pane and its agent, decide finish supersedes it with how it ended and how long it ran, the
// active list and its stale mark (ledger.active_stale_h), the page's strip and the Focus chip, and the CLI.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call, errorOut } from "../api";
import { classify } from "../perm-classes";
import { active, handle, list, verify } from "../decisions";
import { setSetting } from "../settings";
import { run, ROOT, tempBoard } from "./helpers";

const dir = mkdtempSync(`${tmpdir()}/chaos-activity-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const pane: Ctx = { actor: "cli:pane-a", role: "agent" };
const refusal = async (p: Promise<unknown>) => { try { await p; } catch (e) { return errorOut(e).error as { code: string; message: string; fix: string }; } throw new Error("not refused"); };
const start = async (a: Record<string, unknown>) => ((await call(db, "decide.start", a, pane)) as any);
const finish = async (a: Record<string, unknown>) => ((await call(db, "decide.finish", a, pane)) as any);

describe("decide start", () => {
  test("opens a row in progress for the calling pane; the agent is the title's word before its colon; kind run, basis judgment", async () => {
    const r = await start({ title: "builder: ship the strip", project: "alpha" });
    expect(r.id).toBe(r.decision.id);
    expect(r.decision).toMatchObject({ status: "in progress", agent: "builder", by: "pane-a", kind: "run", basis: "judgment", current: true });
    expect(r.decision.active_since).toBe(r.decision.at);
    expect(r.compact).toContain(`chaos decide finish ${r.id} --status applied`);
  });
  test("--agent wins over the title; a title without a colon has no agent; another status is refused", async () => {
    expect((await start({ title: "reviewer: read the diff", project: "alpha", agent: "second-look" })).decision.agent).toBe("second-look");
    expect((await start({ title: "Sweep the old branches", project: "beta" })).decision.agent).toBe("");
    const e = await refusal(start({ title: "x", project: "alpha", status: "applied" }));
    expect([e.code, e.fix]).toEqual(["invalid", "chaos decide finish <id> --status applied"]);
  });
  test("is a go class in audit mode, like decide", () => {
    expect(["decide start", "decide finish", "decide list"].map((c) => classify(c)?.kind)).toEqual(["go", "go", "go"]);
  });
});

describe("the active list", () => {
  test("every current row in progress, oldest first, with its age; a plain decide --status \"in progress\" counts too", async () => {
    await call(db, "decide", { title: "Load test", project: "beta", kind: "run", basis: "default", status: "in progress" }, pane);
    const now = Math.floor(Date.now() / 1000);
    const rows = active(db, now + 60);
    expect(rows.map((r) => r.title)).toEqual(["builder: ship the strip", "reviewer: read the diff", "Sweep the old branches", "Load test"]);
    expect(rows.every((r) => r.age_s >= 60 && !r.stale)).toBe(true);
    expect(rows.map((r) => r.agent)).toEqual(["builder", "second-look", "", ""]);
    expect(list(db, { active: true }).length).toBe(4);
  });
  test("a plain decide row titled \"name: task\" names its agent in the active list (stored rows unchanged)", async () => {
    const r = ((await call(db, "decide", { title: "sweeper: prune the caches", project: "beta", kind: "run", basis: "default", status: "in progress" }, pane)) as any).decision;
    expect(r.agent).toBe("");
    expect(active(db).find((x) => x.id === r.id)!.agent).toBe("sweeper");
    await call(db, "decide.finish", { id: r.id, status: "applied", chosen: "pruned" }, pane);
  });
  test("stale after ledger.active_stale_h hours (default 6)", async () => {
    const now = Math.floor(Date.now() / 1000);
    expect(active(db, now + 6 * 3600 + 5).every((r) => r.stale)).toBe(true);
    setSetting(db, OWNER, "ledger.active_stale_h", 24);
    expect(active(db, now + 6 * 3600 + 5).some((r) => r.stale)).toBe(false);
    setSetting(db, OWNER, "ledger.active_stale_h", 6);
  });
  test("a supersede that stays in progress keeps the run's start", async () => {
    const r = list(db, { active: true, text: "Sweep the old branches" })[0];
    const s = ((await call(db, "decide.supersede", { id: r.id, evidence: "12 of 40 done" }, pane)) as any).decision;
    expect([s.status, s.active_since, s.agent]).toEqual(["in progress", r.active_since, ""]);
  });
  test("/api/decisions/active and /api/decisions carry the rows and the threshold", async () => {
    const j = await (await handle(db, new URL("http://x/api/decisions/active")))!.json();
    expect([j.count, j.stale, j.stale_h]).toEqual([4, 0, 6]);
    const all = await (await handle(db, new URL("http://x/api/decisions")))!.json();
    expect([all.active.length, all.stale_h]).toEqual([4, 6]);
  });
});

describe("decide finish", () => {
  test("supersedes the row with how it ended and how long it ran; it leaves the active list", async () => {
    const r = list(db, { active: true, text: "builder" })[0];
    const f = await finish({ id: r.id, status: "applied", chosen: "landed", evidence: "1a2b3c4d" });
    expect(f.decision).toMatchObject({ supersedes: r.id, status: "applied", chosen: "landed", agent: "builder", active_since: null });
    expect(f.ran_s).toBe(f.decision.ran_s);
    expect(f.decision.ran_s).toBeGreaterThanOrEqual(0);
    expect(active(db).some((x) => x.id === r.id || x.id === f.decision.id)).toBe(false);
  });
  test("ran_s counts from the run's first row, through supersedes that stayed in progress", async () => {
    const r = list(db, { active: true, text: "Sweep the old branches" })[0];
    const first = list(db, { all: true, text: "Sweep the old branches" }).find((x) => x.supersedes == null)!;
    const f = await finish({ id: r.id, status: "held", why: "waits on a review" });
    expect(f.decision.ran_s).toBe(f.decision.at - first.at);
  });
  test("refuses without a status, with in progress, and on a row that isn't in progress", async () => {
    const r = list(db, { active: true, text: "reviewer" })[0];
    expect((await refusal(finish({ id: r.id }))).code).toBe("invalid");
    expect((await refusal(finish({ id: r.id, status: "in progress" }))).code).toBe("invalid");
    const done = list(db, { text: "builder" })[0];
    const e = await refusal(finish({ id: done.id, status: "applied", chosen: "again" }));
    expect([e.code, e.message]).toEqual(["conflict", `D${done.id} isn't in progress (it's applied)`]);
  });
  test("the chain holds, and the agent is part of each row's hash", () => {
    expect(verify(db)).toMatchObject({ ok: true });
    const copy = open(`${dir}/tamper.db`);
    copy.exec(`ATTACH '${dir}/t.db' AS src; CREATE TABLE decisions AS SELECT * FROM src.decisions; CREATE TABLE decision_meta AS SELECT * FROM src.decision_meta; DETACH src;`);
    copy.run("UPDATE decisions SET agent = 'someone-else' WHERE id = 1");
    expect(verify(copy)).toEqual({ ok: false, at: 1, why: "D1 was changed after it was written" });
    closeDb(copy);
  });
});

describe("the pages", () => {
  test("the Ledger lane opens with Active agents; the Focus page's head carries the count", () => {
    const ledger = readFileSync(`${ROOT}/public/pages/ledger.js`, "utf8");
    expect(ledger).toContain('id: goal == null ? "ledger-active" : null, class: "lactive"');
    expect(ledger.indexOf("rev ? null : activeStrip(),")).toBeLessThan(ledger.indexOf('id: goal == null ? "ledger-basis" : null'));
    const goals = readFileSync(`${ROOT}/public/pages/goals.js`, "utf8");
    expect(goals).toContain('fetch("/api/decisions/active")');
    expect(goals).toContain('href: "/approvals#ledger-active"');
  });
});

describe("the CLI", () => {
  test("decide start prints the id; decide list --active lists it; decide finish prints how long it ran", async () => {
    const b = tempBoard();
    try {
      const s = await run(b.env, ["decide", "start", "builder: wire the strip", "--project", "alpha"], { pane: "pane-b" });
      expect(s.code).toBe(0);
      expect(s.stdout).toMatch(/^D1\s+in progress\s+alpha\s+builder: wire the strip \| agent builder, pane pane-b/);
      const l = await run(b.env, ["decide", "list", "--active"]);
      expect(l.stdout).toMatch(/^D1\s+\d+s\s+alpha\s+builder\s+builder: wire the strip \| pane-b/);
      expect(l.stdout).toContain("1 in progress");
      const f = await run(b.env, ["decide", "finish", "1", "--status", "applied", "--chosen", "wired"], { pane: "pane-b" });
      expect(f.code).toBe(0);
      expect(f.stdout).toMatch(/ran \d+s \(D1 → D2\)/);
      expect((await run(b.env, ["decide", "list", "--active"])).stdout.trim()).toBe("no rows in progress");
    } finally { b.cleanup(); }
  });
});
