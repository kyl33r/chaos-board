// Secret guardrails (docs/secret-guardrails.md): agents never read a central secret; they run an allowed
// command with it (`board secrets run NAME… -- cmd`).
//   allowlist  per secret, owner-only: the resolved executable and an argument prefix. Shells, env,
//              printenv, cat and friends, and interpreters given -e/-c, are never allowed.
//   run        the value goes into that child's environment only (never argv, a file, the caller's env or a
//              log); the child's stdout and stderr are redacted for it (raw, split across chunks, base64,
//              base64url, url-encoded, JSON-escaped).
//   log        every attempt, append-only (secret_uses): who, session, pane, host, names, the command
//              (redacted), allowed / refused / blocked, why. A refusal raises a notification.
// Same OS user: this deters and audits; it is not a boundary (a separate user for agents would be).
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import type { Command } from "./api";
import { deps, ensure } from "./central";
import { getSetting } from "./settings";
import { BoardError, logEvent, type Ctx } from "./store";
import { redact } from "./prompt";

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

function allowedFor(db: Database, name: string, argv: string[]): boolean {
  const exe = resolveExe(argv[0]);
  if (!exe) return false;
  return db.query<{ argv: string }, [string]>("SELECT argv FROM secret_allow WHERE name = ?").all(name).some((r) => {
    const e = JSON.parse(r.argv) as string[];
    return resolveExe(e[0]) === exe && e.slice(1).every((x, i) => argv[i + 1] === x);
  });
}

/** Stream redaction: replaces every form of each value, even split across chunks. */
export class Redactor {
  private forms: [string, string][] = [];
  private max = 1;
  private buf = "";
  constructor(values: [string, string][]) {
    for (const [name, v] of values) {
      if (!v) continue;
      const b64 = Buffer.from(v).toString("base64");
      for (const f of new Set([v, b64, b64.replace(/=+$/, ""), b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""), encodeURIComponent(v), JSON.stringify(v).slice(1, -1)]))
        if (f.length >= 4) this.forms.push([f, `[redacted ${name}]`]);
    }
    this.forms.sort((a, b) => b[0].length - a[0].length); // the longest form first: base64 contains no raw value, but be safe
    this.max = Math.max(1, ...this.forms.map(([f]) => f.length));
  }
  private scrub(s: string) { for (const [f, r] of this.forms) s = s.split(f).join(r); return s; }
  push(chunk: string): string {
    this.buf = this.scrub(this.buf + chunk);
    const keep = this.max - 1; // a form that could still complete starts in the last max-1 characters
    if (this.buf.length <= keep) return "";
    const out = this.buf.slice(0, this.buf.length - keep);
    this.buf = this.buf.slice(this.buf.length - keep);
    return out;
  }
  end(): string { const out = this.scrub(this.buf); this.buf = ""; return out; }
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
  const refuse = (why: string, command = redact(argv.join(" "))) => { logUse(db, { ...who, command, decision: "refused", why }); o.err(`board secrets: refused: ${why}\n`); return 126; };
  if (!names.length || !argv.length) return refuse("give secret names and a command: board secrets run NAME -- <command>");
  const never = neverAllowed(argv);
  if (never) return refuse(never);
  const not = names.find((n) => !allowedFor(db, n, argv));
  if (not) return refuse(`${basename(argv[0])} is not allowed to use ${not} (the owner adds it: board secrets allow ${not} -- <command>)`);
  const values: [string, string][] = [];
  for (const n of names) {
    const v = await valueHere(db, n);
    if (!v) return refuse(`${n} isn't available on ${who.host}`);
    values.push([n, v]);
  }
  const red = new Redactor(values);
  // The values first (named markers), then any other token-shaped text; the markers are kept intact.
  const line = new Redactor(values);
  const marks: string[] = [];
  const masked = (line.push(argv.join(" ")) + line.end()).replace(/\[redacted [A-Z0-9_]+\]/g, (m) => `\u0000${marks.push(m) - 1}\u0000`);
  logUse(db, { ...who, command: redact(masked).replace(/\u0000(\d+)\u0000/g, (_, i) => marks[Number(i)]), decision: "allowed", why: "" });
  const env: Record<string, string> = { ...(process.env as Record<string, string>) };
  for (const [n, v] of values) env[n] = v;
  const p = Bun.spawn(argv, { env, stdin: "inherit", stdout: "pipe", stderr: "pipe" });
  const errRed = new Redactor(values);
  const pump = async (s: ReadableStream<Uint8Array>, r: Redactor, w: (x: string) => void) => {
    const dec = new TextDecoder();
    for await (const c of s) { const x = r.push(dec.decode(c, { stream: true })); if (x) w(x); }
    const tail = r.push(dec.decode()) + r.end();
    if (tail) w(tail);
  };
  await Promise.all([pump(p.stdout, red, o.out), pump(p.stderr, errRed, o.err)]);
  return await p.exited;
}

const ownerOnly = (ctx: Ctx) => { if (ctx.role !== "owner") throw new BoardError("only the owner edits who may use a secret", "forbidden", "ask the owner"); };
const parseArgv = (s: unknown): string[] => {
  try { const a = JSON.parse(String(s)); if (Array.isArray(a) && a.every((x) => typeof x === "string") && a.length) return a; } catch {}
  throw new BoardError("command: a JSON array of words, e.g. [\"glab\",\"api\"]", "invalid", "board secrets allow NAME -- <command words>");
};

export const COMMANDS: Command[] = [
  {
    name: "secrets.allow", tool: "secrets_allow", write: true,
    summary: "Let a command use a secret through board secrets run: its resolved executable and an argument prefix. Shells, env, printenv, cat and interpreters with inline code are never allowed. The owner only.",
    props: { name: { type: "string", description: "the secret's NAME" }, command: { type: "string", description: "JSON array: the executable and the argument prefix it must start with" }, reason: { type: "string", description: "why" } },
    required: ["name", "command"], positional: ["name"],
    run: (db, a, ctx) => {
      ownerOnly(ctx); ensure(db);
      const argv = parseArgv(a.command);
      const never = neverAllowed(argv);
      if (never) throw new BoardError(never, "forbidden", "allow the program itself, e.g. board secrets allow NAME -- glab api");
      const exe = resolveExe(argv[0]);
      if (!exe) throw new BoardError(`no executable "${argv[0]}" here`, "invalid", "give a path, or a command on PATH");
      db.run("INSERT OR IGNORE INTO secret_allow (name, argv) VALUES (?, ?)", [a.name, JSON.stringify(argv)]);
      logEvent(db, ctx, {}, `secret ${a.name}: allowed for ${argv.join(" ")}`);
      return { name: a.name, allowed: db.query<{ argv: string }, [string]>("SELECT argv FROM secret_allow WHERE name = ?").all(a.name).map((r) => JSON.parse(r.argv)) };
    },
  },
  {
    name: "secrets.disallow", tool: "secrets_disallow", write: true, summary: "Remove a command from a secret's allowlist. The owner only.",
    props: { name: { type: "string", description: "the secret's NAME" }, command: { type: "string", description: "JSON array, as allowed" }, reason: { type: "string", description: "why" } },
    required: ["name", "command"], positional: ["name"],
    run: (db, a, ctx) => { ownerOnly(ctx); ensure(db); const r = db.run("DELETE FROM secret_allow WHERE name = ? AND argv = ?", [a.name, JSON.stringify(parseArgv(a.command))]); logEvent(db, ctx, {}, `secret ${a.name}: allow entry removed`); return { removed: r.changes }; },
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
