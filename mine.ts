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

export interface MineEntry {
  rank: number;
  id: number | null;
  kind: "pane" | "item" | "prompt";
  title: string;
  ask: string;
  link: string | null;
  pane: string | null;
  age_s: number;
  why: string;
}

/**
 * The one-line ask from an item's note (or title): a leading "run:" or "say …" wins; else the first one
 * in the text (say "…", a `command`, or a run: line). Null when there is none.
 */
export function askOf(note: string | null | undefined): string | null {
  const n = String(note ?? "").trim();
  const say = (m: RegExpExecArray) => `say "${m[1].trim()}"`;
  const cmd = (s: string) => `run: ${s.replace(/^`|`$/g, "").trim()}`;
  // A leading ask is the ask.
  let m = /^run:\s*`([^`]+)`/i.exec(n) ?? /^run:\s*([^·\n]+)/i.exec(n);
  if (m) return cmd(m[1]);
  m = /^say[:\s]+[“"]([^”"]+)[”"]/i.exec(n);
  if (m) return say(m);
  // Else the first one in the text.
  const found = [
    [/\bsay[:\s]+[“"]([^”"]+)[”"]/i, say],
    [/\bsay[:\s]+'([^']+)'/i, say],
    [/`([^`]{3,})`/, (x: RegExpExecArray) => cmd(x[1])],
    [/\b(?:run|command|cmd):\s*([^·\n]+)/i, (x: RegExpExecArray) => cmd(x[1])],
  ].map(([re, f]) => { const x = (re as RegExp).exec(n); return x ? { at: x.index, ask: (f as (x: RegExpExecArray) => string)(x) } : null; }).filter(Boolean) as { at: number; ask: string }[];
  return found.sort((a, b) => a.at - b.at)[0]?.ask ?? null;
}

export function mineList(db: Database, a: Record<string, unknown> = {}): { entries: MineEntry[]; total: number; filter?: string } {
  const st = fromFlags(a);
  const rows = keep("needs", needsList(db, { sort: "created", desc: false }), st);
  const now = Math.floor(Date.now() / 1000);
  const place = new Map(db.query<{ id: number; trank: number; parked: number; inbox: number; pinned: number; priority: number | null; pos: number; ask: string | null }, []>(
    `SELECT i.id, t.rank AS trank, t.parked, (t.rank = -1) AS inbox, i.pinned, i.priority, i.pos, NULL AS ask
     FROM items i JOIN tables t ON t.id = i.table_id WHERE i.status = 'open'`).all().map((r) => [r.id, r]));
  const scored = rows.map((r) => {
    const p = r.id !== null ? place.get(r.id) : undefined;
    const group = r.source === "pane" ? 0 : !p ? 3 : p.inbox ? 2 : p.parked ? 2 : 1;
    const key = [group, p && !p.inbox ? p.trank : 9999, p?.pinned ? 0 : 1, p?.priority ?? 9, p?.pos ?? 0, r.created_at];
    const why = r.source === "pane" ? `${r.pane} is waiting on you now (a question, dialog or prompt is open)`
      : !p ? "needs you"
      : `needs you · ${p.inbox ? "Inbox" : `${r.table} (table rank ${p.trank})`}${p.pinned ? " · pinned" : ""}${p.priority != null ? ` · P${p.priority}` : ""} · position ${p.pos}`;
    // A waiting pane: what it waits on (the board never reads a pane's screen, so: answer it there).
    const ask = r.source === "pane" ? `answer ${r.pane}'s question in its pane (Open ${r.pane})` : (p?.ask ?? null) || askOf(r.brief) || askOf(r.title) || r.title;
    return { key, e: { id: r.id, kind: r.source === "pane" ? "pane" : r.source === "prompt" ? "prompt" : "item", title: r.title, ask, link: r.link || null, pane: r.pane, age_s: now - r.created_at, why } as Omit<MineEntry, "rank"> };
  });
  scored.sort((x, y) => { for (let i = 0; i < x.key.length; i++) if (x.key[i] !== y.key[i]) return (x.key[i] as number) - (y.key[i] as number); return 0; });
  const k = Math.min(10, Math.max(1, Number(a.k ?? 5) || 5));
  const q = serialize(st);
  return { entries: scored.slice(0, k).map((s, n) => ({ rank: n + 1, ...s.e })), total: scored.length, ...(q ? { filter: q } : {}) };
}

export const COMMANDS: Command[] = [
  {
    name: "mine", tool: "mine",
    summary: "What's next for the owner: one ranked list (panes waiting on them, then needs-you items in board order: table rank, pinned, priority, manual order), each with the one-line ask (say \"…\" / the command), link, pane, age and why it ranks there. Read-only; -k N (default 5, max 10); the shared filter flags apply.",
    props: { k: { type: "integer", description: "how many (default 5, at most 10)" }, ...FILTER_PROPS },
    run: (db, a) => mineList(db, a),
  },
];

export async function handle(): Promise<Response | null> { return null; }
