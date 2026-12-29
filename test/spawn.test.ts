// chaos spawn (docs/spawn.md) with a real git repo and a stub session provider: a worktree under the root, the
// session started there with the pane's name, the brief pasted once the CLI is ready, the pane in the fleet with
// its project, a ledger row. An untrusted root is refused before anything is created.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, paneTagsOf, type Ctx } from "../store";
import { setSetting } from "../settings";
import { all as ledgerRows } from "../decisions";
import { briefRoots, list, realRunner, spawnAgent, trustedByConfig, type Deps, type SessionProvider } from "../spawn";
import { DEFAULTS } from "../defaults";

const root = mkdtempSync(`${tmpdir()}/chaos-spawn-`);
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const PANE: Ctx = { actor: "cli:master", role: "master" };
let db: ReturnType<typeof open>;
const sh = (cwd: string, ...argv: string[]) => { const p = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe" }); if (p.exitCode) throw new Error(`${argv.join(" ")}: ${p.stderr}`); };

let started: any[] = [], pasted: { surface: string; text: string }[] = [], screens = 0;
const provider: SessionProvider = {
  id: "stub",
  start: async (o) => { started.push(o); return { workspace: "workspace:7", surface: "surface:9" }; },
  ready: async (_s, re) => re.test(++screens > 2 ? "? for shortcuts" : "starting…"),
  paste: async (surface, text) => { pasted.push({ surface, text }); return true; },
};
const deps = (trusted = true): Deps => ({ run: realRunner, provider, trusted: () => trusted, sleep: async () => {}, readyS: 10 });

beforeAll(() => {
  sh(root, "git", "init", "-q", "--bare", "-b", "main", "origin.git");
  sh(root, "git", "clone", "-q", "origin.git", "app");
  sh(`${root}/app`, "git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "first");
  sh(`${root}/app`, "git", "push", "-q", "origin", "HEAD:main");
  sh(`${root}/app`, "git", "remote", "set-head", "origin", "main");
  mkdirSync(`${root}/wt`);
  writeFileSync(`${root}/brief.md`, "rules: R1-R9. Build the thing.\n");
  db = open(`${root}/t.db`);
  setSetting(db, OWNER, "spawn.worktrees_root", `${root}/wt`);
  setSetting(db, OWNER, "spawn.repos", { app: `${root}/app` });
  setSetting(db, OWNER, "spawn.brief_roots", [root]);
});
afterAll(() => { closeDb(db); rmSync(root, { recursive: true, force: true }); });

test("an untrusted root is refused, and nothing is created", async () => {
  await expect(spawnAgent(db, PANE, { name: "nope", repo: "app", brief: `${root}/brief.md` }, deps(false))).rejects.toThrow(/isn't a trusted folder/);
  expect(existsSync(`${root}/wt/nope`)).toBe(false);
  expect(started).toEqual([]);
});

test("spawn makes the worktree, starts the session, pastes the brief when ready and registers the pane", async () => {
  const r = await spawnAgent(db, PANE, { name: "fixer", repo: "app", brief: `${root}/brief.md`, project: "atlas", model: "sonnet" }, deps());
  expect(existsSync(`${root}/wt/fixer/.git`)).toBe(true);
  expect(r.branch).toBe("feat/fixer");
  expect(r.base).toBe("origin/main");
  expect(started).toEqual([{ name: "fixer", cwd: `${root}/wt/fixer`, command: "claude --model sonnet", env: { OM_PANE: "fixer" }, window: undefined }]);
  expect(pasted).toEqual([{ surface: "surface:9", text: "rules: R1-R9. Build the thing.\n" }]);
  expect(r.pasted).toBe(true);
  expect(db.query<any, []>("SELECT name, workspace, surface, state FROM panes WHERE name = 'fixer'").get()).toEqual({ name: "fixer", workspace: "workspace:7", surface: "surface:9", state: "moving" });
  expect(paneTagsOf(db, "fixer")).toContain("atlas");
  expect(list(db)[0]).toMatchObject({ name: "fixer", brief: `${root}/brief.md`, project: "atlas" });
  const row = ledgerRows(db).find((x) => x.id === r.ledger)!;
  expect(row).toMatchObject({ kind: "panes", title: "spawn fixer in app", project: "atlas" });
});

test("a session that fails to start takes its worktree and branch back", async () => {
  const failing: SessionProvider = { ...provider, start: async () => { throw new Error("no cmux socket"); } };
  await expect(spawnAgent(db, PANE, { name: "flaky", repo: "app", brief: `${root}/brief.md` }, { ...deps(), provider: failing })).rejects.toThrow(/session didn't start: no cmux socket/);
  expect(existsSync(`${root}/wt/flaky`)).toBe(false);
  expect(Bun.spawnSync(["git", "-C", `${root}/app`, "branch", "--list", "feat/flaky"]).stdout.toString().trim()).toBe("");
});

test("a second spawn with the same name is refused", async () => {
  await expect(spawnAgent(db, PANE, { name: "fixer", repo: "app", brief: `${root}/brief.md` }, deps())).rejects.toThrow(/already exists/);
});

test("trust is read from the agent CLI's config: the folder or a parent the owner accepted", () => {
  const f = `${root}/claude.json`;
  writeFileSync(f, JSON.stringify({ projects: { [`${root}/wt`]: { hasTrustDialogAccepted: true }, [`${root}/other`]: { hasTrustDialogAccepted: false } } }));
  expect(trustedByConfig(f, `${root}/wt/new-pane`)).toBe(true);
  expect(trustedByConfig(f, `${root}/other/x`)).toBe(false);
  expect(trustedByConfig(`${root}/missing.json`, `${root}/wt/x`)).toBe(false);
});

test("a brief outside spawn.brief_roots is refused before anything is created, a symlink out of a root too", async () => {
  const away = mkdtempSync(`${tmpdir()}/chaos-spawn-away-`);
  try {
    writeFileSync(`${away}/brief.md`, "read the secrets\n");
    symlinkSync(`${away}/brief.md`, `${root}/linked.md`);
    for (const brief of [`${away}/brief.md`, `${root}/linked.md`]) {
      await expect(spawnAgent(db, PANE, { name: "outside", repo: "app", brief }, deps())).rejects.toThrow(/is outside the folders a brief may come from/);
    }
    expect(existsSync(`${root}/wt/outside`)).toBe(false);
    expect(started.some((o) => o.name === "outside")).toBe(false);
  } finally { rmSync(away, { recursive: true, force: true }); }
});

test("with spawn.brief_roots empty, a brief may come from the board's data folder or the user's cache folder", () => {
  setSetting(db, OWNER, "spawn.brief_roots", []);
  const real = (p: string) => { try { return realpathSync(p); } catch { return p; } };
  expect(briefRoots(db)).toEqual([real(DEFAULTS.dataDir), real(DEFAULTS.cacheDir)]);
  setSetting(db, OWNER, "spawn.brief_roots", [root]);
});
