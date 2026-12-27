// Item detail drawer and search index. Local reads only: board.db, the data dir's caches, the asks
// tracker, ~/.claude/sessions (via the importer's pane map), transcript usage lines, autocompact.log.
// From transcripts it takes token counts and timestamps only, never message text.
import { goalLinksOf } from "./views";
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { CONFIG } from "./config";
import { item, state, type Item, type Pane } from "./store";
import { sessionFor, type PaneSession } from "./importer";
import { resolveItem, masterSurface, handoffFor } from "./jump";
import { getSetting } from "./settings";
import { needsLine, redact, trackerMatch, trackerRows } from "./prompt";

const dataDir = () => CONFIG.dataDir;
const projectsDir = () => `${CONFIG.claudeDir}/projects`;

function prCacheRow(url: string) {
  const dir = `${dataDir()}/.prs-cache`;
  if (!existsSync(dir)) return null;
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".tsv"))) {
    const line = readFileSync(`${dir}/${f}`, "utf8").split("\n").find((l) => l.split("\t")[1] === url);
    if (line) {
      const [ref, , repo, title, draft, pipeline] = line.split("\t");
      return { ref, repo, title, state: draft, pipeline, cachedAt: Math.floor(statSync(`${dir}/${f}`).mtimeMs / 1000), cache: `.prs-cache/${f}` };
    }
  }
  return null;
}

const transcriptPath = new Map<string, string>();
function transcriptOf(sid: string): string | null {
  const hit = transcriptPath.get(sid);
  if (hit && existsSync(hit)) return hit;
  for (const d of existsSync(projectsDir()) ? readdirSync(projectsDir()) : []) {
    const f = `${projectsDir()}/${d}/${sid}.jsonl`;
    if (existsSync(f)) return transcriptPath.set(sid, f), f;
  }
  return null;
}

const toEpoch = (ts?: string) => (ts ? Math.floor(Date.parse(ts) / 1000) : null);

/**
 * Same rule as pane-autocompact's ctx_of: context = input + cache-read + cache-creation tokens of the
 * newest main-chain assistant usage, or the post-compact size when a compact boundary is newer.
 * Also the newest compact boundary and the newest message to the master (SendMessage to its session,
 * or a cmux send/send-key to its surface): timestamps only.
 */
function transcriptFacts(f: string, master: PaneSession | undefined) {
  const size = statSync(f).size;
  const fd = Bun.file(f);
  const out: { context?: { tokens: number; at: number | null; kind: string }; compact?: number | null; toMaster?: number | null } = {};
  return fd.slice(Math.max(0, size - 4_000_000)).text().then((txt) => {
    const lines = txt.split("\n");
    for (let n = lines.length - 1; n >= 0 && (!out.context || out.compact === undefined || out.toMaster === undefined); n--) {
      const l = lines[n];
      const usage = !out.context && l.includes('"usage"') && l.includes('"assistant"');
      const comp = (out.compact === undefined || !out.context) && l.includes("compact_boundary");
      const msg = out.toMaster === undefined && ((!!masterSurface() && l.includes(masterSurface()!)) || (master && l.includes('"SendMessage"')));
      if (!usage && !comp && !msg) continue;
      let e: any;
      try { e = JSON.parse(l); } catch { continue; }
      if (e.isSidechain) continue;
      if (comp && e.type === "system" && e.subtype === "compact_boundary") {
        if (out.compact === undefined) out.compact = toEpoch(e.timestamp);
        if (!out.context) out.context = { tokens: e.compactMetadata?.postTokens ?? 0, at: toEpoch(e.timestamp), kind: "after compact" };
      }
      if (usage && e.type === "assistant" && e.message?.model !== "<synthetic>") {
        const u = e.message?.usage ?? {};
        const t = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
        if (t > 0) out.context = { tokens: t, at: toEpoch(e.timestamp), kind: "last turn" };
      }
      if (msg && e.type === "assistant") {
        for (const c of e.message?.content ?? []) {
          if (c.type !== "tool_use") continue;
          const toM = c.name === "SendMessage" && master && [master.name, master.socket, `uds:${master.socket}`].includes(c.input?.to);
          const viaCmux = c.name === "Bash" && typeof c.input?.command === "string" && /cmux (send|send-key)\b/.test(c.input.command) && !!masterSurface() && c.input.command.includes(masterSurface()!);
          if (toM || viaCmux) { out.toMaster = toEpoch(e.timestamp); break; }
        }
      }
    }
    return { context: out.context ?? null, compact: out.compact ?? null, toMaster: out.toMaster ?? null, scanned: "last 4 MB of transcript" };
  });
}

function autocompactLog(surface: string): { at: string; line: string } | null {
  const f = CONFIG.autocompactLog && `${dataDir()}/${CONFIG.autocompactLog}`;
  if (!f || !existsSync(f)) return null;
  const hit = readFileSync(f, "utf8").split("\n").filter((l) => l.includes(` ${surface} `) && / (done|compact) /.test(l)).pop();
  return hit ? { at: hit.slice(0, 19), line: hit.slice(20) } : null;
}

export async function paneDetail(db: Database, name: string) {
  const p = db.query<Pane, [string]>("SELECT * FROM panes WHERE name = ?").get(name);
  if (!p) return { name, found: false };
  const s = sessionFor(db, p.surface);
  const MASTER_SURFACE = masterSurface();
  const master = MASTER_SURFACE ? sessionFor(db, MASTER_SURFACE) : undefined;
  const t = s ? transcriptOf(s.sessionId) : null;
  return {
    name, found: true, surface: p.surface, workspace: p.workspace, state: p.state, seenAt: p.seen_at,
    session: s ? { pid: s.pid, status: s.status, statusAt: Math.floor(s.statusAt / 1000), name: s.name } : null,
    transcript: t ? await transcriptFacts(t, p.surface === MASTER_SURFACE ? undefined : master) : null,
    autocompact: autocompactLog(p.surface),
  };
}

/** A PR / MR link: GitHub pull or GitLab merge request. */
const PR_LINK = /^https:\/\/[^\s]+\/(pull|merge_requests)\/\d+/;

/**
 * The docs an item points at, read for inline display: its brief (a doc named in its note, e.g.
 * review/x.md), a local .md link, and the handoff note of its pane. Only files inside the data folder or
 * the handoff folder are read; each is redacted and capped at 200 KB.
 */
function docsOf(db: Database, i: Item, where: string): { kind: string; path: string; text: string; truncated: boolean }[] {
  const home = homedir();
  const handoffDir = String(getSetting(db, "panes.handoff_dir") ?? "").replace(/^~(?=\/|$)/, home);
  const allowed = [dataDir(), handoffDir].filter(Boolean).map((d) => d.replace(/\/+$/, "") + "/");
  const out: { kind: string; path: string; text: string; truncated: boolean }[] = [];
  const add = (kind: string, p: string | null | undefined) => {
    if (!p) return;
    const full = p.replace(/^~(?=\/)/, home);
    if (!full.endsWith(".md") || full.includes("..") || !allowed.some((d) => full.startsWith(d)) || !existsSync(full) || out.some((d) => d.path === full)) return;
    const raw = readFileSync(full, "utf8");
    out.push({ kind, path: full, text: redact(raw.slice(0, 200_000)), truncated: raw.length > 200_000 });
  };
  const rel = /\b((?:[\w-]+\/)+[\w.-]+\.md)\b/.exec(`${where} ${i.meta ?? ""}`)?.[1];
  if (rel) add("brief", rel.startsWith("/") || rel.startsWith("~") ? rel : `${dataDir()}/${rel}`);
  if (i.link && !/^https?:/.test(i.link)) add("link", i.link);
  const pane = i.closed_owner || i.owner_pane;
  if (pane) add("handoff", handoffFor(db, pane));
  return out;
}

export async function itemDetail(db: Database, id: number) {
  const i = item(db, id);
  const s = state(db);
  const rank = s.focus.findIndex((t) => t.id === i.table_id);
  const table = db.query<{ name: string; parked: number }, [number]>("SELECT name, parked FROM tables WHERE id = ?").get(i.table_id)!;
  const place = rank >= 0 ? `ranked ${rank + 1} of ${s.focus.length}` : table.parked ? "parked" : "unsorted";
  const [where = "", ...note] = (i.meta ?? "").split(" · ");
  const jump = resolveItem(db, i);
  const paneName = i.owner_pane || jump?.pane?.name || "";
  const tr = trackerMatch(i, where);
  const nl = needsLine(i);
  return {
    item: { ...i, needs_you: i.status === "open" ? i.needs_you : 0, where, note: note.join(" · "), goals: goalLinksOf(db, i.id) },
    table: table.name, place,
    jump: jump ? { label: jump.label, short: jump.short } : null,
    history: db.query<{ at: number; what: string }, [number]>("SELECT at, what FROM events WHERE item_id = ? ORDER BY at, id").all(id),
    // What the item's agents reported (chaos item report), newest first.
    reports: db.query<{ id: number; at: number; actor: string; pane: string; text: string; link: string }, [number]>("SELECT id, at, actor, pane, text, link FROM item_reports WHERE item_id = ? ORDER BY at DESC, id DESC").all(id),
    docs: docsOf(db, i, where),
    // PR / MR state from the board-gen cache: state and pipeline (mergeable isn't cached).
    pr: i.link && (i.kind === "pr" || PR_LINK.test(i.link)) ? prCacheRow(i.link) : null,
    tracker: tr ? { section: tr.section, raw: redact(tr.raw) } : null,
    needs: nl ? { file: nl.file, raw: redact(nl.line) } : null,
    pane: paneName ? await paneDetail(db, paneName) : null,
    paneFromOwner: !!i.owner_pane,
  };
}

// ---- search index: what /api/state doesn't carry ----

function docs(): { path: string; heading: string; mtime: number }[] {
  const out: { path: string; heading: string; mtime: number }[] = [];
  for (const sub of CONFIG.docDirs) {
    const d = `${dataDir()}/${sub}`;
    if (!existsSync(d)) continue;
    for (const f of readdirSync(d).filter((f) => f.endsWith(".md"))) {
      const full = `${d}/${f}`;
      const head = readFileSync(full, "utf8").slice(0, 4000).split("\n").find((l) => /^#\s/.test(l));
      out.push({ path: `${sub}/${f}`, heading: head?.replace(/^#+\s*/, "") ?? "", mtime: Math.floor(statSync(full).mtimeMs / 1000) });
    }
  }
  return out;
}

export function searchIndex(db: Database) {
  return {
    trackerFile: CONFIG.trackerFile,
    docs: docs(),
    tracker: trackerRows().map((r) => ({ section: r.section, n: r.cells[0], text: redact(r.cells.slice(1).join(" · ")) })),
    // PRs that left the open list: merged or closed (the cache doesn't say which).
    closedPrs: db
      .query<Item, []>("SELECT * FROM items WHERE kind = 'pr' AND status IN ('dismissed', 'done') ORDER BY updated_at DESC LIMIT 100")
      .all()
      .map((i) => ({ id: i.id, title: i.title, link: i.link, at: i.updated_at })),
  };
}

/** A denied call's details for the drawer: its redacted call, reason, retries, session and pane, history. */
export function denialDetail(db: Database, id: number) {
  const { showDenial } = require("./denials") as typeof import("./denials");
  const d = showDenial(db, id);
  const history = db.query<{ at: number; what: string; actor: string }, [string, string]>(
    "SELECT at, what, actor FROM events WHERE what LIKE ? OR (what LIKE 'denials %' AND (' ' || what || ' ') LIKE ?) ORDER BY at, id",
  ).all(`denial #${id} %`, `% #${id} %`);
  return { denial: d, history };
}
