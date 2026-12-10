// chaos up / status / down on a temp database and a free port (never the live board's).
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const ROOT = `${import.meta.dir}/..`;
const dir = mkdtempSync(`${tmpdir()}/chaos-up-`);
const port = (() => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; })();
const env = { ...process.env, CHAOS_DB: `${dir}/b.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_CLAUDE_DIR: dir };
for (const k of Object.keys(env)) if (/^(CMUX_|OM_PANE$|CHAOS_PARENT_PID$)/.test(k)) delete (env as Record<string, unknown>)[k];
const cli = (...a: string[]) => { const p = Bun.spawnSync(["bun", `${ROOT}/cli.ts`, ...a, "--port", String(port)], { env }); return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() }; };
afterAll(() => { cli("down"); rmSync(dir, { recursive: true, force: true }); });

test("up starts it detached and is idempotent; status reports it; down stops it", async () => {
  const a = cli("up");
  expect(a.code).toBe(0);
  expect(a.out).toMatch(new RegExp(`http://127\\.0\\.0\\.1:${port}/ +\\(started: pid \\d+, log ${dir}/logs/serve\\.log\\)`));
  const h = await (await fetch(`http://127.0.0.1:${port}/api/health`)).json();
  expect(h).toMatchObject({ ok: true, port, db: `${dir}/b.db` });
  const b = cli("up");
  expect(b.out).toMatch(/already up: pid \d+/);
  expect(b.out).toContain(String(h.pid));
  const s = JSON.parse(cli("status", "--json").out);
  expect(s.log).toBe(`${dir}/logs/serve.log`); // next to the database
  expect(s).toMatchObject({ ok: true, up: true, pid: h.pid, port });
  expect(cli("down").out).toContain(`stopped ${h.pid}`);
  expect(JSON.parse(cli("status", "--json").out).up).toBe(false);
}, 30000);

test("without --port, up and status read server.port from the database", async () => {
  const set = Bun.spawnSync(["bun", `${ROOT}/cli.ts`, "settings", "set", "server.port", String(port), "--json"], { env });
  expect(set.exitCode).toBe(0);
  const p = Bun.spawnSync(["bun", `${ROOT}/cli.ts`, "status", "--json"], { env });
  expect(JSON.parse(p.stdout.toString())).toMatchObject({ port, url: `http://127.0.0.1:${port}/` });
});

test("up replaces a stale board server that holds the port but doesn't answer health", async () => {
  // A wedged server: our cli.ts serve on the port, stopped (SIGSTOP), so health times out.
  const p = Bun.spawn(["bun", `${ROOT}/cli.ts`, "serve", "--port", String(port)], { env: { ...env, CHAOS_PARENT_PID: String(process.pid) }, stdout: "ignore", stderr: "ignore" });
  for (let i = 0; i < 60; i++) { try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break; } catch {} await Bun.sleep(100); }
  process.kill(p.pid, "SIGSTOP");
  const a = cli("up");
  expect(a.out).toContain(`stopped stale board server on port ${port}: ${p.pid}`);
  expect(a.out).toContain("(started: pid");
  cli("down");
}, 40000);
