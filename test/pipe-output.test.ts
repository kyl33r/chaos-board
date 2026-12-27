// Large --json output reaches a pipe whole: `chaos focus --json | wc -c` once stopped at 64 KB.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { CLI, run, tempBoard } from "./helpers";

const board = tempBoard();
afterAll(() => board.cleanup());

beforeAll(async () => {
  const rows = Array.from({ length: 300 }, (_, i) => JSON.stringify({ table: "Work", title: `item ${i} ${"x".repeat(700)}` })).join("\n");
  expect((await run(board.env, ["item", "add", "--json", "-"], { stdin: rows })).code).toBe(0);
});

const piped = async (tail: string) => {
  const p = Bun.spawn(["sh", "-c", `bun "${CLI}" focus --json | ${tail}`], { env: board.env, stdout: "pipe", stderr: "pipe" });
  const [out, code] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  return { out, code };
};

test("a >200 KB --json result arrives whole through | wc -c and parses through a slow reader", async () => {
  const n = Number((await piped("wc -c")).out.trim());
  expect(n).toBeGreaterThan(200_000);
  const slow = await piped("(sleep 1; cat)");
  expect(slow.out.length).toBe(n);
  const v = JSON.parse(slow.out);
  expect(v.ok).toBe(true);
  expect(v.tables.find((t: any) => t.name === "Work").items.length).toBe(300);
});
