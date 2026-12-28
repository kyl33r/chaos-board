// The decision ledger (decisions.ts, docs/decisions.md): append-only and hash-chained, the owner's grants cited
// by name, corrections that supersede, the owner-only reversal, the import (validated, idempotent), the filters,
// pending-owner rows in Needs and Next 3, and the CLI's words.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call, errorOut } from "../api";
import { classify } from "../perm-classes";
import { importTsv, list, parseBasis, pendingOwner, verify } from "../decisions";
import { needsList } from "../needs";
import { nextList } from "../next";
import { mineList } from "../mine";
import { run, tempBoard } from "./helpers";
import { mint } from "../agent-tokens";

const dir = mkdtempSync(`${tmpdir()}/chaos-decisions-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const PAGE: Ctx = { actor: "ui", role: "owner", browser: true };
const agent: Ctx = { actor: "cli:pane-a", role: "agent" };
const SEED = readFileSync(`${import.meta.dir}/fixtures/decisions-seed.tsv`, "utf8");
const refusal = async (p: Promise<unknown> | (() => unknown)) => { try { await (typeof p === "function" ? p() : p); } catch (e) { return errorOut(e).error as { code: string; message: string; fix: string; data?: any }; } throw new Error("not refused"); };
const decide = async (a: Record<string, unknown>, ctx: Ctx = agent) => ((await call(db, "decide", a, ctx)) as any).decision;
const GRANT = { name: "full-autonomy", scope: "project development", exclude: "publishes; settings edits; logins; destructive applies; paid runs above $100 without a typed cap" };

describe("the basis, as typed and as a ledger file writes it", () => {
  test("each form reads to its class and its name or words", () => {
    const cases: [string, ReturnType<typeof parseBasis>][] = [
      ["grant:full-autonomy", { basis: "grant", ref: "full-autonomy" }],
      ["full-autonomy grant", { basis: "grant", ref: "full-autonomy" }],
      ["standing grant: worktree cleanup", { basis: "standing", ref: "worktree cleanup" }],
      ["standing:nightly", { basis: "standing", ref: "nightly" }],
      ["owner", { basis: "owner", ref: "" }],
      ["owner word (pane)", { basis: "owner", ref: "pane" }],
      ['owner "merge the 6"', { basis: "owner", ref: "merge the 6" }],
      ['owner:"go"', { basis: "owner", ref: "go" }],
      ["owner-only npm", { basis: "owner-only", ref: "npm" }],
      ["recommended", { basis: "default", ref: "" }],
      ["agent judgment", { basis: "judgment", ref: "" }],
    ];
    for (const [s, want] of cases) expect([s, parseBasis(s)]).toEqual([s, want]);
  });
  test("no basis, or one it can't read, names the forms", async () => {
    expect((await refusal(() => parseBasis(""))).fix).toContain("grant:<name>");
    expect((await refusal(() => parseBasis("vibes"))).message).toBe('"vibes" isn\'t a basis');
  });
});

describe("writing rows", () => {
  test("an agent's row is attributed to its pane; title, project, kind and basis are required", async () => {
    const r = await decide({ title: "One settings page", project: "alpha", kind: "design", recommended: "one page", chosen: "one page", basis: "judgment" });
    expect(r).toMatchObject({ id: 1, by: "pane-a", actor: "cli:pane-a", status: "applied", shown_status: "applied", current: true, basis_text: "judgment" });
    for (const k of ["project", "kind", "basis"]) expect((await refusal(call(db, "decide", { title: "x", project: "alpha", kind: "design", basis: "default", [k]: undefined }, agent))).code).toBe("invalid");
  });
  test("an unknown kind names the command that adds it; an added kind works for everyone", async () => {
    const e = await refusal(decide({ title: "Logo pass", project: "beta", kind: "branding", basis: "default" }));
    expect(e.fix).toBe('add it: chaos decide kind branding "<what it is>" (chaos decisions kinds lists them)');
    await call(db, "decide.kind", { kind: "branding", summary: "logos and names" }, agent);
    expect((await decide({ title: "Logo pass", project: "beta", kind: "branding", basis: "default", chosen: "new logo" })).kind).toBe("branding");
    expect((await refusal(call(db, "decide.kind", { kind: "branding", summary: "again" }, agent))).code).toBe("conflict");
  });
  test("a secret value is refused, not stored", async () => {
    const e = await refusal(decide({ title: "Rotate", project: "beta", kind: "identity", basis: "default", recommended: "rotate it", chosen: "rotated", evidence: "API_TOKEN=abc123def456" }));
    expect(e.message).toBe("--evidence looks like it holds a secret value");
  });
  test("a recommendation starts pending the owner", async () => {
    expect((await decide({ title: "Split the queue", project: "beta", kind: "recommendation", recommended: "split by size", basis: "judgment" })).status).toBe("pending owner");
  });
});

describe("the owner's grant", () => {
  test("only the owner at a terminal records one; it carries its scope and exclusions", async () => {
    for (const ctx of [agent, PAGE]) expect((await refusal(call(db, "decide.grant", GRANT, ctx))).code).toBe("forbidden");
    const g = ((await call(db, "decide.grant", GRANT, OWNER)) as any).decision;
    expect(g).toMatchObject({ kind: "grant", title: "full-autonomy", scope: "project development", basis: "owner", by: "owner" });
    expect(g.excludes).toEqual(["publishes", "settings edits", "logins", "destructive applies", "paid runs above $100 without a typed cap"]);
  });
  test("an action row cites it by name and links to its row; a grant that doesn't exist names the owner's command", async () => {
    const r = await decide({ title: "Load test the queue", project: "beta", kind: "run", chosen: "ran, $12", basis: "grant:full-autonomy" });
    expect(r).toMatchObject({ basis: "grant", basis_ref: "full-autonomy", grant_id: list(db, { kind: "grant" }).find((g) => !g.audit)!.id });
    const e = await refusal(decide({ title: "x", project: "beta", kind: "run", basis: "grant:night-shift" }));
    expect([e.code, e.fix]).toEqual(["not_found", 'the owner records it: chaos decide grant night-shift --scope "…" --exclude "…; …"']);
  });
  test("a grant row isn't made with decide, and an agent can't supersede one", async () => {
    expect((await refusal(decide({ title: "self-grant", project: "beta", kind: "grant", basis: "default" }))).fix).toContain("chaos decide grant");
    const g = list(db, { kind: "grant" })[0];
    expect((await refusal(call(db, "decide.supersede", { id: g.id, evidence: "x" }, agent))).code).toBe("forbidden");
  });
});

describe("append-only, chained, corrected by superseding", () => {
  test("the database refuses an edit or a delete; the chain verifies", () => {
    expect(() => db.run("UPDATE decisions SET title = 'changed' WHERE id = 1")).toThrow("append-only");
    expect(() => db.run("DELETE FROM decisions WHERE id = 1")).toThrow("append-only");
    expect(verify(db)).toMatchObject({ ok: true });
  });
  test("supersede: what changed, the rest carried over; the old row reads superseded; a second correction must start from the current row", async () => {
    const r = ((await call(db, "decide.supersede", { id: 1, status: "held", why: "waits on the copy review" }, agent)) as any).decision;
    expect(r).toMatchObject({ supersedes: 1, title: "One settings page", chosen: "one page", status: "held", status_why: "waits on the copy review", basis: "judgment" });
    expect(list(db, { all: true }).find((x) => x.id === 1)).toMatchObject({ current: false, shown_status: "superseded", superseded_by: r.id });
    expect(list(db).some((x) => x.id === 1)).toBe(false);
    const e = await refusal(call(db, "decide.supersede", { id: 1, status: "applied" }, agent));
    expect([e.code, e.fix]).toEqual(["conflict", `supersede the current row: chaos decide supersede ${r.id} …`]);
    expect((await refusal(call(db, "decide.supersede", { id: r.id }, agent))).message).toBe(`nothing changes D${r.id}`);
    expect((await refusal(call(db, "decide.supersede", { id: r.id, status: "superseded" }, agent))).fix).toBe("chaos decide supersede <id> …");
  });
  test("only the owner reverses a row; the reversed row reads reversed", async () => {
    const head = list(db, { project: "alpha" })[0];
    expect((await refusal(call(db, "decide.supersede", { id: head.id, status: "reversed" }, agent))).code).toBe("forbidden");
    const r = ((await call(db, "decide.supersede", { id: head.id, status: "reversed", why: "three pages after all", basis: "owner" }, OWNER)) as any).decision;
    expect(r).toMatchObject({ reverses: head.id, status: "reversed", by: "owner" });
    expect(list(db, { status: "reversed" }).map((x) => x.id)).toEqual([r.id, head.id]);
  });
  test("a changed row breaks the chain at that row", () => {
    const copy = open(`${dir}/tamper.db`);
    copy.exec(`ATTACH '${dir}/t.db' AS src; CREATE TABLE decisions AS SELECT * FROM src.decisions; CREATE TABLE decision_meta AS SELECT * FROM src.decision_meta; DETACH src;`);
    copy.run("UPDATE decisions SET chosen = 'three pages' WHERE id = 1");
    expect(verify(copy)).toEqual({ ok: false, at: 1, why: "D1 was changed after it was written" });
    closeDb(copy);
  });
});

describe("importing a ledger file", () => {
  test("every line is checked first: a missing grant stops the whole file and names the owner's command", async () => {
    const fresh = open(`${dir}/import.db`);
    const e = await refusal(() => importTsv(fresh, OWNER, SEED));
    expect(e.data.compact).toContain('no current grant named "full-autonomy": the owner records it first: chaos decide grant full-autonomy');
    expect(list(fresh, { all: true })).toEqual([]);
    closeDb(fresh);
  });
  test("only the owner or the master imports; a bad header or line is named by its line number", async () => {
    expect((await refusal(() => importTsv(db, agent, SEED))).code).toBe("forbidden");
    expect((await refusal(() => importTsv(db, OWNER, "when\tproject\n"))).fix).toBe("fix the header line");
    const badLine = SEED.split("\n")[0] + "\n2026-13\talpha\tmerge\tx\t\t\towner\tapplied\t\n";
    expect((await refusal(() => importTsv(db, OWNER, badLine))).fix).toBe('line 2: date "2026-13" isn\'t YYYY-MM-DD');
  });
  test("with the grant recorded, every row lands with its basis and status; importing again adds nothing", () => {
    const before = list(db, { all: true }).length;
    const r = importTsv(db, OWNER, SEED);
    expect([r.added.length, r.skipped.length]).toEqual([8, 0]);
    const rows = list(db, { all: true }).filter((x) => r.added.includes(x.id));
    expect(rows.find((x) => x.title === "Cut 1.4.0")).toMatchObject({ basis: "owner-only", basis_ref: "npm", status: "pending owner" });
    expect(rows.find((x) => x.title === "Turn on the nightly digest")).toMatchObject({ status: "pending owner", status_why: "listen" });
    expect(rows.find((x) => x.title === "Remove 12 stale worktrees")).toMatchObject({ basis: "standing", basis_ref: "worktree cleanup" });
    expect(rows.filter((x) => x.basis === "grant").every((x) => x.grant_id != null)).toBe(true);
    const again = importTsv(db, OWNER, SEED);
    expect([again.added.length, again.skipped.length]).toEqual([0, 8]);
    expect(list(db, { all: true }).length).toBe(before + 8);
    expect(verify(db)).toMatchObject({ ok: true });
  });
});

describe("reading the ledger", () => {
  test("filters by project, kind, basis, status, actor and text; sorts; counts per basis", async () => {
    expect(list(db, { project: "launch" }).map((x) => x.title).sort()).toEqual(["Cut 1.4.0", "Turn on the nightly digest"]);
    expect(list(db, { basis: "grant" }).every((x) => x.basis === "grant")).toBe(true);
    expect(list(db, { grant: "full-autonomy" }).length).toBe(3);
    expect(list(db, { status: "pending owner" }).length).toBe(3);
    expect(list(db, { actor: "pane-a", kind: "branding" }).length).toBe(1);
    expect(list(db, { text: "worktrees" }).map((x) => x.project)).toEqual(["beta"]);
    const byProject = list(db, { sort: "project" }).map((x) => x.project);
    expect(byProject).toEqual([...byProject].sort());
    const out = (await call(db, "decisions", { basis: "owner-only" }, agent)) as any;
    expect(out.counts).toMatchObject({ total: 2, pending_owner: 2, basis: { "owner-only": 2 } });
    expect(out.compact).toContain("2 rows: owner only 2 · 2 pending owner");
    expect((await refusal(call(db, "decisions", { sort: "mood" }, agent))).code).toBe("invalid");
  });
  test("one row in full names the grant it ran under", async () => {
    const id = list(db, { grant: "full-autonomy", project: "beta" })[0].id;
    const t = ((await call(db, "decision", { id }, agent)) as any).compact as string;
    expect(t).toMatch(/^Basis\s+owner's grant: full-autonomy \(D\d+\)$/m);
  });
});

describe("rows pending the owner feed Needs, Next 3 and mine", () => {
  test("each pending-owner row is a decision on Needs, in the focus its project tags, ranked in Next 3", async () => {
    const goal = ((await call(db, "item.add", { table: "Work", title: "Launch week", kind: "goal" }, UI)) as any).item.id;
    await call(db, "item.tag", { id: goal, tags: "+launch" }, UI);
    const pend = pendingOwner(db);
    const rows = needsList(db).filter((r) => r.source === "decision");
    expect(rows.map((r) => r.key).sort()).toEqual(pend.map((d) => `decision:${d.id}`).sort());
    const cut = rows.find((r) => r.title === "Decide: Cut 1.4.0")!;
    expect(cut).toMatchObject({ tags: ["launch"], link: `/approvals?d=${cut.decision!.id}#ledger`, decision: { line: `chaos decide supersede ${cut.decision!.id} --status applied --basis owner` } });
    const launch = nextList(db, { focus: "launch", n: 0 })[0];
    expect(launch.next.map((x) => x.title)).toContain("Decide: Cut 1.4.0");
    const mine = mineList(db, { k: 10 }).entries.find((e) => e.kind === "decision" && e.title === "Decide: Cut 1.4.0")!;
    expect(mine.ask).toContain(`chaos decide supersede ${cut.decision!.id} --status applied --basis owner`);
  });
  test("deciding it (a superseding row) takes it off Needs", async () => {
    const d = pendingOwner(db).find((x) => x.title === "Cut 1.4.0")!;
    await call(db, "decide.supersede", { id: d.id, status: "applied", chosen: "cut 1.4.0", basis: "owner" }, OWNER);
    expect(needsList(db).some((r) => r.key === `decision:${d.id}`)).toBe(false);
  });
});

describe("permissions", () => {
  test("agents add and read rows; the import is a gate; recording a grant needs an exact allow rule", () => {
    expect(["decide", "decide supersede", "decide kind", "decisions", "decision"].map((c) => classify(c)?.kind)).toEqual(["go", "go", "go", "go", "go"]);
    expect(classify("decide import")?.kind).toBe("gate");
    expect(classify("decide grant")?.kind).toBe("secret");
  });
});

describe("the CLI", () => {
  test("decide prints one line; an error names the fix; decisions --json carries the rows and the chain", async () => {
    const b = tempBoard();
    try {
      const guessed = await run(b.env, ["decide", "Ship the beta banner", "--project", "beta", "--kind", "decision", "--recommended", "ship", "--chosen", "shipped", "--basis", "default"], { pane: "pane-b" });
      expect(guessed.stdout).toMatch(/\| default \| pane-b \(unknown: no token\)$/m); // a pane named only by its env: labelled (agents.tokens warn)
      const tdb = open(b.env.CHAOS_DB);
      const env = { ...b.env, CHAOS_AGENT_TOKEN: mint(tdb, { actor: "cli:owner", role: "owner" }, { pane: "pane-b", ownerAtTerminal: true }).token };
      closeDb(tdb);
      const ok = await run(env, ["decide", "Ship the beta banner", "--project", "beta", "--kind", "decision", "--recommended", "ship", "--chosen", "shipped", "--basis", "default"]);
      expect(ok.code).toBe(0);
      expect(ok.stdout).toMatch(/^D2\s+\d{4}-\d\d-\d\d beta\s+decision\s+applied\s+Ship the beta banner \| chose: shipped \| default \| pane-b/);
      const bad = await run(b.env, ["decide", "No basis", "--project", "beta", "--kind", "decision"], { pane: "pane-b" });
      expect(bad.code).toBe(2);
      expect(bad.stderr).toContain("fix:");
      const js = await run(b.env, ["decisions", "--json"]);
      expect(js.out.decisions.map((d: any) => d.title)).toEqual(["Ship the beta banner", "Ship the beta banner"]);
      expect(js.out.chain).toEqual({ ok: true, rows: 2 });
      const sup = await run(env, ["decide", "supersede", "2", "--status", "held", "--why", "copy review"]);
      expect(sup.stdout).toContain("held");
    } finally { b.cleanup(); }
  });
});
