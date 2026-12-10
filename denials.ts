// Denied page: server side (docs/permissions.md). COMMANDS join the registry read-only (CLI, MCP and
// /api/op); handle() serves /api/denials and the human-only actions, which are not registry ops.
//
// The scan reads Claude Code transcripts (<claudeDir>/projects/<project>/<session>.jsonl, and
// <session>/subagents/agent-<id>.jsonl, attributed to the parent session) incrementally by byte offset.
// From them it keeps only the tool_use blocks whose tool_result is a denial (the auto-mode classifier,
// the person answering no, or a hook block), with the denial text. Successful results are compared by
// hash only, to mark a denial "succeeded later"; nothing of them is stored. Every stored field passes
// through redact() first, and risk is classified on the raw input before it is dropped.
import type { Database } from "bun:sqlite";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { createHash } from "node:crypto";
import type { Command } from "./api";
import { CONFIG } from "./config";
import { BoardError, logEvent, type Ctx } from "./store";
import { redact } from "./prompt";
import { valueReason } from "./secrets";
import { getSetting } from "./settings";
import { mapSessions, ensureSchema as statsSchema, transcripts } from "./stats";
import { liveSessions } from "./importer";
import { pasteAndFocus } from "./jump";
import { fromBrowserUi } from "./gate";

// ---- options ----

export interface DenialOpts {
  claudeDir: string;
  keepDays: number;
  live?: Map<string, { sessionId: string }>;
  now?: number; // epoch seconds, for tests
}

export const defaultOpts = (db: Database): DenialOpts => ({ claudeDir: CONFIG.claudeDir, keepDays: getSetting<number>(db, "denials.keep_days"), live: liveSessions(db) });
const nowOf = (o: { now?: number }) => o.now ?? Math.floor(Date.now() / 1000);

export const RISKS = ["merge", "push", "delete", "credentials", "publish"] as const;
export const STATES = ["new", "sent", "copied", "rule_copied", "rule_written", "dismissed"] as const;
export type DenialKind = "classifier" | "safety" | "user" | "hook";

// ---- schema ----

export function ensureSchema(db: Database) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS denials (
      id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL,
      agent_id TEXT NOT NULL DEFAULT '',
      tool TEXT NOT NULL,
      kind TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      command TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      path TEXT NOT NULL DEFAULT '',
      diff TEXT NOT NULL DEFAULT '',
      args TEXT NOT NULL DEFAULT '',
      redacted INTEGER NOT NULL DEFAULT 0,
      risk TEXT NOT NULL DEFAULT '',
      hash TEXT NOT NULL,
      cwd TEXT NOT NULL DEFAULT '',
      first_at INTEGER NOT NULL,
      last_at INTEGER NOT NULL,
      count INTEGER NOT NULL DEFAULT 1,
      succeeded_later INTEGER NOT NULL DEFAULT 0,
      state TEXT NOT NULL DEFAULT 'new',
      state_at INTEGER,
      UNIQUE (session_id, tool, hash)
    );
    CREATE INDEX IF NOT EXISTS denials_last ON denials (last_at);
    CREATE TABLE IF NOT EXISTS denial_files (
      path TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      agent_id TEXT NOT NULL DEFAULT '',
      offset INTEGER NOT NULL DEFAULT 0,
      mtime INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS denial_pending (
      path TEXT NOT NULL,
      tool_use_id TEXT NOT NULL,
      offset INTEGER NOT NULL,
      len INTEGER NOT NULL,
      PRIMARY KEY (path, tool_use_id)
    ) WITHOUT ROWID;
  `);
}

// ---- what counts as a denial ----

/** Denial text → its kind, or null. The person's own words after a "no" are never kept (see reasonOf). */
export function denialKind(text: string): DenialKind | null {
  if (/^The user doesn't want to (proceed|take this action)/.test(text)) return "user";
  if (/\bhook\b[^\n]{0,120}\b(blocking error|blocked|denied)\b|\bblocked by (a |the )?\S*\s?hook\b/i.test(text)) return "hook";
  if (/\bPermission for this \w+ (has been|was) denied by a built-in\b/i.test(text)) return "safety"; // Claude Code's built-in safety check
  if (/\bclassifier\b|\bPermission (for this (action|tool use)|to use \S+) (has been|was) denied\b/i.test(text)) return "classifier";
  return null;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** The stored reason: fixed text for a person's "no" (whatever they typed stays in the transcript), else the denial text, redacted. */
export function reasonOf(kind: DenialKind, text: string): string {
  if (kind === "user") return "the person answered no";
  return clip(redact(text.trim().split(/\n\s*\n/)[0]), 400);
}

// ---- risk ----

const CRED_PATH = /(?:^|[\s\/'"=:])\.env(?:\.(?!example\b)[\w-]+)*(?![\w.-])|(?:^|[\/\s'"])(?:auth|credentials|session|secrets?|token)\.json\b|\.netrc\b|\.npmrc\b|\bid_(?:rsa|ed25519|ecdsa)\b|\.ssh\/|\bvault\.key\b|\.pem\b|\.p12\b|\.keychain(?:-db)?\b/i;

/** High-risk categories of a tool call (docs/permissions.md: merges, pushes, deletes, credentials, publishing). */
export function classifyRisk(tool: string, input: Record<string, unknown>): string[] {
  const r = new Set<string>();
  const path = String(input.file_path ?? input.notebook_path ?? input.path ?? "");
  const text = tool === "Bash" ? String(input.command ?? "") : path || JSON.stringify(input ?? {});
  const seg = "[^\\n|;&]*";
  if (new RegExp(`\\b(git|gh|glab)\\b${seg}\\bmerge\\b`, "i").test(text)) r.add("merge");
  if (new RegExp(`\\b(git|docker|podman)\\b${seg}\\bpush\\b`, "i").test(text)) r.add("push");
  if (/(?:^|[\s;&|(`$])(?:sudo\s+)?(?:rm|rmdir|unlink|shred)(?:\s|$)/.test(text) || new RegExp(`\\bgit\\s+branch\\b${seg}\\s(-D|-d|--delete)\\b`).test(text)
    || new RegExp(`\\bgit\\s+push\\b${seg}(--delete\\b|\\s:\\S)`).test(text) || /\b(DROP|TRUNCATE)\s+(TABLE|DATABASE|SCHEMA)\b|\bDELETE\s+FROM\b/i.test(text)
    || /\bgit\s+(reset\s+--hard|clean\s+-\w*f)/.test(text) || /\b(gh|glab)\s+(repo|release)\s+delete\b/.test(text)) r.add("delete");
  const body = [text, tool === "Bash" ? "" : String(input.content ?? input.new_string ?? "")].join("\n");
  if (CRED_PATH.test(text) || redact(body) !== body || (tool === "Bash" && valueReason(text) !== null)
    || /\bsecurity\s+(find|add|delete|dump|export)-[\w-]+|\bkeychain\b/i.test(text)) r.add("credentials");
  if (/\b(npm|pnpm|yarn|bun)\s+(publish|unpublish)\b|\bnpm\s+(dist-tag|deprecate)\b|\b(gh|glab)\s+release\s+(create|upload|edit)\b|\bcargo\s+publish\b|\btwine\s+upload\b|\bgem\s+push\b/.test(text)) r.add("publish");
  return RISKS.filter((k) => r.has(k));
}

// ---- describing one tool call ----

const MAX_DIFF_LINES = 40;
const lines = (s: string) => s.replace(/\n$/, "").split("\n");
function block(prefix: string, s: string): string[] {
  const l = lines(s);
  return [...l.slice(0, MAX_DIFF_LINES).map((x) => `${prefix}${x}`), ...(l.length > MAX_DIFF_LINES ? [`${prefix}… ${l.length - MAX_DIFF_LINES} more lines`] : [])];
}
/** Redact, and show "[redacted]" when nothing useful is left. */
function shown(s: string): { text: string; changed: boolean } {
  const t = redact(s);
  return { text: t !== s && !t.replace(/\[redacted\]/g, "").trim() ? "[redacted]" : t, changed: t !== s };
}
function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${stable((v as any)[k])}`).join(",")}}`;
  return JSON.stringify(v ?? null);
}

export interface Described { command: string; description: string; path: string; diff: string; args: string; redacted: boolean; hash: string; norm: string }

/** One tool call → its redacted display fields and the hash of its normalised input (same tool + same hash = an identical call). */
export function describe(tool: string, input: Record<string, unknown>): Described {
  const i = input ?? {};
  let norm: string, command = "", description = "", path = "", diff = "", args = "";
  if (tool === "Bash") {
    command = String(i.command ?? "");
    description = String(i.description ?? "");
    norm = command.trim().replace(/\s+/g, " ");
  } else if (tool === "Edit" || tool === "MultiEdit" || tool === "Write" || tool === "NotebookEdit") {
    path = String(i.file_path ?? i.notebook_path ?? "");
    const edits = tool === "MultiEdit" && Array.isArray(i.edits) ? (i.edits as any[]) : tool === "Edit" ? [i] : [];
    if (tool === "Write") diff = block("+ ", String(i.content ?? "")).join("\n");
    else if (tool === "NotebookEdit") diff = block("+ ", String(i.new_source ?? "")).join("\n");
    else diff = edits.flatMap((e, n) => [...(n ? ["@@"] : []), ...block("- ", String(e.old_string ?? "")), ...block("+ ", String(e.new_string ?? ""))]).join("\n");
    norm = stable({ path, ...Object.fromEntries(Object.entries(i).filter(([k]) => k !== "file_path" && k !== "notebook_path")) });
  } else {
    args = clip(JSON.stringify(i), 600);
    norm = stable(i);
  }
  const c = shown(command), d = shown(description), p = shown(path), a = shown(args);
  const df = diff.split("\n").map(shown);
  return {
    command: c.text, description: d.text, path: p.text, diff: df.map((x) => x.text).join("\n"), args: a.text,
    redacted: c.changed || p.changed || a.changed || df.some((x) => x.changed),
    hash: createHash("sha256").update(`${tool}\0${norm}`).digest("hex").slice(0, 32), norm,
  };
}

// ---- incremental scan ----

const CHUNK = 8 << 20;
const B_USE = Buffer.from('"id":"toolu_');
const B_RESULT = Buffer.from('"tool_use_id":"');

/** Calls f on each complete line in [from, size) with its byte offset; returns the byte after the last complete line. */
function eachLine(path: string, from: number, size: number, f: (line: Buffer, at: number) => void): number {
  const fd = openSync(path, "r");
  let pos = from;
  let carry = Buffer.alloc(0);
  try {
    while (pos < size) {
      const n = Math.min(CHUNK, size - pos);
      const buf = Buffer.allocUnsafe(n);
      const got = readSync(fd, buf, 0, n, pos);
      if (got <= 0) break;
      const all = carry.length ? Buffer.concat([carry, buf.subarray(0, got)]) : buf.subarray(0, got);
      const base = pos - carry.length;
      pos += got;
      let s = 0;
      for (let nl = all.indexOf(10, s); nl >= 0; nl = all.indexOf(10, s)) {
        f(all.subarray(s, nl), base + s);
        s = nl + 1;
      }
      carry = Buffer.from(all.subarray(s));
    }
  } finally {
    closeSync(fd);
  }
  return pos - carry.length;
}

/** The tool_use block with this id from the line at [off, off+len), plus the entry's working directory. */
function readToolUse(path: string, off: number, len: number, id: string): { name: string; input: Record<string, unknown>; cwd: string } | null {
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.allocUnsafe(len);
    readSync(fd, buf, 0, len, off);
    const e = JSON.parse(buf.toString("utf8"));
    const b = (Array.isArray(e?.message?.content) ? e.message.content : []).find((x: any) => x?.type === "tool_use" && x.id === id);
    return b ? { name: String(b.name ?? ""), input: b.input && typeof b.input === "object" ? b.input : {}, cwd: typeof e.cwd === "string" ? e.cwd : "" } : null;
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}

const resultText = (c: unknown): string =>
  typeof c === "string" ? c : Array.isArray(c) ? c.map((x: any) => (x?.type === "text" && typeof x.text === "string" ? x.text : "")).join("\n") : "";

export interface ScanResult { files: number; changed: number; denials: number; ms: number }

/** Bring the denials table up to date. Cheap when nothing changed: one readdir pass and a stat per file. */
export function refresh(db: Database, o: DenialOpts = defaultOpts(db)): ScanResult {
  ensureSchema(db);
  const t0 = performance.now();
  const now = nowOf(o);
  const cutoff = now - o.keepDays * 86400;
  mapSessions(db, { claudeDir: o.claudeDir, dataDir: "", backfillDays: o.keepDays, runDirs: [], live: o.live, now });
  const r: ScanResult = { files: 0, changed: 0, denials: 0, ms: 0 };
  const known = new Map(db.query<{ path: string; offset: number }, []>("SELECT path, offset FROM denial_files").all().map((x) => [x.path, x.offset]));
  const putFile = db.query("INSERT INTO denial_files (path, session_id, agent_id, offset, mtime) VALUES (?, ?, ?, ?, ?) ON CONFLICT(path) DO UPDATE SET offset = excluded.offset, mtime = excluded.mtime");
  const getOff = db.query<{ offset: number }, [string]>("SELECT offset FROM denial_files WHERE path = ?");
  const upsert = db.query(`INSERT INTO denials (session_id, agent_id, tool, kind, reason, command, description, path, diff, args, redacted, risk, hash, cwd, first_at, last_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id, tool, hash) DO UPDATE SET
    count = count + 1, last_at = MAX(last_at, excluded.last_at), kind = excluded.kind, reason = excluded.reason`);
  const succeeded = db.query("UPDATE denials SET succeeded_later = 1 WHERE session_id = ? AND tool = ? AND hash = ? AND first_at <= ?");
  // Sessions with a denial not yet followed by a success: only their successful calls are looked at.
  const open = new Set(db.query<{ session_id: string }, []>("SELECT DISTINCT session_id FROM denials WHERE succeeded_later = 0").all().map((x) => x.session_id));

  for (const [path, sid, agent] of transcripts(`${o.claudeDir}/projects`)) {
    r.files++;
    let st;
    try { st = statSync(path); } catch { continue; }
    const size = st.size, mtime = Math.floor(st.mtimeMs / 1000);
    const cur = known.get(path);
    if (cur === size) continue;
    if (cur === undefined && mtime < cutoff) { putFile.run(path, sid, agent, size, mtime); continue; } // first scan: older than kept rows
    if (cur !== undefined && cur > size) { putFile.run(path, sid, agent, size, mtime); continue; } // shrunk: resume at its end
    const from = cur ?? 0;
    const pending = new Map(db.query<{ tool_use_id: string; offset: number; len: number }, [string]>("SELECT tool_use_id, offset, len FROM denial_pending WHERE path = ?").all(path).map((x) => [x.tool_use_id, [x.offset, x.len] as [number, number]]));
    const writes: (() => void)[] = [];
    let found = 0;
    const end = eachLine(path, from, size, (line, at) => {
      if (line.indexOf(B_USE) >= 0 && line.indexOf('"type":"assistant"') >= 0) {
        for (let i = line.indexOf(B_USE); i >= 0; i = line.indexOf(B_USE, i + 1)) {
          const s = i + B_USE.length - 6, e = line.indexOf(34, s);
          if (e > s) pending.set(line.toString("latin1", s, e), [at, line.length]);
        }
        return;
      }
      if (line.indexOf(B_RESULT) < 0) return;
      let entry: any;
      try { entry = JSON.parse(line.toString("utf8")); } catch { return; }
      const t = Math.floor(Date.parse(entry?.timestamp) / 1000);
      if (!Number.isFinite(t)) return;
      for (const b of Array.isArray(entry?.message?.content) ? entry.message.content : []) {
        if (b?.type !== "tool_result" || typeof b.tool_use_id !== "string") continue;
        const loc = pending.get(b.tool_use_id);
        if (!loc) continue;
        pending.delete(b.tool_use_id);
        const kind = b.is_error ? denialKind(resultText(b.content)) : null;
        if (b.is_error && !kind) continue; // an ordinary failure: neither a denial nor a success
        if (!kind && !open.has(sid)) continue;
        const use = readToolUse(path, loc[0], loc[1], b.tool_use_id);
        if (!use) continue;
        const d = describe(use.name, use.input);
        if (!kind) { writes.push(() => succeeded.run(sid, use.name, d.hash, t)); continue; }
        const risk = classifyRisk(use.name, use.input).join(",");
        const reason = reasonOf(kind, resultText(b.content));
        open.add(sid);
        found++;
        writes.push(() => upsert.run(sid, agent, use.name, kind, reason, d.command, d.description, d.path, d.diff, d.args, d.redacted ? 1 : 0, risk, d.hash, redact(use.cwd), t, t));
      }
    });
    if (end === from) continue;
    const keep = [...pending].sort((a, b) => b[1][0] - a[1][0]).slice(0, 500);
    const wrote = db.transaction(() => {
      if ((getOff.get(path)?.offset ?? undefined) !== cur) return false; // another process got here first
      for (const w of writes) w();
      db.run("DELETE FROM denial_pending WHERE path = ?", [path]);
      for (const [id, [off, len]] of keep) db.run("INSERT INTO denial_pending (path, tool_use_id, offset, len) VALUES (?, ?, ?, ?)", [path, id, off, len]);
      putFile.run(path, sid, agent, end, mtime);
      return true;
    }).immediate();
    if (wrote) { r.changed++; r.denials += found; }
  }
  db.run("DELETE FROM denials WHERE last_at < ?", [cutoff]);
  r.ms = Math.round(performance.now() - t0);
  return r;
}

// ---- reading rows ----

interface Row {
  id: number; session_id: string; agent_id: string; tool: string; kind: DenialKind; reason: string; command: string; description: string;
  path: string; diff: string; args: string; redacted: number; risk: string; hash: string; cwd: string; first_at: number; last_at: number;
  count: number; succeeded_later: number; state: string; state_at: number | null; pane: string | null; live: number;
}

const PANE = `COALESCE((SELECT p.name FROM panes p WHERE p.session_id = d.session_id LIMIT 1),
  (SELECT p.name FROM stats_sessions s JOIN panes p ON p.name = s.name WHERE s.session_id = d.session_id))`;
// live: a pane runs this very session now, so Send to pane can reach it (a pane reusing the name can't).
const LIVE = `EXISTS (SELECT 1 FROM panes p WHERE p.session_id = d.session_id AND p.state != 'gone')`;
const SELECT = `SELECT d.*, ${PANE} AS pane, ${LIVE} AS live FROM denials d`;

export function getRow(db: Database, id: number): Row {
  ensureSchema(db);
  statsSchema(db);
  const r = db.query<Row, [number]>(`${SELECT} WHERE d.id = ?`).get(id);
  if (!r) throw new BoardError(`no denial ${id}`, "not_found", "chaos denials (lists them)");
  return r;
}

const out = (r: Row) => ({
  id: r.id, at: r.last_at, first_at: r.first_at, session: r.session_id, subagent: !!r.agent_id, pane: r.pane, tool: r.tool, kind: r.kind,
  input: r.tool === "Bash" ? { command: r.command, description: r.description } : r.path ? { path: r.path, diff: r.diff } : { args: r.args },
  reason: r.reason, risk: r.risk ? r.risk.split(",") : [], redacted: !!r.redacted, count: r.count, succeeded_later: !!r.succeeded_later,
  state: r.state, state_at: r.state_at, live: !!r.live,
});

/** "30m", "24h", "7d", epoch seconds or an ISO date → epoch seconds. */
export function sinceOf(v: string | undefined, now: number): number | null {
  if (!v) return null;
  const m = /^(\d+)\s*([mhd])$/.exec(v.trim());
  if (m) return now - Number(m[1]) * { m: 60, h: 3600, d: 86400 }[m[2] as "m" | "h" | "d"];
  if (/^\d{9,}$/.test(v)) return Number(v);
  const t = Date.parse(v);
  if (Number.isFinite(t)) return Math.floor(t / 1000);
  throw new BoardError(`since must be like 30m, 24h, 7d, epoch seconds or a date; got "${v}"`, "invalid", "e.g. --since 24h");
}

export interface ListFilter { pane?: string; tool?: string; since?: string; risk?: string; state?: string; limit?: number }

export function listDenials(db: Database, f: ListFilter = {}, now = nowOf({})) {
  ensureSchema(db);
  statsSchema(db);
  const where: string[] = [], args: (string | number)[] = [];
  const from = sinceOf(f.since, now);
  if (from !== null) { where.push("d.last_at >= ?"); args.push(from); }
  if (f.tool) { where.push("d.tool = ?"); args.push(f.tool); }
  if (f.risk === "any") where.push("d.risk != ''");
  else if (f.risk === "none") where.push("d.risk = ''");
  else if (f.risk) { where.push("(',' || d.risk || ',') LIKE ?"); args.push(`%,${f.risk},%`); }
  if (f.state && f.state !== "all") { where.push("d.state = ?"); args.push(f.state); }
  else if (!f.state) where.push("d.state != 'dismissed'");
  let rows = db.query<Row, any[]>(`${SELECT}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY d.last_at DESC, d.id DESC`).all(...args);
  if (f.pane) rows = rows.filter((r) => (r.pane ?? "other") === f.pane);
  return { denials: rows.slice(0, f.limit ?? 200).map(out), total: rows.length, counts: counts(db) };
}

export function counts(db: Database) {
  ensureSchema(db);
  const c = db.query<{ n: number; risky: number }, []>("SELECT COUNT(*) n, COALESCE(SUM(risk != ''), 0) risky FROM denials WHERE state = 'new'").get()!;
  return { new: c.n, new_risky: c.risky };
}

export function showDenial(db: Database, id: number) {
  const r = getRow(db, id);
  const rule = exactRule(r);
  return { ...out(r), rule: "rule" in rule ? rule.rule : null, rule_why: "why" in rule ? rule.why : null, approve_text: approveText(r) };
}

/** One stored row by id (for tests and the rule plan). */
export const denialRow = getRow;

// ---- exact rules ----

const FILE_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

/** The narrowest permission rule that allows exactly this call, or why there is none. Never a wildcard or a prefix. */
export function exactRule(r: Pick<Row, "tool" | "command" | "path" | "redacted">): { rule: string } | { why: string } {
  if (r.redacted) return { why: "the call holds a credential the board never stores, so no exact rule can be built" };
  if (r.tool === "Bash") {
    if (!r.command.trim()) return { why: "empty command" };
    if (/[*\n\r]/.test(r.command)) return { why: "the command contains * or a line break, so any rule for it would be a pattern, not an exact match" };
    if (/:\s*$/.test(r.command)) return { why: "the command ends in \":\", which reads as a prefix rule" };
    return { rule: `Bash(${r.command})` };
  }
  if (FILE_TOOLS.has(r.tool)) {
    if (!r.path.startsWith("/")) return { why: "the path is not absolute" };
    if (/[*?[\]{}!\n]/.test(r.path)) return { why: "the path contains pattern characters, so the rule would match more than this file" };
    return { rule: `${r.tool}(/${r.path})` }; // "//" = an absolute path in Claude Code rules
  }
  return { why: `no exact rule exists for ${r.tool}: a rule would allow every call of it, so send or copy it instead` };
}

/** What "Send to pane" and "Copy" carry: the exact command, or the action for a file or other tool. */
export function approveText(r: Pick<Row, "tool" | "command" | "path" | "args">): string {
  if (r.tool === "Bash") return r.command;
  if (r.path) return `${r.tool} ${r.path} (the change you proposed)`;
  return `${r.tool} ${r.args}`;
}

// ---- allow rule: preview and write ----

export type Target = "project" | "user";

export function targetFile(r: Pick<Row, "cwd">, target: Target, claudeDir = CONFIG.claudeDir): string {
  if (target === "user") return `${claudeDir}/settings.json`;
  if (!r.cwd || !r.cwd.startsWith("/") || r.cwd.includes("[redacted]")) throw new BoardError("this call has no project folder recorded", "invalid", "pick the user settings target instead");
  return `${r.cwd}/.claude/settings.local.json`;
}

/** A unified-style line diff with 3 lines of context, each line redacted. */
export function lineDiff(a: string, b: string): string {
  const A = a === "" ? [] : a.replace(/\n$/, "").split("\n"), B = b.replace(/\n$/, "").split("\n");
  const n = A.length, m = B.length;
  const L = Array.from({ length: n + 1 }, () => new Int32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const ops: [string, string][] = [];
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && A[i] === B[j]) { ops.push([" ", A[i]]); i++; j++; }
    else if (i < n && (j >= m || L[i + 1][j] >= L[i][j + 1])) { ops.push(["-", A[i]]); i++; }
    else { ops.push(["+", B[j]]); j++; }
  }
  const near = ops.map((_, k) => ops.slice(Math.max(0, k - 3), k + 4).some((o) => o[0] !== " "));
  const outL: string[] = [];
  ops.forEach((o, k) => { if (near[k]) outL.push(`${o[0]} ${redact(o[1])}`); else if (near[k - 1]) outL.push("  …"); });
  return outL.join("\n");
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export interface RulePlan {
  rule: string | null; why: string | null; target: Target; file: string; exists: boolean; already: boolean;
  diff: string; before_sha: string; after: string; writable: boolean; write_why: string | null;
}

/** The rule, its target file and the diff of adding it. Reads the target file; writes nothing. */
export function planRule(db: Database, r: Row, target: Target, claudeDir = CONFIG.claudeDir): RulePlan {
  const x = exactRule(r);
  const file = targetFile(r, target, claudeDir);
  const exists = existsSync(file);
  const before = exists ? readFileSync(file, "utf8") : "";
  let obj: any = {};
  let bad: string | null = null;
  if (before.trim()) {
    try { obj = JSON.parse(before); } catch { bad = "the settings file is not valid JSON"; }
    if (!bad && (!obj || typeof obj !== "object" || Array.isArray(obj))) bad = "the settings file is not a JSON object";
  }
  const rule = "rule" in x ? x.rule : null;
  const allow: unknown = obj?.permissions?.allow;
  if (!bad && allow !== undefined && !Array.isArray(allow)) bad = "permissions.allow in the file is not a list";
  const already = !!rule && Array.isArray(allow) && allow.includes(rule);
  let after = before;
  if (rule && !bad && !already) {
    const next = { ...obj, permissions: { ...(obj.permissions ?? {}), allow: [...((allow as string[] | undefined) ?? []), rule] } };
    after = `${JSON.stringify(next, null, 2)}\n`;
  }
  const on = getSetting<boolean>(db, "denials.allow_rule_writes") === true;
  const write_why = !rule ? ("why" in x ? x.why : "no rule") : bad ? bad : already ? "the rule is already in this file"
    : r.risk ? `high risk (${r.risk.replace(/,/g, ", ")}): allow rules are copy only` : !on ? "rule writes are off (Settings → Agents → denials.allow_rule_writes)" : null;
  return { rule, why: "why" in x ? x.why : bad, target, file, exists, already, diff: rule && !bad && !already ? lineDiff(before, after) : "", before_sha: sha(before), after, writable: !write_why, write_why };
}

/** Add exactly one rule to the target file, after a backup. Only with the setting on, never for high risk. */
export function writeRule(db: Database, ctx: Ctx, id: number, target: Target, beforeSha: string, claudeDir = CONFIG.claudeDir, stamp = new Date()) {
  const r = getRow(db, id);
  const p = planRule(db, r, target, claudeDir);
  if (!p.writable) throw new BoardError(p.write_why ?? "can't write this rule", "forbidden", "copy the rule and add it yourself (or with /permissions)");
  if (p.before_sha !== beforeSha) throw new BoardError("the settings file changed since the diff was shown", "conflict", "review the new diff and confirm again");
  let backup: string | null = null;
  if (p.exists) {
    backup = `${p.file}.bak-${stamp.toISOString().replace(/[:.]/g, "-")}`;
    copyFileSync(p.file, backup);
  } else mkdirSync(dirname(p.file), { recursive: true });
  writeFileSync(p.file, p.after);
  setState(db, id, "rule_written");
  logEvent(db, ctx, {}, `denial #${id} rule written: ${clip(p.rule!, 300)} → ${p.file}${backup ? ` (backup ${backup.slice(p.file.length)})` : " (new file)"}`);
  return { rule: p.rule, file: p.file, backup, diff: p.diff };
}

// ---- human-only actions (HTTP only; no registry op) ----

function setState(db: Database, id: number, state: (typeof STATES)[number]) {
  db.run("UPDATE denials SET state = ?, state_at = unixepoch() WHERE id = ?", [state, id]);
}

/** A high-risk row needs the person to confirm its risk by name (the second confirmation). */
function needRisk(r: Row, confirm: unknown) {
  if (r.risk && confirm !== r.risk) throw new BoardError(`high risk (${r.risk.replace(/,/g, ", ")}): confirm the risk by name first`, "conflict", "confirm the second prompt on the Denied page");
}

const logLine = (r: Row) => clip(`${r.tool} ${approveText(r)}`.replace(/\s+/g, " "), 300);

/** Seams for tests: the pane paste and the server-side clipboard. */
export const deps = {
  paste: (surface: string, text: string) => pasteAndFocus(surface, text),
  copy: async (text: string) => {
    const p = Bun.spawn(["/usr/bin/pbcopy"], { stdin: "pipe" });
    p.stdin.write(text);
    p.stdin.end();
    return (await p.exited) === 0;
  },
};

/** One click from the page: no risk confirmation (the person still presses Enter in the pane). */
export async function sendToPane(db: Database, ctx: Ctx, id: number, _confirmRisk?: unknown) {
  const r = getRow(db, id);
  if (r.redacted) throw new BoardError("this call holds a credential the board never stores, so it can't be pasted as it was", "forbidden", "run it by hand");
  if (!r.pane) throw new BoardError("no pane is known for this session", "not_found", "copy it instead");
  // Only the pane running this very session: a pane reusing the name runs another session.
  const surface = db.query<{ surface: string }, [string, string]>("SELECT surface FROM panes WHERE name = ? AND session_id = ? AND state != 'gone'").get(r.pane, r.session_id)?.surface;
  if (!surface) throw new BoardError(`the session that was denied has ended${db.query("SELECT 1 FROM panes WHERE name = ? AND state != 'gone'").get(r.pane) ? `; pane ${r.pane} now runs another session` : ""}`, "not_found", "copy it instead");
  const text = `Approved by the owner: ${approveText(r)}`;
  // Paste first, then focus the pane (even when the paste is refused), so the person lands there.
  const { sent, focused, why } = await deps.paste(surface, text);
  if (!sent) {
    const copied = await deps.copy(text);
    logEvent(db, ctx, {}, `denial #${id} send refused by ${r.pane} (composer busy); ${copied ? "copied to the clipboard" : "copy failed"}`);
    return { sent: false, copied, focused, pane: r.pane, text, message: `${r.pane}'s composer is busy: the text is on your clipboard${focused ? " and the pane is focused" : `; couldn't focus ${r.pane}: ${why}`}` };
  }
  setState(db, id, "sent");
  logEvent(db, ctx, {}, `denial #${id} send: ${logLine(r)} → pane ${r.pane}`);
  return { sent: true, focused, pane: r.pane, text, message: focused ? `pasted into ${r.pane} and focused it: press Enter there` : `pasted into ${r.pane}, but couldn't focus ${r.pane}: ${why}` };
}

export async function copyDenial(db: Database, ctx: Ctx, id: number, confirmRisk?: unknown, serverClipboard = false) {
  const r = getRow(db, id);
  needRisk(r, confirmRisk);
  const text = approveText(r);
  if (serverClipboard && !(await deps.copy(text))) throw new BoardError("clipboard copy failed", "conflict", "select the text and copy it");
  setState(db, id, "copied");
  logEvent(db, ctx, {}, `denial #${id} copy: ${logLine(r)} → clipboard`);
  return { text };
}

export function copyRule(db: Database, ctx: Ctx, id: number, target: Target, confirmRisk?: unknown) {
  const r = getRow(db, id);
  needRisk(r, confirmRisk);
  const p = planRule(db, r, target);
  if (!p.rule) throw new BoardError(p.why ?? "no exact rule", "invalid", "send or copy the call instead");
  setState(db, id, "rule_copied");
  logEvent(db, ctx, {}, `denial #${id} rule copied: ${clip(p.rule, 300)} → ${p.file}`);
  return { rule: p.rule, file: p.file };
}

export function dismiss(db: Database, ctx: Ctx, id: number) {
  const r = getRow(db, id);
  setState(db, id, "dismissed");
  logEvent(db, ctx, {}, `denial #${id} dismiss: ${logLine(r)} → hidden`);
  return { dismissed: true };
}

// ---- registry (read-only) ----

const S = (description: string, e?: string[]) => ({ type: "string" as const, description, ...(e ? { enum: e } : {}) });

export const COMMANDS: Command[] = [
  {
    name: "denials.list", tool: "board_denials_list",
    summary: "Tool calls your agents were denied (classifier, the person's no, or a hook), redacted, newest first; identical retries collapse with a count. Read-only: approving is the person's, on the Denied page.",
    props: {
      pane: S("only this pane (\"other\" = no known pane)"), tool: S("only this tool, e.g. Bash"), since: S("window: 30m, 24h, 7d, epoch seconds or a date"),
      risk: S("only this risk (any = every high-risk row, none = no risk)", [...RISKS, "any", "none"]), state: S("only this state (default: all but dismissed)", [...STATES, "all"]),
      limit: { type: "integer", description: "max rows (default 200)" },
    },
    run: (db, a) => { const scan = refresh(db); return { ...listDenials(db, a), scan_ms: scan.ms }; },
  },
  {
    name: "denials.show", tool: "board_denials_show", summary: "One denied tool call: redacted input, reason, risk, retries, whether it later succeeded, and the exact allow rule (if one exists).",
    props: { id: { type: "integer", description: "denial id (from chaos denials)" } }, required: ["id"], positional: ["id"],
    run: (db, a) => { refresh(db); return showDenial(db, a.id); },
  },
];

// ---- HTTP ----

let lastScan = 0;
const forbidden = () => Response.json({ error: "human only: approving, copying, rules and dismissing happen on the Denied page in the browser; agents must not approve themselves", code: "forbidden" }, { status: 403 });

export async function handle(db: Database, url: URL, req: Request): Promise<Response | null> {
  const p = url.pathname;
  if (p !== "/api/denials" && !p.startsWith("/api/denials/")) return null;
  try {
    if (p === "/api/denials" && req.method === "GET") {
      if (Date.now() - lastScan > 10_000) { refresh(db); lastScan = Date.now(); }
      if (url.searchParams.get("count")) return Response.json(counts(db));
      const q = (k: string) => url.searchParams.get(k) || undefined;
      return Response.json({ ...listDenials(db, { pane: q("pane"), tool: q("tool"), since: q("since"), risk: q("risk"), state: q("state") }), allow_rule_writes: getSetting(db, "denials.allow_rule_writes") });
    }
    if (req.method !== "POST") return Response.json({ error: "not found" }, { status: 404 });
    if (!fromBrowserUi(req)) return forbidden();
    const ctx: Ctx = { actor: "ui", role: "owner", browser: true };
    const a = (await req.json().catch(() => ({}))) as { id?: unknown; target?: unknown; action?: unknown; before_sha?: unknown; confirm_risk?: unknown; pbcopy?: unknown };
    if (typeof a.id !== "number" || !Number.isInteger(a.id)) return Response.json({ error: "one denial id per call (there is no bulk path)", code: "invalid" }, { status: 400 });
    const target: Target = a.target === "user" ? "user" : "project";
    const ok = (v: unknown) => Response.json({ ok: true, ...(v as object) });
    if (p === "/api/denials/send") return ok(await sendToPane(db, ctx, a.id, a.confirm_risk));
    if (p === "/api/denials/copy") return ok(await copyDenial(db, ctx, a.id, a.confirm_risk, a.pbcopy === true));
    if (p === "/api/denials/dismiss") return ok(dismiss(db, ctx, a.id));
    if (p === "/api/denials/rule") {
      if (a.action === "copy") return ok(copyRule(db, ctx, a.id, target, a.confirm_risk));
      if (a.action === "write") return ok(writeRule(db, ctx, a.id, target, String(a.before_sha ?? "")));
      const { after: _after, ...plan } = planRule(db, getRow(db, a.id), target);
      return ok(plan);
    }
  } catch (e) {
    if (e instanceof BoardError) return Response.json({ error: e.message, code: e.code, fix: e.fix }, { status: e.code === "forbidden" ? 403 : e.code === "not_found" ? 404 : e.code === "conflict" ? 409 : 400 });
    return Response.json({ error: String((e as Error)?.message ?? e) }, { status: 500 });
  }
  return Response.json({ error: "not found" }, { status: 404 });
}
