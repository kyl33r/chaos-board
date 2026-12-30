// The HTTP door (docs/permissions.md, "Who an HTTP request is"): every request to the board's server passes here first,
// and each handler takes its caller from here, never from a constant.
//
// 1. The address. A request whose Host is not the board's own address (its bind address, a loopback name, or
//    approvals.origin, or its tailnet name under chaos network serve) is refused, so a page on another site that renames itself to this machine (DNS rebinding)
//    never reads the page or its token. A write whose Origin is not this board, or whose Sec-Fetch-Site is
//    cross-site or same-site, is refused too, so a page on another site can't post to it.
// 2. The caller. A request from the board page in a browser (gate.ts: Sec-Fetch-Site same-origin plus the page's token)
//    is the owner's page; with the owner's session too (owner-session.ts: the cookie a terminal login started, and its
//    CSRF token) it is the owner, proven. Anything else (curl, a script, an agent) is an unknown HTTP agent, held to the
//    rules like any agent.
// 3. The owner's calls. The page token is in the page, so any process on this machine can send it. An owner-only call
//    (an A-gate or a secret-class write: an apply, a force, a security setting, a grant, a review, a merge train, a
//    spawn, a delete) needs the owner's session as well, like a move's approval. Without it: 403, and a ledger row.
//
// The CLI never comes through here: it opens the database itself, and is the owner only at a real terminal
// (api.ts actorFor; the terminal check in owner-approvals.ts for what needs it).
import type { Database } from "bun:sqlite";
import { hostname, networkInterfaces } from "node:os";
import { CONFIG } from "./config";
import { DEFAULTS } from "./defaults";
import { fromBrowserUi } from "./gate";
import { ownerPage } from "./owner-session";
import { canonical } from "./perms";
import { classify } from "./perm-classes";
import { SCHEMA, getSetting } from "./settings";
import { logEvent, type Ctx } from "./store";
import * as ledger from "./decisions";

/** A caller over HTTP with no proof: an agent no pane names. */
export const HTTP_AGENT: Ctx = { actor: "http:unknown", role: "agent", session: null };
/** The board page in a browser, without the owner's session. */
export const PAGE_CTX: Ctx = { actor: "ui", role: "owner", browser: true };

const WILDCARD = new Set(["", "0.0.0.0", "::", "[::]"]);
const nameOf = (host: string) => { try { return new URL(`http://${host}`).hostname.toLowerCase(); } catch { return null; } };
const originSetting = (db: Database) => { try { return String(getSetting(db, "approvals.origin") ?? "").replace(/\/$/, ""); } catch { return ""; } };

/** The host names this board answers to. */
export function boardHosts(db: Database, bind = CONFIG.bind): Set<string> {
  const out = new Set<string>(DEFAULTS.loopbackHosts.map((h) => nameOf(h) ?? h));
  const b = String(bind ?? "").trim();
  if (WILDCARD.has(b)) {
    // Bound to every address: the machine's own names and addresses, never a name it doesn't hold.
    const w = nameOf(b.includes(":") ? `[${b.replace(/^\[|\]$/g, "")}]` : b);
    if (w) out.add(w); // the server's own requests to itself (snapshot.ts) name the bind address
    const me = hostname().toLowerCase();
    out.add(me); out.add(me.replace(/\.local$/, "")); out.add(`${me.replace(/\.local$/, "")}.local`);
    for (const list of Object.values(networkInterfaces())) for (const i of list ?? []) { const n = nameOf(i.family === "IPv6" ? `[${i.address.replace(/%.*$/, "")}]` : i.address); if (n) out.add(n); }
  } else {
    const n = nameOf(b.includes(":") && !b.startsWith("[") ? `[${b}]` : b);
    if (n) out.add(n);
  }
  const o = originSetting(db);
  if (o) { try { out.add(new URL(o).hostname.toLowerCase()); } catch { /* a bad setting adds nothing */ } }
  // The board's own tailnet name, once its tailnet listener proved a device on it (network.ts): the address chaos network serve gives it.
  const t = (require("./network") as typeof import("./network")).tailnetHost();
  if (t) out.add(t);
  return out;
}

const isRead = (req: Request) => req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS";

/** Why this request is refused at the door, or null. */
export function doorRefusal(db: Database, req: Request, bind = CONFIG.bind): string | null {
  const host = req.headers.get("host") ?? new URL(req.url).host;
  const name = nameOf(host);
  if (!name || !boardHosts(db, bind).has(name)) return `Host ${host.slice(0, 80) || "(none)"} is not this board's address`;
  const origin = req.headers.get("origin");
  if (origin != null) {
    const ok = origin === `http://${host}` || origin === `https://${host}` || (!!originSetting(db) && origin === originSetting(db));
    if (!ok && (!isRead(req) || origin !== "null")) return `Origin ${origin.slice(0, 80)} is not this board`;
  }
  const site = req.headers.get("sec-fetch-site");
  if (!isRead(req) && site != null && site !== "same-origin" && site !== "none") return `a ${site} write`;
  return null;
}

/** The ledger rows a refusal writes: one per reason per 10 minutes, so a page that keeps trying can't flood the ledger. */
const lastRows = new WeakMap<Database, Map<string, number>>(); // per database: a test's board or a preview's copy keeps its own
const ROW_EVERY_MS = 10 * 60_000;

/** 403, and a ledger row the owner reviews (throttled), naming what was refused and why. */
export function refuse(db: Database, req: Request, what: string, why: string, fix = ""): Response {
  const key = `${what}|${why}`, now = Date.now();
  let lastRow = lastRows.get(db);
  if (!lastRow) lastRows.set(db, (lastRow = new Map()));
  if ((lastRow.get(key) ?? 0) < now - ROW_EVERY_MS) {
    lastRow.set(key, now);
    if (lastRow.size > 500) lastRow.clear();
    try {
      ledger.decide(db, HTTP_AGENT, { kind: "audit", project: "all", title: `Refused over HTTP: ${what}`.slice(0, 200), recommended: "refuse", chosen: "refused", basis: "default", status: "applied",
        why: `${why}; from ${req.headers.get("user-agent")?.slice(0, 80) ?? "no user agent"}`.slice(0, 300) });
    } catch { /* the refusal stands without its row */ }
    try { logEvent(db, HTTP_AGENT, {}, `refused over HTTP: ${what} (${why})`.slice(0, 300)); } catch {}
  }
  return Response.json({ error: `refused: ${why}`, code: "forbidden", ...(fix ? { fix } : {}) }, { status: 403 });
}

/** Who a request is: the owner with a proven session, the owner's page, or an unknown HTTP agent. */
export function callerOf(db: Database, req: Request): { ctx: Ctx; page: boolean; owner: number | null } {
  if (!fromBrowserUi(req)) return { ctx: HTTP_AGENT, page: false, owner: null };
  const s = ownerPage(db, req);
  return s.ok ? { ctx: { ...PAGE_CTX, session: `owner-page:${s.session}` }, page: true, owner: s.session } : { ctx: PAGE_CTX, page: true, owner: null };
}

/**
 * Settings the page changes as the viewer's own view (the look, folds, filters, sort, refresh): no owner session needed.
 * Every other key (agents, approvals, moves, server, data, integrations, an unknown key) is a security setting.
 */
export function viewSetting(key: string): boolean {
  const s = SCHEMA[key];
  if (!s) return false;
  if (s.group === "appearance" || s.group === "page") return true;
  return s.group === "board" && /^(board\.(click|confirm|default_filter|default_sort|group_by|poll_ms|view)|filter\.(tags|tag_mode)|focus\.limit|approvals\.stale_d)$/.test(key);
}

/**
 * Why a registry op over HTTP is the owner's own call (it needs the owner's session), or null. An A-gate or secret-class
 * write (perm-classes.ts): one that takes --apply only when applied or forced, one that takes --dry_run unless dry; a
 * setting unless it is a view setting. The first-run guide's done mark is the page's own.
 */
export function ownerOnly(name: string, a: Record<string, unknown>): string | null {
  const { BY_NAME } = require("./api") as typeof import("./api");
  const c = BY_NAME.get(name);
  if (!c?.write || name.startsWith("onboarding.")) return null;
  if (name === "settings.set" || name === "settings.reset") {
    const key = typeof a.key === "string" ? a.key : "";
    return key && viewSetting(key) ? null : `${key || "every setting"} is a security setting`;
  }
  const k = classify(canonical(name, a));
  if (!k || k.kind === "go") return null;
  const props = c.props ?? {};
  if ("apply" in props && !a.apply && !a.force) return null;
  if ("dry_run" in props && a.dry_run) return null;
  return `${name} is the owner's (${k.label})`;
}

export const OWNER_FIX = "the owner runs chaos owner login in a terminal of their own, then acts on the page";
