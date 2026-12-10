// chaos mine: what's next for the owner, one ranked list, read-only and agent-safe.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { askOf } from "../mine";

const dir = mkdtempSync(`${tmpdir()}/chaos-mine-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const agent: Ctx = { actor: "cli:master", role: "agent", reason: "test" };

test("the ask: say \"…\", a `command`, a run: line, else nothing", () => {
  expect(askOf('Merge when green · say "merge 507"')).toBe('say "merge 507"');
  expect(askOf("laptop terminal · `pkg unpublish x --all` before Friday")).toBe("run: pkg unpublish x --all");
  expect(askOf("run: bun run release:cut 0.20.1 · then tag")).toBe("run: bun run release:cut 0.20.1");
  expect(askOf("just a brief")).toBe(null);
});

test("ranked: a waiting pane first, then needs-you items by table rank, pinned, priority, manual order; -k caps at 10", async () => {
  await call(db, "table.new", { name: "Second" }, UI);
  const add = async (table: string, title: string, note = "") => ((await call(db, "item.add", { table, title, note, needs_you: true }, UI)) as any).item.id as number;
  const b = await add("Second", "in the second table");
  const a1 = await add("Work", "first in Work", 'say "go"');
  const a2 = await add("Work", "second in Work");
  await call(db, "item.pin", { id: a2, on: true }, UI);
  db.run("INSERT INTO panes (name, state, surface, seen_at, session_id) VALUES ('asker', 'waiting', 'surface:1', unixepoch(), 's1')");
  await call(db, "item.add", { table: "Work", title: "not mine" }, UI);
  const r = (await call(db, "mine", {}, agent)) as any; // agents can read it
  expect(r.entries.map((e: any) => e.title)).toEqual(["asker is waiting for your input", "second in Work", "first in Work", "in the second table"]);
  expect(r.entries[0]).toMatchObject({ rank: 1, kind: "pane", pane: "asker" });
  expect(r.entries[2]).toMatchObject({ id: a1, ask: 'say "go"', why: expect.stringMatching(/needs you · Work/) });
  expect(r.entries[1].why).toMatch(/pinned/);
  expect(((await call(db, "mine", { k: 2 }, agent)) as any).entries.length).toBe(2);
  expect(((await call(db, "mine", { k: 99 }, agent)) as any).entries.length).toBe(4);
  expect(((await call(db, "mine", { filter: "pane:asker" }, agent)) as any).entries.map((e: any) => e.kind)).toEqual(["pane"]); // the shared filter
  void b;
});

test("ask precedence: a leading run: or say wins over a later one; a pane row says to answer it there", async () => {
  expect(askOf('run: `bun run release:cut 0.20.1` · Say "merge 230" first')).toBe("run: bun run release:cut 0.20.1");
  expect(askOf('Before Friday · say "merge 507" · then `x y z`')).toBe('say "merge 507"');
  expect(askOf("arena-run is waiting for your input")).toBe(null); // "run" in a name is not a run: line
  const r = (await call(db, "mine", {}, agent)) as any;
  expect(r.entries.find((e: any) => e.kind === "pane").ask).toBe("answer asker's question in its pane (Open asker)");
});
