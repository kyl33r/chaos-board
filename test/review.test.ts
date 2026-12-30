// The owner's review of the ledger (review.ts, docs/decisions.md "Review"): only the owner reviews, each review
// is a row of its own, reviewed state and the cursor come from those rows, runs fold under their start row, a
// question is a needs-you item, a reversal records the call from the page, and a goal's rows (linked, auto, by
// run, by project, owner-linked) are the ones its Ledger and `decide list --goal` show.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, INBOX, item, open, ops, type Ctx } from "../store";
import { call, errorOut } from "../api";
import { classify } from "../perm-classes";
import { all, list, verify } from "../decisions";
import { differs, goalsOf, queue, reviewFacts } from "../review";
import { run, tempBoard } from "./helpers";

const dir = mkdtempSync(`${tmpdir()}/chaos-review-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const PAGE: Ctx = { actor: "ui", role: "owner", browser: true };
const agent: Ctx = { actor: "cli:pane-a", role: "agent" };
const viaRule: Ctx = { actor: "cli:pane-a", role: "owner", granted: "decide ok" };
const refusal = async (p: Promise<unknown>) => { try { await p; } catch (e) { return errorOut(e).error as { code: string; message: string; fix: string }; } throw new Error("not refused"); };
const decide = async (a: Record<string, unknown>, ctx: Ctx = agent) => ((await call(db, "decide", { project: "alpha", kind: "decision", basis: "judgment", recommended: "go ahead", chosen: "done", ...a }, ctx)) as any).decision;
const queued = (o = {}) => queue(db, o).units.flatMap((u) => u.rows.map((r) => r.id));

describe("what waits for review", () => {
  test("every row an agent wrote, oldest first, on any basis (the owner's word included); the owner's own rows stay out", async () => {
    const a = await decide({ title: "Pick the cache", recommended: "lru", chosen: "lru" });
    const b = await decide({ title: "Merge it", basis: "owner:merge it" });
    await decide({ title: "Owner's own note", basis: "owner" }, OWNER);
    const c = await decide({ title: "Use the fast path", recommended: "take the slow path", chosen: "took the fast path, it was quicker", basis: "default" });
    expect(queued()).toEqual([a.id, b.id, c.id]);
    expect(queued({ basis: "owner" })).toEqual([b.id]);
    expect(queued({ basis: "judgment,default" })).toEqual([a.id, c.id]);
    const qv = queue(db);
    expect(qv.last).toBeNull();
    expect(qv.new_since).toBe(3);
  });
  test("chosen differs from recommended: it goes another way, not merely reports the outcome", async () => {
    const d = (chosen: string, recommended: string) => differs({ chosen, recommended });
    // the same path, or an outcome of it
    expect([d("LRU.", "lru"), d("x", ""), d("merged !123 pinned 1a2b3c4d", "merge after checks"), d("accepted", "fix 1, 2, 3"), d("installed with a backup", "install after review"),
      d("option A shipped: a 160-day window", "owner picks: (A) a dated re-declare"), d("parked", "park; keep the records"), d("relayed approvals and agent tokens built", "relayed approvals + per-agent tokens; publishes and logins stay out")])
      .toEqual([false, false, false, false, false, false, false, false]);
    // another way
    expect([d("took the slow path, it was safer", "take the fast path"), d("hold", "merge with the policy chain"), d("correction not built: closed instead", "option (b): cheaper correction"),
      d("option B built", "option (a): the small fix"), d("approvals built and landed; the phone passkey parked", "passkey-signed approvals; enrolment at the terminal")])
      .toEqual([true, true, true, true, true]);
    expect(queue(db, { differs: true }).units.map((u) => u.rows[0].title)).toEqual(["Use the fast path"]);
  });
});

describe("reviewing", () => {
  test("only the owner reviews: an agent, or an agent running as the owner through a rule, is refused", async () => {
    const id = queued()[0];
    for (const ctx of [agent, viaRule]) {
      expect((await refusal(call(db, "decide.ok", { ids: String(id) }, ctx))).code).toBe("forbidden");
      expect((await refusal(call(db, "decide.question", { id, text: "why?" }, ctx))).code).toBe("forbidden");
      expect((await refusal(call(db, "decide.reverse", { id, why: "no" }, ctx))).code).toBe("forbidden");
    }
    expect((await refusal(call(db, "decide", { title: "fake review", project: "alpha", kind: "review", basis: "owner" }, agent))).code).toBe("invalid");
  });
  test("OK on the page writes the owner's row; the row leaves the queue and the cursor moves", async () => {
    const [first, ...rest] = queued();
    const r = ((await call(db, "decide.ok", { ids: String(first) }, PAGE)) as any).decision;
    expect(r).toMatchObject({ kind: "review", basis: "owner", by: "owner", review: { v: "ok", ids: [first] } });
    expect(queued()).toEqual(rest);
    const qv = queue(db);
    expect(qv.last?.id).toBe(r.id);
    expect(qv.new_since).toBe(0); // the ones left were written before the review
    expect(reviewFacts(db, all(db)).facts[first].reviewed).toMatchObject({ v: "ok", by: r.id });
    expect(verify(db)).toMatchObject({ ok: true });
  });
  test("a row written after the last review counts as new; one review row can cover many rows", async () => {
    const d = await decide({ title: "Later call" });
    expect(queue(db).new_since).toBe(1);
    const r = ((await call(db, "decide.ok", { ids: queued().join(",") }, OWNER)) as any).decision;
    expect(r.review.ids).toHaveLength(3);
    expect(r.review.ids).toContain(d.id);
    expect(queued()).toEqual([]);
  });
  test("a corrected row is a new row: it waits for review again", async () => {
    const reviewed = list(db, { text: "Later call" })[0];
    const next = ((await call(db, "decide.supersede", { id: reviewed.id, evidence: "abc1234" }, agent)) as any).decision;
    expect(queued()).toEqual([next.id]);
  });
  test("review rows stay out of decisions unless asked for (--kind review), and can't be superseded", async () => {
    expect(list(db).some((r) => r.kind === "review")).toBe(false);
    const rv = list(db, { kind: "review" });
    expect(rv.length).toBe(2);
    expect((await refusal(call(db, "decide.supersede", { id: rv[0].id, status: "held" }, OWNER))).code).toBe("invalid");
  });
  test("a question is a needs-you item owned by the pane that wrote the row, linked to it", async () => {
    const id = queued()[0];
    const x = (await call(db, "decide.question", { id, text: "why skip the cache?" }, PAGE)) as any;
    const it = item(db, x.item.id);
    expect(it).toMatchObject({ needs_you: 1, owner_pane: "pane-a", link: `/approvals?d=${id}#ledger` });
    expect(it.title).toBe(`Question on D${id}: why skip the cache?`);
    expect(x.decision).toMatchObject({ links: [x.item.id], review: { v: "question", ids: [id], item: x.item.id, text: "why skip the cache?" } });
    expect(queued()).toEqual([]);
  });
  test("reverse from the page supersedes the row with status reversed and the owner's reason", async () => {
    const t = await decide({ title: "Drop the tests", recommended: "keep them", chosen: "dropped" });
    expect((await refusal(call(db, "decide.reverse", { id: t.id }, PAGE))).code).toBe("invalid"); // a reason is required
    const r = ((await call(db, "decide.reverse", { id: t.id, why: "tests stay", chosen: "keep them" }, PAGE)) as any).decision;
    expect(r).toMatchObject({ supersedes: t.id, reverses: t.id, status: "reversed", status_why: "tests stay", chosen: "keep them", by: "owner", basis: "owner", review: { v: "reverse", ids: [t.id] } });
    expect(all(db).find((x) => x.id === t.id)?.shown_status).toBe("reversed");
    expect(queued()).toEqual([]);
    // Plain supersede --status reversed is still the owner's at a terminal only.
    const u = await decide({ title: "Another" });
    expect((await refusal(call(db, "decide.supersede", { id: u.id, status: "reversed", why: "no" }, PAGE))).code).toBe("forbidden");
  });
});

describe("runs", () => {
  test("a start row, its part-of rows and its finish fold into one unit headed by the finish", async () => {
    const s = ((await call(db, "decide.start", { title: "builder: wire the form", project: "beta" }, agent)) as any).decision;
    const push = await decide({ title: "builder: pushed", project: "beta", kind: "publish", evidence: `abc12345; part of D${s.id}` });
    const f = ((await call(db, "decide.finish", { id: s.id, status: "applied", chosen: "landed" }, agent)) as any).decision;
    const u = queue(db, { project: "beta" }).units;
    expect(u).toHaveLength(1);
    expect(u[0]).toMatchObject({ run: s.id });
    expect(u[0].head.id).toBe(f.id);
    expect(u[0].rows.map((r) => r.id).sort()).toEqual([push.id, f.id].sort());
    expect(reviewFacts(db, all(db)).facts[push.id]).toMatchObject({ run: s.id, run_head: f.id });
  });
});

describe("goals", () => {
  test("membership: linked (the goal or a step), auto (evidence names a step's PR), run, by project; an owner link adds one", async () => {
    const goal = ops.itemAdd(db, OWNER, INBOX, "Gamma", { kind: "goal", key: "domain:gamma" });
    const step = ops.itemAdd(db, OWNER, INBOX, "Review !123", { link: "https://example.com/acme/app/-/merge_requests/123" });
    await call(db, "goal.link", { goal, item: step }, OWNER);
    const linked = await decide({ title: "Plan gamma", project: "other", link: String(step) });
    const auto = await decide({ title: "Merged it", project: "other", evidence: "merged !123 at 1a2b3c4d" });
    const s = ((await call(db, "decide.start", { title: "gbuild: build gamma", project: "other", link: String(goal) }, agent)) as any).decision;
    const inRun = await decide({ title: "gbuild: pushed", project: "other", evidence: `part of D${s.id}` });
    const byProject = await decide({ title: "Gamma copy", project: "gamma" });
    const loose = await decide({ title: "Unrelated", project: "other" });
    const of = goalsOf(db, all(db)).of, how = (id: number) => of.get(id)?.find((x) => x.goal === goal)?.how ?? null;
    expect([how(linked.id), how(auto.id), how(s.id), how(inRun.id), how(byProject.id), how(loose.id)]).toEqual(["link", "auto", "link", "run", "project", null]);
    expect(queued({ goal })).not.toContain(loose.id);
    expect((await refusal(call(db, "decide.link", { id: loose.id, goal }, agent))).code).toBe("forbidden");
    await call(db, "decide.link", { id: loose.id, goal }, PAGE);
    expect(goalsOf(db, all(db)).of.get(loose.id)).toEqual([{ goal, how: "link" }]);
    expect(all(db).find((x) => x.id === loose.id)?.links).toEqual([]); // the row itself never changes
    expect(queued({ goal })).toContain(loose.id);
    const cli = (await call(db, "decisions", { goal }, OWNER)) as any;
    expect(cli.compact).toContain("[auto]");
    expect(cli.compact).toContain("[by project]");
    expect(cli.decisions.map((r: any) => r.id)).toContain(loose.id);
  });
});

describe("permissions and the CLI", () => {
  test("the review read is a go class; the owner's review writes need an exact allow rule", () => {
    expect(classify("decide review")?.kind).toBe("go");
    for (const c of ["decide ok", "decide question", "decide reverse", "decide link"]) expect(classify(c)?.kind).toBe("secret");
  });
  test("decide review lists the queue with the cursor; decide ok marks it, from the owner's terminal", async () => {
    const b = tempBoard();
    try {
      await run(b.env, ["decide", "Pick a name", "--project", "beta", "--kind", "decision", "--recommended", "keep the short name", "--chosen", "picked a longer one", "--basis", "judgment"], { pane: "pane-b" });
      const r = await run(b.env, ["decide", "review"]);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("never reviewed · 1 to review (basis: every basis)");
      expect(r.stdout).toContain("≠ recommended");
      expect(r.stdout).toContain("chaos decide ok 1");
      const refused = await run(b.env, ["decide", "ok", "1"], { pane: "pane-b" });
      expect(refused.code).not.toBe(0);
      const ok = await run(b.env, ["decide", "ok", "1"]);
      expect(ok.code).toBe(0);
      const after = await run(b.env, ["decide", "review"]);
      expect(after.stdout).toMatch(/last reviewed .* \(D2\), 0 new since · 0 to review/);
    } finally { b.cleanup(); }
  });
});
