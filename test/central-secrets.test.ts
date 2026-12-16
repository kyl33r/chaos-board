// Central secrets (docs/central-secrets.md): one primary machine keeps each value in its Keychain and
// pushes it to the hosts that need it, over ssh, the value on stdin only, into a 0600 env file. Verify
// compares fingerprints (salted, truncated) and never reads the Keychain. Everything here runs against a
// fake Keychain and a fake ssh that runs the real remote scripts in throwaway homes, with dummy values.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, UI, type Ctx } from "../store";
import { call } from "../api";
import { setSetting } from "../settings";
import { deps, pushSecrets, setSecret } from "../central";

const dir = mkdtempSync(`${tmpdir()}/chaos-central-`);
const db = open(`${dir}/t.db`);
const orig = { ...deps };
afterAll(() => { Object.assign(deps, orig); closeDb(db); rmSync(dir, { recursive: true, force: true }); });

const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const agent: Ctx = { actor: "cli:worker", role: "agent", reason: "test" };
const DUMMY = "dummy-value-with-'quotes' and $dollars `ticks`";
const homes: Record<string, string> = { here: `${dir}/home-here`, alpha: `${dir}/home-alpha`, beta: `${dir}/home-beta` };
for (const h of Object.values(homes)) mkdirSync(h, { recursive: true });
let keychain = new Map<string, string>();
let reads = 0, argvSeen: string[][] = [], down = new Set<string>();

beforeEach(() => {
  argvSeen = []; reads = 0;
  deps.keychainSet = async (name, typed) => { keychain.set(name, typed ?? ""); };
  deps.keychainGet = async (name) => { reads++; return keychain.get(name) ?? null; };
  deps.keychainDelete = async (name) => { keychain.delete(name); };
  deps.here = () => ["here"];
  // The fake ssh: the real remote script under the host's own HOME, its stdin, nothing else.
  deps.run = async (host, script, stdin) => {
    const argv = ["sh", "-c", script];
    argvSeen.push(argv);
    if (down.has(host ?? "")) return { code: 255, out: "ssh: connect to host: Connection refused" };
    const p = Bun.spawn(argv, { stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH!, HOME: homes[host ?? "here"] } });
    const out = await new Response(p.stdout).text();
    return { code: await p.exited, out };
  };
  setSetting(db, UI, "compute.host_ssh", { alpha: "alpha.example", beta: "beta.example" });
});

const need = (name: string, host: string, path: string, ctx: Ctx = OWNER) => call(db, "secrets.need", { name, host, path }, ctx);
const verify = async (name?: string, ctx: Ctx = agent) => ((await call(db, "secrets.verify", name ? { name } : {}, ctx)) as any).targets as any[];

describe("declaring which hosts need a secret", () => {
  test("names, paths and hosts are checked; only the owner declares", async () => {
    await expect(need("lower-case", "alpha", "~/x.env")).rejects.toThrow(/NAME/);
    await expect(need("DEMO_KEY", "alpha", "~/x.env; rm -rf /")).rejects.toThrow(/path/);
    await expect(need("DEMO_KEY", "nowhere", "~/x.env")).rejects.toThrow(/host/);
    await expect(need("DEMO_KEY", "alpha", "~/x.env", agent)).rejects.toThrow(/owner/);
    await need("DEMO_KEY", "alpha", "~/svc/demo.env");
    await need("DEMO_KEY", "beta", "~/demo.env");
    expect(((await call(db, "secrets.status", {}, agent)) as any).secrets[0]).toMatchObject({ name: "DEMO_KEY", set: false, targets: [{ host: "alpha", path: "~/svc/demo.env", state: "never pushed" }, { host: "beta", path: "~/demo.env", state: "never pushed" }] });
  });
});

describe("set, push, verify", () => {
  test("set takes the value from the Keychain prompt, refuses an empty one, and only on the primary, in a terminal, by the owner", async () => {
    await expect(setSecret(db, OWNER, "DEMO_KEY", { tty: false, typed: DUMMY })).rejects.toThrow(/terminal/);
    await expect(setSecret(db, agent, "DEMO_KEY", { tty: true, typed: DUMMY })).rejects.toThrow(/owner/);
    await expect(setSecret(db, OWNER, "DEMO_KEY", { tty: true, typed: "" })).rejects.toThrow(/empty/);
    expect(keychain.has("DEMO_KEY")).toBe(false); // an empty entry is removed again
    setSetting(db, UI, "secrets.primary", "elsewhere");
    await expect(setSecret(db, OWNER, "DEMO_KEY", { tty: true, typed: DUMMY })).rejects.toThrow(/primary is elsewhere/);
    setSetting(db, UI, "secrets.primary", "");
    await setSecret(db, OWNER, "DEMO_KEY", { tty: true, typed: DUMMY });
    expect(((await call(db, "secrets.status", {}, agent)) as any).secrets[0]).toMatchObject({ set: true, fingerprint: expect.stringMatching(/^[0-9a-f]{16}$/) });
  });

  test("set refuses paste markers, other control bytes and edge whitespace, says how many, and stores nothing; it reports only the length", async () => {
    const PASTE = `\x1b[200~${DUMMY}\x1b[201~`;
    for (const bad of [PASTE, ` ${DUMMY}`, `${DUMMY}\r\n`, `dummy\x07value`]) {
      const err = await setSecret(db, OWNER, "BAD_KEY", { tty: true, typed: bad }).then(() => null, (e: Error) => e.message);
      expect(err).toMatch(/refused.*nothing stored/);
      expect(err).not.toContain("dummy");
      expect(keychain.has("BAD_KEY")).toBe(false);
    }
    const msg = await setSecret(db, OWNER, "BAD_KEY", { tty: true, typed: PASTE }).catch((e: Error) => e.message);
    expect(msg).toMatch(/2 bracketed-paste markers/);
    expect(msg).toMatch(new RegExp(`${DUMMY.length} characters without them`));
    expect(await setSecret(db, OWNER, "BAD_KEY", { tty: true, typed: "a-clean-dummy" })).toEqual({ name: "BAD_KEY", set: true, length: 13 });
    keychain.delete("BAD_KEY"); db.run("DELETE FROM secret_values WHERE name = 'BAD_KEY'");
  });

  test("push refuses a stored value that carries control bytes and reports each value's length, never the value", async () => {
    await need("BAD_KEY", "alpha", "~/svc/bad.env");
    keychain.set("BAD_KEY", "\x1b[200~dummy\x1b[201~");
    const r = await pushSecrets(db, OWNER, { tty: true, name: "BAD_KEY" });
    expect(r).toEqual([{ name: "BAD_KEY", host: "alpha", state: "refused", detail: expect.stringMatching(/control bytes.*secrets set BAD_KEY/), length: 17 }]);
    expect(existsSync(`${homes.alpha}/svc/bad.env`)).toBe(false);
    keychain.delete("BAD_KEY");
    await call(db, "secrets.unneed", { name: "BAD_KEY", host: "alpha" }, OWNER);
  });

  test("push writes a 0600 env file on each host from stdin; the value is never in argv, the log or the output", async () => {
    writeFileSync(`${homes.beta}/demo.env`, "export OTHER_VAR='keep me'\nexport DEMO_KEY='old'\n");
    const r = await pushSecrets(db, OWNER, { tty: true });
    expect(r.map((x: any) => [x.host, x.state, x.length])).toEqual([["alpha", "pushed", DUMMY.length], ["beta", "pushed", DUMMY.length]]);
    const alpha = `${homes.alpha}/svc/demo.env`;
    expect(statSync(alpha).mode & 0o777).toBe(0o600);
    const sourced = Bun.spawnSync(["sh", "-c", `. '${alpha}'; printf %s "$DEMO_KEY"`]).stdout.toString();
    expect(sourced).toBe(DUMMY);
    expect(readFileSync(`${homes.beta}/demo.env`, "utf8")).toContain("export OTHER_VAR='keep me'"); // other lines stay
    expect(readFileSync(`${homes.beta}/demo.env`, "utf8").match(/DEMO_KEY=/g)?.length).toBe(1); // the old line is replaced
    expect(argvSeen.flat().some((a) => a.includes("dummy-value"))).toBe(false);
    const log = JSON.stringify(db.query("SELECT what, reason FROM events").all()) + JSON.stringify(r);
    expect(log.includes("dummy-value")).toBe(false);
    await expect(pushSecrets(db, agent, { tty: true })).rejects.toThrow(/owner/);
    await expect(pushSecrets(db, OWNER, { tty: false })).rejects.toThrow(/terminal/);
  });

  test("verify: present by fingerprint, without reading the Keychain; stale after a new set; missing; unreachable", async () => {
    reads = 0;
    expect((await verify()).map((t) => [t.host, t.state])).toEqual([["alpha", "present"], ["beta", "present"]]);
    expect(reads).toBe(0);
    await setSecret(db, OWNER, "DEMO_KEY", { tty: true, typed: "a-new-dummy-value" });
    expect((await verify()).map((t) => t.state)).toEqual(["stale", "stale"]);
    await pushSecrets(db, OWNER, { tty: true, host: "alpha" });
    expect((await verify()).map((t) => t.state)).toEqual(["present", "stale"]);
    rmSync(`${homes.beta}/demo.env`);
    down.add("alpha");
    expect((await verify()).map((t) => t.state)).toEqual(["unreachable", "missing"]);
    down.clear();
    const all = JSON.stringify(await verify()) + JSON.stringify(db.query("SELECT * FROM secret_targets").all());
    expect(all.includes("dummy-value")).toBe(false);
  });

  test("the primary is a setting: another machine refuses set and push and says which one holds them", async () => {
    setSetting(db, UI, "secrets.primary", "elsewhere");
    await expect(pushSecrets(db, OWNER, { tty: true })).rejects.toThrow(/primary is elsewhere/);
    expect((await verify()).length).toBe(2); // verify still works from anywhere
    setSetting(db, UI, "secrets.primary", "");
  });

  test("the remote scripts carry no value: only the name, the path and the salt", async () => {
    await pushSecrets(db, OWNER, { tty: true, host: "beta" });
    for (const [, , script] of argvSeen) expect(script.includes("new-dummy")).toBe(false);
    expect(existsSync(`${homes.beta}/demo.env`)).toBe(true);
  });
});
