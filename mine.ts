// "What's next for the owner": one ranked list of what waits on the owner, for the master (or any agent)
// to answer from. Read-only and agent-safe: `chaos mine [-k N] [--json]`, plus the shared filter flags.
//
// Ranking (first wins):
//   1. a pane waiting on the owner (a question, dialog or prompt open now): it blocks a live session;
//   2. needs-you items, in board order: ranked tables first (the table's rank), then parked, then Inbox;
//      inside a table pinned first, then agent priority (P0 first), then the owner's manual order;
//   3. ties: the oldest first.
// Each entry says why it ranks where it does, and gives the one-line ask: the item's ask, else the
// exact words to say (say: "…") or the command to run (`…`) from its note, else its title.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { needsList } from "./needs";
import { FILTER_PROPS, fromFlags, keep, serialize } from "./filter";
import { askOf } from "./ask";
import { noticesFor } from "./focus-close";
import type { Ctx } from "./store";
export { askOf } from "./ask";

export interface MineEntry {
  rank: number;
  id: number | null;
  kind: "pane" | "item" | "prompt" | "close" | "clean" | "decision";
  title: string;
  ask: string;
  link: string | null;
  pane: string | null;
  age_s: number;
  why: string;
}

export function mineList(db: Database, a: Record<string, unknown> = {}, ctx?: Ctx): { entries: MineEntry[]; total: number; filter?: string; notices?: { at: number; plain: string; md: string }[] } {
  const st = fromFlags(a);
  const rows = keep("needs", needsList(db, { sort: "created", desc: false }), st);
  const now = Math.floor(Date.now() / 1000);
  const place = new Map(db.query<{ id: number; trank: number; parked: number; inbox: number; pinned: number; priority: number | null; pos: number; ask: string | null }, []>(
    `SELECT i.id, t.rank AS trank, t.parked, (t.rank = -1) AS inbox, i.pinned, i.priority, i.pos, NULLIF(i.ask, '') AS ask
     FROM live_items i JOIN tables t ON t.id = i.table_id WHERE i.status = 'open'`).all().map((r) => [r.id, r]));
  const scored = rows.map((r) => {
    const p = r.id !== null ? place.get(r.id) : undefined;
    const group = r.source === "pane" ? 0 : r.source === "close" || r.source === "clean" || r.source === "decision" ? 1 : !p ? 3 : p.inbox ? 2 : p.parked ? 2 : 1;
    const key = [group, r.source === "close" || r.source === "clean" || r.source === "decision" ? -1 : p && !p.inbox ? p.trank : 9999, p?.pinned ? 0 : 1, p?.priority ?? 9, p?.pos ?? 0, r.created_at];
    const why = r.source === "pane" ? `${r.pane} is waiting on you now (a question, dialog or prompt is open)`
      : r.source === "close" ? "an agent asks you to close a focus; nothing changes until you apply"
      : r.source === "clean" ? "an agent asks you to remove worktrees; nothing is removed until you apply"
      : r.decision ? `a ledger row waits on your call (${r.decision.project} · ${r.decision.kind}, by ${r.decision.by})`
      : !p ? "needs you"
      : `needs you · ${p.inbox ? "Inbox" : `${r.table} (table rank ${p.trank})`}${p.pinned ? " · pinned" : ""}${p.priority != null ? ` · P${p.priority}` : ""} · position ${p.pos}`;
    // A waiting pane: what it waits on (the board never reads a pane's screen, so: answer it there).
    const ask = r.source === "pane" ? `answer ${r.pane}'s question in its pane (Open ${r.pane})`
      : r.request ? `Apply defaults on Needs You or the Focus page, or: board focus close ${r.request.tag} --request ${r.request.id} --apply`
      : r.decision ? `decide on the Ledger page${r.decision.recommended ? ` (recommended: ${r.decision.recommended})` : ""}, then: board decide supersede ${r.decision.id} --status applied --basis owner`
      : r.clean ? `the owner types, at a terminal: board storage clean --request ${r.clean.id} --apply` : (p?.ask ?? null) || askOf(r.brief) || askOf(r.title) || r.title;
    return { key, e: { id: r.id, kind: r.source === "pane" ? "pane" : r.source === "prompt" ? "prompt" : r.source === "close" ? "close" : r.source === "clean" ? "clean" : r.source === "decision" ? "decision" : "item", title: r.title, ask, link: r.link || null, pane: r.pane, age_s: now - r.created_at, why } as Omit<MineEntry, "rank"> };
  });
  scored.sort((x, y) => { for (let i = 0; i < x.key.length; i++) if (x.key[i] !== y.key[i]) return (x.key[i] as number) - (y.key[i] as number); return 0; });
  const k = Math.min(10, Math.max(1, Number(a.k ?? 5) || 5));
  const q = serialize(st);
  // What a focus close told the calling pane (or the master): read here, and with its next report.
  const notices = ctx ? noticesFor(db, ctx).map((x) => ({ at: x.at, plain: x.plain, md: x.md })) : [];
  return { entries: scored.slice(0, k).map((s, n) => ({ rank: n + 1, ...s.e })), total: scored.length, ...(q ? { filter: q } : {}), ...(notices.length ? { notices } : {}) };
}

export const COMMANDS: Command[] = [
  {
    name: "mine", tool: "mine",
    summary: "What's next for the owner: one ranked list (panes waiting on them, then needs-you items in board order: table rank, pinned, priority, manual order), each with the one-line ask (say \"…\" / the command), link, pane, age and why it ranks there. Read-only; -k N (default 5, max 10); the shared filter flags apply.",
    props: { k: { type: "integer", description: "how many (default 5, at most 10)" }, ...FILTER_PROPS },
    run: (db, a, ctx) => mineList(db, a, ctx),
  },
];

export async function handle(): Promise<Response | null> { return null; }
