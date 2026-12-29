// Spawn (docs/spawn.md): start a new agent pane in one command. `chaos spawn <name> --repo R --brief FILE` creates a
// git worktree under spawn.worktrees_root, starts the agent CLI there in a new session (cmux first: a workspace
// running spawn.command), pastes the brief once the CLI is ready, registers the pane in the fleet with its project
// and brief, and writes a ledger row. It refuses a folder the agent CLI doesn't trust instead of starting a session
// that would sit on a trust prompt: the owner trusts the worktrees root once, and every worktree under it is trusted.
// Checks come first; nothing is created until they pass.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Command } from "./api";
import { BoardError, logEvent, ops, type Ctx } from "./store";
import { expand, getSetting } from "./settings";
import { nowS } from "./clock";
import * as ledger from "./decisions";
import { DEFAULTS } from "./defaults";

import { realRunner, type Runner } from "./forge";

export { realRunner };

/** Where a session runs. cmux is the first; another terminal or a cloud runner is a second implementation. */
export interface SessionProvider {
  id: string;
  start(o: { name: string; cwd: string; command: string; env: Record<string, string>; window?: string }): Promise<{ workspace: string; surface: string }>;
  /** Is the agent CLI up and reading input (its screen matches the ready pattern)? */
  ready(surface: string, pattern: RegExp): Promise<boolean>;
  /** Paste text into the session and submit it. */
  paste(surface: string, text: string): Promise<boolean>;
}

export function cmuxProvider(run: Runner = realRunner): SessionProvider {
  return {
    id: "cmux",
    async start(o) {
      const argv = ["cmux", "new-workspace", "--name", o.name, "--cwd", o.cwd, "--command", o.command, "--focus", "false"];
      for (const [k, v] of Object.entries(o.env)) argv.push("--env", `${k}=${v}`);
      if (o.window) argv.push("--window", o.window);
      const r = await run(argv);
      const workspace = /workspace:\d+/.exec(r.out)?.[0];
      if (r.code !== 0 || !workspace) throw new Error(`cmux new-workspace failed: ${(r.err || r.out).trim().split("\n")[0] || `exit ${r.code}`}`);
      const s = await run(["cmux", "list-pane-surfaces", "--workspace", workspace]);
      const surface = /surface:\d+/.exec(s.out)?.[0];
      if (!surface) throw new Error(`cmux created ${workspace} but listed no surface in it`);
      return { workspace, surface };
    },
    async ready(surface, pattern) {
      const r = await run(["cmux", "read-screen", "--surface", surface, "--lines", "40"]);
      return r.code === 0 && pattern.test(r.out);
    },
    async paste(surface, text) { return (await run(["cmux", "paste", "--surface", surface, "--submit", "-"], text)).code === 0; },
  };
}
export const PROVIDERS: Record<string, SessionProvider> = { cmux: cmuxProvider() };

/**
 * Does the agent CLI trust this folder? Claude Code keeps the folders whose trust prompt was accepted in its config
 * (`projects[<path>].hasTrustDialogAccepted`), and a folder under a trusted one is trusted. Only that flag is read.
 */
export function trustedByConfig(file: string, path: string): boolean {
  let projects: Record<string, { hasTrustDialogAccepted?: boolean }>;
  try { projects = JSON.parse(readFileSync(expand(file), "utf8")).projects ?? {}; } catch { return false; }
  for (let p = resolve(path); ; p = dirname(p)) {
    if (projects[p]?.hasTrustDialogAccepted === true) return true;
    if (p === dirname(p)) return false;
  }
}

/** The folders a brief may come from (spawn.brief_roots; empty: data.dir and the user's cache folder), each resolved. */
export function briefRoots(db: Database): string[] {
  const set = getSetting(db, "spawn.brief_roots") as string[];
  const roots = set.length ? set : [String(getSetting(db, "data.dir")), DEFAULTS.cacheDir];
  return roots.map((r) => { const p = resolve(expand(r)); try { return realpathSync(p); } catch { return p; } });
}

/** Is this file inside one of the roots, after its symlinks are followed? (A link in a root to a file elsewhere is outside.) */
export function briefAllowed(file: string, roots: string[]): boolean {
  let real: string;
  try { real = realpathSync(file); } catch { return false; }
  return roots.some((r) => real === r || real.startsWith(r.endsWith("/") ? r : `${r}/`));
}

export interface Deps { run: Runner; provider: SessionProvider; trusted: (path: string) => boolean; sleep: (ms: number) => Promise<void>; readyS: number }
const defaults = (db: Database): Deps => ({
  run: realRunner, provider: PROVIDERS[String(getSetting(db, "spawn.provider"))] ?? PROVIDERS.cmux,
  trusted: (p) => trustedByConfig(String(getSetting(db, "spawn.trust_file")), p), sleep: (ms) => Bun.sleep(ms), readyS: 90,
});

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS spawned (name TEXT PRIMARY KEY, at INTEGER NOT NULL, actor TEXT NOT NULL, repo TEXT NOT NULL, worktree TEXT NOT NULL,
    branch TEXT NOT NULL, base TEXT NOT NULL, brief TEXT NOT NULL, project TEXT, model TEXT NOT NULL, provider TEXT NOT NULL, workspace TEXT NOT NULL,
    surface TEXT NOT NULL, pasted INTEGER NOT NULL, ledger_id INTEGER)`);
}

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const bad = (why: string, fix: string) => new BoardError(why, "invalid", fix);

export interface SpawnIn { name?: unknown; repo?: unknown; brief?: unknown; model?: unknown; window?: unknown; project?: unknown; branch?: unknown; base?: unknown; basis?: unknown }

export async function spawnAgent(db: Database, ctx: Ctx, a: SpawnIn, d: Deps = defaults(db)) {
  ensure(db);
  const name = String(a.name ?? "").trim();
  if (!NAME.test(name)) throw bad(`"${name}" isn't a pane name (a-z, 0-9 and -, up to 40)`, "chaos spawn review-fix --repo … --brief …");
  if (db.query("SELECT 1 FROM spawned WHERE name = ?").get(name) || db.query("SELECT 1 FROM panes WHERE name = ? AND state != 'gone'").get(name))
    throw new BoardError(`a pane named ${name} already exists`, "conflict", "pick another name (chaos fleet lists them)");
  const repos = getSetting(db, "spawn.repos") as Record<string, string>;
  const repoIn = String(a.repo ?? "").trim();
  if (!repoIn) throw bad("--repo names the checkout to branch from (a path, or a name in spawn.repos)", "--repo ~/src/app");
  const repo = resolve(expand(repos[repoIn] ?? repoIn));
  if (!existsSync(`${repo}/.git`)) throw new BoardError(`${repo} isn't a git checkout`, "not_found", "--repo <a checkout's path>");
  const briefIn = String(a.brief ?? "").trim();
  if (!briefIn) throw bad("--brief names the file with the agent's brief", "--brief ./brief.md");
  const brief = resolve(expand(briefIn));
  if (!existsSync(brief) || !statSync(brief).isFile()) throw new BoardError(`no brief at ${brief}`, "not_found", "--brief <a file>");
  const roots = briefRoots(db);
  if (!briefAllowed(brief, roots))
    throw new BoardError(`${brief} is outside the folders a brief may come from (${roots.join(", ")})`, "forbidden",
      "put the brief in one of them, or the owner adds its folder: chaos settings set spawn.brief_roots '[\"<folder>\", …]'");
  if (statSync(brief).size > 100_000) throw bad(`${brief} is over 100 KB: a brief is pasted into a composer`, "trim it, and link the rest by path");
  const text = readFileSync(brief, "utf8");
  const model = String(a.model ?? getSetting(db, "spawn.model")).trim();
  if (!/^[\w.:-]{1,60}$/.test(model)) throw bad(`"${model}" isn't a model name`, "--model opus");
  const rootSet = getSetting(db, "spawn.worktrees_root") as string | null;
  if (!rootSet) throw new BoardError("spawn.worktrees_root isn't set", "invalid", "the owner sets it once: chaos settings set spawn.worktrees_root ~/worktrees");
  const root = resolve(expand(rootSet));
  const worktree = `${root}/${name}`;
  if (existsSync(worktree)) throw new BoardError(`${worktree} already exists`, "conflict", "pick another name, or remove that worktree first");
  // Trust, before anything is created: the agent CLI would otherwise stop at its trust prompt, waiting on a person.
  if (!d.trusted(worktree))
    throw new BoardError(`${root} isn't a trusted folder for the agent CLI, so a session there would stop at the trust prompt`, "forbidden",
      `the owner opens the agent CLI once in ${root} and accepts the trust prompt; then spawn again`);
  const branch = String(a.branch ?? `feat/${name}`).trim();
  if (!/^\w[\w./-]{0,99}$/.test(branch) || branch.includes("..")) throw bad(`"${branch}" isn't a branch name`, `--branch feat/${name}`);
  const project = a.project != null && a.project !== "" ? String(a.project).trim().toLowerCase() : null;
  if (project && !/^[a-z0-9][a-z0-9._-]{0,23}$/.test(project)) throw bad(`"${project}" isn't a project id`, "--project atlas");
  const window = a.window != null && a.window !== "" ? String(a.window) : undefined;

  const git = async (...args: string[]) => {
    const r = await d.run(["git", "-C", repo, ...args]);
    if (r.code !== 0) throw new BoardError(`git ${args[0]} failed: ${(r.err || r.out).trim().split("\n")[0]}`, "conflict", `check ${repo}`);
    return r.out.trim();
  };
  await git("fetch", "--quiet", "origin");
  const base = String(a.base ?? "") || (await d.run(["git", "-C", repo, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"])).out.trim() || "origin/main";
  if (!/^[\w][\w./-]{0,100}$/.test(base) || base.includes("..")) throw bad(`"${base}" isn't a ref to branch from`, "--base origin/main");
  await git("worktree", "add", "--quiet", "-b", branch, worktree, base);

  const command = String(getSetting(db, "spawn.command")).replaceAll("{model}", model);
  let s: { workspace: string; surface: string };
  try { s = await d.provider.start({ name, cwd: worktree, command, env: { OM_PANE: name }, window }); }
  catch (e) {
    // Nothing started: take back the worktree and branch this call made, so the next try isn't refused for them.
    await d.run(["git", "-C", repo, "worktree", "remove", "--force", worktree]);
    await d.run(["git", "-C", repo, "branch", "-D", branch]);
    throw new BoardError(`the session didn't start: ${(e as Error).message}`, "conflict", "check cmux, then spawn again");
  }
  const pattern = new RegExp(String(getSetting(db, "spawn.ready_pattern")));
  let up = false;
  for (let waited = 0; !(up = await d.provider.ready(s.surface, pattern)) && waited < d.readyS; waited += 2) await d.sleep(2000);
  const pasted = up && (await d.provider.paste(s.surface, text));

  const now = nowS();
  db.run("INSERT INTO panes (name, workspace, surface, state, seen_at) VALUES (?, ?, ?, 'moving', ?) ON CONFLICT(name) DO UPDATE SET workspace = excluded.workspace, surface = excluded.surface, state = 'moving', seen_at = excluded.seen_at",
    [name, s.workspace, s.surface, now]);
  if (project) ops.paneTags(db, ctx, name, [project], []);
  const row = ledger.decide(db, ctx, {
    kind: "panes", project: project ?? "all", title: `spawn ${name} in ${repoIn}`, chosen: `${d.provider.id} ${s.workspace}, ${branch} from ${base}, model ${model}`,
    basis: a.basis ?? "judgment", status: "applied", why: pasted ? "brief pasted and submitted" : "the session started but the brief wasn't pasted", evidence: `brief: ${brief}`,
  });
  db.run("INSERT INTO spawned (name, at, actor, repo, worktree, branch, base, brief, project, model, provider, workspace, surface, pasted, ledger_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [name, now, ctx.actor, repo, worktree, branch, base, brief, project, model, d.provider.id, s.workspace, s.surface, pasted ? 1 : 0, row.id]);
  logEvent(db, ctx, {}, `spawned ${name} (${s.workspace}) in ${worktree}`);
  const out = { name, repo, worktree, branch, base, brief, project, model, workspace: s.workspace, surface: s.surface, pasted, ledger: row.id };
  return { ...out, compact: [`spawned ${name}: ${s.workspace} ${s.surface}, ${worktree} on ${branch}`, pasted ? `brief pasted (${brief})` : `brief NOT pasted: the CLI didn't show its prompt in ${d.readyS}s; paste it: cmux paste --surface ${s.surface} --submit - < ${brief}`, `ledger D${row.id}`].join("\n") };
}

export function list(db: Database) {
  ensure(db);
  return db.query<any, []>("SELECT s.*, p.state FROM spawned s LEFT JOIN panes p ON p.name = s.name ORDER BY s.at DESC").all();
}

export async function handle(): Promise<Response | null> { return null; }

export const COMMANDS: Command[] = [
  {
    name: "spawn", tool: "spawn", write: true,
    summary: "Start an agent pane: a git worktree under spawn.worktrees_root, a new session running spawn.command (cmux), the brief pasted once the CLI is ready, the pane registered in the fleet with its project and brief, a ledger row. Refuses a folder the agent CLI doesn't trust instead of prompting.",
    props: {
      name: { type: "string", description: "the pane name (also its worktree folder; branch feat/<name>)" },
      repo: { type: "string", description: "the checkout to branch from: a path, or a name in spawn.repos" },
      brief: { type: "string", description: "the brief file, pasted as the first message" },
      model: { type: "string", description: "the model ({model} in spawn.command; default spawn.model)" },
      window: { type: "string", description: "the cmux window for the new workspace (default: the caller's)" },
      project: { type: "string", description: "the project id the pane is tagged with" },
      branch: { type: "string", description: "the branch (default feat/<name>)" },
      base: { type: "string", description: "what it branches from (default origin's HEAD)" },
      basis: { type: "string", description: "the ledger basis: owner[:\"words\"], grant:<name>, default, judgment" },
    },
    required: ["name", "repo", "brief"], positional: ["name"],
    run: (db, a, ctx) => spawnAgent(db, ctx, a),
  },
  {
    name: "spawn.list", tool: "spawn_list", summary: "Panes started with chaos spawn: name, worktree, branch, brief, project, session and whether the brief was pasted.", props: {},
    run: (db) => {
      const rows = list(db);
      return { spawned: rows, compact: rows.length ? rows.map((r) => `${r.name}  ${r.state ?? "gone"}  ${r.workspace}  ${r.branch}  ${r.project ?? "-"}  brief ${r.brief}${r.pasted ? "" : " (not pasted)"}`).join("\n") : "nothing spawned yet" };
    },
  },
];
