// The command allowlist (docs/permissions.md). One file next to the database, like Claude Code's
// permission rules: `allow`, `ask` and `deny` lists of command patterns. Deny beats ask beats allow.
// The person at a terminal is the owner and is never held by the rules; an agent gets only what they say:
//   deny   refused, even what agents may do anyway
//   ask    refused, and put on the owner's Approvals page with the exact command to run
//   allow  runs as the owner (an owner-only command too), recorded as granted
//   none   explicit mode (the default): the command's own checks apply (owner-only commands refuse agents);
//          audit mode: its class decides (perm-classes.ts): a go class runs as the owner, a gate class and
//          anything unclassified is refused, and secrets, perms, settings and backups need an exact allow rule
// Only the owner at a real terminal edits the file (chaos perms …, CLI only). The board keeps the hash of
// the file it wrote; a file changed any other way isn't trusted: its allow and ask rules are ignored and
// deny still holds, until the owner runs chaos perms accept. Every decision about an agent's command, in
// either mode, goes to the review journal (perm-journal.ts); the owner reviews it with chaos perms review.
import { capabilitiesLines } from "./ops";
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { env, PRODUCT } from "./config";
import { BoardError, INBOX, type Ctx } from "./store";
import { logUse, parseRun } from "./secret-guard";
import { deps } from "./central";
import { classify } from "./perm-classes";
import * as journal from "./perm-journal";
import { editExternal, externalLines, parseExternal, type ExtRule, type ExtSpec } from "./perms-external";
import { localStamp } from "./clock";
import * as gl from "./grant-ledger";
import { can } from "./rules";

export interface Rules { allow: string[]; ask: string[]; deny: string[] }
export type Mode = "explicit" | "audit";
interface File extends Rules { mode: Mode; external: ExtRule[] }
const LISTS = ["deny", "ask", "allow"] as const; // precedence order
type Decision = (typeof LISTS)[number];

export function permsFile(db: Database) {
  return env("PERMISSIONS_FILE") ?? `${dirname((db as any).filename || ".")}/permissions.json`;
}

/**
 * A rule's holder (grant-ledger.ts): "@<pane> <pattern>" binds an allow rule to one pane; a rule without one is
 * for every agent. An agent's own allow rule is always written bound to its pane.
 */
export function holderOf(rule: string): { holder: string | null; pattern: string } {
  const m = /^@([\w.-]{1,60})\s+(.*)$/.exec(rule.trim());
  return m ? { holder: m[1], pattern: m[2] } : { holder: null, pattern: rule };
}

/** A pattern against a command line: `*` matches anything (spaces too); "x *" also matches "x". */
export function matches(pattern: string, cmd: string) {
  const p = pattern.trim().replace(/\s+/g, " "), c = cmd.trim().replace(/\s+/g, " ");
  if (p.endsWith(" *") && c === p.slice(0, -2)) return true;
  return new RegExp(`^${p.split("*").map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(c);
}

/** The rule that decides a command (deny, ask, allow). An allow rule bound to a pane counts only for that pane. */
export function decide(r: Rules, cmd: string, pane?: string | null): { decision: Decision | null; rule: string | null } {
  for (const d of LISTS) {
    const rule = r[d].find((p) => { const h = holderOf(p); return matches(h.pattern, cmd) && (!h.holder || (d === "allow" && h.holder === pane)); });
    if (rule) return { decision: d, rule };
  }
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
const empty = (): File => ({ mode: "explicit", allow: [], ask: [], deny: [], external: [] });

function parse(text: string): File {
  const j = JSON.parse(text);
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x.trim()) : []);
  return { mode: j.mode === "audit" ? "audit" : "explicit", allow: list(j.allow), ask: list(j.ask), deny: list(j.deny), external: parseExternal(j.external) };
}

/**
 * The rules in force: all of them when the board wrote the file, only deny when it changed outside. The
 * mode is the file's when trusted; an untrusted file is explicit mode.
 */
export function loadRules(db: Database): { rules: Rules; file: File; mode: Mode; trusted: boolean; exists: boolean; path: string } {
  const path = permsFile(db);
  if (!existsSync(path)) return { rules: empty(), file: empty(), mode: "explicit", trusted: true, exists: false, path };
  ensure(db);
  const text = readFileSync(path, "utf8");
  let file: File;
  try { file = parse(text); } catch { return { rules: empty(), file: empty(), mode: "explicit", trusted: false, exists: true, path }; }
  const trusted = db.query<{ value: string }, []>("SELECT value FROM perm_meta WHERE key = 'hash'").get()?.value === sha(text);
  return { rules: trusted ? file : { ...empty(), deny: file.deny }, file, mode: trusted ? file.mode : "explicit", trusted, exists: true, path };
}

function save(db: Database, r: File) {
  const path = permsFile(db);
  const text = `${JSON.stringify({ mode: r.mode, allow: r.allow, ask: r.ask, deny: r.deny, ...(r.external.length ? { external: r.external } : {}) }, null, 2)}\n`;
  writeFileSync(`${path}.tmp`, text, { mode: 0o600 });
  renameSync(`${path}.tmp`, path);
  ensure(db);
  db.run("INSERT INTO perm_meta (key, value) VALUES ('hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [sha(text)]);
}

type Verb = "allow" | "ask" | "deny" | "rm" | "accept" | "mode";
const ownerAtTty = (ctx: Ctx, o: { tty: boolean }, what: string) => {
  if (ctx.role !== "owner" || ctx.granted || !o.tty)
    throw new BoardError("only the owner, at a terminal, changes the rules", "forbidden", `the owner runs ${PRODUCT.cli} perms ${what} … in their own terminal`);
};

/** Save the file and write its ledger row in one transaction: the row first, so a row that can't be written leaves the file as it was. */
function saveLedgered(db: Database, ctx: Ctx, r: File, rows: gl.GrantRecord[]) {
  gl.inTx(db, () => {
    const caller = gl.callerOf(db, ctx);
    for (const row of rows) gl.record(db, ctx, row, undefined, caller);
    save(db, r);
  });
}

/** chaos perms allow|ask|deny|rm <pattern>, perms accept, perms mode explicit|audit: the owner, at a real terminal, only. Each edit is a ledger row. */
export async function editRules(db: Database, ctx: Ctx, o: { tty: boolean }, verb: Verb, pattern = "") {
  ownerAtTty(ctx, o, verb);
  const cur = loadRules(db);
  if (verb === "accept") { saveLedgered(db, ctx, cur.file, [{ event: "grant", source: "perms-file", ref: "accept", command: "perms accept", scope: `trust ${cur.path} as it is now (its allow and ask rules count again)` }]); return cur.file; }
  if (!cur.trusted) throw new BoardError(`${cur.path} changed outside the board`, "conflict", `check it: ${PRODUCT.cli} perms list; then trust it: ${PRODUCT.cli} perms accept`);
  const r = cur.file;
  if (verb === "mode") {
    if (pattern !== "explicit" && pattern !== "audit") throw new BoardError("the mode is explicit or audit", "invalid", `${PRODUCT.cli} perms mode audit`);
    const was = r.mode;
    r.mode = pattern;
    saveLedgered(db, ctx, r, [{ event: "grant", source: "perms-mode", ref: "mode", command: `perms mode ${pattern}`, scope: `mode ${was} → ${pattern}` }]);
    return r;
  }
  let p = runLine(pattern);
  if (!p || p.length > 200) throw new BoardError("a pattern is 1 to 200 characters", "invalid", `e.g. ${PRODUCT.cli} perms allow "item done *"`);
  const rows: gl.GrantRecord[] = [];
  if (verb === "allow" && !holderOf(p).holder) {
    const holder = gl.holderFor(gl.callerOf(db, ctx));
    if (holder !== gl.ANY) p = `@${holder.replace(/[^\w.-]/g, "-")} ${p}`;
  }
  const had = LISTS.filter((d) => r[d].includes(p));
  for (const d of LISTS) r[d] = r[d].filter((x) => x !== p);
  if (verb !== "rm") r[verb].push(p);
  for (const d of had) if (d !== verb) rows.push(d === "allow" ? { event: "revoke", source: "perms", ref: `allow:${p}`, command: `perms rm ${p}`, holder: holderOf(p).holder ?? gl.ANY }
    : { event: "grant", source: `perms-${d}`, ref: `${d}:${p}`, command: `perms rm ${p}`, scope: `no longer ${d === "deny" ? "refused" : "asked"}: ${p}` });
  if (verb === "allow") rows.push({ event: "grant", source: "perms", ref: `allow:${p}`, command: `perms allow ${p}`, scope: `an agent runs "${holderOf(p).pattern}" as the owner`, holder: holderOf(p).holder ?? gl.ANY });
  if (verb === "ask" || verb === "deny") rows.push({ event: "revoke", source: `perms-${verb}`, ref: `${verb}:${p}`, command: `perms ${verb} ${p}`, scope: `${verb === "deny" ? "refused" : "asked first"}: ${p}` });
  saveLedgered(db, ctx, r, rows);
  return r;
}

/**
 * End an allow rule from its ledger row (chaos grants revoke, the Revoke button): only an allow rule, which only
 * takes access away, so no terminal is needed. The file must be trusted, as for every edit.
 */
export function revokeAllow(db: Database, ctx: Ctx, source: "perms" | "external", ref: string) {
  const cur = loadRules(db);
  if (!cur.trusted) throw new BoardError(`${cur.path} changed outside the board`, "conflict", `the owner checks it: ${PRODUCT.cli} perms list; then ${PRODUCT.cli} perms accept`);
  if (source === "perms") {
    const p = ref.replace(/^allow:/, "");
    if (!cur.file.allow.includes(p)) throw new BoardError(`no allow rule "${p}"`, "not_found", `${PRODUCT.cli} perms list`);
    saveLedgered(db, ctx, { ...cur.file, allow: cur.file.allow.filter((x) => x !== p) }, [{ event: "revoke", source: "perms", ref: `allow:${p}`, command: `perms rm ${p}`, holder: holderOf(p).holder ?? gl.ANY }]);
    return;
  }
  const rule = cur.file.external.find((x) => x.id === ref);
  if (!rule || rule.decision !== "allow") throw new BoardError(`no external allow rule ${ref}`, "not_found", `${PRODUCT.cli} perms list`);
  saveLedgered(db, ctx, { ...cur.file, external: cur.file.external.filter((x) => x.id !== ref) }, [{ event: "revoke", source: "external", ref, command: `perms rm --external ${ref} (${rule.argv.join(" ")})`, holder: rule.holder ?? gl.ANY }]);
}

/**
 * chaos perms allow|ask|deny --external <pattern> [scope], perms rm --external <id>: the owner, at a real
 * terminal, only; the file must be trusted, as for [board] edits (perms-external.ts holds the rules).
 */
export async function editExternalRules(db: Database, ctx: Ctx, o: { tty: boolean }, verb: "allow" | "ask" | "deny" | "rm", spec: ExtSpec & { holder?: string }) {
  ownerAtTty(ctx, o, `${verb} --external`);
  const cur = loadRules(db);
  if (!cur.trusted) throw new BoardError(`${cur.path} changed outside the board`, "conflict", `check it: ${PRODUCT.cli} perms list; then trust it: ${PRODUCT.cli} perms accept`);
  const r = editExternal(cur.file.external, verb, spec, { maxDays: (require("./grant-duration") as typeof import("./grant-duration")).maxDays(db, "perms.external") });
  if (r.rule && r.rule.decision === "allow") {
    const holder = gl.holderFor(gl.callerOf(db, ctx), spec.holder);
    if (holder !== gl.ANY) r.rule.holder = holder;
  } else if (spec.holder) throw new BoardError("--holder binds an allow rule; ask and deny hold for everyone", "invalid", `${PRODUCT.cli} perms ${verb} --external "…"`);
  const gone = verb === "rm" ? cur.file.external.find((x) => x.id === (spec.id ?? spec.pattern)) : null;
  const rule = r.rule;
  const rows: gl.GrantRecord[] = [];
  if (gone) rows.push(gone.decision === "allow" ? { event: "revoke", source: "external", ref: gone.id, command: `perms rm --external ${gone.id} (${gone.argv.join(" ")})`, holder: gone.holder ?? gl.ANY }
    : { event: "grant", source: `external-${gone.decision}`, ref: gone.id, command: `perms rm --external ${gone.id} (${gone.argv.join(" ")})`, scope: `no longer ${gone.decision === "deny" ? "refused" : "asked"}: ${gone.argv.join(" ")}` });
  if (rule) {
    const scope = [rule.class ?? null, rule.repo ? `repo ${rule.repo}` : null, rule.remote ? `remote ${rule.remote}` : null, rule.branch ? `branch ${rule.branch}` : null, rule.capability ? `capability ${rule.capability}` : null].filter(Boolean).join(" · ");
    const until = rule.until ? Math.floor(new Date(`${rule.until}T23:59:59`).getTime() / 1000) : null;
    rows.push(rule.decision === "allow"
      ? { event: "grant", source: "external", ref: rule.id, command: `perms allow --external "${rule.argv.join(" ")}"${rule.until ? ` --until ${rule.until}` : ""}`, scope: scope || "an external command", until, holder: rule.holder ?? gl.ANY }
      : { event: "revoke", source: `external-${rule.decision}`, ref: rule.id, command: `perms ${rule.decision} --external "${rule.argv.join(" ")}"`, scope: `${rule.decision === "deny" ? "refused" : "asked first"} everywhere` });
  }
  saveLedgered(db, ctx, { ...cur.file, external: r.rules }, rows);
  return r.rule;
}

/** A `secrets run` line as the CLI matches it (a --cwd under the home folder written ~/…); anything else trimmed. */
function runLine(s: string) {
  const t = s.trim().replace(/\s+/g, " ");
  if (!/^secrets run /.test(t)) return t;
  try { return parseRun(t.split(" ").slice(2)).line; } catch { return t; }
}

// --- applying them --------------------------------------------------------------------------------

const paneOf = (ctx: Ctx) => ctx.actor.replace(/^(cli|mcp):/, "");

/**
 * What the rules and the mode say about an agent's command. Rules first (deny, ask, allow); then, with no
 * rule, explicit mode passes it to the command's own checks and audit mode goes by its class (perm-classes.ts).
 * In audit mode a secret-class command needs an exact allow rule (no *), never a class or a wildcard.
 */
export function verdict(rules: Rules, mode: Mode, cmd: string, pane?: string | null) {
  const k = classify(cmd);
  const klass = k?.id ?? "unclassified";
  const { decision, rule } = decide(rules, cmd, pane);
  if (decision === "deny") return { decision: "refused" as const, klass, by: `rule deny: ${rule}`, ask: false };
  if (decision === "ask") return { decision: "refused" as const, klass, by: `rule ask: ${rule}`, ask: true };
  if (decision === "allow") {
    if (mode === "audit" && k?.kind === "secret" && rule!.includes("*"))
      return { decision: "refused" as const, klass, by: `audit: ${klass} needs an exact rule, not "${rule}"`, ask: false };
    return { decision: "allowed" as const, klass, by: `rule allow: ${rule}`, ask: false };
  }
  if (mode === "explicit") return { decision: "passed" as const, klass, by: "no rule: the command's own checks", ask: false };
  if (k?.kind === "go") return { decision: "allowed" as const, klass, by: `class ${k.id}: ${k.label}`, ask: false };
  if (k?.kind === "secret") return { decision: "refused" as const, klass, by: "audit: secrets, permissions, settings and backups need an exact allow rule", ask: false };
  return { decision: "refused" as const, klass, by: k ? `class ${k.id} (A-gate): ${k.label}` : "audit: a command no class names", ask: false };
}

/** The exit code a command's error means, as the CLI exits with it. */
export const exitOf = (e: unknown) => (e instanceof BoardError && e.code === "invalid" ? 2 : 1);

/**
 * Hold an agent's command to the rules and the mode: the ctx to run it with (as the owner when a rule or
 * an audit class allows it), and `done(exit)` to journal it once it has run. A refusal is journaled and
 * thrown. The owner passes, unjournaled.
 */
export function admit(db: Database, ctx: Ctx, cmd: string, names: string[] = []): { ctx: Ctx; done: (exit: number) => void } {
  if (ctx.role === "owner" || ctx.role === "import") return { ctx, done: () => {} };
  const l = loadRules(db);
  const v = can<ReturnType<typeof verdict>>(db, { pane: paneOf(ctx), agent_token: "" }, { action: "command", resource: "perms/board", detail: { cmd, loaded: l } }).hold;
  const entry = { actor: ctx.actor, session: ctx.session ?? null, pane: paneOf(ctx), mode: l.mode, command: cmd, class: v.klass, decision: v.decision, by: v.by };
  const ruled = v.by.startsWith("rule ");
  const log = (d: "allowed" | "refused") => ruled && logUse(db, { actor: ctx.actor, session: ctx.session, pane: paneOf(ctx), host: deps.here()[0] ?? "", names, command: cmd, decision: d, why: v.by.replace(/^rule /, "") });
  if (v.decision === "refused") {
    journal.append(db, { ...entry, exit: 1 });
    log("refused");
    if (v.ask) {
      const { call } = require("./api") as typeof import("./api");
      call(db, "item.add", { table: INBOX, key: `perm-ask:${sha(cmd).slice(0, 12)}`, title: `${paneOf(ctx)} asks to run: ${cmd}`.slice(0, 200), needs_you: true, ask: `${PRODUCT.cli} ${cmd}` }, { actor: "perms", role: "owner" });
      throw new BoardError(`${cmd}: needs the owner's OK (${v.by}); it's on their Approvals page`, "forbidden", "wait for the owner to run it, or ask them to allow it");
    }
    const deny = /^rule deny: (.*)$/.exec(v.by);
    throw new BoardError(deny ? `${cmd}: denied by the owner's rule "${deny[1]}"` : `${cmd}: refused (${v.by})`, "forbidden", `${PRODUCT.cli} perms check ${cmd}`);
  }
  const done = (exit: number) => { journal.append(db, { ...entry, exit }); };
  if (v.decision === "passed") return { ctx, done };
  log("allowed");
  return { ctx: { ...ctx, role: "owner", granted: v.by.replace(/^rule /, "") }, done };
}

/** chaos perms check <command…>: which rule or class decides, for whom, and why. One fact per row. */
export function checkLines(db: Database, ctx: Ctx, cmd: string) {
  cmd = runLine(cmd);
  const l = loadRules(db);
  const v = can<ReturnType<typeof verdict>>(db, { pane: ctx.role === "owner" ? null : paneOf(ctx), agent_token: "" }, { action: "command", resource: "perms/board", detail: { cmd, loaded: l } }).hold;
  const you = ctx.role === "owner" ? "You: the owner (never held by the rules)" : `You: ${ctx.actor}, an agent`;
  const { rule } = decide(l.rules, cmd, ctx.role === "owner" ? null : paneOf(ctx));
  const what = v.decision === "passed"
    ? (/^secrets run \S.* --host \S+/.test(cmd) ? "no rule: refused (a secret on a host needs an exact allow rule)" : "no rule: the command's own checks apply (owner-only commands refuse agents)")
    : v.by.startsWith("rule deny") ? `deny, by "${rule}" (deny beats ask and allow)`
    : v.ask ? `ask, by "${rule}": refused, and put on the owner's Approvals page`
    : v.by.startsWith("rule allow") ? `allow, by "${rule}": an agent runs it as the owner`
    : v.decision === "allowed" ? `${v.by}: an agent runs it as the owner`
    : `refused, ${v.by}`;
  return [you, `Command: ${cmd}`, `For agents: ${what}`, `Mode: ${l.mode} · class ${v.klass}`, ...(l.trusted ? [] : [`${l.path} changed outside the board: only its deny rules count, in explicit mode (${PRODUCT.cli} perms accept)`])];
}

export function listLines(db: Database) {
  const l = loadRules(db);
  const rows = LISTS.flatMap((d) => l.file[d].map((p) => `${d.padEnd(5)}  ${p}`));
  return [
    `File: ${l.path}${l.exists ? "" : " (none yet)"}`,
    `Mode: ${l.mode}${l.mode === "audit" ? " (agents' commands with no rule go by class; chaos perms review)" : ""}`,
    ...(l.trusted ? [] : [`Changed outside the board: only deny counts until ${PRODUCT.cli} perms accept`]),
    "", `[board] rules for ${PRODUCT.cli} commands`,
    ...(rows.length ? rows : ["No rules: agents get what each command allows them"]),
    ...externalLines(db, l.file.external, l.trusted),
    ...capabilitiesLines(db),
  ];
}

// --- the review journal ---------------------------------------------------------------------------

const hm = (ms: number) => localStamp(ms).slice(5);

/** chaos perms review [--since T] [--by P] [--denied] [--needs] [--short]: the journal, oldest first, and the chain's state. */
export function reviewLines(db: Database, f: journal.Filter & { short?: boolean }) {
  const rows = journal.list(db, f);
  const chain = journal.verify(db);
  const n = journal.needsReview(db);
  const head = `${n} to review (allowed by class, not yet accepted, revoked or seen) · chain ${chain.ok ? `ok, ${chain.rows} rows` : `BROKEN: ${chain.why}`}`;
  const line = (r: (typeof rows)[number]) => {
    const who = r.pane || r.actor;
    if (r.decision === "review") return `#${r.id} ${hm(r.at)} ${who} review ${r.review} #${r.ref}${r.by ? `: ${r.by}` : ""}`;
    const mark = r.reviewed ? ` [${r.reviewed}]` : r.decision === "allowed" && r.by.startsWith("class ") ? " [to review]" : "";
    return f.short
      ? `#${r.id} ${hm(r.at)} ${who} ${r.decision} ${r.class} exit ${r.exit ?? "-"} | ${r.command.slice(0, 80)}${mark}`
      : `#${r.id} ${hm(r.at)} ${who}${r.session ? ` (session ${r.session})` : ""} · ${r.mode} · ${r.decision} · ${r.class} · exit ${r.exit ?? "-"}${mark}\n    ${r.command}\n    by ${r.by}`;
  };
  return { head, rows, text: [head, ...(rows.length ? rows.map(line) : ["No entries match."])].join("\n") };
}

/**
 * chaos perms review accept|revoke|seen <id>: the owner, at a terminal. accept makes the entry's command an
 * exact allow rule; revoke removes that rule (when it's there) and marks the entry; seen only marks it.
 */
export async function review(db: Database, ctx: Ctx, o: { tty: boolean }, act: journal.Review, id: number) {
  ownerAtTty(ctx, o, `review ${act}`);
  const r = journal.get(db, id);
  if (!r || r.decision === "review") throw new BoardError(`no journal entry #${id} to review`, "not_found", `${PRODUCT.cli} perms review`);
  let note = "";
  if (act === "accept") {
    if (r.decision !== "allowed") throw new BoardError(`#${id} was ${r.decision}; only an allowed command becomes a rule`, "invalid", `add one by hand: ${PRODUCT.cli} perms allow "<command>"`);
    if (r.redacted) throw new BoardError(`#${id}'s command had a value taken out, so it can't be an exact rule`, "invalid", `add one by hand: ${PRODUCT.cli} perms allow "<command>"`);
    if (r.command.includes("*")) throw new BoardError(`#${id}'s command has a *, which a rule reads as a wildcard`, "invalid", `add one by hand: ${PRODUCT.cli} perms allow "<command>"`);
    await editRules(db, ctx, o, "allow", r.command);
    note = `allow ${r.command}`;
  }
  if (act === "revoke") {
    const had = loadRules(db).file.allow.includes(runLine(r.command));
    if (had) await editRules(db, ctx, o, "rm", r.command);
    note = had ? `removed allow ${r.command}` : "no exact rule to remove";
  }
  const at = journal.append(db, { actor: ctx.actor, session: ctx.session ?? null, pane: "owner", mode: loadRules(db).mode, command: `perms review ${act} ${id}`, class: "secret", decision: "review", by: note, exit: 0, ref: id, review: act });
  return { id: at, note };
}
