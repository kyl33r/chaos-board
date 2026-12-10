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
};

export interface Target { pane: string; session_id: string | null }

/** Can a reply be submitted into this pane now? { ok } or { ok: false, why } (shown on the disabled button). */
export function replyCheck(db: Database, t: Target): { ok: true; surface: string } | { ok: false; why: string } {
  const p = db.query<{ surface: string; session_id: string | null; pid: number | null; state: string }, [string]>(
    "SELECT surface, session_id, pid, state FROM panes WHERE name = ? AND state != 'gone'").get(t.pane);
  if (!p) return { ok: false, why: `${t.pane} is not live` };
  if (t.session_id && p.session_id !== t.session_id) return { ok: false, why: `the session this is about has ended; ${t.pane} now runs another session` };
  const status = (p.pid ? deps.status(p.pid) : null) ?? p.state;
  if (status === "waiting") return { ok: false, why: `a dialog is open in ${t.pane}: answer it there` };
  if (status === "busy" || status === "shell") return { ok: false, why: `${t.pane} is busy (${status === "shell" ? "running a command" : "mid-turn"}): wait until it stops` };
  if (status !== "idle") return { ok: false, why: `${t.pane} isn't at its prompt (${status})` };
  return { ok: true, surface: p.surface };
}

/** Paste, then Enter, into exactly that session's pane; refuses (no Enter) under every rule above. */
export async function submitReply(db: Database, ctx: Ctx, t: Target, text: string, what: string) {
  const clean = String(text ?? "").replace(/\r?\n+$/, "");
  if (!clean.trim()) throw new BoardError("nothing to submit", "invalid", "type a reply first");
  if (clean.length > 4000) throw new BoardError("a quick reply is at most 4000 characters", "invalid", "shorten it, or paste it by hand");
  const c = replyCheck(db, t);
  if (!c.ok) throw new BoardError(c.why, "conflict", "open the pane and answer there");
  if (!(await deps.paste(c.surface, clean))) throw new BoardError(`${t.pane}'s composer refused the paste (a draft or a dialog is open): nothing was submitted`, "conflict", "open the pane and answer there");
  if (!(await deps.enter(c.surface))) throw new BoardError(`pasted into ${t.pane}, but Enter failed: press it there`, "conflict", "open the pane");
  const focus = getSetting<boolean>(db, "needs.focus_after_submit") === true ? await deps.focus(c.surface) : null;
  logEvent(db, ctx, {}, `${what} submitted to ${t.pane}: ${clean.replace(/\s+/g, " ").slice(0, 300)}`);
  return { submitted: true, pane: t.pane, text: clean, focused: focus?.focused ?? null };
}

/** The quick-reply buttons from the needs.quick_replies setting: "Label=text" entries. */
export function quickReplies(db: Database): { label: string; text: string }[] {
  return ((getSetting<string[]>(db, "needs.quick_replies") ?? []) as string[]).map((e) => {
    const i = e.indexOf("=");
    return i > 0 ? { label: e.slice(0, i).trim(), text: e.slice(i + 1).trim() } : { label: e.trim(), text: e.trim() };
  }).filter((q) => q.label && q.text);
}

