// Approvals shows what's live: a row with no activity for approvals.stale_d days is flagged stale; a default
// filter naming a closed focus is skipped (and flagged in Settings); and an update that hits an error says
// which step and where the log is.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, ops, UI } from "../store";
import { call } from "../api";
import { viewFacts } from "../needs-view";
import { needsList } from "../needs";
import { closedFocusTags, filterDefaults, listSettings } from "../settings";
import { update } from "../update";

const dir = mkdtempSync(`${tmpdir()}/chaos-stale-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });

test("a row with no activity for approvals.stale_d days is stale; activity on its item makes it fresh again", async () => {
  const old = ops.itemAdd(db, UI, "Work", "Merge the old chain", { needs_you: 1 });
  const fresh = ops.itemAdd(db, UI, "Work", "Pick a reviewer", { needs_you: 1 });
  const back = 12 * 86_400;
  db.run("UPDATE items SET created_at = created_at - ?, updated_at = updated_at - ? WHERE id = ?", [back, back, old]);
  db.run("UPDATE events SET at = at - ? WHERE item_id = ?", [back, old]);
  const facts = () => viewFacts(db, needsList(db) as any).facts;
  expect(facts()[String(old)]).toMatchObject({ stale: true, idle_d: 12 });
  expect(facts()[String(fresh)]).toMatchObject({ stale: false, idle_d: 0 });
  await call(db, "settings.set", { key: "approvals.stale_d", value: "20" }, UI);
  expect(facts()[String(old)].stale).toBe(false);
  await call(db, "settings.set", { key: "approvals.stale_d", value: "5" }, UI);
  await call(db, "item.report", { id: old, text: "still waiting on review" }, UI);
  expect(facts()[String(old)]).toMatchObject({ stale: false, idle_d: 0 });
});

test("a default filter naming a closed focus is skipped and named; Settings shows it with a warning; a reopened focus counts again", async () => {
  db.exec(`CREATE TABLE IF NOT EXISTS focus_closes (id INTEGER PRIMARY KEY, tag TEXT NOT NULL, title TEXT NOT NULL, goal INTEGER,
    at INTEGER NOT NULL, by TEXT NOT NULL, summary TEXT NOT NULL, plan TEXT NOT NULL, mark INTEGER NOT NULL, reopened_at INTEGER, reopened_by TEXT)`);
  db.run("INSERT INTO focus_closes (tag, title, at, by, summary, plan, mark) VALUES ('launch-old', 'Launch old', 1798000000, 'cli:owner', '', '[]', 0)");
  await call(db, "settings.set", { key: "filter.tags", value: JSON.stringify(["launch-old", "launch"]) }, UI);
  await call(db, "settings.set", { key: "board.default_filter", value: "is:needs tag:launch-old,alpha" }, UI);
  expect(closedFocusTags(db, ["launch-old", "launch"])).toEqual([{ tag: "launch-old", closed_at: 1798000000 }]);
  expect(filterDefaults(db)).toEqual({ filter: "is:needs tag:alpha tag:launch", dropped: [{ tag: "launch-old", closed_at: 1798000000 }] });
  const s = listSettings(db);
  expect(s.find((x) => x.key === "filter.tags")).toMatchObject({ updated_by: expect.any(String), updated_at: expect.any(Number), warn: expect.stringContaining("names a closed focus (launch-old, closed 2026-") });
  expect(s.find((x) => x.key === "board.default_filter")!.warn).toContain("launch-old");
  db.run("UPDATE focus_closes SET reopened_at = unixepoch()");
  expect(filterDefaults(db)).toEqual({ filter: "is:needs tag:launch-old,alpha tag:launch-old tag:launch", dropped: [] });
  expect((listSettings(db).find((x) => x.key === "filter.tags") as any).warn).toBeUndefined();
});

test("an update that hits an unexpected error names the step and the server log, even when the error has no message", async () => {
  const said: string[] = [];
  const r = await update(1, (s) => said.push(s), async (_p, _say, step) => { step.now = "starting the server"; throw new Error(""); });
  expect(r.ok).toBe(false);
  expect(said).toEqual([expect.stringMatching(/^update: failed while starting the server: Error\. Server log: .+\/logs\/serve\.log\. Run chaos update again; chaos status shows what's running$/)]);
});
