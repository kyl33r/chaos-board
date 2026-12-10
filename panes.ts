// Panes view: every live Claude pane with its state, tags, table, context size and Open.
// Context comes from the newest main-chain usage line in the last 256 KB of the pane's transcript
// (token counts and timestamps only), cached for 60 s per session.
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync, statSync } from "node:fs";
import { sessionFor } from "./importer";
import { CONFIG } from "./config";
import { exitedCutoff, paneTagMap, tagsMatch, tagWant, cacheGet, cachePut, derivePaneStates, state } from "./store";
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
  type Hit = { size: number; ctx: { tokens: number; at: number } | null; limited?: boolean };
  const hit = cacheGet<Hit>(`ctx:${sid}`, 60);
  if (hit && hit.size === size) return hit;
  const lines = (await Bun.file(f).slice(Math.max(0, size - TAIL)).text()).split("\n");
  let ctx: { tokens: number; at: number } | null = null;
  // Usage-limit hit: the newest main-chain record is an API error about a usage or rate limit.
  let limited = false;
  for (let n = lines.length - 1; n >= 0; n--) {
    const l = lines[n];
    if (!l.trim()) continue;
    if (/"isSidechain":true/.test(l)) continue;
    limited = /"isApiErrorMessage":true/.test(l) && /usage limit|rate limit|limit reached|resets at/i.test(l);
    break;
  }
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
  cachePut(`ctx:${sid}`, { size, ctx, limited });
  return { size, ctx, limited };
}

export async function panesView(db: Database, includeExited = false) {
  const s = state(db);
  const tables = new Map([...s.focus, ...s.parked].map((t) => [t.id, t.name]));
  const all = db.query<{ name: string; table_id: number | null; workspace: string; surface: string; state: string; seen_at: number; pstates: string; denied: number; limited: number }, [number]>(
    // Exited panes: listed while their surface still exists in cmux, up to panes.exited_hide_hours.
    "SELECT * FROM panes WHERE state != 'gone' OR (session_id IS NOT NULL AND seen_at > ? AND (in_tree = 1 OR ? = 1)) ORDER BY name",
  ).all(includeExited ? 0 : exitedCutoff(db), includeExited ? 1 : 0);
  const tagsBy = new Map([...(s.tagPanes ?? []), ...s.untagged].map((p: any) => [p.name, p.tags ?? []]));
  return Promise.all(all.map(async (p) => {
    const se = sessionFor(db, p.surface);
    const facts = se?.sessionId ? await contextOf(se.sessionId) : null;
    const ctx = facts?.ctx ?? null;
    if (facts && (facts.limited ? 1 : 0) !== (p as any).limited) db.run("UPDATE panes SET limited = ? WHERE name = ?", [facts.limited ? 1 : 0, p.name]); // no transcript: unknown, leave it
    return {
      name: p.name, state: p.state, workspace: p.workspace, surface: p.surface,
      table: p.table_id ? tables.get(p.table_id) ?? null : null,
      tags: tagsBy.get(p.name) ?? [],
      since: se ? Math.floor(se.statusAt / 1000) : null,
      context: ctx?.tokens ?? null, context_at: ctx?.at ?? null,
      states: p.pstates ? p.pstates.split(",") : [], denied: p.denied,
    };
  }));
}

/** --state a,b: panes in any of these states (for "all of", use the filter grammar: pstate:a pstate:b). */
export function paneStateFilter(spec: string[] | undefined) {
  const any = (spec ?? []).flatMap((g) => g.split(",")).map((x) => x.trim()).filter(Boolean);
  return (states: string[]) => !any.length || any.some((s) => states.includes(s));
}

export const COMMANDS: Command[] = [
  {
    name: "panes", tool: "panes", summary: "Claude panes (live, and exited within panes.exited_hide_hours; --include-exited for all): states (moving, waiting, denied, idle, paused, exited, limited), since when, table, tags, context size.",
    props: {
      state: { type: "array", items: { type: "string" }, description: 'only panes in any of these states, e.g. "waiting,denied"' },
      include_exited: { type: "boolean", description: "also list panes that exited longer ago than panes.exited_hide_hours" },
      tag: { type: "array", items: { type: "string" }, description: "only these tags (repeat, or a,b); a pane carries its own tags plus those of items it owns or claims" },
      tag_mode: { type: "string", description: "all (default) or any of the tags", enum: ["all", "any"] },
    },
    run: async (db, a) => {
      derivePaneStates(db);
      const keep = paneStateFilter(a.state);
      const view = await panesView(db, !!a.include_exited);
      const want = tagWant(a.tag, a.tag_mode), pt = paneTagMap(db);
      const panes = view.filter((p) => keep(p.states) && tagsMatch(pt.get(p.name) ?? [], want));
      const counts: Record<string, number> = {};
      for (const p of view) for (const s of p.states) counts[s] = (counts[s] ?? 0) + 1;
      return { panes, counts };
    },
  },
];

export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/panes") return null;
  const want = tagWant(url.searchParams.get("tags") ?? undefined, url.searchParams.get("tagmode")), pt = paneTagMap(db);
  return Response.json({ panes: (await panesView(db)).filter((p) => tagsMatch(pt.get(p.name) ?? [], want)) });
}
