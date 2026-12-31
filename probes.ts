// Probe times per machine (docs/processes.md, "Probe times"): for each kind of read the board makes of a
// machine, when it last ran, whether it worked (else why not), how often it runs and why, and when it runs
// next. Kept in the database (table `probes`), so the page, `chaos procs|compute --json`, `chaos brief`
// and PROCESSES.md all show the same times, whichever process made the read.
//
// The kinds and their cadence:
//   process   the process poller: procs.poll_s while a Compute page is open or a run is running, else
//             procs.idle_poll_s; an unreachable machine backs off (next retry stored with the row).
//   health    the Compute page's host probe (load, top processes): on demand, cached PROBE_TTL_MS.
//   fleetq    `fleetq --json` (queues, jobs): on each Compute page poll, and with every process pass.
//   schedule  the Schedules read (crontab, launchd): on demand, cached compute.probe_ttl_s.
//   connection the connection probe (conn-health.ts): every health.conn_probe_s, whether or not a page is open.
// An on-demand read has a next time only while a page that asks for it is open.
import type { Database } from "bun:sqlite";
import { hostname } from "node:os";
import { currentDb } from "./config";

export const KINDS = ["process", "health", "fleetq", "schedule", "connection"] as const;
export type Kind = (typeof KINDS)[number];

export interface Probe {
  kind: Kind; host: string;
  at: number; // ms: the last attempt
  ok: boolean; error: string | null;
  cadence_s: number | null; // how often it runs now (null: only when asked)
  why: string; // why that cadence: "page open", "run active", "idle", "backing off", "on demand"
  next_at: number | null; // ms: the next attempt (a retry while backing off); null: on demand, nobody asking
}

export const here = () => hostname().split(".")[0];

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS probes (kind TEXT NOT NULL, host TEXT NOT NULL, at INTEGER NOT NULL, ok INTEGER NOT NULL,
    error TEXT, cadence_s INTEGER, why TEXT NOT NULL DEFAULT '', next_at INTEGER, PRIMARY KEY (kind, host))`);
}

/** Record one attempt (it replaces the last one of that kind on that machine). */
export function record(p: Probe, db: Database | null = currentDb()) {
  if (!db) return;
  try {
    ensure(db);
    db.run("INSERT INTO probes (kind, host, at, ok, error, cadence_s, why, next_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (kind, host) DO UPDATE SET at = excluded.at, ok = excluded.ok, error = excluded.error, cadence_s = excluded.cadence_s, why = excluded.why, next_at = excluded.next_at",
      [p.kind, p.host, p.at, p.ok ? 1 : 0, p.error, p.cadence_s, p.why, p.next_at]);
  } catch {} // a read-only or closed database: the times are a convenience, never a failure
}

/** Move the next time of every process read when the cadence changes (a page opened, the last run ended). */
export function reschedule(db: Database, kind: Kind, f: (p: Probe) => Pick<Probe, "cadence_s" | "why" | "next_at">) {
  for (const p of all(db).filter((x) => x.kind === kind)) record({ ...p, ...f(p) }, db);
}

/** When a page that asks for on-demand reads was last open (ms); the server notes it, the CLI reads it. */
export function notePage(at: number, db: Database | null = currentDb()) {
  if (!db) return;
  try { ensure(db); db.run("INSERT INTO probes (kind, host, at, ok, why) VALUES ('page', '*', ?, 1, 'a Compute page asked') ON CONFLICT (kind, host) DO UPDATE SET at = excluded.at", [at]); } catch {}
}
const PAGE_MS = 60_000;

export function all(db: Database): Probe[] {
  ensure(db);
  return db.query<any, []>("SELECT * FROM probes WHERE kind != 'page' ORDER BY host, kind").all().map((r) => ({ ...r, ok: !!r.ok }));
}

/**
 * Every machine's probes as shown: an on-demand read gets a next time only while a page that asks is open
 * (then its cache age, or the page's poll); fleetq also runs with each process pass.
 */
export function view(db: Database, now = Date.now()): Probe[] {
  const rows = all(db);
  const page = db.query<{ at: number }, []>("SELECT at FROM probes WHERE kind = 'page' AND host = '*'").get()?.at ?? 0;
  const open = now - page < PAGE_MS;
  const nextProcess = Math.min(...rows.filter((r) => r.kind === "process" && r.next_at != null).map((r) => r.next_at!));
  return rows.map((r) => {
    if (r.kind === "process" || r.kind === "connection") return r; // a loop of its own: its next time is its own
    const viaPage = open && r.cadence_s && (r.kind === "health" || r.kind === "fleetq") ? r.at + r.cadence_s * 1000 : null; // what the Compute page asks for
    const viaPoller = r.kind === "fleetq" && Number.isFinite(nextProcess) ? nextProcess : null;
    const next = [viaPage, viaPoller].filter((x): x is number => x != null);
    return { ...r, next_at: next.length ? Math.max(now, Math.min(...next)) : null, why: open ? `${r.why}; page open` : viaPoller ? `${r.why}; with the process read` : `${r.why}; nobody asking` };
  });
}

/** One machine's probes, every kind. fleetq is read once on the coordinator for every machine: a machine without its own fleetq read shows the coordinator's. */
export function forHost(ps: Probe[], host: string): Probe[] {
  const own = ps.filter((p) => p.host.toLowerCase() === host.toLowerCase());
  const fq = own.some((p) => p.kind === "fleetq") ? [] : ps.filter((p) => p.kind === "fleetq").slice(0, 1).map((p) => ({ ...p, why: `${p.why} (fleetq on ${p.host})` }));
  return [...own, ...fq].sort((a, b) => KINDS.indexOf(a.kind) - KINDS.indexOf(b.kind));
}

/** Changes whenever any probe row does (part of /api/procs's ETag). */
export function stamp(db: Database): string {
  try { ensure(db); const r = db.query<{ n: number; m: number | null }, []>("SELECT count(*) AS n, max(at + COALESCE(next_at, 0)) AS m FROM probes WHERE kind != 'page'").get()!; return `${r.n}.${r.m ?? 0}`; } catch { return "0"; }
}

/** The flat fields `chaos procs|compute --json` carry for a machine, from one kind of read. */
export function fields(p: Probe | undefined) {
  return { last_probe_at: p?.at ?? null, last_probe_ok: p ? p.ok : null, last_probe_error: p?.error ?? null, next_probe_at: p?.next_at ?? null, cadence_s: p?.cadence_s ?? null, cadence_why: p?.why ?? null };
}

const hms = (ms: number) => new Date(ms).toTimeString().slice(0, 8);
const dur = (s: number) => (s < 90 ? `${Math.max(0, Math.round(s))} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);

/** "process 12:41:07, 14 s ago, ok; next in 16 s (every 30 s: page open)", as of now (the CLI and markdown; the page counts down itself). */
export function line(p: Probe, now = Date.now()): string {
  const last = `${hms(p.at)}, ${dur((now - p.at) / 1000)} ago, ${p.ok ? "ok" : `error: ${p.error ?? "no answer"}`}`;
  const next = p.next_at == null ? "next when asked" : `${p.ok ? "next" : "retry"} in ${dur((p.next_at - now) / 1000)}`;
  const every = p.cadence_s ? ` (every ${p.cadence_s} s: ${p.why})` : ` (${p.why})`; // cadences in seconds, as the settings set them
  return `${p.kind} ${last}; ${next}${every}`;
}
