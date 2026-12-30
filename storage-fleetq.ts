// fleetq's workspaces as a storage provider (docs/processes.md, "fleetq workspaces"). fleetq (the job queue)
// keeps lanes, repo caches, job folders, adopted lanes and archives on each host, and knows each one's owner,
// size, age, and whether it is pinned or in use. The board reads them with `fleetq workspaces --json` on the
// machine that runs the board (fleetq answers for every host it manages), and cleans with `fleetq clean`,
// which archives a lane (restorable) and deletes a cache or a job folder. fleetq's own rules hold: it refuses
// anything pinned or in use, and a cache whose refs or stash hold unpushed work. The board shows each refusal.
import type { Database } from "bun:sqlite";
import type { Exec } from "./compute";
import { getSetting } from "./settings";
import { cacheGet, cachePut } from "./store";

export type Kind = "lane" | "cache" | "job" | "adopted" | "archive";
export interface Workspace {
  host: string; name: string; kind: Kind; owner: string; path: string; size_bytes: number | null;
  last_used_ms: number; pinned: boolean; in_use: boolean; in_use_by?: string; state: "live" | "archived"; archive_bytes?: number; repo?: string; measured_at_ms?: number;
}
export interface Read { installed: boolean; ok: boolean; error: string | null; at: number; hosts: { host: string; ok: boolean; error?: string }[]; workspaces: Workspace[] }

/** fleetq answers in JSON even when it exits non-zero (a clean with refusals), so stdout is kept either way. */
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

const which = () => (typeof Bun !== "undefined" ? Bun.which("fleetq") : null);
export const installed = () => !!which();

/** One read of every host's workspaces (retried twice when fleetq's socket is busy). */
export async function read(call: Exec = run, now = Date.now(), installed = !!which()): Promise<Read> {
  if (!installed) return { installed: false, ok: false, error: "fleetq isn't installed on this machine", at: now, hosts: [], workspaces: [] };
  let last = "no answer";
  for (let i = 0; i < 3; i++) {
    const out = await call(["fleetq", "workspaces", "--json"], 120_000);
    if (out) {
      try {
        const j = JSON.parse(out);
        if (j.ok === false) last = j.error?.message ?? "fleetq refused";
        else return { installed: true, ok: true, error: null, at: now, hosts: j.hosts ?? [], workspaces: j.workspaces ?? [] };
      } catch { last = "fleetq's answer wasn't JSON"; }
    }
    if (i < 2) await Bun.sleep(2000);
  }
  return { installed: true, ok: false, error: last, at: now, hosts: [], workspaces: [] };
}

/** The last read (the poller refreshes it at most every storage.probe_s), for the page and the commands. */
export const lastRead = (): Read | null => cacheGet<Read>("storage:fleetq", 7 * 86_400);
let readingAt = 0;
export function refreshIfDue(db: Database, call: Exec = run, now = Date.now()) {
  const every = Number(getSetting(db, "storage.probe_s") ?? 300) * 1000;
  if (!every || now - readingAt < every) return;
  readingAt = now;
  read(call, now).then((r) => cachePut("storage:fleetq", r)).catch(() => {});
}

const DAY = 86_400_000;
const sum = (ws: Workspace[]) => ws.reduce((s, w) => s + (w.size_bytes ?? 0), 0);

export interface Summary {
  managed: boolean; note: string | null; count: number; bytes: number; older: { count: number; bytes: number; days: number };
  by_kind: Record<string, { count: number; bytes: number }>; pinned: number; in_use: number; archived: number; measured_at: number | null; cmd: string | null;
}
/** One host's workspaces in a line's worth of numbers, and the command that cleans the old ones. */
export function summary(r: Read | null, host: string, days: number, now = Date.now(), cacheDays = days): Summary {
  const empty = (note: string): Summary => ({ managed: false, note, count: 0, bytes: 0, older: { count: 0, bytes: 0, days }, by_kind: {}, pinned: 0, in_use: 0, archived: 0, measured_at: null, cmd: null });
  if (!r) return empty("fleetq workspaces not read yet");
  if (!r.installed || !r.ok) return empty(r.error ?? "fleetq didn't answer");
  const h = r.hosts.find((x) => x.host.toLowerCase() === host.toLowerCase());
  if (!h) return empty(`fleetq doesn't manage ${host}`);
  if (!h.ok) return empty(`fleetq couldn't read ${host}: ${h.error ?? "no answer"}`);
  const ws = r.workspaces.filter((w) => w.host.toLowerCase() === host.toLowerCase());
  const by_kind: Summary["by_kind"] = {};
  for (const w of ws) { const k = (by_kind[w.kind] ??= { count: 0, bytes: 0 }); k.count++; k.bytes += w.size_bytes ?? 0; }
  const old = ws.filter((w) => now - w.last_used_ms >= (w.kind === "cache" ? cacheDays : days) * DAY && w.state === "live" && !w.pinned && !w.in_use);
  return {
    managed: true, note: null, count: ws.length, bytes: sum(ws), older: { count: old.length, bytes: sum(old), days }, by_kind,
    pinned: ws.filter((w) => w.pinned).length, in_use: ws.filter((w) => w.in_use).length, archived: ws.filter((w) => w.state === "archived").length,
    measured_at: Math.min(...ws.map((w) => w.measured_at_ms ?? now)), cmd: `fleetq clean --host ${host} --older-than ${days}d`,
  };
}

export interface FqCandidate extends Workspace { age_d: number; pane: string | null; action: "clean" | "keep"; why: string; does: string; recreate: string }
const paneOf = (owner: string) => /^pane=(.+)$/.exec(owner)?.[1] ?? null;
/** What fleetq clean does to each kind, and how it comes back. */
const DOES: Record<Kind, [string, (w: Workspace) => string]> = {
  lane: ["archive (restorable)", (w) => `fleetq restore ${w.name}`],
  adopted: ["archive (restorable)", (w) => `fleetq restore ${w.name}`],
  cache: ["delete", () => "the next job that needs the repo clones it again"],
  job: ["delete", () => "nothing to restore: a finished job's folder"],
  archive: ["keep (an archive; --purge deletes it)", () => "-"],
};

/**
 * Each workspace on a host with its action: clean only what is live, unpinned, unused, and idle for minAgeD
 * days; a repo cache (deleted, and cloned again by the next job that needs it) after cacheIdleD days.
 */
export function candidates(r: Read, host: string, minAgeD: number, now = Date.now(), cacheIdleD = minAgeD): FqCandidate[] {
  return r.workspaces.filter((w) => w.host.toLowerCase() === host.toLowerCase()).map((w) => {
    const age_d = Math.floor((now - w.last_used_ms) / DAY);
    const min = w.kind === "cache" ? cacheIdleD : minAgeD;
    const why = w.pinned ? "pinned" : w.in_use ? (w.in_use_by ?? "in use") : w.state === "archived" ? "already archived" : w.kind === "archive" ? "an archive" : age_d < min ? `used ${age_d} d ago (under ${w.kind === "cache" && cacheIdleD !== minAgeD ? "storage.fleetq_cache_idle_d" : "--min-age"} ${min} d)` : "";
    const [does, back] = DOES[w.kind] ?? ["clean", () => "-"];
    return { ...w, age_d, pane: paneOf(w.owner), action: why ? "keep" : "clean", why: why || `idle ${age_d} d, not pinned, not in use`, does: why ? "-" : does, recreate: back(w) };
  }).sort((a, b) => (b.size_bytes ?? 0) - (a.size_bytes ?? 0));
}

export interface CleanResult { cleaned: { name: string; freed_bytes: number }[]; refused: { name: string; reason: string }[]; not_found: string[]; freed_bytes: number; errors: string[] }
/** `fleetq clean --json --host H <names>` in chunks of 50; fleetq's refusals and misses come back as they are. */
export async function clean(host: string, names: string[], call: Exec = run): Promise<CleanResult> {
  const out: CleanResult = { cleaned: [], refused: [], not_found: [], freed_bytes: 0, errors: [] };
  for (let i = 0; i < names.length; i += 50) {
    const chunk = names.slice(i, i + 50);
    const res = await call(["fleetq", "clean", "--json", "--host", host, ...chunk], 600_000);
    let j: any = null;
    try { j = res ? JSON.parse(res) : null; } catch {}
    if (!j || j.ok === false) { out.errors.push(j?.error?.message ?? "fleetq clean didn't answer"); for (const n of chunk) out.refused.push({ name: n, reason: j?.error?.message ?? "fleetq clean didn't answer" }); continue; }
    out.cleaned.push(...(j.cleaned ?? []).map((c: any) => ({ name: c.name, freed_bytes: c.freed_bytes ?? 0 })));
    out.refused.push(...(j.refused ?? []).map((c: any) => ({ name: c.name, reason: String(c.reason ?? "refused") })));
    out.not_found.push(...(j.not_found ?? []));
    out.freed_bytes += j.freed_bytes ?? 0;
  }
  return out;
}
