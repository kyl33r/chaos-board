// Memory per machine (docs/processes.md, "Memory"). Read by the process poller in the same ssh call as the
// processes (procs.ts `script`): the category split (vm_stat on macOS, /proc/meminfo on Linux) with
// "available" defined in words, the pressure level, and per-process memory measured as well as the OS allows
// cheaply. On macOS that is the footprint from one `top` sample (about 4 s of wall time), only when
// procs.footprint_s is set and at most that often; on Linux it is PSS from smaps_rollup for the biggest
// processes by RSS. Anything else uses RSS.

export const FOOT_MS = 300_000;
export type Method = "footprint" | "pss" | "rss";

export interface MemStats {
  platform: "darwin" | "linux";
  total: number | null; free: number | null; active: number | null; inactive: number | null;
  inactive_file: number | null; // the part of inactive that is file cache
  wired: number | null; // macOS wired; Linux unevictable
  compressed: number | null; // macOS compressor; Linux zswap
  available: number | null; available_def: string;
  pressure: { level: "normal" | "warn" | "critical" | null; detail: string | null };
}

const num = (re: RegExp, s: string) => { const m = re.exec(s); return m ? Number(m[1]) : null; };

/** The category split from a host's #mem section; null when it carries neither vm_stat nor meminfo. */
export function parseStats(s: string): MemStats | null {
  if (/Mach Virtual Memory Statistics/.test(s)) {
    const page = num(/page size of (\d+)/, s) ?? 4096;
    const pages = (k: string) => { const n = num(new RegExp(`^${k}:\\s+(\\d+)`, "m"), s); return n == null ? null : n * page; };
    const inactive = pages("Pages inactive"), file = pages("File-backed pages");
    const inactiveFile = inactive != null && file != null ? Math.min(inactive, file) : null;
    const parts = [pages("Pages free"), pages("Pages speculative"), pages("Pages purgeable"), inactiveFile];
    const level = num(/^pressure_level (\d+)/m, s), pct = num(/^free_pct (\d+)/m, s);
    return {
      platform: "darwin", total: num(/^memsize (\d+)/m, s), free: pages("Pages free"), active: pages("Pages active"), inactive, inactive_file: inactiveFile,
      wired: pages("Pages wired down"), compressed: pages("Pages occupied by compressor"),
      available: parts.every((x) => x == null) ? null : parts.reduce<number>((a, x) => a + (x ?? 0), 0),
      available_def: "free + speculative + purgeable + inactive file cache (the smaller of inactive and file-backed pages)",
      pressure: { level: level == null ? null : level >= 4 ? "critical" : level >= 2 ? "warn" : "normal", detail: pct == null ? null : `${pct}% free` },
    };
  }
  if (/^MemTotal:/m.test(s)) {
    const kb = (k: string) => { const n = num(new RegExp(`^${k.replace(/[()]/g, "\\$&")}:\\s+(\\d+) kB`, "m"), s); return n == null ? null : n * 1024; };
    const some = num(/^psi some avg10=([\d.]+)/m, s);
    return {
      platform: "linux", total: kb("MemTotal"), free: kb("MemFree"), active: kb("Active"), inactive: kb("Inactive"), inactive_file: kb("Inactive(file)"),
      wired: kb("Unevictable"), compressed: kb("Zswapped"), available: kb("MemAvailable"),
      available_def: "MemAvailable: the kernel's estimate of free + reclaimable cache",
      pressure: some == null ? { level: null, detail: null } : { level: some >= 40 ? "critical" : some >= 10 ? "warn" : "normal", detail: `PSI some ${some}% (10 s)` },
    };
  }
  return null;
}

const UNIT: Record<string, number> = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };
/** `top -l 1 -o mem -stats pid,mem` rows: pid → footprint bytes. */
export function parseFoot(s: string): Map<number, number> {
  const out = new Map<number, number>();
  for (const m of s.matchAll(/^\s*(\d+)\s+([\d.]+)([BKMGT])[+-]?\s*$/gm)) out.set(Number(m[1]), Math.round(Number(m[2]) * UNIT[m[3]]));
  return out;
}
/** "pss <pid> <kB>" rows (from smaps_rollup): pid → PSS bytes. */
export function parsePss(s: string): Map<number, number> {
  return new Map([...s.matchAll(/^pss (\d+) (\d+)$/gm)].map((m) => [Number(m[1]), Number(m[2]) * 1024]));
}

export interface MemRow { pid: number; exe: string; bytes: number; method: Method; owner: string | null; untracked_heavy: boolean; age_s: number; system: boolean }
export interface MemView { stats: MemStats | null; method: Method; method_note: string; top: MemRow[] }
/** What the poller keeps per host between reads (plain objects: it is cached as JSON). */
export interface MemRaw { stats: MemStats | null; foot: Record<number, number> | null; foot_at: number | null; pss: Record<number, number> | null }
interface PNode { pid: number; exe: string; cmd?: string; user?: string; mem_bytes: number; elapsed_s: number; tag: { item: number | null; pane: string | null } | null; children: PNode[] }
interface RunRef { id: number; machine: string; pid: number | null; ended_at: number | null }

/**
 * The top k processes by memory on one host. Each row's owner is the open run whose pid it runs under, else
 * its item tag, else its pane; a process over heavyBytes with no owner is untracked heavy.
 */
export function memView(h: MemRaw & { host: string; roots: PNode[] }, runs: RunRef[], o: { k: number; heavyBytes: number; now?: number; footMaxAgeMs?: number }): MemView {
  const now = o.now ?? Date.now();
  const foot = h.foot && h.foot_at != null && now - h.foot_at <= (o.footMaxAgeMs ?? 2 * FOOT_MS) ? h.foot : null;
  const runPid = new Map(runs.filter((r) => r.ended_at == null && r.pid != null && r.machine.toLowerCase() === h.host.toLowerCase()).map((r) => [r.pid!, r.id]));
  const rows: MemRow[] = [];
  const walk = (ns: PNode[], run: number | null) => { for (const n of ns) {
    const r = runPid.get(n.pid) ?? run;
    const better = foot?.[n.pid] ?? h.pss?.[n.pid];
    const method: Method = better == null ? "rss" : foot?.[n.pid] != null ? "footprint" : "pss";
    const owner = r != null ? `run ${r}` : n.tag?.item != null ? `#${n.tag.item}` : n.tag?.pane ?? null;
    const bytes = better ?? n.mem_bytes;
    rows.push({ pid: n.pid, exe: n.exe, bytes, method, owner, untracked_heavy: owner == null && bytes >= o.heavyBytes, age_s: n.elapsed_s, system: !killable(n.user, n.cmd) });
    walk(n.children, r);
  } };
  walk(h.roots, null);
  rows.sort((a, b) => b.bytes - a.bytes || a.pid - b.pid);
  const method: Method = foot ? "footprint" : h.pss && Object.keys(h.pss).length ? "pss" : "rss";
  const note = method === "footprint" ? `footprint (phys_footprint from top, read ${Math.round((now - h.foot_at!) / 1000)} s ago); RSS where top didn't list it`
    : method === "pss" ? "PSS: shared pages split between the processes that share them; RSS where not readable"
    : "RSS: resident memory; shared pages count in each process";
  return { stats: h.stats, method, method_note: note, top: rows.slice(0, o.k) };
}

/**
 * The line the owner can run to stop a process the board flags (untracked heavy). The board never runs it:
 * it is text on the page. A remote machine's line goes through its ssh target.
 */
/** Whether to offer a kill line at all: never for the system's own processes (root, a `_` service user, a system binary). */
export function killable(user: string | undefined, cmd: string | undefined): boolean {
  return !!user && user !== "root" && !user.startsWith("_") && !/^\/(System|usr\/(libexec|sbin)|sbin|Library\/Apple)\//.test(cmd ?? "");
}

export function killLine(pid: number, local: boolean, sshTarget?: string | null): string {
  return local ? `kill ${pid}` : `ssh ${sshTarget} kill ${pid}`;
}

/** The untracked heavy rows with their kill line, for a host the board reaches locally or over ssh. */
export function withKill(v: MemView, local: boolean, sshTarget?: string | null): MemView & { top: (MemRow & { kill?: string })[] } {
  return { ...v, top: v.top.map((r) => (r.untracked_heavy && !r.system && (local || sshTarget) ? { ...r, kill: killLine(r.pid, local, sshTarget) } : r)) };
}
