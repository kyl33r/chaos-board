// Every date the board prints is local time; it stores UTC epoch seconds. Run in a zone 14 h ahead of UTC,
// where a row written at 15:00 UTC on the 27th is already the 28th.
import { afterAll, expect, test } from "bun:test";
import { run, tempBoard } from "./helpers";

const board = tempBoard();
const env = { ...board.env, TZ: "Pacific/Kiritimati" };
afterAll(() => board.cleanup());

test("a ledger row shows its local date; --at without a zone is local; the stored time stays UTC", async () => {
  const utc = await run(env, ["decide", "ship it", "--project", "demo", "--kind", "decision", "--basis", "judgment", "--recommended", "ship", "--chosen", "shipped", "--at", "2026-12-27T15:00:00Z", "--json"]);
  expect(utc.out.decision.at).toBe(Date.UTC(2026, 11, 27, 15) / 1000);
  const local = await run(env, ["decide", "local day", "--project", "demo", "--kind", "decision", "--basis", "judgment", "--recommended", "ship", "--chosen", "shipped", "--at", "2026-12-28", "--json"]);
  expect(local.out.decision.at).toBe(Date.UTC(2026, 11, 27, 10) / 1000); // local midnight on the 28th is 10:00 UTC on the 27th
  const lines = (await run(env, ["decisions"])).stdout;
  expect(lines).toMatch(/D1 +2026-12-28 /);
  expect(lines).toMatch(/D2 +2026-12-28 /);
});
