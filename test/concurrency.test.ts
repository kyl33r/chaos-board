// Several CLI processes opening one database at once (agents do): none may fail with "database is
// locked". The busy timeout has to be set before the switch to WAL, which takes a lock of its own.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const dir = mkdtempSync(`${tmpdir()}/chaos-conc-`);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("parallel CLI calls on one database all succeed", async () => {
  const env = { ...process.env, CHAOS_DB: `${dir}/c.db`, CHAOS_CONFIG: "/nonexistent" };
  const run = (args: string[]) => Bun.spawn(["bun", `${import.meta.dir}/../cli.ts`, ...args, "--json"], { env, stdout: "ignore", stderr: "pipe" });
  expect(Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, "focus", "--json"], { env }).exitCode).toBe(0); // an existing board (a fresh one racing its own creation is a TODO)
  const errs: string[] = [];
  for (let round = 0; round < 4; round++) {
    const ps = [run(["goals"]), run(["focus"]), run(["game", "status"]), run(["tag", "list"])];
    for (const p of ps) if ((await p.exited) !== 0) errs.push(await new Response(p.stderr).text());
  }
  expect(errs).toEqual([]);
}, 60_000);
