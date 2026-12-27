// --help on any command prints its help and changes nothing: no update, no server started or stopped, no
// write, not even a database file created.
import { afterAll, expect, test } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { run, tempBoard } from "./helpers";

const board = tempBoard();
afterAll(() => board.cleanup());

const WRITES: [string[], string][] = [
  [["update"], "update"],
  [["up"], "up"],
  [["down"], "down"],
  [["serve"], "serve"],
  [["import"], "import"],
  [["seed"], "seed"],
  [["docs"], "docs"],
  [["version", "next"], "version next"],
  [["storage", "clean"], "storage clean"],
  [["ops", "run", "app-pin"], "ops run"],
  [["ops", "grant", "app-pin"], "ops grant"],
  [["resources", "memory", "apply"], "resources"],
  [["perms", "allow", "item done *"], "perms allow"],
  [["perms", "allow", "--external", "git push origin HEAD:main"], "perms allow"],
  [["secrets", "set", "X"], "secrets set"],
  [["secrets", "run", "X"], "secrets run"],
  [["identity", "run", "github/alt"], "identity run"],
  [["identity", "login", "github"], "identity login"],
  [["decide", "Launch the beta"], "decide"],
  [["decide", "grant", "full-autonomy"], "decide grant"],
  [["decide", "import", "ledger.tsv"], "decide import"],
  [["item", "add", "Roadmap", "x"], "item add"],
  [["item", "purge", "1"], "item purge"],
  [["table", "delete", "Roadmap"], "table delete"],
  [["focus", "close"], "focus close"],
  [["settings", "set", "board.view", "list"], "settings set"],
];

test.each(WRITES)("%p --help prints help, exits 0 and writes nothing", async (args, words) => {
  for (const flag of ["--help", "-h"]) {
    const r = await run(board.env, [...args, flag]);
    expect(r.stderr).toBe("");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain(words);
  }
  expect(existsSync(board.env.CHAOS_DB)).toBe(false);
  expect(readdirSync(board.dir)).toEqual([]);
});

test("an unknown command's --help still fails, and words after -- belong to the child", async () => {
  expect((await run(board.env, ["nosuchgroup", "--help"])).code).toBe(2);
  const r = await run(board.env, ["secrets", "run", "NOPE", "--", "echo", "--help"]);
  expect(r.stdout).not.toContain("secrets run NAME");
});
