// Clean requests, from the side of the agent that files them: --all-removable instead of typing every path,
// a warning on Needs You when one will expire within 12 h, refile for an expired one (audited again, a new id),
// and storage clean list|requests as names for the history view. Real git worktrees in a temp folder.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { call, errorOut } from "../api";
import { needsList } from "../needs";
import { request, refile } from "../storage-clean";
import { cleanupView } from "../cleanup";
import { run, tempBoard } from "./helpers";

const root = realpathSync(mkdtempSync(`${tmpdir()}/chaos-clean-req-`));
const db = open(`${root}/t.db`);
afterAll(() => { closeDb(db); rmSync(root, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const agent: Ctx = { actor: "mcp:pane-z", role: "agent" };
const here = hostname().split(".")[0];
const git = (cwd: string, ...a: string[]) => {
  const p = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main", ...a], { cwd, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode !== 0) throw new Error(`git ${a.join(" ")}: ${p.stderr}`);
};
const wt = (n: string) => `${root}/wt/${n}`;
const H = 3600, now = () => Math.floor(Date.now() / 1000);

beforeAll(async () => {
  git(root, "init", "-q", "--bare", "origin.git");
  git(root, "init", "-q", "repo");
  writeFileSync(`${root}/repo/a.txt`, "a\n");
  git(`${root}/repo`, "add", "a.txt"); git(`${root}/repo`, "commit", "-q", "-m", "first");
  git(`${root}/repo`, "remote", "add", "origin", `${root}/origin.git`); git(`${root}/repo`, "push", "-q", "origin", "main");
  for (const n of ["c1", "c2", "dirty"]) { git(`${root}/repo`, "worktree", "add", "-q", "-b", `b-${n}`, wt(n)); git(wt(n), "push", "-q", "origin", `b-${n}`); }
  writeFileSync(`${wt("dirty")}/a.txt`, "changed\n");
  await call(db, "settings.set", { key: "storage.fleetq", value: "false" }, OWNER);
});

describe("--all-removable", () => {
  test("requests every worktree the audit marks removable, none typed", async () => {
    const r = (await call(db, "storage.clean.request", { machine: here, all_removable: true, roots: [root], min_age: 0, reason: "disk low" }, agent)) as any;
    expect(r.request.plan.filter((c: any) => c.action === "remove").map((c: any) => c.path).sort()).toEqual([wt("c1"), wt("c2")]);
    expect(r.request.plan.some((c: any) => c.path === wt("dirty"))).toBe(false);
  });

  test("nothing removable is a refusal that points at the audit", async () => {
    try { await call(db, "storage.clean.request", { machine: here, all_removable: true, roots: [`${root}/repo`], min_age: 0, reason: "x" }, agent); throw new Error("not refused"); }
    catch (e) { expect(errorOut(e).error.fix).toContain("storage candidates"); }
  });
});

describe("expiry", () => {
  test("within 12 h of expiry: the Needs You row and the cleanup view warn, with the refile line", async () => {
    const r = (await request(db, agent, here, { candidates: [wt("c1")], reason: "soon", minAgeD: 0 }, undefined, now() - 20 * H)) as any;
    const row = needsList(db).find((x) => x.key === `clean:${r.request.id}`)!;
    expect(row.brief).toMatch(/expires in 4 h \(\d{4}-\d\d-\d\d \d\d:\d\d\): apply before then, or chaos storage clean refile \d+/);
    expect(row.clean?.refile).toBe(`chaos storage clean refile ${r.request.id}`);
    expect(cleanupView(db).pending.find((p) => p.id === r.request.id)?.expiry).toContain("expires in 4 h");
  });

  test("more than 12 h left: no warning", async () => {
    const r = (await request(db, agent, here, { candidates: [wt("c1")], reason: "fresh", minAgeD: 0 })) as any;
    expect(needsList(db).find((x) => x.key === `clean:${r.request.id}`)!.brief).not.toContain("expires");
  });

  test("expired: the row offers refile; refile audits the same selection under a new id", async () => {
    const old = (await request(db, agent, here, { candidates: [wt("c1"), wt("c2")], reason: "reclaim", minAgeD: 0 }, undefined, now() - 25 * H)) as any;
    expect(needsList(db).find((x) => x.key === `clean:${old.request.id}`)!.brief).toContain(`expired: chaos storage clean refile ${old.request.id}`);
    const apply = await call(db, "storage.clean", { request: old.request.id, apply: true }, OWNER).catch((e) => errorOut(e));
    expect((apply as any).error.fix).toBe(`audit it again under a new id: chaos storage clean refile ${old.request.id}`);
    const fresh = await refile(db, agent, old.request.id);
    expect(fresh.request.id).toBeGreaterThan(old.request.id);
    expect(fresh.refiled_from).toBe(old.request.id);
    expect(fresh.request.reason).toBe(`reclaim (refiled from request ${old.request.id})`);
    expect(fresh.request.plan.map((c: any) => c.path).sort()).toEqual([wt("c1"), wt("c2")]);
    expect(fresh.request.remove).toBe(2); // the old request's --min-age 0 is audited again too
    expect(fresh.request.expired).toBe(false);
    const again = await refile(db, agent, fresh.request.id);
    expect(again.request.reason).toBe(`reclaim (refiled from request ${fresh.request.id})`);
  }, 30_000); // each audit spawns git several times per worktree; a loaded machine needs more than 5 s
});

test("storage clean list and requests show the history view", async () => {
  const b = tempBoard();
  try {
    const hist = await run(b.env, ["resources", "storage", "history", "--json"]);
    for (const words of [["storage", "clean", "list"], ["storage", "clean", "requests"]]) {
      const r = await run(b.env, [...words, "--json"]);
      expect(r.code).toBe(0);
      expect(r.out).toEqual(hist.out);
    }
  } finally { b.cleanup(); }
});
