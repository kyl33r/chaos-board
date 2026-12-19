// Secret guardrails (docs/secret-guardrails.md): an agent gets a secret only inside an allowed command's
// environment (`secrets run NAME -- cmd`), its output redacted, every attempt logged; a PreToolUse hook
// blocks direct reads of the board's Keychain service and the pushed env files. Dummy values, a fake
// Keychain and throwaway homes only.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { setSetting } from "../settings";
import { deps } from "../central";
import { gdeps, QUIET_MS, Redactor, runWithSecrets, scrubbed } from "../secret-guard";

const dir = mkdtempSync(`${tmpdir()}/chaos-guard-`);
const db = open(`${dir}/t.db`);
const origC = { ...deps }, origG = { ...gdeps };
afterAll(() => { Object.assign(deps, origC); Object.assign(gdeps, origG); closeDb(db); rmSync(dir, { recursive: true, force: true }); });

const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const agent: Ctx = { actor: "cli:worker", role: "agent", session: "sess-w", reason: "test" };
const VALUE = "dummy-Secret/Value+with=chars&more";
const BUN = process.execPath;
const script = `${dir}/use-it.ts`;
// A command that uses the value the ways a leak would: raw, split across writes, base64, url-encoded.
writeFileSync(script, `
const v = process.env.DEMO_KEY ?? "";
process.stdout.write("raw " + v + "\\n");
process.stdout.write("split " + v.slice(0, 7)); await Bun.sleep(30); process.stdout.write(v.slice(7) + "\\n");
process.stdout.write("b64 " + Buffer.from(v).toString("base64") + "\\n");
process.stdout.write("url " + encodeURIComponent(v) + "\\n");
process.stderr.write("err " + v + "\\n");
process.exit(7);
`);
let notified: string[] = [], keychainReads = 0;

beforeEach(() => {
  notified = []; keychainReads = 0;
  deps.keychainGet = async (n) => { keychainReads++; return n === "DEMO_KEY" ? VALUE : null; };
  deps.here = () => ["here"];
  gdeps.notify = (m) => { notified.push(m); };
  setSetting(db, UI, "secrets.primary", "");
});

const allow = (name: string, argv: string[], ctx: Ctx = OWNER) => call(db, "secrets.allow", { name, command: JSON.stringify(argv) }, ctx);
const uses = async () => ((await call(db, "secrets.uses", {}, agent)) as any).uses as any[];
async function run(names: string[], argv: string[], ctx: Ctx = agent) {
  let out = "", err = "";
  const code = await runWithSecrets(db, ctx, names, argv, { out: (s) => { out += s; }, err: (s) => { err += s; } });
  return { code, out, err };
}

describe("the allowlist", () => {
  test("only the owner edits it; shells, env, printenv, cat and interpreters with -e/-c are never allowed", async () => {
    await expect(allow("DEMO_KEY", [BUN, script], agent)).rejects.toThrow(/owner/);
    for (const bad of [["sh", "-c", "x"], ["/bin/bash"], ["env"], ["printenv"], ["cat"], [BUN, "-e", "1"], ["node", "-e", "1"], ["python3", "-c", "1"], ["security"]])
      await expect(allow("DEMO_KEY", bad)).rejects.toThrow(/never allowed/);
    await allow("DEMO_KEY", [BUN, script]);
    expect(((await call(db, "secrets.status", {}, agent)) as any).secrets.find((s: any) => s.name === "DEMO_KEY").allowed).toEqual([[BUN, script]]);
  });
});

describe("secrets run", () => {
  test("an allowed command gets the value in its env only; its output is redacted, raw, split, base64 and url-encoded", async () => {
    const r = await run(["DEMO_KEY"], [BUN, script]);
    expect(r.code).toBe(7); // the child's exit code passes through
    expect(r.out + r.err).not.toContain("dummy-Secret");
    expect(r.out + r.err).not.toContain(Buffer.from(VALUE).toString("base64"));
    expect(r.out + r.err).not.toContain(encodeURIComponent(VALUE));
    expect(r.out).toContain("raw [redacted DEMO_KEY]");
    expect(r.out).toContain("split [redacted DEMO_KEY]");
    expect(r.err).toContain("err [redacted DEMO_KEY]");
    expect(process.env.DEMO_KEY).toBeUndefined(); // never the caller's env
  });

  test("a command not on the list is refused, logged and raises a notification; the value is never read", async () => {
    keychainReads = 0;
    const r = await run(["DEMO_KEY"], [BUN, `${dir}/other.ts`]);
    expect(r.code).not.toBe(0);
    expect(r.err).toMatch(/not allowed/);
    expect(keychainReads).toBe(0);
    expect(notified.length).toBe(1);
    expect(notified[0]).toMatch(/worker.*DEMO_KEY.*refused/);
    for (const bad of [["env"], ["sh", "-c", "echo $DEMO_KEY"], [BUN, "-e", "console.log(process.env.DEMO_KEY)"]])
      expect((await run(["DEMO_KEY"], bad)).err).toMatch(/never allowed|not allowed/);
  });

  test("every attempt is logged, append-only: session, pane, host, names, the command (redacted), allowed or refused, why", async () => {
    await run(["DEMO_KEY"], [BUN, script, `--token=${VALUE}`]); // a value pasted on the line is redacted in the log too
    const u = await uses();
    expect(u[0]).toMatchObject({ actor: "cli:worker", session: "sess-w", pane: "worker", host: "here", names: ["DEMO_KEY"], decision: "allowed", command: expect.stringContaining("--token=[redacted DEMO_KEY]") });
    expect(JSON.stringify(u)).not.toContain("dummy-Secret");
    expect(u.some((x) => x.decision === "refused" && /not allowed/.test(x.why))).toBe(true);
    expect(() => db.run("DELETE FROM secret_uses")).toThrow(/append-only/);
    expect(() => db.run("UPDATE secret_uses SET decision = 'allowed'")).toThrow(/append-only/);
  });

  test("on a host that holds the pushed file, the value comes from that file, not a Keychain", async () => {
    const home = `${dir}/hosthome`;
    mkdirSync(`${home}/svc`, { recursive: true });
    writeFileSync(`${home}/svc/demo.env`, `export DEMO_KEY='${VALUE}'\n`, { mode: 0o600 });
    setSetting(db, UI, "compute.host_ssh", { alpha: "alpha.example" });
    await call(db, "secrets.need", { name: "DEMO_KEY", host: "alpha", path: "~/svc/demo.env" }, OWNER);
    setSetting(db, UI, "secrets.primary", "elsewhere");
    deps.here = () => ["alpha"];
    gdeps.home = () => home;
    keychainReads = 0;
    const r = await run(["DEMO_KEY"], [BUN, script]);
    expect(keychainReads).toBe(0);
    expect(r.out).toContain("raw [redacted DEMO_KEY]");
    gdeps.home = origG.home;
  });
});

describe("the redactor", () => {
  test("catches a value split at every position across two chunks", () => {
    for (let i = 1; i < VALUE.length; i++) {
      const r = new Redactor([["DEMO_KEY", VALUE]]);
      const out = r.push(`a ${VALUE.slice(0, i)}`) + r.push(`${VALUE.slice(i)} b`) + r.end();
      expect(out).toBe("a [redacted DEMO_KEY] b");
    }
  });
});

describe("the redactor keeps output whole and in order", () => {
  test("text that can't start a value passes at once; only a possible start of one waits", () => {
    const r = new Redactor([["DEMO_KEY", VALUE]]);
    expect(r.push("$ cd ../.. && bun run examples/research-arena/scripts/hold-feeds.ts --cases events")).toBe("$ cd ../.. && bun run examples/research-arena/scripts/hold-feeds.ts --cases events");
    expect(r.push("\nkey dummy-Sec")).toBe("\nkey ");
    expect(r.push("ret/Value+with=chars&more done") + r.end()).toBe("[redacted DEMO_KEY] done");
  });

  test("a quiet stream shows its held tail after a moment; a value that completes later is still replaced", async () => {
    let out = "";
    const w = scrubbed([["DEMO_KEY", VALUE]], (s) => { out += s; });
    const enc = (s: string) => new TextEncoder().encode(s);
    await w.write(enc("waiting on d"));
    expect(out).toBe("waiting on ");
    await Bun.sleep(QUIET_MS + 100);
    expect(out).toBe("waiting on d");
    await w.write(enc(`${VALUE.slice(1, 9)}`));
    await w.write(enc(`${VALUE.slice(9)} ok\n`));
    w.end();
    expect(out).toBe("waiting on d[redacted DEMO_KEY] ok\n");
    expect(out).not.toContain(VALUE.slice(1));
  });

  test("a command's lines with no trailing newline come out complete, in order, on time, every encoding scrubbed", async () => {
    const printer = `${dir}/feedcounts.ts`;
    const b64 = Buffer.from(VALUE).toString("base64");
    writeFileSync(printer, `
const v = process.env.DEMO_KEY ?? "";
const b = Buffer.from(v).toString("base64");
process.stdout.write("$ cd ../.. && bun run examples/research-arena/scripts/hold-feeds.ts --cases events");
await Bun.sleep(400);
process.stdout.write("\\nfeed holds at 2026-12-19T07:00:00Z:\\n");
process.stdout.write("raw " + v.slice(0, 5)); await Bun.sleep(20); process.stdout.write(v.slice(5) + "\\n");
process.stdout.write("b64 " + b.slice(0, 9)); await Bun.sleep(20); process.stdout.write(b.slice(9) + "\\n");
process.stdout.write("url " + encodeURIComponent(v) + " json " + JSON.stringify(v) + "\\n");
process.stdout.write("events: 12");
`);
    await allow("DEMO_KEY", [BUN, printer]);
    const t0 = Date.now();
    const seen: [number, string][] = [];
    const code = await runWithSecrets(db, OWNER, ["DEMO_KEY"], [BUN, printer], { out: (s) => { seen.push([Date.now() - t0, s]); }, err: () => {} });
    expect(code).toBe(0);
    const out = seen.map(([, s]) => s).join("");
    expect(out).toBe("$ cd ../.. && bun run examples/research-arena/scripts/hold-feeds.ts --cases events\nfeed holds at 2026-12-19T07:00:00Z:\n"
      + "raw [redacted DEMO_KEY]\nb64 [redacted DEMO_KEY]\nurl [redacted DEMO_KEY] json \"[redacted DEMO_KEY]\"\nevents: 12");
    for (const f of [VALUE, b64, encodeURIComponent(VALUE)]) expect(out).not.toContain(f);
    const first = seen.findIndex(([, s]) => s.includes("--cases events"));
    const next = seen.findIndex(([, s]) => s.includes("feed holds"));
    expect(seen.slice(0, first + 1).map(([, s]) => s).join("")).toBe("$ cd ../.. && bun run examples/research-arena/scripts/hold-feeds.ts --cases events");
    expect(seen[next][0] - seen[first][0]).toBeGreaterThan(250); // shown while the command was still quiet, not with what came after
  });
});

describe("the PreToolUse hook", () => {
  const hook = (input: object) => {
    const p = Bun.spawnSync([BUN, `${import.meta.dir}/../scripts/hooks/secret-guard.ts`], { stdin: new TextEncoder().encode(JSON.stringify(input)), env: { ...process.env, CHAOS_DB: `${dir}/t.db`, CHAOS_CONFIG: "/nonexistent", HOME: `${dir}/hosthome`, CHAOS_HOOK_HOST: "alpha", CHAOS_NO_NOTIFY: "1" } });
    return { code: p.exitCode, err: p.stderr.toString() };
  };
  test("blocks and logs a read of a managed env file or the board's Keychain service; lets the rest through", async () => {
    expect(hook({ tool_name: "Read", tool_input: { file_path: `${dir}/hosthome/svc/demo.env` }, session_id: "s-hook" })).toMatchObject({ code: 2 });
    expect(hook({ tool_name: "Bash", tool_input: { command: "cat ~/svc/demo.env" }, session_id: "s-hook" }).code).toBe(2);
    expect(hook({ tool_name: "Bash", tool_input: { command: "security find-generic-password -s chaos-secrets -a DEMO_KEY -w" }, session_id: "s-hook" }).code).toBe(2);
    expect(hook({ tool_name: "Bash", tool_input: { command: "ls -la" }, session_id: "s-hook" }).code).toBe(0);
    expect(hook({ tool_name: "Read", tool_input: { file_path: `${dir}/use-it.ts` }, session_id: "s-hook" }).code).toBe(0);
    const rules = `${dir}/permissions.json`;
    expect(hook({ tool_name: "Write", tool_input: { file_path: rules, content: "{}" }, session_id: "s-hook" }).code).toBe(2);
    expect(hook({ tool_name: "Bash", tool_input: { command: `echo '{"allow":["*"]}' > ${rules}` }, session_id: "s-hook" }).code).toBe(2);
    expect(hook({ tool_name: "Bash", tool_input: { command: `sqlite3 ${dir}/t.db "UPDATE perm_meta SET value = 'x'"` }, session_id: "s-hook" }).code).toBe(2);
    expect(hook({ tool_name: "Bash", tool_input: { command: `cat ${rules}` }, session_id: "s-hook" }).code).toBe(0); // reading it is fine
    expect(hook({ tool_name: "Read", tool_input: { file_path: rules }, session_id: "s-hook" }).code).toBe(0);
    const u = await uses();
    expect(u.filter((x) => x.session === "s-hook" && x.decision === "blocked").length).toBe(6);
  });
});
