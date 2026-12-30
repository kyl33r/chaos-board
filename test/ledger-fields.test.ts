// The field rule (decisions.ts fieldsFor, docs/decisions.md "Fields"): a row applied or pending the owner says what
// was chosen, a decision kind names the recommended path, an action row without one records "only path"; rows
// written before the rule read "not recorded" on the page and in the review's missing-fields filter; and the
// backfill adds a supersede row with chosen read from the row, never editing one.
import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import vm from "node:vm";
import { closeDb, open, type Ctx } from "../store";
import { call, errorOut } from "../api";
import { BACKFILL_WHY, ONLY_PATH, all, ensure, get, importTsv, proposeChosen, verify } from "../decisions";
import { differs, queue } from "../review";
import { ROOT, run, tempBoard } from "./helpers";

const dir = mkdtempSync(`${tmpdir()}/chaos-ledger-fields-`);
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });
const agent: Ctx = { actor: "cli:pane-a", role: "agent" };
const MASTER: Ctx = { actor: "cli:master", role: "master" };
const refusal = async (p: Promise<unknown>) => { try { await p; } catch (e) { return errorOut(e).error as { code: string; message: string; fix: string }; } throw new Error("not refused"); };
const write = async (name: string, a: Record<string, unknown>, ctx: Ctx = agent) => (await call(db, name, a, ctx)) as any;
const ROW = { project: "alpha", basis: "judgment" };

/** A row as the board wrote it before the field rule: appended to the chain the way decisions.ts appends one. */
function legacyRow(f: { kind: string; title: string; recommended?: string; chosen?: string; status?: string; evidence?: string; agent?: string; links?: number[] }): number {
  ensure(db);
  const r: Record<string, unknown> = { at: 1_700_000_000, project: "alpha", kind: f.kind, title: f.title, recommended: f.recommended ?? "", chosen: f.chosen ?? "", basis: "judgment",
    basis_ref: "", grant_id: null, actor: "cli:pane-a", status: f.status ?? "applied", status_why: "", evidence: f.evidence ?? "", scope: "", excludes: "",
    links: JSON.stringify(f.links ?? []), supersedes: null, reverses: null, import_key: null };
  const keys = Object.keys(r);
  const prev = db.query<{ value: string }, []>("SELECT value FROM decision_meta WHERE key = 'head'").get()?.value ?? "";
  const hash = createHash("sha256").update(`${prev}\n${JSON.stringify([...keys.map((k) => r[k]), ...(f.agent ? [["agent", f.agent]] : [])])}`).digest("hex");
  const id = Number(db.run(`INSERT INTO decisions (${keys.join(", ")}, agent, prev, hash) VALUES (${keys.map(() => "?").join(", ")}, ?, ?, ?)`, [...keys.map((k) => r[k]), f.agent ?? "", prev, hash] as any[]).lastInsertRowid);
  db.run("INSERT INTO decision_meta (key, value) VALUES ('head', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", [hash]);
  return id;
}

describe("at write time", () => {
  test("a row applied or pending the owner without --chosen is refused, with the fix", async () => {
    const e = await refusal(write("decide", { ...ROW, title: "Merged the fix", kind: "merge", recommended: "merge after checks" }));
    expect(e).toMatchObject({ code: "invalid", message: "a row that is applied says what was chosen or done: --chosen is required" });
    expect(e.fix).toContain('--chosen "<what was done');
    const p = await refusal(write("decide", { ...ROW, title: "Cut it?", kind: "release", recommended: "cut after docs", status: "pending owner" }));
    expect([p.message, p.fix]).toEqual(["a row that is pending owner says what was chosen or done: --chosen is required", 'pass --chosen "<what was done, e.g. merged !123 at 1a2b3c4d>" (or "waits on the owner: …")']);
  });
  test("a decision kind without --recommended is refused; each one is", async () => {
    for (const kind of ["decision", "design", "policy", "settings", "spend", "release"]) {
      const e = await refusal(write("decide", { ...ROW, title: `A ${kind}`, kind, chosen: "picked one" }));
      expect([kind, e.code, e.message]).toEqual([kind, "invalid", `a ${kind} row names the recommended path: --recommended is required`]);
      expect(e.fix).toContain('--recommended "<the path you recommended>"');
    }
  });
  test("an action row without --recommended records only path, and the output says so", async () => {
    const out = await write("decide", { ...ROW, title: "Pushed the fix", kind: "publish", chosen: "pushed 1a2b3c4d" });
    expect(out.decision).toMatchObject({ recommended: ONLY_PATH, chosen: "pushed 1a2b3c4d", action: true, missing: [] });
    expect(out.compact).toContain(`recommended: "${ONLY_PATH}" (an action row with no --recommended`);
    const named = await write("decide", { ...ROW, title: "Ran the battery", kind: "run", recommended: "run on the mini", chosen: "ran, 0 fail" });
    expect([named.decision.recommended, named.compact.includes(ONLY_PATH)]).toEqual(["run on the mini", false]);
  });
  test("what a status doesn't call for yet stays optional: held, in progress, a recommendation pending the owner", async () => {
    expect((await write("decide", { ...ROW, title: "Blocked on the forge", kind: "run", status: "held" })).decision.chosen).toBe("");
    const rec = (await write("decide", { ...ROW, title: "Use one page", kind: "recommendation", recommended: "one page" })).decision;
    expect([rec.shown_status, rec.chosen, rec.missing]).toEqual(["pending owner", "", []]);
  });
  test("start records only path; finish needs --chosen and takes --recommended", async () => {
    const s = await write("decide.start", { title: "builder: wire it", project: "alpha" });
    expect([s.decision.recommended, s.compact]).toEqual([ONLY_PATH, expect.stringContaining(`recommended: "${ONLY_PATH}"`)]);
    expect((await refusal(write("decide.finish", { id: s.id, status: "applied" }))).message).toContain("--chosen is required");
    const f = await write("decide.finish", { id: s.id, status: "applied", chosen: "wired at 1a2b3c4d", recommended: "wire after review" });
    expect(f.decision).toMatchObject({ recommended: "wire after review", chosen: "wired at 1a2b3c4d" });
    expect(f.compact).not.toContain(ONLY_PATH);
  });
  test("supersede holds an old blank row to the rule, and an import line too", async () => {
    const old = legacyRow({ kind: "run", title: "an old run" });
    expect((await refusal(write("decide.supersede", { id: old, evidence: "abc" }))).message).toContain("--chosen is required");
    const fixed = (await write("decide.supersede", { id: old, chosen: "ran it" })).decision;
    expect([fixed.recommended, fixed.chosen]).toEqual([ONLY_PATH, "ran it"]);
    const owner: Ctx = { actor: "cli:owner", role: "owner" };
    const e = await refusal(Promise.resolve().then(() => importTsv(db, owner, "date\tproject\tkind\ttitle\trecommended\tchosen\tbasis\tstatus\tevidence\n2026-01-02\talpha\tdesign\tOne page\t\tone page\tdefault\tapplied\t\n")));
    expect(e.fix).toContain("--recommended is required");
  });
});

describe("rows written before the rule", () => {
  test("each says which field it lacks; the review filters them and never marks them as differing", async () => {
    const id = legacyRow({ kind: "run", title: "builder: merged !123 (the fix)", evidence: "!123 squash 1a2b3c4d, pipeline green", agent: "builder" });
    expect(get(db, id)).toMatchObject({ missing: ["recommended", "chosen"], action: true });
    const missing = queue(db, { missing: true }).units.flatMap((u) => u.rows.map((r) => r.id));
    expect(missing).toContain(id);
    expect(missing.every((x) => get(db, x).missing.length > 0)).toBe(true);
    expect(differs({ recommended: "", chosen: "parked instead" })).toBe(false);
    expect(differs({ recommended: ONLY_PATH, chosen: "pushed the docs fix to the other repo" })).toBe(false);
    expect(differs({ recommended: "merge the docs fix", chosen: "parked instead" })).toBe(true);
  });
  test("the page shows not recorded, an action row's evidence, and never a blank column", () => {
    const ctx: any = vm.createContext({ URL, URLSearchParams, location: { search: "", href: "http://x/" }, globalThis: {} });
    ctx.globalThis = ctx;
    vm.runInContext(readFileSync(`${ROOT}/public/pages/ledger.js`, "utf8"), ctx);
    const shown = (r: Record<string, unknown>, k: string) => ctx.Ledger.shown({ recommended: "", chosen: "", evidence: "", missing: [], action: true, kind: "run", shown_status: "applied", ...r }, k);
    expect(shown({ missing: ["recommended", "chosen"], evidence: "!123 squash 1a2b3c4d" }, "recommended")).toMatchObject({ text: "action" });
    expect(shown({ missing: ["recommended", "chosen"], evidence: "!123 squash 1a2b3c4d" }, "chosen")).toMatchObject({ text: "action: !123 squash 1a2b3c4d" });
    expect(shown({ kind: "design", action: false, missing: ["recommended", "chosen"] }, "recommended")).toMatchObject({ text: "not recorded" });
    expect(shown({ kind: "design", action: false, missing: ["recommended", "chosen"] }, "chosen")).toMatchObject({ text: "not recorded" });
    expect(shown({ shown_status: "in progress" }, "chosen")).toMatchObject({ text: "not yet" });
    expect(shown({ chosen: "merged" }, "chosen")).toEqual({ text: "merged", recorded: true });
    expect(shown({ kind: "grant" }, "recommended")).toBeNull();
    const src = readFileSync(`${ROOT}/public/pages/ledger.js`, "utf8");
    expect(src).toContain('}, "missing fields"),');
    expect(src).toContain('side("Recommended", "recommended", "lrec"), side("Chosen", "chosen", "lcho")');
  });
});

describe("the backfill", () => {
  test("reads what was done from the title and the sha the evidence lands on", () => {
    expect(proposeChosen({ title: "builder: merged !123 (the fix)", evidence: "!123 squash 1a2b3c4d (merge 9f8e7d6c)" })).toBe("merged !123 at 1a2b3c4d (the fix)");
    expect(proposeChosen({ title: "builder: push the strip", evidence: "main 1a2b3c4..9f8e7d6; scans 0" })).toBe("push the strip at 9f8e7d6");
    expect(proposeChosen({ title: "builder: rebased onto 1a2b3c4d", evidence: "head 9f8e7d6c" })).toBe("rebased onto 1a2b3c4d");
    expect(proposeChosen({ title: "opened the draft", evidence: "branch fix/x, draft" })).toBe("opened the draft");
  });
  test("only the owner or the master; a dry run writes nothing", async () => {
    expect((await refusal(write("decide.backfill-fields", { apply: true }))).code).toBe("forbidden");
    const before = all(db).length;
    const dry = await write("decide.backfill-fields", {}, MASTER);
    expect(all(db).length).toBe(before);
    expect(dry.applied).toBe(false);
    expect(dry.compact).toContain("write them: chaos decide backfill-fields --apply");
    expect((await refusal(write("decide.backfill-fields", { apply: true, dry_run: true }, MASTER))).code).toBe("invalid");
  });
  test("apply adds one supersede row per action row, carries the rest, skips a decision row, and runs once", async () => {
    const act = legacyRow({ kind: "publish", title: "builder: push the strip", evidence: "main 1a2b3c4..9f8e7d6; part of D1", agent: "builder", links: [] });
    const dec = legacyRow({ kind: "design", title: "builder: one settings page" });
    const out = (await write("decide.backfill-fields", { apply: true }, MASTER));
    const b = out.rows.find((x: any) => x.id === act), s = out.rows.find((x: any) => x.id === dec);
    expect(s.skip).toContain("its recommended path isn't in the row");
    const row = get(db, b.row);
    expect(row).toMatchObject({ supersedes: act, chosen: "push the strip at 9f8e7d6", recommended: ONLY_PATH, status: "applied", status_why: BACKFILL_WHY,
      evidence: "main 1a2b3c4..9f8e7d6; part of D1", agent: "builder", by: "master", missing: [] });
    expect(get(db, act)).toMatchObject({ shown_status: "superseded", chosen: "", recommended: "" });
    expect(get(db, dec).current).toBe(true);
    expect(out.compact).toContain(`backfilled ${out.rows.filter((x: any) => !x.skip).length}`);
    const again = await write("decide.backfill-fields", { apply: true }, MASTER);
    expect(again.rows.every((x: any) => x.skip)).toBe(true);
    expect(verify(db)).toMatchObject({ ok: true });
  });
});

describe("the CLI", () => {
  test("decide without --chosen exits with the fix line; an action row prints its only-path note", async () => {
    const b = tempBoard();
    try {
      const bad = await run(b.env, ["decide", "Merged it", "--project", "alpha", "--kind", "merge", "--basis", "judgment"], { pane: "pane-b" });
      expect(bad.code).not.toBe(0);
      expect(`${bad.stdout}${bad.stderr}`).toContain("--chosen is required");
      const ok = await run(b.env, ["decide", "Merged it", "--project", "alpha", "--kind", "merge", "--basis", "judgment", "--chosen", "merged !123"], { pane: "pane-b" });
      expect(ok.code).toBe(0);
      expect(ok.stdout).toContain(`recommended: "${ONLY_PATH}"`);
    } finally { b.cleanup(); }
  });
});
