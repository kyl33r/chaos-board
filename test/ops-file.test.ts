// Op files (ops-file.ts, docs/ops.md): the parser refuses anything that could run a shell, take a free-form
// argument, or write without a verify and an undo; the digest covers the file and every script it names.
import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { bindArgs, parseOp } from "../ops-file";
import { CLEAN, PIN } from "./ops-fixtures";

const opsDir = mkdtempSync(`${tmpdir()}/chaos-opsfile-`);
afterAll(() => rmSync(opsDir, { recursive: true, force: true }));
const write = (name: string, text: string) => { const p = `${opsDir}/${name}.op.toml`; writeFileSync(p, text); return p; };
const refusal = (text: string, name = "bad-op") => { try { parseOp(write(name, text)); return null; } catch (e) { return (e as Error).message; } finally { rmSync(`${opsDir}/${name}.op.toml`, { force: true }); } };

test("the parser refuses a shell, program text, a wide slot, an unknown check, and a write with no verify or undo", () => {
  const base = PIN.replace('name = "app-pin"', 'name = "bad-op"');
  expect(refusal(base.replace('argv = ["git", "-C", "~/app", "checkout", "--detach", "{tag}"]', 'argv = ["sh", "-c", "git checkout {tag}"]'))).toContain("never a shell");
  expect(refusal(base.replace('argv = ["git", "-C", "~/app", "checkout", "--detach", "{tag}"]', 'argv = ["/bin/bash", "x"]'))).toContain("never a shell");
  expect(refusal(base.replace('argv = ["git", "-C", "~/app", "checkout", "--detach", "{tag}"]', 'argv = ["python3", "-c", "print(1)"]'))).toContain("program text");
  expect(refusal(base.replace("pattern = '^v\\d+\\.\\d+\\.\\d+$'", () => "pattern = '^.*$'"))).toContain("too wide");
  expect(refusal(base.replace("pattern = '^v\\d+\\.\\d+\\.\\d+$'", "pattern = 'v.*'"))).toContain("anchored");
  expect(refusal(base.replace('check = ["load-below", "6"]', 'check = ["curl-ok", "x"]'))).toContain("isn't a built-in check");
  expect(refusal(base.replace('check = ["load-below", "6"]', 'check = ["load-below"]'))).toContain("takes 1 argument");
  expect(refusal(base.replace("{tag}\"]\n[apply]", "{branch}\"]\n[apply]"))).toContain("{branch}");
  expect(refusal(base.replace(/\[verify\][\s\S]*?expect = "\{tag\}"\n/, ""))).toContain("needs a [verify]");
  expect(refusal(base.replace(/\[rollback\][\s\S]*$/, ""))).toContain("needs a [rollback]");
  expect(refusal(base.replace('class = "reversible-write"', 'class = "yolo"'))).toContain("class must be one of");
  expect(refusal(base.replace('timeout = "10m"', 'timeout = "10m"\nfleetq = { label = "macos" }'))).toContain("fleetq doesn't expand");
  expect(refusal(PIN)).toContain("must be named app-pin.op.toml"); // written as bad-op.op.toml
  const destr = CLEAN.replace('name = "scratch-clean"', 'name = "bad-op"');
  expect(refusal(`${destr}[apply]\nargv = ["rm", "-r", "x"]\n`)).toContain("never applies anything itself");
  expect(refusal(destr.replace(/\[prepare\][\s\S]*$/, ""))).toContain("needs a [prepare]");
  expect(refusal(destr.replace(/line = .*\n/, ""))).toContain("one of them");
  expect(refusal(destr.replace(/line = .*\n/, "print = 'do {thing}'\n"))).toContain("{thing}");
  expect(refusal(base.replace(/\[apply\][\s\S]*$/, "").replace('class = "reversible-write"', 'class = "read"'))).toBeNull();
  expect(refusal(base.replace(/\[rollback\][\s\S]*$/, "").replace('timeout = "10m"', 'timeout = "10m"\nrollback = "none: nothing persists"'))).toBeNull(); // top level, before any [table]
});

test("the digest covers the op file and the scripts it names; arguments must match their slots", () => {
  mkdirSync(`${opsDir}/bin`, { recursive: true });
  writeFileSync(`${opsDir}/bin/report.sh`, "echo one\n");
  const text = 'name = "host-report"\npurpose = "Report disk"\nclass = "read"\nmachines = ["local"]\ntimeout = "1m"\n[dry_run]\nargv = ["./bin/report.sh"]\n';
  const a = parseOp(write("host-report", text));
  expect(a.scripts).toEqual([`${opsDir}/bin/report.sh`]);
  writeFileSync(`${opsDir}/bin/report.sh`, "echo two\n");
  expect(parseOp(write("host-report", text)).digest).not.toBe(a.digest);
  const pin = parseOp(write("app-pin", PIN));
  expect(bindArgs(pin, { tag: "v1.4.3" })).toEqual({ tag: "v1.4.3" });
  expect(() => bindArgs(pin, {})).toThrow("needs --tag");
  expect(() => bindArgs(pin, { tag: "v1.4.3 && x" })).toThrow("doesn't match");
  expect(parseOp(write("scratch-clean", CLEAN)).approval).toBe("owner-line");
});
