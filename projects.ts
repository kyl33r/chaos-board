// Projects (docs/projects.md): the owner's domains, each an open goal with key domain:<id>. One index answers
// which projects a row belongs to, for every page and the CLI: an item is in a project when it is the domain
// goal, a step of it, or carries the project's id as a tag; a pane when it is
// tagged with the id or owns or claims an open item in it; a ledger row when its project names the id or the
// title. The filter's project: field (filter/core.js) reads this index, so one choice narrows every page.
// Read-only, worked out on every read.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { nextList } from "./next";
import { needsList } from "./needs";
import { usageReport } from "./stats";

export interface Project {
  id: string; title: string; goal: number; color: string;
  needs: number; blocking: number; agents: number; runs: number; tokens_today: number;
  next: { id: number | null; title: string; ask: string } | null;
}
/** What the filter reads: project ids per item id, per pane name, and per name a ledger row may use. */
export interface ProjectIndex { items: Record<string, string[]>; panes: Record<string, string[]>; names: Record<string, string> }

// Ten hues far apart; a project without a tag colour gets one by its id alone, so it never shifts when
// another project is added or removed.
export const PALETTE = ["#4aa3ff", "#ff7f50", "#2ec4b6", "#a29bfe", "#ffd166", "#f78fb3", "#8bc34a", "#26c6da", "#ff5c6c", "#b388ff"];
export function projectColor(id: string, tagColor?: string | null): string {
  if (tagColor && /^#[0-9a-f]{6}$/i.test(tagColor)) return tagColor;
  let h = 2166136261;
  for (const c of id) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0;
  return PALETTE[h % PALETTE.length];
}

interface Domain { id: string; title: string; goal: number; color: string }
function domains(db: Database): Domain[] {
  return db.query<{ id: number; title: string; key: string; color: string | null }, []>(
    `SELECT i.id, i.title, i.key, t.color FROM live_items i LEFT JOIN tags t ON t.name = substr(i.key, 8)
     WHERE i.kind = 'goal' AND i.key LIKE 'domain:%' AND i.status = 'open' ORDER BY i.pinned DESC, i.pos, i.id`,
  ).all().map((r) => { const id = r.key.slice(7).toLowerCase(); return { id, title: r.title, goal: r.id, color: projectColor(id, r.color) }; });
}

export function projectIndex(db: Database): ProjectIndex {
  const ds = domains(db);
  const items: Record<string, string[]> = {}, panes: Record<string, string[]> = {}, names: Record<string, string> = {};
  if (!ds.length) return { items, panes, names };
  const add = (m: Record<string, string[]>, k: string | number, p: string) => { const l = (m[String(k)] ??= []); if (!l.includes(p)) l.push(p); };
  const ids = new Set(ds.map((d) => d.id));
  for (const d of ds) { names[d.id] = d.id; names[d.title.toLowerCase()] = d.id; }
  for (const d of ds) add(items, d.goal, d.id);
  for (const r of db.query<{ item: number; goal: number }, []>("SELECT item_id AS item, goal_id AS goal FROM goal_links").all()) {
    const d = ds.find((x) => x.goal === r.goal);
    if (d) add(items, r.item, d.id);
  }
  for (const r of db.query<{ item: number; tag: string }, []>("SELECT it.item_id AS item, t.name AS tag FROM item_tags it JOIN tags t ON t.id = it.tag_id").all())
    if (ids.has(r.tag)) add(items, r.item, r.tag);
  for (const r of db.query<{ pane: string; tag: string }, []>("SELECT pt.pane, t.name AS tag FROM pane_tags pt JOIN tags t ON t.id = pt.tag_id").all())
    if (ids.has(r.tag)) add(panes, r.pane, r.tag);
  for (const r of db.query<{ id: number; pane: string }, []>(
    `SELECT id, owner_pane AS pane FROM live_items WHERE status = 'open' AND owner_pane != ''
     UNION SELECT id, claimed_by FROM live_items WHERE status = 'open' AND claimed_by IS NOT NULL AND claimed_by != ''`,
  ).all()) for (const p of items[String(r.id)] ?? []) add(panes, r.pane, p);
  return { items, panes, names };
}

/** Each project with its overview line: the next thing for the owner, blocking and needs-you counts, agents moving, open runs, tokens today. */
export function projectList(db: Database, ix: ProjectIndex = projectIndex(db)): Project[] {
  const ds = domains(db);
  if (!ds.length) return [];
  const nexts = nextList(db, { n: 1 });
  // Needs you counts the same rows Approvals groups by project: items, prompts, panes waiting, ledger rows pending.
  const needRows = needsList(db).map((r) => {
    const out = new Set<string>([...(typeof r.id === "number" ? ix.items[String(r.id)] ?? [] : []), ...(r.decision?.project && ix.names[r.decision.project.toLowerCase()] ? [ix.names[r.decision.project.toLowerCase()]] : [])]);
    if (!out.size && r.pane) for (const p of ix.panes[r.pane] ?? []) out.add(p);
    return [...out];
  });
  const moving = new Set(db.query<{ name: string }, []>("SELECT name FROM panes WHERE ',' || pstates || ',' LIKE '%,moving,%'").all().map((r) => r.name));
  let runs: { item: number | null; pane: string | null }[] = []; // the run record's table exists once a run was recorded (runs.ts)
  try { runs = db.query<{ item: number | null; pane: string | null }, []>("SELECT item, pane FROM runs WHERE state = 'running'").all(); } catch {}
  let usage: { name: string; weighted: number }[] = [];
  try { usage = usageReport(db, "pane", "24h", undefined, 500).rows as { name: string; weighted: number }[]; } catch {}
  return ds.map((d) => {
    const f = nexts.find((x) => x.goal === d.goal || x.focus === d.id);
    const inP = (pane: string | null | undefined) => !!pane && (ix.panes[pane] ?? []).includes(d.id);
    const top = f?.next[0];
    return {
      ...d, needs: needRows.filter((ps) => ps.includes(d.id)).length, blocking: f?.blocking ?? 0,
      agents: [...moving].filter(inP).length,
      runs: runs.filter((r) => (r.item != null && (ix.items[String(r.item)] ?? []).includes(d.id)) || inP(r.pane)).length,
      tokens_today: Math.round(usage.filter((u) => inP(u.name)).reduce((s, u) => s + u.weighted, 0)),
      next: top ? { id: top.id, title: top.title, ask: top.line || top.ask } : null,
    };
  });
}

export function projectsText(ps: Project[]): string {
  if (!ps.length) return "no projects: a project is an open goal with key domain:<id> (chaos item add Work \"Atlas\" --kind goal --key domain:atlas)";
  return ps.map((p) => `${p.id.padEnd(12)} ${String(p.needs).padStart(3)} need you  ${String(p.blocking).padStart(2)} blocking  ${String(p.agents).padStart(2)} moving  ${String(p.runs).padStart(2)} runs  next: ${p.next ? `${p.next.id != null ? `#${p.next.id} ` : ""}${p.next.title}` : "nothing"}`).join("\n");
}

export const COMMANDS: Command[] = [
  {
    name: "projects", tool: "projects",
    summary: "The owner's projects (open goals with key domain:<id>), one line each: needs-you and blocking counts, agents moving, open runs, tokens today and the next thing for the owner. Narrow any read with --filter project:<id>[,<id>]. Read-only.",
    props: {},
    run: (db) => ({ projects: projectList(db) }),
  },
];

export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/projects") return null;
  const index = projectIndex(db);
  return Response.json({ projects: projectList(db, index), index });
}
