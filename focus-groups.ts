// Focus groups (docs/work-items.md "Focus groups"): the Focus page shows at most focus.limit goals (default 5), ranked
// pinned and blocking first, then the critical path (most items waiting on its steps), then the most recent; the rest
// fold under "N more groups". A domain goal (key domain:*) ranks before every other goal, pinned ones too. Each group shows its next 3 steps (the Next 3 ranking, blockers pinned), one progress
// line (its gate steps when it has them, else done of total) and the rest folded. A later-phase step is marked later
// and stays off the landing bar. The short verbs agents set it up with live here too: goal add, goal gate, step add,
// step done, focus limit, focus pin; each takes ids or short titles and prints the next line to type.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { BoardError, item, ops, type Ctx } from "./store";
import { compareNeeds, grantEnds, pinOf, waitsOnMap, type AskKind, type Pin } from "./needs-view";
import { getSetting, setSetting } from "./settings";
import { transition } from "./lifecycle";
import { PRODUCT } from "./config";
import { goalLink, goalsView, stepMove } from "./views";

export const ROLES = ["step", "gate", "later"] as const;
export type Role = (typeof ROLES)[number];
const B = PRODUCT.cli;

export interface StepIn { id: number; title: string; state: string; role: string; key: string | null; tags: string[]; priority: number | null; created_at: number; updated_at: number; ask_kind: AskKind | null; pane: string | null }
export interface GoalIn { id: number; title: string; key?: string | null; status: string; pinned: number; updated_at: number; steps: StepIn[] }

const ago = (s: number) => (s < 5400 ? `${Math.max(1, Math.round(s / 60))} m` : s < 129_600 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86_400)} d`);
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** A step's risk, in plain words: why it blocks (a pin), else an urgent agent priority; null when neither. */
function riskOf(pin: Pin | null, priority: number | null): string | null {
  if (pin) return pin;
  return priority != null && priority <= 1 ? `P${priority}` : null;
}

/** Rank the goals and give each its group facts: next (the step ids to tackle now), landing, more, rank and why. */
export function rankGroups<G extends GoalIn>(db: Database, goals: G[], now = Math.floor(Date.now() / 1000)) {
  const ends = grantEnds(db, now), waits = waitsOnMap(db);
  const rank = compareNeeds("next");
  const out = goals.map((g) => {
    const steps = g.steps.map((s) => {
      const pinned = s.state === "done" ? null : pinOf({ key: s.key, tags: s.tags }, ends, now);
      return { ...s, role: (ROLES as readonly string[]).includes(s.role) && s.role ? s.role : "step", pinned, unblocks_n: s.state === "done" ? 0 : waits.get(s.id)?.length ?? 0, risk: s.state === "done" ? null : riskOf(pinned, s.priority), age_s: Math.max(0, now - s.created_at) };
    });
    const open = steps.filter((s) => s.state !== "done");
    // The Next 3 ranking: a pin first, then the most items waiting on it, then the ask kind (a step that
    // doesn't need the owner ranks as an FYI), then the oldest. Later-phase steps wait their turn.
    const order = open.filter((s) => s.role !== "later")
      .sort((a, b) => rank({ ...a, ask_kind: a.ask_kind ?? "fyi" }, { ...b, ask_kind: b.ask_kind ?? "fyi" }));
    const next = order.slice(0, 3).map((s) => s.id);
    const gates = steps.filter((s) => s.role === "gate"), later = steps.filter((s) => s.role === "later").length;
    const counted = gates.length ? gates : steps.filter((s) => s.role !== "later");
    const done = counted.filter((s) => s.state === "done").length;
    const landing = {
      gates: gates.length > 0, done, total: counted.length, later,
      text: `${gates.length ? `landing: ${done} of ${plural(counted.length, "gate step")}` : `${done} of ${counted.length} done`}${later ? ` · ${later} later` : ""}`,
    };
    const blocking = open.filter((s) => s.pinned).length;
    const waiting = open.reduce((k, s) => k + s.unblocks_n, 0);
    const recent = Math.max(g.updated_at, ...steps.map((s) => s.updated_at));
    const domain = String(g.key ?? "").startsWith("domain:");
    const why = domain ? "domain" : g.pinned ? "pinned" : blocking ? `${blocking} blocking` : waiting ? `${waiting} wait on its steps` : `active ${ago(now - recent)} ago`;
    return { ...g, steps, next, more: steps.length - next.length, landing, why, _k: [g.status === "done" ? 1 : 0, domain ? 0 : 1, g.pinned ? 0 : 1, -blocking, -waiting, -recent, g.id] };
  });
  out.sort((a, b) => { for (let i = 0; i < a._k.length; i++) if (a._k[i] !== b._k[i]) return a._k[i] - b._k[i]; return 0; });
  return out.map(({ _k, ...g }, i) => ({ ...g, rank: i + 1 }));
}

export const focusLimit = (db: Database) => getSetting<number>(db, "focus.limit");

/**
 * An item by id ("233" or "#233") or a short title: the open item whose title is it, else starts with it, else
 * holds it (ignoring case). goal = goals only; step = anything but a goal; item = any kind. Ambiguous or missing:
 * the error names the fix.
 */
export function refId(db: Database, v: unknown, what: "goal" | "step" | "item"): number {
  const s = String(v ?? "").trim().replace(/^#/, "");
  if (!s) throw new BoardError(`name the ${what}: its id or a few words of its title`, "invalid", what === "goal" ? `${B} goals lists them` : `${B} search "<words>"`);
  if (/^\d+$/.test(s)) {
    const i = item(db, Number(s));
    if (what === "goal" && i.kind !== "goal") throw new BoardError(`#${s} is not a goal`, "invalid", `${B} goal add "<title>" makes one; ${B} goals lists them`);
    return i.id;
  }
  const rows = db.query<{ id: number; title: string }, []>(`SELECT id, title FROM live_items WHERE status = 'open'${what === "item" ? "" : ` AND kind ${what === "goal" ? "=" : "!="} 'goal'`} ORDER BY id`).all();
  const t = s.toLowerCase();
  for (const test of [(x: string) => x === t, (x: string) => x.startsWith(t), (x: string) => x.includes(t)]) {
    const hit = rows.filter((r) => test(r.title.toLowerCase()));
    if (hit.length === 1) return hit[0].id;
    if (hit.length > 1) throw new BoardError(`"${s}" matches ${hit.length} open ${what}s: ${hit.slice(0, 4).map((r) => `#${r.id} ${r.title}`).join(", ")}${hit.length > 4 ? ", …" : ""}`, "invalid", `pass the id, e.g. #${hit[0].id}`);
  }
  throw new BoardError(`no open ${what} matches "${s}"`, "not_found", what === "goal" ? `${B} goals lists the goals` : `${B} find ${s}`);
}
const refIds = (db: Database, v: unknown, what: "goal" | "step") => (Array.isArray(v) ? v : String(v ?? "").split(",")).map((x) => String(x).trim()).filter(Boolean).map((x) => refId(db, x, what));

/** Give steps a role in a goal (linking any that aren't its steps yet). */
export function setRole(db: Database, ctx: Ctx, goal: number, ids: number[], role: Role) {
  const changed: number[] = [];
  for (const id of ids) {
    const cur = db.query<{ role: string }, [number, number]>("SELECT role FROM goal_links WHERE goal_id = ? AND item_id = ?").get(goal, id);
    if (!cur) goalLink(db, ctx, goal, id);
    const want = role === "step" ? "" : role;
    if (cur?.role === want) continue;
    db.run("UPDATE goal_links SET role = ? WHERE goal_id = ? AND item_id = ?", [want, goal, id]);
    changed.push(id);
  }
  return changed;
}

/** One goal's next line and landing, for the hint every verb prints. */
function groupOf(db: Database, goal: number) {
  return (goalsView(db).goals as any[]).find((x) => x.id === goal) ?? null;
}
function hint(db: Database, goal: number): string {
  const g = groupOf(db, goal);
  if (!g) return "";
  const s = g.order.current;
  return `${g.order.text}${g.landing.gates ? ` · ${g.landing.text}` : ""}${s ? ` · step ${s.n} is #${s.id} ${s.title} → ${B} step done ${s.id} "<evidence>"` : ` · nothing open → ${B} item done ${goal} "<evidence>"`}`;
}
const goalsOfStep = (db: Database, id: number) => db.query<{ goal_id: number }, [number]>("SELECT goal_id FROM goal_links l JOIN items g ON g.id = l.goal_id WHERE l.item_id = ? AND g.status = 'open' ORDER BY l.created_at").all(id).map((r) => r.goal_id);
const list = (v: unknown) => (Array.isArray(v) ? v.map(String) : v == null ? [] : [String(v)]).map((s) => s.trim()).filter(Boolean);

const STEPS = { type: "array" as const, items: { type: "string" as const }, description: "" };
const reason = { type: "string" as const, description: "why (stored in history)" };

export const COMMANDS: Command[] = [
  {
    name: "goal.add", tool: "goal_add",
    summary: 'Make a goal and its steps in one line: goal add "Launch" --gate "run done" --gate "audit read" --later "policy compare". Gate steps make its landing bar; --step adds plain steps; --later steps are a later phase (off the bar). Prints the next line to type.',
    props: {
      title: { type: "string", description: "the goal, a few words" },
      gate: { ...STEPS, description: "a step that gates landing (repeat the flag; a comma also separates)" },
      step: { ...STEPS, description: "a plain step (repeat the flag)" },
      later: { ...STEPS, description: "a later-phase step: shown as later, not on the landing bar (repeat the flag)" },
      table: { type: "string", description: "its table (default Work)" },
      owner: { type: "string", description: "owner pane of the goal and its steps" },
      reason,
    },
    required: ["title"], positional: ["title"], write: true,
    run: (db, a, ctx) => {
      const table = String(a.table ?? "Work"), owner = a.owner ? String(a.owner) : undefined;
      const goal = ops.itemAdd(db, ctx, table, String(a.title), { kind: "goal", owner_pane: owner });
      const made: Record<Role, number[]> = { gate: [], step: [], later: [] };
      for (const role of ["gate", "step", "later"] as Role[]) for (const t of list(a[role])) {
        const id = ops.itemAdd(db, ctx, table, t, { owner_pane: owner });
        goalLink(db, ctx, goal, id);
        setRole(db, ctx, goal, [id], role);
        made[role].push(id);
      }
      const ids = (r: Role) => made[r].map((x) => `#${x}`).join(" ");
      const parts = (["gate", "step", "later"] as Role[]).filter((r) => made[r].length).map((r) => `${plural(made[r].length, r === "later" ? "later step" : `${r === "gate" ? "gate " : ""}step`)} ${ids(r)}`);
      return { goal, steps: made, compact: `goal #${goal} "${a.title}"${parts.length ? `: ${parts.join(", ")}` : ""}\n${made.gate.length + made.step.length ? hint(db, goal) : `next: ${B} step add ${goal} "<step>" --gate`}` };
    },
  },
  ...(["gate", "later", "step"] as Role[]).map((role): Command => ({
    name: `goal.${role}`, tool: `goal_${role}`,
    summary: role === "gate" ? "Mark steps as gate steps of a goal (its landing bar counts them): goal gate 228 233,234. Ids or short titles; a step not linked yet is linked."
      : role === "later" ? "Mark steps as later-phase steps of a goal (shown as later, off the landing bar): goal later 228 235."
      : "Make steps plain steps of a goal again (neither gate nor later), linking any that aren't: goal step 228 236.",
    props: { goal: { type: "string", description: "the goal: id or a few words of its title" }, steps: { type: "string", description: "steps: ids or titles, comma-separated" }, reason },
    required: ["goal", "steps"], positional: ["goal", "steps"], write: true,
    run: (db, a, ctx) => {
      const goal = refId(db, a.goal, "goal"), ids = refIds(db, a.steps, "step");
      const changed = setRole(db, ctx, goal, ids, role);
      return { goal, changed, compact: `#${goal}: ${changed.length ? `${changed.map((x) => `#${x}`).join(" ")} now ${role === "step" ? "plain steps" : role === "gate" ? "gate steps" : "later"}` : "nothing to change"}\n${hint(db, goal)}` };
    },
  })),
  {
    name: "step.add", tool: "step_add",
    summary: 'Add a step to a goal: step add 228 "write the audit" [--gate | --later]. The goal by id or a few words of its title; the step lands in the goal\'s table.',
    props: { goal: { type: "string", description: "the goal: id or title words" }, title: { type: "string", description: "the step" }, gate: { type: "boolean", description: "a gate step (on the landing bar)" }, later: { type: "boolean", description: "a later-phase step (off the bar)" }, owner: { type: "string", description: "owner pane" }, reason },
    required: ["goal", "title"], positional: ["goal", "title"], write: true,
    run: (db, a, ctx) => {
      if (a.gate && a.later) throw new BoardError("a step is a gate step or a later one, not both", "invalid", "drop --gate or --later");
      const goal = refId(db, a.goal, "goal"), g = item(db, goal);
      const tname = db.query<{ name: string }, [number]>("SELECT name FROM tables WHERE id = ?").get(g.table_id)!.name;
      const id = ops.itemAdd(db, ctx, tname, String(a.title), { owner_pane: a.owner ? String(a.owner) : undefined });
      goalLink(db, ctx, goal, id);
      setRole(db, ctx, goal, [id], a.gate ? "gate" : a.later ? "later" : "step");
      return { goal, step: id, compact: `#${id} added to goal #${goal}${a.gate ? " as a gate step" : a.later ? " as later" : ""}\n${hint(db, goal)}` };
    },
  },
  {
    name: "step.move", tool: "step_move",
    summary: "Move a step to another place in its goal's numbered order: step move 228 233 1 puts #233 first. The others keep their order; the move is logged. Reordering is the owner's call: an agent passes --reason quoting the ask.",
    props: { goal: { type: "string", description: "the goal: id or title words" }, step: { type: "string", description: "the step: id or title words" }, to: { type: "integer", description: "its new place, from 1" }, reason },
    required: ["goal", "step", "to"], positional: ["goal", "step", "to"], write: true, ownerCall: () => true,
    run: (db, a, ctx) => {
      const goal = refId(db, a.goal, "goal"), id = refId(db, a.step, "step");
      const r = stepMove(db, ctx, goal, id, a.to);
      const g = groupOf(db, goal);
      return { goal, step: id, ...r, order: g?.order ?? null, compact: `#${id} ${r.changed ? `moved from step ${r.from} to step ${r.to}` : `already step ${r.to}`} of goal #${goal}${g ? `\n${g.order.text}` : ""}` };
    },
  },
  {
    name: "step.done", tool: "step_done",
    summary: 'Mark a step done with its evidence: step done 233 "run 41 green". The step by id or a few words of its title; prints its goal\'s landing and the next step.',
    props: { step: { type: "string", description: "the step: id or title words" }, evidence: { type: "string", description: "what proves it is done (MR merged, run id, file)" }, reason },
    required: ["step", "evidence"], positional: ["step", "evidence"], write: true,
    run: (db, a, ctx) => {
      const id = refId(db, a.step, "step");
      const changed = transition(db, ctx, id, "done", String(a.evidence));
      const goals = goalsOfStep(db, id);
      return { step: id, changed, goals, compact: `#${id} done${changed ? "" : " (already)"}: ${a.evidence}${goals.map((g) => `\n#${g} ${hint(db, g)}`).join("")}` };
    },
  },
  {
    name: "focus.limit", tool: "focus_limit",
    summary: "How many task groups (goals) the Focus page shows before the rest fold under \"N more groups\" (default 5): focus limit 5. With no number, prints it.",
    props: { n: { type: "integer", description: "groups to show (1-50)" }, reason }, positional: ["n"], write: true,
    run: (db, a, ctx) => {
      if (a.n != null) setSetting(db, ctx, "focus.limit", a.n);
      const n = focusLimit(db);
      return { limit: n, compact: `Focus shows ${plural(n, "group")}${a.n == null ? "" : " (set)"}\nnext: ${B} focus pin <goal> puts one first` };
    },
  },
  ...([["pin", true], ["unpin", false]] as const).map(([v, on]): Command => ({
    name: `focus.${v}`, tool: `focus_${v}`,
    summary: on ? "Pin a goal to the top of the Focus page (before blocking and critical-path goals): focus pin 228. Id or title words." : "Unpin a goal: it ranks by blocking, critical path and recency again.",
    props: { goal: { type: "string", description: "the goal: id or title words" }, reason }, required: ["goal"], positional: ["goal"], write: true,
    run: (db, a, ctx) => {
      const goal = refId(db, a.goal, "goal");
      const changed = ops.itemPin(db, ctx, goal, on);
      return { goal, changed, compact: `#${goal} ${on ? "pinned first" : "unpinned"} on Focus\n${hint(db, goal)}` };
    },
  })),
];

export async function handle(): Promise<Response | null> { return null; }
