// Fleet (docs/fleet.md): every agent on one page, grouped by table. Per agent: its state, its item, its open
// executor jobs (by the job's pane= label), the oldest wait among them, and how long since it last reported
// (its newest event on the board). Plus the counts row, the queue strip and the plugin strip from Jobs. The
// executor is read through its plugin (executor-fleetq.ts): ungranted, the jobs column is empty and the
// queue strip is absent, never an error. The tailnet's devices come from the network plugin (network.ts) the same
// way. `chaos fleet --json|--short` is the same op.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import type { Exec } from "./compute";
import { gate, read, run } from "./executor-fleetq";
import { paneOfJob, queueStrip } from "./jobs";
import { panesView } from "./panes";
import { list as runList, paneItems, type Run } from "./runs";
import { strip as pluginStrip } from "./plugins";
import { derivePaneStates } from "./store";
import { deviceLine, networkView } from "./network";

export type AgentState = "waiting" | "limited" | "stale" | "running" | "idle" | "paused";
export interface PaneIn { name: string; table: string | null; states: string[] }
export interface Agent {
  pane: string; table: string; state: AgentState;
  item: { id: number; title: string } | null;
  jobs: number; queued: number; oldest_wait_s: number | null;
  stale_s: number | null; reported_s: number | null;
}

const OPEN = new Set(["running", "queued"]);
const NO_TABLE = "No table";

/**
 * One state per agent, the one that most needs the owner first: waiting on the owner (or denied), out of
 * usage, a run of its past the heartbeat limit, moving, then idle or paused. Exited panes are not agents.
 */
export function stateOf(states: string[], stale: boolean): AgentState | null {
  if (states.includes("exited")) return null;
  if (states.includes("waiting") || states.includes("denied")) return "waiting";
  if (states.includes("limited")) return "limited";
  if (stale) return "stale";
  if (states.includes("moving")) return "running";
  return states.includes("paused") ? "paused" : "idle";
}

/** The rows, from plain inputs (so the page and its test share them): panes, their items, open jobs, runs, last reports. */
export function agents(
  panes: PaneIn[], itemOf: (pane: string) => { id: number; title: string } | null,
  jobs: any[], runs: Pick<Run, "pane" | "state" | "last_beat">[], reports: Map<string, number>, now = Date.now(),
): Agent[] {
  const nowS = Math.floor(now / 1000);
  const byPane = new Map<string, any[]>();
  for (const j of jobs) if (OPEN.has(j.state)) { const p = paneOfJob(j); (byPane.get(p) ?? byPane.set(p, []).get(p)!).push(j); }
  const staleBeat = new Map<string, number>();
  for (const r of runs) if (r.pane && r.state === "stale") staleBeat.set(r.pane, Math.min(staleBeat.get(r.pane) ?? Infinity, r.last_beat));
  const out: Agent[] = [];
  for (const p of panes) {
    const state = stateOf(p.states, staleBeat.has(p.name));
    if (!state) continue;
    const js = byPane.get(p.name) ?? [];
    const waits = js.filter((j) => j.state === "queued" && j.submitted_at_ms).map((j) => Math.round((now - j.submitted_at_ms) / 1000));
    const rep = reports.get(p.name);
    out.push({
      pane: p.name, table: p.table ?? NO_TABLE, state, item: itemOf(p.name),
      jobs: js.length, queued: waits.length, oldest_wait_s: waits.length ? Math.max(...waits) : null,
      stale_s: staleBeat.has(p.name) ? nowS - staleBeat.get(p.name)! : null,
      reported_s: rep == null ? null : Math.max(0, nowS - rep),
    });
  }
  return out;
}

/** Agents grouped by table (tables in first-seen order, "No table" last), and the counts row. */
export function grouped(list: Agent[]) {
  const tables = new Map<string, Agent[]>();
  for (const a of list) (tables.get(a.table) ?? tables.set(a.table, []).get(a.table)!).push(a);
  const order = [...tables.keys()].sort((a, b) => (a === NO_TABLE ? 1 : 0) - (b === NO_TABLE ? 1 : 0));
  const counts: Record<AgentState | "agents", number> = { agents: list.length, running: 0, waiting: 0, limited: 0, stale: 0, idle: 0, paused: 0 };
  for (const a of list) counts[a.state]++;
  return { tables: order.map((name) => ({ name, agents: tables.get(name)! })), counts };
}

/** The newest board event per pane (an agent's actor is "<via>:<pane>"): when it last reported. */
function lastReports(db: Database): Map<string, number> {
  const rows = db.query<{ pane: string; at: number }, []>(
    "SELECT substr(actor, instr(actor, ':') + 1) AS pane, MAX(at) AS at FROM events WHERE instr(actor, ':') > 0 GROUP BY pane").all();
  return new Map(rows.map((r) => [r.pane, r.at]));
}

export async function fleetView(db: Database, call: Exec = run, now = Date.now()) {
  derivePaneStates(db);
  const g = gate(db, now);
  const r = await read(call, now, g);
  const titles = db.query<{ title: string }, [number]>("SELECT title FROM live_items WHERE id = ?");
  const itemOf = (pane: string) => {
    const id = paneItems(db, pane)[0];
    const t = id == null ? null : titles.get(id);
    return t ? { id, title: t.title } : null;
  };
  const list = agents(await panesView(db), itemOf, r.raw?.jobs ?? [], runList(db, { state: "all" }), lastReports(db), now);
  return {
    at: now, fleetq: { ok: r.ok, error: r.error, age_s: r.age_s, granted: r.granted }, plugin: pluginStrip(db, "fleetq"),
    strip: g.queues && r.raw ? queueStrip(r.raw.queues, r.raw.jobs, now) : null,
    // The tailnet's devices (network.ts, the tailscale plugin): absent when tailscale isn't installed.
    network: await networkView(db).catch((e) => ({ error: String((e as Error).message ?? e) })),
    ...grouped(list),
  };
}

const age = (s: number | null) => (s == null ? "-" : s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : `${(s / 3600).toFixed(1)}h`);
/** The --short form: the plugin line, the counts row, then one line per agent. */
export function shortLines(v: Awaited<ReturnType<typeof fleetView>>): string[] {
  const c = v.counts;
  const parts = [`${c.agents} agents`, ...(["running", "waiting", "limited", "stale", "idle", "paused"] as const).filter((k) => c[k]).map((k) => `${c[k]} ${k === "waiting" ? "waiting on you" : k}`)];
  const lines = [v.plugin.text, parts.join(" · ")].filter((x): x is string => !!x);
  const n = v.network as Partial<Awaited<ReturnType<typeof networkView>>>;
  if (n.plugin?.text) lines.push(n.plugin.text);
  if (n.devices?.length) lines.push(`devices: ${n.devices.filter((d) => d.online).length} of ${n.devices.length} online · ${n.allowed} allowed · ${n.serve?.ours ? `served at ${n.serve.url}` : "not served on the tailnet"}`, ...n.devices.filter((d) => d.self || d.role).map(deviceLine));
  for (const t of v.tables) for (const a of t.agents) {
    const what = a.state === "waiting" ? "waiting on you" : a.state === "stale" ? `stale: no beat ${age(a.stale_s)}` : a.jobs ? `${a.jobs} job${a.jobs > 1 ? "s" : ""}${a.oldest_wait_s != null ? ` · wait ${age(a.oldest_wait_s)}` : ""}` : a.state === "running" ? "no jobs" : a.state;
    lines.push(`${a.pane}  ${a.item ? `#${a.item.id} ${a.item.title}` : "-"}  ${what}  reported ${age(a.reported_s)}`);
  }
  return lines;
}

export const COMMANDS: Command[] = [
  {
    name: "fleet", tool: "fleet",
    summary: "Every agent, grouped by table: its state (waiting on you, limited, stale, running, idle, paused), its item, its open executor jobs and the oldest wait, and when it last reported; the counts row; the executor's queue strip and plugin line. Read-only. --short prints one line per agent.",
    props: { short: { type: "boolean", description: "one line per agent instead of JSON" } },
    run: async (db, a) => {
      const v = await fleetView(db);
      return a.short ? { ...v, compact: shortLines(v).join("\n") } : v;
    },
  },
];

export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/fleet") return null;
  return Response.json(await fleetView(db));
}
