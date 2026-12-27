// The clock of grants and expiries (ops grants, external rules, identity grants, resource leases).
// CHAOS_NOW (a date, a local date and time, or epoch seconds) moves it for tests and drills, and only
// when the database is in the system's temp folder: on a real board, an agent could otherwise set the
// clock back to revive an expired grant.
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname } from "node:path";
import { DB_PATH, env } from "./config";

/** Whether a database path is a scratch one (in the temp folder) that CHAOS_NOW may move the clock for. */
export function scratchDb(path = DB_PATH): boolean {
  if (path === ":memory:") return true;
  const real = (p: string) => { try { return realpathSync(p); } catch { return null; } };
  const dir = real(dirname(path)), roots = [tmpdir(), "/tmp", "/private/tmp"].map(real).filter((x): x is string => !!x);
  return !!dir && roots.some((r) => dir === r || dir.startsWith(`${r}/`));
}

/** CHAOS_NOW as epoch ms: 1767225600, 2027-01-09 (local midnight) or 2027-01-09T14:05 (local). */
export function parseNow(s: string): number | null {
  const t = s.trim();
  if (/^\d{9,11}$/.test(t)) return Number(t) * 1000;
  const m = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?$/.exec(t);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3], +(m[4] ?? 0), +(m[5] ?? 0), +(m[6] ?? 0));
  return Number.isNaN(d.getTime()) ? null : d.getTime();
}

export function nowMs(): number {
  const s = env("NOW");
  if (!s || !scratchDb()) return Date.now();
  return parseNow(s) ?? Date.now();
}
export const nowS = () => Math.floor(nowMs() / 1000);

/** YYYY-MM-DD in local time: the day an expiry date names ends at local midnight, not UTC's. */
export function localDay(ms = nowMs()): string {
  const d = new Date(ms), p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** YYYY-MM-DD HH:MM in local time: how every date the board prints reads (it stores UTC epoch seconds). */
export function localStamp(ms = nowMs()): string {
  const d = new Date(ms), p = (n: number) => String(n).padStart(2, "0");
  return `${localDay(ms)} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
