// Owner approvals (docs/owner-approvals.md): the owner approves one exact action for one pane, and the pane checks
// the approval before it acts. No agent can make one: an approval is written by an owner channel (the terminal
// today, a passkey on the phone next), journaled in the hash-chained permission journal, and re-checked against
// that journal every time a pane uses it.
//
//   chaos approval request "merge !123 at aa618261" [--why …]     a pane asks (it may also be filed by the owner)
//   chaos approve <request> | --what "…" --for <pane>             the owner, at a terminal (a CLI built-in): single use, 24 h
//   chaos approval check --pane <me> --what "…" [--use]           the pane, before acting; --use consumes it
//   chaos approval revoke <id> | decline <request> | list
//   chaos approval relay "<action>" --for <pane> --quote "<the owner's exact words>"   the master, by its token only
//
// One action per row, in a fixed grammar, so "the exact action" means one string:
//   merge <ref> at <sha>                     go #<item> | hold #<item>
//   merge train <name> at <digest>           (train.ts: the whole list, one approval)
//   release <version> at <sha>               paid run <what> via <billing route> cap $<n>
//   apply request <id>
// Publishing, settings, logins, secrets, permissions and grants are never approvable: they stay terminal-only.
//
// Relayed by the master: the owner says it in the master's session, and the master writes the row (by
// "relayed:master") quoting the owner's words verbatim. Only a caller carrying the master's agent token
// (agent-tokens.ts) may; the row is single use, and it stops counting if that token is revoked. A relay can't
// cover "apply request": destructive cleanups stay the owner's own line.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Command } from "./api";
import { BoardError, item, logEvent, type Ctx } from "./store";
import { append, verify as verifyJournal } from "./perm-journal";
import { redact } from "./prompt";
import { localDay, nowS } from "./clock";
import * as ledger from "./decisions";
import * as gl from "./grant-ledger";
import { live as liveToken } from "./agent-tokens";

const DAY_S = 86_400;
export const DEFAULT_S = DAY_S, MAX_S = 7 * DAY_S, MAX_USES = 5;
/** Who may write an approval row: the owner at a terminal (until a passkey is enrolled), or a passkey on the owner's phone. */
export const OWNER_CHANNELS = ["cli:owner", "passkey:owner", "page:owner"] as const;
/** Every channel an approval row may be written by: the owner's, and the master relaying the owner's quoted words. */
export const CHANNELS = [...OWNER_CHANNELS, "relayed:master"] as const;
export type Channel = (typeof CHANNELS)[number];
const QUOTE_MAX = 2000;

// ---- the action grammar ----

export type Kind = "merge" | "merge-train" | "go" | "hold" | "release" | "paid-run" | "apply" | "move";
export interface Action { kind: Kind; what: string; binding: Record<string, string | number> }

const SHA = "([0-9a-f]{7,40})";
const GRAMMAR: { kind: Kind; re: RegExp; build: (m: RegExpExecArray) => Action["binding"]; text: (b: Action["binding"]) => string }[] = [
  // A merge train (train.ts): one approval for a whole list, bound to the digest of its PRs, heads and checks.
  { kind: "merge-train", re: new RegExp(`^merge train ([a-z0-9][a-z0-9._-]{0,39}) at ${SHA}$`, "i"), build: (m) => ({ train: m[1].toLowerCase(), digest: m[2].toLowerCase() }), text: (b) => `merge train ${b.train} at ${b.digest}` },
  { kind: "merge", re: new RegExp(`^merge (\\S+) at ${SHA}$`, "i"), build: (m) => ({ ref: m[1], sha: m[2].toLowerCase() }), text: (b) => `merge ${b.ref} at ${b.sha}` },
  { kind: "go", re: /^go #?(\d+)$/i, build: (m) => ({ item: Number(m[1]) }), text: (b) => `go #${b.item}` },
  { kind: "hold", re: /^hold #?(\d+)$/i, build: (m) => ({ item: Number(m[1]) }), text: (b) => `hold #${b.item}` },
  { kind: "release", re: new RegExp(`^release (v?\\d+\\.\\d+\\.\\d+[\\w.-]*) at ${SHA}$`, "i"), build: (m) => ({ version: m[1], sha: m[2].toLowerCase() }), text: (b) => `release ${b.version} at ${b.sha}` },
  { kind: "paid-run", re: /^paid run (.+?) via (.+?) cap \$(\d+(?:\.\d{1,2})?)$/i, build: (m) => ({ run: m[1], route: m[2], cap_usd: Number(m[3]) }), text: (b) => `paid run ${b.run} via ${b.route} cap $${b.cap_usd}` },
  { kind: "apply", re: /^apply request #?(\d+)$/i, build: (m) => ({ request: Number(m[1]) }), text: (b) => `apply request ${b.request}` },
  // One of Your moves (moves.ts, move-actions.ts), approved on the page: bound to the digest of its exact text, the heads of
  // the PRs and MRs it names, and the cap the owner set.
  { kind: "move", re: /^move (\d+) at ([0-9a-f]{12,64})(?: cap \$(\d+(?:\.\d{1,2})?))?$/i, build: (m) => ({ move: Number(m[1]), digest: m[2].toLowerCase(), ...(m[3] ? { cap_usd: Number(m[3]) } : {}) }), text: (b) => `move ${b.move} at ${b.digest}${b.cap_usd != null ? ` cap $${b.cap_usd}` : ""}` },
];
const NEVER = /^(?:npm |bun |pnpm )?(publish|login|logout|settings?|secrets?|perms?|permissions?|grants?|approve|approval|identity)\b/i;
export const GRAMMAR_HELP = 'one of: "merge <ref> at <sha>", "merge train <name> at <digest>", "go #<item>", "hold #<item>", "release <version> at <sha>", "paid run <what> via <billing route> cap $<n>", "apply request <id>", "move <ask> at <digest>"';

/** --sha and --cap-usd, when given apart from the text: added to it, or checked against what it already says. */
function compose(text: string, extra: { sha?: unknown; cap_usd?: unknown }): string {
  let t = text;
  if (extra.sha != null && extra.sha !== "") {
    const sha = String(extra.sha).trim().toLowerCase();
    if (!/^[0-9a-f]{7,40}$/.test(sha)) throw new BoardError(`--sha is a commit sha (7 to 40 hex characters); got "${extra.sha}"`, "invalid", "--sha aa618261");
    const has = / at ([0-9a-f]{7,40})$/i.exec(t);
    if (has && has[1].toLowerCase() !== sha) throw new BoardError(`the text says ${has[1]} but --sha says ${sha}`, "invalid", "name the commit once");
    if (!has) t = `${t} at ${sha}`;
  }
  if (extra.cap_usd != null && extra.cap_usd !== "") {
    const cap = Number(extra.cap_usd);
    if (!(cap > 0) || !/^\d+(\.\d{1,2})?$/.test(String(extra.cap_usd))) throw new BoardError(`--cap-usd is a dollar amount; got "${extra.cap_usd}"`, "invalid", "--cap-usd 20");
    const has = / cap \$(\d+(?:\.\d{1,2})?)$/i.exec(t);
    if (has && Number(has[1]) !== cap) throw new BoardError(`the text says cap $${has[1]} but --cap-usd says ${cap}`, "invalid", "name the cap once");
    if (!has) t = `${t} cap $${cap}`;
  }
  return t;
}

/** The action text (plus --sha and --cap-usd) → its kind, bindings and canonical text. Throws with the grammar when it names no single action. */
export function parseAction(raw: unknown, extra: { sha?: unknown; cap_usd?: unknown } = {}): Action {
  const s = compose(String(raw ?? "").trim().replace(/\s+/g, " "), extra);
  if (!s) throw new BoardError("--what names the one action to approve", "invalid", GRAMMAR_HELP);
  if (NEVER.test(s)) throw new BoardError(`"${s}" can't be approved this way: publishing, settings, logins, secrets, permissions and grants stay at the owner's terminal`, "forbidden", "the owner runs it at a terminal");
  for (const g of GRAMMAR) {
    const m = g.re.exec(s);
    if (m) { const binding = g.build(m); return { kind: g.kind, binding, what: g.text(binding) }; }
  }
  throw new BoardError(`"${s}" isn't one action the board can bind`, "invalid", GRAMMAR_HELP);
}

// ---- tables ----

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS owner_approvals (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, what TEXT NOT NULL,
      binding TEXT NOT NULL, pane TEXT NOT NULL, until INTEGER NOT NULL, uses INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0, by TEXT NOT NULL,
      digest TEXT NOT NULL, journal INTEGER NOT NULL, proof TEXT, request_id INTEGER, ledger_id INTEGER, revoked_at INTEGER, revoked_by TEXT);
    CREATE TABLE IF NOT EXISTS approval_requests (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, by TEXT NOT NULL, kind TEXT NOT NULL, what TEXT NOT NULL,
      binding TEXT NOT NULL, pane TEXT NOT NULL, why TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'pending', approval_id INTEGER, expires_at INTEGER NOT NULL,
      decided_at INTEGER, decided_by TEXT);
    CREATE TABLE IF NOT EXISTS approval_uses (id INTEGER PRIMARY KEY, approval_id INTEGER NOT NULL, at INTEGER NOT NULL, pane TEXT NOT NULL, ledger_id INTEGER);`);
  const cols = new Set(db.query<{ name: string }, []>("PRAGMA table_info(owner_approvals)").all().map((c) => c.name));
  for (const [c, t] of [["quote", "TEXT"], ["relayed_by", "TEXT"], ["token_id", "INTEGER"]]) if (!cols.has(c)) db.exec(`ALTER TABLE owner_approvals ADD COLUMN ${c} ${t}`);
}

export interface Approval { id: number; at: number; kind: Kind; what: string; binding: Action["binding"]; pane: string; until: number; uses: number; used: number; by: string; digest: string; journal: number; proof: string | null; request_id: number | null; ledger_id: number | null; revoked_at: number | null; revoked_by: string | null; quote: string | null; relayed_by: string | null; token_id: number | null }
export interface Request { id: number; at: number; by: string; kind: Kind; what: string; binding: Action["binding"]; pane: string; why: string; state: "pending" | "approved" | "declined"; approval_id: number | null; expires_at: number; expired: boolean }
const approvalOf = (r: any): Approval => ({ ...r, binding: JSON.parse(r.binding) });
const requestOf = (r: any, now = nowS()): Request => ({ ...r, binding: JSON.parse(r.binding), expired: r.state === "pending" && r.expires_at <= now });

type Relay = { quote?: string | null; relayed_by?: string | null; token_id?: number | null };
/** The digest an approval is bound to: its action, pane, end and uses (and for a relay, the quote, the master and its token). A row edited after the fact no longer matches. */
export const digestOf = (a: Pick<Approval, "kind" | "what" | "pane" | "until" | "uses"> & Relay) =>
  createHash("sha256").update(JSON.stringify([a.kind, a.what, a.pane, a.until, a.uses, ...(a.quote != null ? [a.quote, a.relayed_by, a.token_id] : [])])).digest("hex");
const journalLine = (a: Pick<Approval, "what" | "pane" | "until" | "uses" | "digest"> & Relay) =>
  `owner approval: ${a.what} | for ${a.pane} | until ${new Date(a.until * 1000).toISOString()} | uses ${a.uses} | digest ${a.digest.slice(0, 16)}${a.quote != null ? ` | relayed by ${a.relayed_by} (T${a.token_id}) | quote ${JSON.stringify(a.quote)}` : ""}`;

/** The pane a caller is: its actor without the cli: or mcp: prefix; null for the owner. */
export const paneOf = (ctx: Ctx) => (ctx.actor === "cli:owner" || ctx.actor === "ui" ? null : ctx.actor.replace(/^(?:cli|mcp):/, "").replace(/ \(unknown: no token\)$/, ""));
const paneName = (s: unknown) => {
  const p = String(s ?? "").trim();
  if (!p) throw new BoardError("--for names the pane that may use it", "invalid", "--for <pane>");
  if (p === "any" || p === "*") throw new BoardError("an approval names one pane; \"any\" isn't allowed", "invalid", "--for <pane>");
  if (!/^[\w.@ -]{1,60}$/.test(p)) throw new BoardError(`"${p}" isn't a pane name`, "invalid", "--for <pane>");
  return p;
};

const unknownAgent = () => new BoardError("unknown agent: approvals go by the pane's board token, and this call carries none that is live", "forbidden", "start the pane with its token (CHAOS_AGENT_TOKEN); the owner mints one with chaos token mint <pane>");

// ---- the owner channel ----

/**
 * The proof that the caller is the owner at a real terminal, beyond the actor: stdin and stdout are terminals and no
 * Claude process is among the caller's ancestors (an agent's shell, or a `!` line in a pane, runs under one).
 * Tests swap `check`. It is not a proof against an agent that detaches itself or types into a terminal through
 * cmux: docs/owner-approvals.md says so, and the phone's passkey (step 2) is the channel an agent can't reach.
 */
export const terminal = {
  check: (): string | null => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) return "stdin and stdout must be your terminal";
    let pid = process.ppid;
    for (let i = 0; i < 40 && pid > 1; i++) {
      const out = Bun.spawnSync(["ps", "-o", "ppid=,comm=", "-p", String(pid)]).stdout.toString().trim();
      const m = /^(\d+)\s+(.*)$/.exec(out);
      if (!m) break;
      if (/(^|\/)claude(\.exe)?$|claude-code/i.test(m[2].trim())) return "this command runs under a Claude session (an agent's shell, or a ! line in a pane)";
      pid = Number(m[1]);
    }
    return null;
  },
};

const isOwnerActor = (ctx: Ctx) => ctx.role === "owner" && !ctx.granted && !ctx.browser && ctx.actor === "cli:owner";
/** The owner, at a real terminal (no approval needed for what they run themselves). */
export const ownerAtTerminalNow = (ctx: Ctx) => isOwnerActor(ctx) && terminal.check() === null;

function ownerAtTerminal(ctx: Ctx, line: string) {
  if (!isOwnerActor(ctx)) throw new BoardError("only the owner approves", "forbidden", `the owner types, at a terminal: ${line}`);
  const why = terminal.check();
  if (why) throw new BoardError(`only the owner, at a real terminal, approves: ${why}`, "forbidden", `the owner types it in a terminal of their own: ${line}`);
}

// ---- requests ----

export function request(db: Database, ctx: Ctx, a: { what: unknown; pane?: unknown; for?: unknown; why?: unknown; sha?: unknown; cap_usd?: unknown }, now = nowS()): Request {
  ensure(db);
  const act = parseAction(a.what, a);
  const mine = paneOf(ctx);
  if (mine === "unknown") throw unknownAgent();
  const named = a.for ?? a.pane;
  const pane = named != null && named !== "" ? paneName(named) : mine ?? paneName(named);
  if (mine && pane !== mine) throw new BoardError(`a pane asks for itself; you are ${mine}`, "forbidden", `chaos approval request "${act.what}"`);
  if (act.kind === "go" || act.kind === "hold") item(db, Number(act.binding.item));
  const why = String(a.why ?? "").trim().slice(0, 300);
  const dup = db.query<any, [string, string, number]>("SELECT * FROM approval_requests WHERE what = ? AND pane = ? AND state = 'pending' AND expires_at > ?").get(act.what, pane, now);
  if (dup) return requestOf(dup, now);
  const id = Number(db.run("INSERT INTO approval_requests (at, by, kind, what, binding, pane, why, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [now, ctx.actor, act.kind, act.what, JSON.stringify(act.binding), pane, why, now + DEFAULT_S]).lastInsertRowid);
  logEvent(db, ctx, {}, `approval request ${id}: ${act.what} for ${pane}`); // an event, so open board tabs refresh (live.ts)
  return requestOf(db.query("SELECT * FROM approval_requests WHERE id = ?").get(id), now);
}

export function pendingRequests(db: Database, now = nowS()): Request[] {
  ensure(db);
  return db.query<any, []>("SELECT * FROM approval_requests WHERE state = 'pending' ORDER BY id").all().map((r) => requestOf(r, now));
}

export const approveLine = (id: number) => `chaos approve ${id}`;
/** `chaos approve` is a CLI built-in (cli.ts approveCommand), never a registry op: no MCP tool or agent path names it. */
export const approvedText = (x: Approval) => `A${x.id}: "${x.what}" for ${x.pane}, ${x.uses} use${x.uses === 1 ? "" : "s"} until ${localDay(x.until * 1000)}. Ledger D${x.ledger_id}. Revoke: chaos approval revoke ${x.id}`;

// ---- approving ----

function untilOf(v: unknown, now: number): number {
  if (v == null || v === "") return now + DEFAULT_S;
  const s = String(v).trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?$/.exec(s);
  const h = /^(\d+)\s*h$/i.exec(s);
  const t = h ? now + Number(h[1]) * 3600 : m ? Math.floor((m[4] ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : new Date(+m[1], +m[2] - 1, +m[3], 23, 59, 59)).getTime() / 1000) : NaN;
  if (Number.isNaN(t)) throw new BoardError(`--until is a date (2027-01-07), a date and time, or hours (12h); got "${s}"`, "invalid", "--until 12h");
  if (t <= now) throw new BoardError(`--until ${s} has passed`, "invalid", "a time in the future");
  if (t - now > MAX_S) throw new BoardError(`--until ${s} is more than 7 days away`, "invalid", "an approval lasts at most 7 days");
  return t;
}

/** Write an approval as the given owner channel. Callers prove the channel first (the terminal check, or a passkey signature). */
export function record(db: Database, ctx: Ctx, by: Channel, o: { act: Action; pane: string; until: number; uses: number; proof?: string | null; request?: number | null; relay?: Relay }, now = nowS()): Approval {
  ensure(db);
  return gl.inTx(db, () => recordIn(db, ctx, by, o, now));
}
function recordIn(db: Database, ctx: Ctx, by: Channel, o: { act: Action; pane: string; until: number; uses: number; proof?: string | null; request?: number | null; relay?: Relay }, now: number): Approval {
  const relay = { quote: o.relay?.quote ?? null, relayed_by: o.relay?.relayed_by ?? null, token_id: o.relay?.token_id ?? null };
  const base = { kind: o.act.kind, what: o.act.what, pane: o.pane, until: o.until, uses: o.uses, ...relay };
  const digest = digestOf(base);
  const journal = append(db, { actor: by, session: ctx.session ?? null, pane: relay.relayed_by ?? "", mode: "approval", command: journalLine({ ...base, digest }), class: "approval", decision: "allowed", by: relay.quote != null ? "the owner's words, relayed by the master" : "owner", exit: 0 });
  const id = Number(db.run("INSERT INTO owner_approvals (at, kind, what, binding, pane, until, uses, by, digest, journal, proof, request_id, quote, relayed_by, token_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [now, base.kind, base.what, JSON.stringify(o.act.binding), base.pane, base.until, base.uses, by, digest, journal, o.proof ?? null, o.request ?? null, relay.quote, relay.relayed_by, relay.token_id]).lastInsertRowid);
  const said = relay.quote != null ? `; relayed by ${relay.relayed_by}, quoting the owner: ${JSON.stringify(relay.quote)}` : "";
  const row = ledger.decide(db, ctx, { kind: ledgerKind(base.kind), project: "all", title: `${relay.quote != null ? "Owner approved (relayed by the master)" : "Owner approved"}: ${base.what} (for ${base.pane})`, recommended: base.what, chosen: base.what,
    basis: `owner:${relay.quote != null ? "relayed" : "approval"} A${id}`, status: "pending", why: `A${id}: ${base.uses} use${base.uses === 1 ? "" : "s"} until ${localDay(base.until * 1000)}; the pane runs chaos approval check --use${said}` });
  db.run("UPDATE owner_approvals SET ledger_id = ? WHERE id = ?", [row.id, id]);
  if (o.request != null) db.run("UPDATE approval_requests SET state = 'approved', approval_id = ?, decided_at = ?, decided_by = ? WHERE id = ?", [id, now, by, o.request]);
  logEvent(db, { ...ctx, actor: by }, {}, `owner approval A${id}: ${base.what} for ${base.pane}`);
  gl.record(db, by === "passkey:owner" || by === "page:owner" ? { ...ctx, actor: by, browser: true } : ctx, { event: "grant", source: "approval", ref: id, command: `approve "${base.what}" --for ${base.pane}${o.request != null ? ` (request ${o.request})` : ""}`,
    scope: `${base.uses} use${base.uses === 1 ? "" : "s"} of "${base.what}"`, until: base.until, holder: base.pane }, now);
  return get(db, id);
}

const ledgerKind = (k: Kind) => (k === "merge" || k === "merge-train" ? "merge" : k === "release" ? "release" : k === "paid-run" ? "spend" : "decision");

export function approve(db: Database, ctx: Ctx, a: { request?: unknown; what?: unknown; for?: unknown; until?: unknown; uses?: unknown }, now = nowS()): Approval {
  ensure(db);
  if ((require("./passkey") as typeof import("./passkey")).phoneOnly(db))
    throw new BoardError("approvals are phone-only since a passkey was enrolled: approve with Face ID on the phone (Approvals → Decide)", "forbidden", "open the board on the phone; chaos approval list shows what waits");
  let act: Action, pane: string, reqId: number | null = null;
  if (a.request != null && a.request !== "") {
    reqId = Number(String(a.request).replace(/^#/, ""));
    const r = db.query<any, [number]>("SELECT * FROM approval_requests WHERE id = ?").get(reqId);
    if (!r) throw new BoardError(`no approval request ${reqId}`, "not_found", "chaos approval list");
    ownerAtTerminal(ctx, approveLine(reqId));
    const q = requestOf(r, now);
    if (q.state !== "pending") throw new BoardError(`request ${reqId} is already ${q.state}`, "conflict", "chaos approval list");
    if (q.expired) throw new BoardError(`request ${reqId} expired; the pane asks again`, "conflict", `chaos approval request "${q.what}"`);
    act = parseAction(q.what); pane = q.pane;
  } else {
    act = parseAction(a.what); pane = paneName(a.for);
    ownerAtTerminal(ctx, `chaos approve --what "${act.what}" --for ${pane}`);
  }
  if (act.kind === "go" || act.kind === "hold") item(db, Number(act.binding.item));
  const uses = a.uses == null || a.uses === "" ? 1 : Number(a.uses);
  if (!Number.isInteger(uses) || uses < 1 || uses > MAX_USES) throw new BoardError(`--uses is 1 to ${MAX_USES}`, "invalid", "--uses 1");
  return record(db, ctx, "cli:owner", { act, pane, until: untilOf(a.until, now), uses, request: reqId }, now);
}

/**
 * The master writes an approval for one exact action for one pane, quoting the owner's words verbatim. Only a
 * caller carrying the master's token (ctx.token, role master); never publishes, settings, logins, secrets, grants
 * or applies. Single use; 24 h unless --until.
 */
export function relay(db: Database, ctx: Ctx, a: { what?: unknown; for?: unknown; quote?: unknown; sha?: unknown; cap_usd?: unknown; until?: unknown }, now = nowS()): Approval {
  ensure(db);
  const t = ctx.token != null ? liveToken(db, ctx.token) : null;
  if (!t || t.role !== "master" || ctx.actor.replace(/^(?:cli|mcp):/, "") !== t.pane) throw new BoardError("only the master relays an owner approval, and only with its board token", "forbidden", "ask the master to relay the owner's words, or the owner types: chaos approve …");
  if ((require("./passkey") as typeof import("./passkey")).phoneOnly(db))
    throw new BoardError("approvals are phone-only since a passkey was enrolled: nothing can be relayed", "forbidden", "the owner approves with Face ID");
  const act = parseAction(a.what, a);
  if (act.kind === "apply") throw new BoardError(`"${act.what}" can't be relayed: applying a request stays the owner's own line`, "forbidden", approveLine(act.binding.request as number));
  const pane = paneName(a.for);
  if (pane === "unknown") throw new BoardError("an approval names a known pane", "invalid", "--for <pane>");
  const quote = String(a.quote ?? "");
  if (!quote.trim()) throw new BoardError("--quote is the owner's exact words, verbatim", "invalid", `--quote "<what the owner typed>"`);
  if (quote.length > QUOTE_MAX) throw new BoardError(`--quote is at most ${QUOTE_MAX} characters`, "invalid", "quote the words that approve this action");
  if (act.kind === "go" || act.kind === "hold") item(db, Number(act.binding.item));
  return record(db, ctx, "relayed:master", { act, pane, until: untilOf(a.until, now), uses: 1, relay: { quote, relayed_by: t.pane, token_id: t.id } }, now);
}

export function decline(db: Database, ctx: Ctx, id: number, now = nowS()) {
  ensure(db);
  ownerAtTerminal(ctx, `chaos approval decline ${id}`);
  const n = db.run("UPDATE approval_requests SET state = 'declined', decided_at = ?, decided_by = ? WHERE id = ? AND state = 'pending'", [now, ctx.actor, id]).changes;
  if (!n) throw new BoardError(`no pending approval request ${id}`, "not_found", "chaos approval list");
  logEvent(db, ctx, {}, `approval request ${id} declined`);
  return { declined: id, compact: `request ${id} declined` };
}

// ---- checking and using ----

export function get(db: Database, id: number): Approval {
  ensure(db);
  const r = db.query<any, [number]>("SELECT * FROM owner_approvals WHERE id = ?").get(id);
  if (!r) throw new BoardError(`no approval A${id}`, "not_found", "chaos approval list");
  return approvalOf(r);
}

/**
 * Why an approval doesn't count now, or null when it does: the row against its digest and journal entry, and the chain.
 * `spent`: the caller already consumed it for this action (a merge train resuming its own run), so used up still counts.
 */
export function whyNot(db: Database, a: Approval, now = nowS(), o: { spent?: boolean } = {}): string | null {
  if (a.revoked_at != null) return `A${a.id} was revoked`;
  if (a.until <= now) return `A${a.id} expired ${localDay(a.until * 1000)}`;
  if (!o.spent && a.used >= a.uses) return `A${a.id} is used up (${a.used} of ${a.uses})`;
  if (a.digest !== digestOf(a)) return `A${a.id}'s row doesn't match its digest: ignored`;
  const j = db.query<{ actor: string; command: string }, [number]>("SELECT actor, command FROM perm_journal WHERE id = ?").get(a.journal);
  if (!j || !(CHANNELS as readonly string[]).includes(j.actor) || j.actor !== a.by || j.command !== redact(journalLine(a))) return `A${a.id} has no matching owner entry in the journal: ignored`;
  if ((a.by === "relayed:master") !== (a.quote != null)) return `A${a.id}'s relay doesn't match its channel: ignored`;
  if (a.by === "relayed:master") {
    const t = a.token_id != null ? liveToken(db, a.token_id) : null;
    if (!t || t.role !== "master" || t.pane !== a.relayed_by) return `A${a.id} was relayed with a master token that's since revoked`;
  }
  const chain = verifyJournal(db);
  if (!chain.ok) return `the permission journal's chain is broken (${chain.why}): no approval counts until it's checked`;
  if (a.by === "passkey:owner") return (require("./passkey") as typeof import("./passkey")).proofWhyNot(db, a);
  // The page's owner channel: the session it names began at a terminal login and was live when the approval was made.
  if (a.by === "page:owner") {
    const sid = Number(/^session:(\d+)$/.exec(a.proof ?? "")?.[1]);
    if (!sid || !(require("./owner-session") as typeof import("./owner-session")).sessionWasLive(db, sid, a.at)) return `A${a.id} names no live owner session: ignored`;
  }
  return null;
}

export interface CheckOut { ok: boolean; approval: Approval | null; why: string | null; used?: boolean; ledger?: number }

export function check(db: Database, ctx: Ctx, a: { pane?: unknown; what?: unknown; use?: unknown; sha?: unknown; cap_usd?: unknown }, now = nowS()): CheckOut {
  ensure(db);
  const act = parseAction(a.what, a);
  const mine = paneOf(ctx);
  if (mine === "unknown") throw unknownAgent();
  const pane = a.pane != null && a.pane !== "" ? paneName(a.pane) : mine ?? paneName(a.pane);
  if (mine && pane !== mine) throw new BoardError(`a pane checks its own approvals; you are ${mine}`, "forbidden", `chaos approval check --pane ${mine} --what "${act.what}"`);
  if (a.use && !mine) throw new BoardError("--use is the pane's, when it acts", "invalid", "check without --use to see whether it counts");
  const rows = db.query<any, [string, string]>("SELECT * FROM owner_approvals WHERE what = ? AND pane = ? ORDER BY id DESC").all(act.what, pane).map(approvalOf);
  if (!rows.length) return { ok: false, approval: null, why: `no owner approval for "${act.what}" for ${pane}` };
  const live = rows.find((r) => !whyNot(db, r, now));
  if (!live) return { ok: false, approval: rows[0], why: whyNot(db, rows[0], now) };
  if (!a.use) return { ok: true, approval: live, why: null, used: false };
  return db.transaction(() => {
    const n = db.run("UPDATE owner_approvals SET used = used + 1 WHERE id = ? AND used < uses AND revoked_at IS NULL", [live.id]).changes;
    if (!n) return { ok: false, approval: get(db, live.id), why: `A${live.id} was used up a moment ago` } as CheckOut;
    const row = ledger.decide(db, ctx, { kind: ledgerKind(live.kind), project: "all", title: live.what, recommended: live.what, chosen: live.what, basis: `owner:approval A${live.id}`, status: "in progress",
      why: `${pane} used owner approval A${live.id} (${live.used + 1} of ${live.uses})` });
    db.run("INSERT INTO approval_uses (approval_id, at, pane, ledger_id) VALUES (?, ?, ?, ?)", [live.id, now, pane, row.id]);
    logEvent(db, ctx, {}, `owner approval A${live.id} used by ${pane}`);
    return { ok: true, approval: get(db, live.id), why: null, used: true, ledger: row.id };
  })();
}

/** Revoke an approval. Anyone may: revoking only takes a permission away. */
export function revoke(db: Database, ctx: Ctx, id: number, now = nowS()) {
  ensure(db);
  const a = get(db, id);
  gl.inTx(db, () => {
    const n = db.run("UPDATE owner_approvals SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL", [now, ctx.actor, id]).changes;
    if (!n) throw new BoardError(`A${id} is already revoked`, "conflict", "chaos approval list");
    logEvent(db, ctx, {}, `owner approval A${id} revoked`);
    gl.record(db, ctx, { event: "revoke", source: "approval", ref: id, command: `approval revoke ${id} ("${a.what}" for ${a.pane})`, holder: a.pane }, now);
  });
  return { revoked: id, compact: `A${id} revoked: a check for "${a.what}" now fails` };
}

/** Live approvals: not revoked, not expired, uses left. */
export function liveApprovals(db: Database, now = nowS()): Approval[] {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name = 'owner_approvals'").get()) return [];
  return db.query<any, [number]>("SELECT * FROM owner_approvals WHERE revoked_at IS NULL AND until > ? AND used < uses ORDER BY until, id").all(now).map(approvalOf);
}

const lineOf = (a: Approval) => `A${a.id}  ${a.what}  for ${a.pane}  ${a.uses - a.used} of ${a.uses} left  until ${localDay(a.until * 1000)}  (${a.by}${a.quote != null ? `, quoting ${JSON.stringify(a.quote)}` : ""})`;

export async function handle(): Promise<Response | null> { return null; }

export const COMMANDS: Command[] = [
  {
    name: "approval.request", tool: "approval_request", write: true,
    summary: `Ask the owner to approve one exact action for your pane (${GRAMMAR_HELP}). It shows in Approvals → Decide with the line the owner types; an agent can't approve it.`,
    props: {
      what: { type: "string", description: "the one action, in the approval grammar" }, for: { type: "string", description: "the pane (default: yours; a pane asks only for itself)" },
      sha: { type: "string", description: "the commit, for a merge or a release (or put \"at <sha>\" in the text)" }, cap_usd: { type: "string", description: "the cap in dollars, for a paid run (or put \"cap $N\" in the text)" },
      why: { type: "string", description: "one line on why, for the owner" },
    },
    required: ["what"], positional: ["what"],
    run: (db, a, ctx) => {
      const r = request(db, ctx, a);
      return { request: r, view: "chaos view approvals --lane decide", compact: `request ${r.id}: "${r.what}" for ${r.pane}, waiting on the owner (expires ${localDay(r.expires_at * 1000)}).\nThe owner types: ${approveLine(r.id)}\nPoint the owner's board at it: chaos view approvals --lane decide` };
    },
  },
  {
    name: "approval.check", tool: "approval_check",
    summary: "Before acting: does an owner approval cover this exact action for your pane? --use consumes one use and writes the ledger row (cite A<id> in your report). Exit 1 when it doesn't count, with why.",
    props: {
      pane: { type: "string", description: "your pane (default: yours)" }, what: { type: "string", description: "the exact action" },
      sha: { type: "string", description: "the commit you are about to merge or release" }, cap_usd: { type: "string", description: "the cap of the paid run" },
      use: { type: "boolean", description: "consume one use now (the pane, when it acts)" },
      move: { type: "integer", description: "one of Your moves the owner approved on the page: checks it as it is now (text, heads, cap)" },
    },
    positional: ["what"],
    run: async (db, a, ctx) => {
      if (a.move != null) {
        const mv = await (require("./move-actions") as typeof import("./move-actions")).checkMove(db, ctx, a.move, a);
        if (!mv.ok) throw new BoardError(`not approved: ${mv.why}`, "forbidden", `the owner approves move ${a.move} on its page (/work/move/${a.move})`);
        const x = mv.approval!;
        return { ...mv, compact: mv.used ? `approved by the owner on the page: A${x.id} used for move ${a.move}; ledger D${mv.ledger}. Do it now, then report and cite A${x.id}.` : `approved by the owner on the page: A${x.id} covers move ${a.move} as it is now. Add --use when you act.` };
      }
      if (a.what == null || a.what === "") throw new BoardError("approval check needs the action, or --move <ask>", "invalid", 'chaos approval check "merge <ref> at <sha>" | chaos approval check --move 12 --use');
      const out = check(db, ctx, a);
      if (!out.ok) throw new BoardError(`not approved: ${out.why}`, "forbidden", `ask the owner: chaos approval request "${parseAction(a.what, a).what}"`);
      const x = out.approval!;
      return { ...out, compact: out.used ? `approved by the owner: A${x.id} used (${x.used} of ${x.uses}); ledger D${out.ledger}. Cite A${x.id} when you report.` : `approved by the owner: A${x.id}, ${x.uses - x.used} use${x.uses - x.used === 1 ? "" : "s"} left until ${localDay(x.until * 1000)}. Add --use when you act.` };
    },
  },
  {
    name: "approval.relay", tool: "approval_relay", write: true,
    summary: "The master only, by its board token: write a single-use owner approval for one exact action for one pane, quoting the owner's words verbatim. Never publishes, settings, logins, secrets, grants or applies.",
    props: {
      what: { type: "string", description: "the one action, in the approval grammar" }, for: { type: "string", description: "the pane that may use it" },
      quote: { type: "string", description: "the owner's exact words, verbatim" },
      sha: { type: "string", description: "the commit, for a merge or a release" }, cap_usd: { type: "string", description: "the cap in dollars, for a paid run" },
      until: { type: "string", description: "when it ends: 12h, or a date (default 24 h, at most 7 days)" },
    },
    required: ["what", "for", "quote"], positional: ["what"],
    run: (db, a, ctx) => {
      const x = relay(db, ctx, a);
      return { approval: x, compact: `relayed ${approvedText(x)}` };
    },
  },
  {
    name: "approval.revoke", tool: "approval_revoke", write: true, summary: "Revoke an owner approval. Anyone may: it only takes a permission away.",
    props: { id: { type: "string", description: "the approval: A12 or 12" } }, required: ["id"], positional: ["id"],
    run: (db, a, ctx) => revoke(db, ctx, Number(String(a.id).replace(/^a/i, ""))),
  },
  {
    name: "approval.decline", tool: "approval_decline", write: true, summary: "The owner declines a pane's approval request, at a terminal.",
    props: { request: { type: "integer", description: "the request's number" } }, required: ["request"], positional: ["request"],
    run: (db, a, ctx) => decline(db, ctx, a.request),
  },
  {
    name: "approval.show", tool: "approval_show", summary: "One owner approval: its action, pane, uses, end, who approved it, each use, and whether it counts now (and why not).",
    props: { id: { type: "string", description: "the approval: A12 or 12" } }, required: ["id"], positional: ["id"],
    run: (db, a) => {
      const x = get(db, Number(String(a.id).replace(/^a/i, "")));
      const uses = db.query<{ at: number; pane: string; ledger_id: number | null }, [number]>("SELECT at, pane, ledger_id FROM approval_uses WHERE approval_id = ? ORDER BY id").all(x.id);
      const why = whyNot(db, x);
      return { approval: x, uses, counts: !why, why, compact: [lineOf(x), why ? `does not count: ${why}` : "counts now", ...uses.map((u) => `  used by ${u.pane} ${new Date(u.at * 1000).toISOString().slice(0, 16).replace("T", " ")}${u.ledger_id ? ` (D${u.ledger_id})` : ""}`)].join("\n") };
    },
  },
  {
    name: "approval.list", tool: "approval_list", summary: "Pending approval requests (with the line the owner types) and live owner approvals.",
    props: {},
    run: (db) => {
      const reqs = pendingRequests(db), live = liveApprovals(db);
      return { requests: reqs, approvals: live, compact: [
        reqs.length ? reqs.map((r) => `request ${r.id}  ${r.what}  for ${r.pane}${r.expired ? "  (expired)" : ""}  →  ${approveLine(r.id)}`).join("\n") : "no pending requests",
        live.length ? live.map(lineOf).join("\n") : "no live approvals",
      ].join("\n") };
    },
  },
];
