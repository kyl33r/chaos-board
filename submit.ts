// Submitting a reply into a pane (paste, then Enter) and the checks that make it safe. Used by the
// human-only endpoints in reply.ts and by the pages' rows (a disabled button says why). See reply.ts.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { CONFIG } from "./config";
import { BoardError, logEvent, type Ctx } from "./store";
import { getSetting } from "./settings";
import { cmux, focusSurface, pasteTo } from "./jump";

/** Seams for tests: the session status, the paste, the Enter, the focus. */
export const deps = {
  status: (pid: number): string | null => {
    const f = `${CONFIG.claudeDir}/sessions/${pid}.json`;
    try { return existsSync(f) ? String(JSON.parse(readFileSync(f, "utf8")).status ?? "") || null : null; } catch { return null; }
  },
  paste: (surface: string, text: string) => pasteTo(surface, text),
  enter: (surface: string) => cmux.run(["cmux", "send-key", "--surface", surface, "enter"]),
  focus: (surface: string) => focusSurface(surface),
  /** A pane moved to another machine: paste-and-Enter through its session host (pane-move.ts), or null when it's here. */
  remote: (db: Database, pane: string): ((text: string) => Promise<boolean>) | null => (require("./pane-move") as typeof import("./pane-move")).remoteSender(db, pane),
};

export interface Target { pane: string; session_id: string | null }

/** Can a reply be submitted into this pane now? { ok } or { ok: false, why } (shown on the disabled button). */
/**
 * Can a reply be submitted into this pane now?
 *   waiting on the owner (a dialog, question card or permission prompt): no, answer it there (lock);
 *   busy (mid-turn, or running a command): yes, Claude queues typed input natively (busy: true);
 *   idle at its prompt: yes.
 * A draft in the composer shows up when cmux refuses the paste (submitReply).
 */
export function replyCheck(db: Database, t: Target): { ok: true; surface: string; busy: boolean; session: string | null } | { ok: false; why: string; lock?: boolean } {
  const p = db.query<{ surface: string; session_id: string | null; pid: number | null; state: string }, [string]>(
    "SELECT surface, session_id, pid, state FROM panes WHERE name = ? AND state != 'gone'").get(t.pane);
  if (!p) return { ok: false, why: `${t.pane} is not live` };
  const mid = (require("./pane-move") as typeof import("./pane-move")).midMove(db, t.pane);
  if (mid) return { ok: false, why: `${t.pane} is moving to ${mid.machine} (${mid.step}): send it once the move is done` };
  if (t.session_id && p.session_id !== t.session_id) return { ok: false, why: `the session this is about has ended; ${t.pane} now runs another session` };
  const status = (p.pid ? deps.status(p.pid) : null) ?? p.state;
  if (status === "waiting") return { ok: false, lock: true, why: `${t.pane} is waiting on you: answer it there` };
  if (status === "busy" || status === "shell") return { ok: true, surface: p.surface, busy: true, session: p.session_id };
  if (status !== "idle") return { ok: false, why: `${t.pane} isn't at its prompt (${status})` };
  return { ok: true, surface: p.surface, busy: false, session: p.session_id };
}

// ---- the board's queue: a submit cmux refused while the pane was busy, delivered once it's idle ----

export function ensureQueue(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS queued_submissions (id INTEGER PRIMARY KEY, session_id TEXT NOT NULL, pane TEXT NOT NULL, text TEXT NOT NULL,
    source TEXT NOT NULL, created_at INTEGER NOT NULL DEFAULT (unixepoch()), delivered_at INTEGER, dropped_at INTEGER, note TEXT NOT NULL DEFAULT '')`);
}

/** Pending board-queued submissions for a source row ("item:12", "denial:5", "pane:x"). */
export function queuedFor(db: Database, source: string): { id: number; pane: string; text: string; created_at: number }[] {
  ensureQueue(db);
  return db.query<{ id: number; pane: string; text: string; created_at: number }, [string]>(
    "SELECT id, pane, text, created_at FROM queued_submissions WHERE source = ? AND delivered_at IS NULL AND dropped_at IS NULL ORDER BY id").all(source);
}

export function cancelQueued(db: Database, ctx: Ctx, source: string) {
  ensureQueue(db);
  const r = db.run("UPDATE queued_submissions SET dropped_at = unixepoch(), note = 'cancelled' WHERE source = ? AND delivered_at IS NULL AND dropped_at IS NULL", [source]);
  if (r.changes) logEvent(db, ctx, {}, `queued submission cancelled (${source})`);
  return { cancelled: r.changes };
}

/**
 * Deliver queued submissions (from the pane sync): per pane, FIFO, one per tick, only while that very
 * session is idle at its prompt; a submission whose session ended is dropped with a note.
 */
export async function deliverQueued(db: Database) {
  ensureQueue(db);
  const pending = db.query<{ id: number; session_id: string; pane: string; text: string; source: string }, []>(
    "SELECT id, session_id, pane, text, source FROM queued_submissions WHERE delivered_at IS NULL AND dropped_at IS NULL ORDER BY id").all();
  const SYS: Ctx = { actor: "system", role: "import", reason: "queued submission" };
  const done = new Set<string>();
  for (const q of pending) {
    if (done.has(q.session_id)) continue; // one per pane per tick, oldest first
    done.add(q.session_id);
    const p = db.query<{ name: string; surface: string; pid: number | null; state: string }, [string]>("SELECT name, surface, pid, state FROM panes WHERE session_id = ? AND state != 'gone'").get(q.session_id);
    if (!p) {
      db.run("UPDATE queued_submissions SET dropped_at = unixepoch(), note = ? WHERE id = ?", [`dropped: the session ended before it was delivered`, q.id]);
      logEvent(db, SYS, {}, `queued submission for ${q.pane} dropped: the session ended (${q.source})`);
      continue;
    }
    const status = (p.pid ? deps.status(p.pid) : null) ?? p.state;
    if (status !== "idle") continue; // not at its prompt yet (busy, or waiting on the owner)
    const remote = deps.remote(db, p.name);
    if (remote) { if (!(await remote(q.text))) continue; }
    else {
      if (!(await deps.paste(p.surface, q.text))) continue; // a draft: try again next tick
      if (!(await deps.enter(p.surface))) continue;
    }
    db.run("UPDATE queued_submissions SET delivered_at = unixepoch() WHERE id = ?", [q.id]);
    logEvent(db, SYS, {}, `queued submission delivered to ${p.name} (${q.source}): ${q.text.replace(/\s+/g, " ").slice(0, 200)}`);
  }
}

/**
 * Submit into exactly that session's pane: paste, then Enter. Busy: Claude queues it natively ("queued
 * in <pane>"); if cmux refuses the paste while busy, the board queues it for the next idle; refused
 * while idle means a draft sits in the composer: nothing is sent. Waiting on the owner: refused.
 */
export async function submitReply(db: Database, ctx: Ctx, t: Target, text: string, what: string, source = "") {
  const clean = String(text ?? "").replace(/\r?\n+$/, "");
  if (!clean.trim()) throw new BoardError("nothing to submit", "invalid", "type a reply first");
  if (clean.length > 4000) throw new BoardError("a quick reply is at most 4000 characters", "invalid", "shorten it, or paste it by hand");
  const c = replyCheck(db, t);
  if (!c.ok) throw new BoardError(c.why, "conflict", "open the pane and answer there");
  const remote = deps.remote(db, t.pane);
  if (remote) {
    if (!(await remote(clean))) throw new BoardError(`${t.pane} runs on another machine and the send there failed`, "conflict", `chaos move status ${t.pane}; chaos move attach ${t.pane}`);
    logEvent(db, ctx, {}, `${what} submitted to ${t.pane} (on another machine): ${clean.replace(/\s+/g, " ").slice(0, 300)}`);
    return { submitted: true, queued: c.busy ? "pane" : null, pane: t.pane, text: clean, focused: null };
  }
  if (!(await deps.paste(c.surface, clean))) {
    if (!c.busy || !c.session) throw new BoardError(`a draft is in ${t.pane}'s composer: nothing was sent`, "conflict", "open the pane: send or clear the draft there");
    ensureQueue(db);
    db.run("INSERT INTO queued_submissions (session_id, pane, text, source) VALUES (?, ?, ?, ?)", [c.session, t.pane, clean, source || what]);
    logEvent(db, ctx, {}, `${what} queued for ${t.pane} (busy; delivered when it's at its prompt): ${clean.replace(/\s+/g, " ").slice(0, 300)}`);
    return { submitted: false, queued: "board", pane: t.pane, text: clean, message: `queued for ${t.pane}: the board sends it when ${t.pane} is at its prompt` };
  }
  if (!(await deps.enter(c.surface))) throw new BoardError(`pasted into ${t.pane}, but Enter failed: press it there`, "conflict", "open the pane");
  const focus = getSetting<boolean>(db, "needs.focus_after_submit") === true ? await deps.focus(c.surface) : null;
  logEvent(db, ctx, {}, `${what} submitted to ${t.pane}${c.busy ? " (queued in the pane: it was busy)" : ""}: ${clean.replace(/\s+/g, " ").slice(0, 300)}`);
  return { submitted: true, queued: c.busy ? "pane" : null, pane: t.pane, text: clean, focused: focus?.focused ?? null, ...(c.busy ? { message: `queued in ${t.pane}: it runs after the current turn` } : {}) };
}
