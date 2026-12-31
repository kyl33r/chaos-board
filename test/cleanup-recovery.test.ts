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
import { SCRIPT_MAX, argvOn, backupDir, cardScript, cards, parseCards, prune, writeCards, type Target } from "../storage-recovery";
import { AUTO, applyListed, autocleanLine, autocleanView, cleanupPage, dueWhy, findView, handle as findApi, keep, lastScanNote, pass, scanMachine, startFind } from "../storage-autoclean";
import { APPLY_WORD } from "../storage-clean";
import { OWNER_WORD } from "../storage-clean";
import { cachesCommand, clear as clearCaches } from "../storage-caches";
import { liveCacheKinds } from "../storage-grants";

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
  await call(db, "settings.set", { key: "storage.autoscan_caches", value: "false" }, OWNER); // the caches' du walks the real home folder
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
  test("starting returns at once; the run finishes on its own and its result is read over GET", async () => {
    mkdirSync(`${root}/roots/empty`, { recursive: true });
    await call(db, "settings.set", { key: "storage.candidate_roots", value: JSON.stringify([`${root}/roots`]) }, OWNER);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = async (argv: string[], ms: number) => { await gate; return (await import("../compute")).exec(argv, ms); };
    const t = Date.now();
    const v = startFind(db, [here], slow);
    expect(Date.now() - t).toBeLessThan(500);
    expect(v.runs.find((x) => x.host === here)).toMatchObject({ state: "running", note: null });
    expect(startFind(db, [here], slow).runs.filter((x) => x.host === here)).toHaveLength(1); // a second click keeps the run
    release();
    for (let i = 0; i < 100 && findView().runs.find((x) => x.host === here)!.state === "running"; i++) await Bun.sleep(100);
    const res = (await (await findApi(db, new URL("http://x/api/storage/find")))!.json()) as any;
    expect(res.runs.find((x: any) => x.host === here)).toMatchObject({ state: "done", error: null, note: { ok: true, trigger: "scan now", host: here } });
  });

  test("a machine nobody can reach fails with why, and the others still finish", async () => {
    startFind(db, ["nowhere-host"]);
    for (let i = 0; i < 50 && findView().runs.find((x) => x.host === "nowhere-host")!.state === "running"; i++) await Bun.sleep(50);
    expect(findView().runs.find((x) => x.host === "nowhere-host")).toMatchObject({ state: "failed", error: "no way to reach nowhere-host" });
  });
});

describe("auto-clean", () => {
  const D = 86_400_000, now = Date.now();
  const ws = (name: string, kind: string, ageD: number, o: Record<string, unknown> = {}) => ({ host: "box", name, kind, owner: "pane=pane-q", path: `/srv/u/fq/${name}`, size_bytes: 2 * 1024 ** 3, last_used_ms: now - ageD * D, pinned: false, in_use: false, state: "live", ...o });
  const READ = { installed: true, ok: true, error: null, at: now, hosts: [{ host: "box", ok: true }], workspaces: [
    ws("jobs/j-old", "job", 3), ws("jobs/j-young", "job", 1), ws("jobs/j-running", "job", 9, { in_use: true, in_use_by: "job 77" }), ws("cache/c-unpushed", "cache", 10), ws("lane/l-idle", "lane", 20)] };
  /** box answers the audit with no repositories, refuses the scratch and disk reads, and answers card reads; the cache folder holds unpushed commits. */
  const events: string[] = [];
  const run = async (argv: string[]) => {
    const script = argv.at(-1) ?? "";
    if (argv[0] !== "fake-probe") return null;
    if (script.includes("#card")) {
      const blocks = [...script.matchAll(/p=([^;]+); echo "#card (\d+)"/g)].map(([, raw, i]) => {
        const path = raw.replace(/'/g, "");
        events.push(`card ${path}`);
        return [`#card ${i}`, "files 4", "bytes 2048", ...(path.includes("c-unpushed") ? ["git\tmain\tabc123\torigin/main\t2\t0\t/srv/u/fq/cache/c-unpushed\t"] : []), "#endcard"].join("\n");
      });
      return `${blocks.join("\n")}\n#end`;
    }
    if (script.includes("#repos")) return "#home /srv/u\n#cwd\n#repos\n#end\n";
    return null;
  };
  const fleetqRun = async (argv: string[]) => {
    if (argv[1] === "archives") return JSON.stringify({ archives: [{ name: "lane/a@1", workspace: "lane/a", host: "box", archive: "/srv/u/fq/archives/lane-a-1.tar.zst", bytes: 3e9, created_ms: now - 30 * D, current: false, pinned: false, owner: "pane=pane-q" }] });
    if (argv[1] === "clean") { const names = argv.slice(argv.indexOf("box") + 1); events.push(`delete ${names.join(",")}`); return JSON.stringify(argv.includes("--purge") ? { cleaned: names.map((name) => ({ name, freed_bytes: 3e9 })) } : { cleaned: names.map((name) => ({ name, freed_bytes: 2 * 1024 ** 3 })), refused: [], not_found: [], freed_bytes: 0 }); }
    return null;
  };

  test("due: the first scan, then every storage.autoscan_h; a low disk or NEEDS-DISK sooner, never inside the gap; 0 is off", async () => {
    const t = Math.floor(Date.now() / 1000);
    expect(dueWhy(db, "box", t, { needsDisk: () => false })).toBe("first scan");
    db.run("INSERT INTO cache (key, at, value) VALUES ('storage:autoscan:box', unixepoch(), ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [JSON.stringify({ host: "box", at: t - 3600, ok: true, rows: [] })]);
    expect(dueWhy(db, "box", t, { needsDisk: () => false })).toBeNull();
    expect(dueWhy(db, "box", t, { needsDisk: () => true })).toBe("fleetq NEEDS-DISK");
    expect(dueWhy(db, "box", t - 3600 + 600, { needsDisk: () => true })).toBeNull(); // 10 minutes after the last: inside the 30-minute gap
    expect(dueWhy(db, "box", t + 6 * 3600, { needsDisk: () => false })).toBe("every 6 h");
    await call(db, "settings.set", { key: "storage.autoscan_h", value: "0" }, OWNER);
    expect(dueWhy(db, "box", t + 99 * 3600, { needsDisk: () => true })).toBeNull();
    expect(autocleanView(db).why_off).toBe("storage.autoscan_h is 0");
    await call(db, "settings.set", { key: "storage.autoscan_h", value: "6" }, OWNER);
  });

  test("with auto-clean on, the scan cleans the safe classes at once, a card before every delete; never a running job, never unpushed work, never a lane", async () => {
    await call(db, "settings.set", { key: "storage.fleetq", value: "true" }, OWNER);
    await call(db, "settings.set", { key: "storage.autoclean", value: "true" }, OWNER);
    events.length = 0;
    const n = await scanMachine(db, "box", "test", run, { fleetq: async () => READ as any, fleetqRun });
    await call(db, "settings.set", { key: "storage.fleetq", value: "false" }, OWNER);
    expect(n.ok).toBe(true);
    // What went: the old finished job's folder and the old archive. Each path's card came before its delete.
    const deletes = events.filter((e) => e.startsWith("delete "));
    expect(deletes).toEqual(["delete jobs/j-old", "delete lane/a@1"]);
    for (const [path, name] of [["/srv/u/fq/jobs/j-old", "jobs/j-old"], ["/srv/u/fq/archives/lane-a-1.tar.zst", "lane/a@1"]])
      expect(events.indexOf(`card ${path}`)).toBeLessThan(events.findIndex((e) => e.startsWith("delete ") && e.includes(name)));
    // Never: the running job's folder (not even read for a card), the cache holding unpushed commits, the lane.
    expect(events.some((e) => e.includes("j-running"))).toBe(false);
    expect(events.filter((e) => e.startsWith("delete ")).join()).not.toMatch(/c-unpushed|l-idle|j-young/);
    expect(n.cleaned!.line).toMatch(/^cleaned .+ on box: 1 fleetq workspace cleaned, 1 archive purged$/);
    const row = ledger.all(db).filter((x) => x.kind === "cleanup").at(-1)!;
    expect(row).toMatchObject({ basis: "owner", actor: AUTO.actor, title: n.cleaned!.line });
    expect(`owner:"${row.basis_ref}"`).toBe(OWNER_WORD);
    expect(db.query<{ title: string; needs_you: number }, [string]>("SELECT title, needs_you FROM items WHERE key = ?").get(`auto:storage-clean:${n.cleaned!.request}`)).toEqual({ title: n.cleaned!.line, needs_you: 0 });
    // The cleanup page: by danger tier, then what went, each with Restore.
    const page = cleanupPage(db, "box");
    expect(page.dangerous.map((x) => x.label)).toEqual(["fleetq cache cache/c-unpushed", "fleetq lane lane/l-idle"]);
    expect(page.dangerous[0]).toMatchObject({ kind: "fq-work", how: "terminal", cls: "fleetq cache with unique work", why: "holds 2 unpushed commits" }); // its card read refused it: dangerous now
    expect(page.dangerous[1].why).toContain("your call");
    expect([...page.trivial, ...page.careful]).toEqual([]); // what was due went; the young job folder isn't listed until it is due
    expect(page.recent.map((x) => [x.label, x.outcome])).toContainEqual(["fleetq job jobs/j-old", "deleted"]);
    expect(page.recent.find((x) => x.label === "fleetq job jobs/j-old")!.restore).toBe("chaos storage restore /srv/u/fq/jobs/j-old --apply");
    expect(cards(db, { path: "/srv/u/fq/cache/c-unpushed" })).toEqual([]);
    expect(autocleanLine(autocleanView(db).machines.find((m) => m.host === "box")!)).toBe("auto-clean on for box (fleetq job folders after 2 d; repo caches, archives, CI scratch after 7 d; caches: none granted)");
    await call(db, "settings.set", { key: "storage.autoclean", value: "false" }, OWNER);
    // Keep moves a Needs-you row out of the way.
    keep(db, OWNER, "box", "/srv/u/fq/lane/l-idle");
    expect(cleanupPage(db, "box")).toMatchObject({ dangerous: [{ label: "fleetq cache cache/c-unpushed" }], kept: [{ label: "fleetq lane lane/l-idle" }] });
  });

  test("board-run caches: a grant names the classes; nothing runs while a fleetq job runs; a card first, then the tool's own command, and what each class freed", async () => {
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    await call(db, "resources.storage.grant", { machine: "box", kinds: ["caches:npm", "caches:docker"], until: day(2) }, OWNER);
    await call(db, "resources.storage.grant", { machine: "all", kinds: ["caches:uv"], until: day(2) }, OWNER);
    expect([...liveCacheKinds(db, "box")].sort()).toEqual(["caches:docker", "caches:npm", "caches:uv"]);
    expect([...liveCacheKinds(db, "elsewhere")]).toEqual(["caches:uv"]);
    const G = 1024 ** 3, K = 1024;
    const run3 = async (argv: string[]) => {
      const sc = argv.at(-1) ?? "";
      if (argv[0] !== "fake-probe") return null;
      if (sc.includes("#card")) return run(argv);
      if (sc.includes('echo "ok caches:')) { events.push(`command ${sc}`); return "ok caches:npm\n#end"; }
      if (sc.includes('echo "#caches"')) return `#caches\n${(G / K) | 0}\t.npm\n${(2 * G / K) | 0}\t.bun/install/cache\n#end`;
      if (sc.includes("ps -Ao")) return "1 /sbin/launchd\n#end\n"; // nothing of npm's running
      return null;
    };
    events.length = 0;
    const busy = async () => ({ ...READ, workspaces: [ws("jobs/j-running", "job", 0, { in_use: true, in_use_by: "job 77" })] }) as any;
    const waiting = await clearCaches(db, "box", [{ path: ".npm", bytes: 3 * G }], run3, { fleetq: busy });
    expect(waiting.rows.map((x) => x.action)).toEqual(["waiting: a fleetq job runs on box (job 77); the next run clears it"]);
    expect(events).toEqual([]);
    const idle = async () => ({ ...READ, workspaces: [] }) as any;
    const res = await clearCaches(db, "box", [{ path: ".npm", bytes: 3 * G }, { path: ".vscode/extensions", bytes: G }], run3, { fleetq: idle });
    expect(res.rows).toEqual([expect.objectContaining({ kind: "caches:npm", action: "cleared", before: 3 * G, after: G, freed: 2 * G })]);
    expect(res.line).toBe("cleared 2.0 GB of caches on box: npm cache 2.0 GB");
    const cmd = events.findIndex((e) => e.startsWith("command "));
    expect(events[cmd]).toContain("npm cache clean --force");
    expect(events[cmd]).not.toMatch(/vscode|rm -rf "\$HOME"\s*$/);
    expect(events.findIndex((e) => e.startsWith("card ") && e.includes(".npm"))).toBeLessThan(cmd);
    expect(cards(db, { path: "~/.npm" })[0]).toMatchObject({ kind: "package-cache", recover: "recipe", outcome: "cleared, 2.0 GB freed" });
    // The "all" grant would reach this machine's real caches in later scans: revoke it.
    for (const g of ((await call(db, "storage.clean.grants", {}, agent)) as any).grants.filter((x: any) => x.host === "all" && !x.revoked_at)) await call(db, "storage.clean.revoke", { grant: g.id }, OWNER);
    expect([...liveCacheKinds(db, "elsewhere")]).toEqual([]);
  });

  test("storage caches: an agent clears only what a grant names, or what the owner's own words ask for (quoted in the ledger)", async () => {
    const idle = async () => ({ ...READ, workspaces: [] }) as any;
    const run4 = async (argv: string[]) => {
      const sc = argv.at(-1) ?? "";
      if (argv[0] !== "fake-probe") return null;
      if (sc.includes("#card")) return run(argv);
      if (sc.includes('echo "ok caches:')) return [...sc.matchAll(/echo "ok (caches:\w+)"/g)].map((m) => `ok ${m[1]}`).join("\n") + "\n#end";
      if (sc.includes('echo "#caches"')) return `#caches\n${1024 * 1024}\t.bun/install/cache\n#end`;
      if (sc.includes("ps -Ao")) return "1 /sbin/launchd\n#end\n";
      return null;
    };
    const look = await cachesCommand(db, agent, "box", { kinds: ["caches:bun"] }, run4, { fleetq: idle });
    expect(look.compact).toContain("needs a grant (caches:bun) or the owner's word");
    expect((await refusal(cachesCommand(db, agent, "box", { kinds: ["caches:bun"], apply: true }, run4, { fleetq: idle }))).message).toBe("nothing the board may clear on box");
    const out = await cachesCommand(db, agent, "box", { kinds: ["caches:bun"], apply: true, word: "clear the bun cache on box" }, run4, { fleetq: idle }) as any;
    expect(out.rows.map((x: any) => [x.kind, x.action])).toEqual([["caches:bun", "cleared"]]);
    const row = ledger.all(db).filter((x) => x.kind === "cleanup").at(-1)!;
    expect(row).toMatchObject({ basis: "owner", basis_ref: "clear the bun cache on box", actor: agent.actor });
  });

  test("off for a machine: the scan lists and deletes nothing, and says why", async () => {
    await call(db, "settings.set", { key: "storage.fleetq", value: "true" }, OWNER);
    await call(db, "settings.set", { key: "storage.autoclean_off", value: JSON.stringify(["box"]) }, OWNER);
    events.length = 0;
    const READ2 = { ...READ, workspaces: [ws("jobs/j-old2", "job", 5)] };
    const n = await scanMachine(db, "box", "test", run, { fleetq: async () => READ2 as any, fleetqRun });
    await call(db, "settings.set", { key: "storage.fleetq", value: "false" }, OWNER);
    await call(db, "settings.set", { key: "storage.autoclean_off", value: "[]" }, OWNER);
    expect(events.filter((e) => e.startsWith("delete "))).toEqual([]);
    expect(n.cleaned).toBeNull();
    expect(n.rows.find((x) => x.label === "fleetq job jobs/j-old2")).toMatchObject({ section: "trivial", kind: "fq-job", how: "apply", id: "fq:jobs/j-old2" });
  });

  test("an unpushed worktree is never auto-cleaned; the owner's clean-path removes it only after its card holds the bundle and the patch", async () => {
    const w = `${root}/wt/later`;
    git(`${root}/repo`, "worktree", "add", "-q", "-b", "later", w);
    writeFileSync(`${w}/c.txt`, "mine\n"); git(w, "add", "c.txt"); git(w, "commit", "-q", "-m", "local");
    await call(db, "settings.set", { key: "storage.candidate_roots", value: JSON.stringify([`${root}/wt`]) }, OWNER);
    const n = await scanMachine(db, here, "test");
    expect(existsSync(w)).toBe(true);
    expect(n.rows.find((x) => x.path === w)).toMatchObject({ section: "dangerous", kind: "worktree-work", how: "owner", id: `own:${w}`, cls: "git worktree with unique work", clean: `chaos storage clean-path ${here} ${w} --apply` });
    expect((await refusal(call(db, "storage.clean-path", { machine: here, path: w, apply: true }, agent))).message).toBe("only the owner, at a terminal, removes a path with unique work");
    const out = (await call(db, "storage.clean-path", { machine: here, path: w, apply: true }, OWNER)) as any;
    expect(out.removed).toBe(true);
    expect(existsSync(w)).toBe(false);
    expect(cards(db, { path: w })[0]).toMatchObject({ recover: "bundle", outcome: "removed (forced; branch kept)", git: { unpushed: 1 } });
  });

  test("the loop: every due machine at once; a machine that fails is said once when it starts failing and once when it recovers", async () => {
    const logs: string[] = [];
    const { exec } = await import("../compute");
    let boxUp = false;
    const run2 = async (argv: string[], ms: number) => (argv[0] === "fake-probe" ? (boxUp ? run(argv) : null) : exec(argv, ms));
    const t = Math.floor(Date.now() / 1000) + 30 * 86_400; // every machine is due
    const first = await pass(db, { run: run2, now: t, needsDisk: () => false, log: (x) => logs.push(x) });
    expect(first.map((x) => [x.host, x.ok]).sort()).toEqual([["box", false], [here, true]].sort());
    await pass(db, { run: run2, now: t + 30 * 86_400, needsDisk: () => false, log: (x) => logs.push(x) });
    boxUp = true;
    await pass(db, { run: run2, now: t + 60 * 86_400, needsDisk: () => false, log: (x) => logs.push(x) });
    expect(logs).toEqual([expect.stringMatching(/^auto-clean: scan of box failing: /), "auto-clean: scan of box recovered"]);
  });
});

describe("tests never reach a real home folder", () => {
  test("clearing this machine's caches with the plain shell is refused under bun test", async () => {
    expect(process.env.NODE_ENV).toBe("test");
    const e = await refusal(clearCaches(db, here, [{ path: ".npm/_npx", bytes: 1 }]));
    expect(e.message).toBe("a test must not clear this machine's real caches: pass a run that sets HOME to a temp folder");
  });
});

describe("cleanup from the page", () => {
  test("a dry run says what Apply now would clean and deletes nothing; the last real scan stays", async () => {
    await call(db, "settings.set", { key: "storage.fleetq", value: "true" }, OWNER);
    const D = 86_400_000, t = Date.now();
    const READ = { installed: true, ok: true, error: null, at: t, hosts: [{ host: "box", ok: true }], workspaces: [{ host: "box", name: "jobs/dry-old", kind: "job", owner: "", path: "/srv/u/fq/jobs/dry-old", size_bytes: 1e9, last_used_ms: t - 5 * D, pinned: false, in_use: false, state: "live" }] };
    const before = JSON.stringify(cleanupPage(db, "box").scan);
    const calls: string[] = [];
    const run = async (argv: string[]) => { calls.push(argv.at(-1) ?? ""); return (argv.at(-1) ?? "").includes("#repos") ? "#home /srv/u\n#cwd\n#repos\n#end\n" : null; };
    const n = await scanMachine(db, "box", "dry run", run, { fleetq: async () => READ as any, fleetqRun: async () => JSON.stringify({ archives: [] }), dryRun: true });
    await call(db, "settings.set", { key: "storage.fleetq", value: "false" }, OWNER);
    expect(n.cleaned!.line).toBe("dry run: nothing would go (storage.autoclean is off)");
    expect(calls.some((c) => c.includes("#card"))).toBe(false);
    expect(JSON.stringify(cleanupPage(db, "box").scan)).toBe(before);
  });

  test("the owner's clicks need an owner session: without one the answer says to run chaos owner login; with one a worktree with unique work goes, its bundle first", async () => {
    const { handle } = await import("../storage-autoclean");
    const { ensure } = await import("../owner-session");
    const post = (body: unknown, headers: Record<string, string> = {}) => handle(db, new URL("http://x/api/storage/owner"), new Request("http://x/api/storage/owner", { method: "POST", headers: { "content-type": "application/json", "sec-fetch-site": "same-origin", ...headers }, body: JSON.stringify(body) }));
    const no = (await post({ action: "clean-path", machine: here, path: "/x" }))!;
    expect(no.status).toBe(403);
    expect(await no.json()).toMatchObject({ code: "owner_login", fix: "chaos owner login" });
    // A session as the owner's login link would start it (the code is what `chaos owner login` prints).
    ensure(db);
    const { createHash } = await import("node:crypto");
    const now = Math.floor(Date.now() / 1000);
    db.run("INSERT INTO owner_login_codes (code_hash, created_at, expires_at) VALUES (?, ?, ?)", [createHash("sha256").update("test-code").digest("hex"), now, now + 600]);
    const { redeem } = await import("../owner-session");
    const s = redeem(db, "test-code")!;
    const w = `${root}/wt/owner-click`;
    git(`${root}/repo`, "worktree", "add", "-q", "-b", "owner-click", w);
    writeFileSync(`${w}/d.txt`, "unpushed\n"); git(w, "add", "d.txt"); git(w, "commit", "-q", "-m", "local");
    const wrongCsrf = (await post({ action: "clean-path", machine: here, path: w }, { cookie: `chaos_owner=${s.cookie}`, "x-chaos-csrf": "nope" }))!;
    expect(wrongCsrf.status).toBe(403);
    expect(existsSync(w)).toBe(true);
    const ok = (await post({ action: "clean-path", machine: here, path: w }, { cookie: `chaos_owner=${s.cookie}`, "x-chaos-csrf": s.csrf }))!;
    const j = (await ok.json()) as any;
    expect(ok.status).toBe(200);
    expect(j.result.removed).toBe(true);
    expect(existsSync(w)).toBe(false);
    expect(cards(db, { path: w })[0]).toMatchObject({ recover: "bundle", outcome: "removed (forced; branch kept)" });
    expect(ledger.all(db).filter((x) => x.kind === "cleanup").at(-1)!.evidence).toContain(`owner session S${s.id}`);
  });
});

describe("long target lists on a remote machine", () => {
  test("hundreds of paths are read in chunks under the one-argument limit, and every one gets its card", async () => {
    const ts: Target[] = Array.from({ length: 300 }, (_, i) => ({ kind: "fleetq-workspace" as const, path: `/srv/u/om-work/fleetq/state/jobs/${i}-0db2-4ad3-8011-0f077a870bce.rerun-1`, label: `fleetq job ${i}`, by: null, why: "idle 9 d", recipe: "nothing to restore: a finished job's folder" }));
    expect(cardScript(ts, 1024).length).toBeGreaterThan(SCRIPT_MAX); // one call would be refused by the host's shell
    const sizes: number[] = [];
    const run = async (argv: string[]) => {
      const sc = argv.at(-1) ?? "";
      sizes.push(sc.length);
      return [...sc.matchAll(/echo "#card (\d+)"/g)].map(([, i]) => [`#card ${i}`, "files 1", "bytes 4", "#endcard"].join("\n")).join("\n") + "\n#end";
    };
    const w = await writeCards(db, "box", 990, ts, run);
    expect(sizes.length).toBeGreaterThan(1);
    expect(Math.max(...sizes)).toBeLessThanOrEqual(SCRIPT_MAX);
    expect(w.missing.size).toBe(0);
    expect(new Set(cards(db, { request: 990, limit: 1000 }).map((c) => c.path)).size).toBe(300);
  });
  test("a remote command over the limit is refused by name, not sent to fail silently", () => {
    expect(() => argvOn("box", "x".repeat(SCRIPT_MAX + 1))).toThrow(/over the 96 KB one ssh call carries/);
  });
});

describe("Apply cleans what the scan listed", () => {
  const D = 86_400_000, t = Date.now();
  const ws = (name: string, kind: string, ageD: number, o: Record<string, unknown> = {}) => ({ host: "box", name, kind, owner: "pane=pane-q", path: `/srv/u/fq/${name}`, size_bytes: 1024 ** 3, last_used_ms: t - ageD * D, pinned: false, in_use: false, state: "live", ...o });
  let READ: any = { installed: true, ok: true, error: null, at: t, hosts: [{ host: "box", ok: true }], workspaces: [ws("jobs/a", "job", 4), ws("jobs/b", "job", 5), ws("jobs/c", "job", 6)] };
  const events: string[] = [];
  const run = async (argv: string[]) => {
    const sc = argv.at(-1) ?? "";
    if (argv[0] !== "fake-probe") return null;
    if (sc.includes("#card")) return [...sc.matchAll(/p=([^;]+); echo "#card (\d+)"/g)].map(([, raw, i]) => { events.push(`card ${raw.replace(/'/g, "")}`); return [`#card ${i}`, "files 1", "bytes 8", "#endcard"].join("\n"); }).join("\n") + "\n#end";
    if (sc.includes("#repos")) { events.push("audit"); return "#home /srv/u\n#cwd\n#repos\n#end\n"; }
    return null;
  };
  const fleetqRun = async (argv: string[]) => {
    if (argv[1] === "archives") return JSON.stringify({ archives: [] });
    if (argv[1] === "clean") { const names = argv.slice(argv.indexOf("box") + 1); events.push(`delete ${names.join(",")}`); return JSON.stringify({ cleaned: names.map((name) => ({ name, freed_bytes: 1024 ** 3 })), refused: [], not_found: [], freed_bytes: 0 }); }
    return null;
  };
  test("off by default: the scan lists the safe items with their ids and deletes nothing", async () => {
    expect(((await call(db, "settings.get", { key: "storage.autoclean" }, agent)) as any).value).toBe(false);
    await call(db, "settings.set", { key: "storage.fleetq", value: "true" }, OWNER);
    events.length = 0;
    const n = await scanMachine(db, "box", "test", run, { fleetq: async () => READ, fleetqRun });
    expect(events.filter((e) => e.startsWith("delete "))).toEqual([]);
    expect(n.rows.filter((r) => r.how === "apply").map((r) => r.id).sort()).toEqual(["fq:jobs/a", "fq:jobs/b", "fq:jobs/c"]);
  });
  test("Apply cleans only the ticked items, with no new scan; each is checked again, a card first; a job started since is left alone", async () => {
    events.length = 0;
    READ = { ...READ, workspaces: READ.workspaces.map((w: any) => (w.name === "jobs/c" ? { ...w, in_use: true, in_use_by: "job 9" } : w)) }; // jobs/c got busy after the scan
    const out = await applyListed(db, "box", ["fq:jobs/a", "fq:jobs/c"], run, { fleetq: async () => READ, fleetqRun });
    expect(events).not.toContain("audit"); // no scan of the disk
    expect(events.filter((e) => e.startsWith("delete "))).toEqual(["delete jobs/a"]); // jobs/b unticked, jobs/c in use now
    expect(events.indexOf("card /srv/u/fq/jobs/a")).toBeLessThan(events.indexOf("delete jobs/a"));
    expect(out.cleaned).toEqual(["fq:jobs/a"]);
    expect(lastScanNote("box")!.rows.filter((r) => r.how === "apply").map((r) => r.id).sort()).toEqual(["fq:jobs/b", "fq:jobs/c"]);
    const row = ledger.all(db).filter((x) => x.kind === "cleanup").at(-1)!;
    expect(row).toMatchObject({ basis: "owner", actor: "board:apply" });
    expect(`owner:"${row.basis_ref}"`).toBe(APPLY_WORD);
    await call(db, "settings.set", { key: "storage.fleetq", value: "false" }, OWNER);
  });
  test("a dry run of Apply names what it would clean and deletes nothing; nothing ticked is refused", async () => {
    events.length = 0;
    const d = await applyListed(db, "box", null, run, { dryRun: true });
    expect(d.line).toBe("dry run: Apply would clean 2 fleetq workspaces on box");
    expect(events).toEqual([]);
    expect((await refusal(applyListed(db, "box", ["fq:not-listed"], run))).message).toBe("Apply can't clean fq:not-listed on box: not listed, or not Apply's to clean");
  });
});

describe("what a cleanup must never lose", () => {
  const D = 86_400_000, t = Date.now();
  const fqRunWith = (archives: unknown[], purged: string[]) => async (argv: string[]) => {
    if (argv[1] === "archives") return JSON.stringify({ archives });
    if (argv[1] === "clean") { const names = argv.slice(argv.indexOf("box") + 1); purged.push(...names); return JSON.stringify({ cleaned: names.map((name) => ({ name, freed_bytes: 1 })), refused: [], not_found: [], freed_bytes: 0 }); }
    return null;
  };
  const answer = async (argv: string[]) => {
    const sc = argv.at(-1) ?? "";
    if (argv[0] !== "fake-probe") return null;
    if (sc.includes("#card")) return [...sc.matchAll(/echo "#card (\d+)"/g)].map(([, i]) => [`#card ${i}`, "files 1", "bytes 8", "#endcard"].join("\n")).join("\n") + "\n#end";
    if (sc.includes("#repos")) return "#home /srv/u\n#cwd\n#repos\n#end\n";
    if (sc.includes("ps -Ao")) return "1 /sbin/launchd\n#end\n";
    return null;
  };
  test("a lane's current archive (or one holding work) is never purged: not listed to Apply, kept by a request, listed under Needs you", async () => {
    const { archiveCandidates } = await import("../storage-scratch");
    const rows = [{ name: "lane/cur@1", workspace: "lane/cur", host: "box", archive: "/srv/u/fq/archives/cur.tar.zst", bytes: 5e9, created_ms: t - 40 * D, current: true, pinned: false, owner: "" },
      { name: "lane/old@1", workspace: "lane/old", host: "box", archive: "/srv/u/fq/archives/old.tar.zst", bytes: 1e9, created_ms: t - 40 * D, current: false, pinned: false, owner: "", holds_work: true }];
    expect(archiveCandidates(rows, "box", 7).map((x) => [x.name, x.action])).toEqual([["lane/cur@1", "keep"], ["lane/old@1", "keep"]]);
    await call(db, "settings.set", { key: "storage.fleetq", value: "true" }, OWNER);
    const purged: string[] = [];
    const READ = { installed: true, ok: true, error: null, at: t, hosts: [{ host: "box", ok: true }], workspaces: [] };
    const n = await scanMachine(db, "box", "test", answer, { fleetq: async () => READ as any, fleetqRun: fqRunWith(rows, purged) });
    expect(n.rows.filter((r) => r.how === "apply").map((r) => r.id)).toEqual([]);
    expect(n.rows.filter((r) => r.cls === "fleetq archive holding work").map((r) => r.label)).toEqual(["fleetq archive lane/cur@1", "fleetq archive lane/old@1"]);
    const { request, apply } = await import("../storage-clean");
    const req = await request(db, OWNER, "box", { candidates: [], archiveNames: ["lane/cur@1"], archivesOlderThanD: 7, reason: "try", fleetqRun: fqRunWith(rows, purged) }, answer);
    await apply(db, OWNER, req.request.id, answer, undefined, { fleetqRun: fqRunWith(rows, purged) });
    expect(purged).toEqual([]);
    await call(db, "settings.set", { key: "storage.fleetq", value: "false" }, OWNER);
  });

  test("clean-path keeps a worktree's untracked files on the card and brings them back; ignored files stay unless dropped", async () => {
    const w = `${root}/wt/untracked-one`;
    git(`${root}/repo`, "worktree", "add", "-q", "-b", "untracked-one", w);
    writeFileSync(`${w}/.gitignore`, "build/\n"); git(w, "add", ".gitignore"); git(w, "commit", "-q", "-m", "ignore build");
    writeFileSync(`${w}/notes.txt`, "only here\n");
    mkdirSync(`${w}/build`); writeFileSync(`${w}/build/out.bin`, "x");
    const e = await refusal(call(db, "storage.clean-path", { machine: here, path: w, apply: true }, OWNER));
    expect(e.message).toMatch(/stays: 1 ignored path the card doesn't copy \(build\/\): tick "drop ignored files"/);
    expect(existsSync(w)).toBe(true);
    const out = (await call(db, "storage.clean-path", { machine: here, path: w, apply: true, drop_ignored: true }, OWNER)) as any;
    expect(out.removed).toBe(true);
    const card = cards(db, { path: w })[0];
    expect(card.git).toMatchObject({ untracked: 1, ignored: 1, ignored_names: ["build/"] });
    expect(card.kept.some((k) => k.startsWith("tar of 1 untracked file"))).toBe(true);
    git(`${root}/repo`, "branch", "-D", "untracked-one");
    const back = (await call(db, "storage.restore", { ref: w, apply: true }, OWNER)) as any;
    expect(back.results[0].action).toBe(`restored into ${w}`);
    expect(readFileSync(`${w}/notes.txt`, "utf8")).toBe("only here\n");
  });

  test("caches wait when fleetq can't answer, and when their tool runs outside fleetq", async () => {
    const { clear } = await import("../storage-caches");
    const down = async () => ({ installed: true, ok: false, error: "socket busy", at: t, hosts: [], workspaces: [] }) as any;
    const a = await clear(db, "box", [{ path: ".npm", bytes: 1e9 }], answer, { fleetq: down });
    expect(a.rows[0].action).toBe("waiting: fleetq didn't answer (socket busy), so it can't say no job runs; the next run clears it");
    const busy = async (argv: string[]) => ((argv.at(-1) ?? "").includes("ps -Ao") ? "4242 /usr/local/bin/npm install\n#end\n" : answer(argv));
    const idle = async () => ({ installed: true, ok: true, error: null, at: t, hosts: [], workspaces: [] }) as any;
    const b = await clear(db, "box", [{ path: ".npm", bytes: 1e9 }], busy, { fleetq: idle });
    expect(b.rows[0].action).toMatch(/^waiting: npm cache is in use \(\/usr\/local\/bin\/npm install\)/);
    const unreadable = async (argv: string[]) => ((argv.at(-1) ?? "").includes("ps -Ao") ? null : answer(argv));
    expect((await clear(db, "box", [{ path: ".npm", bytes: 1e9 }], unreadable, { fleetq: idle })).rows[0].action).toBe("waiting: box's processes couldn't be read, so nothing is cleared");
  });

  test("a card that is the only copy of work is never pruned, whatever the caps", async () => {
    db.run("INSERT INTO cleanup_cards (request, host, kind, path, label, recover, backup, backup_bytes, outcome, at) VALUES (NULL, 'box', 'worktree', '/srv/u/wt/only', 'only', 'bundle', 'r0/only.json.gz', 5000000, 'removed (forced; branch kept)', ?)", [Math.floor(t / 1000) - 90 * 86_400]);
    await call(db, "settings.set", { key: "storage.backup_cap_mb", value: "1" }, OWNER);
    prune(db);
    await call(db, "settings.set", { key: "storage.backup_cap_mb", value: "200" }, OWNER);
    expect(cards(db, { path: "/srv/u/wt/only" })[0]).toMatchObject({ backup: "r0/only.json.gz", dropped: null });
  });

  test("Apply's internal request leaves the owner's pending request alone; two applies of one request never run at once", async () => {
    const { request, apply } = await import("../storage-clean");
    mkdirSync(`${build}/target-mine`, { recursive: true }); old(`${build}/target-mine`);
    const mine = (await call(db, "storage.clean.request", { machine: here, scratch_older_than: 7, reason: "the owner's" }, agent)) as any;
    const internal = await request(db, { actor: "board:apply", role: "agent" }, here, { candidates: [], scratchPaths: [`${build}/target-mine`], scratchOlderThanD: 7, reason: "Apply" });
    expect(db.query<{ state: string }, [number]>("SELECT state FROM resource_requests WHERE id = ?").get(mine.request.id)!.state).toBe("pending");
    db.run("UPDATE resource_requests SET state = 'applying' WHERE id = ?", [internal.request.id]);
    expect((await refusal(apply(db, OWNER, internal.request.id))).message).toBe(`clean request ${internal.request.id} is applying`);
    db.run("UPDATE resource_requests SET state = 'pending' WHERE id = ?", [internal.request.id]);
    expect((await refusal(apply(db, agent, internal.request.id))).message).toMatch(/only the owner, at a terminal/);
    expect(db.query<{ state: string }, [number]>("SELECT state FROM resource_requests WHERE id = ?").get(internal.request.id)!.state).toBe("pending"); // a refusal puts the claim back
    rmSync(`${build}/target-mine`, { recursive: true, force: true });
  });

  test("--word needs a sentence; a cache grant covers only its holder", async () => {
    const { cachesCommand } = await import("../storage-caches");
    expect((await refusal(cachesCommand(db, agent, "box", { apply: true, word: "yes" }, answer))).message).toMatch(/^--word takes the owner's own words/);
    const day = (k: number) => new Date(Date.now() + k * 86_400_000).toISOString().slice(0, 10);
    await call(db, "resources.storage.grant", { machine: "box2", kinds: ["caches:yarn"], until: day(2), holder: "pane-x" }, OWNER);
    expect([...liveCacheKinds(db, "box2", undefined, { pane: "pane-z", agent_token: "no token" })]).toEqual([]);
    expect([...liveCacheKinds(db, "box2", undefined, { pane: "pane-x", agent_token: "no token" })]).toEqual(["caches:yarn"]);
  });

  test("a failed dry run keeps the last scan note; Scan now during the schedule's scan watches that run", async () => {
    const before = JSON.stringify(lastScanNote("box"));
    const n = await scanMachine(db, "box", "dry", async () => null, { dryRun: true });
    expect(n.ok).toBe(false);
    expect(JSON.stringify(lastScanNote("box"))).toBe(before);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = async (argv: string[]) => { await gate; return answer(argv); };
    const loop = pass(db, { run: slow, now: Math.floor(Date.now() / 1000) + 400 * 86_400, needsDisk: () => false, log: () => {} });
    await Bun.sleep(20);
    const v = startFind(db, ["box"]);
    expect(v.runs.filter((r) => r.host.toLowerCase() === "box")).toHaveLength(1);
    expect(v.runs.find((r) => r.host.toLowerCase() === "box")!.state).toBe("running");
    release();
    await loop;
    expect(findView().runs.find((r) => r.host.toLowerCase() === "box")!.state).not.toBe("running");
  });
});


describe("danger tiers: one table sorts every cleanup item", () => {
  const D = 86_400_000, t = Date.now(), ago = (d: number) => Math.floor((t - d * D) / 1000);
  const repo = (path: string, kind: string, branch: string, dirty: number, untr: number, ahead: number, ageD: number, nmKb = "", lock = "") => ["repo", path, kind, branch, dirty, untr, ahead, ago(ageD), "/srv/u/repo/.git", 1000, nmKb, lock].join("\t");
  const REPOS = [repo("/srv/u/wt/pushed", "worktree", "feat", 0, 0, 0, 30, "200000", "bun.lock"), repo("/srv/u/wt/work", "worktree", "w", 2, 0, 3, 30), repo("/srv/u/clone", "clone", "main", 0, 0, 5, 30),
    repo("/srv/u/wt/busy", "worktree", "b", 0, 0, 0, 30, "300000", "package-lock.json")];
  let cwd = "p77\nn/srv/u/wt/busy";
  let auditDone = true;
  const events: string[] = [];
  const run = async (argv: string[]) => {
    const sc = argv.at(-1) ?? "";
    if (argv[0] !== "fake-probe") return null;
    if (sc.includes("#card")) return [...sc.matchAll(/p=([^;]+); echo "#card (\d+)"/g)].map(([, raw, i]) => { events.push(`card ${raw.replace(/'/g, "")}`); return [`#card ${i}`, "files 1", "bytes 8", "#endcard"].join("\n"); }).join("\n") + "\n#end";
    if (sc.includes("#repos")) { events.push("audit"); return `#home /srv/u\n#cwd\n${cwd}\n#repos\n${REPOS.join("\n")}\n${auditDone ? "#end\n" : ""}`; }
    if (sc.includes("worktree remove")) { const p = /worktree remove '([^']+)'/.exec(sc)![1]; events.push(`remove ${p}${sc.includes("--force") ? " --force" : ""}`); return `ok ${p}\n#end`; }
    if (sc.includes("rm -rf") && sc.includes("node_modules")) return [...sc.matchAll(/rm -rf '([^']+)\/node_modules'/g)].map(([, p]) => { events.push(`rm ${p}/node_modules`); return `ok ${p}`; }).join("\n") + "\n#end";
    if (sc.includes("ps -Ao")) return "1 /sbin/launchd\n#end\n";
    if (sc.includes('echo "#up"')) return "#up\n";
    return null;
  };
  const ws = (name: string, kind: string, ageD: number) => ({ host: "box", name, kind, owner: "pane=pane-q", path: `/srv/u/fq/${name}`, size_bytes: 1024 ** 3, last_used_ms: t - ageD * D, pinned: false, in_use: false, state: "live" });
  const READ: any = { installed: true, ok: true, error: null, at: t, hosts: [{ host: "box", ok: true }], workspaces: [ws("jobs/done", "job", 9), ws("cache/c1", "cache", 9)] };
  const fqRun = async (argv: string[]) => {
    if (argv[1] === "archives") return JSON.stringify({ archives: [] });
    if (argv[1] === "clean") { const names = argv.slice(argv.indexOf("box") + 1); events.push(`fleetq clean ${names.join(",")}`); return JSON.stringify({ cleaned: names.map((name) => ({ name, freed_bytes: 1024 ** 3 })), refused: [], not_found: [], freed_bytes: 0 }); }
    return null;
  };
  const scan = () => scanMachine(db, "box", "test", run, { fleetq: async () => READ, fleetqRun: fqRun });
  const tierOfLabel = (rows: any[]) => Object.fromEntries(rows.map((r) => [r.label, [r.section, r.how]]));

  beforeAll(async () => { await call(db, "settings.set", { key: "storage.fleetq", value: "true" }, OWNER); });
  afterAll(async () => { await call(db, "settings.set", { key: "storage.fleetq", value: "false" }, OWNER); });

  test("the table: regenerable things are trivial, restorable ones careful, anything holding unique work dangerous and never Apply's", async () => {
    const { CLEANUP_TIERS } = await import("../storage-tiers");
    const by = (tier: string) => Object.values(CLEANUP_TIERS).filter((r) => r.tier === tier).map((r) => r.kind).sort();
    expect(by("trivial")).toEqual(["cache", "fq-job", "node-modules", "scratch"]);
    expect(by("careful")).toEqual(["archive", "cache-human", "fq-cache", "fq-lane", "scratch-clone", "worktree-pushed"]);
    expect(by("dangerous")).toEqual(["archive-work", "clone-work", "fq-work", "scratch-work", "unknown", "worktree-work"]);
    expect(Object.values(CLEANUP_TIERS).filter((r) => r.tier === "dangerous" && r.how === "apply")).toEqual([]);
    for (const r of Object.values(CLEANUP_TIERS)) expect([r.safe.length > 10, r.restore.length > 10]).toEqual([true, true]);
  });

  test("a scan gives every row its tier, trivial first: finished job and idle node_modules trivial; repo cache and pushed worktree careful; unique work dangerous", async () => {
    const n = await scan();
    expect(tierOfLabel(n.rows)).toEqual({
      "fleetq job jobs/done": ["trivial", "apply"], "~/wt/pushed/node_modules": ["trivial", "apply"],
      "fleetq cache cache/c1": ["careful", "apply"], "~/wt/pushed": ["careful", "apply"],
      "~/wt/work": ["dangerous", "owner"], "~/clone": ["dangerous", "terminal"],
    } as any);
    expect(n.rows.map((r) => r.section)).toEqual([...n.rows.map((r) => r.section)].sort((a, b) => ["trivial", "careful", "dangerous", "kept"].indexOf(a) - ["trivial", "careful", "dangerous", "kept"].indexOf(b)));
    expect(n.rows.find((r) => r.label === "~/wt/busy/node_modules")).toBeUndefined(); // something runs in it: not listed
    expect(n.rows.find((r) => r.label === "~/clone")!.id).toBeUndefined(); // the board never removes a clone: nothing to tick
    expect(n.rows.find((r) => r.label === "~/wt/pushed")!.restore).toBe("chaos storage restore /srv/u/wt/pushed --apply adds the worktree again at its branch");
  });

  test("Apply with nothing named cleans the trivial tier only; a careful row goes only when named; a dangerous row is never Apply's", async () => {
    events.length = 0;
    await applyListed(db, "box", null, run, { fleetq: async () => READ, fleetqRun: fqRun });
    expect(events.filter((e) => /^(remove|rm|fleetq clean)/.test(e))).toEqual(["fleetq clean jobs/done", "rm /srv/u/wt/pushed/node_modules"]);
    expect(events.indexOf("card /srv/u/wt/pushed/node_modules")).toBeLessThan(events.indexOf("rm /srv/u/wt/pushed/node_modules"));
    expect(cards(db, { path: "/srv/u/wt/pushed/node_modules" })[0]).toMatchObject({ recover: "recipe", recipe: "cd '/srv/u/wt/pushed' && bun install", outcome: "removed" });
    expect((await refusal(applyListed(db, "box", ["own:/srv/u/wt/work"], run))).message).toBe("Apply can't clean own:/srv/u/wt/work on box: not listed, or not Apply's to clean");
    events.length = 0;
    await applyListed(db, "box", ["wt:/srv/u/wt/pushed", "fq:cache/c1"], run, { fleetq: async () => READ, fleetqRun: fqRun });
    expect(events.filter((e) => /^(remove|rm|fleetq clean)/.test(e))).toEqual(["remove /srv/u/wt/pushed", "fleetq clean cache/c1"]); // never --force
    expect(events.indexOf("card /srv/u/wt/pushed")).toBeLessThan(events.indexOf("remove /srv/u/wt/pushed"));
  });

  test("an idle node_modules is checked again: one in use since the scan stays", async () => {
    cwd = "p77\nn/srv/u/wt/busy";
    await scan();
    cwd = "p88\nn/srv/u/wt/pushed/src";
    events.length = 0;
    const out = await applyListed(db, "box", ["nm:/srv/u/wt/pushed"], run, { fleetq: async () => READ, fleetqRun: fqRun });
    expect(events.filter((e) => e.startsWith("rm "))).toEqual([]);
    expect(out.line).toBe("node_modules on box: nothing removed (skipped: in use by pid 88)");
    cwd = "p77\nn/srv/u/wt/busy";
  });

  test("a scan written before the tiers still lists, each row in its tier, until the next scan", async () => {
    const { cachePut } = await import("../store");
    const row = (section: string, cls: string, label: string, id?: string) => ({ section, cls, label, path: `/srv/u/${label}`, bytes: 1, age_d: 9, why: "w", id, clean: null, terminal: "t" });
    cachePut("storage:autoscan:oldbox", { host: "oldbox", at: Math.floor(t / 1000), took_s: 1, trigger: "t", ok: true, error: null, bytes: 0, cleaned: null,
      rows: [row("ready", "fleetq job", "j", "fq:jobs/j"), row("needs", "git worktree, clean and pushed", "wt"), row("needs", "git clone with unique work", "cl"), row("kept", "git worktree with unique work", "k")] });
    const p = cleanupPage(db, "oldbox");
    expect([p.trivial.map((r) => r.id), p.careful.map((r) => r.id), p.dangerous.map((r) => [r.label, r.how]), p.kept.map((r) => r.kind)]).toEqual([["fq:jobs/j"], ["wt:/srv/u/wt"], [["cl", "terminal"]], ["worktree-work"]]);
  });

  test("a git audit that doesn't finish leaves the rest of the scan listed, and the last scan's git rows, said so", async () => {
    await scan();
    auditDone = false;
    const n = await scan();
    auditDone = true;
    expect(n.ok).toBe(true);
    expect(n.partial).toBe("the git audit of box didn't finish in 900 s (storage.autoscan_timeout_s)");
    expect(n.rows.find((r) => r.label === "fleetq job jobs/done")).toMatchObject({ section: "trivial" });
    expect(n.rows.find((r) => r.label === "~/wt/work")).toMatchObject({ section: "dangerous", why: "2 tracked changes; 3 commits on no remote (the last scan's)" });
  });
});
