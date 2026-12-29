// Stats page: server side. COMMANDS join the registry (CLI, MCP and /api/op); handle() serves /api/stats.
//
// Token usage comes from Claude Code transcripts (<claudeDir>/projects/<project>/<session>.jsonl, and
// <session>/subagents/agent-<id>.jsonl for subagents, which count toward their parent session).
// From each assistant line we take message.usage, the message id (to drop repeated lines of one
// response), timestamp, isSidechain and type, by plain string search; message text is never parsed or kept.
// Scans are incremental: per-file byte offsets plus hourly per-session aggregates live in board.db.
import type { Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { basename, resolve } from "node:path";
import type { Command } from "./api";
import { CONFIG } from "./config";
import { liveSessions } from "./importer";
import { tagsOf } from "./store";
import { FILTER_PROPS, fromFlags, keep, paneFacts, parse, serialize, windowSeconds, type FilterState } from "./filter";
import { projectIndex } from "./projects";

// ---- options ----

export interface StatsOpts {
  claudeDir: string;
  dataDir: string;
  backfillDays: number;
  runDirs: string[];
  /** Live surface → session map (the importer's); optional. */
  live?: Map<string, { sessionId: string }>;
  now?: number; // epoch seconds, for tests
}

export const defaultOpts = (db?: Database): StatsOpts => ({
  claudeDir: CONFIG.claudeDir, dataDir: CONFIG.dataDir, backfillDays: CONFIG.statsBackfillDays, runDirs: CONFIG.runDirs, live: db ? liveSessions(db) : undefined,
});

const nowOf = (o: StatsOpts) => o.now ?? Math.floor(Date.now() / 1000);

/** A call that writes at least this many cache tokens reloaded the context. */
export const RELOAD_TOKENS = 200_000;
/** Weighted cost: output ×5, input ×1, cache write ×1.25, cache read ×0.1. */
export const WEIGHTS = { output: 5, input: 1, cache_write: 1.25, cache_read: 0.1 } as const;

// ---- schema ----

const ready = new WeakSet<Database>();
export function ensureSchema(db: Database) {
  if (ready.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS stats_files (
      path TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      agent_id TEXT NOT NULL DEFAULT '',
      offset INTEGER NOT NULL DEFAULT 0,
      mtime INTEGER NOT NULL DEFAULT 0,
      last_msg TEXT NOT NULL DEFAULT '',
      last_usage TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS stats_hourly (
      session_id TEXT NOT NULL,
      hour INTEGER NOT NULL,
      calls INTEGER NOT NULL DEFAULT 0,
      sub_calls INTEGER NOT NULL DEFAULT 0,
      input INTEGER NOT NULL DEFAULT 0,
      output INTEGER NOT NULL DEFAULT 0,
      cache_write INTEGER NOT NULL DEFAULT 0,
      cache_read INTEGER NOT NULL DEFAULT 0,
      reloads INTEGER NOT NULL DEFAULT 0,
      peak_ctx INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (session_id, hour)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS stats_hourly_hour ON stats_hourly (hour);
    CREATE TABLE IF NOT EXISTS stats_reloads (
      session_id TEXT NOT NULL,
      agent_id TEXT NOT NULL DEFAULT '',
      at INTEGER NOT NULL,
      size INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS stats_reloads_at ON stats_reloads (at);
    CREATE TABLE IF NOT EXISTS stats_sessions (
      session_id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      source TEXT NOT NULL,
      at INTEGER NOT NULL
    );
  `);
  ready.add(db);
}

// ---- transcript scan ----

interface Call { id: string; at: number; side: boolean; input: number; output: number; cw: number; cr: number }
type Agg = { calls: number; sub_calls: number; input: number; output: number; cache_write: number; cache_read: number; reloads: number; peak_ctx: number };
const zero = (): Agg => ({ calls: 0, sub_calls: 0, input: 0, output: 0, cache_write: 0, cache_read: 0, reloads: 0, peak_ctx: 0 });

function strAfter(l: string, key: string, last = false): string | null {
  const i = last ? l.lastIndexOf(key) : l.indexOf(key);
  if (i < 0) return null;
  const s = i + key.length;
  const e = l.indexOf('"', s);
  return e < 0 ? null : l.slice(s, e);
}

const USAGE = '"usage":{';

/** One transcript line → a call, or null. Reads only usage, message id, timestamp, isSidechain and type. */
export function parseCall(l: string): Call | null {
  if (!l.includes('"type":"assistant"')) return null;
  const u0 = l.lastIndexOf(USAGE); // message.usage follows the content; quotes inside text are escaped
  if (u0 < 0) return null;
  let depth = 0, j = u0 + USAGE.length - 1;
  for (; j < l.length; j++) {
    const c = l.charCodeAt(j);
    if (c === 123) depth++;
    else if (c === 125 && --depth === 0) break;
  }
  let u: any;
  try { u = JSON.parse(l.slice(u0 + USAGE.length - 1, j + 1)); } catch { return null; }
  const input = u.input_tokens ?? 0, output = u.output_tokens ?? 0, cw = u.cache_creation_input_tokens ?? 0, cr = u.cache_read_input_tokens ?? 0;
  if (!(input + output + cw + cr)) return null;
  const ts = strAfter(l, '"timestamp":"', true);
  const at = ts ? Math.floor(Date.parse(ts) / 1000) : NaN;
  if (!Number.isFinite(at)) return null;
  return { id: strAfter(l, '"id":"msg_') ?? "", at, side: l.includes('"isSidechain":true'), input, output, cw, cr };
}

interface FileRow { path: string; session_id: string; agent_id: string; offset: number; mtime: number; last_msg: string; last_usage: string }

/** Every transcript: [path, session id, agent id ("" for the main chain)]. */
export function transcripts(projects: string): [string, string, string][] {
  const out: [string, string, string][] = [];
  if (!existsSync(projects)) return out;
  for (const p of readdirSync(projects, { withFileTypes: true })) {
    if (!p.isDirectory()) continue;
    const pdir = `${projects}/${p.name}`;
    for (const e of readdirSync(pdir, { withFileTypes: true })) {
      if (e.isFile() && e.name.endsWith(".jsonl")) out.push([`${pdir}/${e.name}`, e.name.slice(0, -6), ""]);
      else if (e.isDirectory()) {
        const sub = `${pdir}/${e.name}/subagents`;
        let names: string[];
        try { names = readdirSync(sub); } catch { continue; }
        for (const f of names) if (f.endsWith(".jsonl")) out.push([`${sub}/${f}`, e.name, f.slice(0, -6).replace(/^agent-/, "")]);
      }
    }
  }
  return out;
}

const CHUNK = 8 << 20;

/** Calls in bytes [from, size) of a file, up to the last complete line; `end` is the byte after it. */
function readCalls(path: string, from: number, size: number) {
  const calls: Call[] = [];
  const fd = openSync(path, "r");
  let pos = from;
  let carry = Buffer.alloc(0);
  try {
    while (pos < size) {
      const n = Math.min(CHUNK, size - pos);
      const buf = Buffer.allocUnsafe(n);
      const got = readSync(fd, buf, 0, n, pos);
      if (got <= 0) break;
      pos += got;
      const all = carry.length ? Buffer.concat([carry, buf.subarray(0, got)]) : buf.subarray(0, got);
      const nl = all.lastIndexOf(10);
      if (nl < 0) { carry = Buffer.from(all); continue; }
      const text = all.toString("utf8", 0, nl);
      carry = Buffer.from(all.subarray(nl + 1));
      // Jump between usage keys rather than walking every line.
      for (let u = text.indexOf(USAGE); u >= 0; ) {
        const s = text.lastIndexOf("\n", u) + 1;
        let e = text.indexOf("\n", u);
        if (e < 0) e = text.length;
        const c = parseCall(text.slice(s, e));
        if (c) calls.push(c);
        u = text.indexOf(USAGE, e);
      }
    }
  } finally {
    closeSync(fd);
  }
  return { calls, end: pos - carry.length };
}

export interface RefreshResult { files: number; changed: number; bytes: number; calls: number; ms: number }

/** Bring the hourly aggregates up to date. Cheap when nothing changed: one readdir pass and a stat per file. */
export function refresh(db: Database, o: StatsOpts = defaultOpts(db)): RefreshResult {
  ensureSchema(db);
  const t0 = performance.now();
  mapSessions(db, o);
  const known = new Map(db.query<FileRow, []>("SELECT * FROM stats_files").all().map((r) => [r.path, r]));
  const cutoff = nowOf(o) - o.backfillDays * 86400;
  const r: RefreshResult = { files: 0, changed: 0, bytes: 0, calls: 0, ms: 0 };
  const putFile = db.query(`INSERT INTO stats_files (path, session_id, agent_id, offset, mtime, last_msg, last_usage) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(path) DO UPDATE SET offset = excluded.offset, mtime = excluded.mtime, last_msg = excluded.last_msg, last_usage = excluded.last_usage`);
  const getOff = db.query<{ offset: number }, [string]>("SELECT offset FROM stats_files WHERE path = ?");
  const addHour = db.query(`INSERT INTO stats_hourly (session_id, hour, calls, sub_calls, input, output, cache_write, cache_read, reloads, peak_ctx)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id, hour) DO UPDATE SET
    calls = calls + excluded.calls, sub_calls = sub_calls + excluded.sub_calls, input = input + excluded.input, output = output + excluded.output,
    cache_write = cache_write + excluded.cache_write, cache_read = cache_read + excluded.cache_read, reloads = reloads + excluded.reloads,
    peak_ctx = MAX(peak_ctx, excluded.peak_ctx)`);
  const addReload = db.query("INSERT INTO stats_reloads (session_id, agent_id, at, size) VALUES (?, ?, ?, ?)");

  for (const [path, sid, agent] of transcripts(`${o.claudeDir}/projects`)) {
    r.files++;
    let st;
    try { st = statSync(path); } catch { continue; }
    const size = st.size, mtime = Math.floor(st.mtimeMs / 1000);
    const cur = known.get(path);
    if (cur && cur.offset === size) continue;
    if (!cur && mtime < cutoff) { putFile.run(path, sid, agent, size, mtime, "", ""); continue; } // first scan: too old to matter
    if (cur && cur.offset > size) { putFile.run(path, sid, agent, size, mtime, cur.last_msg, cur.last_usage); continue; } // shrunk: resume at its end
    const from = cur?.offset ?? 0;
    const { calls, end } = readCalls(path, from, size);
    if (end === from) continue;
    // Fold calls into hourly buckets. Repeated lines of one response (same message id) replace the
    // previous one: only the difference is added, so the response counts once.
    const hours = new Map<number, Agg>();
    const reloads: [number, number][] = [];
    let lastMsg = cur?.last_msg ?? "";
    let last: Pick<Call, "input" | "output" | "cw" | "cr"> | null = cur?.last_usage ? JSON.parse(cur.last_usage) : null;
    for (const c of calls) {
      const h = c.at - (c.at % 3600);
      const a = hours.get(h) ?? zero();
      hours.set(h, a);
      const p = c.id && c.id === lastMsg && last ? last : null;
      const q = p ?? { input: 0, output: 0, cw: 0, cr: 0 };
      if (!p) { a.calls++; if (c.side || agent) a.sub_calls++; }
      a.input += c.input - q.input;
      a.output += c.output - q.output;
      a.cache_write += c.cw - q.cw;
      a.cache_read += c.cr - q.cr;
      a.peak_ctx = Math.max(a.peak_ctx, c.input + c.cr + c.cw);
      if (c.cw >= RELOAD_TOKENS && q.cw < RELOAD_TOKENS) { a.reloads++; reloads.push([c.at, c.cw]); }
      lastMsg = c.id;
      last = c;
    }
    const lu = last ? JSON.stringify({ input: last.input, output: last.output, cw: last.cw, cr: last.cr }) : "";
    const wrote = db.transaction(() => {
      if ((getOff.get(path)?.offset ?? null) !== (cur?.offset ?? null)) return false; // another process got here first
      for (const [h, a] of hours) addHour.run(sid, h, a.calls, a.sub_calls, a.input, a.output, a.cache_write, a.cache_read, a.reloads, a.peak_ctx);
      for (const [at, n] of reloads) addReload.run(sid, agent, at, n);
      putFile.run(path, sid, agent, end, mtime, lastMsg, lu);
      return true;
    }).immediate();
    if (wrote) { r.changed++; r.bytes += end - from; r.calls += calls.length; }
  }
  r.ms = Math.round(performance.now() - t0);
  return r;
}

/**
 * Session → pane name. A live pane's surface (the importer's map) is exact; otherwise the session file's
 * name, which counts only while a pane of that name is in the panes table. Rows outlive the session.
 */
export function mapSessions(db: Database, o: StatsOpts) {
  ensureSchema(db);
  const now = nowOf(o);
  const put = db.query(`INSERT INTO stats_sessions (session_id, name, source, at) VALUES (?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET name = excluded.name, source = excluded.source, at = excluded.at
    WHERE (stats_sessions.source != 'surface' OR excluded.source = 'surface') AND stats_sessions.name != excluded.name`);
  const bySurface = db.query<{ name: string }, [string]>("SELECT name FROM panes WHERE surface = ?");
  const rows: [string, string, string][] = [];
  const sdir = `${o.claudeDir}/sessions`;
  for (const f of existsSync(sdir) ? readdirSync(sdir) : []) {
    if (!/^\d+\.json$/.test(f)) continue;
    try {
      const s = JSON.parse(readFileSync(`${sdir}/${f}`, "utf8"));
      if (s.sessionId && s.name) rows.push([String(s.sessionId), String(s.name), "name"]);
    } catch {}
  }
  for (const [surface, s] of o.live ?? []) {
    const p = s.sessionId && bySurface.get(surface);
    if (p) rows.push([s.sessionId, p.name, "surface"]);
  }
  if (rows.length) db.transaction(() => { for (const [sid, name, src] of rows) put.run(sid, name, src, now); })();
}

// ---- usage report ----

export type By = "item" | "table" | "pane" | "project";
export type Since = "24h" | "7d";
const SPAN: Record<Since, number> = { "24h": 86400, "7d": 7 * 86400 };

export interface UsageRow extends Agg {
  name: string;
  weighted: number;
  id?: number; // item rows
  owner?: string | null; // item rows; null = no owner pane, usage unknown ("–")
  table?: string;
  project?: string | null; // project rows: the project id; null = the panes in no project
  approx?: boolean; // item rows: the owner worked on other items over the same span, usage split evenly ("~")
  spend_usd?: number | null;
}

const weighted = (a: Agg) => Math.round(a.output * WEIGHTS.output + a.input * WEIGHTS.input + a.cache_write * WEIGHTS.cache_write + a.cache_read * WEIGHTS.cache_read);
const add = (a: Agg, b: Agg, f = 1) => {
  a.calls += b.calls * f; a.sub_calls += b.sub_calls * f; a.input += b.input * f; a.output += b.output * f;
  a.cache_write += b.cache_write * f; a.cache_read += b.cache_read * f; a.reloads += b.reloads * f; a.peak_ctx = Math.max(a.peak_ctx, b.peak_ctx);
};
const rounded = (a: Agg): Agg => ({
  calls: Math.round(a.calls), sub_calls: Math.round(a.sub_calls), input: Math.round(a.input), output: Math.round(a.output),
  cache_write: Math.round(a.cache_write), cache_read: Math.round(a.cache_read), reloads: Math.round(a.reloads), peak_ctx: a.peak_ctx,
});
const row = (name: string, a: Agg, extra: Partial<UsageRow> = {}): UsageRow => ({ name, ...rounded(a), weighted: weighted(a), ...extra });

const PANE_OF = "CASE WHEN p.name IS NOT NULL THEN p.name ELSE 'other' END";

/** Pane → hour → aggregate, for hours starting at or after `from`. Unmatched sessions are "other". */
function paneHours(db: Database, from: number) {
  const rows = db.query<Agg & { pane: string; hour: number }, [number]>(`
    SELECT ${PANE_OF} AS pane, h.hour, SUM(calls) calls, SUM(sub_calls) sub_calls, SUM(input) input, SUM(output) output,
      SUM(cache_write) cache_write, SUM(cache_read) cache_read, SUM(reloads) reloads, MAX(peak_ctx) peak_ctx
    FROM stats_hourly h LEFT JOIN stats_sessions s ON s.session_id = h.session_id LEFT JOIN panes p ON p.name = s.name
    WHERE h.hour >= ? GROUP BY pane, h.hour`).all(from);
  const out = new Map<string, Map<number, Agg>>();
  for (const { pane, hour, ...a } of rows) {
    if (!out.has(pane)) out.set(pane, new Map());
    out.get(pane)!.set(hour, a);
  }
  return out;
}

/** When each item stopped: its last done/gone event (else updated_at); null while open. */
function itemEnds(db: Database) {
  const ev = new Map(db.query<{ item_id: number; at: number }, []>(
    "SELECT item_id, MAX(at) at FROM events WHERE item_id > 0 AND (what LIKE 'marked done%' OR what LIKE 'done in %' OR what LIKE 'gone from %') GROUP BY item_id",
  ).all().map((r) => [r.item_id, r.at]));
  return (i: { id: number; status: string; updated_at: number }) => (i.status === "open" ? null : ev.get(i.id) ?? i.updated_at);
}

export function usageReport(db: Database, by: By, since: Since, o: StatsOpts = defaultOpts(db), limit = 25) {
  ensureSchema(db);
  const now = nowOf(o);
  const from = now - SPAN[since];
  const hours = paneHours(db, from - (from % 3600));
  const total = zero();
  for (const m of hours.values()) for (const a of m.values()) add(total, a);
  let rows: UsageRow[];
  if (by === "pane") {
    rows = [...hours].map(([pane, m]) => {
      const a = zero();
      for (const x of m.values()) add(a, x);
      return row(pane, a);
    });
  } else if (by === "table") {
    const tagged = db.query<{ pane: string; tname: string }, []>("SELECT p.name pane, t.name tname FROM panes p JOIN tables t ON t.id = p.table_id").all();
    const byTable = new Map<string, Agg>();
    for (const { pane, tname } of tagged) {
      const a = byTable.get(tname) ?? zero();
      byTable.set(tname, a);
      for (const x of hours.get(pane)?.values() ?? []) add(a, x);
    }
    rows = [...byTable].map(([t, a]) => row(t, a));
  } else if (by === "project") {
    // Per project: the sum of the panes in it now (projects.ts: tagged with its id, or owning or claiming an open
    // item in it). A pane in two projects counts in both; the panes in none (and unmatched sessions) are "no project".
    const panes = projectIndex(db).panes;
    const byProject = new Map<string | null, Agg>();
    for (const [pane, m] of hours) for (const p of panes[pane]?.length ? panes[pane] : [null]) {
      const a = byProject.get(p) ?? zero();
      byProject.set(p, a);
      for (const x of m.values()) add(a, x);
    }
    rows = [...byProject].map(([p, a]) => row(p ?? "no project", a, { project: p }));
  } else rows = itemRows(db, hours, from, now, o);
  const unknown = (x: UsageRow) => (x.owner === null ? 1 : 0);
  const loose = (x: UsageRow) => (x.project === null ? 1 : 0);
  rows.sort((a, b) => unknown(a) - unknown(b) || loose(a) - loose(b) || b.weighted - a.weighted || a.name.localeCompare(b.name));
  return { by, since, from, to: now, weights: WEIGHTS, reload_tokens: RELOAD_TOKENS, rows: rows.slice(0, limit), total: row("total", total) };
}

interface ItemLite { id: number; title: string; owner_pane: string; status: string; link: string; created_at: number; updated_at: number; table_name: string }

/**
 * Per item: the owner pane's usage between created_at and done (or now), within the window. In an hour
 * where the owner also had other items running, that hour's usage is split evenly by time overlap ("~").
 */
function itemRows(db: Database, hours: Map<string, Map<number, Agg>>, from: number, now: number, o: StatsOpts): UsageRow[] {
  const end = itemEnds(db);
  const items = db.query<ItemLite, [number]>(
    "SELECT i.id, i.title, i.owner_pane, i.status, i.link, i.created_at, i.updated_at, t.name table_name FROM live_items i JOIN tables t ON t.id = i.table_id WHERE i.status = 'open' OR i.updated_at >= ?",
  ).all(from);
  const spans = items.map((i) => ({ i, a: Math.max(i.created_at, from), b: end(i) ?? now }));
  const overlap = (s: { a: number; b: number }, h: number) => Math.max(0, Math.min(s.b, h + 3600) - Math.max(s.a, h)) / 3600;
  const byOwner = new Map<string, typeof spans>();
  for (const s of spans) if (s.i.owner_pane && s.b > s.a) byOwner.set(s.i.owner_pane, [...(byOwner.get(s.i.owner_pane) ?? []), s]);
  return spans.map((s) => {
    const { i } = s;
    const extra = { id: i.id, owner: i.owner_pane || null, table: i.table_name, spend_usd: spendFor(i.link, o) };
    if (!i.owner_pane) return { name: i.title, ...zero(), weighted: 0, ...extra, approx: false };
    const acc = zero();
    let approx = false;
    const peers = byOwner.get(i.owner_pane) ?? [];
    for (const [h, x] of hours.get(i.owner_pane) ?? []) {
      const f = overlap(s, h);
      if (!f) continue;
      const all = peers.reduce((n, p) => n + overlap(p, h), 0);
      if (all > f + 1e-9) approx = true;
      add(acc, x, f / Math.max(1, all));
    }
    return row(i.title, acc, { ...extra, approx });
  });
}

/** Weighted usage per pane per hour over the last 24 h (oldest first), for sparklines. */
export function sparklines(db: Database, o: StatsOpts = defaultOpts(db)) {
  ensureSchema(db);
  const now = nowOf(o);
  const h0 = now - (now % 3600) - 23 * 3600;
  return [...paneHours(db, h0)]
    .map(([pane, m]) => {
      const points = Array.from({ length: 24 }, (_, k) => { const a = m.get(h0 + k * 3600); return a ? weighted(a) : 0; });
      return { pane, total: points.reduce((s, x) => s + x, 0), points };
    })
    .sort((a, b) => b.total - a.total);
}

/** Largest single-call cache writes in the window. */
export function biggestReloads(db: Database, since: Since, o: StatsOpts = defaultOpts(db), limit = 15) {
  ensureSchema(db);
  return db.query<{ at: number; pane: string; size: number; subagent: number }, [number, number]>(`
    SELECT r.at, ${PANE_OF} AS pane, r.size, r.agent_id != '' AS subagent
    FROM stats_reloads r LEFT JOIN stats_sessions s ON s.session_id = r.session_id LEFT JOIN panes p ON p.name = s.name
    WHERE r.at >= ? ORDER BY r.size DESC, r.at DESC LIMIT ?`).all(nowOf(o) - SPAN[since], limit).map((r) => ({ ...r, subagent: !!r.subagent }));
}

// ---- eval spend ----

/**
 * "$" for an item whose link names an eval run dir, only from a spend.log already on this machine: in a
 * run dir of that name under one of the configured runDirs (data-dir relative), or in the dir the link
 * points at when that is inside the data dir. Anything else is null (shown "–").
 */
export function spendFor(link: string, o: StatsOpts): number | null {
  if (!link) return null;
  const path = link.replace(/^file:\/\//, "").replace(/[?#].*$/, "").replace(/\/+$/, "");
  const data = resolve(o.dataDir);
  const cands: string[] = [];
  if (path.startsWith("/")) {
    const p = resolve(path);
    if (p.startsWith(data + "/")) cands.push(`${p}/spend.log`);
  }
  const run = basename(path.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]+/i, "").replace(/^[^/:]+:/, ""));
  if (run && run !== "." && run !== "..") for (const d of o.runDirs) cands.push(`${data}/${d}/${run}/spend.log`);
  for (const f of cands) {
    if (!existsSync(f)) continue;
    try { return parseSpend(readFileSync(f, "utf8")); } catch {}
  }
  return null;
}

/**
 * spend.log: one entry per line, JSON or text. A line naming a total (total_usd / cumulative_usd keys,
 * or the word "total") gives the run total, and the last such line wins; otherwise per-line amounts
 * (usd / cost_usd / cost keys, or "$<n>") are summed.
 */
export function parseSpend(txt: string): number | null {
  let total: number | null = null, sum = 0, any = false;
  for (const l of txt.split("\n")) {
    const t = l.trim();
    if (!t) continue;
    if (t.startsWith("{")) {
      try {
        const j = JSON.parse(t);
        const tot = j.total_usd ?? j.cumulative_usd;
        const one = j.usd ?? j.cost_usd ?? j.cost;
        if (typeof tot === "number") total = tot;
        else if (typeof one === "number") { sum += one; any = true; }
        continue;
      } catch {}
    }
    const m = /total\D*?(\d+(?:\.\d+)?)/i.exec(t);
    if (m) { total = Number(m[1]); continue; }
    const d = /\$\s*(\d+(?:\.\d+)?)/.exec(t);
    if (d) { sum += Number(d[1]); any = true; }
  }
  return total ?? (any ? Math.round(sum * 100) / 100 : null);
}

// ---- other statistics (board.db only) ----

const dayKey = (t: number) => {
  const d = new Date(t * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const pct = (xs: number[], p: number) => (xs.length ? xs[Math.min(xs.length - 1, Math.floor(p * xs.length))] : null);

export function activity(db: Database, since: Since, o: StatsOpts = defaultOpts(db), days = 14) {
  const now = nowOf(o);
  const from = now - SPAN[since];
  const end = itemEnds(db);
  const items = db.query<{ id: number; kind: string; needs_you: number; status: string; table_id: number; created_at: number; updated_at: number }, []>(
    "SELECT id, kind, needs_you, status, table_id, created_at, updated_at FROM items",
  ).all();
  const tables = new Map(db.query<{ id: number; name: string; parked: number }, []>("SELECT id, name, parked FROM tables").all().map((t) => [t.id, t]));

  // Items opened and closed per day (closed = done, or gone from its source), oldest first.
  const perDay = new Map<string, { day: string; opened: number; closed: number; prs_left: number }>();
  for (let k = days - 1; k >= 0; k--) { const d = dayKey(now - k * 86400); perDay.set(d, { day: d, opened: 0, closed: 0, prs_left: 0 }); }
  for (const i of items) {
    const o_ = perDay.get(dayKey(i.created_at));
    if (o_) o_.opened++;
    const e = end(i);
    const c = e === null ? undefined : perDay.get(dayKey(e));
    if (c) c.closed++;
  }

  // PRs leaving the open list per day: merged or closed (the PR cache does not say which).
  const prLeft = db.query<{ at: number }, [number]>(`
    SELECT MAX(e.at) at FROM events e JOIN items i ON i.id = e.item_id
    WHERE i.kind = 'pr' AND i.status != 'open' AND (e.what LIKE 'gone from %' OR e.what LIKE 'marked done%' OR e.what LIKE 'done in %')
    GROUP BY e.item_id HAVING MAX(e.at) >= ?`).all(now - days * 86400);
  for (const p of prLeft) { const d = perDay.get(dayKey(p.at)); if (d) d.prs_left++; }

  // Time in needs-you (created → done) for needs-you items closed in the window, and those still waiting.
  const waits: number[] = [];
  let waiting = 0, oldest: number | null = null;
  for (const i of items) {
    if (!i.needs_you && i.kind !== "needs-you") continue;
    const e = end(i);
    if (e === null) { waiting++; oldest = Math.max(oldest ?? 0, now - i.created_at); }
    else if (e >= from) waits.push(Math.max(0, e - i.created_at));
  }
  waits.sort((a, b) => a - b);

  // Per-table throughput in the window.
  const tp = new Map<number, { table: string; parked: boolean; opened: number; closed: number; open_now: number }>();
  for (const i of items) {
    if (!tp.has(i.table_id)) { const t = tables.get(i.table_id); tp.set(i.table_id, { table: t?.name ?? "?", parked: !!t?.parked, opened: 0, closed: 0, open_now: 0 }); }
    const t = tp.get(i.table_id)!;
    if (i.created_at >= from) t.opened++;
    const e = end(i);
    if (e !== null && e >= from) t.closed++;
    if (i.status === "open") t.open_now++;
  }

  return {
    since,
    per_day: [...perDay.values()],
    needs_you: { closed: waits.length, median_s: pct(waits, 0.5), p90_s: pct(waits, 0.9), max_s: waits.at(-1) ?? null, waiting, oldest_waiting_s: oldest },
    tables: [...tp.values()].filter((t) => t.opened || t.closed || t.open_now).sort((a, b) => b.closed - a.closed || b.opened - a.opened || a.table.localeCompare(b.table)),
  };
}

// ---- command and route ----

const asBy = (v: unknown): By => (v === "item" || v === "table" || v === "pane" || v === "project" ? v : "pane");
const asSince = (v: unknown): Since => (v === "7d" ? "7d" : "24h");

/** Everything the page shows, in one payload. */
/** Each row with the facts the shared filter needs: its kind, and the tags and states of its pane or item. */
function withFacts(db: Database, by: By, rows: UsageRow[]) {
  const pf = paneFacts(db);
  const runState = new Map(db.query<{ id: number; run_state: string }, []>("SELECT id, run_state FROM items").all().map((r) => [r.id, r.run_state]));
  return rows.map((r) => by === "table" ? { ...r, kind: "table" as const }
    : by === "project" ? { ...r, kind: "project" as const }
    : by === "item" ? { ...r, kind: "item" as const, tags: r.id !== undefined ? tagsOf(db, r.id) : [], run_state: r.id !== undefined ? runState.get(r.id) ?? null : null, pane_states: pf(r.owner).pane_states }
    : { ...r, kind: "pane" as const, ...pf(r.name) });
}

/** The stats window from the shared filter's since: up to a day is 24h, longer is 7d. */
export function windowOf(st: FilterState): Since {
  const w = windowSeconds(st.since);
  return w > 86400 ? "7d" : "24h";
}

/** The page's data, unfiltered (the page applies the shared filter); its window follows the filter's since. */
export function pagePayload(db: Database, by: By, since: Since, o: StatsOpts = defaultOpts(db), scan: RefreshResult | null = null) {
  const usage = usageReport(db, by, since, o, 200);
  const pf = paneFacts(db);
  return {
    scan, usage: { ...usage, rows: withFacts(db, by, usage.rows) },
    sparklines: sparklines(db, o).map((x: any) => ({ ...x, kind: "pane", ...pf(x.pane) })),
    reloads: biggestReloads(db, since, o).map((x: any) => ({ ...x, kind: "pane", ...pf(x.pane) })),
    activity: activity(db, since, o),
  };
}

export const COMMANDS: Command[] = [
  {
    name: "stats", tool: "board_stats",
    summary: "Claude token usage from local transcripts, ranked by weighted cost (output ×5, input ×1, cache write ×1.25, cache read ×0.1), by item, table, pane or project.",
    props: {
      by: { type: "string", description: "group by (default pane)", enum: ["item", "table", "pane", "project"] },
      limit: { type: "integer", description: "max rows (default 25)" },
      ...FILTER_PROPS,
    },
    run: (db, a) => {
      const o = defaultOpts();
      const scan = refresh(db, o);
      const st = fromFlags(a);
      const r = usageReport(db, asBy(a.by), windowOf(st), o, 500);
      const out = (x: UsageRow) => ({
        name: x.name,
        ...(x.id !== undefined ? { id: x.id, owner: x.owner ?? null, approx: !!x.approx, spend_usd: x.spend_usd ?? null } : {}),
        ...(x.project !== undefined ? { project: x.project } : {}),
        weighted: x.owner === null ? null : x.weighted, calls: x.calls, sub_calls: x.sub_calls, input: x.input, output: x.output,
        cache_write: x.cache_write, cache_read: x.cache_read, reloads: x.reloads, peak_ctx: x.peak_ctx,
      });
      const rows = keep("stats", withFacts(db, r.by, r.rows), st).slice(0, a.limit ?? 25);
      return { by: r.by, since: r.since, from: r.from, to: r.to, rows: rows.map(out), total: out(r.total), scan_ms: scan.ms, ...(serialize(st) ? { filter: serialize(st) } : {}) };
    },
  },
];

let lastScan: { at: number; r: RefreshResult } | null = null;

export async function handle(db: Database, url: URL, _req: Request): Promise<Response | null> {
  if (url.pathname !== "/api/stats") return null;
  try {
    const o = defaultOpts();
    if (!lastScan || Date.now() - lastScan.at > 10_000) lastScan = { at: Date.now(), r: refresh(db, o) };
    const f = url.searchParams.get("f");
    return Response.json(pagePayload(db, asBy(url.searchParams.get("by")), f !== null ? windowOf(parse(f)) : asSince(url.searchParams.get("since")), o, lastScan.r));
  } catch (e) {
    return Response.json({ error: String((e as Error)?.message ?? e) }, { status: 500 });
  }
}
