// chaos up / down / status: run the board from anywhere, idempotently.
//   up      healthy already? print the URL. Else stop stale board servers on the port, start `serve`
//           detached (log in <data dir>/logs/serve.log), wait for /api/health, print the URL.
//           --open opens it (a cmux browser pane inside cmux, else the default browser).
//           --watch stays in the foreground and restarts the server whenever it stops answering:
//           run it in its own cmux pane (cmux's socket only accepts processes started inside cmux).
//           With the board's OS service installed (chaos service, service.ts), up restarts that instead
//           of starting a second server that would race it for the port.
//   down    stop the board servers on the port.
//   status  health, pid, port, database, log, uptime, and whether it can drive cmux.
import { existsSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DEFAULTS } from "./defaults";
import { codeVersion, RELEASE, SCHEMA } from "./version";
import { CONFIG, DB_PATH } from "./config";

const SH_TIMEOUT_MS = 5_000;
const sh = (cmd: string[]) => { const p = Bun.spawnSync(cmd, { stdout: "pipe", stderr: "ignore", timeout: SH_TIMEOUT_MS }); return p.exitCode === 0 ? p.stdout.toString() : ""; };
const host = () => (CONFIG.bind === "0.0.0.0" ? DEFAULTS.bind : CONFIG.bind); // a wildcard bind is reached on the loopback
export const urlOf = (port: number) => `http://${host()}:${port}/`;
// The log sits next to the database (CHAOS_DB), whatever the data folder is.
export const logPath = () => `${dirname(DB_PATH)}/logs/serve.log`;

export interface Health { ok: boolean; product?: string; pid?: number; port?: number; db?: string; started_at?: number; version?: string; release?: string; label?: string; schema?: number; cmux?: boolean | null }

export async function health(port: number, timeoutMs = 1500): Promise<Health | null> {
  try {
    const r = await fetch(`${urlOf(port)}api/health`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    const j = (await r.json()) as Health;
    return j.ok ? j : null;
  } catch { return null; }
}

/** Board servers (this cli.ts, any `serve`) listening on the port; other programs are never touched. */
export function boardServersOn(port: number): number[] {
  const pids = sh(["lsof", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]).split("\n").map(Number).filter(Boolean);
  return pids.filter((pid) => /cli\.ts serve\b/.test(sh(["ps", "-o", "command=", "-p", String(pid)])));
}

export async function down(port: number) {
  const pids = boardServersOn(port);
  for (const pid of pids) try { process.kill(pid, "SIGCONT"); process.kill(pid, "SIGTERM"); } catch {} // a stopped server can't take SIGTERM
  for (let i = 0; i < 30 && boardServersOn(port).length; i++) await Bun.sleep(100);
  for (const pid of boardServersOn(port)) try { process.kill(pid, "SIGKILL"); } catch {}
  return pids;
}

function start(port: number) {
  mkdirSync(dirname(logPath()), { recursive: true });
  const fd = openSync(logPath(), "a");
  const env = { ...process.env, CHAOS_DB: DB_PATH };
  delete (env as Record<string, string | undefined>).CHAOS_PARENT_PID; // detached: outlives this command
  const p = Bun.spawn(["bun", `${import.meta.dir}/cli.ts`, "serve", "--port", String(port)], { env, stdout: fd, stderr: fd, stdin: "ignore" });
  p.unref();
  return p.pid;
}

async function openUrl(url: string) {
  const inCmux = !!(process.env.CMUX_SOCKET_PATH || process.env.CMUX_WORKSPACE_ID);
  if (inCmux && Bun.spawnSync(["cmux", "browser", "open", url], { stdout: "ignore", stderr: "ignore" }).exitCode === 0) return "cmux browser";
  Bun.spawnSync(["/usr/bin/open", url]);
  return "default browser";
}

export async function up(port: number, o: { open?: boolean; quiet?: boolean } = {}) {
  const say = (s: string) => o.quiet || console.log(s);
  const h = await health(port);
  const disk = codeVersion();
  // Up and running the code on disk: nothing to do. Up but older code: restart it (a server runs the
  // code it started with; CLI calls are fresh processes, so they can look right while the board isn't).
  const old = !!h && h.version !== disk;
  if (h && !old) {
    say(`${urlOf(port)}  (already up: pid ${h.pid}${h.cmux === false ? "; it can't drive cmux: start it from a cmux pane" : ""})`);
  } else if ((await import("./service")).installedPort() === port) {
    if (old) say(`restarting: the board (pid ${h!.pid}) runs code ${h!.version ?? "from before versions"}, the files are ${disk}`);
    const { restartBoard, LABEL } = await import("./service");
    await restartBoard(port);
    const now = await health(port);
    say(`${urlOf(port)}  (restarted by the service ${LABEL}: pid ${now?.pid ?? "?"}, log ${logPath()})`);
  } else {
    const stale = await down(port);
    if (old) say(`restarting: the board (pid ${h!.pid}) runs code ${h!.version ?? "from before versions"}, the files are ${disk}`);
    else if (stale.length) say(`stopped stale board server${stale.length > 1 ? "s" : ""} on port ${port}: ${stale.join(", ")}`);
    const busy = sh(["lsof", "-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-t"]).trim();
    if (busy) throw new Error(`port ${port} is held by another program (pid ${busy.split("\n").join(", ")}), not a board server: free it, or pass --port`);
    const pid = start(port);
    let ok: Health | null = null;
    for (let i = 0; i < 100 && !ok; i++) { await Bun.sleep(150); ok = await health(port, 500); }
    if (!ok) throw new Error(`the board didn't answer on port ${port} within 15 s (pid ${pid}); see ${logPath()}`);
    say(`${urlOf(port)}  (started: pid ${ok.pid}, log ${logPath()})`);
  }
  if (o.open) say(`opened in the ${await openUrl(urlOf(port))}`);
}

export async function status(port: number) {
  const h = await health(port);
  const up_ = h?.started_at ? Math.floor(Date.now() / 1000) - h.started_at : 0;
  return {
    up: !!h, url: urlOf(port), port, pid: h?.pid ?? null, db: h?.db ?? DB_PATH, log: logPath(), log_exists: existsSync(logPath()),
    uptime_s: h ? up_ : null, cmux: h?.cmux ?? null, stale_servers: h ? [] : boardServersOn(port),
    version: h?.version ?? null, disk_version: codeVersion(), current: !!h && h.version === codeVersion(),
    release: RELEASE, schema: SCHEMA, running_release: h?.release ?? null, running_label: h?.label ?? null,
  };
}

/** chaos up --watch: keep the board up, checking every few seconds (run it in its own cmux pane). */
const WATCH_EVERY_MS = 5_000, WATCH_TIMEOUT_MS = 3_000;
export async function watch(port: number, everyMs = WATCH_EVERY_MS) {
  await up(port);
  for (;;) {
    await Bun.sleep(everyMs);
    const h = await health(port, WATCH_TIMEOUT_MS);
    if (!h || h.version !== codeVersion()) {
      console.log(`${new Date().toISOString()} ${h ? "the code changed" : `board not answering on ${port}`}: restarting`);
      try { await up(port); } catch (e) { console.error(String((e as Error).message)); }
    }
  }
}
