// Cleanup grants (docs/processes.md, "Cleanup grants"): the owner's one line lets an agent apply a clean
// request on one machine when every row it removes is a granted kind and old enough. CI scratch folders run
// against real folders here; fleetq's archives against a fake fleetq.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call, errorOut } from "../api";
import { classify as permClass } from "../perm-classes";
import { apply, request } from "../storage-clean";
import { exec } from "../compute";
import { parseScratch } from "../storage-scratch";
import * as ledger from "../decisions";

setDefaultTimeout(60_000);
const root = realpathSync(mkdtempSync(`${tmpdir()}/chaos-cgrant-`));
const db = open(`${root}/t.db`);
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const agent: Ctx = { actor: "mcp:pane-z", role: "agent" };
const here = hostname().split(".")[0];
const build = `${root}/build`;
let busy: ReturnType<typeof Bun.spawn> | null = null;
afterAll(() => { busy?.kill(); closeDb(db); rmSync(root, { recursive: true, force: true }); });
const refusal = async (p: Promise<unknown>) => { try { await p; } catch (e) { return errorOut(e).error as { code: string; message: string; fix: string }; } throw new Error("not refused"); };
const git = (cwd: string, ...a: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...a], { cwd, stdout: "pipe", stderr: "pipe" });
const old = (p: string) => { const t = Date.now() / 1000 - 30 * 86_400; for (const f of [p, ...readdirSync(p, { recursive: true }).map((x) => `${p}/${x}`)]) utimesSync(f, t, t); };
const day = (d: number) => { const x = new Date(Date.now() + d * 86_400_000), p = (n: number) => String(n).padStart(2, "0"); return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`; };

const ARCHIVES = JSON.stringify({ archives: [
  { name: "lane/a@20261101T000000Z", workspace: "lane/a", host: here, archive: "lane/a-20261101T000000Z.tar.zst", bytes: 3e9, created_ms: Date.now() - 40 * 86_400_000, current: false, pinned: false, owner: "pane=x" },
  { name: "lane/b@20261227T000000Z", workspace: "lane/b", host: here, archive: "lane/b-20261227T000000Z.tar.zst", bytes: 1e9, created_ms: Date.now() - 86_400_000, current: true, pinned: false, owner: "pane=y" },
] });
const purged: string[][] = [];
const fakeFleetq = async (argv: string[]) => {
  if (argv[1] === "archives") return ARCHIVES;
  if (argv[1] === "clean" && argv.includes("--purge")) { purged.push(argv); return JSON.stringify({ cleaned: argv.slice(6).map((n) => ({ name: n, freed_bytes: 3e9 })), refused: [], not_found: [], freed_bytes: 3e9 }); }
  return null;
};

beforeAll(async () => {
  mkdirSync(`${build}/target-old/deps`, { recursive: true });
  writeFileSync(`${build}/target-old/deps/x.o`, "x".repeat(4096));
  mkdirSync(`${build}/target-new`, { recursive: true });
  writeFileSync(`${build}/target-new/y.o`, "y");
  mkdirSync(`${build}/wt-work`);
  git(`${build}/wt-work`, "init", "-q");
  writeFileSync(`${build}/wt-work/draft.txt`, "not committed");
  mkdirSync(`${build}/fleetq-busy`);
  writeFileSync(`${build}/notes.log`, "a file, never removed");
  mkdirSync(`${build}/other-dir`);
  for (const d of ["target-old", "wt-work", "fleetq-busy", "other-dir"]) old(`${build}/${d}`);
  busy = Bun.spawn(["sleep", "300"], { cwd: `${build}/fleetq-busy` });
  await Bun.sleep(200);
  await call(db, "settings.set", { key: "storage.scratch_roots", value: JSON.stringify([build]) }, OWNER);
  await call(db, "settings.set", { key: "storage.fleetq", value: "false" }, OWNER);
  await call(db, "settings.set", { key: "storage.clean_min_batch_mb", value: "0" }, OWNER);
});

describe("CI scratch", () => {
  test("only old, unopened scratch-named folders go; a repository with work in it, an open one, a new one, a file or another name stays", async () => {
    const r = (await call(db, "storage.candidates", { machine: here, roots: [root], min_age: 7, scratch: true }, agent)) as any;
    const by = Object.fromEntries(r.scratch.map((x: any) => [x.name, x]));
    expect(Object.keys(by).sort()).toEqual(["fleetq-busy", "target-new", "target-old", "wt-work"]);
    expect(by["target-old"]).toMatchObject({ action: "remove", git: null });
    expect(by["target-new"].why[0]).toMatch(/under 7 d/);
    expect(by["wt-work"].why).toContain("1 untracked files");
    expect(by["fleetq-busy"].why.join()).toMatch(/open by pid \d+/);
  });

  test("the parser never removes what isn't directly under a root with a scratch name", () => {
    const rows = parseScratch(["#home /h", "#now 2000000000", "#lsof", "#dirs", "dir\t/h/build/target-x\t8\t1000000000\t-\t-\t-", "dir\t/h/build/src\t8\t1000000000\t-\t-\t-", "dir\t/elsewhere/target-y\t8\t1000000000\t-\t-\t-", "#open"].join("\n"), ["~/build"], 7);
    expect(rows.map((x) => [x.path, x.action])).toEqual([["/h/build/target-x", "remove"], ["/h/build/src", "keep"], ["/elsewhere/target-y", "keep"]]);
  });
});

describe("the grant", () => {
  test("only the owner at a terminal grants; at most 14 days; known kinds only; it's a ledger grant row too", async () => {
    expect((await refusal(call(db, "resources.storage.grant", { machine: here, kinds: ["ci-scratch"], older_than: 7, until: day(3) }, agent))).message).toBe("only the owner, at a terminal, grants cleanups");
    expect((await refusal(call(db, "resources.storage.grant", { machine: here, kinds: ["worktrees"], older_than: 7, until: day(3) }, OWNER))).message).toMatch(/not a cleanup kind: worktrees/);
    const far = (await call(db, "resources.storage.grant", { machine: here, kinds: ["ci-scratch"], older_than: 7, until: day(200) }, OWNER)) as any;
    expect(far.grant.until).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + 90 * 86_400 + 60); // clamped to grants.max_duration, never refused
    await call(db, "storage.clean.revoke", { grant: far.grant.id }, OWNER);
    const g = (await call(db, "resources.storage.grant", { machine: here, kinds: ["ci-scratch", "fleetq-archives"], older_than: 7, until: day(3) }, OWNER)) as any;
    expect(g.grant).toMatchObject({ kinds: ["ci-scratch", "fleetq-archives"], older_than_d: 7 });
    expect(ledger.grantNamed(db, g.grant.name)).toMatchObject({ kind: "grant", scope: expect.stringContaining("ci-scratch, fleetq-archives") });
    const list = (await call(db, "storage.clean.grants", {}, agent)) as any;
    expect(list.grants[0]).toMatchObject({ id: g.grant.id, live: true, revoke: `chaos storage clean revoke ${g.grant.id}` });
    expect(permClass("resources storage grant x --kinds ci-scratch")?.id).toBe("secret");
    expect(permClass("storage clean grants")?.id).toBe("P2");
  });

  test("an agent applies a covered request: the old scratch folder goes, the rest stay; a ledger row and an FYI", async () => {
    const r = (await call(db, "storage.clean.request", { machine: here, scratch_older_than: 7, reason: "free space for CI" }, agent)) as any;
    expect(r.grant).toMatchObject({ covers: true, missing: [] });
    expect(r.compact).toContain("Covered by cleanup grant");
    const out = (await call(db, "storage.clean", { request: r.request.id, apply: true }, agent)) as any;
    expect(out.scratch_rows).toEqual([{ path: `${build}/target-old`, action: "removed", bytes: expect.any(Number) }]);
    expect(existsSync(`${build}/target-old`)).toBe(false);
    for (const p of ["target-new", "wt-work", "fleetq-busy", "notes.log", "other-dir"]) expect(existsSync(`${build}/${p}`)).toBe(true);
    expect(out.grant).toMatchObject({ name: expect.stringMatching(/^storage-clean-/) });
    const row = ledger.all(db).find((x) => x.kind === "cleanup")!;
    expect(row).toMatchObject({ basis: "grant", basis_ref: out.grant.name, actor: "mcp:pane-z" });
    const fyi = db.query<{ title: string; needs_you: number; meta: string }, [string]>("SELECT title, needs_you, meta FROM items WHERE key = ?").get(`auto:storage-fyi:${r.request.id}`)!;
    expect(fyi.needs_you).toBe(1);
    expect(fyi.title).toContain("under cleanup grant");
    expect(fyi.meta).toContain(`${build}/target-old`);
  });

  test("fleetq archives: purged under the grant, the young one kept, archived vs deleted said apart", async () => {
    const r = await request(db, agent, here, { candidates: [], reason: "reclaim archives", archivesOlderThanD: 7, fleetqRun: fakeFleetq });
    expect(r.request.archives.map((x) => [x.name, x.action])).toEqual([["lane/a@20261101T000000Z", "purge"], ["lane/b@20261227T000000Z", "keep"]]);
    const out = await apply(db, agent, r.request.id, exec, undefined, { fleetqRun: fakeFleetq });
    expect(purged.at(-1)).toEqual(["fleetq", "clean", "--purge", "--json", "--host", here.toLowerCase(), "lane/a@20261101T000000Z"]);
    expect(out.archive_rows).toEqual([{ name: "lane/a@20261101T000000Z", archive: "lane/a-20261101T000000Z.tar.zst", action: "purged (deleted; no restore)", bytes: 3e9 }]);
    expect(out.batches.at(-1)).toMatch(/^fleetq archives: 1\/1 purged, 2.8 GB deleted; df .+ \(other writers on this disk move df too\)$/);
  });

  test("a request with anything outside the grant is refused whole, with the owner's line", async () => {
    mkdirSync(`${build}/target-young`);
    const r = (await call(db, "storage.clean.request", { machine: here, scratch_older_than: 0, scratch: [`${build}/target-young`], reason: "too young" }, agent)) as any;
    expect(r.grant.covers).toBe(false);
    const e = await refusal(call(db, "storage.clean", { request: r.request.id, apply: true }, agent));
    expect(e.message).toMatch(/doesn't cover all of request \d+: .*target-young \(idle 0 d, under the grant's 7 d\)/);
    expect(e.fix).toContain(`chaos storage clean --request ${r.request.id} --apply`);
    expect(existsSync(`${build}/target-young`)).toBe(true);
  });

  test("an edited grant row, expiry and revoke each stop the next apply", async () => {
    mkdirSync(`${build}/target-old2`); old(`${build}/target-old2`);
    const r = (await call(db, "storage.clean.request", { machine: here, scratch_older_than: 7, reason: "again" }, agent)) as any;
    const g = (await call(db, "storage.clean.grants", {}, agent)) as any;
    const id = g.grants[0].id;
    db.run("UPDATE storage_clean_grants SET older_than_d = 1 WHERE id = ?", [id]);
    expect((await refusal(apply(db, agent, r.request.id))).message).toMatch(/doesn't match its digest/);
    db.run("UPDATE storage_clean_grants SET older_than_d = 7 WHERE id = ?", [id]);
    const until = db.query<{ until: number }, [number]>("SELECT until FROM storage_clean_grants WHERE id = ?").get(id)!.until;
    expect((await refusal(apply(db, agent, r.request.id, exec, until + 1))).message).toMatch(/expired/);
    await call(db, "storage.clean.revoke", { grant: id }, agent);
    expect((await refusal(apply(db, agent, r.request.id))).message).toMatch(/no cleanup grant/);
    expect(existsSync(`${build}/target-old2`)).toBe(true);
  });

  test("a git worktree in a request is never covered", async () => {
    await call(db, "resources.storage.grant", { machine: here, kinds: ["ci-scratch", "fleetq-archives", "fleetq-workspaces"], older_than: 1, until: day(2) }, OWNER);
    const { uncovered } = await import("../storage-grants");
    const g = (await call(db, "storage.clean.grants", {}, agent)) as any;
    expect(uncovered(g.grants[0], [{ kind: "worktree", what: "~/wt/x", age_d: 90 }])).toEqual([{ what: "~/wt/x", why: "a git worktree or clone: a grant never covers one" }]);
  });
});
