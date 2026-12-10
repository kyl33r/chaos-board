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
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { createHash } from "node:crypto";
import type { Command } from "./api";
import { CONFIG } from "./config";
import { BoardError, logEvent, type Ctx } from "./store";
import { EMPTY, FILTER_PROPS, fromFlags, keep, paneFacts, type FilterState } from "./filter";
import { redact } from "./prompt";
import { valueReason } from "./secrets";
import { getSetting } from "./settings";
import { mapSessions, ensureSchema as statsSchema, transcripts } from "./stats";
import { liveSessions } from "./importer";
import { pasteTo } from "./jump";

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
export const STATES = ["new", "sent", "copied", "dismissed", "closed", "resolved", "stale"] as const;
// closed and resolved are set by the system, never by a person or an agent (sweep below): closed = the
// session that was denied has ended (its pane exited or closed, or another session now runs in it);
// resolved = an identical call in that session succeeded later. Both are hidden by default.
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
  if (!db.query<{ name: string }, []>("PRAGMA table_info(denials)").all().some((c) => c.name === "shape")) {
    db.exec("ALTER TABLE denials ADD COLUMN shape TEXT NOT NULL DEFAULT ''");
    for (const r of db.query<{ id: number; tool: string; command: string; path: string; args: string }, []>("SELECT id, tool, command, path, args FROM denials").all())
      db.run("UPDATE denials SET shape = ? WHERE id = ?", [shapeHash(r.tool, r.tool === "Bash" ? r.command.trim().replace(/\s+/g, " ") : r.path || r.args), r.id]);
  }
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

export interface Described { command: string; description: string; path: string; diff: string; args: string; redacted: boolean; hash: string; norm: string; shape: string }

/** One tool call → its redacted display fields and the hash of its normalised input (same tool + same hash = an identical call). */
/**
 * A call's shape: its normalized text with the specifics replaced by typed placeholders (URLs, quoted
 * text, UUIDs, shas, MR/PR numbers, paths, numbers), so "git push origin fix-123" and "git push origin
 * fix-456" share one. Used to see that a denied call later succeeded in another form, and by the denial
 * patterns.
 */
export function shapeOf(tool: string, text: string): string {
  const s = String(text ?? "")
    .replace(/https?:\/\/\S+/g, "<url>")
    .replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, "<str>")
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
    .replace(/\b[0-9a-f]{7,40}\b(?=[^0-9a-z]|$)/g, (m) => (/[a-f]/.test(m) && /\d/.test(m) ? "<sha>" : m))
    .replace(/[!#]\d+\b/g, "<mr>")
    .replace(/(?:~|\.{0,2})?\/[\w.@~+-]+(?:\/[\w.@~+-]*)*/g, "<path>")
    .replace(/\b\d+(?:\.\d+)*\b/g, "<n>")
    .replace(/\s+/g, " ").trim();
  return `${tool}\0${s}`;
}
const shapeHash = (tool: string, text: string) => createHash("sha256").update(shapeOf(tool, text)).digest("hex").slice(0, 32);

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
    shape: shapeHash(tool, tool === "Bash" ? norm : path || norm),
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
  const upsert = db.query(`INSERT INTO denials (session_id, agent_id, tool, kind, reason, command, description, path, diff, args, redacted, risk, hash, cwd, first_at, last_at, shape)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(session_id, tool, hash) DO UPDATE SET
    count = count + 1, last_at = MAX(last_at, excluded.last_at), kind = excluded.kind, reason = excluded.reason, shape = excluded.shape`);
  // Later success: the identical call, or one of the same shape (another id, sha, path or number).
  const succeeded = db.query("UPDATE denials SET succeeded_later = 1 WHERE session_id = ? AND tool = ? AND (hash = ? OR shape = ?) AND first_at <= ?");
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
        if (!kind) { writes.push(() => succeeded.run(sid, use.name, d.hash, d.shape, t)); continue; }
        const risk = classifyRisk(use.name, use.input).join(",");
        const reason = reasonOf(kind, resultText(b.content));
        open.add(sid);
        found++;
        writes.push(() => upsert.run(sid, agent, use.name, kind, reason, d.command, d.description, d.path, d.diff, d.args, d.redacted ? 1 : 0, risk, d.hash, redact(use.cwd), t, t, d.shape));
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

// The pane for a session: the live row first (a resumed session may also sit on an old, gone row).
const PANE = `COALESCE((SELECT p.name FROM panes p WHERE p.session_id = d.session_id ORDER BY (p.state = 'gone'), p.seen_at DESC LIMIT 1),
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

export interface ListFilter { tool?: string; state?: string; include_closed?: boolean; limit?: number }

/**
 * The system rules, applied on read (idempotent; no timer): new rows whose session ended become closed
 * (after a short grace, so a just-started session can be mapped), closed rows whose session runs again
 * reopen, and new rows that later succeeded become resolved after denials.resolve_after_minutes. Each
 * sweep that changes something logs one event with actor "system".
 */
export function sweep(db: Database, now = Math.floor(Date.now() / 1000)) {
  ensureSchema(db);
  statsSchema(db);
  const mins = Number(getSetting(db, "denials.resolve_after_minutes")) || 30;
  const ids = (sql: string, ...args: number[]) => db.query<{ id: number }, number[]>(sql).all(...args).map((r) => r.id);
  // Every open state: a sent or copied row whose call later went through (any form) is done with too.
  const resolved = ids(`SELECT id FROM denials d WHERE state IN ('new', 'sent', 'copied') AND succeeded_later = 1 AND last_at <= ?`, now - mins * 60);
  // Every open state (new, sent, copied): an approval nobody could act on is no longer open.
  const closed = ids(`SELECT id FROM denials d WHERE state IN ('new', 'sent', 'copied') AND NOT ${LIVE} AND last_at <= ?`, now - 600);
  // Stale: open and older than denials.stale_after_hours, handled another way by now.
  const staleH = Number(getSetting(db, "denials.stale_after_hours")) || 24;
  const stale = ids(`SELECT id FROM denials d WHERE state IN ('new', 'sent', 'copied') AND last_at <= ?`, now - staleH * 3600);
  const reopened = ids(`SELECT id FROM denials d WHERE state = 'closed' AND ${LIVE}`);
  const SYS: Ctx = { actor: "system", role: "import", reason: "cleanup rule" };
  const list = (xs: number[]) => xs.slice(0, 20).map((x) => `#${x}`).join(" ") + (xs.length > 20 ? ` … (+${xs.length - 20})` : "");
  const set = (xs: number[], state: string) => { for (const id of xs) db.run("UPDATE denials SET state = ?, state_at = ? WHERE id = ?", [state, now, id]); };
  db.transaction(() => {
    set(resolved, "resolved");
    set(closed.filter((x) => !resolved.includes(x)), "closed");
    set(reopened, "new");
    const st = stale.filter((x) => !resolved.includes(x) && !closed.includes(x));
    set(st, "stale");
    if (st.length) logEvent(db, SYS, {}, `denials stale by system: ${st.length} (older than ${staleH} h, still open): ${list(st)}`);
    if (resolved.length) logEvent(db, SYS, {}, `denials resolved by system: ${resolved.length} (an identical call succeeded later): ${list(resolved)}`);
    const c = closed.filter((x) => !resolved.includes(x));
    if (c.length) logEvent(db, SYS, {}, `denials closed by system: ${c.length} (their session ended): ${list(c)}`);
    if (reopened.length) logEvent(db, SYS, {}, `denials reopened by system: ${reopened.length} (their session runs again): ${list(reopened)}`);
  })();
  return { resolved: resolved.length, closed: closed.length, reopened: reopened.length, stale: stale.length };
}

/**
 * Denied calls by this page's own controls (tool, state, show closed), enriched with the facts the shared
 * filter needs (pane tags and states). The shared filters (pane, tags, time, risk, text) are the filter
 * module's: the op applies them with fromFlags, the page through public/filterbar.js.
 */
export function listDenials(db: Database, f: ListFilter = {}, filter: FilterState = EMPTY) {
  sweep(db);
  const where: string[] = [], args: (string | number)[] = [];
  if (f.tool) { where.push("d.tool = ?"); args.push(f.tool); }
  if (f.state && f.state !== "all") { where.push("d.state = ?"); args.push(f.state); }
  else if (!f.state) where.push(f.include_closed ? "d.state NOT IN ('dismissed', 'resolved', 'stale')" : "d.state NOT IN ('dismissed', 'resolved', 'closed', 'stale')");
  const pf = paneFacts(db);
  const all = db.query<Row, any[]>(`${SELECT}${where.length ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY d.last_at DESC, d.id DESC`).all(...args).map((r) => ({ ...out(r), ...pf(r.pane) }));
  const rows = keep("denials", all, filter);
  return { denials: rows.slice(0, f.limit ?? 200), total: rows.length, counts: counts(db) };
}

export function counts(db: Database) {
  sweep(db);
  const c = db.query<{ n: number; risky: number }, []>("SELECT COUNT(*) n, COALESCE(SUM(risk != ''), 0) risky FROM denials WHERE state = 'new'").get()!;
  return { new: c.n, new_risky: c.risky };
}

export function showDenial(db: Database, id: number) {
  const r = getRow(db, id);
  return { ...out(r), approve_text: approveText(r) };
}

/** One stored row by id (for tests). */
export const denialRow = getRow;

/** What "Send to pane" and "Copy" carry: the exact command, or the action for a file or other tool. */
export function approveText(r: Pick<Row, "tool" | "command" | "path" | "args">): string {
  if (r.tool === "Bash") return r.command;
  if (r.path) return `${r.tool} ${r.path} (the change you proposed)`;
  return `${r.tool} ${r.args}`;
}

function setState(db: Database, id: number, state: (typeof STATES)[number]) {
  db.run("UPDATE denials SET state = ?, state_at = unixepoch() WHERE id = ?", [state, id]);
}


const logLine = (r: Row) => clip(`${r.tool} ${approveText(r)}`.replace(/\s+/g, " "), 300);

/** Seams for tests: the pane paste and the server-side clipboard. */
export const deps = {
  paste: async (surface: string, text: string) => ({ sent: await pasteTo(surface, text), focused: null as string | null, why: undefined as string | undefined }), // paste stays on the board
  copy: async (text: string) => {
    const p = Bun.spawn(["/usr/bin/pbcopy"], { stdin: "pipe" });
    p.stdin.write(text);
    p.stdin.end();
    return (await p.exited) === 0;
  },
};

/** One click from the page, no confirmation (the person still presses Enter in the pane). */
/** Send to pane: paste the approval (approvals.submit_text, never the command) into the denied session's pane. */
export async function sendToPane(db: Database, ctx: Ctx, id: number, text = String(getSetting(db, "approvals.submit_text") || "approve, go with recommended")) {
  const r = getRow(db, id);
  if (r.redacted) throw new BoardError("this call holds a credential the board never stores, so it can't be pasted as it was", "forbidden", "run it by hand");
  if (!r.pane) throw new BoardError("no pane is known for this session", "not_found", "copy it instead");
  // Only the pane running this very session: a pane reusing the name runs another session.
  const surface = db.query<{ surface: string }, [string, string]>("SELECT surface FROM panes WHERE name = ? AND session_id = ? AND state != 'gone'").get(r.pane, r.session_id)?.surface;
  if (!surface) throw new BoardError(`the session that was denied has ended${db.query("SELECT 1 FROM panes WHERE name = ? AND state != 'gone'").get(r.pane) ? `; pane ${r.pane} now runs another session` : ""}`, "not_found", "copy it instead");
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

export async function copyDenial(db: Database, ctx: Ctx, id: number, serverClipboard = false) {
  const r = getRow(db, id);
  const text = approveText(r);
  if (serverClipboard && !(await deps.copy(text))) throw new BoardError("clipboard copy failed", "conflict", "select the text and copy it");
  setState(db, id, "copied");
  logEvent(db, ctx, {}, `denial #${id} copy: ${logLine(r)} → clipboard`);
  return { text };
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
      ...FILTER_PROPS, tool: S("only this tool, e.g. Bash"), state: S("only this state (default: all but dismissed, closed and resolved)", [...STATES, "all"]),
      include_closed: { type: "boolean", description: "also list rows whose session ended (state closed)" },
      limit: { type: "integer", description: "max rows (default 200)" },
    },
    run: (db, a) => { const scan = refresh(db); return { ...listDenials(db, a, fromFlags(a)), scan_ms: scan.ms }; },
  },
  {
    name: "denials.show", tool: "board_denials_show", summary: "One denied tool call: redacted input, reason, risk, retries, whether it later succeeded, and the exact text Send to pane and Copy carry.",
    props: { id: { type: "integer", description: "denial id (from chaos denials)" } }, required: ["id"], positional: ["id"],
    run: (db, a) => { refresh(db); return showDenial(db, a.id); },
  },
];

// ---- HTTP ----

let lastScan = 0;
/** Set by the action registry: each row's actions and whether they can run now. */
export const rowHooks = { decorate: (_db: Database, rows: any[]) => rows };

export async function handle(db: Database, url: URL, req: Request): Promise<Response | null> {
  const p = url.pathname;
  if (p !== "/api/denials" && !p.startsWith("/api/denials/")) return null;
  try {
    if (p === "/api/denials" && req.method === "GET") {
      if (Date.now() - lastScan > 10_000) { refresh(db); lastScan = Date.now(); }
      if (url.searchParams.get("count")) return Response.json(counts(db));
      const q = (k: string) => url.searchParams.get(k) || undefined;
      // Unfiltered by the shared filters (the page hands the rows to the filter module); each row carries
      // its pane actions' availability from the action registry (actions.ts sets rowHooks.decorate).
      const l = listDenials(db, { tool: q("tool"), state: q("state"), include_closed: q("closed") === "1", limit: 5000 });
      return Response.json({ ...l, denials: rowHooks.decorate(db, l.denials) });
    }
    return null; // acting on a denial (send, copy, approve, dismiss) is POST /api/act (actions.ts)
  } catch (e) {
    if (e instanceof BoardError) return Response.json({ error: e.message, code: e.code, fix: e.fix }, { status: e.code === "forbidden" ? 403 : e.code === "not_found" ? 404 : e.code === "conflict" ? 409 : 400 });
    return Response.json({ error: String((e as Error)?.message ?? e) }, { status: 500 });
  }
  return Response.json({ error: "not found" }, { status: 404 });
}
