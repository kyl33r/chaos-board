// chaos ops (docs/ops.md): grants are the owner's, at a terminal, bound to the op's digest, at most 14 days; a
// run checks, applies, verifies and rolls back, and every outcome is one journal row. A fake executor
// stands in for every machine.
import "./owner-probe";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import * as ops from "../ops";
import { verify } from "../perm-journal";
import { listLines as permsList } from "../perms";
import { CLEAN, PIN } from "./ops-fixtures";

const dir = mkdtempSync(`${tmpdir()}/chaos-ops-`);
const opsDir = `${dir}/ops`;
require("node:fs").mkdirSync(opsDir);
process.env.CHAOS_OPS_DIR = opsDir;
process.env.CHAOS_NO_NOTIFY = "1";
const db = open(`${dir}/t.db`);
afterAll(() => { closeDb(db); rmSync(dir, { recursive: true, force: true }); });

const owner: Ctx = { actor: "cli:owner", role: "owner" };
const agent: Ctx = { actor: "cli:alpha", role: "agent" };

const write = (name: string, text: string) => { const p = `${opsDir}/${name}.op.toml`; writeFileSync(p, text); return p; };

/** A machine: answers by the argv's words; records every call. */
function fake(o: { head?: string[]; describe?: () => string; load?: number; dirty?: boolean; applyCode?: number; rollbackCode?: number; applyWait?: boolean; jobs?: ops.FqJob[]; prepare?: string } = {}) {
  const calls: string[] = [];
  let head = (o.head ?? ["aaa111", "aaa111"]).slice();
  const ex: ops.Executor = {
    async run(_m, argv, r) {
      const line = argv.join(" ");
      calls.push(line);
      if (argv[0] === "uptime") return { code: 0, out: `10:00 up 3 days, load averages: ${o.load ?? 2.1} 1.9 1.8` };
      if (argv[0] === "df") return { code: 0, out: "Filesystem 1024-blocks Used Available Capacity\n/dev/disk3 1000000000 500000000 62914560 50% /" };
      if (line.includes("status --porcelain")) return { code: 0, out: o.dirty ? " M a.ts" : "" };
      if (line.includes("log --oneline")) return { code: 0, out: "8c1d2e0 Release 1.4.3" };
      if (line.includes("rev-parse HEAD")) return { code: 0, out: head.shift() ?? "aaa111" };
      if (line.includes("checkout --detach v")) {
        if (o.applyWait) await new Promise<void>((res) => r.signal.addEventListener("abort", () => res(), { once: true }));
        if (r.signal.aborted) return { code: 124, out: "", aborted: true };
        return { code: o.applyCode ?? 0, out: "" };
      }
      if (line.includes("checkout --detach aaa")) return { code: o.rollbackCode ?? 0, out: "" };
      if (line.includes("describe --tags")) return { code: 0, out: o.describe?.() ?? "v1.4.3" };
      if (argv[0] === "chaos") return { code: 0, out: o.prepare ?? "Clean build-1: 3 worktrees\napply: chaos storage clean --request 57 --apply (the owner only)" };
      return { code: 0, out: "" };
    },
    async fleetqJobs() { return o.jobs ?? []; },
    async cancel(id) { calls.push(`cancel ${id}`); },
    async ghLogin() { return "alpha"; },
  };
  return { ex, calls };
}

beforeEach(() => {
  for (const t of ["ops_grants", "ops_runs", "ops_meta", "ops_versions"]) { ops.ensure(db); db.run(`DELETE FROM ${t}`); }
  db.run("DELETE FROM items WHERE key LIKE 'ops:%'");
  write("app-pin", PIN); write("scratch-clean", CLEAN);
});

test("a grant is the owner's at a terminal, at most 14 days, never for destructive ops, and an edit to the op voids it, even put back", () => {
  const now = Math.floor(Date.now() / 1000);
  const soon = new Date((now + 3 * 86400) * 1000).toISOString().slice(0, 10);
  expect(() => ops.grant(db, agent, { tty: false, op: "app-pin", until: soon })).toThrow("only the owner, at a terminal");
  expect(() => ops.grant(db, owner, { tty: false, op: "app-pin", until: soon })).toThrow("only the owner, at a terminal");
  expect(() => ops.grant(db, { ...owner, granted: "allow ops *" }, { tty: true, op: "app-pin", until: soon })).toThrow("only the owner, at a terminal");
  expect(ops.grant(db, owner, { tty: true, op: "app-pin", until: new Date((now + 200 * 86400) * 1000).toISOString().slice(0, 10) }).until).toBeLessThanOrEqual(now + 90 * 86400 + 60); // clamped to grants.max_duration
  expect(() => ops.grant(db, owner, { tty: true, op: "app-pin", until: "2001-01-01" })).toThrow("has passed");
  expect(() => ops.grant(db, owner, { tty: true, op: "scratch-clean", until: soon })).toThrow("no grant can cover it");
  const g = ops.grant(db, owner, { tty: true, op: "app-pin", until: soon });
  const op = ops.findOp(db, "app-pin");
  expect(g.digest).toBe(op.digest);
  expect("grant" in ops.grantFor(db, op)).toBe(true);
  write("app-pin", `${PIN}# one more line\n`);
  expect((ops.grantFor(db, ops.findOp(db, "app-pin")) as { why: string }).why).toContain("changed since its grant");
  write("app-pin", PIN); // byte for byte: the old digest, but a new version
  expect((ops.grantFor(db, ops.findOp(db, "app-pin")) as { why: string }).why).toContain("changed and put back since its grant (version 1 → 3)");
  expect(ops.grant(db, owner, { tty: true, op: "app-pin", until: soon }).version).toBe(3);
  expect("grant" in ops.grantFor(db, ops.findOp(db, "app-pin"))).toBe(true);
  // a grant written straight into the table, with no owner entry in the journal, counts for nothing
  db.run("UPDATE ops_grants SET revoked_at = 1");
  db.run("INSERT INTO ops_grants (op, digest, until, by, at, journal) VALUES ('app-pin', ?, ?, 'cli:alpha', ?, 1)", [op.digest, now + 86400, now]);
  expect((ops.grantFor(db, op) as { why: string }).why).toContain("no matching owner entry");
  expect(ops.revoke(db, agent, "app-pin")).toBe(1); // anyone may take power away
  expect((ops.grantFor(db, op) as { why: string }).why).toContain("has no grant");
});

test("an agent with no grant is refused before anything runs, and the owner is asked on Needs You with the line", async () => {
  const { ex, calls } = fake();
  const r = await ops.runOp(db, agent, "app-pin", { tag: "v1.4.3" }, { exec: ex });
  expect(r.outcome).toBe("refused");
  expect(r.why).toBe("app-pin has no grant");
  expect(calls).toEqual([]);
  const item = db.query<{ title: string; meta: string }, [number]>("SELECT title, meta FROM items WHERE id = ?").get(r.needs!)!;
  expect(item.title).toContain("Grant app-pin?");
  expect(item.meta).toMatch(/run: chaos ops grant app-pin --until \d{4}-\d{2}-\d{2} --holder alpha/);
  // the same line on the refusal itself, so a pane can relay it, in local time
  const week = new Date(Date.now() + 7 * 86400e3), p2 = (n: number) => String(n).padStart(2, "0");
  // the line binds the grant to the pane that asked (grant-ledger.ts)
  expect(r.ask).toBe(`chaos ops grant app-pin --until ${week.getFullYear()}-${p2(week.getMonth() + 1)}-${p2(week.getDate())} --holder alpha`);
  expect(ops.resultLines(r)).toContain(`  run: ${r.ask}   (the owner, at a terminal)`);
  await expect(ops.runOp(db, agent, "app-pin", { tag: "main; rm -rf /" }, { exec: ex })).rejects.toThrow("doesn't match");
  await expect(ops.runOp(db, agent, "app-pin", { tag: "v1.4.3", force: true }, { exec: ex })).rejects.toThrow("no argument --force");
});

test("under a grant: checks, dry run, record, apply, verify; a failed check stops before apply", async () => {
  ops.grant(db, owner, { tty: true, op: "app-pin", until: new Date(Date.now() + 86400e3).toISOString().slice(0, 10) });
  const dirty = fake({ dirty: true });
  const no = await ops.runOp(db, agent, "app-pin", { tag: "v1.4.3" }, { exec: dirty.ex });
  expect(no.outcome).toBe("refused");
  expect(no.why).toContain("~/app is clean");
  expect(dirty.calls.some((c) => c.includes("checkout"))).toBe(false);

  const { ex, calls } = fake();
  const r = await ops.runOp(db, agent, "app-pin", { tag: "v1.4.3" }, { exec: ex });
  expect(r.outcome).toBe("ok");
  expect(r.steps.map((s) => s.step)).toEqual(["dry run", "record", "apply", "verify"]);
  expect(calls).toContain("git -C ~/app checkout --detach v1.4.3");
  expect(r.before).toEqual({ load: 2.1, free: 60 * 2 ** 30 });
  expect(r.run_record).toBeNumber();
  expect(ops.statusLines(db)[1]).toContain("app-pin until");
});

test("a verify that fails rolls back to the recorded commit and checks it; a failed rollback blocks the op until the owner clears it", async () => {
  ops.grant(db, owner, { tty: true, op: "app-pin", until: new Date(Date.now() + 86400e3).toISOString().slice(0, 10) });
  const a = fake({ describe: () => "v1.4.2" });
  const r = await ops.runOp(db, agent, "app-pin", { tag: "v1.4.3" }, { exec: a.ex, notify: () => {} });
  expect(r.outcome).toBe("rolled-back");
  expect(r.why).toContain("verify expected v1.4.3, got v1.4.2");
  expect(a.calls).toContain("git -C ~/app checkout --detach aaa111");
  expect(r.needs).toBeNumber();

  const b = fake({ describe: () => "v1.4.2", rollbackCode: 1 });
  let told = "";
  const f = await ops.runOp(db, agent, "app-pin", { tag: "v1.4.3" }, { exec: b.ex, notify: (t) => { told = t; } });
  expect(f.outcome).toBe("rollback-failed");
  expect(told).toBe("Op app-pin: rollback-failed");
  const blocked = await ops.runOp(db, agent, "app-pin", { tag: "v1.4.3" }, { exec: fake().ex });
  expect(blocked.why).toContain("failed to roll back");
  expect(() => ops.clear(db, agent, false, "app-pin")).toThrow("only the owner");
  expect(ops.clear(db, owner, true, "app-pin")).toBe(1);
  expect((await ops.runOp(db, agent, "app-pin", { tag: "v1.4.3" }, { exec: fake().ex })).outcome).toBe("ok");
});

test("halt: a running op stops and rolls back, every grant goes, and runs refuse until the owner resumes", async () => {
  ops.grant(db, owner, { tty: true, op: "app-pin", until: new Date(Date.now() + 86400e3).toISOString().slice(0, 10) });
  const ctl = new AbortController();
  const { ex, calls } = fake({ applyWait: true });
  const p = ops.runOp(db, agent, "app-pin", { tag: "v1.4.3" }, { exec: ex, signal: ctl.signal, notify: () => {} });
  while (!calls.some((c) => c.includes("checkout --detach v"))) await Bun.sleep(1);
  const h = ops.halt(db, agent, () => ctl.abort()); // the real one sends SIGTERM; the CLI turns it into this abort
  expect(h.revoked).toEqual(["app-pin"]);
  expect(h.stopped).toHaveLength(1);
  const r = await p;
  expect(r.outcome).toBe("halted");
  expect(calls).toContain("git -C ~/app checkout --detach aaa111");
  expect((await ops.runOp(db, owner, "app-pin", { tag: "v1.4.3" }, { exec: fake().ex, tty: true })).why).toContain("halted");
  expect(() => ops.resume(db, agent, false)).toThrow("only the owner");
  ops.resume(db, owner, true);
  expect((await ops.runOp(db, agent, "app-pin", { tag: "v1.4.3" }, { exec: fake().ex })).why).toBe("app-pin has no grant"); // halt revoked it
});

test("a destructive op only prepares and prints the owner's line, with or without a grant", async () => {
  const { ex, calls } = fake();
  const r = await ops.runOp(db, agent, "scratch-clean", {}, { exec: ex });
  expect(r.outcome).toBe("prepared");
  expect(r.line).toBe("chaos storage clean --request 57 --apply");
  expect(calls).toEqual(["chaos storage clean request build-1 --candidates ~/scratch --reason scratch"]);
  expect(ops.resultLines(r).join("\n")).toContain("type this to apply: chaos storage clean --request 57 --apply");
});

test("an owner-line op can print fixed text; git-files-unchanged refuses when the lockfiles differ", async () => {
  write("scratch-clean", CLEAN.replace(/line = .*\n/, "print = 'run on build-1: tidy --apply'\n"));
  const r = await ops.runOp(db, agent, "scratch-clean", {}, { exec: fake().ex });
  expect(r).toMatchObject({ outcome: "prepared", line: "run on build-1: tidy --apply" });
  write("app-pin", PIN.replace('[[pre]]\ncheck = ["load-below", "6"]', '[[pre]]\ncheck = ["git-files-unchanged", "~/app", "{tag}", "bun.lock,package.json"]\nmessage = "the lockfiles are the same"\n[[pre]]\ncheck = ["load-below", "6"]'));
  const differ = fake();
  const run = differ.ex.run.bind(differ.ex);
  differ.ex.run = async (m, argv, o) => (argv.includes("diff") ? (differ.calls.push(argv.join(" ")), { code: 1, out: "" }) : run(m, argv, o));
  const d = await ops.runOp(db, agent, "app-pin", { tag: "v1.4.3" }, { exec: differ.ex, dryRun: true });
  expect(d.checks[0]).toMatchObject({ ok: false, saw: "bun.lock,package.json differ between HEAD and v1.4.3" });
  expect(differ.calls).toContain("git -C ~/app diff --quiet HEAD v1.4.3 -- bun.lock package.json");
});

test("no-fleetq-job sees a running job by label prefix; a dry run changes nothing and needs no grant", async () => {
  write("app-pin", PIN.replace('[[pre]]\ncheck = ["load-below", "6"]', '[[pre]]\ncheck = ["no-fleetq-job", "run=nightly"]\nmessage = "no nightly job running"\n[[pre]]\ncheck = ["load-below", "6"]'));
  const busy = fake({ jobs: [{ id: "j1", state: "running", labels: ["build-1", "run=nightly-a"] }, { id: "j0", state: "succeeded", labels: ["run=nightly-old"] }] });
  const r = await ops.runOp(db, agent, "app-pin", { tag: "v1.4.3" }, { exec: busy.ex, dryRun: true });
  expect(r.outcome).toBe("refused");
  expect(r.checks[0]).toMatchObject({ ok: false, saw: "1 running: build-1 run=nightly-a" });
  const idle = fake({ jobs: [{ id: "j0", state: "succeeded", labels: ["run=nightly-old"] }] });
  const d = await ops.runOp(db, agent, "app-pin", { tag: "v1.4.3" }, { exec: idle.ex, dryRun: true, requestGrant: true });
  expect(d.outcome).toBe("dry-run");
  expect(d.needs).toBeNumber();
  expect(idle.calls.some((c) => c.includes("checkout"))).toBe(false);
});

test("every outcome is one row in the hash-chained journal, and the chain holds", async () => {
  const before = db.query<{ n: number }, []>("SELECT COUNT(*) n FROM perm_journal").get()!.n;
  await ops.runOp(db, agent, "app-pin", { tag: "v1.4.3" }, { exec: fake().ex });
  ops.grant(db, owner, { tty: true, op: "app-pin", until: new Date(Date.now() + 86400e3).toISOString().slice(0, 10) });
  await ops.runOp(db, agent, "app-pin", { tag: "v1.4.3" }, { exec: fake().ex });
  const rows = db.query<{ command: string; decision: string; class: string }, [number]>("SELECT command, decision, class FROM perm_journal WHERE id > ? ORDER BY id").all(before);
  expect(rows.map((r) => [r.command.split(" --digest")[0].replace(/--until \S+/, "--until T"), r.decision])).toEqual([
    ["ops run app-pin --tag v1.4.3", "refused"], ["ops grant app-pin --until T", "allowed"], ["ops run app-pin --tag v1.4.3", "allowed"],
  ]);
  expect(rows.every((r) => r.class === "ops")).toBe(true);
  expect(verify(db).ok).toBe(true);
});

test("a standing capability record shows in ops list, ops describe and perms list, and grants nothing", () => {
  const cap = `name = "app-push"
summary = "Push the app checkout to main as alpha"
how = "push URL on the ssh alias github-alpha; git config chaos.account alpha"
use = ["git -C ~/app push origin HEAD:main"]
requires = ["the pre-push guard passes"]
never = ["gh auth switch"]
owner_only = ["tags and releases"]
owner_rules = ["Bash(git -C ~/app push origin HEAD:main)"]
granted_by = "the owner"
granted_at = "2026-12-24"
recorded_by = "agent alpha, on the owner's word"
`;
  writeFileSync(`${opsDir}/app-push.cap.toml`, cap);
  try {
    expect(ops.listLines(db).join("\n")).toContain("Standing capabilities");
    expect(permsList(db).join("\n")).toContain("use       git -C ~/app push origin HEAD:main");
    expect(ops.describeLines(db, "app-push")[0]).toBe("app-push: Push the app checkout to main as alpha");
    expect(permsList(db).join("\n")).toContain("rule      Bash(git -C ~/app push origin HEAD:main)  (the owner adds it; a record grants nothing)");
    writeFileSync(`${opsDir}/app-push.cap.toml`, cap.replace('granted_at = "2026-12-24"', 'granted_at = "soon"'));
    expect(ops.listLines(db).join("\n")).toContain("refused file app-push.cap.toml: app-push.cap.toml: granted_at is a date");
  } finally { rmSync(`${opsDir}/app-push.cap.toml`, { force: true }); }
});
