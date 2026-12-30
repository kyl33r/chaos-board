// Acting on a move from the page (docs/your-moves.md, "Acting on a move"): approve, approve with a cap, reject, hold, or ask
// why. Only the owner acts here, and only from the owner's browser session (owner-session.ts: a cookie a terminal login
// started, plus its CSRF token). Anything else that calls these endpoints (an agent on this machine, a script) is refused, and
// the refusal is a ledger row.
//
// An approval is an owner approval like the terminal's (owner-approvals.ts, channel page:owner): the action is
// "move <ask> at <digest> [cap $N]", the digest binding the move's exact text, the heads of the PRs and MRs it names, and the
// cap. One use, for one pane (the one that filed the move or owns its item), for a day. The pane hears about it, checks it
// with `chaos approval check --move <ask> --use` (which works the digest out again, so an edited move or a moved head no
// longer counts), and acts. The move reads "approved · waiting for agent" until its detector closes it.
//
// Terminal moves (publishing, logins, secrets, credentials, lines typed at the owner's terminal) are never approved here.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { Command } from "./api";
import { BoardError, logEvent, type Ctx } from "./store";
import { can } from "./rules";
import { get as getAsk, by as byOf, moveType, numbered, type Ask } from "./moves";
import { moveDetail } from "./move-detail";
import { ownerPage } from "./owner-session";
import * as oa from "./owner-approvals";
import * as ledger from "./decisions";
import { deliver, assign } from "./move-brief";
import { realRunner, type Runner } from "./forge";
import { redact } from "./prompt";

const nowS = () => Math.floor(Date.now() / 1000);
const DAY_S = 86_400;
const PAGE: Ctx = { actor: "ui", role: "owner", browser: true };
export const ACTIONS = ["approve", "reject", "hold", "ask"] as const;
export type MoveAction = (typeof ACTIONS)[number];

const capOf = (s: string) => { const m = /\$?\s*(\d+(?:\.\d{1,2})?)/.exec(s ?? ""); return m ? Number(m[1]) : null; };
const clean = (v: unknown, max: number) => {
  const s = String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);
  if (redact(s) !== s) throw new BoardError("that looks like it holds a secret value", "invalid", "never put a secret on the board");
  return s;
};

/** The pane a move's approval is for: the agent that filed it, else the pane that owns its item, else the master. */
function paneFor(db: Database, a: Ask): { pane: string; item: number | null } {
  const links: number[] = JSON.parse(a.links || "[]");
  const item = links[0] ?? a.step_id ?? null;
  if (a.filer_pane) return { pane: a.filer_pane, item };
  if (a.by && !["board", "owner", "ui", "cli"].includes(a.by)) return { pane: a.by, item };
  const i = item != null ? db.query<{ owner_pane: string; claimed_by: string | null }, [number]>("SELECT owner_pane, claimed_by FROM items WHERE id = ?").get(item) : null;
  const owner = i?.claimed_by || i?.owner_pane;
  if (owner) return { pane: owner, item };
  const master = db.query<{ name: string }, [string]>("SELECT name FROM panes WHERE surface = ?").get(String((require("./jump") as typeof import("./jump")).masterSurface() ?? ""));
  return { pane: master?.name ?? "master", item };
}

/** The digest an approval binds: the move's exact text, the cap, and each PR or MR it names at its head (or its state). */
export async function bindingOf(db: Database, id: number, cap: number | null, run: Runner = realRunner) {
  const a = getAsk(db, id);
  const d = await moveDetail(db, id, { live: true, run, fresh: true }); // read now: an approval binds to the heads as they are
  const heads = d.evidence.refs.map((r) => [r.ref, r.head ?? r.state]).sort((x, y) => String(x[0]).localeCompare(String(y[0])));
  const digest = createHash("sha256").update(JSON.stringify([id, a.text, cap, heads])).digest("hex");
  return { digest, heads, text: a.text, cap };
}
const whatOf = (id: number, digest: string, cap: number | null) => `move ${id} at ${digest.slice(0, 16)}${cap != null ? ` cap $${cap}` : ""}`;

function setState(db: Database, a: Ask, state: string, why: string, approval: number | null = null) {
  db.run("UPDATE asks SET state = ?, state_why = ?, approval_id = ? WHERE id = ?", [state, why, approval, a.id]);
}
function askEvent(db: Database, id: number, actor: string, kind: string, data: Record<string, unknown>) {
  db.run("INSERT INTO ask_events (ask_id, at, actor, kind, data) VALUES (?, ?, ?, ?, ?)", [id, nowS(), actor, kind, JSON.stringify(data)]);
}
const numberOf = (db: Database, id: number) => numbered(db).moves.find((m) => m.ids.includes(id))?.n ?? null;

/**
 * The owner's action on a move. `session` is the owner session the request proved (ownerPage); the caller checks it first.
 * approve: { cap?, over? } (a cap above the move's own needs over: true, the page's second confirm). reject, hold:
 * { reason? }. ask: { question }.
 */
export async function act(db: Database, session: number, id: number, action: MoveAction, a: { cap?: unknown; over?: unknown; reason?: unknown; question?: unknown }, run: Runner = realRunner) {
  const m = getAsk(db, id);
  if (m.status !== "open") throw new BoardError(`move is ${m.status}`, "conflict", "look again");
  const { pane } = paneFor(db, m), n = numberOf(db, id) ?? id;
  const ctx: Ctx = { ...PAGE, session: `owner-page:${session}` };
  if (action === "approve") {
    const type = moveType(m);
    if (type === "terminal") throw new BoardError("this move is typed at your own terminal: publishing, logins, secrets and credentials are never approved from the page", "forbidden", "Open in terminal shows its lines");
    // The same rule as every owner approval (owner-approvals.ts approve): once a passkey is enrolled, approvals are
    // phone-only, signed with Face ID. A page session is not a signature.
    if ((require("./passkey") as typeof import("./passkey")).phoneOnly(db)) throw new BoardError("approvals are phone-only since a passkey was enrolled: a move isn't approved from a page session", "forbidden", "the pane asks with chaos approval request, and you approve that with Face ID on the phone; Reject and Hold still work here");
    const stated = m.cost === "paid" ? capOf(m.cap) : null;
    const cap = m.cost === "paid" ? (a.cap == null || a.cap === "" ? stated : Number(a.cap)) : null;
    if (m.cost === "paid") {
      if (cap == null || !Number.isFinite(cap) || cap <= 0) throw new BoardError("a paid move is approved with a cap", "invalid", "set the cap");
      if (stated != null && cap > stated && a.over !== true) throw new BoardError(`$${cap} is above the move's own cap ($${stated}): confirm it again`, "conflict", "confirm the higher cap");
    }
    const b = await bindingOf(db, id, cap, run);
    const what = whatOf(id, b.digest, cap);
    const x = oa.record(db, ctx, "page:owner", { act: oa.parseAction(what), pane, until: nowS() + DAY_S, uses: 1, proof: `session:${session}` });
    db.run("UPDATE owner_approvals SET binding = ? WHERE id = ?", [JSON.stringify({ move: id, digest: b.digest, cap_usd: cap, heads: b.heads }), x.id]);
    setState(db, m, "approved", `A${x.id}${cap != null ? ` · cap $${cap}` : ""}`, x.id);
    askEvent(db, id, ctx.actor, "approved", { approval: x.id, pane, cap, heads: b.heads });
    // A move the master filed is a decision for the master: the owner's decision is its own ledger row too.
    const owned = m.filer_kind === "master" ? ledger.decide(db, ctx, { kind: "decision", project: "all", title: `Owner decided: ${m.title}`.slice(0, 200), recommended: m.text.slice(0, 500), chosen: `approved${cap != null ? ` with cap $${cap}` : ""}: ${m.text}`.slice(0, 500), basis: "owner", status: "applied", why: `on the page (session S${session}); approval A${x.id}` }).id : null;
    const delivery = await deliver(db, ctx, id, { run });
    return { move: id, approval: x.id, what, pane, cap, delivery, ...(owned ? { ledger: owned } : {}) };
  }
  if (action === "reject" || action === "hold") {
    const reason = clean(a.reason, 300);
    const row = ledger.decide(db, ctx, { kind: "decision", project: "all", title: `Owner ${action === "reject" ? "rejected" : "held"} move #${n}: ${m.title}`.slice(0, 200), recommended: m.text.slice(0, 500), chosen: `${action === "reject" ? "rejected" : "on hold"}${reason ? `: ${reason}` : ""}`.slice(0, 500), basis: "owner", status: "applied", why: `from the owner's page session S${session}` });
    setState(db, m, action === "reject" ? "rejected" : "held", reason, null);
    askEvent(db, id, ctx.actor, action === "reject" ? "rejected" : "held", { reason, ledger: row.id });
    return { move: id, state: action === "reject" ? "rejected" : "held", ledger: row.id, delivery: await deliver(db, ctx, id, { run }) };
  }
  const q = clean(a.question, 500);
  if (!q) throw new BoardError("ask a question", "invalid", "type it first");
  setState(db, m, "asked", q, m.approval_id);
  askEvent(db, id, ctx.actor, "question", { text: q });
  return { move: id, state: "asked", delivery: await deliver(db, ctx, id, { run }) };
}

/** A refused page action: a ledger row (the owner reviews it), so a caller faking the page is on the record. */
function refused(db: Database, id: number, action: string, why: string, req: Request) {
  try {
    ledger.decide(db, { actor: "ui", role: "agent" }, { kind: "audit", project: "all", title: `Refused: ${action} on move ${id} without the owner's page session`.slice(0, 200), recommended: "refuse", chosen: "refused",
      basis: "default", status: "applied", why: `${why}; from ${req.headers.get("user-agent")?.slice(0, 80) ?? "no user agent"}`.slice(0, 300) });
  } catch { /* the refusal stands without its row */ }
  logEvent(db, { actor: "ui", role: "agent" }, {}, `refused: ${action} on move ${id} (${why})`);
}

/** An agent answers the owner's question on a move (shown on the move page). */
export function answer(db: Database, ctx: Ctx, id: number, text: unknown) {
  const m = getAsk(db, id);
  const t = clean(text, 1000);
  if (!t) throw new BoardError("the answer is empty", "invalid", `chaos ask answer ${id} "<answer>"`);
  askEvent(db, id, ctx.actor, "answer", { text: t });
  if (m.state === "asked") setState(db, m, "answered", t.slice(0, 300), m.approval_id);
  logEvent(db, ctx, {}, `move ${id} answered by ${byOf(ctx.actor)}`);
  return { move: id, answered: true };
}

/**
 * The pane, before it acts on an approved move: does the owner's approval still cover the move as it is now? Works the
 * digest out again (text, heads, cap) and checks the approval through the usual check (`use` consumes it).
 */
export async function checkMove(db: Database, ctx: Ctx, id: number, o: { pane?: unknown; use?: unknown }, run: Runner = realRunner): Promise<oa.CheckOut & { what: string | null }> {
  oa.ensure(db);
  const rows = db.query<{ id: number; what: string; binding: string }, []>("SELECT id, what, binding FROM owner_approvals WHERE kind = 'move' ORDER BY id DESC").all()
    .filter((r) => JSON.parse(r.binding).move === id);
  if (!rows.length) return { ok: false, approval: null, why: `no owner approval for move ${id}`, what: null };
  const cap = JSON.parse(rows[0].binding).cap_usd ?? null;
  const b = await bindingOf(db, id, cap, run);
  const what = whatOf(id, b.digest, cap);
  if (!rows.some((r) => r.what === what)) return { ok: false, approval: oa.get(db, rows[0].id), why: `move ${id} changed since the owner approved it (its text, a head or the cap): ask again`, what };
  return { ...can<oa.CheckOut>(db, { pane: null, agent_token: "" }, { action: what, resource: "approvals", detail: { ctx, pane: o.pane, use: o.use } }).hold, what };
}

/** POST /api/moves/<id>/act { action, cap?, over?, reason?, question? } and /assign { pane }: the owner's page session only. */
export async function handle(db: Database, url: URL, req: Request): Promise<Response | null> {
  const as = /^\/api\/moves\/(\d+)\/assign$/.exec(url.pathname);
  if (as && req.method === "POST") {
    const g = ownerPage(db, req), id = Number(as[1]);
    if (!g.ok) { refused(db, id, "assign", g.why, req); return Response.json({ error: `the owner's, from the owner's page session: ${g.why}`, code: "forbidden" }, { status: 403 }); }
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    try { return Response.json({ ok: true, ...(await assign(db, { ...PAGE, session: `owner-page:${g.session}` }, id, String(body.pane ?? ""))) }); }
    catch (e) { if (e instanceof BoardError) return Response.json({ error: e.message, code: e.code }, { status: e.code === "not_found" ? 404 : 400 }); throw e; }
  }
  const m = /^\/api\/moves\/(\d+)\/act$/.exec(url.pathname);
  if (!m) return null;
  if (req.method !== "POST") return Response.json({ error: "not found" }, { status: 404 });
  const id = Number(m[1]);
  const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
  const action = String(body.action ?? "") as MoveAction;
  if (!(ACTIONS as readonly string[]).includes(action)) return Response.json({ error: `action is one of ${ACTIONS.join(", ")}`, code: "invalid" }, { status: 400 });
  const g = ownerPage(db, req);
  if (!g.ok) { refused(db, id, action, g.why, req); return Response.json({ error: `the owner's, from the owner's page session: ${g.why}`, code: "forbidden", fix: "the owner runs chaos owner login in a terminal of their own" }, { status: 403 }); }
  try {
    return Response.json({ ok: true, ...(await act(db, g.session, id, action, body)) });
  } catch (e) {
    if (e instanceof BoardError) return Response.json({ error: e.message, code: e.code, fix: e.fix }, { status: e.code === "forbidden" ? 403 : e.code === "not_found" ? 404 : e.code === "invalid" ? 400 : 409 });
    throw e;
  }
}

export const COMMANDS: Command[] = [
  {
    name: "ask.answer", tool: "ask_answer", write: true,
    summary: "Answer the owner's question on a move (Ask why on its page): the answer shows on the move page under the question.",
    props: { id: { type: "integer", description: "the ask id" }, text: { type: "string", description: "your answer, in plain words" } },
    required: ["id", "text"], positional: ["id", "text"],
    run: (db, a, ctx) => answer(db, ctx, a.id, a.text),
  },
];
