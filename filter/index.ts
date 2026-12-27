// The filter module's public API on the server (CLI read verbs and HTTP). Contract: filter/types.ts.
// Pages and ops import only from "./filter" (this file); filter/core.js is internal.
import type { Database } from "bun:sqlite";
import "./core.js";
import type { Adapter, FilterResult, FilterState, InitialFilterInput } from "./types";
import { paneTagMap } from "../store";

export type { InitialFilterInput, Adapter, FilterField, FilterResult, FilterState, RowFacts, Counts, Status } from "./types";

const C = (globalThis as any).ChaosFilterCore as {
  EMPTY: FilterState; FIELDS: string[]; PAGES: Record<string, string[]>; ADAPTERS: Record<string, Adapter<any>>;
  parse(s: string): FilterState; serialize(s: FilterState): string; patch(s: FilterState, p: Partial<FilterState>): FilterState;
  fromFlags(a: Record<string, unknown>): FilterState; useProjects(src: unknown): void; initialFilter(a: InitialFilterInput): string; apply(a: Adapter<any>, rows: unknown[], s: FilterState, now?: number): FilterResult; windowSeconds(v: string): number;
};

export type Source = "board" | "panes" | "needs" | "denials" | "stats" | "compute" | "schedules" | "steps" | "jobs" | "ledger";

/** The same filter flags on every read verb. */
export const FILTER_PROPS = {
  filter: { type: "string" as const, description: "filter grammar: words, is:a,b, tag:a tag:b (all) or tag:a,b (any), -tag:x, pane:x, pstate:a,b, since:24h, risk:any|none|<kind>, project:a,b" },
  tag: { type: "array" as const, items: { type: "string" as const }, description: "only these tags (repeat, or a,b); a pane carries its own tags plus those of items it owns or claims" },
  tag_mode: { type: "string" as const, description: "all (default) or any of the tags", enum: ["all", "any"] },
  status: { type: "array" as const, items: { type: "string" as const }, description: "any of these statuses: running, queued, blocked, needs, unowned, parked, done" },
  pane: { type: "string" as const, description: "only rows whose pane name contains this" },
  pane_state: { type: "array" as const, items: { type: "string" as const }, description: "any of these pane states: moving, waiting, denied, idle, paused, exited, limited" },
  since: { type: "string" as const, description: "only rows from this window: 1h, 24h, 7d, 30d" },
  risk: { type: "string" as const, description: "denied calls by risk: any, none, or a kind (push, merge, credentials, …)" },
  text: { type: "string" as const, description: "words every row must match (the same as words in --filter)" },
  project: { type: "array" as const, items: { type: "string" as const }, description: "only rows in these projects (board projects lists them; repeat, or a,b)" },
};

export const parse = (s: string) => C.parse(s);
export const serialize = (s: FilterState) => C.serialize(s);
export const fromFlags = (a: Record<string, unknown>) => C.fromFlags(a);
/** The filter a page starts with: the URL, else the viewer's saved choice for today's default, else the default. */
export const initialFilter = (a: InitialFilterInput) => C.initialFilter(a);
/** Where the project field reads project ids from: an index (projects.ts projectIndex) or a function returning one, read once. */
export const useProjects = (src: unknown) => C.useProjects(src);
export const windowSeconds = (v: string) => C.windowSeconds(v);
export const EMPTY = C.EMPTY;
export const PAGES = C.PAGES;
export const ADAPTERS = C.ADAPTERS;

/** The one matcher, through a page's adapter. */
export function apply<R>(source: Source, rows: R[], st: FilterState, now?: number): FilterResult {
  return C.apply(C.ADAPTERS[source], rows, st, now);
}

/** apply, then the rows themselves in their order (for CLI output). */
export function keep<R>(source: Source, rows: R[], st: FilterState, now?: number): R[] {
  const r = apply(source, rows, st, now);
  const ids = new Set(r.visible);
  const facts = C.ADAPTERS[source];
  return rows.filter((row) => ids.has(facts.facts(row).id));
}

/** Pane facts a row needs for the filter: the pane's tags (own + its open items') and its states. */
export function paneFacts(db: Database) {
  const tags = paneTagMap(db);
  const states = new Map(db.query<{ name: string; pstates: string }, []>("SELECT name, pstates FROM panes").all().map((p) => [p.name, p.pstates ? p.pstates.split(",") : []]));
  return (pane: string | null | undefined) => ({ pane_tags: pane ? [...(tags.get(pane) ?? [])] : [], pane_states: pane ? states.get(pane) ?? [] : [] });
}
