// Next 3 per focus (next.ts, docs/work-items.md): the one ranking, the focuses, the pins, the Full list's
// filters, and `board next` as text and JSON.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import vm from "node:vm";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { handle as needsHandle } from "../needs";
import { handle, nextText } from "../next";
import { compareNeeds, pinOf } from "../needs-view";
import { ensure as opsSchema } from "../ops";

const dir = mkdtempSync(`${tmpdir()}/chaos-next-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const agent: Ctx = { actor: "cli:helper", role: "agent", reason: "test" };
const add = async (table: string, title: string, { tags, ...o }: Record<string, unknown> = {}) => {
  const id = ((await call(db, "item.add", { table, title, ...o }, UI)) as any).item.id as number;
  if (Array.isArray(tags)) await call(db, "item.tag", { id, tags: tags.map((t) => `+${t}`).join(" ") }, UI);
  return id;
};
const need = (table: string, title: string, o: Record<string, unknown> = {}) => add(table, title, { needs_you: true, ...o });
const next = async (a: Record<string, unknown> = {}) => ((await call(db, "next", a, agent)) as any).focuses as any[];
const age = (id: number, days: number) => db.run("UPDATE items SET created_at = unixepoch() - ?, updated_at = unixepoch() - ? WHERE id = ?", [days * 86400, days * 86400, id]);

test("the one ranking: a pin first; next puts what waits on it before the ask kind, needs the kind first; then the oldest", () => {
  const r = (id: number, o: Record<string, unknown>) => ({ id, pinned: null, ask_kind: "decide", unblocks_n: 0, created_at: 100, ...o }) as any;
  const rows = [r(1, { ask_kind: "type" }), r(2, { unblocks_n: 3 }), r(3, { ask_kind: "fyi", pinned: "denied", created_at: 900 }), r(4, { created_at: 50 }), r(5, {})];
  expect([...rows].sort(compareNeeds("next")).map((x) => x.id)).toEqual([3, 2, 1, 4, 5]);
  expect([...rows].sort(compareNeeds("needs")).map((x) => x.id)).toEqual([3, 1, 2, 4, 5]);
});

test("the pins: a red check, a refused command, a grant ending within a day, a blocking tag; nothing else", () => {
  const now = 1_000_000, ends = (op: string) => ({ soon: now + 3 * 3600, later: now + 3 * 86400 } as Record<string, number>)[op] ?? null;
  expect(pinOf({ tags: ["red-check"] }, ends, now)).toBe("red check");
  expect(pinOf({ key: "perm-ask:abc" }, ends, now)).toBe("denied");
  expect(pinOf({ key: "ops:grant:soon" }, ends, now)).toBe("expiring grant");
  expect(pinOf({ key: "ops:grant:later" }, ends, now)).toBe(null);
  expect(pinOf({ key: "ops:grant:none" }, ends, now)).toBe(null);
  expect(pinOf({ tags: ["blocking"] }, ends, now)).toBe("blocking");
  expect(pinOf({ key: "pr:repo!123", tags: ["roadmap"] }, ends, now)).toBe(null);
});

let ids: Record<string, number> = {};
test("per focus: the top 3 with a fold, a blocking item always pinned into them, rows in no focus last", async () => {
  await call(db, "table.new", { name: "Launch" }, UI);
  await call(db, "table.rank", { name: "Launch", to: "1", reason: "test" }, UI);
  const goal = await add("Launch", "Checkout redesign", { kind: "goal", tags: ["checkout"] });
  await add("Work", "Release 2.4", { kind: "goal", tags: ["rel24"] });
  const merge = await need("Work", "Merge the payment form", { ask: "run: git merge --ff-only pay-form", tags: ["checkout"] });
  const pick = await need("Work", "Pick: one page or two steps?", { tags: ["checkout"] });
  const fyi = await need("Work", "optional: load test finished", { tags: ["checkout"] });
  const old = await need("Work", "Which copy for the errors?", { tags: ["checkout"] });
  const step = await need("Work", "Approve the a11y audit?"); // in the focus as a step of its goal
  await call(db, "goal.link", { goal, item: step, contributes: "accessible checkout" }, UI);
  for (let i = 0; i < 3; i++) await add("Work", `follow-up ${i}`, { note: `blocked by #${merge}` });
  await add("Work", "follow-up on the pick", { note: `blocked by #${pick}` });
  age(old, 5);
  const red = await need("Work", "Nightly build is red", { tags: ["checkout", "red-check"] });
  age(red, 0.01);
  const stray = await need("Inbox", "An ask from elsewhere?");
  ids = { goal, merge, pick, fyi, old, step, red, stray };

  const fs = await next();
  expect(fs.map((f) => f.title)).toEqual(["Checkout redesign", "Release 2.4", "No focus"]);
  const c = fs[0];
  expect(c).toMatchObject({ focus: "checkout", goal, total: 6, blocking: 1, more: 3, more_blocking: 0 });
  expect(c.next.map((x: any) => x.id)).toEqual([red, merge, pick]);
  expect(c.next[0]).toMatchObject({ pinned: "red check", why: expect.stringMatching(/^pinned: red check/) });
  expect(c.next[1]).toMatchObject({ kind: "type", owner_only: true, line: "git merge --ff-only pay-form", unblocks_n: 3, why: expect.stringContaining("3 wait on it · owner only") });
  expect(c.next[2]).toMatchObject({ kind: "decide", unblocks_n: 1, why: expect.stringContaining("1 waits on it · decision") });
  expect(fs[1]).toMatchObject({ focus: "rel24", total: 0, next: [] });
  expect(fs[2]).toMatchObject({ focus: null, total: 1, next: [{ id: stray }] });

  // n 0 is every row; the rest after the top: the oldest decision first, the FYI last.
  const all = (await next({ focus: "Checkout redesign", n: 0 }))[0];
  expect(all.next.map((x: any) => x.id)).toEqual([red, merge, pick, old, step, fyi]);
});

test("more pins than slots: the top 3 is all pins and the fold counts the blocking rest", async () => {
  const more = [];
  for (const t of ["denied one", "denied two", "denied three"]) more.push(await need("Work", t, { key: `perm-ask:${t.replace(/ /g, "-")}`, tags: ["checkout"] }));
  const c = (await next({ focus: "checkout" }))[0];
  expect(c.blocking).toBe(4);
  expect(c.next.every((x: any) => x.pinned)).toBe(true);
  expect(c.more_blocking).toBe(1);
  for (const id of more) await call(db, "item.done", { id, evidence: "test" }, UI);
});

test("an ops grant ask pins while its live grant ends within a day", async () => {
  opsSchema(db);
  const ask = await need("Work", "Grant deploy-pin?", { key: "ops:grant:deploy-pin", tags: ["checkout"] });
  const pinned = async () => (await next({ focus: "checkout", n: 0 }))[0].next.find((x: any) => x.id === ask).pinned;
  expect(await pinned()).toBe(null);
  db.run("INSERT INTO ops_grants (op, digest, until, by, at, journal) VALUES ('deploy-pin', 'd', unixepoch() + 3 * 3600, 'ui', unixepoch(), 0)");
  expect(await pinned()).toBe("expiring grant");
  await call(db, "item.done", { id: ask, evidence: "test" }, UI);
});

test("the Full list's filters and sorts; an unknown focus or value is refused", async () => {
  const one = async (a: Record<string, unknown>) => (await next({ focus: "checkout", n: 0, ...a }))[0].next.map((x: any) => x.id);
  expect(await one({ state: "blocking" })).toEqual([ids.red]);
  expect(await one({ kind: "fyi" })).toEqual([ids.fyi]);
  expect(await one({ owner: "me" })).toEqual([ids.merge]);
  expect(await one({ owner: "agents" })).not.toContain(ids.merge);
  expect(await one({ state: "older" })).toEqual([]);
  expect(await one({ sort: "needs" })).toEqual([ids.red, ids.merge, ids.pick, ids.old, ids.step, ids.fyi]);
  expect(await one({ sort: "age" })).toEqual([ids.old, ids.red, ids.merge, ids.pick, ids.step, ids.fyi]); // oldest first, ties by rank
  expect((await next({ focus: "none" }))[0]).toMatchObject({ focus: null, next: [{ id: ids.stray }] });
  await expect(call(db, "next", { focus: "nope" }, agent)).rejects.toMatchObject({ code: "not_found" });
  await expect(call(db, "next", { sort: "random" }, agent)).rejects.toMatchObject({ code: "invalid" });
  const res = (await handle(db, new URL("http://x/api/next?focus=checkout&state=blocking")))!;
  expect(((await res.json()) as any).focuses[0].next.map((x: any) => x.id)).toEqual([ids.red]);
  expect((await handle(db, new URL("http://x/api/next?focus=nope")))!.status).toBe(404);
});

test("board next as text: a header per focus, ! for a pin, the line to type, and the fold's command", async () => {
  const text = nextText(await next());
  expect(text).toContain("Checkout redesign: 6 need you, 1 blocking");
  expect(text).toMatch(new RegExp(`^  ! #${ids.red} +Nightly build is red`, "m"));
  expect(text).toMatch(new RegExp(`^  2 #${ids.merge} +Merge the payment form \\(3 wait\\) +git merge --ff-only pay-form$`, "m"));
  expect(text).toMatch(new RegExp(`^  3 #${ids.pick} .*decide on the board$`, "m"));
  expect(text).toContain("  + 3 more (0 blocking): chaos next --focus checkout --n 0");
  expect(text).toContain("Release 2.4: 0 need you\n  nothing waits on you");
});

test("Approvals gets the same pins and its own order: the ask kind before what waits on it", async () => {
  const r = (await (await needsHandle(db, new URL("http://x/api/needs")))!.json()) as any;
  const v = (id: number) => r.needs.find((x: any) => x.id === id).view;
  expect(v(ids.red)).toMatchObject({ pinned: "red check", rank: 1 });
  expect(v(ids.merge).rank).toBeLessThan(v(ids.pick).rank);
  expect(v(ids.old).rank).toBeLessThan(v(ids.fyi).rank);
});

test("the page: cards on Approvals (Decide lane) with a fold kept in page.next.open, a Full list link that carries its filters, the Board's needs view", () => {
  const root = `${import.meta.dir}/..`, read = (f: string) => readFileSync(`${root}/${f}`, "utf8");
  const ctx: any = vm.createContext({ URL, location: { origin: "http://x", search: "" }, globalThis: {} });
  ctx.globalThis = ctx;
  vm.runInContext(read("public/next.js"), ctx);
  expect(ctx.NextView.fullUrl("checkout")).toBe("/work/board?view=needs&focus=checkout");
  expect(ctx.NextView.fullUrl(null, { state: "blocking", kind: "any", owner: "me", sort: "waits" })).toBe("/work/board?view=needs&focus=none&state=blocking&owner=me&sort=waits");
  const js = read("public/next.js");
  expect(js).toContain('const OPEN = "page.next.open";'); // page state (docs/layout.md, "Page state"): one setting, through PageState
  expect(js).not.toContain("localStorage");
  expect(js).toContain('fetch("/api/next")');
  const html = read("public/index.html");
  expect(html.indexOf('src="/next.js"')).toBeGreaterThan(-1);
  expect(html.indexOf('src="/next.js"')).toBeLessThan(html.indexOf('src="/pages/approvals.js"'));
  expect(read("public/pages/approvals.js")).toContain('sec("next", "Next 3 per focus", nextEl), sec("waiting"');
  expect(read("public/app.js")).toContain('if (viewKey() === "needs") NextView.table(document.getElementById("focus"));');
});

// Approvals (docs/permissions.md, "The Approvals page"): Next 3 reads the same rows the Decide lane shows; the lane
// a row goes to never changes its ask kind, so Next 3 ranks as before.
test("Next 3 reads the Decide lane's rows: every decide row of a focus is in its Next 3 list, ask kinds unchanged", async () => {
  const r = (await (await needsHandle(db, new URL("http://x/api/needs")))!.json()) as any;
  const decide = r.needs.filter((x: any) => x.view.lane === "decide" && x.id != null);
  expect(decide.length).toBeGreaterThan(3);
  const listed = new Map((await next({ n: 0 })).flatMap((f: any) => f.next).map((x: any) => [x.id, x]));
  for (const row of decide) {
    expect(listed.has(row.id)).toBe(true);
    expect(listed.get(row.id).kind).toBe(row.view.ask_kind);
  }
  expect(r.needs.find((x: any) => x.id === ids.fyi).view).toMatchObject({ ask_kind: "fyi", lane: "review" }); // an FYI reads under Review, and stays an FYI in Next 3
  expect(listed.get(ids.fyi)?.kind).toBe("fyi");
});
