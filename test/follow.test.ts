// Event-driven steps (docs/follow.md) with stub forges and a stub fleetq: a merged PR closes the item that links it,
// a needs-you item only gets a report, green and failed checks and finished jobs report once, nothing is polled
// until the owner lists the provider, and a rate limit backs the poller off.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, inbox, item, open, ops, type Ctx } from "../store";
import { setSetting } from "../settings";
import { linkOf, poll, type Deps } from "../follow";
import { RateLimited, type PrState, type Provider } from "../forge";

const root = mkdtempSync(`${tmpdir()}/chaos-follow-`);
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
let db: ReturnType<typeof open>, clock = 1_000_000, views = 0;
let states: Record<string, PrState>, jobs: any[], limited: number | null;

const pr = (over: Partial<PrState> = {}): PrState => ({ url: "u", state: "open", head: "a".repeat(40), base: "main", mergeable: "yes", why: null, behind: 0, checks: [], merged_sha: null, ...over });
const forge = (id: "github" | "gitlab"): Provider => ({
  id,
  view: async (w, n) => { views++; if (limited != null) throw new RateLimited(id, limited); if (w.repo === "org/gone") throw new Error("HTTP 404"); return states[`${w.repo}#${n}`] ?? pr(); },
  patchId: async () => "", rebase: async () => {}, merge: async () => ({ sha: null, merged: true }),
});
const deps = (): Deps => ({ providers: { github: forge("github"), gitlab: forge("gitlab") }, fleetq: async () => ({ ok: true, jobs }), now: () => clock });
const reports = (id: number) => db.query<{ text: string }, [number]>("SELECT text FROM item_reports WHERE item_id = ? ORDER BY id").all(id).map((r) => r.text);
const add = (title: string, link: string, f: Record<string, unknown> = {}) => ops.itemAdd(db, OWNER, inbox(db).name, title, { link, ...f } as any);

beforeAll(() => { db = open(`${root}/t.db`); });
afterAll(() => { closeDb(db); rmSync(root, { recursive: true, force: true }); });
beforeEach(() => { states = {}; jobs = []; limited = null; views = 0; clock += 10_000; setSetting(db, OWNER, "follow.providers", ["github", "gitlab", "fleetq"]); });

test("links are read only in their exact forms", () => {
  expect(linkOf("https://github.com/org/app/pull/12")).toEqual({ source: "github", host: null, repo: "org/app", number: 12 });
  expect(linkOf("https://gitlab.com/grp/sub/app/-/merge_requests/7")).toEqual({ source: "gitlab", host: "gitlab.com", repo: "grp/sub/app", number: 7 });
  expect(linkOf("https://git.example/grp/app/-/merge_requests/7")).toBeNull();
  expect(linkOf("https://git.example/grp/app/-/merge_requests/7", ["git.example"])).toMatchObject({ source: "gitlab", host: "git.example" });
  expect(linkOf("fleetq:93bb0a56-2cf2")).toEqual({ source: "fleetq", job: "93bb0a56-2cf2" });
  expect(linkOf("https://github.com/org/app/issues/12")).toBeNull();
});

test("nothing is polled until the owner lists the provider", async () => {
  setSetting(db, OWNER, "follow.providers", []);
  const id = add("off", "https://github.com/org/app/pull/1");
  states["org/app#1"] = pr({ state: "merged" });
  const r = await poll(db, {}, deps());
  expect(views).toBe(0);
  expect(item(db, id).status).toBe("open");
  expect(r.pollers.find((p) => p.source === "github")!.why).toContain("not in follow.providers");
});

test("a merged PR closes its item; a needs-you item gets a report and stays open", async () => {
  const a = add("ship it", "https://github.com/org/app/pull/2");
  const b = add("merge !3", "https://gitlab.com/grp/app/-/merge_requests/3", { needs_you: 1 });
  states["org/app#2"] = pr({ state: "merged", merged_sha: "f".repeat(40) });
  states["grp/app#3"] = pr({ state: "merged" });
  const r = await poll(db, {}, deps());
  expect(item(db, a).status).toBe("done");
  expect(item(db, b).status).toBe("open");
  expect(reports(b)).toEqual(["merged: grp/app!3; this needs-you item stays open for the owner to close"]);
  expect(r.acts.map((x) => x.did).sort()).toEqual(["done", "report"]);
});

test("a dead link is passed over, and two items linking one PR both move", async () => {
  const dead = add("gone", "https://github.com/org/gone/pull/1");
  const a = add("task", "https://github.com/org/app/pull/31");
  const b = add("step", "https://github.com/org/app/pull/31");
  states["org/app#31"] = pr({ state: "merged" });
  const r = await poll(db, { source: "github" }, deps());
  expect(r.pollers[0].why).toContain("1 unreadable");
  expect([item(db, a).status, item(db, b).status]).toEqual(["done", "done"]);
  expect(item(db, dead).status).toBe("open");
  ops.itemUpdate(db, OWNER, dead, { link: "" });
});

test("green and failed checks report once per head", async () => {
  const id = add("wait for ci", "https://github.com/org/app/pull/4");
  states["org/app#4"] = pr({ checks: [{ name: "test", state: "pass" }, { name: "lint", state: "pass" }] });
  await poll(db, {}, deps());
  clock += 10_000;
  await poll(db, {}, deps());
  expect(reports(id)).toEqual(["pipeline green on org/app#4 at aaaaaaaa (2 checks)"]);
  states["org/app#4"] = pr({ head: "b".repeat(40), checks: [{ name: "test", state: "fail" }] });
  clock += 10_000;
  await poll(db, {}, deps());
  expect(reports(id).at(-1)).toBe("checks failed on org/app#4 at bbbbbbbb: test");
  expect(item(db, id).status).toBe("open");
});

test("a finished fleetq job closes a run item and reports on any other", async () => {
  const run = add("bench", "fleetq:93bb0a56", { kind: "run" });
  const task = add("tests", "fleetq:cae38b77", { kind: "task" });
  const failed = add("lint", "fleetq:deadbeef", { kind: "run" });
  jobs = [{ id: "93bb0a56-2cf2-4ed0", state: "succeeded", host: "mini" }, { id: "cae38b77-99c8", state: "succeeded" }, { id: "deadbeef-0000", state: "failed", outcome: { exit_code: 2 } }];
  await poll(db, { source: "fleetq" }, deps());
  expect(item(db, run).status).toBe("done");
  expect(item(db, task).status).toBe("open");
  expect(reports(task)).toEqual(["fleetq job cae38b77 succeeded"]);
  expect(item(db, failed).status).toBe("open");
  expect(reports(failed)).toEqual(["fleetq job deadbeef exited 2"]);
});

test("a rate limit backs the poller off, doubling, and --force doesn't skip a backoff", async () => {
  add("limited", "https://github.com/org/app/pull/9");
  limited = 120;
  const r = await poll(db, { source: "github" }, deps());
  expect(r.pollers[0].why).toBe("rate limited: backing off 120s");
  views = 0;
  clock += 60;
  const early = await poll(db, { source: "github", force: true }, deps());
  expect(views).toBe(0);
  expect(early.pollers[0].why).toContain("rate-limit backoff");
  clock += 100;
  await poll(db, { source: "github" }, deps());
  expect(db.query<{ backoff_s: number }, []>("SELECT backoff_s FROM follow_pollers WHERE source = 'github'").get()!.backoff_s).toBe(240);
});

test("a low GitHub budget defers the pass before any request", async () => {
  add("budget", "https://github.com/org/app/pull/10");
  const d = deps();
  d.providers.github.budget = async () => ({ remaining: 40, reset_s: 900 });
  views = 0;
  const r = await poll(db, { source: "github" }, d);
  expect(views).toBe(0);
  expect(r.pollers[0].why).toBe("rate limited: backing off 900s");
});

test("a poller checks at most follow.max_per_pass links, oldest-checked first", async () => {
  setSetting(db, OWNER, "follow.providers", ["gitlab"]);
  setSetting(db, OWNER, "follow.max_per_pass", 2);
  for (const n of [21, 22, 23]) add(`mr ${n}`, `https://gitlab.com/grp/app/-/merge_requests/${n}`);
  const first = await poll(db, { source: "gitlab" }, deps());
  clock += 10_000;
  const second = await poll(db, { source: "gitlab" }, deps());
  expect(first.pollers[0].checked).toBe(2);
  expect(second.pollers[0].checked).toBe(2);
  setSetting(db, OWNER, "follow.max_per_pass", 30);
});
