// chaos service install | uninstall | status | logs (docs/service.md): keep the live board running under the
// OS's own service manager, so it outlives the shell or agent session that started it.
//   macOS  a per-user LaunchAgent (~/Library/LaunchAgents/<LABEL>.plist) with KeepAlive and RunAtLoad
//   Linux  a systemd --user unit (~/.config/systemd/user/<UNIT>) with Restart=always, enabled at login
// Both run this checkout's own `cli.ts serve --port N` with the bun on PATH, log to the same serve.log as
// `chaos up` (next to the database), and carry CHAOS_DB, the board's other path settings that are set
// (SERVICE_ENV) and PATH, nothing else (never a secret, never a pane identity).
// Installing and removing are the owner's, at a terminal; --dry-run prints the file and the commands.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname } from "node:path";
import { BoardError } from "./store";
import { DB_PATH } from "./config";

export const LABEL = "dev.chaos-board.serve";
export const UNIT = "chaos-board.service";
/** The names the Schedules page sees for the service: the launchd label, the unit without .service. */
export const SERVICE_NAMES = [LABEL, UNIT.replace(/\.service$/, "")];
/** Is this process the installed service (launchd names it in XPC_SERVICE_NAME; systemd sets INVOCATION_ID for its units)? */
export const underService = (env: Record<string, string | undefined> = process.env) => env.XPC_SERVICE_NAME === LABEL || !!env.INVOCATION_ID;

export type Kind = "launchd" | "systemd";

export interface Deps {
  platform: NodeJS.Platform;
  home: string;
  uid: number;
  run: (argv: string[]) => { code: number; out: string; err: string };
  exists: (p: string) => boolean;
  read: (p: string) => string;
  write: (p: string, text: string) => void;
  remove: (p: string) => void;
  /** Stop a board server this command didn't start (a bare `chaos up` one) so the service can take the port. */
  stopBare: (port: number) => Promise<unknown>;
}

export const deps: Deps = {
  platform: process.platform,
  home: homedir(),
  uid: process.getuid?.() ?? 0,
  run: (argv) => { const p = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe", timeout: 15_000 }); return { code: p.exitCode ?? 1, out: p.stdout.toString(), err: p.stderr.toString() }; },
  exists: existsSync,
  read: (p) => readFileSync(p, "utf8"),
  write: (p, text) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); },
  remove: (p) => rmSync(p, { force: true }),
  stopBare: async (port) => (await import("./up")).down(port),
};

export function kindOf(d: Deps = deps): Kind | null {
  return d.platform === "darwin" ? "launchd" : d.platform === "linux" ? "systemd" : null;
}

function need(d: Deps): Kind {
  const k = kindOf(d);
  if (!k) throw new BoardError(`no service manager for ${d.platform}: only macOS (launchd) and Linux (systemd --user)`, "invalid", "run chaos up --watch in a pane of its own instead");
  return k;
}

export function fileOf(d: Deps = deps): string | null {
  const k = kindOf(d);
  return k === "launchd" ? `${d.home}/Library/LaunchAgents/${LABEL}.plist` : k === "systemd" ? `${d.home}/.config/systemd/user/${UNIT}` : null;
}

// ---- what runs ----

export interface Spec { port: number; bun: string; cli: string; root: string; log: string; env: Record<string, string> }

/**
 * The board's path settings a wrapper script may set (bin/chaos sets CHAOS_DB, CHAOS_OPS_DIR, CHAOS_CONFIG):
 * the service carries the ones set, so it serves the same board. Never CHAOS_PANE (an identity),
 * CHAOS_PARENT_PID (it would tie the server to this command), CHAOS_NOW or CHAOS_PORT.
 */
export const SERVICE_ENV = ["CHAOS_OPS_DIR", "CHAOS_CONFIG", "CHAOS_DATA_DIR", "CHAOS_MEDIA_DIR", "CHAOS_CLAUDE_DIR", "CHAOS_CLAUDE_SETTINGS", "CHAOS_PERMISSIONS_FILE", "CHAOS_GAME_FILE", "CHAOS_MASTER_SURFACE"];

/** The service's environment: CHAOS_DB, the SERVICE_ENV names that are set, PATH last (pure). */
export function serviceEnv(from: Record<string, string | undefined>, db: string): Record<string, string> {
  const out: Record<string, string> = { CHAOS_DB: db };
  for (const k of SERVICE_ENV) if (from[k]) out[k] = from[k]!;
  out.PATH = from.PATH || "/usr/bin:/bin";
  return out;
}

/** This checkout's serve command, the bun on PATH (a stable link, not a versioned install dir), and where it logs. */
export async function specFor(port: number): Promise<Spec> {
  const { logPath } = await import("./up");
  return { port, bun: Bun.which("bun") ?? process.execPath, cli: `${import.meta.dir}/cli.ts`, root: import.meta.dir, log: logPath(), env: serviceEnv(process.env, DB_PATH) };
}

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function plist(s: Spec): string {
  const str = (v: string | number) => `<string>${xml(String(v))}</string>`;
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  ${str(LABEL)}
  <key>ProgramArguments</key>
  <array>
    ${[s.bun, s.cli, "serve", "--port", s.port].map(str).join("\n    ")}
  </array>
  <key>WorkingDirectory</key>
  ${str(s.root)}
  <key>EnvironmentVariables</key>
  <dict>
    ${Object.entries(s.env).map(([k, v]) => `<key>${k}</key>\n    ${str(v)}`).join("\n    ")}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  ${str(s.log)}
  <key>StandardErrorPath</key>
  ${str(s.log)}
</dict>
</plist>
`;
}

export function unit(s: Spec): string {
  const q = (v: string) => (/[\s"\\]/.test(v) ? `"${v.replace(/(["\\])/g, "\\$1")}"` : v);
  return `[Unit]
Description=Chaos Board: the live board server
After=network.target

[Service]
ExecStart=${[s.bun, s.cli, "serve", "--port", String(s.port)].map(q).join(" ")}
WorkingDirectory=${s.root}
${Object.entries(s.env).map(([k, v]) => `Environment=${q(`${k}=${v}`)}`).join("\n")}
Restart=always
RestartSec=5
StandardOutput=append:${s.log}
StandardError=append:${s.log}

[Install]
WantedBy=default.target
`;
}

export const render = (s: Spec, k: Kind) => (k === "launchd" ? plist(s) : unit(s));

// ---- the commands each step runs ----

const target = (d: Deps) => `gui/${d.uid}`;
export function commands(d: Deps, step: "load" | "unload" | "restart"): string[][] {
  const file = fileOf(d)!;
  if (need(d) === "launchd")
    return { load: [["launchctl", "bootstrap", target(d), file]], unload: [["launchctl", "bootout", `${target(d)}/${LABEL}`]], restart: [["launchctl", "kickstart", "-k", `${target(d)}/${LABEL}`]] }[step];
  return {
    load: [["systemctl", "--user", "daemon-reload"], ["systemctl", "--user", "enable", "--now", UNIT]],
    unload: [["systemctl", "--user", "disable", "--now", UNIT]],
    restart: [["systemctl", "--user", "restart", UNIT]],
  }[step];
}

const line = (argv: string[]) => argv.map((a) => (/\s/.test(a) ? `'${a}'` : a)).join(" ");

function runAll(d: Deps, cmds: string[][], tolerate = false) {
  for (const c of cmds) {
    const r = d.run(c);
    if (r.code !== 0 && !tolerate) throw new BoardError(`${line(c)} failed (exit ${r.code}): ${(r.err || r.out).trim().split("\n")[0] || "no message"}`, "conflict", "chaos service status shows what's loaded; chaos service logs shows the server's log");
  }
}

// ---- state ----

export interface State { kind: Kind | null; file: string | null; installed: boolean; loaded: boolean; running: boolean; pid: number | null; port: number | null; last_exit: number | null }

/** The port the installed file serves on (null with no file). */
export function installedPort(d: Deps = deps): number | null {
  const f = fileOf(d);
  if (!f || !d.exists(f)) return null;
  const t = d.read(f);
  const m = /--port<\/string>\s*<string>(\d+)</.exec(t) ?? /--port\s+(\d+)/.exec(t);
  return m ? Number(m[1]) : null;
}

/** launchctl print → loaded, running, pid, last exit (pure: the tests feed it text). */
export function parseLaunchctl(code: number, out: string) {
  if (code !== 0) return { loaded: false, running: false, pid: null, last_exit: null };
  const pid = /^\s*pid = (\d+)/m.exec(out)?.[1];
  const exit = /last exit code = (-?\d+)/.exec(out)?.[1];
  return { loaded: true, running: /^\s*state = running/m.test(out), pid: pid ? Number(pid) : null, last_exit: exit === undefined ? null : Number(exit) };
}

/** systemctl --user show … → loaded, running, pid, last exit (pure). */
export function parseSystemctl(code: number, out: string) {
  const v = Object.fromEntries(out.split("\n").filter((l) => l.includes("=")).map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1).trim()]));
  if (code !== 0 || v.LoadState !== "loaded") return { loaded: false, running: false, pid: null, last_exit: null };
  const pid = Number(v.MainPID || 0);
  return { loaded: true, running: v.ActiveState === "active", pid: pid || null, last_exit: v.ExecMainStatus === undefined || v.ExecMainStatus === "" ? null : Number(v.ExecMainStatus) };
}

export function state(d: Deps = deps): State {
  const kind = kindOf(d), file = fileOf(d);
  const installed = !!file && d.exists(file);
  const base = { kind, file, installed, port: installedPort(d) };
  if (kind === "launchd") { const r = d.run(["launchctl", "print", `${target(d)}/${LABEL}`]); return { ...base, ...parseLaunchctl(r.code, r.out) }; }
  if (kind === "systemd") { const r = d.run(["systemctl", "--user", "show", UNIT, "-p", "LoadState", "-p", "ActiveState", "-p", "MainPID", "-p", "ExecMainStatus"]); return { ...base, ...parseSystemctl(r.code, r.out) }; }
  return { ...base, loaded: false, running: false, pid: null, last_exit: null };
}

// ---- install, uninstall, restart ----

export interface Plan { kind: Kind; file: string; text: string; commands: string[] }
const LOAD_RETRY_MS = 500;

/** Write the file and load it. Dry run: the file and the commands, nothing written or run. */
export async function install(spec: Spec, o: { dryRun?: boolean } = {}, d: Deps = deps): Promise<Plan & { done: boolean }> {
  const kind = need(d), file = fileOf(d)!, text = render(spec, kind);
  const loaded = state(d).loaded;
  const cmds = [...(loaded ? commands(d, "unload") : []), ...commands(d, "load")];
  const plan = { kind, file, text, commands: cmds.map(line) };
  if (o.dryRun) return { ...plan, done: false };
  if (loaded) runAll(d, commands(d, "unload"), true); // a reinstall: the old job goes first, or it restarts the old server
  await d.stopBare(spec.port); // a bare `chaos up` server holds the port
  d.write(file, text);
  // launchd can refuse a bootstrap for a moment right after a bootout ("Input/output error"): try again.
  for (let i = 0; ; i++) {
    try { runAll(d, commands(d, "load")); break; }
    catch (e) { if (i >= 2) throw e; await Bun.sleep(LOAD_RETRY_MS); }
  }
  return { ...plan, done: true };
}

/** Unload and remove the file. The board stops; `chaos up` starts a bare one again. */
export function uninstall(o: { dryRun?: boolean } = {}, d: Deps = deps): { file: string; commands: string[]; removed: boolean } {
  need(d);
  const file = fileOf(d)!, s = state(d);
  const cmds = [...(s.loaded ? commands(d, "unload") : []), ...(kindOf(d) === "systemd" && s.installed ? [["systemctl", "--user", "daemon-reload"]] : [])];
  const out = { file, commands: [...cmds.map(line), ...(s.installed ? [`rm ${file}`] : [])], removed: false };
  if (o.dryRun || (!s.installed && !s.loaded)) return out;
  if (s.loaded) runAll(d, commands(d, "unload"), true);
  d.remove(file);
  if (kindOf(d) === "systemd") runAll(d, [["systemctl", "--user", "daemon-reload"]], true);
  return { ...out, removed: true };
}

/** Restart the service's server now (launchctl kickstart -k, systemctl --user restart); load it if it isn't. */
export function restart(d: Deps = deps) { runAll(d, commands(d, state(d).loaded ? "restart" : "load")); }

/**
 * Restart the board on a port: through the service when one is installed for that port (a bare restart would
 * race the service for the port), else stop and start it as a process. It returns once the board answers on
 * the code on disk, or throws. chaos update and chaos up both come through here.
 */
export interface RestartDeps {
  installedPort: () => number | null;
  kick: () => void;
  bare: () => Promise<void>;
  health: () => Promise<{ version?: string } | null>;
  code: () => string;
  tries?: number;
  sleepMs?: number;
}
export async function restartBoard(port: number, r?: Partial<RestartDeps>): Promise<"service" | "process"> {
  const u = await import("./up");
  const { codeVersion } = await import("./version");
  const x: RestartDeps = {
    installedPort: () => installedPort(), kick: () => restart(),
    bare: async () => { await u.down(port); await u.up(port, { quiet: true }); },
    health: () => u.health(port, 500), code: codeVersion, ...r,
  };
  if (x.installedPort() !== port) { await x.bare(); return "process"; }
  x.kick();
  const tries = x.tries ?? 100, code = x.code();
  for (let i = 0; i < tries; i++) {
    await Bun.sleep(x.sleepMs ?? 150);
    if ((await x.health())?.version === code) return "service";
  }
  throw new Error(`the service (${LABEL}) didn't answer on port ${port} with the code on disk; see ${u.logPath()}`);
}

// ---- logs ----

/** The last n lines of the server's log. */
export async function logs(n = 50, d: Deps = deps): Promise<{ log: string; lines: string[] }> {
  const { logPath } = await import("./up");
  const log = logPath();
  if (!d.exists(log)) return { log, lines: [] };
  const all = d.read(log).split("\n");
  if (all.at(-1) === "") all.pop();
  return { log, lines: all.slice(-Math.max(1, n)) };
}

// ---- words ----

export function statusLines(s: State, answering: { pid?: number } | null): string[] {
  if (!s.kind) return [`service: none (${deps.platform} has no supported service manager)`];
  const name = s.kind === "launchd" ? LABEL : UNIT;
  if (!s.installed && !s.loaded) return [`service: not installed (${name})`, "install: chaos service install   (the owner, at a terminal; --dry-run shows the file)"];
  const parts = [
    s.installed ? "installed" : "loaded, file missing",
    s.running ? "running" : s.loaded ? "not running" : "not loaded",
    s.pid ? `pid ${s.pid}` : "",
    s.port ? `port ${s.port}` : "",
    s.last_exit != null ? `last exit ${s.last_exit}` : "",
    s.port ? (answering ? "answering" : "not answering") : "",
  ].filter(Boolean);
  return [`service: ${parts.join(" · ")}`, `${s.kind}: ${name} · ${s.file}`];
}
