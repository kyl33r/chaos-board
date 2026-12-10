// Quick replies: submit a reply straight into a pane that waits on the owner (paste, then Enter), from
// the Needs You page. Human only, like approvals: POST /api/needs/reply and /api/denials/approve, one
// target per call, gated by the page's nonce and same-origin; agents get 403 and there is no op.
//
// Safety: Enter is pressed only when
//   1. the pane runs the exact session the row is about (a pane reusing the name runs another session);
//   2. that session's own status (its sessions/<pid>.json, metadata only) is idle at its prompt. A
//      permission dialog, folder-trust prompt, menu or question card shows as "waiting", a turn in
//      progress as "busy": both refuse, because Enter there would pick an option for the owner;
//   3. the paste succeeded. cmux refuses a paste (without --force) when the composer already holds a
//      draft or a dialog is open, so Enter never lands on someone else's text.
// The board never reads a pane's screen.
import type { Database } from "bun:sqlite";
import { BoardError, type Ctx } from "./store";
import { fromBrowserUi } from "./gate";
import { denialRow, approveText } from "./denials";
import { submitReply } from "./submit";

const forbidden = () => Response.json({ error: "human only: replies are submitted from the Needs You page in the browser; agents must not answer for the owner", code: "forbidden" }, { status: 403 });

export async function handle(db: Database, url: URL, req: Request): Promise<Response | null> {
  const p = url.pathname;
  if (p !== "/api/needs/reply" && p !== "/api/denials/approve") return null;
  if (req.method !== "POST") return Response.json({ error: "not found" }, { status: 404 });
  if (!fromBrowserUi(req)) return forbidden();
  const ctx: Ctx = { actor: "ui", role: "owner", browser: true };
  const a = (await req.json().catch(() => ({}))) as { item?: unknown; pane?: unknown; text?: unknown; id?: unknown };
  try {
    if (p === "/api/denials/approve") {
      if (typeof a.id !== "number") return Response.json({ error: "one denial id per call", code: "invalid" }, { status: 400 });
      const r = denialRow(db, a.id);
      if (r.redacted) throw new BoardError("this call holds a credential the board never stores, so it can't be approved from here", "forbidden", "run it by hand");
      const pane = db.query<{ name: string }, [string]>("SELECT name FROM panes WHERE session_id = ? AND state != 'gone'").get(r.session_id)?.name;
      if (!pane) throw new BoardError("the session that was denied has ended", "not_found", "copy it instead");
      const out = await submitReply(db, ctx, { pane, session_id: r.session_id }, `Approved by the owner: ${approveText(r)}. Go ahead.`, `denial #${a.id} approve & continue`);
      db.run("UPDATE denials SET state = 'sent', state_at = unixepoch() WHERE id = ?", [a.id]);
      return Response.json({ ok: true, ...out });
    }
    // A choice: an item (its owner pane's current session) or a waiting pane.
    let pane: string | null = typeof a.pane === "string" ? a.pane : null;
    if (typeof a.item === "number") pane = db.query<{ owner_pane: string }, [number]>("SELECT owner_pane FROM items WHERE id = ? AND status = 'open'").get(a.item)?.owner_pane || null;
    if (!pane) return Response.json({ error: "no pane for this choice", code: "not_found" }, { status: 404 });
    const session = db.query<{ session_id: string | null }, [string]>("SELECT session_id FROM panes WHERE name = ? AND state != 'gone'").get(pane)?.session_id ?? null;
    return Response.json({ ok: true, ...(await submitReply(db, ctx, { pane, session_id: session }, String(a.text ?? ""), typeof a.item === "number" ? `reply to item #${a.item}` : "reply")) });
  } catch (e) {
    if (e instanceof BoardError) return Response.json({ error: e.message, code: e.code, fix: e.fix }, { status: e.code === "forbidden" ? 403 : e.code === "not_found" ? 404 : 409 });
    return Response.json({ error: String((e as Error)?.message ?? e) }, { status: 500 });
  }
}

export const COMMANDS = []; // no op: submitting a reply is the owner's, from the page
