// Approvals: the owner approves (or declines) a needs-you item's exact ask, for the master to act on.
// An approval records { item, ask_text, item_revision, actor, time } and binds to that ask and revision:
// editing the ask bumps the revision and voids it (store.ts itemUpdate), and the row needs the owner
// again. item done closes it (the master acted). Deciding is the owner's, in the browser (the action
// registry's approve / decline, human only); agents read `chaos approvals [--pending]`.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { BoardError, item, logEvent, type Ctx, type Item } from "./store";
import { askFor } from "./ask";

export type Decision = "approved" | "declined";

/** The open decision on an item's current ask (null when there is none, or it no longer matches). */
export function approvalOf(db: Database, i: Pick<Item, "id"> & { rev?: number }): { decision: Decision; at: number; actor: string; reason: string } | null {
  return db.query<{ decision: Decision; at: number; actor: string; reason: string }, [number, number]>(
    "SELECT decision, at, actor, reason FROM approvals WHERE item_id = ? AND item_rev = ? AND closed_at IS NULL AND void_at IS NULL ORDER BY id DESC LIMIT 1",
  ).get(i.id, i.rev ?? 1) ?? null;
}

/** Can the owner approve or decline this item now? */
export function decideCheck(db: Database, id: number): { ok: true } | { ok: false; why: string } {
  const i = item(db, id);
  if (i.status !== "open") return { ok: false, why: "it's done" };
  return { ok: true }; // ✓ on every open work item: its pane (or the master) hears "Approved: {what}"
}

/** Record the owner's decision on the item's current ask and revision (replacing an earlier open one). */
export function decide(db: Database, ctx: Ctx, id: number, decision: Decision, reason = "") {
  const c = decideCheck(db, id);
  if (!c.ok) throw new BoardError(`can't ${decision === "approved" ? "approve" : "decline"} #${id}: ${c.why}`, "conflict", "");
  const i = item(db, id);
  const ask = askFor(i) || i.title; // the exact ask, else the title
  db.run("UPDATE approvals SET void_at = unixepoch() WHERE item_id = ? AND closed_at IS NULL AND void_at IS NULL", [id]);
  const r = db.run("INSERT INTO approvals (item_id, decision, ask_text, item_rev, actor, reason) VALUES (?, ?, ?, ?, ?, ?)", [id, decision, ask, i.rev ?? 1, ctx.actor, String(reason ?? "").slice(0, 500)]);
  logEvent(db, ctx, { item: id, table: i.table_id }, `${decision}: ${ask}${reason ? ` (reason: ${reason})` : ""}`);
  return { approval: Number(r.lastInsertRowid), item: id, decision, ask_text: ask, item_revision: i.rev ?? 1 };
}

/** Where an approval went and how: the pane and session it was sent to may then close the item. */
export function recordDelivery(db: Database, approval: number, to: { pane: string; session_id?: string | null } | null, delivery: string) {
  db.run("UPDATE approvals SET sent_pane = ?, sent_session = ?, delivery = ?, sent_at = unixepoch() WHERE id = ?", [to?.pane ?? null, to?.session_id ?? null, delivery, approval]);
}

export function listApprovals(db: Database, pending = false) {
  const rows = db.query<{ id: number; item_id: number; decision: Decision; ask_text: string; item_rev: number; actor: string; at: number; reason: string; closed_at: number | null; void_at: number | null; title: string; rev: number; status: string; sent_pane: string | null; sent_session: string | null; delivery: string | null }, []>(
    `SELECT a.*, i.title, i.rev, i.status FROM approvals a JOIN items i ON i.id = a.item_id ORDER BY a.at DESC, a.id DESC LIMIT 500`).all();
  const out = rows.map((r) => ({
    item: r.item_id, title: r.title, decision: r.decision, ask_text: r.ask_text, item_revision: r.item_rev, actor: r.actor, at: r.at,
    reason: r.reason || null, sent_to: r.sent_pane, sent_session: r.sent_session, delivery: r.delivery, state: r.void_at ? "void" : r.closed_at ? "closed" : r.decision === "approved" ? "pending" : "declined",
  }));
  return pending ? out.filter((r) => r.state === "pending") : out;
}

export const COMMANDS: Command[] = [
  {
    name: "approvals", tool: "approvals",
    summary: "The owner's decisions on needs-you items' asks: approved (pending until you act), declined, closed (done) or void (the ask changed). --pending lists only what the owner approved and nobody acted on yet: your inbox. Each says where it was sent (sent_to, sent_session) and how (delivery). Act exactly on ask_text at item_revision, then chaos item report <id> \"<what I did>\" and chaos item done <id> \"<evidence>\": the pane it was sent to may close it while it's pending. Read-only: deciding is the owner's.",
    props: { pending: { type: "boolean", description: "only approved, not acted on yet" } },
    run: (db, a) => { const r = listApprovals(db, !!a.pending); return { approvals: r, total: r.length }; },
  },
];

export async function handle(): Promise<Response | null> { return null; }
