// The rules engine (docs/grants.md, "One decision"): every gate asks one question, can(who, action, resource,
// target), and gets one answer with its reason: "covered by grant G42 until 2027-01-13", "needs an owner approval",
// "denied by rule table delete *". Grants, the owner's rules and owner approvals are read by the same code.
//
// Each resource's decider calls the check its store has always run (an ops grant's digest and journal row, a cleanup
// grant's scope digest, an identity grant's scope, a rule's deny-ask-allow order, an approval's uses and channel), so
// routing a gate through here changes no answer: test/rules.test.ts runs each store's check and can() side by side, and
// fails when a module outside this file calls a store's check itself. What a gate does with the answer (journal it,
// consume an approval's use, spend a cap) stays the gate's. `chaos grant explain` asks the same function.
import type { Database } from "bun:sqlite";
import { basename } from "node:path";
import { nowS, localDay } from "./clock";
import { PRODUCT } from "./config";
import type { Ctx } from "./store";

const B = PRODUCT.cli;

/** allow: go ahead. ask: the owner decides first (a line to type, an Approvals card). deny: refused. pass: no rule or grant has an opinion; the command's own checks decide. */
export type Outcome = "allow" | "ask" | "deny" | "pass";

/** Who asks: the pane and the agent token it carries (grant-ledger.ts callerOf gives both). */
export interface Who { pane: string | null; agent_token: string }

/**
 * One question. `resource` is a grant path (ops/<op>, resources/storage, resources/memory, identity/github/alt,
 * perms/board, perms/external, approvals/<pane>, plugins/<id>, secrets/<NAME>); `action` what the caller wants to
 * do there; `target` the machine, holder or repository it is for; `detail` what the decider reads (a command, its
 * argv, the rows a cleanup removes).
 */
export interface Req { action: string; resource: string; target?: string | null; detail?: Record<string, any>; now?: number }

export interface Decision<H = unknown> {
  outcome: Outcome;
  /** One sentence: why. */
  reason: string;
  /** The grant that decided it: G<ledger row> when the ledger has its row, else <store>:<id>. */
  grant: string | null;
  /** The rule that decided it (a pattern, an external rule id), when a rule did. */
  rule: string | null;
  /** What the owner types to make it an allow, when there is such a line. */
  line: string | null;
  /** The decision path, one step per line, for `chaos grant explain`. */
  path: string[];
  /** The store's own answer (a grant row, a set of kinds, a verdict): what the gate reads next. */
  hold: H;
}

const day = (s: number) => localDay(s * 1000);

/** G<id> for a store's grant: its grant-ledger row (decisions.audit key "<source>:<ref>"), newest first. */
export function grantId(db: Database, source: string, ref: string | number): string {
  try {
    const r = db.query<{ id: number }, [string]>("SELECT id FROM decisions WHERE audit != '' AND json_extract(audit, '$.key') = ? AND json_extract(audit, '$.event') = 'grant' ORDER BY id DESC LIMIT 1").get(`${source}:${ref}`);
    if (r) return `G${r.id}`;
  } catch { /* no ledger yet */ }
  return `${source}:${ref}`;
}

const out = <H>(d: Omit<Decision<H>, "path"> & { path?: string[] }): Decision<H> => ({ ...d, path: d.path ?? [d.reason] });

// ---- the deciders: one per resource, each over its store's own check ----

type Decider = (db: Database, who: Who, r: Req, now: number) => Decision<any>;

/** ops/<op> run: the op's live grant for this caller (ops.ts grantFor: holder, end, digest, version, journal row, chain). */
const opsDecider: Decider = (db, who, r, now) => {
  const o = require("./ops") as typeof import("./ops");
  const op = r.detail?.op ?? o.findOp(db, r.resource.slice(4));
  const g = o.grantFor(db, op, now, r.detail?.anyHolder ? undefined : who);
  if ("why" in g) return out({ outcome: "ask", reason: g.why, grant: null, rule: null, line: o.ownerGrantLine(op, now, who.pane), hold: g });
  const id = grantId(db, "ops", g.grant.id);
  return out({ outcome: "allow", reason: `covered by grant ${id} until ${day(g.grant.until)}${g.grant.cap_usd != null ? `, $${g.grant.used_usd} of $${g.grant.cap_usd} used` : ""}`, grant: id, rule: null, line: null, hold: g });
};

/**
 * resources/storage clean <host>: the machine's cleanup grant (storage-grants.ts liveCleanGrant) and, with
 * detail.removals, whether it covers every row. clear-cache <host>: the cache classes live grants for this caller name
 * (detail.anyHolder: every holder's); with detail.kind, whether that one is among them.
 */
const storageDecider: Decider = (db, who, r, now) => {
  const s = require("./storage-grants") as typeof import("./storage-grants");
  const host = String(r.target ?? "");
  if (r.action === "clear-cache") {
    const kinds = s.liveCacheKinds(db, host, now, r.detail?.anyHolder ? undefined : who);
    const k = r.detail?.kind as string | undefined;
    if (k == null) return out({ outcome: kinds.size ? "allow" : "ask", reason: kinds.size ? `live grants name ${[...kinds].sort().join(", ")} on ${host}` : `no live grant names a cache class on ${host}`, grant: null, rule: null, line: kinds.size ? null : s.ownerGrantLine(host, ["caches"], 0, now), hold: kinds });
    return out({ outcome: kinds.has(k) ? "allow" : "ask", reason: kinds.has(k) ? `a live grant names ${k} on ${host}` : `no live grant names ${k} on ${host}`, grant: null, rule: null, line: kinds.has(k) ? null : s.ownerGrantLine(host, [k], 0, now), hold: kinds });
  }
  const g = s.liveCleanGrant(db, host, now, r.detail?.anyHolder ? undefined : who);
  if ("why" in g) return out({ outcome: "ask", reason: g.why, grant: null, rule: null, line: r.detail?.line ?? null, hold: { grant: null, why: g.why, missing: [] } });
  const id = grantId(db, "storage-clean", g.grant.id);
  const missing = r.detail?.removals ? s.uncovered(g.grant, r.detail.removals) : [];
  if (missing.length) return out({ outcome: "ask", reason: `grant ${id} doesn't cover ${missing.length} row${missing.length === 1 ? "" : "s"}: ${missing[0].what} (${missing[0].why})`, grant: id, rule: null, line: r.detail?.line ?? null, hold: { grant: g.grant, why: null, missing } });
  return out({ outcome: "allow", reason: `covered by grant ${id} until ${day(g.grant.until)}`, grant: id, rule: null, line: null, hold: { grant: g.grant, why: null, missing } });
};

/** resources/<kind> allocate <machine>: the holder's standing grant there (resource-alloc.ts) and whether detail.amount fits what's left of it. */
const allocDecider: Decider = (db, _who, r, now) => {
  const a = require("./resource-alloc") as typeof import("./resource-alloc");
  const kind = r.resource.slice("resources/".length) as Parameters<typeof import("./resource-alloc").fmt>[0];
  const machine = String(r.target ?? "").toLowerCase(), holder = String(r.detail?.holder ?? "");
  const g = a.liveGrant(db, holder, machine, kind, now);
  const line = r.detail?.line ?? null;
  if (!g) return out({ outcome: "ask", reason: `no standing grant lets ${holder} allocate ${kind} on ${machine}`, grant: null, rule: null, line, hold: { grant: null, held: 0 } });
  const held = a.heldUnder(db, holder, machine, kind);
  const id = grantId(db, "resource", g.id);
  const fits = r.detail?.amount == null || held + Number(r.detail.amount) <= g.max_amount;
  return out({ outcome: fits ? "allow" : "ask", reason: fits ? `covered by grant ${id} until ${day(g.until)}` : `over grant ${id}'s ${a.fmt(kind, g.max_amount)} (${a.fmt(kind, held)} held)`, grant: id, rule: null, line: fits ? null : line, hold: { grant: g, held } });
};

/**
 * identity/<id> run: a live grant for the pane whose scope covers detail.argv (identities.ts liveGrants, covers).
 * env: a live grant with an open scope. lease: any live grant.
 */
const identityDecider: Decider = (db, who, r, now) => {
  const i = require("./identities") as typeof import("./identities");
  const id = r.resource.slice("identity/".length), holder = String(r.target ?? who.pane ?? "");
  const live = i.liveGrants(db, id, holder, now);
  const argv: string[] = r.detail?.argv ?? [];
  const hit = r.action === "env" ? live.find((g) => !g.scope.length) : r.action === "lease" ? live[0] : live.find((g) => i.covers(g.scope, argv));
  if (!hit) {
    const reason = r.action === "env" ? `no live grant with an open scope lets ${holder || "you"} take ${id}'s env` : r.action === "lease" ? `no live grant covers ${holder} on ${id}` : `no live grant lets ${holder || "you"} run ${basename(argv[0] ?? "")} as ${id}`;
    return out({ outcome: "ask", reason, grant: null, rule: null, line: `${B} identity grant ${id} --holder ${holder || "<pane>"}${r.action === "run" ? ` --scope "${basename(argv[0] ?? "")}"` : ""} --until YYYY-MM-DD`, hold: live });
  }
  const gid = grantId(db, "identity", hit.id);
  return out({ outcome: "allow", reason: `covered by grant ${gid} until ${day(hit.until)}${hit.scope.length ? ` (scope ${hit.scope.join(", ")})` : ""}`, grant: gid, rule: null, line: null, hold: live });
};

/** perms/board command: the owner's rules and the mode (perms.ts verdict): deny beats ask beats allow; then the mode. */
const boardDecider: Decider = (db, who, r) => {
  const p = require("./perms") as typeof import("./perms");
  const l = r.detail?.loaded ?? p.loadRules(db);
  const cmd = String(r.detail?.cmd ?? "");
  const v = p.verdict(l.rules, l.mode, cmd, who.pane);
  const rule = /^rule (?:allow|ask|deny): (.*)$/.exec(v.by)?.[1] ?? null;
  const outcome: Outcome = v.decision === "allowed" ? "allow" : v.decision === "passed" ? "pass" : v.ask ? "ask" : "deny";
  const reason = outcome === "deny" && rule ? `denied by rule "${rule}"` : outcome === "ask" ? `needs an owner approval (rule ask: ${rule})` : outcome === "allow" && rule ? `allowed by rule "${rule}"` : v.by;
  return out({ outcome, reason, grant: null, rule, line: outcome === "allow" ? null : `${B} perms allow "${cmd}"`, path: [`mode ${l.mode}, class ${v.klass}`, `${v.decision}: ${v.by}`], hold: v });
};

/** perms/external command|edit: the Claude Code hook's rules (perms-external.ts decideExternal, decideEdit). */
const externalDecider: Decider = (db, _who, r) => {
  const x = require("./perms-external") as typeof import("./perms-external");
  const pol = r.detail?.policy ?? x.policyOf(db);
  const o = r.action === "edit" ? x.decideEdit(pol, String(r.detail?.file), r.detail?.scope, r.detail?.opts ?? {}) : x.decideExternal(pol, String(r.detail?.cmd ?? ""), String(r.detail?.cwd ?? process.cwd()), r.detail?.opts ?? {});
  const outcome: Outcome = o.decision === "none" ? "pass" : o.decision;
  const gid = outcome === "allow" && o.rule ? grantId(db, "external", o.rule) : null;
  const reason = outcome === "allow" ? `covered by ${gid?.startsWith("G") ? `grant ${gid}` : `rule ${o.rule}`}: ${o.reason}` : outcome === "deny" && o.rule ? `denied by rule ${o.rule}: ${o.reason}` : o.reason;
  return out({ outcome, reason, grant: gid, rule: o.rule ?? null, line: outcome === "allow" || outcome === "deny" ? null : `${B} grant perms external "${String(r.detail?.cmd ?? "")}" --until 7d`, hold: o });
};

/** approvals/<pane> <what>: a live owner approval of that exact action (owner-approvals.ts check: digest, journal row, channel, chain). detail.use consumes one use. */
const approvalDecider: Decider = (db, _who, r, now) => {
  const oa = require("./owner-approvals") as typeof import("./owner-approvals");
  const ctx: Ctx = r.detail?.ctx;
  const c = oa.check(db, ctx, { what: r.action, pane: r.detail?.pane, use: r.detail?.use, sha: r.detail?.sha, cap_usd: r.detail?.cap_usd }, now);
  if (!c.ok) return out({ outcome: "ask", reason: `needs an owner approval: ${c.why}`, grant: null, rule: null, line: `${B} approval request "${r.action}"`, hold: c });
  return out({ outcome: "allow", reason: `covered by owner approval A${c.approval!.id} until ${day(c.approval!.until)} (${c.approval!.uses - c.approval!.used} of ${c.approval!.uses} uses left)`, grant: grantId(db, "approval", c.approval!.id), rule: null, line: null, hold: c });
};

/** plugins/<id> <perm>: what the owner granted the plugin now (plugins.ts held: manifest, binary, journal, chain). */
const pluginDecider: Decider = (db, _who, r) => {
  const p = require("./plugins") as typeof import("./plugins");
  const id = r.resource.slice("plugins/".length);
  const h = p.held(db, id, r.detail?.nowMs ?? Date.now());
  const ok = r.action === "*" ? h.size > 0 : h.has(r.action);
  return out({ outcome: ok ? "allow" : "ask", reason: ok ? `${id} holds ${r.action === "*" ? [...h].join(", ") : r.action}` : `${id} holds no live grant for ${r.action}`, grant: null, rule: null, line: ok ? null : `${B} plugin grant ${id} ${r.action === "*" ? "<permissions>" : r.action}`, hold: h });
};

/** secrets/<NAME> run: an allow entry whose resolved executable and argument prefix match detail.argv (secret-guard.ts). */
const secretsDecider: Decider = (db, _who, r) => {
  const g = require("./secret-guard") as typeof import("./secret-guard");
  const name = r.resource.slice("secrets/".length), argv: string[] = r.detail?.argv ?? [];
  const ok = g.allowedFor(db, name, argv);
  return out({ outcome: ok ? "allow" : "deny", reason: ok ? `${name} is allowed for ${basename(argv[0] ?? "")}` : `${name} isn't allowed for this command`, grant: null, rule: null, line: ok ? null : `${B} secrets allow ${name} -- ${argv.slice(0, 2).join(" ")}`, hold: ok });
};

/**
 * board/<object> <verb>: an agent acting on the board itself (moving a card or an item, a page action). It needs both
 * an agent token (agent-tokens.ts: who it is, not who it says) and a rule or grant that covers the command it would
 * run (perms/board), and each one it makes is ledgered by that command. The owner's own actions never come here.
 */
const agentActorDecider: Decider = (db, who, r, now) => {
  if (!/^T\d+$/.test(who.agent_token)) return out({ outcome: "deny", reason: `${r.resource} ${r.action} needs an agent token (${B} token mint <pane>)`, grant: null, rule: null, line: `${B} token mint "${who.pane ?? "<pane>"}" --file`, hold: null });
  const d = boardDecider(db, who, { ...r, resource: "perms/board", action: "command" }, now);
  const outcome: Outcome = d.outcome === "allow" ? "allow" : d.outcome === "pass" ? "ask" : d.outcome;
  return out({ ...d, outcome, reason: outcome === "allow" ? `agent token ${who.agent_token}, ${d.reason}` : d.outcome === "pass" ? `no rule or grant lets ${who.pane ?? "this agent"} ${r.action} ${r.resource.slice(6)}` : d.reason, path: [`agent token ${who.agent_token}`, ...d.path] });
};

/**
 * network/device open <node ID>: may this tailnet device open the board under chaos network serve, and as whom
 * (network.ts allowedRole: network.allowed_devices, never this machine)? hold is the role.
 */
const networkDecider: Decider = (db, _who, r) => {
  const n = require("./network") as typeof import("./network");
  const id = String(r.target ?? ""), name = String(r.detail?.name ?? id);
  const v = n.allowedRole(db, id, !!r.detail?.self);
  if (v.role) return out({ outcome: "allow", reason: `${name} is allowed as ${v.role}${v.grant ? ` (grant ${v.grant})` : ""}`, grant: v.grant, rule: null, line: null, hold: v.role });
  return out({ outcome: "deny", reason: v.why, grant: null, rule: null, line: v.self ? null : `${B} grant network device ${id} --as viewer`, hold: null });
};

const DECIDERS: [RegExp, Decider][] = [
  [/^ops\/./, opsDecider],
  [/^resources\/storage$/, (db, who, r, now) => (r.action === "allocate" ? allocDecider : storageDecider)(db, who, r, now)],
  [/^resources\/(memory|cpu|gpu)$/, allocDecider],
  [/^identity\/./, identityDecider],
  [/^perms\/board$/, boardDecider],
  [/^perms\/external$/, externalDecider],
  [/^approvals(\/|$)/, approvalDecider],
  [/^plugins\/./, pluginDecider],
  [/^secrets\/./, secretsDecider],
  [/^board\/./, agentActorDecider],
  [/^network\/device$/, networkDecider],
];

/** The one decision every gate takes. A resource no decider knows is denied, never passed. */
export function can<H = unknown>(db: Database, who: Who, r: Req): Decision<H> {
  const now = r.now ?? nowS();
  const d = DECIDERS.find(([re]) => re.test(r.resource));
  if (!d) return out({ outcome: "deny", reason: `no rules for ${r.resource}`, grant: null, rule: null, line: null, hold: null as H });
  return d[1](db, who, r, now) as Decision<H>;
}

/** The resource paths the engine decides, for docs and `chaos grant explain`. */
export const RESOURCES = ["ops/<op>", "resources/storage", "resources/memory|cpu|gpu", "identity/<provider>/<name>", "perms/board", "perms/external", "approvals/<pane>", "plugins/<id>", "secrets/<NAME>", "board/<object>", "network/device"];
