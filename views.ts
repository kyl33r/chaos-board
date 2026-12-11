// Pages are policies (docs/work-items.md): a page names the items it shows (its base), how it groups and
// sorts them, and the Row parts and bulk actions it offers; view() answers the page and the CLI alike.
// The Focus page is the first one built this way; Board, Needs You, Approvals and Trash follow in step 4.
//
//   Focus   goals (kind goal), each with its steps: the items whose parent is the goal, in order:
//           done (by when) → doing (claimed or running, with its pane) → waiting (needs you) → next.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { FILTER_PROPS, fromFlags, keep } from "./filter";
import { tagsOf } from "./store";
import { availability, ROW_ACTIONS } from "./actions";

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

export type StepState = "done" | "doing" | "waiting" | "next";
const ORDER: Record<StepState, number> = { done: 0, doing: 1, waiting: 2, next: 3 };

interface Row { id: number; title: string; kind: string; status: string; needs_you: number; owner_pane: string; claimed_by: string | null; run_state: string; link: string; meta: string; contributes: string; parent_id: number | null; pos: number; created_at: number; updated_at: number }

export function goalsView(db: Database, a: Record<string, unknown> = {}) {
  const p = VIEWS.focus;
  const inList = (xs: string[]) => xs.map((x) => `'${x.replace(/'/g, "")}'`).join(", ");
  const goals = db.query<Row, []>(`SELECT * FROM live_items WHERE kind IN (${inList(p.base.kinds)}) AND status IN (${inList(p.base.states)}) ORDER BY status = 'done', pinned DESC, pos, id`).all();
  const steps = db.query<Row, []>("SELECT * FROM live_items WHERE parent_id IS NOT NULL ORDER BY pos, id").all();
  const doneAt = db.query<{ at: number; data: string }, [number]>("SELECT at, data FROM item_events WHERE item_id = ? AND (kind = 'done' OR (kind = 'auto' AND data LIKE '%\"to\":\"done\"%')) ORDER BY id DESC LIMIT 1");
  const legacy = db.query<{ at: number; what: string }, [number]>("SELECT at, what FROM events WHERE item_id = ? AND (what LIKE 'marked done%' OR what LIKE 'done in %') ORDER BY id DESC LIMIT 1");
  const legacyDone = (id: number) => {
    const e = legacy.get(id);
    if (!e) return null;
    const m = /^marked done: (.+)$/.exec(e.what);
    return { at: e.at, data: JSON.stringify(m ? { evidence: m[1] } : /^done in /.test(e.what) ? { rule: e.what } : {}) };
  };
  const out = goals.map((g) => {
    const mine = steps.filter((s) => s.parent_id === g.id);
    const kept = mine.filter((s) => s.status !== "dismissed").map((s) => {
      const state: StepState = s.status === "done" ? "done" : s.claimed_by || s.run_state === "running" ? "doing" : s.needs_you ? "waiting" : "next";
      // When and why it closed: the ledger, else the history log from before the ledger.
      const d = state === "done" ? doneAt.get(s.id) ?? legacyDone(s.id) : null;
      const data = d ? (JSON.parse(d.data) as { evidence?: string; rule?: string }) : null;
      return {
        id: s.id, title: s.title, kind: s.kind, state, contributes: s.contributes, link: s.link || null, note: s.meta,
        pane: s.claimed_by || s.owner_pane || null, tags: tagsOf(db, s.id), revision: (s as Row & { rev?: number }).rev ?? 1,
        actions: state === "done" ? {} : availability(db, { kind: "item", id: s.id }, ROW_ACTIONS.item),
        ...(state === "done" ? { evidence: data?.evidence ?? data?.rule ?? null, done_at: d?.at ?? s.updated_at } : {}),
        _k: [ORDER[state], state === "done" ? (d?.at ?? s.updated_at) : s.pos, s.id],
      };
    }).sort((x, y) => { for (let i = 0; i < 3; i++) if (x._k[i] !== y._k[i]) return x._k[i] - y._k[i]; return 0; })
      .map(({ _k, ...s }) => s);
    return {
      id: g.id, title: g.title, status: g.status, note: g.meta, link: g.link || null, tags: tagsOf(db, g.id),
      progress: { done: kept.filter((s) => s.state === "done").length, total: kept.length },
      dropped: mine.length - kept.length, steps: kept,
    };
  });
  return { goals: keep("goals", out, fromFlags(a)) };
}

export const COMMANDS: Command[] = [
  {
    name: "goals", tool: "goals",
    summary: "The Focus page: each goal (a major ask) with its progress (done of total) and its steps in order: done (evidence, date), doing (its pane), waiting on the owner, next; each step says what it contributes. Attach your item to a goal with chaos item update <id> --parent <goal> --contributes \"…\". Read-only; the shared filter flags apply.",
    props: { ...FILTER_PROPS },
    run: (db, a) => goalsView(db, a),
  },
];

/** GET /api/goals: the Focus page (the page applies the shared filter itself). */
export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/goals") return null;
  return Response.json(goalsView(db));
}
