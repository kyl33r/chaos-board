// The owner's browser session (docs/your-moves.md, "Acting on a move"): what makes a click on the page count as the owner.
// The page's own token (gate.ts) says a request came from the board page; anything on this machine can read that page, so
// it can't tell the owner from an agent driving a browser or curl. An owner session can: it starts only from the owner's
// own terminal (`chaos owner login`, the terminal check owner approvals use), which prints a one-time link; opening it
// sets an HttpOnly, SameSite=Strict cookie, and every write that needs the owner also carries the session's CSRF token in
// a header. A request without both is not the owner's, whatever it claims.
//
//   chaos owner login        the owner, in a terminal of their own: a one-time link (10 minutes) that starts a session
//   chaos owner sessions     the sessions, live and ended
//   chaos owner logout [id]  end one session, or every one
//
// A tailnet device the owner allowed as owner (network.ts) needs no login link: its page gets a session of its own
// when it asks (via "tailnet:<node ID>"), and that session counts only on requests proven to come from that device
// while it is still allowed as owner.
import type { Database } from "bun:sqlite";
import { peerOf } from "./network-peer";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { BoardError, logEvent, type Ctx } from "./store";
import { ownerAtTerminalNow, terminal } from "./owner-approvals";
import { CONFIG } from "./config";
import { DEFAULTS } from "./defaults";

const COOKIE = "chaos_owner";
/** The `via` of a session an owner tailnet device started itself: "tailnet:<node ID>". */
const TAILNET = "tailnet:";
const CODE_S = 600;
export const SESSION_S = 30 * 86_400;
const nowS = () => Math.floor(Date.now() / 1000);
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const fresh = (n = 32) => randomBytes(n).toString("base64url");

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS owner_sessions (id INTEGER PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, csrf TEXT NOT NULL, created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL, revoked_at INTEGER, via TEXT NOT NULL DEFAULT '');
    CREATE TABLE IF NOT EXISTS owner_login_codes (code_hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, used_at INTEGER, session_id INTEGER);`);
}

/** A one-time login link, for the owner at a real terminal only. */
export function mintLogin(db: Database, ctx: Ctx, now = nowS(), port = CONFIG.port) {
  ensure(db);
  if (!ownerAtTerminalNow(ctx)) {
    const why = ctx.actor !== "cli:owner" ? "only the owner starts a page session" : terminal.check() ?? "only the owner, at a terminal of their own";
    throw new BoardError(`no session: ${why}`, "forbidden", "the owner types it in a terminal of their own: chaos owner login");
  }
  const code = fresh();
  db.run("INSERT INTO owner_login_codes (code_hash, created_at, expires_at) VALUES (?, ?, ?)", [hash(code), now, now + CODE_S]);
  logEvent(db, ctx, {}, "owner page session: login link made");
  return { url: `http://${DEFAULTS.bind}:${port}/api/owner/login?code=${code}`, expires_at: now + CODE_S };
}

/** Trade a login code (once, before it expires) for a session: its cookie value and CSRF token. */
export function redeem(db: Database, code: string, via = "", now = nowS()): { id: number; cookie: string; csrf: string } | null {
  ensure(db);
  const row = db.query<{ code_hash: string; expires_at: number; used_at: number | null }, [string]>("SELECT * FROM owner_login_codes WHERE code_hash = ?").get(hash(code));
  if (!row || row.used_at != null || row.expires_at <= now) return null;
  const value = fresh(), csrf = fresh(24);
  return db.transaction(() => {
    const n = db.run("UPDATE owner_login_codes SET used_at = ? WHERE code_hash = ? AND used_at IS NULL", [now, row.code_hash]).changes;
    if (!n) return null;
    const id = Number(db.run("INSERT INTO owner_sessions (token_hash, csrf, created_at, expires_at, via) VALUES (?, ?, ?, ?, ?)", [hash(value), csrf, now, now + SESSION_S, via.slice(0, 200)]).lastInsertRowid);
    db.run("UPDATE owner_login_codes SET session_id = ? WHERE code_hash = ?", [id, row.code_hash]);
    logEvent(db, { actor: "ui", role: "owner" }, {}, `owner page session S${id} started`);
    return { id, cookie: value, csrf };
  })();
}

const cookieOf = (req: Request) => {
  for (const part of (req.headers.get("cookie") ?? "").split(";")) { const [k, ...v] = part.trim().split("="); if (k === COOKIE) return v.join("="); }
  return null;
};

/** The live session a request's cookie names, or null. A tailnet device's session counts only from that device, while it is an owner device. */
export function sessionOf(db: Database, req: Request, now = nowS()): { id: number; csrf: string } | null {
  const t = cookieOf(req);
  if (!t) return null;
  ensure(db);
  const s = db.query<{ id: number; csrf: string; expires_at: number; revoked_at: number | null; via: string }, [string]>("SELECT id, csrf, expires_at, revoked_at, via FROM owner_sessions WHERE token_hash = ?").get(hash(t));
  if (!s || s.revoked_at != null || s.expires_at <= now) return null;
  if (s.via.startsWith(TAILNET)) { const p = peerOf(req); if (!p || p.role !== "owner" || `${TAILNET}${p.id}` !== s.via) return null; }
  return { id: s.id, csrf: s.csrf };
}

/** A session for an owner device on the tailnet, started by its own request (no login link). */
function deviceSession(db: Database, p: { id: string; name: string }, now = nowS()): { id: number; cookie: string; csrf: string } {
  ensure(db);
  const value = fresh(), csrf = fresh(24);
  const id = Number(db.run("INSERT INTO owner_sessions (token_hash, csrf, created_at, expires_at, via) VALUES (?, ?, ?, ?, ?)", [hash(value), csrf, now, now + SESSION_S, `${TAILNET}${p.id}`]).lastInsertRowid);
  logEvent(db, { actor: "ui", role: "owner" }, {}, `owner page session S${id} started on the tailnet device ${p.name}`);
  return { id, cookie: value, csrf };
}

/** Is this write the owner's, from the page? Same-origin, a live session cookie, and that session's CSRF token in the header. */
export function ownerPage(db: Database, req: Request): { ok: true; session: number } | { ok: false; why: string } {
  if (req.headers.get("sec-fetch-site") !== "same-origin") return { ok: false, why: "not from the board page" };
  const s = sessionOf(db, req);
  if (!s) return { ok: false, why: "no owner session (the owner runs chaos owner login in a terminal of their own)" };
  const h = req.headers.get("x-chaos-csrf") ?? "";
  const a = Buffer.from(h), b = Buffer.from(s.csrf);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, why: "the session's CSRF token is missing or wrong" };
  return { ok: true, session: s.id };
}

/** Was this session real (started from a login link) and not ended before `at`? An approval's proof. */
export function sessionWasLive(db: Database, id: number, at: number): boolean {
  ensure(db);
  const s = db.query<{ created_at: number; expires_at: number; revoked_at: number | null }, [number]>("SELECT created_at, expires_at, revoked_at FROM owner_sessions WHERE id = ?").get(id);
  return !!s && s.created_at <= at && s.expires_at > at && (s.revoked_at == null || s.revoked_at > at);
}

export function list(db: Database, now = nowS()) {
  ensure(db);
  return db.query<{ id: number; created_at: number; expires_at: number; revoked_at: number | null; via: string }, []>("SELECT id, created_at, expires_at, revoked_at, via FROM owner_sessions ORDER BY id DESC LIMIT 50").all()
    .map((s) => ({ ...s, live: s.revoked_at == null && s.expires_at > now }));
}

/** End one session, or every live one. Anyone may: it only takes the owner's page rights away. */
export function logout(db: Database, ctx: Ctx, id?: number, now = nowS()) {
  ensure(db);
  const n = id != null
    ? db.run("UPDATE owner_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL", [now, id]).changes
    : db.run("UPDATE owner_sessions SET revoked_at = ? WHERE revoked_at IS NULL", [now]).changes;
  if (n) logEvent(db, ctx, {}, `owner page session${id != null ? ` S${id}` : "s"} ended`);
  return { ended: n };
}

/**
 * GET /api/owner/login?code=…[&next=/path]: start the session (sets the cookie) and go to Focus (or that page). GET /api/owner/session: whether this
 * browser holds a live owner session, with its CSRF token (same-origin only). POST /api/owner/logout: end it.
 */
export async function handle(db: Database, url: URL, req: Request): Promise<Response | null> {
  if (url.pathname === "/api/owner/login" && req.method === "GET") {
    const s = redeem(db, url.searchParams.get("code") ?? "", req.headers.get("user-agent") ?? "");
    if (!s) return new Response("This login link is used, expired or wrong. In your terminal: chaos owner login", { status: 403, headers: { "content-type": "text/plain; charset=utf-8" } });
    const next = url.searchParams.get("next") ?? "";
    const to = /^\/(?!\/)[\w\-./#?=&%]*$/.test(next) ? next : "/work/goals"; // a page on this board only
    return new Response(null, { status: 302, headers: { location: to, "set-cookie": `${COOKIE}=${s.cookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_S}`, "cache-control": "no-store" } });
  }
  if (url.pathname === "/api/owner/session") {
    if (req.headers.get("sec-fetch-site") !== "same-origin") return Response.json({ owner: false });
    const s = sessionOf(db, req), p = peerOf(req);
    if (!s && p?.role === "owner") {
      const d = deviceSession(db, p);
      return Response.json({ owner: true, session: d.id, csrf: d.csrf, device: p.name }, { headers: { "cache-control": "no-store", "set-cookie": `${COOKIE}=${d.cookie}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_S}` } });
    }
    return Response.json(s ? { owner: true, session: s.id, csrf: s.csrf } : { owner: false, login: "chaos owner login" }, { headers: { "cache-control": "no-store" } });
  }
  if (url.pathname === "/api/owner/logout" && req.method === "POST") {
    const s = sessionOf(db, req);
    if (s) logout(db, { actor: "ui", role: "owner" }, s.id);
    return new Response(null, { status: 204, headers: { "set-cookie": `${COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0` } });
  }
  return null;
}
export const COMMANDS = [];
