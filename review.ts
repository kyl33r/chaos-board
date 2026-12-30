// The owner's review of the ledger (docs/decisions.md, "Review"): the rows agents wrote on their own, oldest
// first, until the owner has seen each one. Every review is a ledger row of its own, written by the owner (at a
// terminal or on the page, never an agent): OK, a question (a needs-you item linked to the row), a reversal (a
// supersede with status reversed: it records the call, it doesn't undo the work) or a link to a goal. Reviewed
// state, the cursor ("last reviewed, N new since"), the run a row belongs to and the goals it belongs to are all
// worked out from the rows on every read: nothing here is a mutable flag.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { BoardError, inbox, item, ops, type Ctx } from "./store";
import * as L from "./decisions";
import { mrRef } from "./brief";
import { localStamp } from "./clock";
import { projectIndex } from "./projects";

type Out = L.Out;

// ---- what the review reads ----

/** The bases the review shows by default: every one. An agent's row that cites the owner's word (a merge train
 *  running on "merge as you deem fit") is exactly what the owner wants to go back over; his own rows stay out by
 *  actor (reviewable), not by basis. The basis chips narrow it. */
export const REVIEW_BASES: readonly L.Basis[] = L.BASES;

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").replace(/[\s.;,:!]+$/, "").trim();
const words = (s: string) => s.toLowerCase().match(/[a-z0-9]+/g) ?? [];
// A chosen line usually reports the outcome ("merged", "accepted; landed") rather than restating the path, so plain
// inequality would flag nearly every row. These words read as going another way, unless the recommendation says them too.
const AWAY = ["instead", "rejected", "declined", "superseded", "skipped", "dropped", "parked", "held", "hold", "reverted", "abandoned", "deferred", "overrode", "override", "cancelled", "canceled", "not built", "not done", "not merged"];
const AGREE = /^(?:accepted|accept|yes|ok|done|ran|merged|landed|applied|closed|built|shipped|installed|fixed|approved|planned|assigned|passed|recommended|as recommended|in progress|waiting|pending)\b|\b(?:merged|landed|shipped|accepted|as recommended)\b/;
const STOP = new Set(["with", "then", "after", "before", "from", "that", "this", "each", "only", "both", "into", "once", "when", "them", "their", "than", "also", "keep", "plus", "first", "next"]);
const optionOf = (s: string) => (/\boption\s*\(?([a-d1-9])\b/i.exec(s) ?? /^\s*(?:owner picks:\s*)?\(?([a-d])[):]/i.exec(s))?.[1]?.toLowerCase() ?? null;
/**
 * Chosen was set and goes another way than the recommended path: it says so (instead, parked, superseded, held, …,
 * when the recommendation doesn't), it names another option letter, or, when it reports no plain outcome (merged,
 * accepted, landed, …), it shares under a third of the recommendation's words.
 */
export function differs(r: Pick<Out, "chosen" | "recommended">): boolean {
  if (!r.chosen || !r.recommended || r.recommended === L.ONLY_PATH) return false; // not recorded, or an action with no other path: nothing to judge
  const c = norm(r.chosen), rec = norm(r.recommended);
  if (c === rec) return false;
  const has = (s: string, w: string) => new RegExp(`\\b${w.slice(0, Math.max(4, w.length - 2))}`).test(s);
  if (AWAY.some((w) => has(c, w) && !has(rec, w))) return true;
  const oc = optionOf(c), or = optionOf(rec);
  if (oc && or) return oc !== or;
  if (AGREE.test(c)) return false;
  const recWords = words(rec);
  const content = [...new Set(recWords.filter((w) => w.length >= 4 && !STOP.has(w)))];
  if (recWords.length <= 2 || !content.length) return false; // a go-ahead ("yes", "merge", "fix all"): any outcome agrees
  const cw = words(c).map((w) => w.slice(0, 4)), rw = recWords.map((w) => w.slice(0, 4));
  if (cw.every((w) => rw.includes(w))) return false; // a shorter line of the same path ("parked" for "park; keep the records")
  return content.filter((w) => cw.includes(w.slice(0, 4))).length / content.length < 0.34;
}

export interface Verdict { v: "ok" | "question" | "reverse"; by: number; at: number; item?: number; text?: string }

/** The owner's reviews in the rows: the latest verdict per row id, the goals he linked rows to, and his last review. */
export function reviewsOf(rows: Out[]) {
  const seen = new Map<number, Verdict>(), linked = new Map<number, number[]>();
  let last: Out | null = null;
  for (const r of rows) {
    if (!r.review || r.by !== "owner") continue; // only the owner writes one (decisions.ts appendReview); read it that way too
    const v = r.review;
    if (v.v === "link") { for (const id of v.ids) if (v.goal) linked.set(id, [...(linked.get(id) ?? []), v.goal]); continue; }
    last = r;
    for (const id of v.ids) seen.set(id, { v: v.v, by: r.id, at: r.at, ...(v.item ? { item: v.item } : {}), ...(v.text ? { text: v.text } : {}) });
  }
  return { seen, linked, last };
}

const PART_OF = /\bpart of D(\d+)\b/i;
/**
 * Runs: a chain whose first row was in progress (decide start) is a run, and every row whose evidence says
 * "part of D<id>" (any row of the run's chain) belongs to it, its corrections too. Each row maps to its run's
 * first row (null when it is in none); `head` is the current end of a chain.
 */
export function runsOf(rows: Out[]) {
  const byId = new Map(rows.map((r) => [r.id, r]));
  const root = (id: number) => { let r = byId.get(id); while (r?.supersedes != null && byId.has(r.supersedes)) r = byId.get(r.supersedes); return r?.id ?? id; };
  const head = (id: number) => { let r = byId.get(id); while (r?.superseded_by != null && byId.has(r.superseded_by)) r = byId.get(r.superseded_by); return r?.id ?? id; };
  const partOf = new Map<number, number>(); // chain root → the run root it says it is part of (its first row that says so)
  for (const r of rows) {
    const m = PART_OF.exec(r.evidence);
    const rt = root(r.id);
    if (m && byId.has(Number(m[1])) && !partOf.has(rt)) { const to = root(Number(m[1])); if (to !== rt) partOf.set(rt, to); }
  }
  const run = new Map<number, number>();
  for (const r of rows) {
    const rt = root(r.id);
    const to = partOf.get(rt) ?? (byId.get(rt)?.status === "in progress" ? rt : null);
    if (to != null) run.set(r.id, to);
  }
  return { run, root, head };
}

/** A goal's items, recursively: its steps (goal_links), an umbrella goal's phase items (a tag <its tag>-p<N>), and theirs. */
function itemsUnder(db: Database) {
  const links = db.query<{ g: number; i: number }, []>("SELECT goal_id AS g, item_id AS i FROM goal_links").all();
  const tags = db.query<{ i: number; t: string }, []>("SELECT it.item_id AS i, t.name AS t FROM item_tags it JOIN tags t ON t.id = it.tag_id").all();
  const kinds = new Map(db.query<{ id: number; kind: string }, []>("SELECT id, kind FROM live_items").all().map((r) => [r.id, r.kind]));
  const tagsOf = new Map<number, string[]>();
  for (const x of tags) tagsOf.set(x.i, [...(tagsOf.get(x.i) ?? []), x.t]);
  const phase = /-p\d+$/;
  return (goal: number) => {
    const out = new Set<number>([goal]), todo = [goal];
    while (todo.length) {
      const g = todo.pop()!;
      const add = (i: number) => { if (!out.has(i) && kinds.has(i)) { out.add(i); todo.push(i); } };
      for (const l of links) if (l.g === g) add(l.i);
      if (kinds.get(g) !== "goal") continue;
      for (const t of (tagsOf.get(g) ?? []).filter((t) => !phase.test(t))) {
        const re = new RegExp(`^${t.replace(/[.]/g, "\\.")}-p\\d+$`);
        for (const x of tags) if (re.test(x.t)) add(x.i);
      }
    }
    return out;
  };
}

/** The MR and PR numbers an item references: its link (merge_requests/n, pull/n) and its key (pr:repo!n). */
const prsOfItem = (i: { link: string; key: string | null }) => [mrRef(i.link)?.slice(1), /!(\d+)$/.exec(i.key ?? "")?.[1]].filter((x): x is string => !!x);
/** The ids a row's text names: #n (an item, or a PR), !n (an MR or PR), and MR/PR links. */
function refsOfText(s: string) {
  const hash = [...s.matchAll(/(?<![\w/])#(\d+)\b/g)].map((m) => m[1]), bang = [...s.matchAll(/(?<![\w/])!(\d+)\b/g)].map((m) => m[1]);
  const urls = [...s.matchAll(/https?:\/\/\S+/g)].map((m) => mrRef(m[0])?.slice(1)).filter((x): x is string => !!x);
  return { hash, prs: [...bang, ...urls] };
}

export type How = "link" | "auto" | "run" | "project";
/**
 * The goals each row belongs to, and how, in this order: its --link names the goal or an item under it, or the
 * owner linked it (link); its evidence names an item under the goal or an MR or PR one of them references (auto);
 * it is in a run or a chain already in the goal (run); for a domain goal, its project is the goal's (project).
 */
export function goalsOf(db: Database, rows: Out[], runs = runsOf(rows), linked = reviewsOf(rows).linked) {
  const goals = db.query<{ id: number; title: string; key: string | null }, []>("SELECT id, title, key FROM live_items WHERE kind = 'goal' AND status = 'open' ORDER BY id").all();
  const items = db.query<{ id: number; link: string; key: string | null }, []>("SELECT id, link, key FROM live_items").all();
  const under = itemsUnder(db), names = projectIndex(db).names;
  const out = new Map<number, { goal: number; how: How }[]>();
  const put = (id: number, goal: number, how: How) => { const l = out.get(id) ?? []; if (!l.some((x) => x.goal === goal)) { l.push({ goal, how }); out.set(id, l); } };
  const rowRefs = new Map(rows.map((r) => [r.id, refsOfText(r.evidence)]));
  const group = (r: Out) => runs.run.get(r.id) ?? runs.root(r.id);
  for (const g of goals) {
    const ids = under(g.id);
    const prs = new Set(items.filter((i) => ids.has(i.id)).flatMap(prsOfItem));
    const inGoal = new Set<number>();
    for (const r of rows) {
      if (r.links.some((x) => ids.has(x)) || (linked.get(r.id) ?? []).includes(g.id)) { put(r.id, g.id, "link"); inGoal.add(r.id); }
    }
    for (const r of rows) {
      if (inGoal.has(r.id)) continue;
      const f = rowRefs.get(r.id)!;
      if (f.hash.some((n) => ids.has(Number(n)) || prs.has(n)) || f.prs.some((n) => prs.has(n))) { put(r.id, g.id, "auto"); inGoal.add(r.id); }
    }
    const groups = new Set([...inGoal].map((id) => group(rows.find((r) => r.id === id)!)));
    for (const r of rows) if (!inGoal.has(r.id) && groups.has(group(r))) { put(r.id, g.id, "run"); inGoal.add(r.id); }
    const domain = g.key?.startsWith("domain:") ? g.key.slice(7).toLowerCase() : null;
    if (domain) for (const r of rows) if (!inGoal.has(r.id) && names[r.project.toLowerCase()] === domain) put(r.id, g.id, "project");
  }
  return { goals: goals.map((g) => ({ id: g.id, title: g.title, domain: g.key?.startsWith("domain:") ? g.key.slice(7) : null })), of: out };
}

/** The items and PRs the rows' text names, so the page turns #n and !n into links: the item, or the PR's item. */
export function refsIn(db: Database, rows: Out[]) {
  const items = db.query<{ id: number; title: string; link: string; key: string | null }, []>("SELECT id, title, link, key FROM live_items").all();
  const byId = new Map(items.map((i) => [String(i.id), i])), byPr = new Map<string, (typeof items)[number]>();
  for (const i of items) for (const n of prsOfItem(i)) if (!byPr.has(n)) byPr.set(n, i);
  const out: Record<string, { item: number; title: string; link: string | null }> = {};
  const one = (i: (typeof items)[number]) => ({ item: i.id, title: i.title, link: i.link || null });
  for (const r of rows) {
    const f = refsOfText(`${r.evidence} ${r.chosen} ${r.status_why}`);
    for (const n of f.hash) { const i = byId.get(n) ?? byPr.get(n); if (i) out[`#${n}`] = one(i); }
    for (const n of f.prs) { const i = byPr.get(n); if (i) out[`!${n}`] = one(i); }
  }
  return out;
}

/** A row the review asks about: current, written by an agent (not the owner), not a grant and not a review itself. */
export const reviewable = (r: Out) => r.current && !r.review && r.kind !== "review" && r.kind !== "grant" && r.by !== "owner";

/** Everything the page's review reads, per row and for the whole ledger (one fetch with /api/decisions). */
export function reviewFacts(db: Database, rows: Out[]) {
  const rv = reviewsOf(rows), runs = runsOf(rows), gs = goalsOf(db, rows, runs, rv.linked);
  const facts: Record<number, { reviewed: Verdict | null; run: number | null; run_head: number | null; goals: { goal: number; how: How }[]; differs: boolean; linked: number[] }> = {};
  for (const r of rows) {
    const run = runs.run.get(r.id) ?? null;
    facts[r.id] = { reviewed: rv.seen.get(r.id) ?? null, run, run_head: run != null ? runs.head(run) : null, goals: gs.of.get(r.id) ?? [], differs: differs(r), linked: rv.linked.get(r.id) ?? [] };
  }
  return { facts, goals: gs.goals, refs: refsIn(db, rows), cursor: rv.last ? { id: rv.last.id, at: rv.last.at } : null, bases: REVIEW_BASES };
}

// ---- the queue ----

export interface QueueOpts { goal?: number; basis?: string | string[]; all?: boolean; differs?: boolean; missing?: boolean; project?: string; text?: string }
export interface Unit { run: number | null; head: Out; rows: Out[] }

/** What waits for the owner's review, oldest first, folded by run: each unit is a run (its head row and the rows in it) or one row. */
export function queue(db: Database, o: QueueOpts = {}) {
  const rows = L.all(db), rv = reviewsOf(rows), runs = runsOf(rows);
  const bases = (Array.isArray(o.basis) ? o.basis : o.basis ? String(o.basis).split(",") : REVIEW_BASES).map((b) => b.trim()).filter(Boolean);
  for (const b of bases) if (!(L.BASES as readonly string[]).includes(b)) throw new BoardError(`--basis is one of ${L.BASES.join(", ")}`, "invalid", `--basis ${REVIEW_BASES.join(",")}`);
  const goalOf = o.goal != null ? goalsOf(db, rows, runs, rv.linked).of : null;
  if (o.goal != null && !db.query("SELECT 1 FROM items WHERE id = ? AND kind = 'goal'").get(o.goal)) throw new BoardError(`#${o.goal} isn't a goal`, "not_found", "chaos goals lists them");
  const q = o.text?.trim().toLowerCase();
  const keep = (r: Out) => reviewable(r) && bases.includes(r.basis) && (o.all || !rv.seen.has(r.id)) && (!o.differs || differs(r)) && (!o.missing || r.missing.length > 0)
    && (!o.project || r.project.toLowerCase() === o.project.trim().toLowerCase()) && (!goalOf || (goalOf.get(r.id) ?? []).some((x) => x.goal === o.goal))
    && (!q || [r.title, r.recommended, r.chosen, r.evidence, r.status_why].some((s) => s.toLowerCase().includes(q)));
  const units = new Map<string, Unit>();
  for (const r of rows.filter(keep)) {
    const run = runs.run.get(r.id) ?? null;
    const k = run != null ? `r${run}` : `d${r.id}`;
    const u = units.get(k) ?? { run, head: run != null ? rows.find((x) => x.id === runs.head(run))! : r, rows: [] };
    u.rows.push(r);
    units.set(k, u);
  }
  const list = [...units.values()].sort((a, b) => Math.min(...a.rows.map((r) => r.at)) - Math.min(...b.rows.map((r) => r.at)) || a.rows[0].id - b.rows[0].id);
  const last = rv.last;
  const n = list.reduce((k, u) => k + u.rows.length, 0);
  const since = last ? rows.filter((r) => keep(r) && r.id > last.id && !rv.seen.has(r.id)).length : n; // written after the last review
  return { units: list, count: n, last: last ? { id: last.id, at: last.at } : null, new_since: since, bases, seen: rv.seen };
}

const clip = (s: string, w: number) => (s.length > w ? `${s.slice(0, w - 1)}…` : s);
export function cursorText(last: { id: number; at: number } | null, newSince: number): string {
  return last ? `last reviewed ${localStamp(last.at * 1000)} (D${last.id}), ${newSince} new since` : "never reviewed";
}
export function queueText(qv: ReturnType<typeof queue>): string {
  const head = `${cursorText(qv.last, qv.new_since)} · ${qv.count} to review (basis: ${qv.bases.length === L.BASES.length ? "every basis" : qv.bases.join(", ")})`;
  if (!qv.units.length) return `${head}\nnothing waits for your review`;
  const line = (r: Out, pre = "") => `${pre}${L.lineOf(r)}${differs(r) ? " | ≠ recommended" : ""}${r.missing.length ? ` | ${r.missing.join(", ")} not recorded` : ""}${qv.seen.has(r.id) ? ` | reviewed ${qv.seen.get(r.id)!.v}` : ""}`;
  const lines = qv.units.flatMap((u) => u.run == null ? [line(u.rows[0])]
    : [line(u.head, u.rows.includes(u.head) ? "" : "(run) "), ...u.rows.filter((r) => r !== u.head).map((r) => line(r, "  └ "))]);
  const ids = qv.units.flatMap((u) => u.rows.map((r) => r.id));
  return [head, ...lines, "", `OK them: chaos decide ok ${clip(ids.join(","), 200)}`, "ask: chaos decide question <id> \"…\" · reverse: chaos decide reverse <id> --why \"…\""].join("\n");
}

// ---- the owner's review rows ----

const idsOf = (v: unknown) => [...new Set(String(Array.isArray(v) ? v.join(",") : v ?? "").match(/\d+/g)?.map(Number) ?? [])];
const reviewer = (ctx: Ctx) => {
  if (!L.isReviewer(ctx)) throw new BoardError("only the owner reviews the ledger", "forbidden", "the owner reviews on Approvals → Ledger → Review, or types chaos decide ok <id>");
};
const projectOf = (rs: Out[]) => (new Set(rs.map((r) => r.project)).size === 1 ? rs[0].project : "all");

/** OK: the owner has seen these rows. One review row covers them all. */
export function markOk(db: Database, ctx: Ctx, ids: unknown) {
  reviewer(ctx);
  const list = idsOf(ids);
  if (!list.length) throw new BoardError("name the rows to mark reviewed", "invalid", "chaos decide ok 12,13");
  const rs = list.map((id) => L.get(db, id));
  for (const r of rs) if (r.review) throw new BoardError(`D${r.id} is a review itself`, "invalid", "review the rows agents wrote: chaos decide review");
  return L.appendReview(db, ctx, {
    project: projectOf(rs), title: rs.length === 1 ? `OK D${rs[0].id}: ${clip(rs[0].title, 150)}` : `OK ${rs.length} rows: ${clip(rs.map((r) => `D${r.id}`).join(", "), 180)}`,
    chosen: "reviewed: ok", evidence: rs.map((r) => `D${r.id}`).join(" "), review: { v: "ok", ids: rs.map((r) => r.id) },
  });
}

/** The table a question lands in: the setting ledger.question_table if it names one, else the Inbox. */
function questionTable(db: Database): string {
  try { const t = String(require("./settings").getSetting(db, "ledger.question_table") ?? "").trim(); if (t && db.query("SELECT 1 FROM tables WHERE name = ?").get(t)) return t; } catch {}
  return inbox(db).name;
}

/** Question: a needs-you item with the owner's words, linked to the row (and owned by the pane that wrote it), and its review row. */
export function askQuestion(db: Database, ctx: Ctx, id: number, words: unknown) {
  reviewer(ctx);
  const r = L.get(db, id);
  const text = String(words ?? "").replace(/\s+/g, " ").trim();
  if (!text) throw new BoardError("a question needs its words", "invalid", 'chaos decide question 12 "why not the recommended path?"');
  if (text.length > 500) throw new BoardError(`the question is ${text.length} chars; at most 500`, "invalid", "shorten it");
  const pane = r.actor.startsWith("cli:") || r.actor.startsWith("mcp:") ? r.by : "";
  return db.transaction(() => {
    const itemId = ops.itemAdd(db, ctx, questionTable(db), `Question on D${r.id}: ${clip(text, 140)}`, {
      kind: "needs-you", needs_you: 1, owner_pane: pane, link: `/approvals?d=${r.id}#ledger`, source: "ledger review",
      meta: [text, "", `D${r.id} ${r.title}`, r.recommended ? `Recommended: ${r.recommended}` : "", r.chosen ? `Chosen: ${r.chosen}` : "", r.evidence ? `Evidence: ${r.evidence}` : ""].filter((x, i) => x || i === 1).join("\n"),
    });
    const row = L.appendReview(db, ctx, { project: r.project, title: `Question on D${r.id}: ${clip(text, 150)}`, chosen: `asked: ${text}`, evidence: `D${r.id} #${itemId}`, links: [itemId], review: { v: "question", ids: [r.id], item: itemId, text } });
    return { row, item: item(db, itemId) };
  })();
}

/** Reverse: the owner's call recorded as a row that supersedes it with status reversed. It doesn't undo the work. */
export function reverse(db: Database, ctx: Ctx, id: number, a: { why?: unknown; chosen?: unknown; evidence?: unknown }) {
  reviewer(ctx);
  const why = String(a.why ?? "").replace(/\s+/g, " ").trim();
  if (!why) throw new BoardError("say why it is reversed", "invalid", 'chaos decide reverse 12 --why "keep the old path"');
  const r = L.get(db, id);
  if (r.review) throw new BoardError(`D${id} is a review itself`, "invalid", "reverse the row it reviewed");
  return L.supersede(db, ctx, id, { status: "reversed", why, basis: "owner", ...(a.chosen != null && a.chosen !== "" ? { chosen: a.chosen } : {}), ...(a.evidence ? { evidence: a.evidence } : {}) },
    { review: { v: "reverse", ids: [id], text: why } });
}

/** Link to goal: an owner row that puts the row under a goal; the row itself is never changed. */
export function linkGoal(db: Database, ctx: Ctx, id: number, goal: number) {
  reviewer(ctx);
  const r = L.get(db, id);
  const g = db.query<{ title: string; kind: string }, [number]>("SELECT title, kind FROM items WHERE id = ?").get(goal);
  if (!g || g.kind !== "goal") throw new BoardError(`#${goal} isn't a goal`, "not_found", "chaos goals lists them");
  if (reviewsOf(L.all(db)).linked.get(id)?.includes(goal)) throw new BoardError(`D${id} is already linked to #${goal}`, "conflict", `chaos decide list --goal ${goal}`);
  return L.appendReview(db, ctx, { project: r.project, title: `Linked D${r.id} to goal #${goal}: ${clip(g.title, 120)}`, chosen: `linked to #${goal}`, evidence: `D${r.id}`, links: [goal], review: { v: "link", ids: [r.id], goal } });
}

// ---- commands ----

const s = (description: string) => ({ type: "string" as const, description });
export const COMMANDS: Command[] = [
  {
    name: "decide.review", tool: "decide_review",
    summary: "What waits for the owner's review: every row an agent wrote (any basis, the owner's word included; not grants, not the owner's own rows), oldest first, a run folded under its start row, with the cursor (last reviewed, N new since) and a mark where chosen differs from recommended. Read-only.",
    props: { goal: { type: "integer", description: "only rows that belong to this goal" }, basis: s(`only these bases, comma-separated (default ${REVIEW_BASES.join(",")})`), differs: { type: "boolean", description: "only rows whose chosen differs from recommended" },
      missing: { type: "boolean", description: "only rows missing a field (recommended, or chosen on a row applied or pending the owner), written before the field rule" },
      project: s("only this project"), text: s("only rows whose words contain this"), all: { type: "boolean", description: "include rows already reviewed" } },
    run: (db, a) => { const qv = queue(db, a); return { units: qv.units, count: qv.count, last: qv.last, new_since: qv.new_since, bases: qv.bases, compact: queueText(qv) }; },
  },
  {
    name: "decide.ok", tool: "decide_ok", write: true,
    summary: "Mark rows reviewed (the owner, at a terminal or on the page): one review row of its own covers them. chaos decide ok 12,13.",
    props: { ids: s("the rows, comma-separated: 12,13") }, required: ["ids"], positional: ["ids"],
    run: (db, a, ctx) => { const r = markOk(db, ctx, a.ids); return { decision: r, compact: `D${r.id} ${r.title}` }; },
  },
  {
    name: "decide.question", tool: "decide_question", write: true,
    summary: "Ask about a row (the owner): a needs-you item with your words, owned by the pane that wrote the row and linked to it, and its review row.",
    props: { id: { type: "integer", description: "the row (D<id>)" }, text: s("the question") }, required: ["id", "text"], positional: ["id", "text"],
    run: (db, a, ctx) => { const x = askQuestion(db, ctx, Number(a.id), a.text); return { decision: x.row, item: x.item, compact: `D${x.row.id} ${x.row.title}\nasked in #${x.item.id}` }; },
  },
  {
    name: "decide.reverse", tool: "decide_reverse", write: true,
    summary: "Reverse a row (the owner, at a terminal or on the page): a row that supersedes it with status reversed and your reason. It records the call; undoing the work is a separate step.",
    props: { id: { type: "integer", description: "the row (D<id>)" }, why: s("why it is reversed"), chosen: s("what should be done instead"), evidence: s("links, shas, item ids") },
    required: ["id", "why"], positional: ["id"],
    run: (db, a, ctx) => { const r = reverse(db, ctx, Number(a.id), a); return { decision: r, compact: L.lineOf(r) }; },
  },
  {
    name: "decide.link", tool: "decide_link", write: true,
    summary: "Link a row to a goal (the owner): an owner row that puts it under that goal's Ledger; the row itself never changes.",
    props: { id: { type: "integer", description: "the row (D<id>)" }, goal: { type: "integer", description: "the goal's id (chaos goals)" } }, required: ["id", "goal"], positional: ["id", "goal"],
    run: (db, a, ctx) => { const r = linkGoal(db, ctx, Number(a.id), Number(a.goal)); return { decision: r, compact: `D${r.id} ${r.title}` }; },
  },
];

export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/decisions/review") return null;
  // The counts the Focus page shows: to review in all, new since the last review, and per goal.
  const qv = queue(db), rows = L.all(db), gs = goalsOf(db, rows);
  const ids = new Set(qv.units.flatMap((u) => u.rows.map((r) => r.id)));
  const goals: Record<number, number> = {};
  for (const [id, l] of gs.of) if (ids.has(id)) for (const x of l) goals[x.goal] = (goals[x.goal] ?? 0) + 1;
  return Response.json({ count: qv.count, new_since: qv.new_since, last: qv.last, goals });
}
