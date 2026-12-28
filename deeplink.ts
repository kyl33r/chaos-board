// Views from the CLI (docs/views.md): one description of what a board tab shows, two ways to use it.
//   chaos link <page> [--project P] [--filter "…"] [--item N] [--lane L] [--d N] [--media SHA] [--target "Page > Label"]
//     prints the exact deep link. No side effects.
//   chaos view <same args> [--tab newest|all]   |   chaos view --clear
//     pushes that view to the owner's open board tabs over the live stream. A tab moves only when the owner has
//     switched on "Follow agent views" in it; every other tab shows a banner with Go. Each push is a row in
//     view_pushes (who, what, when, which tabs): the journal `chaos view log` reads. Nothing else is written.
// The link and the push carry the same URL, and the page applies it with one function (public/view.js), so a
// pasted link and a pushed view land in the same place. --target names anything the jump palette lists
// (public/jump.js): the page part picks the page, the rest is resolved by the palette in the tab.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { BoardError, item, type Ctx } from "./store";
import { nowS } from "./clock";
import { boardUrl } from "./media";

/** Every page a view can name: the sidebar's pages (public/nav.js PAGE_META; test/views.test.ts keeps them equal). */
export const PAGES = {
  approvals: { path: "/approvals", label: "Approvals" },
  goals: { path: "/work/goals", label: "Goals" },
  board: { path: "/work/board", label: "Board" },
  schedules: { path: "/work/schedules", label: "Schedules" },
  fleet: { path: "/fleet", label: "Fleet" },
  compute: { path: "/fleet/resources", label: "Resources" },
  jobs: { path: "/fleet/jobs", label: "Jobs" },
  stats: { path: "/fleet/spend", label: "Spend" },
  secrets: { path: "/system/secrets", label: "Secrets" },
  settings: { path: "/system/settings", label: "Settings" },
  map: { path: "/game/map", label: "Map" },
} as const;
export type Page = keyof typeof PAGES;
export const LANES = ["decide", "review", "ledger", "grants"] as const;
export type Lane = (typeof LANES)[number];
export const TABS = ["newest", "all"] as const;

/** A view: the page and what to put in front of the owner on it. */
export interface View {
  page: Page;
  project: string[];
  filter: string | null;
  item: number | null;
  lane: Lane | null;
  decision: number | null;
  media: string | null;
  jump: string | null;
}

const pageNamed = (s: string): Page | null => {
  const k = s.trim().toLowerCase().replace(/^\//, "");
  return (Object.keys(PAGES) as Page[]).find((p) => p === k || PAGES[p].label.toLowerCase() === k || PAGES[p].path.slice(1) === k) ?? null;
};
const PAGE_LIST = (Object.keys(PAGES) as Page[]).map((p) => PAGES[p].label.toLowerCase()).join(", ");

export interface ViewArgs { page?: string; project?: string; filter?: string; item?: number; lane?: string; d?: number; media?: string; target?: string }

/** The flags → a checked view. Throws with the fix when a flag names nothing, or two flags disagree on the page. */
export function viewOf(db: Database, a: ViewArgs): View {
  let jump: string | null = null, fromTarget: Page | null = null;
  if (a.target) {
    const [head, ...rest] = a.target.split(/\s*[>›]\s*/);
    fromTarget = pageNamed(head);
    jump = (fromTarget ? rest.join(" › ") : a.target).trim() || null;
  }
  const implied: [string, Page][] = [];
  if (a.page) {
    const p = pageNamed(a.page);
    if (!p) throw new BoardError(`no page "${a.page}"`, "invalid", `one of: ${PAGE_LIST}`);
    implied.push([a.page, p]);
  }
  if (fromTarget) implied.push([`--target ${a.target}`, fromTarget]);
  if (a.lane || a.d != null) implied.push([a.lane ? `--lane ${a.lane}` : `--d ${a.d}`, "approvals"]);
  if (a.media) implied.push([`--media ${a.media}`, implied[0]?.[1] ?? "approvals"]);
  const page = implied[0]?.[1] ?? "board";
  const clash = implied.find(([, p]) => p !== page);
  if (clash) throw new BoardError(`${clash[0]} is on ${PAGES[clash[1]].label}, not ${PAGES[page].label}`, "invalid", "name one page");
  const lane = a.lane ? (LANES as readonly string[]).includes(a.lane) ? (a.lane as Lane) : null : a.d != null ? "ledger" : null;
  if (a.lane && !lane) throw new BoardError(`no lane "${a.lane}"`, "invalid", `--lane ${LANES.join("|")}`);
  if (a.item != null) item(db, a.item);
  if (a.d != null && !(db.query("SELECT 1 FROM sqlite_master WHERE name = 'decisions'").get() && db.query("SELECT 1 FROM decisions WHERE id = ?").get(a.d)))
    throw new BoardError(`no decision D${a.d}`, "not_found", "chaos decisions");
  let media: string | null = null;
  if (a.media) {
    const pre = a.media.trim().toLowerCase();
    if (!/^[0-9a-f]{6,64}$/.test(pre)) throw new BoardError(`--media is an attachment's sha256 (or its first 6+ characters); got "${a.media}"`, "invalid", "chaos media list");
    const hits = db.query("SELECT name FROM sqlite_master WHERE name = 'media_ledger'").get()
      ? db.query<{ sha256: string }, [string]>("SELECT DISTINCT sha256 FROM media_ledger WHERE sha256 LIKE ? || '%' LIMIT 2").all(pre) : [];
    if (hits.length !== 1) throw new BoardError(hits.length ? `--media ${pre} matches more than one attachment` : `no attachment ${pre}`, hits.length ? "invalid" : "not_found", "chaos media list");
    media = hits[0].sha256;
  }
  const project = (a.project ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return { page, project, filter: a.filter?.trim() || null, item: a.item ?? null, lane, decision: a.d ?? null, media, jump };
}

/** The path, query and anchor of a view: what both the link and the push carry. */
export function pathOf(v: View): string {
  const q = new URLSearchParams();
  if (v.project.length) q.set("p", v.project.join(","));
  if (v.filter) q.set("f", v.filter);
  if (v.item != null) q.set("item", String(v.item));
  if (v.decision != null) q.set("d", String(v.decision));
  if (v.media) q.set("media", v.media.slice(0, 16));
  if (v.jump) q.set("jump", v.jump);
  return `${PAGES[v.page].path}${q.size ? `?${q}` : ""}${v.lane ? `#${v.lane}` : ""}`;
}

/** One line a person reads: "Approvals › Review · item #12 · project alpha". */
export function describe(v: View): string {
  return [
    `${PAGES[v.page].label}${v.lane ? ` › ${v.lane[0].toUpperCase()}${v.lane.slice(1)}` : ""}${v.jump ? ` › ${v.jump}` : ""}`,
    v.item != null ? `item #${v.item}` : "", v.decision != null ? `D${v.decision}` : "", v.media ? `media ${v.media.slice(0, 12)}` : "",
    v.project.length ? `project ${v.project.join(", ")}` : "", v.filter ? `filter "${v.filter}"` : "",
  ].filter(Boolean).join(" · ");
}

// ---- the push journal ----

export function ensurePushes(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS view_pushes (id INTEGER PRIMARY KEY, at INTEGER NOT NULL, by TEXT NOT NULL, tab TEXT NOT NULL,
    clear INTEGER NOT NULL DEFAULT 0, label TEXT NOT NULL, path TEXT NOT NULL, view TEXT NOT NULL)`);
}

/** Who a push names in the banner: the pane, or "owner". */
const whoOf = (actor: string) => (actor === "cli:owner" ? "owner" : actor.replace(/^(?:cli|mcp):/, "")) || "someone";

export interface Push { id: number; at: number; by: string; tab: (typeof TABS)[number]; clear: boolean; label: string; path: string; view: View | null }
const pushOf = (r: any): Push => ({ id: r.id, at: r.at, by: r.by, tab: r.tab, clear: !!r.clear, label: r.label, path: r.path, view: r.clear ? null : JSON.parse(r.view) });

export function push(db: Database, ctx: Ctx, v: View | null, tab: string, now = nowS()): Push {
  ensurePushes(db);
  if (!(TABS as readonly string[]).includes(tab)) throw new BoardError(`--tab is newest or all; got "${tab}"`, "invalid", "--tab newest");
  const label = v ? describe(v) : "clear", path = v ? pathOf(v) : "";
  const id = Number(db.run("INSERT INTO view_pushes (at, by, tab, clear, label, path, view) VALUES (?, ?, ?, ?, ?, ?, ?)",
    [now, whoOf(ctx.actor), tab, v ? 0 : 1, label, path, JSON.stringify(v ?? {})]).lastInsertRowid);
  return pushOf(db.query("SELECT * FROM view_pushes WHERE id = ?").get(id));
}

/** Pushes after id `since` and no older than maxAgeS (the live stream skips ones it missed while down). */
export function pushesSince(db: Database, since: number, maxAgeS = 30, now = nowS()): Push[] {
  ensurePushes(db);
  return db.query<any, [number, number]>("SELECT * FROM view_pushes WHERE id > ? AND at >= ? ORDER BY id").all(since, now - maxAgeS).map(pushOf);
}
export const lastPushId = (db: Database) => { ensurePushes(db); return db.query<{ s: number | null }, []>("SELECT MAX(id) AS s FROM view_pushes").get()!.s ?? 0; };

/** No HTTP routes of its own: pushes reach tabs over /api/events (live.ts). */
export async function handle(): Promise<Response | null> { return null; }

// ---- commands ----

const VIEW_PROPS: Command["props"] = {
  page: { type: "string", description: `the page: ${PAGE_LIST} (default board)` },
  project: { type: "string", description: "project scope, one or several (comma-separated)" },
  filter: { type: "string", description: "the filter, in the filter bar's grammar" },
  item: { type: "integer", description: "scroll to and highlight this item" },
  lane: { type: "string", description: `an Approvals lane: ${LANES.join(", ")}`, enum: [...LANES] },
  d: { type: "integer", description: "open this ledger row (D<n>) in the Approvals Ledger lane" },
  media: { type: "string", description: "open this attachment in the lightbox (its sha256, or the first 6+ characters: chaos media list)" },
  target: { type: "string", description: "anything the jump palette (Ctrl+J) lists, as \"Page > Label\", e.g. \"Approvals > Review\"" },
};

export const COMMANDS: Command[] = [
  {
    name: "link", tool: "view_link",
    summary: "The deep link to a board view: page, project scope, filter, an item, an Approvals lane, a ledger row, an attachment, or any jump-palette target. Prints the URL; changes nothing.",
    props: VIEW_PROPS, positional: ["page"],
    run: (db, a) => {
      const v = viewOf(db, a as ViewArgs);
      const url = `${boardUrl()}${pathOf(v)}`;
      return { url, view: v, label: describe(v), compact: url };
    },
  },
  {
    name: "view", tool: "view_push",
    summary: "Show a view in the owner's open board tabs (the same flags as link). A tab with Follow agent views on switches to it; every other tab shows a banner with Go. Journaled (chaos view log); changes no board data. --clear drops a pushed highlight.",
    props: {
      ...VIEW_PROPS,
      tab: { type: "string", description: "which open tabs: newest (the one used last, default) or all", enum: [...TABS] },
      clear: { type: "boolean", description: "drop the highlight and banner a push left" },
    },
    positional: ["page"],
    run: (db, a, ctx) => {
      const v = a.clear ? null : viewOf(db, a as ViewArgs);
      const p = push(db, ctx, v, a.tab ?? "newest");
      const where = p.tab === "all" ? "every open tab" : "the newest open tab";
      return {
        push: p, ...(v ? { url: `${boardUrl()}${p.path}` } : {}),
        compact: v
          ? `view ${p.id} sent to ${where}: ${p.label}. A tab with Follow agent views on switches; others show a banner with Go. Undo: chaos view --clear`
          : `view ${p.id}: clear sent to ${where}`,
      };
    },
  },
  {
    name: "view.log", tool: "view_log", summary: "Views pushed to the owner's tabs, newest first: who, what, when, which tabs.",
    props: { limit: { type: "integer", description: "how many (default 20)" } },
    run: (db, a) => {
      ensurePushes(db);
      const rows = db.query<any, [number]>("SELECT * FROM view_pushes ORDER BY id DESC LIMIT ?").all(Math.min(200, Math.max(1, a.limit ?? 20))).map(pushOf);
      return { pushes: rows, compact: rows.length ? rows.map((p) => `${p.id}  ${new Date(p.at * 1000).toISOString().slice(0, 16).replace("T", " ")}  ${p.by} → ${p.tab}: ${p.label}`).join("\n") : "no views pushed yet" };
    },
  },
];
