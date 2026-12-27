// The filter contract: every type that crosses the boundary between pages and the filter module.
//
//   page → filter   an Adapter: { page, source, fields, facts(row) → RowFacts }   (facts only, never rows/DOM)
//   filter → page   a FilterResult: { visible, counts, applies }                    (pages render from this)
//   state           one immutable FilterState, changed only through setFilter(patch) (the module syncs the URL)
//
// The implementation is filter/core.js (pure, shared by the browser and Bun); the server's public API is
// filter/index.ts, the browser's is the Filter object in public/filterbar.js.

/** The filters every page shares. */
export type FilterField = "search" | "is" | "tags" | "pane" | "pstate" | "since" | "risk" | "project";

export type Status = "running" | "queued" | "blocked" | "needs" | "unowned" | "parked" | "done";
export type TagMode = "all" | "any";

/**
 * The one filter state. Immutable. Serialized as one string in the URL (?f=) with the board's grammar:
 *   words · is:a,b · tag:a tag:b (all) / tag:a,b (any) · -tag:x · pane:x · pstate:a,b (alias ostate:)
 *   · since:1h|24h|7d|30d · risk:any|none|<kind> · project:a,b (any of; projects.ts)
 */
export interface FilterState {
  readonly search: string; // free words, each must fuzzy-match the row's text
  readonly is: readonly Status[]; // any of these statuses; "done" rows show only when "done" is listed
  readonly tags: readonly string[];
  readonly tagMode: TagMode;
  readonly notTags: readonly string[];
  readonly pane: string; // substring of the row's pane name
  readonly pstate: readonly string[]; // any of these pane states (moving, waiting, denied, idle, …)
  readonly since: string; // "" or a window: 1h, 24h, 7d, 30d (or Nm / Nh / Nd)
  readonly risk: string; // "" | "any" | "none" | a risk kind (push, merge, credentials, …)
  readonly projects: readonly string[]; // any of these project ids (domain goals); empty = every project
}

/**
 * What a page tells the filter about one row: small and fixed. A fact left undefined means that filter
 * doesn't apply to this row (it never excludes it).
 */
export interface RowFacts {
  id: string | number;
  text: string;
  status?: Status;
  needs?: boolean; // flagged needs-you (counts and matches is:needs whatever its status)
  tags?: string[];
  pane?: string | null;
  paneState?: string[];
  time?: number; // epoch seconds (updated, last seen, started)
  risk?: string[];
  projects?: string[]; // project ids (projects.ts); undefined before the project index is known
}

export type PageName = "board" | "approvals" | "stats" | "compute" | "secrets" | "settings";

/** One kind of row a page shows (Approvals has two: choices and denials). */
export interface Adapter<Row = unknown> {
  page: PageName;
  source: string;
  fields: readonly FilterField[];
  facts(row: Row): RowFacts;
}

export interface Counts {
  status: Record<Status, number>; // rows per status, under every other filter (the status chips' numbers)
  total: number;
  visible: number;
}

export interface FilterResult {
  visible: (string | number)[];
  counts: Counts;
  applies: Record<FilterField, boolean>;
}

/** What decides the starting filter (initialFilter): the URL's ?f= (null when absent), the viewer's saved choice, the settings default. */
export interface InitialFilterInput {
  url: string | null;
  saved: { forDefault: string; filter: string } | null;
  def: string;
}
