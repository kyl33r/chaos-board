import { setSetting } from "../settings";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { open, BoardError, type Ctx } from "../store";
import { call } from "../api";
import { addSecret, checkSecrets, effectiveStatus, listSecrets, showSecret, updateSecret, valueReason } from "../secrets";
import { parseAgentKeys, parseAuthStatus, parseCheck, probeArgv, type Runner } from "../secrets-probe";

const CLI: Ctx = { actor: "cli:test-pane", role: "agent" };
const fresh = () => {
  const db = open(":memory:");
  setSetting(db, { actor: "init", role: "owner" }, "secrets.local_names", ["laptop"]); // "laptop" means this machine here
  return db;
};
const base = { name: "ci-publish", kind: "repo-secret", machine: "laptop" };

function refused(db: ReturnType<typeof open>, a: Record<string, unknown>) {
  try {
    addSecret(db, CLI, { ...base, ...a });
  } catch (e) {
    expect(e).toBeInstanceOf(BoardError);
    const err = e as BoardError;
    expect(err.code).toBe("invalid");
    expect(err.fix.length).toBeGreaterThan(10);
    return err;
  }
  throw new Error(`accepted ${JSON.stringify(a)}`);
}

// Fake token material, built at runtime so no literal looks like a credential.
let x = 0x2545f491;
const rand = (n: number, alpha = "abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789") => {
  let out = "";
  for (let i = 0; i < n; i++) { x ^= x << 13; x ^= x >>> 17; x ^= x << 5; out += alpha[(x >>> 0) % alpha.length]; }
  return out;
};
const hex = (n: number) => rand(n, "0123456789abcdef");

describe("validation refuses anything that looks like a value", () => {
  const values: [string, string][] = [
    ["github classic token", `ghp_${rand(36)}`],
    ["github fine-grained token", `github_pat_${rand(22)}_${rand(40)}`],
    ["gitlab token", `glpat-${rand(20)}`],
    ["npm token", `npm_${rand(36)}`],
    ["llm api key", `sk-ant-api03-${rand(40)}`],
    ["aws key id", `AKIA${rand(16, "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567")}`],
    ["slack token", `xoxb-${rand(12, "0123456789")}-${rand(24)}`],
    ["google key", `AIza${rand(35)}`],
    ["jwt", `eyJ${rand(20)}.eyJ${rand(30)}.${rand(30)}`],
    ["pem block", "-----BEGIN OPENSSH PRIVATE KEY-----"],
    ["ssh public key body", `ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAA${rand(40)}`],
    ["KEY= assignment", `DEPLOY_KEY=${rand(12)}`],
    ["token: label", `token: ${rand(12)}`],
    ["bearer header", `Authorization: Bearer ${rand(24)}`],
    ['"=" followed by a long token', `export SERVICE_CRED=${rand(18)}`],
    ['"=" in a flag', `--auth=${rand(20)}`],
    ["40-char hex in a sentence", `rotated to ${hex(40)} yesterday`],
    ["20-char hex", hex(20)],
    ["base62 key", rand(32)],
    ["base64url with separators", `${rand(8)}-${rand(7)}_${rand(9)}-${rand(8)}`],
    ["random mixed case letters", "QwErTyUiOpAsDfGhJkLzXcVb"],
    ["uuid", "123e4567-e89b-12d3-a456-426614174000"],
    ["long base64 run", rand(48) + "=="],
  ];
  for (const [label, v] of values) {
    test(`${label} is refused in notes, and the error never quotes it`, () => {
      const err = refused(fresh(), { notes: v });
      expect(err.message).toContain("refused notes");
      expect(err.message).not.toContain(v);
      expect(err.fix).not.toContain(v);
    });
  }

  test("every text field is checked", () => {
    const v = `ghp_${rand(36)}`;
    for (const f of ["name", "purpose", "location", "machine", "owner", "scope", "used_by", "fix_command", "notes", "pane", "doc"]) {
      const err = refused(fresh(), { [f]: v });
      expect(err.message).toContain(`refused ${f}`);
    }
  });

  test("a refused add writes nothing and logs nothing", async () => {
    const db = fresh();
    await expect(call(db, "secret.add", { ...base, location: `npm_${rand(36)}` }, CLI)).rejects.toMatchObject({ code: "invalid" });
    expect(listSecrets(db).secrets).toHaveLength(0);
    expect(db.query("SELECT COUNT(*) AS n FROM events WHERE actor != 'init'").get()).toEqual({ n: 0 });
  });

  test("a refused update leaves the row as it was", () => {
    const db = fresh();
    addSecret(db, CLI, { ...base, notes: "rotate yearly" });
    expect(() => updateSecret(db, CLI, { name: base.name, notes: `rotated: ${hex(40)}` })).toThrow(BoardError);
    expect(showSecret(db, base.name).notes).toBe("rotate yearly");
  });

  const fine = [
    "CI_DEPLOY_PUBLISH_KEY",
    "keychain item tools-publish in tools.keychain-db and the login keychain",
    "~/.config/some-tool/hosts.yml",
    "~/Library/Keychains/tools.keychain-db",
    "security unlock-keychain ~/Library/Keychains/tools.keychain-db",
    "bun run auth:login -- provider",
    "acme-org/internal-tools-and-services",
    "release-pipeline-2026-q4-signing",
    "SuperLongCamelCaseServiceName",
    "AWS_ACCOUNT_ID_FOR_PROD_DEPLOYS",
    "release-v2-build3-node18-x64-arm64",
    "ubuntu-22.04-runner-arm64-large",
    "id_ed25519_backup",
    "~/.ssh/id_ed25519 (key comment work-laptop)",
    "expired/invalid: api_key_invalid on 2026-12-09; handed to the platform team",
    "export SERVICE_CRED=$SERVICE_CRED_FROM_ENV",
    "--keychain=/path/to/tools.keychain-db",
    "npm granular token, publish scope only",
    "status via bun run auth:status in the eval repo",
  ];
  for (const v of fine) test(`metadata is accepted: ${v}`, () => expect(valueReason(v)).toBeNull());

  test("dates must be real YYYY-MM-DD", () => {
    for (const d of ["2026-13-01", "2026-02-30", "tomorrow", "12/10/2026"]) expect(() => addSecret(fresh(), CLI, { ...base, expires: d })).toThrow(/expires must be a date/);
    expect(addSecret(fresh(), CLI, { ...base, expires: "2027-02-28" }).secret.expires).toBe("2027-02-28");
  });

  test("check specs can't smuggle flags or other commands", () => {
    for (const c of ["keychain:-w", "keychain:svc@-g", "keychain:-g svc", "gh:-x", "glab:--show-token", "shell:cat x", "path:relative/file", "gh:"])
      expect(() => addSecret(fresh(), CLI, { ...base, check: c })).toThrow(/not a valid check spec/);
    expect(parseCheck("keychain:tools-publish@~/Library/Keychains/tools.keychain-db")).toEqual({ type: "keychain", service: "tools-publish", keychain: "~/Library/Keychains/tools.keychain-db" });
    expect(parseCheck("none")).toBeNull();
  });
});

describe("add upserts on name", () => {
  test("second add with the same name (any case) updates fields, never duplicates", () => {
    const db = fresh();
    const a = addSecret(db, CLI, { ...base, purpose: "publish" });
    expect(a.created).toBe(true);
    const b = addSecret(db, CLI, { name: "CI-PUBLISH", purpose: "publish packages", owner: "ci-bot" });
    expect(b.created).toBe(false);
    expect(b.changed.sort()).toEqual(["owner", "purpose"]);
    expect(listSecrets(db).secrets).toHaveLength(1);
    expect(showSecret(db, "ci-publish")).toMatchObject({ kind: "repo-secret", purpose: "publish packages", owner: "ci-bot" });
    const c = addSecret(db, CLI, { name: "ci-publish", owner: "ci-bot" });
    expect(c.changed).toEqual([]);
  });

  test("every write logs an event with the actor and no values", () => {
    const db = fresh();
    addSecret(db, CLI, { ...base });
    updateSecret(db, { ...CLI, reason: "owner asked" }, { name: base.name, location: "vault path ci/publish" });
    const ev = db.query<{ what: string; actor: string; reason: string }, []>("SELECT what, actor, reason FROM events WHERE actor != 'init' ORDER BY id").all();
    expect(ev).toEqual([
      { what: 'secret "ci-publish" added (repo-secret on laptop)', actor: "cli:test-pane", reason: "" },
      { what: 'secret "ci-publish" edited location', actor: "cli:test-pane", reason: "owner asked" },
    ]);
  });

  test("a new secret needs a kind; update needs an existing name", () => {
    expect(() => addSecret(fresh(), CLI, { name: "x" })).toThrow(/needs a kind/);
    try { updateSecret(fresh(), CLI, { name: "missing" }); throw new Error("no throw"); } catch (e) { expect((e as BoardError).code).toBe("not_found"); }
  });

  test("the CLI array form (--json -) goes through the registry one by one", async () => {
    const db = fresh();
    for (const a of [{ ...base }, { name: "b", kind: "ssh-key", machine: "build-host" }]) await call(db, "secret.add", a, CLI);
    expect((await call(db, "secret.list", {}, CLI) as any).secrets.map((s: any) => s.name).sort()).toEqual(["b", "ci-publish"]);
  });
});

describe("status", () => {
  const today = "2026-12-10";
  const st = (r: Partial<{ status: string; expires: string }>, check: { ok: boolean | null; detail: string } | null = null) => effectiveStatus({ status: "unknown", expires: "", ...r }, check, today).status;

  test("expiry dates: past is expired, within 14 days is expiring", () => {
    expect(st({ expires: "2026-12-09" })).toBe("expired");
    expect(st({ expires: "2026-12-10" })).toBe("expiring");
    expect(st({ expires: "2026-12-24" })).toBe("expiring");
    expect(st({ expires: "2026-12-25" })).toBe("unknown");
    expect(st({ expires: "2026-12-25", status: "ok" })).toBe("ok");
    expect(st({ expires: "2026-12-01", status: "ok" })).toBe("expired");
  });

  test("the worst of hand-set status, dates and check wins", () => {
    expect(st({})).toBe("unknown");
    expect(st({ status: "expired" }, { ok: true, detail: "keychain item exists" })).toBe("expired");
    expect(st({}, { ok: true, detail: "path exists" })).toBe("ok");
    expect(st({ status: "ok" }, { ok: false, detail: "path not found" })).toBe("expired");
    expect(st({ expires: "2026-12-20" }, { ok: true, detail: "x" })).toBe("expiring");
    expect(st({}, { ok: null, detail: "no ssh-agent running" })).toBe("unknown");
  });

  test("remote machines show unknown and are never probed", async () => {
    const db = fresh();
    addSecret(db, CLI, { name: "r", kind: "keychain-item", machine: "build-host", check: "keychain:tools-publish" });
    const calls: string[][] = [];
    const out = await checkSecrets(db, CLI, { run: async (argv) => (calls.push(argv), { code: 0, text: "" }) });
    expect(out.remote).toEqual(["r"]);
    expect(calls).toEqual([]);
    expect(showSecret(db, "r")).toMatchObject({ status: "unknown", check_result: { ok: null, detail: "unknown: remote machine, not probed" } });
  });

  test("list puts expired, then expiring, first", () => {
    const db = fresh();
    addSecret(db, CLI, { name: "a-ok", kind: "api-key", status: "ok" });
    addSecret(db, CLI, { name: "b-soon", kind: "api-key", expires: "2026-12-15" });
    addSecret(db, CLI, { name: "c-gone", kind: "api-key", status: "expired" });
    addSecret(db, CLI, { name: "d-unknown", kind: "api-key" });
    const now = Date.parse("2026-12-10T12:00:00") / 1000;
    expect(listSecrets(db, {}, now).secrets.map((s) => s.name)).toEqual(["c-gone", "b-soon", "d-unknown", "a-ok"]);
    expect(listSecrets(db, { status: "expiring" }, now).secrets.map((s) => s.name)).toEqual(["b-soon"]);
  });
});

describe("checks", () => {
  const GH = [
    "github.com",
    "  ✓ Logged in to github.com account dev-main (keyring)",
    "  - Active account: true",
    "  - Token: gho_************************************",
    "  X Failed to log in to github.com account dev-old (keyring)",
    "  - The token in keyring is invalid.",
    "  ✓ Logged in to github.com account dev-alt (keyring)",
    "  - Active account: false",
  ].join("\n");

  function fake(): { run: Runner; calls: string[][] } {
    const calls: string[][] = [];
    const run: Runner = async (argv) => {
      calls.push(argv);
      if (argv[0] === "gh") return { code: 1, text: GH };
      if (argv[0] === "glab") return { code: 0, text: "gitlab.com\n  ✓ Logged in to gitlab.com as dev-lab (~/.config/glab-cli/config.yml)\n  ✓ Token: **************************" };
      if (argv[0] === "ssh-add") return { code: 0, text: "256 SHA256:abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG work-laptop (ED25519)" };
      if (argv[0] === "security") return { code: argv[3] === "present-item" ? 0 : 44, text: "" };
      throw new Error(`unexpected command ${argv[0]}`);
    };
    return { run, calls };
  }

  test("parsers keep account names and comments only", () => {
    expect([...parseAuthStatus(GH)]).toEqual([["dev-main", { ok: true, active: true }], ["dev-old", { ok: false, active: false }], ["dev-alt", { ok: true, active: false }]]);
    expect(parseAgentKeys("256 SHA256:abc work-laptop (ED25519)\n3072 SHA256:def ~/.ssh/id_rsa (RSA)")).toEqual(["work-laptop", "~/.ssh/id_rsa"]);
  });

  test("probes map to status, share one gh run, and cache for an hour", async () => {
    const db = fresh();
    const specs: Record<string, string> = {
      "gh-main": "gh:dev-main", "gh-old": "gh:dev-old", "gh-none": "gh:nobody", "lab": "glab:dev-lab",
      "agent": "ssh-agent:work-laptop", "kc-yes": "keychain:present-item", "kc-no": "keychain:absent-item@~/Library/Keychains/x.keychain-db",
      "p-yes": "path:/bin", "p-no": "path:/definitely/not/here", // a fixed path: a checkout under a random temp folder looks like a secret to the value guard
    };
    for (const [name, check] of Object.entries(specs)) addSecret(db, CLI, { name, kind: "api-key", machine: "laptop", check });
    const f = fake();
    const now = 1_800_000_000;
    const out = await checkSecrets(db, CLI, { run: f.run, now });
    expect(out.probed.sort()).toEqual(Object.keys(specs).sort());
    expect(f.calls.filter((c) => c[0] === "gh")).toHaveLength(1);
    const st = Object.fromEntries(listSecrets(db, {}, now).secrets.map((s) => [s.name, s.status]));
    expect(st).toEqual({ "gh-main": "ok", "gh-old": "expired", "gh-none": "expired", lab: "ok", agent: "ok", "kc-yes": "ok", "kc-no": "expired", "p-yes": "ok", "p-no": "expired" });

    const again = await checkSecrets(db, CLI, { run: f.run, now: now + 3599 });
    expect(again.probed).toEqual([]);
    expect(again.fresh).toHaveLength(9);
    const n = f.calls.length;
    const later = await checkSecrets(db, CLI, { run: f.run, now: now + 3600 });
    expect(later.probed).toHaveLength(9);
    expect(f.calls.length).toBeGreaterThan(n);
  });

  test("no probe uses -w, -g, a shell, or anything but the four allowed commands", async () => {
    const db = fresh();
    for (const [n, c] of [["a", "keychain:svc"], ["b", "keychain:svc@~/Library/Keychains/x.keychain-db"], ["c", "gh:dev"], ["d", "glab:dev"], ["e", "ssh-agent:k"], ["f", "path:~/.x"]])
      addSecret(db, CLI, { name: n, kind: "api-key", machine: "laptop", check: c });
    const f = fake();
    await checkSecrets(db, CLI, { run: f.run });
    const allowed = [/^security find-generic-password -s \S+( \S+)?$/, /^gh auth status$/, /^glab auth status$/, /^ssh-add -l$/];
    expect(f.calls.length).toBeGreaterThan(0);
    for (const argv of f.calls) {
      expect(argv).not.toContain("-w");
      expect(argv).not.toContain("-g");
      expect(argv.some((a) => a.startsWith("-") && !["-s", "-l"].includes(a))).toBe(false);
      expect(allowed.some((re) => re.test(argv.join(" ")))).toBe(true);
    }
    expect(probeArgv({ type: "path", path: "~/.x" })).toBeNull();
  });

  test("probe and secrets sources never read files or ask for a value", () => {
    for (const f of ["../secrets-probe.ts", "../secrets.ts"]) {
      const src = readFileSync(new URL(f, import.meta.url), "utf8");
      expect(src).not.toMatch(/readFileSync|readFile\(|Bun\.file|openSync|createReadStream|\.text\(\)\s*;?\s*\/\/\s*file/);
      expect(src).not.toMatch(/["'`]-[wg]["'`]/);
      expect(src).not.toMatch(/show-token|find-internet-password|dump-keychain|"sh"|"bash"|"-c"/);
    }
  });
});
