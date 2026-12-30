// Per-agent tokens (docs/owner-approvals.md, "Agent tokens"): the board issues each agent (pane) a token, and the
// calls that matter (approval request, check and relay, ops run, decide) name the caller by its token, not by the
// pane it seems to run in. A call without a valid token is an unknown agent. The master pane's token has the role
// "master": only it may relay an owner approval (owner-approvals.ts relay).
//
//   chaos token mint <pane> [--master]            the owner, at a terminal: prints the export line once
//   chaos token mint <pane> -- <command…>         the owner or the master: runs the command with the token in its env
//   chaos token mint <pane> --out <file>          the owner or the master: writes it to a new 0600 file (CHAOS_AGENT_TOKEN_FILE)
//   chaos token mint <pane> --file                the owner or the master: writes the pane's own 0600 file (in a 0700
//                                                 folder of its own in the board's data dir), bound to the cmux surface
//                                                 the pane runs on; that pane picks it up on its next call, no restart.
//                                                 The board hands the file's token only to a caller whose cmux surface is
//                                                 that one: OM_PANE alone, or an OM_PANE that names another pane, gets none
//   chaos token list | chaos token revoke <pane|id>
//
// The board keeps only the token's sha256. The value is never journaled, logged or listed. Every agent runs as the
// same OS user, so a determined agent can read another's token file or env: a token gives attribution and stops
// accidental impersonation, not a hard wall. A separate OS user per agent is the real boundary.
//
// The agents.tokens setting: warn (the default) keeps today's behaviour for a pane with no token and labels it;
// enforce makes it an unknown agent; off does neither. Relaying always needs the master's token.
import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import type { Command } from "./api";
import { PRODUCT, inData } from "./config";
import { getSetting } from "./settings";
import { BoardError, logEvent, type Ctx } from "./store";
import { nowS } from "./clock";
import * as gl from "./grant-ledger";

export const ENV = `${PRODUCT.envPrefix}_AGENT_TOKEN`, ENV_FILE = `${PRODUCT.envPrefix}_AGENT_TOKEN_FILE`;
export type TokenRole = "agent" | "master";
export interface AgentToken { id: number; pane: string; role: TokenRole; at: number; by: string; last_used: number | null; revoked_at: number | null; revoked_by: string | null }

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS agent_tokens (id INTEGER PRIMARY KEY, pane TEXT NOT NULL, role TEXT NOT NULL, hash TEXT NOT NULL UNIQUE,
    at INTEGER NOT NULL, by TEXT NOT NULL, last_used INTEGER, revoked_at INTEGER, revoked_by TEXT)`);
  // The surface a pane's token file was written for (writePaneFile): withPaneFile hands it only to a caller on it.
  if (!db.query<{ name: string }, []>("PRAGMA table_info(agent_tokens)").all().some((c) => c.name === "file_surface")) db.exec("ALTER TABLE agent_tokens ADD COLUMN file_surface TEXT");
}

const hashOf = (t: string) => createHash("sha256").update(t).digest("hex");
const COLS = "id, pane, role, at, by, last_used, revoked_at, revoked_by";

export function paneName(s: unknown): string {
  const p = String(s ?? "").trim();
  if (!/^[\w.@ -]{1,60}$/.test(p)) throw new BoardError(`"${p}" isn't a pane name`, "invalid", `${PRODUCT.cli} token mint <pane>`);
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

/** The pane's own folder in the board's data dir (0700), and its token file in it (0600). */
export const dirFor = (pane: string) => inData(`agent-tokens/${encodeURIComponent(pane)}`);
export const fileFor = (pane: string) => `${dirFor(pane)}/token`;

/** The cmux surface a pane's token file is bound to: the one the board sees the pane on now. Checked before minting. */
export function fileSurface(db: Database, pane: unknown): string {
  const p = paneName(pane);
  const surface = db.query<{ surface: string | null }, [string]>("SELECT surface FROM panes WHERE name = ? AND state != 'gone' AND surface IS NOT NULL AND surface != '' ORDER BY rowid DESC").get(p)?.surface;
  if (!surface) throw new BoardError(`the board knows no cmux surface for ${p}, so its token file could be claimed by any process`, "invalid", `${PRODUCT.cli} token mint ${p} --out <new file>, or ${PRODUCT.cli} token mint ${p} -- <command…>`);
  return surface;
}

/**
 * Write the pane's token file, replacing any old one in one step, and bind the token to the cmux surface the pane runs on
 * now. A pane the board knows no surface for gets no file: it is started with the token instead (--out, or -- <command>).
 */
export function writePaneFile(db: Database, row: AgentToken, value: string): string {
  ensure(db);
  const surface = fileSurface(db, row.pane);
  const dir = dirFor(row.pane), path = fileFor(row.pane);
  try { if (lstatSync(dir).isFile() || lstatSync(dir).isSymbolicLink()) rmSync(dir); } catch { /* none yet */ } // the old layout: a file where the folder goes
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, value + "\n", { mode: 0o600, flag: "w" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, path);
  db.run("UPDATE agent_tokens SET file_surface = ? WHERE id = ?", [surface, row.id]);
  return path;
}

/** The token in a pane's own file, or null: only a regular file of this user's, readable by nobody else, in a folder only this user opens. */
export function paneFileToken(pane: string): string | null {
  try {
    const uid = process.getuid?.() ?? -1;
    const d = lstatSync(dirFor(pane)), f = lstatSync(fileFor(pane));
    if (!d.isDirectory() || !f.isFile() || (d.mode & 0o077) || (f.mode & 0o077) || (uid >= 0 && (d.uid !== uid || f.uid !== uid))) return null;
    return readFileSync(fileFor(pane), "utf8").trim() || null;
  } catch { return null; }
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

export type Mode = "off" | "warn" | "enforce";
export const modeOf = (db: Database): Mode => (getSetting<string>(db, "agents.tokens") as Mode) ?? "warn";
export const NO_TOKEN = " (unknown: no token)";

/**
 * The caller as the calls that matter see it: an agent counts as the pane its token names. One whose pane was only
 * read from the environment (actorFor marks it guessed): in enforce, an unknown agent, whatever pane it seems to run
 * in; in warn, the same pane as before with its actor labelled; in off, as before.
 */
export function verified(db: Database, ctx: Ctx): Ctx {
  if (!ctx.guessed || ctx.token != null) return ctx;
  const mode = modeOf(db);
  if (mode === "off") return ctx;
  if (mode === "warn") return ctx.actor.endsWith(NO_TOKEN) ? ctx : { ...ctx, actor: ctx.actor + NO_TOKEN };
  const via = ctx.actor.startsWith("mcp:") ? "mcp" : "cli";
  return { actor: `${via}:unknown`, role: "agent", session: null, reason: ctx.reason };
}

/**
 * A guessed caller whose pane has a token file (minted with --file): the pane that token names, but only for the pane it
 * was written for. The caller's pane must come from its cmux surface (OM_PANE alone is a claim anyone can make), and that
 * surface must be the one the file was bound to; otherwise the caller stays as it was, without the token.
 */
export function withPaneFile(db: Database, ctx: Ctx): Ctx {
  if (!ctx.guessed || !ctx.surface) return ctx;
  const pane = ctx.actor.replace(/^(?:cli|mcp):/, "");
  const tok = pane && pane !== "unknown" ? paneFileToken(pane) : null;
  const t = tok ? resolve(db, tok) : null;
  if (!t || t.pane !== pane) return ctx;
  const bound = db.query<{ file_surface: string | null }, [number]>("SELECT file_surface FROM agent_tokens WHERE id = ?").get(t.id)?.file_surface;
  if (!bound || bound !== ctx.surface) return ctx;
  return { actor: ctx.actor, role: t.role, session: ctx.session ?? null, token: t.id };
}

/** The ops whose caller is taken from its token (api.call applies verified() to them; cli.ts does for ops run). */
export const TOKEN_OPS = new Set(["approval.request", "approval.check", "approval.relay", "decide", "decide.supersede"]);

export function revoke(db: Database, ctx: Ctx, which: unknown, now = nowS()) {
  ensure(db);
  const s = String(which ?? "").trim();
  const byId = /^t?(\d+)$/i.exec(s);
  const live = db.query<{ id: number; pane: string }, [number | string]>(`SELECT id, pane FROM agent_tokens WHERE ${byId ? "id" : "pane"} = ? AND revoked_at IS NULL`).all(byId ? Number(byId[1]) : s);
  if (!live.length) throw new BoardError(`no live token for ${s}`, "not_found", `${PRODUCT.cli} token list`);
  const n = live.length;
  for (const t of live) {
    db.run("UPDATE agent_tokens SET revoked_at = ?, revoked_by = ? WHERE id = ?", [now, ctx.actor, t.id]);
    gl.record(db, ctx, { event: "revoke", source: "token", ref: t.id, command: `token revoke ${s}`, holder: t.pane }, now);
  }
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
