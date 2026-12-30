// chaos ops (docs/ops.md): named operations an agent may run under a grant the owner adds at a terminal.
// The op files live outside the repo (ops-file.ts parses them). This module holds the grants (bound to an
// op's digest and version, with an expiry of at most 14 days), the run state machine (checks, dry run, apply, verify,
// rollback), the halt switch, and the audit: one perm_journal row per run and per owner action, and a run
// record with load and disk before and after. Destructive, merge, release and publish ops never apply:
// they prepare and print the owner's line (R9).
import type { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import { CONFIG } from "./config";
import { hostArgv } from "./compute";
import { bindArgs, capabilityLines, fill, loadCapabilities, loadOps, type Check, type Op } from "./ops-file";
import { append, verify as verifyJournal } from "./perm-journal";
import { here, start as runStart, end as runEnd } from "./runs";
import { getSetting } from "./settings";
import { redact } from "./prompt";
import { parseSpend } from "./stats";
import { BoardError, type Ctx } from "./store";
import { nowS } from "./clock";
import * as gl from "./grant-ledger";
import { can } from "./rules";

export type Outcome = "ok" | "dry-run" | "prepared" | "refused" | "failed" | "rolled-back" | "rollback-failed" | "halted";

// ---- the executor: the only thing that touches a machine (tests pass a fake) -------------------------
export interface ExecResult { code: number; out: string; job?: string | null; timedOut?: boolean; aborted?: boolean }
export interface RunOpts { timeout_s: number; fleetq: { label: string; pane: string | null; run: string } | null; signal: AbortSignal }
export interface FqJob { id: string; state: string; labels: string[] }
export interface Executor {
  run(machine: string, argv: string[], o: RunOpts): Promise<ExecResult>;
  fleetqJobs(): Promise<FqJob[] | null>;
  cancel(job: string): Promise<void>;
  ghLogin(): Promise<string | null>;
}

const FINISHED = new Set(["succeeded", "failed", "interrupted", "cancelled", "timed_out", "spawn_failed", "monitoring_failed", "stalled"]);
const shq = (s: string): string => (s.startsWith("~/") ? `~/${shq(s.slice(2))}` : /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
const tilde = (s: string) => (s === "~" ? homedir() : s.startsWith("~/") ? `${homedir()}/${s.slice(2)}` : s);

async function spawn(argv: string[], timeout_s: number, signal: AbortSignal): Promise<ExecResult> {
  let p: ReturnType<typeof Bun.spawn>;
  try { p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" }); } catch (e) { return { code: 127, out: String((e as Error).message) }; }
  let timedOut = false, aborted = false;
  const t = setTimeout(() => { timedOut = true; p.kill(); }, timeout_s * 1000);
  const onAbort = () => { aborted = true; p.kill(); };
  signal.addEventListener("abort", onAbort, { once: true });
  const [out, err] = await Promise.all([new Response(p.stdout as ReadableStream).text(), new Response(p.stderr as ReadableStream).text()]);
  const code = await p.exited;
  clearTimeout(t); signal.removeEventListener("abort", onAbort);
  return { code: timedOut || aborted ? 124 : code, out: (out + (err ? `\n${err}` : "")).trim(), timedOut, aborted };
}

/** Local argv runs as is (~ expanded); another machine gets it over ssh, each word quoted; fleetq when the op says. */
export const realExecutor: Executor = {
  async run(machine, argv, o) {
    if (o.fleetq) {
      const sub = await spawn(["fleetq", "submit", "--json", "--timeout", `${o.timeout_s}s`, "--label", o.fleetq.label, ...(o.fleetq.pane ? ["--label", `pane=${o.fleetq.pane}`] : []), "--label", `run=${o.fleetq.run}`, "--", ...argv], 60, o.signal);
      let id: string | null = null;
      try { const j = JSON.parse(sub.out); id = j.id ?? j.job?.id ?? null; } catch {}
      if (!id) return { code: sub.code || 1, out: `fleetq submit gave no job id: ${sub.out.slice(0, 300)}` };
      const w = await spawn(["fleetq", "wait", id], o.timeout_s + 120, o.signal);
      if (w.aborted || w.timedOut) { await this.cancel(id); return { code: 124, out: w.out, job: id, aborted: w.aborted, timedOut: w.timedOut }; }
      const jobs = await this.fleetqJobs();
      const state = jobs?.find((j) => j.id === id)?.state ?? "unknown";
      const logs = await spawn(["fleetq", "logs", id], 60, new AbortController().signal);
      return { code: state === "succeeded" ? 0 : 1, out: logs.out, job: id, timedOut: state === "timed_out" };
    }
    if (machine === here() || machine === "local") return spawn(argv.map(tilde), o.timeout_s, o.signal);
    const target = CONFIG.hostSsh?.[machine] ?? machine;
    return spawn(hostArgv(CONFIG.hostProbe ?? ["ssh", "-o", "BatchMode=yes"], target, argv.map(shq).join(" ")), o.timeout_s, o.signal);
  },
  async fleetqJobs() {
    const r = await spawn(["fleetq", "jobs", "--all", "--json"], 30, new AbortController().signal);
    try {
      const j = JSON.parse(r.out);
      return (Array.isArray(j) ? j : j.jobs ?? []).map((x: any) => ({ id: x.job?.id ?? x.id, state: x.job?.state ?? x.state, labels: x.job?.labels ?? x.labels ?? [] }));
    } catch { return null; }
  },
  async cancel(job) { await spawn(["fleetq", "cancel", job], 30, new AbortController().signal); },
  async ghLogin() { const r = await spawn(["gh", "api", "user", "--jq", ".login"], 20, new AbortController().signal); return r.code === 0 ? r.out.trim() : null; },
};

// ---- storage ----------------------------------------------------------------------------------------
export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS ops_grants (id INTEGER PRIMARY KEY, op TEXT NOT NULL, digest TEXT NOT NULL, until INTEGER NOT NULL,
      cap_usd REAL, used_usd REAL NOT NULL DEFAULT 0, by TEXT NOT NULL, at INTEGER NOT NULL, journal INTEGER NOT NULL, revoked_at INTEGER, revoked_why TEXT);
    CREATE TABLE IF NOT EXISTS ops_runs (id INTEGER PRIMARY KEY, op TEXT NOT NULL, digest TEXT NOT NULL, args TEXT NOT NULL, actor TEXT NOT NULL,
      mode TEXT NOT NULL, state TEXT NOT NULL, pid INTEGER, grant_id INTEGER, run_id INTEGER, jobs TEXT NOT NULL DEFAULT '[]', detail TEXT NOT NULL DEFAULT '{}',
      started_at INTEGER NOT NULL, ended_at INTEGER, journal INTEGER, cleared_at INTEGER);
    CREATE INDEX IF NOT EXISTS ops_runs_op ON ops_runs (op, id);
    CREATE TABLE IF NOT EXISTS ops_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS ops_versions (op TEXT NOT NULL, n INTEGER NOT NULL, digest TEXT NOT NULL, seen_at INTEGER NOT NULL, PRIMARY KEY (op, n));`);
  if (!db.query("SELECT 1 FROM pragma_table_info('ops_grants') WHERE name = 'version'").get()) db.exec("ALTER TABLE ops_grants ADD COLUMN version INTEGER");
  // The holder a grant is bound to (grant-ledger.ts): a pane, "any", or null for a grant made before holders.
  if (!db.query("SELECT 1 FROM pragma_table_info('ops_grants') WHERE name = 'holder'").get()) db.exec("ALTER TABLE ops_grants ADD COLUMN holder TEXT; ALTER TABLE ops_grants ADD COLUMN holder_token TEXT;");
}

/**
 * The op's version: a count of the digests the board has seen for it, in order. Putting a file back byte
 * for byte gives its old digest a new version, so a grant made before the edit stays void.
 */
export function versionOf(db: Database, op: Op, now = nowS()): number {
  ensure(db);
  const last = db.query<{ n: number; digest: string }, [string]>("SELECT n, digest FROM ops_versions WHERE op = ? ORDER BY n DESC LIMIT 1").get(op.name);
  if (last?.digest === op.digest) return last.n;
  const n = (last?.n ?? 0) + 1;
  db.run("INSERT INTO ops_versions (op, n, digest, seen_at) VALUES (?, ?, ?, ?)", [op.name, n, op.digest, now]);
  return n;
}

export function opsDir(db: Database): string {
  return tilde(process.env.CHAOS_OPS_DIR || String(getSetting(db, "ops.dir")));
}
export function findOp(db: Database, name: string): Op {
  const { ops, refused } = loadOps(opsDir(db));
  const op = ops.find((o) => o.name === name);
  if (op) return op;
  const r = refused.find((x) => x.file === `${name}.op.toml`);
  if (r) throw new BoardError(r.why, "invalid", `fix ${opsDir(db)}/${r.file}; chaos ops list shows why each file is refused`);
  throw new BoardError(`no op "${name}"`, "not_found", "chaos ops list");
}

export interface Grant { id: number; op: string; digest: string; version: number | null; until: number; cap_usd: number | null; used_usd: number; by: string; at: number; journal: number; revoked_at: number | null; revoked_why: string | null; holder: string | null; holder_token: string | null }
const ownerAtTty = (ctx: Ctx, tty: boolean, what: string) => {
  if (ctx.role !== "owner" || ctx.granted || !tty) throw new BoardError(`only the owner, at a terminal, can ${what}`, "forbidden", `the owner types: chaos ops ${what} … in their own terminal`);
};
const journal = (db: Database, ctx: Ctx, command: string, decision: "allowed" | "refused", by: string, exit: number | null) =>
  append(db, { actor: ctx.actor, session: ctx.session ?? null, pane: ctx.actor.includes(":") ? ctx.actor.slice(ctx.actor.indexOf(":") + 1) : "", mode: "ops", command, class: "ops", decision, by, exit });

export const isHalted = (db: Database) => { ensure(db); return !!db.query("SELECT 1 FROM ops_meta WHERE key = 'halted'").get(); };

/**
 * The live grant for an op, or why there is none. A grant counts only when its journal row is the owner's and the chain holds.
 * With `who`, only a grant for that pane (or for any agent) counts: a grant made for one holder is refused for another.
 */
export function grantFor(db: Database, op: Op, now = nowS(), who?: { pane: string | null; agent_token: string }): { grant: Grant } | { why: string } {
  ensure(db);
  const v = versionOf(db, op, now);
  const live = db.query<Grant, [string]>("SELECT * FROM ops_grants WHERE op = ? AND revoked_at IS NULL ORDER BY id DESC").all(op.name);
  if (!live.length) return { why: `${op.name} has no grant` };
  const g = who ? live.find((x) => gl.holderCovers(x.holder, x.holder_token, who)) : live[0];
  if (!g) return { why: `${op.name}'s grant is for ${live[0].holder}, not ${who!.pane ?? "a caller with no pane"}: a grant covers only its holder` };
  const end = (require("./grant-duration") as typeof import("./grant-duration")).effectiveUntil(db, "ops", g.at, g.until);
  if (end <= now) return { why: `${op.name}'s grant expired ${day(end)}${end < g.until ? " (grants.max_duration was lowered)" : ""}` };
  if (g.digest !== op.digest) return { why: `${op.name} changed since its grant (digest ${g.digest.slice(0, 8)} → ${op.digest.slice(0, 8)}): the owner grants it again` };
  if (g.version != null && g.version !== v) return { why: `${op.name} was changed and put back since its grant (version ${g.version} → ${v}): the owner grants it again` };
  const j = db.query<{ actor: string; command: string }, [number]>("SELECT actor, command FROM perm_journal WHERE id = ?").get(g.journal);
  if (!j || j.actor !== "cli:owner" || j.command !== redact(grantLine(g))) return { why: `${op.name}'s grant #${g.id} has no matching owner entry in the journal: ignored` };
  const chain = verifyJournal(db);
  if (!chain.ok) return { why: `the review journal's chain is broken (${chain.why}): no grant counts until it's checked (chaos perms review)` };
  return { grant: g };
}

/** An op's live grant for any holder (ops list, describe): the same decision, every holder's grant counting. */
const anyGrant = (db: Database, op: Op, now: number) => can<ReturnType<typeof grantFor>>(db, { pane: null, agent_token: "no token" }, { action: "run", resource: `ops/${op.name}`, detail: { op, anyHolder: true }, now }).hold;

/** The journal line of a grant: what a grant row must match to count (the value guard applied the same way). */
const grantLine = (g: Pick<Grant, "op" | "until" | "digest" | "version" | "cap_usd"> & Partial<Pick<Grant, "holder" | "holder_token">>) =>
  `ops grant ${g.op} --until ${new Date(g.until * 1000).toISOString()} --digest ${g.digest.slice(0, 16)}${g.version != null ? ` --version ${g.version}` : ""}${g.cap_usd != null ? ` --cap ${g.cap_usd}` : ""}${g.holder ? ` --holder ${g.holder}` : ""}${g.holder_token ? ` --holder-token ${g.holder_token}` : ""}`;

/** YYYY-MM-DD (to the end of that day, local time) or YYYY-MM-DDTHH:MM. */
export function parseUntil(s: string, now = nowS()): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2}))?$/.exec(s.trim());
  if (!m) throw new BoardError(`--until is a date like 2026-12-31 or 2026-12-31T18:00; got "${s}"`, "invalid", "chaos ops grant <op> --until 2026-12-31");
  const d = m[4] ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : new Date(+m[1], +m[2] - 1, +m[3], 23, 59, 59);
  const t = Math.floor(d.getTime() / 1000);
  if (t <= now) throw new BoardError(`--until ${s} has passed`, "invalid", "a date in the future");
  return t;
}

export function grant(db: Database, ctx: Ctx, o: { tty: boolean; op: string; until: string; cap?: number; holder?: string }, now = nowS()): Grant {
  ownerAtTty(ctx, o.tty, "grant");
  const op = findOp(db, o.op);
  if (op.approval === "free") throw new BoardError(`${op.name} is a read op: it needs no grant`, "invalid", `chaos ops run ${op.name}`);
  if (op.approval === "owner-line") throw new BoardError(`${op.name} is ${op.class}: no grant can cover it; it prepares and prints your line`, "forbidden", `chaos ops run ${op.name}`);
  const until = (require("./grant-duration") as typeof import("./grant-duration")).untilFor(db, "ops", o.until, now);
  let cap: number | null = null;
  if (op.spend) {
    if (!(Number(o.cap) > 0)) throw new BoardError(`${op.name} spends: give the grant a cap`, "invalid", `chaos ops grant ${op.name} --until ${o.until} --cap ${op.spend.cap_usd}`);
    if (Number(o.cap) > op.spend.cap_usd) throw new BoardError(`--cap ${o.cap} is over the op's own cap ($${op.spend.cap_usd})`, "invalid", `--cap ${op.spend.cap_usd} or less`);
    cap = Number(o.cap);
  } else if (o.cap !== undefined) throw new BoardError(`${op.name} doesn't spend: --cap is only for spend ops`, "invalid", `chaos ops grant ${op.name} --until ${o.until}`);
  ensure(db);
  const caller = gl.callerOf(db, ctx);
  const holder = gl.holderFor(caller, o.holder);
  const holder_token = caller.agent_token !== "no token" && holder === caller.pane ? caller.agent_token : null;
  return gl.inTx(db, () => {
    // A new grant replaces the op's live grant for the same holder; grants for other holders stand.
    const replaced = db.query<{ id: number }, [string, string]>("SELECT id FROM ops_grants WHERE op = ? AND revoked_at IS NULL AND COALESCE(holder, 'any') = ?").all(op.name, holder).map((x) => x.id);
    for (const id of replaced) db.run("UPDATE ops_grants SET revoked_at = ?, revoked_why = 'replaced by a new grant' WHERE id = ?", [now, id]);
    const version = versionOf(db, op, now);
    const j = journal(db, ctx, grantLine({ op: op.name, until, digest: op.digest, version, cap_usd: cap, holder, holder_token }), "allowed", "the owner, at a terminal", 0);
    const id = Number(db.run("INSERT INTO ops_grants (op, digest, version, until, cap_usd, by, at, journal, holder, holder_token) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [op.name, op.digest, version, until, cap, ctx.actor, now, j, holder, holder_token]).lastInsertRowid);
    for (const r of replaced) gl.record(db, ctx, { event: "revoke", source: "ops", ref: r, command: `ops grant ${op.name} (replaced by grant ${id})`, holder }, now, caller);
    gl.record(db, ctx, { event: "grant", source: "ops", ref: id, command: `ops grant ${op.name} --until ${day(until)}${cap != null ? ` --cap ${cap}` : ""} --holder ${holder}`, scope: `run op ${op.name}`, until, cap, holder }, now, caller);
    return db.query<Grant, [number]>("SELECT * FROM ops_grants WHERE id = ?").get(id)!;
  });
}

/** End one grant by its id (Approvals → Grants, chaos grants revoke). Anyone may: it only takes power away. Journaled and ledgered. */
export function revokeGrant(db: Database, ctx: Ctx, id: number, why = "revoked", now = nowS()): number {
  ensure(db);
  return gl.inTx(db, () => {
    const g = db.query<Grant, [number]>("SELECT * FROM ops_grants WHERE id = ? AND revoked_at IS NULL").get(id);
    if (!g) throw new BoardError(`no live ops grant ${id}`, "not_found", "chaos ops status");
    db.run("UPDATE ops_grants SET revoked_at = ?, revoked_why = ? WHERE id = ?", [now, why, id]);
    journal(db, ctx, `ops revoke ${g.op} (grant ${id})`, "allowed", "1 grant revoked", 0);
    gl.record(db, ctx, { event: "revoke", source: "ops", ref: id, command: `ops revoke ${g.op}`, holder: g.holder }, now);
    return 1;
  });
}

/** Anyone may revoke: it only takes power away. Journaled. */
export function revoke(db: Database, ctx: Ctx, name: string, why = "revoked", now = nowS()): number {
  ensure(db);
  return gl.inTx(db, () => {
    const live = db.query<{ id: number; holder: string | null }, [string]>("SELECT id, holder FROM ops_grants WHERE op = ? AND revoked_at IS NULL").all(name);
    const n = db.run("UPDATE ops_grants SET revoked_at = ?, revoked_why = ? WHERE op = ? AND revoked_at IS NULL", [now, why, name]).changes;
    journal(db, ctx, `ops revoke ${name}`, "allowed", n ? `${n} grant revoked` : "no live grant", 0);
    const caller = gl.callerOf(db, ctx);
    for (const g of live) gl.record(db, ctx, { event: "revoke", source: "ops", ref: g.id, command: `ops revoke ${name}`, holder: g.holder }, now, caller);
    return n;
  });
}

const alive = (pid: number | null) => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch { return false; } };

/** The kill switch, anyone's: stop running ops (their own handlers cancel fleetq jobs and roll back), revoke every grant, refuse runs until the owner resumes. */
export function halt(db: Database, ctx: Ctx, kill: (pid: number) => void = (p) => process.kill(p, "SIGTERM"), now = nowS()) {
  ensure(db);
  const running = db.query<{ id: number; op: string; pid: number | null }, []>("SELECT id, op, pid FROM ops_runs WHERE state = 'running'").all();
  const stopped: string[] = [];
  for (const r of running) if (alive(r.pid)) { try { kill(r.pid!); stopped.push(`${r.op} (run ${r.id})`); } catch {} } else db.run("UPDATE ops_runs SET state = 'halted', ended_at = ? WHERE id = ?", [now, r.id]);
  return gl.inTx(db, () => {
    const live = db.query<{ id: number; op: string; holder: string | null }, []>("SELECT id, op, holder FROM ops_grants WHERE revoked_at IS NULL").all();
    const revoked = live.map((g) => g.op);
    db.run("UPDATE ops_grants SET revoked_at = ?, revoked_why = 'halt' WHERE revoked_at IS NULL", [now]);
    db.run("INSERT INTO ops_meta (key, value) VALUES ('halted', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [JSON.stringify({ by: ctx.actor, at: now })]);
    journal(db, ctx, "ops halt", "allowed", `stopped ${stopped.length}, revoked ${revoked.length}`, 0);
    const caller = gl.callerOf(db, ctx);
    for (const g of live) gl.record(db, ctx, { event: "revoke", source: "ops", ref: g.id, command: `ops halt (revokes ${g.op})`, holder: g.holder }, now, caller);
    gl.record(db, ctx, { event: "revoke", source: "ops-control", ref: "halt", command: "ops halt", scope: "no op runs until the owner resumes" }, now, caller);
    return { stopped, revoked };
  });
}

export function resume(db: Database, ctx: Ctx, tty: boolean) {
  ownerAtTty(ctx, tty, "resume");
  ensure(db);
  gl.ledgered(db, ctx, () => ({ event: "grant", source: "ops-control", ref: "halt", command: "ops resume", scope: "ops run again under fresh grants" }), () => {
    db.run("DELETE FROM ops_meta WHERE key = 'halted'");
    journal(db, ctx, "ops resume", "allowed", "the owner, at a terminal", 0);
  });
}

/** A run that ended rollback-failed blocks its op until the owner clears it. */
export function clear(db: Database, ctx: Ctx, tty: boolean, name: string, now = nowS()) {
  ownerAtTty(ctx, tty, "clear");
  ensure(db);
  return gl.ledgered(db, ctx, (n) => (n ? { event: "grant", source: "ops-control", ref: `clear:${name}`, command: `ops clear ${name}`, scope: `${name} may run again after a failed rollback` } : null), () => {
    const n = db.run("UPDATE ops_runs SET cleared_at = ? WHERE op = ? AND state = 'rollback-failed' AND cleared_at IS NULL", [now, name]).changes;
    journal(db, ctx, `ops clear ${name}`, "allowed", `${n} cleared`, 0);
    return n;
  }, now);
}

// ---- a run ------------------------------------------------------------------------------------------
export interface CheckSeen { message: string; ok: boolean; saw: string }
export interface StepSeen { step: string; argv: string[]; code: number; out: string; job?: string | null; ms: number }
export interface RunResult {
  id: number | null; op: string; outcome: Outcome; why: string; args: Record<string, string>;
  checks: CheckSeen[]; steps: StepSeen[]; grant: Grant | null; line: string | null;
  /** The owner's grant line, when a run is refused for want of a grant. */
  ask: string | null;
  before: { load: number | null; free: number | null } | null; after: { load: number | null; free: number | null } | null;
  journal: number | null; needs: number | null; run_record: number | null;
  /** The owner approval this run applied under (merge and release ops with `approves`), and the action it named. */
  approval?: { id: number; what: string } | null;
}

const GIB = 2 ** 30;
export function parseSize(s: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*(k|m|g|t)i?b?$/i.exec(s.trim());
  if (!m) throw new Error(`a size is like 45GiB; got "${s}"`);
  return Number(m[1]) * 1024 ** ("kmgt".indexOf(m[2].toLowerCase()) + 1);
}
export const loadOf = (out: string): number | null => { const m = /load averages?:\s*([\d.]+)/.exec(out) ?? /^\{?\s*([\d.]+)/.exec(out.trim()); return m ? Number(m[1]) : null; };
/** df -k: the free bytes of the last line (the volume holding the path). */
export const freeOf = (out: string): number | null => { const l = out.trim().split("\n").at(-1)?.trim().split(/\s+/); return l && l.length >= 4 && /^\d+$/.test(l[3]) ? Number(l[3]) * 1024 : null; };

async function runCheck(ex: Executor, machine: string, c: Check, vals: Record<string, string>, signal: AbortSignal): Promise<CheckSeen> {
  const a = fill(c.args, vals);
  const on = (argv: string[]) => ex.run(machine, argv, { timeout_s: 30, fleetq: null, signal });
  const res = (ok: boolean, saw: string): CheckSeen => ({ message: fill([c.message], vals)[0], ok, saw });
  switch (c.kind) {
    case "load-below": { const r = await on(["uptime"]); const l = loadOf(r.out); return l == null ? res(false, `couldn't read the load: ${r.out.slice(0, 120)}`) : res(l < Number(a[0]), `load ${l}`); }
    case "free-disk-above": { const r = await on(["df", "-k", a[1]]); const f = freeOf(r.out); return f == null ? res(false, `couldn't read df: ${r.out.slice(0, 120)}`) : res(f > parseSize(a[0]), `${(f / GIB).toFixed(0)} GiB free`); }
    case "git-clean": { const r = await on(["git", "-C", a[0], "status", "--porcelain"]); return r.code ? res(false, r.out.slice(0, 160) || `git exited ${r.code}`) : res(!r.out.trim(), r.out.trim() ? `${r.out.trim().split("\n").length} changed files` : "clean"); }
    case "git-at": {
      const t = await on(["git", "-C", a[0], "describe", "--tags", "--exact-match"]);
      if (t.code === 0 && t.out.trim() === a[1]) return res(true, `at ${a[1]}`);
      const h = await on(["git", "-C", a[0], "rev-parse", "HEAD"]);
      return res(h.code === 0 && a[1].length >= 7 && h.out.trim().startsWith(a[1]), `at ${t.code === 0 ? t.out.trim() : h.out.trim().slice(0, 12)}`);
    }
    case "git-remote-tag": { const r = await on(["git", "-C", a[0], "ls-remote", "--tags", "origin", `refs/tags/${a[1]}`]); return res(r.code === 0 && r.out.includes(`refs/tags/${a[1]}`), r.code === 0 ? (r.out.trim() ? `${a[1]} is on origin` : `origin has no ${a[1]}`) : r.out.slice(0, 160)); }
    case "no-fleetq-job": {
      const jobs = await ex.fleetqJobs();
      if (!jobs) return res(false, "couldn't read fleetq's jobs");
      const hit = jobs.filter((j) => !FINISHED.has(j.state) && j.labels.some((l) => l === a[0] || l.startsWith(a[0])));
      return res(!hit.length, hit.length ? `${hit.length} ${hit[0].state}: ${hit[0].labels.join(" ")}` : "none");
    }
    case "no-process": { const r = await on(["pgrep", "-f", a[0]]); return res(r.code === 1, r.code === 1 ? "none" : r.code === 0 ? `pid ${r.out.trim().split("\n").join(", ")}` : `pgrep exited ${r.code}`); }
    case "path-exists": { const r = await on(["test", "-e", a[0]]); return res(r.code === 0, r.code === 0 ? "there" : "missing"); }
    case "host-reachable": { const r = await on(["true"]); return res(r.code === 0, r.code === 0 ? "answers" : r.out.slice(0, 160) || `exit ${r.code}`); }
    case "git-files-unchanged": {
      const r = await on(["git", "-C", a[0], "diff", "--quiet", "HEAD", a[1], "--", ...a[2].split(",").filter(Boolean)]);
      return res(r.code === 0, r.code === 0 ? "the same" : r.code === 1 ? `${a[2]} differ between HEAD and ${a[1].slice(0, 12)}` : `git exited ${r.code}: ${r.out.slice(0, 120)}`);
    }
    case "gh-account-is": { const l = await ex.ghLogin(); return res(l === a[0], l ? `gh is ${l}` : "couldn't read gh's account"); }
  }
}

async function measure(ex: Executor, machine: string, signal: AbortSignal) {
  const [u, d] = await Promise.all([ex.run(machine, ["uptime"], { timeout_s: 20, fleetq: null, signal }), ex.run(machine, ["df", "-k", "/"], { timeout_s: 20, fleetq: null, signal })]);
  return { load: loadOf(u.out), free: freeOf(d.out) };
}

const lineOf = (op: Op, vals: Record<string, string>) => `ops run ${op.name}${Object.entries(vals).map(([k, v]) => ` --${k} ${v}`).join("")}`;
const needsItem = async (db: Database, key: string, title: string, note: string) => {
  const { call } = await import("./api");
  try {
    const r = (await call(db, "item.add", { table: String(getSetting(db, "board.import_table")), title, note, needs_you: true, owner_runs: true, key }, { actor: "ops", role: "owner" })) as any;
    return (r?.item?.id as number) ?? null;
  } catch { return null; }
};

/** The line the owner types to grant an op for a week (a local date, like every --until). */
export const ownerGrantLine = (op: Op, now: number, holder?: string | null) => `chaos ops grant ${op.name} --until ${day(now + 7 * 86400).slice(0, 10)}${op.spend ? ` --cap ${op.spend.cap_usd}` : ""}${holder ? ` --holder ${holder}` : ""}`;
const askerPane = (ctx: Ctx) => /^(?:cli|mcp):(.+)$/.exec(ctx.actor)?.[1] ?? null;
const askGrant = (db: Database, ctx: Ctx, op: Op, cmd: string, now: number) => needsItem(db, `ops:grant:${op.name}`, `Grant ${op.name}? ${op.purpose}`, `asked by ${ctx.actor}: ${cmd}\nrun: ${ownerGrantLine(op, now, askerPane(ctx))}`);

export interface RunCtx { exec?: Executor; signal?: AbortSignal; tty?: boolean; now?: () => number; notify?: (title: string, body: string) => void; pid?: number; requestGrant?: boolean }

/**
 * One op, start to end. Refusals (halted, no grant, a check that fails, the op already running) change
 * nothing. A write runs record → apply → verify; a failed apply or verify, a timeout or a halt rolls back,
 * and the rollback is checked by running `record` again. Every outcome is one journal row.
 */
export async function runOp(db: Database, ctx: Ctx, name: string, given: Record<string, unknown>, o: RunCtx & { dryRun?: boolean } = {}): Promise<RunResult> {
  ensure(db);
  const ex = o.exec ?? realExecutor, signal = o.signal ?? new AbortController().signal, now = o.now ?? nowS;
  const notify = o.notify ?? ((t, b) => { if (!process.env.CHAOS_NO_NOTIFY) { try { Bun.spawn(["cmux", "notify", "--title", t, "--body", b], { stdout: "ignore", stderr: "ignore" }).unref(); } catch {} } });
  const op = findOp(db, name);
  const vals = bindArgs(op, given);
  const machine = op.machines[0];
  const owner = ctx.role === "owner" && !ctx.granted && !!o.tty;
  const r: RunResult = { id: null, op: op.name, outcome: "refused", why: "", args: vals, checks: [], steps: [], grant: null, line: null, ask: null, before: null, after: null, journal: null, needs: null, run_record: null };
  const cmd = `${lineOf(op, vals)}${o.dryRun ? " --dry-run" : ""}`;
  const refuse = async (why: string, ask = false) => {
    r.outcome = "refused"; r.why = why;
    if (ask) { r.ask = ownerGrantLine(op, now(), askerPane(ctx)); r.needs = await askGrant(db, ctx, op, cmd, now()); }
    r.journal = journal(db, ctx, cmd, "refused", why, 1);
    r.id = Number(db.run("INSERT INTO ops_runs (op, digest, args, actor, mode, state, started_at, ended_at, journal, detail) VALUES (?, ?, ?, ?, ?, 'refused', ?, ?, ?, ?)",
      [op.name, op.digest, JSON.stringify(vals), ctx.actor, o.dryRun ? "dry-run" : "run", now(), now(), r.journal, JSON.stringify({ why, needs: r.needs })]).lastInsertRowid);
    return r;
  };

  if (!o.dryRun && isHalted(db)) return refuse("ops are halted: the owner resumes with chaos ops resume");
  const blocked = db.query<{ id: number }, [string]>("SELECT id FROM ops_runs WHERE op = ? AND state = 'rollback-failed' AND cleared_at IS NULL LIMIT 1").get(op.name);
  if (!o.dryRun && blocked) return refuse(`run ${blocked.id} of ${op.name} failed to roll back: the owner checks the machine, then chaos ops clear ${op.name}`);
  // A merge or release op with `approves` (owner-approvals.ts): it applies only for the owner at a terminal, or for a
  // pane holding an owner approval for exactly this action. The approval is checked here and consumed just before apply.
  let approvedAct: string | null = null;
  if (!o.dryRun && op.approves) {
    const { parseAction } = await import("./owner-approvals");
    let what: string;
    try { what = parseAction(fill([op.approves], vals)[0]).what; } catch (e) { return refuse(`${op.name}: its approves text isn't one approvable action (${(e as Error).message})`); }
    if (!owner) {
      let c: { ok: boolean; why: string | null };
      try { c = can<import("./owner-approvals").CheckOut>(db, gl.callerOf(db, ctx), { action: what, resource: "approvals", detail: { ctx }, now: now() }).hold; } catch (e) { c = { ok: false, why: (e as Error).message }; }
      if (c.ok) approvedAct = what;
      else if (!op.prepare) { const out = await refuse(`${op.class}: needs an owner approval for "${what}": ${c.why}`); out.ask = `chaos approval request "${what}"`; return out; }
    } else approvedAct = what;
  }
  if (!o.dryRun && op.approval === "grant" && !owner) {
    const g = can<ReturnType<typeof grantFor>>(db, gl.callerOf(db, ctx), { action: "run", resource: `ops/${op.name}`, detail: { op }, now: now() }).hold;
    if ("why" in g) return refuse(g.why, true);
    r.grant = g.grant;
    if (op.spend && g.grant.cap_usd != null && g.grant.used_usd + op.spend.estimate_usd > g.grant.cap_usd) return refuse(`${op.name} would spend about $${op.spend.estimate_usd}, over what's left of its $${g.grant.cap_usd} cap ($${(g.grant.cap_usd - g.grant.used_usd).toFixed(2)})`);
  }
  const running = db.query<{ id: number; pid: number | null }, [string]>("SELECT id, pid FROM ops_runs WHERE op = ? AND state = 'running'").all(op.name);
  for (const x of running) if (!alive(x.pid)) db.run("UPDATE ops_runs SET state = 'halted', ended_at = ?, detail = json_set(detail, '$.why', 'its process ended without finishing') WHERE id = ?", [now(), x.id]);
  if (!o.dryRun && running.some((x) => alive(x.pid))) return refuse(`${op.name} is already running (run ${running[0].id}): one at a time`);

  const mode = o.dryRun ? "dry-run" : op.approval === "owner-line" && !approvedAct ? "prepare" : "run";
  r.id = Number(db.run("INSERT INTO ops_runs (op, digest, args, actor, mode, state, pid, grant_id, started_at) VALUES (?, ?, ?, ?, ?, 'running', ?, ?, ?)",
    [op.name, op.digest, JSON.stringify(vals), ctx.actor, mode, o.pid ?? process.pid, r.grant?.id ?? null, now()]).lastInsertRowid);
  const writes = mode === "run" && (op.approval === "grant" || !!approvedAct);
  if (writes) {
    try { r.run_record = runStart(db, ctx, { label: `op ${op.name}${Object.values(vals).length ? ` ${Object.values(vals).join(" ")}` : ""}`, machine, pid: o.pid ?? process.pid }).id; } catch {}
  }

  const deadline = now() + op.timeout_s;
  const left = () => Math.max(1, deadline - now());
  const fq = op.fleetq ? { ...op.fleetq, run: `op-${op.name}` } : null;
  const step = async (label: string, argv: string[], viaFleetq = false): Promise<StepSeen> => {
    const a = fill(argv, vals), t = Date.now();
    const script = op.scripts.find((p) => p === resolve(dirname(op.path), a[0]));
    if (script) {
      if (machine !== here() && machine !== "local") throw new BoardError(`${label} runs a script from the ops folder, and scripts run only on this machine`, "invalid", "write the step as a program and its arguments");
      a[0] = script;
    }
    const res = await ex.run(machine, a, { timeout_s: left(), fleetq: viaFleetq ? fq : null, signal });
    const s: StepSeen = { step: label, argv: a, code: res.code, out: res.out.slice(0, 4000), job: res.job ?? null, ms: Date.now() - t };
    r.steps.push(s);
    if (res.job) db.run("UPDATE ops_runs SET jobs = json_insert(jobs, '$[#]', ?) WHERE id = ?", [res.job, r.id]);
    if (res.aborted) throw new Halted();
    if (res.timedOut) throw new TimedOut();
    return s;
  };
  const matches = (out: string, expect: string) => out.split("\n").some((l) => l.trim() === expect);
  let applied = false;

  try {
    r.before = writes ? await measure(ex, machine, signal) : null;
    for (const c of op.pre) {
      const seen = await runCheck(ex, machine, c, vals, signal);
      r.checks.push(seen);
      if (signal.aborted) throw new Halted();
      if (!seen.ok) { r.outcome = "refused"; r.why = `check failed: ${seen.message} (${seen.saw})`; return await finish(); }
    }
    if (op.dry_run) await step("dry run", op.dry_run.argv);
    if (o.dryRun) {
      r.outcome = "dry-run"; r.why = "nothing changed";
      if (o.requestGrant && op.approval === "grant" && can(db, gl.callerOf(db, ctx), { action: "run", resource: `ops/${op.name}`, detail: { op }, now: now() }).outcome !== "allow") { r.ask = ownerGrantLine(op, now(), askerPane(ctx)); r.needs = await askGrant(db, ctx, op, cmd, now()); r.why += "; asked the owner for a grant"; }
      return await finish();
    }

    if (op.prepare && !approvedAct) {
      const s = await step("prepare", op.prepare.argv, !!op.fleetq);
      const m = s.code !== 0 ? null : op.prepare.line ? op.prepare.line.exec(s.out) : [fill([op.prepare.print!], vals)[0]];
      if (!m) { r.outcome = "failed"; r.why = s.code ? `prepare exited ${s.code}` : "prepare gave no line for the owner"; return await finish(); }
      r.line = m[0]; r.outcome = "prepared"; r.why = `${op.class}: never runs without the owner's typed line`;
      return await finish();
    }
    if (!op.apply || !op.verify) { r.outcome = "ok"; r.why = "read"; return await finish(); }

    if (op.apply.record) {
      const rec = await step("record", op.apply.record);
      if (rec.code) { r.outcome = "failed"; r.why = `record exited ${rec.code}: nothing applied`; return await finish(); }
      vals.recorded = rec.out.trim().split("\n").at(-1) ?? "";
    }
    let spendStop: ReturnType<typeof setInterval> | null = null;
    const ctl = new AbortController();
    if (op.spend && r.grant?.cap_usd != null) {
      const capLeft = r.grant.cap_usd - r.grant.used_usd;
      spendStop = setInterval(async () => {
        const t = await ex.run(machine, ["tail", "-n", "400", op.spend!.log], { timeout_s: 20, fleetq: null, signal });
        const spent = parseSpend(t.out);
        if (spent != null) { r.why = `spent $${spent.toFixed(2)}`; if (spent >= capLeft) ctl.abort(); }
      }, 30_000);
      ctl.signal.addEventListener("abort", () => { r.why = `stopped at the spend cap ($${capLeft.toFixed(2)} left on the grant)`; }, { once: true });
    }
    if (approvedAct && !owner) {
      let u: { ok: boolean; why: string | null; approval: { id: number } | null };
      try { u = can<import("./owner-approvals").CheckOut>(db, gl.callerOf(db, ctx), { action: approvedAct, resource: "approvals", detail: { ctx, use: true }, now: now() }).hold; } catch (e) { u = { ok: false, why: (e as Error).message, approval: null }; }
      if (!u.ok) { r.outcome = "refused"; r.why = `the owner approval for "${approvedAct}" no longer counts: ${u.why}`; return await finish(); }
      r.approval = { id: u.approval!.id, what: approvedAct };
    }
    applied = true;
    const ap = await (async () => {
      const both = AbortSignal.any([signal, ctl.signal]);
      const t0 = Date.now(), a = fill(op.apply!.argv, vals);
      const res = await ex.run(machine, a, { timeout_s: left(), fleetq: fq, signal: both });
      const s: StepSeen = { step: "apply", argv: a, code: res.code, out: res.out.slice(0, 4000), job: res.job ?? null, ms: Date.now() - t0 };
      r.steps.push(s);
      if (res.job) db.run("UPDATE ops_runs SET jobs = json_insert(jobs, '$[#]', ?) WHERE id = ?", [res.job, r.id]);
      if (spendStop) clearInterval(spendStop);
      if (ctl.signal.aborted) throw new CapReached();
      if (res.aborted) throw new Halted();
      if (res.timedOut) throw new TimedOut();
      return s;
    })();
    if (ap.code) return await rollback(`apply exited ${ap.code}`);
    const v = await step("verify", op.verify.argv);
    const want = fill([op.verify.expect], vals)[0];
    if (v.code || !matches(v.out, want)) return await rollback(`verify expected ${want}, got ${v.out.trim().split("\n").at(-1) || `exit ${v.code}`}`);
    r.outcome = "ok"; r.why = r.approval ? `applied and verified under owner approval A${r.approval.id}` : "applied and verified";
    return await finish();
  } catch (e) {
    const why = e instanceof Halted ? "halted" : e instanceof TimedOut ? `past its ${op.timeout_s}s timeout` : e instanceof CapReached ? r.why : `error: ${(e as Error).message}`;
    if (applied) return await rollback(why, e instanceof Halted);
    r.outcome = e instanceof Halted ? "halted" : "failed"; r.why = why;
    return await finish();
  }

  async function rollback(why: string, halted = false): Promise<RunResult> {
    const rb = op.rollback;
    if (!rb || "none" in rb) { r.outcome = halted ? "halted" : "failed"; r.why = `${why}; no rollback (${rb && "none" in rb ? rb.none : "none declared"})`; return finish(); }
    const fresh = new AbortController().signal; // a halt stops the op, never its undo
    const t0 = Date.now(), a = fill(rb.argv, vals);
    const res = await ex.run(machine, a, { timeout_s: Math.max(60, op.timeout_s), fleetq: fq, signal: fresh });
    r.steps.push({ step: "rollback", argv: a, code: res.code, out: res.out.slice(0, 4000), job: res.job ?? null, ms: Date.now() - t0 });
    let ok = res.code === 0;
    if (ok && op.apply?.record) {
      const rec = await ex.run(machine, fill(op.apply.record, vals), { timeout_s: 60, fleetq: null, signal: fresh });
      r.steps.push({ step: "check rollback", argv: fill(op.apply.record, vals), code: rec.code, out: rec.out.slice(0, 400), ms: 0 });
      ok = rec.code === 0 && rec.out.trim().split("\n").at(-1) === vals.recorded;
    }
    r.outcome = ok ? (halted ? "halted" : "rolled-back") : "rollback-failed";
    r.why = `${why}; ${ok ? "rolled back and checked" : "ROLLBACK FAILED: the machine needs a look"}`;
    return finish();
  }

  async function finish(): Promise<RunResult> {
    if (writes && r.before) { try { r.after = await measure(ex, machine, new AbortController().signal); } catch {} }
    const bad = r.outcome === "failed" || r.outcome === "rolled-back" || r.outcome === "rollback-failed" || r.outcome === "halted";
    if (bad && !o.dryRun) {
      r.needs = await needsItem(db, `ops:run:${r.id}`, `Op ${op.name} ${r.outcome}: ${r.why}`.slice(0, 200), `${cmd}\nchaos ops log --op ${op.name}`);
      notify(`Op ${op.name}: ${r.outcome}`, r.why.slice(0, 200));
    }
    const spent = op.spend && /^spent \$([\d.]+)/.exec(r.why);
    if (spent && r.grant) db.run("UPDATE ops_grants SET used_usd = used_usd + ? WHERE id = ?", [Number(spent[1]), r.grant.id]);
    const allowed = r.outcome !== "refused";
    const by = `${r.grant ? `grant #${r.grant.id} digest ${op.digest.slice(0, 8)}` : r.approval ? `owner approval A${r.approval.id}` : owner ? "the owner, at a terminal" : op.approval === "free" ? "read op" : o.dryRun ? "dry run" : op.approval} · ${r.outcome}: ${r.why}`;
    r.journal = journal(db, ctx, cmd, allowed ? "allowed" : "refused", by.slice(0, 500), r.outcome === "ok" || r.outcome === "dry-run" || r.outcome === "prepared" ? 0 : 1);
    db.run("UPDATE ops_runs SET state = ?, ended_at = ?, journal = ?, detail = ? WHERE id = ?",
      [r.outcome, now(), r.journal, JSON.stringify({ why: r.why, checks: r.checks, steps: r.steps.map((s) => ({ ...s, out: s.out.slice(0, 1500) })), before: r.before, after: r.after, line: r.line, needs: r.needs }), r.id]);
    if (r.run_record != null) { try { runEnd(db, ctx, r.run_record, { state: r.outcome === "ok" ? "done" : "failed", note: `${r.outcome}: ${r.why}`, exit: r.outcome === "ok" ? 0 : 1 }); } catch {} }
    return r;
  }
}
class Halted extends Error {}
class TimedOut extends Error {}
class CapReached extends Error {}

// ---- views ------------------------------------------------------------------------------------------
const day = (t: number) => { const d = new Date(t * 1000), p = (n: number) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`; };
const ago = (t: number, now: number) => { const s = now - t; return s < 3600 ? `${Math.max(1, Math.round(s / 60))}m ago` : s < 86400 ? `${Math.round(s / 3600)}h ago` : `${Math.round(s / 86400)}d ago`; };

export function listView(db: Database, now = nowS()) {
  ensure(db);
  const { ops, refused } = loadOps(opsDir(db));
  return {
    dir: opsDir(db), halted: isHalted(db),
    ops: ops.map((op) => {
      const g = op.approval === "grant" ? anyGrant(db, op, now) : null;
      const last = db.query<{ state: string; ended_at: number | null; started_at: number }, [string]>("SELECT state, ended_at, started_at FROM ops_runs WHERE op = ? ORDER BY id DESC LIMIT 1").get(op.name);
      return { name: op.name, class: op.class, purpose: op.purpose, approval: op.approval, digest: op.digest,
        grant: g && "grant" in g ? { until: g.grant.until, cap_usd: g.grant.cap_usd, used_usd: g.grant.used_usd } : null, no_grant: g && "why" in g ? g.why : null,
        last: last ? { state: last.state, at: last.ended_at ?? last.started_at } : null };
    }),
    refused,
    capabilities: loadCapabilities(opsDir(db)).caps,
  };
}

export function listLines(db: Database, now = nowS()): string[] {
  const v = listView(db, now);
  const rows = v.ops.map((o) => [o.name, o.class,
    o.approval === "free" ? "free" : o.approval === "owner-line" ? "owner line only" : o.grant ? `until ${day(o.grant.until).slice(0, 10)}${o.grant.cap_usd != null ? `, $${o.grant.used_usd.toFixed(0)} of $${o.grant.cap_usd}` : ""}` : "none",
    o.last ? `${o.last.state}, ${ago(o.last.at, now)}` : "never"]);
  const w = [0, 1, 2].map((i) => Math.max(["op", "class", "grant"][i].length, ...rows.map((r) => r[i].length)));
  const pad = (r: string[]) => r.map((c, i) => (i < 3 ? c.padEnd(w[i]) : c)).join("  ");
  return [
    ...(v.halted ? ["HALTED: no op runs until the owner types chaos ops resume"] : []),
    ...(rows.length ? [pad(["op", "class", "grant", "last run"]), ...rows.map(pad)] : [`no op files in ${v.dir}`]),
    ...v.refused.map((x) => `refused file ${x.file}: ${x.why}`),
    ...capabilitiesLines(db),
  ];
}

/** Standing capabilities (records in the ops folder): shown by ops list and perms list, so agents find them. */
export function capabilitiesLines(db: Database): string[] {
  const { caps, refused } = loadCapabilities(opsDir(db));
  if (!caps.length && !refused.length) return [];
  return ["", "Standing capabilities (records of what the owner set up; they grant nothing by themselves):", ...caps.flatMap(capabilityLines), ...refused.map((x) => `refused file ${x.file}: ${x.why}`)];
}

export function describeLines(db: Database, name: string, now = nowS()): string[] {
  const cap = loadCapabilities(opsDir(db)).caps.find((c) => c.name === name);
  if (cap) return [...capabilityLines(cap), `  file      ${cap.path}`];
  const op = findOp(db, name);
  const g = op.approval === "grant" ? anyGrant(db, op, now) : null;
  return [
    `${op.name}: ${op.purpose}`,
    `class ${op.class} · machines ${op.machines.join(", ")} · timeout ${op.timeout_s}s${op.fleetq ? ` · via fleetq (${op.fleetq.label})` : ""}`,
    ...Object.entries(op.args).map(([k, s]) => `arg    --${k}  ${s.pattern.source}  (${s.help})`),
    ...(op.pre.length ? [`checks ${op.pre.map((c) => c.message).join(" · ")}`] : []),
    ...(op.dry_run ? [`dry    ${op.dry_run.argv.join(" ")}`] : []),
    ...(op.apply?.record ? [`record ${op.apply.record.join(" ")}`] : []),
    ...(op.apply ? [`apply  ${op.apply.argv.join(" ")}`] : []),
    ...(op.verify ? [`verify ${op.verify.argv.join(" ")}  →  ${op.verify.expect}`] : []),
    ...(op.rollback ? ["none" in op.rollback ? `undo   none: ${op.rollback.none}` : `undo   ${op.rollback.argv.join(" ")}`] : []),
    ...(op.prepare ? [`prepare ${op.prepare.argv.join(" ")}`, op.prepare.line ? `then   your line, matching ${op.prepare.line.source}` : `then   your line: ${op.prepare.print}`] : []),
    ...(op.spend ? [`spend  about $${op.spend.estimate_usd}, op cap $${op.spend.cap_usd}, watched in ${op.spend.log}`] : []),
    `digest ${op.digest.slice(0, 12)} · ${op.approval === "free" ? "free: a read" : op.approval === "owner-line" ? "never runs without your typed line" : g && "grant" in g ? `grant until ${day(g.grant.until)} (bound to ${g.grant.digest.slice(0, 12)})` : (g as { why: string }).why}`,
    `file   ${op.path}`,
  ];
}

export function resultLines(r: RunResult): string[] {
  const head = `${r.op}${Object.values(r.args).filter((_, i) => Object.keys(r.args)[i] !== "recorded").map((v) => ` ${v}`).join("")}${r.grant ? ` (grant until ${day(r.grant.until)})` : ""}`;
  const out = [head];
  for (const c of r.checks) out.push(`  ${c.ok ? "✓" : "✗"} ${c.message}  (${c.saw})`);
  for (const s of r.steps) out.push(`  ${s.step.padEnd(8)} ${s.argv.join(" ")}  ${s.code === 0 ? "✓" : `✗ exit ${s.code}`}${s.job ? `  fleetq ${s.job.slice(0, 8)}` : ""}  ${(s.ms / 1000).toFixed(1)}s`, ...((s.step === "dry run" || s.step === "prepare") && s.out ? s.out.split("\n").slice(0, 8).map((l) => `      ${l}`) : []));
  if (r.line) out.push(`  type this to apply: ${r.line}`);
  if (r.ask) out.push(`  run: ${r.ask}   (the owner, at a terminal)`);
  const df = r.before && r.after ? ` · df ${r.before.free != null ? (r.before.free / GIB).toFixed(0) : "?"}→${r.after.free != null ? (r.after.free / GIB).toFixed(0) : "?"} GiB · load ${r.before.load ?? "?"}→${r.after.load ?? "?"}` : "";
  out.push(`${r.outcome}: ${r.why}${r.id ? ` · op run ${r.id}` : ""}${r.run_record ? ` · run #${r.run_record}` : ""}${df}${r.needs ? ` · Approvals #${r.needs}` : ""}${r.journal ? ` · journal #${r.journal}` : ""}`);
  return out;
}

export function statusLines(db: Database, now = nowS()): string[] {
  ensure(db);
  const running = db.query<{ id: number; op: string; started_at: number; actor: string }, []>("SELECT id, op, started_at, actor FROM ops_runs WHERE state = 'running' ORDER BY id").all();
  const grants = db.query<Grant, [number]>("SELECT * FROM ops_grants WHERE revoked_at IS NULL AND until > ? ORDER BY op").all(now);
  const last = db.query<{ state: string; n: number }, [number]>("SELECT state, COUNT(*) n FROM ops_runs WHERE started_at > ? GROUP BY state").all(now - 86400);
  const fails = db.query<{ id: number; op: string; state: string; detail: string }, [number]>("SELECT id, op, state, detail FROM ops_runs WHERE started_at > ? AND state IN ('failed','rolled-back','rollback-failed','halted') ORDER BY id DESC LIMIT 3").all(now - 86400);
  const total = last.reduce((s, x) => s + x.n, 0);
  return [
    `running   ${running.length ? running.map((r) => `${r.op} (run ${r.id}, ${r.actor}, ${ago(r.started_at, now)})`).join(" · ") : "none"}`,
    `grants    ${grants.length ? grants.map((g) => `${g.op} until ${day(g.until).slice(5, 10)}${g.cap_usd != null ? ` $${g.used_usd.toFixed(0)} of $${g.cap_usd}` : ""}`).join(" · ") : "none"}`,
    `last 24h  ${total ? `${total} runs: ${last.map((x) => `${x.n} ${x.state}`).join(", ")}` : "no runs"}`,
    ...fails.map((f) => `          run ${f.id} ${f.op} ${f.state}: ${(JSON.parse(f.detail).why ?? "").slice(0, 120)}`),
    `halted    ${isHalted(db) ? "YES (chaos ops resume, the owner)" : "no"}`,
  ];
}

export function logLines(db: Database, f: { op?: string; since?: number; limit?: number } = {}): string[] {
  ensure(db);
  const rows = db.query<{ id: number; op: string; mode: string; state: string; actor: string; started_at: number; journal: number | null; detail: string; args: string }, any[]>(
    `SELECT * FROM ops_runs WHERE (? IS NULL OR op = ?) AND started_at >= ? ORDER BY id DESC LIMIT ?`).all(f.op ?? null, f.op ?? null, f.since ?? 0, f.limit ?? 30);
  return rows.length ? rows.map((r) => `run ${r.id}  ${day(r.started_at)}  ${r.op} ${Object.values(JSON.parse(r.args)).join(" ")}  ${r.mode}  ${r.state}  by ${r.actor}${r.journal ? `  journal #${r.journal}` : ""}\n    ${(JSON.parse(r.detail).why ?? "").slice(0, 200)}`) : ["no op runs"];
}
