// The "Waiting on you" view (docs/permissions.md, "Waiting on you, by kind of ask"): each needs row gets the
// kind of ask (type an exact line, decide, or FYI), the one line to show, what it unblocks, whether it is in
// the focus, and whether it is live. The page groups by kind, shows at most 5 live rows, and folds the rest
// under "Older, not this focus". Read-only facts, worked out on every read.
import type { Database } from "bun:sqlite";
import { INBOX } from "./store";
import { blockedBy } from "./brief";
import type { NeedRow } from "./needs";

export type AskKind = "type" | "decide" | "fyi";
export const KINDS: AskKind[] = ["type", "decide", "fyi"];
export const LIVE_DAYS = 7;

/** An owner's own tag (ask-type, ask-decide, ask-fyi) wins; else the kind the ask's wording shows. */
export function askKind(r: { source: string; title: string; ask?: string; owner_runs?: boolean; tags?: string[] }): AskKind {
  const tag = (r.tags ?? []).find((t) => /^ask-(type|decide|fyi)$/.test(t));
  if (tag) return tag.slice(4) as AskKind;
  if (r.source !== "item" && r.source !== "prompt") return "decide"; // a pane's question, a close or clean request
  const ask = (r.ask ?? "").trim(), text = `${ask} ${r.title}`;
  if (/\b(optional|fyi|for your information|no action needed)\b/i.test(text)) return "fyi";
  if (/^(run:|say\b)/i.test(ask) || r.owner_runs) return "type";
  if (/\?|\b(decide|which|whether|answer|choose|pick|call:)\b/i.test(text)) return "decide";
  if (/^(merge|go|apply|hold|approve|type|paste)\b/i.test(ask || r.title)) return "type";
  return "decide";
}

/** The exact line to type (a run: or say ask unwrapped), else the question or title. */
export function lineOf(kind: AskKind, r: { title: string; ask?: string }): string {
  const ask = (r.ask ?? "").trim();
  if (kind === "type" && ask) return ask.replace(/^run:\s*/i, "").replace(/^say\s+"(.*)"$/i, "$1");
  return r.title;
}

export interface ViewFacts { ask_kind: AskKind; line: string; unblocks: string | null; unblocks_n: number; focus: boolean; live: boolean }
export interface Focus { table: string | null; goals: { id: number; title: string }[] }

/** The focus: the top-ranked table that isn't parked or the Inbox, and its open goals. */
export function focusOf(db: Database): Focus & { tableId: number | null } {
  const t = db.query<{ id: number; name: string }, [string]>("SELECT id, name FROM tables WHERE parked = 0 AND name != ? ORDER BY rank, id LIMIT 1").get(INBOX);
  if (!t) return { table: null, goals: [], tableId: null };
  const goals = db.query<{ id: number; title: string }, [number]>("SELECT id, title FROM live_items WHERE table_id = ? AND kind = 'goal' AND status = 'open' ORDER BY pos, id").all(t.id);
  return { table: t.name, goals, tableId: t.id };
}

/** Each row's facts, keyed like the page keys rows (key, item id, or pane:<name>). */
export function viewFacts(db: Database, rows: (NeedRow & { ask?: string; owner_runs?: boolean })[], now = Math.floor(Date.now() / 1000)) {
  const focus = focusOf(db);
  const items = new Map(db.query<{ id: number; table_id: number; tname: string; parked: number }, []>(
    "SELECT i.id, i.table_id, t.name AS tname, t.parked FROM live_items i JOIN tables t ON t.id = i.table_id WHERE i.status = 'open' AND i.needs_you = 1").all().map((x) => [x.id, x]));
  const goalsOf = new Map<number, { table_id: number; title: string; contributes: string; open: boolean }[]>();
  for (const g of db.query<{ item_id: number; table_id: number; title: string; contributes: string; status: string }, []>(
    "SELECT l.item_id, g.table_id, g.title, l.contributes, g.status FROM goal_links l JOIN items g ON g.id = l.goal_id").all())
    (goalsOf.get(g.item_id) ?? goalsOf.set(g.item_id, []).get(g.item_id)!).push({ table_id: g.table_id, title: g.title, contributes: g.contributes, open: g.status === "open" });
  // Who waits on whom: an open item whose note says "blocked by #id" (brief.ts blockedBy) is unblocked by #id.
  const waitsOn = new Map<number, number[]>();
  for (const o of db.query<{ id: number; meta: string }, []>("SELECT id, meta FROM live_items WHERE status = 'open' AND meta LIKE '%#%'").all())
    for (const b of blockedBy(db, o.meta, o.id)) (waitsOn.get(b) ?? waitsOn.set(b, []).get(b)!).push(o.id);
  const fresh = (r: NeedRow) => now - Math.max(r.updated_at, r.created_at) <= LIVE_DAYS * 86_400;
  const out: Record<string, ViewFacts> = {};
  for (const r of rows) {
    const kind = askKind({ ...r, owner_runs: !!r.owner_runs }), key = String(r.key ?? r.id ?? `pane:${r.pane}`);
    const it = r.id != null ? items.get(r.id) : undefined, goals = r.id != null ? goalsOf.get(r.id) ?? [] : [];
    const inFocus = !!it && focus.tableId != null && (it.table_id === focus.tableId || goals.some((g) => g.table_id === focus.tableId));
    const ranked = !!it && it.tname !== INBOX && !it.parked;
    const waiting = r.id != null ? waitsOn.get(r.id) ?? [] : [];
    const goal = goals.find((g) => g.open);
    const unblocks = waiting.length ? waiting.map((x) => `#${x}`).join(", ") : goal ? (goal.contributes || goal.title) : r.source === "pane" ? null : r.pane;
    out[key] = { ask_kind: kind, line: lineOf(kind, r), unblocks: unblocks || null, unblocks_n: waiting.length, focus: inFocus,
      live: fresh(r) && (r.id == null || inFocus || ranked || goals.some((g) => g.open)) };
  }
  return { focus: { table: focus.table, goals: focus.goals }, facts: out };
}
