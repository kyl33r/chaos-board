// The fleetq plugin's adapter (docs/plugins.md): the one module that runs fleetq for the board's job reads,
// speaking the executor/v1 read subset (contracts/executor-v1.schema.json). Every read checks the owner's grant
// first: without jobs.read there is no executor data (not an error), and queues need queues.read too. The
// Resources, storage and compute reads still call fleetq themselves; they move here in phase 5.
import type { Database } from "bun:sqlite";
import type { Exec } from "./compute";
import { can } from "./rules";
import { cacheGet, cachePut } from "./store";

export interface Gate { jobs: boolean; queues: boolean }
/** What the owner granted fleetq now (cached 15 s in plugins.ts). */
export function gate(db: Database, now = Date.now()): Gate {
  const h = can<Set<string>>(db, { pane: null, agent_token: "" }, { action: "*", resource: "plugins/fleetq", detail: { nowMs: now } }).hold;
  return { jobs: h.has("jobs.read"), queues: h.has("jobs.read") && h.has("queues.read") };
}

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
export interface Read { raw: Raw | null; ok: boolean; error: string | null; age_s: number | null; granted: boolean }

let reading: Promise<Read> | null = null, last: Raw | null = null, lastAt = 0, savedAt = 0;
// The copy kept for a restart while fleetq is down: fleetq's full answer is ~3 MB, so it is written at most every
// 5 minutes, not on every 15 s read (that rewrote the cache row, and the WAL, all day while a page was open).
const SAVE_MS = 300_000;
const FRESH_MS = 15_000;
/** One read of fleetq (shared by callers within 15 s); on failure, the last good one and why. */
export function read(call: Exec = run, now = Date.now(), g: Gate = { jobs: true, queues: true }): Promise<Read> {
  if (!g.jobs) return Promise.resolve({ raw: null, ok: false, error: null, age_s: null, granted: false });
  const keepQueues = (x: Read): Read => (g.queues || !x.raw ? x : { ...x, raw: { ...x.raw, queues: null } });
  if (last && now - lastAt < FRESH_MS) return Promise.resolve(keepQueues({ raw: last, ok: true, error: null, age_s: Math.round((now - last.at) / 1000), granted: true }));
  return (reading ??= (async (): Promise<Read> => {
    const [j, q] = await Promise.all([call(["fleetq", "jobs", "--all", "--json"], 30_000), call(["fleetq", "queues", "--json"], 30_000)]);
    let jobs: any = null, queues: any = null;
    try { jobs = j ? JSON.parse(j) : null; } catch {}
    try { queues = q ? JSON.parse(q) : null; } catch {}
    const good = jobs && jobs.ok !== false && Array.isArray(jobs.jobs);
    if (good) { last = { at: now, jobs: jobs.jobs.map((x: any) => x.job ?? x), queues: queues && queues.ok !== false ? queues : null }; lastAt = now; if (now - savedAt >= SAVE_MS) { cachePut("jobs:last", last); savedAt = now; } return { raw: last, ok: true, error: null, age_s: 0, granted: true }; }
    const prev = last ?? cacheGet<Raw>("jobs:last", 7 * 86_400);
    const why = jobs?.error?.message ?? (j == null ? "fleetq didn't answer (not installed, down, or the daemon timed out)" : "fleetq's answer wasn't JSON");
    return { raw: prev, ok: false, error: why, age_s: prev ? Math.round((now - prev.at) / 1000) : null, granted: true };
  })().finally(() => { reading = null; })).then(keepQueues);
}


export interface Running { host: string; started_s: number; pane: string | null; label: string | null; id: string }
/** fleetq's running jobs for the runs adapter and process tags; ok false (so no run is ended) when ungranted or failing. */
export function runningJobs(db: Database, onRead?: (ok: boolean) => void): { jobs: Running[]; ok: boolean } {
  if (!gate(db).jobs) return { jobs: [], ok: false };
  try {
    const r = Bun.spawnSync(["fleetq", "--json", "jobs"], { stdout: "pipe", stderr: "ignore" });
    const q = JSON.parse(r.stdout.toString() || "{}");
    const ok = r.exitCode === 0 && Array.isArray(q.jobs);
    onRead?.(ok);
    const jobs = (q.jobs ?? []).map((x: any) => x.job ?? x).filter((j: any) => j.state === "running" && j.started_at_ms).map((j: any) => {
      const labels: string[] = j.labels ?? [];
      return { host: j.host, started_s: Math.floor(j.started_at_ms / 1000), id: String(j.id).slice(0, 8), pane: labels.find((l) => l.startsWith("pane="))?.slice(5) ?? null, label: labels.join(",") || null };
    });
    return { jobs, ok };
  } catch { onRead?.(false); return { jobs: [], ok: false }; }
}
