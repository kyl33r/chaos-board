// Compact reads (docs/short-output.md): state for the master and every pane without JSON dumps.
// One line per item (`#id state owner | title | needs: … | !MR`), `board brief <id>` (one screen),
// `board goal <id>` (counts per phase, open ids), and `--ids` (a comma list for scripts). Items are #n,
// merge and pull requests !n. Read-only; the default outputs of the commands they extend don't change.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { askFor } from "./ask";
import { BoardError, deriveRunStates, item, tagsOf, type Item } from "./store";
import { list as runList } from "./runs";
import * as probes from "./probes";
import { needsReview } from "./perm-journal";
import { closedFrom } from "./focus-close";

const TITLE_MAX = 60;
const clip = (s: string, n: number) => { const t = s.replace(/\s+/g, " ").trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** A merge or pull request link as !n (GitLab merge_requests/n, GitHub pull/n); null for anything else. */
export function mrRef(link: string | null | undefined): string | null {
  const m = /\/(?:-\/)?(?:merge_requests|pull)\/(\d+)/.exec(link ?? "");
  return m ? `!${m[1]}` : null;
}

/** Its phase: a tag ending in -p<N> (launch-p1), the lowest when there are several. */
export function phaseOf(tags: string[]): string | null {
  return tags.filter((t) => /-p\d+$/i.test(t)).sort((a, b) => Number(/\d+$/.exec(a)![0]) - Number(/\d+$/.exec(b)![0]))[0] ?? null;
}

const stateOf = (i: Pick<Item, "status" | "run_state">) => (i.status === "open" ? i.run_state || "unowned" : i.status);
const ownerOf = (i: Pick<Item, "owner_pane" | "claimed_by">) => i.claimed_by || i.owner_pane || "-";

/** `#id state owner | title≤60 | needs: ask | !MR`: the needs part only for a needs-you item, the MR part only with an MR link. */
export function itemLine(i: Item): string {
  const parts = [`#${i.id} ${stateOf(i)} ${ownerOf(i)}`, clip(i.title, TITLE_MAX)];
  if (i.needs_you && i.status === "open") parts.push(`needs: ${clip(askFor(i) || i.title, 100)}`);
  const mr = mrRef(i.link);
  if (mr) parts.push(mr);
  return parts.join(" | ");
}

/** Lines for these item ids, in order; ids no longer on the board are skipped. */
export function itemLines(db: Database, ids: number[]): string[] {
  deriveRunStates(db);
  const get = db.query<Item, [number]>("SELECT * FROM items WHERE id = ?");
  return ids.map((id) => get.get(id)).filter((i): i is Item => !!i).map(itemLine);
}

/** What a command returns under --short or --ids: `compact` is the text the CLI prints as is (JSON callers get it too). */
export function compact(db: Database, ids: number[], a: { short?: boolean; ids?: boolean }, head: string[] = []): { compact: string; ids: number[] } | null {
  if (a.ids) return { compact: ids.join(","), ids };
  if (a.short) return { compact: [...head, ...itemLines(db, ids)].join("\n"), ids };
  return null;
}

export const SHORT_PROPS = {
  short: { type: "boolean", description: "one line per item: #id state owner | title | needs: … (no JSON)" },
  ids: { type: "boolean", description: "only the item ids, comma-separated (for scripts)" },
} as const;

// ---- board brief <id> ----

/** Item ids an item says it waits on: "blocked by #12", "waiting on #12 and #14", "depends on #9", "after #7", in its note or latest report. */
export function blockedBy(db: Database, text: string, self: number): number[] {
  const ids = new Set<number>();
  for (const m of text.matchAll(/\b(?:blocked (?:by|on)|waiting (?:on|for)|waits (?:on|for)|depends on|after)\s+((?:#\d+(?:\s*(?:,|and|&)\s*)?)+)/gi))
    for (const n of m[1].matchAll(/#(\d+)/g)) ids.add(Number(n[1]));
  ids.delete(self);
  const exists = db.query<{ id: number }, [number]>("SELECT id FROM items WHERE id = ?");
  return [...ids].filter((id) => exists.get(id));
}

const ago = (s: number) => (s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 172800 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`);

/** `board brief` with no id: who is waiting on whom (every needs-you item by pane), the machines, the perms review. */
export function boardBrief(db: Database) {
  const waiting = waitingOn(db);
  const lines = [...waitingLines(waiting), ...machineLines(db), reviewLine(db)].filter((l): l is string => l != null);
  return { waiting, compact: lines.join("\n") || "nothing waiting on you" };
}

export function brief(db: Database, id: number, now = Math.floor(Date.now() / 1000)) {
  deriveRunStates(db);
  const i = item(db, id);
  const tags = tagsOf(db, id);
  const table = db.query<{ name: string }, [number]>("SELECT name FROM tables WHERE id = ?").get(i.table_id)?.name ?? "?";
  const reports = db.query<{ at: number; pane: string; actor: string; text: string; link: string }, [number]>("SELECT at, pane, actor, text, link FROM item_reports WHERE item_id = ? ORDER BY at DESC, id DESC").all(id);
  const last = reports[0] ?? null;
  const goals = db.query<{ id: number; title: string }, [number]>("SELECT g.id, g.title FROM goal_links l JOIN items g ON g.id = l.goal_id WHERE l.item_id = ? ORDER BY g.id").all(id);
  const links = [i.link, ...reports.map((r) => r.link), ...[...`${i.meta} ${reports.map((r) => r.text).join(" ")}`.matchAll(/https?:\/\/\S+/g)].map((m) => m[0])];
  const mrs = [...new Set(links.map(mrRef).filter((x): x is string => !!x))];
  const runs = runList(db, { item: id });
  const out = {
    id, title: i.title, state: stateOf(i), owner: ownerOf(i) === "-" ? null : ownerOf(i), table, phase: phaseOf(tags),
    priority: i.priority == null ? null : `P${i.priority}`, tags,
    blocked_by: blockedBy(db, `${i.meta} ${last?.text ?? ""}`, id),
    last_report: last ? { at: last.at, pane: last.pane || last.actor, text: clip(last.text, 160) } : null,
    needs: i.needs_you && i.status === "open" ? askFor(i) || i.title : null,
    mrs, runs: { open: runs.length, running: runs.filter((r) => r.state === "running").length, stale: runs.filter((r) => r.state === "stale").length },
    goals: goals.map((g) => g.id),
  };
  const lines = [
    `#${id} ${i.title}`,
    [`state ${out.state}`, `owner ${out.owner ?? "-"}`, `table ${table}`, out.phase ? `phase ${out.phase}` : null, out.priority].filter(Boolean).join(" · "),
    out.blocked_by.length ? `blocked by: ${out.blocked_by.map((b) => `#${b}`).join(", ")}` : null,
    out.last_report ? `last report: ${ago(now - out.last_report.at)} ago ${out.last_report.pane}: ${out.last_report.text}` : "last report: none",
    out.needs ? `needs you: ${clip(out.needs, 160)}` : null,
    mrs.length ? `MRs: ${mrs.join(" ")}` : null,
    `runs: ${out.runs.open} open${out.runs.stale ? ` (${out.runs.stale} stale)` : ""}`,
    goals.length ? `goals: ${goals.map((g) => `#${g.id} ${clip(g.title, 40)}`).join(", ")}` : null,
    waitingSummary(waitingOn(db)),
    ...machineLines(db),
    reviewLine(db),
  ].filter((l): l is string => l != null);
  return { brief: out, compact: lines.join("\n") };
}

// ---- who is waiting on whom ----

export interface Waiting { pane: string | null; items: { id: number; title: string; line: string; from?: string }[] }

/**
 * Every open needs-you item, grouped by the pane it waits in (its claimer, else its owner pane), each with
 * the exact line to type, so the owner clears a whole pane in one visit. Busiest pane first; no pane last.
 */
export function waitingOn(db: Database): Waiting[] {
  const rows = db.query<Item, []>("SELECT * FROM live_items WHERE needs_you = 1 AND status = 'open' AND kind != 'goal' ORDER BY pinned DESC, pos, id").all();
  const by = new Map<string | null, Waiting>();
  const closed = closedFrom(db); // parked or closed with a focus, needing the owner again: say where it came from
  for (const i of rows) {
    const pane = i.claimed_by || i.owner_pane || null;
    const from = closed.get(i.id);
    (by.get(pane) ?? by.set(pane, { pane, items: [] }).get(pane)!).items.push({ id: i.id, title: i.title, line: askFor(i) || i.title, ...(from ? { from } : {}) });
  }
  return [...by.values()].sort((a, b) => (a.pane == null ? 1 : 0) - (b.pane == null ? 1 : 0) || b.items.length - a.items.length || (a.pane ?? "").localeCompare(b.pane ?? ""));
}

function waitingLines(w: Waiting[]): string[] {
  if (!w.length) return [];
  const n = w.reduce((k, p) => k + p.items.length, 0);
  return [`waiting on you: ${n} item${n === 1 ? "" : "s"}, by pane`,
    ...w.flatMap((p) => [`  ${p.pane ?? "no pane"} (${p.items.length}):`, ...p.items.map((i) => `    #${i.id} ${clip(i.line, 160)}${i.from ? ` (from ${i.from})` : ""}`)])];
}

/** One line for an item's brief: the counts, and where the whole list is. */
function waitingSummary(w: Waiting[]): string | null {
  const n = w.reduce((k, p) => k + p.items.length, 0);
  return n ? `waiting on you: ${n} item${n === 1 ? "" : "s"} in ${w.length} pane${w.length === 1 ? "" : "s"} (board brief lists them by pane)` : null;
}

/** Each machine's process read (probes.ts), one line each; a machine whose read fails says why and when it retries. */
function machineLines(db: Database, now = Date.now()): string[] {
  const ps = probes.view(db, now).filter((p) => p.kind === "process");
  return ps.length ? ["machines:", ...ps.map((p) => `  ${p.host}: ${probes.line(p, now).replace(/^process /, "read ")}`)] : [];
}

/** The agent commands audit mode let through that the owner hasn't reviewed (docs/permissions.md). */
function reviewLine(db: Database): string | null {
  const n = needsReview(db);
  return n ? `perms: ${n} agent command${n === 1 ? "" : "s"} to review (board perms review --needs)` : null;
}

// ---- board goal <id> ----

/** One goal: its steps' counts per phase (done of total) and the open step ids, phase by phase. */
export function goalShort(db: Database, id: number) {
  deriveRunStates(db);
  const g = item(db, id);
  if (g.kind !== "goal") throw new BoardError(`#${id} is a ${g.kind}, not a goal`, "invalid", "list the goals: board goals");
  const steps = db.query<Item, [number]>("SELECT i.* FROM goal_links l JOIN live_items i ON i.id = l.item_id WHERE l.goal_id = ? AND i.status != 'dismissed' ORDER BY i.pos, i.id").all(id);
  const phases = new Map<string, { done: number; total: number; open: number[] }>();
  for (const s of steps) {
    const p = phaseOf(tagsOf(db, s.id)) ?? "no phase";
    const x = phases.get(p) ?? phases.set(p, { done: 0, total: 0, open: [] }).get(p)!;
    x.total++;
    if (s.status === "done") x.done++; else x.open.push(s.id);
  }
  const order = [...phases.keys()].sort((a, b) => (a === "no phase" ? 1 : b === "no phase" ? -1 : Number(/\d+$/.exec(a)![0]) - Number(/\d+$/.exec(b)![0])));
  const rows = order.map((p) => ({ phase: p, ...phases.get(p)! }));
  const done = steps.filter((s) => s.status === "done").length;
  const open = rows.flatMap((r) => r.open);
  const summary = goalSummary(db, id);
  const text = [
    `#${id} ${g.title} · ${done}/${steps.length} done`,
    summary.text,
    ...rows.map((r) => `${r.phase}: ${r.done}/${r.total} done${r.open.length ? ` · open ${r.open.map((o) => `#${o}`).join(" ")}` : ""}`),
  ].join("\n");
  return { goal: { id, title: g.title, status: g.status, done, total: steps.length, phases: rows, summary }, open, compact: text };
}

/**
 * A goal's live counts, worked out on every read: its open steps, the needs-you ones by pane, and the runs in
 * flight. The steps are the items linked to it plus, for an umbrella goal, its phases' items (a tag
 * "<the goal's tag>-p<N>": launch-p1 under a goal tagged launch).
 */
export function goalSummary(db: Database, id: number) {
  deriveRunStates(db);
  const tags = tagsOf(db, id);
  const phased = phaseOf(tags) ? [] : tags;
  const rows = db.query<Item, []>(`SELECT DISTINCT i.* FROM live_items i WHERE i.kind != 'goal' AND (i.id IN (SELECT item_id FROM goal_links WHERE goal_id = ${Number(id)})
    ${phased.length ? `OR i.id IN (SELECT it.item_id FROM item_tags it JOIN tags t ON t.id = it.tag_id WHERE ${phased.map(() => "t.name GLOB ?").join(" OR ")})` : ""})`)
    .all(...(phased.map((t) => `${t.replace(/[*?[]/g, "")}-p[0-9]*`) as []));
  const open = rows.filter((i) => i.status === "open");
  const panes = new Map<string, number>();
  for (const i of open) if (i.needs_you) { const p = i.claimed_by || i.owner_pane || "no pane"; panes.set(p, (panes.get(p) ?? 0) + 1); }
  const needs = [...panes].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([pane, n]) => ({ pane, n }));
  const ids = new Set(rows.map((i) => i.id));
  const running = runList(db, { state: "running" }).filter((r) => r.items.some((i) => ids.has(i))).length;
  const nNeeds = needs.reduce((k, p) => k + p.n, 0);
  const text = `now: ${open.length} open of ${rows.length} · needs you ${nNeeds}${nNeeds ? ` (${needs.map((p) => `${p.pane} ${p.n}`).join(", ")})` : ""} · ${running} run${running === 1 ? "" : "s"} in flight`;
  return { open: open.length, total: rows.length, needs_you: needs, runs_in_flight: running, text };
}

export const COMMANDS: Command[] = [
  {
    name: "brief", tool: "brief",
    summary: "One screen on one item (with no id: who is waiting on whom, by pane): title, state, owner, phase, blocked-by ids (from its note or latest report), the last report line, the needs-you line, linked MRs (!n), its runs and goals. Read-only; prints text (--json for the fields).",
    props: { id: { type: "integer", description: "the item id; with none, the board: who is waiting on whom (needs-you items by pane, each with its line), machines, perms review" } }, positional: ["id"],
    run: (db, a) => (a.id == null ? boardBrief(db) : brief(db, Number(a.id))),
  },
  {
    name: "goal", tool: "goal",
    summary: "One goal: live counts (open, needs-you by pane, runs in flight; an umbrella goal counts its phases' items too), its steps counted per phase (a <tag>-p<N> tag; done of total) and the open step ids. --short prints that as text, --ids only the open ids. Read-only.",
    props: { id: { type: "integer", description: "the goal's id (board goals)" }, ...SHORT_PROPS }, required: ["id"], positional: ["id"],
    run: (db, a) => {
      const r = goalShort(db, Number(a.id));
      if (a.ids) return { compact: r.open.join(","), ids: r.open };
      return a.short ? { compact: r.compact, ids: r.open } : { goal: r.goal, open: r.open };
    },
  },
];

export async function handle(): Promise<Response | null> { return null; }

/**
 * Give a registered command --short and --ids without touching its default output: `idsOf` names the items
 * it would list, in order (it may run the command itself); with neither flag the command runs as before.
 */
type Listed = number[] | { ids: number[]; head: string[] };
export function withShort(c: Command, idsOf: (db: Database, a: any, ctx: any, run: () => Promise<any>) => Promise<Listed> | Listed) {
  const inner = c.run;
  c.props = { ...c.props, ...SHORT_PROPS };
  c.summary = `${c.summary} --short: one line per item; --ids: the ids, comma-separated.`;
  c.run = async (db, a, ctx) => {
    if (!a.short && !a.ids) return inner(db, a, ctx);
    const l = await idsOf(db, a, ctx, async () => inner(db, a, ctx));
    return Array.isArray(l) ? compact(db, l, a)! : compact(db, l.ids, a, l.head)!;
  };
}
