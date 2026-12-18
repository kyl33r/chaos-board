// Central secrets (docs/central-secrets.md): one primary machine holds each API key or token in its
// Keychain and pushes it to the hosts that need it. Never pulled; never shown, accepted or stored by the
// board's server or page.
//   set     the owner, in a terminal on the primary: the Keychain's own hidden prompt takes the value; the
//           board keeps only a salted, truncated fingerprint (empty is refused and removed again).
//   push    the owner, in a terminal on the primary: the value goes over ssh on stdin into a 0600 env file
//           that the host sources (other lines kept). Never in argv, another command's env, logs or output.
//   verify  anyone (agents too): each host's file fingerprinted there, compared with the stored one:
//           present · stale · missing · unreachable · never pushed. It never reads the Keychain.
// OAuth and subscription logins stay per machine (a shared refresh token logs the other machine out).
import type { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import type { Command } from "./api";
import { CONFIG } from "./config";
import { getSetting } from "./settings";
import { BoardError, logEvent, type Ctx } from "./store";
import { localNames } from "./secrets-probe";

const SERVICE = "chaos-secrets"; // the Keychain service every value lives under (account = the name)
export const NAME_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
export const PATH_RE = /^(~\/|\/)[A-Za-z0-9._/-]{1,200}$/;

/** Seams for tests: the Keychain, this machine's names, and running a script on a host (stdin = the value). */
export const deps = {
  /** Store a value under `name` through `security`'s own hidden prompt (it reads the terminal itself). */
  keychainSet: async (name: string, _typed?: string): Promise<void> => {
    // Bracketed-paste mode off first: with it on, the terminal wraps a paste in ESC[200~ … ESC[201~ and
    // the Keychain's hidden prompt stores those 12 bytes as part of the value.
    if (process.stdout.isTTY) process.stdout.write("\x1b[?2004l");
    const p = Bun.spawn(["security", "add-generic-password", "-U", "-s", SERVICE, "-a", name, "-w"], { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    if ((await p.exited) !== 0) throw new BoardError(`the Keychain didn't store ${name}`, "conflict", "unlock the login keychain and try again");
  },
  keychainGet: async (name: string): Promise<string | null> => {
    const p = Bun.spawn(["security", "find-generic-password", "-s", SERVICE, "-a", name, "-w"], { stdout: "pipe", stderr: "ignore" });
    const v = (await new Response(p.stdout).text()).replace(/\n$/, "");
    return (await p.exited) === 0 ? v : null;
  },
  keychainDelete: async (name: string): Promise<void> => {
    await Bun.spawn(["security", "delete-generic-password", "-s", SERVICE, "-a", name], { stdout: "ignore", stderr: "ignore" }).exited;
  },
  here: (): string[] => localNames(),
  /** Run a script on a host (null: this machine) with `stdin`; the script carries no value. */
  run: async (host: string | null, script: string, stdin: string): Promise<{ code: number; out: string }> => {
    const argv = host ? ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", CONFIG.hostSsh[host] ?? host, `sh -c ${shq(script)}`] : ["sh", "-c", script];
    const p = Bun.spawn(argv, { stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
    const t = setTimeout(() => p.kill(), 20_000);
    const out = await new Response(p.stdout).text();
    clearTimeout(t);
    return { code: await p.exited, out };
  },
  /** Like run, streaming the script's stdout and stderr (no timeout: the caller's command may be long). */
  stream: async (host: string | null, script: string, stdin: string, out: (s: Uint8Array) => Promise<void>, err: (s: Uint8Array) => Promise<void>): Promise<number> => {
    const argv = host ? ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8", CONFIG.hostSsh[host] ?? host, `sh -c ${shq(script)}`] : ["sh", "-c", script];
    const p = Bun.spawn(argv, { stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
    const pump = async (s: ReadableStream<Uint8Array>, w: (c: Uint8Array) => Promise<void>) => { for await (const c of s) await w(c); };
    await Promise.all([pump(p.stdout, out), pump(p.stderr, err)]);
    return await p.exited;
  },
};

export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
export const fileOf = (path: string) => (path.startsWith("~/") ? `"$HOME"/${shq(path.slice(2))}` : shq(path));

/** Write NAME into the env file from stdin: 0600, other lines kept, the old NAME line replaced. */
export function pushScript(name: string, path: string) {
  return `set -eu
umask 077
f=${fileOf(path)}
mkdir -p "$(dirname "$f")"
v=$(cat)
[ -n "$v" ] || { echo "empty value" >&2; exit 3; }
q=$(printf '%s' "$v" | sed "s/'/'\\\\\\\\''/g")
t=$(mktemp "$f.XXXXXX")
{ if [ -f "$f" ]; then grep -v '^export ${name}=' "$f" || true; fi; printf "export ${name}='%s'\\n" "$q"; } > "$t"
chmod 600 "$t"
mv "$t" "$f"
echo pushed`;
}

/** Fingerprint NAME as that host's env file has it: "fp <16 hex> <mode>", or "missing". */
export function verifyScript(name: string, path: string, salt: string) {
  return `f=${fileOf(path)}
[ -f "$f" ] || { echo missing; exit 0; }
v=$( set +u; . "$f" >/dev/null 2>&1; printf '%s' "\${${name}-}" )
[ -n "$v" ] || { echo missing; exit 0; }
if command -v sha256sum >/dev/null 2>&1; then h=$(printf '%s%s' '${salt}' "$v" | sha256sum | cut -c1-16); else h=$(printf '%s%s' '${salt}' "$v" | shasum -a 256 | cut -c1-16); fi
m=$(stat -f %Lp "$f" 2>/dev/null || stat -c %a "$f" 2>/dev/null || echo ?)
echo "fp $h $m"`;
}

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS secret_allow (name TEXT NOT NULL, argv TEXT NOT NULL, added_at INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY (name, argv));
    CREATE TABLE IF NOT EXISTS secret_uses (id INTEGER PRIMARY KEY, at INTEGER NOT NULL DEFAULT (unixepoch()), actor TEXT NOT NULL, session TEXT, pane TEXT NOT NULL DEFAULT '',
      host TEXT NOT NULL DEFAULT '', names TEXT NOT NULL, command TEXT NOT NULL, decision TEXT NOT NULL, why TEXT NOT NULL DEFAULT '');
    CREATE TRIGGER IF NOT EXISTS secret_uses_no_update BEFORE UPDATE ON secret_uses BEGIN SELECT RAISE(ABORT, 'secret_uses is append-only'); END;
    CREATE TRIGGER IF NOT EXISTS secret_uses_no_delete BEFORE DELETE ON secret_uses BEGIN SELECT RAISE(ABORT, 'secret_uses is append-only'); END;
    CREATE TABLE IF NOT EXISTS secret_targets (name TEXT NOT NULL, host TEXT NOT NULL, path TEXT NOT NULL,
      pushed_at INTEGER, pushed_fp TEXT, checked_at INTEGER, state TEXT NOT NULL DEFAULT 'never pushed', detail TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (name, host));
    CREATE TABLE IF NOT EXISTS secret_values (name TEXT PRIMARY KEY, fp TEXT NOT NULL, set_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS secret_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);`);
}

/** The per-board salt the fingerprints use (random, made once). */
function salt(db: Database) {
  ensure(db);
  const s = db.query<{ value: string }, []>("SELECT value FROM secret_meta WHERE key = 'salt'").get()?.value;
  if (s) return s;
  const v = randomBytes(16).toString("hex");
  db.run("INSERT INTO secret_meta (key, value) VALUES ('salt', ?)", [v]);
  return v;
}
const fingerprint = (db: Database, value: string) => createHash("sha256").update(salt(db) + value).digest("hex").slice(0, 16);

const primary = (db: Database) => String(getSetting(db, "secrets.primary") ?? "").trim();
export function onPrimary(db: Database) {
  const p = primary(db);
  if (p && !deps.here().includes(p.toLowerCase())) throw new BoardError(`the primary is ${p}: set and push run there`, "conflict", `run it on ${p}, or move the primary: chaos settings set secrets.primary <this machine>`);
}
function ownerAtTerminal(ctx: Ctx, tty: boolean) {
  if (ctx.role !== "owner") throw new BoardError("only the owner sets and pushes secrets", "forbidden", "agents can run chaos secrets verify");
  if (!tty && !ctx.granted) throw new BoardError("run it in your own terminal (it needs one)", "invalid", "open a terminal and run the same command there");
}
const validName = (n: string) => { if (!NAME_RE.test(n)) throw new BoardError(`"${n}" is not an env var NAME (A-Z, 0-9, _)`, "invalid", "e.g. DEMO_API_KEY"); };
/** What's wrong with a value's bytes, as counts only (never the value): null when it's clean. */
export function dirt(v: string): string | null {
  const markers = (v.match(/\x1b\[20[01]~/g) ?? []).length;
  const bare = v.replace(/\x1b\[20[01]~/g, "");
  const control = (bare.match(/[\x00-\x1f\x7f]/g) ?? []).length;
  const edge = bare.length - bare.replace(/^[\s\x00-\x1f\x7f]+|[\s\x00-\x1f\x7f]+$/g, "").length;
  if (!markers && !control && !edge) return null;
  const parts = [markers && `${markers} bracketed-paste markers`, control && `${control} control bytes`, edge && `${edge} leading or trailing whitespace or control characters`].filter(Boolean);
  const clean = bare.replace(/[\x00-\x1f\x7f]/g, "").trim();
  return `${v.length} characters, with ${parts.join(", ")}; ${clean.length} characters without them`;
}
const hostOk = (h: string) => h in CONFIG.hostSsh || deps.here().includes(h.toLowerCase());
const hostArg = (h: string) => (deps.here().includes(h.toLowerCase()) && !(h in CONFIG.hostSsh) ? null : h);

/** The owner, in a terminal, on the primary: the Keychain prompts for the value; the board keeps a fingerprint. */
export async function setSecret(db: Database, ctx: Ctx, name: string, o: { tty: boolean; typed?: string }) {
  validName(name);
  ownerAtTerminal({ ...ctx, granted: undefined }, o.tty); // the Keychain's hidden prompt needs a person: no rule grants set
  onPrimary(db);
  await deps.keychainSet(name, o.typed);
  const v = await deps.keychainGet(name);
  if (!v) { await deps.keychainDelete(name); throw new BoardError(`${name}: empty value refused (nothing stored)`, "invalid", `chaos secrets set ${name}, and paste the value at the prompt`); }
  const bad = dirt(v);
  if (bad) { await deps.keychainDelete(name); throw new BoardError(`${name}: value refused, nothing stored. It had ${bad}`, "invalid", `chaos secrets set ${name} again; if it repeats, type it rather than paste, or paste in another terminal`); }
  ensure(db);
  db.run("INSERT INTO secret_values (name, fp, set_at) VALUES (?, ?, unixepoch()) ON CONFLICT(name) DO UPDATE SET fp = excluded.fp, set_at = excluded.set_at", [name, fingerprint(db, v)]);
  logEvent(db, ctx, {}, `secret ${name} set in the Keychain`);
  return { name, set: true, length: v.length };
}

/** The owner, in a terminal, on the primary: push each needed secret (or one, or to one host) over ssh, value on stdin. */
export async function pushSecrets(db: Database, ctx: Ctx, o: { tty: boolean; name?: string; host?: string }) {
  ownerAtTerminal(ctx, o.tty);
  onPrimary(db);
  ensure(db);
  const targets = db.query<{ name: string; host: string; path: string }, []>("SELECT name, host, path FROM secret_targets ORDER BY name, host").all()
    .filter((t) => (!o.name || t.name === o.name) && (!o.host || t.host === o.host));
  if (!targets.length) throw new BoardError("nothing to push", "invalid", "declare where it goes first: chaos secrets need <NAME> <host> <path>");
  const out: { name: string; host: string; state: string; detail: string; length?: number }[] = [];
  for (const t of targets) {
    const v = await deps.keychainGet(t.name);
    if (!v) { out.push({ name: t.name, host: t.host, state: "not set", detail: `chaos secrets set ${t.name} first` }); continue; }
    const bad = dirt(v);
    if (bad) { out.push({ name: t.name, host: t.host, state: "refused", detail: `the stored value has control bytes (${bad}): chaos secrets set ${t.name} again`, length: v.length }); continue; }
    const fp = fingerprint(db, v);
    const r = await deps.run(hostArg(t.host), pushScript(t.name, t.path), v);
    const ok = r.code === 0 && /pushed/.test(r.out);
    const state = ok ? "pushed" : r.code === 255 ? "unreachable" : "failed";
    const detail = ok ? "" : r.code === 255 ? "ssh failed" : `exit ${r.code}`;
    db.run("UPDATE secret_targets SET state = ?, detail = ?, pushed_at = CASE WHEN ? THEN unixepoch() ELSE pushed_at END, pushed_fp = CASE WHEN ? THEN ? ELSE pushed_fp END WHERE name = ? AND host = ?", [state, detail, ok ? 1 : 0, ok ? 1 : 0, fp, t.name, t.host]);
    logEvent(db, ctx, {}, `secret ${t.name} pushed to ${t.host}: ${state}`);
    out.push({ name: t.name, host: t.host, state, detail, length: v.length });
  }
  return out;
}

/** Fingerprint each host's copy and compare with the stored one. Reads no value here. */
export async function verifySecrets(db: Database, name?: string) {
  ensure(db);
  const s = salt(db);
  const fps = new Map(db.query<{ name: string; fp: string }, []>("SELECT name, fp FROM secret_values").all().map((r) => [r.name, r.fp]));
  const targets = db.query<{ name: string; host: string; path: string; pushed_at: number | null }, []>("SELECT name, host, path, pushed_at FROM secret_targets ORDER BY name, host").all().filter((t) => !name || t.name === name);
  const out = [];
  for (const t of targets) {
    const r = await deps.run(hostArg(t.host), verifyScript(t.name, t.path, s), "");
    const m = /^fp ([0-9a-f]{16}) (\S+)/m.exec(r.out);
    const state = r.code === 255 ? "unreachable" : /^missing/m.test(r.out) ? "missing" : !m ? "unknown" : m[1] === fps.get(t.name) ? "present" : "stale";
    const detail = state === "stale" ? (fps.has(t.name) ? "differs from the value set last: push again" : "never set here: chaos secrets set") : m && m[2] !== "600" ? `file mode ${m[2]} (want 600)` : r.code === 255 ? "ssh failed" : "";
    db.run("UPDATE secret_targets SET state = ?, detail = ?, checked_at = unixepoch() WHERE name = ? AND host = ?", [state, detail, t.name, t.host]);
    out.push({ name: t.name, host: t.host, path: t.path, state, detail });
  }
  return out;
}

export function statusSecrets(db: Database) {
  ensure(db);
  const vals = new Map(db.query<{ name: string; fp: string; set_at: number }, []>("SELECT * FROM secret_values").all().map((r) => [r.name, r]));
  const targets = db.query<{ name: string; host: string; path: string; pushed_at: number | null; checked_at: number | null; state: string; detail: string }, []>(
    "SELECT name, host, path, pushed_at, checked_at, state, detail FROM secret_targets ORDER BY name, host").all();
  const allow = db.query<{ name: string; argv: string }, []>("SELECT name, argv FROM secret_allow ORDER BY added_at, argv").all();
  const names = [...new Set([...targets.map((t) => t.name), ...vals.keys(), ...allow.map((a) => a.name)])].sort();
  return {
    primary: primary(db) || deps.here()[0],
    secrets: names.map((n) => ({
      name: n, set: vals.has(n), fingerprint: vals.get(n)?.fp ?? null, set_at: vals.get(n)?.set_at ?? null,
      targets: targets.filter((t) => t.name === n).map(({ name: _n, ...t }) => t),
      allowed: allow.filter((a) => a.name === n).map((a) => JSON.parse(a.argv) as string[]),
      commands: { set: `chaos secrets set ${n}`, push: `chaos secrets push ${n}`, verify: `chaos secrets verify ${n}` },
    })),
  };
}

const ownerOnly = (ctx: Ctx) => { if (ctx.role !== "owner") throw new BoardError("only the owner declares where secrets go", "forbidden", "ask the owner"); };

export const COMMANDS: Command[] = [
  {
    name: "secrets.status", tool: "secrets_status", props: {},
    summary: "Central secrets: the primary machine, each secret (set or not, its fingerprint), the hosts that need it with their last push and check, and the commands. Never a value.",
    run: (db) => statusSecrets(db),
  },
  {
    name: "secrets.need", tool: "secrets_need", write: true,
    summary: "Declare that a host needs a secret, in which env file (a path it sources). The owner only. chaos secrets push sends it.",
    props: { name: { type: "string", description: "the env var NAME" }, host: { type: "string", description: "a host from compute.host_ssh (or this machine)" }, path: { type: "string", description: "the env file on that host, e.g. ~/svc/app.env" }, reason: { type: "string", description: "why" } },
    required: ["name", "host", "path"], positional: ["name", "host", "path"],
    run: (db, a, ctx) => {
      ownerOnly(ctx); validName(a.name);
      if (!hostOk(a.host)) throw new BoardError(`unknown host "${a.host}"`, "invalid", "add it to compute.host_ssh first (chaos settings set compute.host_ssh …)");
      if (!PATH_RE.test(a.path)) throw new BoardError(`"${a.path}" is not a plain path (~/… or /…; letters, digits, . _ - /)`, "invalid", "e.g. ~/svc/app.env");
      ensure(db);
      db.run("INSERT INTO secret_targets (name, host, path) VALUES (?, ?, ?) ON CONFLICT(name, host) DO UPDATE SET path = excluded.path", [a.name, a.host, a.path]);
      logEvent(db, ctx, {}, `secret ${a.name}: ${a.host} needs it in ${a.path}`);
      return statusSecrets(db);
    },
  },
  {
    name: "secrets.unneed", tool: "secrets_unneed", write: true, summary: "A host no longer needs a secret (its file is left as it is). The owner only.",
    props: { name: { type: "string", description: "the env var NAME" }, host: { type: "string", description: "the host" }, reason: { type: "string", description: "why" } },
    required: ["name", "host"], positional: ["name", "host"],
    run: (db, a, ctx) => { ownerOnly(ctx); ensure(db); db.run("DELETE FROM secret_targets WHERE name = ? AND host = ?", [a.name, a.host]); logEvent(db, ctx, {}, `secret ${a.name}: ${a.host} no longer needs it`); return statusSecrets(db); },
  },
  {
    name: "secrets.verify", tool: "secrets_verify",
    summary: "Check each host's copy by fingerprint: present, stale (differs from the last set), missing, unreachable. Agents may run it; it never reads a value. Present proves the push, not that the key works: test that with chaos secrets run NAME -- <a cheap API call>.",
    props: { name: { type: "string", description: "one secret (default: all)" } }, positional: ["name"],
    run: async (db, a) => ({ targets: await verifySecrets(db, a.name) }),
  },
];

/** GET /api/central-secrets: the Secrets page's central section (metadata and commands only). */
export async function handle(db: Database, url: URL): Promise<Response | null> {
  if (url.pathname !== "/api/central-secrets") return null;
  return Response.json(statusSecrets(db));
}
