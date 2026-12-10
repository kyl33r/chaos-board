// The importer follows its source only for fields nobody edited: an owner's (or agent's) edit to a
// title, note, needs-you flag or link survives every later import.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, item, open, UI } from "../store";
import { call } from "../api";
import { upsert } from "../importer";

const dir = mkdtempSync(`${tmpdir()}/chaos-import-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const row = (o: object = {}) => ({ key: "pr:repo!230", title: "repo !230 fix", kind: "pr" as const, link: "https://example.com/repo/merge_requests/230", needs_you: 0, meta: "ready · success", done: false, source: "prs", ...o });

test("an edited needs-you flag and note survive the next import; untouched fields still follow the source", async () => {
  upsert(db, [row()], "auto:pr:");
  const id = db.query<{ id: number }, []>("SELECT id FROM items WHERE key = 'pr:repo!230'").get()!.id;
  await call(db, "item.update", { id, needs_you: true, note: "say \"merge 230\"" }, UI);
  upsert(db, [row({ meta: "ready · running", title: "repo !230 fix (rebased)" })], "auto:pr:");
  const i = item(db, id);
  expect(i.needs_you).toBe(1); // the owner's flag stays
  expect(i.meta).toBe('say "merge 230"'); // the owner's note stays
  expect(i.title).toBe("repo !230 fix (rebased)"); // untouched: follows the source
});

test("a field the owner never touched keeps following the source, and done still closes it", () => {
  upsert(db, [row({ key: "pr:repo!231", link: "https://example.com/repo/merge_requests/231" })], "auto:pr:");
  upsert(db, [row({ key: "pr:repo!231", link: "https://example.com/repo/merge_requests/231", meta: "merged", done: true })], "auto:pr:");
  const i = db.query<{ meta: string; status: string }, []>("SELECT meta, status FROM items WHERE key = 'pr:repo!231'").get()!;
  expect(i).toEqual({ meta: "merged", status: "done" });
});
