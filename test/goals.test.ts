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
const add = async (title: string, more: Record<string, unknown> = {}, ctx: Ctx = UI) => ((await call(db, "item.add", { table: "Work", title, ...more }, ctx)) as any).item.id as number;
const goals = async (a: Record<string, unknown> = {}) => ((await call(db, "goals", a, agent)) as any).goals as any[];
const goalOf = async (id: number) => (await goals()).find((g) => g.id === id);

describe("goals", () => {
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
      [release, "doing", "the build the beta pins"],
      [decide, "waiting", "data for the beta"],
      [run, "next", "the beta's numbers"],
    ]);
    expect(goal.steps[0]).toMatchObject({ evidence: "MR !7 merged", done_at: expect.any(Number) });
    expect(goal.steps[1]).toMatchObject({ pane: "worker" });
  });

  test("a step closed before the ledger shows its date and evidence from the history log", async () => {
    const g = await add("legacy goal", { kind: "goal" });
    const s = await add("old step", { parent: g });
    db.run("UPDATE items SET status = 'done' WHERE id = ?", [s]);
    db.run("INSERT INTO events (item_id, at, what, actor) VALUES (?, 1000, 'marked done: MR !9 merged', 'ui')", [s]);
    expect((await goalOf(g)).steps[0]).toMatchObject({ state: "done", done_at: 1000, evidence: "MR !9 merged" });
  });

  test("a parent must be a goal, not itself, and a goal has no parent", async () => {
    const task = await add("plain task");
    await expect(add("child", { parent: task })).rejects.toThrow(/not a goal/);
    const g = await add("a goal", { kind: "goal" });
    await expect(call(db, "item.update", { id: g, parent: g }, UI)).rejects.toThrow(/goal/);
    await expect(add("goal under goal", { kind: "goal", parent: g })).rejects.toThrow(/goal/);
    await expect(add("missing parent", { parent: 99999 })).rejects.toThrow(/no item #99999/);
  });

  test("an agent attaches its own item to a goal, and parent 0 detaches it", async () => {
    const g = await add("agent goal", { kind: "goal" });
    const mine = await add("agent step", { owner: "worker" }, agent);
    await call(db, "item.update", { id: mine, parent: g, contributes: "the first half" }, agent);
    expect((await goalOf(g)).steps.map((s: any) => s.id)).toEqual([mine]);
    await call(db, "item.update", { id: mine, parent: 0 }, agent);
    expect((await goalOf(g)).steps).toEqual([]);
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
