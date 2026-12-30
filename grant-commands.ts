// `chaos grant` (docs/grants.md): one grammar for every grant, whichever store keeps it.
//   chaos grant <domain> <resource…> <target> [--kinds …] [--until …] [--holder …] [--cap …]
//   chaos grant list|show|revoke|review|reviewed|explain|kinds|can
// A grant line is translated into the store's own command (resources storage grant, ops grant, perms allow --external,
// identity grant, secrets allow, approve, plugin grant, decide grant) and run through it, so it keeps that command's
// checks: who may grant (the owner at a terminal), the longest end, the journal row, the ledger row. The old commands
// keep working; each prints its new form once (aliasHint).
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { nowS } from "./clock";
import { PRODUCT } from "./config";
import { BoardError, cacheGet, cachePut, type Ctx } from "./store";
import { CLEAN_KINDS, kindLines, resolveKinds, SAFE_STORAGE_KINDS, STORAGE_KINDS, STORAGE_WHERE, suggest } from "./grant-kinds";
import { DOMAINS, grantById, grants, listText, rules, showText, whatCan, type Grant } from "./grant-model";
import { can, type Decision, type Who } from "./rules";

const B = PRODUCT.cli;
type Flags = Record<string, string | boolean | string[]>;

/** The grammar, one row per domain and resource: what the words are, and the flags it takes. */
export const GRAMMAR: { domain: string; resource: string; usage: string; does: string }[] = [
  { domain: "resources", resource: "storage", usage: "grant resources storage <machine|all> [--kinds K[,K…]] [--older-than N] [--until D] [--holder P]", does: "clean those kinds on that machine (all: every machine) without asking; ages default per kind (fleetq workspaces 2 days, archives and CI scratch 7); --until defaults to grants.max_duration (90 days)" },
  { domain: "resources", resource: "memory|cpu|gpu|storage", usage: "grant resources <kind> <machine> --holder P --max AMOUNT [--until D]", does: "one holder allocates up to AMOUNT there without asking; --until defaults to grants.max_duration (90 days)" },
  { domain: "identity", resource: "<provider> <name>", usage: "grant identity <provider> <name> --holder P [--scope \"gh pr\"]… [--until D]", does: "one holder runs commands as that account (scope: command prefixes); --until defaults to grants.max_duration" },
  { domain: "perms", resource: "external", usage: "grant perms external \"<command>\" [--until 14d] [--repo DIR --remote R --branch B --class read|write --holder P --capability NAME --wide]", does: "the Claude Code hook allows that command outside the board; a write names its repo, a push its remote and branch" },
  { domain: "perms", resource: "board", usage: "grant perms board \"<pattern>\" [--holder P]", does: "an agent runs that board command as the owner (an allow rule; until removed)" },
  { domain: "ops", resource: "<op>", usage: "grant ops <op> [--until D] [--cap USD] [--holder P]", does: "run that op without asking, bound to its digest; --cap for spend ops; --until defaults to grants.max_duration" },
  { domain: "secrets", resource: "<NAME>", usage: "grant secrets <NAME> -- <command words>", does: "that command uses the secret through chaos secrets run" },
  { domain: "approvals", resource: "<pane>", usage: "grant approvals <pane> --what \"<exact action>\" [--until 12h] [--uses N]", does: "one exact action for one pane: an owner approval" },
  { domain: "plugins", resource: "<id>", usage: "grant plugins <id> <permission…> [--expires 30d]", does: "the plugin holds those permissions, bound to its manifest and binary" },
  { domain: "network", resource: "device", usage: "grant network device <node> --as owner|viewer", does: "that tailnet device opens the board under chaos network serve (owner: the owner's page rights; viewer: read-only); by node ID, never this machine, until disallowed" },
  { domain: "ledger", resource: "<name>", usage: "grant ledger <name> --scope \"…\" [--exclude \"…\"] [--project P]", does: "a standing grant the ledger's rows cite (--basis grant:<name>)" },
];

const one = (f: Flags, k: string): string | undefined => { const v = f[k]; return v === undefined || typeof v === "boolean" ? undefined : Array.isArray(v) ? v[v.length - 1] : v; };
const many = (f: Flags, k: string): string[] => { const v = f[k]; return v === undefined || typeof v === "boolean" ? [] : ([] as string[]).concat(v); };
const pad = (n: number) => String(n).padStart(2, "0");
const stamp = (t: number) => { const d = new Date(t * 1000); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };


function need(v: string | undefined, what: string, usage: string): string {
  if (!v) throw new BoardError(`${what} is missing`, "invalid", `${B} ${usage}`);
  return v;
}

function unknown(kind: string, word: string | undefined, known: readonly string[], fix: string): never {
  const s = word ? suggest({ kinds: known }, word) : [];
  throw new BoardError(word ? `no ${kind} "${word}"${s.length ? ` (did you mean ${s.join(" or ")}?)` : ""}` : `which ${kind}? ${known.join(", ")}`, "invalid", fix);
}

export interface Translated { argv: string[]; notes: string[] }

/**
 * The store command a grant line means. `words` are the positional words after `grant`; `flags` the parsed flags;
 * `rest` the words after --. Throws with the grammar's usage line when the words don't fit.
 */
export function translate(words: string[], flags: Flags, rest: string[] = [], now = nowS()): Translated {
  const [domain, ...w] = words;
  const notes: string[] = [];
  const holder = one(flags, "holder"), until = one(flags, "until");
  const opt = (k: string, v: string | undefined) => (v === undefined ? [] : [`--${k}`, v]);
  switch (domain) {
    case "resources": {
      const kind = w[0];
      if (!["storage", "memory", "cpu", "gpu"].includes(kind ?? "")) unknown("resource", kind, ["storage", "memory", "cpu", "gpu"], `${B} grant kinds resources`);
      const machine = need(w[1], "the machine (or all)", `grant resources ${kind} <machine> …`);
      if (kind === "storage" && (flags.kinds !== undefined || flags.max === undefined)) {
        const r = resolveKinds(STORAGE_KINDS, flags.kinds === undefined ? SAFE_STORAGE_KINDS : many(flags, "kinds"), STORAGE_WHERE);
        if (flags.kinds === undefined) notes.push(`no --kinds: every cache class and ${CLEAN_KINDS.join(", ")} (never a git worktree)`);
        for (const a of r.aliased) notes.push(`${a.typed} is ${a.kind}`);
        const caches = STORAGE_KINDS.groups.caches, all = caches.every((k) => r.kinds.includes(k));
        const words = all ? ["caches", ...r.kinds.filter((k) => !caches.includes(k))] : r.kinds;
        return { argv: ["resources", "storage", "grant", machine, "--kinds", words.join(","), ...opt("older-than", one(flags, "older_than")), ...opt("until", until), ...opt("holder", holder)], notes };
      }
      return { argv: ["resources", kind, "grant", machine, ...opt("holder", need(holder, "--holder", `grant resources ${kind} ${machine} --holder <pane> --max <amount> --until D`)), ...opt("max", need(one(flags, "max") ?? one(flags, "cap"), "--max", `grant resources ${kind} ${machine} --holder <pane> --max <amount> --until D`)), ...opt("until", until)], notes };
    }
    case "identity": {
      const id = w[0]?.includes("/") ? w[0] : w.length >= 2 ? `${w[0]}/${w[1]}` : need(undefined, "the account (<provider> <name>)", "grant identity github <name> --holder <pane> --until D");
      const scope = many(flags, "scope");
      return { argv: ["identity", "grant", id, ...opt("holder", need(holder, "--holder", `grant identity ${id.replace("/", " ")} --holder <pane> --until D`)), ...scope.flatMap((s) => ["--scope", s]), ...opt("until", until)], notes };
    }
    case "perms": {
      const which = w[0];
      if (which !== "external" && which !== "board") unknown("perms resource", which, ["external", "board"], `${B} grant kinds perms`);
      const pattern = need(w.slice(1).join(" ") || undefined, "the command", `grant perms ${which} "<command>"`);
      if (which === "board") return { argv: ["perms", "allow", ...(holder ? [`@${holder} ${pattern}`] : [pattern])], notes };
      const pass = [...["class", "repo", "remote", "branch", "capability", "holder"].flatMap((k) => opt(k, one(flags, k))), ...opt("until", until)];
      return { argv: ["perms", "allow", "--external", pattern, ...pass, ...(flags.wide ? ["--wide"] : [])], notes };
    }
    case "ops": {
      const op = need(w[0], "the op", "grant ops <op> --until D");
      const cap = one(flags, "cap")?.replace(/^\$/, "").replace(/\s*usd$/i, "");
      return { argv: ["ops", "grant", op, ...opt("until", until), ...opt("cap", cap), ...opt("holder", holder)], notes };
    }
    case "secrets": {
      const name = need(w[0], "the secret's NAME", "grant secrets <NAME> -- <command words>");
      if (!rest.length) throw new BoardError("which command may use it?", "invalid", `${B} grant secrets ${name} -- <command words>`);
      return { argv: ["secrets", "allow", name, "--", ...rest], notes };
    }
    case "approvals": {
      const pane = need(w[0], "the pane", "grant approvals <pane> --what \"<action>\"");
      return { argv: ["approve", "--what", need(one(flags, "what"), "--what", `grant approvals ${pane} --what "<exact action>"`), "--for", pane, ...opt("until", until), ...opt("uses", one(flags, "uses"))], notes };
    }
    case "plugins": {
      const id = need(w[0], "the plugin", "grant plugins <id> <permission…>");
      const perms = [...w.slice(1), ...many(flags, "kinds").flatMap((k) => k.split(","))];
      if (!perms.length) throw new BoardError("which permissions?", "invalid", `${B} grant kinds plugins ${id}`);
      return { argv: ["plugin", "grant", id, perms.join(" "), ...opt("expires", one(flags, "expires") ?? until)], notes };
    }
    case "network": {
      if (w[0] !== "device") unknown("network resource", w[0], ["device"], `${B} grant kinds network`);
      const node = need(w[1], "the device (node ID or name)", "grant network device <node> --as owner|viewer");
      const role = need(one(flags, "as") ?? one(flags, "role"), "--as", `grant network device ${node} --as owner|viewer`);
      return { argv: ["network", "add", node, "--role", role], notes };
    }
    case "ledger": {
      const name = need(w[0], "the grant's name", "grant ledger <name> --scope \"…\"");
      return { argv: ["decide", "grant", name, ...["scope", "exclude", "project", "evidence"].flatMap((k) => opt(k, one(flags, k)))], notes };
    }
  }
  return unknown("grant domain", domain, DOMAINS, `${B} grant kinds lists every domain and resource`);
}

// ---- edit ----

/**
 * `chaos grant edit <id> [--kinds +a,-b | --kinds a,b] [--until …] [--holder …] [--older-than N] [--cap …]`: the grant
 * line that makes the same grant with these changes (everything not named stays), and the grant it replaces.
 */
export function editLine(db: Database, id: string | undefined, flags: Flags, now = nowS()): Translated & { old: Grant } {
  if (!id) throw new BoardError("edit which grant?", "invalid", `${B} grant edit G42 --until 30d (${B} grant list shows the ids)`);
  const g = grantById(db, id, now);
  if (!g || g.state !== "live") throw new BoardError(`no live grant ${id}`, "not_found", `${B} grant list`);
  if (!g.params) throw new BoardError(`a ${g.resource} grant has no settings to edit`, "invalid", g.revoke ? `end it (${g.revoke}) and grant it again` : `${B} grant show ${g.id}`);
  const f: Flags = { ...g.params.flags }, words = [...g.params.words];
  for (const [k, v] of Object.entries(flags)) {
    if (["json", "reason", "dry_run"].includes(k) || v === undefined) continue;
    if (k !== "kinds") { f[k] = v; continue; }
    const typed = many(flags, "kinds").flatMap((x) => x.split(",")).map((x) => x.trim()).filter(Boolean);
    const plugin = g.domain === "plugins";
    const had = plugin ? words.slice(2) : String(f.kinds ?? "").split(",").filter(Boolean);
    let next: string[];
    if (typed.every((x) => /^[+-]/.test(x))) {
      const norm = (x: string) => (plugin ? [x] : resolveKinds(STORAGE_KINDS, [x], STORAGE_WHERE).kinds);
      const add = typed.filter((x) => x.startsWith("+")).flatMap((x) => norm(x.slice(1))), drop = new Set(typed.filter((x) => x.startsWith("-")).flatMap((x) => norm(x.slice(1))));
      next = [...new Set([...had, ...add])].filter((x) => !drop.has(x));
    } else next = typed;
    if (!next.length) throw new BoardError("that leaves the grant no kinds", "invalid", `end it instead: ${B} grant revoke ${g.id}`);
    if (plugin) words.splice(2, words.length, ...next); else f.kinds = next.join(",");
  }
  if (flags.until === undefined) f.until = g.until == null || g.until >= 253_402_300_799 - 86_400 ? "none" : stamp(g.until);
  return { ...translate(words, f, [], now), old: g };
}

// ---- old forms ----

/** An old grant command's words → its new form (for the hint), or null when it isn't one. */
export function newFormOf(argv: string[]): string | null {
  const [a, b, c, ...r] = argv;
  const tail = (xs: string[]) => xs.map((x) => (/\s/.test(x) ? JSON.stringify(x) : x)).join(" ");
  if (a === "grants") return b === "review" ? `${B} grant review` : b === "revoke" ? `${B} grant revoke ${tail([c ?? "<id>"])}` : b === "reviewed" ? `${B} grant reviewed` : `${B} grant list`;
  if (a === "resources" && c === "grant") return `${B} grant resources ${b} ${tail(r)}`;
  if (a === "identity" && b === "grant" && c) return `${B} grant identity ${c.replace("/", " ")} ${tail(r)}`;
  if (a === "ops" && b === "grant") return `${B} grant ops ${tail([c ?? "<op>", ...r])}`;
  if (a === "perms" && b === "allow") return argv.includes("--external") ? `${B} grant perms external ${tail(argv.slice(2).filter((x) => x !== "--external"))}` : `${B} grant perms board ${tail(argv.slice(2))}`;
  if (a === "secrets" && b === "allow") return `${B} grant secrets ${tail(argv.slice(2))}`;
  if (a === "plugin" && b === "grant") return `${B} grant plugins ${tail(argv.slice(2))}`;
  if (a === "approve" && argv.includes("--what")) { const f = argv.indexOf("--for"); return `${B} grant approvals ${f >= 0 ? argv[f + 1] : "<pane>"} ${tail(argv.slice(1).filter((_, i, xs) => !(xs[i] === "--for" || xs[i - 1] === "--for")))}`; }
  if (a === "decide" && b === "grant") return `${B} grant ledger ${tail(argv.slice(2))}`;
  return null;
}

/** Print an old command's new form once per board (on stderr, so stdout stays the result). */
export function aliasHint(db: Database, argv: string[], write: (s: string) => void) {
  const form = newFormOf(argv);
  if (!form) return;
  const key = `grant-alias:${argv.slice(0, argv[0] === "resources" ? 3 : 2).join(" ")}`;
  void db;
  try { if (cacheGet(key, Infinity)) return; cachePut(key, true); } catch { return; }
  write(`${B}: this also works as: ${form.trim()} (the old form keeps working; ${B} grant --help)\n`);
}

// ---- explain ----

const splitWords = (s: string) => (s.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((x) => x.replace(/^(["'])(.*)\1$/, "$2"));

export interface Explained { command: string; as: string | null; owner: boolean; steps: (Pick<Decision, "outcome" | "reason" | "grant" | "rule" | "line"> & { resource: string; path: string[] })[]; outcome: Decision["outcome"]; reason: string; line: string | null }

/** Every gate a command meets, in order, and the decision: the board's rules first, then the resource's grants. */
export function explain(db: Database, ctx: Ctx, command: string, o: { as?: string; cwd?: string; what?: string } = {}, now = nowS()): Explained {
  const gl = require("./grant-ledger") as typeof import("./grant-ledger");
  const caller = gl.callerOf(db, ctx);
  const pane = o.as ?? caller.pane;
  const who: Who = { pane, agent_token: o.as ? "no token" : caller.agent_token };
  const owner = !o.as && caller.class === "owner-terminal";
  const steps: Explained["steps"] = [];
  const step = (resource: string, d: Decision) => { steps.push({ resource, outcome: d.outcome, reason: d.reason, grant: d.grant, rule: d.rule, line: d.line, path: d.path }); return d; };
  if (o.what) {
    const actx: Ctx = { actor: `cli:${pane ?? "unknown"}`, role: "agent" };
    try { step(`approvals/${pane}`, can(db, who, { action: o.what, resource: "approvals", detail: { ctx: actx }, now })); }
    catch (e) { steps.push({ resource: `approvals/${pane}`, outcome: "deny", reason: (e as Error).message, grant: null, rule: null, line: null, path: [] }); }
  } else {
    const w = splitWords(command.trim());
    const board = ["chaos", "board", B].includes(w[0] ?? "");
    if (!board) step("perms/external", can(db, who, { action: "command", resource: "perms/external", detail: { cmd: command, cwd: o.cwd ?? process.cwd() }, now }));
    else {
      const sub = w.slice(1), cmd = sub.join(" ");
      const first = step("perms/board", can(db, who, { action: "command", resource: "perms/board", detail: { cmd }, now }));
      if (first.outcome === "allow" || first.outcome === "pass") {
        const dash = sub.indexOf("--"), argv = dash < 0 ? [] : sub.slice(dash + 1);
        const flag = (k: string) => { const i = sub.indexOf(`--${k}`); return i >= 0 ? sub[i + 1] : undefined; };
        if (sub[0] === "ops" && sub[1] === "run" && sub[2]) {
          try { step(`ops/${sub[2]}`, can(db, who, { action: "run", resource: `ops/${sub[2]}`, now })); }
          catch (e) { steps.push({ resource: `ops/${sub[2]}`, outcome: "deny", reason: (e as Error).message, grant: null, rule: null, line: null, path: [] }); }
        } else if (sub[0] === "identity" && sub[1] === "run" && sub[2]) step(`identity/${sub[2]}`, can(db, who, { action: "run", resource: `identity/${sub[2]}`, target: pane ?? "", detail: { argv }, now }));
        else if (sub[0] === "secrets" && sub[1] === "run" && sub[2]) step(`secrets/${sub[2]}`, can(db, who, { action: "run", resource: `secrets/${sub[2]}`, detail: { argv }, now }));
        else if (sub[0] === "resources" && sub[2] === "allocate" && sub[3]) step(`resources/${sub[1]}`, can(db, who, { action: "allocate", resource: `resources/${sub[1]}`, target: sub[3], detail: { holder: flag("for") ?? pane ?? "", amount: undefined }, now }));
        else if ((sub[0] === "storage" || sub[0] === "resources") && sub.includes("caches")) { const host = sub[sub.indexOf("caches") + 1] ?? ""; const k = flag("kinds"); step("resources/storage", can(db, who, { action: "clear-cache", resource: "resources/storage", target: host, detail: k ? { kind: resolveKinds(STORAGE_KINDS, [k], STORAGE_WHERE).kinds[0] } : {}, now })); }
        else if ((sub[0] === "storage" && sub[1] === "clean" && sub[2] === "apply") || (sub[0] === "resources" && sub[1] === "storage" && sub[2] === "apply")) {
          const host = flag("machine") ?? flag("host") ?? "";
          if (host) step("resources/storage", can(db, who, { action: "clean", resource: "resources/storage", target: host, now }));
        }
      }
    }
  }
  // The decision: the first step that isn't a go-ahead, else the last one.
  const stop = steps.find((s) => s.outcome === "deny" || s.outcome === "ask") ?? steps[steps.length - 1];
  return { command: o.what ? `approval: ${o.what}` : command, as: pane, owner, steps, outcome: stop?.outcome ?? "pass", reason: stop?.reason ?? "nothing decides it", line: stop?.line ?? null };
}

export function explainText(x: Explained): string {
  return [
    `Command:  ${x.command}`,
    `As:       ${x.as ?? "a caller with no pane"}${x.owner ? " (you are the owner at a terminal: no rule or grant holds you; this is what an agent here would get)" : ""}`,
    ...x.steps.map((s, i) => `${i + 1}. ${s.resource.padEnd(20)} ${s.outcome.padEnd(5)} ${s.reason}`),
    `Decision: ${x.outcome}, ${x.reason}`,
    ...(x.line ? [`To allow: ${x.line}`] : []),
  ].join("\n");
}

// ---- kinds ----

function kinds(db: Database, domain?: string, resource?: string): { lines: string[]; data: unknown } {
  if (!domain) return { lines: [`Domains and resources (${B} grant kinds <domain> [<resource>] for each one's kinds):`, ...GRAMMAR.map((g) => `  ${B} ${g.usage}\n      ${g.does}`)], data: GRAMMAR };
  if (!(DOMAINS as readonly string[]).includes(domain)) unknown("grant domain", domain, DOMAINS, `${B} grant kinds`);
  const rows = GRAMMAR.filter((g) => g.domain === domain);
  const head = rows.map((g) => `  ${B} ${g.usage}`);
  if (domain === "resources") {
    if (resource && !["storage", "memory", "cpu", "gpu"].includes(resource)) unknown("resource", resource, ["storage", "memory", "cpu", "gpu"], `${B} grant kinds resources`);
    if (!resource || resource === "storage") return { lines: [...head, "", "Kinds for resources storage (--kinds; any spelling on the right works too):", ...kindLines(STORAGE_KINDS)], data: STORAGE_KINDS };
    return { lines: [...head, "", `resources ${resource} takes --max (an amount: 8GiB, 4 cores, 1 GPU), no kinds`], data: null };
  }
  if (domain === "ops") {
    let names: string[] = [];
    try { const o = require("./ops") as typeof import("./ops"); names = o.listView(db).ops.filter((x: any) => x.approval === "grant").map((x: any) => x.name); } catch { /* no ops folder */ }
    if (resource && names.length && !names.includes(resource)) unknown("op", resource, names, `${B} ops list`);
    return { lines: [...head, "", names.length ? `Ops a grant can cover: ${names.join(", ")}` : `No op needs a grant (${B} ops list)`], data: names };
  }
  if (domain === "identity") {
    let ids: string[] = [];
    try { ids = (require("./identities") as typeof import("./identities")).listIdentities(db).map((i) => i.id); } catch { /* none yet */ }
    return { lines: [...head, "", ids.length ? `Accounts: ${ids.map((i) => i.replace("/", " ")).join(", ")}` : `No accounts yet (${B} identity add)`], data: ids };
  }
  if (domain === "plugins") {
    const { BUILTIN } = require("./plugins") as typeof import("./plugins");
    const ms = Object.values(BUILTIN).filter((m) => !resource || m.id === resource);
    if (resource && !ms.length) unknown("plugin", resource, Object.keys(BUILTIN), `${B} plugin list`);
    return { lines: [...head, "", ...ms.map((m) => `  ${m.id}: ${m.permissions.join(", ")}`)], data: ms.map((m) => ({ id: m.id, permissions: m.permissions })) };
  }
  if (domain === "network") return { lines: [...head, "", "network device --as: owner or viewer (chaos network devices lists the devices)"], data: { as: ["owner", "viewer"] } };
  if (domain === "perms") return { lines: [...head, "", "perms external --class: read (no repo needed) or write (names --repo; a push names --remote and --branch too). A force push is never allowed."], data: { class: ["read", "write"] } };
  return { lines: head, data: null };
}

// ---- the registry ----

const sel = (a: Record<string, unknown>) => ({ domain: a.domain ? String(a.domain) : undefined, resource: a.resource ? String(a.resource) : undefined, holder: a.holder ? String(a.holder) : undefined, created_by: a.self ? "agent-self-grant" : undefined, all: !!a.all, no_expiry: !!a.no_expiry });

export const COMMANDS: Command[] = [
  {
    name: "grant.list", tool: "grant_list",
    summary: "Every grant in force, one shape for every kind (domain, resource, target, scope, until, who made it, state, ledger rows), grouped by domain, with the deny and ask rules that come before any grant. --domain, --resource, --holder (what covers one pane), --self (agent self-grants), --all (ended ones too). Read-only.",
    props: { domain: { type: "string", description: `one domain: ${DOMAINS.join(", ")}`, enum: [...DOMAINS] }, resource: { type: "string", description: "a resource path, e.g. resources/storage" }, holder: { type: "string", description: "only grants that cover this pane" }, self: { type: "boolean", description: "only agent self-grants" }, no_expiry: { type: "boolean", description: "only grants with no expiry" }, all: { type: "boolean", description: "ended grants too" }, rules: { type: "boolean", description: "the deny and ask rules too (default on with no other filter)" } },
    run: (db, a) => {
      const rows = grants(db, sel(a));
      const rs = a.rules === true || (a.rules !== false && !a.domain && !a.resource && !a.holder && !a.self && !a.no_expiry) ? rules(db) : [];
      const open = rows.filter((g) => g.state === "live" && (g.until == null || g.until >= 253_402_300_799 - 86_400)).length;
      return { grants: rows, rules: rs, total: rows.length, no_expiry: open, compact: `${listText(rows, rs)}${open && !a.no_expiry ? `\n${open} with no expiry: ${B} grant list --no-expiry` : ""}` };
    },
  },
  {
    name: "grant.show", tool: "grant_show", summary: "One grant by its id (G42, or a store id like ops:3): every field, its ledger rows, and the lines that revoke and extend it. Read-only.",
    props: { id: { type: "string", description: "G42, 42, or <store>:<id>" } }, required: ["id"], positional: ["id"],
    run: (db, a) => {
      const g = grantById(db, String(a.id));
      if (!g) throw new BoardError(`no grant ${a.id}`, "not_found", `${B} grant list --all`);
      return { grant: g, compact: showText(g) };
    },
  },
  {
    name: "grant.explain", tool: "grant_explain",
    summary: "Why a command would run or not, for a pane: every gate it meets in order (the board's rules, then the resource's grants), each with its decision and reason (\"covered by grant G42 until …\", \"needs an owner approval\", \"denied by rule …\"), and the line that would allow it. --what explains an owner approval instead. Read-only.",
    props: { command: { type: "string", description: "the command as typed: chaos ops run x, git push origin HEAD:main" }, for: { type: "string", description: "the pane to explain it for (default: yours)" }, cwd: { type: "string", description: "the folder an outside command runs in" }, what: { type: "string", description: "an exact action, to explain its owner approval" } },
    positional: ["command"],
    run: (db, a, ctx) => {
      if (!a.command && !a.what) throw new BoardError("explain which command?", "invalid", `${B} grant explain "chaos ops run deploy-docs" --for <pane>`);
      const x = explain(db, ctx, String(a.command ?? ""), { as: a.for ? String(a.for) : undefined, cwd: a.cwd ? String(a.cwd) : undefined, what: a.what ? String(a.what) : undefined });
      return { ...x, compact: explainText(x) };
    },
  },
  {
    name: "grant.kinds", tool: "grant_kinds",
    summary: "What a grant can name: every domain and resource with its grammar, and for one resource its kinds with their aliases (caches:brew is caches:homebrew). A typo gets did-you-mean. Read-only.",
    props: { domain: { type: "string", description: "a domain" }, resource: { type: "string", description: "a resource in it" } }, positional: ["domain", "resource"],
    run: (db, a) => { const k = kinds(db, a.domain ? String(a.domain) : undefined, a.resource ? String(a.resource) : undefined); return { kinds: k.data, compact: k.lines.join("\n") }; },
  },
  {
    name: "grant.can", tool: "grant_can", summary: "What one pane can do: every grant that covers it, by domain, and the deny and ask rules that stop it. Read-only.",
    props: { pane: { type: "string", description: "the pane" } }, required: ["pane"], positional: ["pane"],
    run: (db, a) => {
      const v = whatCan(db, String(a.pane));
      return { ...v, compact: [`${v.pane} can:`, listText(v.grants, v.rules)].join("\n") };
    },
  },
];

export async function handle(db: Database, url: URL): Promise<Response | null> {
  const h = { headers: { "cache-control": "no-cache" } };
  if (url.pathname === "/api/grant/list") {
    const rows = grants(db, { all: url.searchParams.get("all") === "1" });
    return Response.json({ grants: rows, rules: rules(db), total: rows.length, domains: DOMAINS }, h);
  }
  if (url.pathname === "/api/grant/can") {
    const pane = url.searchParams.get("pane") ?? "";
    if (!pane) return Response.json({ error: "pane" }, { status: 400 });
    return Response.json(whatCan(db, pane), h);
  }
  return null;
}

export type { Grant };
