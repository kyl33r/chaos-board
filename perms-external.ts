// The [external] section of the allowlist (docs/permissions.md, "External commands"): rules for every
// command that isn't the board's own (git, ssh, gh …), enforced by `chaos perms hook`, a Claude Code
// PreToolUse hook that sees the command and its working directory.
//
// Allow rules are the control: exact argv patterns, added by the owner at a terminal, each with an expiry
// at most 14 days after it was added; a write is scoped to one repository by its identity (git's common
// directory and its root commit, never the folder's text), and a push also to one remote URL and one
// branch. Deny rules are a tripwire, checked on every segment of a line, even one the hook can't parse.
// A line the hook can't read as one plain command gets no opinion: Claude Code's own rules decide; the
// hook never allows it. Deny beats ask beats allow, across both sections: a `chaos …` segment meets the
// [board] rules, every other segment the [external] rules, and the strongest decision wins.
//
// With the setting perms.edit_hook on, the hook also decides Claude Code's file tools (Edit, Write,
// MultiEdit, NotebookEdit) as the pseudo-command `Edit <path in the repo>`: an `Edit …` allow rule, scoped
// to a repository by identity like any write, allows them inside that repository's linked worktrees (or
// any checkout of it, with "checkouts"). Secrets, git's own files, hooks and Claude Code's settings never
// get an allow.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, relative, resolve } from "node:path";
import { localDay } from "./clock";
import { env, PRODUCT } from "./config";
import { BoardError, type Ctx } from "./store";
import { can } from "./rules";
import { denySegments, matchArgv, normalizeGit, patternWords, plainWords, readPush } from "./perms-shell";
import * as journal from "./perm-journal";

export type ExtDecision = "allow" | "ask" | "deny";
export interface ExtRule {
  id: string; decision: ExtDecision; argv: string[];
  class?: "read" | "write";
  repo?: string; repo_id?: string; repo_root?: string; // shown path; git common dir; root commit
  remote?: string; remote_url?: string; branch?: string;
  until?: string; added_at?: string; // YYYY-MM-DD
  capability?: string; wide?: boolean;
  /** The pane the allow is for (grant-ledger.ts); absent: every agent. */
  holder?: string;
}

/** The longest an external allow lasted before grants.max_duration; the default when a policy names no maximum is that setting's. */
export const MAX_DAYS = 14;
const DEFAULT_MAX_DAYS = 90;
/** "9999-12-31": an allow with no expiry (grants.max_duration none). */
export const NO_EXPIRY_DAY = "9999-12-31";
const DECISIONS = ["deny", "ask", "allow"] as const;
const BOARD_NAMES = new Set([PRODUCT.cli, "board", "chaos"]);
const RUNS_ANOTHER = new Set(["sh", "bash", "zsh", "dash", "ksh", "fish", "eval", "env", "xargs", "sudo", "doas", "exec", "command", "builtin", "nohup", "time", "nice", "source", "."]);
/**
 * Built in, not a rule (docs/identities.md): an agent never switches, logs into or out of, refreshes or prints a
 * tool's shared login. One switch changes the account for every pane; logins are the owner's (chaos identity login).
 */
export const LOGIN_DENY: string[][] = [["gh", "auth", "switch", "**"], ["gh", "auth", "login", "**"], ["gh", "auth", "logout", "**"], ["gh", "auth", "refresh", "**"], ["gh", "auth", "token", "**"],
  ["glab", "auth", "login", "**"], ["glab", "auth", "logout", "**"]];
const DAY = 86_400_000;
/** Today in local time: a rule "until 2027-01-09" holds to the end of that day where the owner is. */
const today = () => localDay();
const days = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);

/** The external rules in a parsed permissions file: malformed entries are dropped, never guessed at. */
export function parseExternal(v: unknown): ExtRule[] {
  if (!Array.isArray(v)) return [];
  const str = (x: unknown) => (typeof x === "string" && x.trim() ? x : undefined);
  const out: ExtRule[] = [];
  for (const r of v) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    if (!str(o.id) || !DECISIONS.includes(o.decision as ExtDecision)) continue;
    if (!Array.isArray(o.argv) || !o.argv.length || !o.argv.every((w) => typeof w === "string" && w)) continue;
    const rule: ExtRule = { id: o.id as string, decision: o.decision as ExtDecision, argv: o.argv as string[] };
    if (o.class === "read" || o.class === "write") rule.class = o.class;
    for (const k of ["repo", "repo_id", "repo_root", "remote", "remote_url", "branch", "until", "added_at", "capability", "holder"] as const) if (str(o[k])) rule[k] = o[k] as string;
    if (o.wide === true) rule.wide = true;
    out.push(rule);
  }
  return out;
}

// --- git, as the hook asks it ------------------------------------------------------------------------

export interface Git {
  /** The repository a folder is in, by identity: git's common directory (worktrees share it) and root commit. */
  identity(dir: string): { top: string; common: string; root: string } | null;
  pushUrl(dir: string, remote: string): string | null;
  branch(dir: string): string | null;
}
const git1 = (dir: string, args: string[]) => {
  try {
    const p = Bun.spawnSync(["git", "-C", dir, ...args], { stderr: "ignore", env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } });
    return p.exitCode === 0 ? p.stdout.toString().trim() : null;
  } catch { return null; }
};
export const realGit: Git = {
  identity(dir) {
    const out = git1(dir, ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"]);
    const roots = git1(dir, ["rev-list", "--max-parents=0", "HEAD"]);
    if (!out || !roots) return null;
    const [top, common] = out.split("\n");
    try { return { top: realpathSync(top), common: realpathSync(common), root: roots.split("\n").sort()[0] }; } catch { return null; }
  },
  pushUrl: (dir, remote) => git1(dir, ["remote", "get-url", "--push", remote]),
  branch: (dir) => git1(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]),
};

// --- deciding ----------------------------------------------------------------------------------------

export type Outcome = { decision: ExtDecision | "none"; rule: string | null; reason: string };
const none = (reason: string, rule: string | null = null): Outcome => ({ decision: "none", rule, reason });
const tilde = (p: string) => { const h = process.env.HOME || homedir(); return p === h || p.startsWith(`${h}/`) ? `~${p.slice(h.length)}` : p; };
const branchMatch = (pat: string, b: string) => (pat.endsWith("*") ? b.startsWith(pat.slice(0, -1)) : pat === b);

export interface Policy {
  external: ExtRule[];
  /** The pane asking (the hook's environment): an allow bound to another pane doesn't count for it. */
  pane?: string | null;
  /** [board] deny/ask, for a `chaos …` segment of the line: the matching rule's decision, or null. */
  board: (line: string) => "deny" | "ask" | null;
  /** The longest an allow may run past the day it was added (grants.max_duration.perms.external), null for no limit; default 90. */
  maxDays?: number | null;
}

/**
 * An explicit exception, for these two commands only: `chaos perms hook --dry "<line>" [--cwd DIR]` and
 * `chaos perms check "<line>"` read the command line they are given and never run it, so words in it (a login
 * switch, a force push) are data. Only when the whole line is that one plain command: no operator, expansion or
 * substitution outside or inside the quotes (plainWords). Returns the board words, or null. Never a general rule
 * that skips quoted text.
 */
function quotedCheck(cmd: string): string[] | null {
  const w = plainWords(cmd);
  if (!w || !BOARD_NAMES.has(w[0].slice(w[0].lastIndexOf("/") + 1))) return null;
  const [, noun, verb, ...rest] = w;
  if (noun !== "perms") return null;
  if (verb === "check" && rest.length && !rest[0].startsWith("--")) return w.slice(1);
  if (verb === "hook" && rest[0] === "--dry" && rest[1] !== undefined && (rest.length === 2 || (rest.length === 4 && rest[2] === "--cwd"))) return w.slice(1);
  return null;
}

/** What the [external] rules (and [board] deny/ask, for a `chaos …` segment) say about a Bash line run in cwd. */
export function decideExternal(p: Policy, cmd: string, cwd: string, o: { today?: string; git?: Git } = {}): Outcome {
  const day = o.today ?? today(), git = o.git ?? realGit;
  // 0. the two read-only board commands that take a command line as their argument (docs/permissions.md)
  const check = quotedCheck(cmd);
  if (check) {
    const d = p.board(check.join(" "));
    return d ? { decision: d, rule: "board", reason: `the owner's [board] ${d} rule covers: ${check.join(" ")}` } : none("a board command that only reads its quoted command line (perms hook --dry, perms check): nothing in the quotes runs");
  }
  // 1. deny, then ask, on every segment, even of a line that isn't one plain command
  let asked: Outcome | null = null;
  for (const seg of denySegments(cmd)) {
    if (BOARD_NAMES.has(seg[0].slice(seg[0].lastIndexOf("/") + 1))) {
      const d = p.board(seg.slice(1).join(" "));
      if (d === "deny") return { decision: "deny", rule: "board", reason: `the owner's [board] deny rule covers: ${seg.join(" ")}` };
      if (d === "ask") asked ??= { decision: "ask", rule: "board", reason: `the owner's [board] ask rule covers: ${seg.join(" ")}` };
      continue;
    }
    const d = p.external.find((r) => r.decision === "deny" && matchArgv(r.argv, seg));
    if (d) return { decision: "deny", rule: d.id, reason: `denied by the owner's rule ${d.id} (${d.argv.join(" ")})` };
    const bare = [seg[0].slice(seg[0].lastIndexOf("/") + 1), ...seg.slice(1)];
    if (LOGIN_DENY.some((pat) => matchArgv(pat, bare))) return { decision: "deny", rule: "identity", reason: `${bare.slice(0, 3).join(" ")} changes or reads a shared login: logins are the owner's (chaos identity login); agents run as an identity with chaos identity run` };
    const a = p.external.find((r) => r.decision === "ask" && matchArgv(r.argv, seg));
    if (a) asked ??= { decision: "ask", rule: a.id, reason: `the owner's rule ${a.id} asks first (${a.argv.join(" ")})` };
  }
  if (asked) return asked;
  // 2. an allow needs one plain command
  const words = plainWords(cmd);
  if (!words) return none("not one plain command (operators, expansions, globs or $ in quotes): never allowed by a rule");
  const allows = p.external.filter((r) => r.decision === "allow");
  const envWord = (w: string) => /^[A-Za-z_][A-Za-z0-9_]*=/.test(w);
  if (envWord(words[0])) {
    const at = words.findIndex((w) => !envWord(w));
    const hit = at < 0 ? undefined : allows.find((r) => matchArgv(r.argv, normalizeGit(words.slice(at)).argv));
    return hit ? { decision: "ask", rule: hit.id, reason: `rule ${hit.id} matches, but an environment prefix can change what the command does: the owner decides` } : none("an environment prefix");
  }
  if (RUNS_ANOTHER.has(words[0])) return none(`${words[0]} runs another command: never allowed by a rule`);
  if (BOARD_NAMES.has(words[0])) return none("a board command: its own [board] rules decide inside it");
  if (words[0] === EDIT) return none(`${EDIT} rules are for Claude Code's file tools, not a shell command`);
  const g = normalizeGit(words);
  if (g.other.length) return none(`git ${g.other.join(" ")} changes what git runs: never allowed by a rule`);
  const dir = g.dirs.reduce((d, x) => (isAbsolute(x) ? x : resolve(d, x)), cwd);
  const matched = allows.filter((r) => matchArgv(r.argv, g.argv));
  if (!matched.length) return none("no external rule matches");
  const hits = matched.filter((r) => !r.holder || r.holder === p.pane);
  if (!hits.length) return { decision: "ask", rule: matched[0].id, reason: `rule ${matched[0].id} is for ${matched[0].holder}, not ${p.pane ?? "a session with no pane"}: the owner decides` };
  // 3. a matching allow decides only when it's live and its scope holds
  const push = readPush(g.argv);
  if (push?.never) return { decision: "ask", rule: hits[0].id, reason: `${push.never}: never approved by a rule; the owner decides` };
  const failed: Outcome[] = [];
  for (const r of hits) {
    const f = scopeFails(r, g.argv, dir, day, git, push, p.maxDays);
    if (!f) return { decision: "allow", rule: r.id, reason: `the owner's rule ${r.id}${r.capability ? ` (capability ${r.capability})` : ""}, until ${r.until}` };
    failed.push(f);
  }
  return failed.find((f) => f.decision === "ask") ?? failed[0];
}

function scopeFails(r: ExtRule, argv: string[], dir: string, day: string, git: Git, push: ReturnType<typeof readPush>, maxDays: number | null | undefined): Outcome | null {
  const max = maxDays === undefined ? DEFAULT_MAX_DAYS : maxDays;
  const ask = (why: string): Outcome => ({ decision: "ask", rule: r.id, reason: `rule ${r.id} matches, but ${why}: the owner decides` });
  if (!r.until || !r.added_at) return ask("it has no expiry");
  if (r.until < day) return ask(`it expired on ${r.until}`);
  if (max != null && r.until !== NO_EXPIRY_DAY && days(r.added_at, r.until) > max) return ask(`its expiry is more than ${max} days after it was added`);
  if (max != null && r.until === NO_EXPIRY_DAY) return ask(`it has no expiry and grants.max_duration is ${max} days`);
  const write = r.class !== "read" || !!push;
  if (write && !r.repo_id) return ask("a write needs a repository scope");
  if (write && r.argv.includes("**") && !r.wide) return ask("a write with ** needs the owner's --wide");
  if (r.repo_id) {
    const id = git.identity(dir);
    if (!id || id.common !== r.repo_id || id.root !== r.repo_root) return none(`outside ${r.repo ?? "its repository"} (here: ${id ? tilde(id.top) : `${tilde(dir)}, no repository`})`, r.id);
  }
  if (push) {
    if (!r.remote_url || !r.branch) return ask("a push needs a remote and a branch scope");
    if (!push.remote) return ask("the push names no remote");
    const url = /[:/]/.test(push.remote) ? push.remote : git.pushUrl(dir, push.remote);
    if (url !== r.remote_url) return ask(`${push.remote} pushes to ${url ?? "nothing"}, not ${r.remote_url}`);
    if (!push.refspecs.length) return ask("the push names no branch (where it lands depends on git config)");
    for (const spec of push.refspecs) {
      const dst = spec.includes(":") ? spec.slice(spec.indexOf(":") + 1) : spec === "HEAD" ? git.branch(dir) : spec;
      const b = dst?.replace(/^refs\/heads\//, "") ?? null;
      if (!b || b.startsWith("refs/") || !branchMatch(r.branch, b)) return ask(`it lands on ${b ?? "no branch"}, not ${r.branch}`);
    }
  }
  return null;
}

// --- the hook ----------------------------------------------------------------------------------------

export interface HookInput { tool_name?: string; tool_input?: { command?: unknown; file_path?: unknown; notebook_path?: unknown }; cwd?: string; session_id?: string }

/** The pseudo-command an edit rule names, and the Claude Code tools it covers. */
export const EDIT = "Edit";
export const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
export type EditScope = "off" | "worktrees" | "checkouts";

/** Paths no edit rule allows: secrets, git's own files, hooks, and Claude Code's settings and instructions. */
export function editNever(rel: string): string | null {
  const parts = rel.split("/"), name = basename(rel);
  if (parts.includes(".git")) return "git's own files";
  if (parts.includes(".claude") || name === "CLAUDE.md" || name === "AGENTS.md") return "Claude Code's settings and instructions";
  if (/^\.env(\.|$)/.test(name) && name !== ".env.example") return "an env file";
  if (/^(auth|session|credentials|secrets?)\.json$|\.(key|pem|p12|keychain-db)$|^id_[a-z0-9]+$/i.test(name)) return "a credential file";
  if (parts.includes("hooks") || name === "pre-push" || name === "pre-commit") return "a hook";
  return null;
}

/** The real path of a file that may not exist yet (its nearest existing folder, resolved, plus the rest), and that folder. */
function realFile(p: string): { real: string; dir: string } | null {
  let dir = p, rest = "";
  for (let i = 0; i < 64; i++) {
    try {
      const r = realpathSync(dir);
      return rest ? { real: `${r}/${rest}`, dir: r } : { real: r, dir: dirname(r) };
    } catch {}
    const up = dirname(dir);
    if (up === dir) return null;
    rest = rest ? `${basename(dir)}/${rest}` : basename(dir);
    dir = up;
  }
  return null;
}

/** What the rules say about a file tool writing `file`: as `Edit <path in its repo>`, under the [external] rules. */
export function decideEdit(p: Policy, file: string, scope: EditScope, o: { today?: string; git?: Git } = {}): Outcome {
  if (scope === "off") return none("perms.edit_hook is off: Claude Code's own rules decide file edits");
  if (!isAbsolute(file)) return none("the file path isn't absolute");
  const day = o.today ?? today(), git = o.git ?? realGit;
  const found = realFile(resolve(file));
  if (!found) return none("the file's folder can't be resolved");
  const { real, dir } = found;
  const id = git.identity(dir);
  if (!id || !real.startsWith(`${id.top}/`)) return none("not inside a git checkout");
  const rel = relative(id.top, real), argv = [EDIT, rel];
  const d = p.external.find((r) => r.decision === "deny" && matchArgv(r.argv, argv));
  if (d) return { decision: "deny", rule: d.id, reason: `denied by the owner's rule ${d.id} (${d.argv.join(" ")})` };
  const a = p.external.find((r) => r.decision === "ask" && matchArgv(r.argv, argv));
  if (a) return { decision: "ask", rule: a.id, reason: `the owner's rule ${a.id} asks first (${a.argv.join(" ")})` };
  const never = editNever(rel);
  if (never) return none(`${rel} is ${never}: never allowed by a rule`);
  if (scope === "worktrees") {
    let linked = false;
    try { linked = statSync(`${id.top}/.git`).isFile(); } catch {}
    if (!linked) return none(`${tilde(id.top)} is the main checkout, not a linked worktree (perms.edit_hook is "worktrees")`);
  }
  const hits = p.external.filter((r) => r.decision === "allow" && matchArgv(r.argv, argv));
  if (!hits.length) return none("no edit rule matches");
  const failed: Outcome[] = [];
  for (const r of hits) {
    const f = scopeFails(r, argv, dir, day, git, null, p.maxDays);
    if (!f) return { decision: "allow", rule: r.id, reason: `the owner's rule ${r.id} (${r.argv.join(" ")} in ${r.repo}), until ${r.until}` };
    failed.push(f);
  }
  return failed.find((f) => f.decision === "ask") ?? failed[0];
}

/** The policy in force: the file's rules when the board wrote it; only deny when it changed outside. */
export function policyOf(db: Database): Policy & { trusted: boolean } {
  const { loadRules, decide } = require("./perms") as typeof import("./perms");
  const l = loadRules(db);
  const external = l.trusted ? l.file.external : l.file.external.filter((r) => r.decision === "deny");
  return { external, trusted: l.trusted, maxDays: (require("./grant-duration") as typeof import("./grant-duration")).maxDays(db, "perms.external"), pane: (require("./grant-ledger") as typeof import("./grant-ledger")).paneFromEnv(db), board: (line) => { const d = decide(l.rules, line).decision; return d === "deny" || d === "ask" ? d : null; } };
}

const JOURNALED = { allow: "allowed", deny: "refused", ask: "asked" } as const;

/** Commands that only read: a plain line made of one of these (and, for git and gh, a reading subcommand) isn't a write. */
const READS = new Set(["ls", "cat", "head", "tail", "less", "more", "grep", "rg", "ag", "wc", "pwd", "echo", "printf", "which", "whoami", "id", "date", "uname", "hostname", "ps", "top", "df", "du",
  "stat", "file", "find", "tree", "diff", "cmp", "sort", "uniq", "cut", "tr", "jq", "printenv", "true", "false", "test", "[", "realpath", "dirname", "basename", "sleep", "uptime", "type", "man"]);
const GIT_READS = new Set(["status", "log", "diff", "show", "branch", "rev-parse", "remote", "ls-files", "ls-tree", "describe", "blame", "grep", "shortlog", "cat-file", "merge-base", "rev-list", "reflog", "config", "worktree", "tag", "stash", "fetch", "help", "version"]);
const GH_READS = /^(pr|issue|run|release|repo|workflow) (view|list|status|diff|checks)\b|^api (?!.*(-X|--method)\s*(POST|PUT|PATCH|DELETE))|^auth status|^search /i;

/**
 * Whether a Bash line the hook has no opinion on writes: anything not one plain read. A line that isn't one plain
 * command (operators, expansions) counts as a write, since the hook can't see what it does. find with -delete or
 * -exec, a git subcommand that changes refs or files, and gh outside its reads count as writes.
 */
export function writeClass(cmd: string): boolean {
  const w = plainWords(cmd);
  if (!w || !w.length) return true;
  const name = w[0].slice(w[0].lastIndexOf("/") + 1);
  if (BOARD_NAMES.has(name)) return false; // the board's own [board] rules and its journal cover it
  if (name === "find") return w.some((x) => x === "-delete" || x === "-exec" || x === "-execdir" || x === "-ok");
  if (name === "git") { const g = normalizeGit(w); const sub = g.argv[1] ?? ""; return !GIT_READS.has(sub) || (sub === "branch" && g.argv.length > 2) || (sub === "tag" && g.argv.length > 2) || (sub === "stash" && g.argv[2] !== "list" && g.argv[2] !== "show") || (sub === "config" && !g.argv.includes("--get") && !g.argv.includes("--list") && !g.argv.includes("-l")) || (sub === "remote" && g.argv.length > 2 && g.argv[2] !== "-v" && g.argv[2] !== "show") || (sub === "worktree" && g.argv[2] !== "list"); }
  if (name === "gh") return !GH_READS.test(w.slice(1).join(" "));
  return !READS.has(name);
}

/**
 * chaos perms hook: one PreToolUse input in, Claude Code's hook output out ("" for no opinion). Every
 * allow, ask and deny is journaled; an allow whose journal row can't be written is withdrawn (no opinion).
 */
export function hook(db: Database, input: HookInput, o: { today?: string; git?: Git; pane?: string; edits?: EditScope; harness?: string; noOpinion?: "allow" | "deny" } = {}): { out: string; outcome: Outcome; journal: number | null } {
  const cwd = input.cwd && isAbsolute(input.cwd) ? input.cwd : process.cwd();
  const file = input.tool_input?.file_path ?? input.tool_input?.notebook_path;
  let cmd: string, outcome: Outcome;
  if (EDIT_TOOLS.has(input.tool_name ?? "") && typeof file === "string") {
    const scope = o.edits ?? ((require("./settings") as typeof import("./settings")).getSetting(db, "perms.edit_hook") as EditScope);
    cmd = `${input.tool_name} ${file}`;
    outcome = can<Outcome>(db, { pane: null, agent_token: "" }, { action: "edit", resource: "perms/external", detail: { file, scope, opts: o } }).hold;
  } else if (input.tool_name === "Bash" && typeof input.tool_input?.command === "string") {
    cmd = input.tool_input.command;
    outcome = can<Outcome>(db, { pane: null, agent_token: "" }, { action: "command", resource: "perms/external", detail: { cmd, cwd, opts: o } }).hold;
  } else return { out: "", outcome: none("not a Bash call or a file edit"), journal: null };
  let id: number | null = null;
  const session = input.session_id ?? null;
  const pane = o.pane ?? env("PANE") ?? process.env.OM_PANE ?? "";
  if (outcome.decision !== "none") {
    try {
      id = journal.append(db, { actor: `hook:${session?.slice(0, 8) ?? "?"}`, session, pane, mode: "external", command: `${cmd}  [cwd ${tilde(cwd)}]`, class: "external", decision: JOURNALED[outcome.decision], by: `${outcome.rule ? `external ${outcome.decision} ${outcome.rule}: ` : ""}${outcome.reason}`, exit: null });
    } catch (e) {
      if (outcome.decision === "allow") outcome = none(`the journal couldn't record the allow (${(e as Error).message}): withdrawn`, outcome.rule);
    }
  } else if (writeClass(cmd)) {
    // No rule decides this write. A harness with a prompt asks its person; one without (Codex exec) just runs it. Each such
    // decision is a journal row naming the harness, so a write that ran unchecked shows; perms.no_opinion_default = deny refuses it.
    const harness = o.harness ?? (require("./grant-ledger") as typeof import("./grant-ledger")).callerOf(db, { actor: "hook", role: "agent" }).harness;
    const deny = (o.noOpinion ?? (require("./settings") as typeof import("./settings")).getSetting(db, "perms.no_opinion_default")) === "deny";
    if (deny) outcome = { decision: "deny", rule: "no-opinion", reason: `no rule covers this write and perms.no_opinion_default is deny (harness ${harness}); the owner adds an allow rule: ${PRODUCT.cli} perms allow --external "…"` };
    try {
      id = journal.append(db, { actor: `hook:${harness}:${session?.slice(0, 8) ?? "?"}`, session, pane, mode: "external", command: `${cmd}  [cwd ${tilde(cwd)}]`, class: "external-write",
        decision: deny ? "refused" : "passed", by: deny ? `no opinion → deny (perms.no_opinion_default), harness ${harness}` : `no opinion: the harness decides (${harness}${harness === "codex" ? ", which doesn't prompt" : ""}); ${outcome.reason}`, exit: null });
    } catch { /* a no-opinion row that can't be written changes nothing: the harness decides, as before */ }
  }
  const out = outcome.decision === "none" ? "" : JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: outcome.decision, permissionDecisionReason: `${PRODUCT.cli} perms: ${outcome.reason}` } });
  return { out, outcome, journal: id };
}

// --- the owner's edits -------------------------------------------------------------------------------

export interface ExtSpec { pattern?: string; id?: string; class?: string; repo?: string; remote?: string; branch?: string; until?: string; capability?: string; wide?: boolean }

/**
 * "7d", "3mo", a date or none: the YYYY-MM-DD an expiry means. Past the maximum (grants.max_duration, null: none) it
 * is clamped to it with a note; left out it is the maximum (none: NO_EXPIRY_DAY).
 */
export function parseUntil(s: string | undefined, now = today(), maxDays: number | null = DEFAULT_MAX_DAYS): string {
  const gd = require("./grant-duration") as typeof import("./grant-duration");
  const plus = (n: number) => new Date(Date.parse(now) + n * DAY).toISOString().slice(0, 10);
  if (s == null || s === "") return maxDays == null ? NO_EXPIRY_DAY : plus(maxDays);
  const v = s.trim(), dur = gd.parseDuration(v);
  if (dur === null) { if (maxDays == null) return NO_EXPIRY_DAY; gd.note(`--until none is past the ${maxDays}-day maximum (grants.max_duration): it ends ${plus(maxDays)} instead`); return plus(maxDays); }
  const d = dur !== undefined ? plus(Math.max(1, Math.round(dur / 86_400))) : /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null;
  if (!d) throw new BoardError(`--until takes 7d, 3mo, a date (YYYY-MM-DD) or none; got "${s}"`, "invalid", "--until 14d");
  if (d < now) throw new BoardError(`--until ${d} is already past`, "invalid", "--until 14d, or leave it out for the maximum");
  if (maxDays != null && days(now, d) > maxDays) { gd.note(`--until ${d} is past the ${maxDays}-day maximum (grants.max_duration): it ends ${plus(maxDays)} instead`); return plus(maxDays); }
  return d;
}

const expand = (p: string) => (p.startsWith("~/") || p === "~" ? `${process.env.HOME || homedir()}${p.slice(1)}` : p);
const bad = (msg: string, hint: string) => new BoardError(msg, "invalid", hint);

/** A new rule from the owner's words, validated; scope facts (repo identity, push URL) read now, from git. */
export function buildRule(rules: ExtRule[], decision: ExtDecision, s: ExtSpec, o: { today?: string; git?: Git; maxDays?: number | null } = {}): ExtRule {
  const git = o.git ?? realGit, day = o.today ?? today();
  const B = PRODUCT.cli;
  const argv = patternWords(s.pattern ?? "");
  if (!argv.length || argv.length > 40 || (s.pattern ?? "").length > 300) throw bad("a pattern is 1 to 40 words", `${B} perms ${decision} --external "git push origin HEAD:main" …`);
  if (argv[0].includes("*")) throw bad("a pattern starts with the command's name, not a wildcard", `${B} perms ${decision} --external "gh auth switch **"`);
  if (BOARD_NAMES.has(argv[0])) throw bad(`board commands have their own rules: ${B} perms ${decision} "<pattern>" (no --external)`, `${B} perms ${decision} "${argv.slice(1).join(" ")}"`);
  const id = `x${rules.reduce((n, r) => Math.max(n, Number(r.id.replace(/^x/, "")) || 0), 0) + 1}`;
  const rule: ExtRule = { id, decision, argv };
  if (s.capability !== undefined) {
    if (!/^[a-z0-9][a-z0-9._-]{0,63}$/.test(s.capability)) throw bad(`--capability is a record's name; got "${s.capability}"`, `${B} ops list shows the records`);
    rule.capability = s.capability;
  }
  if (decision !== "allow") {
    if (s.repo || s.remote || s.branch || s.until || s.class || s.wide) throw bad(`a ${decision} rule takes no scope or expiry: it holds everywhere`, `${B} perms ${decision} --external "${argv.join(" ")}"`);
    return rule;
  }
  if (RUNS_ANOTHER.has(argv[0])) throw bad(`${argv[0]} runs another command, so no rule can allow it`, "allow the command it runs instead");
  if (argv[0] === EDIT && (argv.length !== 2 || s.class === "read" || s.remote || s.branch)) throw bad(`an edit rule is "${EDIT} <path or prefix*>" or "${EDIT} **", scoped with --repo`, `${B} perms allow --external "${EDIT} **" --repo <checkout> --wide --until 7d`);
  if (plainWords(argv.map((w) => w.replace(/\*/g, "x")).join(" ")) === null) throw bad("an allow pattern is plain words: no operators, $, quotes or ~", `${B} perms allow --external "git push origin HEAD:main" …`);
  const g = normalizeGit(argv);
  if (g.dirs.length || g.other.length) throw bad("write the git command without -C or -c: --repo scopes where it runs", `${B} perms allow --external "${g.argv.join(" ")}" --repo <checkout> …`);
  const push = readPush(argv);
  if (push?.never) throw bad(`${push.never}: never approved by a rule`, "allow the exact push you mean, without it");
  if (s.class !== undefined && s.class !== "read" && s.class !== "write") throw bad("--class is read or write", "--class read");
  if (push && s.class === "read") throw bad("a push is a write", "drop --class read");
  rule.class = (s.class as "read" | "write" | undefined) ?? "write";
  rule.until = parseUntil(s.until, day, o.maxDays === undefined ? DEFAULT_MAX_DAYS : o.maxDays);
  rule.added_at = day;
  if (argv.includes("**") && rule.class === "write") {
    if (!s.wide) throw bad("** in a write allow covers more than you can see: type --wide to mean it", "write the exact command instead");
    rule.wide = true;
  }
  if (rule.class === "write" && !s.repo) throw bad("a write allow needs --repo <checkout>", `${B} perms allow --external "${argv.join(" ")}" --repo ~/code/app --until 7d`);
  if (s.repo) {
    const dir = resolve(expand(s.repo));
    const idn = existsSync(dir) ? git.identity(dir) : null;
    if (!idn) throw bad(`--repo ${s.repo} is not a git checkout with a commit`, "--repo <a checkout>");
    Object.assign(rule, { repo: tilde(idn.top), repo_id: idn.common, repo_root: idn.root });
  }
  if (push) {
    if (!s.remote || !s.branch) throw bad("a push allow needs --remote and --branch", `--remote origin --branch main`);
    const url = /[:/]/.test(s.remote) ? s.remote : git.pushUrl(expand(s.repo!), s.remote);
    if (!url) throw bad(`--remote ${s.remote}: no such remote in ${s.repo}`, `git -C ${s.repo} remote -v`);
    Object.assign(rule, { remote: s.remote, remote_url: url, branch: s.branch.replace(/^refs\/heads\//, "") });
  } else if (s.remote || s.branch) throw bad("--remote and --branch scope a git push only", `drop them, or allow a "git push …" pattern`);
  return rule;
}

/** The rules after one edit: allow|ask|deny adds (replacing the same pattern and decision); rm removes by id. */
export function editExternal(rules: ExtRule[], verb: ExtDecision | "rm", s: ExtSpec, o: { today?: string; git?: Git; maxDays?: number | null } = {}): { rules: ExtRule[]; rule: ExtRule | null } {
  if (verb === "rm") {
    const id = s.id ?? s.pattern ?? "";
    if (!rules.some((r) => r.id === id)) throw new BoardError(`no external rule ${id}`, "not_found", `${PRODUCT.cli} perms list shows each rule's id`);
    return { rules: rules.filter((r) => r.id !== id), rule: null };
  }
  const rule = buildRule(rules, verb, s, o);
  const same = (r: ExtRule) => r.decision === verb && r.argv.join(" ") === rule.argv.join(" ");
  const old = rules.find(same);
  if (old) rule.id = old.id;
  return { rules: [...rules.filter((r) => !same(r)), rule], rule };
}

// --- the view ----------------------------------------------------------------------------------------

function settings(): { deny: string[]; hook: string | null } {
  const path = env("CLAUDE_SETTINGS") ?? `${process.env.HOME || homedir()}/.claude/settings.json`;
  try {
    const j = JSON.parse(readFileSync(path, "utf8"));
    const deny = Array.isArray(j?.permissions?.deny) ? j.permissions.deny.filter((x: unknown): x is string => typeof x === "string") : [];
    const entries = (Array.isArray(j?.hooks?.PreToolUse) ? j.hooks.PreToolUse : []).flatMap((m: any) => (Array.isArray(m?.hooks) ? m.hooks.map((h: any) => ({ ...h, matcher: String(m.matcher ?? "") })) : []));
    const h = entries.find((x: any) => typeof x?.command === "string" && /\bperms hook\b/.test(x.command));
    return { deny, hook: h ? (h.onFailure === "block" ? `installed, onFailure block${h.timeout ? `, timeout ${h.timeout}s` : ""}, for ${h.matcher || "every tool"}` : "installed, but fails open (add \"onFailure\": \"block\")") : null };
  } catch { return { deny: [], hook: null }; }
}

/** The Claude Code deny line that holds a deny rule where the hook can't (it fails open; settings never do). */
export function settingsLine(argv: string[]) {
  const words = argv.map((w) => (w === "**" ? "*" : w)).join(" ").replace(/( \*)+/g, " *");
  return `Bash(${words})`;
}

/** Whether some settings.json deny already covers the rule's plainest command (its words, wildcards dropped). */
function coveredBySettings(argv: string[], deny: string[]) {
  const plain = argv.filter((w) => w !== "**" && w !== "*").map((w) => (w.endsWith("*") ? w.slice(0, -1) : w)).join(" ");
  return deny.some((d) => {
    const m = /^Bash\((.*)\)$/.exec(d.trim());
    if (!m) return false;
    const p = m[1].replace(/:\*$/, " *");
    const re = new RegExp(`^${p.split("*").map((x) => x.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
    return re.test(plain) || (p.endsWith(" *") && plain === p.slice(0, -2));
  });
}

export function externalLines(db: Database, rules: ExtRule[], trusted: boolean, day = today()): string[] {
  const { loadCapabilities } = require("./ops-file") as typeof import("./ops-file");
  const { opsDir } = require("./ops") as typeof import("./ops");
  let caps: string[] = [];
  try { caps = loadCapabilities(opsDir(db)).caps.map((c) => c.name); } catch {}
  const s = settings();
  const rows = DECISIONS.flatMap((d) => rules.filter((r) => r.decision === d)).map((r) => {
    const facts: string[] = [];
    if (r.decision === "allow") {
      facts.push(r.class ?? "write");
      if (r.repo) facts.push(`repo ${r.repo}`);
      if (r.remote) facts.push(`remote ${r.remote} (${r.remote_url})`);
      if (r.branch) facts.push(`branch ${r.branch}`);
      facts.push(!r.until ? "NO EXPIRY: never allows" : r.until < day ? `EXPIRED ${r.until}` : `until ${r.until}`);
      if (r.argv.includes("**")) facts.push(r.wide ? "WIDE (**, typed --wide)" : "** (wide)");
      facts.push(r.holder ? `for ${r.holder}` : "for any agent");
      if (!trusted) facts.push("ignored: the file changed outside the board");
    }
    if (r.decision === "ask" && !trusted) facts.push("ignored: the file changed outside the board");
    if (r.decision === "deny") facts.push(coveredBySettings(r.argv, s.deny) ? "also in settings.json: yes" : `also in settings.json: no → add "${settingsLine(r.argv)}"`);
    if (r.capability) facts.push(`capability ${r.capability}${caps.includes(r.capability) ? "" : " (no such record)"}`);
    return `${r.decision.padEnd(5)}  ${r.id.padEnd(3)}  ${r.argv.join(" ")}   ${facts.join(" · ")}`;
  });
  return [
    "",
    `[external] rules for every other command (the Claude Code hook: ${s.hook ?? `not installed (${PRODUCT.cli} perms hook --help)`})`,
    ...(rows.length ? rows : ["No external rules."]),
    "Anything else: no opinion; Claude Code's own rules and prompts decide.",
  ];
}
