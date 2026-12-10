// Test harness: every test file gets its own throwaway DB under <repo>/tmp, a config path that
// doesn't exist, and an environment with no pane identity (so nothing reaches cmux).
import { mkdirSync, rmSync } from "node:fs";

export const ROOT = `${import.meta.dir}/..`;
export const CLI = `${ROOT}/cli.ts`;

export function tempBoard() {
  const dir = `${ROOT}/tmp/test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  mkdirSync(dir, { recursive: true });
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env))
    if (v !== undefined && !/^(CMUX_|OM_PANE$|FOCUS_|CHAOS_|BOARD_DB$)/.test(k)) env[k] = v;
  Object.assign(env, { CHAOS_DB: `${dir}/board.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir });
  return { dir, env, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export interface Run { code: number; out: any; stdout: string; stderr: string }

/** Run the CLI; `out` is the parsed stdout when it is JSON. */
export async function run(env: Record<string, string>, args: string[], opts: { stdin?: string; pane?: string } = {}): Promise<Run> {
  const p = Bun.spawn(["bun", CLI, ...args], {
    env: opts.pane ? { ...env, OM_PANE: opts.pane } : env,
    stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  let out: any = null;
  try {
    out = JSON.parse(stdout);
  } catch {}
  return { code, out, stdout, stderr };
}
