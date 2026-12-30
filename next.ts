// Next 3 (docs/work-items.md, "Next 3 per focus"): per focus, the few things that need the owner, ranked by the
// one ranking (needs-view.ts compareNeeds "next"): a pinned blocking alert first, then the most items waiting
// on it, then a line only the owner types before a decision before an FYI, then the oldest. The Approvals page's
// cards, the Board page's needs view (/work/board?view=needs) and `chaos next` all read nextList, so they agree.
//
// A focus is an open goal on a ranked table, named by its focus tag (focus-close.ts: the first tag that isn't a
// phase tag) and ordered as the tables, pins and positions order the goals. Goals sharing a tag are one focus.
// A row is in a focus when its item carries the tag (or a phase of it) or is a step of one of its goals; a pane
// waiting on the owner when the pane is tagged with it; a close request when it closes it. A row in no focus
// goes under "No focus", last. Read-only, worked out on every read.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { BoardError, tagsOf } from "./store";
import { needsList, type NeedRow } from "./needs";
import { askFor } from "./ask";
import { compareNeeds, KINDS, viewFacts, type AskKind, type Pin, type RankOrder } from "./needs-view";

export interface NextRow {
  id: number | null; key: string; title: string; ask: string; line: string; kind: AskKind; owner_only: boolean;
  unblocks_n: number; unblocks: string | null; pinned: Pin | null; pane: string | null; link: string; age_s: number;
  live: boolean; why: string;
  /** No activity for approvals.stale_d days (needs-view.ts). */
  stale: boolean; idle_d: number;
  /** Where the row comes from (needs.ts) and when it was asked. */
  source: NeedRow["source"]; created_at: number;
  /** Its merge or go already happened another way (resolved.ts); null when not. */
  resolved: NeedRow["resolved"] | null;
}
export interface FocusNext {
  focus: string | null; // its tag; null: rows in no focus. A goal with no tag is "goal:<id>".
  title: string; goal: number | null; total: number; blocking: number;
  next: NextRow[]; more: number; more_blocking: number;
}
export const STATES = ["open", "blocking", "live", "older"] as const;
export const OWNERS = ["any", "me", "agents"] as const;
export const SORTS = ["rank", "needs", "waits", "age"] as const;
export interface NextOpts { focus?: string; n?: number; state?: string; kind?: string; owner?: string; sort?: string; now?: number }

const isPhase = (t: string) => /-p\d+$/i.test(t);
const tagsMatch = (tags: string[], focus: string) => tags.some((t) => t === focus || (!isPhase(focus) && isPhase(t) && t.startsWith(`${focus}-p`)));

interface FocusRef { key: string; tag: string | null; title: string; goal: number; goals: Set<number> }
/** The open focuses, in board order: table rank, pinned, position. */
export function focuses(db: Database): FocusRef[] {
  const goals = db.query<{ id: number; title: string }, []>(
    `SELECT i.id, i.title FROM live_items i JOIN tables t ON t.id = i.table_id
     WHERE i.kind = 'goal' AND i.status = 'open' AND t.rank > 0 AND t.parked = 0 ORDER BY t.rank, i.pinned DESC, i.pos, i.id`).all();
  const out = new Map<string, FocusRef>();
  for (const g of goals) {
    const tags = tagsOf(db, g.id);
    const tag = tags.find((t) => !isPhase(t)) ?? tags[0]?.replace(/-p\d+$/i, "") ?? null;
    const key = tag ?? `goal:${g.id}`;
    const f = out.get(key);
    if (!f) out.set(key, { key, tag, title: g.title, goal: g.id, goals: new Set([g.id]) });
    else { f.goals.add(g.id); if (tag && tags.includes(tag) && !tagsOf(db, f.goal).includes(tag)) Object.assign(f, { title: g.title, goal: g.id }); }
  }
  return [...out.values()];
}

const ago = (s: number) => (s < 5400 ? `${Math.max(1, Math.round(s / 60))} m` : s < 129_600 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86_400)} d`);
const waits = (n: number) => `${n} ${n === 1 ? "waits" : "wait"} on it`;
const KIND_WORD: Record<AskKind, string> = { type: "owner only", decide: "decision", fyi: "FYI" };

/** Every needs row as a NextRow, keyed to the focuses it belongs to. */
function rowsOf(db: Database, now: number) {
  const base = needsList(db);
  const extra = new Map(db.query<{ id: number; title: string; meta: string; ask: string; owner_runs: number }, []>(
    "SELECT i.id, i.title, i.meta, i.ask, i.owner_runs FROM live_items i WHERE i.status = 'open' AND i.needs_you = 1").all().map((i) => [i.id, i]));
  const rows = base.map((r) => {
    const it = r.id != null ? extra.get(r.id) : undefined;
    return { ...r, ask: it ? askFor(it) : r.clean ? r.clean.apply : "", owner_runs: !!it?.owner_runs };
  });
  const { facts } = viewFacts(db, rows, now);
  const links = new Map<number, number[]>();
  for (const l of db.query<{ item_id: number; goal_id: number }, []>("SELECT item_id, goal_id FROM goal_links").all())
    (links.get(l.item_id) ?? links.set(l.item_id, []).get(l.item_id)!).push(l.goal_id);
  return rows.map((r) => {
    const key = String(r.key ?? r.id ?? `pane:${r.pane}`), v = facts[key];
    const owner_only = v.ask_kind === "type" || r.owner_runs;
    const age_s = now - r.created_at;
    const why = [v.pinned ? `pinned: ${v.pinned}` : null, v.unblocks_n ? waits(v.unblocks_n) : null, KIND_WORD[v.ask_kind], ago(age_s), v.stale ? `stale ${v.idle_d} d` : null].filter(Boolean).join(" · ");
    const row: NextRow = {
      id: r.id, key, title: r.title, ask: r.ask || r.title, line: r.clean ? r.clean.apply : v.line, kind: v.ask_kind, owner_only,
      unblocks_n: v.unblocks_n, unblocks: v.unblocks, pinned: v.pinned, pane: r.pane, link: r.link, age_s, live: v.live, why, stale: v.stale, idle_d: v.idle_d,
      source: r.source, created_at: r.created_at, resolved: r.resolved ?? null,
    };
    return { row, r, created_at: r.created_at, goals: r.id != null ? links.get(r.id) ?? [] : r.goals ?? [] };
  });
}

function inFocus(f: FocusRef, x: { r: NeedRow; goals: number[] }): boolean {
  if (x.goals.some((g) => f.goals.has(g))) return true;
  if (!f.tag) return false;
  if (x.r.source === "close") return !!x.r.request && tagsMatch([x.r.request.tag], f.tag);
  if (x.r.source === "pane") return tagsMatch(x.r.pane_tags, f.tag);
  return tagsMatch(x.r.tags, f.tag);
}

const pick = <T extends readonly string[]>(v: string | undefined, all: T, name: string): T[number] => {
  const x = (v ?? all[0]).toLowerCase();
  if (!(all as readonly string[]).includes(x)) throw new BoardError(`${name} is one of ${all.join(", ")}; got "${v}"`, "invalid", `chaos next --${name} ${all[0]}`);
  return x as T[number];
};

/** Next N per focus (n 0: every row), with the Full list's filters (state, kind, owner) and sort. */
export function nextList(db: Database, o: NextOpts = {}): FocusNext[] {
  const now = o.now ?? Math.floor(Date.now() / 1000);
  const n = o.n == null ? 3 : Math.max(0, Math.floor(Number(o.n)) || 0);
  const state = pick(o.state, STATES, "state"), owner = pick(o.owner, OWNERS, "owner"), sort = pick(o.sort, SORTS, "sort");
  const kind = o.kind && o.kind !== "any" ? pick(o.kind, KINDS, "kind") : null;
  const keep = (x: NextRow) => (state === "open" || (state === "blocking" ? !!x.pinned : state === "live" ? x.live : !x.live))
    && (!kind || x.kind === kind) && (owner === "any" || (owner === "me" ? x.owner_only : !x.owner_only));
  const all = rowsOf(db, now).filter((x) => keep(x.row));
  const order: RankOrder = sort === "needs" ? "needs" : "next";
  const rank = compareNeeds(order);
  const cmp = (a: (typeof all)[number], b: (typeof all)[number]) => {
    const ra = { ...a.row, ask_kind: a.row.kind, created_at: a.created_at }, rb = { ...b.row, ask_kind: b.row.kind, created_at: b.created_at };
    if (sort === "waits") return b.row.unblocks_n - a.row.unblocks_n || rank(ra, rb);
    if (sort === "age") return a.created_at - b.created_at || rank(ra, rb);
    return rank(ra, rb);
  };
  const fs = focuses(db);
  const want = o.focus?.trim().toLowerCase();
  const groups: { f: FocusRef | null; rows: typeof all }[] = fs.map((f) => ({ f, rows: all.filter((x) => inFocus(f, x)) }));
  const placed = new Set(groups.flatMap((g) => g.rows.map((x) => x.row.key)));
  groups.push({ f: null, rows: all.filter((x) => !placed.has(x.row.key)) });
  const chosen = want
    ? groups.filter((g) => (g.f ? [g.f.key, g.f.title].some((s) => s.toLowerCase() === want) || g.f.goals.has(Number(want.replace(/^#/, ""))) : want === "none" || want === "no focus"))
    : groups.filter((g) => g.f || g.rows.length);
  if (want && !chosen.length) throw new BoardError(`no open focus named "${o.focus}"`, "not_found", "chaos next lists the focuses; a focus is an open goal's tag or title");
  return chosen.map(({ f, rows }) => {
    const sorted = [...rows].sort(cmp).map((x) => x.row);
    const next = n ? sorted.slice(0, n) : sorted;
    const blocking = sorted.filter((x) => x.pinned).length;
    return {
      focus: f?.key ?? null, title: f?.title ?? "No focus", goal: f?.goal ?? null, total: sorted.length, blocking,
      next, more: sorted.length - next.length, more_blocking: blocking - next.filter((x) => x.pinned).length,
    };
  });
}

/** The CLI's text: one header per focus, one row per item (rank or ! for a pin, #id, the ask, the line). */
export function nextText(fs: FocusNext[]): string {
  const clip = (s: string, w: number) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > w ? `${t.slice(0, w - 1)}…` : t; };
  const out: string[] = [];
  for (const f of fs) {
    if (out.length) out.push("");
    out.push(`${f.title}: ${f.total} need${f.total === 1 ? "s" : ""} you${f.blocking ? `, ${f.blocking} blocking` : ""}`);
    if (!f.total) { out.push("  nothing waits on you"); continue; }
    f.next.forEach((x, i) => {
      const ask = clip(`${x.title}${x.unblocks_n ? ` (${x.unblocks_n} wait)` : ""}`, 52);
      const act = x.kind === "type" || x.owner_only ? x.line : x.kind === "fyi" ? "FYI, nothing to do" : "decide on the board";
      out.push(`  ${x.pinned ? "!" : String(i + 1)} ${(x.id != null ? `#${x.id}` : x.key.replace(/:.*/, "")).padEnd(6)} ${ask.padEnd(52)} ${clip(act, 80)}`);
    });
    const by = f.focus ? ` --focus ${/\s/.test(f.focus) ? `"${f.focus}"` : f.focus}` : " --focus none";
    if (f.more) out.push(`  + ${f.more} more (${f.more_blocking} blocking): chaos next${by} --n 0`);
  }
  return out.join("\n");
}

export const COMMANDS: Command[] = [
  {
    name: "next", tool: "next",
    summary: "Next 3 per focus: the items that need the owner, ranked (a blocking alert pinned first, then the most items waiting on it, then a line only the owner types, a decision, an FYI, then the oldest), each with its one-line ask and the exact line. Read-only; --focus picks one (its tag or title, or none), --n how many (default 3, 0 = all); --state, --kind, --owner and --sort are the Full list's filters.",
    props: {
      focus: { type: "string", description: "one focus: its tag, its goal's id or title; none = rows in no focus" },
      n: { type: "integer", description: "rows per focus (default 3; 0 = every row)" },
      state: { type: "string", description: "open (default, every row), blocking (pinned only), live or older", enum: [...STATES] },
      kind: { type: "string", description: "any (default), type, decide or fyi", enum: ["any", ...KINDS] },
      owner: { type: "string", description: "any (default), me (a line only the owner types) or agents (the rest)", enum: [...OWNERS] },
      sort: { type: "string", description: "rank (default), needs (the ask kind before what waits on it), waits or age", enum: [...SORTS] },
    },
    run: (db, a) => ({ focuses: nextList(db, a) }),
  },
];

export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/next") return null;
  const q = url.searchParams, get = (k: string) => q.get(k) || undefined;
  try {
    return Response.json({ focuses: nextList(db, { focus: get("focus"), n: q.has("n") ? Number(q.get("n")) : undefined, state: get("state"), kind: get("kind"), owner: get("owner"), sort: get("sort") }) });
  } catch (e) {
    if (e instanceof BoardError) return Response.json({ ok: false, error: { code: e.code, message: e.message, fix: e.fix } }, { status: e.code === "not_found" ? 404 : 400 });
    throw e;
  }
}
