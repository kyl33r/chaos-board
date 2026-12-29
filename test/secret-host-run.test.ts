// board secrets run NAME --host H [--cwd DIR] -- <command> (docs/central-secrets.md): the primary reads the
// value from its Keychain and sends it over ssh on stdin; the host exports it for that one command. The
// owner only; an agent through an exact perms allow rule. A fake Keychain and a fake ssh that runs the real
// host script under a throwaway HOME, with a dummy value.
import "./owner-probe";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { setSetting } from "../settings";
import { deps } from "../central";
import { gdeps, parseRun, runOnHost, runWithSecrets } from "../secret-guard";
import { admit, checkLines, editRules } from "../perms";

const dir = mkdtempSync(`${tmpdir()}/chaos-hostrun-`);
const db = open(`${dir}/t.db`);
const origC = { ...deps }, origG = { ...gdeps };
afterAll(() => { Object.assign(deps, origC); Object.assign(gdeps, origG); closeDb(db); rmSync(dir, { recursive: true, force: true }); });

const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const agent: Ctx = { actor: "cli:worker", role: "agent", session: "sess-w", reason: "test" };
const VALUE = ["fake", "npm", "Tok3n/with+chars=and&more"].join("_");
const BUN = process.execPath;
const hostHome = realpathSync(dir) + "/home-mini";
mkdirSync(`${hostHome}/app`, { recursive: true });
const printer = `${dir}/print-env.ts`;
// Uses the value the ways a leak would, and proves it arrived: its length, the working directory, stdin empty.
writeFileSync(printer, `
const v = process.env.NPM_TOKEN ?? "";
console.log("len " + v.length + " cwd " + process.cwd());
console.log("raw " + v);
console.log("b64 " + Buffer.from(v).toString("base64"));
process.stdout.write("split " + v.slice(0, 6)); await Bun.sleep(30); console.log(v.slice(6));
console.error("err " + encodeURIComponent(v));
console.log("stdin " + JSON.stringify(await Bun.stdin.text()));
process.exit(5);
`);

let scripts: string[] = [], keychainReads = 0, sshDown = false, notified: string[] = [], stored = VALUE;
beforeEach(() => {
  scripts = []; keychainReads = 0; sshDown = false; notified = []; stored = VALUE;
  deps.here = () => ["laptop"];
  deps.keychainGet = async (n) => { keychainReads++; return n === "NPM_TOKEN" ? stored : null; };
  deps.stream = async (host, script, stdin, out, err) => {
    scripts.push(`${host} ${script}`);
    if (sshDown) return 255;
    const p = Bun.spawn(["sh", "-c", script], { stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH!, HOME: hostHome } });
    const pump = async (s: ReadableStream<Uint8Array>, w: (c: Uint8Array) => Promise<void>) => { for await (const c of s) await w(c); };
    await Promise.all([pump(p.stdout, out), pump(p.stderr, err)]);
    return await p.exited;
  };
  gdeps.notify = (m) => { notified.push(m); };
  gdeps.home = () => OWNER_HOME;
  setSetting(db, UI, "compute.host_ssh", { mini: "mini.example" });
  setSetting(db, UI, "secrets.primary", "");
});

const OWNER_HOME = `${dir}/owner-home`;
const words = (s: string) => s.split(" ");
const RULE = `secrets run NPM_TOKEN --host mini --cwd ~/app -- ${BUN} ${printer}`;
async function run(line: string, ctx: Ctx = agent) {
  const a = parseRun(words(line).slice(2));
  let out = "", err = "";
  let c: Ctx;
  try { c = admit(db, ctx, a.line, a.names).ctx; } catch (e) { return { code: -1, out, err: String((e as Error).message) }; }
  const o = { out: (s: string) => { out += s; }, err: (s: string) => { err += s; } };
  const code = a.host ? await runOnHost(db, c, a, o) : await runWithSecrets(db, c, a.names, a.cmd, o);
  return { code, out, err };
}
const uses = async () => ((await call(db, "secrets.uses", {}, agent)) as any).uses as any[];
const filesUnder = (d: string): string[] => readdirSync(d).flatMap((f) => { const p = `${d}/${f}`; return statSync(p).isDirectory() ? filesUnder(p) : [p]; });

describe("parsing", () => {
  test("names, --host, --cwd (a home path written ~/), then the command; the line is what rules match", () => {
    const a = parseRun(["NPM_TOKEN", "--host", "mini", `--cwd=${OWNER_HOME}/app`, "--", "bun", "install"]);
    expect(a).toEqual({ names: ["NPM_TOKEN"], host: "mini", cwd: "~/app", cmd: ["bun", "install"], line: "secrets run NPM_TOKEN --host mini --cwd ~/app -- bun install" });
    expect(parseRun(["K", "--", "glab", "api"]).line).toBe("secrets run K -- glab api");
    expect(() => parseRun(["K", "--cwd", "~/x", "--", "ls"])).toThrow(/--cwd goes with --host/);
    expect(() => parseRun(["K", "--as", "owner", "--", "ls"])).toThrow(/not --as/);
  });
});

describe("an agent", () => {
  test("is refused without a rule: logged, the owner notified, the Keychain never read", async () => {
    const r = await run(RULE);
    expect(r.code).toBe(126);
    expect(r.err).toMatch(/exact rule: chaos perms allow/);
    expect(keychainReads).toBe(0);
    expect(scripts).toEqual([]);
    expect((await uses())[0]).toMatchObject({ decision: "refused", host: "mini", names: ["NPM_TOKEN"], pane: "worker" });
    expect(notified.length).toBe(1);
  });

  test("with the exact rule runs that command only, as written; any other command with the secret is refused", async () => {
    await editRules(db, OWNER, { tty: true }, "allow", RULE);
    const r = await run(RULE);
    expect(r.code).toBe(5);
    expect(r.out).toContain(`len ${VALUE.length} cwd ${hostHome}/app`);
    expect(r.out).toContain('stdin ""');
    expect((await uses())[0]).toMatchObject({ decision: "allowed", host: "mini", why: `allow: ${RULE}`, command: RULE });
    for (const other of [`${RULE} extra`, RULE.replace("~/app", "~/other"), RULE.replace("--host mini", "--host beta"), `secrets run NPM_TOKEN -- ${BUN} ${printer}`]) {
      const o = await run(other);
      expect([o.code, other]).toEqual([126, other]);
    }
    expect(checkLines(db, agent, RULE.replace("~/", `${OWNER_HOME}/`))[2]).toMatch(/^For agents: allow, by/);
    expect(checkLines(db, agent, `${RULE} extra`)[2]).toBe("For agents: no rule: refused (a secret on a host needs an exact allow rule)");
    await editRules(db, OWNER, { tty: true }, "rm", RULE);
  });
});

describe("the value", () => {
  test("never reaches stdout, stderr, the ssh command line, the log or a file; every encoding is scrubbed", async () => {
    const r = await run(RULE, OWNER);
    expect(r.code).toBe(5);
    expect(r.out).toContain("raw [redacted NPM_TOKEN]");
    expect(r.out).toContain("b64 [redacted NPM_TOKEN]");
    expect(r.out).toContain("split [redacted NPM_TOKEN]");
    expect(r.err).toContain("err [redacted NPM_TOKEN]");
    for (const s of [r.out, r.err, ...scripts, JSON.stringify(await uses())]) expect(s).not.toContain(VALUE.slice(0, 12));
    for (const f of filesUnder(dir)) expect([f, readFileSync(f).includes(VALUE)]).toEqual([f, false]);
    expect(filesUnder(hostHome)).toEqual([]);
    expect((await uses())[0]).toMatchObject({ decision: "allowed", why: "the owner", actor: "cli:owner" });
  });

  test("rotation is one set: each run reads the Keychain again", async () => {
    stored = "rotated_value_" + "x".repeat(20);
    const r = await run(RULE, OWNER);
    expect(r.out).toContain(`len ${stored.length} `);
    expect(keychainReads).toBe(1);
  });
});

describe("refusals, even for the owner", () => {
  test("printers and shells, unknown hosts, odd words, a dirty or missing value, off the primary, ssh down", async () => {
    const cases: [string, RegExp][] = [
      ["secrets run NPM_TOKEN --host mini -- env", /never allowed/],
      ["secrets run NPM_TOKEN --host mini -- sh -c x", /never allowed/],
      ["secrets run NPM_TOKEN --host beta -- bun install", /unknown host/],
      ["secrets run NPM_TOKEN --host mini --cwd ~/a;b -- bun install", /plain path/],
      ["secrets run OTHER_KEY --host mini -- bun install", /isn't set/],
    ];
    for (const [line, why] of cases) { const r = await run(line, OWNER); expect([line, r.code, why.test(r.err)]).toEqual([line, 126, true]); }
    stored = "paste\x1b[200~" + "abc";
    expect((await run(RULE, OWNER)).err).toMatch(/bracketed-paste markers/);
    stored = VALUE;
    setSetting(db, UI, "secrets.primary", "desktop");
    expect((await run(RULE, OWNER)).err).toMatch(/the primary is desktop/);
    setSetting(db, UI, "secrets.primary", "");
    sshDown = true;
    const r = await run(RULE, OWNER);
    expect([r.code, r.err]).toEqual([255, "chaos secrets: ssh to mini failed (exit 255)\n"]);
    expect(scripts.length).toBe(1);
  });
});
