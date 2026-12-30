// Recovery cards, clean --all and Find cleanup in the background (docs/processes.md, "Recovery cards"):
// a card for every path before a cleanup deletes it (recipe only for what regenerates, a bundle of only the unpushed
// commits and a patch for a worktree, a gzip copy of small logs, the manifest otherwise), the backups folder's caps,
// restore into fresh folders, a ledger row per apply and restore, --all across machines, and the background audit.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { gunzipSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { closeDb, open, type Ctx } from "../store";
import { call, errorOut } from "../api";
import * as ledger from "../decisions";
import { backupDir, cardScript, cards, parseCards, prune, writeCards, type Target } from "../storage-recovery";
import { BOOT, findView, handle as findApi, startFind } from "../storage-clean";

setDefaultTimeout(60_000);
const root = realpathSync(mkdtempSync(`${tmpdir()}/chaos-recover-`));
const db = open(`${root}/t.db`);
afterAll(() => { closeDb(db); rmSync(root, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const agent: Ctx = { actor: "mcp:pane-z", role: "agent" };
const here = hostname().split(".")[0];
const build = `${root}/build`;
const git = (cwd: string, ...a: string[]) => {
  const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...a], { cwd, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${p.stderr}`);
  return p.stdout.toString().trim();
};
const old = (p: string) => { const t = Date.now() / 1000 - 30 * 86_400; for (const f of [p, ...readdirSync(p, { recursive: true }).map((x) => `${p}/${x}`)]) utimesSync(f, t, t); };
const refusal = async (p: Promise<unknown>) => { try { await p; } catch (e) { return errorOut(e).error as { code: string; message: string }; } throw new Error("not refused"); };
const b64 = (s: string | Buffer) => Buffer.from(s).toString("base64");
const backupOf = (id: number) => JSON.parse(gunzipSync(readFileSync(`${backupDir(db)}/${cards(db).find((c) => c.id === id)!.backup}`)).toString());

beforeAll(async () => {
  await call(db, "settings.set", { key: "storage.scratch_roots", value: JSON.stringify([build]) }, OWNER);
  await call(db, "settings.set", { key: "storage.fleetq", value: "false" }, OWNER);
  await call(db, "settings.set", { key: "storage.clean_min_batch_mb", value: "0" }, OWNER);
  // A fake second machine: reached through a probe the tests answer themselves.
  await call(db, "settings.set", { key: "compute.host_ssh", value: JSON.stringify({ box: "box.example" }) }, OWNER);
  await call(db, "settings.set", { key: "compute.host_probe", value: JSON.stringify(["fake-probe"]) }, OWNER);
});

describe("the card", () => {
  const ts: Target[] = [
    { kind: "worktree", path: "/srv/u/wt/feat", label: "~/wt/feat", by: "pane-a", why: "clean, pushed, unused, last commit 9 d ago", recipe: "git -C /srv/u/app worktree add /srv/u/wt/feat feat" },
    { kind: "fleetq-workspace", path: "/srv/u/.fleetq/jobs/j42", label: "fleetq job j42", by: "pane=pane-b", why: "idle 12 d, not pinned, not in use", recipe: "nothing to restore: a finished job's folder" },
    { kind: "ci-scratch", path: "/srv/u/build/target-x", label: "/srv/u/build/target-x", by: null, why: "idle 30 d", recipe: null },
    { kind: "fleetq-archive", path: "/srv/u/.fleetq/archives/lane-a.tar.zst", label: "fleetq archive lane/a@1", by: "pane=pane-c", why: "archived 40 d ago", recipe: null, bytes: 3e9 },
  ];
  /** What box says about each path: a worktree with one unpushed commit and a change, a job with a lockfile and a log, scratch with a log, and a gone archive. */
  const answer = [
    "#card 0", "files 120", "newest 1798000000", "bytes 2048", "git\tfeat\t0123456789abcdef0123\torigin/feat\t1\t1\t/srv/u/app/.git\tgit@example.com:u/app.git",
    `bundle\t${b64("BUNDLE")}`, `patch\t${b64("PATCH")}`, "#endcard",
    "#card 1", "files 9", "newest 1797000000", "bytes 400", "git\tHEAD\tfedcba9876543210fedc\t\t0\t0\t/srv/u/.fleetq/cache/app\thttps://example.com/u/app.git", "lock\tbun.lock\t" + "a".repeat(64), `copy\t${b64("LOGS")}`, "#endcard",
    "#card 2", "files 3", "newest 1796000000", "bytes 10", `copy\t${b64("SCRATCHLOG")}`, "#endcard",
    "#card 3", "gone", "#endcard", "#end",
  ].join("\n");

  test("the script asks for git, a bundle and a patch only of a worktree, and logs only of what regenerates; nothing names a remote write", () => {
    const s = cardScript(ts, 1024);
    expect(s.match(/bundle create/g)).toHaveLength(1);
    expect(s.match(/tar czf/g)).toHaveLength(2); // the job folder and the scratch folder
    expect(s).toContain("--not --remotes");
    expect(s).not.toMatch(/\brm -rf\b|git push|worktree remove/);
  });

  test("one read of box, one card per path: a worktree keeps its bundle and patch; what regenerates keeps the recipe (and its logs); a gone archive keeps the manifest", async () => {
    const seen: string[][] = [];
    const run = async (argv: string[]) => { seen.push(argv); return answer; };
    const w = await writeCards(db, "box", 901, ts, run);
    expect(seen).toHaveLength(1);
    expect(seen[0].slice(0, 2)).toEqual(["fake-probe", "box.example"]);
    expect(w.missing.size).toBe(0);
    const by = Object.fromEntries(cards(db, { request: 901 }).map((c) => [c.kind, c]));
    expect(by.worktree).toMatchObject({ recover: "bundle", host: "box", bytes: 2048 * 1024, files: 120, made_by: "pane-a · branch feat · HEAD 0123456789ab · 1 unpushed" });
    expect(by.worktree.git).toMatchObject({ branch: "feat", head: "0123456789abcdef0123", common_dir: "/srv/u/app/.git", unpushed: 1, dirty: 1 });
    expect(backupOf(by.worktree.id)).toMatchObject({ bundle: b64("BUNDLE"), patch: b64("PATCH"), copy: null });
    expect(by["fleetq-workspace"]).toMatchObject({ recover: "recipe", lock: { file: "bun.lock" } });
    expect(by["fleetq-workspace"].recipe).toBe(`nothing to restore: a finished job's folder; at commit fedcba987654 of https://example.com/u/app.git; bun install --frozen-lockfile (lockfile bun.lock sha256 ${"a".repeat(16)})`);
    expect(backupOf(by["fleetq-workspace"].id)).toMatchObject({ bundle: null, patch: null, copy: b64("LOGS") });
    expect(by["ci-scratch"].recover).toBe("copy");
    expect(by["fleetq-archive"]).toMatchObject({ recover: "manifest", bytes: 3e9, kept: ["not on disk when the card was read"] });
    for (const c of Object.values(by)) expect(existsSync(`${root}/cleanup-backups/${c.backup}`)).toBe(true);
  });

  test("a card for a machine nobody can reach: restore says so and changes nothing", async () => {
    const back = (await call(db, "storage.restore", { ref: "901", apply: true }, OWNER)) as any;
    const by = Object.fromEntries(back.results.map((x: any) => [x.path, x.action]));
    expect(by["/srv/u/wt/feat"]).toMatch(/^not restored: /);
    expect(by["/srv/u/.fleetq/jobs/j42"]).toMatch(/^not restored: /); // its logs come back by the copy; box never answers here
    expect(by["/srv/u/.fleetq/archives/lane-a.tar.zst"]).toBe("manifest only: nothing to restore");
  });

  test("a host that never answers gets no card, and every path is named as kept for it", async () => {
    const w = await writeCards(db, "box", 902, ts.slice(0, 2), async () => null);
    expect([...w.missing.values()]).toEqual(["box didn't answer the recovery card's read", "box didn't answer the recovery card's read"]);
    expect(cards(db, { request: 902 })).toEqual([]);
  });

  test("a copy past the request's budget stays out, and the card says so", async () => {
    await call(db, "settings.set", { key: "storage.backup_request_mb", value: "0" }, OWNER);
    await writeCards(db, "box", 903, [ts[2]], async () => ["#card 0", "files 3", "bytes 10", `copy\t${b64("SCRATCHLOG")}`, "#endcard", "#end"].join("\n"));
    const c = cards(db, { request: 903 })[0];
    expect(c.kept[0]).toMatch(/^gzip copy of its small logs too big to keep/);
    expect(backupOf(c.id).copy).toBeNull();
    await call(db, "settings.set", { key: "storage.backup_request_mb", value: "20" }, OWNER);
  });

  test("the folder keeps its caps: past the age every card goes; past the size the oldest files go first and their cards keep the manifest", async () => {
    const big = (i: number) => [`#card ${i}`, "files 1", "bytes 4", `copy\t${b64(randomBytes(700 * 1024))}`, "#endcard"].join("\n"); // gzip can't shrink it
    await call(db, "settings.set", { key: "storage.backup_cap_mb", value: "1" }, OWNER);
    for (const r of [904, 905]) await writeCards(db, "box", r, [ts[2]], async () => `${big(0)}\n#end`);
    expect(cards(db, { request: 904 })[0]).toMatchObject({ backup: null, dropped: expect.stringMatching(/^backup file dropped .*: over storage.backup_cap_mb$/) });
    expect(cards(db, { request: 905 })[0].backup).not.toBeNull();
    await call(db, "settings.set", { key: "storage.backup_cap_mb", value: "200" }, OWNER);
    db.run("UPDATE cleanup_cards SET at = at - 40 * 86400 WHERE request = 905");
    const f = `${root}/cleanup-backups/${cards(db, { request: 905 })[0].backup}`;
    expect(prune(db).removed).toBe(1);
    expect(cards(db, { request: 905 })).toEqual([]);
    expect(existsSync(f)).toBe(false);
  });

  test("the script runs for real on this machine: facts, the lockfile, and a tar.gz of only the small logs", async () => {
    const d = `${root}/job-real`;
    mkdirSync(`${d}/node_modules/x`, { recursive: true });
    writeFileSync(`${d}/out.log`, "line\n"); writeFileSync(`${d}/package-lock.json`, "{}"); writeFileSync(`${d}/node_modules/x/skip.log`, "no\n"); writeFileSync(`${d}/big.bin`, Buffer.alloc(2048));
    const out = await new Response(Bun.spawn(["/bin/sh", "-c", cardScript([{ kind: "ci-scratch", path: d, label: d, by: null, why: "x", recipe: null }], 1024 * 1024)], { stdout: "pipe" }).stdout).text();
    const f = parseCards(out).get(0)!;
    expect(f).toMatchObject({ gone: false, files: 4, lock: { file: "package-lock.json" } });
    const list = Bun.spawnSync(["tar", "tzf", "-"], { stdin: Buffer.from(f.copy!, "base64") }).stdout.toString().trim().split("\n");
    expect(list).toEqual(["out.log"]);
  });
});

describe("apply writes the cards first, and restore brings things back", () => {
  test("a scratch folder: its card is written before it goes, the apply's ledger row is the owner's, and restore unpacks its logs into a fresh folder", async () => {
    mkdirSync(`${build}/target-logs`, { recursive: true });
    writeFileSync(`${build}/target-logs/build.log`, "compiled 12 crates\n");
    old(`${build}/target-logs`);
    const r = (await call(db, "storage.clean.request", { machine: here, scratch_older_than: 7, reason: "disk" }, agent)) as any;
    const out = (await call(db, "storage.clean", { request: r.request.id, apply: true }, OWNER)) as any;
    expect(existsSync(`${build}/target-logs`)).toBe(false);
    expect(out.cards).toBe(1);
    expect(out.compact).toContain(`1 recovery card written first: chaos storage restore ${r.request.id}`);
    const c = cards(db, { request: r.request.id })[0];
    expect(c).toMatchObject({ kind: "ci-scratch", path: `${build}/target-logs`, outcome: "removed", recover: "copy", files: 1 });
    const row = ledger.all(db).filter((x) => x.kind === "cleanup").at(-1)!;
    expect(row).toMatchObject({ basis: "owner", actor: "cli:owner", title: `Cleaned ${here.toLowerCase()} (request ${r.request.id})` });
    const shown = (await call(db, "storage.restore", { ref: String(r.request.id) }, agent)) as any;
    expect(shown.compact).toContain(`card ${c.id} · ${here.toLowerCase()} · ci-scratch`);
    expect(shown.compact).toContain(`restore into fresh folders: chaos storage restore ${r.request.id} --apply`);
    const back = (await call(db, "storage.restore", { ref: String(r.request.id), apply: true }, OWNER)) as any;
    expect(back.compact).toBe(`Restore of ${r.request.id}: 1 of 1 brought back\n  card ${c.id} ${build}/target-logs: restored into ${build}/target-logs`);
    expect(readFileSync(`${build}/target-logs/build.log`, "utf8")).toBe("compiled 12 crates\n");
    expect(ledger.all(db).filter((x) => x.kind === "cleanup").at(-1)).toMatchObject({ title: `Restored from cleanup request ${r.request.id}`, basis: "owner" });
    // Again: the path is taken now, so it comes back beside it, never over it.
    const again = (await call(db, "storage.restore", { ref: `${build}/target-logs`, apply: true }, OWNER)) as any;
    expect(again.results[0].action).toBe(`restored into ${build}/target-logs.restored-${c.id}`);
    rmSync(`${build}/target-logs`, { recursive: true, force: true }); rmSync(`${build}/target-logs.restored-${c.id}`, { recursive: true, force: true });
  });

  test("a git worktree: the bundle of only its unpushed commits and the patch of its change bring it back, on a branch of its own", async () => {
    git(root, "init", "-q", "--bare", "origin.git");
    git(root, "init", "-q", "repo");
    writeFileSync(`${root}/repo/a.txt`, "a\n");
    git(`${root}/repo`, "add", "a.txt"); git(`${root}/repo`, "commit", "-q", "-m", "first");
    git(`${root}/repo`, "remote", "add", "origin", `${root}/origin.git`); git(`${root}/repo`, "push", "-q", "origin", "main");
    const w = `${root}/wt/feat`;
    git(`${root}/repo`, "worktree", "add", "-q", "-b", "feat", w);
    writeFileSync(`${w}/b.txt`, "local only\n"); git(w, "add", "b.txt"); git(w, "commit", "-q", "-m", "unpushed");
    const head = git(w, "rev-parse", "HEAD");
    writeFileSync(`${w}/a.txt`, "changed\n");
    const got = await writeCards(db, here, 950, [{ kind: "worktree", path: w, label: "~/wt/feat", by: "pane-a", why: "test", recipe: null }]);
    const c = cards(db, { request: 950 })[0];
    expect(got.cards.get(w)).toBe(c.id);
    expect(c).toMatchObject({ recover: "bundle", git: { branch: "feat", head, unpushed: 1, dirty: 1 } });
    expect(c.kept).toEqual([expect.stringMatching(/^bundle of 1 unpushed commit \(/), expect.stringMatching(/^patch of 1 uncommitted change \(/)]);
    // Lost for real: the worktree and its branch.
    git(`${root}/repo`, "worktree", "remove", "--force", w); git(`${root}/repo`, "branch", "-D", "feat");
    const back = (await call(db, "storage.restore", { ref: "950", apply: true }, OWNER)) as any;
    expect(back.results[0].action).toBe(`restored into ${w}`);
    expect(git(w, "rev-parse", "HEAD")).toBe(head);
    expect(git(w, "rev-parse", "--abbrev-ref", "HEAD")).toBe(`feat-restored-${c.id}`);
    expect(readFileSync(`${w}/b.txt`, "utf8")).toBe("local only\n");
    expect(readFileSync(`${w}/a.txt`, "utf8")).toBe("changed\n");
  });

  test("Resources → Cleanup history and storage recovery read the cards; restore of something never cleaned is refused", async () => {
    const h = (await (await call(db, "storage.recovery", { limit: 5 }, agent)) as any);
    expect(h.compact).toContain("backups: ");
    expect((await refusal(call(db, "storage.restore", { ref: "/never/cleaned" }, agent))).message).toBe("no recovery card for /never/cleaned");
    const { handle } = await import("../storage-recovery");
    const res = (await (await handle(db, new URL("http://x/api/storage/recovery")))!.json()) as any;
    expect(res.requests[0]).toMatchObject({ restore: expect.stringMatching(/^chaos storage restore /), cards: expect.any(Array) });
    expect(res.cap).toBe(200 * 1024 ** 2);
  });
});

describe("clean --all", () => {
  const copyTo = (id: number, host: string, expiresIn = 86_400) => Number(db.run("INSERT INTO resource_requests (kind, verb, host, by, reason, plan, at, expires_at) SELECT kind, verb, ?, by, reason, plan, at, unixepoch() + ? FROM resource_requests WHERE id = ?", [host, expiresIn, id]).lastInsertRowid);
  test("without --apply: every open request on every machine, the total, and the one line; expired ones are left out", async () => {
    mkdirSync(`${build}/target-all`, { recursive: true }); old(`${build}/target-all`);
    const r = (await call(db, "storage.clean.request", { machine: here, scratch_older_than: 7, reason: "all" }, agent)) as any;
    const other = copyTo(r.request.id, "nowhere-host"), gone = copyTo(r.request.id, "elsewhere", -60);
    const out = (await call(db, "storage.clean", { all: true }, agent)) as any;
    expect(out.ids).toEqual([r.request.id, other]);
    expect(out.ids).not.toContain(gone);
    expect(out.compact).toMatch(/^2 open clean requests, up to .+ \(du upper bounds; df measures each batch\):/);
    expect(out.compact).toContain("apply them all: chaos storage clean --all --apply (the owner, at a terminal; a recovery card is written for each path first)");
    expect((await refusal(call(db, "storage.clean", { all: true, request: ["4"] }, agent))).message).toBe("--all takes no request numbers");
  });

  test("an agent with no grant applies none; the owner applies each, one that can't run is said and the rest go", async () => {
    const pending = (await call(db, "storage.clean", { all: true }, agent)) as any;
    const no = (await call(db, "storage.clean", { all: true, apply: true }, agent)) as any;
    expect(no.results.every((x: any) => !x.ok)).toBe(true);
    expect(existsSync(`${build}/target-all`)).toBe(true);
    const yes = (await call(db, "storage.clean", { all: true, apply: true }, OWNER)) as any;
    expect(yes.results.map((x: any) => [x.id, x.ok])).toEqual(pending.ids.map((id: number, i: number) => [id, i === 0]));
    expect(existsSync(`${build}/target-all`)).toBe(false);
    expect(((await call(db, "storage.clean", { all: true }, agent)) as any).ids).toEqual([pending.ids[1]]); // the one that couldn't run stays open
  });
});

describe("Find cleanup in the background", () => {
  test("starting returns at once with the server's boot; the run finishes on its own and its result is read over GET", async () => {
    mkdirSync(`${root}/roots/empty`, { recursive: true });
    await call(db, "settings.set", { key: "storage.candidate_roots", value: JSON.stringify([`${root}/roots`]) }, OWNER);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = async (argv: string[], ms: number) => { await gate; return (await import("../compute")).exec(argv, ms); };
    const t = Date.now();
    const v = startFind(db, [here], slow, { caches: false });
    expect(Date.now() - t).toBeLessThan(500);
    expect(v.boot).toBe(BOOT);
    expect(v.runs.find((x) => x.host === here)).toMatchObject({ state: "running", result: null });
    expect(startFind(db, [here], slow, { caches: false }).runs.filter((x) => x.host === here)).toHaveLength(1); // a second click keeps the run
    release();
    for (let i = 0; i < 100 && findView().runs.find((x) => x.host === here)!.state === "running"; i++) await Bun.sleep(100);
    const res = (await (await findApi(db, new URL("http://x/api/storage/find")))!.json()) as any;
    expect(res.boot).toBe(BOOT);
    expect(res.runs.find((x: any) => x.host === here)).toMatchObject({ state: "done", error: null, result: { host: here, candidates: [] } });
  });

  test("a machine nobody can reach fails with why, and the others still finish", async () => {
    startFind(db, ["nowhere-host"]);
    for (let i = 0; i < 50 && findView().runs.find((x) => x.host === "nowhere-host")!.state === "running"; i++) await Bun.sleep(50);
    expect(findView().runs.find((x) => x.host === "nowhere-host")).toMatchObject({ state: "failed", error: "no way to reach nowhere-host" });
  });
});
