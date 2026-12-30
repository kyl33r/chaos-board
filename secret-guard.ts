// Secret guardrails (docs/secret-guardrails.md): agents never read a central secret; they run an allowed
// command with it (`chaos secrets run NAME… -- cmd`).
//   allowlist  per secret, owner-only: the resolved executable and an argument prefix. Shells, env,
//              printenv, cat and friends, and interpreters given -e/-c, are never allowed.
//   run        the value goes into that child's environment only (never argv, a file, the caller's env or a
//              log); the child's stdout and stderr are redacted for it (raw, split across chunks, base64,
//              base64url, url-encoded, JSON-escaped).
//   on a host  --host H: the value from the primary's Keychain over ssh on stdin, exported for that command
//              only; the owner, or an agent through an exact perms allow rule.
//   log        every attempt, append-only (secret_uses): who, session, pane, host, names, the command
//              (redacted), allowed / refused / blocked, why. A refusal raises a notification.
// Same OS user: this deters and audits; it is not a boundary (a separate user for agents would be).
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import type { Command } from "./api";
import { deps, dirt, ensure, fileOf, NAME_RE, onPrimary, PATH_RE, shq } from "./central";
import { CONFIG } from "./config";
import { getSetting } from "./settings";
import { BoardError, logEvent, type Ctx } from "./store";
import { can } from "./rules";
import { redact } from "./prompt";
import * as gl from "./grant-ledger";

/** Seams for tests: the notification and the home directory env files are found under. */
export const gdeps = {
  notify: (msg: string) => { if (process.env.CHAOS_NO_NOTIFY) return; Bun.spawn(["osascript", "-e", `display notification ${JSON.stringify(msg)} with title "Chaos Board: secret refused"`], { stdout: "ignore", stderr: "ignore" }); },
  home: () => homedir(),
};

const NEVER = /^(sh|bash|zsh|dash|ksh|fish|csh|tcsh|env|printenv|cat|less|more|head|tail|tee|echo|printf|xargs|security|strings|od|xxd|hexdump|base64|awk|gawk|sed|sudo|nohup|timeout|nice|time|script|watch|eval|exec)$/;
const INTERPRETER = /^(python[0-9.]*|node|bun|deno|ruby|perl|php|osascript|lua|Rscript|tclsh)$/;
const INLINE = new Set(["-e", "-c", "--eval", "-p", "--print", "-E", "-r", "--command", "-x"]);

/** Why this command may never get a secret, or null. */
export function neverAllowed(argv: string[]): string | null {
  const b = basename(argv[0] ?? "");
  if (!b) return "no command";
  if (NEVER.test(b)) return `${b} is never allowed (it can print or pass on the environment)`;
  if (INTERPRETER.test(b) && argv.slice(1).some((a) => INLINE.has(a) || /^-[a-zA-Z]*[ec]$/.test(a))) return `${b} with inline code is never allowed (run a script file instead)`;
  return null;
}

/** The executable a command runs, resolved (PATH, symlinks), so an allow entry can't be dodged by a name. */
function resolveExe(cmd: string): string | null {
  const p = cmd.includes("/") ? cmd : Bun.which(cmd);
  if (!p || !existsSync(p)) return null;
  try { return realpathSync(p); } catch { return null; }
}

export function allowedFor(db: Database, name: string, argv: string[]): boolean {
  const exe = resolveExe(argv[0]);
  if (!exe) return false;
  return db.query<{ argv: string }, [string]>("SELECT argv FROM secret_allow WHERE name = ?").all(name).some((r) => {
    const e = JSON.parse(r.argv) as string[];
    return resolveExe(e[0]) === exe && e.slice(1).every((x, i) => argv[i + 1] === x);
  });
}

/**
 * Stream redaction: replaces every form of each value, even split across chunks. It holds back only a
 * tail that could still grow into a form (a prefix of one), so other text passes at once and in order.
 * `flush()` lets a short held tail (under FLUSH_MAX characters) go when the stream is quiet; it is then
 * remembered, so a value that completes later is still replaced (at most that tail of it was shown).
 */
export class Redactor {
  static readonly FLUSH_MAX = 4;
  private forms: [string, string][] = [];
  private buf = "";
  private shown = "";
  constructor(values: [string, string][]) {
    for (const [name, v] of values) {
      if (!v) continue;
      const b64 = Buffer.from(v).toString("base64");
      for (const f of new Set([v, b64, b64.replace(/=+$/, ""), b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""), encodeURIComponent(v), JSON.stringify(v).slice(1, -1)]))
        if (f.length >= 4) this.forms.push([f, `[redacted ${name}]`]);
    }
    this.forms.sort((a, b) => b[0].length - a[0].length); // the longest form first: base64 contains no raw value, but be safe
  }
  private scrub(s: string) { for (const [f, r] of this.forms) s = s.split(f).join(r); return s; }
  /** The longest tail of s that is a proper prefix of some form: the part that must wait. */
  private pending(s: string) {
    let n = 0;
    for (const [f] of this.forms) for (let k = Math.min(f.length - 1, s.length); k > n; k--) if (s.endsWith(f.slice(0, k))) { n = k; break; }
    return n;
  }
  /** Scrub the shown tail with what follows it; return only the text after what is already on screen. */
  private after(rest: string) {
    const all = this.scrub(this.shown + rest);
    let c = 0;
    while (c < this.shown.length && all[c] === this.shown[c]) c++; // a form that began in the shown tail: its marker follows the shown part
    return { all, c, body: all.slice(c) };
  }
  push(chunk: string): string {
    const { all, c, body } = this.after(this.buf + chunk);
    const keep = this.pending(all);
    if (keep > body.length && c === this.shown.length) { this.buf = body; return ""; } // still a prefix that began in the shown tail
    this.shown = "";
    const k = Math.min(keep, body.length);
    this.buf = body.slice(body.length - k);
    return body.slice(0, body.length - k);
  }
  /** The held tail, when it is short enough to show while the stream is quiet ("" otherwise). */
  flush(): string {
    if (!this.buf || this.shown.length + this.buf.length >= Redactor.FLUSH_MAX) return "";
    const out = this.buf;
    this.shown += out; this.buf = "";
    return out;
  }
  get held() { return this.buf.length; }
  end(): string { const out = this.after(this.buf).body; this.buf = ""; this.shown = ""; return out; }
}

const paneOf = (ctx: Ctx) => ctx.actor.replace(/^[a-z]+:/, "");
const here = () => deps.here()[0] ?? "";

/** Append one attempt to the log (and the board's history, without the command). */
export function logUse(db: Database, u: { actor: string; session?: string | null; pane: string; host: string; names: string[]; command: string; decision: "allowed" | "refused" | "blocked"; why: string }) {
  ensure(db);
  db.run("INSERT INTO secret_uses (actor, session, pane, host, names, command, decision, why) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [u.actor, u.session ?? null, u.pane, u.host, JSON.stringify(u.names), u.command.slice(0, 2000), u.decision, u.why]);
  logEvent(db, { actor: u.actor, role: "agent" }, {}, `${u.names.length ? `secret ${u.names.join(", ")}` : u.command.slice(0, 60)} ${u.decision} for ${u.pane || u.actor} on ${u.host}${u.why ? `: ${u.why}` : ""}`);
  if (u.decision !== "allowed") gdeps.notify(`${u.pane || u.actor}: ${u.names.length ? u.names.join(", ") : u.command.slice(0, 60)} ${u.decision} (${u.why})`);
}

/** The value of `name` here: the primary's Keychain, or on a host the env file the primary pushed. */
async function valueHere(db: Database, name: string): Promise<string | null> {
  const p = String(getSetting(db, "secrets.primary") ?? "").trim();
  if (!p || deps.here().includes(p.toLowerCase())) return deps.keychainGet(name);
  const t = db.query<{ path: string }, [string]>(`SELECT path FROM secret_targets WHERE name = ? AND host IN (${deps.here().map(() => "?").join(", ")})`).get(name, ...deps.here());
  if (!t) return null;
  const f = t.path.startsWith("~/") ? `${gdeps.home()}/${t.path.slice(2)}` : t.path;
  if (!existsSync(f)) return null;
  // Parse the line push wrote (export NAME='…', with '\'' for a quote); the file is never run.
  const m = new RegExp(`^export ${name}='((?:[^']|'\\\\'')*)'$`, "m").exec(readFileSync(f, "utf8"));
  return m ? m[1].replace(/'\\''/g, "'") : null;
}

/**
 * Run `argv` with the named secrets in its environment, if every one allows it. Output goes through `o`,
 * redacted. Returns the child's exit code (126 when refused).
 */
export async function runWithSecrets(db: Database, ctx: Ctx, names: string[], argv: string[], o: { out: (s: string) => void; err: (s: string) => void }) {
  ensure(db);
  const who = { actor: ctx.actor, session: ctx.session ?? null, pane: paneOf(ctx), host: here(), names };
  const refuse = (why: string, command = redact(argv.join(" "))) => { logUse(db, { ...who, command, decision: "refused", why }); o.err(`chaos secrets: refused: ${why}\n`); return 126; };
  if (!names.length || !argv.length) return refuse("give secret names and a command: chaos secrets run NAME -- <command>");
  const never = neverAllowed(argv);
  if (never) return refuse(never);
  const not = names.find((n) => can(db, { pane: paneOf(ctx), agent_token: "" }, { action: "run", resource: `secrets/${n}`, detail: { argv } }).outcome !== "allow");
  if (not) return refuse(`${basename(argv[0])} is not allowed to use ${not} (the owner adds it: chaos secrets allow ${not} -- <command>)`);
  const values: [string, string][] = [];
  for (const n of names) {
    const v = await valueHere(db, n);
    if (!v) return refuse(`${n} isn't available on ${who.host}`);
    values.push([n, v]);
  }
  logUse(db, { ...who, command: loggedLine(values, argv.join(" ")), decision: "allowed", why: "" });
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  for (const [n, v] of values) env[n] = v;
  const p = Bun.spawn(argv, { env, stdin: "inherit", stdout: "pipe", stderr: "pipe" });
  const so = scrubbed(values, o.out), se = scrubbed(values, o.err);
  const pump = async (s: ReadableStream<Uint8Array>, w: ReturnType<typeof scrubbed>) => { for await (const c of s) await w.write(c); w.end(); };
  await Promise.all([pump(p.stdout, so), pump(p.stderr, se)]);
  return await p.exited;
}

/** A byte sink that redacts every form of the values before passing text on; a quiet stream's short held tail shows after QUIET_MS. */
export const QUIET_MS = 150;
export function scrubbed(values: [string, string][], w: (s: string) => void) {
  const r = new Redactor(values), dec = new TextDecoder();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const stop = () => { if (timer) clearTimeout(timer); timer = null; };
  return {
    write: async (c: Uint8Array) => {
      stop();
      const x = r.push(dec.decode(c, { stream: true }));
      if (x) w(x);
      if (r.held) { timer = setTimeout(() => { timer = null; const t = r.flush(); if (t) w(t); }, QUIET_MS); (timer as any).unref?.(); }
    },
    end: () => { stop(); const t = r.push(dec.decode()) + r.end(); if (t) w(t); },
  };
}

/** The command line as it is logged: the values as named markers, then any other token-shaped text redacted. */
function loggedLine(values: [string, string][], line: string) {
  const red = new Redactor(values);
  const marks: string[] = [];
  const masked = (red.push(line) + red.end()).replace(/\[redacted [A-Z0-9_]+\]/g, (m) => `\u0000${marks.push(m) - 1}\u0000`);
  return redact(masked).replace(/\u0000(\d+)\u0000/g, (_, i) => marks[Number(i)]);
}

// ---- on a host: chaos secrets run NAME --host H [--cwd DIR] -- <command> ----

export interface RunArgs { names: string[]; host: string | null; cwd: string | null; cmd: string[]; line: string }

/** The words after `secrets run`: names, --host, --cwd, then `--` and the command. `line` is what the rules match. */
export function parseRun(words: string[]): RunArgs {
  const dash = words.indexOf("--");
  const head = dash < 0 ? words : words.slice(0, dash);
  const cmd = dash < 0 ? [] : words.slice(dash + 1);
  const names: string[] = [];
  let host: string | null = null, cwd: string | null = null;
  for (let i = 0; i < head.length; i++) {
    const w = head[i];
    const m = /^--(host|cwd)(?:=(.*))?$/.exec(w);
    if (!m) { if (w.startsWith("--")) throw new BoardError(`secrets run takes --host and --cwd, not ${w}`, "invalid", "chaos secrets run NAME [--host H] [--cwd DIR] -- <command>"); names.push(w); continue; }
    const v = m[2] ?? head[++i];
    if (!v) throw new BoardError(`--${m[1]} needs a value`, "invalid", "chaos secrets run NAME --host mini --cwd ~/app -- bun install");
    if (m[1] === "host") host = v; else cwd = v.startsWith(`${gdeps.home()}/`) ? `~/${v.slice(gdeps.home().length + 1)}` : v;
  }
  if (cwd && !host) throw new BoardError("--cwd goes with --host", "invalid", "chaos secrets run NAME --host mini --cwd ~/app -- <command>");
  const line = `secrets run ${names.join(" ")}${host ? ` --host ${host}` : ""}${cwd ? ` --cwd ${cwd}` : ""}${cmd.length ? ` -- ${cmd.join(" ")}` : ""}`.replace(/\s+/g, " ").trim();
  return { names, host, cwd, cmd, line };
}

/** The script the host runs: one value per line on stdin, exported for the command only. It carries no value. */
export function hostRunScript(names: string[], cwd: string | null, argv: string[]) {
  return `set -u
${names.map((n) => `IFS= read -r v || [ -n "\${v-}" ] || { echo "no value for ${n}" >&2; exit 3; }
${n}=$v; export ${n}; unset v`).join("\n")}
${cwd ? `cd ${fileOf(cwd)} || { echo "no directory ${cwd.replace(/[^A-Za-z0-9._/~-]/g, "")}" >&2; exit 4; }\n` : ""}exec ${argv.map(shq).join(" ")} </dev/null`;
}

/**
 * Run `argv` on `host` with the named secrets from this machine's Keychain (the primary), sent over ssh on
 * stdin and exported for that one command. Nothing is written on either machine. The owner only: an agent
 * gets the owner's role for it through an exact `chaos perms allow` rule (perms.gate), nothing else.
 */
export async function runOnHost(db: Database, ctx: Ctx, a: RunArgs, o: { out: (s: string) => void; err: (s: string) => void }) {
  ensure(db);
  const host = a.host!;
  const who = { actor: ctx.actor, session: ctx.session ?? null, pane: paneOf(ctx), host, names: a.names };
  const refuse = (why: string) => { logUse(db, { ...who, command: redact(a.line), decision: "refused", why }); o.err(`chaos secrets: refused: ${why}\n`); return 126; };
  if (!a.names.length || !a.cmd.length) return refuse("give secret names and a command: chaos secrets run NAME --host H -- <command>");
  const badName = a.names.find((n) => !NAME_RE.test(n));
  if (badName) return refuse(`"${badName}" is not a secret NAME`);
  if (!(host in CONFIG.hostSsh)) return refuse(`unknown host "${host}" (compute.host_ssh)`);
  if (a.cwd && !PATH_RE.test(a.cwd)) return refuse("--cwd is a plain path (~/… or /…; letters, digits, . _ - /)");
  if (a.cmd.some((w) => !w || /[\s\x00-\x1f\x7f]/.test(w))) return refuse("command words can't be empty or hold spaces or control characters (the rules match them as written)");
  const never = neverAllowed(a.cmd);
  if (never) return refuse(never);
  if (ctx.role !== "owner") return refuse(`an agent runs a secret on a host only by the owner's exact rule: chaos perms allow "${a.line}"`);
  try { onPrimary(db); } catch (e) { return refuse((e as Error).message); }
  const values: [string, string][] = [];
  for (const n of a.names) {
    const v = await deps.keychainGet(n);
    if (!v) return refuse(`${n} isn't set on this machine (the owner runs chaos secrets set ${n})`);
    const bad = dirt(v);
    if (bad) return refuse(`the stored ${n} has ${bad}: the owner runs chaos secrets set ${n} again`);
    values.push([n, v]);
  }
  logUse(db, { ...who, command: loggedLine(values, a.line), decision: "allowed", why: ctx.granted ?? "the owner" });
  const so = scrubbed(values, o.out), se = scrubbed(values, o.err);
  const code = await deps.stream(host, hostRunScript(a.names, a.cwd, a.cmd), values.map(([, v]) => `${v}\n`).join(""), so.write, se.write);
  so.end(); se.end();
  if (code === 255) o.err(`chaos secrets: ssh to ${host} failed (exit 255)\n`);
  return code;
}

const ownerOnly = (ctx: Ctx) => { if (ctx.role !== "owner") throw new BoardError("only the owner edits who may use a secret", "forbidden", "ask the owner"); };
const parseArgv = (s: unknown): string[] => {
  try { const a = JSON.parse(String(s)); if (Array.isArray(a) && a.every((x) => typeof x === "string") && a.length) return a; } catch {}
  throw new BoardError("command: a JSON array of words, e.g. [\"glab\",\"api\"]", "invalid", "chaos secrets allow NAME -- <command words>");
};

export const COMMANDS: Command[] = [
  {
    name: "secrets.allow", tool: "secrets_allow", write: true,
    summary: "Let a command use a secret through chaos secrets run: its resolved executable and an argument prefix. Shells, env, printenv, cat and interpreters with inline code are never allowed. The owner only.",
    props: { name: { type: "string", description: "the secret's NAME" }, command: { type: "string", description: "JSON array: the executable and the argument prefix it must start with" }, reason: { type: "string", description: "why" } },
    required: ["name", "command"], positional: ["name"],
    run: (db, a, ctx) => {
      ownerOnly(ctx); ensure(db);
      const argv = parseArgv(a.command);
      const never = neverAllowed(argv);
      if (never) throw new BoardError(never, "forbidden", "allow the program itself, e.g. chaos secrets allow NAME -- glab api");
      const exe = resolveExe(argv[0]);
      if (!exe) throw new BoardError(`no executable "${argv[0]}" here`, "invalid", "give a path, or a command on PATH");
      const added = db.run("INSERT OR IGNORE INTO secret_allow (name, argv) VALUES (?, ?)", [a.name, JSON.stringify(argv)]).changes;
      logEvent(db, ctx, {}, `secret ${a.name}: allowed for ${argv.join(" ")}`);
      if (added) gl.record(db, ctx, { event: "grant", source: "secrets", ref: `${a.name}:${argv.join(" ")}`, command: `secrets allow ${a.name} -- ${argv.join(" ")}`, scope: `${argv.join(" ")} may use ${a.name} through secrets run` });
      return { name: a.name, allowed: db.query<{ argv: string }, [string]>("SELECT argv FROM secret_allow WHERE name = ?").all(a.name).map((r) => JSON.parse(r.argv)) };
    },
  },
  {
    name: "secrets.disallow", tool: "secrets_disallow", write: true, summary: "Remove a command from a secret's allowlist. The owner only.",
    props: { name: { type: "string", description: "the secret's NAME" }, command: { type: "string", description: "JSON array, as allowed" }, reason: { type: "string", description: "why" } },
    required: ["name", "command"], positional: ["name"],
    run: (db, a, ctx) => { ownerOnly(ctx); ensure(db); const argv = parseArgv(a.command); const r = db.run("DELETE FROM secret_allow WHERE name = ? AND argv = ?", [a.name, JSON.stringify(argv)]); logEvent(db, ctx, {}, `secret ${a.name}: allow entry removed`);
      if (r.changes) gl.record(db, ctx, { event: "revoke", source: "secrets", ref: `${a.name}:${argv.join(" ")}`, command: `secrets disallow ${a.name} -- ${argv.join(" ")}` }); return { removed: r.changes }; },
  },
  {
    name: "secrets.uses", tool: "secrets_uses", summary: "Every attempt to use a central secret, newest first: who, session, pane, host, names, the command (redacted), allowed / refused / blocked, why.",
    props: { limit: { type: "integer", description: "how many (default 100)" } },
    run: (db, a) => {
      ensure(db);
      return { uses: db.query<any, [number]>("SELECT id, at, actor, session, pane, host, names, command, decision, why FROM secret_uses ORDER BY id DESC LIMIT ?").all(Math.min(1000, Number(a.limit) || 100)).map((u) => ({ ...u, names: JSON.parse(u.names) })) };
    },
  },
];

export async function handle(): Promise<Response | null> { return null; }
