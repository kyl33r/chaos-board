// The pane-action registry: every button that acts on a row's pane (Board items, Your choice rows,
// waiting panes, Permission denied rows) is one of these actions. Each declares what it needs, its guard
// (shown as the disabled button's reason) and runs through one endpoint, POST /api/act. Rows reach their
// pane through one target resolver: row → session → surface, the same exact-session rule as Send.
//
//   action      needs                          who            runs
//   open        a surface (or an item's link/doc) anyone       focus the pane (post-checked), or open the link/doc
//   paste       a live session, the row's text  owner          paste (no Enter), then focus
//   submit      a session idle at its prompt    owner          paste + Enter (submit.ts guards); a text, or the row's
//   copy        the row's text                  anyone         returns it (the page writes the clipboard; pbcopy fallback)
//   ask-master  an item, a master pane          owner          paste the item's prompt into the master, then focus
//   done        an open item                    owner          item.done (needs-you items: owner or master only)
//   dismiss     a denied call                   owner          hide it
//
// Owner actions are human only: the page's nonce plus same-origin (gate.ts); agents get 403. The CLI's
// `chaos act` runs the agent-safe ones (copy, open as a dry run) from this same registry.
import type { Database } from "bun:sqlite";
import { BoardError, item, logEvent, ops, type Ctx } from "./store";
import { itemEvent, refusedNow, transition, type Verb } from "./lifecycle";
import { fromBrowserUi } from "./gate";
import { askMaster, masterSurface, newTerminal, pasteTo, perform, resolveItem, focusSurface } from "./jump";
import { itemPrompt } from "./prompt";
import { approveText, copyDenial, denialRow, dismiss, rowHooks, sendToPane } from "./denials";
import { cancelQueued, queuedFor, replyCheck, submitReply } from "./submit";
import { decide, decideCheck, recordDelivery } from "./approvals";
import { askFor } from "./ask";
import { getSetting } from "./settings";

/** The master's pane and session (cmux.master_session, resolved live), or null. */
function masterTarget(db: Database): { pane: string; session_id: string | null } | null {
  const s = masterSurface();
  if (!s) return null;
  const p = db.query<{ name: string; session_id: string | null }, [string]>("SELECT name, session_id FROM panes WHERE surface = ? AND state != 'gone'").get(s);
  return p ? { pane: p.name, session_id: p.session_id } : null;
}

/** What an approval submits to a work pane (approvals.submit_text). */
const approvalText = (db: Database) => String(getSetting(db, "approvals.submit_text") ?? "");

const LABEL_MAX = 80;
const clip80 = (s: string) => (s.length > LABEL_MAX ? `${s.slice(0, LABEL_MAX - 1)}…` : s);

/**
 * What an approval is about, in one short label (at most 80 characters): for a denied call the tool and
 * its redacted command's first line, without the cd prefix and the output plumbing; for an item its ask,
 * else its title.
 */
export function labelOf(db: Database, ref: RowRef): string {
  if (ref.kind === "item") {
    const i = item(db, ref.id);
    const ask = (askFor(i) || i.title).split("\n")[0].trim();
    // A headline: the words to say or the command to run, without the say "…" / run: wrapper.
    return clip80(/^say "(.+)"$/.exec(ask)?.[1] ?? ask.replace(/^run:\s*/, ""));
  }
  if (ref.kind === "pane") return "";
  const d = denialRow(db, ref.id);
  if (d.tool !== "Bash") return clip80(`${d.tool} ${d.path || d.args}`.split("\n")[0].trim());
  const line = d.command.split("\n")[0]
    .replace(/^(\s*cd\s+\S+\s*&&\s*)+/, "") // cd <dir> && …
    .replace(/\s+2>&1.*$/, "").replace(/\s+\|\s+(tail|head|tee|grep|less)\b.*$/, "") // output plumbing
    .replace(/^(bun|npm|pnpm|yarn)\s+run\s+/, "") // the runner: "release:cut 0.20.1", not "bun run release:cut 0.20.1"
    .trim();
  return clip80(line);
}

/** An approval's or reply's headline: an item names itself (#id) so its pane or the master knows which one. */
const whatOf = (db: Database, ref: RowRef) => (ref.kind === "item" ? `#${ref.id} ${labelOf(db, ref)}`.trim() : labelOf(db, ref));

/** A typed or quick reply to an item: replies.template ("Re {what}: {reply}"), so the pane knows what it answers. */
export function replyMessage(db: Database, ref: RowRef, reply: string): string {
  if (ref.kind !== "item") return reply; // a pane's own question, or a denied call: the pane has the context
  const tpl = String(getSetting(db, "replies.template") || "Re {what}: {reply}");
  const out = tpl.includes("{reply}") ? tpl.replaceAll("{what}", whatOf(db, ref)).replaceAll("{reply}", reply.trim()) : `${tpl.replaceAll("{what}", whatOf(db, ref))} ${reply.trim()}`;
  return `${out}${trackFooter(db, ref)}`;
}

/** The one line every ✓ and reply on an item ends with: how its pane reports progress and closes it. */
const trackFooter = (db: Database, ref: RowRef) => (ref.kind === "item" ? String(getSetting(db, "approvals.agent_footer") ?? "").replaceAll("{id}", String(ref.id)) : "");

/**
 * An item handed to a pane (a ✓ or a reply reached it): the ledger records where it went, which lets that
 * session close it (lifecycle.ts), and the pane claims it, so it shows as doing under that pane.
 */
function handedTo(db: Database, ctx: Ctx, id: number, to: { pane: string; session_id: string | null }, via: "approval" | "reply") {
  itemEvent(db, ctx, id, "sent", { pane: to.pane, session: to.session_id, via });
  ops.itemClaim(db, ctx, id, to.pane);
}

/** The text an approval sends: approvals.submit_template ("{submit_text}: {what}") filled in. */
export function approvalMessage(db: Database, ref: RowRef): string {
  const what = whatOf(db, ref);
  const tpl = String(getSetting(db, "approvals.submit_template") || "Approved: {what}");
  // A headline, never a context dump; with nothing to name it is just "Approved".
  const out = (what ? tpl.replaceAll("{submit_text}", approvalText(db)).replaceAll("{what}", what) : "Approved").replace(/\s+/g, " ").replace(/^[:\s]+|[:\s]+$/g, "").trim() || "Approved";
  return `${out}${trackFooter(db, ref)}`;
}

/**
 * Stale: approving would answer something the pane has moved past. A denied call is current only while
 * it's its session's latest denied call and no call of the same shape has succeeded since.
 */
export function staleWhy(db: Database, ref: RowRef, pane: string | null): string | null {
  if (ref.kind !== "denial") return null;
  const d = denialRow(db, ref.id);
  const newer = db.query<{ n: number }, [string, number, number]>("SELECT COUNT(*) AS n FROM denials WHERE session_id = ? AND id != ? AND last_at > ?").get(d.session_id, d.id, d.last_at)!.n;
  if (newer || d.succeeded_later) return `stale: ${pane ?? "the pane"} has moved on`;
  return null;
}
import type { Command } from "./api";

export type ActionId = "open" | "paste" | "submit" | "copy" | "ask-master" | "done" | "dismiss" | "archive" | "trash" | "restore" | "approve" | "decline" | "unqueue" | "terminal";

/** The terminal seam (tests replace it): a new terminal's surface, and typing into it without Enter. */
export const deps = { newTerminal: (name: string) => newTerminal(name), typeInto: (surface: string, text: string) => pasteTo(surface, text) };

/** The command an owner-run item asks for: its ask without a run: wrapper or backticks. */
export function commandOf(db: Database, id: number): string {
  const i = item(db, id);
  return (askFor(i) || i.title).trim().replace(/^run:\s*/, "").replace(/^`(.*)`$/s, "$1").trim();
}
const ownerRuns = (db: Database, ref: RowRef) => ref.kind === "item" && !!item(db, ref.id).owner_runs;
export type RowRef = { kind: "item"; id: number } | { kind: "denial"; id: number } | { kind: "pane"; pane: string };
export interface Avail { ok: boolean; why?: string; note?: string; lock?: boolean }

/** A row as a queue source: "item:12", "denial:5", "pane:x". */
export const sourceOf = (ref: RowRef) => (ref.kind === "pane" ? `pane:${ref.pane}` : `${ref.kind}:${ref.id}`);

/** The one target resolver: a row → its pane, the session it is about, and that pane's surface. */
export interface Target { pane: string | null; session_id: string | null; surface: string | null; live: boolean; why?: string; note?: string }
export function resolveTarget(db: Database, ref: RowRef): Target {
  const row = (name: string) => db.query<{ name: string; surface: string; session_id: string | null; state: string; in_tree: number; session_name: string | null }, [string]>(
    "SELECT name, surface, session_id, state, in_tree, session_name FROM panes WHERE name = ?").get(name);
  if (ref.kind === "pane") {
    const p = row(ref.pane);
    if (!p || (p.state === "gone" && !p.in_tree)) return { pane: ref.pane, session_id: null, surface: null, live: false, why: `pane ${ref.pane} is closed` };
    return { pane: p.name, session_id: p.session_id, surface: p.surface, live: p.state !== "gone", why: p.state === "gone" ? `${p.name} has no Claude session` : undefined };
  }
  if (ref.kind === "item") {
    const i = item(db, ref.id);
    const name = i.owner_pane || resolveItem(db, i)?.pane?.name || null;
    if (!name) return { pane: null, session_id: null, surface: null, live: false, why: i.closed_owner ? `${i.closed_owner} is closed` : "no pane owns this item" };
    const p = row(name);
    if (!p || p.state === "gone") return { pane: name, session_id: null, surface: p?.in_tree ? p.surface : null, live: false, why: `${name} is not live` };
    return { pane: p.name, session_id: p.session_id, surface: p.surface, live: true };
  }
  const d = denialRow(db, ref.id);
  const live = db.query<{ name: string; surface: string }, [string]>("SELECT name, surface FROM panes WHERE session_id = ? AND state != 'gone'").get(d.session_id);
  if (live) return { pane: live.name, session_id: d.session_id, surface: live.surface, live: true };
  const p = d.pane ? row(d.pane) : null;
  if (!p || (p.state === "gone" && !p.in_tree)) return { pane: d.pane, session_id: d.session_id, surface: null, live: false, why: d.pane ? `pane ${d.pane} is closed` : "no pane is known for this session" };
  return { pane: p.name, session_id: d.session_id, surface: p.surface, live: false, why: "the session that was denied has ended", note: `the denied session ended; this pane now runs ${p.state === "gone" ? "a shell" : p.session_name || p.name}` };
}

/** The text a row hands to paste / submit / copy. */
function textOf(db: Database, ref: RowRef, action: ActionId): string | null {
  if (ref.kind === "item" && action === "copy" && ownerRuns(db, ref)) return commandOf(db, ref.id); // the owner runs it: the command itself
  if (ref.kind === "item") return itemPrompt(db, item(db, ref.id));
  // An approval submits the brief approvals.submit_text (it answers whatever the pane asks now; a
  // stale command could be the wrong one). Paste and Copy still carry the exact command.
  if (ref.kind === "denial") return action === "copy" ? approveText(denialRow(db, ref.id)) : approvalMessage(db, ref); // approval + a short label; Copy carries the command
  return null;
}

interface Action {
  label: string;
  owner: boolean; // human only (the page's nonce); false = agent-safe, also on the CLI
  kinds: RowRef["kind"][];
  guard(db: Database, ref: RowRef, t: Target): Avail;
  run(db: Database, ctx: Ctx, ref: RowRef, t: Target, a: { text?: string; pbcopy?: boolean }): Promise<Record<string, unknown>>;
}

const need = (ok: boolean, why?: string): Avail => (ok ? { ok: true } : { ok: false, why });
const verbGuard = (db: Database, ref: RowRef, v: Verb) => { const why = ref.kind === "item" ? refusedNow(db, ref.id, v) : "only for board items"; return need(!why, why ?? ""); };

export const ACTIONS: Record<ActionId, Action> = {
  open: {
    label: "Open", owner: false, kinds: ["item", "pane", "denial"],
    guard: (db, ref, t) => {
      if (ref.kind === "item") { const j = resolveItem(db, item(db, ref.id)); return need(!!j || !!t.surface, t.why ?? "no pane, doc or link for this item"); }
      return t.surface ? { ok: true, ...(t.note ? { note: t.note } : {}) } : need(false, t.why);
    },
    run: async (db, _ctx, ref, t) => {
      if (ref.kind === "item") { const j = resolveItem(db, item(db, ref.id)); if (j) return { did: await perform(j) }; }
      const f = await focusSurface(t.surface!);
      return f.focused ? { did: [`focused pane ${t.pane}`], note: t.note } : Promise.reject(new BoardError(`couldn't focus ${t.pane}: ${f.why}`, "conflict", "open it by hand"));
    },
  },
  paste: {
    label: "Paste", owner: true, kinds: ["item", "denial"],
    guard: (db, ref, t) => {
      if (ref.kind === "denial" && denialRow(db, ref.id).redacted) return need(false, "holds a credential the board never stores");
      const st = staleWhy(db, ref, t.pane);
      if (st) return { ok: false, lock: true, why: st };
      return need(t.live && !!t.surface, t.why);
    },
    run: async (db, ctx, ref, t) => {
      if (ref.kind === "denial") return sendToPane(db, ctx, ref.id, approvalMessage(db, ref));
      const text = textOf(db, ref, "paste")!;
      // Paste stays on the board (Open is what focuses).
      const sent = await pasteTo(t.surface!, text);
      logEvent(db, ctx, { item: ref.kind === "item" ? ref.id : undefined }, `prompt pasted into ${t.pane}${sent ? "" : " (refused: composer busy)"}`);
      if (!sent) throw new BoardError(`${t.pane}'s composer is busy (a draft or a dialog): nothing was pasted`, "conflict", "use Copy instead");
      return { pane: t.pane, focused: null };
    },
  },
  submit: {
    label: "Submit", owner: true, kinds: ["item", "pane", "denial"],
    guard: (db, ref, t) => {
      if (ref.kind === "denial" && denialRow(db, ref.id).redacted) return need(false, "holds a credential the board never stores");
      // An item with no live pane: its reply goes to the master, which routes those decisions.
      const to = t.pane && t.live ? { pane: t.pane, session_id: t.session_id } : ref.kind === "item" ? masterTarget(db) : null;
      if (!to) return need(false, t.why);
      const st = staleWhy(db, ref, to.pane);
      if (st) return { ok: false, lock: true, why: st };
      const c = replyCheck(db, to);
      const via = to.pane !== t.pane ? ` (to the master, ${to.pane}: it has no pane)` : "";
      return c.ok ? (c.busy ? { ok: true, note: `queued in ${to.pane}: it's busy, so it runs after the current turn${via}` } : via ? { ok: true, note: via.trim() } : { ok: true }) : { ok: false, why: c.why, ...(c.lock ? { lock: true } : {}) };
    },
    run: async (db, ctx, ref, t, a) => {
      const text = a.text?.trim() ? replyMessage(db, ref, a.text) : textOf(db, ref, "submit");
      if (!text) throw new BoardError("nothing to submit", "invalid", "type a reply first");
      const toMaster = !(t.pane && t.live) && ref.kind === "item";
      const to = toMaster ? masterTarget(db)! : { pane: t.pane!, session_id: t.session_id };
      const what = ref.kind === "denial" ? `denial #${ref.id} approve & continue` : ref.kind === "item" ? `reply to item #${ref.id}${toMaster ? " (via the master)" : ""}` : "reply";
      const r = { ...(await submitReply(db, ctx, to, text, what, sourceOf(ref))), to: to.pane };
      if (ref.kind === "item" && a.text?.trim()) handedTo(db, ctx, ref.id, to, "reply");
      if (ref.kind === "denial") db.run("UPDATE denials SET state = 'sent', state_at = unixepoch() WHERE id = ?", [ref.id]);
      return r;
    },
  },
  // An owner-run item: a fresh terminal (its own cmux workspace) with the command typed in, not run.
  terminal: {
    label: "Open terminal", owner: true, kinds: ["item"],
    guard: (db, ref) => need(ownerRuns(db, ref) && !!commandOf(db, (ref as { id: number }).id), "only for items the owner runs"),
    run: async (db, ctx, ref) => {
      const id = (ref as { id: number }).id;
      const surface = await deps.newTerminal(`run #${id}`);
      if (!surface) throw new BoardError("couldn't open a terminal", "conflict", "Copy command and run it in any terminal");
      if (!(await deps.typeInto(surface, commandOf(db, id)))) throw new BoardError("opened a terminal but couldn't type the command into it", "conflict", "Copy command and paste it there");
      logEvent(db, ctx, { item: id }, "terminal opened with the command typed in (not run)");
      return { message: `terminal open with the command typed in: check it, then press Enter` };
    },
  },
  copy: {
    label: "Copy", owner: false, kinds: ["item", "denial"],
    guard: () => ({ ok: true }),
    run: async (db, ctx, ref, _t, a) => {
      if (ref.kind === "denial") return copyDenial(db, ctx, ref.id, a.pbcopy === true);
      const text = textOf(db, ref, "copy")!;
      if (a.pbcopy) {
        const p = Bun.spawn(["/usr/bin/pbcopy"], { stdin: "pipe" });
        p.stdin.write(text);
        p.stdin.end();
        if ((await p.exited) !== 0) throw new BoardError("clipboard copy failed", "conflict", "select the text and copy it");
      }
      return { text };
    },
  },
  "ask-master": {
    label: "Ask master", owner: true, kinds: ["item"],
    guard: () => need(!!masterSurface(), "no master pane configured (cmux.master_surface)"),
    run: async (db, ctx, ref) => {
      const r = await askMaster(textOf(db, ref, "copy")!);
      logEvent(db, ctx, { item: ref.kind === "item" ? ref.id : undefined }, `asked the master${r.sent ? "" : " (composer busy)"}`);
      if (!r.sent) throw new BoardError(`the master's composer is busy${r.focused ? "; the master pane is focused" : ""}`, "conflict", "use Copy instead");
      return { focused: r.focused, why: r.why };
    },
  },
  done: {
    label: "Done", owner: true, kinds: ["item"],
    guard: (db, ref) => verbGuard(db, ref, "done"),
    run: async (db, ctx, ref) => ({ changed: transition(db, ctx, (ref as { id: number }).id, "done") }),
  },
  // The lifecycle verbs on every item kind (lifecycle.ts); restore brings back an archived or trashed one.
  archive: { label: "Archive", owner: true, kinds: ["item"], guard: (db, ref) => verbGuard(db, ref, "archive"), run: async (db, ctx, ref) => ({ changed: transition(db, ctx, (ref as { id: number }).id, "archive") }) },
  trash: { label: "Trash", owner: true, kinds: ["item"], guard: (db, ref) => verbGuard(db, ref, "trash"), run: async (db, ctx, ref) => ({ changed: transition(db, ctx, (ref as { id: number }).id, "trash") }) },
  restore: { label: "Restore", owner: true, kinds: ["item"], guard: (db, ref) => verbGuard(db, ref, "restore"), run: async (db, ctx, ref) => ({ changed: transition(db, ctx, (ref as { id: number }).id, "restore") }) },
  approve: {
    label: "Approve", owner: true, kinds: ["item"],
    guard: (db, ref) => {
      if (ownerRuns(db, ref)) return need(false, "only you can run it: Copy command or Open terminal, then mark it done");
      const c = decideCheck(db, (ref as { id: number }).id);
      return c.ok ? { ok: true } : need(false, c.why);
    },
    // Record the decision, then tell the item's pane, or the master when it has none (the master routes
    // those decisions): the same submit rule as everywhere (busy: queued; waiting on the owner: recorded).
    run: async (db, ctx, ref, t) => {
      const d = decide(db, ctx, (ref as { id: number }).id, "approved");
      const to = t.pane && t.live ? { pane: t.pane, session_id: t.session_id } : masterTarget(db);
      if (!to) { recordDelivery(db, d.approval, null, "not sent: no pane and no master"); return { ...d, sent: false, note: "approved (no pane and no master to tell)" }; }
      const c = replyCheck(db, to);
      if (!c.ok) { recordDelivery(db, d.approval, to, `not sent: ${c.why}`); return { ...d, sent: false, note: `approved; ${c.why}` }; }
      try {
        const r = await submitReply(db, ctx, to, approvalMessage(db, ref), `approval of item #${(ref as { id: number }).id}`, sourceOf(ref));
        recordDelivery(db, d.approval, to, r.queued === "board" ? "queued by the board" : r.queued === "pane" ? "queued in the pane" : "sent");
        handedTo(db, ctx, (ref as { id: number }).id, to, "approval");
        return { ...d, to: to.pane, ...r };
      } catch (e) { recordDelivery(db, d.approval, to, `not sent: ${(e as Error).message}`); return { ...d, sent: false, note: `approved; not sent: ${(e as Error).message}` }; }
    },
  },
  decline: {
    label: "Decline", owner: true, kinds: ["item"],
    guard: (db, ref) => { const c = decideCheck(db, (ref as { id: number }).id); return c.ok ? { ok: true } : need(false, c.why); },
    run: async (db, ctx, ref, _t, a) => decide(db, ctx, (ref as { id: number }).id, "declined", a.text ?? ""),
  },
  unqueue: {
    label: "Cancel queued", owner: true, kinds: ["item", "pane", "denial"],
    guard: (db, ref) => need(queuedFor(db, sourceOf(ref)).length > 0, "nothing queued"),
    run: async (db, ctx, ref) => cancelQueued(db, ctx, sourceOf(ref)),
  },
  dismiss: {
    label: "Dismiss", owner: true, kinds: ["item", "denial"],
    guard: (db, ref) => (ref.kind === "item" ? verbGuard(db, ref, "dismiss") : need(ref.kind === "denial" && denialRow(db, ref.id).state !== "dismissed", "already dismissed")),
    run: async (db, ctx, ref) => (ref.kind === "item" ? { changed: transition(db, ctx, ref.id, "dismiss") } : dismiss(db, ctx, (ref as { id: number }).id)),
  },
};

/** What a row may do now: each declared action → ok, or the reason it's disabled. */
/** What the board has queued for a row (shown as ⏳ queued for <pane>, with ✗). */
export function queuedOf(db: Database, ref: RowRef) { return queuedFor(db, sourceOf(ref)); }

export function availability(db: Database, ref: RowRef, ids: ActionId[]): Record<string, Avail> {
  let t: Target;
  try { t = resolveTarget(db, ref); } catch (e) { return Object.fromEntries(ids.map((id) => [id, need(false, (e as Error).message)])); }
  return Object.fromEntries(ids.map((id) => {
    const a = ACTIONS[id];
    if (!a.kinds.includes(ref.kind)) return [id, need(false, `${id} doesn't apply to this row`)];
    try { return [id, a.guard(db, ref, t)]; } catch (e) { return [id, need(false, (e as Error).message)]; }
  }));
}

/** The declared actions of each kind of row (the page renders exactly these, in this order). */
export const ROW_ACTIONS: Record<string, ActionId[]> = {
  item: ["open", "paste", "submit", "copy", "ask-master", "done", "dismiss", "archive", "trash", "restore", "approve", "decline", "unqueue", "terminal"],
  choice: ["open", "paste", "submit", "copy", "ask-master", "done", "dismiss", "archive", "trash", "restore", "approve", "decline", "unqueue", "terminal"],
  pane: ["open", "submit", "unqueue"],
  denial: ["open", "paste", "submit", "copy", "dismiss", "unqueue"],
};

rowHooks.decorate = (db, rows) => rows.map((d) => ({ ...d, actions: availability(db, { kind: "denial", id: d.id }, ROW_ACTIONS.denial), queued: queuedOf(db, { kind: "denial", id: d.id }) }));

/** Run one action on one row (one target per call; there is no bulk path). */
export async function runAction(db: Database, ctx: Ctx, id: ActionId, ref: RowRef, a: { text?: string; pbcopy?: boolean; rev?: number } = {}) {
  const act = ACTIONS[id];
  if (!act) throw new BoardError(`no action ${id}`, "invalid", `one of: ${Object.keys(ACTIONS).join(", ")}`);
  if (!act.kinds.includes(ref.kind)) throw new BoardError(`${id} doesn't apply to a ${ref.kind}`, "invalid", "");
  // The page acted on the item as it showed it: if its ask changed since, the click is about an old ask.
  if (ref.kind === "item" && typeof a.rev === "number" && ["submit", "paste", "approve", "decline"].includes(id) && (item(db, ref.id).rev ?? 1) !== a.rev)
    throw new BoardError("stale: the ask changed since this row was shown; look again", "conflict", "reload the row");
  const t = resolveTarget(db, ref);
  const g = act.guard(db, ref, t);
  if (!g.ok) throw new BoardError(g.why ?? `${id} isn't possible now`, "conflict", "open the pane and act there");
  return { action: id, pane: t.pane, ...(await act.run(db, ctx, ref, t, a)) };
}

const refOf = (a: Record<string, unknown>): RowRef | null =>
  typeof a.item === "number" ? { kind: "item", id: a.item } : typeof a.denial === "number" ? { kind: "denial", id: a.denial } : typeof a.pane === "string" ? { kind: "pane", pane: a.pane } : null;

export async function handle(db: Database, url: URL, req: Request): Promise<Response | null> {
  if (url.pathname !== "/api/act") return null;
  if (req.method !== "POST") return Response.json({ error: "not found" }, { status: 404 });
  const a = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const id = a.action as ActionId, ref = refOf(a);
  if (!ACTIONS[id] || !ref) return Response.json({ error: "one action on one row: { action, item | denial | pane }", code: "invalid" }, { status: 400 });
  if (ACTIONS[id].owner && !fromBrowserUi(req)) return Response.json({ error: `human only: ${id} happens on the board page in the browser; agents must not act for the owner`, code: "forbidden" }, { status: 403 });
  const ctx: Ctx = fromBrowserUi(req) ? { actor: "ui", role: "owner", browser: true } : { actor: "ui", role: "owner" };
  try {
    return Response.json({ ok: true, ...(await runAction(db, ctx, id, ref, { text: typeof a.text === "string" ? a.text : undefined, pbcopy: a.pbcopy === true, rev: typeof a.rev === "number" ? a.rev : undefined })) });
  } catch (e) {
    if (e instanceof BoardError) return Response.json({ error: e.message, code: e.code, fix: e.fix }, { status: e.code === "forbidden" ? 403 : e.code === "not_found" ? 404 : e.code === "invalid" ? 400 : 409 });
    return Response.json({ error: String((e as Error)?.message ?? e) }, { status: 500 });
  }
}

/** The CLI: the agent-safe actions from the same registry (copy returns the text; open is a dry run). */
export const COMMANDS: Command[] = [
  {
    name: "act", tool: "act", summary: "Run an agent-safe row action from the board's action registry: copy (the row's prompt or command text) or open (where it would jump; a dry run). Owner actions (paste, submit, ask-master, done, dismiss) are the owner's, on the page.",
    props: {
      action: { type: "string", description: "copy or open", enum: ["copy", "open"] },
      item: { type: "integer", description: "an item id" }, denial: { type: "integer", description: "a denied call's id" }, pane: { type: "string", description: "a pane name" },
    },
    required: ["action"], positional: ["action"],
    run: async (db, a, ctx) => {
      const ref = refOf(a);
      if (!ref) throw new BoardError("which row? --item, --denial or --pane", "invalid", "chaos act copy --item 12");
      if (ACTIONS[a.action as ActionId]?.owner !== false) throw new BoardError(`${a.action} is the owner's, on the page`, "forbidden", "copy or open only");
      if (a.action === "open") { const t = resolveTarget(db, ref); const g = ACTIONS.open.guard(db, ref, t); return { action: "open", pane: t.pane, surface: t.surface, ok: g.ok, why: g.why, note: g.note }; }
      return runAction(db, ctx, "copy", ref);
    },
  },
];

/**
 * Tell a pane about something the owner decided (move-actions.ts): the pane that owns the item, else the named pane, else
 * the master. Busy panes queue it, as every reply does; a pane that isn't live is noted, never an error.
 */
export async function tellPane(db: Database, ctx: Ctx, o: { item?: number | null; pane?: string | null }, text: string, what: string): Promise<{ to: string | null; delivery: string }> {
  let t: Target | null = null;
  if (o.item != null) { try { const x = resolveTarget(db, { kind: "item", id: o.item }); if (x.pane && x.live) t = x; } catch { /* the item is gone */ } }
  if (!t && o.pane) { const x = resolveTarget(db, { kind: "pane", pane: o.pane }); if (x.live) t = x; }
  if (!t) { const m = masterTarget(db); if (m) t = { pane: m.pane, session_id: m.session_id, surface: null, live: true }; }
  if (!t) return { to: null, delivery: "not sent: no pane and no master" };
  const c = replyCheck(db, t);
  if (!c.ok) return { to: t.pane, delivery: `not sent: ${c.why}` };
  try {
    const r = await submitReply(db, ctx, t, text, what, o.item != null ? `item:${o.item}` : "");
    return { to: t.pane, delivery: r.queued === "board" ? "queued by the board" : r.queued === "pane" ? "queued in the pane" : "sent" };
  } catch (e) { return { to: t.pane, delivery: `not sent: ${(e as Error).message}` }; }
}
