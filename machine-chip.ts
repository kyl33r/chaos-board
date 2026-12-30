// The machine chip on every Board row (docs/board-glance.md): which machine an item's work runs on. In order:
//   1. the item's own field (chaos item add|edit --machine mini),
//   2. the host of its active run, else its latest one: a fleetq job's host, or the host a run's command names
//      (remote-run --host mini, fleetq submit --host mini), else the machine the run was recorded on,
//   3. its pane's machine (a pane runs on this machine),
//   4. else unassigned.
// Names fold the way the Resources page folds them (public/machines.js: local names, compute.machine_aliases, a
// domain dropped), so a chip and a compute card name a machine the same way. Pure but for chipsFor.
import type { Database } from "bun:sqlite";
import { hostname } from "node:os";
import "./public/machines.js";
import "./public/glance-core.js";
import { CONFIG } from "./config";
import { DEFAULTS } from "./defaults";

const Machines = (globalThis as any).Machines as { resolver: (names: Map<string, Set<string>>, o: { here?: string; aliases?: Record<string, string>; localNames?: readonly string[] }) => (n: string) => string };

export type ChipSrc = "item" | "run" | "pane" | "none";
export interface Chip { machine: string | null; src: ChipSrc; why: string; here: boolean }
export interface RunLite {
  id: number; source: string; ext: string | null; machine: string; label: string;
  state: string; started_at: number; ended_at: number | null; items: number[];
}
export interface ItemLite { id: number; machine?: string | null; owner_pane?: string | null; claimed_by?: string | null }

/** The host a command line sends its work to (public/glance-core.js: the Running now list reads it the same way). */
export const hostNamed = (text: string): string | null => (globalThis as any).GlanceCore.hostNamed(text);

/** Where a run's work happens: a fleetq job on its host; a wrapper on the host its command names; else where it was recorded. */
export function runHost(r: Pick<RunLite, "source" | "machine" | "label">): { host: string; how: string } {
  if (r.source === "fleetq") return { host: r.machine, how: "fleetq host" };
  const named = hostNamed(r.label);
  return named ? { host: named, how: "its command's --host" } : { host: r.machine, how: "recorded on" };
}

const ACTIVE = new Set(["running", "stale"]);
/** The run that says where an item works: the newest active one (running before stale), else the one that ended last. */
export function pickRun(runs: RunLite[]): RunLite | null {
  const active = runs.filter((r) => ACTIVE.has(r.state)).sort((a, b) => Number(b.state === "running") - Number(a.state === "running") || b.started_at - a.started_at);
  if (active.length) return active[0];
  return [...runs].sort((a, b) => (b.ended_at ?? b.started_at) - (a.ended_at ?? a.started_at))[0] ?? null;
}

/**
 * One item's chip. `runs`: this item's runs (any order); `key` folds a spelling to its machine; `here` is this machine's
 * key (panes run here).
 */
export function chipFor(i: ItemLite, runs: RunLite[], key: (n: string) => string, here: string): Chip {
  const at = (m: string, src: ChipSrc, why: string): Chip => { const k = key(m); return { machine: k, src, why, here: k === here }; };
  if (i.machine) return at(i.machine, "item", "set on the item (chaos item edit --machine)");
  const r = pickRun(runs);
  if (r) {
    const { host, how } = runHost(r);
    const what = r.source === "fleetq" ? `fleetq job ${r.ext}` : `run #${r.id}`;
    return at(host, "run", `${what} (${ACTIVE.has(r.state) ? r.state : `ended ${r.state}`}), ${how} ${host}`);
  }
  const pane = i.claimed_by || i.owner_pane;
  if (pane) return { machine: here, src: "pane", why: `pane ${pane} runs on this machine`, here: true };
  return { machine: null, src: "none", why: "no machine set, no run and no pane", here: false };
}

/** A folder of machine spellings, the Resources page's: this machine's local names and compute.machine_aliases. */
export function keyer(names: string[], here = hostname().split(".")[0], aliases: Record<string, string> = CONFIG.machineAliases ?? {}) {
  const m = new Map<string, Set<string>>();
  for (const n of names) if (n) (m.get(n) ?? m.set(n, new Set()).get(n)!).add("runs");
  const key = Machines.resolver(m, { here, aliases, localNames: DEFAULTS.localNames });
  return { key, here: key(here) };
}

/** Every item's chip, from the run record of the last week (one query, no disk lookups). */
export function chipsFor(db: Database, items: ItemLite[]): Map<number, Chip> {
  const since = Math.floor(Date.now() / 1000) - 7 * 86_400;
  let rows: (Omit<RunLite, "items"> & { item: number | null; also: string })[] = [];
  try {
    rows = db.query<any, [number]>("SELECT id, source, ext, machine, label, state, started_at, ended_at, item, also FROM runs WHERE item IS NOT NULL AND (ended_at IS NULL OR ended_at > ?)").all(since);
  } catch { /* no run record yet */ }
  const byItem = new Map<number, RunLite[]>();
  for (const { item, also, ...r } of rows) {
    let rest: number[] = [];
    try { rest = JSON.parse(also || "[]"); } catch {}
    const run = { ...r, items: [item!, ...rest] };
    for (const id of run.items) (byItem.get(id) ?? byItem.set(id, []).get(id)!).push(run);
  }
  const { key, here } = keyer([...new Set([...rows.map((r) => r.machine), ...rows.map((r) => hostNamed(r.label) ?? ""), ...items.map((i) => i.machine ?? "")])]);
  return new Map(items.map((i) => [i.id, chipFor(i, byItem.get(i.id) ?? [], key, here)]));
}
