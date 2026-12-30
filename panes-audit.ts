// Panes audit (docs/panes-audit.md): every cmux window, workspace and tab with the facts that decide close, merge
// or keep, and one recommendation per tab and per workspace with its reason. `chaos panes audit` reads; `chaos
// panes close|merge` preview by default and act with --apply, the owner only; a tab with a running process also
// needs --force. Every cmux call that changed something is its own ledger row (kind panes).
//
// Facts come from cmux (`tree`, `top` for CPU, memory, processes and agent status tags), the board's own pane
// tracking (the Claude session behind a surface, its state and last turn), cmux's saved session file (a markdown
// tab's file path; nothing else is read from it), the tty's modification time (last output; screens are never
// read), the ledger and the handoff folder. A fact that can't be read is null, never a guess.
import type { Database } from "bun:sqlite";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import type { Command } from "./api";
import { BoardError, derivePaneStates, type Ctx } from "./store";
import { getSetting } from "./settings";
import { masterSurface } from "./jump";
import { projectIndex } from "./projects";
import { redact } from "./prompt";
import * as ledger from "./decisions";
import { DEFAULTS } from "./defaults";

// ---- what the audit reads, swappable in tests ----

export interface Deps {
  cmux: (argv: string[]) => Promise<{ code: number; out: string; err: string }>;
  readText: (path: string) => string | null;
  /** Modification time in seconds, or null when there is no such file. */
  mtime: (path: string) => number | null;
  /** Is something listening on host:port? */
  probe: (host: string, port: number) => Promise<boolean>;
  now: () => number;
  env: Record<string, string | undefined>;
}

async function runCmux(argv: string[]) {
  try {
    const p = Bun.spawn(["cmux", ...argv], { stdout: "pipe", stderr: "pipe", env: { ...process.env, CMUX_QUIET: "1" } });
    const t = setTimeout(() => p.kill(), 20_000);
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    clearTimeout(t);
    return { code, out, err };
  } catch (e) {
    return { code: 127, out: "", err: (e as Error).message }; // no cmux installed
  }
}

async function tcpProbe(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), 800);
    Bun.connect({ hostname: host, port, socket: { open(s) { clearTimeout(t); s.end(); resolve(true); }, data() {}, error() { clearTimeout(t); resolve(false); }, connectError() { clearTimeout(t); resolve(false); } } })
      .catch(() => { clearTimeout(t); resolve(false); });
  });
}

export const deps: Deps = {
  cmux: runCmux,
  readText: (p) => { try { return readFileSync(p, "utf8"); } catch { return null; } },
  mtime: (p) => { try { return Math.floor(statSync(p).mtimeMs / 1000); } catch { return null; } },
  probe: tcpProbe,
  now: () => Date.now(),
  env: process.env,
};

// ---- shapes ----

export type Rec = "close" | "merge" | "keep";
export type AgentState = "working" | "waiting" | "idle" | "limited" | "exited";
export interface Runs {
  /** claude/codex/agent: an agent session; command: a foreground program; shell: a prompt; nothing: not a terminal. */
  what: "claude" | "codex" | "agent" | "command" | "shell" | "nothing" | "unknown";
  state: AgentState | null;
  command: string | null;
  from: "board" | "cmux" | "process" | null;
}
export interface Tab {
  surface: string; ref: string; window: string; workspace: string; workspace_title: string;
  kind: string; title: string;
  first_seen: number | null; age_s: number | null;
  last_activity: number | null; idle_s: number | null; activity_from: "agent" | "output" | "file" | null;
  runs: Runs;
  /** A close would end a process (an agent or a command); null when cmux top couldn't be read. */
  running: boolean | null;
  cpu: number | null; mem: number | null; procs: number | null;
  board: { pane: string; table: string | null; projects: string[]; live: boolean } | null;
  /** The board saw an agent start on this surface (a Claude session it tracked, or chaos spawn). */
  seen_agent: boolean;
  ledger: { id: number; title: string; status: string; at: number; finished: boolean } | null;
  handoff: string | null;
  file: { path: string | null; exists: boolean | null } | null;
  url: string | null; url_up: boolean | null;
  duplicate_of: { surface: string; title: string; workspace: string } | null;
  protected: "self" | "master" | null;
  rec: "close" | "keep"; why: string;
}
export interface Workspace {
  id: string; ref: string; window: string; window_index: number; title: string;
  project: string | null; group: string | null;
  tabs: Tab[];
  last_activity: number | null; cpu: number | null; mem: number | null;
  rec: Rec; why: string; into: { id: string; title: string } | null;
  counts: { close: number; keep: number };
}
export interface Audit {
  at: number; ok: boolean; error: string | null; top: boolean; state_file: boolean;
  idle_hours: number; merge_max_tabs: number;
  windows: { id: string; index: number; workspaces: Workspace[] }[];
  counts: { windows: number; workspaces: number; tabs: number; close_tabs: number; close_workspaces: number; merge: number; keep: number };
}

// ---- first seen: the board remembers when it first saw each surface ----

const ready = new WeakSet<Database>();
function ensure(db: Database) {
  if (ready.has(db)) return;
  db.exec("CREATE TABLE IF NOT EXISTS surfaces_seen (surface TEXT PRIMARY KEY, first_seen INTEGER NOT NULL, last_seen INTEGER NOT NULL, kind TEXT NOT NULL DEFAULT '', title TEXT NOT NULL DEFAULT '')");
  ready.add(db);
}

/** Record every surface of a cmux tree (the pane sync calls this each tick, so ages start before the first audit). */
export function noteSurfaces(db: Database, tree: any, nowS = Math.floor(Date.now() / 1000)) {
  ensure(db);
  const up = db.query("INSERT INTO surfaces_seen (surface, first_seen, last_seen, kind, title) VALUES (?, ?, ?, ?, ?) ON CONFLICT(surface) DO UPDATE SET last_seen = excluded.last_seen, kind = excluded.kind, title = excluded.title");
  for (const w of tree?.windows ?? []) for (const ws of w.workspaces ?? []) for (const p of ws.panes ?? []) for (const s of p.surfaces ?? [])
    if (s.id) up.run(s.id, nowS, nowS, String(s.type ?? ""), String(s.title ?? "").slice(0, 200));
}

// ---- helpers ----

const SHELL = /^-?(zsh|bash|sh|fish|dash|ksh|tcsh|csh|nu|login|tmux|screen)$/;
const LOCAL = new Set<string>([...DEFAULTS.loopbackHosts, "0.0.0.0"]);
const home = homedir();
const expand = (p: string) => p.replace(/^~(?=\/|$)/, home);

export function age(s: number | null): string {
  if (s == null) return "–";
  if (s < 90) return `${s}s`;
  if (s < 5400) return `${Math.round(s / 60)}m`;
  if (s < 172_800) return `${(s / 3600).toFixed(1)}h`;
  return `${(s / 86_400).toFixed(1)}d`;
}
const mb = (b: number | null) => (b == null ? "–" : b >= 1e9 ? `${(b / 1e9).toFixed(1)}G` : `${Math.round(b / 1e6)}M`);

/** A workspace title's label prefix ("Launch: notes" and "launch-web" share "launch"), or null. */
export function prefixOf(title: string): string | null {
  const w = title.trim().toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)[0] ?? "";
  return /^[a-z][a-z0-9]{2,}$/.test(w) ? w : null;
}

/** The agent state a board pane's derived states say (store.derivePaneStates). */
export function boardAgentState(pstates: string[]): AgentState {
  if (pstates.includes("exited")) return "exited";
  if (pstates.includes("waiting") || pstates.includes("denied")) return "waiting";
  if (pstates.includes("limited")) return "limited";
  if (pstates.includes("moving")) return "working";
  return "idle";
}

/** cmux top's agent status tag value: Running, Waiting / Needs input, Idle. */
function tagState(v: string): AgentState | null {
  const s = v.toLowerCase();
  if (/run|work|busy|think/.test(s)) return "working";
  if (/wait|input|permission|attention/.test(s)) return "waiting";
  if (/idle|done|ready/.test(s)) return "idle";
  return null;
}

/** A foreground process name as what runs: an agent, a program, or a shell prompt. */
export function classifyProcess(name: string): Runs["what"] {
  const n = name.split("/").pop()!.trim();
  if (!n || SHELL.test(n)) return "shell";
  if (/^claude$/i.test(n) || /^\d+\.\d+\.\d+/.test(n)) return "claude"; // Claude Code's binary runs under its version
  if (/^codex/i.test(n)) return "codex";
  if (/^(opencode|aider|gemini|cursor-agent|amp)$/i.test(n)) return "agent";
  return "command";
}

function flat(ps: any[] | undefined, out: any[] = []): any[] {
  for (const p of ps ?? []) { out.push(p); flat(p.children, out); }
  return out;
}

/** A URL as a duplicate key: no trailing slash, no fragment. */
export function urlKey(u: string): string | null {
  try { const x = new URL(u); return `${x.protocol}//${x.host}${x.pathname.replace(/\/+$/, "")}${x.search}`; } catch { return null; }
}

/** Handoff notes for a pane in panes.handoff_dir: <pane>.md, <pane>-<anything>.md or <anything>-<pane>.md; the newest. */
export function handoffOf(dir: string, pane: string, names: string[], mtime: (p: string) => number | null): string | null {
  if (!dir || !pane) return null;
  const hit = names
    .filter((n) => n === `${pane}.md` || (n.endsWith(".md") && (n.startsWith(`${pane}-`) || n.endsWith(`-${pane}.md`))))
    .map((n) => ({ n, t: mtime(`${dir}/${n}`) ?? 0 }))
    .sort((a, b) => b.t - a.t || (a.n < b.n ? 1 : -1))[0];
  return hit ? `${dir}/${hit.n}` : null;
}

// ---- the recommendation, from facts only (the page and the tests share it) ----

/** One tab's recommendation and its reason. `idleS` is the panes.audit_idle_hours limit in seconds. */
export function judgeTab(t: Omit<Tab, "rec" | "why">, idleS: number): { rec: "close" | "keep"; why: string } {
  if (t.protected === "self") return { rec: "keep", why: "your own pane" };
  if (t.protected === "master") return { rec: "keep", why: "the master pane" };
  if (t.runs.state === "working") return { rec: "keep", why: `${t.runs.what} working` };
  if (t.runs.state === "waiting") return { rec: "keep", why: "waiting on you" };
  if (t.runs.state === "limited") return { rec: "keep", why: "usage limit: waits for the reset" };
  if (t.kind === "markdown" && t.file?.exists === false) return { rec: "close", why: `file is gone: ${t.file.path}` };
  if (t.kind === "browser" && t.url_up === false) { let hp = t.url ?? ""; try { hp = new URL(hp).host; } catch {} return { rec: "close", why: `dead link: nothing listens on ${hp}` }; }
  if (t.duplicate_of) return { rec: "close", why: `duplicate of "${t.duplicate_of.title}" in ${t.duplicate_of.workspace}` };
  if (t.ledger && !t.ledger.finished) return { rec: "keep", why: `ledger run D${t.ledger.id} in progress` };
  if (t.idle_s != null && t.idle_s < idleS) return { rec: "keep", why: `active ${age(t.idle_s)} ago` };
  if (t.runs.what === "command") return { rec: "keep", why: `runs ${t.runs.command}` };
  if (t.kind === "terminal" && !t.seen_agent) return { rec: "keep", why: "the board never saw an agent start here" };
  if (t.kind === "terminal") {
    if (t.idle_s == null) return { rec: "keep", why: "no activity on record" };
    const how = t.runs.state === "exited" || t.runs.what === "shell" ? "agent exited" : "agent idle";
    return { rec: "close", why: `finished: ${how}, idle ${age(t.idle_s)}${t.ledger ? `, ledger D${t.ledger.id} ${t.ledger.status}` : ""}` };
  }
  if (t.kind === "markdown") return { rec: "keep", why: t.file?.exists ? "a doc that is still there" : "a doc (file path unknown)" };
  if (t.kind === "browser") return { rec: "keep", why: t.url_up ? "page is up" : "a page" };
  return { rec: "keep", why: "nothing says close" };
}

/** Workspace recommendations: close when every tab closes; merge small ones of one project or label prefix. */
export function judgeWorkspaces(list: Omit<Workspace, "rec" | "why" | "into" | "counts">[], mergeMax: number): Workspace[] {
  const out: Workspace[] = list.map((w) => {
    const close = w.tabs.filter((t) => t.rec === "close").length;
    return { ...w, rec: "keep" as Rec, why: "", into: null, counts: { close, keep: w.tabs.length - close } };
  });
  const allClose = (w: Workspace) => w.tabs.length > 0 && w.counts.close === w.tabs.length && !w.tabs.some((t) => t.protected);
  for (const w of out) if (allClose(w)) { w.rec = "close"; w.why = `every tab closes (${w.tabs.length})`; }
  const groups = new Map<string, Workspace[]>();
  for (const w of out) if (w.group && w.rec !== "close") (groups.get(w.group) ?? groups.set(w.group, []).get(w.group)!).push(w);
  const targetFor = new Map<string, string[]>();
  for (const [g, ws] of groups) {
    if (ws.length < 2) continue;
    const target = [...ws].sort((a, b) => b.tabs.length - a.tabs.length || (b.last_activity ?? 0) - (a.last_activity ?? 0) || a.window_index - b.window_index)[0];
    for (const w of ws) {
      if (w === target || w.tabs.length > mergeMax || w.tabs.some((t) => t.protected)) continue;
      w.rec = "merge"; w.into = { id: target.id, title: target.title };
      w.why = `${w.tabs.length} tab${w.tabs.length === 1 ? "" : "s"}, same ${g.startsWith("project:") ? "project" : "label"} (${g.replace(/^\w+:/, "")}) as ${target.title}`;
      (targetFor.get(target.id) ?? targetFor.set(target.id, []).get(target.id)!).push(w.title);
    }
  }
  for (const w of out) {
    if (w.rec !== "keep") continue;
    const into = targetFor.get(w.id);
    if (into) { w.why = `merge target for ${into.join(", ")}`; continue; }
    const n = (f: (t: Tab) => boolean) => w.tabs.filter(f).length;
    const parts = [
      n((t) => t.protected === "self") ? "your own pane" : "", n((t) => t.protected === "master") ? "the master pane" : "",
      n((t) => t.runs.state === "working") ? `${n((t) => t.runs.state === "working")} working` : "",
      n((t) => t.runs.state === "waiting") ? `${n((t) => t.runs.state === "waiting")} waiting on you` : "",
      w.counts.close ? `${w.counts.close} of ${w.tabs.length} tabs close` : "",
    ].filter(Boolean);
    w.why = parts.join(" · ") || (w.tabs.length ? "no tab closes" : "no tabs");
  }
  return out;
}

// ---- gathering ----

interface BoardPane { name: string; surface: string; state: string; pstates: string; status_at: number | null; table: string | null; session_id: string | null; seen_at: number }

function boardPanes(db: Database): Map<string, BoardPane[]> {
  const rows = db.query<BoardPane, []>(
    "SELECT p.name, p.surface, p.state, p.pstates, p.status_at, t.name AS \"table\", p.session_id, p.seen_at FROM panes p LEFT JOIN tables t ON t.id = p.table_id WHERE p.surface != ''",
  ).all();
  const by = new Map<string, BoardPane[]>();
  for (const r of rows) (by.get(r.surface) ?? by.set(r.surface, []).get(r.surface)!).push(r);
  return by;
}

function spawnedSurfaces(db: Database): Map<string, { name: string; at: number }> {
  try { return new Map(db.query<{ surface: string; name: string; at: number }, []>("SELECT surface, name, at FROM spawned").all().map((r) => [r.surface, r])); } catch { return new Map(); }
}

/** Per pane name: its newest ledger row, and whether a run of its is still in progress. */
function ledgerByPane(db: Database) {
  const by = new Map<string, { row: ledger.Out; open: ledger.Out | null }>();
  let rows: ledger.Out[] = [];
  try { ledger.ensure(db); rows = ledger.all(db); } catch { return by; }
  for (const r of rows) {
    if (!r.current) continue;
    for (const k of new Set([ledger.byOf(r.actor), r.agent].filter(Boolean))) {
      const cur = by.get(k) ?? { row: r, open: null };
      if (r.at >= cur.row.at) cur.row = r;
      if (r.shown_status === "in progress" && (!cur.open || r.at >= cur.open.at)) cur.open = r;
      by.set(k, cur);
    }
  }
  return by;
}

/** Markdown file paths by surface id, from cmux's saved session (only markdown.filePath is read). */
export function markdownPaths(text: string | null): Map<string, string> {
  const out = new Map<string, string>();
  if (!text) return out;
  let j: any;
  try { j = JSON.parse(text); } catch { return out; }
  for (const w of j?.windows ?? []) for (const ws of w?.tabManager?.workspaces ?? []) for (const p of ws?.panels ?? [])
    if (p?.id && typeof p?.markdown?.filePath === "string") out.set(String(p.id), p.markdown.filePath);
  return out;
}

/** The caller's own surface: CMUX_SURFACE_ID, else cmux identify's caller. */
async function selfSurface(d: Deps): Promise<string | null> {
  if (d.env.CMUX_SURFACE_ID) return d.env.CMUX_SURFACE_ID;
  const r = await d.cmux(["identify", "--json", "--id-format", "both"]);
  try { const c = JSON.parse(r.out).caller; return c?.surface_id ?? c?.surface_ref ?? null; } catch { return null; }
}

export async function audit(db: Database, d: Deps = deps): Promise<Audit> {
  ensure(db);
  const now = d.now(), nowS = Math.floor(now / 1000);
  const idleHours = Number(getSetting(db, "panes.audit_idle_hours")) || 12;
  const mergeMax = Number(getSetting(db, "panes.audit_merge_max_tabs")) || 3;
  const empty = (error: string): Audit => ({ at: now, ok: false, error, top: false, state_file: false, idle_hours: idleHours, merge_max_tabs: mergeMax, windows: [], counts: { windows: 0, workspaces: 0, tabs: 0, close_tabs: 0, close_workspaces: 0, merge: 0, keep: 0 } });
  const tr = await d.cmux(["tree", "--all", "--json", "--id-format", "both"]);
  let tree: any;
  try { tree = JSON.parse(tr.out); } catch { return empty(tr.code === 127 ? "cmux isn't installed" : `cmux tree failed: ${(tr.err || tr.out).trim().split("\n")[0] || `exit ${tr.code}`}`); }
  noteSurfaces(db, tree, nowS);
  const [topR, self] = await Promise.all([d.cmux(["--json", "top", "--all", "--processes"]), selfSurface(d)]);
  let top: any = null;
  try { top = JSON.parse(topR.out); } catch {}

  // cmux top, by surface ref: resources, the foreground process, and agent status tags by pid.
  const topBy = new Map<string, any>();
  const tagByPid = new Map<number, { key: string; value: string }>();
  for (const w of top?.windows ?? []) for (const ws of w.workspaces ?? []) {
    for (const t of ws.tags ?? []) if (t?.pid && /claude|codex|opencode|agent|gemini|aider/i.test(String(t.key ?? ""))) tagByPid.set(Number(t.pid), { key: String(t.key), value: String(t.value ?? "") });
    for (const p of ws.panes ?? []) for (const s of p.surfaces ?? []) topBy.set(s.ref, s);
  }
  const seen = new Map(db.query<{ surface: string; first_seen: number }, []>("SELECT surface, first_seen FROM surfaces_seen").all().map((r) => [r.surface, r.first_seen]));
  derivePaneStates(db);
  const bp = boardPanes(db);
  const spawned = spawnedSurfaces(db);
  const lp = ledgerByPane(db);
  const pix = projectIndex(db);
  const master = masterSurface();
  const stateFile = expand(String(getSetting(db, "panes.cmux_state_file") ?? ""));
  const stateText = stateFile ? d.readText(stateFile) : null;
  const mdPaths = markdownPaths(stateText);
  const hdir = expand(String(getSetting(db, "panes.handoff_dir") ?? ""));
  let hnames: string[] = [];
  if (hdir) try { hnames = readdirSync(hdir); } catch {}
  const probes = new Map<string, Promise<boolean>>();

  const windows: Audit["windows"] = [];
  const pending: { tab: Omit<Tab, "rec" | "why">; probe: Promise<boolean> | null }[] = [];
  const wsFacts: { win: string; winIndex: number; ws: any; tabs: Omit<Tab, "rec" | "why">[] }[] = [];
  for (const w of tree.windows ?? []) {
    for (const ws of w.workspaces ?? []) {
      const tabs: Omit<Tab, "rec" | "why">[] = [];
      for (const p of ws.panes ?? []) for (const s of p.surfaces ?? []) {
        const id = String(s.id ?? s.ref), kind = String(s.type ?? "");
        const tp = topBy.get(s.ref);
        const rows = bp.get(id) ?? [];
        const live = rows.find((r) => r.state !== "gone") ?? null;
        const last = live ?? [...rows].sort((a, b) => b.seen_at - a.seen_at)[0] ?? null;
        const sp = spawned.get(id);
        const paneName = last?.name ?? sp?.name ?? null;
        const seenAgent = rows.some((r) => r.session_id) || !!sp;
        // What runs here.
        let runs: Runs = { what: kind === "terminal" ? "unknown" : "nothing", state: null, command: null, from: null };
        let running: boolean | null = kind === "terminal" ? null : false;
        if (kind === "terminal") {
          const procs = flat(tp?.processes);
          const fg = new Set<number>((tp?.foreground_pgids ?? []).map(Number));
          const lead = procs.find((x) => fg.has(Number(x.pid))) ?? procs.find((x) => fg.has(Number(x.pgid)));
          const pids = new Set<number>([...fg, ...(tp?.root_pids ?? []), ...(tp?.top_level_pids ?? []), ...procs.map((x) => Number(x.pid))]);
          const tag = [...pids].map((x) => tagByPid.get(x)).find(Boolean);
          if (live) runs = { what: "claude", state: boardAgentState(live.pstates ? live.pstates.split(",") : []), command: null, from: "board" };
          else if (tag) runs = { what: /claude/i.test(tag.key) ? "claude" : /codex/i.test(tag.key) ? "codex" : "agent", state: tagState(tag.value), command: null, from: "cmux" };
          else if (lead) { const what = classifyProcess(String(lead.name ?? "")); runs = { what, state: null, command: what === "command" ? String(lead.name) : null, from: "process" }; }
          else if (top) runs = { what: "shell", state: null, command: null, from: "process" };
          if (rows.length && !live && (runs.what === "shell" || runs.what === "unknown")) runs = { ...runs, what: "shell", state: "exited" };
          running = top ? (lead ? classifyProcess(String(lead.name ?? "")) !== "shell" : !!live) : null;
          if (live) running = true;
        }
        // Last activity: the agent's last turn, the tty's last output, a markdown file's last change.
        let last_activity: number | null = null, from: Tab["activity_from"] = null;
        const bump = (t: number | null | undefined, f: NonNullable<Tab["activity_from"]>) => { if (t && t > 0 && (last_activity == null || t > last_activity)) { last_activity = Math.min(t, nowS); from = f; } };
        if (last?.status_at) bump(Math.floor(last.status_at / 1000), "agent");
        if (kind === "terminal" && s.tty) bump(d.mtime(`/dev/${String(s.tty).replace(/^\/dev\//, "")}`), "output");
        let file: Tab["file"] = null;
        if (kind === "markdown") {
          const path = mdPaths.get(id) ?? null;
          const m = path ? d.mtime(path) : null;
          file = { path, exists: path ? m != null : null };
          bump(m, "file");
        }
        const url = kind === "browser" && s.url ? String(s.url) : null;
        let probe: Promise<boolean> | null = null;
        if (url) try {
          const u = new URL(url);
          if (LOCAL.has(u.hostname) && /^https?:$/.test(u.protocol)) {
            const host = u.hostname.replace(/^\[|\]$/g, ""), port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
            const key = `${host}:${port}`;
            probe = probes.get(key) ?? probes.set(key, d.probe(host === "0.0.0.0" ? DEFAULTS.bind : host, port)).get(key)!;
          }
        } catch {}
        const lr = paneName ? lp.get(paneName) : undefined;
        const lrow = lr?.open ?? lr?.row ?? null;
        const webRes = (tp?.webviews ?? []).map((x: any) => x?.resources).filter(Boolean);
        const res = [tp?.resources, ...webRes].filter(Boolean);
        const sum = (k: string) => (res.length ? res.reduce((a: number, r: any) => a + (Number(r[k]) || 0), 0) : null);
        const first = Math.min(seen.get(id) ?? nowS, sp?.at ?? nowS);
        const tab: Omit<Tab, "rec" | "why"> = {
          surface: id, ref: String(s.ref ?? ""), window: String(w.id ?? w.ref), workspace: String(ws.id ?? ws.ref), workspace_title: String(ws.title ?? ""),
          kind, title: String(s.title ?? ""),
          first_seen: first, age_s: Math.max(0, nowS - first),
          last_activity, idle_s: last_activity == null ? null : Math.max(0, nowS - last_activity), activity_from: from,
          runs, running,
          cpu: top ? sum("cpu_percent") : null, mem: top ? sum("memory_bytes") : null, procs: top ? sum("process_count") : null,
          board: paneName ? { pane: paneName, table: last?.table ?? null, projects: pix.panes[paneName] ?? [], live: !!live } : null,
          seen_agent: seenAgent,
          ledger: lrow ? { id: lrow.id, title: lrow.title, status: lrow.shown_status, at: lrow.at, finished: !lr!.open } : null,
          handoff: paneName ? handoffOf(hdir, paneName, hnames, d.mtime) : null,
          file, url, url_up: null, duplicate_of: null,
          protected: self && (id === self || s.ref === self) ? "self" : master && (id === master || s.ref === master) ? "master" : null,
        };
        tabs.push(tab);
        pending.push({ tab, probe });
      }
      wsFacts.push({ win: String(w.id ?? w.ref), winIndex: Number(w.index ?? windows.length), ws, tabs });
    }
    windows.push({ id: String(w.id ?? w.ref), index: Number(w.index ?? windows.length), workspaces: [] });
  }
  for (const p of pending) if (p.probe) p.tab.url_up = await p.probe;
  // Duplicates: the same file or URL open twice; the first seen stays.
  const dupKey = (t: Omit<Tab, "rec" | "why">) => (t.kind === "markdown" && t.file?.path ? `f:${t.file.path}` : t.kind === "browser" && t.url ? (urlKey(t.url) ? `u:${urlKey(t.url)}` : null) : null);
  const firstOf = new Map<string, Omit<Tab, "rec" | "why">>();
  for (const p of [...pending].sort((a, b) => (a.tab.first_seen ?? 0) - (b.tab.first_seen ?? 0))) {
    const k = dupKey(p.tab);
    if (!k) continue;
    const f = firstOf.get(k);
    if (f) p.tab.duplicate_of = { surface: f.surface, title: f.title, workspace: f.workspace_title };
    else firstOf.set(k, p.tab);
  }
  const idleS = idleHours * 3600;
  const judged = wsFacts.map(({ win, winIndex, ws, tabs }) => {
    const ts: Tab[] = tabs.map((t) => ({ ...t, ...judgeTab(t, idleS) }));
    const projects = [...new Set(ts.flatMap((t) => t.board?.projects ?? []))];
    const project = projects.length === 1 ? projects[0] : null;
    const prefix = prefixOf(String(ws.title ?? ""));
    const acts = ts.map((t) => t.last_activity).filter((x): x is number => x != null);
    const sumOf = (k: "cpu" | "mem") => (ts.some((t) => t[k] != null) ? ts.reduce((a, t) => a + (t[k] ?? 0), 0) : null);
    return {
      id: String(ws.id ?? ws.ref), ref: String(ws.ref ?? ""), window: win, window_index: winIndex, title: String(ws.title ?? ""),
      project, group: project ? `project:${project}` : prefix ? `prefix:${prefix}` : null,
      tabs: ts, last_activity: acts.length ? Math.max(...acts) : null, cpu: sumOf("cpu"), mem: sumOf("mem"),
    };
  });
  const wss = judgeWorkspaces(judged, mergeMax);
  for (const w of wss) windows.find((x) => x.id === w.window)?.workspaces.push(w);
  const tabsAll = wss.flatMap((w) => w.tabs);
  return {
    at: now, ok: true, error: null, top: !!top, state_file: !!stateText, idle_hours: idleHours, merge_max_tabs: mergeMax, windows,
    counts: {
      windows: windows.length, workspaces: wss.length, tabs: tabsAll.length,
      close_tabs: tabsAll.filter((t) => t.rec === "close").length, close_workspaces: wss.filter((w) => w.rec === "close").length,
      merge: wss.filter((w) => w.rec === "merge").length, keep: wss.filter((w) => w.rec === "keep").length,
    },
  };
}

// ---- the short form ----

const KIND: Record<string, string> = { terminal: "term", markdown: "md", browser: "web" };
const REC = { close: "CLOSE", merge: "MERGE", keep: "keep" } as const;
function runsText(r: Runs): string {
  if (r.what === "nothing") return "";
  if (r.what === "command") return `runs ${r.command}`;
  if (r.what === "shell") return r.state === "exited" ? "agent exited" : "shell";
  if (r.what === "unknown") return "?";
  return `${r.what} ${r.state ?? "?"}`;
}
export function shortLines(a: Audit): string[] {
  if (!a.ok) return [`panes audit: ${a.error}`];
  const c = a.counts;
  const lines = [`${c.windows} windows · ${c.workspaces} workspaces · ${c.tabs} tabs · close ${c.close_workspaces} workspaces + ${c.close_tabs} tabs · merge ${c.merge} · keep ${c.keep}${a.top ? "" : " · no cmux top (CPU, memory and processes unknown)"}`];
  for (const w of a.windows) {
    lines.push(`window ${w.index + 1}`);
    for (const ws of w.workspaces) {
      lines.push(`  ${REC[ws.rec].padEnd(5)} ${ws.title}  (${ws.tabs.length} tabs, active ${age(ws.last_activity == null ? null : Math.floor(a.at / 1000) - ws.last_activity)} ago, ${mb(ws.mem)})  ${ws.into ? `into ${ws.into.title}: ` : ""}${ws.why}`);
      for (const t of ws.tabs)
        lines.push(`      ${(t.rec === "close" ? "CLOSE" : "keep").padEnd(5)} ${(KIND[t.kind] ?? t.kind).padEnd(4)} ${t.title.slice(0, 40).padEnd(40)} age ${age(t.age_s).padEnd(5)} idle ${age(t.idle_s).padEnd(5)} ${runsText(t.runs).padEnd(16)} ${t.cpu == null ? "" : `${t.cpu.toFixed(0)}% ${mb(t.mem)}`}  ${t.why}`);
    }
  }
  return lines;
}

// ---- actions: close and merge, previewed by default ----

export interface Step {
  op: "close-surface" | "close-workspace" | "move-surface";
  target: string; title: string; workspace: string; workspace_id: string; project: string;
  argv: string[]; why: string;
  /** A process a close would end (needs --force). */
  running: boolean;
  protected: Tab["protected"];
  refused: string | null;
  done?: boolean; error?: string; ledger?: number;
}

const isOwner = (ctx: Ctx) => ctx.role === "owner" && !ctx.granted;
const clean = (s: string) => { const t = s.replace(/[\u0000-\u001f\u007f​-‏‪-‮⁠﻿]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60); return redact(t) === t ? t : "(title hidden)"; };

function closeTabStep(t: Tab, ws: Workspace): Step {
  return { op: "close-surface", target: t.surface, title: t.title, workspace: ws.title, workspace_id: ws.id, project: ws.project ?? "all",
    argv: ["close-surface", "--surface", t.surface], why: t.rec === "close" ? t.why : `asked (the audit says keep: ${t.why})`,
    running: t.running !== false && t.kind === "terminal", protected: t.protected, refused: t.protected === "self" ? "your own pane" : null };
}

/** The steps for a close: the targets named (tabs or workspaces), or every close the audit recommends. */
export function planClose(a: Audit, targets: string[]): Step[] {
  const wss = a.windows.flatMap((w) => w.workspaces);
  const steps: Step[] = [];
  const wsStep = (ws: Workspace): Step => {
    const own = ws.tabs.find((t) => t.protected === "self");
    return { op: "close-workspace", target: ws.id, title: ws.title, workspace: ws.title, workspace_id: ws.id, project: ws.project ?? "all",
      argv: ["close-workspace", "--workspace", ws.id], why: ws.rec === "close" ? ws.why : `asked (the audit says ${ws.rec}: ${ws.why})`,
      running: ws.tabs.some((t) => t.kind === "terminal" && t.running !== false), protected: own ? "self" : ws.tabs.some((t) => t.protected === "master") ? "master" : null,
      refused: own ? "holds your own pane" : null };
  };
  if (!targets.length) {
    for (const ws of wss) {
      if (ws.rec === "close") steps.push(wsStep(ws));
      else for (const t of ws.tabs) if (t.rec === "close") steps.push(closeTabStep(t, ws));
    }
    return steps;
  }
  for (const x of targets) {
    const ws = wss.find((w) => w.id === x || w.ref === x);
    if (ws) { steps.push(wsStep(ws)); continue; }
    const hit = wss.flatMap((w) => w.tabs.map((t) => ({ t, w }))).find(({ t }) => t.surface === x || t.ref === x);
    if (!hit) throw new BoardError(`no tab or workspace ${x} in cmux now`, "not_found", "chaos panes audit lists them (surface and workspace ids)");
    steps.push(closeTabStep(hit.t, hit.w));
  }
  return steps;
}

/** The steps for a merge: each named workspace (or each the audit recommends) moves its tabs into its target. */
export function planMerge(a: Audit, sources: string[], into?: string): Step[] {
  const wss = a.windows.flatMap((w) => w.workspaces);
  const find = (x: string) => wss.find((w) => w.id === x || w.ref === x || w.title === x);
  const target = into ? find(into) : undefined;
  if (into && !target) throw new BoardError(`no workspace ${into} in cmux now`, "not_found", "chaos panes audit lists them");
  const list = sources.length ? sources.map((x) => { const w = find(x); if (!w) throw new BoardError(`no workspace ${x} in cmux now`, "not_found", "chaos panes audit lists them"); return w; }) : wss.filter((w) => w.rec === "merge");
  const steps: Step[] = [];
  for (const ws of list) {
    const to = target ?? (ws.into ? wss.find((w) => w.id === ws.into!.id) : undefined);
    if (!to) throw new BoardError(`the audit suggests no target for ${ws.title}`, "invalid", `name one: chaos panes merge ${ws.id} --into <workspace>`);
    if (to.id === ws.id) throw new BoardError(`${ws.title} can't merge into itself`, "invalid", "pick another --into");
    for (const t of ws.tabs)
      steps.push({ op: "move-surface", target: t.surface, title: t.title, workspace: ws.title, workspace_id: ws.id, project: ws.project ?? to.project ?? "all",
        argv: ["move-surface", "--surface", t.surface, "--workspace", to.id, "--focus", "false"], why: `merge ${ws.title} into ${to.title}${ws.rec === "merge" ? `: ${ws.why}` : ""}`,
        running: false, protected: t.protected, refused: t.protected === "self" ? "your own pane (move it yourself)" : null });
  }
  return steps;
}

function stepLine(s: Step, apply: boolean): string {
  const what = s.op === "close-workspace" ? `close workspace "${s.title}"` : s.op === "close-surface" ? `close tab "${s.title}" in ${s.workspace}` : `move tab "${s.title}" out of ${s.workspace}`;
  const state = s.refused ? `REFUSED: ${s.refused}` : s.error ? `FAILED: ${s.error}` : s.done ? `done${s.ledger ? `, ledger D${s.ledger}` : ""}` : apply ? "not run" : "would run";
  return `${what}: ${s.why}${s.running ? " [running process]" : ""}\n    cmux ${s.argv.join(" ")}  → ${state}`;
}

/** Run the steps (or only preview them). Each cmux call that succeeded is its own ledger row. */
export async function execute(db: Database, ctx: Ctx, kind: "close" | "merge", steps: Step[], o: { apply: boolean; force: boolean }, d: Deps = deps) {
  if (o.apply && !isOwner(ctx)) throw new BoardError(`only the owner applies a panes ${kind}`, "forbidden", `agents preview it (chaos panes ${kind} without --apply); the owner runs it with --apply or from the Fleet page`);
  if (o.force && !isOwner(ctx)) throw new BoardError("only the owner forces a close", "forbidden", "the owner types --force");
  for (const s of steps) {
    if (s.refused) continue;
    if (s.protected === "master" && !o.force) s.refused = "the master pane: --force to close it";
    else if (s.running && s.op !== "move-surface" && !o.force) s.refused = "a process runs there: the owner adds --force";
  }
  if (o.apply) {
    for (const s of steps) {
      if (s.refused) continue;
      const r = await d.cmux(s.argv);
      if (r.code !== 0) { s.error = (r.err || r.out).trim().split("\n")[0] || `exit ${r.code}`; continue; }
      s.done = true;
      const row = ledger.decide(db, ctx, {
        kind: "panes", project: s.project, basis: `owner-only:panes ${kind}`, status: "applied",
        title: `panes ${kind}: ${s.op === "close-workspace" ? `workspace "${clean(s.title)}"` : `tab "${clean(s.title)}" in "${clean(s.workspace)}"`}`,
        recommended: clean(s.why), chosen: `cmux ${s.argv.join(" ")}`.slice(0, 500), why: o.force && s.running ? "forced: a process ran there" : "",
        evidence: `${s.op} ${s.target}${o.force ? " --force" : ""}`,
      });
      s.ledger = row.id;
    }
    // A merge that emptied its workspace closes it (cmux may already have).
    if (kind === "merge") {
      let tree: any = null;
      try { tree = JSON.parse((await d.cmux(["tree", "--all", "--json", "--id-format", "both"])).out); } catch {}
      for (const id of new Set(steps.filter((s) => s.done).map((s) => s.workspace_id))) {
        const ws = (tree?.windows ?? []).flatMap((w: any) => w.workspaces ?? []).find((x: any) => x.id === id);
        const left = ws ? (ws.panes ?? []).reduce((n: number, p: any) => n + (p.surfaces ?? []).length, 0) : -1;
        if (left !== 0) continue;
        const src = steps.find((s) => s.workspace_id === id)!;
        const st: Step = { ...src, op: "close-workspace", target: id, title: src.workspace, argv: ["close-workspace", "--workspace", id], why: "emptied by the merge", running: false, protected: null, refused: null };
        const r = await d.cmux(st.argv);
        if (r.code !== 0) { st.error = (r.err || r.out).trim().split("\n")[0] || `exit ${r.code}`; steps.push(st); continue; }
        st.done = true;
        st.ledger = ledger.decide(db, ctx, { kind: "panes", project: st.project, basis: "owner-only:panes merge", status: "applied", title: `panes merge: close emptied workspace "${clean(st.title)}"`, chosen: `cmux ${st.argv.join(" ")}`, evidence: `close-workspace ${id}` }).id;
        steps.push(st);
      }
    }
  }
  const done = steps.filter((s) => s.done).length, refused = steps.filter((s) => s.refused).length, failed = steps.filter((s) => s.error).length;
  const head = o.apply
    ? `panes ${kind}: ${done} done, ${refused} refused, ${failed} failed`
    : `panes ${kind} (preview; nothing changed): ${steps.length - refused} would run, ${refused} refused. Apply: chaos panes ${kind} … --apply${steps.some((s) => s.refused?.includes("--force")) ? " (--force for running processes)" : ""}`;
  return { kind, apply: o.apply, force: o.force, steps, done, refused, failed, compact: [head, ...steps.map((s) => stepLine(s, o.apply))].join("\n") };
}

const words = (v: unknown) => String(v ?? "").split(/[\s,]+/).map((x) => x.trim()).filter(Boolean);

export const COMMANDS: Command[] = [
  {
    name: "panes.audit", tool: "panes_audit",
    summary: "Every cmux window, workspace and tab with what decides close, merge or keep: kind, title, age, last activity, what runs (agent and its state, a command), CPU and memory, the board pane and its last ledger row, a handoff note, a markdown tab's file, duplicates and dead local links (a URL on this machine nothing listens on); a recommendation with its reason per tab and per workspace. Read-only.",
    props: { rec: { type: "string", description: "only workspaces with this recommendation", enum: ["close", "merge", "keep"] } },
    run: async (db, a) => {
      const v = await audit(db);
      if (a.rec) for (const w of v.windows) w.workspaces = w.workspaces.filter((x) => x.rec === a.rec || (a.rec === "close" && x.tabs.some((t) => t.rec === "close")));
      return { ...v, compact: shortLines(v).join("\n") };
    },
  },
  {
    name: "panes.close", tool: "panes_close", write: true, noTx: true,
    summary: "Close cmux tabs or workspaces: the ids named, or every close the audit recommends. Previews by default; --apply is the owner's and writes one ledger row per close; a tab with a running process (an agent or a command) also needs --force, typed by the owner. Never your own pane.",
    props: {
      targets: { type: "string", description: "surface or workspace ids or refs, space- or comma-separated (default: every close the audit recommends)" },
      apply: { type: "boolean", description: "do it (the owner only); without it, a preview" },
      force: { type: "boolean", description: "also close tabs where a process runs (the owner only)" },
      reason: { type: "string", description: "why (stored in history)" },
    },
    positional: ["targets"],
    run: async (db, a, ctx) => execute(db, ctx, "close", planClose(await audit(db), words(a.targets)), { apply: !!a.apply, force: !!a.force }),
  },
  {
    name: "panes.merge", tool: "panes_merge", write: true, noTx: true,
    summary: "Merge small cmux workspaces into another: each workspace named (or each the audit recommends) moves its tabs into --into (or the audit's target), and an emptied workspace closes. Previews by default; --apply is the owner's and writes one ledger row per move.",
    props: {
      workspaces: { type: "string", description: "workspace ids, refs or titles to merge, space- or comma-separated (default: every merge the audit recommends)" },
      into: { type: "string", description: "the workspace to merge into (default: the audit's target)" },
      apply: { type: "boolean", description: "do it (the owner only); without it, a preview" },
      reason: { type: "string", description: "why (stored in history)" },
    },
    positional: ["workspaces"],
    run: async (db, a, ctx) => {
      const v = await audit(db);
      const raw = String(a.workspaces ?? "").trim();
      const titled = v.windows.some((w) => w.workspaces.some((x) => x.title === raw)); // a title with spaces, named whole
      return execute(db, ctx, "merge", planMerge(v, titled ? [raw] : words(raw), a.into ? String(a.into) : undefined), { apply: !!a.apply, force: false });
    },
  },
];

/** The Fleet page reads the audit through the registry (op panes.audit); no endpoint of its own. */
export async function handle(): Promise<Response | null> { return null; }
