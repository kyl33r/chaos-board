// The grant ledger (docs/owner-approvals.md, "Every grant goes to the ledger"): every command that widens or
// narrows what an agent may do writes one row to the decision ledger (decisions.ts, kind `grant`) in the same
// transaction as the change, or the change fails. Agents may grant themselves permissions; what they can't do is
// grant one without a row. Each row says what changed (the command, its scope, end, cap and holder), who typed it
// (the pane, the agent token or "no token", the harness found in the process's ancestors, whether it had a tty)
// and its class: `owner-terminal` (a real terminal with no agent ancestor), `owner-page` (the board page with the
// owner's session, or a passkey) or
// `agent-self-grant` (anything else). Revokes and expiries are rows too. The rows are append-only and
// hash-chained with the rest of the ledger; no setting, command or grant turns them off. The same OS user runs the
// owner's shell and the agents, so this is an audit trail the owner reviews, not a wall.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { BoardError, type Ctx } from "./store";
import * as ledger from "./decisions";
import { append as journalAppend } from "./perm-journal";
import { localDay, nowS } from "./clock";
import { PRODUCT } from "./config";

const B = PRODUCT.cli;
export type Harness = "claude" | "codex" | "pty-wrapper" | "shell" | "browser" | "http" | "board";
export type GrantClass = ledger.Audit["class"];
export type GrantEvent = ledger.Audit["event"];
export const SELF: GrantClass = "agent-self-grant";

// ---- who is granting ----

const AGENTS: [RegExp, Harness][] = [[/(^|\/)claude(\.exe)?(\s|$)|claude-code/i, "claude"], [/(^|\/)codex([-.][\w.-]*)?(\s|$)/i, "codex"]];
/** Programs that give a child a terminal of its own: an agent with no tty gets one through them. */
const PTY = /(^|\/)(script|expect|unbuffer|socat|empty|faketty|ptyrun|pty|winpty|conpty)$/i;

let chainCache: string[] | null = null;
function readChain(): string[] {
  try {
    const out = Bun.spawnSync(["ps", "-A", "-o", "pid=,ppid=,comm="], { stdout: "pipe", stderr: "ignore" }).stdout.toString();
    const by = new Map<number, { ppid: number; comm: string }>();
    for (const l of out.split("\n")) { const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l); if (m) by.set(Number(m[1]), { ppid: Number(m[2]), comm: m[3].trim() }); }
    const chain: string[] = [];
    for (let pid = process.ppid, i = 0; pid > 1 && i < 64; i++) { const p = by.get(pid); if (!p) break; chain.push(p.comm); pid = p.ppid; }
    return chain;
  } catch { return []; }
}

/** What the caller's process looks like. Tests swap these; the real ones read `ps` once per process. */
export const probe = {
  /** The parent's command name, then its parent's, up to init. */
  chain: (): string[] => (chainCache ??= readChain()),
  tty: (): boolean => !!(process.stdin.isTTY || process.stdout.isTTY || process.stderr.isTTY),
  env: (): Record<string, string | undefined> => process.env,
};

export interface Caller { actor: string; pane: string | null; agent_token: string; harness: Harness; wrapper: string | null; tty: boolean; class: GrantClass }

/** The pane the process runs in, from its environment (OM_PANE, else the cmux surface), whatever the ctx says. */
function envPane(db: Database, env: Record<string, string | undefined>): string | null {
  if (env.OM_PANE) return env.OM_PANE;
  if (!env.CMUX_SURFACE_ID) return null;
  try { return db.query<{ name: string }, [string]>("SELECT name FROM panes WHERE surface = ?").get(env.CMUX_SURFACE_ID)?.name ?? null; } catch { return null; }
}
const actorPane = (actor: string) => { const p = /^(?:cli|mcp):(.+)$/.exec(actor)?.[1] ?? null; return p === "owner" || p === "unknown" ? null : p; };
const tokenOf = (ctx: Ctx) => { const t = (ctx as Ctx & { token?: unknown }).token; return typeof t === "number" || (typeof t === "string" && t) ? `T${t}` : "no token"; };

/** A page ctx that carries its proof: an owner session the server checked, or the passkey channel. */
export const provenPage = (ctx: Ctx) => ctx.role === "owner" && !ctx.granted && (/^owner-page:\d+$/.test(ctx.session ?? "") || ctx.actor === "passkey:owner");

/**
 * Who is making this change. `owner-terminal` only with a tty, no Claude or Codex process among the ancestors (nor
 * their environment markers), no pty wrapper, and no rule standing in for the owner; the board page is
 * `owner-page`; anything else is an agent granting itself.
 */
export function callerOf(db: Database, ctx: Ctx): Caller {
  const agent_token = tokenOf(ctx);
  // The page counts as the owner only with what proves it: the owner's session (owner-session.ts) or a passkey
  // signature (passkey.ts). The page token alone is in the page, which any process here can read: an agent's grant.
  if (ctx.actor.startsWith("http:")) return { actor: ctx.actor, pane: null, agent_token, harness: "http", wrapper: null, tty: false, class: SELF };
  if (ctx.browser || ctx.actor === "ui" || ctx.actor.startsWith("ui:"))
    return { actor: ctx.actor, pane: null, agent_token, harness: "browser", wrapper: null, tty: false, class: provenPage(ctx) ? "owner-page" : SELF };
  const env = probe.env(), chain = probe.chain(), tty = probe.tty();
  let harness: Harness = "shell";
  for (const c of chain) { const a = AGENTS.find(([re]) => re.test(c)); if (a) { harness = a[1]; break; } }
  if (harness === "shell") {
    if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) harness = "claude";
    else if (Object.keys(env).some((k) => /^CODEX_(SANDBOX|THREAD_ID|SESSION_ID)/.test(k))) harness = "codex";
  }
  const w = chain.find((c) => PTY.test(c.split(/\s/)[0]));
  const wrapper = w ? w.split(/\s/)[0].replace(/^.*\//, "") : null;
  if (wrapper && harness === "shell") harness = "pty-wrapper";
  const pane = envPane(db, env) ?? actorPane(ctx.actor);
  const agent = harness !== "shell" || !!wrapper || !tty || !!ctx.granted || ctx.role === "agent" || ctx.role === "master";
  return { actor: ctx.actor, pane, agent_token, harness, wrapper, tty, class: agent ? SELF : "owner-terminal" };
}

// ---- holders ----

/** The holder a grant names when it is for every agent (the owner typed --holder any, or an old grant). */
export const ANY = "any";
/** A self-grant from a caller with no pane is bound to nobody: it covers no pane. */
export const NO_PANE = "(no pane)";

/**
 * Who a new grant is for: --holder when given ("any": every agent). Without one, the owner's grant is for any agent,
 * as before holders, and says so in its row; an agent's own grant is for its pane only (nobody, with no pane).
 */
export function holderFor(caller: Caller, given?: unknown): string {
  const g = String(given ?? "").trim();
  if (g) {
    if (g === "*" || g.toLowerCase() === ANY) return ANY;
    if (!/^[\w.@ -]{1,60}$/.test(g)) throw new BoardError(`--holder is a pane name or "any"; got "${g}"`, "invalid", "--holder <pane>");
    return g;
  }
  if (caller.class !== SELF) return ANY;
  return caller.pane ?? NO_PANE;
}

/** The pane a process runs in, from its environment: OM_PANE, else the cmux surface's pane. */
export const paneFromEnv = (db: Database, env: Record<string, string | undefined> = probe.env()) => envPane(db, env);

/** Whether a grant for `holder` (and the token it was made with, if any) covers this caller. */
export function holderCovers(holder: string | null | undefined, holderToken: string | null | undefined, who: { pane: string | null; agent_token: string }): boolean {
  if (holderToken && holderToken !== who.agent_token) return false;
  return !holder || holder === ANY || holder === who.pane;
}

/** A grant refused because it is another holder's: one row in the review journal, then the error. */
export function refuseHolder(db: Database, ctx: Ctx, what: string, holder: string): BoardError {
  const c = callerOf(db, ctx);
  journalAppend(db, { actor: ctx.actor, session: ctx.session ?? null, pane: c.pane ?? "", mode: "grants", command: what, class: "grant-holder", decision: "refused",
    by: `the grant is for ${holder}, not ${c.pane ?? "a caller with no pane"}${c.agent_token !== "no token" ? ` (${c.agent_token})` : ""}`, exit: 1 });
  return new BoardError(`${what}: the grant is for ${holder}, not ${c.pane ?? "you (no pane)"}`, "forbidden", `the grant names its holder; ask for one for your pane: ${B} ops request …`);
}

// ---- writing rows ----

export interface GrantRecord {
  event: GrantEvent;
  /** The store: ops, perms, external, approval, identity, resource, storage-clean, plugin, secrets, passkey, settings, ledger, grants. */
  source: string;
  /** The store's id for this grant; with the source it names the grant across its rows (a revoke finds its grant by it). */
  ref?: string | number | null;
  /** The command as typed (or its canonical form). */
  command: string;
  scope?: string; until?: number | null; cap?: number | null; holder?: string | null;
  /** The grant's own row, for a revoke or an expiry, when known (else found by source and ref). */
  of?: number | null;
}

const VERB: Record<GrantEvent, string> = { grant: "granted:", revoke: "revoked:", expire: "expired:", refused: "refused:", review: "reviewed:" };
const keyOf = (r: Pick<GrantRecord, "source" | "ref" | "command">) => `${r.source}:${r.ref ?? r.command}`;

/** Run a change and its ledger row in one transaction: both land or neither does. */
export const inTx = <T>(db: Database, fn: () => T): T => (db.inTransaction ? fn() : db.transaction(fn).immediate());

/** The latest grant row for a store's grant, or null. */
function lastGrantRow(db: Database, key: string): number | null {
  const rows = ledger.auditRows(db).filter((r) => r.audit.key === key && r.audit.event === "grant");
  return rows.length ? rows[rows.length - 1].id : null;
}

/** Write one grant-ledger row as the given caller. Callers already in a transaction get the row inside it. */
export function record(db: Database, ctx: Ctx, rec: GrantRecord, now = nowS(), caller: Caller = callerOf(db, ctx)): ledger.Out {
  const key = keyOf(rec);
  const audit: ledger.Audit = {
    event: rec.event, source: rec.source, key, command: rec.command, scope: rec.scope ?? "", until: rec.until ?? null, cap: rec.cap ?? null, holder: rec.holder ?? null,
    pane: caller.pane, agent_token: caller.agent_token, harness: caller.harness, wrapper: caller.wrapper, tty: caller.tty, class: caller.class,
    of: rec.of ?? (rec.event === "revoke" || rec.event === "expire" ? lastGrantRow(db, key) : null),
  };
  const owner = caller.class !== SELF;
  const facts = [audit.holder ? `holder ${audit.holder}` : null, audit.until ? `until ${new Date(audit.until * 1000).toISOString()}` : null, audit.cap != null ? `cap $${audit.cap}` : null,
    `agent token ${caller.agent_token}`, audit.of ? `grant D${audit.of}` : null].filter(Boolean).join(" · ");
  return ledger.appendAudit(db, {
    actor: caller.harness === "board" ? "board" : owner ? ctx.actor : `agent:${caller.pane ?? "unknown"}`,
    title: `${VERB[rec.event]} ${rec.command}`, chosen: rec.scope ?? "",
    basis: owner ? "owner" : "judgment", basis_ref: caller.harness === "board" ? "" : owner ? (caller.class === "owner-page" ? "on the board page" : "at a terminal") : "",
    status_why: `${caller.class} · ${caller.harness}${caller.wrapper ? ` via ${caller.wrapper}` : ""} · ${caller.tty ? "tty" : "no tty"}`,
    evidence: facts, audit,
  }, now);
}

/** Run `fn` and write the rows it yields (a record, several, or none) in the same transaction. */
export function ledgered<T>(db: Database, ctx: Ctx, rows: (out: T) => GrantRecord | (GrantRecord | null)[] | null, fn: () => T, now = nowS()): T {
  return inTx(db, () => {
    const out = fn();
    const caller = callerOf(db, ctx);
    for (const r of [rows(out)].flat()) if (r) record(db, ctx, r, now, caller);
    return out;
  });
}

// ---- expiries ----

const BOARD_CALLER = (c: ledger.Audit): Caller => ({ actor: "board", pane: c.pane, agent_token: c.agent_token, harness: "board", wrapper: null, tty: false, class: c.class });

/** Write an expiry row for every grant whose end has passed and that no later row ended. Returns the rows written. */
export function sweepExpiries(db: Database, now = nowS()): number[] {
  const last = new Map<string, ledger.Out & { audit: ledger.Audit }>();
  for (const r of ledger.auditRows(db)) last.set(r.audit.key, r);
  const out: number[] = [];
  inTx(db, () => {
    for (const r of last.values()) {
      const a = r.audit;
      if (a.event !== "grant" || a.until == null || a.until > now) continue;
      out.push(record(db, { actor: "board", role: "owner" }, { event: "expire", source: a.source, ref: a.key.slice(a.source.length + 1), command: a.command, scope: a.scope, holder: a.holder, until: a.until, of: r.id }, now, BOARD_CALLER(a)).id);
    }
  });
  return out;
}

// ---- the review surface ----

export interface GrantView {
  id: number; at: number; source: string; command: string; scope: string; holder: string | null; until: number | null; cap: number | null;
  pane: string | null; agent_token: string; harness: string; wrapper: string | null; tty: boolean; class: GrantClass;
  state: "live" | "revoked" | "expired"; ended_by: number | null; revoke: string; can_revoke: boolean;
}

/** The sources whose grants a Revoke button can end (each store's own revoke; it only takes access away). */
export const REVOCABLE = new Set(["ops", "identity", "approval", "storage-clean", "resource", "plugin", "perms", "external", "network"]);

function revokeLine(a: ledger.Audit, id: number): string {
  return REVOCABLE.has(a.source) ? `${B} grants revoke ${id}` : a.source === "network-serve" ? `${B} network serve off` : a.source === "secrets" ? `${B} secrets disallow …` : a.source === "settings" ? `${B} settings reset ${a.key.slice(9)}` : a.source === "ledger" ? `${B} decide supersede <id> --status reversed` : `${B} grants review`;
}

/** Every grant row, newest first, with whether it still stands (no later revoke or expiry for the same grant). */
export function grantViews(db: Database, o: { class?: GrantClass | "all"; limit?: number } = {}, now = nowS()): GrantView[] {
  const rows = ledger.auditRows(db);
  const ended = new Map<string, { id: number; event: GrantEvent; after: number }[]>();
  for (const r of rows) if (r.audit.event === "revoke" || r.audit.event === "expire" || r.audit.event === "grant")
    (ended.get(r.audit.key) ?? ended.set(r.audit.key, []).get(r.audit.key)!).push({ id: r.id, event: r.audit.event, after: r.id });
  const want = o.class ?? SELF;
  return rows.filter((r) => r.audit.event === "grant" && (want === "all" || r.audit.class === want)).reverse().slice(0, o.limit ?? 500).map((r) => {
    const a = r.audit;
    const later = (ended.get(a.key) ?? []).find((x) => x.id > r.id && x.event !== "grant");
    const replaced = (ended.get(a.key) ?? []).find((x) => x.id > r.id && x.event === "grant");
    const state: GrantView["state"] = later ? (later.event === "expire" ? "expired" : "revoked") : replaced ? "revoked" : a.until != null && a.until <= now ? "expired" : "live";
    return { id: r.id, at: r.at, source: a.source, command: a.command, scope: a.scope, holder: a.holder, until: a.until, cap: a.cap, pane: a.pane, agent_token: a.agent_token,
      harness: a.harness, wrapper: a.wrapper, tty: a.tty, class: a.class, state, ended_by: later?.id ?? replaced?.id ?? null, revoke: revokeLine(a, r.id),
      can_revoke: state === "live" && REVOCABLE.has(a.source) };
  });
}

/** The owner's last "Mark reviewed" (a review row an agent wrote doesn't count), or null. */
export function lastReview(db: Database): { id: number; at: number; by: string } | null {
  const r = ledger.auditRows(db).filter((x) => x.audit.event === "review" && x.audit.class !== SELF).pop();
  return r ? { id: r.id, at: r.at, by: r.by } : null;
}

export function selfGrantView(db: Database, now = nowS()) {
  const rows = grantViews(db, { class: SELF }, now);
  const last = lastReview(db);
  const since = rows.filter((r) => !last || r.id > last.id).length;
  return { rows, since_review: since, last_review: last };
}

/** Mark every agent self-grant so far as seen: its own row. The owner's (a terminal or the page); an agent's mark is written, but doesn't count. */
export function markReviewed(db: Database, ctx: Ctx, now = nowS()) {
  if (ctx.role !== "owner") throw new BoardError("only the owner marks the grants reviewed", "forbidden", `the owner types: ${B} grants reviewed (or Mark reviewed on Approvals → Grants)`);
  const v = selfGrantView(db, now);
  const through = v.rows[0]?.id ?? null;
  const row = inTx(db, () => record(db, ctx, { event: "review", source: "grants", ref: `review-${now}`, command: "grants reviewed", scope: `${v.since_review} agent self-grant${v.since_review === 1 ? "" : "s"} seen${through ? ` through D${through}` : ""}` }, now));
  const counts = row.audit?.class !== SELF;
  return { reviewed: v.since_review, row: row.id, counts, compact: counts ? `Marked ${v.since_review} agent self-grant${v.since_review === 1 ? "" : "s"} reviewed (D${row.id}).` : `Recorded D${row.id}, but it came from an agent's shell (${row.status_why}): the count stays until you mark it from a terminal of your own or the page.` };
}

/** End a grant from its ledger row: each store's own revoke, which only takes access away. Writes the revoke row. */
export function revokeRow(db: Database, ctx: Ctx, id: number) {
  const r = ledger.auditRows(db).find((x) => x.id === id);
  if (!r || r.audit.event !== "grant") throw new BoardError(`D${id} isn't a grant row`, "not_found", `${B} grants review lists them`);
  const v = grantViews(db, { class: "all" }).find((x) => x.id === id);
  if (!v || v.state !== "live") throw new BoardError(`D${id} already ${v?.state ?? "ended"}${v?.ended_by ? ` (D${v.ended_by})` : ""}`, "conflict", `${B} grants review`);
  if (!REVOCABLE.has(r.audit.source)) throw new BoardError(`a ${r.audit.source} grant isn't ended from here`, "invalid", `type: ${v.revoke}`);
  const ref = r.audit.key.slice(r.audit.source.length + 1);
  switch (r.audit.source) {
    case "ops": (require("./ops") as typeof import("./ops")).revokeGrant(db, ctx, Number(ref)); break;
    case "identity": (require("./identities") as typeof import("./identities")).revokeIdentityGrant(db, ctx, Number(ref)); break;
    case "approval": (require("./owner-approvals") as typeof import("./owner-approvals")).revoke(db, ctx, Number(ref)); break;
    case "storage-clean": (require("./storage-grants") as typeof import("./storage-grants")).revokeClean(db, ctx, Number(ref)); break;
    case "resource": (require("./resource-alloc") as typeof import("./resource-alloc")).revokeGrant(db, ctx, Number(ref)); break;
    case "plugin": (require("./plugins") as typeof import("./plugins")).revoke(db, ctx, Number(ref)); break;
    case "perms": case "external": (require("./perms") as typeof import("./perms")).revokeAllow(db, ctx, r.audit.source, ref); break;
    case "network": (require("./network") as typeof import("./network")).disallowId(db, ctx, ref); break;
  }
  return { revoked: id, compact: `D${id} revoked: ${r.audit.command}` };
}

// ---- text ----

const day = (s: number) => localDay(s * 1000);
export function reviewText(v: ReturnType<typeof selfGrantView>): string {
  const head = `${v.since_review} agent self-grant${v.since_review === 1 ? "" : "s"} since your last review${v.last_review ? ` (D${v.last_review.id}, ${day(v.last_review.at)})` : " (none yet)"}`;
  if (!v.rows.length) return `${head}\nNo agent has granted itself anything.`;
  return [head, ...v.rows.map((r) => `D${String(r.id).padEnd(5)} ${day(r.at)} ${r.state.padEnd(7)} ${r.pane ?? "no pane"} · ${r.harness}${r.wrapper ? ` via ${r.wrapper}` : ""} · ${r.agent_token}\n       ${r.command}${r.holder ? ` (for ${r.holder})` : ""}${r.state === "live" ? `\n       revoke: ${r.revoke}` : ""}`),
    "", `mark them reviewed: ${B} grants reviewed`].join("\n");
}

/**
 * Every command that widens or narrows what an agent may do, and so writes grant-ledger rows. Registry commands by
 * name; CLI built-ins (ops, perms, approve, passkey) by their words. test/grant-ledger.test.ts fails when a registry
 * command that grants, revokes, allows or approves isn't here: a new one lands with its rows.
 */
export const LEDGERED_COMMANDS: readonly string[] = [
  "decide.grant", "decide.supersede", "approval.revoke", "identity.grant", "identity.revoke", "identity.retire", "plugin.grant", "plugin.revoke", "secrets.allow", "secrets.disallow",
  "resources.storage.grant", "resources.storage.revoke", "resources.memory.grant", "resources.memory.revoke", "resources.cpu.grant", "resources.cpu.revoke", "resources.gpu.grant", "resources.gpu.revoke",
  "storage.clean.revoke", "settings.set", "settings.reset", "grants.revoke", "grants.reviewed",
  "ops grant", "ops revoke", "ops halt", "ops resume", "ops clear", "perms allow", "perms ask", "perms deny", "perms rm", "perms accept", "perms mode", "perms review accept", "perms review revoke",
  "approve", "approval enroll", "approval passkey revoke", "approval.relay", "token.revoke", "network.add", "network.remove", "network.serve",
];

// ---- commands ----

export const COMMANDS: Command[] = [
  {
    name: "grants.review", tool: "grants_review",
    summary: "The grant ledger's agent self-grants, newest first: what each granted, which pane and harness, whether it still stands and the line that revokes it, and how many came since the owner's last review. --all lists every grant row (the owner's too). Read-only.",
    props: { all: { type: "boolean", description: "every grant row, not only agent self-grants" }, limit: { type: "integer", description: "at most this many rows (default 50)" } },
    run: (db, a) => {
      sweepExpiries(db);
      const v = selfGrantView(db);
      const rows = (a.all ? grantViews(db, { class: "all" }) : v.rows).slice(0, a.limit ?? 50);
      return { ...v, rows, compact: reviewText({ ...v, rows }) };
    },
  },
  {
    name: "grants.reviewed", tool: "grants_reviewed", write: true,
    summary: "Mark every agent self-grant so far as reviewed (the owner, at a terminal or on the page): its own ledger row. A mark from an agent's shell is recorded but doesn't reset the count.",
    props: {},
    run: (db, _a, ctx) => markReviewed(db, ctx),
  },
  {
    name: "grants.revoke", tool: "grants_revoke", write: true,
    summary: "End a grant from its grant-ledger row (D<id>): the store's own revoke (ops, identity, approval, cleanup, resources, plugin, an allow rule). Anyone may: it only takes access away. Writes the revoke row.",
    props: { id: { type: "string", description: "the grant's ledger row: G123, D123 or 123" } }, required: ["id"], positional: ["id"],
    run: (db, a, ctx) => revokeRow(db, ctx, Number(String(a.id).replace(/^[dg]/i, ""))),
  },
];

export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/grants/self") return null;
  return Response.json(selfGrantView(db), { headers: { "cache-control": "no-cache" } });
}
