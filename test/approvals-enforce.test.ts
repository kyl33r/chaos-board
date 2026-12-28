// Enforcement at the resource (docs/owner-approvals.md, "Harness-agnostic by design"): a merge op that declares
// `approves` applies only for a caller holding an owner approval for exactly that action. The caller here is a plain
// shell script: no harness, no hooks, no terminal. It is refused without the approval, allowed once with it, and
// refused again once it is used, or when the approval names another pane.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { approve, terminal } from "../owner-approvals";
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
beforeAll(() => {
  mkdirSync(ops);
  writeFileSync(`${ops}/marker-merge.op.toml`, OP);
  writeFileSync(script, '#!/bin/sh\nexec "$BUN" "$CLI" ops run marker-merge --ref "!123" --sha abcdef12 --out "$OUT"\n');
  db = open(dbPath);
  terminal.check = () => null;
});
afterAll(() => { closeDb(db); rmSync(root, { recursive: true, force: true }); });

/** The script, as a process of its own: its identity is its agent id (OM_PANE), with no tty and no cmux surface. */
function runScript(out: string, pane = "script-runner") {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v != null && !/^(CMUX_|OM_PANE|CLAUDE)/.test(k)) env[k] = v;
  Object.assign(env, { CHAOS_DB: dbPath, CHAOS_OPS_DIR: ops, OM_PANE: pane, BUN: process.execPath, CLI: `${import.meta.dir}/../cli.ts`, OUT: out, CHAOS_NO_NOTIFY: "1" });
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
