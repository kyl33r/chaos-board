// The "Waiting on you" view (docs/permissions.md, "Waiting on you, by kind of ask"): each needs row gets the
// kind of ask (type an exact line, decide, or FYI), the one line to show, what it unblocks, whether it is in
// the focus, and whether it is live. The page groups by kind, shows at most 5 live rows, and folds the rest
// under "Older, not this focus". Read-only facts, worked out on every read.
import type { Database } from "bun:sqlite";
import { INBOX } from "./store";
import { blockedBy } from "./brief";
import type { NeedRow } from "./needs";
import { getSetting } from "./settings";

export type AskKind = "type" | "decide" | "fyi";
export const KINDS: AskKind[] = ["type", "decide", "fyi"];
/**
 * The Approvals lane a row shows in (docs/permissions.md, "The Approvals page"): Decide (a line to type, a
 * question, a request) or Review (something to read: an FYI, a report, an ask to review or read). The ask kind
 * stays as it is, so Next 3 and its kind filter rank exactly as before.
 */
export type Lane = "decide" | "review";
export const LANES: Lane[] = ["decide", "review"];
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

/** An owner tag ask-review, ask-type or ask-decide wins; else an FYI, or an item whose ask or title starts "review" or "read", or names a report without asking a question, is Review. */
export function laneOf(kind: AskKind, r: { source: string; title: string; ask?: string; tags?: string[] }): Lane {
  const tags = r.tags ?? [];
  if (tags.includes("ask-review")) return "review";
  if (tags.includes("ask-type") || tags.includes("ask-decide")) return "decide";
  if (kind === "fyi") return "review";
  if (kind === "type" || (r.source !== "item" && r.source !== "prompt")) return "decide";
  const ask = (r.ask ?? "").trim(), text = `${ask} ${r.title}`;
  return /^(review|read)\b/i.test(ask || r.title) || (/\breports?\b/i.test(text) && !text.includes("?")) ? "review" : "decide";
}

/** The exact line to type (a run: or say ask unwrapped), else the question or title. */
export function lineOf(kind: AskKind, r: { title: string; ask?: string }): string {
  const ask = (r.ask ?? "").trim();
  if (kind === "type" && ask) return ask.replace(/^run:\s*/i, "").replace(/^say\s+"(.*)"$/i, "$1");
  return r.title;
}

/**
 * A blocking alert pins its row above every rank (Next 3, docs/work-items.md): a red check (the owner's or an
 * agent's red-check tag), a command an agent was refused (a perms ask item), a grant that runs out within a day
 * (an ops grant ask whose live grant ends inside GRANT_SOON_S), or any row tagged blocking.
 */
export type Pin = "red check" | "denied" | "expiring grant" | "blocking";
export const GRANT_SOON_S = 86_400;
export function pinOf(r: { key?: string | null; tags?: string[] }, grantEnds: (op: string) => number | null, now: number): Pin | null {
  const tags = r.tags ?? [], key = r.key ?? "";
  if (tags.includes("red-check")) return "red check";
  if (key.startsWith("perm-ask:")) return "denied";
  const op = /^ops:grant:(.+)$/.exec(key)?.[1];
  const ends = op ? grantEnds(op) : null;
  if (ends != null && ends > now && ends - now <= GRANT_SOON_S) return "expiring grant";
  if (tags.includes("blocking")) return "blocking";
  return null;
}

/** Each op's latest live grant end (ops.ts writes ops_grants; a board that never granted has no table). */
export function grantEnds(db: Database, now: number): (op: string) => number | null {
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'ops_grants'").get()) return () => null;
  const m = new Map(db.query<{ op: string; until: number }, [number]>("SELECT op, max(until) AS until FROM ops_grants WHERE revoked_at IS NULL AND until > ? GROUP BY op").all(now).map((g) => [g.op, g.until]));
  return (op) => m.get(op) ?? null;
}

/**
 * The one ranking, for Next 3 (next.ts, chaos next), the Board page's needs view and Approvals. A pinned row
 * first, whatever the order; then "next" puts what waits on it (unblocks_n) before the ask kind (a line only the
 * owner types, a decision, an FYI), and "needs" the ask kind before what waits on it; then the oldest.
 */
export type RankOrder = "next" | "needs";
export interface Rankable { pinned: Pin | null; ask_kind: AskKind; unblocks_n: number; created_at: number; id: number | null }
export function compareNeeds(order: RankOrder) {
  const kind = (r: Rankable) => KINDS.indexOf(r.ask_kind);
  return (a: Rankable, b: Rankable) => (a.pinned ? 0 : 1) - (b.pinned ? 0 : 1)
    || (order === "next" ? b.unblocks_n - a.unblocks_n || kind(a) - kind(b) : kind(a) - kind(b) || b.unblocks_n - a.unblocks_n)
    || a.created_at - b.created_at || (a.id ?? 0) - (b.id ?? 0);
}

/** Who waits on whom: an open item whose note says "blocked by #id" (brief.ts blockedBy) is unblocked by #id. */
export function waitsOnMap(db: Database): Map<number, number[]> {
  const waitsOn = new Map<number, number[]>();
  for (const o of db.query<{ id: number; meta: string }, []>("SELECT id, meta FROM live_items WHERE status = 'open' AND meta LIKE '%#%'").all())
    for (const b of blockedBy(db, o.meta, o.id)) (waitsOn.get(b) ?? waitsOn.set(b, []).get(b)!).push(o.id);
  return waitsOn;
}

export interface ViewFacts { ask_kind: AskKind; lane: Lane; line: string; unblocks: string | null; unblocks_n: number; focus: boolean; live: boolean; pinned: Pin | null; rank: number;
  /** Days since anything happened on it (the row, or an event on its item): stale past approvals.stale_d. */
  idle_d: number; stale: boolean }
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
  const items = new Map(db.query<{ id: number; table_id: number; tname: string; parked: number; key: string | null }, []>(
    "SELECT i.id, i.table_id, t.name AS tname, t.parked, i.key FROM live_items i JOIN tables t ON t.id = i.table_id WHERE i.status = 'open' AND i.needs_you = 1").all().map((x) => [x.id, x]));
  const goalsOf = new Map<number, { table_id: number; title: string; contributes: string; open: boolean }[]>();
  for (const g of db.query<{ item_id: number; table_id: number; title: string; contributes: string; status: string }, []>(
    "SELECT l.item_id, g.table_id, g.title, l.contributes, g.status FROM goal_links l JOIN items g ON g.id = l.goal_id").all())
    (goalsOf.get(g.item_id) ?? goalsOf.set(g.item_id, []).get(g.item_id)!).push({ table_id: g.table_id, title: g.title, contributes: g.contributes, open: g.status === "open" });
  const waitsOn = waitsOnMap(db);
  const fresh = (r: NeedRow) => now - Math.max(r.updated_at, r.created_at) <= LIVE_DAYS * 86_400;
  const ends = grantEnds(db, now);
  const staleD = Number(getSetting(db, "approvals.stale_d") ?? 5);
  const lastEvent = new Map(db.query<{ item_id: number; at: number }, []>("SELECT item_id, MAX(at) AS at FROM events GROUP BY item_id").all().map((x) => [x.item_id, x.at]));
  const out: Record<string, ViewFacts> = {};
  const idle = (last: number) => { const d = Math.max(0, Math.floor((now - last) / 86_400)); return { idle_d: d, stale: d >= staleD }; };
  for (const r of rows) {
    const kind = askKind({ ...r, owner_runs: !!r.owner_runs }), key = String(r.key ?? r.id ?? `pane:${r.pane}`);
    const it = r.id != null ? items.get(r.id) : undefined, goals = r.id != null ? goalsOf.get(r.id) ?? [] : [];
    const inFocus = !!it && focus.tableId != null && (it.table_id === focus.tableId || goals.some((g) => g.table_id === focus.tableId));
    const ranked = !!it && it.tname !== INBOX && !it.parked;
    const waiting = r.id != null ? waitsOn.get(r.id) ?? [] : [];
    const goal = goals.find((g) => g.open);
    const unblocks = waiting.length ? waiting.map((x) => `#${x}`).join(", ") : goal ? (goal.contributes || goal.title) : r.source === "pane" ? null : r.pane;
    out[key] = { ask_kind: kind, lane: laneOf(kind, r), line: lineOf(kind, r), unblocks: unblocks || null, unblocks_n: waiting.length, focus: inFocus,
      live: fresh(r) && (r.id == null || inFocus || ranked || goals.some((g) => g.open)),
      pinned: pinOf({ key: it?.key ?? r.key, tags: r.tags }, ends, now), rank: 0, ...idle(Math.max(r.updated_at, r.created_at, r.id != null ? lastEvent.get(r.id) ?? 0 : 0)) };
  }
  // Each row's place in the Approvals order (compareNeeds "needs"): the page sorts by it after focus.
  const order = rows.map((r) => ({ k: String(r.key ?? r.id ?? `pane:${r.pane}`), r })).filter((x) => out[x.k])
    .sort((x, y) => compareNeeds("needs")({ ...out[x.k], created_at: x.r.created_at, id: x.r.id }, { ...out[y.k], created_at: y.r.created_at, id: y.r.id }));
  order.forEach((x, n) => { out[x.k].rank = n + 1; });
  return { focus: { table: focus.table, goals: focus.goals }, facts: out };
}
