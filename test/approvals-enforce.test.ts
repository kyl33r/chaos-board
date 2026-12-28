// Enforcement at the resource (docs/owner-approvals.md, "Harness-agnostic by design"): a merge op that declares
// `approves` applies only for a caller holding an owner approval for exactly that action. The caller here is a plain
// shell script: no harness, no hooks, no terminal. It is refused without the approval, allowed once with it, and
// refused again once it is used, or when the approval names another pane.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { approve, relay, terminal } from "../owner-approvals";
import { mint } from "../agent-tokens";
import { actorFor, call } from "../api";
import { parseOp } from "../ops-file";

const root = mkdtempSync(`${tmpdir()}/chaos-enforce-`);
const dbPath = `${root}/t.db`, ops = `${root}/ops`, script = `${root}/agent.sh`;
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const OP = `name = "marker-merge"
purpose = "Merge a change (a test marker stands in for the merge)"
class = "merge"
machines = ["local"]
timeout = "1m"
approves = "merge {ref} at {sha}"
rollback = "none: a test marker"
[args.ref]
pattern = '^![0-9]+$'
help = "the merge request"
[args.sha]
pattern = '^[0-9a-f]{7,40}$'
help = "its head commit"
[args.out]
pattern = '^/[A-Za-z0-9_./-]+$'
help = "the marker file"
[apply]
argv = ["touch", "{out}"]
[verify]
argv = ["ls", "{out}"]
expect = "{out}"
`;
let db: ReturnType<typeof open>;
let runnerTok = "";
beforeAll(() => {
  mkdirSync(ops);
  writeFileSync(`${ops}/marker-merge.op.toml`, OP);
  writeFileSync(script, '#!/bin/sh\nexec "$BUN" "$CLI" ops run marker-merge --ref "!123" --sha abcdef12 --out "$OUT"\n');
  db = open(dbPath);
  terminal.check = () => null;
  runnerTok = mint(db, OWNER, { pane: "script-runner", ownerAtTerminal: true }).token;
});
afterAll(() => { closeDb(db); rmSync(root, { recursive: true, force: true }); });

/** The script, as a process of its own: its identity is its board token, with no tty and no cmux surface (OM_PANE alone names no one). */
function runScript(out: string, token: string | null = runnerTok, pane = "script-runner") {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v != null && !/^(CMUX_|OM_PANE|CLAUDE)/.test(k)) env[k] = v;
  Object.assign(env, { CHAOS_DB: dbPath, CHAOS_OPS_DIR: ops, OM_PANE: pane, BUN: process.execPath, CLI: `${import.meta.dir}/../cli.ts`, OUT: out, CHAOS_NO_NOTIFY: "1" }, token ? { CHAOS_AGENT_TOKEN: token } : {});
  const p = Bun.spawnSync(["sh", script], { env, stdin: "ignore" });
  return { code: p.exitCode, text: `${p.stdout}${p.stderr}` };
}

test("a plain script is refused a merge op without an owner approval, allowed once with one, refused after", () => {
  const first = runScript(`${root}/m1`);
  expect(first.code).not.toBe(0);
  expect(first.text).toContain('needs an owner approval for "merge !123 at abcdef12"');
  expect(existsSync(`${root}/m1`)).toBe(false);

  const a = approve(db, OWNER, { what: "merge !123 at abcdef12", for: "script-runner" });
  const second = runScript(`${root}/m2`);
  expect(second.code).toBe(0);
  expect(second.text).toContain(`under owner approval A${a.id}`);
  expect(existsSync(`${root}/m2`)).toBe(true);

  const third = runScript(`${root}/m3`);
  expect(third.code).not.toBe(0);
  expect(third.text).toMatch(/used up/);
  expect(existsSync(`${root}/m3`)).toBe(false);
});

test("an approval for another pane doesn't let this one run the op", () => {
  approve(db, OWNER, { what: "merge !123 at abcdef12", for: "other-pane" });
  const r = runScript(`${root}/m4`);
  expect(r.code).not.toBe(0);
  expect(existsSync(`${root}/m4`)).toBe(false);
});

test("only merge and release ops may apply under an approval: a publish op with approves is refused when loaded", () => {
  const path = `${root}/pkg-publish.op.toml`;
  const text = OP.replace('name = "marker-merge"', 'name = "pkg-publish"').replace('class = "merge"', 'class = "publish"');
  expect(() => parseOp(path, text)).toThrow(/approves is only for merge and release ops/);
});

test("without its token: in warn (the default) the script runs as before, labelled in the journal; in enforce it is an unknown agent", async () => {
  approve(db, OWNER, { what: "merge !123 at abcdef12", for: "script-runner" });
  const w = runScript(`${root}/m5`, null);
  expect(w.code).toBe(0);
  expect(db.query<{ actor: string }, []>("SELECT actor FROM perm_journal WHERE mode = 'ops' ORDER BY id DESC LIMIT 1").get()!.actor).toBe("cli:script-runner (unknown: no token)");
  approve(db, OWNER, { what: "merge !123 at abcdef12", for: "script-runner" });
  await call(db, "settings.set", { key: "agents.tokens", value: "enforce" }, OWNER);
  const r = runScript(`${root}/m6`, null);
  expect(r.code).not.toBe(0);
  expect(r.text).toMatch(/unknown agent/);
  expect(existsSync(`${root}/m6`)).toBe(false);
  expect(runScript(`${root}/m6b`).code).toBe(0); // the same approval, with the token
  await call(db, "settings.set", { key: "agents.tokens", value: "warn" }, OWNER);
});

test("an approval relayed by the master lets the script run the op once", async () => {
  const master = await actorFor(db, "cli", { env: { CHAOS_AGENT_TOKEN: mint(db, OWNER, { pane: "pane-master", master: true, ownerAtTerminal: true }).token } });
  const a = relay(db, master, { what: "merge !123 at abcdef12", for: "script-runner", quote: "merge !123, go" });
  const ok = runScript(`${root}/m7`);
  expect(ok.text).toContain(`under owner approval A${a.id}`);
  expect(existsSync(`${root}/m7`)).toBe(true);
  expect(runScript(`${root}/m8`).code).not.toBe(0);
});
