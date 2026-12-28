// Per-agent tokens (docs/owner-approvals.md, "Agent tokens"): the board issues each agent (pane) a token, and the
// calls that matter (approval request, check and relay, ops run, decide) name the caller by its token, not by the
// pane it seems to run in. A call without a valid token is an unknown agent. The master pane's token has the role
// "master": only it may relay an owner approval (owner-approvals.ts relay).
//
//   chaos token mint <pane> [--master]            the owner, at a terminal: prints the export line once
//   chaos token mint <pane> -- <command…>         the owner or the master: runs the command with the token in its env
//   chaos token mint <pane> --out <file>          the owner or the master: writes it to a new 0600 file (CHAOS_AGENT_TOKEN_FILE)
//   chaos token list | chaos token revoke <pane|id>
//
// The board keeps only the token's sha256. The value is never journaled, logged or listed. A token keeps honest
// agents apart and names who asked; it is no defence against a process of the same user that reads another's env.
import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Command } from "./api";
import { PRODUCT } from "./config";
import { BoardError, logEvent, type Ctx } from "./store";
import { nowS } from "./clock";

export const ENV = `${PRODUCT.envPrefix}_AGENT_TOKEN`, ENV_FILE = `${PRODUCT.envPrefix}_AGENT_TOKEN_FILE`;
export type TokenRole = "agent" | "master";
export interface AgentToken { id: number; pane: string; role: TokenRole; at: number; by: string; last_used: number | null; revoked_at: number | null; revoked_by: string | null }

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_tokens (id INTEGER PRIMARY KEY, pane TEXT NOT NULL, role TEXT NOT NULL, hash TEXT NOT NULL UNIQUE,
    at INTEGER NOT NULL, by TEXT NOT NULL, last_used INTEGER, revoked_at INTEGER, revoked_by TEXT)`);
}

const hashOf = (t: string) => createHash("sha256").update(t).digest("hex");
const COLS = "id, pane, role, at, by, last_used, revoked_at, revoked_by";

export function paneName(s: unknown): string {
  const p = String(s ?? "").trim();
  if (!/^[\w.@-]{1,60}$/.test(p)) throw new BoardError(`"${p}" isn't a pane name`, "invalid", `${PRODUCT.cli} token mint <pane>`);
  if (p === "unknown" || p === "owner" || p === "any") throw new BoardError(`"${p}" is reserved`, "invalid", "name the pane");
  return p;
}

/** Who may mint: the owner at a terminal (any role), or the master by its token (agent tokens, for panes it starts). */
export function mint(db: Database, ctx: Ctx, o: { pane: unknown; master?: boolean; ownerAtTerminal: boolean }, now = nowS()): { token: string; row: AgentToken } {
  ensure(db);
  const pane = paneName(o.pane);
  const byMaster = !o.ownerAtTerminal && ctx.role === "master" && ctx.token != null;
  if (!o.ownerAtTerminal && !byMaster) throw new BoardError("only the owner at a terminal, or the master with its token, mints an agent token", "forbidden", `the owner types: ${PRODUCT.cli} token mint ${pane}`);
  if (o.master && !o.ownerAtTerminal) throw new BoardError("only the owner, at a terminal, mints the master's token", "forbidden", `the owner types: ${PRODUCT.cli} token mint ${pane} --master`);
  if (byMaster && pane === ctx.actor.replace(/^(?:cli|mcp):/, "")) throw new BoardError("the master doesn't replace its own token", "forbidden", "the owner mints it at a terminal");
  const value = `${PRODUCT.envPrefix.toLowerCase()}_at_${randomBytes(32).toString("base64url")}`;
  const by = o.ownerAtTerminal ? "cli:owner" : ctx.actor;
  db.transaction(() => {
    db.run("UPDATE agent_tokens SET revoked_at = ?, revoked_by = ? WHERE pane = ? AND revoked_at IS NULL", [now, `${by} (replaced)`, pane]);
    db.run("INSERT INTO agent_tokens (pane, role, hash, at, by) VALUES (?, ?, ?, ?, ?)", [pane, o.master ? "master" : "agent", hashOf(value), now, by]);
  })();
  const row = db.query<AgentToken, []>(`SELECT ${COLS} FROM agent_tokens WHERE id = last_insert_rowid()`).get()!;
  logEvent(db, { ...ctx, actor: by }, {}, `agent token T${row.id} minted for ${pane} (${row.role})`);
  return { token: value, row };
}

/** The token a process carries: the env var, else the file it names. */
export function carried(env: Record<string, string | undefined>): string | null {
  if (env[ENV]) return env[ENV]!.trim();
  if (env[ENV_FILE]) { try { return readFileSync(env[ENV_FILE]!, "utf8").trim() || null; } catch { return null; } }
  return null;
}

/** A carried token → its live row, or null (unknown, revoked). Marks it used. */
export function resolve(db: Database, token: string, now = nowS()): AgentToken | null {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name = 'agent_tokens'").get()) return null;
  const r = db.query<AgentToken, [string]>(`SELECT ${COLS} FROM agent_tokens WHERE hash = ? AND revoked_at IS NULL`).get(hashOf(token));
  if (r && (r.last_used ?? 0) < now - 60) db.run("UPDATE agent_tokens SET last_used = ? WHERE id = ?", [now, r.id]);
  return r ?? null;
}

export function live(db: Database, id: number): AgentToken | null {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name = 'agent_tokens'").get()) return null;
  return db.query<AgentToken, [number]>(`SELECT ${COLS} FROM agent_tokens WHERE id = ? AND revoked_at IS NULL`).get(id) ?? null;
}

/**
 * The caller as the calls that matter see it: an agent counts as the pane its token names; one whose pane was only
 * read from the environment (actorFor marks it guessed) is an unknown agent, whatever pane it seems to run in.
 */
export function verified(ctx: Ctx): Ctx {
  if (!ctx.guessed || ctx.token != null) return ctx;
  const via = ctx.actor.startsWith("mcp:") ? "mcp" : "cli";
  return { actor: `${via}:unknown`, role: "agent", session: null, reason: ctx.reason };
}

/** The ops whose caller is taken from its token (api.call applies verified() to them; cli.ts does for ops run). */
export const TOKEN_OPS = new Set(["approval.request", "approval.check", "approval.relay", "decide", "decide.supersede"]);

export function revoke(db: Database, ctx: Ctx, which: unknown, now = nowS()) {
  ensure(db);
  const s = String(which ?? "").trim();
  const byId = /^t?(\d+)$/i.exec(s);
  const n = byId
    ? db.run("UPDATE agent_tokens SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL", [now, ctx.actor, Number(byId[1])]).changes
    : db.run("UPDATE agent_tokens SET revoked_at = ?, revoked_by = ? WHERE pane = ? AND revoked_at IS NULL", [now, ctx.actor, s]).changes;
  if (!n) throw new BoardError(`no live token for ${s}`, "not_found", `${PRODUCT.cli} token list`);
  logEvent(db, ctx, {}, `agent token for ${s} revoked`);
  return { revoked: n, compact: `revoked: ${s} is an unknown agent until it gets a new token` };
}

export function list(db: Database): AgentToken[] {
  ensure(db);
  return db.query<AgentToken, []>(`SELECT ${COLS} FROM agent_tokens WHERE revoked_at IS NULL ORDER BY role DESC, pane`).all();
}

export async function handle(): Promise<Response | null> { return null; }

export const COMMANDS: Command[] = [
  {
    name: "token.list", tool: "token_list", summary: "Live agent tokens: pane, role (agent or master), who minted it, last used. Never the token itself.",
    props: {},
    run: (db) => {
      const rows = list(db);
      return { tokens: rows, compact: rows.length ? rows.map((t) => `T${t.id}  ${t.pane}  ${t.role}  minted by ${t.by}  ${t.last_used ? `used ${new Date(t.last_used * 1000).toISOString().slice(0, 16).replace("T", " ")}` : "never used"}`).join("\n") : `no agent tokens: the owner mints one with ${PRODUCT.cli} token mint <pane>` };
    },
  },
  {
    name: "token.revoke", tool: "token_revoke", write: true, summary: "Revoke a pane's agent token (by pane or T<id>). Anyone may: it only takes a permission away; the master's unused relayed approvals stop counting.",
    props: { which: { type: "string", description: "the pane, or T12" } }, required: ["which"], positional: ["which"],
    run: (db, a, ctx) => revoke(db, ctx, a.which),
  },
];
