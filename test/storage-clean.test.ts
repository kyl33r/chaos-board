// Cleaning up (docs/processes.md, "Cleaning up"), against real git worktrees in a temp folder: the audit's
// classification, a request that only the owner applies, a recheck that skips what changed since the plan,
// removal with git worktree remove in batches of 5 (branches kept), the stop when a batch frees too little,
// the run record, and the notices.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call, errorOut } from "../api";
import { classify as permClass } from "../perm-classes";
import { needsList } from "../needs";
import { classify, parseAudit } from "../storage-clean";

const root = realpathSync(mkdtempSync(`${tmpdir()}/chaos-clean-`));
const db = open(`${root}/t.db`);
afterAll(() => { busy?.kill(); closeDb(db); rmSync(root, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const agent: Ctx = { actor: "mcp:pane-z", role: "agent" };
const here = hostname().split(".")[0];
const git = (cwd: string, ...a: string[]) => {
  const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...a], { cwd, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${p.stderr}`);
  return p.stdout.toString().trim();
};
const refusal = async (p: Promise<unknown>) => { try { await p; } catch (e) { return errorOut(e).error as { code: string; message: string }; } throw new Error("not refused"); };
let busy: ReturnType<typeof Bun.spawn> | null = null;
const repo = `${root}/repo`;
const wt = (n: string) => `${root}/wt/${n}`;

beforeAll(async () => {
  git(root, "init", "-q", "--bare", "origin.git");
  git(root, "init", "-q", "repo");
  writeFileSync(`${repo}/a.txt`, "a\n");
  git(repo, "add", "a.txt"); git(repo, "commit", "-q", "-m", "first");
  git(repo, "remote", "add", "origin", `${root}/origin.git`); git(repo, "push", "-q", "origin", "main");
  for (const n of ["c1", "c2", "c3", "c4", "c5", "c6", "dirty", "untracked", "unpushed", "busy"]) {
    git(repo, "worktree", "add", "-q", "-b", `b-${n}`, wt(n));
    git(wt(n), "push", "-q", "origin", `b-${n}`);
  }
  writeFileSync(`${wt("dirty")}/a.txt`, "changed\n");
  writeFileSync(`${wt("untracked")}/new.txt`, "new\n");
  writeFileSync(`${wt("unpushed")}/b.txt`, "b\n"); git(wt("unpushed"), "add", "b.txt"); git(wt("unpushed"), "commit", "-q", "-m", "local only");
  busy = Bun.spawn(["sleep", "300"], { cwd: wt("busy") });
  await call(db, "settings.set", { key: "storage.clean_min_batch_mb", value: "0" }, OWNER);
  await call(db, "settings.set", { key: "storage.fleetq", value: "false" }, OWNER); // fleetq's provider has its own test
});

describe("the audit", () => {
  test("a clean, pushed, unused worktree can go; changes, untracked files, local commits, a process in it, or a clone keep it", async () => {
    const r = (await call(db, "storage.candidates", { machine: here, roots: [root], min_age: 0 }, agent)) as any;
    const by = Object.fromEntries(r.candidates.map((c: any) => [c.path.split("/").pop(), c]));
    expect(Object.keys(by).sort()).toEqual(["busy", "c1", "c2", "c3", "c4", "c5", "c6", "dirty", "repo", "unpushed", "untracked"]);
    for (const n of ["c1", "c2", "c3", "c4", "c5", "c6"]) expect(by[n]).toMatchObject({ kind: "worktree", action: "remove", branch: `b-${n}`, dirty: 0, untracked: 0, unpushed: 0 });
    expect(by.dirty.why).toEqual(["1 tracked change"]);
    expect(by.untracked.why).toEqual(["1 untracked file"]);
    expect(by.unpushed.why).toEqual(["1 commit on no remote"]);
    expect(by.busy.why[0]).toMatch(/^in use: pid \d+$/);
    expect(by.repo).toMatchObject({ kind: "clone", action: "keep" });
    expect(by.c1.recreate).toBe(`git -C ${repo} worktree add ${wt("c1")} b-c1`);
    expect(by.c1.size).toBeGreaterThan(0);
    expect(r.compact).toContain("du upper bound");
  });

  test("a worktree younger than --min-age stays", () => {
    const a = parseAudit(`#home /h\n#cwd\n#repos\nrepo\t/h/w\tworktree\tb\t0\t0\t0\t${Math.floor(Date.now() / 1000) - 86_400}\t/h/r/.git\t8\n#end\n`);
    expect(classify(a, here, 7)[0]).toMatchObject({ display: "~/w", action: "keep", why: ["last commit 1 d ago (under --min-age 7 d)"] });
  });

  test("audit mode: auditing and requesting are P-go; applying a cleanup is A-gate", () => {
    expect(permClass("storage candidates")?.id).toBe("P2");
    expect(permClass("storage clean request --candidates x")?.id).toBe("P2");
    expect(permClass("storage clean --request 1 --apply true")?.id).toBe("A7");
  });
});

describe("request and apply", () => {
  test("an agent's request is one needs-you row; an agent can't apply it; what changed since the plan is skipped; batches of 5", async () => {
    const names = ["c1", "c2", "c3", "c4", "c5", "c6", "dirty"];
    const r = (await call(db, "storage.clean.request", { machine: here, candidates: names.map(wt), reason: "disk low", min_age: 0 }, agent)) as any;
    const id = r.request.id;
    expect(r.request).toMatchObject({ remove: 6 });
    const rows = needsList(db).filter((x) => x.source === "clean");
    expect(rows).toHaveLength(1);
    expect(rows[0].title).toMatch(new RegExp(`^Clean ${here.toLowerCase()}: 6 worktrees, up to .+ \\(du upper bound; df measures each batch\\)$`));
    expect((await refusal(call(db, "storage.clean", { request: id, apply: true }, agent))).message).toBe("only the owner applies a cleanup");
    const c = (await call(db, "cleanup", {}, agent)) as any; // Settings → Cleanup: the request with the owner's exact line
    expect(c.pending).toEqual([expect.objectContaining({ kind: "storage-clean", id, apply: `board storage clean --request ${id} --apply`, review: "/fleet/machines?res=storage" })]);
    expect(c.compact).toContain(`apply: board storage clean --request ${id} --apply`);

    writeFileSync(`${wt("c6")}/a.txt`, "changed after the plan\n");
    const out = (await call(db, "storage.clean", { request: id, apply: true }, OWNER)) as any;
    expect(out.removed).toBe(5);
    for (const n of ["c1", "c2", "c3", "c4", "c5"]) expect(existsSync(wt(n))).toBe(false);
    expect(existsSync(wt("c6"))).toBe(true);
    expect(git(repo, "branch", "--list", "b-c1")).toContain("b-c1"); // the branch stays
    const row = (n: string) => out.rows.find((x: any) => x.path === wt(n));
    expect(row("c1")).toMatchObject({ action: "removed (branch kept)", batch: 1 });
    expect(row("c6").action).toBe("skipped: changed since the plan (1 tracked changes)");
    expect(row("dirty").action).toBe("kept: 1 tracked change");
    expect(out.batches).toHaveLength(1);
    expect(out.batches[0]).toMatch(/^batch 1: 5\/5 removed, df .+ → .+ free/);
    const run = db.query<{ state: string; note: string; label: string }, [number]>("SELECT state, note, label FROM runs WHERE id = ?").get(out.run)!;
    expect(run).toMatchObject({ state: "done", label: `storage clean ${here.toLowerCase()}: 5 worktrees (request ${id})` });
    expect(run.note).toContain("batch 1: 5/5 removed");
    expect(out.notices.map((n: any) => n.pane)).toEqual(["master", "pane-z"]);
    const note = db.query<{ plain: string }, []>("SELECT plain FROM focus_close_notices WHERE kind = 'clean' AND pane = 'pane-z'").get()!.plain;
    expect(note).toContain("worktree");
    expect(note).toContain(`git -C ${repo} worktree add ${wt("c1")} b-c1`);
    expect(needsList(db).filter((x) => x.source === "clean")).toEqual([]);
    expect((await refusal(call(db, "storage.clean", { request: id, apply: true }, OWNER))).message).toBe(`clean request ${id} is applied`);
  });

  test("a batch that frees under storage.clean_min_batch_mb stops the rest", async () => {
    git(wt("c6"), "checkout", "--", "a.txt");
    for (const n of ["d1", "d2", "d3", "d4", "d5"]) { git(repo, "worktree", "add", "-q", "-b", `b-${n}`, wt(n)); git(wt(n), "push", "-q", "origin", `b-${n}`); }
    await call(db, "settings.set", { key: "storage.clean_min_batch_mb", value: "1000000" }, OWNER);
    const r = (await call(db, "storage.clean.request", { machine: here, candidates: ["c6", "d1", "d2", "d3", "d4", "d5"].map(wt), reason: "again", min_age: 0 }, agent)) as any;
    const out = (await call(db, "storage.clean", { request: r.request.id, apply: true }, OWNER)) as any;
    expect(out.removed).toBe(5);
    expect(out.stopped).toMatch(/^batch 1 freed .+, under storage.clean_min_batch_mb/);
    expect(out.rows.filter((x: any) => x.action.startsWith("not attempted"))).toHaveLength(1);
  });
});
