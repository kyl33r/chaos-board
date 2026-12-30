// Agent tokens and approvals relayed by the master (docs/owner-approvals.md): the calls that matter name the caller
// by its board token; only the master's token relays the owner's quoted words as a single-use approval.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { actorFor, call } from "../api";
import { check, terminal } from "../owner-approvals";
import { mint } from "../agent-tokens";
import { grantsList } from "../grants";

const root = mkdtempSync(`${tmpdir()}/chaos-tokens-`);
const dbPath = `${root}/t.db`;
const db = open(dbPath);
afterAll(() => { closeDb(db); rmSync(root, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const QUOTE = "yes merge !123 at abcdef12, go";
let masterTok = "", alphaTok = "", master: Ctx, alpha: Ctx, beta: Ctx;
const ITEM = ((await call(db, "item.add", { table: "Work", title: "Launch checklist", reason: "fixture" }, OWNER)) as any).item.id as number;
const as = (token: string) => actorFor(db, "cli", { env: { CHAOS_AGENT_TOKEN: token } });

beforeAll(async () => {
  terminal.check = () => null;
  masterTok = mint(db, OWNER, { pane: "pane-master", master: true, ownerAtTerminal: true }).token;
  alphaTok = mint(db, OWNER, { pane: "pane-alpha", ownerAtTerminal: true }).token;
  master = await as(masterTok);
  alpha = await as(alphaTok);
  beta = await as(mint(db, OWNER, { pane: "pane-beta", ownerAtTerminal: true }).token);
});

describe("tokens", () => {
  test("a token names the caller and its role; a dead token is an unknown agent", async () => {
    expect(master).toMatchObject({ actor: "cli:pane-master", role: "master" });
    expect(alpha).toMatchObject({ actor: "cli:pane-alpha", role: "agent" });
    expect(await as("chaos_at_not-a-token")).toMatchObject({ actor: "cli:unknown", role: "agent" });
    const r = (await call(db, "approval.request", { what: "merge !123 at abcdef12" }, alpha)) as any;
    expect(r.request).toMatchObject({ pane: "pane-alpha", by: "cli:pane-alpha" });
  });

  test("a pane read only from its env: warn (the default) works as before, labelled; enforce makes it unknown; off as before", async () => {
    const guessed = await actorFor(db, "cli", { env: { OM_PANE: "pane-delta" } });
    expect(guessed).toMatchObject({ actor: "cli:pane-delta", guessed: true });
    const warned = (await call(db, "approval.request", { what: "hold #" + ITEM }, guessed)) as any;
    expect(warned.request).toMatchObject({ pane: "pane-delta", by: "cli:pane-delta (unknown: no token)" });
    await call(db, "decide", { title: "Use the short name", project: "all", kind: "decision", basis: "default", recommended: "the short name", chosen: "the short name" }, guessed);
    expect(db.query<{ actor: string }, []>("SELECT actor FROM decisions ORDER BY id DESC LIMIT 1").get()!.actor).toBe("cli:pane-delta (unknown: no token)");
    await call(db, "settings.set", { key: "agents.tokens", value: "enforce" }, OWNER);
    await expect(call(db, "approval.request", { what: "merge !123 at abcdef12" }, guessed)).rejects.toThrow(/unknown agent/);
    await expect(call(db, "approval.check", { what: "merge !123 at abcdef12" }, guessed)).rejects.toThrow(/unknown agent/);
    await call(db, "settings.set", { key: "agents.tokens", value: "off" }, OWNER);
    expect(((await call(db, "approval.request", { what: "go #" + ITEM }, guessed)) as any).request.by).toBe("cli:pane-delta");
    await call(db, "settings.set", { key: "agents.tokens", value: "warn" }, OWNER);
  });

  test("only the owner mints the master's token; the master mints agent tokens; an agent mints none", () => {
    expect(() => mint(db, master, { pane: "pane-x", master: true, ownerAtTerminal: false })).toThrow(/only the owner, at a terminal, mints the master's/);
    expect(() => mint(db, alpha, { pane: "pane-x", ownerAtTerminal: false })).toThrow(/only the owner at a terminal, or the master/);
    expect(() => mint(db, { actor: "cli", role: "owner" }, { pane: "pane-x", ownerAtTerminal: false })).toThrow(/only the owner at a terminal, or the master/);
    expect(mint(db, master, { pane: "pane-gamma", ownerAtTerminal: false }).row).toMatchObject({ pane: "pane-gamma", role: "agent", by: "cli:pane-master" });
  });

  test("the board keeps no token value: not in any table", () => {
    const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all();
    for (const { name } of tables) {
      const rows = JSON.stringify(db.query(`SELECT * FROM "${name}"`).all());
      expect(rows.includes(masterTok) || rows.includes(alphaTok)).toBe(false);
    }
  });
});

describe("relayed by the master", () => {
  test("a non-master token, or none, can't relay", async () => {
    const a = { what: "merge !123 at abcdef12", for: "pane-alpha", quote: QUOTE };
    await expect(call(db, "approval.relay", a, alpha)).rejects.toThrow(/only the master relays/);
    await expect(call(db, "approval.relay", a, OWNER)).rejects.toThrow(/only the master relays/);
    for (const mode of ["off", "warn", "enforce"]) { // every mode: a relay needs the master's token
      await call(db, "settings.set", { key: "agents.tokens", value: mode }, OWNER);
      await expect(call(db, "approval.relay", a, { actor: "cli:pane-master", role: "master", guessed: true })).rejects.toThrow(/only the master relays/);
    }
    await call(db, "settings.set", { key: "agents.tokens", value: "warn" }, OWNER);
  });

  test("a relay for pane A is single use, for A only, for that sha only; it shows in Grants with the quote", async () => {
    const x = ((await call(db, "approval.relay", { what: "merge !123", sha: "abcdef12", for: "pane-alpha", quote: QUOTE }, master)) as any).approval;
    expect(x).toMatchObject({ by: "relayed:master", what: "merge !123 at abcdef12", pane: "pane-alpha", uses: 1, quote: QUOTE, relayed_by: "pane-master" });
    expect(grantsList(db).find((g) => g.id === `A${x.id}`)?.note).toBe(`relayed by pane-master: "${QUOTE}"`);
    expect(check(db, beta, { what: "merge !123 at abcdef12" }).ok).toBe(false);
    expect(() => check(db, beta, { pane: "pane-alpha", what: "merge !123 at abcdef12" })).toThrow(/checks its own approvals/);
    expect(check(db, alpha, { what: "merge !123 at 0123abcd" }).ok).toBe(false);
    const used = check(db, alpha, { what: "merge !123 at abcdef12", use: true });
    expect(used).toMatchObject({ ok: true, used: true });
    expect((db.query("SELECT basis_ref FROM decisions WHERE id = ?").get(used.ledger!) as any).basis_ref).toBe(`approval A${x.id}`);
    expect(check(db, alpha, { what: "merge !123 at abcdef12", use: true })).toMatchObject({ ok: false, why: expect.stringMatching(/used up/) });
  });

  test("expired, or a higher cap, doesn't count", async () => {
    await call(db, "approval.relay", { what: "paid run nightly eval via subscription cap $20", for: "pane-alpha", quote: "ok the nightly eval, $20 cap" }, master);
    expect(check(db, alpha, { what: "paid run nightly eval via subscription cap $50" }).ok).toBe(false);
    expect(check(db, alpha, { what: "paid run nightly eval via subscription", cap_usd: "20" }).ok).toBe(true);
    const later = Math.floor(Date.now() / 1000) + 25 * 3600;
    expect(check(db, alpha, { what: "paid run nightly eval via subscription cap $20" }, later)).toMatchObject({ ok: false, why: expect.stringMatching(/expired/) });
  });

  test("publishes, settings, logins, secrets, grants and applies can't be relayed; a quote is required", async () => {
    for (const what of ["publish v1.2.3", "settings set approvals.passkey true", "login anthropic", "secrets push KEY", "grants add", "apply request 4"])
      await expect(call(db, "approval.relay", { what, for: "pane-alpha", quote: "do it" }, master)).rejects.toThrow(/can't be|isn't one action/);
    await expect(call(db, "approval.relay", { what: `go #${ITEM}`, for: "pane-alpha", quote: "  " }, master)).rejects.toThrow(/needs quote|--quote is the owner's exact words/);
  });

  test("an edited quote, or a revoked master token, makes a relay stop counting", async () => {
    const id = ((await call(db, "approval.relay", { what: "release v1.2.3 at abcdef12", for: "pane-alpha", quote: "ship 1.2.3" }, master)) as any).approval.id;
    expect(check(db, alpha, { what: "release v1.2.3 at abcdef12" }).ok).toBe(true);
    db.run("UPDATE owner_approvals SET quote = 'ship anything' WHERE id = ?", [id]);
    expect(check(db, alpha, { what: "release v1.2.3 at abcdef12" }).why).toMatch(/doesn't match its digest/);
    db.run("UPDATE owner_approvals SET quote = 'ship 1.2.3' WHERE id = ?", [id]);
    expect(check(db, alpha, { what: "release v1.2.3 at abcdef12" }).ok).toBe(true);
    await call(db, "token.revoke", { which: "pane-master" }, OWNER);
    expect(check(db, alpha, { what: "release v1.2.3 at abcdef12" }).why).toMatch(/master token that's since revoked/);
  });
});

/** A plain shell script, as its own process: no tty, no pane, no harness; only what its env carries. */
function script(cmd: string[], token?: string, pane?: string, surface?: string) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v != null && !/^(CMUX_|OM_PANE$|CLAUDE|CHAOS_|FOCUS_|BOARD_DB$)/.test(k)) env[k] = v;
  Object.assign(env, { CHAOS_DB: dbPath, CHAOS_DATA_DIR: root, CHAOS_CONFIG: "/nonexistent", CHAOS_NO_NOTIFY: "1" }, token ? { CHAOS_AGENT_TOKEN: token } : {}, pane ? { OM_PANE: pane } : {}, surface ? { CMUX_SURFACE_ID: surface } : {});
  const p = Bun.spawnSync([process.execPath, `${import.meta.dir}/../cli.ts`, ...cmd], { env, stdin: "ignore" });
  return { code: p.exitCode, text: `${p.stdout}${p.stderr}` };
}

test("a plain script with the master's token can relay; one without can't", () => {
  const tok = mint(db, OWNER, { pane: "pane-master", master: true, ownerAtTerminal: true }).token;
  const args = ["approval", "relay", `hold #${ITEM}`, "--for", "pane-alpha", "--quote", "hold that one"];
  const without = script(args);
  expect(without.code).not.toBe(0);
  expect(without.text).toMatch(/only the master relays/);
  const withTok = script(args, tok);
  expect(withTok.text).toMatch(new RegExp(`relayed A\\d+: "hold #${ITEM}" for pane-alpha`));
  expect(withTok.code).toBe(0);
  expect(withTok.text.includes(tok)).toBe(false);
});

test("a running pane picks up its token file with no restart, 0600 in a 0700 folder of its own, and only on the surface it was written for", () => {
  const tok = mint(db, OWNER, { pane: "pane-master", master: true, ownerAtTerminal: true }).token;
  db.run("INSERT INTO panes (name, state, surface, seen_at) VALUES ('pane eps', 'working', 'surf-eps', unixepoch()), ('pane-zeta', 'working', 'surf-zeta', unixepoch())");
  const decideAs = (pane?: string, surface?: string) => script(["decide", "Keep the short name", "--project", "all", "--kind", "decision", "--basis", "default", "--recommended", "the short name", "--chosen", "the short name"], undefined, pane, surface);
  expect(decideAs("pane eps", "surf-eps").text).toContain("pane eps (unknown: no token)");
  const m = script(["token", "mint", "pane eps", "--file"], tok);
  expect(m.code).toBe(0);
  expect(m.text.includes("chaos_at_")).toBe(false);
  const path = `${root}/agent-tokens/pane%20eps/token`;
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(statSync(`${root}/agent-tokens/pane%20eps`).mode & 0o777).toBe(0o700);
  const after = decideAs("pane eps", "surf-eps");
  expect(after.code).toBe(0);
  expect(after.text).toMatch(/\| pane eps$/m);
  expect(decideAs(undefined, "surf-eps").text).toMatch(/\| pane eps$/m); // the surface alone names the pane
  // OM_PANE is a claim anyone can make: alone, or naming a pane other than the surface's, it gets no token.
  expect(decideAs("pane eps").text).toContain("pane eps (unknown: no token)");
  expect(decideAs("pane eps", "surf-zeta").text).toContain("pane eps (unknown: no token)");
  // Another pane's token in this pane's file names nobody; a file others can read isn't read.
  mkdirSync(`${root}/agent-tokens/pane-zeta`, { recursive: true, mode: 0o700 });
  writeFileSync(`${root}/agent-tokens/pane-zeta/token`, alphaTok + "\n", { mode: 0o600 });
  expect(decideAs(undefined, "surf-zeta").text).toContain("pane-zeta (unknown: no token)");
  chmodSync(path, 0o644);
  expect(decideAs("pane eps", "surf-eps").text).toContain("pane eps (unknown: no token)");
  // A pane the board knows no surface for gets no file, and no token is minted (its old one stays).
  const before = db.query("SELECT COUNT(*) n FROM agent_tokens").get();
  const none = script(["token", "mint", "pane-nowhere", "--file"], tok);
  expect(none.code).not.toBe(0);
  expect(none.text).toMatch(/no cmux surface for pane-nowhere/);
  expect(db.query("SELECT COUNT(*) n FROM agent_tokens").get()).toEqual(before);
});
