// The Focus page (docs/work-items.md, "Goals"): a goal is an item of kind goal; any item can name one as
// its parent (agents attach their own work with --parent) and say what it contributes. `chaos goals`
// answers the page: each goal's progress and its steps in order (done, in progress, waiting on the
// owner, next), each done step with its evidence and date.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { VIEWS } from "../views";

const dir = mkdtempSync(`${tmpdir()}/chaos-goals-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const agent: Ctx = { actor: "cli:worker", role: "agent", reason: "test" };
db.run("INSERT INTO panes (name, state, surface, seen_at, session_id, pid) VALUES ('worker', 'idle', 'surface:5', unixepoch(), 'sw', 505)");
const add = async (title: string, more: Record<string, unknown> = {}, ctx: Ctx = UI) => {
  const { parent, contributes, ...rest } = more;
  const id = ((await call(db, "item.add", { table: "Work", title, ...rest }, ctx)) as any).item.id as number;
  if (parent !== undefined) await call(db, "goal.link", { goal: parent, item: id, ...(contributes ? { contributes } : {}) }, ctx);
  return id;
};
const goals = async (a: Record<string, unknown> = {}) => ((await call(db, "goals", a, agent)) as any).goals as any[];
const goalOf = async (id: number) => (await goals()).find((g) => g.id === id);

describe("goals", () => {
  test("an old parent_id migrates to a goal link, once, and the column goes", () => {
    const d2 = mkdtempSync(`${tmpdir()}/chaos-goal-mig-`);
    const a = open(`${d2}/t.db`);
    const t = a.query<{ id: number }, []>("SELECT id FROM tables LIMIT 1").get()!.id;
    a.run("INSERT INTO items (table_id, title, kind) VALUES (?, 'g', 'goal'), (?, 's', 'task')", [t, t]);
    a.exec("DROP VIEW live_items; ALTER TABLE items ADD COLUMN parent_id INTEGER; ALTER TABLE items ADD COLUMN contributes TEXT NOT NULL DEFAULT ''");
    a.run("UPDATE items SET parent_id = 1, contributes = 'old line' WHERE id = 2");
    closeDb(a);
    const b = open(`${d2}/t.db`);
    expect(b.query("SELECT goal_id, item_id, contributes FROM goal_links").all()).toEqual([{ goal_id: 1, item_id: 2, contributes: "old line" }]);
    expect(b.query<{ name: string }, []>("SELECT name FROM pragma_table_info('items')").all().map((c) => c.name)).not.toContain("parent_id");
    expect(b.query("SELECT COUNT(*) AS n FROM live_items").get()).toEqual({ n: 2 });
    closeDb(b);
    closeDb(open(`${d2}/t.db`)); // a second open changes nothing
    rmSync(d2, { recursive: true, force: true });
  });

  test("goal is a stored kind, and the Focus view is a policy over it", async () => {
    const k = ((await call(db, "kinds", {}, agent)) as any).kinds.find((x: any) => x.kind === "goal");
    expect(k).toMatchObject({ stored: true });
    expect(VIEWS.focus).toMatchObject({ name: "focus", base: { kinds: ["goal"] } });
  });

  test("a goal lists its steps in order with progress; each step says what it contributes", async () => {
    const g = await add("Ship the beta", { kind: "goal", note: "the beta runs end to end for its first users" });
    const merged = await add("merge the parser fix", { kind: "pr", parent: g, contributes: "a green build" });
    const release = await add("release 1.4.0", { parent: g, contributes: "the build the beta pins", owner: "worker" });
    const decide = await add("pick the data vendor", { needs_you: true, parent: g, contributes: "data for the beta" });
    const run = await add("run the load test", { parent: g, contributes: "the beta's numbers" });
    const dropped = await add("old idea", { parent: g });
    await call(db, "item.done", { id: merged, evidence: "MR !7 merged" }, UI);
    await call(db, "claim", { id: release, pane: "worker" }, UI);
    await call(db, "item.dismiss", { id: dropped }, UI);
    const goal = await goalOf(g);
    expect(goal).toMatchObject({ id: g, title: "Ship the beta", note: "the beta runs end to end for its first users", progress: { done: 1, total: 4 }, dropped: 1 });
    expect(goal.steps.map((s: any) => [s.id, s.state, s.contributes])).toEqual([
      [merged, "done", "a green build"],
      [release, "queued", "the build the beta pins"],
      [decide, "needs", "data for the beta"],
      [run, "unowned", "the beta's numbers"],
    ]);
    expect(goal.steps[0]).toMatchObject({ evidence: "MR !7 merged", done_at: expect.any(Number) });
    expect(goal.steps[1]).toMatchObject({ pane: "worker" });
  });

  test("a step shows its latest report (text, pane, when) on Focus and Needs You", async () => {
    const g = await add("reported goal", { kind: "goal" });
    const s = await add("reported step", { parent: g, needs_you: true });
    await call(db, "item.report", { id: s, text: "first try failed" }, agent);
    await call(db, "item.report", { id: s, text: "second try is green" }, agent);
    expect((await goalOf(g)).steps[0].last_report).toMatchObject({ text: "second try is green", pane: "worker", at: expect.any(Number) });
    const r = await (await (await import("../needs")).handle(db, new URL("http://x/api/needs"), new Request("http://x/api/needs")))!.json();
    expect(r.needs.find((x: any) => x.id === s).last_report).toMatchObject({ text: "second try is green" });
  });

  test("a step closed before the ledger shows its date and evidence from the history log", async () => {
    const g = await add("legacy goal", { kind: "goal" });
    const s = await add("old step", { parent: g });
    db.run("UPDATE items SET status = 'done' WHERE id = ?", [s]);
    db.run("INSERT INTO events (item_id, at, what, actor) VALUES (?, 1000, 'marked done: MR !9 merged', 'ui')", [s]);
    expect((await goalOf(g)).steps[0]).toMatchObject({ state: "done", done_at: 1000, evidence: "MR !9 merged" });
  });

  test("a link joins an item to a goal: never a goal to a goal, never an item to itself", async () => {
    const task = await add("plain task");
    await expect(add("child", { parent: task })).rejects.toThrow(/not a goal/);
    const g = await add("a goal", { kind: "goal" });
    await expect(call(db, "goal.link", { goal: g, item: g }, UI)).rejects.toThrow(/goal/);
    const g2 = await add("another goal", { kind: "goal" });
    await expect(call(db, "goal.link", { goal: g, item: g2 }, UI)).rejects.toThrow(/goal/);
    await expect(add("missing goal", { parent: 99999 })).rejects.toThrow(/no item #99999/);
  });

  test("one item in several goals: one state everywhere, its own contributes line in each", async () => {
    const a = await add("goal one", { kind: "goal" }), b = await add("goal two", { kind: "goal" });
    const s = await add("shared step", { parent: a, contributes: "half of one" });
    await call(db, "goal.link", { goal: b, item: s, contributes: "all of two" }, UI);
    await call(db, "item.done", { id: s, evidence: "MR !3 merged" }, UI);
    const one = (await goalOf(a)).steps, two = (await goalOf(b)).steps;
    expect([one[0].state, one[0].contributes, two[0].state, two[0].contributes]).toEqual(["done", "half of one", "done", "all of two"]);
    expect(((await call(db, "show", { id: s }, UI)) as any).item.goals).toEqual([{ id: a, contributes: "half of one" }, { id: b, contributes: "all of two" }]);
    await call(db, "goal.link", { goal: a, item: s, contributes: "most of one" }, UI); // linking again updates the line
    expect((await goalOf(a)).steps[0].contributes).toBe("most of one");
  });

  test("an agent links its own item to a goal and unlinks it; another pane's item needs a reason", async () => {
    const g = await add("agent goal", { kind: "goal" });
    const mine = await add("agent step", { owner: "worker" }, agent);
    await call(db, "goal.link", { goal: g, item: mine, contributes: "the first half" }, agent);
    expect((await goalOf(g)).steps.map((s: any) => s.id)).toEqual([mine]);
    await call(db, "goal.unlink", { goal: g, item: mine }, agent);
    expect((await goalOf(g)).steps).toEqual([]);
    const theirs = await add("their step", { owner: "someone" });
    await expect(call(db, "goal.link", { goal: g, item: theirs }, { ...agent, reason: undefined })).rejects.toThrow(/reason/);
  });

  test("goals stay off the Board; a hidden goal or step leaves the Focus view", async () => {
    const g = await add("hidden goal", { kind: "goal" });
    const s = await add("hidden step", { parent: g });
    expect(JSON.stringify(await call(db, "focus", {}, UI))).not.toContain('"hidden goal"');
    await call(db, "item.archive", { id: s }, UI);
    expect((await goalOf(g)).steps).toEqual([]);
    await call(db, "item.trash", { id: g }, UI);
    expect(await goalOf(g)).toBeUndefined();
  });

  test("the text filter matches a goal by its own title or any of its steps", async () => {
    const g = await add("ship the arena", { kind: "goal" });
    await add("merge eval zebra512", { parent: g });
    expect((await goals({ text: "zebra512" })).map((x: any) => x.id)).toEqual([g]);
  });
});

describe("one status for a work item on every page", () => {
  test("Board, Needs You and Focus give an item the same status, so the pills count and filter it alike; a ✓'d needs-you item handed to a live pane progresses", async () => {
    const C = (await import("../filter")).ADAPTERS ?? (globalThis as any).ChaosFilterCore.ADAPTERS;
    const g = await add("status goal", { kind: "goal" });
    const id = await add("handed over", { parent: g, needs_you: true, owner: "worker" });
    const statuses = async () => {
      const board = ((await call(db, "focus", { all: true }, UI)) as any).tables.flatMap((t: any) => t.items).find((i: any) => i.id === id);
      const needs = (await (await (await import("../needs")).handle(db, new URL("http://x/api/needs"), new Request("http://x/api/needs")))!.json()).needs.find((x: any) => x.id === id);
      const step = (await goalOf(g)).steps.find((s: any) => s.id === id);
      return [C.board.facts(board).status, C.needs.facts(needs).status, C.steps.facts(step).status];
    };
    expect(await statuses()).toEqual(["needs", "needs", "needs"]);
    await call(db, "claim", { id, pane: "worker" }, UI); // what a ✓ or reply does
    expect(await statuses()).toEqual(["queued", "queued", "queued"]);
    db.run("UPDATE panes SET state = 'busy' WHERE name = 'worker'");
    expect(await statuses()).toEqual(["running", "running", "running"]);
    db.run("UPDATE panes SET state = 'idle' WHERE name = 'worker'");
    for (const k of ["board", "needs", "steps"]) expect(C[k].fields).toEqual(expect.arrayContaining(["is", "tags", "pane"]));
    expect([C.board.hide, C.steps.hide]).toEqual([undefined, []]); // the policy picks what's hidden by default, nothing else
  });

  test("chaos goals --status filters steps like the Board: a goal shows while any step matches", async () => {
    const g = await add("filter goal", { kind: "goal" });
    const a = await add("filter done step", { parent: g });
    await add("filter open step", { parent: g });
    await call(db, "item.done", { id: a, evidence: "x" }, UI);
    const r = ((await call(db, "goals", { status: "done", text: "filter" }, agent)) as any).goals.find((x: any) => x.id === g);
    expect(r.steps.map((s: any) => s.title)).toEqual(["filter done step"]);
    expect((await goalOf(g)).steps.length).toBe(2); // no filter: every step, done ones included
  });
});
