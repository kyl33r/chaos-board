// Session hosts (docs/pane-move.md): where a moved pane's agent session runs on another machine, behind one small
// interface, so the move flow, delivery and `chaos move attach` never name tmux. tmux is the first host; the doc's table
// says which others fit and what each lacks. A machine's host is the setting machines.session_host (default tmux).
import type { Database } from "bun:sqlite";
import { CONFIG } from "./config";
import { DEFAULTS } from "./defaults";
import { getSetting } from "./settings";
import { hostArgv } from "./compute";

export interface Out { code: number; out: string; err: string }

/** A machine the board reaches over ssh: run a bash script there (stdin optional), or the argv for a terminal there. */
export interface Remote {
  machine: string;
  target: string;
  run(script: string, stdin?: Blob | string): Promise<Out>;
  /** The local argv that runs a command on the machine with a terminal (an attach). */
  terminal(command: string): string[];
}

/** A started session: which host runs it, on which machine, under which name there. */
export interface Handle { host: string; machine: string; id: string }

export interface SessionHost {
  id: string;
  /** A script whose exit 0 means the host is installed on the machine. */
  installed: string;
  start(o: { name: string; cwd: string; command: string }): Promise<Handle>;
  /** The local argv that opens the session in a terminal (what the cmux tab and `chaos move attach` run). */
  attachCommand(h: Handle): string[];
  /** Paste text into the session's composer and submit it (move briefs, Approve, queued replies). */
  send(h: Handle, text: string): Promise<boolean>;
  alive(h: Handle): Promise<boolean>;
  /** The session's last lines: only for the owner's `chaos move status --tail`; the board never reads it itself. */
  tail(h: Handle, lines: number): Promise<string>;
  stop(h: Handle): Promise<void>;
  /** Run a short shell command where the session will run (its login context), and give back its output. */
  inContext(command: string): Promise<Out>;
}

export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const withPath = (script: string) => `export PATH="${DEFAULTS.remotePath}:$PATH"; ${script}`;

/** The default ssh argv for a move when compute.host_probe isn't set. */
const SSH = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=8"];

export function sshRemote(machine: string, target: string, probe: string[] | null = CONFIG.hostProbe): Remote {
  const base = probe?.length ? probe : SSH;
  return {
    machine, target,
    async run(script, stdin) {
      const argv = hostArgv(base, target, `bash -c ${shq(withPath(script))}`);
      const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: stdin == null ? "ignore" : typeof stdin === "string" ? new Blob([stdin]) : stdin });
      const t = setTimeout(() => p.kill(), 300_000);
      try {
        const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
        return { code, out, err };
      } finally { clearTimeout(t); }
    },
    terminal: (command) => ["ssh", "-t", target, withPath(command)],
  };
}

/** The machine → ssh target map (compute.host_ssh) as remotes. */
export function machines(): Record<string, string> { return (CONFIG.hostSsh ?? {}) as Record<string, string>; }

export function tmuxHost(r: Remote): SessionHost {
  const t = (h: Handle) => shq(h.id);
  return {
    id: "tmux",
    installed: "command -v tmux >/dev/null",
    async start(o) {
      const h: Handle = { host: "tmux", machine: r.machine, id: o.name };
      const res = await r.run(`tmux new-session -d -s ${shq(o.name)} -c ${shq(o.cwd)} ${shq(withPath(o.command))}`);
      if (res.code !== 0) throw new Error(`tmux new-session failed: ${(res.err || res.out).trim().split("\n")[0] || `exit ${res.code}`}`);
      return h;
    },
    attachCommand: (h) => r.terminal(`exec tmux attach -t ${t(h)}`),
    // paste-buffer -p pastes as a bracketed paste, so newlines stay in the composer; then Enter submits it.
    async send(h, text) {
      const b = shq(`chaos-${h.id}`);
      const res = await r.run(`tmux load-buffer -b ${b} - && tmux paste-buffer -p -d -b ${b} -t ${t(h)} && sleep 0.3 && tmux send-keys -t ${t(h)} Enter`, text);
      return res.code === 0;
    },
    alive: async (h) => (await r.run(`tmux has-session -t ${t(h)}`)).code === 0,
    tail: async (h, lines) => (await r.run(`tmux capture-pane -p -t ${t(h)} -S -${Math.max(1, Math.min(500, lines | 0))}`)).out,
    async stop(h) { await r.run(`tmux kill-session -t ${t(h)}`); },
    // A throwaway session runs the command, so it sees what the real session will (its login, its PATH).
    inContext(command) {
      const s = `chaos-probe-${Math.random().toString(36).slice(2, 8)}`, f = `/tmp/${s}`;
      return r.run([
        `tmux new-session -d -s ${s} ${shq(withPath(`(${command}) > ${f}.out 2>&1; echo $? > ${f}.code`))}`,
        `for i in $(seq 1 40); do [ -f ${f}.code ] && break; sleep 0.5; done`,
        `tmux kill-session -t ${s} 2>/dev/null; cat ${f}.out 2>/dev/null; c=$(cat ${f}.code 2>/dev/null || echo 124); rm -f ${f}.out ${f}.code; exit $c`,
      ].join("\n"));
    },
  };
}

export const HOSTS: Record<string, (r: Remote) => SessionHost> = { tmux: tmuxHost };

/** The session host a machine uses (machines.session_host; default tmux). */
export function hostFor(db: Database, r: Remote): SessionHost {
  const id = (getSetting(db, "machines.session_host") as Record<string, string>)[r.machine] ?? "tmux";
  const make = HOSTS[id];
  if (!make) throw new Error(`machines.session_host names "${id}" for ${r.machine}, which isn't a session host (${Object.keys(HOSTS).join(", ")})`);
  return make(r);
}
