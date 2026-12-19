// Compact reads (brief.ts, docs/short-output.md): one line per item, board brief, board goal, --ids.
// The default outputs of focus, mine and show stay as they were. A throwaway board through the real CLI.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { run, tempBoard } from "./helpers";

const board = tempBoard();
const cli = (args: string[]) => run(board.env, args);
const json = async (args: string[]) => (await run(board.env, [...args, "--json"])).out;
let goal = 0, a = 0, b = 0, c = 0, dep = 0;

beforeAll(async () => {
  const add = async (...words: string[]) => (await json(["item", "add", "Work", ...words])).item.id as number;
  dep = await add("Registry login on the mini");
  a = await add("Real-feed arena migration: move every lane to the vendor posts held once per run and replayed");
  b = await add("Equal lanes");
  c = await add("Pick the model ids");
  goal = (await json(["item", "add", "Work", "Demo 9", "--kind", "goal"])).item.id;
  for (const [id, tag] of [[a, "demo9-p1"], [b, "demo9-p1"], [c, "demo9-p2"]] as const) await json(["item", "tag", String(id), `+${tag}`]);
  for (const id of [a, b, c, dep]) await json(["goal", "link", String(goal), String(id)]);
  await json(["item", "done", String(b), "--evidence", "merged"]);
  await json(["item", "owner", String(a), "arena-events"]);
  await json(["item", "link", String(a), "https://gitlab.example/x/y/-/merge_requests/512"]);
  await json(["item", "update", String(c), "--needs_you", "true", "--note", 'say "use the max tier"']);
  await json(["item", "report", String(a), `blocked by #${dep}: waiting on the registry login`]);
  await run(board.env, ["run", "start", "--item", String(a), "--", "eval", "lanes"]);
});
afterAll(() => board.cleanup());

describe("one line per item", () => {
  test("item show --short: #id state owner | title clipped to 60 | !MR", async () => {
    const r = await cli(["item", "show", String(a), "--short"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toBe(`#${a} unowned arena-events | Real-feed arena migration: move every lane to the vendor po… | !512\n`);
    expect((await cli(["show", String(c), "--short"])).stdout).toBe(`#${c} needs - | Pick the model ids | needs: say "use the max tier"\n`);
  });

  test("focus --tag T --short lists that tag's open items; --ids is the comma list", async () => {
    const s = await cli(["focus", "--tag", "demo9-p1,demo9-p2", "--any", "--short"]);
    expect(s.stdout.trim().split("\n").map((l) => l.split(" ")[0]).sort()).toEqual([`#${a}`, `#${c}`].sort());
    const ids = await cli(["focus", "--tag", "demo9-p1,demo9-p2", "--any", "--ids"]);
    expect(ids.stdout.trim().split(",").map(Number).sort()).toEqual([a, c].sort());
  });

  test("mine --short: the needs-you items, one line each, nothing on stderr", async () => {
    const r = await cli(["mine", "--short"]);
    expect(r.stdout).toBe(`#${c} needs - | Pick the model ids | needs: say "use the max tier"\n`);
    expect(r.stderr).toBe("");
    expect((await cli(["mine", "--ids"])).stdout).toBe(`${c}\n`);
  });
});

describe("board brief <id>", () => {
  test("one screen: state, owner, phase, blocked-by, the last report, MRs, runs, goals", async () => {
    const r = await cli(["brief", String(a)]);
    const lines = r.stdout.trim().split("\n");
    expect(lines[0]).toBe(`#${a} Real-feed arena migration: move every lane to the vendor posts held once per run and replayed`);
    expect(lines[1]).toBe("state unowned · owner arena-events · table Work · phase demo9-p1");
    expect(lines).toContain(`blocked by: #${dep}`);
    expect(lines.find((l) => l.startsWith("last report: "))).toMatch(new RegExp(`ago .+: blocked by #${dep}: waiting on the registry login$`));
    expect(lines).toContain("MRs: !512");
    expect(lines).toContain("runs: 1 open");
    expect(lines).toContain(`goals: #${goal} Demo 9`);
    expect(lines.some((l) => l.startsWith("needs you"))).toBe(false);
    const j = (await json(["brief", String(c)])).brief;
    expect(j).toMatchObject({ id: c, state: "needs", phase: "demo9-p2", needs: 'say "use the max tier"', blocked_by: [], mrs: [], runs: { open: 0 } });
  });
});

describe("board goal <id>", () => {
  test("--short: done of total per phase with the open ids; --ids: the open ids; JSON by default", async () => {
    expect((await cli(["goal", String(goal), "--short"])).stdout).toBe(
      `#${goal} Demo 9 · 1/4 done\ndemo9-p1: 1/2 done · open #${a}\ndemo9-p2: 0/1 done · open #${c}\nno phase: 0/1 done · open #${dep}\n`);
    expect((await cli(["goal", String(goal), "--ids"])).stdout).toBe(`${a},${c},${dep}\n`);
    expect((await json(["goal", String(goal)])).goal).toMatchObject({ id: goal, done: 1, total: 4 });
    expect((await cli(["goal", String(a)])).code).toBe(2);
  });
});

describe("the default outputs don't change", () => {
  test("focus, mine and show without the flags answer as before", async () => {
    const f = await json(["focus"]);
    expect(f).toHaveProperty("tables");
    expect(f).not.toHaveProperty("compact");
    expect(await json(["mine"])).toHaveProperty("entries");
    expect((await json(["show", String(a)])).item.id).toBe(a);
  });
});

describe("a closed needs-you item stops needing you", () => {
  test("after item done it leaves focus --short and mine, and show says needs_you false", async () => {
    await json(["item", "done", String(c), "--evidence", "ids picked"]);
    expect((await cli(["focus", "--tag", "demo9-p2", "--short"])).stdout.trim()).toBe("");
    expect((await cli(["mine", "--ids"])).stdout.trim()).toBe("");
    const shown = (await json(["show", String(c)])).item;
    expect(shown.status).toBe("done");
    expect(shown.needs_you).toBeFalsy();
    expect((await cli(["show", String(c), "--short"])).stdout).toBe(`#${c} done - | Pick the model ids\n`);
  });
});
