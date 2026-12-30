// fleetq's workspaces as a storage provider (docs/processes.md, "fleetq workspaces"), and heavy work that
// skipped fleetq: the per-host line, the classification, fleetq clean with its refusals, a request only the
// owner applies, and the resubmit line.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call } from "../api";
import { candidates, clean, summary, type Read, type Workspace } from "../storage-fleetq";
import { apply, request } from "../storage-clean";
import { heavy, notViaFleetq } from "../runs";

const dir = mkdtempSync(`${tmpdir()}/chaos-fq-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const agent: Ctx = { actor: "mcp:pane-z", role: "agent" };
const here = hostname().split(".")[0].toLowerCase();
const GB = 1024 ** 3, DAY = 86_400_000, NOW = Date.now();
const ws = (name: string, kind: Workspace["kind"], days: number, gb: number, o: Partial<Workspace> = {}): Workspace => ({
  host: here, name, kind, owner: "pane=pane-a", path: `/w/${name}`, size_bytes: gb * GB, last_used_ms: NOW - days * DAY, pinned: false, in_use: false, state: "live", measured_at_ms: NOW, ...o,
});
const READ: Read = {
  installed: true, ok: true, error: null, at: NOW, hosts: [{ host: here, ok: true }, { host: "other", ok: false, error: "ssh did not answer" }],
  workspaces: [
    ws("cache/old", "cache", 30, 4), ws("cache/new", "cache", 1, 2), ws("job/run", "job", 20, 1, { in_use: true, in_use_by: "in use: a running job" }),
    ws("lane/kept", "lane", 40, 3, { pinned: true }), ws("lane/idle", "adopted", 12, 2, { owner: "unknown" }), ws("lane/x@1", "archive", 50, 0, { size_bytes: null, state: "archived" }),
  ],
};

describe("the per-host line", () => {
  test("count, size, the kinds, what is older than the age, and fleetq's own command", () => {
    const s = summary(READ, here, 7, NOW);
    expect(s).toMatchObject({ managed: true, count: 6, bytes: 12 * GB, older: { count: 2, bytes: 6 * GB, days: 7 }, pinned: 1, in_use: 1, archived: 1, cmd: `fleetq clean --host ${here} --older-than 7d` });
    expect(s.by_kind).toEqual({ cache: { count: 2, bytes: 6 * GB }, job: { count: 1, bytes: GB }, lane: { count: 1, bytes: 3 * GB }, adopted: { count: 1, bytes: 2 * GB }, archive: { count: 1, bytes: 0 } });
  });
  test("says why when there is nothing to show: not installed, not managed, unreachable", () => {
    expect(summary({ ...READ, installed: false, ok: false, error: "fleetq isn't installed on this machine" }, here, 7).note).toBe("fleetq isn't installed on this machine");
    expect(summary(READ, "elsewhere", 7).note).toBe("fleetq doesn't manage elsewhere");
    expect(summary(READ, "other", 7).note).toBe("fleetq couldn't read other: ssh did not answer");
  });
});

describe("the classification", () => {
  test("clean only what is live, unpinned, unused and idle; what clean does to each kind, and how it comes back", () => {
    const c = Object.fromEntries(candidates(READ, here, 7, NOW).map((x) => [x.name, x]));
    expect(c["cache/old"]).toMatchObject({ action: "clean", does: "delete", pane: "pane-a", recreate: "the next job that needs the repo clones it again" });
    expect(c["lane/idle"]).toMatchObject({ action: "clean", does: "archive (restorable)", recreate: "fleetq restore lane/idle", pane: null });
    expect(c["cache/new"].why).toBe("used 1 d ago (under --min-age 7 d)");
    // a repo cache is cloned again by the next job that needs it: idle storage.fleetq_cache_idle_d (default 1) is enough
    expect(candidates(READ, here, 7, NOW, 1).find((x) => x.name === "cache/new")).toMatchObject({ action: "clean", does: "delete" });
    expect(candidates(READ, here, 7, NOW, 2).find((x) => x.name === "cache/new")!.why).toBe("used 1 d ago (under storage.fleetq_cache_idle_d 2 d)");
    expect(candidates(READ, here, 7, NOW, 1).find((x) => x.name === "lane/idle")!.action).toBe(candidates(READ, here, 7, NOW).find((x) => x.name === "lane/idle")!.action); // lanes keep --min-age
    expect(c["job/run"].why).toBe("in use: a running job");
    expect(c["lane/kept"].why).toBe("pinned");
    expect(c["lane/x@1"].why).toBe("already archived");
  });
});

describe("fleetq clean", () => {
  test("in chunks of 50, with fleetq's refusals and misses as they come; no answer is a refusal, not a success", async () => {
    const calls: string[][] = [];
    const names = Array.from({ length: 60 }, (_, i) => `cache/c${i}`);
    const r = await clean(here, names, async (argv) => {
      calls.push(argv);
      const mine = argv.slice(5);
      if (mine.includes("cache/c55")) return null;
      return JSON.stringify({ cleaned: mine.filter((n) => n !== "cache/c3").map((name) => ({ name, freed_bytes: 1024 })), refused: mine.includes("cache/c3") ? [{ name: "cache/c3", reason: "its refs hold unpushed work" }] : [], not_found: [], freed_bytes: (mine.length - 1) * 1024 });
    });
    expect(calls.map((c) => c.slice(0, 5))).toEqual([["fleetq", "clean", "--json", "--host", here], ["fleetq", "clean", "--json", "--host", here]]);
    expect(calls[0]).toHaveLength(55);
    expect(r.refused).toContainEqual({ name: "cache/c3", reason: "its refs hold unpushed work" });
    expect(r.refused.filter((x) => x.reason === "fleetq clean didn't answer")).toHaveLength(10);
    expect(r.cleaned).toHaveLength(49);
  });
});

describe("a request, and the owner's apply", () => {
  test("idle workspaces frozen as a plan; rechecked at apply; fleetq's refusal shown; each pane told how it comes back", async () => {
    await call(db, "settings.set", { key: "storage.fleetq_cache_idle_d", value: "7" }, OWNER); // the cache rule has its own test
    const r = (await request(db, agent, here, { candidates: [], olderThanD: 7, reason: "disk low", fleetq: async () => READ }));
    expect(r.request.fleetq!.clean.map((c) => c.name).sort()).toEqual(["cache/old", "lane/idle"]);
    expect(r.request.fq_count).toBe(2);
    await expect(apply(db, agent, r.request.id)).rejects.toThrow("only the owner, at a terminal, applies a cleanup");
    const fresh = { ...READ, workspaces: READ.workspaces.map((w) => (w.name === "lane/idle" ? { ...w, last_used_ms: NOW } : w)) };
    const out = await apply(db, OWNER, r.request.id, undefined, undefined, {
      fleetq: async () => fresh,
      fleetqRun: async () => JSON.stringify({ cleaned: [], refused: [{ name: "cache/old", reason: "its refs hold unpushed work" }], not_found: [], freed_bytes: 0 }),
    });
    expect(out.fleetq_rows.map((x: any) => [x.name, x.action])).toEqual([["lane/idle", "skipped: used since the plan"], ["cache/old", "refused by fleetq: its refs hold unpushed work"]]);
    expect(out.fleetq).toMatchObject({ cleaned: 0, refused: [{ name: "cache/old", reason: "its refs hold unpushed work" }], skipped: 1 });
    expect(out.batches.at(-1)).toMatch(/^fleetq: 0\/1 cleaned, 1 refused: 0 deleted \(0 MB, gone\), 0 archived \(0 MB moved into fleetq's archives, still on disk until purged: --archives-older-than\); df .+ → .+ free \(.+; other writers on this disk move df too\)$/);
    const note = db.query<{ plain: string }, []>("SELECT plain FROM focus_close_notices WHERE kind = 'clean' AND pane = 'pane-a'").get()!.plain;
    expect(note).toContain("fleetq cache cache/old");
    expect(note).toContain("refused by fleetq: its refs hold unpushed work");
  });

  test("with the provider off, candidates say so and the worktree audit still runs", async () => {
    await call(db, "settings.set", { key: "storage.fleetq", value: "false" }, OWNER);
    const r = (await call(db, "storage.candidates", { machine: here, roots: [dir] }, agent)) as any;
    expect(r.fleetq.note).toBe("the fleetq provider is off (storage.fleetq)");
    expect(r.compact).toContain("FLEETQ WORKSPACES:");
    expect(r.candidates).toEqual([]);
  });
});

describe("heavy work that skipped fleetq", () => {
  const node = (pid: number, exe: string, cmd: string, o: Record<string, unknown> = {}, children: any[] = []): any => ({ pid, started: 0, elapsed_s: 7200, cpu: 95, exe, cmd, user: "me", cwd: "/work/app", tag: null, tags: [], children, ...o });
  test("a job under fleetq is via fleetq; a raw run gets the resubmit line; agents and system processes are left alone", () => {
    const roots = [
      node(1, "fleetq-runner", "fleetq-runner", { cpu: 0 }, [node(2, "bun", "bun test")]),
      node(3, "bun", "bun test test/slow.test.ts", { tag: { item: null, pane: "pane-b" } }),
      node(4, "ssh", "ssh host-b long-job"),
      node(5, "claude", "claude"),
      node(7, "Visual", "/Applications/Visual Studio Code.app/Contents/Frameworks/Code Helper (Renderer).app/Contents/MacOS/Code Helper (Renderer) --type=renderer"),
      node(6, "mds_stores", "/System/Library/Frameworks/x/mds_stores", { user: "root" }),
    ];
    const h = heavy([{ host: "host-a", roots }], [], 80, 3600);
    expect(h.find((x) => x.pid === 2)?.fleetq).toBe(true);
    const nf = notViaFleetq(h);
    expect(nf.map((x) => x.pid)).toEqual([3, 4]);
    expect(nf[0].resubmit).toBe("cd /work/app && fleetq submit --label pane=pane-b -- bun test test/slow.test.ts");
    expect(nf[1].resubmit).toBe("cd /work/app && fleetq submit --label pane=<pane> -- ssh host-b long-job");
  });
});
