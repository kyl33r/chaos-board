// Both names ship: bin/chaos and bin/board (a link to it) run the same CLI, from the repo or linked into a
// folder on PATH, which is how the README installs them and how the Claude Code hook finds `chaos`.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { ROOT, tempBoard } from "./helpers";

const board = tempBoard();
afterAll(() => board.cleanup());

test("chaos and board, linked into a PATH folder, are the same command", () => {
  const onPath = `${board.dir}/path`;
  mkdirSync(onPath);
  for (const n of ["chaos", "board"]) symlinkSync(`${ROOT}/bin/${n}`, `${onPath}/${n}`);
  const out = ["chaos", "board"].map((n) => {
    const p = Bun.spawnSync([n, "version", "--json"], { env: { ...board.env, PATH: `${onPath}:${board.env.PATH}` }, cwd: "/" });
    expect(p.exitCode).toBe(0);
    return JSON.parse(p.stdout.toString());
  });
  expect(out[0].ok).toBe(true);
  expect(out[1]).toEqual(out[0]);
});
