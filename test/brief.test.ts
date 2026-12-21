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
      `#${goal} Demo 9 · 1/4 done\nnow: 3 open of 4 · needs you 1 (no pane 1) · 1 run in flight\ndemo9-p1: 1/2 done · open #${a}\ndemo9-p2: 0/1 done · open #${c}\nno phase: 0/1 done · open #${dep}\n`);
    expect((await cli(["goal", String(goal), "--ids"])).stdout).toBe(`${a},${c},${dep}\n`);
    expect((await json(["goal", String(goal)])).goal).toMatchObject({ id: goal, done: 1, total: 4 });
    expect((await cli(["goal", String(a)])).code).toBe(2);
  });
});

describe("a goal's live counts", () => {
  test("an umbrella goal counts its phases' items too, unlinked ones included; the counts follow the board", async () => {
    const extra = (await json(["item", "add", "Work", "Merge the preflight fix", "--owner", "arena-events", "--needs-you", "--ask", "merge 546"])).item.id as number;
    await json(["item", "tag", String(extra), "+demo9-p3"]);
    expect((await cli(["goal", String(goal), "--short"])).stdout.split("\n")[1]).toBe("now: 3 open of 4 · needs you 1 (no pane 1) · 1 run in flight");
    await json(["item", "tag", String(goal), "+demo9"]);
    expect((await cli(["goal", String(goal), "--short"])).stdout.split("\n")[1]).toBe("now: 4 open of 5 · needs you 2 (arena-events 1, no pane 1) · 1 run in flight");
    expect((await json(["goal", String(goal)])).goal.summary).toMatchObject({ open: 4, total: 5, needs_you: [{ pane: "arena-events", n: 1 }, { pane: "no pane", n: 1 }], runs_in_flight: 1 });
    await json(["item", "done", String(extra), "--evidence", "merged"]);
    expect((await cli(["goal", String(goal), "--short"])).stdout.split("\n")[1]).toBe("now: 3 open of 5 · needs you 1 (no pane 1) · 1 run in flight");
    const page = await json(["goals"]);
    expect(page.goals.find((g: any) => g.id === goal).summary.text).toBe("now: 3 open of 5 · needs you 1 (no pane 1) · 1 run in flight");
  });
});

describe("who is waiting on whom", () => {
  test("board brief with no id: every open needs-you item by pane, busiest first, no pane last, each with its exact line", async () => {
    const add = async (title: string, owner: string, ask: string) => (await json(["item", "add", "Work", title, "--owner", owner, "--needs-you", "--ask", ask])).item.id as number;
    const m1 = await add("Merge two", "om-pane", "merge 2991 and 2992");
    const m2 = await add("Publish", "om-pane", "npm publish contracts 5.88.0");
    const g1 = await add("Relaunch", "events-pane", "go demo 9 cap $200");
    const r = await cli(["brief"]);
    expect(r.code).toBe(0);
    const out = r.stdout;
    expect(out).toContain(`  om-pane (2):\n    #${m1} merge 2991 and 2992\n    #${m2} npm publish contracts 5.88.0\n  events-pane (1):\n    #${g1} go demo 9 cap $200\n`);
    expect(out).toMatch(new RegExp(`  no pane \\(1\\):\\n    #${c} say "use the max tier"\\n`));
    expect(out.indexOf("no pane")).toBeGreaterThan(out.indexOf("events-pane"));
    expect(out.split("\n")[0]).toBe("waiting on you: 4 items, by pane");
    expect((await json(["brief"])).waiting.map((w: any) => [w.pane, w.items.length])).toEqual([["om-pane", 2], ["events-pane", 1], [null, 1]]);
    expect((await cli(["brief", String(a)])).stdout).toContain("\nwaiting on you: 4 items in 3 panes (board brief lists them by pane)\n");
    for (const id of [m1, m2, g1]) await json(["item", "done", String(id), "--evidence", "done"]);
    expect((await cli(["brief"])).stdout).not.toContain("om-pane");
    const page = await json(["goals"]);
    expect(page.waiting).toEqual([{ pane: null, items: [{ id: c, title: "Pick the model ids", line: 'say "use the max tier"' }] }]);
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
