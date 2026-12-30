// Pages are policies (docs/work-items.md): a page names the items it shows (its base), how it groups and
// sorts them, and the Row parts and bulk actions it offers; view() answers the page and the CLI alike.
// The Focus page is the first one built this way; Board, Needs You, Approvals and Trash follow in step 4.
//
//   Focus   goals (kind goal), each with its steps: the items linked to it (goal_links), numbered 1..N in the goal's
//           declared order (goal_links.seq: the order they were linked in, moved by step move), and the goal's
//           progress along that order: how many are done, the step it is on now and the one after.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { FILTER_PROPS, fromFlags, keep, serialize } from "./filter";
import { BoardError, deriveRunStates, item, lastReports, logEvent, ownsItem, tagsOf, type Ctx } from "./store";
import { availability, ROW_ACTIONS } from "./actions";
import { goalSummary, waitingOn } from "./brief";
import { activeCloses, pendingRequests } from "./focus-close";
import { askKind } from "./needs-view";
import { focusLimit, rankGroups } from "./focus-groups";

export interface ViewPolicy {
  name: string;
  base: { kinds: string[]; states: string[] };
  groupBy: "table" | "tag" | "kind" | "pane" | null;
  sort: "pos" | "created" | "updated";
  parts: string[];
  bulk: string[];
}

export const VIEWS: Record<string, ViewPolicy> = {
  focus: { name: "focus", base: { kinds: ["goal"], states: ["open", "done"] }, groupBy: null, sort: "pos", parts: ["progress", "steps"], bulk: [] },
};

/** A goal's progress along its declared order: done of the counted steps (every step but a later one), the step it
 *  is on now (the first counted one not done), the one after it, and how many open ones are stuck (blocked, needs you). */
export interface Order { done: number; total: number; blocked: number; current: StepRef | null; next: StepRef | null; text: string }
interface StepRef { n: number; id: number; title: string; state: string }
export function orderOf(steps: { n: number; id: number; title: string; state: string; role: string }[]): Order {
  const counted = steps.filter((s) => s.role !== "later");
  const open = counted.filter((s) => s.state !== "done");
  const ref = (s: (typeof steps)[number] | undefined): StepRef | null => (s ? { n: s.n, id: s.id, title: s.title, state: s.state } : null);
  const current = ref(open[0]), next = ref(open[1]);
  const done = counted.length - open.length, blocked = open.filter((s) => s.state === "blocked" || s.state === "needs").length;
  const text = !counted.length ? "no steps yet" : !current ? `all ${counted.length} steps done`
    : `${done} of ${counted.length} steps done · now: step ${current.n}${next ? ` · then: step ${next.n}` : ""}${blocked ? ` · ${blocked} stuck` : ""}`;
  return { done, total: counted.length, blocked, current, next, text };
}

interface Row { role?: string; key: string | null; priority: number | null; source: string; ask: string; owner_runs: number; pinned: number; id: number; title: string; kind: string; status: string; needs_you: number; owner_pane: string; claimed_by: string | null; run_state: string; link: string; meta: string; contributes: string; goal_id: number; pos: number; created_at: number; updated_at: number }

export function goalsView(db: Database, a: Record<string, unknown> = {}) {
  const p = VIEWS.focus;
  deriveRunStates(db);
  const inList = (xs: string[]) => xs.map((x) => `'${x.replace(/'/g, "")}'`).join(", ");
  const goals = db.query<Row, []>(`SELECT * FROM live_items WHERE kind IN (${inList(p.base.kinds)}) AND status IN (${inList(p.base.states)}) ORDER BY status = 'done', pinned DESC, pos, id`).all();
  // One item can be a step of several goals: one state everywhere, its own contributes line per goal.
  const steps = db.query<Row, []>("SELECT i.*, l.goal_id, l.contributes, l.role FROM goal_links l JOIN live_items i ON i.id = l.item_id ORDER BY l.goal_id, l.seq, l.created_at, i.id").all();
  const doneAt = db.query<{ at: number; data: string }, [number]>("SELECT at, data FROM item_events WHERE item_id = ? AND (kind = 'done' OR (kind = 'auto' AND data LIKE '%\"to\":\"done\"%')) ORDER BY id DESC LIMIT 1");
  const legacy = db.query<{ at: number; what: string }, [number]>("SELECT at, what FROM events WHERE item_id = ? AND (what LIKE 'marked done%' OR what LIKE 'done in %') ORDER BY id DESC LIMIT 1");
  const legacyDone = (id: number) => {
    const e = legacy.get(id);
    if (!e) return null;
    const m = /^marked done: (.+)$/.exec(e.what);
    return { at: e.at, data: JSON.stringify(m ? { evidence: m[1] } : /^done in /.test(e.what) ? { rule: e.what } : {}) };
  };
  const reports = lastReports(db);
  const out = goals.map((g) => {
    const mine = steps.filter((s) => s.goal_id === g.id);
    const kept = mine.filter((s) => s.status !== "dismissed").map((s) => {
      const state = s.status === "done" ? "done" : s.run_state || "unowned";
      // When and why it closed: the ledger, else the history log from before the ledger.
      const d = state === "done" ? doneAt.get(s.id) ?? legacyDone(s.id) : null;
      const data = d ? (JSON.parse(d.data) as { evidence?: string; rule?: string }) : null;
      return {
        id: s.id, title: s.title, kind: s.kind, state, run_state: state, needs_you: !!s.needs_you && s.status === "open", claimed_by: s.claimed_by, owner_pane: s.owner_pane, updated_at: s.updated_at,
        goal_id: g.id, goal_title: g.title, contributes: s.contributes, link: s.link || null, note: s.meta,
        pane: s.claimed_by || s.owner_pane || null, tags: tagsOf(db, s.id), role: s.role ?? "", key: s.key, priority: s.priority, created_at: s.created_at,
        ask_kind: s.needs_you && s.status === "open" ? askKind({ source: s.source, title: s.title, ask: s.ask, owner_runs: !!s.owner_runs, tags: tagsOf(db, s.id) }) : null, revision: (s as Row & { rev?: number }).rev ?? 1, last_report: reports.get(s.id) ?? null,
        actions: state === "done" ? {} : availability(db, { kind: "item", id: s.id }, ROW_ACTIONS.item),
        ...(state === "done" ? { evidence: data?.evidence ?? data?.rule ?? null, done_at: d?.at ?? s.updated_at } : {}),
      };
    }).map((s, i) => ({ n: i + 1, ...s })); // the declared order, numbered 1..N

    return {
      id: g.id, title: g.title, key: g.key, status: g.status, pinned: g.pinned, updated_at: g.updated_at, note: g.meta, link: g.link || null, tags: tagsOf(db, g.id),
      progress: { done: kept.filter((s) => s.state === "done").length, total: kept.length },
      order: orderOf(kept),
      summary: g.status === "open" ? goalSummary(db, g.id) : null,
      dropped: mine.length - kept.length, steps: kept,
    };
  });
  // The shared filter applies to the steps, as on the Board; a goal shows while any of its steps does.
  const st = fromFlags(a);
  const waiting = waitingOn(db); // who is waiting on whom: every needs-you item by pane, each with its line
  // A closed focus (focus-close.ts) is one line, not its goals.
  const closes = activeCloses(db);
  const hidden = new Set(closes.flatMap((c) => c.plan.hide));
  const closed = closes.map((c) => ({ tag: c.tag, title: c.title, at: c.at, summary: c.summary }));
  const requests = pendingRequests(db).map((r) => ({ id: r.id, tag: r.tag, title: r.title, goal: r.goal, by: r.by, reason: r.reason, at: r.at, expired: r.expired, items: r.items, overrides: r.overrides, preview: r.preview }));
  // Ranked into task groups (focus-groups.ts): the page shows the first `limit`, the rest fold under "N more groups".
  const shown = out.filter((g) => !hidden.has(g.id));
  const kept = serialize(st) ? shown.map((g) => ({ ...g, steps: keep("steps", g.steps, st) })).filter((g) => g.steps.length) : shown;
  return { goals: rankGroups(db, kept), limit: focusLimit(db), waiting, closed, requests };
}

/** The goals an item moves forward, each with its line on what it adds. */
export function goalLinksOf(db: Database, id: number): { id: number; contributes: string }[] {
  return db.query<{ id: number; contributes: string }, [number]>("SELECT goal_id AS id, contributes FROM goal_links WHERE item_id = ? ORDER BY created_at, goal_id").all(id);
}

/** Link an item to a goal (again: updates its line). The goal must be a goal; the item must not be one. */
export function goalLink(db: Database, ctx: Ctx, goal: number, id: number, contributes?: string) {
  const g = db.query<{ kind: string; table_id: number }, [number]>("SELECT kind, table_id FROM items WHERE id = ?").get(goal);
  if (!g) throw new BoardError(`no item #${goal}`, "not_found", "chaos goals lists the goals");
  if (g.kind !== "goal") throw new BoardError(`#${goal} is not a goal`, "invalid", "pick one from chaos goals, or make it one: chaos item update <id> --kind goal");
  const i = item(db, id);
  if (i.kind === "goal") throw new BoardError(`#${id} is a goal: goals don't nest`, "invalid", "link its steps to the other goal instead");
  const cur = db.query<{ contributes: string }, [number, number]>("SELECT contributes FROM goal_links WHERE goal_id = ? AND item_id = ?").get(goal, id);
  const line = String(contributes ?? cur?.contributes ?? "").trim();
  if (cur && cur.contributes === line) return false;
  // A new step goes last in the goal's declared order.
  db.run(`INSERT INTO goal_links (goal_id, item_id, contributes, seq) VALUES (?, ?, ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM goal_links WHERE goal_id = ?))
    ON CONFLICT (goal_id, item_id) DO UPDATE SET contributes = excluded.contributes`, [goal, id, line, goal]);
  logEvent(db, ctx, { item: id, table: i.table_id }, `${cur ? "goal link updated" : "linked"} to goal #${goal}${line ? `: ${line}` : ""}`);
  return true;
}

/** Move a step to place `to` (1-based) in its goal's declared order; the others keep their order around it. */
export function stepMove(db: Database, ctx: Ctx, goal: number, id: number, to: number) {
  const ids = db.query<{ item_id: number }, [number]>("SELECT item_id FROM goal_links WHERE goal_id = ? ORDER BY seq, created_at, item_id").all(goal).map((r) => r.item_id);
  const from = ids.indexOf(id) + 1;
  if (!from) throw new BoardError(`#${id} is not a step of goal #${goal}`, "not_found", `chaos goal link ${goal} ${id} makes it one`);
  if (!Number.isInteger(to) || to < 1) throw new BoardError(`the place is a number from 1; got ${to}`, "invalid", `chaos step move ${goal} ${id} 1`);
  const at = Math.min(to, ids.length);
  if (at === from) return { from, to: at, changed: false };
  ids.splice(from - 1, 1);
  ids.splice(at - 1, 0, id);
  const set = db.query("UPDATE goal_links SET seq = ? WHERE goal_id = ? AND item_id = ?");
  ids.forEach((x, i) => set.run(i + 1, goal, x));
  logEvent(db, ctx, { item: id, table: item(db, id).table_id }, `step moved in goal #${goal}: ${from} → ${at}`);
  return { from, to: at, changed: true };
}

export function goalUnlink(db: Database, ctx: Ctx, goal: number, id: number) {
  const r = db.run("DELETE FROM goal_links WHERE goal_id = ? AND item_id = ?", [goal, id]);
  if (r.changes) logEvent(db, ctx, { item: id }, `unlinked from goal #${goal}`);
  return r.changes > 0;
}

// An agent links or unlinks its own items; another pane's item is the owner's call (--reason).
const notOwn = (db: Database, a: any, ctx: Ctx) => { try { return !ownsItem(db, ctx.actor.replace(/^[a-z]+:/, ""), item(db, a.item)); } catch { return false; } };

export const COMMANDS: Command[] = [
  {
    name: "goal.link", tool: "goal_link",
    summary: "Link an item to a goal it moves forward (one item can be a step of several goals), with one line on what it adds; linking again updates the line. Agents: your own items (others need --reason).",
    props: { goal: { type: "integer", description: "the goal's id (chaos goals)" }, item: { type: "integer", description: "the item that moves it forward" }, contributes: { type: "string", description: 'what it adds to this goal, one line, e.g. "a green build for the beta"' }, reason: { type: "string", description: "why (stored in history)" } },
    required: ["goal", "item"], positional: ["goal", "item"], write: true, ownerCall: notOwn,
    run: (db, a, ctx) => ({ changed: goalLink(db, ctx, a.goal, a.item, a.contributes), goals: goalLinksOf(db, a.item) }),
  },
  {
    name: "goal.unlink", tool: "goal_unlink", summary: "Unlink an item from one goal (its other goals keep it). Agents: your own items (others need --reason).",
    props: { goal: { type: "integer", description: "the goal's id" }, item: { type: "integer", description: "the item" }, reason: { type: "string", description: "why (stored in history)" } },
    required: ["goal", "item"], positional: ["goal", "item"], write: true, ownerCall: notOwn,
    run: (db, a, ctx) => ({ changed: goalUnlink(db, ctx, a.goal, a.item), goals: goalLinksOf(db, a.item) }),
  },
  {
    name: "goals", tool: "goals",
    summary: "The Focus page: each goal (a major ask) with its steps numbered 1..N in its declared order (state, evidence and date when done, pane, what each contributes) and its progress along them (order: done of total, the step it is on now, the next one, how many are stuck). Link your item to a goal with chaos goal link <goal> <item> --contributes \"…\". Read-only; the shared filter flags apply.",
    props: { ...FILTER_PROPS },
    run: (db, a) => goalsView(db, a),
  },
];

/** GET /api/goals: the Focus page (the page applies the shared filter itself). */
export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/goals") return null;
  return Response.json(goalsView(db));
}
