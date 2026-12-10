// "Needs You": everything waiting on the owner's choice, in one list: board items flagged needs-you
// (including prompts imported from the data folder) and panes whose session waits on input.
// Read-only for agents (chaos needs); clearing an item stays the owner's (the board's done button).
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { derivePaneStates, paneTagMap, releaseGoneOwners, tagsMatch, tagsOf, tagWant, type TagWant } from "./store";
import { handoffFor } from "./jump";

export interface NeedRow {
  source: "item" | "prompt" | "pane";
  id: number | null; // item id (items and prompts)
  title: string;
  brief: string;
  pane: string | null;
  closed_owner: string | null; // the owner pane closed (the item is unowned now)
  handoff: string | null; // that pane's handoff note, when one exists
  table: string | null;
  tags: string[];
  link: string;
  created_at: number;
  updated_at: number;
}

export function needsList(db: Database, o: { sort?: string; desc?: boolean; pane?: string; tags?: TagWant; text?: string; since?: number } = {}): NeedRow[] {
  releaseGoneOwners(db);
  derivePaneStates(db);
  const items = db.query<{ id: number; title: string; meta: string; owner_pane: string; closed_owner: string; source: string; link: string; created_at: number; updated_at: number; tname: string }, []>(
    "SELECT i.id, i.title, i.meta, i.owner_pane, i.closed_owner, i.source, i.link, i.created_at, i.updated_at, t.name AS tname FROM items i JOIN tables t ON t.id = i.table_id WHERE i.status = 'open' AND i.needs_you = 1",
  ).all();
  const rows: NeedRow[] = items.map((i) => ({
    source: i.source.startsWith("auto:needs:") ? "prompt" : "item", id: i.id, title: i.title, brief: i.meta, pane: i.owner_pane || null,
    closed_owner: i.closed_owner || null, handoff: i.closed_owner ? handoffFor(db, i.closed_owner) : null,
    table: i.tname, tags: tagsOf(db, i.id), link: i.link, created_at: i.created_at, updated_at: i.updated_at,
  }));
  const owning = new Set(rows.map((r) => r.pane).filter(Boolean));
  // A pane waiting on input with no needs-you item of its own is a choice too.
  for (const p of db.query<{ name: string; status_at: number | null; seen_at: number; pstates: string }, []>("SELECT name, status_at, seen_at, pstates FROM panes WHERE state = 'waiting'").all()) {
    if (owning.has(p.name)) continue;
    const at = p.status_at ? Math.floor(p.status_at / 1000) : p.seen_at;
    rows.push({ source: "pane", id: null, title: `${p.name} is waiting for your input`, brief: "a question, dialog or prompt is open in the pane", pane: p.name, closed_owner: null, handoff: null, table: null, tags: [], link: "", created_at: at, updated_at: at });
  }
  const text = (o.text ?? "").toLowerCase();
  // Tags: a choice by its item's tags; a waiting pane by the pane's tags.
  const ptags = o.tags?.tags.length ? paneTagMap(db) : null;
  const out = rows.filter((r) => (!o.pane || r.pane === o.pane) && (!o.tags || tagsMatch(r.source === "pane" ? ptags?.get(r.pane!) ?? [] : r.tags, o.tags)) && (!o.since || r.updated_at >= o.since)
    && (!text || `${r.title} ${r.brief} ${r.pane ?? ""}`.toLowerCase().includes(text)));
  const key = o.sort === "updated" ? "updated_at" : "created_at";
  return out.sort((a, b) => (o.desc === false ? a[key] - b[key] : b[key] - a[key]) || (b.id ?? 0) - (a.id ?? 0));
}

const SINCE = /^(\d+)\s*([mhd])$/;
const since = (v?: string) => { const m = v ? SINCE.exec(v) : null; return m ? Math.floor(Date.now() / 1000) - Number(m[1]) * { m: 60, h: 3600, d: 86400 }[m[2] as "m" | "h" | "d"] : undefined; };

export const COMMANDS: Command[] = [
  {
    name: "needs", tool: "needs", summary: "Everything waiting on the owner's choice: needs-you items and imported prompts, plus panes waiting for input. Read-only; clearing is the owner's.",
    props: {
      sort: { type: "string", description: "created (default) or updated", enum: ["created", "updated"] },
      desc: { type: "boolean", description: "newest first (default true); false = oldest first" },
      pane: { type: "string", description: "only this pane" },
      tag: { type: "array", items: { type: "string" }, description: "only these tags (repeat, or a,b); a pane carries its own tags plus those of items it owns or claims" },
      tag_mode: { type: "string", description: "all (default) or any of the tags", enum: ["all", "any"] },
      text: { type: "string", description: "only rows containing this text" }, since: { type: "string", description: "only rows updated in this window: 30m, 24h, 7d" },
    },
    run: (db, a) => {
      const rows = needsList(db, { sort: a.sort, desc: a.desc, pane: a.pane, tags: tagWant(a.tag, a.tag_mode), text: a.text, since: since(a.since) });
      return { needs: rows, total: rows.length };
    },
  },
];

export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/needs") return null;
  const q = url.searchParams;
  const rows = needsList(db, { sort: q.get("sort") ?? undefined, desc: q.get("desc") !== "0", pane: q.get("pane") ?? undefined, tags: tagWant(q.get("tags") ?? q.get("tag") ?? undefined, q.get("tagmode")), text: q.get("text") ?? undefined, since: since(q.get("since") ?? undefined) });
  return Response.json({ needs: rows, total: rows.length });
}
