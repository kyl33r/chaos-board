// Pane sync rules: names come from the session (never a launch command), one surface is one pane (a
// renamed session's old row merges into the live one), and an exited pane whose surface left cmux
// leaves the lists at once.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI } from "../store";
import { call } from "../api";
import { mergePane, paneNameOf } from "../importer";

const dir = mkdtempSync(`${tmpdir()}/chaos-panesync-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const now = Math.floor(Date.now() / 1000);

test("a pane is named by its session, else its title, never by a launch command", () => {
  expect(paneNameOf("chaos-media", "claude --model opus --name chaos-media 'Read and follow x'", "surface:9")).toBe("chaos-media");
  expect(paneNameOf("", "voice nudge", "surface:9")).toBe("voice nudge");
  expect(paneNameOf("", "claude --model opus --name x 'Read and follow y'", "surface:9")).toBe("pane 9");
  expect(paneNameOf("", "~/projects/app", "surface:12")).toBe("pane 12");
});

test("one surface, one pane: the old row's items, tags and table merge into the live one", async () => {
  db.run("INSERT INTO panes (name, state, surface, seen_at, session_id) VALUES ('old name', 'gone', 'surface:1', ?, 's-old')", [now - 100]);
  db.run("INSERT INTO panes (name, state, surface, seen_at, session_id) VALUES ('new name', 'busy', 'surface:1', ?, 's-new')", [now]);
  const id = ((await call(db, "item.add", { table: "Work", title: "owned by the old name", owner: "old name" }, UI)) as any).item.id;
  await call(db, "pane.tags", { pane: "old name", tags: "+ops" }, UI);
  mergePane(db, "old name", "new name", null);
  expect(db.query("SELECT name FROM panes WHERE surface = 'surface:1'").all()).toEqual([{ name: "new name" }]);
  expect((db.query<{ owner_pane: string }, [number]>("SELECT owner_pane FROM items WHERE id = ?").get(id))!.owner_pane).toBe("new name");
  expect(db.query("SELECT pane FROM pane_tags").all()).toEqual([{ pane: "new name" }]);
  expect(db.query<{ actor: string }, []>("SELECT actor FROM events WHERE what LIKE 'pane old name merged%'").get()!.actor).toBe("system");
});

test("an exited pane is listed only while its surface still exists in cmux", async () => {
  db.run("INSERT INTO panes (name, state, surface, seen_at, session_id, in_tree) VALUES ('shell left', 'gone', 'surface:2', ?, 's2', 1), ('surface closed', 'gone', 'surface:3', ?, 's3', 0)", [now - 60, now - 60]);
  const names = async (a: object = {}) => ((await call(db, "panes", a, UI)) as any).panes.map((p: any) => p.name);
  expect(await names()).toContain("shell left");
  expect(await names()).not.toContain("surface closed");
  expect(await names({ include_exited: true })).toContain("surface closed");
});
