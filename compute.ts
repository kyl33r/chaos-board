// compute page: server side. COMMANDS join the registry (CLI, MCP and /api/op); handle() serves /api/compute*.
// One snapshot per fleetq host plus the coordinator (the machine running the fleetq daemon):
// runners, load, memory, disk, running jobs and the queue, all from `fleetq --json queues|jobs`,
// plus the top non-fleetq processes (command name only) from local `ps` and, for hosts with an
// ssh target in config, an on-demand ssh probe cached for PROBE_TTL_MS. Nothing runs in the background here;
// the full process tree per machine, tagged to items, is procs.ts (polled by the server).
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readFileSync, statfsSync } from "node:fs";
import { basename } from "node:path";
import { cpus, freemem, homedir, hostname, loadavg, totalmem } from "node:os";
import type { Command } from "./api";
import { gpuByHost, machinesByHost, memoryByHost, TOP_K, type MachineProcs } from "./procs";
import { storageByHost, type StorageView } from "./storage";
import { lastRequests, pendingRequests as pendingResourceRequests } from "./resource-kinds";
import { cleanupView } from "./storage-clean";
import { autocleanView } from "./storage-autoclean";
import { capacity, factsFrom } from "./resource-alloc";
import { identityView, listIdentities } from "./identities";
import { KINDS } from "./resource-requests";
import * as fleetqDisk from "./storage-fleetq";
import { getSetting } from "./settings";
import type { GpuRead } from "./gpu";
import { withKill, type MemView } from "./memory";
import { CONFIG } from "./config";
import { DEFAULTS } from "./defaults";
import { cacheGet, cachePut } from "./store";
import * as probes from "./probes";
import { FILTER_PROPS, fromFlags, keep, paneFacts } from "./filter";

// ---- shapes (the `chaos compute --json` contract) ----

export interface JobOut {
  id: string; // first 8 characters of the fleetq job id
  repo: string | null;
  check: string | null;
  label: string | null; // labels other than host names, "heavy" and "pane=…", comma-joined
  pane: string | null; // from a "pane=<name>" label
  heavy: boolean;
  priority: string;
  age_s: number; // running: since start; queued: since submit
  memory_bytes: number | null; // running: sampled footprint; queued: expected reservation
}

export interface ProcOut { comm: string; cpu: number; age_s: number | null }

export type Alert = "load" | "queued-while-free" | "needs-disk" | "probe" | "storage-warn" | "storage-low";

export interface HostOut {
  name: string;
  role: "coordinator" | "runner" | "probe"; // probe: a machine only the process poller reads (fleetq does not manage it)
  runners: { active: number; slots: number; heavy_active: number; heavy_slots: number; queued_here: number };
  load: { l1: number | null; l5: number | null; l15: number | null; cores: number | null };
  memory: { mode: string | null; free_bytes: number | null; reserved_bytes: number | null; cap_bytes: number | null; available_bytes: number | null; physical_bytes: number | null; pressure: string | null };
  disk: { free_bytes: number | null; high_water_bytes: number | null; min_free_bytes: number | null; needs_disk: boolean };
  probe: { ok: boolean; error: string | null };
  jobs: JobOut[];
  queue: JobOut[];
  procs: { list: ProcOut[]; at: number | null; error: string | null; source: "ps" | "ssh" | "off" };
  mem: MemView | null; // the process poller's memory read (memory.ts): categories, pressure, top processes by memory
  storage?: StorageView | null; // volumes, containers, swap, trend, last scan (storage.ts)
  gpu?: GpuRead | null; // what the OS shows of its GPUs (gpu.ts)
  machine?: MachineProcs | null; // the poller's view: reachable, process count, the configured services found (procs.ts)
  alerts: Alert[];
}

export interface ComputeOut {
  at: number;
  ok: boolean; // fleetq answered
  error: string | null;
  hosts: HostOut[]; // the coordinator first, then fleetq's hosts in fleetq's order
  queue: JobOut[]; // every queued job, in expected dispatch order
  alerts: { host: string; alert: Alert }[];
  here?: string; // this machine's short hostname (the coordinator's name)
  local_names?: readonly string[]; // names a source may use for this machine (defaults.ts)
  aliases?: Record<string, string>; // compute.machine_aliases: other name → machine
  board?: { pid: number; up_s: number }; // this board server, as a service of this machine
  autoclean?: ReturnType<typeof autocleanView>; // the scheduled cleanup scan per machine, and whether a grant lets it clean
}

// ---- parsing (pure) ----

const UNITS: Record<string, number> = { b: 1, k: 2 ** 10, kb: 1e3, kib: 2 ** 10, m: 2 ** 20, mb: 1e6, mib: 2 ** 20, g: 2 ** 30, gb: 1e9, gib: 2 ** 30, t: 2 ** 40, tb: 1e12, tib: 2 ** 40 };
/** "30GiB" / "15G" / 1234 → bytes; anything else → null. */
export function bytes(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  const m = /^\s*([\d.]+)\s*([a-z]*)\s*$/i.exec(String(v ?? ""));
  if (!m) return null;
  const u = UNITS[(m[2] || "b").toLowerCase()];
  return u ? Math.round(Number(m[1]) * u) : null;
}

/** ps etime "[[dd-]hh:]mm:ss" → seconds. */
export function etime(s: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s.trim());
  if (!m) return null;
  return Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

const MAX_COMM = 80;
/**
 * A process's command name without directories or arguments. Processes that retitle themselves
 * (macOS reports argv[0]) can put arguments into comm: a bare name keeps its first word, a path its
 * base name up to the first " -" or "=".
 */
export function commName(raw: string): string {
  const s = raw.trim();
  if (!s.startsWith("/")) return s.split(/\s/)[0].split("=")[0].slice(0, MAX_COMM);
  const base = s.slice(s.lastIndexOf("/", s.search(/\s-|=|$/)) + 1);
  return base.split(/\s-|=/)[0].trim().slice(0, MAX_COMM);
}
/**
 * `ps -Ao pid=,ppid=,pcpu=,etime=,comm=` → the top processes by %CPU that are neither fleetq nor
 * run under it. Only the command's base name is kept (never arguments or environment), cut to 80.
 */
export function parsePs(text: string, top = 8): ProcOut[] {
  const rows = text.split("\n").map((l) => /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(.+?)\s*$/.exec(l)).filter((m): m is RegExpExecArray => !!m);
  const byPid = new Map(rows.map((m) => [m[1], { ppid: m[2], cpu: Number(m[3]), age: etime(m[4]), comm: commName(m[5]) }]));
  const underFleetq = (pid: string) => {
    for (let p: string | undefined = pid, n = 0; p && p !== "0" && n < 64; n++) {
      const r = byPid.get(p);
      if (!r) return false;
      if (/^fleetq\b/.test(r.comm)) return true;
      p = r.ppid;
    }
    return false;
  };
  return [...byPid.entries()]
    .filter(([pid, r]) => !underFleetq(pid) && !/^(ps|sh)$/.test(r.comm))
    .map(([, r]) => ({ comm: r.comm, cpu: r.cpu, age_s: r.age }))
    .sort((a, b) => b.cpu - a.cpu)
    .slice(0, top);
}

type Triple = [number, number, number];

/** A load average triple from text such as "load 9.4 8.1 7.2" or "load averages: 9.4, 8.1, 7.2". */
export function loadFromText(text: string): Triple | null {
  const m = /load[^\d\n]*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(text);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Output of PROBE_SCRIPT: a load line, an optional "needs-disk" line, "procs", then ps rows. */
export function parseProbe(text: string) {
  return {
    load: loadFromText(/^load.*$/m.exec(text)?.[0] ?? ""),
    needsDisk: /^needs-disk$/m.test(text),
    procs: parsePs(text.split(/^procs$/m)[1] ?? ""),
  };
}

const PRIO: Record<string, number> = { emergency: 0, high: 1, normal: 2, low: 3 };

function jobOut(j: any, hostNames: Set<string>, now: number): JobOut {
  const labels: string[] = Array.isArray(j.labels) ? j.labels.map(String) : [];
  const pane = labels.find((l) => l.startsWith("pane="))?.slice(5) ?? null;
  const rest = labels.filter((l) => !l.startsWith("pane=") && l !== "heavy" && !hostNames.has(l));
  const running = j.state === "running";
  const since = running ? j.started_at_ms : j.submitted_at_ms;
  return {
    id: String(j.id ?? "").slice(0, 8),
    repo: j.check?.repo_name ?? (j.repo ? String(j.repo).split("/").pop()! : null),
    check: j.check?.check ?? (j.kind ? String(j.kind) : null),
    label: rest.length ? rest.join(",") : null,
    pane,
    heavy: labels.includes("heavy"),
    priority: j.priority ?? "normal",
    age_s: since ? Math.max(0, Math.round((now - since) / 1000)) : 0,
    memory_bytes: running ? (j.stats?.footprint_bytes ?? j.stats?.rss_bytes ?? null) : (j.memory?.expected_bytes ?? null),
  };
}

export interface Remote { load: Triple | null; needsDisk: boolean; procs: HostOut["procs"] }

export interface Inputs {
  queues: any; // parsed `fleetq --json queues`, null when fleetq did not answer
  jobs: any; // parsed `fleetq --json jobs`
  now: number;
  coordinator: { name: string; load: Triple; cores: number; freeMem: number; totalMem: number; diskFree: number | null; needsDisk: boolean; procs: HostOut["procs"] };
  remote: Record<string, Remote | undefined>; // ssh probe results by fleetq host name
  cachedLoad: Record<string, Triple | undefined>; // load triples from the status file, by host name
  mem?: Record<string, MemView>; // the process poller's memory per machine, by lower-case name
}

export function alerts(h: HostOut): Alert[] {
  const a: Alert[] = [];
  if (h.load.l1 != null && h.load.cores && h.load.l1 > h.load.cores) a.push("load");
  if (h.runners.queued_here > 0 && h.runners.active < h.runners.slots) a.push("queued-while-free");
  if (h.disk.needs_disk) a.push("needs-disk");
  if (!h.probe.ok) a.push("probe");
  return a;
}

/** Everything the page and the CLI show, from raw fleetq JSON plus process data. Pure. */
export function build(i: Inputs): ComputeOut {
  const q = i.queues ?? {};
  const cfgHosts = new Map<string, any>((q.config?.hosts ?? []).map((h: any) => [h.name, h]));
  const hostNames = new Set<string>((q.hosts ?? []).map((h: any) => String(h.name)));
  const all: any[] = (i.jobs?.jobs ?? []).map((e: any) => ({ ...e.job, _start: e.estimate?.historical?.start_at_ms ?? e.estimate?.budget?.start_at_ms ?? null }));
  const queued = all
    .filter((j) => j.state === "queued")
    .sort((a, b) => (a._start ?? Infinity) - (b._start ?? Infinity) || (PRIO[a.priority] ?? 2) - (PRIO[b.priority] ?? 2) || (a.sequence ?? 0) - (b.sequence ?? 0));
  const running = all.filter((j) => j.state === "running");
  const pinnedTo = (j: any, host: string) => j.host === host || (Array.isArray(j.labels) && j.labels.includes(host));
  const job = (j: any) => jobOut(j, hostNames, i.now);

  const hosts = (q.hosts ?? []).map((h: any): HostOut => {
    const c = cfgHosts.get(h.name) ?? {};
    const f = h.facts ?? {};
    const r = i.remote[h.name];
    const load = r?.load ?? i.cachedLoad[h.name] ?? null;
    const capBytes = bytes(c.memory_cap);
    const free: number | null = h.free_memory_bytes ?? null;
    const mine = running.filter((j) => j.host === h.name);
    const highWater = bytes(c.disk_high_water);
    const minFree = bytes(c.min_free_disk);
    const diskFree: number | null = f.free_disk_bytes ?? null;
    const floor = highWater ?? minFree;
    const probeErr = h.probe?.error ?? h.error ?? (h.facts ? null : "no host facts (probe failed or pending)");
    const out: HostOut = {
      name: String(h.name),
      role: "runner",
      runners: { active: h.active ?? 0, slots: h.runners ?? c.runners ?? 0, heavy_active: h.active_heavy ?? 0, heavy_slots: h.heavy_runners ?? c.heavy_runners ?? 0, queued_here: h.queued_here ?? 0 },
      load: { l1: f.load1 ?? load?.[0] ?? null, l5: load?.[1] ?? null, l15: load?.[2] ?? null, cores: f.cores ?? null },
      memory: {
        mode: h.memory_mode ?? c.memory_mode ?? null,
        free_bytes: free,
        reserved_bytes: capBytes != null && free != null ? Math.max(0, capBytes - free) : mine.reduce((s, j) => s + (j.memory?.expected_bytes ?? 0), 0),
        cap_bytes: capBytes,
        available_bytes: f.available_memory_bytes ?? null,
        physical_bytes: f.physical_memory_bytes ?? null,
        pressure: f.memory_pressure ?? null,
      },
      disk: { free_bytes: diskFree, high_water_bytes: highWater, min_free_bytes: minFree, needs_disk: !!r?.needsDisk || (diskFree != null && floor != null && diskFree < floor) },
      probe: { ok: !probeErr, error: probeErr ? String(probeErr).slice(0, 200) : null },
      jobs: mine.map(job),
      queue: queued.filter((j) => pinnedTo(j, h.name)).map(job),
      procs: r?.procs ?? { list: [], at: null, error: null, source: "off" },
      mem: i.mem?.[String(h.name).toLowerCase()] ?? null,
      alerts: [],
    };
    out.alerts = alerts(out);
    return out;
  });

  // The coordinator holds the queued jobs no host is pinned to; it runs no jobs itself.
  const co = i.coordinator;
  const unpinned = queued.filter((j) => ![...hostNames].some((n) => pinnedTo(j, n)));
  const ok = !!i.queues;
  const coord: HostOut = {
    name: co.name,
    role: "coordinator",
    runners: { active: q.active_runners ?? 0, slots: hosts.reduce((s: number, h: HostOut) => s + h.runners.slots, 0), heavy_active: 0, heavy_slots: 0, queued_here: unpinned.length },
    load: { l1: co.load[0], l5: co.load[1], l15: co.load[2], cores: q.config?.cpu_count ?? co.cores },
    memory: { mode: q.config?.memory_mode ?? null, free_bytes: co.freeMem, reserved_bytes: q.reserved_memory_bytes ?? null, cap_bytes: q.config?.memory_cap_bytes ?? null, available_bytes: co.freeMem, physical_bytes: q.config?.physical_memory_bytes ?? co.totalMem, pressure: null },
    disk: { free_bytes: co.diskFree, high_water_bytes: null, min_free_bytes: null, needs_disk: co.needsDisk },
    probe: { ok, error: ok ? null : "fleetq did not answer" },
    jobs: [],
    queue: unpinned.map(job),
    procs: co.procs,
    mem: i.mem?.[co.name.toLowerCase()] ?? null,
    alerts: [],
  };
  coord.alerts = alerts(coord);
  const list: HostOut[] = [coord, ...hosts];
  return {
    at: i.now,
    ok,
    error: ok ? null : "fleetq did not answer",
    hosts: list,
    queue: queued.map(job),
    alerts: list.flatMap((h) => h.alerts.map((alert) => ({ host: h.name, alert }))),
  };
}

// ---- gathering (side effects; `run` is injectable for tests) ----

export type Exec = (argv: string[], timeoutMs: number) => Promise<string | null>;

/**
 * The argv that reaches a host: compute.host_probe, the target, then the remote command. When the probe is
 * ssh and names no ControlPath of its own, every caller (process reads, probes, schedules) shares one master
 * connection per host, kept 15 minutes after its last use, so a pass costs a channel, not a handshake.
 */
const SSH_DIR = `/tmp/chaos-ssh-${process.getuid?.() ?? "u"}`;
export function hostArgv(probe: string[], target: string, ...cmd: string[]): string[] {
  if (basename(probe[0] ?? "") !== "ssh" || probe.some((w) => /controlpath/i.test(w))) return [...probe, target, ...cmd];
  try { mkdirSync(SSH_DIR, { recursive: true, mode: 0o700 }); } catch {}
  return [probe[0], "-o", "ControlMaster=auto", "-o", `ControlPath=${SSH_DIR}/%C`, "-o", "ControlPersist=15m", ...probe.slice(1), target, ...cmd];
}

/** `ssh -O exit` for the shared master a hostArgv (one remote command) goes through; null when it uses none. */
export function dropMasterArgv(argv: string[]): string[] | null {
  if (!argv.includes(`ControlPath=${SSH_DIR}/%C`)) return null;
  return [argv[0], "-O", "exit", ...argv.slice(1, -1)];
}

/**
 * Reach a host once; when that fails over a shared master that is still there (a stale connection after a
 * sleep or a network change: the master answers, its channels never do), drop the master and try once more
 * on a fresh connection. With no master to drop, a failure is the host's, reported as is.
 */
export async function reach(argv: string[], timeoutMs: number, call: (argv: string[], timeoutMs: number) => Promise<string | null>): Promise<{ out: string | null; reconnected: boolean }> {
  const out = await call(argv, timeoutMs);
  const drop = out == null ? dropMasterArgv(argv) : null;
  if (!drop || (await call(drop, 5_000)) == null) return { out, reconnected: false };
  const again = await call(argv, timeoutMs);
  return { out: again, reconnected: again != null };
}
export const RECONNECTED = "reconnected (dropped a stale ssh connection)";

export const exec: Exec = async (argv, timeoutMs) => {
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    const p = Bun.spawn(argv, { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
    t = setTimeout(() => p.kill(), timeoutMs);
    const out = await new Response(p.stdout).text();
    return (await p.exited) === 0 ? out : null;
  } catch {
    return null;
  } finally {
    clearTimeout(t);
  }
};

/** Runs in the remote host's login shell: load, a "needs-disk" line when fleetq's notice exists, then ps rows (no arguments). */
export const PROBE_SCRIPT =
  'echo "load $( (cat /proc/loadavg 2>/dev/null || sysctl -n vm.loadavg 2>/dev/null) | tr -d "{}")"; ' +
  '[ -f "$HOME/fleetq/NEEDS-DISK" ] && echo needs-disk; echo procs; ps -Ao pid=,ppid=,pcpu=,etime=,comm=';
const PS = ["ps", "-Ao", "pid=,ppid=,pcpu=,etime=,comm="];
export const PROBE_TTL_MS = 60_000;

const probeCache = new Map<string, { at: number; value: Promise<Remote> }>();

/** At most one ssh probe per host per PROBE_TTL_MS; concurrent callers share the one in flight. Off unless configured. */
export function probeHost(host: string, run: Exec = exec, now = Date.now(), cfg: Pick<typeof CONFIG, "hostProbe" | "hostSsh"> = CONFIG): Promise<Remote> | null {
  const target = cfg.hostSsh[host];
  if (!cfg.hostProbe?.length || !target) return null;
  const hit = probeCache.get(host); // in flight or just finished in this process
  if (hit && now - hit.at < PROBE_TTL_MS) return hit.value;
  if (run === exec) {
    const stored = cacheGet<Remote>(`probe:${host}`, PROBE_TTL_MS / 1000); // finished results survive restarts
    if (stored) return Promise.resolve(stored);
  }
  const value = reach(hostArgv(cfg.hostProbe, target, PROBE_SCRIPT), 12_000, run).then(({ out, reconnected }): Remote => {
    probes.record({ kind: "health", host, at: now, ok: out != null, error: out == null ? "ssh probe failed" : null, cadence_s: PROBE_TTL_MS / 1000, why: `on demand, cached 60 s${reconnected ? `; ${RECONNECTED}` : ""}`, next_at: null });
    if (out == null) return { load: null, needsDisk: false, procs: { list: [], at: now, error: "ssh probe failed", source: "ssh" } };
    const p = parseProbe(out);
    const r: Remote = { load: p.load, needsDisk: p.needsDisk, procs: { list: p.procs, at: now, error: null, source: "ssh" } };
    if (run === exec) cachePut(`probe:${host}`, r);
    return r;
  });
  probeCache.set(host, { at: now, value });
  return value;
}

export function clearProbeCache() {
  probeCache.clear();
}

/** Load triples from the status file's cached lines whose label is a host name (reuses what another tool already probed). */
function cachedLoads(): Record<string, Triple> {
  if (!CONFIG.statusFile) return {};
  let md = "";
  try {
    md = readFileSync(`${CONFIG.dataDir}/${CONFIG.statusFile}`, "utf8");
  } catch {
    return {};
  }
  const out: Record<string, Triple> = {};
  for (const { label, pattern } of CONFIG.statusLines) {
    const t = new RegExp(pattern, "m").exec(md)?.[1];
    const l = t ? loadFromText(t) : null;
    if (l) out[label] = l;
  }
  return out;
}

/** macOS `vm_stat`: free + inactive + speculative + purgeable pages, the memory available without swapping (os.freemem counts free pages only). */
export function macAvailable(text: string | null): number | null {
  if (!text) return null;
  const page = Number(/page size of (\d+)/.exec(text)?.[1] ?? 0);
  const pages = (k: string) => Number(new RegExp(`^Pages ${k}:\\s+(\\d+)`, "m").exec(text)?.[1] ?? 0);
  const n = pages("free") + pages("inactive") + pages("speculative") + pages("purgeable");
  return page && n ? n * page : null;
}

async function fleetqJson(run: Exec, what: string) {
  const out = await run(["fleetq", "--json", what], 10_000);
  try {
    return out ? JSON.parse(out) : null;
  } catch {
    return null;
  }
}

let recent: { at: number; value: Promise<ComputeOut> } | null = null;
const RECENT_TTL_MS = 3_000;

export function snapshot(opts: { run?: Exec; now?: number; probe?: boolean } = {}): Promise<ComputeOut> {
  const now = opts.now ?? Date.now();
  if (!opts.run && opts.probe !== false && recent && now - recent.at < RECENT_TTL_MS) return recent.value;
  const value = gather(opts.run ?? exec, now, opts.probe !== false);
  if (!opts.run && opts.probe !== false) recent = { at: now, value };
  return value;
}

async function gather(run: Exec, now: number, probe: boolean): Promise<ComputeOut> {
  const [queues, jobs, ps] = await Promise.all([fleetqJson(run, "queues"), fleetqJson(run, "jobs"), run(PS, 5_000)]);
  probes.record({ kind: "fleetq", host: probes.here(), at: now, ok: queues != null && jobs != null, error: queues == null || jobs == null ? "fleetq --json didn't answer" : null, cadence_s: 5, why: "each Compute page poll", next_at: null });
  probes.record({ kind: "health", host: probes.here(), at: now, ok: ps != null, error: ps == null ? "ps failed" : null, cadence_s: 5, why: "each Compute page poll", next_at: null });
  const remote: Inputs["remote"] = {};
  if (probe)
    await Promise.all((queues?.hosts ?? []).map(async (h: any) => {
      const p = probeHost(String(h.name), run, now);
      if (p) remote[h.name] = await p;
    }));
  let diskFree: number | null = null;
  try {
    const s = statfsSync(homedir());
    diskFree = s.bavail * s.bsize;
  } catch {}
  const avail = process.platform === "darwin" ? macAvailable(await run(["vm_stat"], 5_000)) : null;
  const [l1, l5, l15] = loadavg();
  const here = hostname().split(".")[0].toLowerCase();
  const mem = Object.fromEntries(Object.entries(memoryByHost()).map(([h, v]) =>
    [h, withKill(v, h === here, Object.entries(CONFIG.hostSsh).find(([k]) => k.toLowerCase() === h)?.[1])]));
  return build({
    queues, jobs, now, remote, cachedLoad: cachedLoads(), mem,
    coordinator: {
      name: hostname().split(".")[0], load: [l1, l5, l15], cores: cpus().length, freeMem: avail ?? freemem(), totalMem: totalmem(), diskFree,
      needsDisk: existsSync(`${homedir()}/fleetq/NEEDS-DISK`),
      procs: ps == null ? { list: [], at: now, error: "ps failed", source: "ps" } : { list: parsePs(ps, TOP_K), at: now, error: null, source: "ps" },
    },
  });
}

// ---- registry and routes ----

export const COMMANDS: Command[] = [
  {
    name: "compute", tool: "board_compute",
    summary: "Compute per host (the fleetq coordinator and each fleetq host): runners in use/slots, queue, load vs cores, memory, disk, running jobs, top processes and overload alerts.",
    props: {
      host: { type: "string", description: "only this host (a fleetq host name or the coordinator's)" },
      probe: { type: "boolean", description: "run the remote process probe over ssh (cached 60 s per host); default true" },
      ...FILTER_PROPS,
    },
    run: async (db, a) => {
      const raw = withResources(db, withProbes(db, withFacts(db, withMachines(db, await snapshot({ probe: a.probe !== false })))));
      const st = fromFlags(a);
      const s = { ...raw, hosts: raw.hosts.map((h) => ({ ...h, jobs: keep("compute", h.jobs, st) })) };
      return a.host ? { ...s, hosts: s.hosts.filter((h) => h.name === a.host), alerts: s.alerts.filter((x) => x.host === a.host) } : s;
    },
  },
];

export async function handle(db: Database, url: URL, _req: Request): Promise<Response | null> {
  if (url.pathname !== "/api/compute") return null;
  return Response.json(withResources(db, withProbes(db, withFacts(db, withMachines(db, await snapshot({ probe: url.searchParams.get("probe") !== "0" })))))); // the page applies the shared filter
}

/** A machine the process poller reads that fleetq does not manage: no slots, no jobs; its facts come from the poller. */
export function probeOnlyHost(name: string, m: MachineProcs | null, mem: MemView | null): HostOut {
  const st = mem?.stats;
  return {
    name, role: "probe",
    runners: { active: 0, slots: 0, heavy_active: 0, heavy_slots: 0, queued_here: 0 },
    load: { l1: null, l5: null, l15: null, cores: null },
    memory: { mode: null, free_bytes: st?.free ?? null, reserved_bytes: null, cap_bytes: null, available_bytes: st?.available ?? null, physical_bytes: st?.total ?? null, pressure: st?.pressure?.level ?? null },
    disk: { free_bytes: null, high_water_bytes: null, min_free_bytes: null, needs_disk: false },
    probe: { ok: m ? m.reachable : true, error: m && !m.reachable ? m.error ?? "no answer" : null },
    jobs: [], queue: [],
    procs: { list: [], at: m?.at ?? null, error: null, source: m?.local ? "ps" : "ssh" },
    mem, alerts: [],
  };
}

/**
 * Every machine the board reads, not only fleetq's: each host gets the poller's view (services, process count),
 * and a machine only the poller reads is added as a probe host. Names stay as each source spells them; the page
 * folds aliases into one machine (public/machines.js), with compute.machine_aliases for names it can't fold.
 */
function withMachines(db: Database, s: ComputeOut): ComputeOut {
  const mp = machinesByHost(), mem = memoryByHost(), st = storageByHost(db);
  const known = new Set(s.hosts.map((h) => h.name.toLowerCase()));
  const names = new Map<string, string>();
  for (const m of Object.values(mp)) names.set(m.host.toLowerCase(), m.host);
  for (const k of [...Object.keys(mem), ...Object.keys(st)]) if (!names.has(k)) names.set(k, k);
  const extra = [...names].filter(([k]) => !known.has(k)).map(([k, name]) => probeOnlyHost(name, mp[k] ?? null, mem[k] ?? null));
  const hosts = [...s.hosts.map((h) => ({ ...h, machine: mp[h.name.toLowerCase()] ?? null })), ...extra];
  return { ...s, hosts, here: hostname().split(".")[0], local_names: DEFAULTS.localNames, aliases: CONFIG.machineAliases ?? {}, board: { pid: process.pid, up_s: Math.round(process.uptime()) } };
}

/** Each host with its storage and GPU reads (the process poller's), and a storage alert when its main disk is low. */
function withResources(db: Database, s: ComputeOut): ComputeOut {
  const st = storageByHost(db), gp = gpuByHost(), cleans = pendingResourceRequests(db), last = lastRequests(db);
  const fqOn = getSetting(db, "storage.fleetq") !== false;
  if (fqOn) fleetqDisk.refreshIfDue(db); // a page is looking: fleetq's workspaces at most every storage.probe_s
  const fqRead = fqOn ? fleetqDisk.lastRead() : null, fqDays = Number(getSetting(db, "storage.candidate_min_age_d") ?? 7);
  const facts = factsFrom(db, s.hosts);
  const hosts = s.hosts.map((h) => {
    const storage = st[h.name.toLowerCase()] ?? null;
    const extra: Alert[] = storage?.level === "low" ? ["storage-low"] : storage?.level === "warn" ? ["storage-warn"] : [];
    const clean = cleans.filter((c) => c.host === h.name.toLowerCase()).map((c) => ({ id: c.id, kind: c.kind, verb: c.verb, title: c.title, by: c.by, reason: c.reason, expired: c.expired, apply: c.apply, lines: c.lines }));
    const fleetq = fqOn ? fleetqDisk.summary(fqRead, h.name, fqDays) : null;
    return { ...h, storage: storage ? { ...storage, fleetq } : null, gpu: gp[h.name.toLowerCase()] ?? null, cleans: clean, last: last[h.name.toLowerCase()] ?? {}, cleanup: cleanupView(db, h.name), alloc: Object.fromEntries(KINDS.map((k) => [k, capacity(db, facts, h.name, k)])), identities: listIdentities(db, { machine: h.name }).map((i) => identityView(db, i)), alerts: [...h.alerts, ...extra] };
  });
  // Every open clean request across machines, for the bar's "Clean all pending" (storage clean --all).
  return { ...s, hosts, alerts: hosts.flatMap((h) => h.alerts.map((alert) => ({ host: h.name, alert }))), autoclean: autocleanView(db) };
}

/** Each host with its probe times (probes.ts): the flat fields from the health probe, and every kind of read in `reads`. */
function withProbes<T extends { hosts: { name: string }[] }>(db: Database, s: T): T {
  const ps = probes.view(db);
  return { ...s, hosts: s.hosts.map((h) => { const reads = probes.forHost(ps, h.name); return { ...h, ...probes.fields(reads.find((p) => p.kind === "health")), reads }; }) };
}

/** Each job with the facts the shared filter needs: its pane's tags and states, and when it started. */
function withFacts<T extends { at: number; hosts: { jobs: { pane: string | null; age_s?: number }[] }[] }>(db: Database, s: T): T {
  const pf = paneFacts(db), now = Math.floor(s.at / 1000);
  return { ...s, hosts: s.hosts.map((h) => ({ ...h, jobs: h.jobs.map((j) => ({ ...j, ...pf(j.pane), started_at: now - (j.age_s ?? 0) })) })) };
}
