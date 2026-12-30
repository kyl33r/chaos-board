// `chaos identity`: the fleet's logins as references (docs/identities.md). An identity names one login
// (GitHub, GitLab, Claude, Codex, npm, an ssh key, an API key) by where it lives: its own config directory,
// an ssh alias, a Keychain item name or a `chaos secrets` name. Never the credential. `identity run` sets
// that one login's directory for one process and strips every other credential variable, so no shared
// active account is ever switched and no run falls back to an API key. Logging in is the owner's, at a
// terminal, through the provider's own flow. Agents get an exact, expiring grant bound to the journal, never
// a login. Status checks only read; a login that needs the owner raises an Approvals item with the line.
// Same OS user: this is audit, isolation and consent, not a security boundary.
import type { Database } from "bun:sqlite";
import { existsSync, mkdirSync, chmodSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename } from "node:path";
import type { Command } from "./api";
import { CONFIG, PRODUCT, inData } from "./config";
import { ensureAlloc } from "./resource-alloc";
import { append, verify as verifyJournal } from "./perm-journal";
import * as gl from "./grant-ledger";
import { can } from "./rules";
import { redact } from "./prompt";
import { getSetting } from "./settings";
import { BoardError, INBOX, ops, type Ctx } from "./store";
import { transition } from "./lifecycle";
import { here } from "./runs";
import { localStamp, nowS } from "./clock";

export const PROVIDERS = ["github", "gitlab", "claude", "codex", "npm", "ssh", "api"] as const;
export type Provider = (typeof PROVIDERS)[number];
export const METHODS = ["oauth", "subscription", "ssh-key", "keychain-token", "board-secret"] as const;
export type Method = (typeof METHODS)[number];
export const ROUTES = ["subscription", "api-key", "none"] as const;
export type Route = (typeof ROUTES)[number];
export type State = "ok" | "logged_out" | "expired" | "refresh_failed" | "mismatch" | "unreachable" | "unknown";
export type LocKind = "config-dir" | "default" | "ssh-alias" | "keychain" | "secret";
export interface Location { kind: LocKind; ref: string }
export interface Identity {
  id: string; provider: Provider; name: string; handle: string; method: Method; location: Location; machine: string; route: Route;
  cap_usd: number | null; cap_period: string | null; transport_of: string | null; pool: string | null; seats: number; verify: number;
  state: State; plan: string; expires_at: number | null; checked_at: number | null; detail: string; fails: number;
  created_by: string; created_at: number; retired_at: number | null;
}
export interface Health { state: State; handle?: string; plan?: string; expires_at?: number | null; detail: string }
export type Exec = (argv: string[], env: Record<string, string>) => Promise<{ code: number; out: string }>;

const ownerAtTerminal = (ctx: Ctx) => ctx.role === "owner" && !ctx.granted && !ctx.browser && ctx.actor === "cli:owner";
const paneOf = (ctx: Ctx) => (/^(?:cli|mcp):(.+)$/.exec(ctx.actor)?.[1] ?? null);
const B = PRODUCT.cli;
const day = (t: number) => localStamp(t * 1000);

// ---- providers: one interface, one row each ----

/** Every variable that carries a credential or points a tool at a login: unset in every child, then the identity's own are set. */
export const CREDENTIAL_VARS = ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY", "GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITLAB_TOKEN", "GLAB_TOKEN",
  "NPM_TOKEN", "NODE_AUTH_TOKEN", "GH_CONFIG_DIR", "GLAB_CONFIG_DIR", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "NPM_CONFIG_USERCONFIG", "GIT_SSH_COMMAND"];

interface Spec {
  method: Method; route: Route; loc: LocKind;
  /** The env var that points the tool at its own login directory (config-dir identities). */
  dirVar?: string;
  login: (i: Identity) => string[] | null;
  check: (i: Identity) => string[] | null;
  parse: (out: string, code: number, i: Identity) => Health;
}
const net = (out: string) => /could not resolve|timed? ?out|network is unreachable|connection refused|no route to host|dial tcp|getaddrinfo/i.test(out);
const SPECS: Record<Provider, Spec> = {
  github: {
    method: "oauth", route: "none", loc: "config-dir", dirVar: "GH_CONFIG_DIR",
    login: () => ["gh", "auth", "login", "--hostname", "github.com"],
    check: () => ["gh", "auth", "status", "--hostname", "github.com", "--active"],
    parse: (out, code) => {
      const m = /Logged in to github\.com (?:account|as) (\S+)/.exec(out);
      if (m && /token[^\n]*invalid|expired/i.test(out)) return { state: "expired", handle: m[1], detail: "the token is invalid or expired" };
      if (m && code === 0) return { state: "ok", handle: m[1], detail: "logged in" };
      if (net(out)) return { state: "unreachable", detail: "github.com not reachable" };
      return { state: "logged_out", detail: "not logged in" };
    },
  },
  gitlab: {
    method: "oauth", route: "none", loc: "config-dir", dirVar: "GLAB_CONFIG_DIR",
    login: () => ["glab", "auth", "login"],
    check: () => ["glab", "auth", "status"],
    parse: (out, code) => {
      const m = /Logged in to \S+ as (\S+)/.exec(out);
      if (m && code === 0) return { state: "ok", handle: m[1], detail: "logged in" };
      if (/401|unauthori[sz]ed|expired/i.test(out)) return { state: "expired", handle: m?.[1], detail: "the token was refused" };
      if (net(out)) return { state: "unreachable", detail: "GitLab not reachable" };
      return { state: "logged_out", detail: "not logged in" };
    },
  },
  claude: {
    method: "subscription", route: "subscription", loc: "config-dir", dirVar: "CLAUDE_CONFIG_DIR",
    login: () => ["claude", "/login"],
    check: () => ["claude", "auth", "status"],
    parse: (out, code, i) => {
      let j: any = null;
      try { j = JSON.parse(out.slice(out.indexOf("{"))); } catch {}
      if (!j) return code === 0 ? { state: "unknown", detail: "status wasn't JSON" } : net(out) ? { state: "unreachable", detail: "not reachable" } : { state: "logged_out", detail: "not logged in" };
      if (!j.loggedIn) return { state: "logged_out", detail: "not logged in" };
      const handle = String(j.email ?? j.account?.email ?? j.accountEmail ?? "");
      const plan = String(j.subscriptionType ?? "");
      if (i.route === "subscription" && /api.?key/i.test(String(j.authMethod ?? ""))) return { state: "mismatch", handle, plan, detail: "logged in with an API key, and this identity's route is subscription" };
      return { state: "ok", handle, plan, detail: `logged in (${j.authMethod ?? "login"})` };
    },
  },
  codex: {
    method: "subscription", route: "subscription", loc: "config-dir", dirVar: "CODEX_HOME",
    login: () => ["codex", "login"],
    check: () => ["codex", "login", "status"],
    parse: (out, _code, i) => {
      const m = /Logged in using (.+)/i.exec(out);
      if (!m) return /not logged in/i.test(out) ? { state: "logged_out", detail: "not logged in" } : { state: "unknown", detail: "status not understood" };
      if (i.route === "subscription" && /api key/i.test(m[1])) return { state: "mismatch", detail: "logged in with an API key, and this identity's route is subscription" };
      return { state: "ok", detail: `logged in using ${m[1].trim().slice(0, 40)}` };
    },
  },
  npm: {
    method: "keychain-token", route: "none", loc: "config-dir",
    login: (i) => ["npm", "login", "--userconfig", `${dirOf(i)}/.npmrc`],
    check: () => ["npm", "whoami"],
    parse: (out, code) => {
      const h = out.trim().split("\n").pop()?.trim() ?? "";
      if (code === 0 && /^[\w.@-]+$/.test(h)) return { state: "ok", handle: h, detail: "logged in" };
      if (/E401|ENEEDAUTH|unauthori[sz]ed/i.test(out)) return { state: "logged_out", detail: "not logged in" };
      if (net(out)) return { state: "unreachable", detail: "registry not reachable" };
      return { state: "unknown", detail: "whoami not understood" };
    },
  },
  ssh: {
    method: "ssh-key", route: "none", loc: "ssh-alias",
    login: () => null,
    check: (i) => ["ssh", "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", `git@${i.location.ref}`],
    parse: (out) => {
      const m = /Hi ([^!]+)!/.exec(out) ?? /Welcome to GitLab, @([^!\s]+)!/.exec(out);
      if (m) return { state: "ok", handle: m[1], detail: "the key is accepted" };
      if (/permission denied/i.test(out)) return { state: "logged_out", detail: "the key is refused" };
      if (net(out) || /connection closed|kex_exchange/i.test(out)) return { state: "unreachable", detail: "host not reachable" };
      return { state: "unknown", detail: "no greeting" };
    },
  },
  api: {
    method: "board-secret", route: "api-key", loc: "secret",
    login: (i) => [B, "secrets", "set", i.location.ref],
    check: () => null,
    parse: () => ({ state: "unknown", detail: "" }),
  },
};

// ---- the store ----

const ready = new WeakSet<Database>();
export function ensureIdentities(db: Database) {
  // A refused first call rolls its transaction back, tables included: trust the schema, not a cache.
  if (ready.has(db) && db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'identities'").get()) return;
  ensureAlloc(db);
  db.exec(`CREATE TABLE IF NOT EXISTS identities (id TEXT PRIMARY KEY, provider TEXT NOT NULL, name TEXT NOT NULL, handle TEXT NOT NULL DEFAULT '', method TEXT NOT NULL,
      location TEXT NOT NULL, machine TEXT NOT NULL, route TEXT NOT NULL, cap_usd REAL, cap_period TEXT, transport_of TEXT, pool TEXT, seats INTEGER NOT NULL DEFAULT 1,
      verify INTEGER NOT NULL DEFAULT 1, state TEXT NOT NULL DEFAULT 'unknown', plan TEXT NOT NULL DEFAULT '', expires_at INTEGER, checked_at INTEGER,
      detail TEXT NOT NULL DEFAULT '', fails INTEGER NOT NULL DEFAULT 0, created_by TEXT NOT NULL, created_at INTEGER NOT NULL, retired_at INTEGER);
    CREATE TABLE IF NOT EXISTS identity_grants (id INTEGER PRIMARY KEY, identity TEXT NOT NULL, holder TEXT NOT NULL, scope TEXT NOT NULL, until INTEGER NOT NULL,
      granted_by TEXT NOT NULL, at INTEGER NOT NULL, journal INTEGER NOT NULL, revoked_at INTEGER, revoked_by TEXT);
    CREATE TABLE IF NOT EXISTS identity_uses (id INTEGER PRIMARY KEY, identity TEXT NOT NULL, actor TEXT NOT NULL, pane TEXT NOT NULL, machine TEXT NOT NULL,
      command TEXT NOT NULL, decision TEXT NOT NULL, why TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS repo_identities (repo TEXT PRIMARY KEY, identity TEXT NOT NULL, set_by TEXT NOT NULL, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS identity_needs (item_id INTEGER NOT NULL, provider TEXT NOT NULL, handle TEXT NOT NULL DEFAULT '', pool TEXT NOT NULL DEFAULT '',
      set_by TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (item_id, provider));`);
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(resource_allocations)").all().map((c) => c.name);
  if (!cols.includes("ref")) db.exec("ALTER TABLE resource_allocations ADD COLUMN ref TEXT");
  ready.add(db);
}

const rowOf = (r: any): Identity => ({ ...r, location: JSON.parse(r.location) });
export function getIdentity(db: Database, id: string): Identity {
  ensureIdentities(db);
  const r = db.query<any, [string]>("SELECT * FROM identities WHERE id = ? AND retired_at IS NULL").get(id);
  if (!r) throw new BoardError(`no identity ${id}`, "not_found", `${B} identity list`);
  return rowOf(r);
}
export function listIdentities(db: Database, f: { provider?: string; state?: string; machine?: string; pool?: string } = {}): Identity[] {
  ensureIdentities(db);
  return db.query<any, []>("SELECT * FROM identities WHERE retired_at IS NULL ORDER BY provider, machine, name").all().map(rowOf)
    .filter((i) => (!f.provider || i.provider === f.provider) && (!f.state || i.state === f.state) && (!f.machine || i.machine === f.machine.toLowerCase()) && (!f.pool || i.pool === f.pool));
}

/** Where the isolated directories live: <data dir>/identities/<provider>/<name> on each machine. */
export const rootDir = () => inData("identities");
const tilde = (p: string) => (p.startsWith(homedir() + "/") ? `~/${p.slice(homedir().length + 1)}` : p);
const expand = (p: string) => (p.startsWith("~/") ? `${homedir()}/${p.slice(2)}` : p);
export function dirOf(i: Pick<Identity, "location">): string { return expand(i.location.ref); }
export const hereName = () => here().toLowerCase();
const isLocal = (machine: string) => machine === hereName();

/** The env for one child process: every credential variable unset, then this identity's location (never a value). */
export function envFor(db: Database, i: Identity, base: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !CREDENTIAL_VARS.includes(k) && !/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(k)) env[k] = v;
  const s = SPECS[i.provider];
  if (i.location.kind === "config-dir" && s.dirVar) env[s.dirVar] = dirOf(i);
  if (i.provider === "npm" && i.location.kind === "config-dir") env.NPM_CONFIG_USERCONFIG = `${dirOf(i)}/.npmrc`;
  // git over ssh goes out through the identity's own key: its ssh transport's alias stands in for the host.
  const transport = i.provider === "ssh" ? i : (db.query<any, [string]>("SELECT * FROM identities WHERE transport_of = ? AND retired_at IS NULL").get(i.id) as any);
  if (transport) {
    const t = transport.location ? (typeof transport.location === "string" ? JSON.parse(transport.location) : transport.location) : null;
    const host = i.provider === "github" || (i.provider === "ssh" && i.transport_of?.startsWith("github/")) ? "github.com" : i.provider === "gitlab" || i.transport_of?.startsWith("gitlab/") ? "gitlab.com" : null;
    if (t?.kind === "ssh-alias" && host) Object.assign(env, { GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: `url.git@${t.ref}:.insteadOf`, GIT_CONFIG_VALUE_0: `git@${host}:`, GIT_CONFIG_KEY_1: `url.git@${t.ref}:.pushInsteadOf`, GIT_CONFIG_VALUE_1: `https://${host}/` });
  }
  return env;
}

const sh = (s: string) => (/^[\w@%+=:,./~-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);
/** argv as run on the identity's machine: here directly, elsewhere over ssh (compute.host_ssh) with the env inline. */
export function onMachine(i: Identity, argv: string[], env: Record<string, string>, tty = false): { argv: string[]; env: Record<string, string> } {
  if (isLocal(i.machine)) return { argv, env };
  const target = (CONFIG.hostSsh as Record<string, string>)[i.machine];
  if (!target) throw new BoardError(`no ssh target for ${i.machine}`, "invalid", "add it to compute.host_ssh");
  const set = Object.entries(env).filter(([k]) => CREDENTIAL_VARS.includes(k) || k.startsWith("GIT_CONFIG_")).map(([k, v]) => `${k}="${v.replace(/^~\//, "$HOME/").replace(/"/g, '\\"')}"`);
  const unset = CREDENTIAL_VARS.map((v) => `-u ${v}`).join(" ");
  return { argv: ["ssh", ...(tty ? ["-t"] : ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10"]), target, `env ${unset} ${set.join(" ")} ${argv.map(sh).join(" ")}`], env: Object.fromEntries(Object.entries(env).filter(([k]) => !CREDENTIAL_VARS.includes(k) && !k.startsWith("GIT_CONFIG_"))) };
}

/** The provider's own login command for an identity, set to its directory (on its machine, with a terminal). */
export function loginArgv(db: Database, i: Identity) {
  const argv = SPECS[i.provider].login(i);
  if (!argv) throw new BoardError(i.provider === "ssh" ? "an ssh identity has no login: the owner makes the key and adds it at the provider" : `${i.provider} has no login command`, "invalid", i.provider === "ssh" ? `ssh-keygen -t ed25519 -f ~/.ssh/<name>; then Host ${i.location.ref} in ~/.ssh/config` : `${B} identity --help`);
  if (i.provider === "api") return { argv, env: process.env as Record<string, string> };
  return onMachine(i, argv, envFor(db, i, process.env), true);
}

// ---- add, retire, repo ----

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export function parseId(id: string): { provider: Provider; name: string } {
  const [p, n, extra] = id.split("/");
  if (!PROVIDERS.includes(p as Provider) || !n || extra !== undefined || !NAME.test(n)) throw new BoardError(`"${id}" isn't an identity id`, "invalid", `<provider>/<name>, provider one of ${PROVIDERS.join(", ")}: github/alt`);
  return { provider: p as Provider, name: n };
}

export interface AddArgs { provider: string; name: string; method?: string; location?: string; machine?: string; route?: string; cap_usd?: number; cap_period?: string; pool?: string; seats?: number; transport_of?: string; verify?: boolean; dry_run?: boolean }
export function addIdentity(db: Database, ctx: Ctx, a: AddArgs, now = nowS()) {
  ensureIdentities(db);
  if (!ownerAtTerminal(ctx)) throw new BoardError("only the owner, at a terminal, adds an identity", "forbidden", `the owner types: ${B} identity add ${a.provider} ${a.name}`);
  const { provider, name } = parseId(`${a.provider}/${a.name}`);
  const id = `${provider}/${name}`, s = SPECS[provider];
  if (db.query("SELECT 1 FROM identities WHERE id = ? AND retired_at IS NULL").get(id)) throw new BoardError(`${id} already exists`, "conflict", `${B} identity status ${id}`);
  const method = (a.method ?? s.method) as Method;
  if (!METHODS.includes(method)) throw new BoardError(`method ${a.method}?`, "invalid", METHODS.join(" | "));
  const route = (a.route ?? s.route) as Route;
  if (!ROUTES.includes(route)) throw new BoardError(`route ${a.route}?`, "invalid", ROUTES.join(" | "));
  if (route === "api-key" && provider !== "api") throw new BoardError("an API key is its own identity: provider api, kept in chaos secrets", "invalid", `${B} identity add api <name> --location <SECRET_NAME> --cap-usd 20 --cap-period month`);
  if (provider === "api" && !(a.cap_usd! > 0)) throw new BoardError("an API-key identity needs a spend cap", "invalid", "--cap-usd 20 --cap-period month");
  const machine = (a.machine ?? here()).toLowerCase();
  const raw = (a.location ?? "").trim();
  const location: Location = s.loc === "config-dir"
    ? raw === "default" ? { kind: "default", ref: "default" } : { kind: "config-dir", ref: tilde(raw || `${rootDir()}/${provider}/${name}`) }
    : s.loc === "ssh-alias" ? { kind: "ssh-alias", ref: raw || name } : { kind: "secret", ref: raw };
  if (!location.ref) throw new BoardError(`${provider} needs --location (${s.loc === "secret" ? "a chaos secrets NAME" : "where it lives"})`, "invalid", `${B} identity add ${provider} ${name} --location …`);
  if (/[\s;&|`$]/.test(location.ref)) throw new BoardError("a location is a plain path, alias or name", "invalid", "no spaces or shell characters");
  if (a.transport_of) { const t = parseId(a.transport_of); if (provider !== "ssh") throw new BoardError("only an ssh identity is a git transport", "invalid", "--transport-of on ssh/<alias>"); void t; }
  const row = { id, provider, name, method, location, machine, route, cap_usd: a.cap_usd ?? null, cap_period: a.cap_usd ? a.cap_period ?? "month" : null, transport_of: a.transport_of ?? null, pool: a.pool ?? null, seats: a.seats ?? 1, verify: a.verify === false ? 0 : 1 };
  const loginLine = s.login({ ...row, handle: "" } as any) ? `${B} identity login ${provider} --name ${name}${isLocal(machine) ? "" : ` --machine ${machine}`}` : provider === "ssh" ? `the owner makes the key and adds it at the provider, with Host ${location.ref} in ~/.ssh/config` : "";
  if (a.dry_run) return { identity: row, dry_run: true, compact: `would add ${id} (${method}, ${location.kind} ${location.ref} on ${machine}, route ${route})${loginLine ? `\nthen: ${loginLine}` : ""}` };
  if (location.kind === "config-dir" && isLocal(machine)) { mkdirSync(dirOf(row), { recursive: true, mode: 0o700 }); chmodSync(dirOf(row), 0o700); }
  db.run(`INSERT OR REPLACE INTO identities (id, provider, name, method, location, machine, route, cap_usd, cap_period, transport_of, pool, seats, verify, created_by, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [id, provider, name, method, JSON.stringify(location), machine, route, row.cap_usd, row.cap_period, row.transport_of, row.pool, row.seats, row.verify, ctx.actor, now]);
  return { identity: row, login: loginLine || null, compact: `${id} added: ${method}, ${location.kind} ${location.ref} on ${machine}, route ${route}${loginLine ? `\nnext: ${loginLine}` : ""}` };
}

export function retireIdentity(db: Database, ctx: Ctx, id: string, now = nowS()) {
  if (!ownerAtTerminal(ctx)) throw new BoardError("only the owner, at a terminal, retires an identity", "forbidden", `the owner types: ${B} identity retire ${id}`);
  const i = getIdentity(db, id);
  gl.inTx(db, () => {
    const live = db.query<{ id: number; holder: string }, [string]>("SELECT id, holder FROM identity_grants WHERE identity = ? AND revoked_at IS NULL").all(id);
    db.run("UPDATE identities SET retired_at = ? WHERE id = ?", [now, id]);
    db.run("UPDATE identity_grants SET revoked_at = ?, revoked_by = ? WHERE identity = ? AND revoked_at IS NULL", [now, ctx.actor, id]);
    const caller = gl.callerOf(db, ctx);
    for (const g of live) gl.record(db, ctx, { event: "revoke", source: "identity", ref: g.id, command: `identity retire ${id} (revokes grant ${g.id})`, holder: g.holder }, now, caller);
  });
  const clear = i.location.kind === "config-dir" ? `${SPECS[i.provider].dirVar ? `${SPECS[i.provider].dirVar}=${i.location.ref} ` : ""}${i.provider === "github" ? "gh auth logout" : i.provider === "gitlab" ? "glab auth logout" : i.provider === "claude" ? "claude /logout" : i.provider === "codex" ? "codex logout" : "npm logout"}` : null;
  return { retired: id, compact: `${id} retired; its grants are revoked. The tool's login store is left as it is${clear ? `; to clear it, you run: ${clear}` : ""}` };
}

/** A repo's canonical name from a remote URL: host/owner/repo, whatever alias or scheme it was written with. */
export function canonicalRepo(db: Database, url: string): string {
  const m = /^(?:ssh:\/\/)?(?:[^@/]+@)?([^:/]+)[:/](.+?)(?:\.git)?\/?$/.exec(url.replace(/^https?:\/\//, "x@"));
  if (!m) return url;
  let host = m[1];
  const alias = db.query<{ provider: string; transport_of: string | null }, [string]>("SELECT provider, transport_of FROM identities WHERE provider = 'ssh' AND json_extract(location, '$.ref') = ? AND retired_at IS NULL").get(host);
  if (alias?.transport_of?.startsWith("github/")) host = "github.com";
  else if (alias?.transport_of?.startsWith("gitlab/")) host = "gitlab.com";
  else if (/^github[-.]/.test(host)) host = "github.com";
  return `${host}/${m[2]}`.toLowerCase();
}
export function setRepo(db: Database, ctx: Ctx, repo: string, id: string, now = nowS()) {
  if (!ownerAtTerminal(ctx)) throw new BoardError("only the owner, at a terminal, binds a repo to an identity", "forbidden", `the owner types: ${B} identity repo ${repo} ${id}`);
  getIdentity(db, id);
  const r = canonicalRepo(db, repo);
  db.run("INSERT OR REPLACE INTO repo_identities (repo, identity, set_by, at) VALUES (?, ?, ?, ?)", [r, id, ctx.actor, now]);
  return { repo: r, identity: id, compact: `${r} pushes as ${id}; the pre-push account check reads this` };
}
/** The handle a repo must push as (account-check), or null when no identity is bound. */
export function repoHandle(db: Database, url: string): { repo: string; identity: string; handle: string } | null {
  ensureIdentities(db);
  const repo = canonicalRepo(db, url);
  const b = db.query<{ identity: string }, [string]>("SELECT identity FROM repo_identities WHERE repo = ?").get(repo);
  if (!b) return null;
  const i = db.query<{ handle: string; name: string }, [string]>("SELECT handle, name FROM identities WHERE id = ?").get(b.identity);
  return { repo, identity: b.identity, handle: i?.handle || i?.name || "" };
}

// ---- verify and health ----

const defaultExec: Exec = async (argv, env) => {
  try {
    const p = Bun.spawn(argv, { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const t = setTimeout(() => p.kill(), 20_000);
    const [o, e] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    clearTimeout(t);
    return { code: await p.exited, out: `${o}\n${e}` };
  } catch { return { code: 127, out: `${argv[0]}: not found` }; }
};
let execImpl: Exec = defaultExec;
/** Tests swap the runner. */
export function setExec(e: Exec | null) { execImpl = e ?? defaultExec; }

/** One read-only check. The output is parsed into a state and dropped: no raw output is stored or returned. */
export async function checkOne(db: Database, i: Identity, now = nowS()): Promise<Health> {
  const s = SPECS[i.provider];
  let h: Health;
  if (!i.verify) h = { state: i.state, detail: "checks are off for this identity" };
  else if (i.provider === "api") {
    const set = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'secret_values'").get()
      ? db.query("SELECT 1 FROM secret_values WHERE name = ?").get(i.location.ref) : null;
    h = set ? { state: "ok", detail: "the secret is set (fingerprint)" } : { state: "logged_out", detail: `secret ${i.location.ref} isn't set` };
  } else {
    const argv = s.check(i);
    if (!argv) h = { state: "unknown", detail: "no check" };
    else {
      const env = envFor(db, i, process.env);
      const r = onMachine(i, argv, env);
      const res = await execImpl(r.argv, r.env);
      h = res.code === 127 && /not found/.test(res.out) ? { state: "unknown", detail: `${argv[0]} isn't installed on ${i.machine}` } : s.parse(res.out, res.code, i);
    }
  }
  if (h.state === "ok" && i.handle && h.handle && h.handle.toLowerCase() !== i.handle.toLowerCase()) h = { ...h, state: "mismatch", detail: `logged in as ${h.handle}, and this identity is ${i.handle}` };
  const detail = redact(h.detail).slice(0, 160);
  const fails = h.state === "ok" ? 0 : i.fails + 1;
  db.run("UPDATE identities SET state = ?, handle = CASE WHEN handle = '' THEN ? ELSE handle END, plan = COALESCE(?, plan), expires_at = COALESCE(?, expires_at), checked_at = ?, detail = ?, fails = ? WHERE id = ?",
    [h.state, h.handle ?? "", h.plan ?? null, h.expires_at ?? null, now, detail, fails, i.id]);
  healthAlert(db, getIdentity(db, i.id), now);
  return { ...h, detail };
}

export async function verifyIdentities(db: Database, f: { id?: string; provider?: string; due?: boolean } = {}, now = nowS()) {
  const checkH = Number(getSetting(db, "identity.check_h") ?? 6);
  const all = f.id ? [getIdentity(db, f.id)] : listIdentities(db, { provider: f.provider });
  const due = f.due ? all.filter((i) => i.verify && (!i.checked_at || now - i.checked_at >= checkH * 3600)) : all;
  const out: { id: string; state: State; handle: string; detail: string }[] = [];
  for (const i of due) { const h = await checkOne(db, i, now); out.push({ id: i.id, state: h.state, handle: h.handle ?? i.handle, detail: h.detail }); }
  return { checked: out, compact: out.length ? out.map((r) => `  ${r.id.padEnd(28)} ${r.state.padEnd(14)} ${r.handle ? `${r.handle} · ` : ""}${r.detail}`).join("\n") : "nothing to check" };
}

const ALERT_KEY = (id: string) => `auto:identity:${id}`;
const SYSTEM: Ctx = { actor: "board:identity", role: "master", reason: "identity health" };
export const loginLine = (i: Identity) => SPECS[i.provider].login(i) ? `${B} identity login ${i.provider} --name ${i.name}${isLocal(i.machine) ? "" : ` --machine ${i.machine}`}` : i.provider === "ssh" ? `check the key for ${i.location.ref} (ssh -T git@${i.location.ref})` : `${B} identity verify ${i.id}`;
/** Open, update or resolve the identity's needs-you item: anything but ok, unreachable twice in a row, or expiry close. */
export function healthAlert(db: Database, i: Identity, now = nowS()): number | null {
  const warnD = Number(getSetting(db, "identity.warn_d") ?? 3);
  const soon = i.expires_at != null && i.expires_at - now < warnD * 86_400;
  const bad = (i.state !== "ok" && i.state !== "unknown" && i.state !== "unreachable") || (i.state === "unreachable" && i.fails >= 2) || soon;
  const cur = db.query<{ id: number; status: string }, [string]>("SELECT id, status FROM items WHERE key = ?").get(ALERT_KEY(i.id));
  if (bad) {
    const what = soon && i.state === "ok" ? `expires ${day(i.expires_at!)}` : i.state.replace("_", " ");
    const title = `Login: ${i.id} on ${i.machine} ${i.state === "ok" ? what : `is ${what}`}`;
    const meta = `${i.detail ? `${i.detail}. ` : ""}You type: ${loginLine(i)}\nThe board never sees the token; the next check clears this.`;
    if (!cur) {
      const t = db.query("SELECT 1 FROM tables WHERE name = ?").get(CONFIG.importTable) ? CONFIG.importTable : INBOX;
      return ops.itemAdd(db, SYSTEM, t, title, { needs_you: 1, meta, source: "auto:identity", key: ALERT_KEY(i.id), ask: loginLine(i) });
    }
    if (cur.status !== "open") transition(db, SYSTEM, cur.id, "reopen");
    db.run("UPDATE items SET title = ?, meta = ?, needs_you = 1 WHERE id = ?", [title, meta, cur.id]);
    return cur.id;
  }
  if (cur?.status === "open" && i.state === "ok") transition(db, SYSTEM, cur.id, "done", `${i.id} checked ok ${day(now)}`);
  return null;
}

// ---- grants ----

export interface IGrant { id: number; identity: string; holder: string; scope: string[]; until: number; granted_by: string; at: number; journal: number; revoked_at: number | null; revoked_by: string | null }
export const grantLine = (g: Pick<IGrant, "identity" | "holder" | "scope" | "until">) => `identity grant ${g.identity} --holder ${g.holder} --scope ${JSON.stringify(g.scope)} --until ${new Date(g.until * 1000).toISOString()}`;
export function grantIdentity(db: Database, ctx: Ctx, id: string, o: { holder: string; scope?: string[]; until?: string }, now = nowS()) {
  ensureIdentities(db);
  if (!ownerAtTerminal(ctx)) throw new BoardError("only the owner, at a terminal, grants an identity", "forbidden", `the owner types: ${B} identity grant ${id} --holder … --until YYYY-MM-DD`);
  const i = getIdentity(db, id);
  const holder = o.holder.trim();
  if (!holder || holder.startsWith("pool:")) throw new BoardError("a grant names one holder: a pane, or #item", "invalid", "--holder <pane>");
  if (i.location.kind === "default" && (i.provider === "github" || i.provider === "gitlab")) throw new BoardError(`${id} uses the shared default config, which any pane can switch: give it its own directory first`, "invalid", `${B} identity add ${i.provider} <name>, then ${B} identity login ${i.provider} --name <name>`);
  const scope = (o.scope ?? []).map((s) => s.trim().replace(/\s+/g, " ")).filter(Boolean);
  if (i.route === "api-key" && !scope.length) throw new BoardError("an API-key identity's grant names the commands it covers", "invalid", '--scope "bun run search"');
  const until = (require("./grant-duration") as typeof import("./grant-duration")).untilFor(db, "identity", o.until, now);
  const g = { identity: id, holder, scope, until };
  const gid = gl.inTx(db, () => {
    const journal = append(db, { actor: ctx.actor, session: ctx.session ?? null, pane: "", mode: "identity", command: grantLine(g), class: "identity", decision: "allowed", by: "owner", exit: 0 });
    const n = Number(db.run("INSERT INTO identity_grants (identity, holder, scope, until, granted_by, at, journal) VALUES (?, ?, ?, ?, ?, ?, ?)", [id, holder, JSON.stringify(scope), until, ctx.actor, now, journal]).lastInsertRowid);
    gl.record(db, ctx, { event: "grant", source: "identity", ref: n, command: `identity grant ${id} --holder ${holder}${scope.length ? ` --scope "${scope.join("; ")}"` : ""} --until ${day(until)}`, scope: `run ${scope.length ? scope.join(", ") : "any command"} as ${id}`, until, holder }, now);
    return n;
  });
  return { grant: { id: gid, ...g }, compact: `grant ${gid}: ${holder} may run ${scope.length ? scope.map((s) => `"${s}"`).join(", ") : "any command"} as ${id} until ${day(until)} (every use logged)` };
}
/** Live grants for a holder on an identity: unrevoked, unexpired, bound to the owner's journal row with the chain intact. */
export function liveGrants(db: Database, id: string, holder: string, now = nowS()): IGrant[] {
  ensureIdentities(db);
  const rows = db.query<any, [string, string, number]>("SELECT * FROM identity_grants WHERE identity = ? AND holder = ? AND revoked_at IS NULL AND until > ? ORDER BY id").all(id, holder, now)
    .map((r) => ({ ...r, scope: JSON.parse(r.scope) as string[] }) as IGrant);
  if (!rows.length) return [];
  const chain = verifyJournal(db).ok;
  return rows.filter((g) => {
    if ((require("./grant-duration") as typeof import("./grant-duration")).effectiveUntil(db, "identity", g.at, g.until) <= now) return false;
    const j = db.query<{ actor: string; command: string }, [number]>("SELECT actor, command FROM perm_journal WHERE id = ?").get(g.journal);
    return chain && !!j && j.actor === "cli:owner" && j.command === redact(grantLine(g));
  });
}
/** Does a scope cover the command? Whole words from the start, the executable by its base name. */
export function covers(scope: string[], argv: string[]): boolean {
  if (!scope.length) return true;
  const words = [basename(argv[0] ?? ""), ...argv.slice(1)];
  return scope.some((s) => { const w = s.split(" "); return w.length <= words.length && w.every((x, k) => x === words[k]); });
}
export function revokeIdentityGrant(db: Database, ctx: Ctx, id: number, now = nowS()) {
  ensureIdentities(db);
  const g = db.query<any, [number]>("SELECT * FROM identity_grants WHERE id = ?").get(id);
  if (!g) throw new BoardError(`no identity grant ${id}`, "not_found", `${B} identity status <id> lists them`);
  gl.ledgered(db, ctx, (n: number) => (n ? { event: "revoke", source: "identity", ref: id, command: `identity revoke ${id} (${g.holder} as ${g.identity})`, holder: g.holder } : null),
    () => db.run("UPDATE identity_grants SET revoked_at = ?, revoked_by = ? WHERE id = ? AND revoked_at IS NULL", [now, ctx.actor, id]).changes, now);
  return { revoked: id, compact: `grant ${id} revoked: ${g.holder} can no longer run as ${g.identity}` };
}

// ---- run ----

export function logUse(db: Database, u: { identity: string; actor: string; pane: string; machine: string; command: string; decision: "allowed" | "refused"; why: string }, now = nowS()) {
  ensureIdentities(db);
  db.run("INSERT INTO identity_uses (identity, actor, pane, machine, command, decision, why, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)", [u.identity, u.actor, u.pane, u.machine, redact(u.command).slice(0, 2000), u.decision, u.why, now]);
}

/** Everything `identity run` decides before starting the child: the env, the banner, or a refusal (logged). */
export async function prepareRun(db: Database, ctx: Ctx, id: string, argv: string[], o: { holder?: string; base?: Record<string, string | undefined>; now?: number } = {}) {
  const now = o.now ?? nowS();
  const pane = paneOf(ctx) ?? "";
  const who = { identity: id, actor: ctx.actor, pane, machine: here().toLowerCase(), command: argv.join(" ") };
  const refuse = (why: string, fix: string): never => { logUse(db, { ...who, decision: "refused", why }, now); throw new BoardError(`refused: ${why}`, "forbidden", fix); };
  if (!argv.length) throw new BoardError("nothing to run", "invalid", `${B} identity run ${id} -- <command>`);
  let i: Identity;
  try { i = getIdentity(db, id); } catch (e) { return refuse(`no identity ${id}`, `${B} identity list`); }
  if (/^(gh|glab)$/.test(basename(argv[0])) && argv[1] === "auth" && /^(switch|login|logout|token|refresh)$/.test(argv[2] ?? "")) refuse(`${argv.slice(0, 3).join(" ")} changes or reads a login: logins are the owner's (chaos identity login)`, `the owner types: ${loginLine(i)}`);
  const owner = ownerAtTerminal(ctx);
  if (!owner) {
    if (o.holder && o.holder !== pane) refuse("an agent runs as itself: --for is the owner's", `drop --for`);
    if (can(db, { pane, agent_token: "" }, { action: "run", resource: `identity/${id}`, target: pane, detail: { argv }, now }).outcome !== "allow") refuse(`no live grant lets ${pane || ctx.actor} run ${basename(argv[0])} as ${id}`, `the owner types: ${B} identity grant ${id} --holder ${pane || "<pane>"} --scope "${basename(argv[0])}" --until YYYY-MM-DD`);
  }
  const freshMin = Number(getSetting(db, "identity.fresh_min") ?? 30);
  if (i.verify && (!i.checked_at || now - i.checked_at > freshMin * 60 || i.state !== "ok")) { await checkOne(db, i, now); i = getIdentity(db, id); }
  if (i.state !== "ok") refuse(`${id} is ${i.state.replace("_", " ")}${i.detail ? ` (${i.detail})` : ""}; no other account or key is used instead`, `the owner types: ${loginLine(i)}`);
  if (i.route === "api-key" && !(i.cap_usd! > 0)) refuse(`${id} has no spend cap`, `the owner sets one: ${B} identity retire ${id}, then add it with --cap-usd`);
  const env = envFor(db, i, o.base ?? process.env);
  const r = onMachine(i, argv, env);
  logUse(db, { ...who, decision: "allowed", why: owner ? "owner" : "grant" }, now);
  const banner = `identity: ${i.id} · ${i.handle || "(handle not read yet)"} · route ${i.route}${i.cap_usd ? ` (cap $${i.cap_usd}/${i.cap_period})` : ""}${isLocal(i.machine) ? "" : ` · on ${i.machine}`}`;
  return { identity: i, argv: r.argv, env: r.env, secret: i.provider === "api" ? i.location.ref : null, banner };
}

/** The env `run` would set, for spawn wrappers: locations only (and which variables are unset). */
export async function envLines(db: Database, ctx: Ctx, id: string) {
  const owner = ownerAtTerminal(ctx), pane = paneOf(ctx) ?? "";
  const i = getIdentity(db, id);
  if (!owner && can(db, { pane, agent_token: "" }, { action: "env", resource: `identity/${id}`, target: pane }).outcome !== "allow") throw new BoardError(`no live grant with an open scope lets ${pane || ctx.actor} take ${id}'s env`, "forbidden", `use ${B} identity run ${id} -- <command>, or the owner grants it with no --scope`);
  if (i.provider === "api") throw new BoardError("an API-key identity has no env to hand out: its value stays in chaos secrets", "invalid", `${B} identity run ${id} -- <command>`);
  const set = Object.fromEntries(Object.entries(envFor(db, i, {})).filter(([k]) => k !== "PATH"));
  return { identity: id, unset: CREDENTIAL_VARS.filter((v) => !(v in set)), set, compact: [...CREDENTIAL_VARS.filter((v) => !(v in set)).map((v) => `unset ${v}`), ...Object.entries(set).map(([k, v]) => `export ${k}=${sh(v)}`)].join("\n") };
}

// ---- seats (leases through the resources ledger) and declared needs ----

export function seatsInUse(db: Database, id: string, now = nowS()): number {
  ensureIdentities(db);
  db.run("UPDATE resource_allocations SET state = 'expired', released_at = expires_at WHERE state = 'active' AND expires_at <= ?", [now]);
  return db.query<{ n: number }, [string]>("SELECT count(*) AS n FROM resource_allocations WHERE kind = 'identity' AND ref = ? AND state = 'active'").get(id)!.n;
}
export function leaseIdentity(db: Database, ctx: Ctx, a: { id?: string; pool?: string; holder?: string; hours?: number; reason: string }, now = nowS()) {
  ensureIdentities(db);
  if (!a.reason?.trim()) throw new BoardError("a lease says why", "invalid", '--reason "eval run 88"');
  const owner = ownerAtTerminal(ctx);
  const holder = (owner && a.holder) ? a.holder : paneOf(ctx) ?? a.holder ?? "";
  if (!owner && a.holder && a.holder !== holder) throw new BoardError("an agent leases for itself: --for is the owner's", "forbidden", "drop --for");
  const pool = a.id ? [getIdentity(db, a.id)] : listIdentities(db, { pool: a.pool });
  if (!pool.length) throw new BoardError(a.pool ? `no identities in pool ${a.pool}` : "give an identity or --pool", "not_found", `${B} identity list`);
  const allowed = pool.filter((i) => owner || can(db, { pane: holder, agent_token: "" }, { action: "lease", resource: `identity/${i.id}`, target: holder, now }).outcome === "allow");
  if (!allowed.length) throw new BoardError(`no live grant covers ${holder} on ${a.id ?? `pool ${a.pool}`}`, "forbidden", `the owner types: ${B} identity grant ${pool[0].id} --holder ${holder} --until YYYY-MM-DD`);
  const free = allowed.filter((i) => i.state === "ok" && i.seats > 0 && seatsInUse(db, i.id, now) < i.seats);
  if (!free.length) throw new BoardError(`no healthy identity with a free seat in ${a.id ?? `pool ${a.pool}`}`, "conflict", `${B} identity list${a.pool ? ` --pool ${a.pool}` : ""} shows seats and health`);
  const i = free[0];
  const maxH = Number(getSetting(db, "resources.max_lease_h") ?? 336), hours = Math.min(a.hours ?? Number(getSetting(db, "resources.default_lease_h") ?? 24), maxH);
  const lid = Number(db.run("INSERT INTO resource_allocations (request_id, holder, machine, kind, amount, unit, granted_by, granted_at, expires_at, ref) VALUES (NULL, ?, ?, 'identity', 1, 'seat', ?, ?, ?, ?)",
    [holder, i.machine, owner ? ctx.actor : `grant:${ctx.actor}`, now, now + hours * 3600, i.id]).lastInsertRowid);
  return { lease: lid, identity: i.id, holder, until: now + hours * 3600, compact: `lease ${lid}: ${holder} holds a seat on ${i.id} until ${day(now + hours * 3600)} (${a.reason.trim()})` };
}
export function releaseLease(db: Database, ctx: Ctx, lease: number, now = nowS()) {
  ensureIdentities(db);
  const l = db.query<any, [number]>("SELECT * FROM resource_allocations WHERE id = ? AND kind = 'identity'").get(lease);
  if (!l) throw new BoardError(`no identity lease ${lease}`, "not_found", `${B} identity list`);
  if (l.state !== "active") throw new BoardError(`lease ${lease} is ${l.state}`, "conflict", "nothing to release");
  if (ctx.role !== "owner" && paneOf(ctx) !== l.holder) throw new BoardError(`lease ${lease} is ${l.holder}'s: only its holder or the owner releases it`, "forbidden", "ask the owner");
  db.run("UPDATE resource_allocations SET state = 'released', released_at = ?, released_by = ? WHERE id = ?", [now, ctx.actor, lease]);
  return { released: lease, compact: `lease ${lease} released: a seat on ${l.ref} is free again` };
}
export function needIdentity(db: Database, ctx: Ctx, item: number, provider: string, o: { handle?: string; pool?: string; clear?: boolean }, now = nowS()) {
  ensureIdentities(db);
  if (!PROVIDERS.includes(provider as Provider)) throw new BoardError(`provider ${provider}?`, "invalid", PROVIDERS.join(" | "));
  if (!db.query("SELECT 1 FROM items WHERE id = ?").get(item)) throw new BoardError(`no item ${item}`, "not_found", `${B} focus`);
  if (o.clear) { db.run("DELETE FROM identity_needs WHERE item_id = ? AND provider = ?", [item, provider]); return { item, provider, compact: `#${item} no longer declares ${provider}` }; }
  db.run("INSERT OR REPLACE INTO identity_needs (item_id, provider, handle, pool, set_by, at) VALUES (?, ?, ?, ?, ?, ?)", [item, provider, o.handle ?? "", o.pool ?? "", ctx.actor, now]);
  const m = matchNeed(db, { provider, handle: o.handle ?? "", pool: o.pool ?? "" }, now);
  return { item, provider, match: m?.id ?? null, compact: `#${item} needs ${provider}${o.handle ? ` as ${o.handle}` : o.pool ? ` from pool ${o.pool}` : ""}: ${m ? `${m.id} has a free seat` : "no healthy identity with a free seat"}` };
}
export function matchNeed(db: Database, n: { provider: string; handle: string; pool: string }, now = nowS()): Identity | null {
  return listIdentities(db, { provider: n.provider }).find((i) => i.state === "ok" && (!n.handle || i.handle === n.handle || i.name === n.handle) && (!n.pool || i.pool === n.pool) && (i.seats === 0 || seatsInUse(db, i.id, now) < i.seats)) ?? null;
}

// ---- import of today's setup (proposals the owner applies) ----

export async function importProposals(db: Database, home = homedir()): Promise<{ line: string; why: string }[]> {
  ensureIdentities(db);
  const have = new Set(listIdentities(db).map((i) => i.id));
  const out: { line: string; why: string }[] = [];
  const add = (id: string, line: string, why: string) => { if (!have.has(id)) out.push({ line, why }); have.add(id); };
  // GitHub accounts in the shared default gh config: each gets its own directory (the owner logs in once each).
  const gh = await execImpl(["gh", "auth", "status", "--hostname", "github.com"], Object.fromEntries(Object.entries(process.env).filter(([k]) => !CREDENTIAL_VARS.includes(k))) as Record<string, string>);
  for (const m of gh.out.matchAll(/Logged in to github\.com account (\S+)/g)) add(`github/${m[1]}`, `${B} identity login github --name ${m[1]}`, `gh account ${m[1]} lives in the shared default config; this moves it to its own directory`);
  // ssh aliases for git hosts: each is a key-backed identity (aliases for github.com become the transport of a github identity).
  const cfg = `${home}/.ssh/config`;
  if (existsSync(cfg)) {
    let host: string[] = [];
    const hostname = new Map<string, string>();
    for (const line of readFileSync(cfg, "utf8").split("\n")) {
      const h = /^\s*Host\s+(.+)$/i.exec(line); if (h) { host = h[1].trim().split(/\s+/); continue; }
      const n = /^\s*HostName\s+(\S+)/i.exec(line); if (n) for (const x of host) hostname.set(x, n[1]);
    }
    for (const [alias, hn] of hostname) if (/^(github\.com|gitlab\.com)$/.test(hn) || /^git\./.test(hn)) add(`ssh/${alias}`, `${B} identity add ssh ${alias} --location ${alias}`, `ssh alias ${alias} (${hn}); link it with --transport-of ${/gitlab/.test(hn) ? "gitlab" : "github"}/<name> once you know its account (ssh -T git@${alias})`);
  }
  add("claude/default", `${B} identity add claude default --location default`, "the Claude login in the normal home (no CLAUDE_CONFIG_DIR)");
  if (existsSync(`${home}/.codex`)) add("codex/default", `${B} identity add codex default --location default`, "the Codex login in the normal home (no CODEX_HOME)");
  return out;
}

// ---- views ----

export function identityView(db: Database, i: Identity, now = nowS()) {
  const grants = db.query<any, [string, number]>("SELECT * FROM identity_grants WHERE identity = ? AND revoked_at IS NULL AND until > ? ORDER BY id").all(i.id, now).map((g) => ({ id: g.id, holder: g.holder, scope: JSON.parse(g.scope) as string[], until: g.until }));
  const leases = db.query<any, [string]>("SELECT id, holder, expires_at FROM resource_allocations WHERE kind = 'identity' AND ref = ? AND state = 'active' ORDER BY id").all(i.id);
  const uses = db.query<any, [string]>("SELECT actor, pane, command, decision, why, at FROM identity_uses WHERE identity = ? ORDER BY id DESC LIMIT 5").all(i.id);
  const repos = db.query<{ repo: string }, [string]>("SELECT repo FROM repo_identities WHERE identity = ? ORDER BY repo").all(i.id).map((r) => r.repo);
  return { ...i, seats_used: seatsInUse(db, i.id, now), grants, leases, uses, repos, login: loginLine(i), age_s: i.checked_at ? now - i.checked_at : null, shared_default: i.location.kind === "default" };
}
const line = (v: ReturnType<typeof identityView>) => `  ${v.id.padEnd(26)} ${v.state.padEnd(14)} ${(v.handle || "-").padEnd(20)} ${v.method} · ${v.location.kind} ${v.location.ref}${v.machine !== here().toLowerCase() ? ` · ${v.machine}` : ""} · route ${v.route}${v.cap_usd ? ` ($${v.cap_usd}/${v.cap_period})` : ""}${v.grants.length ? ` · ${v.grants.length} grant${v.grants.length > 1 ? "s" : ""}` : ""}${v.seats ? ` · seats ${v.seats_used}/${v.seats}` : ""}${v.shared_default ? " · shared default config" : ""}`;

// ---- commands ----

const idProp = { type: "string", description: "the identity: <provider>/<name>, e.g. github/alt" } as const;
const reason = { type: "string", description: "why (stored in history)" } as const;
export const COMMANDS: Command[] = [
  {
    name: "identity.list", tool: "identity_list",
    summary: "Every identity (a login, as a reference): provider, handle, method, location (a directory, alias, Keychain item or secret name, never a value), machine, billing route and cap, health, grants and seats. Read-only.",
    props: { provider: { type: "string", description: PROVIDERS.join(" | ") }, state: { type: "string", description: "ok, logged_out, expired, refresh_failed, mismatch, unreachable, unknown" }, machine: { type: "string", description: "one machine" }, pool: { type: "string", description: "one pool" } },
    run: (db, a) => { const vs = listIdentities(db, a).map((i) => identityView(db, i)); return { identities: vs, compact: vs.length ? vs.map(line).join("\n") : `no identities yet: ${B} identity import --dry-run proposes today's setup` }; },
  },
  {
    name: "identity.status", tool: "identity_status",
    summary: "One identity (or the summary by provider): health with its age, expiry, the last 5 uses, live grants, leases and repo bindings, and the login line. Read-only.",
    props: { id: idProp }, positional: ["id"],
    run: (db, a) => {
      if (!a.id) {
        const by = new Map<string, Map<string, number>>();
        for (const i of listIdentities(db)) { const m = by.get(i.provider) ?? new Map(); m.set(i.state, (m.get(i.state) ?? 0) + 1); by.set(i.provider, m); }
        const pills = [...by].flatMap(([p, m]) => [...m].map(([s, n]) => ({ provider: p, state: s, n })));
        return { pills, compact: pills.length ? pills.map((p) => `${p.provider} ${p.n} ${p.state.replace("_", " ")}`).join(" · ") : "no identities" };
      }
      const v = identityView(db, getIdentity(db, String(a.id)));
      return { identity: v, compact: [line(v), `  checked ${v.checked_at ? day(v.checked_at) : "never"}${v.detail ? ` · ${v.detail}` : ""}${v.expires_at ? ` · expires ${day(v.expires_at)}` : ""}`,
        ...v.grants.map((g) => `  grant ${g.id}: ${g.holder} · ${g.scope.length ? g.scope.join(", ") : "any command"} · until ${day(g.until)}`),
        ...v.leases.map((l: any) => `  lease ${l.id}: ${l.holder} until ${day(l.expires_at)}`), ...v.repos.map((r) => `  repo ${r}`),
        ...v.uses.map((u: any) => `  ${day(u.at)} ${u.pane || u.actor} · ${u.command.slice(0, 70)} · ${u.decision}${u.why ? ` (${u.why})` : ""}`), `  login: ${v.login}`].join("\n") };
    },
  },
  {
    name: "identity.add", tool: "identity_add", write: true,
    summary: "Record an identity (the owner, at a terminal): a reference, never a credential. Creates its own directory (0700) under <data dir>/identities/<provider>/<name> unless --location says where (default = the tool's normal home). An API-key identity points at a board secrets NAME and needs --cap-usd. Prints the login line. --dry-run shows what it would add.",
    props: { provider: { type: "string", description: PROVIDERS.join(" | ") }, name: { type: "string", description: "a short name: alt, team-2, the alias" }, method: { type: "string", description: METHODS.join(" | ") }, location: { type: "string", description: "a directory, 'default', an ssh alias, or a secret NAME" },
      machine: { type: "string", description: "where it lives (default: this machine)" }, route: { type: "string", description: ROUTES.join(" | ") }, cap_usd: { type: "integer", description: "spend cap in whole dollars (API-key identities)" }, cap_period: { type: "string", description: "day | week | month" },
      pool: { type: "string", description: "a pool tag, e.g. eval-claude" }, seats: { type: "integer", description: "holders at once (default 1; 0 = no leasing)" }, transport_of: { type: "string", description: "ssh only: the github/gitlab identity whose git traffic goes through this key" },
      verify: { type: "boolean", description: "false: never run its check (a reference-only record)" }, dry_run: { type: "boolean", description: "show, don't add" }, reason },
    required: ["provider", "name"], positional: ["provider", "name"],
    run: (db, a, ctx) => addIdentity(db, ctx, a),
  },
  {
    name: "identity.verify", tool: "identity_verify", write: true,
    summary: "Run the read-only status checks (gh/glab auth status in the identity's directory, claude auth status, codex login status, npm whoami, ssh -T, the secret's fingerprint): state, handle, plan and expiry are kept; raw output never is. A wrong account reads mismatch; a login that needs the owner raises a needs-you item on Approvals. Agents may run it.",
    props: { id: idProp, provider: { type: "string", description: "only this provider" }, due: { type: "boolean", description: "only those not checked within identity.check_h" } }, positional: ["id"],
    run: (db, a) => verifyIdentities(db, { id: a.id ? String(a.id) : undefined, provider: a.provider, due: !!a.due }),
  },
  {
    name: "identity.env", tool: "identity_env",
    summary: "The env `identity run` sets (locations only, plus the credential variables it unsets), for spawn wrappers. The owner, or an agent whose live grant has no scope limit.",
    props: { id: idProp }, required: ["id"], positional: ["id"],
    run: (db, a, ctx) => envLines(db, ctx, String(a.id)),
  },
  {
    name: "identity.grant", tool: "identity_grant", write: true,
    summary: "Let one holder (a pane, or #item) run commands as an identity (the owner, at a terminal): optional --scope command prefixes (required for API-key identities), until --until (at most 14 days). Bound to its journal row; every use is logged; anyone can revoke it.",
    props: { id: idProp, holder: { type: "string", description: "the one holder it covers" }, scope: { type: "array", items: { type: "string" }, description: "command prefixes, e.g. \"gh pr\" (none: any command)" }, until: { type: "string", description: "YYYY-MM-DD, a duration (14d, 3mo) or none; clamped to grants.max_duration, which it defaults to ahead" }, reason },
    required: ["id", "holder"], positional: ["id"],
    run: (db, a, ctx) => grantIdentity(db, ctx, String(a.id), { holder: String(a.holder), scope: Array.isArray(a.scope) ? a.scope.map(String) : a.scope ? [String(a.scope)] : [], until: a.until == null ? undefined : String(a.until) }),
  },
  {
    name: "identity.revoke", tool: "identity_revoke", write: true, summary: "Revoke an identity grant (anyone: revoking only ever removes access).",
    props: { grant: { type: "integer", description: "the grant's number" }, reason }, required: ["grant"], positional: ["grant"], run: (db, a, ctx) => revokeIdentityGrant(db, ctx, Number(a.grant)),
  },
  {
    name: "identity.repo", tool: "identity_repo", write: true,
    summary: "Bind a repo to the identity it pushes as (the owner, at a terminal); the pre-push account check reads it before git config chaos.account. With only --url, prints the binding (read-only).",
    props: { repo: { type: "string", description: "the remote URL or host/owner/repo" }, id: idProp, reason }, required: ["repo"], positional: ["repo", "id"],
    run: (db, a, ctx) => {
      if (!a.id) { const h = repoHandle(db, String(a.repo)); return { binding: h, compact: h ? `${h.repo} pushes as ${h.identity} (${h.handle})` : `${canonicalRepo(db, String(a.repo))}: no identity bound` }; }
      return setRepo(db, ctx, String(a.repo), String(a.id));
    },
  },
  {
    name: "identity.retire", tool: "identity_retire", write: true, summary: "Retire an identity (the owner, at a terminal): hidden, its grants revoked; the tool's login store is left as it is and the line to clear it is printed.",
    props: { id: idProp, reason }, required: ["id"], positional: ["id"], run: (db, a, ctx) => retireIdentity(db, ctx, String(a.id)),
  },
  {
    name: "identity.uses", tool: "identity_uses", summary: "Every attempt to run as an identity, newest first: who, pane, machine, the command (redacted), allowed or refused, why. Read-only.",
    props: { id: idProp, limit: { type: "integer", description: "how many (default 30)" } }, positional: ["id"],
    run: (db, a) => {
      ensureIdentities(db);
      const rows = db.query<any, [string | null, string | null, number]>("SELECT * FROM identity_uses WHERE (? IS NULL OR identity = ?) ORDER BY id DESC LIMIT ?").all(a.id ?? null, a.id ?? null, Number(a.limit ?? 30));
      return { uses: rows, compact: rows.length ? rows.map((u) => `  ${day(u.at)} ${u.identity.padEnd(22)} ${(u.pane || u.actor).padEnd(16)} ${u.decision.padEnd(8)} ${u.command.slice(0, 60)}${u.why ? ` (${u.why})` : ""}`).join("\n") : "no uses" };
    },
  },
  {
    name: "identity.lease", tool: "identity_lease", write: true,
    summary: "Hold a seat on an identity (or the first healthy one with a free seat in --pool) for --hours, through the resources ledger: the owner, or a holder with a live grant on it. Refused when no healthy seat is free.",
    props: { id: idProp, pool: { type: "string", description: "a pool tag instead of one identity" }, for: { type: "string", description: "the holder (the owner only; agents lease for themselves)" }, hours: { type: "integer", description: "the lease (default resources.default_lease_h)" }, reason: { type: "string", description: "why (shown on the page)" } },
    required: ["reason"], positional: ["id"],
    run: (db, a, ctx) => leaseIdentity(db, ctx, { id: a.id ? String(a.id) : undefined, pool: a.pool, holder: a.for, hours: a.hours, reason: String(a.reason ?? "") }),
  },
  {
    name: "identity.release", tool: "identity_release", write: true, summary: "Release an identity lease (its holder or the owner).",
    props: { lease: { type: "integer", description: "the lease's number" }, reason }, required: ["lease"], positional: ["lease"], run: (db, a, ctx) => releaseLease(db, ctx, Number(a.lease)),
  },
  {
    name: "identity.need", tool: "identity_need", write: true,
    summary: "Declare that an item's work needs an identity of a provider (optionally one handle or a pool); placement and the page use it. --clear removes it.",
    props: { item: { type: "integer", description: "the item" }, provider: { type: "string", description: PROVIDERS.join(" | ") }, handle: { type: "string", description: "one account" }, pool: { type: "string", description: "a pool" }, clear: { type: "boolean", description: "remove the need" }, reason },
    required: ["item", "provider"], positional: ["item", "provider"],
    run: (db, a, ctx) => needIdentity(db, ctx, Number(a.item), String(a.provider), { handle: a.handle, pool: a.pool, clear: !!a.clear }),
  },
  {
    name: "identity.import", tool: "identity_import", write: true,
    summary: "Propose identities from today's setup (the shared gh config's accounts, ssh aliases for git hosts, the default Claude and Codex homes): prints the lines for the owner to type. It never logs in and never reads a credential.",
    props: { dry_run: { type: "boolean", description: "always on: it only proposes" } },
    run: async (db) => { const p = await importProposals(db); return { proposals: p, compact: p.length ? p.map((x) => `${x.line}\n    ${x.why}`).join("\n") : "nothing new to propose" }; },
  },
];

export async function handle(): Promise<Response | null> { return null; }
