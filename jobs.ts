// Jobs (docs/runs.md, "The Jobs page"): every unit of work across machines in one table. fleetq's jobs
// (read with `fleetq jobs --all --json` and `fleetq queues --json`, nothing that changes fleetq) and the
// board's own run record (runs that didn't go through fleetq: a pane's tests, a long process). Each row has its
// state, queue, machine, owner pane, item, start, duration, CPU and peak memory, exit, disk delta, a reason in
// plain words when it didn't succeed, and the commands that show its log and result. When fleetq is down or
// slow, the last good read is shown with its age.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { list as runList, notViaFleetq, heavyNow, type Run } from "./runs";
import { cacheGet, cachePut } from "./store";
import type { Exec } from "./compute";

/** fleetq answers in JSON even when it exits non-zero, so stdout is kept either way. */
export const run: Exec = async (argv, timeoutMs) => {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    const p = Bun.spawn(argv, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    t = setTimeout(() => p.kill(), timeoutMs);
    const out = await new Response(p.stdout).text();
    await p.exited;
    return out.trim() ? out : null;
  } catch { return null; } finally { clearTimeout(t); }
};

export interface Raw { at: number; jobs: any[]; queues: any | null }
export interface Read { raw: Raw | null; ok: boolean; error: string | null; age_s: number | null }

let reading: Promise<Read> | null = null, last: Raw | null = null, lastAt = 0, savedAt = 0;
// The copy kept for a restart while fleetq is down: fleetq's full answer is ~3 MB, so it is written at most every
// 5 minutes, not on every 15 s read (that rewrote the cache row, and the WAL, all day while a page was open).
const SAVE_MS = 300_000;
const FRESH_MS = 15_000;
/** One read of fleetq (shared by callers within 15 s); on failure, the last good one and why. */
export function read(call: Exec = run, now = Date.now()): Promise<Read> {
  if (last && now - lastAt < FRESH_MS) return Promise.resolve({ raw: last, ok: true, error: null, age_s: Math.round((now - last.at) / 1000) });
  return (reading ??= (async () => {
    const [j, q] = await Promise.all([call(["fleetq", "jobs", "--all", "--json"], 30_000), call(["fleetq", "queues", "--json"], 30_000)]);
    let jobs: any = null, queues: any = null;
    try { jobs = j ? JSON.parse(j) : null; } catch {}
    try { queues = q ? JSON.parse(q) : null; } catch {}
    const good = jobs && jobs.ok !== false && Array.isArray(jobs.jobs);
    if (good) { last = { at: now, jobs: jobs.jobs.map((x: any) => x.job ?? x), queues: queues && queues.ok !== false ? queues : null }; lastAt = now; if (now - savedAt >= SAVE_MS) { cachePut("jobs:last", last); savedAt = now; } return { raw: last, ok: true, error: null, age_s: 0 }; }
    const prev = last ?? cacheGet<Raw>("jobs:last", 7 * 86_400);
    const why = jobs?.error?.message ?? (j == null ? "fleetq didn't answer (not installed, down, or the daemon timed out)" : "fleetq's answer wasn't JSON");
    return { raw: prev, ok: false, error: why, age_s: prev ? Math.round((now - prev.at) / 1000) : null };
  })().finally(() => { reading = null; }));
}

// ---- rows ----

export type State = "running" | "queued" | "succeeded" | "failed" | "cancelled" | "timed_out" | "stalled" | "interrupted" | "spawn_failed" | "monitoring_failed" | "done" | "stale";
/** The four states the filter pills use. */
export const GROUP = (s: string) => (s === "running" || s === "stale" ? "running" : s === "queued" ? "queued" : s === "succeeded" || s === "done" ? "done" : "failed");
export interface Row {
  id: string; source: "fleetq" | "board"; kind?: string; class: "job" | "probe"; state: string; group: string;
  queue: string | null; host: string | null; pane: string | null; items: number[]; label: string;
  submitted_at: number | null; started_at: number | null; finished_at: number | null; duration_s: number | null; wait_s: number | null;
  cpu_cores: number | null; peak_mem: number | null; exit: number | null; reason: string | null; disk_delta: number | null;
  logs: string | null; result: string | null;
}
const dur = (ms: number) => { const s = Math.round(ms / 1000); return s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`; };

/** Why a job didn't succeed, in plain words (the setup or sync stage too, where fleetq names it). */
export function reason(j: any): string | null {
  const o = j.outcome ?? {}, st = o.state ?? j.state, msg = o.message ? `: ${o.message}` : "";
  const stage = o.stage ?? o.reason_stage ?? null;
  const where = stage ? ` during ${stage}` : "";
  if (o.signal != null) return `killed by signal ${o.signal}${where}${msg}`;
  switch (st) {
    case "succeeded": case "running": case "queued": return null;
    case "failed": return `exited ${o.exit_code ?? "?"}${where}${msg}`;
    case "timed_out": return `hit its ${j.queue_limit_ms ? dur(j.queue_limit_ms) : "time"} limit${where}${msg}`;
    case "stalled": return `stalled: no progress, so fleetq stopped it${where}${msg}`;
    case "cancelled": return `cancelled${j.cancellation_requested ? " on request" : " (its session ended)"}${msg}`;
    case "interrupted": return `interrupted: the fleetq daemon stopped while it ran${msg}`;
    case "spawn_failed": return `couldn't start${where}${msg}`;
    case "monitoring_failed": return `fleetq couldn't watch it, so stopped it${msg}`;
    default: return `${String(st).replace(/_/g, " ")}${where}${msg}`;
  }
}

/** fleetq's jobs as rows, with the board's run record for each one's items and disk delta. */
export function fromFleetq(jobs: any[], runs: Run[], now = Date.now()): Row[] {
  const byExt = new Map(runs.filter((r) => r.source === "fleetq" && r.ext).map((r) => [r.ext!, r]));
  return jobs.map((j) => {
    const o = j.outcome ?? {}, r = byExt.get(j.id);
    const started = j.started_at_ms ?? null, finished = o.finished_at_ms ?? null;
    const durMs = started ? (finished ?? (j.state === "running" ? now : started)) - started : null;
    const cpuS = (o.command_user_cpu_seconds ?? 0) + (o.command_system_cpu_seconds ?? 0);
    const label = (j.labels ?? []).filter((l: string) => !/^pane=/.test(l)).join(" ") || j.kind || "job";
    return {
      id: j.id, source: "fleetq", kind: classOfJob(j), class: /probe/i.test(j.kind ?? "") || (j.labels ?? []).includes("probe") ? "probe" : "job",
      state: j.state, group: GROUP(j.state), queue: j.queue_limit_ms ? `≤ ${dur(j.queue_limit_ms)}` : null, host: j.host ?? null,
      pane: (j.labels ?? []).find((l: string) => l.startsWith("pane="))?.slice(5) ?? r?.pane ?? null, items: r?.items ?? [],
      label: j.check?.repo_name ? `${j.check.repo_name} ${j.check.check ?? ""}`.trim() : label,
      submitted_at: j.submitted_at_ms ?? null, started_at: started, finished_at: finished, duration_s: durMs == null ? null : Math.round(durMs / 1000),
      wait_s: j.state === "queued" && j.submitted_at_ms ? Math.round((now - j.submitted_at_ms) / 1000) : started && j.submitted_at_ms ? Math.round((started - j.submitted_at_ms) / 1000) : null,
      cpu_cores: durMs && cpuS ? Math.round((cpuS / (durMs / 1000)) * 10) / 10 : null,
      peak_mem: j.stats?.peak_sampled_footprint_bytes ?? o.stats?.peak_sampled_footprint_bytes ?? o.command_max_rss_bytes ?? null,
      exit: o.exit_code ?? null, reason: reason(j), disk_delta: r?.disk?.delta ?? null,
      logs: `fleetq logs ${j.id}`, result: finished ? `fleetq result ${j.id}` : null,
    };
  });
}

/** The board's runs that didn't go through fleetq (a pane's run, a long process). */
export function fromBoard(runs: Run[]): Row[] {
  return runs.filter((r) => r.source !== "fleetq").map((r) => ({
    id: `run-${r.id}`, source: "board", class: "job", state: r.state, group: GROUP(r.state), queue: null, host: r.machine, pane: r.pane, items: r.items, label: r.label,
    submitted_at: null, started_at: r.started_at * 1000, finished_at: r.ended_at ? r.ended_at * 1000 : null,
    duration_s: (r.ended_at ?? Math.floor(Date.now() / 1000)) - r.started_at, wait_s: null, cpu_cores: null, peak_mem: null,
    exit: r.exit_code, reason: r.state === "failed" ? `failed${r.exit_code != null ? ` (exit ${r.exit_code})` : ""}${r.note ? `: ${r.note}` : ""}` : r.state === "stale" ? `no heartbeat for over runs.stale_min` : null,
    disk_delta: r.disk?.delta ?? null, logs: null, result: null,
  }));
}

/** fleetq's queues: depth and running per queue, the oldest wait, whether it accepts work. */
export function queueStrip(queues: any | null, jobs: any[], now = Date.now()) {
  const qs = (queues?.ordinary ?? []) as any[];
  const strip = qs.map((q) => {
    const waiting = jobs.filter((j) => j.state === "queued" && j.queue_limit_ms === q.limit_ms);
    const oldest = waiting.reduce((m, j) => Math.min(m, j.submitted_at_ms ?? now), now);
    return { queue: `≤ ${dur(q.limit_ms)}`, queued: q.queued ?? waiting.length, running: q.running ?? 0, accepting: q.accepting !== false, oldest_wait_s: waiting.length ? Math.round((now - oldest) / 1000) : null };
  });
  const e = queues?.emergency;
  if (e && (e.queued || e.running)) strip.push({ queue: "emergency", queued: e.queued ?? 0, running: e.running ?? 0, accepting: true, oldest_wait_s: null });
  return { queues: strip, admission_open: queues?.maintenance?.admission_open ?? null, dispatch_open: queues?.maintenance?.dispatch_open ?? null };
}

const WINDOW_S = 86_400, CAP = 300;
/** The page: rows (running, queued, then the last 24 h of finished, newest first), the queue strip, and the heavy work outside fleetq. */
export async function jobsView(db: Database, call: Exec = run, now = Date.now()) {
  const r = await read(call, now);
  const runs = runList(db, { state: "all" });
  const fq = r.raw ? fromFleetq(r.raw.jobs, runs, now) : [];
  const rows = [...fq, ...fromBoard(runs)].filter((x) => x.group === "running" || x.group === "queued" || (x.finished_at ?? 0) > now - WINDOW_S * 1000);
  const rank = (x: Row) => (x.group === "running" ? 0 : x.group === "queued" ? 1 : 2);
  rows.sort((a, b) => rank(a) - rank(b) || (b.finished_at ?? b.started_at ?? b.submitted_at ?? 0) - (a.finished_at ?? a.started_at ?? a.submitted_at ?? 0));
  return {
    at: now, fleetq: { ok: r.ok, error: r.error, age_s: r.age_s }, rows: rows.slice(0, CAP), total: rows.length,
    strip: queueStrip(r.raw?.queues ?? null, r.raw?.jobs ?? [], now), not_via_fleetq: notViaFleetq(heavyNow()),
  };
}

// ---- the rollup on the Spend page (docs/runs.md, "The jobs rollup") ----

export interface Agg { name: string; jobs: number; failed: number; cpu_s: number; wall_s: number; wait_s: number; peak_mem: number | null }
const DAY_MS = 86_400_000;
/** A job's pane (its pane= label), its class (fleetq's kind: check:tests, check:run, …; a plain command otherwise). */
export const paneOfJob = (j: any): string => (j.labels ?? []).find((l: string) => l.startsWith("pane="))?.slice(5) ?? "no pane";
export const classOfJob = (j: any): string => j.kind ?? "command";

/**
 * fleetq's jobs that ended (or are running) in the window, summed per pane and per class: jobs, failed, CPU
 * seconds (user + system: the compute cost), wall time, queue wait and the largest peak memory. Plus each pane's
 * CPU per day over the last 7 days (fleetq keeps about 7 days), the top 5 panes and the rest as "other".
 */
export function rollup(jobs: any[], windowS: number, now = Date.now()) {
  const from = now - windowS * 1000;
  const byPane = new Map<string, Agg>(), byClass = new Map<string, Agg>(), total: Agg = { name: "total", jobs: 0, failed: 0, cpu_s: 0, wall_s: 0, wait_s: 0, peak_mem: null };
  const days = 7, daily = new Map<string, number[]>();
  const into = (m: Map<string, Agg>, k: string) => m.get(k) ?? m.set(k, { name: k, jobs: 0, failed: 0, cpu_s: 0, wall_s: 0, wait_s: 0, peak_mem: null }).get(k)!;
  for (const j of jobs) {
    const o = j.outcome ?? {}, start = j.started_at_ms;
    if (!start) continue;
    const end = o.finished_at_ms ?? (j.state === "running" ? now : null);
    if (end == null) continue;
    const cpu = (o.command_user_cpu_seconds ?? 0) + (o.command_system_cpu_seconds ?? 0), pane = paneOfJob(j);
    const day = Math.floor((now - end) / DAY_MS);
    if (day >= 0 && day < days) { const d = daily.get(pane) ?? daily.set(pane, Array(days).fill(0)).get(pane)!; d[days - 1 - day] += cpu; }
    if (end < from) continue;
    const mem = j.stats?.peak_sampled_footprint_bytes ?? o.stats?.peak_sampled_footprint_bytes ?? null;
    for (const a of [into(byPane, pane), into(byClass, classOfJob(j)), total]) {
      a.jobs++; if (GROUP(j.state) === "failed") a.failed++;
      a.cpu_s += cpu; a.wall_s += (end - start) / 1000; a.wait_s += j.submitted_at_ms ? Math.max(0, (start - j.submitted_at_ms) / 1000) : 0;
      if (mem != null) a.peak_mem = Math.max(a.peak_mem ?? 0, mem);
    }
  }
  const round = (a: Agg) => ({ ...a, cpu_s: Math.round(a.cpu_s), wall_s: Math.round(a.wall_s), wait_s: Math.round(a.wait_s) });
  const sorted = (m: Map<string, Agg>) => [...m.values()].sort((a, b) => b.cpu_s - a.cpu_s || a.name.localeCompare(b.name)).map(round);
  const ranked = [...daily].map(([pane, d]) => ({ pane, d, sum: d.reduce((x, y) => x + y, 0) })).sort((a, b) => b.sum - a.sum);
  const trend = ranked.slice(0, 5).map((x) => ({ pane: x.pane, cpu_s: x.d.map(Math.round) }));
  const rest = ranked.slice(5);
  if (rest.length) trend.push({ pane: `other (${rest.length})`, cpu_s: Array.from({ length: days }, (_, i) => Math.round(rest.reduce((k, x) => k + x.d[i], 0))) });
  return { window_s: windowS, by_pane: sorted(byPane), by_class: sorted(byClass), total: round(total), trend: { days, unit: "cpu_s per day, oldest first", panes: trend } };
}

/** The rollup from the same fleetq read as the Jobs page (shared within 15 s; the last good read when fleetq is down). */
export async function rollupView(windowS: number, call: Exec = run, now = Date.now()) {
  const r = await read(call, now);
  return { at: now, fleetq: { ok: r.ok, error: r.error, age_s: r.age_s }, ...rollup(r.raw?.jobs ?? [], windowS, now) };
}

export const COMMANDS: Command[] = [
  {
    name: "jobs.rollup", tool: "jobs_rollup",
    summary: "fleetq's jobs summed per pane and per class (check:tests, check:run, …) over a window: jobs, failed, CPU seconds (the compute cost), wall time, queue wait, peak memory; and each pane's CPU per day for the last 7 days. The same read as `jobs`. Read-only.",
    props: { since: { type: "string", enum: ["24h", "7d"], description: "the window (default 24h)" } },
    run: async (_db, a) => rollupView(a.since === "7d" ? 7 * 86_400 : 86_400),
  },
  {
    name: "jobs", tool: "jobs",
    summary: "Every unit of work across machines: fleetq's jobs (running, queued, and the last 24 h) and the board's runs that didn't go through fleetq, each with state, queue, machine, pane, item, times, CPU, peak memory, exit, disk delta and a reason in plain words; fleetq's queue strip; heavy work not via fleetq. Read-only; never changes fleetq.",
    props: { state: { type: "string", enum: ["running", "queued", "failed", "done"], description: "only this state" }, host: { type: "string", description: "only this machine" } },
    run: async (db, a) => {
      const v = await jobsView(db);
      const rows = v.rows.filter((x) => (!a.state || x.group === a.state) && (!a.host || (x.host ?? "").toLowerCase() === String(a.host).toLowerCase()));
      return { ...v, rows };
    },
  },
];

export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname === "/api/jobs/rollup") return Response.json(await rollupView(url.searchParams.get("since") === "7d" ? 7 * 86_400 : 86_400));
  if (url.pathname !== "/api/jobs") return null;
  return Response.json(await jobsView(db));
}
