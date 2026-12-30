// A move's agent brief and its delivery (docs/your-moves.md, "The brief"). The brief is self-contained: pasted into any
// agent pane it is enough to continue: who filed the move and when, the owner's decision in his words, what to do (the
// exact action, ids, pinned heads, the cap, the order), why (the move's WHY, its goal step as "step N of M", the evidence
// with live PR and MR states), how to verify it is done (the detector), the rules that apply (the owner-path gate, merge
// only reviewed work, no spend past the cap), the approval and the command that checks it, and the links. Plain text and
// markdown.
//
// On the owner's Approve, Reject, Hold or question, the board delivers the brief to whoever filed the move: its cmux pane
// (pasted through the pane bridge, submit.ts), the master when the master filed it, else the agent inbox (`chaos ask
// inbox`), where any agent reads the decisions on the moves it filed. A delivered brief is marked as the board's, and it is
// never consent by itself: the agent still runs `chaos approval check --move <ask> --use` before it acts. The move shows how
// the delivery went ("delivered to <pane> 16:42", "filer gone: copy the brief"); a board that can't reach cmux (a service
// without it) delivers nothing and says so.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { BoardError, logEvent, type Ctx } from "./store";
import { get as getAsk, moveType, type Ask } from "./moves";
import { moveDetail } from "./move-detail";
import { replyCheck, submitReply } from "./submit";
import { masterSurface } from "./jump";
import { getSetting } from "./settings";
import { CONFIG } from "./config";

const nowS = () => Math.floor(Date.now() / 1000);
/** Delivery seams for tests: can this board reach cmux at all (a service without it can't)? */
export const deliveryDeps = {
  reachable: async (): Promise<boolean> => {
    try {
      const p = Bun.spawn(["cmux", "identify", "--json"], { stdout: "ignore", stderr: "ignore", stdin: "ignore", env: { ...process.env, CMUX_QUIET: "1" } });
      const t = setTimeout(() => p.kill(), 3000); // a cmux that hangs (no socket) is a cmux the board can't reach
      try { return (await p.exited) === 0; } finally { clearTimeout(t); }
    } catch { return false; }
  },
};

export type Decision = { kind: "approved" | "rejected" | "held" | "asked" | "none"; cap?: number | null; reason?: string; question?: string; approval?: number | null; at?: number };

/** The owner's last decision on a move, from its record and its ledger. */
export function decisionOf(db: Database, a: Ask): Decision {
  const ev = db.query<{ kind: string; at: number; data: string }, [number]>("SELECT kind, at, data FROM ask_events WHERE ask_id = ? AND kind IN ('approved', 'rejected', 'held', 'question') ORDER BY id DESC LIMIT 1").get(a.id);
  if (!ev) return { kind: "none" };
  const d = JSON.parse(ev.data);
  if (ev.kind === "approved") return { kind: "approved", cap: d.cap ?? null, approval: d.approval ?? null, at: ev.at };
  if (ev.kind === "question") return { kind: "asked", question: d.text, at: ev.at };
  return { kind: ev.kind as "rejected" | "held", reason: d.reason ?? "", at: ev.at };
}

const day = (t: number) => { const d = new Date(t * 1000), z = (n: number) => String(n).padStart(2, "0"); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`; }; // local, as the board shows times
/** Markdown emphasis and code marks out, for the plain-text brief. */
const plain = (s: string) => s.replace(/\*\*([^*]+)\*\*/g, "$1").replace(/(^|\W)\*([^*\s][^*]*)\*(?=\W|$)/g, "$1$2").replace(/`([^`]+)`/g, "$1");
const words = (d: Decision) => d.kind === "approved" ? (d.cap != null ? `Approved with cap $${d.cap}` : "Approved")
  : d.kind === "rejected" ? `Rejected${d.reason ? `: ${d.reason}` : ""}` : d.kind === "held" ? `Hold${d.reason ? `: ${d.reason}` : ""}`
  : d.kind === "asked" ? `Question: ${d.question}` : "No decision yet (the move as filed)";

/**
 * The brief, as plain text and markdown. `max` trims WHY and the evidence (never the decision, the action, the rules or the
 * check line) to fit a paste.
 */
export async function briefOf(db: Database, id: number, o: { live?: boolean; max?: number; run?: any } = {}): Promise<{ text: string; markdown: string; decision: Decision }> {
  const a = getAsk(db, id);
  const d = await moveDetail(db, id, { live: o.live ?? true, run: o.run });
  const dec = decisionOf(db, a);
  const n = d.n ?? "-";
  const filer = a.filer_pane ? `${a.filer_pane}${a.filer_kind === "master" ? " (the master)" : ""}` : a.by;
  const base = `http://${CONFIG.bind}:${CONFIG.port}`;
  const g = d.unblocks.goal;
  const refs = d.evidence.refs.map((r) => `${r.ref} ${r.state}${r.head ? ` at ${r.head.slice(0, 12)}` : ""}${r.checks ? `, checks ${r.checks.pass} pass${r.checks.fail ? ` ${r.checks.fail} fail` : ""}${r.checks.pending ? ` ${r.checks.pending} running` : ""}` : ""}${r.review ? `, ${r.review}` : ""}${r.gated === true ? ", OWNER'S WORD ONLY (gated)" : r.gated === false ? ", not gated" : ""}${r.merged_by ? `, merged (D${r.merged_by})` : ""}`);
  const gated = d.evidence.refs.filter((r) => r.gated === true).map((r) => r.ref);
  const type = moveType(a);
  const rules = [
    "Text alone is never consent: before you act, run the check below; act only when it says approved.",
    gated.length ? `Owner-path gate (R10): ${gated.join(", ")} need the owner's own merge word for that PR; this approval does not cover them.` : d.evidence.refs.length ? "Owner-path gate (R10): none of the named PRs is gated." : null,
    /\bmerge/i.test(a.text) ? "Merge only reviewed, green work, at the reviewed head (pinned); one ledger row per merge." : null,
    a.cost === "paid" || dec.cap != null ? `Spend no more than the cap: $${dec.cap ?? (/\d+(?:\.\d+)?/.exec(a.cap)?.[0] ?? "?")}, on subscription logins only.` : null,
    type === "terminal" ? "This move is the owner's own, at his terminal (publishing, logins, secrets): agents never run it." : null,
    dec.kind === "rejected" ? "Rejected: do not do it." : dec.kind === "held" ? "On hold: do nothing until the owner lifts the hold." : null,
  ].filter(Boolean) as string[];
  const check = dec.kind === "approved" ? `chaos approval check --move ${id} --use` : null;
  const ledgerLines = d.evidence.ledger.slice(0, 6).map((r) => `D${r.id} ${r.kind} ${r.status}: ${r.title} (recommended: ${r.recommended || "-"}; chosen: ${r.chosen || "-"})`);
  const docs = d.evidence.docs.filter((x) => x.found).map((x) => x.cited);
  let why = d.why ?? "(no WHY filed: ask the filer, or read the move page)";
  let evid = refs;
  const build = (md: boolean) => {
    const H = (t: string) => (md ? `\n### ${t}` : `\n${t.toUpperCase()}`);
    const L = (t: string) => (md ? `- ${t}` : `  - ${t}`);
    const C = (t: string) => (md ? `\`${t}\`` : t);
    return [
      md ? `## Owner decision on move #${n}` : `OWNER DECISION ON MOVE #${n}`,
      `(ask ${id}, filed by ${filer}, ${day(a.created_at)})${md ? "" : ""}`,
      "",
      `${md ? "**Decision:** " : "Decision: "}${words(dec)}${dec.at ? ` (${day(dec.at)})` : ""}`,
      H("What to do"),
      L(`${C(a.text)}${a.where_ === "terminal" ? " (at the owner's terminal)" : ""}`),
      ...(d.fold ? d.fold.members.map((m) => L(`${m.title}: ${C(m.text)}`)) : []),
      ...(evid.length ? [L("Pinned to:"), ...evid.map((e) => (md ? `  - ${e}` : `      ${e}`))] : []),
      ...(dec.cap != null ? [L(`Cap: $${dec.cap}`)] : a.cap ? [L(`Cap: ${a.cap}`)] : []),
      ...(d.unblocks.after ? [L(`After move #${d.unblocks.after}.`)] : []),
      H("Why and context"),
      md ? why : plain(why),
      ...(g ? [`Goal: ${g.title}${g.step ? `, step ${g.step.n} of ${g.step.of}: ${g.step.title} (${g.step.state})` : ""}${g.order ? ` · ${g.order.text}` : ""}`] : []),
      ...(d.unblocks.text ? [`Unblocks: ${d.unblocks.text}`] : []),
      H("How to verify"),
      `Done when: ${d.detector.spec} (now: ${d.detector.text})`,
      H("Rules"),
      ...rules.map(L),
      H("Approval"),
      dec.kind === "approved" ? `${dec.approval ? `A${dec.approval}, ` : ""}one use, for ${filer}, from the owner's page session. Check and use it: ${C(check!)}` : "No approval: nothing to act on yet.",
      H("Links"),
      L(`Move page: ${base}/work/move/${id}`),
      ...ledgerLines.map(L),
      ...docs.map((x) => L(x)),
    ].join("\n");
  };
  let text = build(false), markdown = build(true);
  if (o.max) {
    // Fit a paste: shorten WHY, then the evidence; the decision, action, rules and check line stay whole.
    for (let i = 0; i < 6 && text.length > o.max; i++) {
      if (why.length > 300) why = `${why.slice(0, Math.max(300, why.length - (text.length - o.max) - 40))}… (the rest on the move page)`;
      else if (evid.length > 3) evid = [...evid.slice(0, 3), `and ${evid.length - 3} more (move page)`];
      else break;
      text = build(false); markdown = build(true);
    }
    if (text.length > o.max) text = `${text.slice(0, o.max - 40)}\n… (the rest on the move page)`;
  }
  return { text, markdown, decision: dec };
}

/** Where the owner's decision goes: the filer's pane, the master, or the agent inbox. */
function targetOf(db: Database, a: Ask): { pane: string; session_id: string | null } | null {
  if (a.filer_kind === "master" || (!a.filer_pane && a.by === "board")) {
    const s = masterSurface();
    const m = s ? db.query<{ name: string; session_id: string | null }, [string]>("SELECT name, session_id FROM panes WHERE surface = ? AND state != 'gone'").get(s) : null;
    if (m && a.filer_kind === "master") return { pane: m.name, session_id: m.session_id };
    if (!a.filer_pane) {
      const links: number[] = JSON.parse(a.links || "[]");
      const owner = links[0] != null ? db.query<{ owner_pane: string; claimed_by: string | null }, [number]>("SELECT owner_pane, claimed_by FROM items WHERE id = ?").get(links[0]) : null;
      const name = owner?.claimed_by || owner?.owner_pane;
      if (name) { const p = db.query<{ name: string; session_id: string | null }, [string]>("SELECT name, session_id FROM panes WHERE name = ? AND state != 'gone'").get(name); if (p) return { pane: p.name, session_id: p.session_id }; }
      return m ? { pane: m.name, session_id: m.session_id } : null;
    }
  }
  if (!a.filer_pane) return null;
  const p = db.query<{ name: string; session_id: string | null }, [string]>("SELECT name, session_id FROM panes WHERE name = ? AND state != 'gone'").get(a.filer_pane);
  return p ? { pane: p.name, session_id: a.filer_session || p.session_id } : null;
}

const MARK = (id: number) => `[Chaos Board: owner decision, delivered by the board. Not consent by itself: verify with \`chaos approval check --move ${id} --use\` before you act.]`;

/** Deliver the move's brief to its filer, and record how it went on the move. Never throws. */
export async function deliver(db: Database, ctx: Ctx, id: number, o: { run?: any } = {}) {
  const a = getAsk(db, id);
  const record = (to: string | null, status: string, note: string) => {
    const v = { to, at: nowS(), status, note };
    db.run("UPDATE asks SET delivery = ? WHERE id = ?", [JSON.stringify(v), id]);
    db.run("INSERT INTO ask_events (ask_id, at, actor, kind, data) VALUES (?, ?, ?, 'delivered', ?)", [id, v.at, ctx.actor, JSON.stringify(v)]);
    return v;
  };
  if (getSetting<boolean>(db, "moves.deliver") === false) return record(null, "off", "delivery is off (moves.deliver): copy the brief");
  if (!(await deliveryDeps.reachable())) return record(null, "unreachable", "the board can't reach cmux here (a service without it): copy the brief");
  const t = targetOf(db, a);
  if (!t) return record(a.filer_pane || null, "gone", a.filer_pane ? `filer gone (${a.filer_pane}): copy the brief, or Assign to a live pane` : "no pane filed it: it waits in the agent inbox (chaos ask inbox); copy the brief");
  const c = replyCheck(db, t);
  if (!c.ok) return record(t.pane, "not sent", `${c.why}: copy the brief, or Assign to another pane`);
  try {
    const { text } = await briefOf(db, id, { max: 3600, run: o.run });
    const r = await submitReply(db, ctx, t, `${MARK(id)}\n${text}`, `owner decision on move ${id}`, `move:${id}`);
    const status = r.queued === "board" ? "queued" : "delivered";
    logEvent(db, ctx, {}, `move ${id}: owner decision ${status} to ${t.pane}`);
    return record(t.pane, status, r.queued === "board" ? `queued for ${t.pane}: the board sends it when it's at its prompt` : `delivered to ${t.pane}`);
  } catch (e) { return record(t.pane, "not sent", `${(e as Error).message}: copy the brief`); }
}

/** Give a move a new filer (a live pane) and deliver its decision there: the owner's, when the filer is gone. */
export async function assign(db: Database, ctx: Ctx, id: number, pane: string, o: { run?: any } = {}) {
  const a = getAsk(db, id);
  const p = db.query<{ name: string; session_id: string | null; surface: string | null }, [string]>("SELECT name, session_id, surface FROM panes WHERE name = ? AND state != 'gone'").get(String(pane ?? ""));
  if (!p) throw new BoardError(`no live pane named "${pane}"`, "not_found", "pick one the board shows as live");
  // An approval is for one pane (move-actions.ts paneFor): handing an approved move to another pane would deliver a brief
  // its approval doesn't cover. While the approval still counts, it goes only to the pane it names.
  if (a.approval_id != null) {
    const oa = require("./owner-approvals") as typeof import("./owner-approvals");
    let x: ReturnType<typeof oa.get> | null = null;
    try { x = oa.get(db, a.approval_id); } catch { x = null; }
    if (x && x.pane !== p.name && oa.whyNot(db, x) == null)
      throw new BoardError(`move ${a.id} is approved for ${x.pane} (A${x.id}); that approval doesn't cover ${p.name}`, "conflict", `assign it to ${x.pane}, or revoke the approval (chaos approval revoke ${x.id}) and approve again once it is assigned`);
  }
  db.run("UPDATE asks SET filer_pane = ?, filer_session = ?, filer_surface = ?, filer_kind = 'agent' WHERE id = ?", [p.name, p.session_id ?? "", p.surface ?? "", a.id]);
  db.run("INSERT INTO ask_events (ask_id, at, actor, kind, data) VALUES (?, ?, ?, 'assigned', ?)", [a.id, nowS(), ctx.actor, JSON.stringify({ from: a.filer_pane, to: p.name })]);
  return { assigned: p.name, delivery: await deliver(db, ctx, id, o) };
}

/** The agent inbox: the owner's decisions on the moves the caller filed (by pane or session), newest first. */
export function inbox(db: Database, ctx: Ctx) {
  const me = ctx.actor.replace(/^(?:cli|mcp):/, "");
  const rows = db.query<Ask, [string, string]>("SELECT * FROM asks WHERE (filer_pane = ? OR (filer_session != '' AND filer_session = ?)) AND state != '' ORDER BY id DESC LIMIT 50").all(me, ctx.session ?? "\u0000");
  return rows.map((a) => ({ id: a.id, title: a.title, state: a.state, why: a.state_why, decision: decisionOf(db, a), check: a.state === "approved" ? `chaos approval check --move ${a.id} --use` : null, brief: `chaos ask brief ${a.id}` }));
}

export const COMMANDS: Command[] = [
  {
    name: "ask.brief", tool: "ask_brief",
    summary: "A move's agent brief: who filed it, the owner's decision in his words, what to do (the action, pinned heads, the cap, the order), why (WHY, the goal step, live PR and MR states), how to verify it, the rules (the owner-path gate, merge only reviewed work, no spend past the cap), the approval and its check line, and the links. Enough to continue in any pane. --markdown for the markdown variant.",
    props: { id: { type: "integer", description: "the ask id" }, markdown: { type: "boolean", description: "the markdown variant" }, live: { type: "boolean", description: "read PR and MR states live (default true)" } },
    required: ["id"], positional: ["id"],
    run: async (db, a) => { const b = await briefOf(db, a.id, { live: a.live !== false }); return { ...b, compact: a.markdown ? b.markdown : b.text }; },
  },
  {
    name: "ask.inbox", tool: "ask_inbox",
    summary: "Your inbox of owner decisions: the moves you filed that the owner approved, rejected, held or asked about, with the check line for an approval. Read it when the board couldn't paste a decision into your pane.",
    props: {},
    run: (db, _a, ctx) => { const r = inbox(db, ctx); return { decisions: r, compact: r.length ? r.map((x) => `ask ${x.id} ${x.state}: ${x.title}${x.why ? ` (${x.why})` : ""}${x.check ? `\n  before you act: ${x.check}` : ""}\n  brief: ${x.brief}`).join("\n") : "no owner decisions on your moves" }; },
  },
];

/** GET /api/moves/<id>/brief[?markdown=1] (the page's Copy brief); POST /api/moves/<id>/assign is move-actions.ts's. */
export async function handle(db: Database, url: URL): Promise<Response | null> {
  const m = /^\/api\/moves\/(\d+)\/brief$/.exec(url.pathname);
  if (!m) return null;
  try { const b = await briefOf(db, Number(m[1])); return Response.json(b); }
  catch (e) { if (e instanceof BoardError) return Response.json({ ok: false, error: { code: e.code, message: e.message } }, { status: 404 }); throw e; }
}
