// Waiting on you, by kind of ask (needs-view.ts, docs/permissions.md): the kind each row gets, the line to
// type, what it unblocks, the focus, and live versus older, as /api/needs serves them to the page.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import { handle } from "../needs";
import { askKind, laneOf, lineOf } from "../needs-view";

const dir = mkdtempSync(`${tmpdir()}/chaos-nview-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const owner: Ctx = { actor: "ui", role: "owner" };
const add = async (table: string, title: string, o: Record<string, unknown> = {}) => ((await call(db, "item.add", { table, title, needs_you: true, ...o }, owner)) as any).item.id as number;
const view = async () => (await (await handle(db, new URL("http://x/api/needs")))!.json()) as any;

test("the kind of ask: a line to type, a decision, or FYI; an owner's ask-* tag wins", () => {
  expect(askKind({ source: "item", title: "ship it", ask: "run: bun test" })).toBe("type");
  expect(askKind({ source: "item", title: "merge 41 then 42" })).toBe("type");
  expect(askKind({ source: "item", title: "unlock the keychain", owner_runs: true })).toBe("type");
  expect(askKind({ source: "item", title: "which model ids: alpha or beta?" })).toBe("decide");
  expect(askKind({ source: "item", title: "optional: the perms audit" })).toBe("fyi");
  expect(askKind({ source: "item", title: "anything else" })).toBe("decide");
  expect(askKind({ source: "pane", title: "alpha is waiting for your input" })).toBe("decide");
  expect(askKind({ source: "close", title: "Close launch" })).toBe("decide");
  expect(askKind({ source: "item", title: "which one?", tags: ["ask-fyi"] })).toBe("fyi");
  expect(lineOf("type", { title: "t", ask: 'say "merge 41"' })).toBe("merge 41");
  expect(lineOf("type", { title: "t", ask: "run: bun test" })).toBe("bun test");
  expect(lineOf("decide", { title: "which one?", ask: "" })).toBe("which one?");
});

test("focus first: the top-ranked table's items and its goals' steps; what each unblocks; older items folded", async () => {
  for (const name of ["Launch", "Later"]) await call(db, "table.new", { name }, owner);
  const goal = ((await call(db, "item.add", { table: "Launch", title: "Launch the beta", kind: "goal" }, owner)) as any).item.id;
  await call(db, "table.rank", { name: "Launch", to: "1", reason: "test" }, owner);
  const step = await add("Later", "merge 7", { note: 'say "merge 7"' });
  await call(db, "goal.link", { goal, item: step, contributes: "the beta build" }, owner);
  const plain = await add("Later", "which region?");
  const blocker = await add("Later", "pick the name?");
  await call(db, "item.add", { table: "Later", title: "rename the repo", note: `blocked by #${blocker}` }, owner);
  const old = await add("Inbox", "an old ask from elsewhere");
  db.run("UPDATE items SET created_at = unixepoch() - 30 * 86400, updated_at = unixepoch() - 30 * 86400 WHERE id = ?", [old]);
  const fresh = await add("Inbox", "a new inbox ask");

  const r = await view();
  const by = (id: number) => r.needs.find((x: any) => x.id === id).view;
  expect(r.focus).toMatchObject({ table: "Launch", goals: [{ id: goal, title: "Launch the beta" }] });
  expect(by(step)).toMatchObject({ ask_kind: "type", line: "merge 7", focus: true, live: true, unblocks: "the beta build" });
  expect(by(plain)).toMatchObject({ ask_kind: "decide", focus: false, live: true });
  expect(by(blocker)).toMatchObject({ unblocks_n: 1, live: true });
  expect(by(blocker).unblocks).toMatch(/^#\d+$/);
  expect(by(old).live).toBe(false); // 30 days old, Inbox: folded under "Older, not this focus"
  expect(by(fresh).live).toBe(false); // the Inbox isn't a ranked table and the item has no goal
});

test("the page groups by kind (or by project), shows at most 5 live rows with +N more, folds the rest, and can show full rows", () => {
  const js = readFileSync(`${import.meta.dir}/../public/pages/approvals.js`, "utf8");
  expect(js).toContain('const KIND = { type: "Type this line", decide: "Decide", fyi: "FYI" }, ORDER = ["type", "decide", "fyi"], LIVE_MAX = 5;');
  expect(js).toContain("`Older, not this focus (${older.length})`");
  expect(js).toContain('const byKind = () => viewNow() !== "list";');
  expect(js).toContain('if (v === "list" || v === "kind" || v === "project") return v;');
});

// The Approvals page's lanes (docs/permissions.md, "The Approvals page"): Review holds what to read, Decide the rest.
test("the lane: an FYI, a report or an ask to review or read is Review; a line to type, a question or a request is Decide; an owner tag wins", () => {
  const lane = (r: { source?: string; title: string; ask?: string; tags?: string[] }) => { const x = { source: "item", ...r }; return laneOf(askKind(x), x); };
  expect(lane({ title: "Review !123" })).toBe("review");
  expect(lane({ title: "eval results", ask: "read the eval report in the item's link" })).toBe("review");
  expect(lane({ title: "Weekly report is up" })).toBe("review");
  expect(lane({ title: "optional: the perms audit" })).toBe("review");
  expect(lane({ title: "which report format: csv or json?" })).toBe("decide"); // a question about a report is a decision
  expect(lane({ title: "merge 41 then 42" })).toBe("decide");
  expect(lane({ title: "Review the merge", ask: "run: git merge --ff-only pay" })).toBe("decide"); // a line to type
  expect(lane({ source: "decision", title: "Decide: Review cadence" })).toBe("decide");
  expect(lane({ source: "pane", title: "api is waiting for your input" })).toBe("decide");
  expect(lane({ title: "Review !123", tags: ["ask-decide"] })).toBe("decide");
  expect(lane({ title: "pick a region?", tags: ["ask-review"] })).toBe("review");
});
