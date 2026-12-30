// The browser gate: is this HTTP request from the board's own page in a person's browser?
// The page carries a token (a meta tag the server writes into index.html, refreshed through
// GET /api/ui-nonce) and the browser adds Sec-Fetch-Site itself. A request naming any actor other
// than "ui" is refused outright. Any process on this machine can read the page, so this proves the
// page, not the owner: http-gate.ts asks for the owner's session as well for the owner's own calls.
//
// The token lives in the database (the cache table), so a server restart doesn't invalidate open pages.
// It rotates daily; the previous token stays valid for a day, so an open page never trips on rotation.
import { randomBytes } from "node:crypto";
import { currentDb } from "./config";

const DAY = 86_400;
const fresh = () => randomBytes(18).toString("base64url");
let fallback = fresh(); // no database open (unit tests of other modules): a per-process token

function tokens(): { current: string; previous: string | null } {
  const db = currentDb();
  if (!db) return { current: fallback, previous: null };
  db.exec("CREATE TABLE IF NOT EXISTS cache (key TEXT PRIMARY KEY, at INTEGER NOT NULL, value TEXT NOT NULL)");
  const now = Math.floor(Date.now() / 1000);
  const row = db.query<{ at: number; value: string }, []>("SELECT at, value FROM cache WHERE key = 'ui-token'").get();
  const v = row ? (JSON.parse(row.value) as { current: string; previous: string | null }) : null;
  if (v && now - row!.at < DAY) return v;
  const next = { current: fresh(), previous: v?.current ?? null };
  db.run("INSERT INTO cache (key, at, value) VALUES ('ui-token', ?, ?) ON CONFLICT(key) DO UPDATE SET at = excluded.at, value = excluded.value", [now, JSON.stringify(next)]);
  return next;
}

/** The token the board page carries now. */
export const uiToken = () => tokens().current;

/** For tests: start a new token (the old one stays valid as the previous one). */
export function rotateUiToken() {
  const db = currentDb();
  if (!db) { fallback = fresh(); return; }
  db.run("UPDATE cache SET at = 0 WHERE key = 'ui-token'");
  tokens();
}

/** True only for a same-origin request from the board page carrying the current or previous token. */
export function fromBrowserUi(req: Request): boolean {
  const actor = req.headers.get("x-chaos-actor");
  if (actor !== null && actor !== "ui") return false;
  if (req.headers.get("sec-fetch-site") !== "same-origin") return false;
  const t = req.headers.get("x-chaos-ui");
  if (!t) return false;
  const { current, previous } = tokens();
  return t === current || (!!previous && t === previous);
}
