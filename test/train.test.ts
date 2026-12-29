// The merge train (docs/merge-train.md) against stub forges: one owner approval covers the list, each merge is
// pinned to the checked head, the train stops at the first failure with the owner's line, and resumes under the
// approval it already consumed. The adapters' argv is checked too: merges name their head, nothing pushes.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { approve, check, get, request, terminal } from "../owner-approvals";
import { needsList } from "../needs";
import { all as ledgerRows } from "../decisions";
import { digestOf, loadTrain, parseTrain, runTrain } from "../train";
import { github, gitlab, type Check, type Provider, type ProviderId } from "../forge";

const root = mkdtempSync(`${tmpdir()}/chaos-train-`);
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const PANE: Ctx = { actor: "cli:pane-a", role: "agent" };
let db: ReturnType<typeof open>, n = 0;
const realCheck = terminal.check;

interface Pr { state: "open" | "merged" | "closed"; head: string; base: string; behind: number; mergeable: "yes" | "no" | "unknown"; checks: Check[]; patch: string | null; rebasePatch?: string; merged_sha?: string; queue?: boolean }
let prs: Map<string, Pr>, merges: { key: string; head: string }[], rebases: string[];
const key = (repo: string, num: number) => `${repo}#${num}`;
const pass = (...names: string[]): Check[] => names.map((name) => ({ name, state: "pass" }));
function stub(id: ProviderId): Provider {
  const pr = ({ repo }: { repo: string }, num: number) => { const p = prs.get(key(repo, num)); if (!p) throw new Error(`no ${key(repo, num)}`); return p; };
  return {
    id,
    view: async (w, num) => { const p = pr(w, num); return { url: `https://forge.test/${w.repo}/${num}`, state: p.state, head: p.head, base: p.base, mergeable: p.mergeable, why: p.mergeable === "no" ? "it conflicts" : null, behind: p.behind, checks: p.checks, merged_sha: p.merged_sha ?? null }; },
    patchId: async (_w, _base, head) => { const p = [...prs.values()].find((x) => x.head === head)!; return p.patch; },
    rebase: async (w, num) => { const p = pr(w, num); rebases.push(key(w.repo, num)); p.head = `${p.head.slice(0, 32)}ffffffff`; p.behind = 0; if (p.rebasePatch) p.patch = p.rebasePatch; },
    merge: async (w, num, head) => { const p = pr(w, num); if (p.head !== head) throw new Error("head changed"); merges.push({ key: key(w.repo, num), head }); if (p.queue) return { sha: null, merged: false }; p.state = "merged"; p.merged_sha = "9".repeat(40); return { sha: p.merged_sha, merged: true }; },
  };
}
const providers = { github: stub("github"), gitlab: stub("gitlab") };
const H1 = "a".repeat(40), H2 = "b".repeat(40), H3 = "c".repeat(40);
const run = (ctx: Ctx, name: string, dryRun = false) => runTrain(db, ctx, name, { providers, dryRun, sleep: async () => {}, waitS: 0 });

function train(name: string, entries: string) { writeFileSync(`${root}/ops/${name}.train.toml`, `provider = "github"\nmethod = "squash"\n${entries}`); return loadTrain(db, name); }
const entry = (repo: string, num: number, head: string, extra = "") => `[[pr]]\nrepo = "${repo}"\nnumber = ${num}\nhead = "${head}"\nchecks = ["test"]\n${extra}\n`;
const approveTrain = (what: string) => approve(db, OWNER, { what, for: "pane-a" });

beforeAll(() => {
  mkdirSync(`${root}/ops`);
  process.env.CHAOS_OPS_DIR = `${root}/ops`;
  db = open(`${root}/t.db`);
  terminal.check = () => null;
});
afterAll(() => { terminal.check = realCheck; closeDb(db); rmSync(root, { recursive: true, force: true }); delete process.env.CHAOS_OPS_DIR; });
beforeEach(() => {
  n++;
  merges = []; rebases = [];
  prs = new Map([
    [key("org/app", 1), { state: "open", head: H1, base: "main", behind: 0, mergeable: "yes", checks: pass("test", "lint"), patch: "p1" }],
    [key("org/app", 2), { state: "open", head: H2, base: "main", behind: 0, mergeable: "yes", checks: pass("test"), patch: "p2" }],
    [key("org/lib", 3), { state: "open", head: H3, base: "main", behind: 0, mergeable: "yes", checks: pass("test"), patch: "p3" }],
  ]);
});

test("a pane without the approval is refused with the owner's exact line; nothing merges", async () => {
  const t = train(`t${n}`, entry("org/app", 1, H1) + entry("org/app", 2, H2));
  const r = await run(PANE, t.name);
  expect(r.outcome).toBe("refused");
  expect(r.owner_line).toBe(`chaos train show ${t.name}, then: chaos approve --what "merge train ${t.name} at ${t.digest}" --for pane-a`);
  expect(t.digest).toMatch(/^[0-9a-f]{32}$/);
  expect(r.ask).toBe(`chaos approval request "merge train ${t.name} at ${t.digest}"`);
  expect(merges).toEqual([]);
});

test("one owner approval merges the whole list in order, each pinned to its checked head, one ledger row each", async () => {
  const t = train(`t${n}`, entry("org/app", 1, H1) + entry("org/app", 2, H2) + entry("org/lib", 3, H3));
  const a = approveTrain(t.what);
  const r = await run(PANE, t.name);
  expect(r.outcome).toBe("done");
  expect(merges).toEqual([{ key: "org/app#1", head: H1 }, { key: "org/app#2", head: H2 }, { key: "org/lib#3", head: H3 }]);
  expect(get(db, a.id).used).toBe(1);
  const rows = ledgerRows(db).filter((x) => x.kind === "merge" && x.title.endsWith(`(train ${t.name})`));
  expect(rows.map((x) => x.title)).toEqual([`merge org/app#1 at aaaaaaaa (train ${t.name})`, `merge org/app#2 at bbbbbbbb (train ${t.name})`, `merge org/lib#3 at cccccccc (train ${t.name})`]);
  expect(rows.every((x) => x.basis_text === `owner:approval A${a.id}`)).toBe(true);
});

test("it stops at the first failure with why and the owner's line, then resumes under the same approval", async () => {
  const t = train(`t${n}`, entry("org/app", 1, H1) + entry("org/app", 2, H2) + entry("org/lib", 3, H3));
  const a = approveTrain(t.what);
  prs.get("org/app#2")!.checks = [{ name: "test", state: "fail" }];
  const r = await run(PANE, t.name);
  expect(r.outcome).toBe("stopped");
  expect(r.stopped_at).toBe("org/app#2");
  expect(r.reason).toContain("required checks failed: test");
  expect(r.owner_line).toContain("fix org/app#2");
  expect(merges.map((m) => m.key)).toEqual(["org/app#1"]);
  expect(ledgerRows(db).some((x) => x.title === `merge train ${t.name} stopped at org/app#2` && x.status === "held")).toBe(true);
  // The check is rerun green on the same head: the run resumes, with no second approval.
  prs.get("org/app#2")!.checks = pass("test");
  const again = await run(PANE, t.name);
  expect(again.outcome).toBe("done");
  expect(again.steps.map((s) => s.outcome)).toEqual(["already merged", "merged", "merged"]);
  expect(get(db, a.id).used).toBe(1);
});

test("a revoked approval stops a resume", async () => {
  const t = train(`t${n}`, entry("org/app", 1, H1) + entry("org/app", 2, H2));
  const a = approveTrain(t.what);
  prs.get("org/app#2")!.mergeable = "no";
  expect((await run(PANE, t.name)).outcome).toBe("stopped");
  const { revoke } = await import("../owner-approvals");
  revoke(db, OWNER, a.id);
  prs.get("org/app#2")!.mergeable = "yes";
  const r = await run(PANE, t.name);
  expect(r.outcome).toBe("refused");
  expect(merges.map((m) => m.key)).toEqual(["org/app#1"]);
});

test("a moved head stops the train, and the owner's line names the digest of the corrected list", async () => {
  const t = train(`t${n}`, entry("org/app", 1, H1) + entry("org/app", 2, H2));
  approveTrain(t.what);
  prs.get("org/app#1")!.head = "d".repeat(40);
  const r = await run(PANE, t.name);
  expect(r.outcome).toBe("stopped");
  expect(r.reason).toBe("org/app#1's head moved: aaaaaaaa listed, dddddddd now");
  const fixed = digestOf(t.entries.map((e, i) => (i === 0 ? { ...e, head: "d".repeat(40) } : e)));
  expect(r.owner_line).toContain(`merge train ${t.name} at ${fixed}`);
  expect(merges).toEqual([]);
});

test("editing the list changes its digest, so the old approval doesn't cover it", async () => {
  const t = train(`t${n}`, entry("org/app", 1, H1));
  approveTrain(t.what);
  const t2 = train(t.name, entry("org/app", 1, H1) + entry("org/app", 2, H2));
  expect(t2.digest).not.toBe(t.digest);
  expect((await run(PANE, t.name)).outcome).toBe("refused");
});

test("behind its target: the forge rebases it when allowed and the patch is identical; otherwise it stops", async () => {
  const t = train(`t${n}`, entry("org/app", 1, H1, "rebase = true") + entry("org/app", 2, H2));
  approveTrain(t.what);
  prs.get("org/app#1")!.behind = 2;
  prs.get("org/app#2")!.behind = 1;
  const r = await run(PANE, t.name);
  expect(rebases).toEqual(["org/app#1"]);
  expect(merges.map((m) => m.key)).toEqual(["org/app#1"]);
  expect(merges[0].head.endsWith("ffffffff")).toBe(true);
  expect(r.stopped_at).toBe("org/app#2");
  expect(r.reason).toContain("1 commit behind main and its entry doesn't allow a rebase");
});

test("a rebase that changes the patch stops the train before it merges", async () => {
  const t = train(`t${n}`, entry("org/app", 1, H1, "rebase = true"));
  approveTrain(t.what);
  Object.assign(prs.get("org/app#1")!, { behind: 1, rebasePatch: "p1-changed" });
  const r = await run(PANE, t.name);
  expect(r.outcome).toBe("stopped");
  expect(r.reason).toContain("rebasing org/app#1 changed its patch");
  expect(merges).toEqual([]);
});

test("a dry run checks every entry, merges nothing and leaves the approval unused", async () => {
  const t = train(`t${n}`, entry("org/app", 1, H1) + entry("org/app", 2, H2));
  const a = approveTrain(t.what);
  const r = await run(PANE, t.name, true);
  expect(r.outcome).toBe("dry-run ok");
  expect(r.steps.map((s) => s.outcome)).toEqual(["would merge", "would merge"]);
  expect(merges).toEqual([]);
  expect(get(db, a.id).used).toBe(0);
});

test("missing and running required checks stop it too", async () => {
  const t = train(`t${n}`, entry("org/app", 2, H2).replace('["test"]', '["test", "e2e"]'));
  approveTrain(t.what);
  prs.get("org/app#2")!.checks = [{ name: "test", state: "pending" }];
  const r = await run(PANE, t.name);
  expect(r.reason).toContain("still running: test; missing: e2e");
});

test("a run that stopped before consuming the approval consumes it on the next run; a finished train never resumes", async () => {
  const t = train(`t${n}`, entry("org/app", 1, H1));
  const a = approveTrain(t.what);
  prs.get("org/app#1")!.mergeable = "no";
  expect((await run(PANE, t.name)).outcome).toBe("stopped");
  expect(get(db, a.id).used).toBe(0);
  prs.get("org/app#1")!.mergeable = "yes";
  expect((await run(PANE, t.name)).outcome).toBe("done");
  expect(get(db, a.id).used).toBe(1);
  expect((await run(PANE, t.name)).outcome).toBe("refused");
});

test("a resume needs the approval for this exact train and pane, with its use on record", async () => {
  const t = train(`t${n}`, entry("org/app", 1, H1));
  // Another approval of this pane's, used for real: a run row pointing at it must not unlock the train.
  const other = approve(db, OWNER, { what: "merge !9 at bbbbbbbb", for: "pane-a" });
  expect(check(db, PANE, { what: "merge !9 at bbbbbbbb", use: true }).ok).toBe(true);
  db.run("INSERT INTO train_runs (name, digest, actor, pane, mode, state, approval_id, started_at) VALUES (?, ?, 'cli:pane-a', 'pane-a', 'run', 'stopped', ?, 0)", [t.name, t.digest, other.id]);
  const r = await run(PANE, t.name);
  expect(r.outcome).toBe("refused");
  expect(merges).toEqual([]);
});

test("a patch the forge can't show in full stops a rebase before it happens", async () => {
  const t = train(`t${n}`, entry("org/app", 1, H1, "rebase = true"));
  approveTrain(t.what);
  Object.assign(prs.get("org/app#1")!, { behind: 1, patch: null });
  const r = await run(PANE, t.name);
  expect(r.reason).toContain("can't be compared");
  expect(rebases).toEqual([]);
  expect(merges).toEqual([]);
});

test("a required check passes only when every check of that name passed", async () => {
  const t = train(`t${n}`, entry("org/app", 2, H2));
  approveTrain(t.what);
  prs.get("org/app#2")!.checks = [{ name: "test", state: "pass" }, { name: "test", state: "fail" }];
  const r = await run(PANE, t.name);
  expect(r.reason).toContain("failed: test");
  expect(merges).toEqual([]);
});

test("a merge the forge only queued stops the train with a queued row; the rerun finds it merged and goes on", async () => {
  const t = train(`t${n}`, entry("org/app", 1, H1) + entry("org/app", 2, H2));
  const a = approveTrain(t.what);
  prs.get("org/app#1")!.queue = true;
  const r = await run(PANE, t.name);
  expect(r.outcome).toBe("stopped");
  expect(r.steps.map((s) => s.outcome)).toEqual(["queued", "stopped"]);
  expect(r.reason).toContain("queued by the forge");
  expect(ledgerRows(db).some((x) => x.title === `queue org/app#1 at aaaaaaaa (train ${t.name})`)).toBe(true);
  Object.assign(prs.get("org/app#1")!, { queue: false, state: "merged" });
  const again = await run(PANE, t.name);
  expect(again.outcome).toBe("done");
  expect(again.steps.map((s) => s.outcome)).toEqual(["already merged", "merged"]);
  expect(get(db, a.id).used).toBe(1);
});

test("the train file refuses what it can't bind", () => {
  expect(() => parseTrain("x", `[[pr]]\nprovider = "github"\nrepo = "org/app"\nnumber = 1\nhead = "aaaaaaaa"\nchecks = ["t"]`)).toThrow(/full 40-character head/);
  expect(() => parseTrain("x", `[[pr]]\nprovider = "gitlab"\nrepo = "g/app"\nnumber = 1\nhead = "${H1}"\nchecks = ["t"]\nmethod = "rebase"`)).toThrow(/GitLab merges with merge or squash/);
  expect(() => parseTrain("x", `[[pr]]\nprovider = "github"\nhost = "git.example"\nrepo = "org/app"\nnumber = 1\nhead = "${H1}"\nchecks = ["t"]`)).toThrow(/only for gitlab/);
  expect(() => parseTrain("x", `[[pr]]\nprovider = "github"\nrepo = "org/app"\nnumber = 1\nhead = "${H1.slice(0, 39)}z"\nchecks = ["t"]`)).toThrow(/full 40-character head/);
  expect(() => parseTrain("x", `[[pr]]\nprovider = "bitbucket"\nrepo = "org/app"\nnumber = 1\nhead = "${H1}"\nchecks = ["t"]`)).toThrow(/provider is github or gitlab/);
  expect(() => parseTrain("x", `[[pr]]\nprovider = "github"\nrepo = "org/app"\nnumber = 1\nhead = "${H1}"\nchecks = []`)).toThrow(/required checks/);
});

test("the adapters merge pinned to the head and never push", async () => {
  const seen: string[][] = [];
  const runner = async (argv: string[]) => {
    seen.push(argv);
    if (argv[0] === "gh" && argv[1] === "pr" && argv[2] === "view") return { code: 0, err: "", out: JSON.stringify({ url: "u", state: "MERGED", headRefOid: H1, baseRefName: "main", mergeable: "UNKNOWN", statusCheckRollup: [], mergeCommit: { oid: H2 } }) };
    return { code: 0, err: "", out: JSON.stringify({ merge_commit_sha: H2 }) };
  };
  expect(await github(runner).merge({ repo: "org/app" }, 1, H1, "squash")).toEqual({ sha: H2, merged: true });
  expect(seen[0]).toEqual(["gh", "pr", "merge", "1", "--repo", "org/app", "--squash", "--match-head-commit", H1]);
  await gitlab(runner).merge({ repo: "grp/sub/app", host: "git.example" }, 4, H3, "squash");
  expect(seen.at(-1)).toEqual(["glab", "api", "--hostname", "git.example", "-X", "PUT", "projects/grp%2Fsub%2Fapp/merge_requests/4/merge", "-f", `sha=${H3}`, "-f", "squash=true"]);
  expect(seen.some((a) => a.includes("push") || a.includes("--force"))).toBe(false);
});

test("the Decide card of a pane's train ask lists the entries (repo, ref, sha), and says when the list changed", () => {
  const t = train(`t${n}`, entry("org/app", 1, H1) + entry("org/lib", 3, H3));
  const ask = request(db, PANE, { what: t.what });
  const row = () => needsList(db).find((r) => r.key === `approval:${ask.id}`)!;
  expect(row().clean!.train).toEqual({ name: t.name, digest: t.digest, matches: true, entries: [{ repo: "org/app", ref: "org/app#1", sha: H1.slice(0, 12) }, { repo: "org/lib", ref: "org/lib#3", sha: H3.slice(0, 12) }] });
  expect(row().brief).toContain(`2 entries: org/app#1 @ ${H1.slice(0, 12)}, org/lib#3 @ ${H3.slice(0, 12)}`);
  train(t.name, entry("org/app", 1, H1) + entry("org/app", 2, H2)); // edited after the ask
  expect(row().clean!.train!.matches).toBe(false);
  expect(row().brief).toContain("the train's list changed since the ask");
  rmSync(`${root}/ops/${t.name}.train.toml`);
  expect(row().clean!.train!.error).toContain(`no train "${t.name}"`);
});
