// Storage per machine (docs/processes.md, "Storage"). Three reads, each with its own cost:
//   - the disk probe (DISK_SCRIPT), cheap, at most every storage.probe_s (default 300) on the process
//     poller's pass: df for every real volume and, on macOS, the APFS container behind each one (volumes
//     share their container's free space, so a volume's "free" alone misleads), plus swap. Each read of the
//     machine's main disk is kept as a sample, for the 24 h trend and the per-run disk delta.
//   - the folder scan (SCAN_SCRIPT), slow, never on the probe: on demand (storage scan) or every
//     storage.scan_s (default 0: on demand only). One at a time, niced, with a timeout. du counts an APFS clone
//     in full, so its sizes are upper bounds. Known regenerable caches come with the command that clears
//     them, printed for the owner to run; the board never runs it.
//   - the alert: the main disk below storage.warn_pct (15) free is a warning on the card; below
//     storage.alert_pct (10) it is a needs-you item that resolves itself once free space is back above
//     storage.clear_pct (12).
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { CONFIG } from "./config";
import { exec, hostArgv, reach, type Exec } from "./compute";
import { getSetting } from "./settings";
import { BoardError, INBOX, cacheGet, cachePut, ops, type Ctx } from "./store";
import { transition } from "./lifecycle";
import { hostname } from "node:os";
import { localStamp } from "./clock";

const here = () => hostname().split(".")[0];

// ---- the probe ----

/** df of every mounted filesystem; on macOS each real volume's APFS container; then swap. */
export const DISK_SCRIPT = 'echo "#df"; df -kP 2>/dev/null; ' +
  'if [ "$(uname)" = Darwin ]; then df -kP 2>/dev/null | sed -n \'2,$p\' | grep \'^/dev/disk\' | sed -E \'s/^([^ ]+ +){5}//\' | while IFS= read -r m; do ' +
  'case "$m" in /|/System/Volumes/Data) ;; /System/Volumes/*|/private/var/vm) continue ;; esac; ' +
  'echo "#vol $m"; diskutil info "$m" 2>/dev/null | grep -E \'APFS Container:|Container (Total|Free) Space:\'; done; ' +
  'echo "#swap"; sysctl -n vm.swapusage 2>/dev/null; ' +
  'else echo "#swap"; grep -E \'^Swap(Total|Free):\' /proc/meminfo 2>/dev/null; fi; echo "#end"';

export interface Volume { fs: string; mount: string; size: number; used: number; free: number; pct: number; container: string | null }
export interface Container { id: string; total: number; free: number; mounts: string[] }
export interface Main { label: string; kind: "container" | "volume"; total: number; free: number; free_pct: number }
export interface DiskRead { at: number; platform: "darwin" | "linux"; volumes: Volume[]; containers: Container[]; swap: { used: number; total: number } | null; main: Main | null }

const HIDDEN = /^\/(System\/Volumes\/(?!Data$)|private\/var\/vm|Volumes\/\.timemachine|snap\/|boot\/efi$)/;
/** A volume worth showing: a device-backed filesystem, not a loop device, a system helper volume or a snapshot mount. */
const real = (fs: string, mount: string) => fs.startsWith("/dev/") && !/^\/dev\/loop/.test(fs) && !HIDDEN.test(mount);

const UNIT: Record<string, number> = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 };

export function parseDisk(out: string, now: number): DiskRead | null {
  const body = out.replace(/^#end$[\s\S]*/m, "");
  const [, df = ""] = body.split(/^#df$/m);
  const dfPart = df.split(/^#(?:vol|swap)\b/m)[0];
  const volumes: Volume[] = [];
  for (const l of dfPart.split("\n")) {
    const m = /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)%\s+(.+)$/.exec(l);
    if (!m || !real(m[1], m[6])) continue;
    const [size, used, free] = [Number(m[2]) * 1024, Number(m[3]) * 1024, Number(m[4]) * 1024];
    volumes.push({ fs: m[1], mount: m[6], size, used, free, pct: Number(m[5]), container: null });
  }
  if (!/^#df$/m.test(body)) return null;
  const darwin = /^#vol /m.test(body) || /vm\.swapusage|total = /.test(body);
  const containers = new Map<string, Container>();
  for (const sec of body.split(/^#vol /m).slice(1)) {
    const mount = sec.split("\n")[0].trim();
    const id = /APFS Container:\s+(\S+)/.exec(sec)?.[1];
    const total = Number(/Container Total Space:.*?\((\d+) Bytes\)/.exec(sec)?.[1] ?? NaN), free = Number(/Container Free Space:.*?\((\d+) Bytes\)/.exec(sec)?.[1] ?? NaN);
    if (!id || !Number.isFinite(total) || !Number.isFinite(free)) continue;
    const c = containers.get(id) ?? { id, total, free, mounts: [] };
    c.mounts.push(mount);
    containers.set(id, c);
    const v = volumes.find((x) => x.mount === mount);
    if (v) v.container = id;
  }
  const swapPart = body.split(/^#swap$/m)[1] ?? "";
  let swap: DiskRead["swap"] = null;
  const mac = /total = ([\d.]+)([KMGT])\s+used = ([\d.]+)([KMGT])/.exec(swapPart);
  if (mac) swap = { total: Math.round(Number(mac[1]) * UNIT[mac[2]]), used: Math.round(Number(mac[3]) * UNIT[mac[4]]) };
  const st = /SwapTotal:\s+(\d+) kB/.exec(swapPart), sf = /SwapFree:\s+(\d+) kB/.exec(swapPart);
  if (st && sf) swap = { total: Number(st[1]) * 1024, used: (Number(st[1]) - Number(sf[1])) * 1024 };
  // The main disk: the container behind / (macOS: / and its Data volume share it), else the / volume.
  const root = volumes.find((v) => v.mount === "/");
  const rc = root?.container ? containers.get(root.container) : [...containers.values()].find((c) => c.mounts.includes("/System/Volumes/Data"));
  const main: Main | null = rc ? { label: `APFS container ${rc.id} (/ and its Data volume share it)`, kind: "container", total: rc.total, free: rc.free, free_pct: pctOf(rc.free, rc.total) }
    : root ? { label: "/", kind: "volume", total: root.size, free: root.free, free_pct: pctOf(root.free, root.size) } : null;
  return { at: now, platform: darwin ? "darwin" : "linux", volumes, containers: [...containers.values()], swap, main };
}
const pctOf = (free: number, total: number) => (total > 0 ? Math.round((free / total) * 1000) / 10 : 0);

// ---- samples and the trend ----

const ready = new WeakSet<Database>();
export function ensure(db: Database) {
  if (ready.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS storage_samples (host TEXT NOT NULL, at INTEGER NOT NULL, free INTEGER NOT NULL, total INTEGER NOT NULL, PRIMARY KEY (host, at));
    CREATE TABLE IF NOT EXISTS storage_scans (id INTEGER PRIMARY KEY, host TEXT NOT NULL, at INTEGER NOT NULL, took_ms INTEGER NOT NULL, ok INTEGER NOT NULL,
      error TEXT, home TEXT, rows TEXT NOT NULL DEFAULT '[]', caches TEXT NOT NULL DEFAULT '[]');
    CREATE INDEX IF NOT EXISTS storage_scans_host ON storage_scans (host, at);`);
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(storage_scans)").all().map((c) => c.name);
  if (!cols.includes("path")) db.exec("ALTER TABLE storage_scans ADD COLUMN path TEXT"); // null: the home folder
  if (!cols.includes("depth")) db.exec("ALTER TABLE storage_scans ADD COLUMN depth INTEGER NOT NULL DEFAULT 2");
  if (!cols.includes("partial")) db.exec("ALTER TABLE storage_scans ADD COLUMN partial TEXT"); // {skipped, cut}: folders the budget didn't reach or stopped
  // swap files share the APFS container with the data volume, so swap growth reads as lost free space
  if (!db.query<{ name: string }, []>("PRAGMA table_info(storage_samples)").all().some((c) => c.name === "swap_used")) db.exec("ALTER TABLE storage_samples ADD COLUMN swap_used INTEGER");
  ready.add(db);
}
const KEEP_S = 7 * 86_400;

/** Keep one probe: its main disk as a sample (for the trend and run deltas), and the whole read for the page. */
export function record(db: Database, host: string, r: DiskRead) {
  ensure(db);
  const key = host.toLowerCase();
  const at = Math.floor(r.at / 1000);
  if (r.main) db.run("INSERT OR REPLACE INTO storage_samples (host, at, free, total, swap_used) VALUES (?, ?, ?, ?, ?)", [key, at, r.main.free, r.main.total, r.swap?.used ?? null]);
  db.run("DELETE FROM storage_samples WHERE at < ?", [at - KEEP_S]);
  const all = cacheGet<Record<string, DiskRead>>("storage:last", 7 * 86_400) ?? {};
  all[key] = r;
  cachePut("storage:last", all);
}

export interface Trend { points: { at: number; free: number }[]; rate_per_h: number | null; full_in_s: number | null }
/** The last 24 h of the main disk's free space; the least-squares rate; when falling, the time until it is full. */
export function trend(db: Database, host: string, nowS = Math.floor(Date.now() / 1000)): Trend {
  ensure(db);
  const points = db.query<{ at: number; free: number }, [string, number]>("SELECT at, free FROM storage_samples WHERE host = ? AND at >= ? ORDER BY at").all(host.toLowerCase(), nowS - 86_400);
  if (points.length < 3 || points[points.length - 1].at - points[0].at < 3600) return { points, rate_per_h: null, full_in_s: null };
  const n = points.length, mx = points.reduce((a, p) => a + p.at, 0) / n, my = points.reduce((a, p) => a + p.free, 0) / n;
  const slope = points.reduce((a, p) => a + (p.at - mx) * (p.free - my), 0) / points.reduce((a, p) => a + (p.at - mx) ** 2, 0); // bytes per second
  const rate = Math.round(slope * 3600);
  const last = points[n - 1].free;
  return { points, rate_per_h: rate, full_in_s: slope < 0 ? Math.round(last / -slope) : null };
}

/** The main disk's free space nearest to a moment (within 15 min), for a run's start and end. */
export function freeAt(db: Database, host: string, atS: number): number | null {
  ensure(db);
  const r = db.query<{ free: number }, [string, number, number, number]>(
    "SELECT free FROM storage_samples WHERE host = ? AND at BETWEEN ? AND ? ORDER BY abs(at - ?) LIMIT 1").get(host.toLowerCase(), atS - 900, atS + 900, atS);
  return r?.free ?? null;
}

// ---- the folder scan ----

/** Regenerable caches under the home folder, and the command that clears each (printed, never run by the board). */
export const CACHES: { path: string; what: string; cmd: string }[] = [
  { path: "Library/Caches/Homebrew", what: "Homebrew downloads", cmd: "brew cleanup --prune=all" },
  { path: ".npm", what: "npm cache", cmd: "npm cache clean --force" },
  { path: ".bun/install/cache", what: "bun package cache", cmd: "bun pm cache rm" },
  { path: "Library/pnpm/store", what: "pnpm store", cmd: "pnpm store prune" },
  { path: ".local/share/pnpm/store", what: "pnpm store", cmd: "pnpm store prune" },
  { path: "Library/Caches/Yarn", what: "Yarn cache", cmd: "yarn cache clean" },
  { path: ".cache/yarn", what: "Yarn cache", cmd: "yarn cache clean" },
  { path: "Library/Caches/pip", what: "pip cache", cmd: "pip cache purge" },
  { path: ".cache/pip", what: "pip cache", cmd: "pip cache purge" },
  { path: ".cache/uv", what: "uv cache", cmd: "uv cache clean" },
  { path: "go/pkg/mod", what: "Go module cache", cmd: "go clean -modcache" },
  { path: ".cargo/registry/cache", what: "Cargo download cache", cmd: "rm -rf ~/.cargo/registry/cache" },
  { path: ".gradle/caches", what: "Gradle caches", cmd: "rm -rf ~/.gradle/caches" },
  { path: "Library/Developer/Xcode/DerivedData", what: "Xcode build output", cmd: "rm -rf ~/Library/Developer/Xcode/DerivedData" },
  { path: "Library/Developer/CoreSimulator/Caches", what: "Simulator caches", cmd: "xcrun simctl delete unavailable" },
  { path: ".npm/_npx", what: "npx downloads", cmd: "rm -rf ~/.npm/_npx" },
  { path: ".vscode/extensions", what: "VS Code extensions (old versions stay until VS Code restarts)", cmd: "code --uninstall-extension <unused id>; then restart VS Code" },
  { path: "Library/Application Support/Code/CachedData", what: "VS Code compiled-code cache", cmd: 'quit VS Code, then rm -rf "$HOME/Library/Application Support/Code/CachedData"' },
  { path: "Library/Caches/com.microsoft.VSCode.ShipIt", what: "VS Code update downloads", cmd: "rm -rf ~/Library/Caches/com.microsoft.VSCode.ShipIt" },
  { path: "Library/Group Containers/HUAQ24HBR6.dev.orbstack", what: "OrbStack images and containers (one disk image)", cmd: "docker image prune -a; docker builder prune" },
  { path: ".docker", what: "Docker CLI data", cmd: "docker system df; docker image prune -a" },
  { path: ".cache/codex-runtimes", what: "Codex runtime downloads", cmd: "rm -rf ~/.cache/codex-runtimes" },
  { path: "Library/Caches", what: "app caches, all apps (includes the other Library/Caches rows)", cmd: "quit the app, then rm -rf ~/Library/Caches/<app>" },
];
/** du of each known cache that exists on the machine (only these paths, or all), between #caches and #end. */
export function cacheSizeScript(only?: string[]): string {
  const paths = CACHES.map((c) => c.path).filter((p) => !only || only.includes(p));
  return `cd "$HOME" || exit 1; echo "#caches"; for p in ${paths.map((p) => `'${p}'`).join(" ")}; do [ -d "$p" ] && nice -n 19 du -sk "$p" 2>/dev/null; done; echo "#end"`;
}
/** Build output a folder name gives away: regenerated by the next install or build. */
const BUILD = /(^|\/)(node_modules|\.next|target|dist|build|\.turbo|\.parcel-cache)$/;

/** A folder to scan: ~ or ~/… (the machine's home) or an absolute path; plain characters only, no "..". */
export function scanPath(p: string): string {
  if (!/^(~|~\/[\w.@+ \/-]*|\/[\w.@+ \/-]*)$/.test(p) || p.split("/").includes("..")) throw new BoardError(`can't scan "${p}"`, "invalid", "~, ~/folder or /absolute/folder, plain characters only");
  return p === "~" ? '"$HOME"' : p.startsWith("~/") ? `"$HOME/${p.slice(2)}"` : `"${p}"`;
}
/**
 * du of a folder N levels deep (default the home folder, 2), on one filesystem, niced, one top-level folder at a
 * time so each one's sizes stream out as it finishes. The folders `first` names go first (the last scan's
 * biggest), then the rest. The script keeps its own budget: past it, a running du is stopped (#cut, its finished
 * subfolders kept) and the folders left are named (#skip), so a full home still answers with what it reached. A
 * home scan also sizes each known cache, inside the same budget.
 */
export function scanScript(path: string | null = null, depth = 2, budgetS = 170, first: string[] = []): string {
  const q = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;
  const guard = 'now=$(date +%s); [ "$now" -lt "$end" ] || { printf "#skip\\t%s\\n" "$n"; continue; }; ';
  const timed = (cmd: string) => `${guard}${cmd} & p=$!; ( sleep $((end - now)); kill $p 2>/dev/null ) </dev/null >/dev/null 2>&1 & w=$!; wait $p; st=$?; pkill -P $w 2>/dev/null; kill $w 2>/dev/null; [ $st -ge 128 ] && printf "#cut\\t%s\\n" "$n"; `;
  const caches = path == null ? `echo "#caches"; for n in ${CACHES.map((c) => q(c.path)).join(" ")}; do [ -d "$n" ] || continue; ${timed('nice -n 19 du -sk "$n" 2>/dev/null')}done; ` : "";
  return `cd ${path == null ? '"$HOME"' : scanPath(path)} || exit 1; end=$(( $(date +%s) + ${Math.max(5, Math.floor(budgetS))} )); echo "#home $PWD"; echo "#du"; ` +
    `{ ${first.length ? `printf '%s\\n' ${first.map(q).join(" ")}; ` : ""}ls -A1; } | awk '!seen[$0]++' | while IFS= read -r n; do [ -d "$n" ] && [ ! -L "$n" ] || continue; ` +
    `${timed(`nice -n 19 du -xk -d ${depth - 1} "./$n" 2>/dev/null`)}done; ${caches}echo "#end"`;
}
export const SCAN_SCRIPT = scanScript();

export interface ScanRow { path: string; bytes: number; hint?: { what: string; cmd: string } }
/** What a scan's budget didn't reach (skipped) or stopped in the middle of (cut: its size counts only the subfolders that finished). */
export interface ScanPartial { skipped: string[]; cut: string[] }
export interface Scan { host: string; at: number; took_ms: number; ok: boolean; error: string | null; rows: ScanRow[]; caches: ScanRow[]; path?: string | null; depth?: number; partial?: ScanPartial | null }

export function parseScan(out: string): { home: string | null; rows: ScanRow[]; caches: ScanRow[]; partial: ScanPartial | null } {
  const home = /^#home (.+)$/m.exec(out)?.[1] ?? null;
  const part = (name: string) => (out.split(new RegExp(`^#${name}$`, "m"))[1] ?? "").split(/^#(?:du|caches|end)$/m)[0];
  const rel = (p: string) => p.replace(/^\.\/?/, "");
  const marks = (k: string) => [...part("du").matchAll(new RegExp(`^#${k}\t(.+)$`, "gm"))].map((m) => m[1]);
  const skipped = marks("skip"), cut = marks("cut");
  const found = [...part("du").matchAll(/^(\d+)\s+(.+)$/gm)].map((m) => ({ path: rel(m[2]), bytes: Number(m[1]) * 1024 })).filter((r) => r.path !== "");
  // A cut folder has no total of its own: its finished subfolders stand for it, a lower bound.
  for (const c of cut) if (!found.some((r) => r.path === c)) found.push({ path: c, bytes: found.filter((r) => r.path.startsWith(`${c}/`) && !r.path.slice(c.length + 1).includes("/")).reduce((s, r) => s + r.bytes, 0) });
  const rows = found.sort((a, b) => b.bytes - a.bytes).map((r) => (BUILD.test(r.path) ? { ...r, hint: { what: "build output, regenerated by the next install or build", cmd: `rm -rf ~/${r.path}` } } : r));
  const caches = [...part("caches").matchAll(/^(\d+)\s+(.+)$/gm)].map((m) => {
    const c = CACHES.find((x) => x.path === m[2].trim())!;
    return { path: m[2].trim(), bytes: Number(m[1]) * 1024, hint: c ? { what: c.what, cmd: c.cmd } : undefined };
  }).filter((r) => r.hint).sort((a, b) => b.bytes - a.bytes);
  return { home, rows: rows.slice(0, 15), caches, partial: skipped.length || cut.length ? { skipped, cut } : null };
}

let scanning: string | null = null;
/** One scan at a time, on this machine or a host in compute.host_ssh; the result (or why not) is kept. */
export async function scan(db: Database, host: string, run: Exec = exec, now = Date.now(), o: { path?: string | null; depth?: number } = {}): Promise<Scan> {
  ensure(db);
  if (scanning) throw new BoardError(`a scan of ${scanning} is running`, "conflict", "one scan at a time: try again when it ends");
  const local = host.toLowerCase() === here().toLowerCase();
  const target = Object.entries(CONFIG.hostSsh ?? {}).find(([k]) => k.toLowerCase() === host.toLowerCase())?.[1];
  if (!local && (!target || !CONFIG.hostProbe?.length)) throw new BoardError(`no way to reach ${host}`, "not_found", "this machine, or a host in compute.host_ssh with compute.host_probe set");
  const timeoutS = Number(getSetting(db, "storage.scan_timeout_s") ?? 180);
  const path = o.path && o.path !== "~" ? o.path : null, depth = o.depth ?? 2;
  if (!Number.isInteger(depth) || depth < 1 || depth > 4) throw new BoardError("--depth is 1 to 4", "invalid", "deeper scans cost much more; scan a subfolder with --path instead");
  // The last good scan's top-level folders, biggest first, go first: a budget that runs out has the big ones.
  const prev = lastGoodScan(db, host, path);
  const first = [...new Set((prev?.rows ?? []).map((r) => r.path.split("/")[0]))];
  const script = scanScript(path, depth, timeoutS - 10, first);
  scanning = host;
  try {
    const argv = local ? ["/bin/sh", "-c", script] : hostArgv(CONFIG.hostProbe!, target!, script);
    const t0 = Date.now();
    const { out } = await reach(argv, (timeoutS + 30) * 1000, run);
    const took = Date.now() - t0;
    const ok = out != null && /^#end$/m.test(out);
    const p = ok ? parseScan(out!) : { home: null, rows: [], caches: [], partial: null };
    const error = ok ? null : `no answer within ${timeoutS} s (storage.scan_timeout_s)`;
    db.run("INSERT INTO storage_scans (host, at, took_ms, ok, error, home, rows, caches, path, depth, partial) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [host.toLowerCase(), Math.floor(now / 1000), took, ok ? 1 : 0, error, p.home, JSON.stringify(p.rows), JSON.stringify(p.caches), path, depth, p.partial ? JSON.stringify(p.partial) : null]);
    db.run("DELETE FROM storage_scans WHERE host = ? AND id NOT IN (SELECT id FROM storage_scans WHERE host = ? ORDER BY id DESC LIMIT 10)", [host.toLowerCase(), host.toLowerCase()]);
    return { host, at: Math.floor(now / 1000), took_ms: took, ok, error, rows: p.rows, caches: p.caches, path, depth, partial: p.partial };
  } finally { scanning = null; }
}

const scanOf = (r: any): Scan => ({ host: r.host, at: r.at, took_ms: r.took_ms, ok: !!r.ok, error: r.error, rows: JSON.parse(r.rows), caches: JSON.parse(r.caches), path: r.path, depth: r.depth, partial: r.partial ? JSON.parse(r.partial) : null });
/** The newest scan of a folder on a machine (default: its home folder, the one the page and the alert use). */
export function lastScan(db: Database, host: string, path: string | null = null): Scan | null {
  ensure(db);
  const r = db.query<any, [string, string | null]>("SELECT * FROM storage_scans WHERE host = ? AND path IS ? ORDER BY id DESC LIMIT 1").get(host.toLowerCase(), path && path !== "~" ? path : null);
  return r ? scanOf(r) : null;
}
function lastGoodScan(db: Database, host: string, path: string | null): Scan | null {
  const r = db.query<any, [string, string | null]>("SELECT * FROM storage_scans WHERE host = ? AND path IS ? AND ok = 1 ORDER BY id DESC LIMIT 1").get(host.toLowerCase(), path && path !== "~" ? path : null);
  return r ? scanOf(r) : null;
}

/** A command as the owner types it for this machine: as is here, through ssh for a host. */
export function forHost(cmd: string, host: string): string {
  if (host.toLowerCase() === here().toLowerCase()) return cmd;
  const t = Object.entries(CONFIG.hostSsh ?? {}).find(([k]) => k.toLowerCase() === host.toLowerCase())?.[1];
  return t ? `ssh ${t} '${cmd.replace(/'/g, "'\\''")}'` : cmd;
}

// ---- the alert ----

export type Level = "ok" | "warn" | "low";
export function levelOf(db: Database, freePct: number, was: Level = "ok"): Level {
  const warn = Number(getSetting(db, "storage.warn_pct") ?? 15), low = Number(getSetting(db, "storage.alert_pct") ?? 10), clear = Number(getSetting(db, "storage.clear_pct") ?? 12);
  if (freePct < low) return "low";
  if (was === "low" && freePct < clear) return "low"; // stays low until it clears the hysteresis band
  return freePct < warn ? "warn" : "ok";
}

const GB = 1024 ** 3;
const gb = (b: number) => (b >= 100 * GB ? `${Math.round(b / GB)} GB` : `${(b / GB).toFixed(1)} GB`);
const ALERT_KEY = (host: string) => `auto:storage-low:${host.toLowerCase()}`;
const SYSTEM: Ctx = { actor: "board:storage", role: "master", reason: "storage alert" };

/** Open, update or resolve the machine's "Storage low" needs-you item from its latest read. */
export function alert(db: Database, host: string, r: DiskRead, ctx: Ctx = SYSTEM): { level: Level; item: number | null } {
  if (!r.main) return { level: "ok", item: null };
  const cur = db.query<{ id: number; status: string; meta: string }, [string]>("SELECT id, status, meta FROM items WHERE key = ?").get(ALERT_KEY(host));
  const open = cur?.status === "open";
  const level = levelOf(db, r.main.free_pct, open ? "low" : "ok");
  if (level === "low") {
    const title = `Storage low on ${host}: ${gb(r.main.free)} free`;
    const meta = alertBrief(db, host, r);
    if (!cur) {
      const t = db.query("SELECT 1 FROM tables WHERE name = ?").get(CONFIG.importTable) ? CONFIG.importTable : INBOX;
      const id = ops.itemAdd(db, ctx, t, title, { needs_you: 1, meta, source: "auto:storage", key: ALERT_KEY(host) });
      return { level, item: id };
    }
    if (!open) transition(db, ctx, cur.id, "reopen");
    db.run("UPDATE items SET title = ?, meta = ?, needs_you = 1, updated_at = CASE WHEN meta = ? THEN updated_at ELSE unixepoch() END WHERE id = ?", [title, meta, meta, cur.id]);
    return { level, item: cur.id };
  }
  if (open) transition(db, ctx, cur!.id, "done", `recovered: ${gb(r.main.free)} free (${r.main.free_pct}%)`);
  return { level, item: null };
}

function alertBrief(db: Database, host: string, r: DiskRead): string {
  const s = lastScan(db, host);
  const m = r.main!;
  const lines = [`${m.label}: ${gb(m.free)} free of ${gb(m.total)} (${m.free_pct}%).`];
  if (!s || !s.ok) lines.push(`No folder scan yet: chaos storage scan ${host}`);
  else {
    lines.push(`Biggest folders (scan ${localStamp(s.at * 1000)}; du sizes are upper bounds):`);
    for (const x of s.rows.slice(0, 5)) lines.push(`  ~/${x.path}  ${gb(x.bytes)}`);
    const hints = [...s.caches, ...s.rows.filter((x) => x.hint)].slice(0, 5);
    if (hints.length) { lines.push("To free space (you run these; the board never does):"); for (const x of hints) lines.push(`  ${gb(x.bytes)} ${x.hint!.what}: ${forHost(x.hint!.cmd, host)}`); }
  }
  return lines.join("\n");
}

// ---- the view ----

export interface StorageView extends DiskRead { level: Level; trend: Trend; scan: (Scan & { age_s: number }) | null; suggestions: { path: string; bytes: number; what: string; cmd: string }[] }

/** Each machine's storage, by lower-case name: the last probe, its level, the trend, the last scan and its suggestions. */
export function storageByHost(db: Database, nowMs = Date.now()): Record<string, StorageView> {
  const all = cacheGet<Record<string, DiskRead>>("storage:last", 7 * 86_400) ?? {};
  const nowS = Math.floor(nowMs / 1000);
  return Object.fromEntries(Object.entries(all).map(([host, r]) => {
    const s = lastScan(db, host);
    const open = db.query<{ status: string }, [string]>("SELECT status FROM items WHERE key = ?").get(ALERT_KEY(host))?.status === "open";
    const suggestions = s?.ok ? [...s.caches, ...s.rows.filter((x) => x.hint)].map((x) => ({ path: x.path, bytes: x.bytes, what: x.hint!.what, cmd: forHost(x.hint!.cmd, host) })) : [];
    return [host, { ...r, level: r.main ? levelOf(db, r.main.free_pct, open ? "low" : "ok") : "ok", trend: trend(db, host, nowS), scan: s ? { ...s, age_s: nowS - s.at } : null, suggestions }];
  }));
}

/**
 * Start a folder scan in the background when one is due: every storage.scan_s, or once when the disk is low
 * and the last scan is over an hour old (so the needs-you item can name the biggest folders). Never awaited.
 */
export function scanIfDue(db: Database, host: string, r: DiskRead, now = Date.now()) {
  if (scanning) return;
  const every = Number(getSetting(db, "storage.scan_s") ?? 0);
  const last = lastScan(db, host);
  const age = last ? Math.floor(now / 1000) - last.at : Infinity;
  const low = !!r.main && levelOf(db, r.main.free_pct) === "low";
  if ((every > 0 && age >= every) || (low && age >= 3600))
    scan(db, host).then(() => { const d = (cacheGet<Record<string, DiskRead>>("storage:last", 7 * 86_400) ?? {})[host.toLowerCase()]; if (d) alert(db, host, d); }).catch(() => {});
}

/** Whether a host's disk probe is due (storage.probe_s, default 300; 0: never). */
export const probeDue = (db: Database, lastAt: number | undefined, now: number) => {
  const s = Number(getSetting(db, "storage.probe_s") ?? 300);
  return s > 0 && now - (lastAt ?? -Infinity) >= s * 1000;
};

/** Read one host's disks (the poller calls it when the probe is due): keep the sample, update the alert. */
export async function probe(db: Database, host: string, argv: string[], local: boolean, run: Exec = exec, now = Date.now()): Promise<DiskRead | null> {
  const { out } = await reach(argv, local ? 10_000 : 15_000, run);
  const r = out ? parseDisk(out, now) : null;
  if (!r) return null;
  record(db, host, r);
  alert(db, host, r);
  return r;
}

const fmtAge = (s: number) => (s < 90 ? `${s} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);
export function storageText(v: Record<string, StorageView>): string {
  const out: string[] = [];
  for (const [host, s] of Object.entries(v)) {
    out.push(`${host}: ${s.main ? `${s.main.label}: ${gb(s.main.free)} free of ${gb(s.main.total)} (${s.main.free_pct}%)` : "no main disk read"}${s.level !== "ok" ? ` · ${s.level === "low" ? "LOW" : "warning"}` : ""}`);
    if (s.trend.rate_per_h != null) out.push(`  trend 24 h: ${s.trend.rate_per_h < 0 ? "-" : "+"}${gb(Math.abs(s.trend.rate_per_h))}/h${s.trend.full_in_s != null ? ` · full in about ${fmtAge(s.trend.full_in_s)}` : ""}`);
    for (const x of s.volumes) out.push(`  ${x.mount.padEnd(24)} ${gb(x.free).padStart(9)} free of ${gb(x.size).padStart(9)}${x.container ? ` (container ${x.container})` : ""}`);
    if (s.swap) out.push(`  swap ${gb(s.swap.used)} used of ${gb(s.swap.total)}`);
    if (s.scan) out.push(`  scan ${s.scan.ok ? `${fmtAge(s.scan.age_s)} ago, took ${(s.scan.took_ms / 1000).toFixed(0)} s` : `failed: ${s.scan.error}`}`);
    for (const x of s.suggestions.slice(0, 5)) out.push(`  ${gb(x.bytes)} ${x.what}: ${x.cmd}`);
  }
  return out.join("\n") || "No storage read yet: the process poller reads it every storage.probe_s.";
}

const UPPER = "du sizes are upper bounds: an APFS clone (a copy-on-write file) counts in full, so deleting it can free far less; df before and after measures what was freed";
export const COMMANDS: Command[] = [
  {
    name: "storage.status", tool: "storage_status",
    summary: "Storage per machine, as on the Compute page's Storage pill: every real volume (size, used, free), the APFS container behind each on macOS (the real shared pool), swap, the main disk's 24 h trend and time to full, the last home-folder scan, and commands that clear regenerable caches (printed, never run). Read-only.",
    props: { machine: { type: "string", description: "only this machine" } },
    run: (db, a) => {
      const all = storageByHost(db);
      const v = a.machine ? Object.fromEntries(Object.entries(all).filter(([h]) => h === String(a.machine).toLowerCase())) : all;
      return { storage: v, compact: storageText(v) };
    },
  },
  {
    name: "storage.scan", tool: "storage_scan", write: true, noTx: true,
    summary: `Scan a folder on a machine for its biggest subfolders: du --depth levels deep (default the home folder, 2), one filesystem, niced, one scan at a time across machines, stopped after storage.scan_timeout_s. The result is kept with its age. ${UPPER}.`,
    props: {
      machine: { type: "string", description: "the machine (default: this one)" },
      path: { type: "string", description: "the folder: ~, ~/folder or /absolute/folder (default ~)" },
      depth: { type: "integer", description: "levels to list, 1 to 4 (default 2)" },
    },
    positional: ["machine"],
    run: async (db, a) => {
      const s = await scan(db, String(a.machine ?? here()), exec, Date.now(), { path: (a.path as string) ?? null, depth: (a.depth as number) ?? 2 });
      const base = s.path ?? "~";
      const partial = s.partial ? [`  partial: storage.scan_timeout_s ran out${s.partial.cut.length ? `; stopped inside ${s.partial.cut.join(", ")} (its size counts the subfolders that finished)` : ""}${s.partial.skipped.length ? `; not reached: ${s.partial.skipped.slice(0, 8).join(", ")}${s.partial.skipped.length > 8 ? ` and ${s.partial.skipped.length - 8} more` : ""}` : ""}. The next scan starts with this one's biggest folders.`] : [];
      return { scan: s, note: UPPER, compact: s.ok ? [`scanned ${base} on ${s.host} in ${(s.took_ms / 1000).toFixed(0)} s, ${s.depth} levels (${UPPER})`, ...partial, ...s.rows.slice(0, 15).map((x) => `  ${gb(x.bytes).padStart(9)}  ${base}/${x.path}`), ...s.caches.map((x) => `  ${gb(x.bytes).padStart(9)}  ${x.hint!.what}: ${forHost(x.hint!.cmd, s.host)}`)].join("\n") : `scan of ${base} on ${s.host} failed: ${s.error}` };
    },
  },
];

export async function handle(): Promise<Response | null> { return null; }
