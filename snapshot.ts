// Read snapshots (docs/performance.md): the server keeps the last answer of a read endpoint and hands it out again
// until the database rows it read change, or its time runs out. The cache is a pure function of the database: drop
// it and the next read builds the same answer.
//
// - Which rows changed: every table carries three triggers that bump its row in `table_versions` on insert, update
//   and delete, so a write from any process (the CLI, an agent, the importer, the poller) is seen, with no IPC.
// - Which tables a read depends on: while an answer is built, every SELECT it runs is noted, and the table (or the
//   tables under a view) it names become the answer's dependencies. A wider set only costs a rebuild, never a stale
//   answer.
// - What the database does not hold (the clock, files, another host): each snapshot has a time to live, at most the
//   refresh its widget had before it was cached, so an answer is never older than it could be before.
// - Slow reads (an ssh probe, fleetq, a transcript scan) are served stale while they rebuild in the background
//   (stale-while-revalidate); the page hears about the new answer over the live stream (live.ts) instead of waiting.
import type { Database } from "bun:sqlite";
import { broadcast, onLiveTick } from "./live";

export const VERSIONS_TABLE = "table_versions";

interface Watch {
  schema: number;
  names: Set<string>; // tables and views, lower case
  views: Map<string, string[]>; // a view's base tables
  deps: Map<string, string[]>; // SQL text → the tables it reads
  active: Set<Set<string>>; // the dependency sets of the answers being built right now
  writing: Set<Set<string>>; // the tables those builds wrote themselves
}
const watches = new WeakMap<Database, Watch>();

/**
 * Every statement the database runs is noted for the answers being built: the tables a SELECT reads, the table a
 * write writes. Two builds that overlap each get both sets (a wider set costs a rebuild, never a stale answer).
 */
function watch(db: Database): Watch {
  let w = watches.get(db);
  if (w) return w;
  const ww: Watch = { schema: -1, names: new Set(), views: new Map(), deps: new Map(), active: new Set(), writing: new Set() };
  w = ww;
  watches.set(db, ww);
  const note = (sql: string) => {
    if (!ww.active.size) return;
    let d = ww.deps.get(sql);
    if (!d) { d = readsOf(ww, sql); if (ww.deps.size > 4000) ww.deps.clear(); ww.deps.set(sql, d); }
    for (const s of ww.active) for (const t of d) s.add(t);
  };
  const wrote = (sql: string) => {
    if (!ww.writing.size) return;
    const t = WRITE.exec(sql)?.[1]?.toLowerCase();
    if (t) for (const s of ww.writing) s.add(t);
  };
  const wrap = (sql: string, st: any) => {
    if (!st || st.__snap) return st;
    st.__snap = true;
    for (const m of ["all", "get", "values", "iterate", "run"]) {
      const f = st[m];
      if (typeof f === "function") st[m] = function (this: unknown, ...a: unknown[]) { note(sql); wrote(sql); return f.apply(this, a); };
    }
    return st;
  };
  const q = (db as any).query.bind(db), p = (db as any).prepare.bind(db), r = (db as any).run.bind(db), x = (db as any).exec.bind(db);
  (db as any).query = (sql: string) => wrap(sql, q(sql));
  (db as any).prepare = (sql: string, ...a: unknown[]) => wrap(sql, p(sql, ...a));
  (db as any).run = (sql: string, ...a: unknown[]) => { wrote(sql); return r(sql, ...a); };
  (db as any).exec = (sql: string, ...a: unknown[]) => { wrote(sql); return x(sql, ...a); };
  return ww;
}
const WRITE = /^\s*(?:INSERT(?:\s+OR\s+\w+)?\s+INTO|REPLACE\s+INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM)\s+["`]?(\w+)/i;

/** The tables a statement reads: every word that names a table, a view's base tables for a view. Writes read none. */
function readsOf(w: Watch, sql: string): string[] {
  if (!/^\s*(SELECT|WITH)\b/i.test(sql)) return [];
  const out = new Set<string>();
  for (const word of sql.toLowerCase().match(/[a-z_][a-z0-9_]*/g) ?? []) {
    if (!w.names.has(word)) continue;
    const base = w.views.get(word);
    if (base) for (const b of base) out.add(b); else out.add(word);
  }
  out.delete(VERSIONS_TABLE);
  return [...out];
}

/**
 * The version triggers, on every table (again when the schema changed: a table created later gets them too), and the
 * table and view names the dependency reader matches. Cheap when nothing changed: one PRAGMA.
 */
export function ensureVersions(db: Database): Watch {
  const w = watch(db);
  const schema = db.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version;
  if (schema === w.schema) return w;
  db.exec(`CREATE TABLE IF NOT EXISTS ${VERSIONS_TABLE} (name TEXT PRIMARY KEY, v INTEGER NOT NULL DEFAULT 0) WITHOUT ROWID`);
  const rows = db.query<{ type: string; name: string; sql: string | null }, []>("SELECT type, name, sql FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%'").all();
  const virtual = rows.filter((r) => /^\s*CREATE\s+VIRTUAL/i.test(r.sql ?? "")).map((r) => r.name.toLowerCase());
  db.transaction(() => {
    for (const r of rows) {
      const t = r.name.toLowerCase();
      if (r.type !== "table" || t === VERSIONS_TABLE || virtual.some((v) => t === v || t.startsWith(`${v}_`))) continue;
      const q = r.name.replace(/"/g, '""'), lit = t.replace(/'/g, "''");
      for (const [op, tag] of [["INSERT", "i"], ["UPDATE", "u"], ["DELETE", "d"]])
        db.exec(`CREATE TRIGGER IF NOT EXISTS "snapv_${q}_${tag}" AFTER ${op} ON "${q}" BEGIN INSERT INTO ${VERSIONS_TABLE} (name, v) VALUES ('${lit}', 1) ON CONFLICT(name) DO UPDATE SET v = v + 1; END`);
    }
  })();
  w.names = new Set(rows.map((r) => r.name.toLowerCase()));
  w.views = new Map();
  for (const r of rows.filter((x) => x.type === "view")) w.views.set(r.name.toLowerCase(), readsOf({ ...w, views: new Map() }, (r.sql ?? "").replace(/^[\s\S]*?\bAS\b/i, "")));
  w.deps.clear();
  w.schema = db.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version; // the triggers moved it
  return w;
}

/** Each table's version now (one small read). */
export function versions(db: Database): Map<string, number> {
  return new Map(db.query<{ name: string; v: number }, []>(`SELECT name, v FROM ${VERSIONS_TABLE}`).all().map((r) => [r.name, r.v]));
}
const stamp = (deps: string[], vs: Map<string, number>, after?: Map<string, number>, own?: Set<string>) =>
  deps.map((t) => (own?.has(t) ? after!.get(t) : vs.get(t)) ?? 0).join(".");

export interface Snap {
  body: string; // the answer, as sent
  hash: string; // a short hash of the body: the ETag, and the overview's per-source mark
  deps: string[]; // the tables it read
  stamp: string; // their versions when the build started
  at: number; // when the build started (ms)
  ms: number; // how long the build took
}
export interface Spec {
  ttlMs: number; // at most this old, whatever the database says
  slow?: boolean; // serve stale and rebuild in the background
  lazy?: boolean; // the same when only its time ran out (its tables are unchanged): someone will hear of the new one
  build: () => string | null | Promise<string | null>; // the answer's body, or null to keep the last one (a failed read)
}

const snaps = new Map<string, Snap>();
const building = new Map<string, Promise<Snap | null>>();
const changed: ((key: string) => void)[] = [];
/** Call fn when a snapshot rebuilt in the background got a different answer. */
export function onRebuilt(fn: (key: string) => void) { changed.push(fn); }
export const hashOf = (s: string) => Bun.hash(s).toString(36).slice(0, 10);

function fresh(s: Snap | undefined, spec: Spec, vs: Map<string, number>, now: number): s is Snap {
  return !!s && now - s.at < spec.ttlMs && stamp(s.deps, vs) === s.stamp;
}

function rebuild(db: Database, key: string, spec: Spec, background: boolean): Promise<Snap | null> {
  const running = building.get(key);
  if (running) return running;
  const w = ensureVersions(db);
  const deps = new Set<string>(), own = new Set<string>();
  const at = Date.now(), before = versions(db), old = snaps.get(key);
  w.active.add(deps);
  w.writing.add(own);
  const done = (async () => {
    let body: string | null = null;
    try { body = await spec.build(); } finally { w.active.delete(deps); w.writing.delete(own); }
    if (body == null) return old ?? null;
    const d = [...deps].sort();
    // A table the build wrote itself (a probe's cache row, a scan's offsets) is stamped as it left it: its own write
    // must not make it stale at once. Another process's write to that table during the build is caught by the ttl.
    const s: Snap = { body, hash: hashOf(body), deps: d, stamp: stamp(d, before, own.size ? versions(db) : undefined, own), at, ms: Date.now() - at };
    snaps.set(key, s);
    if (background && old?.hash !== s.hash) for (const f of changed) f(key);
    return s;
  })();
  building.set(key, done);
  const clear = () => building.delete(key);
  done.then(clear, clear);
  if (background) done.catch((e) => console.error(`snapshot ${key}: ${(e as Error)?.message ?? e}`));
  return done;
}

/**
 * The snapshot of `key`: the cached one while its tables are unchanged and its time has not run out, else a new one.
 * A slow snapshot is never waited for once one exists: the last one comes back (`stale`) and a rebuild starts; with
 * none yet the answer is null (`pending`) and the build runs in the background. A lazy one is served stale only when
 * its time ran out with its tables unchanged; a write is always waited for, so a change made here shows at once.
 */
export async function snapshot(db: Database, key: string, spec: Spec): Promise<{ snap: Snap | null; state: "hit" | "built" | "stale" | "pending" }> {
  ensureVersions(db);
  const s = snaps.get(key), vs = versions(db);
  if (fresh(s, spec, vs, Date.now())) return { snap: s, state: "hit" };
  if (spec.slow || (spec.lazy && s && stamp(s.deps, vs) === s.stamp)) { rebuild(db, key, spec, true).catch(() => {}); return { snap: s ?? null, state: s ? "stale" : "pending" }; }
  const snap = await rebuild(db, key, spec, false);
  return { snap, state: "built" };
}

/** Is the cached snapshot of `key` out of date (its tables changed, or its time ran out)? */
export function isStale(db: Database, key: string, spec: Spec, vs = versions(db)): boolean {
  return !fresh(snaps.get(key), spec, vs, Date.now());
}
/** Rebuild `key` in the background unless one is running (the live tick keeps watched snapshots warm). */
export function refresh(db: Database, key: string, spec: Spec) { rebuild(db, key, spec, true).catch(() => {}); }
/** Forget every snapshot (tests; a restored database). */
export function dropSnapshots() { snaps.clear(); }
export const cachedSnapshot = (key: string) => snaps.get(key);

// ---- the Board's overview: every glance widget's data in one answer ----

/**
 * The reads the Board's glance shows (public/glance.js), each by the URL that answers it alone: the overview hands
 * out exactly what that URL answers. ttl is the refresh the widget had before (its data was never older than that);
 * slow marks a read that reaches another program or host.
 */
export const OVERVIEW_SOURCES: Record<string, { url: string; ttlMs: number; slow?: boolean }> = {
  compute: { url: "/api/compute?glance=1", ttlMs: 30_000, slow: true }, // fleetq, ps, ssh probes
  runs: { url: "/api/runs?glance=1", ttlMs: 30_000 },
  failed: { url: "/api/runs?glance=1&state=failed", ttlMs: 60_000 },
  active: { url: "/api/decisions/active", ttlMs: 30_000 },
  goals: { url: "/api/goals", ttlMs: 60_000 },
  schedules: { url: "/api/schedules", ttlMs: 300_000, slow: true }, // launchd, crontab and systemd over ssh
  review: { url: "/api/decisions/review", ttlMs: 60_000 },
  selfgrants: { url: "/api/grants/self", ttlMs: 60_000 },
  grants: { url: "/api/grants", ttlMs: 300_000 },
  secrets: { url: "/api/secrets", ttlMs: 300_000 },
  health: { url: "/api/health", ttlMs: 60_000 },
  connection: { url: "/api/connection?summary=1", ttlMs: 30_000 }, // the connection probe's drops per machine (conn-health.ts)
  spend: { url: "/api/stats?by=item&since=24h", ttlMs: 300_000, slow: true }, // reads new transcript lines first
  spend7: { url: "/api/stats?by=item&since=7d", ttlMs: 300_000, slow: true },
};
const asked = new Map<string, number>(); // when a page last asked for the overview (ms)
const WATCHED_MS = 120_000; // the live tick keeps a source warm only while a page asked for it this recently

type Local = (path: string) => Promise<Response>;
const specOf = (local: Local, url: string, ttlMs: number, slow?: boolean): Spec => ({
  ttlMs, slow, lazy: true, // a page hears of the new answer over the live stream
  build: async () => { const r = await local(url); return r.ok ? await r.text() : null; },
});

/** The mark a page sends back (?have=): each source and the hash of its answer. */
const markOf = (hs: [string, string][]) => hs.map(([k, h]) => `${k}.${h}`).join(",");

/**
 * GET /api/overview[?have=<mark>]: every glance source in one answer, each from its snapshot. `sources` holds only
 * the ones whose hash differs from the mark the page sent; nothing changed is a 304. `pending` names a slow source
 * with no answer yet; the live stream says `overview` when it lands, or when any source changes.
 */
export async function overview(db: Database, url: URL, req: Request, local: Local): Promise<Response> {
  const have = new Map((url.searchParams.get("have") ?? "").split(",").filter(Boolean).map((p) => { const i = p.lastIndexOf("."); return [p.slice(0, i), p.slice(i + 1)] as [string, string]; }));
  const now = Date.now();
  const hashes: [string, string][] = [], parts: string[] = [], pending: string[] = [], stale: string[] = [], timing: string[] = [];
  for (const [k, s] of Object.entries(OVERVIEW_SOURCES)) {
    asked.set(k, now);
    const t0 = performance.now();
    const { snap, state } = await snapshot(db, `overview:${k}`, specOf(local, s.url, s.ttlMs, s.slow));
    timing.push(`${k};desc=${state};dur=${(performance.now() - t0).toFixed(1)}`);
    if (!snap) { pending.push(k); continue; }
    if (state === "stale") stale.push(k);
    hashes.push([k, snap.hash]);
    if (have.get(k) !== snap.hash) parts.push(`${JSON.stringify(k)}:${snap.body}`);
  }
  const mark = markOf(hashes), etag = `"${hashOf(mark)}"`;
  // Server-Timing: each source's snapshot (hit, built, stale, pending) and what it cost this request, in the browser's
  // network panel.
  const headers = { "content-type": "application/json", "cache-control": "no-cache", etag, "server-timing": timing.join(", ") };
  if (url.searchParams.get("have") === mark || req.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers });
  return new Response(`{"mark":${JSON.stringify(mark)},"at":${now},"known":${JSON.stringify(Object.keys(OVERVIEW_SOURCES))},"pending":${JSON.stringify(pending)},"stale":${JSON.stringify(stale)},"sources":{${parts.join(",")}}}`, { headers });
}

// The live tick (every 500 ms while a tab listens): a watched source whose tables changed or whose time ran out is
// rebuilt in the background; a new answer tells every tab `overview`, so a page refetches only then.
let localForTick: Local | null = null;
/** server.ts hands over its own request handler, so the tick can rebuild a source the way a page would read it. */
export function serveOverview(local: Local) { localForTick = local; }
onRebuilt((key) => { if (key.startsWith("overview:")) broadcast("overview", { source: key.slice(9) }); });
onLiveTick((db) => {
  if (!localForTick) return;
  const now = Date.now();
  let vs: Map<string, number> | null = null;
  for (const [k, s] of Object.entries(OVERVIEW_SOURCES)) {
    if (now - (asked.get(k) ?? 0) > WATCHED_MS || !cachedSnapshot(`overview:${k}`)) continue;
    const spec = specOf(localForTick, s.url, s.ttlMs, s.slow);
    vs ??= versions(db);
    if (isStale(db, `overview:${k}`, spec, vs)) refresh(db, `overview:${k}`, spec);
  }
});
