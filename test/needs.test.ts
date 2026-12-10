// Needs You: one list of what waits on the owner (needs-you items, imported prompts, waiting panes),
// read-only for agents; sorting by created or updated, newest or oldest first.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";

const dir = mkdtempSync(`${tmpdir()}/chaos-needs-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const owner: Ctx = { actor: "ui", role: "owner" };
const agent: Ctx = { actor: "pane:w", role: "agent", reason: "test" };
const pane = (name: string, state: string) =>
  db.run("INSERT INTO panes (name, state, surface, seen_at) VALUES (?, ?, ?, unixepoch()) ON CONFLICT(name) DO UPDATE SET state = excluded.state", [name, state, `s-${name}`]);
const titles = (r: any) => r.needs.map((x: any) => x.title);

test("lists needs-you items, imported prompts and waiting panes; nothing else", async () => {
  const a = ((await call(db, "item.add", { table: "Work", title: "pick a name", needs_you: true }, owner)) as any).item.id;
  await call(db, "item.add", { table: "Work", title: "not mine" }, owner);
  db.run("UPDATE items SET created_at = created_at - 100, updated_at = updated_at - 100 WHERE id = ?", [a]);
  const b = ((await call(db, "item.add", { table: "Work", title: "evening prompt", needs_you: true }, owner)) as any).item.id;
  await call(db, "item.tag", { id: b, tags: "+ops" }, owner);
  db.run("UPDATE items SET source = 'auto:needs:evening' WHERE id = ?", [b]);
  pane("asking", "waiting");
  pane("busy", "busy");
  const r = (await call(db, "needs", {}, agent)) as any; // agents can read it
  expect(r.total).toBe(3);
  expect(Object.fromEntries(r.needs.map((x: any) => [x.title, x.source]))).toEqual({ "pick a name": "item", "evening prompt": "prompt", "asking is waiting for your input": "pane" });
  expect(r.needs.find((x: any) => x.source === "prompt").tags).toEqual(["ops"]);
});

test("a waiting pane that already owns a needs-you item isn't listed twice", async () => {
  await call(db, "item.add", { table: "Work", title: "asking's question", needs_you: true, owner: "asking" }, owner);
  const r = (await call(db, "needs", {}, owner)) as any;
  expect(titles(r)).toContain("asking's question");
  expect(titles(r)).not.toContain("asking is waiting for your input");
});

test("sorts newest or oldest first, by created or updated; filters by tag, pane and text", async () => {
  const newest = titles(await call(db, "needs", {}, owner));
  const oldest = titles(await call(db, "needs", { desc: false }, owner));
  expect(newest.at(-1)).toBe("pick a name");
  expect(oldest[0]).toBe("pick a name");
  db.run("UPDATE items SET updated_at = unixepoch() + 50 WHERE title = 'pick a name'");
  expect(titles(await call(db, "needs", { sort: "updated" }, owner))[0]).toBe("pick a name");
  expect(titles(await call(db, "needs", { tag: "ops" }, owner))).toEqual(["evening prompt"]);
  expect(titles(await call(db, "needs", { pane: "asking" }, owner))).toEqual(["asking's question"]);
  expect(titles(await call(db, "needs", { text: "NAME" }, owner))).toEqual(["pick a name"]);
});

test("agents can't clear one: only the owner marks a needs-you item done", async () => {
  const id = ((await call(db, "needs", { text: "pick" }, owner)) as any).needs[0].id;
  await expect(call(db, "item.done", { id, on: true }, agent)).rejects.toThrow();
  await call(db, "item.done", { id, on: true }, owner);
  expect(titles(await call(db, "needs", {}, owner))).not.toContain("pick a name");
});
