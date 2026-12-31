// Connection health (docs/connection-health.md): every health.conn_probe_s (30 s), for each machine in
// compute.host_ssh, one short ssh (a fresh handshake, niced, with its own ConnectTimeout) and a tailscale ping (its
// time and whether the path is direct or relayed), plus this machine's own network (default route, gateway and an
// internet address). Each probe is one row in conn_samples, no unique key: an append-only series. Rows older than
// health.conn_raw_h are folded into 5-minute rows; rows older than health.conn_keep_d are deleted.
// Sleep is read from gaps: a laptop's timers do not fire while it sleeps, so a gap in this machine's own rows is the
// laptop asleep (or the board off, when the row after it is a new process's first), never an outage.
// The reading (drops, causes, the strip and the graph) is public/conn-core.js, shared with the page.
// The loop never stops itself: a pass that throws is logged once per episode and the next one runs on time; the
// setting is read every round, so 0 turns it off and any other value back on. Its times show under Probe times.
import type { Database } from "bun:sqlite";
import { hostname } from "node:os";
import { basename } from "node:path";
import { CONFIG } from "./config";
import { getSetting } from "./settings";
import * as probes from "./probes";
import { BoardError } from "./store";
import type { Command } from "./api";
import "./public/conn-core.js";

export interface Row {
  at: number; // ms
  machine: string;
  kind: "peer" | "self"; // a machine in compute.host_ssh, or this one
  n: number; // probes this row holds (1, or a 5-minute row's count)
  ok_n: number; // of them answered (peer: ssh ran; self: network up)
  ssh_ms: number | null; // the ssh round: connect, auth and `true` (mean over the answered ones)
  ts_ms: number | null; // the tailscale ping (mean over the answered ones)
  ts_n: number; // tailscale pings tried (0: no tailscale for this machine)
  relay_n: number; // of them relayed (DERP, a peer relay)
  relay: string | null; // the relay named, e.g. DERP(sin)
  error: string | null; // why not (the most common, in a 5-minute row)
  gateway_ms: number | null; // self: the gateway's ping
  internet_ms: number | null; // self: health.conn_internet's ping
  note: string | null; // self: "start" on a new board process's first row
  span_s: number; // 0 one probe; 300 a 5-minute row
}

interface Core {
  periods(rows: Row[], self: Row[], probeS: number, now?: number | null): Period[];
  summary(ps: Period[], from: number, now: number): Summary;
  svg(rows: Row[], ps: Period[], from: number, to: number, o?: { width?: number; height?: number; label?: string; probeS?: number }): string;
  healthLine(machine: string, s: Summary, windowMs: number, now: number): { state: string; text: string } | null;
  dur(ms: number): string;
  md(t: number): string;
}
export interface Period { kind: "outage" | "relayed" | "asleep"; start: number; end: number | null; cause: string; detail: string | null; length_ms?: number; samples?: number; approx?: boolean }
export interface Summary { drops: number; longest_ms: number; down_since: number | null; down_cause: string | null; relayed_ms: number; asleep_ms: number; causes: Record<string, number> }
export const ConnCore = (globalThis as unknown as { ConnCore: Core }).ConnCore;

const BUCKET_MS = 300_000;
export const here = () => hostname().split(".")[0];

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS conn_samples (at INTEGER NOT NULL, machine TEXT NOT NULL, kind TEXT NOT NULL,
    n INTEGER NOT NULL DEFAULT 1, ok_n INTEGER NOT NULL, ssh_ms REAL, ts_ms REAL, ts_n INTEGER NOT NULL DEFAULT 0,
    relay_n INTEGER NOT NULL DEFAULT 0, relay TEXT, error TEXT, gateway_ms REAL, internet_ms REAL, note TEXT,
    span_s INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS conn_samples_machine_at ON conn_samples (machine, at);`);
}

const COLS = ["at", "machine", "kind", "n", "ok_n", "ssh_ms", "ts_ms", "ts_n", "relay_n", "relay", "error", "gateway_ms", "internet_ms", "note", "span_s"] as const;
export function insert(db: Database, rows: Row[]) {
  ensure(db);
  const q = db.prepare(`INSERT INTO conn_samples (${COLS.join(", ")}) VALUES (${COLS.map(() => "?").join(", ")})`);
  db.transaction(() => { for (const r of rows) q.run(...COLS.map((c) => (r as any)[c] ?? null)); })();
}

// ---- running a probe ----

/** One command's outcome: its exit code (null: killed at the deadline), stdout, stderr and how long it took. */
export type Spawn = (argv: string[], timeoutMs: number) => Promise<{ code: number | null; out: string; err: string; ms: number }>;
export const spawn: Spawn = async (argv, timeoutMs) => {
  const t0 = performance.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
    let killed = false;
    timer = setTimeout(() => { killed = true; p.kill(); }, timeoutMs);
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code: killed ? null : code, out, err, ms: performance.now() - t0 };
  } catch (e) {
    return { code: -1, out: "", err: String((e as Error).message ?? e), ms: performance.now() - t0 };
  } finally { clearTimeout(timer); }
};
const NICE = ["nice", "-n", "10"];

export interface Settings { probeS: number; timeoutS: number; keepD: number; rawH: number; tailscale: string[] | null; tsNames: Record<string, string>; internet: string }
export function settings(db: Database): Settings {
  const g = <T>(k: string, d: T): T => { try { return (getSetting(db, k) as T) ?? d; } catch { return d; } };
  return { probeS: Number(g("health.conn_probe_s", 30)), timeoutS: Number(g("health.conn_timeout_s", 6)), keepD: Number(g("health.conn_keep_d", 14)), rawH: Number(g("health.conn_raw_h", 24)),
    tailscale: g<string[] | null>("health.conn_tailscale", ["tailscale"]), tsNames: g<Record<string, string>>("health.conn_tailscale_names", {}), internet: String(g("health.conn_internet", "1.1.1.1") ?? "").trim() };
}

export interface Target { machine: string; ssh: string[]; target: string }
/**
 * Each machine in compute.host_ssh and the ssh that probes it: compute.host_probe with a fresh handshake every time
 * (no shared master: a master that outlives a drop would hide it) and the probe's own ConnectTimeout, put first so
 * it wins (ssh keeps the first value of an option), then the target and `true`.
 */
export function targets(s: Pick<Settings, "timeoutS">, cfg: Pick<typeof CONFIG, "hostProbe" | "hostSsh"> = CONFIG): Target[] {
  const probe = cfg.hostProbe;
  if (!probe?.length) return [];
  return Object.entries(cfg.hostSsh ?? {}).filter(([m]) => m.toLowerCase() !== here().toLowerCase()).map(([machine, target]) => {
    const has = (o: string) => probe.some((a) => a.toLowerCase().startsWith(`${o.toLowerCase()}=`));
    const ssh = basename(probe[0]) === "ssh"
      ? [probe[0], "-o", `ConnectTimeout=${s.timeoutS}`, "-o", "ControlMaster=no", "-o", "ControlPath=none", ...(has("BatchMode") ? [] : ["-o", "BatchMode=yes"]), ...probe.slice(1), target, "true"]
      : [...probe, target, "true"];
    return { machine, target, ssh: [...NICE, ...ssh] };
  });
}

/** ssh's stderr in a few words. */
export function sshError(err: string, code: number | null, timeoutS: number): string {
  if (code == null) return `no answer in ${timeoutS + 4} s`;
  const e = err.toLowerCase();
  if (/timed out|timeout/.test(e)) return "connect timeout";
  if (/refused/.test(e)) return "connection refused";
  if (/could not resolve|name or service not known|nodename nor servname/.test(e)) return "name not resolved";
  if (/reset by peer|connection reset/.test(e)) return "connection reset";
  if (/no route to host|network is unreachable/.test(e)) return "no route to host";
  if (/permission denied|authentication/.test(e)) return "auth refused";
  if (/host key verification/.test(e)) return "host key refused";
  const line = err.trim().split("\n").pop()?.trim();
  return line ? line.slice(0, 80) : `ssh exited ${code}`;
}

/** A tailscale ping's answer: its time and path, or null when tailscale does not know the machine (not counted). */
export function parsePing(out: string, err: string): { ms: number | null; relay: string | null } | null {
  const m = /pong from \S+ \([^)]*\) via (\S+?) in ([\d.]+)(µs|us|ms|s)\b/.exec(out);
  if (m) {
    const ms = Number(m[2]) * ({ "µs": 0.001, us: 0.001, ms: 1, s: 1000 } as Record<string, number>)[m[3]];
    return { ms, relay: /^(DERP|peer-relay)/i.test(m[1]) ? m[1] : null };
  }
  if (/no matching peer|unknown peer|invalid|not found|failed to connect to local tailscaled|is tailscale running|not running/i.test(`${out}\n${err}`)) return null;
  return { ms: null, relay: null }; // asked and no answer
}

/** The tailscale name of each target: the setting, else its ssh HostName (ssh -G reads the config only), kept an hour. */
const tsName = new Map<string, { name: string | null; at: number }>();
async function tailscaleName(t: Target, s: Settings, run: Spawn, now: number): Promise<string | null> {
  if (s.tsNames[t.machine]) return s.tsNames[t.machine];
  const c = tsName.get(t.target);
  if (c && now - c.at < 3_600_000) return c.name;
  const r = await run(["ssh", "-G", t.target], 5000);
  const name = r.code === 0 ? /^hostname\s+(\S+)/m.exec(r.out)?.[1] ?? null : null;
  tsName.set(t.target, { name, at: now });
  return name;
}

const pingArgv = (addr: string, s: number) => [...NICE, "ping", "-n", "-c", "1", process.platform === "darwin" ? "-t" : "-w", String(s), addr];
const pingMs = (out: string) => { const m = /time[=<]\s*([\d.]+)\s*ms/.exec(out); return m ? Number(m[1]) : null; };

/** One machine: the ssh round and the tailscale ping, at once. */
export async function probePeer(t: Target, s: Settings, run: Spawn, now: number): Promise<Row> {
  const name = s.tailscale?.length ? await tailscaleName(t, s, run, now) : null;
  const [ssh, ts] = await Promise.all([
    run(t.ssh, (s.timeoutS + 4) * 1000),
    name ? run([...NICE, ...s.tailscale!, "ping", "-c", "1", "--timeout", `${s.timeoutS}s`, name], (s.timeoutS + 3) * 1000) : Promise.resolve(null),
  ]);
  const ping = ts ? parsePing(ts.out, ts.err) : null;
  const ok = ssh.code === 0;
  return { at: now, machine: t.machine, kind: "peer", n: 1, ok_n: ok ? 1 : 0, ssh_ms: ok ? Math.round(ssh.ms) : null, ts_ms: ping?.ms != null ? Math.round(ping.ms * 10) / 10 : null,
    ts_n: ping ? 1 : 0, relay_n: ping?.relay ? 1 : 0, relay: ping?.relay ?? null, error: ok ? null : sshError(ssh.err, ssh.code, s.timeoutS),
    gateway_ms: null, internet_ms: null, note: null, span_s: 0 };
}

/** This machine: is there a default route, and do the gateway and health.conn_internet answer a ping. */
export async function probeSelf(s: Settings, run: Spawn, now: number, note: string | null = null): Promise<Row> {
  const route = await run(process.platform === "darwin" ? ["route", "-n", "get", "default"] : ["ip", "route", "show", "default"], 3000);
  const up = route.code === 0 && /\S/.test(route.out);
  const gw = up ? (/gateway:\s*(\S+)/.exec(route.out)?.[1] ?? /default via (\S+)/.exec(route.out)?.[1] ?? null) : null;
  const wait = Math.min(3, s.timeoutS);
  const [g, i] = await Promise.all([
    gw ? run(pingArgv(gw, wait), (wait + 2) * 1000) : Promise.resolve(null),
    up && s.internet ? run(pingArgv(s.internet, wait), (wait + 2) * 1000) : Promise.resolve(null),
  ]);
  const gwMs = g?.code === 0 ? pingMs(g.out) : null, inMs = i?.code === 0 ? pingMs(i.out) : null;
  const asked = !!g || !!i, ok = up && (!asked || gwMs != null || inMs != null);
  const error = !up ? "no default route" : !ok ? "gateway and internet silent" : i && inMs == null ? "internet silent" : null;
  return { at: now, machine: here(), kind: "self", n: 1, ok_n: ok ? 1 : 0, ssh_ms: null, ts_ms: null, ts_n: 0, relay_n: 0, relay: null, error,
    gateway_ms: gwMs, internet_ms: inMs, note, span_s: 0 };
}

// ---- retention ----

const mean = (xs: (number | null)[]) => { const v = xs.filter((x): x is number => x != null); return v.length ? Math.round((v.reduce((a, x) => a + x, 0) / v.length) * 10) / 10 : null; };
const most = (xs: (string | null)[]) => { const c = new Map<string, number>(); for (const x of xs) if (x) c.set(x, (c.get(x) ?? 0) + 1); return [...c.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null; };

/** Fold rows older than rawH into 5-minute rows (whole buckets only, so a bucket is folded once) and drop those past keepD. */
export function compact(db: Database, now: number, s: Pick<Settings, "rawH" | "keepD">) {
  ensure(db);
  const cut = Math.floor((now - s.rawH * 3_600_000) / BUCKET_MS) * BUCKET_MS;
  let folded = 0, dropped = 0;
  db.transaction(() => {
    dropped = db.run("DELETE FROM conn_samples WHERE at < ?", [now - s.keepD * 86_400_000]).changes;
    const raw = db.query<Row, [number]>("SELECT * FROM conn_samples WHERE span_s = 0 AND at < ? ORDER BY machine, kind, at").all(cut);
    const groups = new Map<string, Row[]>();
    for (const r of raw) { const k = `${r.machine}\u0000${r.kind}\u0000${r.at - (r.at % BUCKET_MS)}`; groups.set(k, [...(groups.get(k) ?? []), r]); }
    const out: Row[] = [];
    for (const rs of groups.values()) {
      const f = rs[0], ok = rs.filter((r) => r.ok_n > 0);
      out.push({ at: f.at - (f.at % BUCKET_MS), machine: f.machine, kind: f.kind, n: rs.reduce((a, r) => a + r.n, 0), ok_n: rs.reduce((a, r) => a + r.ok_n, 0),
        ssh_ms: mean(ok.map((r) => r.ssh_ms)), ts_ms: mean(rs.map((r) => r.ts_ms)), ts_n: rs.reduce((a, r) => a + r.ts_n, 0), relay_n: rs.reduce((a, r) => a + r.relay_n, 0),
        relay: most(rs.map((r) => r.relay)), error: most(rs.map((r) => r.error)), gateway_ms: mean(rs.map((r) => r.gateway_ms)), internet_ms: mean(rs.map((r) => r.internet_ms)),
        note: rs.some((r) => r.note === "start") ? "start" : null, span_s: BUCKET_MS / 1000 });
    }
    db.run("DELETE FROM conn_samples WHERE span_s = 0 AND at < ?", [cut]);
    insert(db, out);
    folded = raw.length;
  })();
  return { folded, dropped };
}

// ---- the loop ----

let timer: ReturnType<typeof setTimeout> | null = null;
let busy = false, started = false, lastCompact = 0, failing = false;
const down = new Map<string, number>(); // machine → when its drop began, for the log's one line per episode

/**
 * One pass: this machine and every target at once, the rows written, probe times recorded, a log line when a machine
 * drops and when it is back. Never throws. `note` marks a new process's first row.
 */
export async function pass(db: Database, o: { run?: Spawn; now?: number; targets?: Target[]; note?: string | null; log?: (s: string) => void } = {}): Promise<Row[]> {
  const s = settings(db), now = o.now ?? Date.now(), run = o.run ?? spawn, log = o.log ?? ((x: string) => console.log(x));
  const ts = o.targets ?? targets(s);
  if (!ts.length) return [];
  const rows = await Promise.all([probeSelf(s, run, now, o.note ?? null), ...ts.map((t) => probePeer(t, s, run, now))]);
  insert(db, rows);
  for (const r of rows) {
    probes.record({ kind: "connection", host: r.machine, at: now, ok: r.ok_n > 0, error: r.error, cadence_s: s.probeS, why: r.kind === "self" ? "this machine's network" : "ssh and tailscale ping", next_at: now + s.probeS * 1000 }, db);
    if (r.kind !== "peer") continue;
    const since = down.get(r.machine);
    if (!r.ok_n && since == null) { down.set(r.machine, now); log(`connection: ${r.machine} unreachable (${r.error})`); }
    else if (r.ok_n && since != null) { down.delete(r.machine); log(`connection: ${r.machine} back after ${ConnCore.dur(now - since)}`); }
  }
  if (now - lastCompact > 10 * 60_000) { lastCompact = now; compact(db, now, s); }
  return rows;
}

/**
 * One round of the loop: a pass when the probe is on and the last one is done, else the probe recorded as off and why.
 * A pass that throws is logged once when it starts failing and once when passes run again; the loop goes on either way.
 * Returns the ms to the next round (the setting is read again then).
 */
export async function round(db: Database, o: Parameters<typeof pass>[1] & { err?: (s: string, e?: unknown) => void } = {}): Promise<number> {
  const s = settings(db), err = o.err ?? ((x: string, e?: unknown) => console.error(x, e ?? "")), log = o.log ?? ((x: string) => console.log(x));
  const off = (why: string) => probes.record({ kind: "connection", host: here(), at: o.now ?? Date.now(), ok: true, error: null, cadence_s: null, why, next_at: null }, db);
  if (s.probeS <= 0) { off("off: health.conn_probe_s = 0"); return 60_000; }
  if (busy) return s.probeS * 1000;
  busy = true;
  try {
    if (!(o.targets ?? targets(s)).length) off("off: no machines (compute.host_ssh with compute.host_probe)");
    else await pass(db, { ...o, note: started ? null : "start" });
    started = true;
    if (failing) { failing = false; log("connection probe: passes run again"); }
  } catch (e) {
    if (!failing) { failing = true; err("connection probe: a pass failed; it runs again every round", e); }
  } finally { busy = false; }
  return s.probeS * 1000;
}

/** Start the loop (server.ts): a round now and then one every health.conn_probe_s, for as long as the board runs. */
export function startProbe(db: Database) {
  if (timer) return;
  const next = async () => { let ms = 30_000; try { ms = await round(db); } catch {} timer = setTimeout(next, ms); };
  timer = setTimeout(next, 3000);
}
export function stopProbe() { if (timer) clearTimeout(timer); timer = null; busy = false; started = false; lastCompact = 0; failing = false; down.clear(); tsName.clear(); }

// ---- reading it ----

/** "30m", "24h", "7d" → ms. */
export function windowMs(v: unknown): number {
  if (v == null || v === "") return 86_400_000;
  const m = /^(\d+)\s*([mhd])$/.exec(String(v).trim());
  if (!m || Number(m[1]) <= 0) throw new BoardError(`since must be like 90m, 24h or 7d; got "${v}"`, "invalid", "e.g. --since 24h");
  return Math.min(Number(m[1]) * { m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as "m" | "h" | "d"], 90 * 86_400_000);
}

export interface MachineView { machine: string; last: Row | null; summary: Summary; line: { state: string; text: string } | null; href: string; periods: Period[]; svg?: string }
export interface View { probe_s: number; here: string; from: number; now: number; since_ms: number; machines: MachineView[]; self: { last: Row | null; asleep: Period[] } }

const read = (db: Database, sql: string, ...args: (string | number)[]) => { try { ensure(db); } catch {} try { return db.query<Row, any>(sql).all(...args); } catch { return []; } };

/** Every machine (or one) over the window: its drops with causes, the summary, the Health line and, with graph, the SVG. */
export function view(db: Database, o: { machine?: string; since?: string; now?: number; graph?: boolean; width?: number; cfg?: Pick<typeof CONFIG, "hostSsh"> } = {}): View {
  const s = settings(db), now = o.now ?? Date.now(), span = windowMs(o.since), from = now - span;
  const self = read(db, "SELECT * FROM conn_samples WHERE kind = 'self' AND at >= ? ORDER BY at", from - 15 * 60_000);
  const seen = read(db, "SELECT DISTINCT machine FROM conn_samples WHERE kind = 'peer' AND at >= ?", from).map((r) => r.machine);
  const names = [...new Set([...Object.keys((o.cfg ?? CONFIG).hostSsh ?? {}).filter((m) => m.toLowerCase() !== here().toLowerCase()), ...seen])];
  const want = o.machine ? names.filter((m) => m.toLowerCase() === o.machine!.toLowerCase()) : names;
  if (o.machine && !want.length) throw new BoardError(`no connection rows for "${o.machine}"`, "not_found", `one of: ${names.join(", ") || "(none: set compute.host_ssh and compute.host_probe)"}`);
  const asleep = ConnCore.periods([], self, s.probeS, now).filter((p) => (p.end ?? now) >= from);
  const machines = want.map((machine): MachineView => {
    const rows = read(db, "SELECT * FROM conn_samples WHERE machine = ? AND kind = 'peer' AND at >= ? ORDER BY at", machine, from);
    const periods = ConnCore.periods(rows, self, s.probeS, now).filter((p) => (p.end ?? now) >= from);
    const summary = ConnCore.summary(periods, from, now);
    const out: MachineView = { machine, last: rows[rows.length - 1] ?? null, summary, line: ConnCore.healthLine(machine, summary, span, now), href: `/fleet/resources?m=${encodeURIComponent(machine)}#connection`, periods };
    if (o.graph) out.svg = ConnCore.svg(rows, periods, from, now, { probeS: s.probeS, width: o.width, label: `${machine}: connection over ${ConnCore.dur(span)}` });
    return out;
  });
  return { probe_s: s.probeS, here: here(), from, now, since_ms: span, machines, self: { last: self[self.length - 1] ?? null, asleep } };
}

const fmtMs = (v: number | null) => (v == null ? "–" : v >= 1000 ? `${(v / 1000).toFixed(1)} s` : `${Math.round(v)} ms`);
/** The CLI's text: one line per machine, its drops under it, then this machine's line. */
export function text(v: View): string {
  const span = ConnCore.dur(v.since_ms), out: string[] = [];
  if (!v.machines.length) return "no machines probed (set compute.host_ssh and compute.host_probe; health.conn_probe_s > 0)";
  for (const m of v.machines) {
    const l = m.last, s = m.summary;
    const now = !l ? "no probe yet" : l.ok_n ? `up · ssh ${fmtMs(l.ssh_ms)}` : `DOWN (${l.error})`;
    const ts = l?.ts_n ? ` · tailscale ${fmtMs(l.ts_ms)} ${l.relay_n ? `relayed ${l.relay ?? ""}`.trim() : l.ts_ms != null ? "direct" : "no answer"}` : "";
    const causes = Object.entries(s.causes).map(([c, n]) => `${n} ${c}`).join(", ");
    out.push(`${m.machine}: ${now}${ts} · ${s.drops} drop${s.drops === 1 ? "" : "s"} in ${span}${s.drops ? `, longest ${ConnCore.dur(s.longest_ms)} (${causes})` : ""}${s.relayed_ms ? ` · relayed ${ConnCore.dur(s.relayed_ms)}` : ""}`);
    for (const p of m.periods.filter((x) => x.kind !== "asleep").slice(-12))
      out.push(`  ${ConnCore.md(p.start)}  ${(p.end == null ? "ongoing" : ConnCore.dur(p.length_ms ?? 0)).padEnd(8)} ${p.kind === "relayed" ? "relayed (up)" : p.cause}${p.detail ? `: ${p.detail}` : ""}${p.approx ? " (from 5-minute rows)" : ""}`);
  }
  const me = v.self.last, sleep = v.self.asleep.reduce((a, p) => a + ((p.end ?? v.now) - Math.max(p.start, v.from)), 0);
  out.push(`${v.here} (this machine): ${!me ? "no probe yet" : me.ok_n ? `network up · gateway ${fmtMs(me.gateway_ms)} · internet ${fmtMs(me.internet_ms)}` : `OFFLINE (${me.error})`}${v.self.asleep.length ? ` · not probing ${v.self.asleep.length} time${v.self.asleep.length === 1 ? "" : "s"}, ${ConnCore.dur(sleep)} (asleep or board off; not outages)` : ""}`);
  return out.join("\n");
}

export const COMMANDS: Command[] = [
  {
    name: "health.connection", tool: "health_connection", positional: ["machine"],
    summary: "Connection health per machine (compute.host_ssh), from the probe every health.conn_probe_s: up or down now, ssh and tailscale ping times, direct or relayed, and each drop in the window with its start, length and likely cause (laptop offline, relayed, host unreachable); this machine's own sleep gaps are listed apart and never count as drops. Read-only.",
    props: { machine: { type: "string", description: "one machine" }, since: { type: "string", description: "the window: 90m, 24h (default), 7d" } },
    run: (db, a) => { const v = view(db, { machine: a.machine, since: a.since }); return { ...v, compact: text(v) }; },
  },
];

/** GET /api/connection[?machine=&since=24h&graph=1&summary=1]: the view; summary keeps only each machine's line and counts. */
export async function handle(db: Database, url: URL, _req: Request): Promise<Response | null> {
  if (url.pathname !== "/api/connection") return null;
  const q = url.searchParams;
  try {
    const v = view(db, { machine: q.get("machine") ?? undefined, since: q.get("since") ?? undefined, graph: q.get("graph") === "1", width: Number(q.get("width")) || undefined });
    if (q.get("summary") === "1") return Response.json({ probe_s: v.probe_s, since_ms: v.since_ms, machines: v.machines.map(({ machine, summary, line, href, last }) => ({ machine, summary, line, href, up: last ? last.ok_n > 0 : null })) });
    return Response.json(v);
  } catch (e) {
    return Response.json({ error: e instanceof BoardError ? e.message : String(e) }, { status: 400 });
  }
}
