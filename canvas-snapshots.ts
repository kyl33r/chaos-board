// Canvas snapshots (docs/canvas.md, "Snapshots"): every canvas.snapshot_min minutes, and right before a destructive
// board action, the board stores each map's spec (its graph laid out, the owner's saved state folded in) as a row of
// canvas_snapshots: gzip-compressed JSON, content-hashed, skipped when nothing changed since that map's last one.
// Retention keeps every snapshot for canvas.snapshot_keep_all_days, then one a day for canvas.snapshot_keep_days,
// under canvas.snapshot_cap_mb. A snapshot is a row like any other: any server copy renders any past one, and a
// map can be shown as it was at a time, with what changed since marked on it.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import type { Command } from "./api";
import { BoardError } from "./store";
import { getSetting } from "./settings";
import { parseSince } from "./perm-journal";
import { localStamp } from "./clock";
import { render, RENDERERS, spec, VIEWS, type Spec } from "./canvas";

type Params = Record<string, string>;
export interface Snapshot { id: number; view: string; scope: string; params: Params; at: number; hash: string; bytes: number; reason: string }
/** How a node changed between a snapshot and now: added since, changed since, or gone since. */
export type Change = "added" | "changed" | "removed";

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS canvas_snapshots (id INTEGER PRIMARY KEY, view TEXT NOT NULL, scope TEXT NOT NULL, params TEXT NOT NULL,
    at INTEGER NOT NULL, hash TEXT NOT NULL, bytes INTEGER NOT NULL, reason TEXT NOT NULL, body BLOB NOT NULL);
    CREATE INDEX IF NOT EXISTS canvas_snapshots_view ON canvas_snapshots (view, scope, at);`);
}
const ready = (db: Database) => !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'canvas_snapshots'").get();
const setting = (db: Database, key: string, fallback: number) => { try { return Number(getSetting(db, key)) || fallback; } catch { return fallback; } };
const scopeKey = (p: Params) => Object.keys(p).sort().map((k) => `${k}=${p[k]}`).join("&");

/** The maps a snapshot covers: the whole ledger and each open goal's ledger. A view added to SNAPSHOT_TARGETS joins. */
export const SNAPSHOT_TARGETS: ((db: Database) => { view: string; params: Params }[])[] = [
  () => [{ view: "ledger", params: {} }],
  (db) => db.query<{ id: number }, []>("SELECT id FROM live_items WHERE kind = 'goal' AND status = 'open' ORDER BY id").all().map((g) => ({ view: "ledger", params: { goal: String(g.id) } })),
];

/** What a snapshot keeps of a spec: everything but the layout memo's volatile parts (none) and the owner-only nothing: the spec itself. */
const hashOf = (s: Spec) => createHash("sha256").update(JSON.stringify(s)).digest("hex");

/** Take one snapshot of each map; a map whose spec hasn't changed since its last snapshot is skipped. */
export function snapshotAll(db: Database, reason = "schedule", at = Math.floor(Date.now() / 1000)): { taken: number; skipped: number } {
  ensure(db);
  let taken = 0, skipped = 0;
  for (const target of SNAPSHOT_TARGETS) for (const t of target(db)) {
    let s: Spec;
    try { s = spec(db, t.view, t.params, { user: "owner" }); } catch { continue; } // a goal with nothing to draw
    const hash = hashOf(s), scope = scopeKey(s.params);
    const last = db.query<{ hash: string }, [string, string]>("SELECT hash FROM canvas_snapshots WHERE view = ? AND scope = ? ORDER BY at DESC, id DESC LIMIT 1").get(t.view, scope);
    if (last?.hash === hash) { skipped++; continue; }
    const body = gzipSync(JSON.stringify(s));
    db.run("INSERT INTO canvas_snapshots (view, scope, params, at, hash, bytes, reason, body) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [t.view, scope, JSON.stringify(s.params), at, hash, body.length, reason, body]);
    taken++;
  }
  prune(db, at);
  return { taken, skipped };
}

/**
 * Retention: every snapshot younger than canvas.snapshot_keep_all_days; then the last one of each day per map until
 * canvas.snapshot_keep_days; nothing older. Past canvas.snapshot_cap_mb the oldest go first.
 */
export function prune(db: Database, now = Math.floor(Date.now() / 1000)): number {
  if (!ready(db)) return 0;
  const allDays = setting(db, "canvas.snapshot_keep_all_days", 7), days = setting(db, "canvas.snapshot_keep_days", 90), capMb = setting(db, "canvas.snapshot_cap_mb", 64);
  const before = db.query<{ n: number }, []>("SELECT count(*) AS n FROM canvas_snapshots").get()!.n;
  db.run("DELETE FROM canvas_snapshots WHERE at < ?", [now - days * 86400]);
  // Older than the keep-all window: keep the newest row of each (map, day).
  const rows = db.query<{ id: number; view: string; scope: string; at: number }, [number]>("SELECT id, view, scope, at FROM canvas_snapshots WHERE at < ? ORDER BY at DESC, id DESC").all(now - allDays * 86400);
  const kept = new Set<string>();
  for (const r of rows) { const k = `${r.view}|${r.scope}|${localStamp(r.at * 1000).slice(0, 10)}`; if (kept.has(k)) db.run("DELETE FROM canvas_snapshots WHERE id = ?", [r.id]); else kept.add(k); }
  let total = db.query<{ b: number | null }, []>("SELECT sum(bytes) AS b FROM canvas_snapshots").get()!.b ?? 0;
  for (const r of db.query<{ id: number; bytes: number }, []>("SELECT id, bytes FROM canvas_snapshots ORDER BY at, id").all()) {
    if (total <= capMb * 1024 * 1024) break;
    db.run("DELETE FROM canvas_snapshots WHERE id = ?", [r.id]);
    total -= r.bytes;
  }
  return before - db.query<{ n: number }, []>("SELECT count(*) AS n FROM canvas_snapshots").get()!.n;
}

/** A map's snapshots, oldest first (the slider's ticks). */
export function list(db: Database, view: string, params: Params = {}): Snapshot[] {
  if (!ready(db)) return [];
  const scope = scopeKey(paramsOf(view, params));
  return db.query<Omit<Snapshot, "params"> & { params: string }, [string, string]>("SELECT id, view, scope, params, at, hash, bytes, reason FROM canvas_snapshots WHERE view = ? AND scope = ? ORDER BY at, id").all(view, scope)
    .map((r) => ({ ...r, params: JSON.parse(r.params) as Params }));
}
/** The params a view keys its spec by (spec's own filter): unknown ones dropped, empty ones dropped. */
function paramsOf(view: string, p: Params): Params {
  const v = VIEWS[view];
  if (!v) throw new BoardError(`no canvas view "${view}"`, "not_found", `views: ${Object.keys(VIEWS).join(", ")}`);
  return Object.fromEntries(Object.entries(p).filter(([k, x]) => k in v.params && k !== "dir" && x !== "" && x != null));
}

/** The map as it was at a time: the newest snapshot at or before it, with each node marked against now. */
export function at(db: Database, view: string, params: Params, time: string | number): { snapshot: Snapshot; spec: Spec; now: Spec; changes: Record<string, Change>; added: string[] } {
  const when = typeof time === "number" ? time : /^\d{9,}$/.test(time) ? Number(time) : Math.floor(parseTime(time) / 1000); // unix seconds, 2h, or a date
  const snaps = list(db, view, params).filter((s) => s.at <= when);
  const snap = snaps[snaps.length - 1];
  if (!snap) throw new BoardError(`no snapshot of ${view} at or before ${localStamp(when * 1000)}`, "not_found", `chaos canvas snapshots ${view}`);
  const body = db.query<{ body: Uint8Array }, [number]>("SELECT body FROM canvas_snapshots WHERE id = ?").get(snap.id)!.body;
  const then = JSON.parse(gunzipSync(body).toString()) as Spec;
  const now = spec(db, view, params, { user: "owner" });
  const d = diff(then, now);
  const added = new Set(d.added);
  return {
    snapshot: snap, ...d,
    spec: { ...then, nodes: then.nodes.map((n) => (d.changes[n.id] ? { ...n, diff: d.changes[n.id] } : n)) },
    // Now, with what changed since the snapshot marked: added and changed (the gone are on the snapshot's map).
    now: { ...now, nodes: now.nodes.map((n) => (added.has(n.id) ? { ...n, diff: "added" as const } : d.changes[n.id] === "changed" ? { ...n, diff: "changed" as const } : n)) },
  };
}
const parseTime = (t: string) => { try { return parseSince(t); } catch { throw new BoardError(`--time takes 30m, 2h, 7d (ago) or a date; got "${t}"`, "invalid", "--time 2h"); } };

/** What changed between two specs, node by node: on the old one, changed or removed; the ids added since. */
export function diff(then: Spec, now: Spec): { changes: Record<string, Change>; added: string[] } {
  const nowById = new Map(now.nodes.map((n) => [n.id, n])), thenIds = new Set(then.nodes.map((n) => n.id));
  const changes: Record<string, Change> = {};
  for (const n of then.nodes) {
    const m = nowById.get(n.id);
    if (!m) changes[n.id] = "removed";
    else if (n.label !== m.label || n.sub !== m.sub || n.status !== m.status || n.badges.join("|") !== m.badges.join("|")) changes[n.id] = "changed";
  }
  const added = now.nodes.filter((n) => !thenIds.has(n.id)).map((n) => n.id);
  return { changes, added };
}

// ---- before a destructive board action ----

/** The board actions that take a snapshot first, so the maps can be compared after: their names and when they apply. */
export const DESTRUCTIVE: Record<string, (a: Record<string, unknown>) => boolean> = {
  "storage.clean": (a) => !!a.apply, // cleanup apply
  "focus.close": (a) => !!a.apply, // a bulk close
  "canvas.state": (a) => !!a.reset || a.unpin === "*", // a layout reset
};
/** Called by the registry (api.ts call) before every write: snapshots the maps first when the write is destructive. Never fails the write. */
export function beforeAction(db: Database, name: string, a: Record<string, unknown>) {
  if (!DESTRUCTIVE[name]?.(a)) return;
  try { snapshotAll(db, `before ${name}`); } catch (e) { console.error("canvas snapshot", e); }
}

// ---- commands and HTTP ----

const s = (description: string, e?: readonly string[]) => ({ type: "string" as const, description, ...(e ? { enum: [...e] } : {}) });
const P = { goal: s("one goal's map"), run: s("one run's map") };
const pOf = (a: Record<string, unknown>): Params => Object.fromEntries(Object.entries(a).filter(([k, v]) => k in P && v != null && v !== "").map(([k, v]) => [k, String(v)]));
const line = (x: Snapshot) => `${localStamp(x.at * 1000)}  ${x.hash.slice(0, 10)}  ${String(Math.round(x.bytes / 102.4) / 10).padStart(6)} KB  ${x.reason}`;

export const COMMANDS: Command[] = [
  {
    name: "canvas.snapshots",
    summary: "A map's snapshots (every canvas.snapshot_min minutes when it changed, and before destructive board actions), oldest first: when, its hash, its size and why. Read-only.",
    props: { view: s("the view", Object.keys(VIEWS)), ...P }, positional: ["view"],
    run: (db, a) => { const l = list(db, String(a.view ?? "ledger"), pOf(a)); return { snapshots: l, compact: l.length ? l.map(line).join("\n") : "no snapshots yet: the board takes one every canvas.snapshot_min minutes (chaos canvas snapshot takes one now)" }; },
  },
  {
    name: "canvas.at",
    summary: "A map as it was at a time (--time 2h, 1d or a date: the newest snapshot at or before it), rendered like chaos canvas (--format text, mermaid, json, svg, compact); each node marked changed or removed since, and the ids added since. Read-only.",
    props: { view: s("the view", Object.keys(VIEWS)), time: s("30m, 2h, 7d ago, a date, or unix seconds"), format: s("text (default), mermaid, json, svg or compact", Object.keys(RENDERERS)), style: s("mermaid style", ["flowchart", "mindmap"]), ...P },
    required: ["time"], positional: ["view"],
    run: (db, a) => {
      const r = at(db, String(a.view ?? "ledger"), pOf(a), String(a.time));
      const head = `as of ${localStamp(r.snapshot.at * 1000)} (${r.snapshot.reason}): ${Object.values(r.changes).filter((c) => c === "changed").length} changed, ${Object.values(r.changes).filter((c) => c === "removed").length} gone, ${r.added.length} added since`;
      const format = String(a.format ?? "text");
      if (format === "json") return { snapshot: r.snapshot, spec: r.spec, changes: r.changes, added: r.added };
      return { snapshot: r.snapshot, changes: r.changes, added: r.added, compact: `${head}\n${render(r.spec, format, { style: a.style })}` };
    },
  },
  {
    name: "canvas.snapshot", write: true,
    summary: "Take a snapshot of every map now (the ledger and each open goal's), skipping those unchanged since their last one, and prune past the retention settings.",
    props: { reason: s("why (default by hand)") },
    run: (db, a) => { const r = snapshotAll(db, a.reason ? `by hand: ${a.reason}` : "by hand"); return { ...r, compact: `took ${r.taken}, ${r.skipped} unchanged` }; },
  },
];

/** GET /api/canvas/<view>/snapshots, /api/canvas/<view>/at?time=…&format=json&with=svg. */
export async function handle(db: Database, url: URL): Promise<Response | null> {
  const m = /^\/api\/canvas\/([a-z][a-z-]*)\/(snapshots|at)$/.exec(url.pathname);
  if (!m) return null;
  const p: Params = {};
  for (const k of Object.keys(P)) { const v = url.searchParams.get(k); if (v) p[k] = v; }
  try {
    if (m[2] === "snapshots") return Response.json({ snapshots: list(db, m[1], p) });
    const t = url.searchParams.get("time") ?? "";
    const r = at(db, m[1], p, /^\d+$/.test(t) ? Number(t) : t);
    return Response.json({ snapshot: r.snapshot, changes: r.changes, added: r.added, spec: r.spec, svg: render(r.spec, "svg"), now_svg: render(r.now, "svg"), now_nodes: r.now.nodes.length });
  } catch (e) {
    if (e instanceof BoardError) return Response.json({ error: e.message, code: e.code, fix: e.fix }, { status: e.code === "not_found" ? 404 : 400 });
    throw e;
  }
}
