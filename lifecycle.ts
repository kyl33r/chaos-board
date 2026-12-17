// The work-item lifecycle (docs/work-items.md): the kind registry, one transition table for every
// kind, and the item_events ledger every transition appends to.
//
//   open ──done──▶ done          flags at any state: archived · trashed (restore clears both)
//     └──dismiss─▶ dismissed     reopen: done | dismissed → open
//   purge: a trashed item, deleted for good (the owner only)
import type { Database } from "bun:sqlite";
import { BoardError, item, logEvent, ownsItem, type Ctx, type Item } from "./store";
import { beforeDone } from "./game";

/** What each kind of row is. `stored`: an items row today (pane-wait and permission join in step 3). */
export interface KindSpec { kind: string; stored: boolean; reply: boolean; summary: string }
export const KINDS: readonly KindSpec[] = [
  { kind: "task", stored: true, reply: true, summary: "work a pane does" },
  { kind: "run", stored: true, reply: true, summary: "a long-running job a pane watches" },
  { kind: "idea", stored: true, reply: true, summary: "something to think about later" },
  { kind: "pr", stored: true, reply: true, summary: "a pull or merge request" },
  { kind: "needs-you", stored: true, reply: true, summary: "a decision only the owner makes" },
  { kind: "goal", stored: true, reply: false, summary: "a major ask (the Focus page): its steps are the items that name it as their parent" },
  { kind: "pane-wait", stored: false, reply: true, summary: "a pane waiting for input" },
  { kind: "permission", stored: false, reply: false, summary: "a denied tool call; its Submit sends the approval text, so no reply box" },
];
export const STORED_KINDS = KINDS.filter((k) => k.stored).map((k) => k.kind);

type Row = Item & { archived_at: number | null; trashed_at: number | null };
export type Verb = "done" | "dismiss" | "reopen" | "archive" | "trash" | "restore" | "purge";
const live = (i: Row) => !i.archived_at && !i.trashed_at;

/** The transition table: where each verb may start, the event it appends, and what it writes. */
const RULES: Record<Verb, { from: (i: Row) => boolean; refused: string; event: string; set: string | null }> = {
  done: { from: (i) => live(i) && i.status === "open", refused: "only an open item can be marked done", event: "done", set: "status = 'done'" },
  dismiss: { from: (i) => live(i) && i.status === "open", refused: "only an open item can be dismissed", event: "dismissed", set: "status = 'dismissed'" },
  reopen: { from: (i) => live(i) && i.status !== "open", refused: "only a done or dismissed item can be reopened (restore an archived or trashed one first)", event: "reopened", set: "status = 'open'" },
  archive: { from: (i) => live(i), refused: "it's already archived or in the trash", event: "archived", set: "archived_at = unixepoch()" },
  trash: { from: (i) => !i.trashed_at, refused: "it's already in the trash", event: "trashed", set: "trashed_at = unixepoch()" },
  restore: { from: (i) => !live(i), refused: "it's not archived or in the trash", event: "restored", set: "archived_at = NULL, trashed_at = NULL" },
  purge: { from: (i) => !!i.trashed_at, refused: "only a trashed item can be purged (trash it first)", event: "purged", set: null },
};
export const VERBS = Object.keys(RULES) as Verb[];
const STATE_VERBS = new Set<Verb>(["done", "dismiss", "reopen"]);

/** Who may run a verb on this item; throws the reason when not. The owner may do everything. */
function allowed(db: Database, ctx: Ctx, v: Verb, i: Row, evidence?: string) {
  if (ctx.role === "owner") return;
  if (v === "purge") throw new BoardError("only the owner purges a trashed item", "forbidden", "restore it, or ask the owner");
  if (ctx.role !== "agent") return;
  const pane = ctx.actor.replace(/^[a-z]+:/, "");
  if (i.needs_you && (v === "dismiss" || v === "archive" || v === "trash"))
    throw new BoardError(`#${i.id} is a needs-you item; only the owner or the master can ${v} it`, "forbidden", `report what you found with chaos item report ${i.id} "…"`);
  if (v === "trash" || (v === "restore" && i.trashed_at)) throw new BoardError("only the owner or the master uses the trash", "forbidden", "archive your own items instead");
  if ((v === "archive" || v === "restore") && !ownsItem(db, pane, i))
    throw new BoardError(`#${i.id} is outside ${pane}'s items (owner, table or tags)`, "forbidden", "ask the owner or the master");
  if (v === "done" && i.needs_you) {
    // The pane an open approval was sent to may close it (with evidence); a void or declined one gives no such right.
    const a = db.query<{ sent_pane: string | null; sent_session: string | null }, [number, number]>(
      "SELECT sent_pane, sent_session FROM approvals WHERE item_id = ? AND decision = 'approved' AND closed_at IS NULL AND void_at IS NULL AND item_rev = ? ORDER BY id DESC LIMIT 1",
    ).get(i.id, i.rev ?? 1);
    // …or the pane a reply on it was sent to (the reply asked it to act and close it).
    const r = db.query<{ data: string }, [number]>("SELECT data FROM item_events WHERE item_id = ? AND kind = 'sent' AND data LIKE '%\"via\":\"reply\"%' ORDER BY id DESC LIMIT 1").get(i.id);
    const rs = r ? (JSON.parse(r.data) as { pane: string; session: string | null }) : null;
    const repliedHere = !!rs && (rs.session ? !!ctx.session && rs.session === ctx.session : rs.pane === pane);
    const sentHere = repliedHere || (!!a && (a.sent_session ? !!ctx.session && a.sent_session === ctx.session : !!a.sent_pane && a.sent_pane === pane));
    if (!sentHere)
      throw new BoardError(`#${i.id} is a needs-you item; only the owner, the master, or the pane its open approval was sent to marks it done`, "forbidden",
        a ? `its approval went to ${a.sent_pane ?? "another pane"}: report what you did with chaos item report ${i.id} "…" and the owner or master closes it` : `report what you did with chaos item report ${i.id} "…"; the owner approves (🙏 LGTM) or the master closes it`);
    if (!evidence?.trim()) throw new BoardError(`closing approved #${i.id} needs evidence`, "invalid", `chaos item done ${i.id} "<what proves it: MR merged, run id, file>"`);
  }
}

/** Append one event to an item's ledger (item_events is append-only: triggers refuse edits). */
export function itemEvent(db: Database, ctx: Ctx, id: number, kind: string, data: Record<string, unknown> = {}) {
  db.run("INSERT INTO item_events (item_id, actor, session, kind, data) VALUES (?, ?, ?, ?, ?)", [id, ctx.actor, ctx.session ?? null, kind, JSON.stringify(data)]);
}

/** Why a verb can't start on this item now (the table, not who asks), or null. */
export function refusedNow(db: Database, id: number, v: Verb): string | null {
  const i = item(db, id) as Row;
  return RULES[v].from(i) ? null : RULES[v].refused;
}

/** Run one lifecycle verb on one item: checked against the table and the hard rules, then logged. */
export function transition(db: Database, ctx: Ctx, id: number, v: Verb, evidence?: string, auto?: string) {
  const i = item(db, id) as Row;
  const rule = RULES[v];
  if (!rule.from(i)) throw new BoardError(`#${id}: ${rule.refused}`, "conflict", `chaos show ${id}`);
  allowed(db, ctx, v, i, evidence);
  if (v === "done" && !auto) beforeDone(db, ctx, id);
  const data: Record<string, unknown> = STATE_VERBS.has(v) ? { from: i.status } : {};
  if (evidence?.trim()) data.evidence = evidence.trim();
  if (ctx.reason) data.reason = ctx.reason;
  if (rule.set) db.run(`UPDATE items SET ${rule.set}, updated_at = unixepoch() WHERE id = ?`, [id]);
  else purge(db, id);
  // An adapter's resolve (auto) records the state it moved to and the rule that moved it.
  if (auto) itemEvent(db, ctx, id, "auto", { to: TO[v], ...data, rule: auto });
  else itemEvent(db, ctx, id, rule.event, data);
  logEvent(db, ctx, { item: id, table: i.table_id }, auto ?? `${v === "done" ? "marked done" : rule.event}${evidence?.trim() ? `: ${evidence.trim()}` : ""}${v === "purge" ? ` (${i.title})` : ""}`);
  // Done closes the item's open approval: the work it approved is finished.
  if (v === "done") db.run("UPDATE approvals SET closed_at = unixepoch() WHERE item_id = ? AND closed_at IS NULL AND void_at IS NULL", [id]);
  return true;
}

const TO: Partial<Record<Verb, string>> = { done: "done", dismiss: "dismissed", reopen: "open" };

/** The item's last state change (done, dismissed, reopened, or an adapter's auto), with the state it moved to. */
export function lastStateEvent(db: Database, id: number): { kind: string; to: string } | null {
  const e = db.query<{ kind: string; data: string }, [number]>(
    "SELECT kind, data FROM item_events WHERE item_id = ? AND kind IN ('done', 'dismissed', 'reopened', 'auto') ORDER BY id DESC LIMIT 1").get(id);
  if (!e) return null;
  return { kind: e.kind, to: e.kind === "auto" ? String(JSON.parse(e.data).to) : e.kind === "reopened" ? "open" : e.kind };
}

function purge(db: Database, id: number) {
  db.run("DELETE FROM item_tags WHERE item_id = ?", [id]);
  db.run("DELETE FROM goal_links WHERE item_id = ? OR goal_id = ?", [id, id]);
  db.run("DELETE FROM items WHERE id = ?", [id]);
}

/** Move an item to a state (open, done, dismissed) through the verbs: an import or a restore of an export. */
export function setStatus(db: Database, ctx: Ctx, id: number, to: string) {
  const cur = item(db, id).status;
  if (cur === to || !["open", "done", "dismissed"].includes(to)) return false;
  if (cur !== "open") transition(db, ctx, id, "reopen");
  if (to !== "open") transition(db, ctx, id, to === "done" ? "done" : "dismiss");
  return true;
}

/** Trashed and archived items, newest first: what restore can bring back. */
export function hiddenItems(db: Database) {
  const q = (where: string) => db.query<{ id: number; title: string; kind: string; status: string; owner_pane: string; needs_you: number; at: number }, []>(
    `SELECT id, title, kind, status, owner_pane, needs_you, COALESCE(trashed_at, archived_at) AS at FROM items WHERE ${where} ORDER BY at DESC, id DESC`).all();
  return { trashed: q("trashed_at IS NOT NULL"), archived: q("archived_at IS NOT NULL AND trashed_at IS NULL") };
}
