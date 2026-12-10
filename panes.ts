// Panes view: every live Claude pane with its state, tags, table, context size and Open.
// Context comes from the newest main-chain usage line in the last 256 KB of the pane's transcript
// (token counts and timestamps only), cached for 60 s per session.
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, statSync } from "node:fs";
import { sessionFor } from "./importer";
import { CONFIG } from "./config";
import { cacheGet, cachePut, state } from "./store";
import type { Command } from "./api";

const TAIL = 256 * 1024;

function transcript(sid: string): string | null {
  const dir = `${CONFIG.claudeDir}/projects`;
  if (!existsSync(dir)) return null;
  for (const d of readdirSync(dir)) {
    const f = `${dir}/${d}/${sid}.jsonl`;
    if (existsSync(f)) return f;
  }
  return null;
}

async function contextOf(sid: string) {
  const f = transcript(sid);
  if (!f) return null;
  const size = statSync(f).size;
  type Hit = { size: number; ctx: { tokens: number; at: number } | null };
  const hit = cacheGet<Hit>(`ctx:${sid}`, 60);
  if (hit && hit.size === size) return hit.ctx;
  const lines = (await Bun.file(f).slice(Math.max(0, size - TAIL)).text()).split("\n");
  let ctx: { tokens: number; at: number } | null = null;
  for (let n = lines.length - 1; n >= 0 && !ctx; n--) {
    const l = lines[n];
    if (!l.includes('"usage"') && !l.includes("compact_boundary")) continue;
    let e: any;
    try { e = JSON.parse(l); } catch { continue; }
    if (e.isSidechain) continue;
    const at = Math.floor(Date.parse(e.timestamp) / 1000);
    if (e.type === "system" && e.subtype === "compact_boundary") ctx = { tokens: e.compactMetadata?.postTokens ?? 0, at };
    else if (e.type === "assistant" && e.message?.usage && e.message.model !== "<synthetic>") {
      const u = e.message.usage;
      const t = (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
      if (t > 0) ctx = { tokens: t, at };
    }
  }
  cachePut(`ctx:${sid}`, { size, ctx });
  return ctx;
}

export async function panesView(db: Database) {
  const s = state(db);
  const tables = new Map([...s.focus, ...s.parked].map((t) => [t.id, t.name]));
  const all = db.query<{ name: string; table_id: number | null; workspace: string; surface: string; state: string; seen_at: number }, []>(
    "SELECT * FROM panes WHERE state != 'gone' ORDER BY name",
  ).all();
  const tagsBy = new Map([...(s.tagPanes ?? []), ...s.untagged].map((p: any) => [p.name, p.tags ?? []]));
  return Promise.all(all.map(async (p) => {
    const se = sessionFor(db, p.surface);
    const ctx = se?.sessionId ? await contextOf(se.sessionId) : null;
    return {
      name: p.name, state: p.state, workspace: p.workspace, surface: p.surface,
      table: p.table_id ? tables.get(p.table_id) ?? null : null,
      tags: tagsBy.get(p.name) ?? [],
      since: se ? Math.floor(se.statusAt / 1000) : null,
      context: ctx?.tokens ?? null, context_at: ctx?.at ?? null,
    };
  }));
}

export const COMMANDS: Command[] = [
  {
    name: "panes", tool: "panes", summary: "Every live Claude pane: state, since when, table, tags and context size (tokens).",
    props: {},
    run: async (db) => ({ panes: await panesView(db) }),
  },
];

export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/panes") return null;
  return Response.json({ panes: await panesView(db) });
}
