// Resolved elsewhere (resolved.ts, docs/permissions.md "Resolved elsewhere"): a row waiting on the owner whose merge
// or go already happened another way is marked with why, the evidence and its close line; nothing is closed. And a
// row whose merge didn't happen (only approved, queued, or a different PR) stays unmarked.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import { approve, request, terminal } from "../owner-approvals";
import { needsList } from "../needs";
import { refsIn, shasIn } from "../resolved";

const dir = mkdtempSync(`${tmpdir()}/chaos-resolved-`);
let db: ReturnType<typeof open>;
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const PANE: Ctx = { actor: "cli:pane-a", role: "agent" };
const realCheck = terminal.check;
const SHA = "1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d7e8f9a0b";
const add = async (title: string, needs = true) => ((await call(db, "item.add", { table: "Work", title, needs_you: needs }, OWNER)) as any).item.id as number;
const decide = async (a: Record<string, unknown>, ctx: Ctx = PANE) => ((await call(db, "decide", a, ctx)) as any).decision;
const row = (key: string) => needsList(db).find((r) => (r.key ?? `item:${r.id}`) === key);

beforeAll(() => { db = open(`${dir}/t.db`); terminal.check = () => null; });
afterAll(() => { terminal.check = realCheck; closeDb(db); rmSync(dir, { recursive: true, force: true }); });

describe("reading refs and shas", () => {
  test("PR and MR refs, URLs, shas; a bare #N that is an item is the item", () => {
    expect(refsIn("merge org/app#4321 and !123, see https://github.com/org/lib/pull/88", (n) => n === 7))
      .toEqual([{ repo: "org/lib", sigil: "#", n: 88 }, { repo: "org/app", sigil: "#", n: 4321 }, { repo: null, sigil: "!", n: 123 }]);
    expect(refsIn("merge #7 and #4320", (n) => n === 7)).toEqual([{ repo: null, sigil: "#", n: 4320 }]);
    expect(shasIn(`at ${SHA.slice(0, 8)}, not deadbeef or 12345678`)).toEqual([SHA.slice(0, 8)]);
  });
});

describe("marking", () => {
  test("an item asking to merge a PR the ledger merged is marked, with the item's close line; it stays in the list", async () => {
    const id = await add("merge org/app#4321 after review");
    expect(row(`item:${id}`)!.resolved).toBeUndefined();
    const m = await decide({ title: "merge org/app#4321", project: "alpha", kind: "merge", chosen: `merged as ${SHA.slice(0, 8)}`, basis: "default" });
    const r = row(`item:${id}`)!;
    expect(r.resolved!.why).toMatch(new RegExp(`^org/app#4321 merged \\(D${m.id}, \\d{4}-\\d\\d-\\d\\d\\)$`));
    expect(r.resolved!.close).toBe(`chaos item done ${id} "resolved elsewhere: ${r.resolved!.why}"`);
  });
  test("a different PR, a merge only approved, or a train's queued row leaves a row unmarked", async () => {
    const id = await add("merge org/app#3001");
    await decide({ title: "merge org/app#3002", project: "alpha", kind: "merge", chosen: "merged", basis: "default" });
    await decide({ title: "Owner approved: merge org/app#3001 at abc1234 (for pane-a)", project: "all", kind: "merge", chosen: "merge org/app#3001 at abc1234", basis: "owner", status: "applied" });
    await decide({ title: "queue org/app#3001 at abc12345 (train t1)", project: "all", kind: "merge", chosen: "queued at abc12345, not merged yet", basis: "default" });
    expect(row(`item:${id}`)!.resolved).toBeUndefined();
  });
  test("an approval request the owner approved directly is marked, with the request's close line", async () => {
    const q = request(db, PANE, { what: "merge org/app#4000 at 0f1e2d3c4b" });
    expect(row(`approval:${q.id}`)!.resolved).toBeUndefined();
    const a = approve(db, OWNER, { what: q.what, for: "pane-a" });
    const r = row(`approval:${q.id}`)!;
    expect(r.resolved!.why).toMatch(new RegExp(`^approved directly as A${a.id} `));
    expect(r.resolved!.close).toBe(`chaos approval decline ${q.id}`);
  });
  test("a request to merge a commit the ledger merged is marked by its sha", async () => {
    const sha = "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432";
    const q = request(db, PANE, { what: `merge org/lib#12 at ${sha.slice(0, 9)}` });
    await decide({ title: "landed the lib fix", project: "alpha", kind: "merge", chosen: `merged ${sha.slice(0, 12)}`, basis: "default" });
    expect(row(`approval:${q.id}`)!.resolved!.why).toStartWith(`${sha.slice(0, 9)} merged`);
  });
  test("go #N: marked once item N is done", async () => {
    const target = await add("the beta banner", false);
    const id = await add(`go #${target} when ready`);
    expect(row(`item:${id}`)!.resolved).toBeUndefined();
    await call(db, "item.done", { id: target }, OWNER);
    expect(row(`item:${id}`)!.resolved!.why).toBe(`#${target} is done`);
  });
  test("a pending ledger row the owner's later row cites is marked, with the supersede line", async () => {
    const d = await decide({ title: "Storage reserve 15% to 8%", project: "alpha", kind: "settings", recommended: "8%", chosen: "waits on the owner", basis: "judgment", status: "pending owner" });
    expect(row(`decision:${d.id}`)!.resolved).toBeUndefined();
    const o = await decide({ title: "Reserve set to 8%", project: "alpha", kind: "settings", recommended: "8%", chosen: `8%, as D${d.id} recommended`, basis: "owner" }, OWNER);
    const r = row(`decision:${d.id}`)!;
    expect(r.resolved!.why).toMatch(new RegExp(`^the owner decided it in D${o.id} `));
    expect(r.resolved!.close).toBe(`chaos decide supersede ${d.id} --status applied --basis owner --why "resolved elsewhere: ${r.resolved!.why}"`);
  });
});

describe("chaos needs stale", () => {
  test("lists only the marked rows, each with evidence and close line, and closes nothing", async () => {
    const before = needsList(db).length;
    const out = (await call(db, "needs.stale", {}, PANE)) as any;
    expect(out.total).toBe(before);
    expect(out.stale.length).toBe(needsList(db).filter((r) => r.resolved).length);
    expect(out.stale.length).toBeGreaterThanOrEqual(5);
    expect(out.compact).toContain("close: chaos item done");
    expect(out.compact).toContain("Nothing was closed");
    expect(needsList(db).length).toBe(before);
  });
});
