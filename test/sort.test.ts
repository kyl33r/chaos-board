// Sorting and one-step moves: manual order is the owner's; sorts are views; priority is agent urgency.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import "../public/search-core.js";

const B = (globalThis as any).BoardSearch;
const dir = mkdtempSync(`${tmpdir()}/chaos-sort-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const owner: Ctx = { actor: "ui", role: "owner" };
const ids: number[] = [];

test("top and bottom move an item within its 5-item table, and log the move with its actor", async () => {
  for (const t of ["a", "b", "c", "d", "e"]) ids.push(((await call(db, "item.add", { table: "Work", title: t }, owner)) as any).item.id);
  const order = async () => ((await call(db, "focus", {}, owner)) as any).tables.find((t: any) => t.name === "Work").items.map((i: any) => i.title).join("");
  expect(await order()).toBe("abcde");
  await call(db, "item.move", { id: ids[3], position: "top", reason: "owner: d first" }, { actor: "cli:p", role: "agent" });
  expect(await order()).toBe("dabce");
  await call(db, "item.move", { id: ids[0], position: "bottom" }, owner);
  expect(await order()).toBe("dbcea");
  const ev = ((await call(db, "history", { id: ids[3] }, owner)) as any).events.at(-1);
  expect(ev).toMatchObject({ what: "reordered in Work: 4 → 1", actor: "cli:p", reason: "owner: d first" });
});

test("every sort key orders, breaks ties by manual order, and reverses with desc", () => {
  const items = [
    { id: 1, title: "beta", created_at: 10, updated_at: 50, priority: null, needs_you: 0 },
    { id: 2, title: "Alpha", created_at: 30, updated_at: 20, priority: 1, needs_you: 1 },
    { id: 3, title: "gamma", created_at: 20, updated_at: 90, priority: 0, needs_you: 0 },
    { id: 4, title: "delta", created_at: 20, updated_at: 10, priority: 1, needs_you: 0 },
  ];
  const ids = (k: string, d = false, tok?: any) => B.sortItems(items, k, d, tok).map((i: any) => i.id).join(",");
  expect(ids("manual")).toBe("1,2,3,4");
  expect(ids("created")).toBe("2,3,4,1"); // newest first; 3 and 4 tie → manual order
  expect(ids("created", true)).toBe("1,3,4,2");
  expect(ids("updated")).toBe("3,1,2,4");
  expect(ids("title")).toBe("2,1,4,3");
  expect(ids("priority")).toBe("3,2,4,1"); // P0, P1 (manual tie), none last
  expect(ids("needs")).toBe("2,1,3,4");
  expect(ids("tokens", false, { 4: 900, 1: 100 })).toBe("4,1,2,3");
  expect(B.SORT_KEYS).toEqual(["manual", "created", "updated", "title", "priority", "needs", "tokens"]);
});

test("focus --sort sorts inside each table and says so", async () => {
  const f = (await call(db, "focus", { sort: "title", desc: true }, owner)) as any;
  expect(f.sort).toBe("title");
  expect(f.tables.find((t: any) => t.name === "Work").items.map((i: any) => i.title).join("")).toBe("edcba");
});

test("agents set priority only on their own items, with a reason; it shows as P1", async () => {
  const agent: Ctx = { actor: "cli:pane-a", role: "agent" };
  await expect(call(db, "item.priority", { id: ids[1], priority: "P1" }, agent)).rejects.toThrow(/--reason/);
  await expect(call(db, "item.priority", { id: ids[1], priority: "P1", reason: "urgent" }, agent)).rejects.toThrow(/outside pane-a/);
  await call(db, "item.update", { id: ids[1], owner: "pane-a" }, owner);
  const r = (await call(db, "item.priority", { id: ids[1], priority: "p1", reason: "urgent" }, agent)) as any;
  expect(r.item.priority).toBe("P1");
  await expect(call(db, "item.priority", { id: ids[1], priority: "P7" }, owner)).rejects.toThrow(/P0-P3 or none/);
  expect(((await call(db, "item.priority", { id: ids[1], priority: "none" }, owner)) as any).item.priority).toBe(null);
});

test("sort: in the search grammar", () => {
  expect(B.parseQuery("tag:x sort:priority").f).toMatchObject({ sort: "priority", desc: false });
  expect(B.parseQuery("sort:updated-desc").f).toMatchObject({ sort: "updated", desc: true });
});
