// The command allowlist (docs/permissions.md). One file next to the database, like Claude Code's
// permission rules: `allow`, `ask` and `deny` lists of command patterns. Deny beats ask beats allow.
// The person at a terminal is the owner and is never held by the rules; an agent gets only what they say:
//   deny   refused, even what agents may do anyway
//   ask    refused, and put on the owner's Needs You list with the exact command to run
//   allow  runs as the owner (an owner-only command too), recorded as granted
//   none   unchanged: the command's own checks apply (owner-only commands refuse agents)
// Only the owner at a real terminal edits the file (chaos perms …, CLI only). The board keeps the hash of
// the file it wrote; a file changed any other way isn't trusted: its allow and ask rules are ignored and
// deny still holds, until the owner runs chaos perms accept. Every rule decision goes to secret_uses.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { env, PRODUCT } from "./config";
import { BoardError, INBOX, type Ctx } from "./store";
import { logUse, parseRun } from "./secret-guard";
import { deps } from "./central";

export interface Rules { allow: string[]; ask: string[]; deny: string[] }
const LISTS = ["deny", "ask", "allow"] as const; // precedence order
type Decision = (typeof LISTS)[number];

export function permsFile(db: Database) {
  return env("PERMISSIONS_FILE") ?? `${dirname((db as any).filename || ".")}/permissions.json`;
}

/** A pattern against a command line: `*` matches anything (spaces too); "x *" also matches "x". */
export function matches(pattern: string, cmd: string) {
  const p = pattern.trim().replace(/\s+/g, " "), c = cmd.trim().replace(/\s+/g, " ");
  if (p.endsWith(" *") && c === p.slice(0, -2)) return true;
  return new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(c);
}

export function decide(r: Rules, cmd: string): { decision: Decision | null; rule: string | null } {
  for (const d of LISTS) { const rule = r[d].find((p) => matches(p, cmd)); if (rule) return { decision: d, rule }; }
  return { decision: null, rule: null };
}

/** An op's command line, as the CLI spells it: its words, the positionals in order, then --flag value. */
export function canonical(name: string, a: Record<string, unknown>): string {
  const { BY_NAME } = require("./api") as typeof import("./api");
  const c = BY_NAME.get(name);
  const pos = c?.positional ?? [];
  const str = (v: unknown) => (typeof v === "string" ? v : Array.isArray(v) ? v.join(",") : String(v));
  const words = [name.replace(/\./g, " ")];
  for (const k of pos) if (a[k] !== undefined) words.push(str(a[k]));
  for (const k of Object.keys(c?.props ?? a)) if (!pos.includes(k) && k !== "reason" && a[k] !== undefined) words.push(`--${k}`, str(a[k]));
  return words.join(" ");
}

// --- the file -------------------------------------------------------------------------------------

function ensure(db: Database) { db.exec("CREATE TABLE IF NOT EXISTS perm_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)"); }
const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const empty = (): Rules => ({ allow: [], ask: [], deny: [] });

function parse(text: string): Rules {
  const j = JSON.parse(text);
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : []);
  return { allow: list(j.allow), ask: list(j.ask), deny: list(j.deny) };
}

/** The rules in force: all of them when the board wrote the file, only deny when it changed outside. */
export function loadRules(db: Database): { rules: Rules; file: Rules; trusted: boolean; exists: boolean; path: string } {
  const path = permsFile(db);
  if (!existsSync(path)) return { rules: empty(), file: empty(), trusted: true, exists: false, path };
  ensure(db);
  const text = readFileSync(path, "utf8");
  let file: Rules;
  try { file = parse(text); } catch { return { rules: empty(), file: empty(), trusted: false, exists: true, path }; }
  const trusted = db.query<{ value: string }, []>("SELECT value FROM perm_meta WHERE key = 'hash'").get()?.value === sha(text);
  return { rules: trusted ? file : { ...empty(), deny: file.deny }, file, trusted, exists: true, path };
}

function save(db: Database, r: Rules) {
  const path = permsFile(db);
  const text = `${JSON.stringify(r, null, 2)}\n`;
  writeFileSync(`${path}.tmp`, text, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
  ensure(db);
  db.run("INSERT INTO perm_meta (key, value) VALUES ('hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [sha(text)]);
}

/** chaos perms allow|ask|deny|rm <pattern>, chaos perms accept: the owner, at a real terminal, only. */
export async function editRules(db: Database, ctx: Ctx, o: { tty: boolean }, verb: "allow" | "ask" | "deny" | "rm" | "accept", pattern = "") {
  if (ctx.role !== "owner" || ctx.granted || !o.tty)
    throw new BoardError("only the owner, at a terminal, changes the rules", "forbidden", `the owner runs ${PRODUCT.cli} perms ${verb} … in their own terminal`);
  const cur = loadRules(db);
  if (verb === "accept") { save(db, cur.file); return cur.file; }
  if (!cur.trusted) throw new BoardError(`${cur.path} changed outside the board`, "conflict", `check it: ${PRODUCT.cli} perms list; then trust it: ${PRODUCT.cli} perms accept`);
  const p = runLine(pattern);
  if (!p || p.length > 200) throw new BoardError("a pattern is 1 to 200 characters", "invalid", `e.g. ${PRODUCT.cli} perms allow "item done *"`);
  const r = cur.file;
  for (const d of LISTS) r[d] = r[d].filter((x) => x !== p);
  if (verb !== "rm") r[verb].push(p);
  save(db, r);
  return r;
}

/** A `secrets run` line as the CLI matches it (a --cwd under the home folder written ~/…); anything else trimmed. */
function runLine(s: string) {
  const t = s.trim().replace(/\s+/g, " ");
  if (!/^secrets run /.test(t)) return t;
  try { return parseRun(t.split(" ").slice(2)).line; } catch { return t; }
}

// --- applying them --------------------------------------------------------------------------------

const paneOf = (ctx: Ctx) => ctx.actor.replace(/^(cli|mcp):/, "");

/** Hold an agent's command to the rules: the ctx to run it with, or a refusal. The owner passes. */
export function gate(db: Database, ctx: Ctx, cmd: string, names: string[] = []): Ctx {
  if (ctx.role === "owner" || ctx.role === "import") return ctx;
  const { decision, rule } = decide(loadRules(db).rules, cmd);
  if (!decision) return ctx;
  const log = (d: "allowed" | "refused", why: string) => logUse(db, { actor: ctx.actor, session: ctx.session, pane: paneOf(ctx), host: deps.here()[0] ?? "", names, command: cmd, decision: d, why });
  if (decision === "deny") {
    log("refused", `deny: ${rule}`);
    throw new BoardError(`${cmd}: denied by the owner's rule "${rule}"`, "forbidden", `${PRODUCT.cli} perms check ${cmd}`);
  }
  if (decision === "ask") {
    log("refused", `ask: ${rule}`);
    const { call } = require("./api") as typeof import("./api");
    call(db, "item.add", { table: INBOX, key: `perm-ask:${sha(cmd).slice(0, 12)}`, title: `${paneOf(ctx)} asks to run: ${cmd}`.slice(0, 200), needs_you: true, ask: `${PRODUCT.cli} ${cmd}` }, { actor: "perms", role: "owner" });
    throw new BoardError(`${cmd}: needs the owner's OK (rule "${rule}"); it's on their Needs You list`, "forbidden", "wait for the owner to run it, or ask them to allow it");
  }
  log("allowed", `allow: ${rule}`);
  return { ...ctx, role: "owner", granted: `allow: ${rule}` };
}

/** chaos perms check <command…>: which rule decides, for whom, and why. One fact per row. */
export function checkLines(db: Database, ctx: Ctx, cmd: string) {
  cmd = runLine(cmd);
  const l = loadRules(db);
  const { decision, rule } = decide(l.rules, cmd);
  const you = ctx.role === "owner" ? "You: the owner (never held by the rules)" : `You: ${ctx.actor}, an agent`;
  const what = decision === "deny" ? `deny, by "${rule}" (deny beats ask and allow)`
    : decision === "ask" ? `ask, by "${rule}": refused, and put on the owner's Needs You list`
    : decision === "allow" ? `allow, by "${rule}": an agent runs it as the owner`
    : /^secrets run \S.* --host \S+/.test(cmd) ? "no rule: refused (a secret on a host needs an exact allow rule)"
    : "no rule: the command's own checks apply (owner-only commands refuse agents)";
  return [you, `Command: ${cmd}`, `For agents: ${what}`, ...(l.trusted ? [] : [`${l.path} changed outside the board: only its deny rules count (${PRODUCT.cli} perms accept)`])];
}

export function listLines(db: Database) {
  const l = loadRules(db);
  const rows = LISTS.flatMap((d) => l.file[d].map((p) => `${d.padEnd(5)}  ${p}`));
  return [`File: ${l.path}${l.exists ? "" : " (none yet)"}`, ...(l.trusted ? [] : [`Changed outside the board: only deny counts until ${PRODUCT.cli} perms accept`]), ...(rows.length ? rows : ["No rules: agents get what each command allows them"])];
}
