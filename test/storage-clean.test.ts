// Cleaning up (docs/processes.md, "Cleaning up"), against real git worktrees and clones in a temp folder: the
// audit's classification, the stores that hold a repository's commits (a bare hub, its bundle), a request that
// only the owner applies, a recheck that skips what changed since the plan, removal in batches of 5 (a worktree
// with git worktree remove, branch kept; a clone whole), the stop when a batch frees too little, the run record,
// and the notices.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call, errorOut } from "../api";
import { classify as permClass } from "../perm-classes";
import { needsList } from "../needs";
import { apply, candidates, classify, lastCleans, parseAudit, request } from "../storage-clean";
import { lastingBundle, parseReach, reachScript } from "../storage-repos";
import { exec } from "../compute";
import { record } from "../storage";
import { cachePut } from "../store";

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
  await call(db, "settings.set", { key: "storage.candidate_roots", value: JSON.stringify([root]) }, OWNER);
  cachePut("storage:fleetq", { installed: true, ok: true, error: null, at: Date.now(), hosts: [{ host: here, ok: true }], workspaces: [] }); // no fleetq workspace here
});

describe("the audit", () => {
  test("a clean, pushed, unused worktree can go; changes, untracked files, local commits, a process in it, or a clone keep it", async () => {
    const r = (await call(db, "storage.candidates", { machine: here, roots: [root], min_age: 0 }, agent)) as any;
    const by = Object.fromEntries(r.candidates.map((c: any) => [c.path.split("/").pop(), c]));
    expect(Object.keys(by).sort()).toEqual(["busy", "c1", "c2", "c3", "c4", "c5", "c6", "dirty", "repo", "unpushed", "untracked"]);
    for (const n of ["c1", "c2", "c3", "c4", "c5", "c6"]) expect(by[n]).toMatchObject({ kind: "worktree", action: "remove", branch: `b-${n}`, dirty: 0, untracked: 0, stores: [`${root}/origin.git`] });
    expect(by.c1.held_by).toBe(`${root}/origin.git (a bare hub's refs)`); // a local bare remote is no pushed ref, but it holds the commit
    expect(by.dirty.why).toEqual(["1 tracked change"]);
    expect(by.untracked.why).toEqual(["1 untracked file"]);
    expect(by.unpushed.why).toEqual([expect.stringMatching(/^no pushed ref or store on this machine holds HEAD \(\d+ commits? on no network remote\)$/)]);
    expect(by.busy.why[0]).toMatch(/^in use: pid \d+$/);
    expect(by.repo).toMatchObject({ kind: "clone", action: "keep" });
    expect(by.c1.recreate).toBe(`git -C ${repo} worktree add ${wt("c1")} b-c1`);
    expect(by.c1.size).toBeGreaterThan(0);
    expect(r.compact).toContain("du upper bound");
  }, 30_000);

  test("a worktree younger than --min-age stays", () => {
    const day = Math.floor(Date.now() / 1000) - 86_400;
    const a = parseAudit(`#home /h\n#cwd\n#repos\nrepo\t/h/w\tworktree\tb\t0\t0\t0\t${day - 86_400 * 30}\t/h/r/.git\t8\tabc\t\t0\t0\t${day}\t\n#end\n`);
    expect(classify(a, here, 7)[0]).toMatchObject({ display: "~/w", action: "keep", why: ["last used 1 d ago (under --min-age 7 d)"] }); // the last git use counts, not only the last commit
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
    expect((await refusal(call(db, "storage.clean", { request: id, apply: true }, agent))).message).toStartWith("only the owner, at a terminal, applies a cleanup (no cleanup grant for");
    expect((await refusal(call(db, "storage.clean", { request: id, apply: true }, { actor: "ui", role: "owner", browser: true }))).message).toStartWith("only the owner, at a terminal, applies a cleanup");
    const c = (await call(db, "cleanup", {}, agent)) as any; // Settings → Cleanup: the request with the owner's exact line
    expect(c.pending).toEqual([expect.objectContaining({ kind: "storage-clean", id, apply: `chaos storage clean --request ${id} --apply`, review: "/fleet/resources?res=storage" })]);
    expect(c.compact).toContain(`apply: chaos storage clean --request ${id} --apply`);

    writeFileSync(`${wt("c6")}/a.txt`, "changed after the plan\n");
    const out = (await call(db, "storage.clean", { request: id, apply: true }, OWNER)) as any;
    expect(out.removed).toBe(5);
    for (const n of ["c1", "c2", "c3", "c4", "c5"]) expect(existsSync(wt(n))).toBe(false);
    expect(existsSync(wt("c6"))).toBe(true);
    expect(git(repo, "branch", "--list", "b-c1")).toContain("b-c1"); // the branch stays
    const row = (n: string) => out.rows.find((x: any) => x.path === wt(n));
    expect(row("c1")).toMatchObject({ action: "removed (branch kept)", batch: 1 });
    expect(row("c6").action).toBe("skipped: changed since the plan (1 tracked change)");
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
  }, 30_000);

  test("a batch that frees under storage.clean_min_batch_mb stops the rest", async () => {
    git(wt("c6"), "checkout", "--", "a.txt");
    for (const n of ["d1", "d2", "d3", "d4", "d5"]) { git(repo, "worktree", "add", "-q", "-b", `b-${n}`, wt(n)); git(wt(n), "push", "-q", "origin", `b-${n}`); }
    await call(db, "settings.set", { key: "storage.clean_min_batch_mb", value: "1000000" }, OWNER);
    const r = (await call(db, "storage.clean.request", { machine: here, candidates: ["c6", "d1", "d2", "d3", "d4", "d5"].map(wt), reason: "again", min_age: 0 }, agent)) as any;
    const out = (await call(db, "storage.clean", { request: r.request.id, apply: true }, OWNER)) as any;
    expect(out.removed).toBe(5);
    expect(out.stopped).toMatch(/^batch 1 freed .+, under storage.clean_min_batch_mb/);
    expect(out.rows.filter((x: any) => x.action.startsWith("not attempted"))).toHaveLength(1);
  }, 30_000);
});

describe("clones", () => {
  const top = `${root}/clones`;
  const at = (n: string) => `${top}/${n}`;
  const old = { GIT_COMMITTER_DATE: "2020-01-01T00:00:00Z", GIT_AUTHOR_DATE: "2020-01-01T00:00:00Z" };
  const gitEnv = (cwd: string, env: Record<string, string>, ...a: string[]) => {
    const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd, env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" });
    if (p.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${p.stderr}`);
  };
  let busyClone: ReturnType<typeof Bun.spawn> | null = null;
  afterAll(() => busyClone?.kill());

  beforeAll(async () => {
    await call(db, "settings.set", { key: "storage.clean_min_batch_mb", value: "0" }, OWNER); // the batch-stop test above raised it
    mkdirSync(top, { recursive: true });
    git(top, "init", "-q", "--bare", "hub.git"); // a hub something pushes into
    git(top, "init", "-q", "seed");
    writeFileSync(`${at("seed")}/a.txt`, "a\n"); git(at("seed"), "add", "a.txt"); git(at("seed"), "commit", "-q", "-m", "first");
    gitEnv(at("seed"), old, "checkout", "-q", "-b", "old"); gitEnv(at("seed"), old, "commit", "-q", "--allow-empty", "-m", "2020");
    git(at("seed"), "checkout", "-q", "main");
    git(at("seed"), "push", "-q", `${at("hub.git")}`, "main", "old");
    for (const n of ["ok", "moved", "local", "stash", "src", "lender", "used", "busy", "envfile", ".app/inner"]) git(top, "clone", "-q", ...(n === "used" ? ["-b", "old"] : []), at("hub.git"), at(n));
    for (const n of ["ok", "envfile"]) { writeFileSync(`${at(n)}/.git/info/exclude`, ".env\nnode_modules/\n"); mkdirSync(`${at(n)}/node_modules/x`, { recursive: true }); writeFileSync(`${at(n)}/node_modules/x/i.js`, "1\n"); }
    writeFileSync(`${at("envfile")}/.env`, "LOCAL=1\n"); // ignored, and no install makes it again
    git(top, "clone", "-q", at("src"), at("dep")); // src is its origin
    git(top, "clone", "-q", "--reference", at("lender"), at("hub.git"), at("borrower")); // borrower reads lender's objects
    writeFileSync(`${at("local")}/b.txt`, "b\n"); git(at("local"), "add", "b.txt"); git(at("local"), "commit", "-q", "-m", "local only");
    writeFileSync(`${at("stash")}/a.txt`, "stashed\n"); git(at("stash"), "stash", "-q");
    busyClone = Bun.spawn(["sleep", "300"], { cwd: at("busy") });
    git(at("hub.git"), "worktree", "add", "-q", "-b", "own", at("wt-own"), "main"); // a worktree of the hub itself, with a commit only its branch has
    gitEnv(at("wt-own"), {}, "commit", "-q", "--allow-empty", "-m", "only on the worktree's branch");
  });

  test("a clean clone whose commits a bare hub holds can go; local commits, a stash, an ignored .env, a clone or borrower of it, a process, or a hidden folder keep it", async () => {
    const r = (await candidates(db, here, { roots: [top], minAgeD: 0, fleetq: false }, (argv, t) => exec(["env", `HOME=${root}`, ...argv], t))) as any;
    const by = Object.fromEntries(r.candidates.map((c: any) => [c.path.split("/").pop(), c]));
    expect(by.envfile.why).toEqual(["1 ignored file no build makes again (.env)"]); // node_modules is made again; .env is not
    expect(by.inner.why).toEqual(["inside a hidden folder: an app keeps it"]);
    for (const n of ["ok", "moved", "dep", "borrower", "used", "seed"]) expect(by[n]).toMatchObject({ kind: "clone", action: "remove", stores: [at("hub.git")] });
    expect(by.ok.held_by).toBe("~/clones/hub.git (a bare hub's refs)");
    expect(by.ok.why[0]).toStartWith("a clone, removed whole: clean, kept in ");
    expect(by.ok.recreate).toBe(`git clone -b main ${at("hub.git")} ${at("ok")}`);
    expect(by.ok.size).toBeGreaterThan(0); // measured in the third pass
    expect(by.local.why).toEqual([expect.stringMatching(/^no pushed ref or store on this machine holds HEAD \(\d+ commits? on no network remote\)$/)]);
    expect(by.stash.why).toEqual(["a stash"]);
    expect(by.src.why).toEqual(["the origin of 1 repository"]);
    expect(by.lender.why).toEqual(["1 repository borrow its objects (alternates)"]);
    expect(by.busy.why[0]).toMatch(/^in use: pid \d+$/);
    expect(by["wt-own"].why).toEqual([expect.stringMatching(/^no pushed ref or store on this machine holds HEAD/)]); // its own repository is never its store
    expect(by.seed.recreate).toBe(`git clone -b main ${at("hub.git")} ${at("seed")}`); // no remote of its own: the hub that holds both its branches
  }, 60_000);

  test("a 2020 commit checked out today is used today: --min-age counts the last git use", async () => {
    const r = (await candidates(db, here, { roots: [top], minAgeD: 7, fleetq: false, sizes: false })) as any;
    const used = r.candidates.find((c: any) => c.path === at("used"));
    expect(used.last_commit_at).toBeLessThan(1_600_000_000);
    expect(used.why).toContain("last used 0 d ago (under --min-age 7 d)");
  }, 60_000);

  test("apply removes the planned clones whole, and skips one whose HEAD moved since the plan", async () => {
    const r = (await call(db, "storage.clean.request", { machine: here, all_removable: true, roots: [top], reason: "scratch clones", min_age: 0 }, agent)) as any;
    expect(r.request.plan.filter((c: any) => c.action === "remove").map((c: any) => c.path.split("/").pop()).sort()).toEqual(["borrower", "dep", "inner", "moved", "ok", "seed", "used"]); // outside this home, the hidden-folder rule can't tell
    const outside = (await apply(db, OWNER, r.request.id)) as any; // the temp folder isn't under this home
    const tried = outside.rows.filter((x: any) => x.batch != null); // a df that dropped meanwhile can stop it after batch 1
    expect(tried.length).toBeGreaterThan(0);
    for (const x of tried) expect(x.action).toBe("not removed: not under the home folder");
    expect(existsSync(at("ok"))).toBe(true);
    const r2 = (await call(db, "storage.clean.request", { machine: here, all_removable: true, roots: [top], reason: "scratch clones", min_age: 0 }, agent)) as any;
    gitEnv(at("moved"), {}, "commit", "-q", "--allow-empty", "-m", "after the plan");
    const out = (await apply(db, OWNER, r2.request.id, (argv, t) => exec(["env", `HOME=${root}`, ...argv], t))) as any;
    for (const n of ["ok", "dep", "borrower", "used", "seed"]) expect(existsSync(at(n))).toBe(false);
    expect(existsSync(at("moved"))).toBe(true);
    expect(existsSync(at("lender"))).toBe(true);
    const row = (n: string) => out.rows.find((x: any) => x.path === at(n));
    expect(row("ok")).toMatchObject({ action: "removed (clone; the recreate line clones it again)", recreate: `git clone -b main ${at("hub.git")} ${at("ok")}` });
    expect(row("moved").action).toStartWith("skipped: changed since the plan (no pushed ref or store on this machine holds HEAD");
    expect(row(".app/inner").action).toBe("skipped: changed since the plan (inside a hidden folder: an app keeps it)");
    expect(existsSync(at(".app/inner"))).toBe(true);
    expect(out.compact).toStartWith(`Cleaned ${here.toLowerCase()}: 5 clones removed`);
  }, 60_000);

  test("a clone of a bundle with no prerequisites is held by it when the bundle's heads contain every tip", async () => {
    git(at("hub.git"), "bundle", "create", "-q", `${top}/seed.bundle`, "--all");
    git(top, "clone", "-q", `${top}/seed.bundle`, at("from-bundle"));
    const head = git(at("from-bundle"), "rev-parse", "HEAD");
    const out = await exec(["/bin/sh", "-c", reachScript([], [], [{ path: at("from-bundle"), bundle: `${top}/seed.bundle`, tips: [head] }], 30)], 30_000);
    expect(parseReach(out!, null).bundles.get(at("from-bundle"))).toEqual({ where: `its bundle ${top}/seed.bundle`, path: `${top}/seed.bundle` });
    expect(lastingBundle(`${top}/seed.bundle`)).toBe(false); // a temp folder doesn't last: the audit never asks it
    expect(lastingBundle("/srv/packs/abc.bundle")).toBe(true);
  }, 30_000);
});

describe("caches and the page", () => {
  test("known caches are measured now, ticked into a request, and cleared by the owner's apply with the tool's own command, in the machine's home only", async () => {
    const home = `${root}/home`;
    const run = (argv: string[], t: number) => exec(["env", `HOME=${home}`, ...argv], t); // the machine's home, for this test
    mkdirSync(`${home}/.npm/_npx/pkg`, { recursive: true });
    writeFileSync(`${home}/.npm/_npx/pkg/big.bin`, Buffer.alloc(200_000));
    {
      const c = (await candidates(db, here, { roots: [`${root}/wt`], sizeCaches: true }, run)) as any;
      expect(c.caches_measured).toBe(true);
      const npx = c.caches.find((x: any) => x.path === ".npm/_npx");
      expect(npx).toMatchObject({ requestable: true, what: "npx downloads", cmd: "rm -rf ~/.npm/_npx" });
      expect(npx.bytes).toBeGreaterThan(100_000);
      expect(c.caches.find((x: any) => x.path === ".cache/uv")).toBeUndefined(); // not there, not listed
      expect((await refusal(call(db, "storage.clean.request", { machine: here, caches: ["Documents"], reason: "x" }, agent))).message).toBe("not a known cache: Documents");

      const r = (await request(db, agent, here, { candidates: [], caches: [".npm/_npx", ".cache/uv"], reason: "disk low" }, run)) as any;
      expect(r.request.caches.map((x: any) => x.path)).toEqual([".npm/_npx"]);
      expect(r.request.remove).toBe(0);
      expect(r.apply).toBe(`chaos storage clean --request ${r.request.id} --apply`);
      expect(needsList(db).find((x) => x.source === "clean")?.title).toMatch(/^Clean .+: 1 cache, up to /);
      expect(r.compact).toContain("cache   .npm/_npx");
      expect(r.compact).toContain('the board runs rm -rf "$HOME/.npm/_npx"');

      // Applied with the test's home as the machine's home (never the real one), and fleetq answering "no jobs".
      const noJobs = async () => ({ installed: true, ok: true, error: null, at: Date.now(), hosts: [], workspaces: [] });
      const out = (await apply(db, OWNER, r.request.id, run, undefined, { fleetq: noJobs })) as any;
      expect(out.caches).toEqual([expect.objectContaining({ kind: "caches:npx", action: "cleared", freed: expect.any(Number) })]);
      expect(out.caches[0].freed).toBeGreaterThan(100_000);
      expect(out.compact).toMatch(/\n  npx downloads: cleared, .+ freed \(rm -rf "\$HOME\/\.npm\/_npx"\)/);
      expect(out.compact).not.toContain("the board never does");
      expect(existsSync(`${home}/.npm/_npx`)).toBe(false);
      expect(lastCleans(db)[here.toLowerCase()]).toMatchObject({ id: r.request.id, state: "applied", removed: 0, caches: 1 });
    }
  }, 60_000);

  test("a disk sample keeps swap next to free space", () => {
    record(db, "swapper", { at: 1_000_000_000, platform: "darwin", volumes: [], containers: [], swap: { used: 8 * 1024 ** 3, total: 9 * 1024 ** 3 }, main: { label: "/", kind: "volume", total: 100, free: 40, free_pct: 40 } });
    expect(db.query<{ swap_used: number }, []>("SELECT swap_used FROM storage_samples WHERE host = 'swapper'").get()?.swap_used).toBe(8 * 1024 ** 3);
  });
});
