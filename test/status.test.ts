// Derived item status: each case, the claim op, and the status filters.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, deriveRunStates, type Ctx } from "../store";
import { call } from "../api";

const dir = mkdtempSync(`${tmpdir()}/chaos-status-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const owner: Ctx = { actor: "ui", role: "owner" };
const add = async (title: string, f: object = {}) => ((await call(db, "item.add", { table: "Work", title, ...f }, owner)) as any).item.id as number;
const pane = (name: string, state: string) =>
  db.run("INSERT INTO panes (name, state, surface, seen_at) VALUES (?, ?, ?, unixepoch()) ON CONFLICT(name) DO UPDATE SET state = excluded.state", [name, state, `s-${name}`]);
const st = (id: number) => { deriveRunStates(db); return db.query<{ run_state: string }, [number]>("SELECT run_state FROM items WHERE id = ?").get(id)!.run_state; };

test("each status derives from the item and its owner pane", async () => {
  pane("solo", "busy");
  const running = await add("only item of a busy pane", { owner: "solo" });
  expect(st(running)).toBe("running");

  pane("multi", "busy");
  const a = await add("one of two", { owner: "multi" });
  const b = await add("two of two", { owner: "multi" });
  expect([st(a), st(b)]).toEqual(["queued", "queued"]); // busy, but on which one?
  await call(db, "claim", { id: b, pane: "multi" }, owner);
  expect([st(a), st(b)]).toEqual(["queued", "running"]);

  pane("waits", "waiting");
  expect(st(await add("pane is waiting", { owner: "waits" }))).toBe("blocked");
  pane("idle", "idle");
  expect(st(await add("pane is idle", { owner: "idle" }))).toBe("queued");
  pane("gone", "gone");
  expect(st(await add("owner pane is gone", { owner: "gone" }))).toBe("unowned");
  expect(st(await add("nobody owns it"))).toBe("unowned");
  expect(st(await add("owner must act", { owner: "idle", needs_you: true }))).toBe("needs");

  const d = await add("finished");
  await call(db, "item.done", { id: d }, owner);
  expect(st(d)).toBe("done");

  await call(db, "table.new", { name: "Later" }, owner);
  const p = await add("in a parked table");
  await call(db, "item.move", { id: p, table: "Later" }, owner);
  await call(db, "table.park", { name: "Later" }, owner);
  expect(st(p)).toBe("parked");
});

test("chaos focus --status running and is:running filter to running items", async () => {
  const f = (await call(db, "focus", { status: "running" }, owner)) as any;
  const titles = f.tables.flatMap((t: any) => t.items.map((i: any) => `${i.title}:${i.run_state}`));
  expect(titles.sort()).toEqual(["only item of a busy pane:running", "two of two:running"]);
  const g = (await call(db, "focus", { filter: "is:queued" }, owner)) as any;
  expect(g.tables.flatMap((t: any) => t.items.map((i: any) => i.run_state)).every((s: string) => s === "queued")).toBe(true);
});

test("is: lists statuses; a row matches any of them (is:a,b and is:a is:b alike)", async () => {
  const any = (await call(db, "focus", { filter: "is:running,blocked" }, owner)) as any;
  expect(any.tables.flatMap((t: any) => t.items.map((i: any) => i.run_state)).every((s: string) => s === "running" || s === "blocked")).toBe(true);
  expect(any.tables.flatMap((t: any) => t.items).length).toBe(3);
  const same = (await call(db, "focus", { filter: "is:running is:blocked" }, owner)) as any;
  expect(same.tables.flatMap((t: any) => t.items).length).toBe(3);
  const flags = (await call(db, "focus", { status: ["running", "blocked"] }, owner)) as any;
  expect(flags.filter).toBe("is:running,blocked");
});
