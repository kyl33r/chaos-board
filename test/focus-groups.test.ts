// Focus groups (focus-groups.ts, docs/work-items.md "Focus groups"): the ranking of task groups, each group's next 3,
// landing line and later steps, the short verbs agents set it up with, the 15-line agent guide, and the jump palette's
// key and fuzzy filter (the browser half: scripts/focus-groups-e2e.ts).
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import { goalsView } from "../views";
import "../public/keymap.js";
import "../public/jump.js";

const dir = mkdtempSync(`${tmpdir()}/chaos-fgroups-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const agent: Ctx = { actor: "cli:helper", role: "agent", reason: "test" };
const run = async (name: string, a: Record<string, unknown>) => (await call(db, name, { reason: "test", ...a }, agent)) as any;
const groups = () => goalsView(db).goals as any[];
const touch = (id: number, ago: number) => db.run("UPDATE items SET updated_at = unixepoch() - ?, created_at = unixepoch() - ? WHERE id = ?", [ago, ago, id]);

let demo = 0;
test("goal add makes a goal and its gate, plain and later steps in one line, and prints the next line", async () => {
  const r = await run("goal.add", { title: "Launch", gate: ["run done", "audit read"], step: "write notes", later: "policy compare" });
  demo = r.goal;
  expect(r.steps.gate).toHaveLength(2);
  expect(r.compact).toBe(`goal #${demo} "Launch": 2 gate steps #${r.steps.gate[0]} #${r.steps.gate[1]}, 1 step #${r.steps.step[0]}, 1 later step #${r.steps.later[0]}\n0 of 3 steps done · now: step 1 · then: step 2 · landing: 0 of 2 gate steps · 1 later · step 1 is #${r.steps.gate[0]} run done → chaos step done ${r.steps.gate[0]} "<evidence>"`);
  const g = groups().find((x) => x.id === demo);
  expect(g.steps.map((s: any) => s.role).sort()).toEqual(["gate", "gate", "later", "step"]);
});

test("step done takes a short title, keeps evidence, and moves the landing bar; later steps never count", async () => {
  const r = await run("step.done", { step: "run done", evidence: "run 41 green" });
  expect(r.compact).toMatch(/^#\d+ done: run 41 green\n#\d+ 1 of 3 steps done · now: step 2 · then: step 3 · landing: 1 of 2 gate steps · 1 later · step 2 is #\d+ audit read/);
  await run("step.done", { step: "policy", evidence: "early" }); // a later step done: still off the bar
  const g = groups().find((x) => x.id === demo);
  expect(g.landing).toMatchObject({ gates: true, done: 1, total: 2, later: 1 });
  expect(g.next.length).toBeLessThanOrEqual(3);
  expect(g.next.every((id: number) => g.steps.find((s: any) => s.id === id).role !== "later")).toBe(true);
});

test("a group with no gate steps counts done of total, later steps left out; goal gate/later/step change roles", async () => {
  const r = await run("goal.add", { title: "Docs pass", step: ["readme", "guide"], later: "translations" });
  expect(groups().find((x) => x.id === r.goal).landing.text).toBe("0 of 2 done · 1 later");
  await run("goal.gate", { goal: "docs pass", steps: "readme" });
  expect(groups().find((x) => x.id === r.goal).landing.text).toBe("landing: 0 of 1 gate step · 1 later");
  await run("goal.step", { goal: r.goal, steps: "readme" });
  expect(groups().find((x) => x.id === r.goal).landing.text).toBe("0 of 2 done · 1 later");
});

test("next 3 per group: a blocking step pinned first, then what most waits on, then the oldest; the rest under N more", async () => {
  const r = await run("goal.add", { title: "Busy group", step: ["s1", "s2", "s3", "s4", "s5"] });
  const [s1, s2, s3, s4, s5] = r.steps.step;
  touch(s1, 500); touch(s2, 400); touch(s3, 300); touch(s4, 200); touch(s5, 100);
  await call(db, "item.tag", { id: s5, tags: "+red-check" }, agent);
  await call(db, "item.add", { table: "Work", title: "waits on s4", note: `blocked by #${s4}` }, agent);
  const g = groups().find((x) => x.id === r.goal);
  expect(g.next).toEqual([s5, s4, s1]);
  expect(g.more).toBe(2);
  expect(g.steps.find((s: any) => s.id === s5)).toMatchObject({ pinned: "red check", risk: "red check" });
});

test("groups rank domain goals first, then pinned, then blocking, then items waiting, then recent; limit is a setting", async () => {
  const domains = [];
  for (const [k, t] of [["alpha", "Alpha"], ["beta", "Beta"], ["chaos-board", "Chaos Board"], ["fleetq", "fleetq"], ["delta", "Delta"]]) {
    const id = (await call(db, "item.add", { table: "Work", title: t, kind: "goal", key: `domain:${k}` }, agent) as any).item.id;
    domains.push(id);
  }
  await run("focus.pin", { goal: "Launch" });
  const order = groups().filter((g) => g.status === "open").map((g) => g.id);
  expect(order.slice(0, 5).sort()).toEqual([...domains].sort()); // the five domains are the five visible groups
  expect(order[5]).toBe(demo); // the pinned non-domain goal comes next: under "N more groups", still in the pills' +N and Ctrl+J
  expect(groups().find((g) => g.id === demo).why).toBe("pinned");
  expect(groups().find((g) => g.id === domains[0]).why).toBe("domain");
  expect((goalsView(db) as any).limit).toBe(5);
  expect((await run("focus.limit", { n: 3 })).compact).toMatch(/^Focus shows 3 groups \(set\)/);
  expect((goalsView(db) as any).limit).toBe(3);
  await run("focus.limit", { n: 5 });
});

test("ids or short titles everywhere; an ambiguous or unknown one names the fix", async () => {
  await expect(run("step.done", { step: "s", evidence: "x" })).rejects.toMatchObject({ code: "invalid", message: expect.stringMatching(/matches \d+ open steps/), fix: expect.stringMatching(/^pass the id, e\.g\. #\d+$/) });
  await expect(run("step.done", { step: "nothing like it", evidence: "x" })).rejects.toMatchObject({ code: "not_found", fix: "chaos find nothing like it" });
  await expect(run("focus.pin", { goal: "readme" })).rejects.toMatchObject({ code: "not_found", fix: "chaos goals lists the goals" });
  const step = groups().find((g) => g.id === demo).steps[0].id;
  await expect(run("focus.pin", { goal: String(step) })).rejects.toMatchObject({ code: "invalid", message: `#${step} is not a goal` });
  await expect(run("step.add", { goal: demo, title: "x", gate: true, later: true })).rejects.toMatchObject({ code: "invalid" });
});

test("board next --focus takes the goal's id", async () => {
  await call(db, "item.tag", { id: demo, tags: "+launch" }, agent);
  const fs = ((await call(db, "next", { focus: String(demo) }, agent)) as any).focuses;
  expect(fs).toHaveLength(1);
  expect(fs[0].goal).toBe(demo);
});

test("help agents is the ten commands in 15 lines; Ctrl+J opens the jump palette with no clash", async () => {
  const p = Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, "help", "agents"], { env: { ...process.env, CHAOS_DB: `${dir}/help.db`, CHAOS_CONFIG: "/nonexistent" } });
  const lines = p.stdout.toString().trimEnd().split("\n");
  expect(lines).toHaveLength(15);
  expect(lines.filter((l) => /^  chaos /.test(l))).toHaveLength(10);
  expect(lines.every((l) => l.length <= 110)).toBe(true);
  const K = (globalThis as any).Keymap;
  expect(K.keyFor("jump.palette")).toBe("Ctrl-j");
  expect(K.check({})).toEqual([]);
  expect(K.action({ key: "j", ctrlKey: true })).toBe("jump.palette");
  expect(K.action({ key: "j", metaKey: true })).toBeNull(); // Cmd+J stays the browser's Downloads
});

test("the palette's fuzzy filter: subsequences match, word starts rank first, an empty query keeps page order", () => {
  const J = (globalThis as any).Jump;
  const t = [{ label: "Launch", group: "Task group" }, { label: "#12 audit read", group: "Launch" }, { label: "Resources", group: "Go to page" }, { label: "Folded two", group: "More groups" }];
  expect(J.filter(t, "").map((x: any) => x.label)).toEqual(t.map((x) => x.label));
  expect(J.filter(t, "fold two")[0].label).toBe("Folded two");
  expect(J.filter(t, "res")[0].label).toBe("Resources");
  expect(J.filter(t, "zzz")).toEqual([]);
  expect(J.score("aud", "#12 audit read")).toBeGreaterThan(J.score("aud", "a big crowd"));
});
