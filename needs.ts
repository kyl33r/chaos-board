// Everything waiting on the owner's choice, in one list (the Approvals page's Decide and Review lanes, Next 3,
// chaos mine): board items flagged needs-you (including prompts imported from the data folder) and panes whose
// session waits on input.
// Read-only for agents (chaos needs); clearing an item stays the owner's (the board's done button).
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { derivePaneStates, lastReports, releaseGoneOwners, tagsOf } from "./store";
import { FILTER_PROPS, fromFlags, keep, paneFacts, serialize } from "./filter";
import { availability, queuedOf, ROW_ACTIONS } from "./actions";
import { askFor } from "./ask";
import { approvalOf } from "./approvals";
import { handoffFor } from "./jump";
import { pendingRequests } from "./focus-close";
import { applyAllLine, applyLine, cleanTitle, expiryNote, pendingCleans, refileLine } from "./storage-clean";
import { pendingRequests as pendingResourceRequests } from "./resource-kinds";
import { viewFacts } from "./needs-view";
import { pendingOwner } from "./decisions";
import { approveLine, pendingRequests as pendingApprovalRequests } from "./owner-approvals";
import { passkeysOn } from "./passkey";
import { loadTrain, refOf } from "./train";
import { resolvedElsewhere, type Resolved } from "./resolved";

/**
 * What a merge train approval covers (docs/merge-train.md), so the Decide card shows the entries and not only the
 * digest: each entry's repo, ref and head sha as the train file lists them now, and whether that list still hashes
 * to the digest the pane asked about (an edited list needs a new ask). Null for any other ask.
 */
export function trainEntries(db: Database, binding: Record<string, string | number>): { name: string; digest: string; matches: boolean; entries: { repo: string; ref: string; sha: string }[]; error?: string } | null {
  if (typeof binding.train !== "string") return null;
  const name = binding.train, digest = String(binding.digest ?? "");
  try {
    const t = loadTrain(db, name);
    return { name, digest: t.digest, matches: t.digest.startsWith(digest) && digest.length >= 7, entries: t.entries.map((e) => ({ repo: e.repo, ref: refOf(e), sha: e.head.slice(0, 12) })) };
  } catch (e) { return { name, digest, matches: false, entries: [], error: (e as Error).message }; }
}

export interface NeedRow {
  source: "item" | "prompt" | "pane" | "close" | "clean" | "decision"; // decision: a ledger row pending the owner (decisions.ts); close: a request to close a focus (focus-close.ts); clean: a request to remove worktrees (storage-clean.ts)
  key?: string; // the row's key when it has no item id: close:<request>
  request?: { id: number; tag: string; goal: number | null; items: number; by: string; expired: boolean };
  clean?: { id: number; host: string; remove: number; upper: number; by: string; expired: boolean; apply: string; expires_at?: number; expiry?: string | null; refile?: string; passkey?: boolean; train?: ReturnType<typeof trainEntries> };
  decision?: { id: number; project: string; kind: string; recommended: string; by: string; line: string }; // line: what the owner types to apply it
  goals?: number[]; // the goals a row with no item id belongs to (a decision's links)
  id: number | null; // item id (items and prompts)
  title: string;
  brief: string;
  pane: string | null;
  closed_owner: string | null; // the owner pane closed (the item is unowned now)
  handoff: string | null; // that pane's handoff note, when one exists
  table: string | null;
  status: "running" | "queued" | "blocked" | "needs" | "unowned" | "parked";
  pane_tags: string[];
  pane_states: string[];
  actions?: Record<string, { ok: boolean; why?: string; note?: string }>; // the row's pane actions, now
  tags: string[];
  link: string;
  created_at: number;
  updated_at: number;
  /** Its merge or go already happened another way (resolved.ts): why, the evidence, and the line that closes it. Marked, never closed. */
  resolved?: Resolved;
}

/** Every choice waiting on the owner, enriched with the facts the filter needs (status, pane tags and states). */
export function needsList(db: Database, o: { sort?: string; desc?: boolean } = {}): NeedRow[] {
  releaseGoneOwners(db);
  derivePaneStates(db);
  const items = db.query<{ id: number; title: string; meta: string; owner_pane: string; closed_owner: string; source: string; link: string; created_at: number; updated_at: number; tname: string; run_state: string }, []>(
    "SELECT i.id, i.title, i.meta, i.owner_pane, i.closed_owner, i.source, i.link, i.created_at, i.updated_at, i.run_state, t.name AS tname FROM live_items i JOIN tables t ON t.id = i.table_id WHERE i.status = 'open' AND i.needs_you = 1",
  ).all();
  const pf = paneFacts(db);
  const rows: NeedRow[] = items.map((i) => ({
    source: i.source.startsWith("auto:needs:") ? "prompt" : "item", id: i.id, title: i.title, brief: i.meta, pane: i.owner_pane || null,
    closed_owner: i.closed_owner || null, handoff: i.closed_owner ? handoffFor(db, i.closed_owner) : null,
    table: i.tname, tags: tagsOf(db, i.id), link: i.link, created_at: i.created_at, updated_at: i.updated_at,
    status: (i.run_state || "needs") as NeedRow["status"], ...pf(i.owner_pane),
  }));
  const owning = new Set(rows.map((r) => r.pane).filter(Boolean));
  // A pane waiting on input with no needs-you item of its own is a choice too.
  for (const p of db.query<{ name: string; status_at: number | null; seen_at: number }, []>("SELECT name, status_at, seen_at FROM panes WHERE state = 'waiting'").all()) {
    if (owning.has(p.name)) continue;
    const at = p.status_at ? Math.floor(p.status_at / 1000) : p.seen_at;
    rows.push({ source: "pane", id: null, title: `${p.name} is waiting for your input`, brief: "a question, dialog or prompt is open in the pane", pane: p.name, closed_owner: null, handoff: null, table: null, tags: [], link: "", created_at: at, updated_at: at, status: "needs", ...pf(p.name) });
  }
  // An agent's close request: one row, applied by the owner (Approvals or the Focus page).
  for (const r of pendingRequests(db)) {
    const changed = Object.keys(r.overrides).length;
    rows.push({
      source: "close", key: `close:${r.id}`, id: null, title: `Close ${r.title}: ${r.items} items, defaults pre-selected`,
      brief: `${r.by} asks: ${r.reason}${changed ? ` · ${changed} row${changed === 1 ? "" : "s"} changed by the caller` : ""}${r.expired ? " · expired: Apply shows a fresh preview" : ""}`,
      pane: /^(?:cli|mcp):(.+)$/.exec(r.by)?.[1] ?? null, closed_owner: null, handoff: null, table: null, tags: [r.tag], link: "/focus",
      created_at: r.at, updated_at: r.at, status: "needs", pane_tags: [], pane_states: [],
      request: { id: r.id, tag: r.tag, goal: r.goal, items: r.items, by: r.by, expired: r.expired },
    });
  }
  // A cleanup request: one row; the owner applies it by typing the line at a terminal.
  for (const r of pendingCleans(db)) rows.push({
    source: "clean", key: `clean:${r.id}`, id: null, title: cleanTitle(r),
    brief: `${r.by} asks: ${r.reason} · ${r.plan.length - r.remove} kept${(n => (n ? ` · ${n}` : ""))(expiryNote(r))}`,
    pane: /^(?:cli|mcp):(.+)$/.exec(r.by)?.[1] ?? null, closed_owner: null, handoff: null, table: null, tags: [], link: `/fleet/resources?res=storage`,
    created_at: r.at, updated_at: r.at, status: "needs", pane_tags: [], pane_states: [],
    clean: { id: r.id, host: r.host, remove: r.remove, upper: r.upper, by: r.by, expired: r.expired, apply: applyLine(r.id), expires_at: r.expires_at, expiry: expiryNote(r), refile: refileLine(r.id) },
  });
  for (const r of pendingResourceRequests(db).filter((x) => x.verb === "allocate")) rows.push({
    source: "clean", key: `clean:${r.id}`, id: null, title: r.title,
    brief: `${r.by} asks: ${r.reason}${r.expired ? " · expired: ask again" : ""}`,
    pane: /^(?:cli|mcp):(.+)$/.exec(r.by)?.[1] ?? null, closed_owner: null, handoff: null, table: null, tags: [], link: `/fleet/resources?res=${r.kind}`,
    created_at: r.at, updated_at: r.at, status: "needs", pane_tags: [], pane_states: [],
    clean: { id: r.id, host: r.host, remove: 0, upper: 0, by: r.by, expired: r.expired, apply: r.apply },
  });
  // A pane's request for an owner approval (owner-approvals.ts): the owner types the line (or, with passkeys on, approves on the phone).
  const phone = passkeysOn(db);
  for (const r of pendingApprovalRequests(db)) {
    const train = r.kind === "merge-train" ? trainEntries(db, r.binding) : null;
    const covers = !train ? "" : train.error ? ` · train file unreadable: ${train.error}` : !train.matches ? " · the train's list changed since the ask: its digest is now " + train.digest.slice(0, 12) + ", so the pane asks again"
      : ` · ${train.entries.length} entr${train.entries.length === 1 ? "y" : "ies"}: ${train.entries.map((e) => `${e.ref} @ ${e.sha}`).join(", ")}`;
    rows.push({
      source: "clean", key: `approval:${r.id}`, id: null, title: `Approve: ${r.what} (for ${r.pane})`,
      brief: `${r.pane} asks${r.why ? `: ${r.why}` : ""} · single use, 24 h${r.expired ? " · expired: the pane asks again" : ""}${covers}`,
      pane: r.pane, closed_owner: null, handoff: null, table: null, tags: [], link: "/approvals#decide",
      created_at: r.at, updated_at: r.at, status: "needs", pane_tags: [], pane_states: [],
      clean: { id: r.id, host: "", remove: 0, upper: 0, by: r.by, expired: r.expired, apply: approveLine(r.id), passkey: phone, ...(train ? { train } : {}) },
    });
  }
  // A ledger row pending the owner (docs/decisions.md): decided on Approvals → Ledger, with chaos decide supersede.
  const isGoal = db.query<{ kind: string }, [number]>("SELECT kind FROM items WHERE id = ?");
  for (const d of pendingOwner(db)) rows.push({
    source: "decision", key: `decision:${d.id}`, id: null, title: `Decide: ${d.title}`,
    brief: [d.recommended ? `recommended: ${d.recommended}` : null, d.status_why || null, `${d.by} · ${d.project} · ${d.kind}`].filter(Boolean).join(" · "),
    pane: d.by === "owner" ? null : d.by, closed_owner: null, handoff: null, table: null, tags: /^[a-z0-9]+(?:[-_.][a-z0-9]+)*$/.test(d.project) ? [d.project] : [],
    link: `/approvals?d=${d.id}#ledger`, created_at: d.at, updated_at: d.at, status: "needs", pane_tags: [], pane_states: [],
    goals: d.links.filter((x) => isGoal.get(x)?.kind === "goal"),
    decision: { id: d.id, project: d.project, kind: d.kind, recommended: d.recommended, by: d.by, line: `chaos decide supersede ${d.id} --status applied --basis owner` },
  });
  // Rows whose merge or go already happened elsewhere are marked, never dropped: the owner closes them.
  try { const res = resolvedElsewhere(db, rows); for (const r of rows) { const x = res.get(r.key ?? `item:${r.id}`); if (x) r.resolved = x; } } catch { /* the marks are a hint; the list stands without them */ }
  const key = o.sort === "updated" ? "updated_at" : "created_at";
  return rows.sort((a, b) => (o.desc === false ? a[key] - b[key] : b[key] - a[key]) || (b.id ?? 0) - (a.id ?? 0));
}

export const COMMANDS: Command[] = [
  {
    name: "needs", tool: "needs", summary: "Everything waiting on the owner's choice: needs-you items and imported prompts, plus panes waiting for input. Read-only; clearing is the owner's.",
    props: {
      sort: { type: "string", description: "created (default) or updated", enum: ["created", "updated"] },
      desc: { type: "boolean", description: "newest first (default true); false = oldest first" },
      ...FILTER_PROPS,
    },
    run: (db, a) => {
      const st = fromFlags(a);
      const rows = keep("needs", needsList(db, { sort: a.sort, desc: a.desc }), st);
      return { needs: rows, total: rows.length, ...(serialize(st) ? { filter: serialize(st) } : {}) };
    },
  },
];

export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/needs") return null;
  const q = url.searchParams;
  // Unfiltered: the page hands these to the filter module (public/filterbar.js), which decides what shows.
  // Each row carries its pane actions from the action registry (actions.ts), each ok or why not.
  const reports = lastReports(db);
  const rows = needsList(db, { sort: q.get("sort") ?? undefined, desc: q.get("desc") !== "0" }).map((r) => ({
    ...r, ...(r.id !== null ? (() => { const it = db.query<any, [number]>("SELECT id, title, meta, ask, rev, owner_runs FROM items WHERE id = ?").get(r.id!); return { ask: askFor(it), last_report: reports.get(r.id!) ?? null, approval: approvalOf(db, it), revision: it.rev ?? 1, owner_runs: !!it.owner_runs }; })() : {}),
    ...(r.source === "close" || r.source === "clean" ? {} : {
    queued: queuedOf(db, r.id !== null ? { kind: "item", id: r.id } : { kind: "pane", pane: r.pane! }),
    actions: r.id !== null ? availability(db, { kind: "item", id: r.id }, ROW_ACTIONS.choice) : availability(db, { kind: "pane", pane: r.pane! }, ROW_ACTIONS.pane) }),
  }));
  // The "Waiting on you" view's facts (needs-view.ts): kind of ask, the line, what it unblocks, focus, live.
  const v = viewFacts(db, rows as any);
  const cleanAll = applyAllLine(pendingCleans(db).filter((r) => !r.expired).map((r) => r.id));
  return Response.json({ clean_all: cleanAll, needs: rows.map((r) => ({ ...r, view: v.facts[String(r.key ?? r.id ?? `pane:${r.pane}`)] })), total: rows.length, focus: v.focus });
}
