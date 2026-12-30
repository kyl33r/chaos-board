// How long a grant lasts (docs/grants.md, "How long a grant lasts"): one setting, grants.max_duration (default 90
// days; a duration such as 14d or 3mo, or none for no expiry), with per-domain overrides (grants.max_duration.ops,
// grants.max_duration.resources.storage, …; the most specific key wins). Every grant command clamps its --until to the
// maximum and says so; without --until a grant lasts the maximum, or has no expiry when the maximum is none.
// A grant with no expiry is stored with the far-off NO_EXPIRY end, so every store's "until > now" check still reads it.
import type { Database } from "bun:sqlite";
import { localDay, nowS } from "./clock";
import { BoardError } from "./store";

/** The end a grant with no expiry is stored with: 9999-12-31, which every store's check reads as live. */
export const NO_EXPIRY = 253_402_300_799;
export const noExpiry = (t: number | null | undefined) => t != null && t >= NO_EXPIRY - 86_400;
/** The default maximum when no setting says otherwise. */
export const DEFAULT_MAX = "90d";
/** The resource paths a per-domain override names (grants.max_duration.<path>). */
export const DURATION_PATHS = ["resources", "resources.storage", "identity", "perms", "perms.external", "ops", "approvals", "plugins"] as const;

const UNIT: Record<string, number> = { m: 60, min: 60, h: 3600, d: 86_400, w: 7 * 86_400, mo: 30 * 86_400, y: 365 * 86_400 };

/** A duration in seconds (14d, 3mo, 12h, 2w), null for none, undefined when it isn't one. */
export function parseDuration(s: unknown): number | null | undefined {
  const v = String(s ?? "").trim().toLowerCase();
  if (v === "none" || v === "no expiry" || v === "never") return null;
  const m = /^(\d+(?:\.\d+)?)\s*(min|mo|m|h|d|w|y)$/.exec(v);
  return m && Number(m[1]) > 0 ? Math.round(Number(m[1]) * UNIT[m[2]]) : undefined;
}

export const durationText = (s: number | null) => (s == null ? "no expiry" : s % (30 * 86_400) === 0 && s >= 60 * 86_400 ? `${s / (30 * 86_400)} months` : s % 86_400 === 0 ? `${s / 86_400} days` : s % 3600 === 0 ? `${s / 3600} hours` : `${Math.round(s / 60)} minutes`);

const read = (db: Database, key: string): unknown => {
  const { getSetting } = require("./settings") as typeof import("./settings");
  try { return getSetting(db, key); } catch { return undefined; }
};
const parsed = (key: string, v: unknown) => {
  const d = parseDuration(v);
  if (d === undefined) throw new BoardError(`the setting ${key} is "${v}": a duration (14d, 3mo) or none`, "invalid", `chaos settings set ${key} 90d`);
  return d;
};
/** grants.max_duration itself: the cap every override sits under (null: none). A stored value that isn't a duration (written around settings set) reads as the default. */
export function globalMax(db: Database): number | null {
  const v = read(db, "grants.max_duration");
  const d = v == null || v === "" ? undefined : parseDuration(v);
  return d === undefined ? parseDuration(DEFAULT_MAX)! : d;
}
const shorter = (a: number | null, b: number | null) => (a == null ? b : b == null ? a : Math.min(a, b));

/**
 * The maximum for a resource path (resources.storage): its most specific override (grants.max_duration.resources.storage,
 * then .resources), never longer than grants.max_duration itself; with no override, grants.max_duration.
 */
export function maxDuration(db: Database, path: string): { max: number | null; key: string } {
  const g = globalMax(db);
  const parts = path.split(".");
  for (let n = parts.length; n > 0; n--) {
    const key = `grants.max_duration.${parts.slice(0, n).join(".")}`;
    const v = read(db, key);
    const d = v == null || v === "" ? undefined : parseDuration(v);
    if (d === undefined) continue; // unset, or not a duration: the wider key's
    const max = shorter(d, g);
    return { max, key: max === d ? key : "grants.max_duration" };
  }
  return { max: g, key: "grants.max_duration" };
}

/** When a grant made at `at` ends now: its own end, or sooner when the maximum was lowered since (at + the maximum). */
export function effectiveUntil(db: Database, path: string, at: number | null | undefined, until: number): number {
  if (at == null) return until;
  const { max } = maxDuration(db, path);
  return max == null ? until : Math.min(until, at + max);
}

/**
 * A grants.max_duration setting about to be written: an override longer than grants.max_duration is refused (the fix
 * names the longest it can be); returns the lines saying what the change does to the overrides and the live grants.
 */
export function checkSetting(db: Database, key: string, v: unknown): string[] {
  const d = parsed(key, v);
  if (key !== "grants.max_duration") {
    const g = globalMax(db);
    if (g != null && (d == null || d > g)) throw new BoardError(`${key} ${v} is longer than grants.max_duration (${durationText(g)}): an override may only be shorter`, "invalid", `chaos settings set ${key} ${g % 86_400 === 0 ? `${g / 86_400}d` : `${Math.round(g / 3600)}h`}, or raise grants.max_duration first`);
    return [];
  }
  const was = globalMax(db);
  if (d == null || (was != null && d >= was)) return [];
  const lines: string[] = [];
  for (const p of DURATION_PATHS) {
    const ov = read(db, `grants.max_duration.${p}`);
    if (ov == null || ov === "") continue;
    const o = parseDuration(ov);
    if (o === undefined || o == null || o > d) lines.push(`grants.max_duration.${p} ${ov} now reads as ${durationText(d)}`);
  }
  const { grants } = require("./grant-model") as typeof import("./grant-model");
  const now = nowS();
  for (const g of grants(db)) {
    if (g.at == null || g.until == null || g.until <= g.at + d) continue;
    const end = Math.max(now, g.at + d);
    lines.push(`${g.id} ${g.title} now ends ${localDay(end * 1000)} (was ${untilText(g.until)})`);
  }
  return lines;
}

/** Notes a grant command prints after its result (a clamped end); the CLI drains them onto stderr. */
const pending: string[] = [];
export const drainNotes = () => pending.splice(0);
export const note = (s: string) => { pending.push(s); };
/** The maximum in whole days for a store that counts days (external rules), null for none. */
export const maxDays = (db: Database, path: string) => { const m = maxDuration(db, path).max; return m == null ? null : Math.max(1, Math.floor(m / 86_400)); };

/**
 * A grant's end: the typed one (null: none typed), clamped to the path's maximum with a note, or the maximum
 * itself (no expiry when it is none). A typed end in the past is still refused: that one is a mistake, not a limit.
 */
export function clampUntil(db: Database, path: string, typed: number | null, now = nowS(), what = "--until"): number {
  const { max, key } = maxDuration(db, path);
  if (typed == null) return max == null ? NO_EXPIRY : now + max;
  if (typed <= now) throw new BoardError(`${what} has passed`, "invalid", "a time in the future, or leave it out for the maximum");
  if (max != null && typed - now > max) {
    const end = now + max;
    pending.push(`${what} is past the ${durationText(max)} maximum (${key}): it ends ${localDay(end * 1000)} instead`);
    return end;
  }
  return typed;
}

/** A typed end as epoch seconds: a date (to the end of that day), a date and time, or a duration from now (14d, 12h); null when none was typed. */
export function typedUntil(s: unknown, now = nowS(), example = "--until 2027-01-13"): number | null {
  if (s == null || s === "") return null;
  const v = String(s).trim();
  const d = parseDuration(v);
  if (d === null) return NO_EXPIRY + 1; // "none": past any maximum; clamped to it, or no expiry
  if (d !== undefined) return now + d;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(v);
  if (!m) throw new BoardError(`--until is a date (2027-01-13), a date and time, a duration (14d, 3mo) or none; got "${v}"`, "invalid", example);
  return Math.floor((m[4] ? new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) : new Date(+m[1], +m[2] - 1, +m[3], 23, 59, 59)).getTime() / 1000);
}

/** typedUntil then clampUntil, with "none" meaning no expiry when the maximum allows it. */
export function untilFor(db: Database, path: string, s: unknown, now = nowS()): number {
  const t = typedUntil(s, now);
  if (t != null && t > NO_EXPIRY) { const { max } = maxDuration(db, path); return max == null ? NO_EXPIRY : clampUntil(db, path, t, now); }
  return clampUntil(db, path, t, now);
}

export const untilText = (t: number | null | undefined) => (t == null || noExpiry(t) ? "no expiry" : localDay(t * 1000));
