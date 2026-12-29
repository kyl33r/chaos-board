// Audit mode and the review journal (docs/permissions.md, "Audit mode"): with no rule, an agent's board
// work runs by class and is journaled, an A-gate class and secrets are refused, the journal never holds a
// value and shows any edit, and the owner's review turns an allowed entry into an exact rule.
import "./owner-probe";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { BY_NAME, call } from "../api";
import { gdeps } from "../secret-guard";
import { CLASSES, classify } from "../perm-classes";
import * as journal from "../perm-journal";
import { editRules, loadRules, permsFile, review, reviewLines } from "../perms";
import { brief } from "../brief";

const dir = mkdtempSync(`${tmpdir()}/chaos-audit-`);
const db = open(`${dir}/t.db`);
const origNotify = gdeps.notify;
afterAll(() => { gdeps.notify = origNotify; closeDb(db); rmSync(dir, { recursive: true, force: true }); });

const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const agent: Ctx = { actor: "cli:worker", role: "agent", session: "s-9" };
const TTY = { tty: true };
const last = () => journal.list(db, { limit: 1 })[0];
const item = async (title = "t") => ((await call(db, "item.add", { table: "Inbox", title }, OWNER)) as any).item.id as number;

beforeEach(async () => {
  gdeps.notify = () => {};
  writeFileSync(permsFile(db), "{}"); // an untrusted file: explicit mode, no rules
  await editRules(db, OWNER, TTY, "accept");
});

describe("the mode", () => {
  test("explicit by default; only the owner at a terminal sets it; an untrusted file is explicit", async () => {
    expect(loadRules(db).mode).toBe("explicit");
    await expect(editRules(db, agent, TTY, "mode", "audit")).rejects.toThrow(/only the owner, at a terminal/);
    await expect(editRules(db, OWNER, { tty: false }, "mode", "audit")).rejects.toThrow(/only the owner, at a terminal/);
    await editRules(db, OWNER, TTY, "mode", "audit");
    expect(loadRules(db).mode).toBe("audit");
    writeFileSync(permsFile(db), JSON.stringify({ mode: "audit", allow: [], ask: [], deny: [] }));
    expect(loadRules(db).mode).toBe("explicit");
  });

  test("every registered command has a class; the CLI-only secrets and perms lines are secret", () => {
    const missing = [...BY_NAME.keys()].filter((n) => !classify(n.replace(/\./g, " ")));
    expect(missing).toEqual([]);
    for (const line of ["secrets set DEMO_KEY", "secrets push DEMO_KEY --host alpha", "secrets run DEMO_KEY -- glab api", "perms allow x", "settings set a b", "backup create"])
      expect(classify(line)?.kind).toBe("secret");
    expect(classify("item purge 3")?.id).toBe("A7");
    expect(classify("item trash 3")?.id).toBe("P2");
    expect(CLASSES.every((k) => k.commands.length)).toBe(true);
  });
});

describe("audit mode", () => {
  test("a P-go command with no rule runs as the owner and is journaled with its class and exit 0", async () => {
    const id = await item();
    await expect(call(db, "item.trash", { id }, agent)).rejects.toThrow(/owner or the master/); // explicit: its own checks
    expect(last()).toMatchObject({ decision: "passed", mode: "explicit", exit: 1, pane: "worker", session: "s-9" });
    await editRules(db, OWNER, TTY, "mode", "audit");
    await call(db, "item.trash", { id }, agent);
    expect(last()).toMatchObject({ command: `item trash ${id}`, decision: "allowed", class: "P2", mode: "audit", exit: 0, actor: "cli:worker", pane: "worker", session: "s-9" });
    expect(last().by).toMatch(/^class P2: /);
  });

  test("an A-gate command and a secrets command are refused and journaled, with no rule", async () => {
    await editRules(db, OWNER, TTY, "mode", "audit");
    const id = await item();
    await expect(call(db, "item.purge", { id }, agent)).rejects.toThrow(/refused \(class A7 \(A-gate\)/);
    expect(last()).toMatchObject({ command: `item purge ${id}`, decision: "refused", class: "A7", exit: 1 });
    await expect(call(db, "secrets.allow", { name: "DEMO_KEY", command: '["glab","api"]' }, agent)).rejects.toThrow(/need an exact allow rule/);
    expect(last()).toMatchObject({ decision: "refused", class: "secret" });
    await expect(call(db, "settings.set", { key: "procs.poll_s", value: "5" }, agent)).rejects.toThrow(/need an exact allow rule/);
  });

  test("a secrets command needs an exact rule: a wildcard allow isn't enough in audit mode", async () => {
    await editRules(db, OWNER, TTY, "allow", "secrets allow *");
    await editRules(db, OWNER, TTY, "mode", "audit");
    await expect(call(db, "secrets.allow", { name: "DEMO_KEY", command: '["glab","api"]' }, agent)).rejects.toThrow(/needs an exact rule, not "secrets allow \*"/);
  });
});

describe("the journal", () => {
  test("never holds a value: the command goes through the value guard, in the table and the review", async () => {
    await editRules(db, OWNER, TTY, "mode", "audit");
    const value = "sk-live0123456789abcdefghij";
    await call(db, "item.add", { table: "Inbox", title: `rotate ${value}` }, agent);
    const r = last();
    expect(r.command).not.toContain(value);
    expect(r.command).toContain("[redacted]");
    expect(r.redacted).toBe(1);
    const dump = JSON.stringify(db.query("SELECT * FROM perm_journal").all());
    expect(dump).not.toContain(value);
    expect(reviewLines(db, {}).text).not.toContain(value);
    await expect(review(db, OWNER, TTY, "accept", r.id)).rejects.toThrow(/had a value taken out/);
  });

  test("tamper-evident: an edited row, a removed row and a cut-off end each break the chain", async () => {
    await editRules(db, OWNER, TTY, "mode", "audit");
    for (const t of ["a", "b", "c"]) await call(db, "item.add", { table: "Inbox", title: t }, agent);
    expect(journal.verify(db)).toMatchObject({ ok: true });
    expect(() => db.run("UPDATE perm_journal SET exit = 0")).toThrow(/append-only/);
    expect(() => db.run("DELETE FROM perm_journal")).toThrow(/append-only/);
    const copy = open(`${dir}/copy.db`);
    copy.exec(`ATTACH '${dir}/t.db' AS src`);
    journal.ensure(copy);
    copy.exec("INSERT INTO perm_journal SELECT * FROM src.perm_journal; INSERT OR REPLACE INTO perm_meta SELECT * FROM src.perm_meta WHERE key = 'journal_head'; DETACH src");
    expect(journal.verify(copy)).toMatchObject({ ok: true });
    const [a, b] = copy.query<{ id: number }, []>("SELECT id FROM perm_journal ORDER BY id DESC LIMIT 2").all().map((r) => r.id);
    copy.exec("DROP TRIGGER perm_journal_no_update; DROP TRIGGER perm_journal_no_delete");
    copy.run("UPDATE perm_journal SET decision = 'refused' WHERE id = ?", [b]);
    expect(journal.verify(copy)).toMatchObject({ ok: false, at: b, why: expect.stringMatching(/changed after it was written/) });
    copy.run("UPDATE perm_journal SET decision = 'allowed' WHERE id = ?", [b]);
    copy.run("DELETE FROM perm_journal WHERE id = ?", [b]);
    expect(journal.verify(copy)).toMatchObject({ ok: false, at: a, why: expect.stringMatching(/doesn't follow/) });
    copy.run("DELETE FROM perm_journal WHERE id = ?", [a]);
    expect(journal.verify(copy)).toMatchObject({ ok: false, why: expect.stringMatching(/ends before its recorded head/) });
    closeDb(copy);
  });
});

describe("the owner's review", () => {
  test("accept makes the entry's command an exact rule; revoke removes it; the count follows", async () => {
    await editRules(db, OWNER, TTY, "mode", "audit");
    const before = journal.needsReview(db);
    const id = await item();
    await call(db, "item.trash", { id }, agent);
    const e = last();
    expect(journal.needsReview(db)).toBe(before + 1);
    expect(brief(db, id).compact).toMatch(/\nperms: \d+ agent commands? to review \(chaos perms review --needs\)$/);
    await expect(review(db, agent, TTY, "accept", e.id)).rejects.toThrow(/only the owner/);
    await review(db, OWNER, TTY, "accept", e.id);
    expect(loadRules(db).file.allow).toContain(`item trash ${id}`);
    expect(journal.needsReview(db)).toBe(before);
    await editRules(db, OWNER, TTY, "mode", "explicit");
    await call(db, "item.restore", { id }, OWNER);
    await call(db, "item.trash", { id }, agent); // explicit mode now: the exact rule lets it through
    expect(last()).toMatchObject({ decision: "allowed", by: `rule allow: item trash ${id}`, class: "P2", exit: 0 });
    await review(db, OWNER, TTY, "revoke", e.id);
    expect(loadRules(db).file.allow).not.toContain(`item trash ${id}`);
    const r = journal.list(db, { limit: 1 })[0];
    expect(r).toMatchObject({ decision: "review", review: "revoke", ref: e.id, by: `removed allow item trash ${id}` });
    expect(journal.verify(db)).toMatchObject({ ok: true });
  });

  test("review lists by pane, refusals only, and since a time; --short is one line each; seen only marks an entry", async () => {
    await editRules(db, OWNER, TTY, "mode", "audit");
    const t0 = Date.now();
    await call(db, "item.add", { table: "Inbox", title: "listed" }, agent);
    await expect(call(db, "table.delete", { name: "Inbox" }, agent)).rejects.toThrow();
    const short = reviewLines(db, { since: t0, short: true });
    expect(short.text.split("\n")[0]).toMatch(/^\d+ to review .* · chain ok, \d+ rows$/);
    expect(short.text).toMatch(/\n#\d+ \S+ \S+ worker allowed P2 exit 0 \| item add Inbox listed \[to review\]/);
    expect(short.text).toMatch(/\n#\d+ \S+ \S+ worker refused A7 exit 1 \| table delete Inbox$/);
    expect(reviewLines(db, { since: t0, denied: true }).rows.map((r) => r.class)).toEqual(["A7"]);
    expect(reviewLines(db, { since: t0, by: "nobody" }).rows).toEqual([]);
    expect(journal.parseSince("2h", 10_000_000)).toBe(10_000_000 - 7_200_000);
    const n = journal.needsReview(db);
    const allowed = reviewLines(db, { since: t0, needs: true }).rows[0];
    await review(db, OWNER, TTY, "seen", allowed.id);
    expect(journal.needsReview(db)).toBe(n - 1);
    expect(loadRules(db).file.allow).not.toContain(allowed.command);
  });
});
