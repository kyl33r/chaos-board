// Your moves (docs/your-moves.md): the owner's next moves as one numbered list. The order is stored (placed once by what
// an ask unblocks, then age; moved only by ask move, ledgered); the owner queues file themselves; same-action asks fold;
// done-detectors close asks on read; a move can finish its goal step. Goals number their steps in a declared order.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { foldOf, parseDetector, unprefixed } from "../moves";

const dir = mkdtempSync(`${tmpdir()}/chaos-moves-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const agent: Ctx = { actor: "cli:worker", role: "agent" };
const owner: Ctx = { actor: "cli:owner", role: "owner" };
const run = async (name: string, a: Record<string, unknown>, ctx: Ctx = agent) => (await call(db, name, a, ctx)) as any;
const moves = async (a: Record<string, unknown> = {}) => (await run("ask.list", a)).moves as any[];
const item = async (title: string, more: Record<string, unknown> = {}) => (await run("item.add", { table: "Work", title, ...more }, UI)).item.id as number;
const titles = async () => (await moves()).map((m) => `${m.n} ${m.title}`);
const dropAll = async () => { for (const m of await moves()) for (const id of m.ids) await run("ask.drop", { id, why: "next test" }, owner); };

describe("the ask record", () => {
  test("a move is placed once by what it unblocks, then age, and keeps its place: numbers are places", async () => {
    const a = await item("a"), b = await item("b");
    await run("ask.add", { text: "chaos thing one", unblocks: "nothing much" });
    await run("ask.add", { text: "chaos thing two", link: [String(a), String(b)] });
    await run("ask.add", { text: "chaos thing three", link: [String(a)] });
    await run("ask.add", { text: "chaos thing four" });
    expect(await titles()).toEqual(["1 chaos thing two", "2 chaos thing three", "3 chaos thing one", "4 chaos thing four"]);
    const [two] = await moves();
    expect(two).toMatchObject({ where: "terminal", cost: "free", cost_word: "$0", unblocks_n: 2, by: "worker" });
    await dropAll();
  });

  test("ask move is the owner's call, ledgered; after #n follows the numbers", async () => {
    const first = (await run("ask.add", { text: "say \"go\"" })).id;
    const second = (await run("ask.add", { text: "say \"ship\"", after: first })).id;
    expect((await moves())[1]).toMatchObject({ n: 2, after: 1 });
    await expect(run("ask.move", { id: second, to: 1 })).rejects.toThrow(/owner's call/);
    expect(await run("ask.move", { id: second, to: 1, reason: 'owner: "ship first"' })).toMatchObject({ from: 2, to: 1, changed: true });
    expect((await moves())[0]).toMatchObject({ n: 1, ids: [second], after: 2 });
    const { history: events } = await run("ask.show", { id: second });
    expect(events.map((e: any) => e.kind)).toEqual(["added", "moved"]);
    expect(events[1]).toMatchObject({ from: 2, to: 1, by: "worker" });
    await dropAll();
  });

  test("validation: cost classes, a paid move names its cap, detectors parse, no secrets", async () => {
    await expect(run("ask.add", { text: "paid run x", cost: "paid" })).rejects.toThrow(/cap/);
    await expect(run("ask.add", { text: "x", cost: "cheap" })).rejects.toThrow(/cost/);
    await expect(run("ask.add", { text: "x", done_when: "whenever" })).rejects.toThrow(/done-detector/);
    await expect(run("ask.add", { text: "export KEY=sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" })).rejects.toThrow(/secret/);
    expect(parseDetector("merged:app!123,web#45")).toBe("merged:app!123,web#45");
    expect(parseDetector("")).toBe("manual");
    expect(foldOf("merge app !123", "")).toBe("merge");
    expect(foldOf("merge policy A", "")).toBe("");
    expect(unprefixed("3/12 freeze the plan")).toBe("freeze the plan");
  });

  test("agents file, the owner closes; every change is in the ask ledger, which refuses edits", async () => {
    const id = (await run("ask.add", { text: "chaos identity grant x", cost: "credential", where: "terminal" })).id;
    await expect(run("ask.done", { id })).rejects.toThrow(/only the owner/);
    expect(await run("ask.done", { id, why: "granted" }, owner)).toMatchObject({ changed: true, status: "done" });
    expect(await moves()).toEqual([]);
    expect((await run("ask.list", { all: true })).closed[0]).toMatchObject({ id, status: "done", closed_by: "owner", why: "granted" });
    expect(() => db.run("UPDATE ask_events SET kind = 'x'")).toThrow(/append-only/);
    expect(() => db.run("DELETE FROM ask_events")).toThrow(/append-only/);
  });

  test("asks with the same action fold into one row listing them, numbered once", async () => {
    await run("ask.add", { text: "merge app !123" });
    await run("ask.add", { text: "merge policy A" });
    await run("ask.add", { text: "merge web #45", cost: "irreversible" });
    const ms = await moves();
    expect(ms.map((m) => m.n)).toEqual([1, 2]);
    expect(ms[0]).toMatchObject({ fold: "merge", cost: "irreversible" });
    expect(ms[0].members.map((x: any) => x.text)).toEqual(["merge app !123", "merge web #45"]);
    expect(ms[1]).toMatchObject({ title: "merge policy A", members: [] });
    await dropAll();
  });

  test("an older, unrelated ask of the same action stays its own move; the same goal folds whatever its age", async () => {
    const old = (await run("ask.add", { text: "merge app !123" })).id;
    db.run("UPDATE asks SET created_at = created_at - 20 * 86400 WHERE id = ?", [old]);
    await run("ask.add", { text: "merge web #45" });
    let ms = await moves();
    expect(ms.map((m) => [m.n, m.ids.length])).toEqual([[1, 1], [2, 1]]);
    const g = (await run("goal.add", { title: "Merge goal", reason: "t" })).goal;
    db.run("UPDATE asks SET goal_id = ? WHERE id = ?", [g, old]);
    await run("ask.add", { text: "merge web #46", goal: g });
    ms = await moves();
    expect(ms.find((m) => m.ids.includes(old)).ids).toHaveLength(2);
    await dropAll();
  });
});

describe("done-detectors", () => {
  test("item, merged, ledger, setting: each closes its ask on the next read; manual waits", async () => {
    const it = await item("the thing");
    await run("ask.add", { text: "close it", done_when: `item:${it}` });
    await run("ask.add", { text: "merge app !123 and web #45", done_when: "merged:app!123,web#45" });
    await run("ask.add", { text: "pick", done_when: "ledger:design:vendor b" });
    await run("ask.add", { text: "chaos focus limit 7", done_when: "setting:focus.limit=7" });
    await run("ask.add", { text: "by hand" });
    expect((await moves()).length).toBe(5);
    await run("item.done", { id: it, evidence: "x" }, UI);
    await run("decide", { title: "merge app !123", project: "p", kind: "merge", chosen: "merged", basis: "default", evidence: "abcd1234" }, owner);
    expect((await moves()).map((m) => m.title)).toEqual(["merge app !123 and web #45", "pick", "chaos focus limit 7", "by hand"]);
    await run("decide", { title: "merge web #45", project: "p", kind: "merge", chosen: "merged", basis: "default" }, owner);
    await run("decide", { title: "data vendor", project: "p", kind: "design", recommended: "vendor B", chosen: "vendor B", basis: "default" }, owner);
    await run("focus.limit", { n: 7 }, owner);
    expect((await moves()).map((m) => m.title)).toEqual(["by hand"]);
    const closed = (await run("ask.list", { all: true })).closed;
    expect(closed.find((x: any) => x.title.startsWith("merge app")).why).toMatch(/^merged: app!123 \(D\d+\), web#45 \(D\d+\)$/);
    expect(closed.find((x: any) => x.title === "pick")).toMatchObject({ closed_by: "board", why: expect.stringMatching(/^D\d+: data vendor$/) });
    await dropAll();
  });
});

describe("the owner queues file themselves", () => {
  test("needs-you items become moves once, a numbered batch keeps its order without its prefix, and close when the item does", async () => {
    const ids = [];
    for (const n of [1, 2, 3]) ids.push(await item(`${n}/3 batch step ${n}`, { needs_you: true, key: `ask:t-${n}` }));
    const ms = await moves();
    expect(ms.map((m) => m.title)).toEqual(["batch step 1", "batch step 2", "batch step 3"]);
    expect(ms[0]).toMatchObject({ source: "needs", links: [ids[0]], text: "batch step 1" });
    expect((await moves()).length).toBe(3); // a second read files nothing again
    await run("item.done", { id: ids[1], evidence: "done" }, UI);
    expect((await moves()).map((m) => `${m.n} ${m.title}`)).toEqual(["1 batch step 1", "2 batch step 3"]);
  });

  test("ask add --item fills in the filed ask, in place or at --at: never a second one", async () => {
    const before = await moves();
    const id = before[1].links[0];
    const r = await run("ask.add", { text: "chaos approve 7", item: id, at: 1, cost: "credential", done_when: "approval:7" });
    expect(r).toMatchObject({ id: before[1].ids[0], place: 1, updated: true });
    const ms = await moves();
    expect(ms.length).toBe(2);
    expect(ms[0]).toMatchObject({ n: 1, text: "chaos approve 7", title: "batch step 3", cost: "credential", detector: "approval:7" });
    expect((await run("ask.show", { id: r.id })).history.map((e: any) => e.kind)).toEqual(["filed", "edited"]);
    await dropAll();
  });
});

describe("goals: numbered steps, progress along them, and the moves that advance them", () => {
  test("steps are numbered in the declared order; step move reorders it; progress names now and next", async () => {
    const g = (await run("goal.add", { title: "Ordered goal", step: ["first", "second", "third"], reason: "t" })).goal;
    const view = async () => ((await run("goals", {})).goals as any[]).find((x) => x.id === g);
    let v = await view();
    expect(v.steps.map((s: any) => `${s.n} ${s.title}`)).toEqual(["1 first", "2 second", "3 third"]);
    expect(v.order).toMatchObject({ done: 0, total: 3, current: { n: 1, title: "first" }, next: { n: 2, title: "second" }, text: "0 of 3 steps done · now: step 1 · then: step 2" });
    const third = v.steps[2].id;
    await expect(run("step.move", { goal: g, step: third, to: 1 })).rejects.toThrow(/owner's call/);
    expect(await run("step.move", { goal: g, step: third, to: 1, reason: 'owner: "third first"' })).toMatchObject({ from: 3, to: 1, changed: true });
    v = await view();
    expect(v.steps.map((s: any) => `${s.n} ${s.title}`)).toEqual(["1 third", "2 first", "3 second"]);
    await run("step.done", { step: third, evidence: "ok", reason: "t" });
    expect((await view()).order).toMatchObject({ done: 1, current: { n: 2, title: "first" }, next: { n: 3 } });
  });

  test("a move linked to a goal step shows that step's number, scopes to the goal, and finishing it advances the goal", async () => {
    const g = (await run("goal.add", { title: "Moved goal", step: ["wait on owner", "after that"], reason: "t" })).goal;
    const step = ((await run("goals", {})).goals as any[]).find((x) => x.id === g).steps[0].id;
    await run("ask.add", { text: "say \"go\"", step, closes_step: true });
    await run("ask.add", { text: "unrelated" });
    const ms = await moves({ goal: g });
    expect(ms).toHaveLength(1);
    expect(ms[0]).toMatchObject({ goal: g, goal_title: "Moved goal", step, step_n: 1, closes_step: true, unblocks_n: 1 });
    await run("ask.done", { id: ms[0].ids[0], why: "said go" }, owner);
    const v = ((await run("goals", {})).goals as any[]).find((x) => x.id === g);
    expect(v.order).toMatchObject({ done: 1, total: 2, current: { n: 2 } });
    expect(v.steps[0]).toMatchObject({ state: "done", evidence: "your move: say \"go\" (said go)" });
  });
});

describe("the move page", () => {
  test("refs: a repo word names the refs after it until another one; a bare #N that is an item stays an item", async () => {
    const { refsOf } = await import("../move-detail");
    const words = new Set(["app", "web"]);
    expect(refsOf("merge app !123 #31 #32, web #45 #46; read #47 and #48", words).map((r) => r.ref))
      .toEqual(["app!123", "app#31", "app#32", "web#45", "web#46", "web#47", "web#48"]);
    expect(refsOf("see #12 and other #99", words, (n) => n === 12).map((r) => r.ref)).toEqual(["#99"]);
  });

  test("ask edit fills WHY and docs (agents may), one ledger row naming the fields; a secret is refused", async () => {
    const id = (await run("ask.add", { text: "say \"go\"" })).id;
    expect(await run("ask.edit", { id, why: "What it is.\n\nWhat happens after.", doc: ["notes.md"] })).toMatchObject({ changed: true, fields: ["why", "docs"] });
    await expect(run("ask.edit", { id, why: "token sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789" })).rejects.toThrow(/secret/);
    const d = await run("ask.show", { id });
    expect(d.why).toBe("What it is.\n\nWhat happens after.");
    expect(d.history.at(-1)).toMatchObject({ kind: "edited", fields: ["why", "docs"], by: "worker" });
    await dropAll();
  });

  test("the page: the goal step as step N of M, the items waiting, the ledger rows naming them, docs read inline, live PRs and the gate, the detector now", async () => {
    const { moveDetail } = await import("../move-detail");
    const { setSetting } = await import("../settings");
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const docs = `${dir}/docs`; mkdirSync(docs, { recursive: true });
    writeFileSync(`${docs}/pack.md`, "# Launch pack\n\nThe plan.");
    setSetting(db, owner, "moves.doc_dirs", [docs]);
    setSetting(db, owner, "forge.repos", { app: "github:acme/app" });
    setSetting(db, owner, "forge.gate_commands", { app: "gatecheck {n}" });
    const g = (await run("goal.add", { title: "Page goal", step: ["one", "two", "three"], reason: "t" })).goal;
    const step = ((await run("goals", {})).goals as any[]).find((x) => x.id === g).steps[1].id;
    const id = (await run("ask.add", { text: "merge app !123 and app #77", step, done_when: "merged:app#77", why: "See pack.md before you say it.", doc: ["/etc/hosts"] })).id;
    await run("decide", { title: "reviewed the change", project: "p", kind: "audit", chosen: "ok", recommended: "ok", basis: "default", link: String(step) }, owner);
    const calls: string[][] = [];
    const fake = async (argv: string[]) => {
      calls.push(argv);
      if (argv[0] === "gatecheck") return { code: argv[1] === "77" ? 3 : 0, out: "", err: "" };
      return { code: 0, err: "", out: JSON.stringify({ url: "https://example.test/pr/77", title: "the change", state: "OPEN", isDraft: argv[3] === "77", reviewDecision: "APPROVED", statusCheckRollup: [{ status: "COMPLETED", conclusion: "SUCCESS" }] }) };
    };
    const d = await moveDetail(db, id, { live: true, run: fake as any });
    expect(d).toMatchObject({ n: 1, why: "See pack.md before you say it.", cost: { cost: "free" } });
    expect(d.unblocks.goal).toMatchObject({ id: g, step: { id: step, n: 2, of: 3, title: "two" } });
    expect(d.unblocks.items.map((i: any) => i.id)).toEqual([step]);
    expect(d.evidence.ledger.map((r: any) => r.title)).toContain("reviewed the change");
    expect(d.evidence.refs.map((r: any) => [r.ref, r.state, r.gated, r.review])).toEqual([["app!123", "open", false, "approved"], ["app#77", "draft", true, "approved"]]);
    const pack = d.evidence.docs.find((x: any) => x.cited.endsWith("pack.md"));
    expect(pack).toMatchObject({ found: true, allowed: true });
    expect(pack.content).toContain("The plan.");
    expect(d.evidence.docs.find((x: any) => x.cited === "/etc/hosts")).toMatchObject({ allowed: false, content: null });
    expect(d.detector).toMatchObject({ state: "waiting", text: "waiting: app#77 draft" });
    expect(calls.some((c) => c[0] === "gh" && c.includes("acme/app"))).toBe(true);
    await expect(moveDetail(db, 99999)).rejects.toThrow(/no ask/);
    await dropAll();
  });
});
