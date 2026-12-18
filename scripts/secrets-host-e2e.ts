#!/usr/bin/env bun
// Live check of `board secrets run NAME --host H -- <command>` over real ssh, with a dummy value made up
// here (the Keychain is never touched). On the host it makes a temp folder holding a small script, runs it
// with the dummy exported, checks the output is scrubbed and that nothing on the host holds the value, then
// removes the folder. Through the real CLI, an agent without a rule is refused before any ssh.
// Usage: bun scripts/secrets-host-e2e.ts <ssh-target>
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { randomBytes } from "node:crypto";
import { open, UI, type Ctx } from "../store";
import { setSetting } from "../settings";
import { deps } from "../central";
import { parseRun, runOnHost } from "../secret-guard";
import { editRules, gate } from "../perms";
import { call } from "../api";

const target = process.argv[2];
if (!target) { console.error("usage: bun scripts/secrets-host-e2e.ts <ssh-target>"); process.exit(2); }
const dir = mkdtempSync(`${tmpdir()}/chaos-hoste2e-`);
const db = open(`${dir}/board.db`);
setSetting(db, UI, "compute.host_ssh", { e2ehost: target });
const NAME = "E2E_DUMMY";
const DUMMY = `dummy_${randomBytes(12).toString("hex")}`;
deps.keychainGet = async (n) => (n === NAME ? DUMMY : null);

const results: [string, boolean][] = [];
const check = (label: string, ok: boolean, got?: unknown) => { results.push([label, ok]); console.log(`${ok ? "ok  " : "FAIL"} ${label}${ok || got === undefined ? "" : `  (got ${JSON.stringify(got)})`}`); };
const PRINTER = `const v = process.env.${NAME} ?? "";
console.log("len " + v.length + " vars " + Object.keys(process.env).length);
console.log("raw " + v);
console.log("b64 " + Buffer.from(v).toString("base64"));`;

const made = await deps.run("e2ehost", 'd=$(mktemp -d) && cat > "$d/print.ts" && echo "dir $d"', PRINTER);
const hostDir = /^dir (\S+)/m.exec(made.out)?.[1];
if (!hostDir) { console.error(`couldn't make a temp folder on ${target} (exit ${made.code})`); process.exit(1); }
const line = `secrets run ${NAME} --host e2ehost --cwd ${hostDir} -- bun print.ts`;
try {
  const env: Record<string, string> = { ...(process.env as Record<string, string>), CHAOS_DB: `${dir}/board.db`, CHAOS_CONFIG: "/nonexistent", CHAOS_DATA_DIR: dir, CHAOS_NO_NOTIFY: "1" };
  for (const k of Object.keys(env)) if (/^(FOCUS_|OM_PANE$|CMUX_|CLAUDE)/.test(k)) delete env[k];
  const cli = Bun.spawnSync(["bun", `${import.meta.dir}/../cli.ts`, ...line.split(" ")], { env: { ...env, OM_PANE: "worker" }, stdin: "ignore" });
  check("CLI, an agent with no rule: refused (exit 126), told the exact rule to ask for", cli.exitCode === 126 && cli.stderr.toString().includes(`board perms allow "${line}"`), [cli.exitCode, cli.stderr.toString()]);

  await editRules(db, { actor: "cli:owner", role: "owner" }, { tty: true }, "allow", line);
  const agent: Ctx = { actor: "cli:worker", role: "agent", session: "e2e" };
  const a = parseRun(line.split(" ").slice(2));
  let out = "", err = "";
  const code = await runOnHost(db, gate(db, agent, a.line, a.names), a, { out: (s) => { out += s; }, err: (s) => { err += s; } });
  check(`with the rule: the command ran on ${target} with the value (its length arrived)`, code === 0 && out.includes(`len ${DUMMY.length} vars `), [code, out, err]);
  check("its output is scrubbed, raw and base64", out.includes(`raw [redacted ${NAME}]`) && out.includes(`b64 [redacted ${NAME}]`) && !out.includes(DUMMY) && !err.includes(DUMMY), out);
  const other = parseRun(`secrets run ${NAME} --host e2ehost --cwd ${hostDir} -- bun print.ts extra`.split(" ").slice(2));
  const o2 = await runOnHost(db, gate(db, agent, other.line, other.names), other, { out: () => {}, err: () => {} });
  check("the same secret with another command: refused", o2 === 126);

  const left = await deps.run("e2ehost", `v=$(cat); n=$(grep -rlF -- "$v" ${hostDir} 2>/dev/null | wc -l); h=$(grep -lF -- "$v" "$HOME"/.zsh_history "$HOME"/.bash_history 2>/dev/null | wc -l); echo "files $n history $h"`, DUMMY);
  check("nothing on the host holds the value (the run's folder, shell history)", /files\s+0 history\s+0/.test(left.out), left.out);

  const uses = ((await call(db, "secrets.uses", {}, agent)) as any).uses as any[];
  check("the log never holds the value", !JSON.stringify(uses).includes(DUMMY));
  console.log("\nboard secrets uses (newest first):");
  for (const u of uses) console.log(`  ${u.decision.padEnd(8)} ${u.actor} on ${u.host}: ${u.command}${u.why ? `  [${u.why}]` : ""}`);
} finally {
  await deps.run("e2ehost", `rm -rf ${hostDir}`, "");
  rmSync(dir, { recursive: true, force: true });
}
const failed = results.filter(([, ok]) => !ok).length;
console.log(`${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
