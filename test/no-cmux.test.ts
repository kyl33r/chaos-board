// The board runs where cmux isn't installed (a server, CI, another Mac): serve starts and answers.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";

const dir = mkdtempSync(`${tmpdir()}/chaos-nocmux-`);
let server: ReturnType<typeof Bun.spawn> | null = null;
afterAll(() => { server?.kill(); rmSync(dir, { recursive: true, force: true }); });

test("serve starts and answers with no cmux on PATH", async () => {
  mkdirSync(`${dir}/bin`);
  symlinkSync(process.execPath, `${dir}/bin/bun`);
  const port = (() => { const s = Bun.serve({ port: 0, fetch: () => new Response() }); const p = s.port; s.stop(true); return p; })();
  const env = { HOME: dir, PATH: `${dir}/bin:/usr/bin:/bin`, CHAOS_DB: `${dir}/c.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_PARENT_PID: String(process.pid) };
  server = Bun.spawn([process.execPath, `${import.meta.dir}/../cli.ts`, "serve", "--port", String(port)], { env, stdout: "ignore", stderr: "pipe" });
  let ok = false;
  for (let i = 0; i < 60 && !ok; i++) { try { ok = (await fetch(`http://127.0.0.1:${port}/api/state`)).ok; } catch {} if (!ok) await Bun.sleep(100); }
  expect(ok).toBe(true);
}, 20_000);
