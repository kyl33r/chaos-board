#!/usr/bin/env bun
// CLI over the one command registry (api.ts). `board <noun> <verb> [positional…] [--flag value] [--json [payload|-]]`.
// Exit codes: 0 ok, 1 board error (not found, conflict, forbidden), 2 invalid input or usage.
import { open, BoardError, type Ctx } from "./store";
import type { Database } from "bun:sqlite";
import { BY_NAME, COMMANDS, actorFor, call, errorOut, propsOf, toolName, usage, type Command } from "./api";
import { CONFIG, PRODUCT } from "./config";
import { DEFAULTS } from "./defaults";
import { admit, exitOf } from "./perms";

const B = PRODUCT.cli;
/** A person at a terminal: any of the three is a tty. Agents' shells have none. */
const TTY = !!(process.stdin.isTTY || process.stdout.isTTY || process.stderr.isTTY);
/**
 * Every stdout line goes through the stream. Once process.stdout exists (the TTY check above makes it),
 * Bun's console.log loses whatever a pipe hasn't taken yet when the process ends (`chaos goals --json | jq`
 * got the first 64 KB); a stream write keeps the process alive until the reader has it all.
 */
const say = (...parts: unknown[]) => { process.stdout.write(`${parts.join(" ")}\n`); };

/** CLI shorthands: fixed inputs plus their own positional order, run as the target command. */
interface Alias { words: string; command: string; set?: Record<string, unknown>; positional: string[]; summary: string }
const ALIASES: Alias[] = [
  { words: "item up", command: "item.reorder", set: { to: "up" }, positional: ["id"], summary: "Move an item one place up in its table." },
  { words: "item down", command: "item.reorder", set: { to: "down" }, positional: ["id"], summary: "Move an item one place down in its table." },
  { words: "item top", command: "item.reorder", set: { to: "top" }, positional: ["id"], summary: "Move an item to the top of its table." },
  { words: "item bottom", command: "item.reorder", set: { to: "bottom" }, positional: ["id"], summary: "Move an item to the bottom of its table." },
  { words: "item unpin", command: "item.pin", set: { on: false }, positional: ["id"], summary: "Unpin an item." },
  { words: "item undone", command: "item.done", set: { on: false }, positional: ["id"], summary: "Reopen a done item." },
  { words: "item needs", command: "item.update", positional: ["id", "needs_you"], summary: "Turn the needs-you flag on or off: item needs <id> on|off." },
  { words: "item note", command: "item.update", positional: ["id", "note"], summary: "Set an item's note." },
  { words: "item link", command: "item.update", positional: ["id", "link"], summary: "Set an item's link (PR, doc, run)." },
  { words: "item owner", command: "item.update", positional: ["id", "owner"], summary: "Set an item's owner pane." },
  { words: "item edit", command: "item.update", positional: ["id"], summary: "Edit fields: item edit <id> --title … --kind … --note …" },
  { words: "denials", command: "denials.list", positional: [], summary: "Denied tool calls, read-only: denials [--pane --tool --since --risk --state]." },
  { words: "game on", command: "game.set", set: { on: "on" }, positional: [], summary: "Turn game mode on: XP, streaks, quests for closing items." },
  { words: "game off", command: "game.set", set: { on: "off" }, positional: [], summary: "Turn game mode off (nothing scored or printed)." },
  { words: "game sound", command: "game.set", positional: ["sound"], summary: "A bell on each score: game sound on|off." },
  { words: "game notify", command: "game.set", positional: ["notify"], summary: "A cmux notification on level-ups and milestones: game notify on|off." },
  { words: "game sound test", command: "game.sounds", positional: [], summary: "Audition each sound once: the terminal rings its bell pattern; the map page plays the theme's synth." },
  { words: "game volume", command: "game.set", positional: ["volume"], summary: "The page's master volume: game volume 0.4 (0 to 1)." },
  { words: "item show", command: "show", positional: ["id"], summary: "Same as show: item show <id> [--short]." },
  { words: "goal show", command: "goal", positional: ["id"], summary: "Same as goal: goal show <id>." },
  { words: "step show", command: "show", positional: ["id"], summary: "Same as show: step show <id>." },
  { words: "table create", command: "table.new", positional: ["name"], summary: "Same as table new." },
  { words: "decide list", command: "decisions", positional: [], summary: "Same as decisions: decide list [--active] [--goal …] [--project …] [--kind …]; --active lists the rows in progress with their age." },
  { words: "grant revoke", command: "grants.revoke", positional: ["id"], summary: "End a grant by its id (G42): the store's own revoke. Anyone may: it only takes access away." },
  { words: "grant review", command: "grants.review", positional: [], summary: "The agent self-grants since the owner's last review (--all: every grant row)." },
  { words: "grant reviewed", command: "grants.reviewed", positional: [], summary: "Mark every agent self-grant so far as reviewed (the owner)." },
  { words: "storage clean list", command: "resources.storage.history", positional: ["machine"], summary: "Same as resources storage history: the last 20 clean and allocation requests with their state." },
  { words: "storage clean requests", command: "resources.storage.history", positional: ["machine"], summary: "Same as storage clean list." },
];

/** The first positional words that name a board record: --id is the same word, and --title finds an item's by title. */
const ID_WORDS = ["id", "goal", "step", "request", "grant", "allocation"];
const BY_TITLE = ["id", "goal", "step"];

/**
 * One id convention: the id is the word after the command, everywhere. `--id N` fills the command's first id word
 * when it calls it something else (goal, step, request); `--title "words"` finds it by title (one open match, else
 * the error lists the matches). Commands with a field of that name (item edit --title) keep their own meaning.
 */
async function idFlags(t: Target, flags: Record<string, unknown>, db: () => Database) {
  const props = propsOf(t.command), first = t.positional[0];
  if (!first || !ID_WORDS.includes(first)) return;
  if (flags.id !== undefined && !("id" in props)) { flags[first] = flags.id; delete flags.id; }
  if (flags.title !== undefined && !("title" in props) && BY_TITLE.includes(first)) {
    const words = String(flags.title);
    delete flags.title;
    flags[first] = first === "id" ? (await import("./focus-groups")).refId(db(), words, "item") : words;
  }
}

interface Target { command: Command; set: Record<string, unknown>; positional: string[]; rest: string[]; words: string; alias?: Alias }

/** Longest alias or dotted command name matching the leading words. */
function findCommand(words: string[]): Target | null {
  for (let n = Math.min(words.length, 3); n > 0; n--) {
    const head = words.slice(0, n).join(" ");
    const alias = ALIASES.find((a) => a.words === head);
    if (alias) return { command: BY_NAME.get(alias.command)!, set: alias.set ?? {}, positional: alias.positional, rest: words.slice(n), words: head, alias };
    const c = BY_NAME.get(words.slice(0, n).join("."));
    if (c) return { command: c, set: {}, positional: c.positional ?? [], rest: words.slice(n), words: head };
  }
  return null;
}

// Flags that take a value only when it is a boolean literal. Computed from the registry, so page commands join in.
const BOOL_LIT = /^(true|false|on|off|yes|no|1|0)$/i;
const BOOLEANS = (() => {
  const types = new Map<string, Set<string>>();
  for (const c of COMMANDS) for (const [k, p] of Object.entries(propsOf(c))) (types.get(k) ?? types.set(k, new Set()).get(k)!).add(p.type);
  return new Set([...types].filter(([, t]) => t.size === 1 && t.has("boolean")).map(([k]) => k).concat(["help", "print", "open", "watch"]));
})();

function parse(argv: string[]) {
  const words: string[] = [];
  const flags: Record<string, string | boolean | string[]> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--") { words.push(...argv.slice(i + 1)); break; }
    if (a === "-h") { flags.help = true; continue; }
    if (a === "-k" && argv[i + 1] !== undefined) { flags.k = argv[++i]; continue; } // chaos mine -k 3
    if (!a.startsWith("--")) { words.push(a); continue; }
    const [raw, eq] = a.slice(2).split(/=(.*)/s, 2);
    const k = raw.replace(/-/g, "_");
    const next = argv[i + 1];
    if (eq !== undefined) flags[k] = eq;
    else if (k.startsWith("no_") && BOOLEANS.has(k.slice(3))) flags[k.slice(3)] = false;
    else if (k === "json") flags.json = next !== undefined && (next === "-" || /^\s*[[{]/.test(next)) ? (i++, next) : true;
    else if (BOOLEANS.has(k)) flags[k] = next !== undefined && BOOL_LIT.test(next) ? (i++, next) : true;
    else if (next !== undefined && !next.startsWith("--")) {
      i++;
      const prev = flags[k];
      flags[k] = prev === undefined || typeof prev === "boolean" ? next : ([] as string[]).concat(prev as any, next) as any; // repeated flags collect (e.g. --tag a --tag b)
    }
    else flags[k] = true;
  }
  return { words, flags };
}

// ---- help, generated from the registry ----

function example(c: Command) {
  const v = (k: string, p: { type: string; enum?: string[] }) =>
    p.type === "integer" ? 12 : p.type === "boolean" ? true : p.type === "array" ? ["title"] : p.enum ? p.enum[0] : k === "table" || k === "name" ? "Roadmap" : k === "pane" ? "pane:<name>" : "…";
  const props = propsOf(c);
  const keys = [...(c.required ?? []), ...(c.write ? ["reason"] : [])];
  return JSON.stringify(Object.fromEntries(keys.map((k) => [k, k === "reason" ? 'owner: "…"' : v(k, props[k])])));
}

function commandHelp(t: Target) {
  const c = t.command;
  const props = propsOf(c);
  const full = `${B} ${c.name.split(".").join(" ")}`;
  const head = t.alias
    ? `${B} ${t.words} ${t.positional.map((p) => `<${p}>`).join(" ")}   (= ${full}${Object.entries(t.set).map(([k, v]) => ` --${k} ${v}`).join("")})`
    : usage(c);
  const lines = [
    head,
    "",
    `  ${t.alias?.summary ?? c.summary}`,
    "",
    "  fields:",
    ...Object.entries(props).filter(([k]) => !(k in t.set)).map(([k, p]) => {
      const tags = [p.type, (c.required ?? []).includes(k) ? "required" : "", t.positional.includes(k) ? "positional" : "", p.enum ? `one of ${p.enum.join("|")}` : ""];
      return `    --${k.replace(/_/g, "-").padEnd(12)} ${p.description} (${tags.filter(Boolean).join(", ")})`;
    }),
    "",
    `  ${c.write ? "write: one transaction, logged with your pane and --reason" : "read-only"}`,
    `  JSON input: ${full} --json '${example(c)}'   (an array, or --json - for stdin, runs a batch)`,
  ];
  const others = ALIASES.filter((a) => a.command === c.name && a.words !== t.words).map((a) => `${B} ${a.words}`);
  if (others.length) lines.push(`  shorthands: ${others.join(", ")}`);
  return lines.join("\n");
}

function overview() {
  const groups = new Map<string, string[]>();
  const add = (noun: string, line: string) => (groups.get(noun) ?? groups.set(noun, []).get(noun)!).push(line);
  for (const c of COMMANDS) add(c.name.includes(".") ? c.name.split(".")[0] : "", `  ${usage(c)}\n      ${c.summary}`);
  for (const a of ALIASES) add(a.words.split(" ")[0], `  ${B} ${a.words} ${a.positional.map((p) => `<${p}>`).join(" ")}\n      ${a.summary}`);
  return [
    `${B}: ${PRODUCT.name}. ${PRODUCT.tagline}.\n\nOn every command: --json (one-line JSON out), --json '<obj|array>' or --json - (input), --help, --reason (writes).`,
    `Game mode: XP, streaks and quests for closing items. Off by default: ${B} game on | off | status | sound on. On the web page: G.`,
    `Who may run what: at a terminal you're the owner; agents get what ${B} perms allows. ${B} and board are the same command.`,
    "",
    ...[...groups.values()].map((l) => l.join("\n")),
    "",
    `  ${B} up [--open] [--watch] | down | status | update | serve [--port N] | service install|status|logs|uninstall | import | seed | docs | --version | help agents | help <command>`,
  ].join("\n");
}

// `help agents`: the ten commands an agent needs, in 15 lines (the rules and every op: `help agents --all`).
const AGENTS_SHORT = `${PRODUCT.name} for agents: ids or title words work anywhere; every command takes --json; writes take --reason.
  ${B} next [--focus 228]                       the top 3 per focus that need the owner
  ${B} goals                                    the Focus page: groups, landing, next 3 each
  ${B} goal add "Launch" --gate "run done" --later "policy compare"   a goal and its steps, one line
  ${B} step add 228 "write the audit" [--gate|--later]               one more step
  ${B} step done 233 "run 41 green"             done with evidence; prints the landing and the next step
  ${B} goal gate 228 233,234                    mark gate steps (goal later … / goal step … to change)
  ${B} focus pin 228 · ${B} focus limit 5           a goal first; how many groups Focus shows
  ${B} item add Work "Ship !123" --key pr:repo!123   file work (--key upserts: safe to re-run)
  ${B} item report 233 "what I did or what blocks me"   log progress on your item
  ${B} show 233 · ${B} find <title words> · ${B} search "words tag:x"   read one; find one
Rules: ranking tables and reordering others' work is the owner's call (quote the ask in --reason);
needs-you items close only by the owner or the master; never put secrets on the board.
Errors: {ok:false,error:{code,message,fix}}: run the fix line. Exit 1 board error, 2 bad input.
More: ${B} help <command> · ${B} help agents --all (rules and every op) · AGENTS.md`;

const AGENTS_BRIEF = `${PRODUCT.name}: work items in a few tables (kinds of work: Work, Backlog, Personal, Parked), grouped by tags; item order is priority. The CLI is your interface (no MCP); it logs your pane as the actor.
Read: ${B} focus --json · ${B} focus --needs --json · ${B} search "<words> tag:a,b -tag:x is:needs" --json · ${B} show <id> · ${B} history <id>
Write (pass --reason on every write):
  ${B} item add "Work" "Ship !123" --key pr:repo!123 --link <url> --owner <pane> --json   (--key upserts: safe to re-run)
  ${B} item tag <id> +topic -old · ${B} item done <id> "merged !123" · ${B} item note <id> "…" · ${B} item up|down|top <id>
  batch: echo '[{"table":"Work","title":"A"},{"table":"Work","title":"B"}]' | ${B} item add --json -
Rules:
  1. Ranking or parking tables, and reordering items outside your own work, is the owner's call: only when the owner or the master asked, quoting the ask in --reason.
  2. Hard: a table with open items can't be deleted; needs-you items are marked done (or un-flagged) only by the owner or the master, or done by the pane an open approval was sent to, with evidence.
  3. Never put secret values on the board. Tags: 1-24 chars a-z 0-9 - _ . only.
  4. File your PRs as items with your topic tag; mark items done with evidence. Theme and density settings are the owner's; leave them.
Identity: OM_PANE, else the cmux surface (CMUX_SURFACE_ID). Errors: {ok:false,error:{code,message,fix}}; exit 1 = board error, 2 = bad input.
More: ${B} help <command>, AGENTS.md. Every op:`;

const registerLine = async () => (await import("./mcp")).registerCommand();

/** An error for a person, outside main's --json handling: the message, the fix, exit 2 (invalid) or 1. */
function failPlain(e: unknown) {
  const b = e instanceof BoardError ? e : new BoardError(String((e as Error).message), "conflict", "");
  console.error(`${B}: ${b.message}\n  fix: ${b.fix}`);
  process.exitCode = b.code === "invalid" ? 2 : 1;
}

async function secretsCommand(argv: string[]) {
  const dash = argv.indexOf("--");
  const head = dash < 0 ? argv.slice(2) : argv.slice(2, dash);
  const cmd = dash < 0 ? [] : argv.slice(dash + 1);
  const names = head.filter((w) => !w.startsWith("--"));
  const db = open();
  try {
    if (argv[1] === "run") {
      const g = await import("./secret-guard");
      const a = g.parseRun(argv.slice(2));
      const { ctx, done } = admit(db, await actorFor(db, "cli", { tty: TTY }), a.line, a.names);
      const o = { out: (s: string) => { process.stdout.write(s); }, err: (s: string) => { process.stderr.write(s); } };
      process.exitCode = a.host ? await g.runOnHost(db, ctx, a, o) : await g.runWithSecrets(db, ctx, a.names, a.cmd, o);
      done(Number(process.exitCode));
      return;
    }
    if (head.some((w) => w.startsWith("--"))) throw new BoardError(`secrets ${argv[1]} takes no flags`, "invalid", `a secret on a host is granted with ${B} perms allow "secrets run NAME --host H --cwd DIR -- <command>" (docs/central-secrets.md)`);
    const { ctx, done } = admit(db, await actorFor(db, "cli", { tty: TTY }), `secrets ${argv[1]} ${names.join(" ")}${cmd.length ? ` -- ${cmd.join(" ")}` : ""}`.replace(/\s+/g, " ").trim(), names);
    try {
      if (names.length !== 1 || !cmd.length) throw new BoardError(`chaos secrets ${argv[1]} NAME -- <command words>`, "invalid", `e.g. ${B} secrets ${argv[1]} DEMO_KEY -- glab api`);
      say(JSON.stringify({ ok: true, ...((await call(db, `secrets.${argv[1]}`, { name: names[0], command: JSON.stringify(cmd) }, ctx)) as object) }, null, 2));
      done(0);
    } catch (e) { done(exitOf(e)); throw e; }
  } catch (e) { failPlain(e); }
}

/**
 * chaos run start [--item N] [--also N,M] [--machine M] [--pid P] [--note T] -- <label>: prints the new run's id.
 * chaos run exec [--item N] [--also N,M] [--note T] -- <command>: records the run, runs the command (stdio and environment
 * passed through untouched), heartbeats it, and ends it with the command's exit code, which it exits with.
 */
async function runCommand(argv: string[]) {
  const dash = argv.indexOf("--");
  const head = argv.slice(2, dash), rest = argv.slice(dash + 1);
  const f: Record<string, string> = {};
  for (let i = 0; i < head.length; i++) {
    const m = /^--(item|also|machine|pid|note|pane)(?:=(.*))?$/.exec(head[i]);
    const v = m ? m[2] ?? head[++i] : undefined;
    if (!m || v === undefined) return failPlain(new BoardError(`chaos run ${argv[1]} takes --item, --also, --machine, --pid, --note, --pane; not ${head[i] ?? "a bare word"}`, "invalid", `${B} run ${argv[1]} --item 12 -- <${argv[1] === "exec" ? "command" : "label"}>`));
    f[m[1]] = v;
  }
  if (!rest.length) return failPlain(new BoardError(`chaos run ${argv[1]}: nothing after --`, "invalid", `${B} run ${argv[1]} --item 12 -- <${argv[1] === "exec" ? "command" : "label"}>`));
  const runs = await import("./runs");
  const db = open();
  try {
    const ctx = await actorFor(db, "cli", { tty: TTY });
    const opts = { item: f.item ? Number(f.item) : null, also: runs.itemIds(f.also), machine: f.machine ?? null, pane: f.pane ?? null, note: f.note ?? null };
    if (argv[1] === "start") {
      const r = runs.start(db, ctx, { ...opts, label: rest.join(" "), pid: f.pid ? Number(f.pid) : null });
      return say(argv.includes("--json") && argv.indexOf("--json") < dash ? JSON.stringify({ ok: true, run: r }) : String(r.id));
    }
    let child: ReturnType<typeof Bun.spawn>;
    try { child = Bun.spawn(rest, { stdio: ["inherit", "inherit", "inherit"] }); }
    catch { return failPlain(new BoardError(`can't start ${rest[0]}`, "invalid", "check the command name and PATH")); }
    const r = runs.start(db, ctx, { ...opts, machine: null, label: rest.join(" "), pid: child.pid });
    console.error(`${B}: run #${r.id} started${r.items.length ? ` for ${r.items.map((i) => `#${i}`).join(", ")}` : ""}`);
    const fwd = (sig: NodeJS.Signals) => () => child.kill(sig);
    process.on("SIGINT", fwd("SIGINT")); process.on("SIGTERM", fwd("SIGTERM")); process.on("SIGHUP", fwd("SIGHUP"));
    const t = setInterval(() => { try { runs.beat(db, r.id); } catch {} }, 60_000);
    const code = await child.exited;
    clearInterval(t);
    const sig = child.signalCode;
    runs.end(db, ctx, r.id, { state: code === 0 ? "done" : "failed", exit: code, note: sig ? `signal ${sig}` : null });
    console.error(`${B}: run #${r.id} ${code === 0 ? "done" : `failed (exit ${code})`}`);
    process.exit(code ?? 1);
  } catch (e) { failPlain(e); }
}

/**
 * chaos identity run <id> [--for H] -- <command>: run one command as one identity (its directory set, every
 * other credential variable unset; refused when unhealthy, never a substitute). chaos identity login
 * <provider> [--name x] [--machine M]: the owner, at a terminal, through the provider's own login flow into the
 * identity's own directory; the board never sees the token. docs/identities.md
 */
/** chaos approve: the owner approves one exact action for one pane (owner-approvals.ts). A built-in, not a registry op. */
async function approveCommand(argv: string[]) {
  const words: string[] = [], f: Record<string, string> = {};
  let json = false;
  for (let i = 1; i < argv.length; i++) {
    const m = /^--(what|for|until|uses)(?:=(.*))?$/.exec(argv[i]);
    if (m) { const v = m[2] ?? argv[++i]; if (v === undefined) return failPlain(new BoardError(`--${m[1]} needs a value`, "invalid", `${B} approve --help`)); f[m[1]] = v; }
    else if (argv[i] === "--json") json = true;
    else if (argv[i].startsWith("--")) return failPlain(new BoardError(`approve doesn't take ${argv[i]}`, "invalid", `${B} approve --help`));
    else words.push(argv[i]);
  }
  const oa = await import("./owner-approvals");
  const db = open();
  try {
    const { ctx, done } = admit(db, await actorFor(db, "cli", { tty: TTY }), `approve ${argv.slice(1).join(" ")}`.trim());
    try {
      const x = db.transaction(() => oa.approve(db, ctx, { request: words[0]?.replace(/^#/, ""), what: f.what, for: f.for, until: f.until, uses: f.uses }))();
      done(0);
      return say(json ? JSON.stringify({ ok: true, approval: x }) : oa.approvedText(x));
    } catch (e) { done(exitOf(e)); throw e; }
  } catch (e) { failPlain(e); }
}

/** chaos owner login | sessions | logout [id]: the owner's browser session (owner-session.ts). A built-in, not a registry op. */
async function ownerCommand(argv: string[]) {
  const os = await import("./owner-session");
  const db = open();
  try {
    const { ctx, done } = admit(db, await actorFor(db, "cli", { tty: TTY }), `owner ${argv.slice(1).join(" ")}`.trim());
    try {
      const sub = argv[1];
      if (sub === "login") {
        const r = os.mintLogin(db, ctx);
        done(0);
        if (process.platform === "darwin" && !argv.includes("--no-open")) Bun.spawn(["open", r.url], { stdout: "ignore", stderr: "ignore" });
        return say(`Open this once, in your own browser, within 10 minutes (it starts your owner session on this board):\n  ${r.url}`);
      }
      if (sub === "sessions") { done(0); return say(os.list(db).map((x) => `S${x.id}  ${x.live ? "live" : x.revoked_at ? "ended" : "expired"}  started ${new Date(x.created_at * 1000).toISOString().slice(0, 16).replace("T", " ")}  ${x.via.slice(0, 60)}`).join("\n") || "no sessions"); }
      if (sub === "logout") { const id = argv[2] ? Number(String(argv[2]).replace(/^s/i, "")) : undefined; const r = os.logout(db, ctx, id); done(0); return say(`${r.ended} session${r.ended === 1 ? "" : "s"} ended`); }
      done(2);
      return failPlain(new BoardError("owner login | sessions | logout [id]", "invalid", `${B} owner login`));
    } catch (e) { done(exitOf(e)); throw e; }
  } catch (e) { failPlain(e); }
}

/**
 * chaos token mint <pane> [--master] [--out <file>] [-- <command…>]: issue a pane its agent token (agent-tokens.ts).
 * The owner, at a terminal of their own, may mint any (the master's with --master) and see it once; the master, by
 * its own token, mints agent tokens for panes it starts, only into a child's env or a new 0600 file, never printed.
 */
async function tokenMintCommand(argv: string[]) {
  const dash = argv.indexOf("--");
  const head = dash < 0 ? argv : argv.slice(0, dash), child = dash < 0 ? [] : argv.slice(dash + 1);
  const words: string[] = [];
  let master = false, out: string | null = null, paneFile = false;
  for (let i = 2; i < head.length; i++) {
    if (head[i] === "--master") master = true;
    else if (head[i] === "--file") paneFile = true;
    else if (head[i] === "--out") { out = head[++i] ?? null; if (!out) return failPlain(new BoardError("--out needs a file", "invalid", `${B} token mint <pane> --out /path/to/new-file`)); }
    else if (head[i].startsWith("--")) return failPlain(new BoardError(`token mint doesn't take ${head[i]}`, "invalid", `${B} token mint --help`));
    else words.push(head[i]);
  }
  if (dash >= 0 && !child.length) return failPlain(new BoardError("-- needs the command to run", "invalid", `${B} token mint <pane> -- <command…>`));
  const oa = await import("./owner-approvals");
  const at = await import("./agent-tokens");
  const db = open();
  try {
    const { ctx, done } = admit(db, await actorFor(db, "cli", { tty: TTY }), `token mint ${words.join(" ")}${master ? " --master" : ""}`);
    try {
      const ownerAtTerminal = ctx.role === "owner" && !ctx.granted && !ctx.browser && ctx.actor === "cli:owner" && !oa.terminal.check();
      if (!ownerAtTerminal && !out && !paneFile && !child.length) throw new BoardError("the token is printed only to the owner at a terminal", "forbidden", `${B} token mint <pane> --out <new file> or ${B} token mint <pane> -- <command…>`);
      if (out && !out.startsWith("/")) throw new BoardError("--out is an absolute path", "invalid", "--out /path/to/new-file");
      if (paneFile) at.fileSurface(db, words[0]); // a pane with no known surface gets no file: refused before a token is minted
      const { token, row } = at.mint(db, ctx, { pane: words[0], master, ownerAtTerminal });
      done(0);
      const what = `T${row.id}: ${row.role} token for ${row.pane}`;
      if (paneFile) return say(`${what}, written to ${at.writePaneFile(db, row, token)} (0600). The pane picks it up on its next call; no restart. Revoke: ${B} token revoke "${row.pane}"`);
      if (out) {
        (require("node:fs") as typeof import("node:fs")).writeFileSync(out, token + "\n", { flag: "wx", mode: 0o600 });
        return say(`${what}, written to ${out} (0600). Start the pane with ${at.ENV_FILE}=${out}. Revoke: ${B} token revoke ${row.pane}`);
      }
      if (child.length) {
        const env: Record<string, string | undefined> = { ...process.env, [at.ENV]: token, OM_PANE: row.pane };
        delete env[at.ENV_FILE];
        const p = Bun.spawn(child, { env, stdio: ["inherit", "inherit", "inherit"] });
        process.exitCode = await p.exited;
        return;
      }
      return say(`${what}. It is shown once; the board keeps only its hash. Start the pane with:\n  export ${at.ENV}=${token}\nRevoke: ${B} token revoke ${row.pane}`);
    } catch (e) { done(exitOf(e)); throw e; }
  } catch (e) { failPlain(e); }
}

/** The board's tailnet name (tailscale status), for the one-time serve line; null when Tailscale isn't there. */
function tailnetName(): string | null {
  try {
    const r = Bun.spawnSync(["tailscale", "status", "--json"], { stdout: "pipe", stderr: "ignore" });
    const n = String(JSON.parse(r.stdout.toString()).Self?.DNSName ?? "").replace(/\.$/, "");
    return n || null;
  } catch { return null; }
}

/** One line from the terminal itself (/dev/tty), not from stdin: a pipe can't answer it. */
function askTty(prompt: string): string {
  const fs = require("node:fs") as typeof import("node:fs");
  process.stdout.write(prompt);
  const fd = fs.openSync("/dev/tty", "r");
  try {
    const buf = Buffer.alloc(64);
    let line = "";
    while (!line.includes("\n")) { const n = fs.readSync(fd, buf, 0, buf.length, null); if (n <= 0) break; line += buf.toString("utf8", 0, n); }
    return line.trim();
  } finally { fs.closeSync(fd); }
}

/**
 * chaos approval enroll [code]: the owner, at a terminal of their own, confirms the first passkey (passkey.ts).
 * chaos approval passkey revoke <id>: the owner, at a terminal. Both are built-ins: no registry op, no MCP path.
 */
async function passkeyCommand(argv: string[]) {
  const oa = await import("./owner-approvals");
  const pk = await import("./passkey");
  const db = open();
  try {
    const { ctx, done } = admit(db, await actorFor(db, "cli", { tty: TTY }), argv.join(" "));
    try {
      if (!(ctx.role === "owner" && !ctx.granted && !ctx.browser && ctx.actor === "cli:owner")) throw new BoardError("only the owner, at a terminal, enrols or revokes a passkey", "forbidden", `the owner types it in a terminal of their own: ${B} ${argv.join(" ")}`);
      const why = oa.terminal.check();
      if (why) throw new BoardError(`only the owner, at a real terminal: ${why}`, "forbidden", `the owner types it in a terminal of their own: ${B} ${argv.join(" ")}`);
      if (argv[1] === "passkey") {
        if (argv[2] !== "revoke" || !/^\d+$/.test(argv[3] ?? "")) throw new BoardError("which passkey?", "invalid", `${B} approval passkey revoke <id> (${B} approval passkeys lists them)`);
        const out = pk.revokeKey(db, ctx, Number(argv[3]));
        done(0);
        return say(out.compact);
      }
      if (!pk.passkeysOn(db)) throw new BoardError("passkeys are parked (the approvals.passkey setting is off): approvals are made at a terminal with chaos approve", "forbidden", `${B} settings set approvals.passkey true turns them on`);
      if (pk.activeKeys(db).length) { done(0); return say(`a passkey is already active (${pk.activeKeys(db).map((k) => `${k.id} ${k.label}`).join(", ")}); approvals are phone-only. ${B} approval passkeys lists keys.`); }
      const origin = String((await import("./settings")).getSetting(db, "approvals.origin") ?? "");
      if (!origin) {
        const name = tailnetName() ?? "<machine>.<tailnet>.ts.net";
        done(0);
        return say([
          "Passkeys need the board on HTTPS. Once, on this machine (docs/network.md):",
          `  ${B} grant network device <your phone> --as owner`,
          `  ${B} network serve on`,
          `  ${B} settings set approvals.origin https://${name}`,
          `Then run ${B} approval enroll again.`,
        ].join("\n"));
      }
      let code = argv[2] ?? "";
      if (!code) {
        say(`On your phone, open ${origin}/approvals#grants, tap Enroll this phone and confirm with Face ID.`);
        code = askTty("Then type the code the phone shows: ");
      }
      const k = pk.enrolConfirm(db, ctx, code);
      done(0);
      return say(`Passkey ${k.id} (${k.label}) is active. Approvals are phone-only from now on: ${B} approve at a terminal is refused.\nRevoke it: ${B} approval passkey revoke ${k.id}`);
    } catch (e) { done(exitOf(e)); throw e; }
  } catch (e) { failPlain(e); }
}

/** chaos move attach <pane>: this terminal joins a moved pane's session on its machine (pane-move.ts); it runs the attach, nothing else. */
async function moveAttachCommand(argv: string[]) {
  const pane = argv[2];
  if (!pane || argv.length > 3) return failPlain(new BoardError("which pane?", "invalid", `${B} move attach <pane>`));
  const db = open();
  let cmd: string[];
  try { cmd = (await import("./pane-move")).attachArgv(db, pane); } catch (e) { return failPlain(e); }
  if (!process.stdin.isTTY) return say((await import("./pane-move")).shellLine(cmd)); // no terminal: print it to run in one
  const child = Bun.spawn(cmd, { stdio: ["inherit", "inherit", "inherit"] });
  process.exitCode = (await child.exited) ?? 1;
}

async function identityCommand(argv: string[]) {
  const dash = argv.indexOf("--");
  const head = dash < 0 ? argv.slice(2) : argv.slice(2, dash), rest = dash < 0 ? [] : argv.slice(dash + 1);
  const words: string[] = [], f: Record<string, string> = {};
  for (let i = 0; i < head.length; i++) {
    const m = /^--(for|name|machine)(?:=(.*))?$/.exec(head[i]);
    if (m) { const v = m[2] ?? head[++i]; if (v === undefined) return failPlain(new BoardError(`--${m[1]} needs a value`, "invalid", `${B} identity --help`)); f[m[1]] = v; }
    else if (head[i].startsWith("--")) return failPlain(new BoardError(`identity ${argv[1]} doesn't take ${head[i]}`, "invalid", `${B} identity --help`));
    else words.push(head[i]);
  }
  const id = await import("./identities");
  const db = open();
  try {
    if (argv[1] === "login") {
      const provider = words[0];
      if (!provider) throw new BoardError("which provider?", "invalid", `${B} identity login github --name alt`);
      const name = f.name ?? "default";
      const ident = `${provider}/${name}`;
      const { ctx, done } = admit(db, await actorFor(db, "cli", { tty: TTY }), `identity login ${provider} --name ${name}`);
      try {
        if (!(ctx.role === "owner" && !ctx.granted && ctx.actor === "cli:owner" && process.stdin.isTTY)) throw new BoardError("only the owner, at a terminal, logs in", "forbidden", `the owner types: ${B} identity login ${provider} --name ${name}`);
        id.parseId(ident);
        let i: ReturnType<typeof id.getIdentity>;
        try { i = id.getIdentity(db, ident); } catch { id.addIdentity(db, ctx, { provider, name, machine: f.machine }); i = id.getIdentity(db, ident); }
        const r = id.loginArgv(db, i);
        console.error(`${B}: ${ident}: the provider's own login, into ${i.location.ref}${i.machine !== id.hereName() ? ` on ${i.machine}` : ""}. The board doesn't see the token.`);
        const child = Bun.spawn(r.argv, { env: r.env, stdio: ["inherit", "inherit", "inherit"] });
        const code = await child.exited;
        const h = await id.checkOne(db, id.getIdentity(db, ident));
        say(`${ident}: ${h.state}${h.handle ? ` as ${h.handle}` : ""}${h.detail ? ` (${h.detail})` : ""}`);
        done(code ?? 1);
        process.exitCode = h.state === "ok" ? 0 : 1;
      } catch (e) { done(exitOf(e)); throw e; }
      return;
    }
    const name = words[0];
    if (!name || !rest.length) throw new BoardError("chaos identity run <id> -- <command>", "invalid", `${B} identity run github/alt -- gh pr view 12`);
    const { ctx, done } = admit(db, await actorFor(db, "cli", { tty: TTY }), `identity run ${name} -- ${rest.join(" ")}`);
    try {
      const r = await id.prepareRun(db, ctx, name, rest, { holder: f.for });
      console.error(r.banner);
      let code: number;
      if (r.secret) {
        const g = await import("./secret-guard");
        for (const k of Object.keys(process.env)) if (!(k in r.env)) delete process.env[k];
        Object.assign(process.env, r.env);
        code = await g.runWithSecrets(db, ctx, [r.secret], r.argv, { out: (s) => { process.stdout.write(s); }, err: (s) => { process.stderr.write(s); } });
      } else {
        const child = Bun.spawn(r.argv, { env: r.env, stdio: ["inherit", "inherit", "inherit"] });
        const fwd = (sig: NodeJS.Signals) => () => child.kill(sig);
        process.on("SIGINT", fwd("SIGINT")); process.on("SIGTERM", fwd("SIGTERM"));
        code = (await child.exited) ?? 1;
      }
      done(code);
      process.exitCode = code;
    } catch (e) { done(exitOf(e)); throw e; }
  } catch (e) { failPlain(e); }
}

/** chaos ops … (docs/ops.md): CLI only. grant, resume and clear need the owner at a terminal. */
async function opsCommand(argv: string[]) {
  if (argv.length === 1 || argv.includes("--help") || argv.includes("-h")) return say(groupHelp(["ops"]));
  const o = await import("./ops");
  const { words, flags } = parse(argv);
  const db = open();
  try {
    const verb = words[1], name = words[2];
    const who = await actorFor(db, "cli", { tty: TTY });
    const ctx = verb === "run" || verb === "request" || verb === "dry-run" ? (await import("./agent-tokens")).verified(db, who) : who; // the pane its token names
    const need = (what: string) => { if (!name) throw new BoardError(`${what} which op?`, "invalid", `${B} ops list`); return name; };
    const json = flags.json !== undefined && flags.json !== false;
    const show = (lines: string[], data?: unknown) => say(json ? JSON.stringify({ ok: true, ...(data as object) }) : lines.join("\n"));
    if (verb === "list") return show(o.listLines(db), o.listView(db));
    if (verb === "describe") return show(o.describeLines(db, need("describe")));
    if (verb === "status") return show(o.statusLines(db));
    if (verb === "log") {
      const since = flags.since ? (await import("./perm-journal")).parseSince(String(flags.since)) / 1000 : undefined;
      return show(o.logLines(db, { op: flags.op ? String(flags.op) : undefined, since }));
    }
    if (verb === "run" || verb === "dry-run" || verb === "request") {
      const op = need(verb);
      const given: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(flags)) if (!["dry-run", "json", "reason"].includes(k)) given[k] = v;
      const ctl = new AbortController();
      process.on("SIGTERM", () => ctl.abort());
      process.on("SIGINT", () => ctl.abort());
      const r = await o.runOp(db, ctx, op, given, { dryRun: verb !== "run" || !!flags["dry-run"], signal: ctl.signal, tty: TTY, requestGrant: verb === "request" });
      show(o.resultLines(r), { result: r });
      process.exitCode = r.outcome === "ok" || r.outcome === "dry-run" || r.outcome === "prepared" ? 0 : 1;
      return;
    }
    if (verb === "grant") {
      const g = o.grant(db, ctx, { tty: TTY, op: need("grant"), until: String(flags.until ?? ""), cap: flags.cap === undefined ? undefined : Number(flags.cap), holder: flags.holder === undefined ? undefined : String(flags.holder) });
      return say(`granted ${g.op} to ${g.holder ?? "any"} ${(await import("./grant-duration")).noExpiry(g.until) ? "with no expiry" : `until ${new Date(g.until * 1000).toLocaleString()}`}${g.cap_usd != null ? `, cap $${g.cap_usd}` : ""}, bound to digest ${g.digest.slice(0, 12)}\nan edit to the op file voids it · journal #${g.journal} · in the ledger (chaos grants review)`);
    }
    if (verb === "revoke") { const n = o.revoke(db, ctx, need("revoke")); return say(n ? `revoked ${name}` : `${name} had no live grant`); }
    if (verb === "halt") { const h = o.halt(db, ctx); return say(`halted: stopped ${h.stopped.length ? h.stopped.join(", ") : "nothing running"}; revoked ${h.revoked.length ? h.revoked.join(", ") : "no grants"}\nops stay halted until the owner types: ${B} ops resume`); }
    if (verb === "resume") { o.resume(db, ctx, TTY); return say("resumed: ops run again under fresh grants (halt revoked the old ones)"); }
    if (verb === "clear") { const n = o.clear(db, ctx, TTY, need("clear")); return say(n ? `cleared ${name}: it can run again` : `${name} had no failed rollback to clear`); }
    throw new BoardError(`no command "ops ${verb}"`, "invalid", `${B} ops list|describe|dry-run|run|request|grant|revoke|halt|resume|clear|status|log`);
  } catch (e) { failPlain(e); }
}

/**
 * chaos service install|uninstall|status|logs (docs/service.md): CLI only, no registry op, so no page or MCP
 * path installs an OS service. install and uninstall are the owner's, at a terminal (a --dry-run is anyone's).
 */
async function serviceCommand(argv: string[]) {
  if (argv.length === 1 || argv.includes("--help") || argv.includes("-h")) return say(groupHelp(["service"]));
  const { words, flags } = parse(argv);
  const verb = words[1];
  const db = open();
  try {
    const s = await import("./service");
    const u = await import("./up");
    const dry = !!flags.dry_run;
    const { ctx, done } = admit(db, await actorFor(db, "cli", { tty: TTY }), `service ${words.slice(1).join(" ")}${dry ? " --dry-run" : ""}`);
    const json = flags.json !== undefined && flags.json !== false;
    const out = (lines: string[], data: object) => say(json ? JSON.stringify({ ok: true, ...data }) : lines.join("\n"));
    const owner = (what: string) => {
      if (dry) return;
      if (!(ctx.role === "owner" && !ctx.granted && TTY)) throw new BoardError(`only the owner, at a terminal, can ${what} the board's service`, "forbidden", `the owner types: ${B} service ${what}   (${B} service ${what} --dry-run shows what it does)`);
    };
    try {
      if (verb === "install") {
        owner("install");
        const port = Number(flags.port ?? CONFIG.port);
        const p = await s.install(await s.specFor(port), { dryRun: dry });
        if (dry) { done(0); return out([`# ${p.file}`, p.text, "# then:", ...p.commands], { dry_run: true, ...p }); }
        let h: Awaited<ReturnType<typeof u.health>> = null;
        for (let i = 0; i < 100 && !h; i++) { await Bun.sleep(150); h = await u.health(port, 500); }
        done(h ? 0 : 1);
        if (!h) process.exitCode = 1;
        return out([
          `installed ${p.file}`,
          h ? `the board answers on ${u.urlOf(port)} (pid ${h.pid}); it restarts if it stops and starts at login` : `the board didn't answer on port ${port} within 15 s: ${B} service logs`,
          `undo: ${B} service uninstall`,
        ], { file: p.file, answering: !!h, pid: h?.pid ?? null });
      }
      if (verb === "uninstall") {
        owner("uninstall");
        const r = s.uninstall({ dryRun: dry });
        done(0);
        if (dry) return out(r.commands.length ? r.commands : ["nothing installed"], { dry_run: true, ...r });
        return out([r.removed ? `removed ${r.file}; the board is stopped (${B} up starts it as a plain process)` : "no service installed"], r);
      }
      if (verb === "status") {
        const st = s.state();
        const h = st.port ? await u.health(st.port) : null;
        done(0);
        return out(s.statusLines(st, h), { ...st, answering: !!h, log: u.logPath() });
      }
      if (verb === "logs") {
        if (ctx.role !== "owner") throw new BoardError("the server's log is the owner's", "forbidden", `the owner types: ${B} service logs`);
        const r = await s.logs(Number(flags.lines ?? 50));
        done(0);
        return out(r.lines.length ? [`# ${r.log}`, ...r.lines] : [`no log yet at ${r.log}`], r);
      }
      throw new BoardError(`no command "service ${verb ?? ""}"`.trim(), "invalid", `${B} service install|uninstall|status|logs`);
    } catch (e) { done(exitOf(e)); throw e; }
  } catch (e) { failPlain(e); }
}

/** chaos perms … (docs/permissions.md): CLI only. Raw words: a pattern or command keeps its --flags. */
async function permsCommand(argv: string[]) {
  if (argv.includes("--help") || argv.includes("-h")) return say(groupHelp(["perms"]));
  const words = argv;
  const p = await import("./perms");
  const db = open();
  try {
    const verb = words[1] ?? "list", rest = words.slice(2).join(" ").trim();
    if (verb === "hook") return await permsHook(db, words.slice(2));
    if (verb === "migrate") return say((await import("./perms-migrate")).migrateLines().join("\n"));
    const ctx = await actorFor(db, "cli", { tty: TTY });
    if (words.includes("--external")) return await permsExternal(db, ctx, verb, words.slice(2));
    if (verb === "list") return say(p.listLines(db).join("\n"));
    if (verb === "check") { if (!rest) throw new BoardError("check which command?", "invalid", `${B} perms check secrets push DEMO_KEY --host alpha`); return say(p.checkLines(db, ctx, rest).join("\n")); }
    if (verb === "mode" && !rest) return say(p.loadRules(db).mode);
    if (verb === "review") return await permsReview(db, ctx, words.slice(2));
    if (!["allow", "ask", "deny", "rm", "accept", "mode"].includes(verb)) throw new BoardError(`no command "perms ${verb}"`, "invalid", `${B} perms list|check|allow|ask|deny|rm|accept|mode|review|hook|migrate`);
    await p.editRules(db, ctx, { tty: TTY }, verb as "allow", rest);
    say(verb === "accept" ? "Trusted the file as it is." : verb === "rm" ? `Removed: ${rest}` : verb === "mode" ? `Mode: ${rest}` : `${verb}: ${rest}`);
  } catch (e) { failPlain(e); }
}

/** chaos perms allow|ask|deny --external "<pattern>" [--class C] [--repo DIR] [--remote R] [--branch B] [--until 14d] [--capability NAME] [--wide] · perms rm --external <id> */
async function permsExternal(db: Database, ctx: Ctx, verb: string, args: string[]) {
  if (!["allow", "ask", "deny", "rm"].includes(verb)) throw new BoardError(`--external goes with allow, ask, deny or rm; not ${verb}`, "invalid", `${B} perms allow --external "<command>" …`);
  const spec: Record<string, string | boolean> = {}, pos: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const m = /^--(external|wide|class|repo|remote|branch|until|capability|holder)(?:=(.*))?$/.exec(args[i]);
    if (!m) { if (args[i].startsWith("--") && !pos.length) throw new BoardError(`perms ${verb} --external takes --class, --repo, --remote, --branch, --until, --capability, --holder, --wide; not ${args[i]}`, "invalid", `${B} perms --help`); pos.push(args[i]); continue; }
    if (m[1] === "external" || m[1] === "wide") { spec[m[1]] = true; continue; }
    spec[m[1]] = m[2] ?? args[++i] ?? "";
  }
  const p = await import("./perms");
  const pattern = pos.join(" ");
  const rule = await p.editExternalRules(db, ctx, { tty: TTY }, verb as "allow", { ...(spec as Record<string, string>), wide: !!spec.wide, pattern, id: verb === "rm" ? pattern : undefined });
  say(rule ? `${rule.decision} ${rule.id}: ${rule.argv.join(" ")}${rule.decision === "allow" ? ` · for ${rule.holder ?? "any agent"}` : ""}${rule.until ? ` · until ${rule.until}` : ""}${rule.repo ? ` · repo ${rule.repo}` : ""}${rule.remote_url ? ` · remote ${rule.remote_url}` : ""}${rule.branch ? ` · branch ${rule.branch}` : ""}` : `Removed external rule ${pattern}`);
  if (rule?.decision === "deny") say(`Also add to your Claude Code settings (a settings deny holds even when the hook fails): "${(await import("./perms-external")).settingsLine(rule.argv)}"`);
}

/** chaos perms hook: a Claude Code PreToolUse hook (JSON on stdin). --dry "<command>" [--cwd DIR]: what it would decide, unjournaled. */
async function permsHook(db: Database, args: string[]) {
  const x = await import("./perms-external");
  if (args[0] === "--dry") {
    const c = args.indexOf("--cwd");
    const cmd = args.slice(1, c < 0 ? undefined : c).join(" ");
    if (!cmd) throw new BoardError("which command?", "invalid", `${B} perms hook --dry "git push origin HEAD:main" --cwd ~/code/app`);
    const cwd = c < 0 ? process.cwd() : (await import("node:path")).resolve(args[c + 1] ?? ".");
    const o = (await import("./rules")).can<import("./perms-external").Outcome>(db, { pane: null, agent_token: "" }, { action: "command", resource: "perms/external", detail: { cmd, cwd } }).hold;
    return say([`Decision: ${o.decision === "none" ? "no opinion (Claude Code's own rules decide)" : o.decision}`, ...(o.rule ? [`Rule: ${o.rule}`] : []), `Why: ${o.reason}`].join("\n"));
  }
  if (args.length) throw new BoardError(`perms hook takes its input on stdin, or --dry; not ${args[0]}`, "invalid", `${B} perms hook --dry "<command>" --cwd DIR`);
  const r = x.hook(db, JSON.parse((await Bun.stdin.text()) || "{}"));
  if (r.out) say(r.out);
}

/** chaos perms review [--since T] [--by P] [--denied] [--needs] [--short] [--json] · review accept|revoke|seen <id…> */
async function permsReview(db: Database, ctx: Ctx, args: string[]) {
  const p = await import("./perms");
  const j = await import("./perm-journal");
  if (["accept", "revoke", "seen"].includes(args[0])) {
    const ids = args.slice(1).map(Number);
    if (!ids.length || ids.some((n) => !Number.isInteger(n) || n < 1)) throw new BoardError(`which entries? ${B} perms review ${args[0]} <id…>`, "invalid", `${B} perms review --needs`);
    for (const id of ids) { const r = await p.review(db, ctx, { tty: TTY }, args[0] as "accept", id); say(`#${id} ${args[0]}${r.note ? `: ${r.note}` : ""}`); }
    return;
  }
  const f: Record<string, string | boolean> = {};
  for (let i = 0; i < args.length; i++) {
    const m = /^--(since|by|limit|denied|needs|short|json)(?:=(.*))?$/.exec(args[i]);
    if (!m) throw new BoardError(`perms review takes --since, --by, --limit, --denied, --needs, --short, --json; not ${args[i]}`, "invalid", `${B} perms review --since 1d --short`);
    f[m[1]] = ["since", "by", "limit"].includes(m[1]) ? (m[2] ?? args[++i] ?? "") : true;
  }
  let since: number | undefined;
  try { since = f.since ? j.parseSince(String(f.since)) : undefined; } catch (e) { throw new BoardError((e as Error).message, "invalid", `${B} perms review --since 2h`); }
  const r = p.reviewLines(db, { since, by: f.by ? String(f.by) : undefined, denied: !!f.denied, needs: !!f.needs, short: !!f.short, limit: f.limit ? Number(f.limit) : undefined });
  say(f.json ? JSON.stringify({ ok: true, head: r.head, needs_review: j.needsReview(db), chain: j.verify(db), entries: r.rows }, null, 2) : r.text);
}

// Commands that are CLI-only (they take a value, move one, or run a child with one): never registry ops.
const CLI_ONLY: Record<string, string[]> = {
  secrets: [
    `${B} secrets set <NAME>\n      The owner, in a terminal, on the primary: the Keychain's hidden prompt takes the value (asked twice). docs/central-secrets.md`,
    `${B} secrets push [NAME] [--host H]\n      The owner, in a terminal, on the primary: send it to the hosts that need it (ssh, value on stdin, a 0600 env file).`,
    `${B} secrets run NAME... -- <command>\n      Run an allowed command with the secret in its environment only; its output is redacted; every attempt is logged. docs/secret-guardrails.md`,
    `${B} secrets run NAME... --host H [--cwd DIR] -- <command>\n      On the primary: run it on host H with the value sent over ssh on stdin, for that command only; nothing written there. The owner, or an agent with an exact perms allow rule. docs/central-secrets.md`,
    `${B} secrets allow|disallow NAME -- <command words>\n      The owner: which commands may use a secret (resolved executable + argument prefix).`,
    `Who may run these: at a terminal you're the owner. Agents get what ${B} perms allows them (docs/permissions.md).`,
  ],
  identity: [
    `${B} identity run <id> [--for HOLDER] -- <command…>\n      Run one command as one identity: its directory set for that process, every other credential variable unset, a banner on stderr (identity · handle · route). The owner, or an agent with a live grant whose scope covers the command. Refused when the identity isn't ok; never a substitute account or an API key. Every attempt is logged. docs/identities.md`,
    `${B} identity login <provider> [--name x] [--machine M]\n      The owner, at a terminal: the provider's own login flow into the identity's own directory (added first if new), then a check. The token goes from the provider to the tool's store; the board never sees it.`,
  ],
  run: [
    `${B} run start [--item N] [--also N,M] [--machine M] [--pid P] [--note T] -- <label>\n      Record a run you started; prints its id. --item is its primary item, --also the others. The label is stored redacted. docs/runs.md`,
    `${B} run exec [--item N] [--also N,M] [--note T] -- <command>\n      Record, run, heartbeat and end a command (its exit code decides done or failed). bin/board-run is this.`,
  ],
  ops: [
    `${B} ops list\n      Every op in the ops folder (setting ops.dir): class, grant, last run; refused files with why. docs/ops.md`,
    `${B} ops describe <op>\n      Its arguments, checks, steps, undo, digest and grant.`,
    `${B} ops dry-run <op> [--arg value…]\n      The checks and the dry-run step only. Nothing changes; no grant needed.`,
    `${B} ops run <op> [--arg value…]\n      Run it: checks, dry run, then apply, verify, and the rollback when verify fails. An agent needs a live grant; destructive, merge, release and publish ops only prepare and print the owner's line.`,
    `${B} ops request <op> [--arg value…]\n      A dry run that also asks the owner for a grant on Approvals, with the exact line to type.`,
    `${B} ops grant <op> [--until YYYY-MM-DD|30d|none] [--cap USD] [--holder PANE|any]\n      The owner, at a terminal: a grant until --until (clamped to grants.max_duration, which it defaults to), bound to the op's digest (an edit voids it) and to its holder (default: the pane it is typed in; any: every agent). --cap for spend ops. Every grant is a ledger row (${B} grants review).`,
    `${B} ops revoke <op>\n      Anyone: end its grant.`,
    `${B} ops halt\n      Anyone: stop running ops (they roll back), revoke every grant, refuse runs until resume.`,
    `${B} ops resume\n      The owner, at a terminal: lift a halt.`,
    `${B} ops clear <op>\n      The owner, at a terminal: after checking the machine, let an op whose rollback failed run again.`,
    `${B} ops status · ${B} ops log [--op NAME] [--since 1d]\n      Running ops, live grants, the last day; every run with why.`,
  ],
  service: [
    `${B} service install [--port N] [--dry-run]\n      The owner, at a terminal: keep the live board running under the OS (a per-user LaunchAgent on macOS, a systemd --user unit on Linux): restarted when it stops, started at login. --dry-run prints the file and the commands. docs/service.md`,
    `${B} service uninstall [--dry-run]\n      The owner, at a terminal: unload and remove it. The board stops; ${B} up starts it as a plain process.`,
    `${B} service status [--json]\n      Installed, running, pid, port, last exit, and whether the board answers.`,
    `${B} service logs [--lines N]\n      The owner: the last lines of the server's log (logs/serve.log next to the database).`,
  ],
  grant: [
    `${B} grant <domain> <resource…> <target> [--kinds …] [--until 14d|DATE] [--holder PANE] [--cap …] [--dry-run]\n      One grammar for every grant: resources, identity, perms, ops, secrets, approvals, plugins, ledger. It runs the store's own command, with its checks (the owner, at a terminal) and its ledger row. --dry-run prints that command. docs/grants.md`,
    `${B} grant resources storage all --kinds caches,fleetq-workspaces --until 14d\n      e.g. clear every cache class and old fleetq workspaces on every machine without asking (aliases: brew, npm, workspaces…).`,
    `${B} grant identity github <name> --holder <pane> --scope gh --until 14d · ${B} grant perms external "git push origin HEAD:main" --repo DIR --remote origin --branch main --until 14d · ${B} grant ops <op> --cap '$10' --until 7d\n      More examples; ${B} grant kinds lists every domain's grammar.`,
    `${B} grant kinds [<domain> [<resource>]]\n      What a grant can name, with aliases and did-you-mean.`,
    `${B} grant edit <G42> [--kinds +a,-b | --kinds a,b] [--until 30d|DATE|none] [--holder PANE] [--older-than N] [--cap …]\n      Make the same grant with these changes (the rest stays) and end the old one.`,
    `Defaults: --until is grants.max_duration (90d by default; none = no expiry), clamped to it with a note; cleanup ages per kind (fleetq workspaces 2 days, archives and CI scratch 7).`,
    `${B} grant list [--domain D] [--resource R] [--holder PANE] [--self] [--all] · ${B} grant show <G42> · ${B} grant revoke <G42>\n      Every grant in one shape, one grant, end one (anyone may revoke).`,
    `${B} grant explain "<command>" [--for PANE] [--cwd DIR] · ${B} grant explain --what "<action>" --for PANE\n      Every gate the command meets and why it would run or not ("covered by grant G42 until …").`,
    `${B} grant can <pane> · ${B} grant review · ${B} grant reviewed\n      What a pane can do; the agent self-grants since your last review; mark them reviewed.`,
  ],
  perms: [
    `${B} perms list\n      The rules: allow, ask and deny command patterns, and the file they live in.`,
    `${B} perms check <command…>\n      Which rule decides that command for an agent, and why.`,
    `${B} perms allow|ask|deny <pattern>\n      The owner, at a terminal: add a rule. * matches anything; deny beats ask beats allow. "@<pane> <pattern>" binds an allow rule to one pane. Every edit is a ledger row (${B} grants review).`,
    `${B} perms rm <pattern>\n      The owner, at a terminal: remove a rule.`,
    `${B} perms accept\n      The owner, at a terminal: trust the file after editing it by hand.`,
    `${B} perms mode [explicit|audit]\n      Show or set the mode (the owner, at a terminal). explicit: an agent's command with no rule gets its own checks. audit: it goes by class (perm-classes.ts): board work runs, A-gate classes are refused, secrets, perms, settings and backups need an exact rule.`,
    `${B} perms review [--since 2h|1d|DATE] [--by PANE] [--denied] [--needs] [--short] [--json]\n      The review journal: every decision about an agent's command, either mode, hash-chained. Never a value.`,
    `${B} perms allow --external "<command>" [--until 14d] [--class read|write] [--repo DIR] [--remote R --branch B] [--capability NAME] [--holder PANE] [--wide]\n      The owner, at a terminal: allow a command outside the board, for the Claude Code hook. --holder binds it to one pane (an agent's own rule is always bound to its pane). Words match words: * one word, ** any words, --flag* a prefix. --until is clamped to grants.max_duration (its default); a write needs --repo (the repository itself, by identity, not the folder name); a push also --remote and --branch. A force push is never allowed.`,
    `${B} perms ask|deny --external "<pattern>"\n      The owner, at a terminal: ask first, or refuse, everywhere. Deny is checked on every part of a command line (pipes, &&, sh -c).`,
    `${B} perms rm --external <id>\n      The owner, at a terminal: remove an external rule (ids in perms list).`,
    `${B} perms hook\n      A Claude Code PreToolUse hook (Bash, and Edit/Write when perms.edit_hook is on): reads its JSON on stdin; allows only an owner-added, scoped, unexpired rule's exact command; journals each allow, ask and deny; prints nothing (no opinion) otherwise, and journals each write it has no opinion on with the harness (perms.no_opinion_default deny refuses them). Works in Codex too (docs/permissions.md). --dry "<command>" [--cwd DIR] shows the decision without journaling.`,
    `${B} perms migrate\n      The lines to type to move Claude Code's Bash rules for other commands into [external], and the Bash(chaos ops run:*) settings allow if missing (prints them; changes nothing).`,
    `${B} perms review accept|revoke|seen <id…>\n      The owner, at a terminal. accept: the entry's command becomes an exact allow rule. revoke: that rule goes. seen: reviewed, no rule.`,
  ],
};

/** Help for a group word (`chaos secrets`, `chaos item`): every command under it, or null. */
function groupHelp(words: string[]): string | null {
  const g = words.join(".");
  const cmds = COMMANDS.filter((c) => c.name.startsWith(`${g}.`) && !(g === "secrets" && /^secrets\.(dis)?allow$/.test(c.name)));
  const extra = CLI_ONLY[g] ?? [];
  if (!cmds.length && !extra.length) return null;
  return [`${B} ${words.join(" ")}: ${cmds.length + extra.filter((e) => e.startsWith(B)).length} commands (each takes --help)`, "", ...extra.map((e) => `  ${e}`), ...cmds.map((c) => `  ${usage(c)}\n      ${c.summary}`)].join("\n");
}

/** Top-level commands main() runs itself (no registry entry): their help lines. */
const BUILTIN: Record<string, string> = {
  up: `${B} up [--port N] [--open] [--watch]\n      Start the board server in the background (or check it's running).`,
  down: `${B} down [--port N]\n      Stop the board server.`,
  status: `${B} status [--port N] [--json]\n      Whether the server is up, its release, schema, code and log.`,
  update: `${B} update [--port N] [--json]\n      Fetch, fast-forward, migrate, restart and smoke-check this board; roll back on failure (docs/releasing.md).`,
  serve: `${B} serve [--port N]\n      Run the board server in the foreground.`,
  import: `${B} import\n      Re-read the import sources (needs.d, trackers) now.`,
  seed: `${B} seed\n      Create the first table on an empty board.`,
  docs: `${B} docs\n      Rewrite the generated ops list in AGENTS.md.`,
  version: `${B} version [--json] · ${B} --version\n      The release, the store schema and the code hash.`,
  mcp: `${B} mcp [print]\n      The MCP server on stdio; print shows the line that registers it.`,
  "approval enroll": `${B} approval enroll [code]\n      The owner, in a terminal of their own: confirm the first passkey (the code your phone shows after Enroll this phone).`,
  "approval passkey": `${B} approval passkey revoke <id>\n      The owner, at a terminal: revoke a passkey. Approvals stay phone-only.`,
  "owner login": `${B} owner login [--no-open]\n      The owner, in a terminal of their own: a one-time link that starts your owner session in the browser, so Approve, Reject and Hold on a move count as you (docs/your-moves.md).`,
  "owner sessions": `${B} owner sessions\n      Your browser sessions on this board, live and ended.`,
  "owner logout": `${B} owner logout [id]\n      End one owner session, or every one.`,
  "token mint": `${B} token mint <pane> [--master] [--file | --out <new file> | -- <command…>]\n      Issue a pane its agent token. --file writes the pane's own 0600 file, picked up without a restart. The owner, at a terminal, may also see it once (--master for the master's); the master mints agent tokens only into a file or a command's env. docs/owner-approvals.md`,
  "move attach": `${B} move attach <pane>\n      Join a moved pane's session on its machine from this terminal (the same command the pane's cmux tab runs). docs/pane-move.md`,
  approve: `${B} approve <request> | ${B} approve --what "<action>" --for <pane> [--until 12h] [--uses N]\n      The owner, in a terminal of their own: approve one exact action for one pane (single use, 24 h). docs/owner-approvals.md`,
};

/**
 * --help on any command: print its help and stop, before anything else in main() runs. Help never opens
 * the database, starts, stops or updates anything. Words after -- belong to a child command and don't count.
 */
function helpFor(words: string[]): { text: string } | { error: BoardError } {
  if (!words.length || words[0] === "help") return { text: overview() };
  for (let n = words.length; n > 0; n--) {
    const w = words.slice(0, n);
    const t = findCommand(w);
    if (t && t.words.split(" ").length === n) return { text: commandHelp(t) };
    const g = groupHelp(w);
    if (g) return { text: g };
    if (BUILTIN[w.join(" ")] && (n === 1 || n === 2)) return { text: BUILTIN[w.join(" ")] };
  }
  return { error: new BoardError(`no command "${words.join(" ")}"`, "invalid", `${B} help`) };
}

/** The words after `chaos grant` that are its own commands; anything else is a domain (grant-commands.ts). */
const GRANT_SUBS = new Set(["list", "show", "revoke", "review", "reviewed", "explain", "kinds", "can"]);
/** Set once the old-form hint had its chance, so a translated grant line doesn't print it for its own store command. */
let hinted = false;

/** chaos grant <domain> <resource…> <target> [flags]: translated into the store's own command and run through it. */
async function grantCommand(argv: string[]) {
  const gc = await import("./grant-commands");
  const dash = argv.indexOf("--");
  const { words, flags } = parse(dash < 0 ? argv.slice(1) : argv.slice(1, dash));
  try {
    const db = open();
    const isEdit = words[0] === "edit";
    const t = isEdit ? gc.editLine(db, words[1], flags) : gc.translate(words, flags, dash < 0 ? [] : argv.slice(dash + 1));
    for (const n of t.notes) process.stderr.write(`${B}: ${n}\n`);
    hinted = true;
    const lastRow = () => db.query<{ id: number | null }, []>("SELECT max(id) AS id FROM decisions WHERE audit != '' AND json_extract(audit, '$.event') = 'grant'").get()?.id ?? 0;
    const before = (() => { try { return lastRow(); } catch { return 0; } })();
    const extra = [...(flags.json !== undefined ? ["--json"] : []), ...(flags.reason !== undefined ? ["--reason", String(flags.reason)] : [])];
    const at = t.argv.indexOf("--");
    t.argv.splice(at < 0 ? t.argv.length : at, 0, ...extra);
    if (flags.dry_run) return say(`${B} ${t.argv.map((x) => (/[\s"'$]/.test(x) ? JSON.stringify(x) : x)).join(" ")}`);
    await main(t.argv);
    if (process.exitCode) return;
    let made = 0;
    try { made = lastRow(); } catch { /* no ledger */ }
    if (isEdit && "old" in t) {
      const old = (t as { old: { id: string; revoke: string | null } }).old;
      const still = (await import("./grant-model")).grantById(db, old.id);
      if (still?.state === "live") {
        if (/^G\d+$/.test(old.id)) await main(["grant", "revoke", old.id]);
        else say(`The old grant ${old.id} stands until it ends; end it now: ${old.revoke}`);
      }
    }
    if (made > before && !(words[0] === "resources" && words[1] === "storage" && !isEdit)) say(`Tweak it: ${B} grant edit G${made} --until … --holder …${words[0] === "resources" && words[1] === "storage" ? " --kinds +…/-…" : ""} · ${B} grant show G${made} · ${B} grant revoke G${made}`);
  } catch (e) { failPlain(e); }
}

// ---- main ----

async function main(argv: string[]) {
  // chaos secrets run NAME… -- <command> · chaos secrets allow|disallow NAME -- <command>: the command
  // after -- is taken as is (its flags are its own).
  const own = argv.indexOf("--") < 0 ? argv : argv.slice(0, argv.indexOf("--"));
  // --as survives in one place: chaos grant network device <node> --as owner|viewer names the device's role, not a caller.
  if (!(own[0] === "grant" && own[1] === "network") && own.some((w) => w === "--as" || w.startsWith("--as=")))
    return failPlain(new BoardError("--as is gone: at a terminal you're the owner already; an agent runs what the owner's rules allow", "invalid", `drop --as; the owner grants an agent a command with ${B} perms allow "<command>" (${B} perms --help)`));
  if (own.some((w) => w === "--help" || w === "-h")) {
    const h = helpFor(parse(own).words);
    return "text" in h ? say(h.text) : failPlain(h.error);
  }
  if (["--version", "-V"].includes(argv[0] ?? "") || (argv[0] === "version" && (argv.length === 1 || argv[1] === "--json"))) {
    // The release (package.json), the store schema, and the code hash (docs/releasing.md).
    const v = await import("./version");
    const db = open();
    const file = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version;
    if (argv.includes("--json")) return say(JSON.stringify({ ok: true, release: v.RELEASE, schema: v.SCHEMA, db_schema: file, code: v.codeVersion() }));
    return say(`${B} ${v.versionLine()}${file !== v.SCHEMA ? ` · the database is at schema ${file}` : ""}`);
  }
  if (!hinted) { hinted = true; const gc = await import("./grant-commands"); if (gc.newFormOf(argv)) gc.aliasHint(open(), argv, (x) => { process.stderr.write(x); }); }
  if (argv[0] === "secrets" && ["run", "allow", "disallow"].includes(argv[1] ?? "")) return secretsCommand(argv);
  if (argv[0] === "identity" && (argv[1] === "run" || argv[1] === "login")) return identityCommand(argv);
  if (argv[0] === "approve" && !argv.includes("--help") && !argv.includes("-h")) return approveCommand(argv);
  if (argv[0] === "owner" && ["login", "sessions", "logout"].includes(argv[1] ?? "") && !argv.includes("--help")) return ownerCommand(argv);
  if (argv[0] === "approval" && (argv[1] === "enroll" || argv[1] === "passkey") && !argv.includes("--help")) return passkeyCommand(argv);
  if (argv[0] === "token" && argv[1] === "mint" && !argv.slice(0, argv.includes("--") ? argv.indexOf("--") : undefined).some((x) => x === "--help" || x === "-h")) return tokenMintCommand(argv);
  if (argv[0] === "grant" && argv[1] && !GRANT_SUBS.has(argv[1])) return grantCommand(argv);
  if (argv[0] === "move" && argv[1] === "attach") return moveAttachCommand(argv);
  if (argv[0] === "perms") return permsCommand(argv);
  if (argv[0] === "ops") return opsCommand(argv);
  if (argv[0] === "service") return serviceCommand(argv);
  if (argv[0] === "run" && (argv[1] === "start" || argv[1] === "exec") && argv.includes("--")) return runCommand(argv);
  const { words, flags } = parse(argv);
  const json = flags.json !== undefined && flags.json !== false;
  const payload = typeof flags.json === "string" ? flags.json : null;
  const fail = (e: BoardError) => {
    if (json) say(JSON.stringify(errorOut(e)));
    else console.error(`${B}: ${e.message}\n  fix: ${e.fix}`);
    process.exitCode = e.code === "invalid" ? 2 : 1;
  };

  switch (words[0]) {
    case "serve": {
      const { serve } = await import("./server");
      return serve(Number(flags.port ?? CONFIG.port));
    }
    case "update": {
      // Check a merged change on this board now (docs/releasing.md): fetch, fast-forward, schema, restart, smoke, roll back on failure.
      const db = open();
      const port = Number(flags.port ?? CONFIG.port);
      void db;
      const r = await (await import("./update")).update(port, (s) => say(s));
      if (flags.json) say(JSON.stringify({ ok: r.ok, before: r.before, after: r.after, checks: r.checks }));
      process.exitCode = r.ok ? 0 : 1;
      return;
    }
    case "up": case "down": case "status": {
      // Run the board from anywhere: chaos up [--port N] [--open] [--watch] · chaos down · chaos status
      const u = await import("./up");
      const db = open(); // settings (server.port, server.bind) live in the database: read them, not the schema defaults
      const port = Number(flags.port ?? CONFIG.port);
      try {
        if (words[0] === "down") {
          const p = await u.down(port);
          const kept = (await import("./service")).installedPort() === port ? `; the board's service starts it again (${B} service uninstall stops it for good)` : "";
          return say(`${p.length ? `stopped ${p.join(", ")} on port ${port}` : `no board server on port ${port}`}${kept}`);
        }
        if (words[0] === "status") { const s = await u.status(port); if (flags.json) return say(JSON.stringify({ ok: true, ...s })); say((await import("./game")).statusRow(db)); const rel = (await import("./release-plan")).statusLine((await import("./release-plan")).here()); return say(s.up ? `up · v${rel.replace(/^[^ ]+/, s.running_label ?? s.running_release ?? s.release)}${s.running_release && s.running_release !== s.release ? ` (on disk: ${s.release})` : ""} · schema ${s.schema} · ${s.url} · pid ${s.pid} · ${Math.round((s.uptime_s ?? 0) / 60)} min · ${s.current ? "current code" : `OLD code (${s.version ?? "?"} vs ${s.disk_version} on disk): run chaos up`} · db ${s.db} · log ${s.log}${s.cmux === false ? " · can't drive cmux (start it from a cmux pane)" : ""}${(await import("./service")).installedPort() === port ? ` · kept up by ${B} service` : ""}` : `down · ${s.url}${s.stale_servers.length ? ` · stale servers: ${s.stale_servers.join(", ")}` : ""} · log ${s.log}`); }
        if (flags.watch) return await u.watch(port);
        return await u.up(port, { open: !!flags.open });
      } catch (e) { console.error(`${B}: ${(e as Error).message}`); process.exitCode = 1; return; }
    }
    case "import": {
      if (words.length > 1) break; // `import json …` is a registry op
      const { runImport } = await import("./importer");
      return say(JSON.stringify(await runImport(open())));
    }
    case "secrets": {
      // set and push take a value (set) or move one (push): the owner's, in a real terminal, never an op
      // (no MCP, HTTP or page path). Everything else under `secrets` is a registry op.
      if (words[1] !== "set" && words[1] !== "push") break;
      const central = await import("./central");
      const db = open();
      const who = await actorFor(db, "cli", { tty: TTY });
      const { ctx, done } = admit(db, who, `secrets ${words.slice(1).join(" ")}${flags.host !== undefined ? ` --host ${flags.host}` : ""}`, words[2] ? [words[2]] : []);
      const tty = !!process.stdin.isTTY && !!process.stdout.isTTY;
      try {
        if (words[1] === "set") {
          if (!words[2]) throw new BoardError("which secret?", "invalid", `${B} secrets set <NAME>`);
          if (tty && ctx.role === "owner") say(`${B}: the Keychain asks for ${words[2]} (twice); paste it there, it doesn't echo.`);
          const r = await central.setSecret(db, ctx, words[2], { tty });
          done(0);
          return say(`${B}: ${words[2]} is set (${r.length} characters; check that's the key's length). Next: ${B} secrets push ${words[2]}`);
        }
        const r = await central.pushSecrets(db, ctx, { tty, name: words[2], host: flags.host === undefined ? undefined : String(flags.host) });
        for (const x of r) say(`${x.name} → ${x.host}: ${x.state}${x.length ? `, ${x.length} characters` : ""}${x.detail ? ` (${x.detail})` : ""}`);
        if (r.some((x) => x.state === "pushed")) say(`A matching fingerprint (${B} secrets verify) proves the push, not that the key works. Test it live with a cheap call: ${B} secrets run <NAME> -- <command>.`);
        if (r.some((x) => x.state !== "pushed")) process.exitCode = 1;
        done(Number(process.exitCode ?? 0));
        return;
      } catch (e) { done(exitOf(e)); return e instanceof BoardError ? fail(e) : fail(new BoardError(String((e as Error).message), "conflict", "")); }
    }
    case "seed": {
      const { seedIfEmpty } = await import("./seed");
      return say(seedIfEmpty(open()) ? "created the first table" : "board not empty; nothing to do");
    }
    case "docs": {
      // Rewrite the generated ops list in AGENTS.md.
      const { opsMarkdown } = await import("./api");
      const f = `${import.meta.dir}/AGENTS.md`;
      const md = await Bun.file(f).text();
      const out = md.replace(/(<!-- ops:begin[^>]*-->)[\s\S]*?(<!-- ops:end -->)/, `$1\n${opsMarkdown()}\n$2`);
      await Bun.write(f, out);
      return say(`AGENTS.md: ops list ${out === md ? "already current" : "updated"}`);
    }
    case "mcp": {
      if (flags.print || flags.help || words[1] === "print") return say(await registerLine());
      const { serveStdio } = await import("./mcp");
      return serveStdio(open());
    }
    case "help":
    case undefined: {
      if (words[1] === "agents") return say(flags.all ? `${AGENTS_BRIEF}\n${COMMANDS.map((c) => `  ${usage(c)}`).join("\n")}` : AGENTS_SHORT);
      if (words[1] === "mcp") return say(`${B} mcp: MCP server on stdio. Register it (user scope) with:\n  ${await registerLine()}`);
      const t = words.length > 1 ? findCommand(words.slice(1)) : null;
      if (words.length > 1 && !t) { const g = groupHelp(words.slice(1)); return g ? say(g) : fail(new BoardError(`no command "${words.slice(1).join(" ")}"`, "invalid", `${B} help`)); }
      return say(t ? commandHelp(t) : overview());
    }
  }

  const t = findCommand(words);
  if (!t) { const g = groupHelp(words); return g ? say(g) : fail(new BoardError(`no command "${words.join(" ")}"`, "invalid", `${B} help (all commands), ${B} help agents (the short guide)`)); }
  if (flags.help) return say(commandHelp(t));
  const c = t.command;
  try { await idFlags(t, flags, open); } catch (e) { return fail(e instanceof BoardError ? e : new BoardError(String((e as Error).message), "invalid", usage(c))); }

  // Input: --json '<object|array>' or --json - (stdin: JSON, or one object per line); else positional words plus flags.
  let inputs: Record<string, unknown>[];
  let batch = false;
  const { json: _json, ...rest } = flags;
  if (payload !== null) {
    const text = payload === "-" ? await new Response(Bun.stdin.stream()).text() : payload;
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch {
      try {
        v = text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
      } catch {
        return fail(new BoardError("--json input is not valid JSON", "invalid", `pass an object or an array, e.g. --json '${example(c)}'`));
      }
    }
    batch = Array.isArray(v);
    inputs = (batch ? (v as unknown[]) : [v]).map((x) => (typeof x === "object" && x && !Array.isArray(x) ? { ...t.set, ...rest, ...x } : (x as any)));
  } else {
    const pos = t.positional.filter((k) => rest[k] === undefined || k in t.set); // a positional given as a flag (--id 12) leaves the words to the next ones
    if (t.rest.length && !pos.length) return fail(new BoardError(`${t.words} takes no positional words, got "${t.rest.join(" ")}"`, "invalid", usage(c)));
    const a: Record<string, unknown> = { ...t.set, ...rest };
    t.rest.forEach((w, i) => {
      const k = pos[Math.min(i, pos.length - 1)];
      a[k] = i >= pos.length ? `${a[k]} ${w}` : w; // the last positional takes the rest of the words
    });
    inputs = [a];
  }

  const db = open();
  const ctx = await actorFor(db, "cli", { tty: TTY });
  const results: object[] = [];
  let code = 0;
  for (const input of inputs) {
    try {
      results.push({ ok: true, ...((await call(db, c.name, input, ctx)) as object) });
    } catch (e) {
      const out = errorOut(e);
      results.push(out);
      code = Math.max(code, out.error.code === "invalid" ? 2 : 1);
    }
  }
  const out: any = batch ? { ok: code === 0, results } : results[0];
  const game = await import("./game");
  if (!json && c.name === "game.status") say([...game.digestLines(db, ctx.role === "owner"), ...game.statusLines(db)].join("\n"));
  else if (!json && c.name === "game.map") say(game.mapLines(db).join("\n"));
  else if (!json && c.name === "game.sounds" && out.ok) {
    say(`Sounds (theme ${out.theme}; on the page: the map's Audition panel${out.sound ? "" : "; sound is off: chaos game sound on"}):`);
    for (const x of out.sounds) { process.stdout.write(`  ${x.name.padEnd(6)} ${x.events.join(", ").padEnd(18)} `); for (const ms of x.bells) { if (ms) await Bun.sleep(ms); process.stdout.write("\x07•"); } process.stdout.write("\n"); await Bun.sleep(600); }
  }
  else if (!json && c.name === "game.theme" && out.ok) say(out.themes.map((x: any) => `${x.current ? "▸" : " "} ${x.id.padEnd(10)} ${x.label}`).join("\n"));
  else if (!json && c.name === "game.set" && out.ok) say(`Game mode ${out.on ? "on" : "off"}, sound ${out.sound ? "on" : "off"}, volume ${Math.round(out.volume * 100)}%, theme ${out.theme}, notifications ${out.notify ? "on" : "off"}.`);
  else if (!json && c.name === "procs" && out.ok && out.markdown) process.stdout.write(out.markdown);
  else if (!json && c.name === "next" && out.ok) say((await import("./next")).nextText(out.focuses));
  else if (!json && c.name === "projects" && out.ok) say((await import("./projects")).projectsText(out.projects));
  else if (!json && out.ok && typeof out.compact === "string") { if (out.compact) say(out.compact); } // --short, --ids, brief (brief.ts)
  else if (json) say(JSON.stringify(out));
  else if (out.ok === false && out.error) console.error(`${B}: ${out.error.message}\n  fix: ${out.error.fix}${typeof out.error.data?.compact === "string" ? `\n\n${out.error.data.compact}` : ""}`);
  else say(JSON.stringify(out, null, 2));
  // Game mode on: the score lines for the person at the terminal, on stderr (stdout stays the result).
  const g = game.drain();
  // A compact read (--short, --ids, brief) stays compact: no score lines, and the digest stays unread.
  const extra = typeof out.compact === "string" ? [] : [...g.lines, ...(c.name === "mine" ? [...game.digestLines(db, ctx.role === "owner"), ...game.mineLines(db)] : [])];
  if (extra.length) process.stderr.write(`${extra.join("\n")}\n`);
  // The loudest sound this command earned, as its bell pattern (spaced so a terminal rings each bell).
  for (const ms of g.bell ?? []) { if (ms) await Bun.sleep(ms); process.stderr.write("\x07"); }
  process.exitCode = code;
}

try {
  await main(process.argv.slice(2));
  for (const n of (await import("./grant-duration")).drainNotes()) process.stderr.write(`${B}: ${n}\n`);
} catch (e) {
  const out = errorOut(e);
  console.error(`${B}: ${out.error.message}${out.error.fix ? `\n  fix: ${out.error.fix}` : ""}`);
  process.exitCode = out.error.code === "invalid" ? 2 : 1;
}
