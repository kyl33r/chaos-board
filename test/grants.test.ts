// Grants (grants.ts; docs/permissions.md, "The Approvals page", Grants lane): every grant in force from every store
// that holds one, each with its end and the exact line that revokes it, on GET /api/grants and `chaos grants`
// (read-only). The cleanup-grants table is read only when the board has it.
import "./owner-probe";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { editExternalRules } from "../perms";
import { ensure as opsSchema } from "../ops";
import { ensureIdentities } from "../identities";
import { ensureAlloc } from "../resource-alloc";
import { recordGrant } from "../decisions";
import { classify } from "../perm-classes";
import { grantsList, handle } from "../grants";

const dir = mkdtempSync(`${tmpdir()}/chaos-grants-`);
const db = open(`${dir}/t.db`);
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const now = Math.floor(Date.now() / 1000), DAY = 86_400;
const api = async () => (await (await handle(db, new URL("http://x/api/grants")))!.json()) as { grants: any[]; total: number };
const of = (rows: any[], source: string) => rows.filter((g) => g.source === source);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });

beforeAll(async () => {
  opsSchema(db);
  db.run("INSERT INTO ops_grants (op, digest, until, cap_usd, by, at, journal) VALUES ('deploy-docs', 'd1', ?, 5, 'cli:owner', ?, 1)", [now + 2 * DAY, now]);
  db.run("INSERT INTO ops_grants (op, digest, until, by, at, journal, revoked_at) VALUES ('old-op', 'd2', ?, 'cli:owner', ?, 1, ?)", [now + 2 * DAY, now, now]); // revoked
  db.run("INSERT INTO ops_grants (op, digest, until, by, at, journal) VALUES ('ended-op', 'd3', ?, 'cli:owner', ?, 1)", [now - 60, now - DAY]); // ended
  await editExternalRules(db, OWNER, { tty: true }, "allow", { pattern: "ssh -T git@example-host", class: "read", until: "7d" });
  await editExternalRules(db, OWNER, { tty: true }, "deny", { pattern: "gh auth switch **" }); // a deny is no grant
  ensureIdentities(db);
  db.run("INSERT INTO identity_grants (identity, holder, scope, until, granted_by, at, journal) VALUES ('gh-alpha', 'pane-a', '[\"gh pr\"]', ?, 'cli:owner', ?, 1)", [now + DAY / 2, now]);
  ensureAlloc(db);
  db.run("INSERT INTO resource_grants (holder, machine, kind, max_amount, until, granted_by, at, journal) VALUES ('pane-b', 'mini', 'memory', 8, ?, 'cli:owner', ?, 1)", [now + 3 * DAY, now]);
  recordGrant(db, OWNER, { name: "full-autonomy", scope: "merge and run evals on alpha", exclude: "pushing to main; spending money", project: "alpha" });
});

describe("the grants list", () => {
  test("an ops grant, an external rule, an identity grant, a resource grant and a ledger grant, each with its revoke line", async () => {
    const r = await api();
    expect(of(r.grants, "ops")).toEqual([expect.objectContaining({ id: "deploy-docs", until: now + 2 * DAY, revoke: "chaos ops revoke deploy-docs", scope: "cap 5 USD, 0 used" })]);
    const ext = of(r.grants, "external");
    expect(ext).toHaveLength(1);
    expect(ext[0]).toMatchObject({ title: "ssh -T git@example-host", revoke: `chaos perms rm --external ${ext[0].id}`, note: null });
    expect(ext[0].until_text).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(of(r.grants, "identity")).toEqual([expect.objectContaining({ title: "run as gh-alpha", holder: "pane-a", scope: "gh pr", revoke: expect.stringMatching(/^chaos identity revoke \d+$/) })]);
    expect(of(r.grants, "resource")).toEqual([expect.objectContaining({ title: "allocate memory on mini", holder: "pane-b", revoke: expect.stringMatching(/^chaos resources memory revoke \d+$/) })]);
    const led = of(r.grants, "ledger");
    expect(led).toEqual([expect.objectContaining({ title: "full-autonomy", until: null, until_text: "until revoked", holder: "agents on alpha" })]);
    expect(led[0].revoke).toBe(`chaos decide supersede ${led[0].id.slice(1)} --status reversed`);
    expect(led[0].scope).toContain("not: pushing to main; spending money");
    expect(r.total).toBe(5);
  });

  test("revoked and ended grants, and deny rules, are left out; the soonest to end comes first, a ledger grant last", async () => {
    const r = await api();
    expect(r.grants.map((g) => g.id)).not.toContain("old-op");
    expect(r.grants.map((g) => g.id)).not.toContain("ended-op");
    expect(r.grants[0].source).toBe("identity"); // ends in 12 h
    expect(r.grants.at(-1).source).toBe("ledger");
  });

  test("a board without the cleanup-grants table reads fine; with it, each live cleanup grant shows with its revoke line", async () => {
    expect(db.query("SELECT 1 FROM sqlite_master WHERE name = 'storage_clean_grants'").get()).toBeNull();
    expect(of(grantsList(db), "storage-clean")).toEqual([]);
    db.exec(`CREATE TABLE storage_clean_grants (id INTEGER PRIMARY KEY, host TEXT NOT NULL, kinds TEXT NOT NULL, older_than_d INTEGER NOT NULL,
      until INTEGER NOT NULL, digest TEXT NOT NULL, name TEXT NOT NULL, by TEXT NOT NULL, at INTEGER NOT NULL, journal INTEGER NOT NULL, revoked_at INTEGER, revoked_by TEXT)`);
    db.run("INSERT INTO storage_clean_grants (host, kinds, older_than_d, until, digest, name, by, at, journal) VALUES ('mini', '[\"scratch\"]', 7, ?, 'x', 'storage-clean-mini-1', 'cli:owner', ?, 1)", [now + DAY, now]);
    db.run("INSERT INTO storage_clean_grants (host, kinds, older_than_d, until, digest, name, by, at, journal, revoked_at) VALUES ('mini', '[\"scratch\"]', 7, ?, 'x', 'storage-clean-mini-2', 'cli:owner', ?, 1, ?)", [now + DAY, now, now]);
    const clean = of(grantsList(db), "storage-clean");
    expect(clean).toEqual([expect.objectContaining({ id: "1", title: "apply clean requests on mini", scope: "scratch · idle at least 7 d", revoke: "chaos storage clean revoke 1" })]);
  });

  test("chaos grants: read-only for agents, --source keeps one kind, and the text names each revoke line", async () => {
    expect(classify("grants")?.kind).toBe("go");
    const r = (await call(db, "grants", { source: "ops" }, UI)) as any;
    expect(r.grants.map((g: any) => g.id)).toEqual(["deploy-docs"]);
    expect(r.compact).toContain("revoke: chaos ops revoke deploy-docs");
    const agent: Ctx = { actor: "cli:helper", role: "agent", reason: "test" };
    expect(((await call(db, "grants", {}, agent)) as any).total).toBeGreaterThan(4);
  });
});
