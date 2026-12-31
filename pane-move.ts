// Pane move (docs/pane-move.md): `chaos move <pane> --to <machine>` continues a running agent session on another
// machine: the same session id, transcript and pane name, at the same path. Five steps, each idempotent and each
// with a ledger row: checkpoint (the pane writes its handoff and stops at a clean point), sync (git bundle + patch
// + untracked files into a worktree at the same path, then the transcript), start (the machine's session host runs
// `claude --resume`), verify (the session is up and answers), switch (a cmux tab attached to it, the board's pane
// row pointed there, the old tab closed). Nothing is closed on the laptop until verify passes; a failure stops the
// target session and leaves the source pane as it was. Checks come first and change nothing; --dry-run stops there.
import type { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { basename, dirname } from "node:path";
import type { Command } from "./api";
import { BoardError, logEvent, type Ctx } from "./store";
import { getSetting } from "./settings";
import { CONFIG } from "./config";
import { nowS } from "./clock";
import * as ledger from "./decisions";
import { hostFor, machines, shq, sshRemote, type Handle, type Out, type Remote, type SessionHost } from "./session-hosts";

// ---- the store ----

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS pane_moves (id INTEGER PRIMARY KEY, pane TEXT NOT NULL, machine TEXT NOT NULL, host TEXT NOT NULL,
    session_id TEXT NOT NULL, cwd TEXT NOT NULL, top TEXT NOT NULL, repo TEXT NOT NULL, branch TEXT NOT NULL, head TEXT NOT NULL,
    digest TEXT NOT NULL DEFAULT '', transcript TEXT NOT NULL, transcript_size INTEGER NOT NULL DEFAULT 0, handle TEXT NOT NULL DEFAULT '',
    rc_url TEXT NOT NULL DEFAULT '', old_surface TEXT NOT NULL, new_surface TEXT NOT NULL DEFAULT '', step TEXT NOT NULL,
    status TEXT NOT NULL, made_worktree INTEGER NOT NULL DEFAULT 0, brief_at INTEGER, ready_at INTEGER, force INTEGER NOT NULL DEFAULT 0,
    note TEXT NOT NULL DEFAULT '', actor TEXT NOT NULL, ledger_id INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, lock_at INTEGER)`);
}

/** The next step a move runs; "done" once it has switched. */
export const STEPS = ["checkpoint", "sync", "start", "verify", "switch", "done"] as const;
type Step = (typeof STEPS)[number];
/** running: a step is next; waiting: for the pane's ready mark; moved: on the target; the rest have ended. */
type Status = "running" | "waiting" | "moved" | "failed" | "rolled back" | "cancelled" | "ended";
const OPEN: Status[] = ["running", "waiting", "moved"];

export interface Move {
  id: number; pane: string; machine: string; host: string; session_id: string; cwd: string; top: string; repo: string; branch: string; head: string;
  digest: string; transcript: string; transcript_size: number; handle: string; rc_url: string; old_surface: string; new_surface: string;
  step: Step; status: Status; made_worktree: number; brief_at: number | null; ready_at: number | null; force: number; note: string; actor: string;
  ledger_id: number | null; created_at: number; updated_at: number; lock_at: number | null;
}

export function openMove(db: Database, pane: string): Move | null {
  ensure(db);
  return db.query<Move, [string]>(`SELECT * FROM pane_moves WHERE pane = ? AND status IN ('running','waiting','moved') ORDER BY id DESC LIMIT 1`).get(pane) ?? null;
}
const getMove = (db: Database, id: number) => db.query<Move, [number]>("SELECT * FROM pane_moves WHERE id = ?").get(id)!;
function patch(db: Database, id: number, f: Partial<Move>) {
  const keys = Object.keys(f);
  db.run(`UPDATE pane_moves SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated_at = ? WHERE id = ?`, [...keys.map((k) => (f as any)[k]), nowS(), id]);
}
const handleOf = (m: Move): Handle => ({ host: m.host, machine: m.machine, id: m.handle });

// ---- ports (tests swap them) ----

export interface PaneFacts { cwd: string; status: string; transcript: string | null; childShells: number; flags: string[] }
export interface TargetFacts {
  reachable: boolean; claude: string | null; host: boolean; loggedIn: boolean | null; repo: boolean;
  path: "absent" | "same" | "other" | "dirty" | "unwritable"; trusted: boolean | null; home: string;
}
export interface Deps {
  remote(machine: string): Remote;
  host(remote: Remote): SessionHost;
  /** The path a laptop path has on the target. The same path in a real move (docs/pane-move.md); tests map it. */
  targetPath(p: string): string;
  pane(pid: number, sessionId: string): Promise<PaneFacts>;
  probe(r: Remote, h: SessionHost, at: { path: string; repo: string; head: string }): Promise<TargetFacts>;
  /** Running fleetq jobs labelled pane=<name>. */
  jobs(pane: string): Promise<number>;
  deliver(db: Database, ctx: Ctx, pane: string, text: string): Promise<unknown>;
  cmux: { openAttach(oldSurface: string, title: string, argv: string[]): Promise<string | null>; close(surface: string): Promise<boolean> };
  local(argv: string[], o?: { cwd?: string; stdin?: string }): Promise<Out>;
  sleep(ms: number): Promise<void>;
  verifyS: number;
}

export async function local(argv: string[], o: { cwd?: string; stdin?: string } = {}): Promise<Out> {
  const p = Bun.spawn(argv, { cwd: o.cwd, stdout: "pipe", stderr: "pipe", stdin: o.stdin == null ? "ignore" : new Blob([o.stdin]) });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

/** The transcript of a session: <claude dir>/projects/<encoded cwd>/<id>.jsonl, in whichever project folder holds it. */
export function transcriptOf(claudeDir: string, sid: string): string | null {
  const dir = `${claudeDir}/projects`;
  if (!existsSync(dir)) return null;
  for (const d of readdirSync(dir)) if (existsSync(`${dir}/${d}/${sid}.jsonl`)) return `${dir}/${d}/${sid}.jsonl`;
  return null;
}

async function realPane(pid: number, sid: string): Promise<PaneFacts> {
  let cwd = "", status = "";
  try { const s = JSON.parse(readFileSync(`${CONFIG.claudeDir}/sessions/${pid}.json`, "utf8")); if (s.sessionId === sid) { cwd = s.cwd ?? ""; status = s.status ?? ""; } } catch {}
  // A Bash tool shell is a child of the agent's process that sources its shell snapshot.
  const ps = (await local(["ps", "-A", "-o", "pid=,ppid=,command="])).out.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter(Boolean) as RegExpExecArray[];
  const childShells = ps.filter((m) => Number(m[2]) === pid && /shell-snapshots\/snapshot-/.test(m[3])).length;
  const self = ps.find((m) => Number(m[1]) === pid)?.[3] ?? "";
  const flags = [...new Set(self.split(/\s+/).filter((w) => /^--[a-z][\w-]*$/.test(w)))]; // flag names only, never their values
  return { cwd, status, transcript: transcriptOf(CONFIG.claudeDir, sid), childShells, flags };
}

// Claude Code's folder trust, as measured: a git worktree is trusted when its own folder is, or (a linked worktree)
// when its main checkout is; a trusted parent folder doesn't carry over to a git checkout. Only the trust flags are read.
const PY_TRUST = `import json,os,sys
try: projects=json.load(open(os.path.expanduser("~/.claude.json"))).get("projects",{})
except Exception: print("trusted=unknown"); sys.exit()
ok=any(projects.get(os.path.abspath(p),{}).get("hasTrustDialogAccepted") is True for p in sys.argv[1:])
print("trusted=%d" % ok)`;

/** What the target has: Claude Code, the session host, a login (checked where the session will run), the clone, the path, folder trust. Only flags are read: no credential, no setting value. */
export async function realProbe(r: Remote, h: SessionHost, at: { path: string; repo: string; head: string }): Promise<TargetFacts> {
  const P = shq(at.path), R = shq(at.repo), H = shq(at.head);
  const script = [
    `echo "home=$HOME"`,
    `echo "claude=$(claude --version 2>/dev/null | head -1)"`,
    `if ${h.installed}; then echo host=1; else echo host=0; fi`,
    `if git -C ${R} rev-parse --git-dir >/dev/null 2>&1; then echo repo=1; else echo repo=0; fi`,
    `if [ -e ${P} ]; then if [ "$(git -C ${P} rev-parse HEAD 2>/dev/null)" = ${H} ]; then if [ -z "$(git -C ${P} status --porcelain 2>/dev/null)" ]; then echo path=same; else echo path=dirty; fi; else echo path=other; fi`,
    `else d=${P}; while [ ! -e "$d" ]; do d=$(dirname "$d"); done; if [ -w "$d" ]; then echo path=absent; else echo path=unwritable; fi; fi`,
    `python3 -c ${shq(PY_TRUST)} ${P} ${R} 2>/dev/null || echo trusted=unknown`,
  ].join("\n");
  const o = await r.run(script);
  const kv = Object.fromEntries(o.out.split("\n").map((l) => /^(\w+)=(.*)$/.exec(l)).filter(Boolean).map((m) => [m![1], m![2]]));
  if (o.code !== 0 && !kv.home) return { reachable: false, claude: null, host: false, loggedIn: null, repo: false, path: "unwritable", trusted: null, home: "" };
  let loggedIn: boolean | null = null;
  if (kv.claude && kv.host === "1") {
    const a = await h.inContext(`claude auth status --json | python3 -c 'import sys,json; print("loggedIn=%s" % json.load(sys.stdin).get("loggedIn"))'`);
    loggedIn = /loggedIn=True/.test(a.out) ? true : /loggedIn=False/.test(a.out) ? false : null;
  }
  return {
    reachable: true, claude: kv.claude || null, host: kv.host === "1", loggedIn, repo: kv.repo === "1",
    path: (kv.path as TargetFacts["path"]) || "unwritable", trusted: kv.trusted === "1" ? true : kv.trusted === "0" ? false : null, home: kv.home ?? "",
  };
}

async function realJobs(pane: string): Promise<number> {
  try {
    const { snapshot } = await import("./compute");
    const s = await snapshot({ probe: false });
    return s.hosts.flatMap((h) => h.jobs).filter((j) => j.pane === pane).length;
  } catch { return 0; }
}

async function realDeliver(db: Database, ctx: Ctx, pane: string, text: string) {
  const { submitReply } = await import("./submit");
  const sid = db.query<{ session_id: string | null }, [string]>("SELECT session_id FROM panes WHERE name = ?").get(pane)?.session_id ?? null;
  return submitReply(db, ctx, { pane, session_id: sid }, text, "move brief", `move:${pane}`);
}

const realCmux: Deps["cmux"] = {
  async openAttach(oldSurface, title, argv) {
    const { sh } = await import("./importer");
    const tree = async () => { try { return JSON.parse(await sh(["cmux", "tree", "--all", "--json", "--id-format", "both"])); } catch { return null; } };
    const t = await tree();
    let pane: string | null = null, workspace: string | null = null;
    for (const w of t?.windows ?? []) for (const ws of w.workspaces ?? []) for (const p of ws.panes ?? [])
      if ((p.surfaces ?? []).some((s: any) => s.id === oldSurface || s.ref === oldSurface)) { pane = p.id ?? p.ref; workspace = ws.id ?? ws.ref; }
    const cmd = argv.map(shq).join(" ");
    const out = await sh(["cmux", "new-surface", ...(pane ? ["--pane", pane] : []), ...(workspace ? ["--workspace", workspace] : []), "--command", cmd, "--focus", "false"]);
    const ref = /surface:\d+/.exec(out)?.[0];
    if (!ref) return null;
    await sh(["cmux", "rename-tab", "--surface", ref, title]);
    for (const w of (await tree())?.windows ?? []) for (const ws of w.workspaces ?? []) for (const p of ws.panes ?? []) for (const s of p.surfaces ?? []) if (s.ref === ref) return s.id ?? ref;
    return ref;
  },
  async close(surface) { const { cmux } = await import("./jump"); return cmux.run(["cmux", "close-surface", "--surface", surface]); },
};

export function defaults(db: Database): Deps {
  const map = machines();
  return {
    remote: (m) => { if (!map[m]) throw new BoardError(`${m} isn't a machine the board reaches`, "not_found", `one of: ${Object.keys(map).join(", ") || "(none: set compute.host_ssh)"}`); return sshRemote(m, map[m]); },
    host: (r) => hostFor(db, r), targetPath: (p) => p, pane: realPane, probe: realProbe, jobs: realJobs, deliver: realDeliver,
    cmux: realCmux, local, sleep: (ms) => Bun.sleep(ms), verifyS: 90,
  };
}

// ---- git: what moves the worktree ----

/** One line per file state, hashed: HEAD, the diff against it, the untracked files and their contents. Same on both machines. */
export const DIGEST = `{ git rev-parse HEAD; git diff HEAD --binary; git ls-files -o --exclude-standard; git ls-files -o --exclude-standard | git hash-object --stdin-paths; } | git hash-object --stdin`;

export interface GitState { top: string; repo: string; branch: string; head: string; changed: number; untracked: number; digest: string }

export async function gitState(cwd: string, run = local): Promise<GitState | null> {
  const g = async (...a: string[]) => { const r = await run(["git", "-C", cwd, ...a]); return r.code === 0 ? r.out.trim() : null; };
  const top = await g("rev-parse", "--show-toplevel");
  if (!top) return null;
  const common = await g("rev-parse", "--path-format=absolute", "--git-common-dir");
  const head = await g("rev-parse", "HEAD");
  if (!common || !head) return null;
  const branch = (await g("symbolic-ref", "--short", "-q", "HEAD")) ?? "";
  const changed = ((await g("diff", "HEAD", "--name-only")) ?? "").split("\n").filter(Boolean).length;
  const untracked = ((await g("ls-files", "-o", "--exclude-standard")) ?? "").split("\n").filter(Boolean).length;
  const digest = (await run(["bash", "-c", DIGEST], { cwd: top })).out.trim();
  return { top, repo: basename(common) === ".git" ? dirname(common) : common, branch, head, changed, untracked, digest };
}

/** Commits the target lacks: HEAD minus every ref tip the target has that this clone knows too. */
async function missingRevs(top: string, tips: string[], run = local): Promise<{ stdin: string; commits: number }> {
  const check = tips.length ? (await run(["git", "-C", top, "cat-file", "--batch-check"], { stdin: tips.join("\n") + "\n" })).out : "";
  const known = check.split("\n").map((l) => l.split(" ")).filter((w) => w[1] === "commit").map((w) => w[0]);
  const stdin = ["HEAD", ...known.map((s) => `^${s}`)].join("\n") + "\n";
  const n = Number((await run(["git", "-C", top, "rev-list", "--count", "--stdin"], { stdin })).out.trim()) || 0;
  return { stdin, commits: n };
}

/** The bundle, the staged and unstaged patches and the untracked files, in one tar the target unpacks (inbox.tar in the returned folder). */
export async function packWorktree(top: string, tips: string[], run = local): Promise<{ dir: string; tar: string; commits: number }> {
  const dir = mkdtempSync(`${tmpdir()}/chaos-move-`);
  const { stdin, commits } = await missingRevs(top, tips, run);
  if (commits > 0) {
    const b = await run(["git", "-C", top, "bundle", "create", `${dir}/b.bundle`, "--stdin"], { stdin });
    if (b.code !== 0) throw new Error(`git bundle failed: ${b.err.trim().split("\n")[0]}`);
  }
  // Staged and unstaged changes travel apart, so each lands where it was (the index, or the files only).
  const p = await run(["bash", "-c", `git diff --cached --binary > ${shq(`${dir}/s.diff`)} && git diff --binary > ${shq(`${dir}/p.diff`)} && git ls-files -o --exclude-standard -z > ${shq(`${dir}/u.list`)} && if [ -s ${shq(`${dir}/u.list`)} ]; then tar -cf ${shq(`${dir}/u.tar`)} --null -T ${shq(`${dir}/u.list`)}; fi && rm -f ${shq(`${dir}/u.list`)}`], { cwd: top });
  if (p.code !== 0) throw new Error(`packing the worktree failed: ${p.err.trim().split("\n")[0]}`);
  const t = await run(["bash", "-c", `tar -cf inbox.tar $(ls | grep -v '^inbox.tar$')`], { cwd: dir });
  if (t.code !== 0) throw new Error(`packing the worktree failed: ${t.err.trim().split("\n")[0]}`);
  return { dir, tar: `${dir}/inbox.tar`, commits };
}

/** The target's half: unpack, fetch the commits, add the worktree at the path (or keep one already there at HEAD), apply the rest. Prints made=0|1 and the digest. */
export function applyScript(o: { repo: string; path: string; branch: string; head: string }): string {
  const R = shq(o.repo), P = shq(o.path), H = shq(o.head), B = shq(o.branch);
  return [
    `set -e; I=$(mktemp -d); trap 'rm -rf "$I"' EXIT; tar -xf - -C "$I"`,
    `if [ -e ${R} ]; then`,
    `  if [ -f "$I/b.bundle" ]; then git -C ${R} bundle unbundle "$I/b.bundle" >/dev/null; fi`,
    `  git -C ${R} cat-file -e ${H}^{commit} || { echo "the target clone doesn't have ${o.head.slice(0, 8)}" >&2; exit 3; }`,
    `fi`,
    `made=0`,
    `if [ -e ${P} ]; then`,
    `  [ "$(git -C ${P} rev-parse HEAD)" = ${H} ] || { echo "${o.path} is there at another commit" >&2; exit 3; }`,
    `  [ -z "$(git -C ${P} status --porcelain)" ] || { echo "${o.path} is there with changes of its own" >&2; exit 3; }`,
    `else`,
    `  mkdir -p "$(dirname ${P})"`,
    o.repo === o.path
      ? `  git init -q ${P} && if [ -f "$I/b.bundle" ]; then git -C ${P} bundle unbundle "$I/b.bundle" >/dev/null; fi && git -C ${P} checkout -q ${o.branch ? `-B ${B}` : "--detach"} ${H}`
      : o.branch
      ? `  if git -C ${R} show-ref --verify -q refs/heads/${B}; then [ "$(git -C ${R} rev-parse refs/heads/${B})" = ${H} ] || { echo "branch ${o.branch} there is at another commit" >&2; exit 3; }; git -C ${R} worktree add -q ${P} ${B}; else git -C ${R} worktree add -q -b ${B} ${P} ${H}; fi`
      : `  git -C ${R} worktree add -q --detach ${P} ${H}`,
    `  made=1`,
    `fi`,
    `echo "made=$made"`,
    `if [ -s "$I/s.diff" ]; then git -C ${P} apply --index --binary "$I/s.diff"; fi`,
    `if [ -s "$I/p.diff" ]; then git -C ${P} apply --binary "$I/p.diff"; fi`,
    `if [ -s "$I/u.tar" ]; then tar -xf "$I/u.tar" -C ${P}; fi`,
    `cd ${P} && echo "digest=$(${DIGEST})"`,
  ].join("\n");
}

// ---- checks ----

interface Check { ok: boolean; what: string; fix?: string; forceable?: boolean }

function role(ctx: Ctx) {
  if (ctx.role !== "owner" && ctx.role !== "master")
    throw new BoardError("moving a pane is the owner's or the master's call", "forbidden", "ask the master: chaos move <pane> --to <machine>");
}

/** An argv as one line a person can paste into a shell. */
export const shellLine = (argv: string[]) => argv.map((w) => (/^[\w@%+=:,./-]+$/.test(w) ? w : shq(w))).join(" ");

interface Plan {
  pane: { name: string; surface: string; session_id: string; pid: number; state: string };
  facts: PaneFacts; git: GitState | null; machine: string; remote: Remote; host: SessionHost; target: TargetFacts | null;
  path: string; repo: string; checks: Check[];
}

async function plan(db: Database, ctx: Ctx, paneName: string, machine: string, d: Deps): Promise<Plan> {
  const checks: Check[] = [];
  const c = (ok: boolean, what: string, fix?: string, forceable?: boolean) => { checks.push({ ok, what, fix, forceable }); return ok; };
  const p = db.query<{ name: string; surface: string; session_id: string | null; pid: number | null; state: string }, [string]>(
    "SELECT name, surface, session_id, pid, state FROM panes WHERE name = ?").get(paneName);
  if (!p) throw new BoardError(`no pane named ${paneName}`, "not_found", "chaos panes lists them");
  if (openMove(db, paneName)?.status === "moved") throw new BoardError(`${paneName} is already on ${openMove(db, paneName)!.machine}`, "conflict", `chaos move status ${paneName}`);
  const { masterSurface } = await import("./jump");
  const master = masterSurface();
  if (master && (p.surface === master)) throw new BoardError(`${paneName} is the master pane: it stays where the owner works`, "forbidden", "move another pane");
  if (ctx.actor === `cli:${paneName}` || ctx.actor === `mcp:${paneName}`) throw new BoardError("a pane doesn't move itself", "forbidden", "the master or the owner moves it");
  const remote = d.remote(machine);
  const host = d.host(remote);
  c(p.state !== "gone" && !!p.session_id && !!p.pid, `${paneName} is live here with a session`, "only a live pane on this machine moves");
  const facts = p.session_id && p.pid ? await d.pane(p.pid, p.session_id) : { cwd: "", status: "", transcript: null, childShells: 0, flags: [] };
  c(!!facts.cwd, "its session file names its folder", "the pane's session file is missing: is it still running?");
  c(!!facts.transcript, "its transcript is on this machine", "no transcript for that session under the Claude folder");
  const git = facts.cwd ? await gitState(facts.cwd, d.local) : null;
  c(!!git, "its folder is a git worktree with a commit", "only a pane in a git worktree moves (docs/pane-move.md)");
  const path = git ? d.targetPath(git.top) : "", repo = git ? d.targetPath(git.repo) : "";
  const target = git ? await d.probe(remote, host, { path, repo, head: git.head }) : null;
  if (target) {
    if (c(target.reachable, `${machine} answers over ssh`, `check ${machine} is up and on the network`)) {
      c(!!target.claude, `Claude Code is installed on ${machine}${target.claude ? ` (${target.claude})` : ""}`, `install Claude Code on ${machine} yourself, then log in there`);
      c(target.host, `${host.id} is installed on ${machine}`, `install ${host.id} on ${machine}, or set machines.session_host`);
      if (target.claude && target.host) c(target.loggedIn === true, `Claude Code is logged in on ${machine} (checked inside ${host.id})`, `log in to Claude Code on ${machine} yourself (at its screen, so the login reaches its keychain); the board never copies a login`);
      const main = git!.repo === git!.top; // a main checkout moves whole: the target gets a new clone at the path
      c(target.repo || (main && target.path === "absent"), `${machine} has the clone at ${repo}${main && !target.repo ? " (made from the bundle)" : ""}`, `clone the repo at ${repo} on ${machine}`);
      c(target.path === "absent" || target.path === "same", `${path} on ${machine} is free (or the same commit, clean)`,
        target.path === "unwritable" ? `${path} can't be made on ${machine}${target.home ? ` (its home is ${target.home})` : ""}: a move needs the same path` : `${path} on ${machine} is there with other work: look at it there first`);
      c(target.trusted === true, `${path} is a trusted folder for Claude Code on ${machine}`, `open claude once in ${main ? path : repo} on ${machine} and accept the trust prompt (a worktree takes its main checkout's trust)`);
    }
  }
  const jobs = await d.jobs(paneName);
  c(facts.childShells === 0, `no background shell runs in ${paneName}`, `${facts.childShells} background shell(s) run in ${paneName}: let them finish or stop them`, true);
  c(jobs === 0, `no fleetq job of ${paneName}'s is running`, `${jobs} fleetq job(s) labelled pane=${paneName} run: let them finish`, true);
  return { pane: { name: p.name, surface: p.surface, session_id: p.session_id ?? "", pid: p.pid ?? 0, state: p.state }, facts, git, machine, remote, host, target, path, repo, checks };
}

const refusals = (pl: Plan, force: boolean) => pl.checks.filter((x) => !x.ok && !(force && x.forceable));

// ---- the steps ----

const LEDGER = (m: Move, step: string, chosen: string, evidence = "") => ({
  kind: "panes", project: "all", title: `pane-move: ${m.pane} → ${m.machine}: ${step}`, recommended: "the move's plan (docs/pane-move.md)", chosen, basis: "judgment", status: "applied",
  evidence: [m.ledger_id ? `part of D${m.ledger_id}` : "", evidence].filter(Boolean).join("; "),
});

function checkpointBrief(db: Database, m: Move, by: string): string {
  const dir = String(getSetting(db, "panes.handoff_dir") ?? "");
  const day = new Date().toISOString().slice(0, 10);
  return [
    `[Chaos Board] Move requested by ${by}: this session continues on ${m.machine} (same folder, same conversation).`,
    `1. Write your handoff note${dir ? ` to ${dir}/${day}-${m.pane}.md` : ""}: state, what's done, next steps.`,
    `2. Finish or stop background shells and subagents; leave no fleetq job of yours running.`,
    `3. Commit work in progress locally (don't push). Uncommitted changes move too.`,
    `4. Run: chaos move ready ${m.pane}`,
    `5. Then stop and wait. The board resumes you on ${m.machine}.`,
  ].join("\n");
}

function movedNotice(m: Move): string {
  return `[Chaos Board] You were moved from ${hostname().split(".")[0]} to ${m.machine}: same folder (${m.cwd}), same conversation. Background shells from before the move are gone. The chaos CLI isn't on this machine: send reports and ledger rows to the master. Reply with one line, moved-ok, then continue from your handoff.`;
}

async function stepSync(db: Database, m: Move, d: Deps): Promise<string> {
  const r = d.remote(m.machine);
  const repo = d.targetPath(m.repo);
  const tips = (await r.run(`git -C ${shq(repo)} for-each-ref --format='%(objectname)' | sort -u`)).out.split("\n").filter((l) => /^[0-9a-f]{40}$/.test(l));
  const pk = await packWorktree(m.top, tips, d.local);
  try {
    const path = d.targetPath(m.top);
    const a = await r.run(applyScript({ repo, path, branch: m.branch, head: m.head }), Bun.file(pk.tar));
    const made = /made=1/.test(a.out);
    if (made) patch(db, m.id, { made_worktree: 1 });
    if (a.code !== 0) throw new Error(`the worktree didn't land on ${m.machine}: ${(a.err || a.out).trim().split("\n").pop()}`);
    const digest = /digest=(\w+)/.exec(a.out)?.[1] ?? "";
    if (digest !== m.digest) throw new Error(`the worktree on ${m.machine} doesn't match this one (digest ${digest.slice(0, 8)} ≠ ${m.digest.slice(0, 8)})`);
  } finally { rmSync(pk.dir, { recursive: true, force: true }); }
  // The transcript and its sidecar folder (large tool outputs, subagent transcripts): conversation data only.
  const dir = dirname(m.transcript), sid = m.session_id;
  const size = statSync(m.transcript).size;
  const parts = [`${sid}.jsonl`, ...(existsSync(`${dir}/${sid}`) ? [sid] : [])];
  const tar = await d.local(["bash", "-c", `tar -cf - ${parts.map(shq).join(" ")} > ${shq(`${tmpdir()}/chaos-move-${m.id}.tar`)}`], { cwd: dir });
  if (tar.code !== 0) throw new Error(`packing the transcript failed: ${tar.err.trim()}`);
  const tf = `${tmpdir()}/chaos-move-${m.id}.tar`;
  try {
    const dest = `"$HOME/.claude/projects/"${shq(basename(dir))}`;
    const t = await r.run(`mkdir -p ${dest} && tar -xf - -C ${dest} && wc -c < ${dest}/${shq(`${sid}.jsonl`)}`, Bun.file(tf));
    if (t.code !== 0 || Number(t.out.trim()) !== size) throw new Error(`the transcript didn't land whole on ${m.machine}`);
  } finally { rmSync(tf, { force: true }); }
  patch(db, m.id, { transcript_size: size });
  return `worktree ${m.head.slice(0, 8)} (${m.branch || "detached"}) at ${d.targetPath(m.top)}, digest ${m.digest.slice(0, 8)}; transcript ${size} bytes`;
}

function claudeCommand(m: Move) {
  return `claude --resume ${shq(m.session_id)} --name ${shq(m.pane)} --remote-control ${shq(m.pane)}`;
}

/** The target's live session for this id: its status and Remote Control id, from its session file (no screen read). */
async function targetSession(r: Remote, sid: string): Promise<{ status: string; bridge: string } | null> {
  const py = `import json,glob,os
for f in glob.glob(os.path.expanduser("~/.claude/sessions/*.json")):
  try: d=json.load(open(f))
  except Exception: continue
  if d.get("sessionId")==${JSON.stringify(sid)}: print("status=%s bridge=%s" % (d.get("status") or "", d.get("bridgeSessionId") or ""))`;
  const o = await r.run(`python3 -c ${shq(py)}`);
  const m = /status=(\S*) bridge=(\S*)/.exec(o.out);
  return m ? { status: m[1], bridge: m[2] } : null;
}

async function assistantLines(r: Remote, m: Move): Promise<number> {
  const o = await r.run(`grep -c '"type":"assistant"' "$HOME/.claude/projects/"${shq(basename(dirname(m.transcript)))}/${shq(`${m.session_id}.jsonl`)} || true`);
  return Number(o.out.trim()) || 0;
}

async function stepVerify(db: Database, m: Move, d: Deps): Promise<string> {
  const r = d.remote(m.machine), h = d.host(r), hd = handleOf(m);
  let s: Awaited<ReturnType<typeof targetSession>> = null;
  const deadline = Date.now() + d.verifyS * 1000;
  for (;;) {
    if (!(await h.alive(hd))) throw new Error(`the session on ${m.machine} exited`);
    s = await targetSession(r, m.session_id);
    if (s?.status === "idle" || Date.now() >= deadline) break;
    await d.sleep(2000);
  }
  if (s?.status !== "idle") throw new Error(s ? `the session on ${m.machine} isn't at its prompt (${s.status || "no status"}): a trust prompt or a dialog?` : `no session ${m.session_id.slice(0, 8)} showed up on ${m.machine} in ${d.verifyS}s`);
  const before = await assistantLines(r, m);
  if (!(await h.send(hd, movedNotice(m)))) throw new Error(`the move notice couldn't be sent to the session on ${m.machine}`);
  let answered = false;
  for (const until = Date.now() + d.verifyS * 1000; !(answered = (await assistantLines(r, m)) > before) && Date.now() < until;) await d.sleep(2000);
  if (!answered) throw new Error(`the session on ${m.machine} didn't answer the move notice`);
  const again = await targetSession(r, m.session_id);
  const rc = again?.bridge || s.bridge;
  const url = rc ? `https://claude.ai/code/${rc}` : "";
  patch(db, m.id, { rc_url: url });
  return `session ${m.session_id.slice(0, 8)} answered on ${m.machine}${url ? `; Remote Control ${url}` : "; no Remote Control link"}`;
}

async function stepSwitch(db: Database, m: Move, d: Deps): Promise<string> {
  const size = statSync(m.transcript).size;
  if (size !== m.transcript_size) throw new Error(`the session here moved on after the sync (${m.transcript_size} → ${size} bytes): the copy on ${m.machine} is stale`);
  const h = d.host(d.remote(m.machine));
  const argv = h.attachCommand(handleOf(m));
  const surface = await d.cmux.openAttach(m.old_surface, m.pane, argv);
  db.run("UPDATE panes SET surface = COALESCE(?, surface), pid = NULL, seen_at = ? WHERE name = ?", [surface, nowS(), m.pane]);
  patch(db, m.id, { new_surface: surface ?? "" });
  const closed = surface ? await d.cmux.close(m.old_surface) : false;
  return surface ? `cmux tab ${surface} attached${closed ? "; the old tab is closed" : "; the old tab didn't close: close it yourself"}`
    : `no cmux tab opened: the old tab stays open; attach with chaos move attach ${m.pane}, then close the old tab`;
}

/** Undo what a failed step left, never touching the laptop's worktree or session. */
async function rollBack(db: Database, ctx: Ctx, m: Move, d: Deps, why: string) {
  const r = d.remote(m.machine);
  const did: string[] = [];
  if (m.handle) { try { await d.host(r).stop(handleOf(m)); did.push(`stopped ${m.handle} on ${m.machine}`); } catch {} }
  if (m.step === "sync" && m.made_worktree && m.repo !== m.top) {
    const o = await r.run(`git -C ${shq(d.targetPath(m.repo))} worktree remove --force ${shq(d.targetPath(m.top))}`);
    if (o.code === 0) did.push(`removed the worktree it made on ${m.machine}`);
  }
  patch(db, m.id, { status: "rolled back", note: why, lock_at: null });
  ledger.decide(db, ctx, { ...LEDGER(m, "rolled back", did.join("; ") || "nothing to undo"), why, status: "applied" });
  if (m.ledger_id) ledger.finish(db, ctx, m.ledger_id, { status: "held", chosen: `rolled back at ${m.step}`, why, evidence: did.join("; ") });
  logEvent(db, ctx, {}, `move ${m.pane} → ${m.machine} rolled back at ${m.step}: ${why}`);
}

/** Run the move's next steps until it is done, waits for the pane, or fails. One runner at a time per move. */
export async function advance(db: Database, ctx: Ctx, id: number, d: Deps): Promise<Move> {
  const now = nowS();
  const claim = db.run("UPDATE pane_moves SET lock_at = ? WHERE id = ? AND status IN ('running','waiting') AND (lock_at IS NULL OR lock_at < ?)", [now, id, now - 600]);
  if (!claim.changes) return getMove(db, id);
  try {
    for (;;) {
      const m = getMove(db, id);
      if (m.status !== "running" && m.status !== "waiting") return m;
      if (m.step === "checkpoint") {
        if (!m.brief_at && !m.ready_at) {
          try { await d.deliver(db, ctx, m.pane, checkpointBrief(db, m, ctx.actor)); }
          catch (e) { patch(db, id, { status: "waiting", note: `the move brief wasn't delivered (${(e as Error).message}): move again to retry` }); return getMove(db, id); }
          patch(db, id, { brief_at: nowS(), status: "waiting", note: "brief sent; waiting for chaos move ready" });
          ledger.decide(db, ctx, LEDGER(m, "checkpoint", "brief delivered: handoff, stop background work, commit WIP, chaos move ready"));
          return getMove(db, id);
        }
        if (!m.ready_at) return m;
        // Ready: the pane must be at its prompt with nothing running, or the copy would miss its last steps.
        const p = db.query<{ pid: number | null; state: string }, [string]>("SELECT pid, state FROM panes WHERE name = ?").get(m.pane);
        const f = p?.pid ? await d.pane(p.pid, m.session_id) : null;
        if ((f?.status || p?.state) !== "idle") { patch(db, id, { status: "waiting", note: "ready; waiting for the pane to be at its prompt" }); return getMove(db, id); }
        if (!m.force && ((f?.childShells ?? 0) > 0 || (await d.jobs(m.pane)) > 0)) { patch(db, id, { status: "waiting", note: "ready, but background work still runs" }); return getMove(db, id); }
        patch(db, id, { step: "sync", status: "running", note: "" });
        continue;
      }
      if (m.step === "done") { patch(db, id, { status: "moved" }); return getMove(db, id); }
      try {
        let chosen: string;
        if (m.step === "sync") chosen = await stepSync(db, m, d);
        else if (m.step === "start") {
          const h = await d.host(d.remote(m.machine)).start({ name: `chaos-${m.pane}`, cwd: d.targetPath(m.cwd), command: `cd ${shq(d.targetPath(m.cwd))} && ${claudeCommand(m)}` });
          patch(db, id, { handle: h.id });
          chosen = `${m.host} session ${h.id} on ${m.machine}: ${claudeCommand(m)}`;
        } else if (m.step === "verify") chosen = await stepVerify(db, m, d);
        else chosen = await stepSwitch(db, m, d);
        const next = STEPS[STEPS.indexOf(m.step) + 1];
        patch(db, id, { step: next });
        ledger.decide(db, ctx, LEDGER(getMove(db, id), m.step, chosen));
        if (next === "done") {
          const done = getMove(db, id);
          patch(db, id, { status: "moved", note: done.new_surface ? "" : `attach: chaos move attach ${m.pane}` });
          if (m.ledger_id) ledger.finish(db, ctx, m.ledger_id, { status: "applied", chosen: `${m.pane} runs on ${m.machine} (${m.host} ${done.handle})`, evidence: done.rc_url || "no Remote Control link" });
          logEvent(db, ctx, {}, `moved ${m.pane} to ${m.machine}`);
          return getMove(db, id);
        }
      } catch (e) {
        const why = (e as Error).message;
        // A failed switch keeps the target running only when the laptop copy is unchanged: then it stays at switch.
        await rollBack(db, ctx, getMove(db, id), d, why);
        return getMove(db, id);
      }
    }
  } finally { db.run("UPDATE pane_moves SET lock_at = NULL WHERE id = ?", [id]); }
}

// ---- the commands ----

export interface MoveIn { pane?: unknown; to?: unknown; dry_run?: unknown; force?: unknown; no_checkpoint?: unknown; wait_s?: unknown }

function planLines(pl: Plan, m: { machine: string; host: string }, force: boolean, noCheckpoint: boolean) {
  const g = pl.git;
  const out = ["preflight", ...pl.checks.map((x) => `  ${x.ok ? "✓" : force && x.forceable ? "!" : "✗"} ${x.ok ? x.what : `${x.fix}${force && x.forceable ? " (forced)" : ""}`}`)];
  if (pl.facts.flags.length) out.push(`  · source launch flags not carried over (the target's own settings apply): ${pl.facts.flags.join(" ")}`);
  out.push("plan",
    noCheckpoint ? `  1 checkpoint: skipped (--no-checkpoint): ${pl.pane.name} must be at its prompt` : `  1 checkpoint: deliver the move brief to ${pl.pane.name}; wait for chaos move ready ${pl.pane.name} and an idle pane`,
    `  2 sync: ${g ? `${g.head.slice(0, 8)} on ${g.branch || "a detached HEAD"}, ${g.changed} changed and ${g.untracked} untracked file(s) → ${pl.path} on ${m.machine}` : "(no worktree)"}; transcript${pl.facts.transcript ? ` ${statSync(pl.facts.transcript).size} bytes` : ""} → ~/.claude/projects/${pl.facts.transcript ? basename(dirname(pl.facts.transcript)) : "?"}/`,
    `  3 start: ${m.host} session chaos-${pl.pane.name} on ${m.machine}: cd ${pl.facts.cwd ? pl.facts.cwd : "?"} && claude --resume ${pl.pane.session_id.slice(0, 8)}… --name ${pl.pane.name} --remote-control ${pl.pane.name}`,
    `  4 verify: the session shows up idle on ${m.machine} within 90s and answers the move notice; its Remote Control link is read from its session file`,
    `  5 switch: a cmux tab running ${shellLine(pl.host.attachCommand({ host: m.host, machine: m.machine, id: `chaos-${pl.pane.name}` }))}; the pane row points there; the old tab closes`);
  return out;
}

export async function move(db: Database, ctx: Ctx, a: MoveIn, d: Deps = defaults(db)) {
  ensure(db);
  role(ctx);
  const pane = String(a.pane ?? "").trim(), machine = String(a.to ?? "").trim();
  if (!pane || !machine) throw new BoardError("which pane, and to which machine?", "invalid", `chaos move <pane> --to <${Object.keys(machines()).join("|") || "machine"}>`);
  const force = a.force === true || a.force === "true";
  if (force && ctx.role !== "owner") throw new BoardError("--force is the owner's", "forbidden", "let the background work finish, or the owner moves it with --force");
  const noCheckpoint = a.no_checkpoint === true || a.no_checkpoint === "true";
  const dry = a.dry_run === true || a.dry_run === "true";
  const existing = openMove(db, pane);
  if (existing && !dry) {
    if (existing.machine !== machine) throw new BoardError(`${pane} is already moving to ${existing.machine}`, "conflict", `chaos move status ${pane}, or chaos move cancel ${pane}`);
    const m = await advance(db, ctx, existing.id, d);
    return result(m, d);
  }
  const pl = await plan(db, ctx, pane, machine, d);
  const bad = refusals(pl, force);
  const lines = [`move ${pane} → ${machine}${dry ? " (dry run: nothing changed)" : ""}`, ...planLines(pl, { machine, host: pl.host.id }, force, noCheckpoint)];
  if (dry || bad.length) {
    if (!dry) throw new BoardError(`${pane} can't move to ${machine}: ${bad[0].fix}`, "conflict", bad.slice(1).map((x) => x.fix).join("; ") || "fix that, then move again", { compact: lines.join("\n") });
    return { pane, machine, dry_run: true, ok_to_move: bad.length === 0, checks: pl.checks, compact: lines.join("\n") };
  }
  if (noCheckpoint && (pl.facts.status !== "idle")) throw new BoardError(`${pane} isn't at its prompt (${pl.facts.status}): --no-checkpoint needs an idle pane`, "conflict", "drop --no-checkpoint so the pane gets the move brief");
  const g = pl.git!;
  const start = ledger.start(db, ctx, { title: `pane-move: ${pane} → ${machine}`, project: "all", kind: "run", recommended: "checkpoint, sync, start, verify, switch; close the source only after verify", evidence: `session ${pl.pane.session_id}` });
  const now = nowS();
  const r = db.run(`INSERT INTO pane_moves (pane, machine, host, session_id, cwd, top, repo, branch, head, digest, transcript, old_surface, step, status, ready_at, force, actor, ledger_id, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'checkpoint', 'running', ?, ?, ?, ?, ?, ?)`,
    [pane, machine, pl.host.id, pl.pane.session_id, pl.facts.cwd, g.top, g.repo, g.branch, g.head, g.digest, pl.facts.transcript!, pl.pane.surface, noCheckpoint ? now : null, force ? 1 : 0, ctx.actor, start.id, now, now]);
  logEvent(db, ctx, {}, `move ${pane} → ${machine} started (D${start.id})`);
  let m = await advance(db, ctx, Number(r.lastInsertRowid), d);
  const waitS = Math.max(0, Math.min(3600, Number(a.wait_s ?? 0) || 0));
  for (const until = Date.now() + waitS * 1000; m.status === "waiting" && Date.now() < until;) { await d.sleep(5000); m = await advance(db, ctx, m.id, d); }
  return result(m, d);
}

function result(m: Move, d: Deps) {
  const lines = [`move ${m.pane} → ${m.machine}: ${m.status}${m.status === "moved" ? "" : ` at ${m.step}`}${m.note ? ` (${m.note})` : ""}`];
  if (m.status === "waiting") lines.push(`the board finishes it once ${m.pane} runs chaos move ready ${m.pane} and is at its prompt (chaos move status ${m.pane})`);
  if (m.status === "moved") lines.push(...movedLines(m, d));
  return { move: m, compact: lines.join("\n") };
}

function movedLines(m: Move, d: Deps): string[] {
  const attach = shellLine(d.host(d.remote(m.machine)).attachCommand(handleOf(m)));
  return [
    `  attach: chaos move attach ${m.pane}   (${attach})`,
    m.rc_url ? `  phone: ${m.rc_url}  (Remote Control: needs ${m.machine} awake and your account logged in there)` : `  phone: no Remote Control link; any SSH app over Tailscale, then ${m.host} attach`,
  ];
}

export function ready(db: Database, ctx: Ctx, pane: string) {
  ensure(db);
  const m = openMove(db, pane);
  if (!m || m.step !== "checkpoint") throw new BoardError(`no move of ${pane} is waiting for its checkpoint`, "not_found", "chaos move status");
  if (ctx.role !== "owner" && ctx.role !== "master" && ctx.actor !== `cli:${pane}` && ctx.actor !== `mcp:${pane}`)
    throw new BoardError(`only ${pane} itself (or the owner) marks it ready`, "forbidden", `${pane} runs chaos move ready ${pane}`);
  patch(db, m.id, { ready_at: nowS(), note: "ready; the board continues once the pane is at its prompt" });
  logEvent(db, ctx, {}, `${pane} is ready to move to ${m.machine}`);
  return { pane, machine: m.machine, compact: `ready: stop now; the board resumes ${pane} on ${m.machine}` };
}

export async function cancel(db: Database, ctx: Ctx, pane: string, d: Deps = defaults(db)) {
  ensure(db);
  role(ctx);
  const m = openMove(db, pane);
  if (!m) throw new BoardError(`${pane} has no move in progress`, "not_found", "chaos move status");
  if (m.status === "moved") throw new BoardError(`${pane} already runs on ${m.machine}`, "conflict", "moving it back is a new move (not built yet)");
  if (m.handle) await d.host(d.remote(m.machine)).stop(handleOf(m)).catch(() => {});
  patch(db, m.id, { status: "cancelled", note: `cancelled by ${ctx.actor}` });
  if (m.ledger_id) ledger.finish(db, ctx, m.ledger_id, { status: "held", chosen: `cancelled at ${m.step}`, why: `cancelled by ${ctx.actor}` });
  if (m.brief_at) await d.deliver(db, ctx, pane, `[Chaos Board] The move to ${m.machine} is off: carry on here.`).catch(() => {});
  return { pane, compact: `move ${pane} → ${m.machine} cancelled at ${m.step}${m.handle ? `; stopped ${m.handle} there` : ""}` };
}

export async function status(db: Database, ctx: Ctx, a: { pane?: unknown; all?: unknown; tail?: unknown }, d: Deps = defaults(db)) {
  ensure(db);
  const pane = a.pane ? String(a.pane) : null;
  const rows = db.query<Move, []>(`SELECT * FROM pane_moves ORDER BY id DESC LIMIT 50`).all()
    .filter((m) => (pane ? m.pane === pane : a.all === true || OPEN.includes(m.status)));
  const lines: string[] = [];
  for (const m of rows) {
    lines.push(`${m.pane} → ${m.machine}  ${m.status}${m.status === "moved" ? "" : ` at ${m.step}`}  ${m.host} ${m.handle || "-"}  ${new Date(m.updated_at * 1000).toLocaleString()}${m.note ? `  (${m.note})` : ""}`);
    if (m.status === "moved") lines.push(...movedLines(m, d));
  }
  const tail = Number(a.tail ?? 0);
  if (tail > 0 && pane && rows[0]?.handle) {
    if (ctx.role !== "owner") throw new BoardError("--tail shows a session's screen: the owner's", "forbidden", "the owner runs it, or chaos move attach");
    lines.push("", await d.host(d.remote(rows[0].machine)).tail(handleOf(rows[0]), tail));
  }
  return { moves: rows, compact: lines.length ? lines.join("\n") : "no moves" };
}

/** The local argv that attaches this terminal to a moved pane (chaos move attach). */
export function attachArgv(db: Database, pane: string, d: Deps = defaults(db)): string[] {
  const m = openMove(db, pane);
  if (!m?.handle) throw new BoardError(`${pane} hasn't moved to another machine`, "not_found", `it runs here: Open on its Panes row`);
  return d.host(d.remote(m.machine)).attachCommand(handleOf(m));
}

/** For delivery (submit.ts): a moved pane is reached through its session host, not a tab on this machine. */
export function remoteSender(db: Database, pane: string, d?: Deps): ((text: string) => Promise<boolean>) | null {
  let m: Move | null;
  try { m = openMove(db, pane); } catch { return null; }
  if (m?.status !== "moved" || !m.handle) return null;
  const deps = d ?? defaults(db);
  return (text) => deps.host(deps.remote(m!.machine)).send(handleOf(m!), text);
}

/** Mid-move (after the checkpoint), nothing else reaches the source pane: the copy on the target would miss it. */
export function midMove(db: Database, pane: string): Move | null {
  let m: Move | null;
  try { m = openMove(db, pane); } catch { return null; }
  return m && m.status !== "moved" && m.step !== "checkpoint" ? m : null;
}

/** Panes that live on another machine now: the pane sync leaves them alone (importer.ts). */
export function movedNames(db: Database): string[] {
  ensure(db);
  return db.query<{ pane: string }, []>("SELECT pane FROM pane_moves WHERE status = 'moved'").all().map((r) => r.pane);
}

/**
 * The pane sync's turn (importer.ts): move on any move that waits on its pane, and read each moved pane's state on its
 * machine (its session file: status only), at most every 15 s per pane. Returns the moves it set running.
 */
export async function tick(db: Database, d: Deps = defaults(db)) {
  ensure(db);
  const SYS: Ctx = { actor: "system", role: "master", reason: "pane move" };
  // Not awaited by the pane sync: a sync and a verify take minutes, and the move's lock keeps it to one runner.
  const runs = db.query<Move, []>("SELECT * FROM pane_moves WHERE status = 'waiting' AND ready_at IS NOT NULL").all().map((m) => advance(db, SYS, m.id, d).catch(() => getMove(db, m.id)));
  const now = nowS();
  for (const m of db.query<Move, [number]>("SELECT * FROM pane_moves WHERE status = 'moved' AND updated_at < ?").all(now - 15)) {
    const r = d.remote(m.machine), h = d.host(r);
    const alive = await h.alive(handleOf(m)).catch(() => null);
    if (alive === null) continue; // unreachable: keep the last state
    if (!alive) {
      patch(db, m.id, { status: "ended", note: `the session on ${m.machine} ended` });
      db.run("UPDATE panes SET state = 'gone' WHERE name = ?", [m.pane]);
      continue;
    }
    const s = await targetSession(r, m.session_id).catch(() => null);
    db.run("UPDATE panes SET state = ?, seen_at = ?, status_at = ? WHERE name = ?", [s?.status || "idle", now, now * 1000, m.pane]);
    patch(db, m.id, { rc_url: s?.bridge ? `https://claude.ai/code/${s.bridge}` : m.rc_url });
  }
  return runs;
}

export async function handle(): Promise<Response | null> { return null; }

export const COMMANDS: Command[] = [
  {
    name: "move", tool: "move", write: true, noTx: true,
    summary: "Move a running agent pane to another machine (compute.host_ssh) and continue the same session there: checkpoint, sync (git bundle + patch + the transcript), start under the machine's session host, verify, switch the cmux tab; closes nothing here until the new session answers. --dry-run checks and plans only. The owner or the master.",
    props: {
      pane: { type: "string", description: "the pane to move" },
      to: { type: "string", description: "the machine (a compute.host_ssh name)" },
      dry_run: { type: "boolean", description: "check and print the plan; change nothing" },
      force: { type: "boolean", description: "the owner's: move although a background shell or fleetq job of the pane's still runs" },
      no_checkpoint: { type: "boolean", description: "skip the move brief: the pane is idle at its prompt already" },
      wait_s: { type: "integer", description: "wait up to this many seconds for the pane's ready mark (default 0: the board finishes it)" },
    },
    required: ["pane", "to"], positional: ["pane"],
    run: (db, a, ctx) => move(db, ctx, a),
  },
  {
    name: "move.ready", tool: "move_ready", write: true,
    summary: "A pane being moved says it has written its handoff and stopped at a clean point; the board then syncs and resumes it on the target.",
    props: { pane: { type: "string", description: "your pane's name" } }, required: ["pane"], positional: ["pane"],
    run: (db, a, ctx) => ready(db, ctx, String(a.pane)),
  },
  {
    name: "move.status", tool: "move_status",
    summary: "Pane moves: step, machine, session host, the attach command and the Remote Control link. --tail N (the owner) shows a moved session's last lines.",
    props: {
      pane: { type: "string", description: "one pane" },
      all: { type: "boolean", description: "also finished moves" },
      tail: { type: "integer", description: "the owner's: the session's last N lines" },
    },
    positional: ["pane"],
    run: (db, a, ctx) => status(db, ctx, a),
  },
  {
    name: "move.cancel", tool: "move_cancel", write: true, noTx: true,
    summary: "Call off a pane move before it switches: stops a session it started on the target and tells the pane to carry on here.",
    props: { pane: { type: "string", description: "the pane" } }, required: ["pane"], positional: ["pane"],
    run: (db, a, ctx) => cancel(db, ctx, String(a.pane)),
  },
];
