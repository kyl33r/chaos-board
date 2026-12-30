// The one operations layer. The web UI (/api/op), the CLI (`board …`) and the MCP server
// (`chaos mcp`) all call `call(name, input, ctx)`; each command has one JSON Schema, one
// implementation and one result shape. Writes go through store ops, which log the actor.
import type { Database } from "bun:sqlite";
import { hiddenItems, KINDS, STORED_KINDS, transition, type Verb } from "./lifecycle";
import { BoardError, INBOX, auditTags, findTable, item, itemByKey, ops, state, table, tagsOf, type Ctx, type Item, type Kind, type Position } from "./store";
import { itemDetail, searchIndex } from "./detail";
import { askMaster, handoffFor, perform, resolveDoc, resolveItem, resolvePane, masterSurface } from "./jump";
import { itemPrompt, redact } from "./prompt";
import { getSetting, listSettings, resetSetting, setSetting } from "./settings";
import "./public/search-core.js";
import { FILTER_PROPS, fromFlags, keep as keepRows, serialize, useProjects } from "./filter";
import * as computePage from "./compute";
import * as procsPage from "./procs";
import * as runsPage from "./runs";
import * as statsPage from "./stats";
import * as secretsPage from "./secrets";
import * as panesPage from "./panes";
import * as livePage from "./live";
import * as needsPage from "./needs";
import * as resolvedPage from "./resolved";
import * as actionsPage from "./actions";
import * as minePage from "./mine";
import * as nextPage from "./next";
import * as projectsPage from "./projects";
import * as focusGroupsPage from "./focus-groups";
import * as briefPage from "./brief";
import * as approvalsPage from "./approvals";
import { askFor } from "./ask";
import { approvalOf } from "./approvals";
import * as adminPage from "./admin";
import * as denialsPage from "./denials";
import * as schedulesPage from "./schedules";
import * as viewsPage from "./views";
import * as centralPage from "./central";
import * as guardPage from "./secret-guard";
import * as gamePage from "./game";
import * as focusClosePage from "./focus-close";
import * as storagePage from "./storage";
import * as storageCleanPage from "./storage-clean";
import * as storageRecoveryPage from "./storage-recovery";
import * as storageAutocleanPage from "./storage-autoclean";
import * as resourceKindsPage from "./resource-kinds";
import * as identitiesPage from "./identities";
import * as releasePage from "./release-plan";
import * as jobsPage from "./jobs";
import * as pluginsPage from "./plugins";
import * as fleetPage from "./fleet";
import * as networkPage from "./network";
import * as cleanupPage from "./cleanup";
import * as decisionsPage from "./decisions";
import * as reviewPage from "./review";
import * as grantsPage from "./grants";
import * as grantLedgerPage from "./grant-ledger";
import * as grantCommandsPage from "./grant-commands";
import * as mediaPage from "./media";
import * as deeplinkPage from "./deeplink";
import * as ownerApprovalsPage from "./owner-approvals";
import * as agentTokensPage from "./agent-tokens";
import * as passkeyPage from "./passkey";
import * as trainPage from "./train";
import * as spawnPage from "./spawn";
import * as paneMovePage from "./pane-move";
import * as followPage from "./follow";
import * as movesPage from "./moves";
import * as canvasPage from "./canvas";
import * as snapshotsPage from "./canvas-snapshots";
import * as panesAuditPage from "./panes-audit";
import * as moveDetailPage from "./move-detail";
import * as layoutsPage from "./layouts";
import * as moveActionsPage from "./move-actions";
import * as ownerSessionPage from "./owner-session";
import * as moveBriefPage from "./move-brief";
import * as connHealthPage from "./conn-health";
import { goalLinksOf } from "./views";
import { admit, canonical, exitOf } from "./perms";
import { chipsFor } from "./machine-chip";
import { CONFIG, PRODUCT } from "./config";

const BoardSearch = (globalThis as any).BoardSearch as { run: (s: unknown, index: unknown, q: string) => any[]; itemFilter: (q: string) => (i: any, t: any) => boolean; sortItems: (items: any[], key: string, desc: boolean, tokens?: Record<number, number>) => any[] };

// ---- shapes ----

export interface ItemOut {
  goals?: { id: number; contributes: string }[];
  closed_owner?: string | null;
  id: number;
  title: string;
  table: string;
  position: number | null;
  kind: Kind;
  status: string;
  needs_you: boolean;
  owner_runs?: boolean;
  pinned: boolean;
  owner: string;
  link: string;
  priority: string | null;
  run_state: string;
  claimed_by: string | null;
  note: string;
  tags: string[];
  key: string | null;
  machine: string | null; // set with --machine; null when the board derives it (the Board row's chip: machine-chip.ts)
  updated_at: number;
}

function tableNames(db: Database) {
  return new Map(db.query<{ id: number; name: string }, []>("SELECT id, name FROM tables").all().map((t) => [t.id, t.name]));
}

function positionOf(db: Database, i: Item): number | null {
  if (i.status !== "open") return null;
  const ids = db
    .query<{ id: number }, [number]>("SELECT id FROM live_items WHERE table_id = ? AND status = 'open' ORDER BY pinned DESC, pos, id")
    .all(i.table_id)
    .map((r) => r.id);
  return ids.indexOf(i.id) + 1 || null;
}

export function itemOut(db: Database, i: Item, names = tableNames(db), position?: number | null): ItemOut {
  return {
    id: i.id, title: i.title, table: names.get(i.table_id) ?? "?", position: position === undefined ? positionOf(db, i) : position,
    kind: i.kind, status: i.status, needs_you: !!i.needs_you && i.status === "open", pinned: !!i.pinned, owner: i.owner_pane, link: i.link,
    priority: i.priority == null ? null : `P${i.priority}`, run_state: i.run_state ?? "unowned", closed_owner: (i as any).closed_owner || null,
    ask: askFor(i), revision: i.rev ?? 1, owner_runs: !!i.owner_runs, approval: approvalOf(db, i), claimed_by: i.claimed_by ?? null, goals: goalLinksOf(db, i.id), note: i.meta, tags: (i as Item & { tags?: string[] }).tags ?? tagsOf(db, i.id), key: i.key, machine: i.machine || null, updated_at: i.updated_at,
  };
}

function pick<T extends object>(o: T, fields?: string[]): Partial<T> {
  if (!fields?.length) return o;
  const keep = new Set(["id", ...fields]);
  return Object.fromEntries(Object.entries(o).filter(([k]) => keep.has(k))) as Partial<T>;
}

/** Weighted token use per item over 7 days (Stats attribution), for the "tokens" sort. */
export function itemTokens(db: Database): Record<number, number> {
  try {
    const rows = (statsPage as any).usageReport(db, "item", "7d", undefined, 1000).rows as { id?: number; weighted: number | null }[];
    return Object.fromEntries(rows.filter((r) => r.id != null && r.weighted != null).map((r) => [r.id, r.weighted]));
  } catch {
    return {};
  }
}

/** The last reorder of each item in the last day, from the event log (who moved it, why, from which number to which). */
export function recentMoves(db: Database, now = Math.floor(Date.now() / 1000)): Map<number, { from: number; to: number; at: number; actor: string; reason: string }> {
  const out = new Map<number, { from: number; to: number; at: number; actor: string; reason: string }>();
  const rows = db.query<{ item_id: number; what: string; at: number; actor: string; reason: string }, [number]>(
    "SELECT item_id, what, at, actor, reason FROM events WHERE what LIKE 'reordered in %' AND at > ? ORDER BY id").all(now - 86_400);
  for (const r of rows) {
    const m = /: (\d+) → (\d+)$/.exec(r.what);
    if (m) out.set(r.item_id, { from: Number(m[1]), to: Number(m[2]), at: r.at, actor: r.actor, reason: r.reason });
  }
  return out;
}

/** Board state plus each item's jump labels (the /api/state shape, also what search runs on). */
export function boardState(db: Database) {
  const s = state(db);
  const paneStates = new Map(db.query<{ name: string; pstates: string }, []>("SELECT name, pstates FROM panes").all().map((p) => [p.name, p.pstates ? p.pstates.split(",") : []]));
  (s as any).paneCounts = Object.fromEntries(["moving", "waiting", "denied", "idle", "paused", "exited", "limited"].map((k) => [k, [...paneStates.values()].filter((v) => v.includes(k)).length]));
  const procs = procsPage.countsByItem();
  const runs = runsPage.countsByItem(db);
  const tables = [...s.focus, ...s.parked, s.inbox];
  const chips = chipsFor(db, tables.flatMap((t) => t.items));
  const moved = recentMoves(db);
  for (const t of tables)
    for (const [k, i] of (t.items as (Item & { jump?: string | null; open?: string | null })[]).entries()) {
      (i as any).n = k + 1; // its number: the place in its table's explicit order (pinned, then position), as `chaos focus` counts it
      (i as any).moved = moved.get(i.id) ?? null;
      (i as any).machine_chip = chips.get(i.id) ?? null;
      (i as any).procs = procs[i.id] ?? 0;
      (i as any).runs = runs[i.id] ?? 0;
      const j = resolveItem(db, i);
      i.jump = j?.label ?? null;
      i.open = j?.short ?? null;
      (i as any).owner_states = i.owner_pane ? (paneStates.get(i.owner_pane) ?? []) : [];
      (i as any).handoff = (i as any).closed_owner ? handoffFor(db, (i as any).closed_owner) : null;
      (i as any).actions = actionsPage.availability(db, { kind: "item", id: i.id }, actionsPage.ROW_ACTIONS.item);
      (i as any).ask = askFor(i);
      (i as any).approval = approvalOf(db, i);
      (i as any).queued = actionsPage.queuedOf(db, { kind: "item", id: i.id });
    }
  // The board's display defaults from settings (the UI's starting sort, grouping and filter).
  (s as any).prefs = {
    default_sort: getSetting(db, "board.default_sort"), group_by: getSetting(db, "board.group_by"),
    default_filter: getSetting(db, "board.default_filter"), onboarding_done: getSetting(db, "onboarding.done"), needs_sort: getSetting(db, "needs.sort"),
    default_tags: getSetting(db, "filter.tags"), default_tag_mode: getSetting(db, "filter.tag_mode"),
  };
  return s;
}

// ---- schemas ----

type Prop = { type: "string" | "integer" | "boolean" | "array" | "object"; description: string; enum?: string[]; items?: { type: "string" }; additionalProperties?: { type: "string"; enum?: string[] } };
const str = (description: string, e?: string[]): Prop => ({ type: "string", description, ...(e ? { enum: e } : {}) });
const int = (description: string): Prop => ({ type: "integer", description });
const bool = (description: string): Prop => ({ type: "boolean", description });
const P = {
  id: int("item id (from chaos search / chaos focus)"),
  table: str('table name or id, e.g. "Roadmap" or 12 (chaos table list)'),
  reason: str("why (stored in history); quote the owner's or the master's ask when changing tables or items outside your own table"),
  fields: { type: "array", items: { type: "string" }, description: "item fields to return besides id (default: all)" } as Prop,
};

export interface Command {
  name: string; // dotted: "item.add"
  /** MCP tool id, published as `<PRODUCT.toolPrefix>_<id>` (see toolName); absent = CLI and UI only. */
  tool?: string;
  summary: string;
  props: Record<string, Prop>;
  required?: string[];
  positional?: string[]; // CLI positional order; the last one takes the rest of the words
  write?: boolean;
  /** A write that manages its own transactions (VACUUM INTO can't run inside one). */
  noTx?: boolean;
  /**
   * Soft rule: true when this call is the owner's decision (re-rank or park a table, reorder another
   * table's items). An agent pane must then pass a reason quoting the owner's or the master's ask.
   */
  ownerCall?: (db: Database, a: any, ctx: Ctx) => boolean;
  run: (db: Database, a: any, ctx: Ctx) => unknown | Promise<unknown>;
}

/** The pane's own table id (the table it is tagged to), from an actor like "cli:<pane>". */
function actorTable(db: Database, ctx: Ctx): number | null {
  const pane = ctx.actor.includes(":") ? ctx.actor.slice(ctx.actor.indexOf(":") + 1) : "";
  return pane ? db.query<{ table_id: number | null }, [string]>("SELECT table_id FROM panes WHERE name = ?").get(pane)?.table_id ?? null : null;
}
/** Moving or reordering an item is the owner's call unless it stays in (and comes from) the pane's own table. */
const outsideOwnTable = (db: Database, a: any, ctx: Ctx) => {
  const own = actorTable(db, ctx);
  const from = db.query<{ table_id: number }, [number]>("SELECT table_id FROM items WHERE id = ?").get(a.id)?.table_id;
  const to = a.table ? findTable(db, a.table)?.id : from;
  return own === null || from !== own || to !== own;
};
const always = () => true;

const position = (v: unknown): Position | undefined => {
  if (v === undefined || v === null || v === "") return undefined;
  if (typeof v === "number") return v;
  const s = String(v);
  if (/^\d+$/.test(s)) return Number(s);
  if (["top", "bottom", "up", "down"].includes(s)) return s as Position;
  throw new BoardError(`position must be a number from 1, top, bottom, up or down; got "${s}"`, "invalid", "e.g. --position top");
};

function resolveId(db: Database, a: { id?: number; key?: string }): Item {
  if (a.id !== undefined) return item(db, a.id);
  if (a.key) {
    const i = itemByKey(db, a.key);
    if (!i) throw new BoardError(`no item with key "${a.key}"`, "not_found", "create it with chaos item add --key …");
    return i;
  }
  throw new BoardError("id or key is required", "invalid", "pass an item id (chaos search) or --key");
}

const LIFECYCLE_VERBS: [Verb, string][] = [
  ["reopen", "Reopen a done or dismissed item."],
  ["dismiss", "Dismiss an open item: not done, no longer needed. Agents: never a needs-you item."],
  ["archive", "Archive an item: hidden from every view until restored (chaos trash lists it). Agents: own items only, never needs-you."],
  ["trash", "Move an item to the trash: hidden from every view until restored or purged. The owner or the master only."],
  ["restore", "Bring back an archived or trashed item (agents: own archived items only)."],
  ["purge", "Delete a trashed item for good. The owner only."],
];

const ITEM_FIELDS = {
  title: str("item title"),
  note: str("free-text note / where (shown next to the title)"),
  link: str("URL (MR/PR, doc, run)"),
  owner: str("owner pane name (the pane that works on it)"),
  kind: str("item kind", [...STORED_KINDS]),
  needs_you: bool("true if the owner must act (needs-you items can only be marked done by the owner or the master)"),
  owner_runs: bool("only the owner can run it (a keychain password, an interactive login, sudo): the row offers Copy command and Open terminal instead of LGTM"),
  ask: str('the exact action you will take once the owner approves, e.g. "merge eval !123 at sha 1a2b3c4d" (editing it voids an approval)'),
  machine: str('the machine it runs on, e.g. "mini" (the Board shows it as the row\'s machine chip; "-" clears it, then the board derives it from its runs and its pane)'),
};

/** --machine: a host name as the run record and the Resources page spell machines; "-" or "" clears it. */
function machineIn(v: unknown): string | undefined {
  if (v === undefined) return undefined;
  const m = String(v).trim();
  if (m === "-" || m === "") return "";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(m)) throw new BoardError(`--machine "${m.slice(0, 40)}" isn't a machine name`, "invalid", "a host name such as mini or build-1 (letters, digits, . _ -), or - to clear it");
  return m;
}

function fieldsIn(a: any) {
  return {
    title: a.title, meta: a.note, link: a.link, owner_pane: a.owner, kind: a.kind, ask: a.ask,
    needs_you: a.needs_you === undefined ? undefined : a.needs_you ? 1 : 0,
    owner_runs: a.owner_runs === undefined ? undefined : a.owner_runs ? 1 : 0,
    machine: machineIn(a.machine),
  };
}

export const COMMANDS: Command[] = [
  {
    name: "focus", tool: "focus", summary: "The ranked board: tables in priority order with their open items and panes.",
    props: {
      fields: P.fields,
      all: bool("include parked tables' items and the whole Inbox (default: Inbox needs-you/pinned only)"),
      ...FILTER_PROPS,
      any: bool("tag filter matches any of the tags instead of all (same as --tag-mode any)"),
      needs: bool("only the needs-you queue: a flat list in board order (ranked tables, then parked, then Inbox)"),
      sort: str("order items inside each table: manual (default), created, updated, title, priority, needs, tokens", ["manual", "created", "updated", "title", "priority", "needs", "tokens"]),
      desc: bool("reverse the sort"),
      owner_state: { type: "array", items: { type: "string" }, description: 'only items whose owner pane is in any of these states (same as --pane-state)' },
      group: str("group each table's items by tag (an item with several tags is listed under each)", ["none", "tag"]),
      limit: int("with needs: how many (default 5)"),
    },
    run: (db, a) => {
      const s = boardState(db);
      const names = tableNames(db);
      if (a.needs) {
        const q = [...s.focus, ...s.parked, s.inbox].flatMap((t) => t.items.filter((i) => i.needs_you).map((i) => ({ i, t })));
        const lim = a.limit ?? 5;
        return { needs: q.slice(0, lim).map(({ i }, n) => ({ n: n + 1, ...pick(itemOut(db, i, names), a.fields) })), total: q.length };
      }
      const st = fromFlags(a);
      const q = serialize(st);
      const sortKey = a.sort ?? (getSetting(db, "board.default_sort") as string);
      const tokens = sortKey === "tokens" ? itemTokens(db) : undefined;
      const order = (items: any[]) => BoardSearch.sortItems(items, sortKey, !!a.desc, tokens);
      const out = (t: (typeof s.focus)[number], items = t.items) => {
        const shown = order(q ? keepRows("board", items, st) : items);
        return {
          id: t.id, name: t.name,
          items: shown.map((i) => pick(itemOut(db, i, names, items.indexOf(i) + 1), a.fields)),
          ...(q ? { matched: shown.length, total: items.length } : {}),
          ...(a.group === "tag" ? { groups: Object.entries(shown.reduce((g: Record<string, number[]>, i: any) => { for (const t of i.tags?.length ? i.tags : [""]) (g[t] ??= []).push(i.id); return g; }, {})).map(([tag, ids]) => ({ tag: tag || null, ids })) } : {}),
          panes: t.panes.map((p) => p.name),
        };
      };
      return {
        ...(q ? { filter: q } : {}),
        ...(sortKey !== "manual" ? { sort: sortKey, desc: !!a.desc } : {}),
        tables: s.focus.map((t, n) => ({ rank: n + 1, ...out(t) })),
        parked: s.parked.map((t) => (a.all ? out(t) : { id: t.id, name: t.name, items: t.items.length })),
        inbox: { ...out(s.inbox, a.all ? s.inbox.items : s.inbox.items.filter((i) => i.needs_you || i.pinned)), total: s.inbox.items.length },
        untagged_panes: s.untagged.map((p) => p.name),
      };
    },
  },
  {
    name: "table.list", tool: "table_list", summary: "Tables with rank, parked flag, open item count and tagged panes.", props: {},
    run: (db) => {
      const s = state(db);
      return {
        tables: [
          ...s.focus.map((t, n) => ({ id: t.id, name: t.name, rank: n + 1, parked: false, items: t.items.length, panes: t.panes.map((p) => p.name) })),
          ...s.parked.map((t) => ({ id: t.id, name: t.name, rank: null, parked: true, items: t.items.length, panes: t.panes.map((p) => p.name) })),
          { id: s.inbox.id, name: INBOX, rank: null, parked: false, items: s.inbox.items.length, panes: [] },
        ],
      };
    },
  },
  {
    name: "search", tool: "search",
    summary: 'Fuzzy search items, tables, panes, review docs, asks-tracker rows and merged PRs. Filters: tag:a tag:b (and) tag:a,b (or) -tag:x ostate:waiting (owner pane state) is:needs is:pinned pane:X table:"Y" state:draft|ready|merged; !123 or #4567 finds that MR/PR.',
    props: { query: str("search text with optional filters"), limit: int("max results (default 10)"), fields: P.fields },
    required: ["query"], positional: ["query"],
    run: (db, a) => {
      const names = tableNames(db);
      const hits = BoardSearch.run(boardState(db), { ...searchIndex(db), secrets: secretsPage.listSecrets(db).secrets }, a.query).slice(0, a.limit ?? 10);
      return {
        results: hits.map((r: any) =>
          r.kind === "item" ? { type: "item", ...pick(itemOut(db, r.i, names), a.fields) } :
          r.kind === "table" ? { type: "table", id: r.t.id, name: r.t.name, items: r.t.items.length } :
          r.kind === "pane" ? { type: "pane", name: r.p.name, state: r.p.state, workspace: r.p.workspace } :
          r.kind === "doc" ? { type: "doc", path: r.d.path, heading: r.d.heading } :
          r.kind === "tracker" ? { type: "tracker", n: r.r.n, section: r.r.section, text: r.r.text } :
          r.kind === "secret" ? { type: "secret", name: r.x.name, kind: r.x.kind, machine: r.x.machine, status: r.x.status } :
          { type: "closed_pr", id: r.c.id, title: r.c.title, link: r.c.link }),
      };
    },
  },
  {
    name: "find", tool: "find",
    summary: "Items whose title holds every word (case ignored): id, kind, table and title, one line each; open items first. find launch gate [--kind goal] [--all].",
    props: { words: str("title words"), kind: str("only this kind: goal, task, needs-you, …"), all: bool("also done and dismissed items"), limit: int("max rows (default 20)") },
    required: ["words"], positional: ["words"],
    run: (db, a) => {
      const words = String(a.words).toLowerCase().split(/\s+/).filter(Boolean);
      const names = tableNames(db);
      const rows = db.query<{ id: number; kind: string; table_id: number; title: string; status: string }, []>("SELECT id, kind, table_id, title, status FROM live_items ORDER BY (status = 'open') DESC, updated_at DESC, id DESC").all()
        .filter((r) => (a.all || r.status === "open") && (!a.kind || r.kind === a.kind) && words.every((w) => r.title.toLowerCase().includes(w)))
        .slice(0, a.limit ?? 20)
        .map((r) => ({ id: r.id, kind: r.kind, table: names.get(r.table_id) ?? "?", title: r.title, status: r.status }));
      return { results: rows, compact: rows.length ? rows.map((r) => `#${r.id} ${r.kind} · ${r.table}${r.status === "open" ? "" : ` · ${r.status}`} · ${r.title}`).join("\n") : `No ${a.all ? "" : "open "}item has "${a.words}" in its title${a.all ? "" : ` (--all includes done ones; ${PRODUCT.cli} search "${a.words}" searches more than titles)`}.` };
    },
  },
  {
    name: "show", tool: "show", summary: "Everything known about one item: fields, MR state, tracker and needs.d rows, owner pane status/context, history.",
    props: { id: P.id }, required: ["id"], positional: ["id"],
    run: (db, a) => itemDetail(db, a.id),
  },
  {
    name: "history", tool: "history", summary: "Who changed what: events for an item or a table (newest last), with actor and reason.",
    props: { id: P.id, table: P.table, limit: int("max events (default 50)") }, positional: ["id"],
    run: (db, a) => {
      const lim = a.limit ?? 50;
      type Ev = { id: number; at: number; what: string; actor: string; reason: string; item_id: number; table_id: number | null };
      let rows: Ev[];
      if (a.id !== undefined) rows = db.query<Ev, [number, number]>("SELECT id, at, what, actor, reason, item_id, table_id FROM events WHERE item_id = ? ORDER BY at DESC, id DESC LIMIT ?").all(a.id, lim);
      else if (a.table) {
        const t = table(db, a.table);
        rows = db.query<Ev, [number, number]>("SELECT id, at, what, actor, reason, item_id, table_id FROM events WHERE table_id = ? ORDER BY at DESC, id DESC LIMIT ?").all(t.id, lim);
      } else rows = db.query<Ev, [number]>("SELECT id, at, what, actor, reason, item_id, table_id FROM events ORDER BY at DESC, id DESC LIMIT ?").all(lim);
      const names = tableNames(db);
      return {
        events: rows.reverse().map((e) => ({ ...e, item_id: e.item_id || null, table: e.table_id ? names.get(e.table_id) ?? null : null, reason: e.reason || null })),
      };
    },
  },
  {
    name: "item.add", tool: "item_add",
    summary: "Add an item to a table. With key, upserts: an existing item with that key gets the given fields updated and is never moved or duplicated.",
    props: { table: P.table, ...ITEM_FIELDS, key: str("stable idempotency key, e.g. pr:repo!123 or pane:<name>:<task>"), pinned: bool("pin to the top"), reason: P.reason },
    required: ["table", "title"], positional: ["table", "title"], write: true,
    run: (db, a, ctx) => {
      if (a.key) {
        const cur = itemByKey(db, a.key);
        if (cur) {
          const changed = ops.itemUpdate(db, ctx, cur.id, fieldsIn(a));
          if (a.pinned !== undefined) ops.itemPin(db, ctx, cur.id, !!a.pinned);
          return { created: false, changed, item: itemOut(db, item(db, cur.id)) };
        }
      }
      const id = ops.itemAdd(db, ctx, a.table, a.title, { ...fieldsIn(a), meta: a.note ?? "", pinned: a.pinned ? 1 : 0, key: a.key ?? null, source: ctx.actor === "ui" ? "manual" : ctx.actor });
      return { created: true, changed: [], item: itemOut(db, item(db, id)) };
    },
  },
  {
    name: "item.report", tool: "item_report",
    summary: "Append a report to an item's log: what you did, or what blocks you (newest first in the drawer and in show). Call it on your own item whenever you finish or get blocked. Append-only.",
    props: { id: P.id, text: str("what you did, or what blocks you (one or two lines; no secrets)"), link: str("a URL or file path with the evidence or the long version"), reason: P.reason },
    required: ["id", "text"], positional: ["id", "text"], write: true,
    run: (db, a, ctx) => {
      const id = ops.itemReport(db, ctx, a.id, redact(String(a.text ?? "")), a.link ? String(a.link) : "");
      // A focus close's notices this pane hasn't read yet ride back on its next report (then they're read).
      const notices = focusClosePage.noticesFor(db, ctx, { unseen: true }).map((x) => x.plain);
      return { report: id, item: a.id, ...(notices.length ? { notices } : {}) };
    },
  },
  {
    name: "item.update", tool: "item_update", summary: "Edit an item's title, note, link, owner pane, kind, machine or needs-you flag (by id or key).",
    props: { id: P.id, key: str("item key instead of id"), ...ITEM_FIELDS, reason: P.reason }, positional: ["id"], write: true,
    run: (db, a, ctx) => {
      const i = resolveId(db, a);
      const changed = ops.itemUpdate(db, ctx, i.id, fieldsIn(a));
      return { changed, item: itemOut(db, item(db, i.id)) };
    },
  },
  {
    name: "item.move", tool: "item_move", summary: "Move an item to another table and/or position (top, bottom, or 1-based N; default bottom).",
    props: { id: P.id, table: str("target table, name or id (default: its current table)"), position: str("top | bottom | N"), before: int("land above this item id (UI drag)"), reason: P.reason },
    required: ["id"], positional: ["id", "table"], write: true, ownerCall: outsideOwnTable,
    run: (db, a, ctx) => {
      if (a.table === undefined && a.position === undefined && a.before === undefined)
        throw new BoardError("nothing to do: give a table and/or a position", "invalid", 'chaos item move 12 --table "Roadmap" --position top');
      const r = ops.itemMove(db, ctx, a.id, a.table, position(a.position), a.before);
      return { item: itemOut(db, item(db, a.id)), ...r };
    },
  },
  {
    name: "item.reorder", tool: "item_reorder", summary: "Change an item's priority inside its table: up, down, top, bottom or a 1-based position.",
    props: { id: P.id, to: str("up | down | top | bottom | N"), reason: P.reason }, required: ["id", "to"], positional: ["id", "to"], write: true, ownerCall: outsideOwnTable,
    run: (db, a, ctx) => {
      const r = ops.itemMove(db, ctx, a.id, undefined, position(a.to));
      return { item: itemOut(db, item(db, a.id)), ...r };
    },
  },
  {
    name: "item.pin", tool: "item_pin", summary: "Pin (on=true) or unpin an item; pinned items sit at the top of their table.",
    props: { id: P.id, on: bool("true to pin (default), false to unpin"), reason: P.reason }, required: ["id"], positional: ["id"], write: true,
    run: (db, a, ctx) => ({ changed: ops.itemPin(db, ctx, a.id, a.on !== false), item: itemOut(db, item(db, a.id)) }),
  },
  {
    name: "item.done", tool: "item_done",
    summary: "Mark an item done (on=false reopens), with evidence (MR merged, run id, file). Needs-you items: only the owner or the master, or the pane an open approval was sent to (with evidence).",
    props: { id: P.id, on: bool("true = done (default), false = reopen"), evidence: str("what proves it is done (stored in history)"), reason: P.reason },
    required: ["id"], positional: ["id", "evidence"], write: true,
    run: (db, a, ctx) => ({ changed: transition(db, ctx, a.id, a.on === false ? "reopen" : "done", a.evidence), item: itemOut(db, item(db, a.id)) }),
  },
  ...LIFECYCLE_VERBS.map(([v, summary]): Command => ({
    name: `item.${v}`, tool: `item_${v}`, summary,
    props: { id: P.id, reason: P.reason }, required: ["id"], positional: ["id"], write: true,
    run: (db, a, ctx) => { transition(db, ctx, a.id, v); return v === "purge" ? { purged: a.id } : { changed: true, item: itemOut(db, item(db, a.id)) }; },
  })),
  {
    name: "trash", tool: "trash", summary: "Trashed and archived items, newest first: what chaos item restore <id> brings back.", props: {},
    run: (db) => hiddenItems(db),
  },
  {
    name: "kinds", tool: "kinds", summary: "The kind registry: every kind of row, whether it is stored as an item yet, and whether it takes a reply (Yes / No and the reply box).", props: {},
    run: () => ({ kinds: KINDS }),
  },
  {
    name: "claim", tool: "claim", summary: "Say your pane is working on an item now (shows it as running while your pane is busy); --release stops.",
    props: { id: P.id, release: bool("stop working on it"), pane: str("pane name (default: yours)"), reason: P.reason }, required: ["id"], positional: ["id"], write: true,
    run: (db, a, ctx) => {
      const pane = a.release ? null : a.pane ?? ctx.actor.replace(/^[a-z]+:/, "");
      if (!a.release && (!pane || pane === ctx.actor)) throw new BoardError("no pane to claim for", "invalid", "run it from your pane (OM_PANE or cmux), or pass --pane <name>");
      return { changed: ops.itemClaim(db, ctx, a.id, pane), item: itemOut(db, item(db, a.id)) };
    },
  },
  {
    name: "item.priority", tool: "item_priority", summary: "Set an item's agent priority P0-P3 (or none): urgency as agents see it, separate from the owner's manual order. Agents: own items only, with --reason.",
    props: { id: P.id, priority: str("P0, P1, P2, P3 or none"), reason: P.reason }, required: ["id", "priority"], positional: ["id", "priority"], write: true,
    run: (db, a, ctx) => {
      const m = /^p?([0-3])$/i.exec(a.priority);
      if (!m && !/^(none|-)$/i.test(a.priority)) throw new BoardError(`priority must be P0-P3 or none, got "${a.priority}"`, "invalid", "e.g. chaos item priority 12 P1 --reason \"…\"");
      const changed = ops.itemPriority(db, ctx, a.id, m ? Number(m[1]) : null);
      return { changed, item: itemOut(db, item(db, a.id)) };
    },
  },
  {
    name: "item.tag", tool: "item_tag", summary: 'Add or remove tags on an item: tags "+a +b -c" (or add/remove lists). Tags are created on first use.',
    props: {
      id: P.id,
      tags: str('changes like "+backend +q3 -old" (a bare name adds)'),
      add: { type: "array", items: { type: "string" }, description: "tags to add" },
      remove: { type: "array", items: { type: "string" }, description: "tags to remove" },
      reason: P.reason,
    },
    required: ["id"], positional: ["id", "tags"], write: true,
    run: (db, a, ctx) => {
      const add = [...(a.add ?? [])], remove = [...(a.remove ?? [])];
      for (const w of String(a.tags ?? "").split(/[\s,]+/).filter(Boolean)) (w.startsWith("-") ? remove : add).push(w.replace(/^[+-]/, ""));
      if (!add.length && !remove.length) throw new BoardError("no tag changes given", "invalid", 'chaos item tag 12 +backend -old');
      const r = ops.itemTag(db, ctx, a.id, add, remove);
      return { id: a.id, ...r };
    },
  },
  {
    name: "tag.list", tool: "tag_list", summary: "All tags with colour and open-item count.", props: {},
    run: (db) => ({ tags: state(db).tags }),
  },
  {
    name: "tag.rename", tool: "tag_rename", summary: "Rename a tag on every item (fails if the new name exists; merge instead).",
    props: { name: str("tag"), to: str("new name"), reason: P.reason }, required: ["name", "to"], positional: ["name", "to"], write: true,
    run: (db, a, ctx) => (ops.tagRename(db, ctx, a.name, a.to), { name: a.to }),
  },
  {
    name: "tag.merge", tool: "tag_merge", summary: "Merge one tag into another: items keep the second, the first is removed.",
    props: { name: str("tag to merge away"), into: str("tag to keep"), reason: P.reason }, required: ["name", "into"], positional: ["name", "into"], write: true,
    run: (db, a, ctx) => ({ into: a.into, items: ops.tagMerge(db, ctx, a.name, a.into) }),
  },
  {
    name: "tag.delete", tool: "tag_delete", summary: "Delete a tag from every item.",
    props: { name: str("tag"), reason: P.reason }, required: ["name"], positional: ["name"], write: true,
    run: (db, a, ctx) => ({ name: a.name, removed_from: ops.tagDelete(db, ctx, a.name) }),
  },
  {
    name: "tag.priority", tool: "tag_priority", summary: "Set a tag's pill priority 0-9 (higher shows first on rows; 0 = order by usage).",
    props: { name: str("tag"), priority: int("0-9"), reason: P.reason }, required: ["name", "priority"], positional: ["name", "priority"], write: true,
    run: (db, a, ctx) => (ops.tagPriority(db, ctx, a.name, a.priority), { name: a.name, priority: a.priority }),
  },
  {
    name: "tag.audit", tool: "tag_audit", summary: "Existing tags that fail the tag-name gate (reported only; rename them with tag.rename).", props: {},
    run: (db) => ({ bad: auditTags(db) }),
  },
  {
    name: "tag.color", tool: "tag_color", summary: "Set a tag's colour (#rgb or #rrggbb; empty clears).",
    props: { name: str("tag"), color: str("#rgb, #rrggbb or empty"), reason: P.reason }, required: ["name"], positional: ["name", "color"], write: true,
    run: (db, a, ctx) => (ops.tagColor(db, ctx, a.name, a.color ?? ""), { name: a.name, color: a.color ?? "" }),
  },
  {
    name: "table.new", tool: "table_create", summary: "Create a table (a group of related items); it is ranked last.",
    props: { name: str("table name"), parked: bool("create it parked"), reason: P.reason }, required: ["name"], positional: ["name"], write: true,
    run: (db, a, ctx) => ({ id: ops.tableNew(db, ctx, a.name, { parked: !!a.parked }), name: a.name }),
  },
  {
    name: "table.rename", tool: "table_rename", summary: "Rename a table.",
    props: { name: P.table, to: str("new name"), reason: P.reason }, required: ["name", "to"], positional: ["name", "to"], write: true,
    run: (db, a, ctx) => { const id = table(db, a.name).id; ops.tableRename(db, ctx, a.name, a.to); return { id, name: a.to }; },
  },
  {
    name: "table.rank", tool: "table_rank", summary: "Set a table's priority: up, down or a 1-based rank. The owner's call: pass reason quoting the owner's or the master's ask.",
    props: { name: P.table, to: str("up | down | N"), reason: P.reason }, required: ["name", "to"], positional: ["name", "to"], write: true, ownerCall: always,
    run: (db, a, ctx) => { const t = table(db, a.name); return { id: t.id, name: t.name, rank: ops.tableRank(db, ctx, a.name, String(a.to)) }; },
  },
  {
    name: "table.park", tool: "table_park", summary: "Park a table (off the ranked list, items kept). The owner's call: pass reason.",
    props: { name: P.table, reason: P.reason }, required: ["name"], positional: ["name"], write: true, ownerCall: always,
    run: (db, a, ctx) => { const t = table(db, a.name); ops.tablePark(db, ctx, a.name); return { id: t.id, name: t.name, parked: true }; },
  },
  {
    name: "table.unpark", tool: "table_unpark", summary: "Unpark a table; it comes back ranked last. The owner's call: pass reason.",
    props: { name: P.table, reason: P.reason }, required: ["name"], positional: ["name"], write: true, ownerCall: always,
    run: (db, a, ctx) => { const t = table(db, a.name); ops.tableUnpark(db, ctx, a.name); return { id: t.id, name: t.name, parked: false }; },
  },
  {
    name: "table.delete", tool: "table_delete", summary: "Delete a table with no open items (its done items go to Inbox, its panes are untagged).",
    props: { name: P.table, reason: P.reason }, required: ["name"], positional: ["name"], write: true,
    run: (db, a, ctx) => {
      const t = table(db, a.name);
      ops.tableDelete(db, ctx, a.name);
      return { id: t.id, name: t.name, deleted: true };
    },
  },
  {
    name: "pane.tag", tool: "pane_tag", summary: 'Tag a pane to the table it works for (table "-" or omitted untags).',
    props: { pane: str("pane title"), table: str("table name or id, or - to untag"), reason: P.reason }, required: ["pane"], positional: ["pane", "table"], write: true,
    run: (db, a, ctx) => {
      const t = !a.table || a.table === "-" ? null : table(db, a.table);
      ops.paneTag(db, ctx, a.pane, t?.name ?? null);
      return { pane: a.pane, table: t?.name ?? null, table_id: t?.id ?? null };
    },
  },
  {
    name: "pane.tags", tool: "pane_tags", summary: 'Tag a pane with topic tags ("+a -b"); its chip then shows on those tag groups.',
    props: { pane: str("pane title"), tags: str('changes like "+backend -old"'), reason: P.reason }, required: ["pane", "tags"], positional: ["pane", "tags"], write: true,
    run: (db, a, ctx) => {
      const add: string[] = [], remove: string[] = [];
      for (const w of String(a.tags).split(/[\s,]+/).filter(Boolean)) (w.startsWith("-") ? remove : add).push(w.replace(/^[+-]/, ""));
      return { pane: a.pane, ...ops.paneTags(db, ctx, a.pane, add, remove) };
    },
  },
  {
    name: "settings.list", tool: "settings_list", summary: "Every setting with its value, default, type and help (display-only ones are the owner's preference).",
    props: { group: str("only this group: data, integrations, board, appearance, agents, server") },
    run: (db, a) => ({ settings: listSettings(db).filter((x) => !a.group || x.group === a.group) }),
  },
  {
    name: "settings.get", tool: "settings_get", summary: "One setting's value.",
    props: { key: str("setting key, e.g. board.poll_ms") }, required: ["key"], positional: ["key"],
    run: (db, a) => ({ key: a.key, value: getSetting(db, a.key) }),
  },
  {
    name: "settings.set", tool: "settings_set", summary: "Set a setting (validated against its schema; JSON for lists and objects).",
    props: { key: str("setting key"), value: str("new value (JSON for lists/objects)"), reason: P.reason }, required: ["key", "value"], positional: ["key", "value"], write: true,
    run: (db, a, ctx) => ({ key: a.key, value: setSetting(db, ctx, a.key, a.value) }),
  },
  {
    name: "settings.reset", tool: "settings_reset", summary: "Reset one setting (or all, with no key) to its default.",
    props: { key: str("setting key (omit for all)"), reason: P.reason }, positional: ["key"], write: true,
    run: (db, a, ctx) => ({ reset: resetSetting(db, ctx, a.key) }),
  },
  {
    name: "view.url", tool: "view_url", summary: "A link to a board view for a person to open: one table, a filter, a sort, grouping, a view (list, columns, split), or one item's page.",
    props: {
      table: str("only this table"), filter: str("filter grammar"), sort: str("sort key"), desc: bool("reverse the sort"),
      group: str("none or tag", ["none", "tag"]), view: str("list, columns or split", ["list", "columns", "split"]), item: int("an item's own page instead"),
    },
    run: (db, a) => {
      const base = `http://${CONFIG.bind}:${CONFIG.port}`;
      if (a.item !== undefined) return { url: `${base}/item/${a.item}` };
      const q = new URLSearchParams();
      if (a.table) q.set("table", findTable(db, a.table)?.name ?? a.table);
      if (a.filter) q.set("f", a.filter);
      if (a.sort) q.set("sort", a.sort);
      if (a.desc) q.set("desc", "1");
      if (a.group === "tag") q.set("group", "tag");
      if (a.view && a.view !== "list") q.set("view", a.view);
      return { url: `${base}/board${q.size ? `?${q}` : ""}` };
    },
  },
  {
    name: "ops.list", tool: "ops_list", summary: "Every operation in the registry with its CLI usage (what the UI and the CLI share).",
    props: {},
    run: () => ({ ops: COMMANDS.map((c) => ({ name: c.name, usage: usage(c), write: !!c.write })) }),
  },
  {
    name: "onboarding.reset", tool: "onboarding_reset", summary: "Show the first-run guide again on the next visit (same as Start guide in ? help).",
    props: { reason: P.reason }, write: true,
    run: (db, _a, ctx) => ({ done: setSetting(db, ctx, "onboarding.done", false) }),
  },
  {
    name: "onboarding.done", tool: "onboarding_done", summary: "Mark the first-run guide finished or skipped.",
    props: { reason: P.reason }, write: true,
    run: (db, _a, ctx) => ({ done: setSetting(db, ctx, "onboarding.done", true) }),
  },
  {
    name: "open", summary: "Where the Open button would jump for an item, a pane or a doc (pane, doc, link, master); --go performs the jump in the owner's cmux.",
    props: { id: P.id, pane: str("a pane by name instead of an item"), doc: str("a doc path (relative to the data dir) instead of an item"), go: bool("perform the jump (default: just say where)") },
    positional: ["id"],
    run: async (db, a) => {
      const j = a.pane ? resolvePane(db, a.pane) : a.doc ? resolveDoc(a.doc) : a.id !== undefined ? resolveItem(db, item(db, a.id)) : null;
      if (a.id === undefined && !a.pane && !a.doc) throw new BoardError("open needs an item id, --pane or --doc", "invalid", "chaos open 12 [--go]");
      if (!j) throw new BoardError("nowhere to jump for this", "not_found", "set an owner: chaos item update <id> --owner <pane>");
      const target = { label: j.label, short: j.short, pane: j.pane?.name ?? null, surface: j.pane?.surface ?? null, doc: j.doc ?? null, link: j.link ?? null, master: !!j.master };
      return a.go ? { ...target, did: await perform(j) } : { ...target, did: [] };
    },
  },
  {
    name: "prompt", summary: "The Copy-prompt text for an item (printed, not copied).",
    props: { id: P.id }, required: ["id"], positional: ["id"],
    run: (db, a) => ({ prompt: itemPrompt(db, item(db, a.id)) }),
  },
  {
    name: "ask-master", summary: "Paste an item's prompt into the master pane's composer (not submitted).",
    props: { id: P.id }, required: ["id"], positional: ["id"],
    run: async (db, a) => {
      if (!masterSurface()) throw new BoardError("no master pane configured", "invalid", "chaos settings set cmux.master_surface surface:<n>");
      const r = await askMaster(itemPrompt(db, item(db, a.id)));
      if (!r.sent) throw new BoardError("master composer busy (a draft or dialog is open)", "conflict", "use chaos prompt <id> and send it another way");
      return { sent: true, focused: r.focused };
    },
  },
];

/** Page modules add their own commands (and HTTP routes, see server.ts). */
export const PAGES = [computePage, procsPage, runsPage, statsPage, secretsPage, panesPage, livePage, adminPage, denialsPage, needsPage, resolvedPage, nextPage, projectsPage, focusGroupsPage, actionsPage, minePage, briefPage, approvalsPage, schedulesPage, viewsPage, centralPage, guardPage, gamePage, focusClosePage, storagePage, storageCleanPage, storageRecoveryPage, storageAutocleanPage, resourceKindsPage, identitiesPage, releasePage, jobsPage, pluginsPage, fleetPage, cleanupPage, decisionsPage, reviewPage, grantsPage, grantLedgerPage, grantCommandsPage, mediaPage, deeplinkPage, ownerApprovalsPage, passkeyPage, trainPage, spawnPage, followPage, movesPage, snapshotsPage, canvasPage, panesAuditPage, moveDetailPage, layoutsPage, moveActionsPage, ownerSessionPage, agentTokensPage, moveBriefPage, paneMovePage, connHealthPage, networkPage];
COMMANDS.push(...PAGES.flatMap((p) => p.COMMANDS));
function commandNamed(name: string): Command { const c = COMMANDS.find((x) => x.name === name); if (!c) throw new Error(`no command ${name}`); return c; }
// Compact reads (brief.ts): --short and --ids on the lists the master reads most.
briefPage.withShort(COMMANDS.find((c) => c.name === "focus")!, async (_db, a, _ctx, run) => {
  const r = await run();
  return r.needs ? r.needs.map((i: any) => i.id) : [...r.tables, ...(a.all ? r.parked : []), r.inbox].flatMap((t: any) => (Array.isArray(t.items) ? t.items.map((i: any) => i.id) : []));
});
briefPage.withShort(COMMANDS.find((c) => c.name === "mine")!, async (_db, _a, _ctx, run) => {
  const es = (await run()).entries as { id: number | null; pane: string | null; ask: string; title: string }[];
  // A pane waiting on the owner has no item: its own line, first, as mine ranks it.
  return { ids: es.flatMap((e) => (e.id != null ? [e.id] : [])), head: es.filter((e) => e.id == null).map((e) => `pane ${e.pane ?? "?"} waiting | ${e.title.slice(0, 60)} | needs: ${e.ask}`) };
});
briefPage.withShort(COMMANDS.find((c) => c.name === "show")!, (db, a) => { item(db, a.id); return [a.id]; });
// --attach <file> (repeatable) on the commands that report (media.ts, docs/media.md). A decision row carries the
// files' hashes in its own chain, so they are stored before the row is written.
mediaPage.withAttach(commandNamed("item.report"), (_a, out) => ({ kind: "report", id: out.report }));
mediaPage.withAttach(commandNamed("item.done"), (a) => ({ kind: "item", id: a.id }));
mediaPage.withAttach(commandNamed("decide"), (_a, out) => ({ kind: "decision", id: out.decision.id }), (a, shas) => { a.media = shas; });
{
  const exp = commandNamed("export"), run = exp.run;
  exp.run = (db, a, ctx) => {
    const out = run(db, a, ctx) as object, n = mediaPage.live(db).length;
    return n ? { ...out, media_note: `${n} attachment${n === 1 ? "" : "s"} stay on this board: the export carries none of them` } : out;
  };
}

/**
 * Published MCP tool name: `<PRODUCT.toolPrefix>_<id>`. Renaming the server renames every tool. Ids written
 * with the old literal "board_" prefix are accepted, so page modules can use either form.
 */
export const toolName = (c: Command) => (c.tool ? `${PRODUCT.toolPrefix}_${c.tool.replace(/^board_/, "")}` : null);

/** A command's input schema: its props, plus `reason` on every write. */
export function propsOf(c: Command): Record<string, Prop> {
  return c.write && !c.props.reason ? { ...c.props, reason: P.reason } : c.props;
}

/** JSON Schema for a command's input (MCP inputSchema, help). */
export function inputSchema(c: Command) {
  return { type: "object" as const, properties: propsOf(c), required: c.required ?? [], additionalProperties: false };
}

export const BY_NAME = new Map(COMMANDS.map((c) => [c.name, c]));
export const BY_TOOL = new Map(COMMANDS.filter((c) => c.tool).map((c) => [toolName(c)!, c]));

/** Coerce and check input against a command's schema (CLI strings → numbers/booleans). */
export function validate(c: Command, input: Record<string, unknown>) {
  const out: Record<string, unknown> = {};
  const props = propsOf(c);
  if (typeof input !== "object" || input === null || Array.isArray(input)) throw new BoardError(`${c.name} input must be a JSON object`, "invalid", usage(c));
  for (const [k, v] of Object.entries(input)) {
    const p = props[k];
    if (!p) throw new BoardError(`unknown field "${k}" for ${c.name}`, "invalid", `fields: ${Object.keys(props).join(", ") || "none"}`);
    if (v === undefined || v === null) continue;
    if (p.type === "integer") {
      const n = typeof v === "number" ? v : Number(String(v).replace(/^#/, ""));
      if (!Number.isInteger(n)) throw new BoardError(`${k} must be an integer, got ${JSON.stringify(v)}`, "invalid", (c.positional ?? [])[0] === k ? `the ${k} is the word after the command: ${PRODUCT.cli} ${c.name.split(".").join(" ")} 12 (--${k} 12 works too)` : `e.g. --${k} 12`);
      out[k] = n;
    } else if (p.type === "boolean") {
      if (typeof v === "boolean") out[k] = v;
      else if (/^(true|on|yes|1)$/i.test(String(v))) out[k] = true;
      else if (/^(false|off|no|0)$/i.test(String(v))) out[k] = false;
      else throw new BoardError(`${k} must be true or false, got ${JSON.stringify(v)}`, "invalid", `e.g. --${k} true`);
    } else if (p.type === "object") {
      // An object, or its text: JSON, or the CLI's "k=v,k=v".
      if (typeof v === "object" && !Array.isArray(v)) out[k] = v;
      else if (typeof v === "string") out[k] = v;
      else throw new BoardError(`${k} must be an object`, "invalid", `e.g. --${k} 12=park,14=keep`);
    } else if (p.type === "array") out[k] = Array.isArray(v) ? v.map(String) : String(v).split(",").map((s) => s.trim()).filter(Boolean);
    else {
      const s = typeof v === "number" ? String(v) : v;
      if (typeof s !== "string") throw new BoardError(`${k} must be a string`, "invalid", `e.g. --${k} "text"`);
      if (p.enum && !p.enum.includes(s)) throw new BoardError(`${k} must be one of ${p.enum.join(", ")}; got "${s}"`, "invalid", `e.g. --${k} ${p.enum[0]}`);
      out[k] = s;
    }
  }
  const missing = (c.required ?? []).filter((k) => out[k] === undefined || out[k] === "");
  if (missing.length) throw new BoardError(`${c.name} needs ${missing.join(", ")}`, "invalid", usage(c));
  return out;
}

export function usage(c: Command) {
  const words = c.name.split(".").join(" ");
  const pos = (c.positional ?? []).map((p) => ((c.required ?? []).includes(p) ? `<${p}>` : `[${p}]`)).join(" ");
  const flags = Object.keys(propsOf(c)).filter((k) => !(c.positional ?? []).includes(k)).map((k) => `--${k.replace(/_/g, "-")}`).join(" ");
  return `${PRODUCT.cli} ${words}${pos ? " " + pos : ""}${flags ? " [" + flags + "]" : ""}`;
}

/** Run one command. Writes run in a transaction. */
export async function call(db: Database, name: string, input: Record<string, unknown>, ctx: Ctx) {
  const c = BY_NAME.get(name);
  if (!c) throw new BoardError(`unknown command "${name}"`, "invalid", "chaos help");
  const a = validate(c, input);
  const g = admit(db, ctx, canonical(name, a), name.startsWith("secrets.") && typeof a.name === "string" ? [a.name] : []);
  ctx = agentTokensPage.TOKEN_OPS.has(name) ? agentTokensPage.verified(db, g.ctx) : g.ctx; // after the rules: they match the pane as today
  try {
    const reason = typeof a.reason === "string" && a.reason.trim() ? a.reason : undefined;
    if (c.write && ctx.role === "agent" && !reason && c.ownerCall?.(db, a, ctx))
      throw new BoardError(
        `${c.name} here is the owner's call: an agent pane needs a reason quoting the owner's or the master's ask`,
        "invalid",
        `only do this when asked, and pass --reason 'owner: "…"' (MCP: reason)`,
      );
    const cx: Ctx = reason ? { ...ctx, reason } : ctx;
    let out: unknown;
    useProjects(() => projectsPage.projectIndex(db)); // read only if a project filter is set
    if (c.write) snapshotsPage.beforeAction(db, name, a); // a destructive action snapshots the maps first (canvas-snapshots.ts)
    if (c.write && !c.noTx) db.transaction(() => { out = c.run(db, a, cx); })();
    else out = await c.run(db, a, cx);
    g.done(0);
    return out;
  } catch (e) { g.done(exitOf(e)); throw e; }
}

/** Error → the JSON every surface prints: {ok:false, error:{code, message, fix}}. */
export function errorOut(e: unknown) {
  if (e instanceof BoardError) return { ok: false as const, error: { code: e.code, message: e.message, fix: e.fix, ...(e.data === undefined ? {} : { data: e.data }) } };
  const msg = String((e as Error)?.message ?? e);
  if (msg.includes("UNIQUE")) return { ok: false as const, error: { code: "conflict", message: "that name or key is already taken", fix: "pick another name, or use --key to update the existing item" } };
  return { ok: false as const, error: { code: "internal", message: msg, fix: "report this to the board owner" } };
}

// ---- who is calling ----

async function cmuxSurface(): Promise<string | null> {
  try {
    const p = Bun.spawn(["cmux", "identify", "--json", "--id-format", "both"], { stdout: "pipe", stderr: "ignore", env: { ...process.env, CMUX_QUIET: "1" } });
    const t = setTimeout(() => p.kill(), 3000);
    const j = JSON.parse(await new Response(p.stdout).text());
    clearTimeout(t);
    return j.caller?.surface_id ?? j.caller?.surface_ref ?? null; // the UUID when cmux gives it
  } catch {
    return null;
  }
}

/**
 * The calling pane: OM_PANE, else the cmux surface (CMUX_SURFACE_ID → surface ref → pane name).
 * A terminal (tty) is the person, the owner, even inside a pane: agents' shells have none. No pane: a
 * plain shell (scripts) counts as the owner too; an MCP client without a pane is "mcp:unknown", an agent.
 * The master pane (config masterSurface) has role "master". Agents get more only from the owner's rules
 * (perms.ts); there is no flag that makes a caller the owner.
 * A carried agent token (agent-tokens.ts) names the caller instead: its pane and role. A token that isn't live
 * makes the caller an unknown agent, never the owner. With no token in the env, the pane's own token file counts.
 */
export async function actorFor(db: Database, via: "cli" | "mcp", opts: { env?: Record<string, string | undefined>; tty?: boolean } = {}): Promise<Ctx> {
  if (via === "cli" && opts.tty) return { actor: "cli:owner", role: "owner" };
  return agentTokensPage.withPaneFile(db, await callerOf(db, via, opts.env ?? process.env));
}

async function callerOf(db: Database, via: "cli" | "mcp", env: Record<string, string | undefined>): Promise<Ctx> {
  const carried = agentTokensPage.carried(env);
  if (carried) {
    const t = agentTokensPage.resolve(db, carried);
    if (!t) return { actor: `${via}:unknown`, role: "agent", session: null };
    const session = db.query<{ session_id: string | null }, [string]>("SELECT session_id FROM panes WHERE name = ?").get(t.pane)?.session_id ?? null;
    return { actor: `${via}:${t.pane}`, role: t.role, session, token: t.id };
  }
  const MASTER_SURFACE = masterSurface();
  const masterName = MASTER_SURFACE ? db.query<{ name: string }, [string]>("SELECT name FROM panes WHERE surface = ?").get(MASTER_SURFACE)?.name : undefined;
  let pane = env.OM_PANE || "";
  let surface: string | null = null;
  let known = false; // the pane came from a surface the board knows, and OM_PANE (if set) names the same pane
  const byId = env.CMUX_SURFACE_ID ? db.query<{ name: string; surface: string }, [string]>("SELECT name, surface FROM panes WHERE surface = ? ORDER BY (state = 'gone')").get(env.CMUX_SURFACE_ID) : null;
  if (byId && (!pane || pane === byId.name)) known = true;
  if (!pane && env.CMUX_SURFACE_ID) {
    // CMUX_SURFACE_ID is the surface UUID, which is what panes store; older cmux gave a ref to look up.
    if (byId) { surface = byId.surface; pane = byId.name; }
    else {
      surface = await cmuxSurface();
      if (surface) pane = db.query<{ name: string }, [string]>("SELECT name FROM panes WHERE surface = ?").get(surface)?.name ?? surface;
    }
  }
  // A plain shell is the human owner; an MCP client is always an agent session, named or not.
  if (!pane) return via === "mcp" ? { actor: "mcp:unknown", role: "agent", guessed: true } : { actor: via, role: "owner" };
  // The master: the pane on the master's surface, or the pane running the master's session.
  const masterSession = CONFIG.masterSession;
  const session = db.query<{ session_id: string | null }, [string]>("SELECT session_id FROM panes WHERE name = ?").get(pane)?.session_id ?? null;
  const master = (!!MASTER_SURFACE && surface === MASTER_SURFACE) || (!!masterName && pane === masterName) || (!!masterSession && session === masterSession);
  return { actor: `${via}:${pane}`, role: master ? "master" : "agent", session, guessed: true, ...(known ? { surface: byId!.surface } : {}) };
}

/** The ops list for AGENTS.md and `chaos help agents`, generated from the registry so it can't drift. */
export function opsMarkdown(): string {
  const rows = COMMANDS.map((c) => `| \`${usage(c).replace(/\|/g, "\\|")}\` | ${c.write ? "write" : "read"} | ${c.summary.replace(/\|/g, "\\|")} |`);
  return [`${COMMANDS.length} ops. Every one takes \`--json\` and \`--help\`; writes also take \`--reason\`.`, "", "| Command | | What it does |", "| --- | --- | --- |", ...rows].join("\n");
}
