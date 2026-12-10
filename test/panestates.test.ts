// Pane states: derivation per case, combined filters, counts.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, derivePaneStates, type Ctx } from "../store";
import { call } from "../api";
import "../public/search-core.js";

const B = (globalThis as any).BoardSearch;
const dir = mkdtempSync(`${tmpdir()}/chaos-pstate-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const owner: Ctx = { actor: "ui", role: "owner" };
const pane = (name: string, state: string, sid: string | null = null, table: string | null = null) =>
  db.run("INSERT INTO panes (name, state, surface, seen_at, session_id, table_id) VALUES (?, ?, ?, unixepoch(), ?, (SELECT id FROM tables WHERE name = ?))", [name, state, `s-${name}`, sid, table]);
const states = (name: string) => { derivePaneStates(db, 60); return db.query<{ pstates: string; denied: number }, [string]>("SELECT pstates, denied FROM panes WHERE name = ?").get(name)!; };

test("each pane state derives from its session, items, table and recent denials", async () => {
  pane("busy-one", "busy", "s1");
  pane("shell-one", "shell", "s2");
  pane("waits", "waiting", "s3");
  pane("idle-one", "idle", "s4");
  await call(db, "table.new", { name: "Later" }, owner);
  pane("parked-one", "idle", "s5", "Later");
  await call(db, "table.park", { name: "Later" }, owner);
  pane("gone-one", "gone", "s6");
  pane("asks", "idle", "s7");
  await call(db, "item.add", { table: "Work", title: "needs the owner", owner: "asks", needs_you: true }, owner);
  db.run("UPDATE panes SET limited = 1 WHERE name = 'idle-one'");
  // a recent new denial for the busy pane
  db.exec("CREATE TABLE IF NOT EXISTS denials (id INTEGER PRIMARY KEY, session_id TEXT, state TEXT, last_at INTEGER)");
  db.run("INSERT INTO denials (session_id, state, last_at) VALUES ('s1', 'new', unixepoch()), ('s1', 'new', unixepoch()), ('s1', 'dismissed', unixepoch()), ('s4', 'new', unixepoch() - 7200)");

  expect(states("busy-one")).toEqual({ pstates: "moving,denied", denied: 2 });
  expect(states("shell-one").pstates).toBe("moving");
  expect(states("waits").pstates).toBe("waiting");
  expect(states("idle-one")).toEqual({ pstates: "idle,limited", denied: 0 }); // its denial is older than the window
  expect(states("parked-one").pstates).toBe("paused");
  expect(states("gone-one").pstates).toBe("exited");
  expect(states("asks").pstates).toBe("waiting,idle"); // owns an open needs-you item
});

test("chaos panes --state is any-of and returns counts", async () => {
  const r = (await call(db, "panes", { state: ["waiting,denied"] }, owner)) as any;
  expect(r.panes.map((p: any) => p.name).sort()).toEqual(["asks", "busy-one", "waits"]);
  expect(r.counts).toMatchObject({ moving: 2, waiting: 2, denied: 1, idle: 2, paused: 1, limited: 1 });
});

test("pstate and ostate grammar: commas are any, repeats are all", async () => {
  const f = B.parseQuery("pstate:waiting,denied pstate:moving").f;
  expect(B.paneMatch(["moving", "denied"], f)).toBe(true);
  expect(B.paneMatch(["waiting"], f)).toBe(false);
  await call(db, "item.add", { table: "Work", title: "owned by a busy pane", owner: "busy-one" }, owner);
  const g = (await call(db, "focus", { owner_state: ["denied"] }, owner)) as any;
  expect(g.tables.flatMap((t: any) => t.items.map((i: any) => i.title))).toEqual(["owned by a busy pane"]);
  const both = (await call(db, "focus", { filter: "ostate:moving ostate:denied" }, owner)) as any;
  expect(both.tables.flatMap((t: any) => t.items.map((i: any) => i.title))).toEqual(["owned by a busy pane"]);
});
