// Closing a focus (docs/work-items.md, "Closing a focus"). A focus is a tag: its goals (tagged with it, or with
// <tag>-p<N> for an umbrella tag) and its items (so tagged, or linked to those goals). `board focus close <tag>`
// previews: every open item arrives with its action already chosen (carry to the next focus, park, close, keep
// in another focus), needs-you items first, and nothing changes. --apply, by the owner only, does it in one
// transaction, closes the goals and writes a journal row with each item's state before. `board focus reopen`
// restores from that row; an item changed since the close is left as it is and named. A closed focus shows as
// one summary line on the Focus page.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { BoardError, item, ops, tagsOf, type Ctx, type Item } from "./store";
import { transition } from "./lifecycle";
import { list as runList } from "./runs";
import { blockedBy } from "./brief";
import { goalLink, goalUnlink } from "./views";

export type Action = "carry" | "park" | "close" | "keep";
const ACTIONS: Action[] = ["carry", "park", "close", "keep"];
const LIVE_S = 3 * 86_400; // changed within 3 days (or a run on it): still live, so carried
const isPhase = (t: string) => /-p\d+$/i.test(t);
const clip = (s: string, n: number) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

export interface Row {
  id: number; title: string; owner: string | null; age_d: number; needs_you: boolean;
  action: Action; choice: "default" | "yours";
  to: string | null; // the focus a carry goes to
  also: number[]; // the other open goals that keep it
  blocks: number[]; // open items whose note or last report says they wait on it
  for: string | null; // what it adds to the focus (its goal link's line), shown when nothing names it as a blocker
}
interface Target { tag: string; goal: number; title: string; table: string }
interface RunRef { id: number; item: number; label: string }
export interface Preview {
  tag: string; title: string; goal: number | null; target: Target | null;
  done: number; rows: Row[]; goals: number[]; // goals: the open ones the close closes
  hide: number[]; // every goal of the focus, open or done: the Focus page shows the closed focus as one line instead
  runs: { running: RunRef[]; stale: RunRef[] };
  panes: Record<string, number[]>; // a pane's open items in other focuses (it owns work on both sides)
  summary: string;
}
interface Prior { status: string; table: number; needs_you: number; kind: string; tags: string[]; links: { goal: number; contributes: string }[] }
interface Plan { rows: { id: number; action: Action; choice: Row["choice"]; prior: Prior }[]; goals: number[]; hide: number[]; target: Target | null }

function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS focus_closes (id INTEGER PRIMARY KEY, tag TEXT NOT NULL, title TEXT NOT NULL, goal INTEGER,
    at INTEGER NOT NULL, by TEXT NOT NULL, summary TEXT NOT NULL, plan TEXT NOT NULL, mark INTEGER NOT NULL, reopened_at INTEGER, reopened_by TEXT)`);
}

/** The closes still in force (not reopened), newest first. */
export function activeCloses(db: Database): { id: number; tag: string; title: string; at: number; summary: string; plan: Plan }[] {
  ensure(db);
  return db.query<any, []>("SELECT id, tag, title, at, summary, plan FROM focus_closes WHERE reopened_at IS NULL ORDER BY id DESC").all()
    .map((r) => ({ ...r, plan: JSON.parse(r.plan) as Plan }));
}

/** "closed <focus>" for an item a close parked or closed (so a later needs-you says where it came from). */
export function closedFrom(db: Database): Map<number, string> {
  const out = new Map<number, string>();
  for (const c of activeCloses(db)) for (const r of c.plan.rows) if ((r.action === "park" || r.action === "close") && !out.has(r.id)) out.set(r.id, `closed ${c.title}`);
  return out;
}

const tagsMatch = (tags: string[], focus: string) => tags.some((t) => t === focus || (!isPhase(focus) && t.startsWith(`${focus}-p`) && isPhase(t)));
const ids = (v: unknown): number[] => (Array.isArray(v) ? v : String(v ?? "").split(/[\s,]+/)).filter((x) => String(x).trim()).map((x) => Number(String(x).replace(/^#/, "")));

export function preview(db: Database, tag: string, a: { carry?: unknown; park?: unknown; close?: unknown; keep?: unknown; to?: string } = {}, now = Math.floor(Date.now() / 1000)): Preview {
  ensure(db);
  if (activeCloses(db).some((c) => c.tag === tag)) throw new BoardError(`focus ${tag} is closed`, "conflict", `board focus reopen ${tag}`);
  const live = db.query<Item, []>("SELECT * FROM live_items").all();
  const tags = new Map(live.map((i) => [i.id, tagsOf(db, i.id)]));
  const goals = live.filter((i) => i.kind === "goal");
  const mine = goals.filter((g) => tagsMatch(tags.get(g.id)!, tag));
  const mineIds = new Set(mine.map((g) => g.id));
  const linksOf = db.query<{ goal_id: number; contributes: string }, [number]>("SELECT goal_id, contributes FROM goal_links WHERE item_id = ?");
  const members = live.filter((i) => i.kind !== "goal" && (tagsMatch(tags.get(i.id)!, tag) || linksOf.all(i.id).some((l) => mineIds.has(l.goal_id))));
  if (!members.length && !mine.length) throw new BoardError(`no focus tagged ${tag}`, "not_found", "the focus tags are on the goals: board goals");
  const umbrella = mine.find((g) => tags.get(g.id)!.includes(tag)) ?? null;
  const title = umbrella?.title ?? tag;

  // The other open goals (the other focuses), each with the tag that names it.
  const others = goals.filter((g) => g.status === "open" && !mineIds.has(g.id));
  const target = pickTarget(db, others, tags, a.to);
  const sharedWith = (i: Item) => {
    const linked = linksOf.all(i.id).map((l) => l.goal_id).filter((g) => others.some((o) => o.id === g));
    const tagged = others.filter((o) => tags.get(o.id)!.some((t) => !tagsMatch([t], tag) && tagsMatch(tags.get(i.id)!, t))).map((o) => o.id);
    return [...new Set([...linked, ...tagged])].sort((x, y) => x - y);
  };

  const runs = runList(db, {}).filter((r) => r.state === "running" || r.state === "stale");
  const memberIds = new Set(members.map((i) => i.id));
  const runRefs = (state: string) => runs.filter((r) => r.state === state).flatMap((r) => r.items.filter((i) => memberIds.has(i)).slice(0, 1).map((i) => ({ id: r.id, item: i, label: r.label })));
  const withRun = new Set(runs.flatMap((r) => r.items));

  // What each open item blocks: the open items whose note or last report say they wait on it.
  const lastReport = db.query<{ text: string }, [number]>("SELECT text FROM item_reports WHERE item_id = ? ORDER BY id DESC LIMIT 1");
  const blocks = new Map<number, number[]>();
  for (const i of live) if (i.status === "open" && /#\d/.test(i.meta + (lastReport.get(i.id)?.text ?? "")))
    for (const b of blockedBy(db, `${i.meta} ${lastReport.get(i.id)?.text ?? ""}`, i.id)) blocks.set(b, [...(blocks.get(b) ?? []), i.id]);

  const chosen = new Map<number, Action>();
  for (const act of ACTIONS) for (const id of ids(a[act])) {
    if (!memberIds.has(id) || item(db, id).status !== "open") throw new BoardError(`#${id} is not in focus ${tag} (or isn't open)`, "invalid", `board focus close ${tag} lists its rows`);
    if (act === "carry" && !target) throw new BoardError("nothing to carry to: no other open focus", "invalid", "--to <tag> names one, or park it");
    chosen.set(id, act);
  }

  const rows: Row[] = members.filter((i) => i.status === "open").map((i) => {
    const also = sharedWith(i);
    const optional = /^optional\b/i.test(i.title) || /^optional\b/i.test(i.ask ?? "");
    const isLive = now - i.updated_at < LIVE_S || withRun.has(i.id);
    // Never close by default: a close is the owner's call. A needs-you item is carried or parked.
    const def: Action = also.length ? "keep" : isLive && !optional && target ? "carry" : "park";
    const action = chosen.get(i.id) ?? def;
    return {
      id: i.id, title: i.title, owner: i.claimed_by || i.owner_pane || null, age_d: Math.floor((now - i.updated_at) / 86_400),
      needs_you: !!i.needs_you, action, choice: chosen.has(i.id) && chosen.get(i.id) !== def ? "yours" : "default",
      to: action === "carry" ? target!.title : null, also, blocks: (blocks.get(i.id) ?? []).sort((x, y) => x - y),
      for: linksOf.all(i.id).find((l) => mineIds.has(l.goal_id) && l.contributes.trim())?.contributes.trim() ?? null,
    };
  });
  const group = (r: Row) => (r.needs_you ? 0 : r.owner ? 1 : 2);
  rows.sort((x, y) => group(x) - group(y) || (group(x) === 1 ? x.owner!.localeCompare(y.owner!) : 0) || x.id - y.id);

  const panes: Record<string, number[]> = {};
  for (const p of new Set(rows.map((r) => r.owner).filter((o): o is string => !!o))) {
    const elsewhere = live.filter((i) => i.status === "open" && i.kind !== "goal" && !memberIds.has(i.id) && (i.claimed_by || i.owner_pane) === p).map((i) => i.id);
    if (elsewhere.length) panes[p] = elsewhere;
  }
  const done = members.filter((i) => i.status !== "open").length;
  const openGoals = mine.filter((g) => g.status === "open").map((g) => g.id);
  return { tag, title, goal: umbrella?.id ?? null, target, done, rows, goals: openGoals, hide: mine.map((g) => g.id), runs: { running: runRefs("running"), stale: runRefs("stale") }, panes, summary: `${title}: ${counts(done, rows, target, openGoals.length)}` };
}

/** --to's focus, else the top one: the first open goal with a focus tag, by table rank, pinned, position. */
function pickTarget(db: Database, others: Item[], tags: Map<number, string[]>, to?: string): Target | null {
  const rank = new Map(db.query<{ id: number; rank: number; parked: number; name: string }, []>("SELECT id, rank, parked, name FROM tables").all().map((t) => [t.id, t]));
  const ranked = others.filter((g) => { const t = rank.get(g.table_id)!; return to ? true : t.rank > 0 && !t.parked; })
    .sort((x, y) => rank.get(x.table_id)!.rank - rank.get(y.table_id)!.rank || y.pinned - x.pinned || x.pos - y.pos || x.id - y.id);
  for (const g of ranked) {
    const t = to ? (tags.get(g.id)!.includes(to) ? to : null) : tags.get(g.id)!.find((x) => !isPhase(x)) ?? null;
    if (t) return { tag: t, goal: g.id, title: g.title, table: rank.get(g.table_id)!.name };
  }
  if (to) throw new BoardError(`no open focus tagged ${to}`, "not_found", "the focus tags are on the goals: board goals");
  return null;
}

function counts(done: number, rows: Row[], target: Target | null, goals: number) {
  const n = (a: Action) => rows.filter((r) => r.action === a).length;
  return [`${done} done`, target ? `${n("carry")} carried to ${target.title}` : null, `${n("park")} parked`, `${n("keep")} kept elsewhere`, n("close") ? `${n("close")} closed` : null, `${goals} goal${goals === 1 ? "" : "s"} closed`]
    .filter(Boolean).join(" · ");
}

const ONLY_OWNER = (what: string) => new BoardError(`only the owner ${what}`, "forbidden", "the owner runs it in a terminal or from the Focus page; agents preview only");
const isOwner = (ctx: Ctx) => ctx.role === "owner" && !ctx.granted;

export function apply(db: Database, ctx: Ctx, p: Preview) {
  if (!isOwner(ctx)) throw ONLY_OWNER("applies a close");
  const r = p.runs.running[0];
  if (r) throw new BoardError(`run ${r.id} on #${r.item} is running`, "conflict", `end it first: board run end ${r.id} --state done (or failed)`);
  const parked = db.query<{ name: string }, []>("SELECT name FROM tables WHERE parked = 1 ORDER BY id LIMIT 1").get()?.name;
  if (p.rows.some((x) => x.action === "park") && !parked) throw new BoardError("no parked table to park into", "invalid", "board table new Parked --parked");
  const c: Ctx = { ...ctx, reason: ctx.reason ?? `close focus ${p.tag}` };
  const mineGoals = new Set([...p.goals, ...(p.goal ? [p.goal] : [])]);
  const at = Math.floor(Date.now() / 1000);
  return db.transaction(() => {
    const plan: Plan = { rows: [], goals: p.goals, hide: p.hide, target: p.target };
    for (const x of p.rows) {
      const i = item(db, x.id);
      const links = db.query<{ goal: number; contributes: string }, [number]>("SELECT goal_id AS goal, contributes FROM goal_links WHERE item_id = ?").all(x.id);
      plan.rows.push({ id: x.id, action: x.action, choice: x.choice, prior: { status: i.status, table: i.table_id, needs_you: i.needs_you, kind: i.kind, tags: tagsOf(db, x.id), links } });
      const unlinkMine = () => { for (const l of links) if (mineGoals.has(l.goal) || p.goals.includes(l.goal)) goalUnlink(db, c, l.goal, x.id); };
      if (x.action === "carry") {
        const t = p.target!;
        ops.itemTag(db, c, x.id, [t.tag], []);
        unlinkMine();
        goalLink(db, c, t.goal, x.id, `carried from ${p.title}`);
        ops.itemMove(db, c, x.id, t.table);
        ops.itemReport(db, c, x.id, `carried to ${t.title}: focus ${p.title} closed`);
      } else if (x.action === "park") {
        ops.itemMove(db, c, x.id, parked);
        if (i.needs_you) ops.itemUpdate(db, c, x.id, { needs_you: 0 });
        ops.itemReport(db, c, x.id, `parked: focus ${p.title} closed`);
      } else if (x.action === "close") {
        transition(db, c, x.id, "done", `closed with focus ${p.title}`);
      } else {
        unlinkMine();
        ops.itemReport(db, c, x.id, `kept in its other focus: focus ${p.title} closed`);
      }
    }
    for (const g of p.goals) transition(db, c, g, "done", `focus ${p.title} closed`);
    const summary = `${p.title} closed ${new Date(at * 1000).toISOString().slice(0, 10)}: ${counts(p.done, p.rows, p.target, p.goals.length)}`;
    const mark = db.query<{ m: number }, []>("SELECT COALESCE(max(id), 0) AS m FROM events").get()!.m;
    const id = Number(db.run("INSERT INTO focus_closes (tag, title, goal, at, by, summary, plan, mark) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [p.tag, p.title, p.goal, at, ctx.actor, summary, JSON.stringify(plan), mark]).lastInsertRowid);
    return { id, summary };
  })();
}

/** Undo the last close of a focus from its journal row. An item changed since the close is left and named. */
export function reopen(db: Database, ctx: Ctx, tag: string) {
  if (!isOwner(ctx)) throw ONLY_OWNER("reopens a focus");
  ensure(db);
  const row = db.query<{ id: number; title: string; plan: string; mark: number }, [string]>("SELECT id, title, plan, mark FROM focus_closes WHERE tag = ? AND reopened_at IS NULL ORDER BY id DESC LIMIT 1").get(tag);
  if (!row) throw new BoardError(`focus ${tag} isn't closed`, "not_found", "board goals lists the open focuses");
  const plan = JSON.parse(row.plan) as Plan;
  const c: Ctx = { ...ctx, reason: ctx.reason ?? `reopen focus ${tag}` };
  const changed = db.query<{ n: number }, [number, number]>("SELECT count(*) AS n FROM events WHERE item_id = ? AND id > ?");
  const tableName = (id: number) => db.query<{ name: string }, [number]>("SELECT name FROM tables WHERE id = ?").get(id)!.name;
  return db.transaction(() => {
    const left: { id: number; why: string }[] = [];
    let restored = 0;
    for (const r of plan.rows) {
      if (changed.get(r.id, row.mark)!.n) { left.push({ id: r.id, why: "changed since the close" }); continue; }
      const i = item(db, r.id);
      if (i.status !== r.prior.status && r.prior.status === "open") transition(db, c, r.id, "reopen");
      if (i.table_id !== r.prior.table) ops.itemMove(db, c, r.id, tableName(r.prior.table));
      const now = item(db, r.id);
      if (now.needs_you !== r.prior.needs_you || now.kind !== r.prior.kind) ops.itemUpdate(db, c, r.id, { needs_you: r.prior.needs_you, kind: r.prior.kind as Item["kind"] });
      const cur = tagsOf(db, r.id);
      const add = r.prior.tags.filter((t) => !cur.includes(t)), remove = cur.filter((t) => !r.prior.tags.includes(t));
      if (add.length || remove.length) ops.itemTag(db, c, r.id, add, remove);
      const links = db.query<{ goal: number }, [number]>("SELECT goal_id AS goal FROM goal_links WHERE item_id = ?").all(r.id).map((l) => l.goal);
      for (const g of links) if (!r.prior.links.some((l) => l.goal === g)) goalUnlink(db, c, g, r.id);
      for (const l of r.prior.links) if (!links.includes(l.goal)) goalLink(db, c, l.goal, r.id, l.contributes);
      restored++;
    }
    for (const g of plan.goals) if (item(db, g).status === "done") transition(db, c, g, "reopen");
    db.run("UPDATE focus_closes SET reopened_at = unixepoch(), reopened_by = ? WHERE id = ?", [ctx.actor, row.id]);
    left.sort((x, y) => x.id - y.id);
    const text = [`Focus ${row.title} reopened: ${restored} item${restored === 1 ? "" : "s"} restored, ${plan.goals.length} goal${plan.goals.length === 1 ? "" : "s"} reopened`,
      ...left.map((l) => `  #${l.id} left as it is: ${l.why}`)].join("\n");
    return { reopened: tag, restored, left, compact: text };
  })();
}

// ---- the preview as text ----

const ACT_W = 40;
function rowLine(r: Row): string {
  const act = r.action === "carry" ? `carry → ${r.to}` : r.action === "keep" ? `keep (also #${r.also.join(" #")})` : r.action;
  const notes = [r.blocks.length ? `blocks #${r.blocks.join(" #")}` : r.for ? `for: ${clip(r.for, 60)}` : null].filter(Boolean);
  return `  ${`#${r.id}`.padEnd(5)}  ${clip(act, ACT_W).padEnd(ACT_W)}  ${r.choice.padEnd(7)}  ${`${r.age_d}d`.padStart(3)}  ${clip(r.title, 50)}${notes.length ? ` · ${notes.join(" · ")}` : ""}`;
}

export function previewText(p: Preview): string {
  const run = (x: RunRef) => `run ${x.id} on #${x.item} (${clip(x.label, 40)})`;
  const needs = p.rows.filter((r) => r.needs_you), byPane = p.rows.filter((r) => !r.needs_you && r.owner), none = p.rows.filter((r) => !r.needs_you && !r.owner);
  const panes = [...new Set(byPane.map((r) => r.owner!))];
  return [
    `Close focus "${p.title}" (tag ${p.tag}): preview, nothing changed yet`,
    `Every row has its action chosen (default), or the one you gave (yours). Review, change only what you disagree with.`,
    "",
    p.runs.running.length ? `! runs   ${p.runs.running.length} running: ${p.runs.running.map(run).join(", ")}: blocks the close` : null,
    p.runs.stale.length ? `! runs   ${p.runs.stale.length} stale: ${p.runs.stale.map(run).join(", ")}: warning only` : null,
    `  done   ${p.done} stay done, kept as history`,
    ...(needs.length ? ["", `NEEDS YOU (${needs.length})`, ...needs.map(rowLine)] : []),
    ...(byPane.length ? ["", `BY PANE (${byPane.length})`, ...panes.flatMap((o) => [`  ${o}${p.panes[o] ? `   (also owns #${p.panes[o].slice(0, 4).join(" #")}${p.panes[o].length > 4 ? " …" : ""} outside this focus)` : ""}`, ...byPane.filter((r) => r.owner === o).map((r) => `  ${rowLine(r)}`)])] : []),
    ...(none.length ? ["", `NO OWNER (${none.length})`, ...none.map(rowLine)] : []),
    "",
    `GOALS (${p.goals.length})  close with the focus: ${p.goals.map((g) => `#${g}`).join(" ")}`,
    "",
    `Result: ${p.summary.slice(p.title.length + 2)}`,
    `apply:  board focus close ${p.tag} --apply      (the owner only; the Focus page: Apply defaults)`,
    `change: board focus close ${p.tag} --park <ids> --carry <ids> --close <ids> --keep <ids> [--to <tag>]`,
  ].filter((l): l is string => l != null).join("\n");
}

const LIST = (what: string) => ({ type: "string", description: `item ids to ${what}, comma-separated (overrides their default)` });
export const COMMANDS: Command[] = [
  {
    name: "focus.close", tool: "focus_close", write: true,
    summary: "Close a focus (a goal tag): a preview where every open item has its action chosen (carry to the next focus, park, close, keep in another focus), needs-you first, nothing changed. --apply (the owner only) does it in one step; per-row flags change a row. Reversible: focus reopen.",
    props: {
      tag: { type: "string", description: "the focus's tag (an umbrella tag like launch, or one phase like launch-p5)" },
      apply: { type: "boolean", description: "do it (the owner only); without it, a preview" },
      carry: LIST("carry to the target focus"), park: LIST("park"), close: LIST("close as done"), keep: LIST("keep in their other focus"),
      to: { type: "string", description: "the focus (tag) to carry to; default: the top focus" },
    },
    required: ["tag"], positional: ["tag"],
    run: (db, a, ctx) => {
      const p = preview(db, String(a.tag), a);
      if (!a.apply) return { preview: p, compact: previewText(p) };
      const r = apply(db, ctx, p);
      return { applied: r, compact: r.summary };
    },
  },
  {
    name: "focus.reopen", tool: "focus_reopen", write: true,
    summary: "Reopen a closed focus (the owner only): each item back to its table, needs-you flag, tags and links from before the close, its goals reopened. An item changed since the close is left as it is, and named.",
    props: { tag: { type: "string", description: "the closed focus's tag" } }, required: ["tag"], positional: ["tag"],
    run: (db, a, ctx) => reopen(db, ctx, String(a.tag)),
  },
];

export async function handle(): Promise<Response | null> { return null; }
