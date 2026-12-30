// Live sync: one watcher per server checks the database for change (new events, pane states, views pushed
// from the CLI) every 500 ms and pushes a tick to every open window over server-sent events. Writes from any process
// (UI, CLI, agents, importer) show up because they all log events; no IPC needed.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { lastPushId, pushesSince } from "./deeplink";

const clients = new Set<ReadableStreamDefaultController<Uint8Array>>();
const enc = new TextEncoder();
let last = { seq: -1, panes: "" };
let timer: ReturnType<typeof setInterval> | null = null;
let lastView = 0, warned = false;

function version(db: Database) {
  const seq = db.query<{ s: number | null }, []>("SELECT MAX(id) AS s FROM events").get()!.s ?? 0;
  const panes = db.query<{ v: string | null }, []>("SELECT group_concat(name || ':' || state, ',') AS v FROM (SELECT name, state FROM panes ORDER BY name)").get()!.v ?? "";
  return { seq, panes };
}

function send(c: ReadableStreamDefaultController<Uint8Array>, text: string) {
  try { c.enqueue(enc.encode(text)); } catch { clients.delete(c); }
}

function stop() { if (timer) clearInterval(timer); timer = null; }

/** Send one event to every open window (snapshot.ts: a glance source got a new answer). */
export function broadcast(event: string, data: unknown) { for (const c of clients) send(c, `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`); }
const ticks: ((db: Database) => void)[] = [];
/** Run fn on every watcher tick, only while a window listens (snapshot.ts keeps watched snapshots warm). */
export function onLiveTick(fn: (db: Database) => void) { ticks.push(fn); }

function start(db: Database) {
  if (timer) return;
  last = version(db);
  lastView = lastPushId(db);
  let beats = 0;
  timer = setInterval(() => {
    // No tab listening (or the database closed under it): stop; the next stream starts a fresh watcher.
    if (!clients.size) { stop(); return; }
    // A view pushed from the CLI (deeplink.ts): sent once, as its own event; the tab decides whether to follow.
    let pushes, v;
    try { pushes = pushesSince(db, lastView); v = version(db); } catch (e) {
      // A closed database (a test, a shutdown) ends the watcher; anything else is said once and retried next tick.
      if (/closed/i.test(String(e))) stop(); else if (!warned) { warned = true; console.error(`live: ${(e as Error)?.message ?? e}`); }
      return;
    }
    warned = false;
    for (const f of ticks) { try { f(db); } catch (e) { if (/closed/i.test(String(e))) { stop(); return; } } }
    for (const p of pushes) { lastView = p.id; for (const c of clients) send(c, `event: view\ndata: ${JSON.stringify(p)}\n\n`); }
    if (v.seq !== last.seq || v.panes !== last.panes) {
      const kind = v.seq !== last.seq ? "write" : "panes";
      last = v;
      for (const c of clients) send(c, `event: change\ndata: ${JSON.stringify({ seq: v.seq, kind })}\n\n`);
    } else if (++beats % 10 === 0) for (const c of clients) send(c, "event: beat\ndata: {}\n\n"); // every 5 s: keeps the stream open and tells tabs it is alive
  }, 500);
}

/** GET /api/events: the SSE stream (first message: the current seq). */
export async function handle(db: Database, url: URL, req: Request): Promise<Response | null> {
  if (url.pathname !== "/api/events") return null;
  start(db);
  let ctl: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      ctl = c; clients.add(c); send(c, `retry: 2000\nevent: hello\ndata: ${JSON.stringify({ seq: version(db).seq })}\n\n`);
      // A tab still loading when a view was pushed gets the latest one (unless it was a clear), marked as a replay:
      // the tab takes it only if it was pushed while that page was loading (view.js).
      const latest = pushesSince(db, 0, 10).at(-1);
      if (latest && !latest.clear) send(c, `event: view\ndata: ${JSON.stringify({ ...latest, replay: true })}\n\n`);
    },
    cancel() { clients.delete(ctl); },
  });
  req.signal.addEventListener("abort", () => clients.delete(ctl));
  return new Response(stream, { headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" } });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export const COMMANDS: Command[] = [
  {
    name: "events", tool: "events",
    summary: "Board changes after event id `since` (actor, what, item, table); with --wait N, waits up to N seconds for the next change.",
    props: {
      since: { type: "integer", description: "return events with id greater than this (0 = the latest 50)" },
      wait: { type: "integer", description: "seconds to wait for a change when there is none yet (max 60)" },
    },
    run: async (db, a) => {
      const since = a.since ?? 0;
      const q = () => db.query<{ id: number; at: number; what: string; actor: string; reason: string; item_id: number; table_id: number | null }, [number]>(
        "SELECT id, at, what, actor, reason, item_id, table_id FROM events WHERE id > ? ORDER BY id LIMIT 200",
      ).all(since);
      let rows = since ? q() : db.query<any, []>("SELECT id, at, what, actor, reason, item_id, table_id FROM events ORDER BY id DESC LIMIT 50").all().reverse();
      const end = Date.now() + Math.min(60, Math.max(0, a.wait ?? 0)) * 1000;
      while (!rows.length && Date.now() < end) { await sleep(500); rows = q(); }
      const seq = db.query<{ s: number | null }, []>("SELECT MAX(id) AS s FROM events").get()!.s ?? 0;
      return { seq, events: rows.map((r) => ({ ...r, item_id: r.item_id || null, reason: r.reason || null })) };
    },
  },
];
