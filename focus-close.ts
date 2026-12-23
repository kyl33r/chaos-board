// Closing a focus (docs/work-items.md, "Closing a focus"). A focus is a tag: its goals (tagged with it, or with
// <tag>-p<N> for an umbrella tag) and its items (so tagged, or linked to those goals). `board focus close <tag>`
// previews: every open item arrives with its action already chosen (carry to the next focus, park, close, keep
// in another focus), needs-you items first, and nothing changes. --apply, by the owner only, does it in one
// transaction, closes the goals and writes a journal row with each item's state before. `board focus reopen`
// restores from that row; an item changed since the close is left as it is and named. A closed focus shows as
// one summary line on the Focus page.
//
// Agents preview (focus close preview) and ask (focus close request): a request freezes its preview and shows
// as one needs-you row; only the owner applies it, and a request that expired or whose items changed is
// refused with a fresh preview. After an apply or a reopen, each owning pane gets one report with a table of
// its items, and the caller and the master one summary (focus_close_notices: one per pane per close).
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
  action: Action; choice: "default" | "yours" | "caller"; // caller: an agent's request chose it, the owner applied it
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
interface PlanRow { id: number; action: Action; choice: Row["choice"]; prior: Prior; title?: string; owner?: string | null }
interface Plan { rows: PlanRow[]; goals: number[]; hide: number[]; target: Target | null }

const ready = new WeakSet<Database>();
function ensure(db: Database) {
  if (ready.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS focus_closes (id INTEGER PRIMARY KEY, tag TEXT NOT NULL, title TEXT NOT NULL, goal INTEGER,
    at INTEGER NOT NULL, by TEXT NOT NULL, summary TEXT NOT NULL, plan TEXT NOT NULL, mark INTEGER NOT NULL, reopened_at INTEGER, reopened_by TEXT)`);
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(focus_closes)").all().map((c) => c.name);
  if (!cols.includes("request_id")) db.exec("ALTER TABLE focus_closes ADD COLUMN request_id INTEGER");
  if (!cols.includes("caller")) db.exec("ALTER TABLE focus_closes ADD COLUMN caller TEXT");
  db.exec(`CREATE TABLE IF NOT EXISTS focus_close_requests (id INTEGER PRIMARY KEY, tag TEXT NOT NULL, title TEXT NOT NULL, goal INTEGER,
    by TEXT NOT NULL, reason TEXT NOT NULL, overrides TEXT NOT NULL, target_tag TEXT, preview TEXT NOT NULL, mark INTEGER NOT NULL,
    at INTEGER NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending', close_id INTEGER)`);
  db.exec(`CREATE TABLE IF NOT EXISTS focus_close_notices (id INTEGER PRIMARY KEY, close_id INTEGER NOT NULL, kind TEXT NOT NULL,
    pane TEXT NOT NULL, item_id INTEGER, report_id INTEGER, plain TEXT NOT NULL, md TEXT NOT NULL, at INTEGER NOT NULL DEFAULT (unixepoch()),
    seen_at INTEGER, UNIQUE (close_id, kind, pane))`);
  ready.add(db);
}
const lastEvent = (db: Database) => db.query<{ m: number }, []>("SELECT COALESCE(max(id), 0) AS m FROM events").get()!.m;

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

export function apply(db: Database, ctx: Ctx, p: Preview, req?: { id: number; by: string; chose: Set<number> }) {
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
      const choice = req?.chose.has(x.id) && x.choice !== "default" ? "caller" : x.choice;
      plan.rows.push({ id: x.id, action: x.action, choice, title: x.title, owner: x.owner, prior: { status: i.status, table: i.table_id, needs_you: i.needs_you, kind: i.kind, tags: tagsOf(db, x.id), links } });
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
    const mark = lastEvent(db);
    const id = Number(db.run("INSERT INTO focus_closes (tag, title, goal, at, by, summary, plan, mark, request_id, caller) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [p.tag, p.title, p.goal, at, ctx.actor, summary, JSON.stringify(plan), mark, req?.id ?? null, req?.by ?? null]).lastInsertRowid);
    // Any request for this focus is answered by this close: the one applied, the rest superseded.
    db.run("UPDATE focus_close_requests SET state = CASE id WHEN ? THEN 'applied' ELSE 'superseded' END, close_id = ? WHERE tag = ? AND state = 'pending'", [req?.id ?? 0, id, p.tag]);
    const notices = notify(db, c, id);
    // The mark is after the notices: their reports are the close's own, not a change a reopen should respect.
    db.run("UPDATE focus_closes SET mark = ? WHERE id = ?", [lastEvent(db), id]);
    return { id, summary, notices };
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
    const notices = notify(db, c, row.id, "reopen", new Map(left.map((l) => [l.id, l.why])));
    const text = [`Focus ${row.title} reopened: ${restored} item${restored === 1 ? "" : "s"} restored, ${plan.goals.length} goal${plan.goals.length === 1 ? "" : "s"} reopened`,
      ...left.map((l) => `  #${l.id} left as it is: ${l.why}`)].join("\n");
    return { reopened: tag, restored, left, notices, compact: text };
  })();
}

// ---- agents ask, the owner applies ----

export type Overrides = Record<number, Action>;
const OVERRIDE_FIX = "id=action pairs, e.g. 12=park,14=keep (actions: carry, park, close, keep)";
/** An agent's row changes: an object {id: action}, its JSON, or "12=park,14=keep". */
export function parseOverrides(v: unknown): Overrides {
  if (v == null || v === "") return {};
  let o: unknown = v;
  if (typeof v === "string") {
    const t = v.trim();
    if (t.startsWith("{")) { try { o = JSON.parse(t); } catch { throw new BoardError("overrides isn't valid JSON", "invalid", OVERRIDE_FIX); } }
    else o = Object.fromEntries(t.split(/[\s,]+/).filter(Boolean).map((pair) => {
      const m = /^#?(\d+)[=:](\w+)$/.exec(pair);
      if (!m) throw new BoardError(`override "${pair}" isn't id=action`, "invalid", OVERRIDE_FIX);
      return [m[1], m[2]];
    }));
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) throw new BoardError("overrides must be id=action pairs", "invalid", OVERRIDE_FIX);
  const out: Overrides = {};
  for (const [k, a] of Object.entries(o)) {
    const id = Number(String(k).replace(/^#/, ""));
    if (!Number.isInteger(id) || !ACTIONS.includes(a as Action)) throw new BoardError(`override ${k}=${a}: an item id and one of ${ACTIONS.join(", ")}`, "invalid", OVERRIDE_FIX);
    out[id] = a as Action;
  }
  return out;
}
const asLists = (o: Overrides) => Object.fromEntries(ACTIONS.map((a) => [a, Object.keys(o).filter((id) => o[Number(id)] === a).map(Number)]));

export const REQUEST_TTL_S = 86_400;
interface RequestRow { id: number; tag: string; title: string; goal: number | null; by: string; reason: string; overrides: string; target_tag: string | null; preview: string; mark: number; at: number; expires_at: number; state: string; close_id: number | null }
export interface CloseRequest {
  id: number; tag: string; title: string; goal: number | null; by: string; reason: string; at: number; expires_at: number; expired: boolean;
  items: number; overrides: Overrides; preview: Preview;
}
const requestOut = (r: RequestRow, now: number): CloseRequest => {
  const preview = JSON.parse(r.preview) as Preview;
  return { id: r.id, tag: r.tag, title: r.title, goal: r.goal, by: r.by, reason: r.reason, at: r.at, expires_at: r.expires_at, expired: now > r.expires_at, items: preview.rows.length, overrides: JSON.parse(r.overrides), preview };
};

/** Requests still waiting on the owner (an expired one too: applying it shows a fresh preview), oldest first. */
export function pendingRequests(db: Database, now = Math.floor(Date.now() / 1000)): CloseRequest[] {
  ensure(db);
  return db.query<RequestRow, []>("SELECT * FROM focus_close_requests WHERE state = 'pending' ORDER BY id").all().map((r) => requestOut(r, now));
}

/** An agent asks the owner to close a focus: its preview is frozen and waits as one needs-you row. */
export function request(db: Database, ctx: Ctx, tag: string, a: { overrides?: unknown; to?: string; reason?: string }, now = Math.floor(Date.now() / 1000)) {
  const reason = String(a.reason ?? ctx.reason ?? "").trim();
  if (!reason) throw new BoardError("a close request needs a reason", "invalid", `board focus close request ${tag} --reason "why it is done"`);
  const ov = parseOverrides(a.overrides);
  const p = preview(db, tag, { ...asLists(ov), to: a.to }, now);
  db.run("UPDATE focus_close_requests SET state = 'superseded' WHERE tag = ? AND state = 'pending'", [tag]);
  const id = Number(db.run(`INSERT INTO focus_close_requests (tag, title, goal, by, reason, overrides, target_tag, preview, mark, at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [tag, p.title, p.goal, ctx.actor, reason, JSON.stringify(ov), a.to ?? null, JSON.stringify(p), lastEvent(db), now, now + REQUEST_TTL_S]).lastInsertRowid);
  const r = requestOut(db.query<RequestRow, [number]>("SELECT * FROM focus_close_requests WHERE id = ?").get(id)!, now);
  return {
    request: { ...r, preview: undefined }, preview: p,
    compact: [`Request ${id}: close focus "${p.title}" (${p.rows.length} items), waiting on the owner. Nothing changed yet.`,
      `The owner sees one row on Needs You and the Focus page. It expires in 24 h; a request for the same focus replaces it.`, "", previewText(p, id)].join("\n"),
  };
}

/** The owner applies a request: refused, with a fresh preview, when it expired or its items changed since. */
export function applyRequest(db: Database, ctx: Ctx, id: number, now = Math.floor(Date.now() / 1000)) {
  if (!isOwner(ctx)) throw ONLY_OWNER("applies a close");
  ensure(db);
  const row = db.query<RequestRow, [number]>("SELECT * FROM focus_close_requests WHERE id = ?").get(id);
  if (!row) throw new BoardError(`no close request ${id}`, "not_found", "board needs lists the pending ones");
  if (row.state !== "pending") throw new BoardError(`close request ${id} is ${row.state}`, "conflict", `board focus close ${row.tag} previews it afresh`);
  const r = requestOut(row, now);
  const fresh = preview(db, r.tag, { ...asLists(r.overrides), to: row.target_tag ?? undefined }, now);
  const why: string[] = [];
  if (r.expired) why.push(`it expired ${new Date(r.expires_at * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`);
  const was = new Map(r.preview.rows.map((x) => [x.id, x.action]));
  const rowIds = [...new Set([...was.keys(), ...fresh.rows.map((x) => x.id)])];
  const moved = rowIds.length ? db.query<{ item_id: number }, []>(`SELECT DISTINCT item_id FROM events WHERE id > ${row.mark} AND item_id IN (${rowIds.join(",")}) AND what NOT LIKE 'report:%' ORDER BY item_id`).all().map((e) => e.item_id) : [];
  if (moved.length) why.push(`#${moved.join(" #")} changed since it was made`);
  const differ = fresh.rows.filter((x) => was.get(x.id) !== x.action).map((x) => x.id).concat([...was.keys()].filter((k) => !fresh.rows.some((x) => x.id === k)));
  if (differ.length && !moved.length) why.push(`#${[...new Set(differ)].sort((a, b) => a - b).join(" #")} would act differently now`);
  if ((fresh.target?.goal ?? null) !== (r.preview.target?.goal ?? null)) why.push(`the target focus is now ${fresh.target?.title ?? "none"}`);
  if (why.length) throw new BoardError(`close request ${id} is out of date: ${why.join("; ")}. Nothing changed; the fresh preview follows.`, "conflict",
    `review it and apply: board focus close ${r.tag} --apply (the Focus page: Close focus)`, { preview: fresh, compact: previewText(fresh) });
  return apply(db, ctx, fresh, { id, by: r.by, chose: new Set(Object.keys(r.overrides).map(Number)) });
}

// ---- telling the panes: one report per owning pane per close, and one summary for the caller and the master ----

const paneOf = (actor: string | null | undefined) => /^(?:cli|mcp):(.+)$/.exec(actor ?? "")?.[1] ?? null;
const CHOICE: Record<Row["choice"], string> = { default: "default", yours: "owner's choice", caller: "caller's choice, owner applied" };
interface NoticeRow { item: number; title: string; owner: string | null; action: string; choice: string; line: string }

/** A table as aligned plain text and as markdown, one row per item. */
export function tables(head: string[], rows: string[][]): { plain: string; md: string } {
  const w = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const plain = [head, ...rows].map((r) => r.map((c, i) => (i === r.length - 1 ? c : c.padEnd(w[i]))).join("  ")).join("\n");
  const esc = (c: string) => c.replace(/\|/g, "\\|");
  const md = [`| ${head.join(" | ")} |`, `|${head.map(() => "---").join("|")}|`, ...rows.map((r) => `| ${r.map(esc).join(" | ")} |`)].join("\n");
  return { plain, md };
}

const MAX_REPORT = 3800;
/**
 * Write the notices for one close (kind "close") or its reopen ("reopen"). Idempotent: a pane that already has
 * its notice for this close gets nothing more, so a rerun (focus close notify) only fills in what's missing.
 */
export function notify(db: Database, ctx: Ctx, closeId: number, kind: "close" | "reopen" = "close", left = new Map<number, string>()) {
  ensure(db);
  const c = db.query<{ tag: string; title: string; goal: number | null; at: number; by: string; plan: string; caller: string | null; reopened_at: number | null; reopened_by: string | null }, [number]>(
    "SELECT tag, title, goal, at, by, plan, caller, reopened_at, reopened_by FROM focus_closes WHERE id = ?").get(closeId);
  if (!c) throw new BoardError(`no close ${closeId}`, "not_found", "board goals lists the closed focuses");
  const plan = JSON.parse(c.plan) as Plan;
  const live = (id: number) => db.query<{ title: string; owner: string; table_id: number }, [number]>("SELECT title, COALESCE(NULLIF(claimed_by, ''), owner_pane) AS owner, table_id FROM items WHERE id = ?").get(id);
  const tname = (id: number) => db.query<{ name: string }, [number]>("SELECT name FROM tables WHERE id = ?").get(id)?.name ?? "?";
  const to = plan.target?.title ?? "the next focus";
  const day = new Date((kind === "close" ? c.at : c.reopened_at ?? c.at) * 1000).toISOString().slice(0, 10);
  const rows: NoticeRow[] = plan.rows.map((r) => {
    const i = live(r.id);
    const action = kind === "reopen"
      ? left.has(r.id) ? `left as it is: ${left.get(r.id)}` : `restored to ${tname(r.prior.table)}`
      : r.action === "carry" ? `carry to ${to}` : r.action === "keep" ? "keep (in its other focus)" : r.action === "close" ? "close (done)" : "park";
    return { item: r.id, title: clip(r.title ?? i?.title ?? "", 60), owner: r.owner !== undefined ? r.owner : i?.owner || null, action, choice: CHOICE[r.choice] ?? r.choice,
      line: kind === "close" ? `board focus reopen ${c.tag}` : `board focus close ${c.tag}` };
  });
  const lineHead = kind === "close" ? "reopen line" : "close again";
  const what = kind === "close" ? `closed ${day} by ${c.by}${c.caller ? ` (asked by ${c.caller})` : ""}` : `reopened ${day} by ${c.reopened_by}`;
  const insert = db.query<{ id: number }, [number, string, string, number | null, string, string]>(
    "INSERT INTO focus_close_notices (close_id, kind, pane, item_id, plain, md) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id");
  const fit = (s: string) => (s.length <= MAX_REPORT ? s : `${s.slice(0, MAX_REPORT)}\n… the rest: board focus close notices ${c.tag}`);
  const sent: { pane: string; item: number | null; report: number | null }[] = [];
  const send = (pane: string, anchor: number | null, intro: string, t: { plain: string; md: string }, report: boolean) => {
    const plain = `${intro}\n${t.plain}`, md = `${intro}\n\n${t.md}`;
    const ins = insert.get(closeId, kind, pane, anchor, plain, md);
    if (!ins) return false; // already told
    let rep: number | null = null;
    if (report && anchor != null) rep = ops.itemReport(db, ctx, anchor, fit(plain));
    db.run("UPDATE focus_close_notices SET report_id = ? WHERE id = ?", [rep, ins.id]);
    sent.push({ pane, item: anchor, report: rep });
    return true;
  };

  const panes = [...new Set(rows.map((r) => r.owner).filter((o): o is string => !!o))].sort();
  for (const pane of panes) {
    const mine = rows.filter((r) => r.owner === pane);
    send(pane, Math.min(...mine.map((r) => r.item)), `To ${pane}: focus "${c.title}" ${what}. Your ${mine.length} item${mine.length === 1 ? "" : "s"}:`,
      tables(["item", "title", "action", "choice", lineHead], mine.map((r) => [`#${r.item}`, r.title, r.action, r.choice, r.line])), true);
  }
  const counts = (["carry", "park", "keep", "close"] as Action[]).map((a) => [a, plan.rows.filter((r) => r.action === a).length] as const).filter(([, n]) => n);
  const intro = `Focus "${c.title}" ${what}: ${kind === "close" ? counts.map(([a, n]) => `${n} ${a}`).join(", ") : `${rows.length - left.size} restored, ${left.size} left as they are`}. ${kind === "close" ? `Reopen: board focus reopen ${c.tag}` : `Close again: board focus close ${c.tag}`}`;
  const summary = tables(["pane", "item", "title", "action", "choice"], rows.map((r) => [r.owner ?? "(no owner)", `#${r.item}`, r.title, r.action, r.choice]));
  const anchor = c.goal ?? plan.goals[0] ?? rows[0]?.item ?? null;
  // One report on the focus's goal carries the summary; the caller and the master each get it as a notice.
  const wrote = send("master", anchor, intro, summary, true);
  const caller = paneOf(c.caller);
  if (caller && caller !== "master") send(caller, anchor, intro, summary, !wrote);
  return sent;
}

/**
 * One notice for one pane about one event (kind: "close", "reopen", "clean"; ref: that event's id), at most
 * once: a report on `item` when given, and the stored text that `board mine` and the next report show.
 * Returns false when that pane was already told about that event.
 */
export function sendNotice(db: Database, ctx: Ctx, n: { ref: number; kind: string; pane: string; item: number | null; plain: string; md: string }): { report: number | null } | false {
  ensure(db);
  const ins = db.query<{ id: number }, [number, string, string, number | null, string, string]>(
    "INSERT INTO focus_close_notices (close_id, kind, pane, item_id, plain, md) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING id").get(n.ref, n.kind, n.pane, n.item, n.plain, n.md);
  if (!ins) return false;
  const report = n.item != null ? ops.itemReport(db, ctx, n.item, n.plain.length <= MAX_REPORT ? n.plain : `${n.plain.slice(0, MAX_REPORT)}\n… the rest: board mine`) : null;
  db.run("UPDATE focus_close_notices SET report_id = ? WHERE id = ?", [report, ins.id]);
  return { report };
}

/** The notices addressed to a pane (the master gets the summaries), newest first; `unseen` marks them read. */
export function noticesFor(db: Database, ctx: Ctx, o: { unseen?: boolean; days?: number } = {}) {
  ensure(db);
  const pane = ctx.role === "master" ? "master" : paneOf(ctx.actor);
  if (!pane) return [];
  const since = Math.floor(Date.now() / 1000) - (o.days ?? 14) * 86_400;
  const rows = db.query<{ id: number; close_id: number; kind: string; item_id: number | null; plain: string; md: string; at: number }, [string, number]>(
    `SELECT id, close_id, kind, item_id, plain, md, at FROM focus_close_notices WHERE pane = ? AND at >= ? ${o.unseen ? "AND seen_at IS NULL" : ""} ORDER BY id DESC`).all(pane, since);
  if (o.unseen && rows.length) db.run(`UPDATE focus_close_notices SET seen_at = unixepoch() WHERE id IN (${rows.map((r) => r.id).join(",")})`);
  return rows;
}

// ---- the preview as text ----

const ACT_W = 40;
function rowLine(r: Row): string {
  const act = r.action === "carry" ? `carry → ${r.to}` : r.action === "keep" ? `keep (also #${r.also.join(" #")})` : r.action;
  const notes = [r.blocks.length ? `blocks #${r.blocks.join(" #")}` : r.for ? `for: ${clip(r.for, 60)}` : null].filter(Boolean);
  return `  ${`#${r.id}`.padEnd(5)}  ${clip(act, ACT_W).padEnd(ACT_W)}  ${r.choice.padEnd(7)}  ${`${r.age_d}d`.padStart(3)}  ${clip(r.title, 50)}${notes.length ? ` · ${notes.join(" · ")}` : ""}`;
}

export function previewText(p: Preview, request?: number): string {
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
    request != null ? `apply:  board focus close ${p.tag} --request ${request} --apply      (the owner only; Needs You or the Focus page: Apply defaults)`
      : `apply:  board focus close ${p.tag} --apply      (the owner only; the Focus page: Apply defaults)`,
    `change: board focus close ${p.tag} --park <ids> --carry <ids> --close <ids> --keep <ids> [--to <tag>]`,
  ].filter((l): l is string => l != null).join("\n");
}

const LIST = (what: string) => ({ type: "string", description: `item ids to ${what}, comma-separated (overrides their default)` });
const OVERRIDES = { type: "object" as const, description: `rows to change from their default: {"12":"park"} or ${OVERRIDE_FIX}`, additionalProperties: { type: "string" as const, enum: ACTIONS } };
export const COMMANDS: Command[] = [
  {
    name: "focus.close", tool: "focus_close", write: true,
    summary: "Close a focus (a goal tag): a preview where every open item has its action chosen (carry to the next focus, park, close, keep in another focus), needs-you first, nothing changed. --apply (the owner only) does it in one step; per-row flags change a row; --request N --apply applies an agent's request. Each owning pane then gets one report with its table. Reversible: focus reopen.",
    props: {
      tag: { type: "string", description: "the focus's tag (an umbrella tag like launch, or one phase like launch-p5)" },
      apply: { type: "boolean", description: "do it (the owner only); without it, a preview" },
      carry: LIST("carry to the target focus"), park: LIST("park"), close: LIST("close as done"), keep: LIST("keep in their other focus"),
      to: { type: "string", description: "the focus (tag) to carry to; default: the top focus" },
      request: { type: "integer", description: "an agent's close request to apply as it was asked (with --apply)" },
    },
    required: ["tag"], positional: ["tag"],
    run: (db, a, ctx) => {
      if (a.request != null) {
        const r = pendingRequests(db).find((x) => x.id === a.request);
        if (!a.apply) { if (!r) throw new BoardError(`no pending close request ${a.request}`, "not_found", "board needs lists the pending ones"); return { request: { ...r, preview: undefined }, preview: r.preview, compact: previewText(r.preview, r.id) }; }
        const out = applyRequest(db, ctx, Number(a.request));
        return { applied: out, compact: out.summary };
      }
      const p = preview(db, String(a.tag), a);
      if (!a.apply) return { preview: p, compact: previewText(p) };
      const r = apply(db, ctx, p);
      return { applied: r, compact: r.summary };
    },
  },
  {
    name: "focus.close.preview", tool: "focus_close_preview",
    summary: "Preview closing a focus, for agents: the same table and text as focus close, changes nothing, free to call. --overrides changes rows (12=park,14=keep); --to picks the focus carried to.",
    props: { tag: { type: "string", description: "the focus's tag" }, to: { type: "string", description: "the focus (tag) to carry to; default: the top focus" }, overrides: OVERRIDES },
    required: ["tag"], positional: ["tag"],
    run: (db, a) => {
      const p = preview(db, String(a.tag), { ...asLists(parseOverrides(a.overrides)), to: a.to as string | undefined });
      return { preview: p, compact: previewText(p) };
    },
  },
  {
    name: "focus.close.request", tool: "focus_close_request", write: true,
    summary: "Ask the owner to close a focus: records the preview (with your overrides and reason) as one needs-you row, \"Close <focus>: N items, defaults pre-selected\". Only the owner applies it; it expires in 24 h, and one whose items changed is refused with a fresh preview.",
    props: { tag: { type: "string", description: "the focus's tag" }, to: { type: "string", description: "the focus (tag) to carry to; default: the top focus" }, overrides: OVERRIDES,
      reason: { type: "string", description: "why the focus is done (shown to the owner)" } },
    required: ["tag", "reason"], positional: ["tag"],
    run: (db, a, ctx) => request(db, ctx, String(a.tag), { overrides: a.overrides, to: a.to as string | undefined, reason: a.reason as string }),
  },
  {
    name: "focus.close.notices", tool: "focus_close_notices",
    summary: "The notices a close or reopen sent: one per owning pane (its items, action, default or choice, reopen line) and the summary for the caller and the master, as plain text and markdown. --tag: that focus's; else the ones addressed to you.",
    props: { tag: { type: "string", description: "the focus's tag (default: the notices addressed to the calling pane)" } },
    positional: ["tag"],
    run: (db, a, ctx) => {
      ensure(db);
      if (!a.tag) { const n = noticesFor(db, ctx); return { notices: n, compact: n.map((x) => x.plain).join("\n\n") || "No close notices for you in the last 14 days." }; }
      const n = db.query<{ pane: string; kind: string; close_id: number; item_id: number | null; report_id: number | null; plain: string; md: string; at: number }, [string]>(
        "SELECT n.pane, n.kind, n.close_id, n.item_id, n.report_id, n.plain, n.md, n.at FROM focus_close_notices n JOIN focus_closes c ON c.id = n.close_id WHERE c.tag = ? ORDER BY n.id").all(String(a.tag));
      return { notices: n, compact: n.map((x) => `[${x.kind} → ${x.pane}${x.item_id ? `, report on #${x.item_id}` : ""}]\n${x.plain}`).join("\n\n") || `No notices for focus ${a.tag}.` };
    },
  },
  {
    name: "focus.close.notify", tool: "focus_close_notify", write: true,
    summary: "Send the notices a focus's latest close (and its reopen) owes, from its journal row: each owning pane, then the caller and the master. Idempotent: a pane already told gets nothing more.",
    props: { tag: { type: "string", description: "the closed focus's tag" } }, required: ["tag"], positional: ["tag"],
    run: (db, a, ctx) => {
      ensure(db);
      const c = db.query<{ id: number; reopened_at: number | null }, [string]>("SELECT id, reopened_at FROM focus_closes WHERE tag = ? ORDER BY id DESC LIMIT 1").get(String(a.tag));
      if (!c) throw new BoardError(`focus ${a.tag} was never closed`, "not_found", "board goals lists the closed focuses");
      const sent = notify(db, ctx, c.id);
      if (c.reopened_at) sent.push(...notify(db, ctx, c.id, "reopen"));
      return { close: c.id, sent, compact: sent.length ? sent.map((x) => `told ${x.pane}${x.report ? ` (report on #${x.item})` : ""}`).join("\n") : "everyone was told already" };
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
