// The canvas service (docs/canvas.md): one stateless seam for everything the board draws. A view is a name plus
// params, the same scheme as the board's nested pages (Board › goal › item): `ledger`, `ledger?goal=244`,
// `ledger?goal=244&run=331`. A view reads the database and returns a graph; the service folds in the caller's
// saved state (pinned positions and the focused node: the canvas_state table, keyed by view, user and page),
// lays it out with a layout adapter and returns a spec (JSON). Nothing expands in place: a node with more under it
// carries a nav target (a view name and params) and its href, so a click goes to that page; a leaf opens its
// details in a panel. Renderers turn a spec into SVG (the web page wires pan, zoom and clicks over it), mermaid
// (flowchart or mindmap, for markdown surfaces), a text tree (the CLI) or a compact list (a phone). Nothing is kept
// between calls: the same database gives the same spec, so any number of copies can serve it; the layout memo is
// only a cache keyed by content hash. The spec and the state name no drawing library: layout and renderers are
// small adapters (LAYOUTS, RENDERERS).
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Command } from "./api";
import { BoardError, type Ctx } from "./store";
import * as L from "./decisions";
import { goalsOf, reviewsOf, runsOf, differs, reviewable, type How } from "./review";
import { localStamp } from "./clock";
import type * as Dagre from "@dagrejs/dagre";
import type * as XY from "@xyflow/system";

/**
 * The two pinned libraries (docs/canvas.md, "Libraries"), loaded when a map is drawn, not when the board starts: a
 * board without them installed still serves every page, and the canvas falls back to its built-in layout and curves.
 */
const lib = <T>(name: string): T | null => { try { return require(name) as T; } catch { return null; } };

// ---- the grammar: node kinds, edge kinds and the status palette, one place for every renderer ----

export const NODE_KINDS = {
  root: { shape: "ellipse", what: "the view itself" },
  goal: { shape: "hexagon", what: "a goal" },
  run: { shape: "stadium", what: "an agent run (decide start … finish)" },
  decision: { shape: "box with a diamond", what: "a decision or design call" },
  action: { shape: "box", what: "an action: merge, push, release, fix, publish, cleanup" },
  grant: { shape: "double box", what: "a grant" },
  ask: { shape: "flag", what: "a step waiting on the owner" },
  more: { shape: "dashed box", what: "the rest of a list, one click away" },
  day: { shape: "small card", what: "the rows of one day, on a page with many" },
} as const;
export type NodeKind = keyof typeof NODE_KINDS;

export const EDGE_KINDS = {
  part_of: "a row in a run, a run or row under its goal",
  supersedes: "a later row replaces an earlier one",
  reverses: "the owner reversed a row",
  unblocks: "one node clears the way for another",
} as const;
export type EdgeKind = keyof typeof EDGE_KINDS;

/** The board's one status palette: a theme token and the light theme's value (for mermaid and a bare SVG). */
export const STATUS_COLOURS: Record<string, { cssVar: string; hex: string }> = {
  applied: { cssVar: "--ok", hex: "#2f8a4c" },
  "in progress": { cssVar: "--idle", hex: "#3a78d8" },
  pending: { cssVar: "--busy", hex: "#d4a017" },
  "pending owner": { cssVar: "--warn", hex: "#b3541e" },
  held: { cssVar: "--err", hex: "#c0392b" },
  reversed: { cssVar: "--err", hex: "#c0392b" },
  superseded: { cssVar: "--muted", hex: "#77756f" },
  open: { cssVar: "--accent", hex: "#3355cc" },
};
const ACTION_KINDS = new Set(["merge", "push", "release", "publish", "fix", "cleanup", "ci", "spend", "settings", "identity"]);
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "none";

// ---- shapes ----

type Params = Record<string, string>;
/** Where a click goes: a view name and its params (the board's page scheme). */
export interface Nav { view: string; params: Params }
export interface GraphNode {
  id: string; kind: NodeKind; label: string; sub?: string; status?: string; badges: string[]; parent: string | null;
  /** The edge from its parent (default part_of). */
  link?: EdgeKind;
  /** What its details are about: a ledger row or a board item. */
  ref?: { kind: "decision" | "item"; id: number };
  /** A node with more under it opens that view (double-click, or Open in its details); a leaf has none. */
  nav?: Nav;
  /** Its icon when it isn't its kind's: a merge is an action with its own icon. */
  icon?: Icon;
}
export type Icon = NodeKind | "merge";
export interface GraphEdge { from: string; to: string; kind: EdgeKind }
export interface Crumb { label: string; nav: Nav; href: string }
/** What a view builds: nodes with every parent before its children, extra edges, and the trail to it. */
export interface Graph { title: string; nodes: GraphNode[]; edges: GraphEdge[]; trail: Omit<Crumb, "href">[] }

export interface SpecNode extends GraphNode { depth: number; href: string | null; focused: boolean; pinned: boolean; x: number; y: number; w: number; h: number }
export interface Spec {
  view: string; params: Record<string, string>; title: string;
  /** sha256 of the graph before state and layout: same database, same hash. */
  hash: string;
  trail: Crumb[];
  nodes: SpecNode[]; edges: GraphEdge[];
  legend: { kinds: typeof NODE_KINDS; edges: typeof EDGE_KINDS; statuses: typeof STATUS_COLOURS };
  layout: { adapter: string; dir: "LR"; w: number; h: number };
}
export interface CanvasState { pinned: Record<string, [number, number]>; focus: string | null }
export interface Detail {
  id: string; title: string; kind: NodeKind; status?: string;
  fields: { label: string; value: string; as?: "text" | "evidence" | "code" }[];
  sides?: { recommended: string; chosen: string };
  links: { label: string; href: string }[];
  media?: { kind: "decision"; id: number };
  actions: { op: string; label: string; args: Record<string, unknown>; input?: { name: string; placeholder: string } }[];
}
export interface View {
  name: string; summary: string;
  /** The params this view reads, with what each does. */
  params: Record<string, string>;
  /** The params that key saved state: each page keeps its own pins, a text filter doesn't fork them. */
  scope: string[];
  build(db: Database, p: Params): Graph;
  detail(db: Database, id: string, p: Params): Detail;
}

// ---- where a nav target lives: the board's nested pages ----

/**
 * The page for a view and its params. Every view has the canvas page (/map/<view>?<params>), which embeds it; a
 * board page that embeds the same view (a goal's page) takes its place here, so links follow the pages.
 */
export const PAGE_OF: Record<string, (p: Params) => string | null> = {};
export function hrefOf(nav: Nav): string {
  const page = PAGE_OF[nav.view]?.(nav.params);
  if (page) return page;
  const q = new URLSearchParams(Object.entries(nav.params).sort(([a], [b]) => a.localeCompare(b))).toString();
  return `/map/${nav.view}${q ? `?${q}` : ""}`;
}

// ---- the ledger view: Ledger → goals → agent runs → their rows, one level per page ----

const HOW_RANK: Record<How, number> = { link: 0, auto: 1, run: 2, project: 3 };
/** How many of a goal's newest runs and rows the top-level Ledger shows; the rest is one "more" node. */
export const TOP_PER_GOAL = 3;
/** Past this many rows, a goal's or a run's page hangs them under the day they were written. */
export const DAY_SPLIT = 10;
const truthy = (v: string | undefined) => /^(1|true|yes|on)$/i.test(v ?? "");
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const ROLLUP = ["pending owner", "held", "in progress", "pending", "applied", "reversed", "superseded"];
const rollup = (ss: string[]) => ROLLUP.find((s) => ss.includes(s)) ?? "applied";
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;
const intParam = (v: string | undefined, name: string) => {
  if (!v) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n <= 0) throw new BoardError(`${name} is an id, not "${v}"`, "invalid", `--${name} 244`);
  return n;
};

function rowKind(r: L.Out): NodeKind {
  if (r.kind === "grant") return "grant";
  if (r.shown_status === "pending owner") return "ask";
  return ACTION_KINDS.has(r.kind) ? "action" : "decision";
}

function buildLedger(db: Database, p: Params): Graph {
  const goal = intParam(p.goal, "goal"), run = intParam(p.run, "run");
  const every = L.all(db), byId = new Map(every.map((r) => [r.id, r]));
  let rows = L.list(db, { project: p.project || undefined, kind: p.kind || undefined, basis: p.basis || undefined, status: p.status || undefined, actor: p.actor || undefined, text: p.text || undefined, goal });
  if (p.projects) { const keep = new Set(p.projects.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)); rows = rows.filter((r) => keep.has(r.project.toLowerCase())); }
  rows.sort((a, b) => b.id - a.id); // newest first: the order every list in the map keeps
  const runs = runsOf(every), gs = goalsOf(db, every, runs), seen = reviewsOf(every).seen;
  const goalTitle = new Map(gs.goals.map((g) => [g.id, g.title]));
  const titleOf = (g: number) => goalTitle.get(g) ?? db.query<{ title: string }, [number]>("SELECT title FROM items WHERE id = ?").get(g)?.title ?? "";
  const history = truthy(p.all);
  const base: Params = Object.fromEntries(Object.entries(p).filter(([k, v]) => v && k !== "goal" && k !== "run"));
  const navTo = (extra: Params): Nav => ({ view: "ledger", params: { ...base, ...extra } });
  const inGoal: Params = goal != null ? { goal: String(goal) } : {};

  // A chain (a row and the rows that superseded it) is one node, named by its first row so its pins survive the
  // next supersede; it shows its current row. A run is the chain decide start opened; its rows are on its own page.
  const chainId = (r: L.Out) => (r.current ? runs.root(r.id) : r.id);
  const runOf = (r: L.Out) => { const x = runs.run.get(r.id); return x != null && x !== runs.root(r.id) ? x : null; };
  const isRun = (r: L.Out) => r.current && runs.run.get(r.id) === runs.root(r.id);
  const listed = new Set(rows.map(chainId));
  const inRun = new Map<number, L.Out[]>();
  for (const r of rows) { const x = runOf(r); if (x != null && listed.has(x)) (inRun.get(x) ?? inRun.set(x, []).get(x)!).push(r); }
  const primary = (r: L.Out) => [...(gs.of.get(r.id) ?? [])].sort((a, b) => HOW_RANK[a.how] - HOW_RANK[b.how] || a.goal - b.goal);

  const nodes: GraphNode[] = [];
  const rowNode = (r: L.Out, parent: string): GraphNode => {
    const chain: L.Out[] = [];
    for (let x: L.Out | undefined = r; x; x = x.supersedes != null ? byId.get(x.supersedes) : undefined) chain.push(x);
    const v = seen.get(r.id), media = r.media ? r.media.split(",").filter(Boolean).length : 0;
    const inside = isRun(r) ? inRun.get(runs.root(r.id))?.length ?? 0 : 0;
    const opens = inside > 0 && run !== runs.root(r.id); // a run with rows opens its own page, except on that page
    const also = goal == null ? primary(r).slice(1, 3).map((x) => `also #${x.goal}`) : [];
    return {
      id: `d${chainId(r)}`, kind: isRun(r) ? "run" : rowKind(r), label: clip(r.title, 48), ...(r.kind === "merge" && !isRun(r) ? { icon: "merge" as const } : {}),
      sub: [`D${r.id}`, r.shown_status, localStamp(r.at * 1000).slice(5)].join(" · "), status: r.shown_status,
      badges: [opens ? plural(inside, "row") : "", chain.length > 1 ? `${chain.length} versions` : "", differs(r) ? "≠ recommended" : "", v ? `reviewed ${v.v}` : "", media ? plural(media, "file") : "", ...also].filter(Boolean),
      parent, ref: { kind: "decision", id: r.id }, ...(opens ? { nav: navTo({ ...inGoal, run: String(runs.root(r.id)) }) } : {}),
    };
  };
  const versions = (r: L.Out, parent: string) => {
    if (!history) return;
    for (let later = r, x = r.supersedes != null ? byId.get(r.supersedes) : undefined; x; later = x, x = x.supersedes != null ? byId.get(x.supersedes) : undefined)
      nodes.push({ id: `v${x.id}`, kind: rowKind(x), label: clip(x.title, 48), sub: `D${x.id} · ${x.shown_status} · ${localStamp(x.at * 1000).slice(5)}`, status: x.shown_status, badges: [], parent, link: later.reverses === x.id ? "reverses" : "supersedes", ref: { kind: "decision", id: x.id } });
  };
  const counts = (rs: L.Out[]) => {
    const pend = rs.filter((r) => r.shown_status === "pending owner").length, prog = rs.filter((r) => r.shown_status === "in progress").length;
    return [plural(rs.length, "row"), pend ? `${pend} pending owner` : "", prog ? `${prog} in progress` : ""].filter(Boolean).join(" · ");
  };
  /** A page's rows under its root; more than DAY_SPLIT of them hang under one node per day, newest day first. */
  const byDay = (list: L.Out[], parent: string) => {
    const put = (r: L.Out, to: string) => { const n = rowNode(r, to); nodes.push(n); versions(r, n.id); };
    if (list.length <= DAY_SPLIT) { for (const r of list) put(r, parent); return; }
    const days = new Map<string, L.Out[]>();
    for (const r of list) { const d = localStamp(r.at * 1000).slice(0, 10); (days.get(d) ?? days.set(d, []).get(d)!).push(r); }
    for (const [d, rs] of days) {
      nodes.push({ id: `y${d.replace(/-/g, "")}`, kind: "day", label: `${d.slice(5)} · ${plural(rs.length, "row")}`, sub: counts(rs), status: rollup(rs.map((r) => r.shown_status)), badges: [], parent });
      for (const r of rs) put(r, `y${d.replace(/-/g, "")}`);
    }
  };
  const trail: Graph["trail"] = [{ label: "Ledger", nav: navTo({}) }];
  if (goal != null) trail.push({ label: clip(`#${goal} ${titleOf(goal)}`, 40), nav: navTo(inGoal) });

  // One run's page: the run, and every row that says it is part of it.
  if (run != null) {
    const head = byId.get(runs.head(run));
    if (!head || runs.root(run) !== run) throw new BoardError(`D${run} doesn't start a chain`, "not_found", "a run's id is the row chaos decide start printed");
    const own = rows.filter((r) => runs.run.get(r.id) === run && runs.root(r.id) !== run);
    trail.push({ label: clip(`D${head.id} ${head.title}`, 40), nav: navTo({ ...inGoal, run: String(run) }) });
    nodes.push({ ...rowNode(head, ""), id: "root", parent: null, sub: [`D${head.id}`, head.shown_status, counts(own)].join(" · ") });
    versions(head, "root");
    byDay(own, "root");
    return { title: `Run D${run}`, nodes, edges: [], trail };
  }

  // The rows a page lists: a run's rows live on the run's page, so here they only count toward it.
  const shown = rows.filter((r) => { const x = runOf(r); return x == null || !listed.has(x); });
  const goalOfRow = (r: L.Out) => { const x = runOf(r); const hd = x != null && listed.has(x) ? byId.get(runs.head(x)) ?? r : r; return goal ?? primary(hd)[0]?.goal ?? 0; };

  // One goal's page: the goal, then its runs and rows, newest first; past a screenful, under the day they were written.
  if (goal != null) {
    nodes.push({ id: "root", kind: "goal", label: clip(`#${goal} ${titleOf(goal)}`, 48), sub: counts(rows), status: rows.length ? rollup(rows.map((r) => r.shown_status)) : "applied", badges: [], parent: null, ref: { kind: "item", id: goal } });
    byDay(shown, "root");
    return { title: `Ledger of #${goal}`, nodes, edges: [], trail };
  }

  // The top: the Ledger, its goals, and each goal's newest few; the rest is one click away.
  nodes.push({ id: "root", kind: "root", label: "Ledger", sub: counts(rows), badges: [], parent: null });
  const byGoal = new Map<number, L.Out[]>(), under = new Map<number, L.Out[]>();
  for (const r of shown) { const g = goalOfRow(r); (byGoal.get(g) ?? byGoal.set(g, []).get(g)!).push(r); }
  for (const r of rows) { const g = goalOfRow(r); (under.get(g) ?? under.set(g, []).get(g)!).push(r); }
  const order = [...byGoal.keys()].sort((a, b) => (a === 0 ? 1 : 0) - (b === 0 ? 1 : 0) || byGoal.get(b)![0].id - byGoal.get(a)![0].id);
  for (const g of order) {
    const list = byGoal.get(g)!, all = under.get(g)!;
    nodes.push(g ? { id: `g${g}`, kind: "goal", label: clip(`#${g} ${titleOf(g)}`, 44), sub: counts(all), status: rollup(all.map((r) => r.shown_status)), badges: [], parent: "root", ref: { kind: "item", id: g }, nav: navTo({ goal: String(g) }) }
      : { id: "g0", kind: "goal", label: "No goal", sub: counts(all), status: rollup(all.map((r) => r.shown_status)), badges: [], parent: "root" });
    for (const r of list.slice(0, TOP_PER_GOAL)) nodes.push(rowNode(r, `g${g}`));
    if (list.length > TOP_PER_GOAL) nodes.push(g ? { id: `m${g}`, kind: "more", label: `${list.length - TOP_PER_GOAL} more`, sub: `#${g}'s whole ledger`, badges: [], parent: `g${g}`, nav: navTo({ goal: String(g) }) }
      : { id: "m0", kind: "more", label: `${list.length - TOP_PER_GOAL} more`, sub: "in the list (no goal)", badges: [], parent: "g0" });
  }
  return { title: "Ledger", nodes, edges: [], trail };
}

function detailLedger(db: Database, id: string, p: Params): Detail {
  const every = L.all(db), byId = new Map(every.map((r) => [r.id, r]));
  const runs = runsOf(every);
  const graph = buildLedger(db, p), node = graph.nodes.find((n) => n.id === id);
  if (node && (node.kind === "goal" || node.kind === "root" || node.kind === "more" || node.kind === "day")) {
    const g = node.ref?.kind === "item" ? node.ref.id : null;
    return {
      id, title: node.label, kind: node.kind, status: node.status,
      fields: [{ label: "Rows", value: node.sub ?? "" }],
      links: [...(node.nav ? [{ label: "Open its page", href: hrefOf(node.nav) }] : []), ...(g ? [{ label: `#${g} on Focus`, href: `/work/goals#g-${g}` }] : []), { label: "The ledger as a list", href: "/approvals?lv=list#ledger" }],
      actions: [],
    };
  }
  const m = /^(?:[dv](\d+)|root)$/.exec(id);
  if (!m) throw new BoardError(`no node ${id} in the ledger map`, "not_found", "node ids look like d12, v12, g244 or root");
  const n = m[1] ? Number(m[1]) : node?.ref?.id ?? NaN;
  const r = byId.get(id.startsWith("d") ? runs.head(n) : n); // a d node is named by its chain's first row and shows its current one
  if (!r) throw new BoardError(`no ledger row D${n}`, "not_found", "chaos decisions --all lists them");
  const rv = reviewsOf(every).seen.get(r.id) ?? null;
  const gs = goalsOf(db, every, runs).of.get(r.id) ?? [];
  const chain: L.Out[] = [];
  for (let x: L.Out | undefined = byId.get(runs.root(r.id)); x; x = x.superseded_by != null ? byId.get(x.superseded_by) : undefined) chain.push(x);
  const f = (label: string, value: string | null | undefined, as?: "text" | "evidence" | "code") => (value ? [{ label, value, ...(as ? { as } : {}) }] : []);
  const pending = reviewable(r) && !rv;
  return {
    id, title: r.title, kind: runs.run.get(r.id) === runs.root(r.id) ? "run" : rowKind(r), status: r.shown_status,
    fields: [
      ...f("Row", `D${r.id}`), ...f("Status", `${r.shown_status}${r.status_why ? ` (${r.status_why})` : ""}`), ...f("Project", r.project), ...f("Kind", r.kind),
      ...f("Agent", r.agent), ...f("By", r.by), ...f("When", localStamp(r.at * 1000)), ...f("Ran", r.ran_s != null ? L.spanText(r.ran_s) : ""),
      ...f("Basis", `${L.BASIS_LABEL[r.basis]}${r.basis_ref ? `: ${r.basis_ref}` : ""}${r.grant_id ? ` (D${r.grant_id})` : ""}`),
      ...f("Scope", r.scope), ...f("Not covered", r.excludes.join(" · ")), ...f("Evidence", r.evidence, "evidence"),
      ...f("Links", r.links.map((x) => `#${x}`).join(" "), "evidence"), ...f("Goals", gs.map((x) => `#${x.goal}${x.how === "link" ? "" : ` (${x.how})`}`).join(" "), "evidence"),
      ...f("Versions", chain.length > 1 ? chain.map((x) => `D${x.id} ${x.shown_status}`).join(" → ") : "", "evidence"),
      ...f("Reviewed", rv ? `${rv.v}${rv.text ? `: ${rv.text}` : ""} (D${rv.by})` : ""),
      ...f("Change it", r.current && r.kind !== "grant" ? `chaos decide supersede ${r.id} --status applied --basis owner` : "", "code"),
    ],
    sides: { recommended: r.recommended, chosen: r.chosen },
    links: [...(node?.nav ? [{ label: "Open its page", href: hrefOf(node.nav) }] : []), { label: "In the list", href: `/approvals?d=${r.id}&lv=list${r.current ? "" : "&all=1"}#ledger` }],
    ...(r.media ? { media: { kind: "decision" as const, id: r.id } } : {}),
    actions: pending ? [
      { op: "decide.ok", label: "OK", args: { ids: String(r.id) } },
      { op: "decide.question", label: "Question", args: { id: r.id }, input: { name: "text", placeholder: `your question to ${r.by}` } },
      { op: "decide.reverse", label: "Reverse", args: { id: r.id }, input: { name: "why", placeholder: "why (required)" } },
    ] : [],
  };
}

export const VIEWS: Record<string, View> = {
  ledger: {
    name: "ledger", summary: "The decision ledger as a map, one level per page: the goals and each one's newest runs and rows; goal=<id> a goal's runs and rows; run=<id> one run's rows.",
    params: { goal: "one goal's page: its runs and rows", run: "one run's page: its rows (the id decide start printed)", project: "only this project", projects: "only these projects (comma-separated)", kind: "only this kind", basis: "only this basis", status: "only this status", actor: "only rows by this pane", text: "only rows whose words contain this", all: "history: every earlier version as a node under its row" },
    scope: ["goal", "run"],
    build: buildLedger, detail: detailLedger,
  },
};

function viewOf(name: unknown): View {
  const v = VIEWS[String(name ?? "")];
  if (!v) throw new BoardError(`no canvas view "${name}"`, "not_found", `views: ${Object.keys(VIEWS).join(", ")}`);
  return v;
}
const paramsFor = (v: View, p: Params): Params => Object.fromEntries(Object.entries(p).filter(([k, x]) => k in v.params && x !== "" && x != null).sort(([a], [b]) => a.localeCompare(b)));

// ---- state: every bit of it in the database, keyed by view, user and page ----

const EMPTY: CanvasState = { pinned: {}, focus: null };
export function ensure(db: Database) {
  db.exec("CREATE TABLE IF NOT EXISTS canvas_state (view TEXT NOT NULL, user TEXT NOT NULL, scope TEXT NOT NULL, state TEXT NOT NULL, actor TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (view, user, scope))");
}
/** The state's key within a view: the view's scope params that are set, in a fixed order. */
export const scopeOf = (v: View, p: Params) => v.scope.filter((k) => p[k]).map((k) => `${k}=${p[k]}`).join("&");
export const userOf = (ctx: Ctx) => L.byOf(ctx.actor);
export function readState(db: Database, view: string, user: string, scope: string): CanvasState {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'canvas_state'").get()) return { ...EMPTY };
  const row = db.query<{ state: string }, [string, string, string]>("SELECT state FROM canvas_state WHERE view = ? AND user = ? AND scope = ?").get(view, user, scope);
  return row ? { ...EMPTY, ...(JSON.parse(row.state) as Partial<CanvasState>) } : { ...EMPTY };
}

const ID_RE = /^(?:\*|[a-z]\w{0,40})$/;
export interface StateChange { pin?: string; unpin?: string; focus?: string; reset?: boolean }
/** One change to the caller's saved state for a view: a pin, an unpin ("*" every pin), the focused node, or a reset. */
export function changeState(db: Database, ctx: Ctx, viewName: string, p: Params, c: StateChange): CanvasState {
  const v = viewOf(viewName), user = userOf(ctx), scope = scopeOf(v, paramsFor(v, p));
  const old = c.reset ? { ...EMPTY } : readState(db, v.name, user, scope);
  for (const id of [c.unpin, c.focus, c.pin?.split(":")[0]]) if (id && !ID_RE.test(id)) throw new BoardError(`"${id}" isn't a node id`, "invalid", "node ids look like d12, g244, root or *");
  const pinned = { ...old.pinned };
  if (c.pin) {
    const m = /^([^:]+):(-?\d+(?:\.\d+)?),(-?\d+(?:\.\d+)?)$/.exec(c.pin);
    if (!m) throw new BoardError(`pin is <node>:<x>,<y>, not "${c.pin}"`, "invalid", "--pin d12:340,120");
    pinned[m[1]] = [Math.round(Number(m[2])), Math.round(Number(m[3]))];
  }
  if (c.unpin === "*") for (const k of Object.keys(pinned)) delete pinned[k];
  else if (c.unpin) delete pinned[c.unpin];
  const s: CanvasState = { pinned, focus: c.focus === undefined ? old.focus : c.focus || null };
  ensure(db);
  db.run("INSERT INTO canvas_state (view, user, scope, state, actor, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(view, user, scope) DO UPDATE SET state = excluded.state, actor = excluded.actor, at = excluded.at",
    [v.name, user, scope, JSON.stringify(s), ctx.actor, Math.floor(Date.now() / 1000)]);
  return s;
}

// ---- layout adapters: a pure function of the tree and the pins ----

export interface LayoutTree { id: string; w: number; h: number; children: LayoutTree[] }
export interface LayoutResult { pos: Record<string, { x: number; y: number }>; w: number; h: number }
export interface LayoutAdapter { name: string; layout(root: LayoutTree, pins: Record<string, [number, number]>): LayoutResult }

/** tidy-lr: a left-to-right tree. Columns by depth (as wide as their widest node), leaves stacked in order, a parent centred on its children. */
const tidyLr: LayoutAdapter = {
  name: "tidy-lr",
  layout(root, pins) {
    const PAD = 16, GX = 56, GY = 12, colW: number[] = [];
    const measure = (n: LayoutTree, d: number) => { colW[d] = Math.max(colW[d] ?? 0, n.w); n.children.forEach((c) => measure(c, d + 1)); };
    measure(root, 0);
    const colX = colW.reduce<number[]>((xs, _w, d) => [...xs, d ? xs[d - 1] + colW[d - 1] + GX : PAD], []);
    const pos: LayoutResult["pos"] = {};
    let cursor = PAD;
    const place = (n: LayoutTree, d: number): number => {
      let mid: number;
      if (!n.children.length) { mid = cursor + n.h / 2; cursor += n.h + GY; }
      else { const ms = n.children.map((c) => place(c, d + 1)); mid = (ms[0] + ms[ms.length - 1]) / 2; cursor = Math.max(cursor, mid + n.h / 2 + GY); }
      pos[n.id] = { x: colX[d], y: Math.round(mid - n.h / 2) };
      return mid;
    };
    place(root, 0);
    // A pinned node moves to its pin, and its subtree moves with it.
    const shift = (n: LayoutTree, dx: number, dy: number) => { pos[n.id] = { x: pos[n.id].x + dx, y: pos[n.id].y + dy }; n.children.forEach((c) => shift(c, dx, dy)); };
    const applyPins = (n: LayoutTree) => { const p = pins[n.id]; if (p) shift(n, p[0] - pos[n.id].x, p[1] - pos[n.id].y); n.children.forEach(applyPins); };
    applyPins(root);
    let w = 0, h = 0, minX = Infinity, minY = Infinity;
    const box = (n: LayoutTree) => { const p = pos[n.id]; w = Math.max(w, p.x + n.w); h = Math.max(h, p.y + n.h); minX = Math.min(minX, p.x); minY = Math.min(minY, p.y); n.children.forEach(box); };
    box(root);
    // Keep everything on the canvas when a pin goes left of or above the edge.
    const dx = Math.min(0, minX - PAD), dy = Math.min(0, minY - PAD);
    if (dx || dy) { for (const k of Object.keys(pos)) pos[k] = { x: pos[k].x - dx, y: pos[k].y - dy }; w -= dx; h -= dy; }
    return { pos, w: w + PAD, h: h + PAD };
  },
};
/**
 * dagre-lr (the default): @dagrejs/dagre's layered layout, left to right, the way n8n places a flow. A pin moves
 * only its own node.
 */
const dagreLr: LayoutAdapter = {
  name: "dagre-lr",
  layout(root, pins) {
    const d = lib<typeof Dagre>("@dagrejs/dagre");
    if (!d) return tidyLr.layout(root, pins);
    const g = new d.graphlib.Graph();
    g.setGraph({ rankdir: "LR", nodesep: 22, ranksep: 90, marginx: 24, marginy: 24 });
    g.setDefaultEdgeLabel(() => ({}));
    const add = (n: LayoutTree) => { g.setNode(n.id, { width: n.w, height: n.h }); for (const c of n.children) { add(c); g.setEdge(n.id, c.id); } };
    add(root);
    d.layout(g);
    const pos: LayoutResult["pos"] = {}, size: Record<string, [number, number]> = {};
    for (const id of g.nodes()) { const n = g.node(id) as { x: number; y: number; width: number; height: number }; pos[id] = pins[id] ? { x: pins[id][0], y: pins[id][1] } : { x: Math.round(n.x - n.width / 2), y: Math.round(n.y - n.height / 2) }; size[id] = [n.width, n.height]; }
    const xs = Object.keys(pos), minX = Math.min(...xs.map((k) => pos[k].x)), minY = Math.min(...xs.map((k) => pos[k].y));
    const dx = Math.min(0, minX - 24), dy = Math.min(0, minY - 24);
    for (const k of xs) pos[k] = { x: pos[k].x - dx, y: pos[k].y - dy };
    return { pos, w: Math.max(...xs.map((k) => pos[k].x + size[k][0])) + 24, h: Math.max(...xs.map((k) => pos[k].y + size[k][1])) + 24 };
  },
};
export const LAYOUTS: Record<string, LayoutAdapter> = { "dagre-lr": dagreLr, "tidy-lr": tidyLr };
export const DEFAULT_LAYOUT = "dagre-lr";

/** A cache, not state: a layout is a pure function of its input, so dropping this changes no answer. */
const memo = new Map<string, LayoutResult>();
function laidOut(adapter: LayoutAdapter, root: LayoutTree, pins: Record<string, [number, number]>): LayoutResult {
  const key = createHash("sha256").update(JSON.stringify([adapter.name, root, pins])).digest("hex");
  const hit = memo.get(key);
  if (hit) return hit;
  const r = adapter.layout(root, pins);
  memo.set(key, r);
  if (memo.size > 64) memo.delete(memo.keys().next().value!);
  return r;
}

// ---- the spec ----

/** Every node is a card; a "more" card is smaller. Badges sit on a line under the card, so they add to its height. */
export const CARD = { w: 300, h: 64, more: { w: 200, h: 48 }, badges: 18 };
const cardOf = (n: GraphNode) => (n.kind === "more" || n.kind === "day" ? CARD.more : { w: CARD.w, h: CARD.h + (n.badges.length ? CARD.badges : 0) });
/** A node's line under its label: its sub line and badges. */
export const subLine = (n: GraphNode) => [n.sub, ...n.badges].filter(Boolean).join(" · ");

export interface SpecOpts { user?: string; layout?: string }
/** The spec for a view: its graph, the caller's saved pins and focus, laid out. Reads the database and nothing else. */
export function spec(db: Database, viewName: string, p: Params = {}, o: SpecOpts = {}): Spec {
  const v = viewOf(viewName);
  const params = paramsFor(v, p);
  const g = v.build(db, params);
  const hash = createHash("sha256").update(JSON.stringify([v.name, params, g])).digest("hex");
  const s = readState(db, v.name, o.user ?? "owner", scopeOf(v, params));
  const kids = new Map<string, GraphNode[]>();
  for (const n of g.nodes) if (n.parent) (kids.get(n.parent) ?? kids.set(n.parent, []).get(n.parent)!).push(n);
  const out: SpecNode[] = [];
  const tree = (n: GraphNode, depth: number): LayoutTree => {
    const c = cardOf(n);
    const sn: SpecNode = { ...n, depth, href: n.nav ? hrefOf(n.nav) : null, focused: s.focus === n.id, pinned: !!s.pinned[n.id], x: 0, y: 0, w: c.w, h: c.h };
    out.push(sn);
    return { id: n.id, w: sn.w, h: sn.h, children: (kids.get(n.id) ?? []).map((c) => tree(c, depth + 1)) };
  };
  const root = g.nodes.find((n) => n.parent == null);
  if (!root) throw new BoardError(`the ${v.name} view drew nothing`, "not_found", "check the params");
  const adapter = LAYOUTS[o.layout ?? DEFAULT_LAYOUT] ?? dagreLr;
  const lay = laidOut(adapter, tree(root, 0), s.pinned);
  for (const n of out) Object.assign(n, lay.pos[n.id]);
  const ids = new Set(out.map((n) => n.id));
  const edges: GraphEdge[] = [...out.filter((n) => n.parent && ids.has(n.parent)).map((n) => ({ from: n.parent!, to: n.id, kind: n.link ?? "part_of" })), ...g.edges.filter((e) => ids.has(e.from) && ids.has(e.to))];
  return { view: v.name, params, title: g.title, hash, trail: g.trail.map((c) => ({ ...c, href: hrefOf(c.nav) })), nodes: out, edges, legend: { kinds: NODE_KINDS, edges: EDGE_KINDS, statuses: STATUS_COLOURS }, layout: { adapter: adapter.name, dir: "LR", w: lay.w, h: lay.h } };
}

export function detail(db: Database, viewName: string, id: string, p: Params = {}): Detail {
  const v = viewOf(viewName);
  return v.detail(db, id, paramsFor(v, p));
}

// ---- renderers: a spec in, a string out ----

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const colour = (status?: string) => STATUS_COLOURS[status ?? "open"] ?? STATUS_COLOURS.open;

/** Each icon's tile colour (a theme token, the light theme's value behind it) and its glyph: our own paths on a 16×16 grid. */
export const ICONS: Record<Icon, { cssVar: string; hex: string; path: string }> = {
  root: { cssVar: "--muted", hex: "#77756f", path: "M3 3h10M3 6.5h10M3 10h10M3 13.5h6" },
  goal: { cssVar: "--tag-8", hex: "#6a4cc4", path: "M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0-11M8 5.5a2.5 2.5 0 1 0 0 5a2.5 2.5 0 1 0 0-5" },
  run: { cssVar: "--tag-1", hex: "#3355cc", path: "M5 3.5v9l7.5-4.5z" },
  decision: { cssVar: "--tag-5", hex: "#0f7f8a", path: "M8 2l6 6l-6 6l-6-6z" },
  action: { cssVar: "--tag-2", hex: "#2f8a4c", path: "M9 2L4 9h4l-1 5l5-7H8z" },
  merge: { cssVar: "--tag-4", hex: "#a33ea1", path: "M5 3v10M5 7c0 3 6 2 6 6M5 3.5a1.2 1.2 0 1 0 0 .1M11 13a1.2 1.2 0 1 0 0 .1" },
  grant: { cssVar: "--tag-6", hex: "#8a6d00", path: "M6 4a3 3 0 1 0 0 6a3 3 0 1 0 0-6M8.6 8.6L14 14M12 12l-1.5 1.5" },
  ask: { cssVar: "--tag-3", hex: "#b3541e", path: "M4 14V2.5h8l-2 3l2 3H4" },
  more: { cssVar: "--muted", hex: "#77756f", path: "M4 8h.1M8 8h.1M12 8h.1" },
  day: { cssVar: "--tag-7", hex: "#c0392b", path: "M3 4.5h10v8.5H3zM3 7.5h10M6 3v3M10 3v3" },
};
const EDGE_WORDS: Record<EdgeKind, string> = { part_of: "part of", supersedes: "supersedes", reverses: "reverses", unblocks: "unblocks" };

/** The SVG's own styles: theme tokens with the light theme's values behind them, so it stands alone too. */
function svgStyle(): string {
  const st = Object.entries(STATUS_COLOURS).map(([k, c]) => `.cv .s-${slug(k)}{--cv-s:var(${c.cssVar},${c.hex})}`).join("");
  const ic = Object.entries(ICONS).map(([k, c]) => `.cv .i-${k}{--cv-i:var(${c.cssVar},${c.hex})}`).join("");
  return `<style>.cv{font:12px system-ui,-apple-system,"Segoe UI",sans-serif}`
    + `.cv .cv-card{fill:var(--surface,#fff);stroke:var(--border,#d8d6d0);stroke-width:1.2}`
    + `.cv .cv-ring{fill:none;stroke:var(--accent,#3355cc);stroke-width:2.5;opacity:0}.cv .focused .cv-ring{opacity:1}`
    + `.cv .cv-tile{fill:var(--cv-i)}.cv .cv-glyph{fill:none;stroke:#fff;stroke-width:1.6;stroke-linecap:round;stroke-linejoin:round}.cv .i-decision .cv-glyph,.cv .i-run .cv-glyph,.cv .i-action .cv-glyph{fill:#fff}`
    + `.cv .cv-title{fill:var(--text,#1d1d1b);font-weight:650;font-size:13px}.cv .cv-sub{fill:var(--muted,#77756f);font-size:11px}`
    + `.cv .cv-badges{fill:var(--muted,#77756f);font-size:10.5px}.cv .cv-dot{fill:var(--cv-s)}`
    + `.cv .cv-port{fill:var(--surface,#fff);stroke:var(--muted,#9a978f);stroke-width:1.4}.cv .cv-open{fill:none;stroke:var(--muted,#9a978f);stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round}`
    + `.cv .k-more .cv-card{stroke-dasharray:5 4;fill:var(--bg,#f6f6f4)}.cv .k-more .cv-title{font-weight:500}`
    + `.cv .cv-line{fill:none;stroke:var(--muted,#9a978f);stroke-width:1.6;opacity:.75}.cv .cv-hit{fill:none;stroke:transparent;stroke-width:14}`
    + `.cv .e-supersedes .cv-line{stroke-dasharray:6 4}.cv .e-reverses .cv-line{stroke-dasharray:6 4;stroke:var(--err,#c0392b)}.cv .e-unblocks .cv-line{stroke-dasharray:2 4}`
    + `.cv .cv-elabel{opacity:0;pointer-events:none;font-size:11px}.cv .cv-elabel rect{fill:var(--surface,#fff);stroke:var(--border,#d8d6d0)}.cv .cv-elabel text{fill:var(--text,#1d1d1b)}.cv .cv-edge:hover .cv-elabel{opacity:1}.cv .cv-edge:hover .cv-line{opacity:1;stroke-width:2.2}`
    + `${st}${ic}</style>`;
}

/** A left-to-right curve between two ports and its middle: xyflow's getBezierPath, or the same shape by hand without it. */
function bezier(sx: number, sy: number, tx: number, ty: number): [string, number, number] {
  const xy = lib<typeof XY>("@xyflow/system");
  if (xy) { const [d, lx, ly] = xy.getBezierPath({ sourceX: sx, sourceY: sy, sourcePosition: xy.Position.Right, targetX: tx, targetY: ty, targetPosition: xy.Position.Left }); return [d, lx, ly]; }
  const c = Math.max(Math.abs(tx - sx) / 2, 25);
  return [`M${sx},${sy} C${sx + c},${sy} ${tx - c},${ty} ${tx},${ty}`, (sx + tx) / 2, (sy + ty) / 2];
}

function svg(s: Spec): string {
  const byId = new Map(s.nodes.map((n) => [n.id, n]));
  const cardH = (n: SpecNode) => (n.kind === "more" || n.kind === "day" ? n.h : CARD.h);
  const edge = (e: GraphEdge) => {
    const a = byId.get(e.from)!, b = byId.get(e.to)!;
    const [d, lx, ly] = bezier(a.x + a.w, a.y + cardH(a) / 2, b.x - 6, b.y + cardH(b) / 2);
    const word = EDGE_WORDS[e.kind], lw = word.length * 6 + 12;
    return `<g class="cv-edge e-${e.kind}" data-from="${esc(e.from)}" data-to="${esc(e.to)}"><path class="cv-hit" d="${d}"/><path class="cv-line" d="${d}" marker-end="url(#cv-arrow)"/>`
      + `<g class="cv-elabel" transform="translate(${Math.round(lx)},${Math.round(ly)})"><rect x="${-lw / 2}" y="-9" width="${lw}" height="18" rx="9"/><text text-anchor="middle" y="4">${word}</text></g></g>`;
  };
  const node = (n: SpecNode) => {
    const h = cardH(n), more = n.kind === "more" || n.kind === "day", icon = ICONS[n.icon ?? n.kind];
    const tile = more ? 28 : 40, ty = (h - tile) / 2, tx = more ? 10 : 12, textX = tx + tile + 12;
    const room = Math.floor((n.w - textX - 24) / 7.2), subRoom = Math.floor((n.w - textX - 12) / 6);
    const title = more ? `<text class="cv-title" x="${textX}" y="${h / 2 + 4}">${esc(clip(n.label, room))}</text>`
      : `<text class="cv-title" x="${textX}" y="${h / 2 - 4}">${esc(clip(n.label, room))}</text>${n.sub ? `<text class="cv-sub" x="${textX}" y="${h / 2 + 13}">${esc(clip(n.sub, subRoom))}</text>` : ""}`;
    const glyph = `<g transform="translate(${tx + (tile - 16 * (tile / 40) * 1.25) / 2},${ty + (tile - 16 * (tile / 40) * 1.25) / 2}) scale(${(tile / 40) * 1.25})"><path class="cv-glyph" d="${icon.path}"/></g>`;
    const ports = `${n.parent ? `<circle class="cv-port" cx="0" cy="${h / 2}" r="4.5"/>` : ""}${s.nodes.some((x) => x.parent === n.id) ? `<circle class="cv-port" cx="${n.w}" cy="${h / 2}" r="4.5"/>` : ""}`;
    const open = n.href ? `<path class="cv-open" d="M${n.w - 18} ${h - 9}l4-4l-4-4" transform="translate(0,-${h / 2 - 9})"/>` : "";
    const badges = n.badges.length && !more ? `<text class="cv-badges" x="4" y="${h + 13}">${esc(clip(n.badges.join(" · "), 46))}</text>` : "";
    const ref = n.ref ? ` data-ref="${n.ref.kind}:${n.ref.id}"` : "";
    return `<g class="cv-node nopan k-${n.kind} i-${n.icon ?? n.kind} s-${slug(n.status ?? "open")}${n.focused ? " focused" : ""}${n.href ? " nav" : ""}" data-id="${esc(n.id)}"${ref}${n.href ? ` data-href="${esc(n.href)}"` : ""} tabindex="0" role="button" aria-label="${esc(`${n.label}${n.sub ? `, ${n.sub}` : ""}${n.href ? ", double-click opens its page" : ""}`)}" transform="translate(${n.x},${n.y})">`
      + `<g class="cv-lift"><title>${esc([n.label, subLine(n)].filter(Boolean).join("\n"))}</title><rect class="cv-ring" x="-4" y="-4" width="${n.w + 8}" height="${h + 8}" rx="13"/><rect class="cv-card" width="${n.w}" height="${h}" rx="10"/>`
      + `<rect class="cv-tile" x="${tx}" y="${ty}" width="${tile}" height="${tile}" rx="${more ? 6 : 8}"/>${glyph}${title}${n.status && !more ? `<circle class="cv-dot" cx="${n.w - 12}" cy="12" r="4.5"><title>${esc(n.status)}</title></circle>` : ""}${open}${ports}</g>${badges}</g>`;
  };
  return `<svg xmlns="http://www.w3.org/2000/svg" class="cv" viewBox="0 0 ${s.layout.w} ${s.layout.h}" width="${s.layout.w}" height="${s.layout.h}" role="group" aria-label="${esc(s.title)}" data-view="${esc(s.view)}" data-hash="${s.hash}">${svgStyle()}<defs><marker id="cv-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,1 L9,5 L0,9 z" fill="var(--muted,#9a978f)"/></marker></defs><g class="cv-edges">${s.edges.map(edge).join("")}</g><g class="cv-nodes">${s.nodes.map(node).join("")}</g></svg>`;
}

const mmText = (s: string) => s.replace(/"/g, "#quot;").replace(/[\r\n]+/g, " ");
const MM_FLOW: Record<NodeKind, [string, string]> = { root: ["((", "))"], goal: ["{{", "}}"], run: ["(", ")"], decision: ["{", "}"], action: ["[", "]"], grant: ["[[", "]]"], ask: [">", "]"], more: ["[/", "/]"], day: ["[(", ")]"] };
function mermaidFlowchart(s: Spec, base = ""): string {
  const lines = ["flowchart LR"];
  for (const n of s.nodes) { const [a, b] = MM_FLOW[n.kind]; lines.push(`  ${n.id}${a}"${mmText(n.label)}${n.sub ? `<br/><small>${mmText(n.sub)}</small>` : ""}"${b}`); }
  const red: number[] = [];
  s.edges.forEach((e, i) => {
    if (e.kind === "part_of") lines.push(`  ${e.from} --- ${e.to}`);
    else { lines.push(`  ${e.from} -. ${e.kind} .-> ${e.to}`); if (e.kind === "reverses") red.push(i); }
  });
  if (red.length) lines.push(`  linkStyle ${red.join(",")} stroke:${STATUS_COLOURS.reversed.hex}`);
  for (const n of s.nodes) if (n.href) lines.push(`  click ${n.id} "${base}${n.href}"`);
  const by = new Map<string, string[]>();
  for (const n of s.nodes) if (n.status) (by.get(n.status) ?? by.set(n.status, []).get(n.status)!).push(n.id);
  for (const [st, ids] of [...by].sort(([a], [b]) => a.localeCompare(b))) {
    const c = colour(st).hex, cls = `s_${slug(st).replace(/-/g, "_")}`;
    lines.push(`  classDef ${cls} stroke:${c},stroke-width:2px`, `  class ${ids.join(",")} ${cls}`);
  }
  return lines.join("\n");
}
const MM_MIND: Record<NodeKind, [string, string]> = { root: ["((", "))"], goal: ["{{", "}}"], run: ["(", ")"], decision: ["[", "]"], action: ["[", "]"], grant: [")", "("], ask: ["))", "(("], more: ["[", "]"], day: ["(", ")"] };
function mermaidMindmap(s: Spec): string {
  const clean = (t: string) => t.replace(/[()[\]{}"]/g, " ").replace(/\s+/g, " ").trim();
  return ["mindmap", ...s.nodes.map((n) => { const [a, b] = MM_MIND[n.kind]; return `${"  ".repeat(n.depth + 1)}${n.id}${a}${clean(n.label)}${b}`; })].join("\n");
}

const GLYPH: Record<NodeKind, string> = { root: "", goal: "◇", run: "▷", decision: "◆", action: "■", grant: "▣", ask: "⚑", more: "…", day: "▦" };
/** The CLI words that open a nav target: `chaos canvas ledger --goal 244`. */
const cliOf = (nav: Nav) => `chaos canvas ${nav.view}${Object.entries(nav.params).map(([k, v]) => ` --${k} ${/^[\w.,-]+$/.test(v) ? v : JSON.stringify(v)}`).join("")}`;
function textTree(s: Spec): string {
  const lines = [s.trail.map((c) => c.label).join(" › ")];
  const kids = new Map<string, SpecNode[]>();
  for (const n of s.nodes) if (n.parent) (kids.get(n.parent) ?? kids.set(n.parent, []).get(n.parent)!).push(n);
  const line = (n: SpecNode) => `${GLYPH[n.kind] ? `${GLYPH[n.kind]} ` : ""}${n.label}${n.sub ? `  ${n.sub}` : ""}${n.badges.length ? `  [${n.badges.join(", ")}]` : ""}${n.nav ? `  › ${cliOf(n.nav)}` : ""}`;
  const walk = (n: SpecNode, pre: string) => {
    const ks = kids.get(n.id) ?? [];
    ks.forEach((k, i) => { const last = i === ks.length - 1; lines.push(`${pre}${last ? "└─ " : "├─ "}${line(k)}`); walk(k, `${pre}${last ? "   " : "│  "}`); });
  };
  lines.push(line(s.nodes[0]));
  walk(s.nodes[0], "");
  return lines.join("\n");
}

/** For a phone: the nodes in order, short labels, where each goes, no geometry. */
function compact(s: Spec): string {
  return JSON.stringify({ title: s.title, hash: s.hash, trail: s.trail.map((c) => ({ t: c.label, href: c.href })), nodes: s.nodes.map((n) => ({ id: n.id, d: n.depth, k: n.kind, t: clip(n.label, 32), s: n.status ?? null, href: n.href ?? undefined, ref: n.ref ? `${n.ref.kind}:${n.ref.id}` : undefined })) });
}

export interface Renderer { format: string; type: string; render(s: Spec, o?: { style?: string; base?: string }): string }
export const RENDERERS: Record<string, Renderer> = {
  json: { format: "json", type: "application/json", render: (s) => JSON.stringify(s) },
  svg: { format: "svg", type: "image/svg+xml", render: svg },
  mermaid: { format: "mermaid", type: "text/plain; charset=utf-8", render: (s, o) => (o?.style === "mindmap" ? mermaidMindmap(s) : mermaidFlowchart(s, o?.base)) },
  text: { format: "text", type: "text/plain; charset=utf-8", render: textTree },
  compact: { format: "compact", type: "application/json", render: compact },
};
export function render(s: Spec, format: string, o: { style?: string; base?: string } = {}): string {
  const r = RENDERERS[format];
  if (!r) throw new BoardError(`no renderer "${format}"`, "invalid", `formats: ${Object.keys(RENDERERS).join(", ")}`);
  return r.render(s, o);
}

// ---- commands and HTTP ----

const s = (description: string, e?: readonly string[]) => ({ type: "string" as const, description, ...(e ? { enum: [...e] } : {}) });
const VIEW_PROPS = { goal: s("one goal's page: its runs and rows"), run: s("one run's page: its rows (the id decide start printed)"), project: s("only this project"), projects: s("only these projects (comma-separated)"), kind: s("only this kind"), basis: s("only this basis"), status: s("only this status"), actor: s("only rows by this pane"), text: s("only rows whose words contain this"), all: { type: "boolean" as const, description: "history: every earlier version as a node under its row" } };
const paramsOf = (a: Record<string, unknown>): Params => Object.fromEntries(Object.entries(a).filter(([k, v]) => k in VIEW_PROPS && v !== undefined && v !== "" && v !== false).map(([k, v]) => [k, String(v)]));
const viewsOut = () => {
  const views = Object.values(VIEWS).map((v) => ({ name: v.name, summary: v.summary, params: v.params, scope: v.scope }));
  return { views, formats: Object.keys(RENDERERS), layouts: Object.keys(LAYOUTS), compact: `${views.map((v) => `${v.name.padEnd(10)} ${v.summary}\n${" ".repeat(11)}params: ${Object.keys(v.params).join(", ")}`).join("\n")}\nformats: ${Object.keys(RENDERERS).join(", ")}` };
};

export const COMMANDS: Command[] = [
  {
    name: "canvas",
    summary: "Draw a view as a graph spec, or render it. ledger: the goals and each one's newest runs and rows; --goal <id> a goal's runs and rows; --run <id> one run's rows. --format json (the spec), svg, mermaid (--style flowchart or mindmap), text (a tree; a node with more under it names the command that opens it) or compact (a phone). Read-only.",
    props: { view: s("the view", Object.keys(VIEWS)), format: s("json, svg, mermaid, text or compact (default text)", Object.keys(RENDERERS)), style: s("mermaid style: flowchart (default) or mindmap", ["flowchart", "mindmap"]), ...VIEW_PROPS },
    positional: ["view"],
    run: (db, a, ctx) => {
      const sp = spec(db, String(a.view ?? "ledger"), paramsOf(a), { user: userOf(ctx) });
      const format = String(a.format ?? "text");
      if (format === "json") return { spec: sp };
      return { view: sp.view, hash: sp.hash, format, compact: render(sp, format, { style: a.style }) };
    },
  },
  {
    name: "canvas.node",
    summary: "One node of a canvas view in full: for a ledger row every field, recommended and chosen, evidence, versions, and the review actions open to the owner. Read-only.",
    props: { view: s("the view", Object.keys(VIEWS)), id: s("the node id (d12, v12, g244, root)"), ...VIEW_PROPS },
    required: ["view", "id"], positional: ["view", "id"],
    run: (db, a) => {
      const d = detail(db, String(a.view), String(a.id), paramsOf(a));
      const sideRows = d.sides ? [d.sides.recommended ? `${"Recommended".padEnd(12)} ${d.sides.recommended}` : "", d.sides.chosen ? `${"Chosen".padEnd(12)} ${d.sides.chosen}` : ""] : [];
      return { node: d, compact: [d.title, ...d.fields.map((f) => `${f.label.padEnd(12)} ${f.value}`), ...sideRows].filter(Boolean).join("\n") };
    },
  },
  {
    name: "canvas.state", write: true,
    summary: "Change your saved state for a view (kept in the board's database, per view, user and page): --pin <id>:<x>,<y>, --unpin <id> ('*' every pin), --focus <id> ('' none), --reset.",
    props: { view: s("the view", Object.keys(VIEWS)), pin: s("pin a node at a position: <id>:<x>,<y>"), unpin: s("drop a node's pin ('*' every pin)"), focus: s("the node in focus ('' for none)"), reset: { type: "boolean", description: "forget this page's saved state" }, goal: VIEW_PROPS.goal, run: VIEW_PROPS.run },
    required: ["view"], positional: ["view"],
    run: (db, a, ctx) => {
      const st = changeState(db, ctx, String(a.view), paramsOf(a), a);
      return { state: st, compact: `saved: ${Object.keys(st.pinned).length} pinned${st.focus ? `, focus ${st.focus}` : ""}` };
    },
  },
  {
    name: "canvas.views",
    summary: "The views the canvas service draws, with their params and the formats it renders. Read-only.",
    props: {},
    run: () => viewsOut(),
  },
];

/** GET /api/canvas (the views), /api/canvas/<view>?<params>&format=…, /api/canvas/<view>/node/<id>. The page is the owner. */
export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/canvas" && !url.pathname.startsWith("/api/canvas/")) return null;
  const parts = url.pathname.split("/").filter(Boolean).slice(2).map(decodeURIComponent);
  const q = url.searchParams, p: Params = {};
  for (const k of Object.keys(VIEW_PROPS)) { const v = q.get(k); if (v) p[k] = v; }
  try {
    if (!parts.length) return Response.json(viewsOut());
    if (parts[1] === "node" && parts[2]) return Response.json(detail(db, parts[0], parts[2], p));
    const sp = spec(db, parts[0], p, { user: "owner" });
    const format = q.get("format") ?? "json";
    if (format === "json" && q.get("with") === "svg") return Response.json({ ...sp, svg: render(sp, "svg") });
    return new Response(render(sp, format, { style: q.get("style") ?? undefined, base: url.origin }), { headers: { "content-type": RENDERERS[format]?.type ?? "text/plain", "cache-control": "no-cache" } });
  } catch (e) {
    if (e instanceof BoardError) return Response.json({ error: e.message, code: e.code, fix: e.fix }, { status: e.code === "not_found" ? 404 : 400 });
    throw e;
  }
}

/** The browser half of the libraries (canvas-vendor.ts: @xyflow/system's pan, zoom and minimap), bundled once on first request. */
let vendor: Promise<string> | null = null; // a cache: the bundle is a pure function of the installed packages
export async function vendorScript(): Promise<Response> {
  vendor ??= Bun.build({ entrypoints: [`${import.meta.dir}/canvas-vendor.ts`], target: "browser", format: "iife", minify: true }).then((r) => {
    if (!r.success) { vendor = null; throw new Error(r.logs.map(String).join("\n")); }
    return r.outputs[0].text();
  });
  return new Response(await vendor, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } });
}
