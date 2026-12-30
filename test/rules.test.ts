// The rules engine and the grant model (rules.ts, grant-model.ts, grant-commands.ts; docs/grants.md): can() answers
// exactly what each store's own gate check answers (so explain tells the truth): each case below runs the store's
// check and can() side by side. Then the one grammar, its kinds and aliases, the old forms, one
// grant shape for every store, and explain.
import "./owner-probe";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const root = realpathSync(mkdtempSync(`${tmpdir()}/chaos-rules-`));
const opsDir = `${root}/ops`;
require("node:fs").mkdirSync(opsDir);
process.env.CHAOS_OPS_DIR = opsDir;
process.env.CHAOS_DATA_DIR = root;
process.env.CHAOS_NO_NOTIFY = "1";

const { closeDb, open } = await import("../store");
const { call } = await import("../api");
const { can } = await import("../rules");
const ops = await import("../ops");
const sg = await import("../storage-grants");
const ra = await import("../resource-alloc");
const ids = await import("../identities");
const perms = await import("../perms");
const ext = await import("../perms-external");
const oa = await import("../owner-approvals");
const plugins = await import("../plugins");
const guard = await import("../secret-guard");
const gl = await import("../grant-ledger");
const gm = await import("../grant-model");
const gc = await import("../grant-commands");
const { resolveKinds, STORAGE_KINDS, STORAGE_WHERE, suggest } = await import("../grant-kinds");
const { PIN } = await import("./ops-fixtures");
type Ctx = import("../store").Ctx;

const db = open(`${root}/t.db`);
afterAll(() => { closeDb(db); rmSync(root, { recursive: true, force: true }); });
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const alpha: Ctx = { actor: "cli:alpha", role: "agent" };
const now = Math.floor(Date.now() / 1000), DAY = 86_400;
const day = (d: number) => { const x = new Date(Date.now() + d * 86_400_000), p = (n: number) => String(n).padStart(2, "0"); return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`; };
const who = (pane: string | null) => ({ pane, agent_token: "no token" });
const PANES = ["alpha", "beta", null];
const TIMES = [now, now + 5 * DAY, now + 20 * DAY];

let opGrant = 0, cleanGrant = 0, identGrant = 0, approval = 0;
beforeAll(async () => {
  writeFileSync(`${opsDir}/app-pin.op.toml`, PIN);
  opGrant = ops.grant(db, OWNER, { tty: true, op: "app-pin", until: day(3), holder: "alpha" }).id;
  cleanGrant = (sg.grantClean(db, OWNER, "build-1", { kinds: ["ci-scratch", "caches:npm"], olderThanD: 7, until: day(3), holder: "alpha" }) as any).grant.id;
  sg.grantClean(db, OWNER, "all", { kinds: ["caches:homebrew"], olderThanD: 0, until: day(4) });
  await call(db, "resources.memory.grant", { machine: "build-1", holder: "alpha", max: "8GiB", until: day(3) }, OWNER);
  await call(db, "identity.add", { provider: "github", name: "alt" }, OWNER);
  identGrant = ((await call(db, "identity.grant", { id: "github/alt", holder: "alpha", scope: ["gh pr"], until: day(3) }, OWNER)) as any).grant.id;
  const realCheck = oa.terminal.check;
  oa.terminal.check = () => null; // the owner at a real terminal, for this one approval; put back so other files see the real check
  try { approval = oa.approve(db, OWNER, { what: "merge !123 at aa618261", for: "alpha" }).id; } finally { oa.terminal.check = realCheck; }
  await perms.editRules(db, OWNER, { tty: true }, "allow", "item add *");
  await perms.editRules(db, OWNER, { tty: true }, "deny", "table delete *");
  await perms.editRules(db, OWNER, { tty: true }, "ask", "settings set *");
  await perms.editExternalRules(db, OWNER, { tty: true }, "allow", { pattern: "ssh -T git@example-host", class: "read", until: "7d" });
  await perms.editExternalRules(db, OWNER, { tty: true }, "deny", { pattern: "gh auth switch **" });
});

describe("can() answers what each store's own check answered", () => {
  test("ops/<op>: holder, end, digest and journal, for every caller and time", () => {
    const op = ops.findOp(db, "app-pin");
    for (const p of PANES) for (const t of TIMES) {
      const old = ops.grantFor(db, op, t, who(p));
      const d = can(db, who(p), { action: "run", resource: "ops/app-pin", now: t });
      expect(d.hold).toEqual(old);
      expect(d.outcome).toBe("grant" in old ? "allow" : "ask");
    }
    expect(can(db, who("alpha"), { action: "run", resource: "ops/app-pin" }).reason).toMatch(/^covered by grant G\d+ until \d{4}-\d{2}-\d{2}/);
    writeFileSync(`${opsDir}/app-pin.op.toml`, PIN.replace("Move the app", "Move the whole app"));
    const edited = ops.findOp(db, "app-pin");
    expect(can(db, who("alpha"), { action: "run", resource: "ops/app-pin" }).hold).toEqual(ops.grantFor(db, edited, nowNow(), who("alpha")));
    expect(can(db, who("alpha"), { action: "run", resource: "ops/app-pin" }).outcome).toBe("ask");
    writeFileSync(`${opsDir}/app-pin.op.toml`, PIN);
    opGrant = ops.grant(db, OWNER, { tty: true, op: "app-pin", until: day(3), holder: "alpha" }).id; // the edit voided it: grant it again
  });

  test("resources/storage: the cleanup grant per holder and time, the rows it covers, the cache classes", () => {
    const rows = [{ kind: "ci-scratch" as const, what: "/b/target-x", age_d: 9 }, { kind: "ci-scratch" as const, what: "/b/target-y", age_d: 2 }];
    for (const p of PANES) for (const t of TIMES) {
      const old = sg.liveCleanGrant(db, "build-1", t, who(p));
      const d = can<any>(db, who(p), { action: "clean", resource: "resources/storage", target: "build-1", detail: { removals: rows }, now: t });
      expect(d.hold.grant?.id ?? null).toBe("grant" in old ? old.grant.id : null);
      expect(d.hold.missing).toEqual("grant" in old ? sg.uncovered(old.grant, rows) : []);
      expect(d.outcome).toBe("ask"); // one row is too young: never covered whole
    }
    for (const h of ["build-1", "other"]) for (const t of TIMES) {
      expect(can(db, who(null), { action: "clear-cache", resource: "resources/storage", target: h, detail: { anyHolder: true }, now: t }).hold).toEqual(sg.liveCacheKinds(db, h, t));
      for (const p of PANES) expect(can(db, who(p), { action: "clear-cache", resource: "resources/storage", target: h, now: t }).hold).toEqual(sg.liveCacheKinds(db, h, t, who(p)));
    }
    expect(can(db, who("beta"), { action: "clear-cache", resource: "resources/storage", target: "other", detail: { kind: "caches:homebrew" } }).outcome).toBe("allow"); // a grant for any agent
    expect(can(db, who("beta"), { action: "clear-cache", resource: "resources/storage", target: "build-1", detail: { kind: "caches:npm" } }).outcome).toBe("ask"); // build-1's npm grant is alpha's
  });

  test("resources/<kind>: a standing grant covers its holder up to its max, nobody else", () => {
    for (const [h, amount, want] of [["alpha", 4 * 1024 ** 3, "allow"], ["alpha", 9 * 1024 ** 3, "ask"], ["beta", 1, "ask"]] as const) {
      const d = can<any>(db, who(h), { action: "allocate", resource: "resources/memory", target: "build-1", detail: { holder: h, amount } });
      expect(d.outcome).toBe(want);
      expect(d.hold.grant?.id ?? null).toBe(ra.liveGrant(db, h, "build-1", "memory", nowNow())?.id ?? null);
    }
  });

  test("identity/<id>: a grant for the pane whose scope covers the command", () => {
    for (const p of ["alpha", "beta"]) for (const argv of [["gh", "pr", "view", "12"], ["gh", "api", "x"], ["/usr/local/bin/gh", "pr"]]) for (const t of TIMES) {
      const old = ids.liveGrants(db, "github/alt", p, t).some((g) => ids.covers(g.scope, argv));
      expect(can(db, who(p), { action: "run", resource: "identity/github/alt", target: p, detail: { argv }, now: t }).outcome).toBe(old ? "allow" : "ask");
    }
    expect(can(db, who("alpha"), { action: "env", resource: "identity/github/alt", target: "alpha" }).outcome).toBe("ask"); // the grant has a scope
    expect(can(db, who("alpha"), { action: "lease", resource: "identity/github/alt", target: "alpha" }).outcome).toBe("allow");
  });

  test("perms/board: deny beats ask beats allow, then the mode, for every pane", () => {
    const l = perms.loadRules(db);
    for (const mode of ["explicit", "audit"] as const) for (const p of PANES) for (const cmd of ["item add Work x", "table delete Work", "settings set a 1", "goal add x", "secrets run K -- x"]) {
      const v = perms.verdict(l.rules, mode, cmd, p);
      const d = can<any>(db, who(p), { action: "command", resource: "perms/board", detail: { cmd, loaded: { ...l, mode } } });
      expect(d.hold).toEqual(v);
      expect(d.outcome).toBe(v.decision === "allowed" ? "allow" : v.decision === "passed" ? "pass" : v.ask ? "ask" : "deny");
    }
    expect(can(db, who("alpha"), { action: "command", resource: "perms/board", detail: { cmd: "table delete Work" } }).reason).toBe('denied by rule "table delete *"');
  });

  test("perms/external: the hook's decision, rule for rule", () => {
    const pol = ext.policyOf(db);
    for (const cmd of ["ssh -T git@example-host", "gh auth switch -u x", "git push origin HEAD:main", "ls -la"]) {
      const d = can<any>(db, who(null), { action: "command", resource: "perms/external", detail: { cmd, cwd: root } });
      expect(d.hold).toEqual(ext.decideExternal(pol, cmd, root));
    }
    expect(can(db, who(null), { action: "command", resource: "perms/external", detail: { cmd: "ssh -T git@example-host", cwd: root } }).reason).toMatch(/^covered by grant G\d+/);
  });

  test("approvals/<pane>: an exact action for its pane, by the store's check; a check never uses one up", () => {
    for (const [ctx, what] of [[alpha, "merge !123 at aa618261"], [alpha, "merge !123 at bb618261"], [{ actor: "cli:beta", role: "agent" } as Ctx, "merge !123 at aa618261"]] as const) {
      const old = oa.check(db, ctx, { what });
      const d = can<any>(db, who(null), { action: what, resource: "approvals", detail: { ctx } });
      expect({ ok: d.hold.ok, why: d.hold.why }).toEqual({ ok: old.ok, why: old.why });
      expect(d.outcome).toBe(old.ok ? "allow" : "ask");
    }
    expect(oa.get(db, approval).used).toBe(0);
  });

  test("plugins/<id> and secrets/<NAME>: what the plugin holds; the allow entries for a secret", () => {
    plugins.deps.locate = () => ({ path: "/opt/fleetq", digest: "aaa", version: "0.1.8" });
    plugins.grant(db, OWNER, "fleetq", ["jobs.read"], "30d");
    const ms = Date.now();
    expect(can(db, who(null), { action: "*", resource: "plugins/fleetq", detail: { nowMs: ms } }).hold).toEqual(plugins.held(db, "fleetq", ms));
    expect(can(db, who(null), { action: "queues.read", resource: "plugins/fleetq" }).outcome).toBe("ask");
    db.exec("CREATE TABLE IF NOT EXISTS secret_allow (name TEXT NOT NULL, argv TEXT NOT NULL, added_at INTEGER NOT NULL DEFAULT (unixepoch()), PRIMARY KEY (name, argv))");
    db.run("INSERT OR IGNORE INTO secret_allow (name, argv) VALUES ('DEMO_KEY', ?)", [JSON.stringify(["ls", "-l"])]);
    for (const argv of [["ls", "-l", "/"], ["ls", "/"], ["cat", "-l"]]) expect(can(db, who("alpha"), { action: "run", resource: "secrets/DEMO_KEY", detail: { argv } }).outcome).toBe(guard.allowedFor(db, "DEMO_KEY", argv) ? "allow" : "deny");
  });

  test("a resource no decider knows is denied, never passed", () => {
    expect(can(db, who("alpha"), { action: "x", resource: "cards/none" })).toMatchObject({ outcome: "deny", reason: "no rules for cards/none" });
  });
});

describe("every gate goes through can()", () => {
  // The store checks a gate used to call itself. Outside rules.ts each may appear only where it is defined.
  const RAW: [string, RegExp][] = [
    ["grantFor", /\bgrantFor\(/], ["liveCleanGrant", /\bliveCleanGrant\(/], ["liveCacheKinds", /\bliveCacheKinds\(/], ["liveGrants", /\bliveGrants\(/],
    ["liveGrant", /\bliveGrant\(/], ["verdict", /(?<![\w.])verdict\(/], ["decideExternal", /\bdecideExternal\(/], ["decideEdit", /\bdecideEdit\(/],
    ["held", /(?<![\w.])(?<!get )held\(/], ["allowedFor", /\ballowedFor\(/], ["check", /\b(oa\.)?check\(db, ctx/],
  ];
  test("no module calls a store's check but the rules engine", () => {
    const bad: string[] = [];
    for (const f of new Bun.Glob("*.ts").scanSync(`${import.meta.dir}/..`)) {
      if (f === "rules.ts") continue;
      readFileSync(`${import.meta.dir}/../${f}`, "utf8").split("\n").forEach((l, i) => {
        if (/^\s*(\/\/|\*)/.test(l)) return;
        for (const [name, re] of RAW) if (re.test(l) && !new RegExp(`function ${name}\\(`).test(l)) bad.push(`${f}:${i + 1} ${name}`);
      });
    }
    expect(bad).toEqual([]);
  });
});

describe("gated agent actors (board/<object>)", () => {
  test("an agent acts on the board only with an agent token and a rule that covers the command", () => {
    expect(can(db, who("alpha"), { action: "move", resource: "board/cards", detail: { cmd: "item add Work x" } })).toMatchObject({ outcome: "deny", reason: expect.stringContaining("needs an agent token") });
    const tok = { pane: "alpha", agent_token: "T7" };
    expect(can(db, tok, { action: "move", resource: "board/cards", detail: { cmd: "item add Work x" } })).toMatchObject({ outcome: "allow", reason: 'agent token T7, allowed by rule "item add *"' });
    expect(can(db, tok, { action: "move", resource: "board/cards", detail: { cmd: "table delete Work" } }).outcome).toBe("deny");
    expect(can(db, tok, { action: "move", resource: "board/cards", detail: { cmd: "goal add x" } })).toMatchObject({ outcome: "ask", reason: "no rule or grant lets alpha move cards" });
  });
});

describe("one grammar", () => {
  const t = (line: string[], flags: Record<string, any> = {}, rest: string[] = []) => gc.translate(line, flags, rest, now);
  test("each domain's line becomes its store's own command", () => {
    expect(t(["resources", "storage", "all"], { kinds: "caches,fleetq-workspaces", until: "2027-01-13" }).argv).toEqual(["resources", "storage", "grant", "all", "--kinds", "caches,fleetq-workspaces", "--until", "2027-01-13"]);
    expect(t(["resources", "storage", "all"], { kinds: "npm,brew" }).argv).toEqual(["resources", "storage", "grant", "all", "--kinds", "caches:homebrew,caches:npm"]); // aliases resolved; ages and end: the store's defaults
    expect(t(["identity", "github", "kyl33r"], { holder: "lane one", scope: "gh", until: "14d" }).argv.slice(0, 7)).toEqual(["identity", "grant", "github/kyl33r", "--holder", "lane one", "--scope", "gh"]);
    expect(t(["perms", "external", "git push origin HEAD:main"], { repo: "~/app", until: "14d" }).argv).toEqual(["perms", "allow", "--external", "git push origin HEAD:main", "--repo", "~/app", "--until", "14d"]);
    expect(t(["ops", "paid-run"], { cap: "$10", until: "2027-01-05" }).argv).toEqual(["ops", "grant", "paid-run", "--until", "2027-01-05", "--cap", "10"]);
    expect(t(["perms", "board", "item add *"], { holder: "alpha" }).argv).toEqual(["perms", "allow", "@alpha item add *"]);
    expect(t(["secrets", "DEMO_KEY"], {}, ["glab", "api"]).argv).toEqual(["secrets", "allow", "DEMO_KEY", "--", "glab", "api"]);
    expect(t(["approvals", "alpha"], { what: "merge !123 at aa618261" }).argv).toEqual(["approve", "--what", "merge !123 at aa618261", "--for", "alpha"]);
    expect(t(["plugins", "fleetq", "jobs.read", "queues.read"]).argv).toEqual(["plugin", "grant", "fleetq", "jobs.read queues.read"]);
    expect(t(["resources", "memory", "build-1"], { holder: "alpha", max: "8GiB", until: "2027-01-05" }).argv).toEqual(["resources", "memory", "grant", "build-1", "--holder", "alpha", "--max", "8GiB", "--until", "2027-01-05"]);
  });

  test("a typo names the nearest word; a left-out --until is the store's default, the maximum", () => {
    expect(() => t(["resourcs", "storage", "all"])).toThrow('no grant domain "resourcs" (did you mean resources?)');
    expect(() => t(["resources", "storag", "all"])).toThrow("did you mean storage?");
    expect(t(["ops", "x"], {}).argv).toEqual(["ops", "grant", "x"]);
    expect(t(["resources", "storage", "all"]).argv.slice(0, 5)).toEqual(["resources", "storage", "grant", "all", "--kinds"]); // the shortest form: every safe kind
  });

  test("kinds take aliases (caches:brew is caches:homebrew), refuse typos with did-you-mean, never a worktree", () => {
    expect(resolveKinds(STORAGE_KINDS, ["caches:brew", "npm", "workspaces"], STORAGE_WHERE)).toEqual({ kinds: ["caches:homebrew", "caches:npm", "fleetq-workspaces"], aliased: [{ typed: "caches:brew", kind: "caches:homebrew" }, { typed: "npm", kind: "caches:npm" }, { typed: "workspaces", kind: "fleetq-workspaces" }] });
    expect(() => resolveKinds(STORAGE_KINDS, ["caches:brw"], STORAGE_WHERE)).toThrow(/not a cleanup kind: caches:brw \(did you mean caches:homebrew/);
    expect(() => resolveKinds(STORAGE_KINDS, ["worktrees"], STORAGE_WHERE)).toThrow("git worktrees and clones are never covered");
    expect(suggest({ kinds: gm.DOMAINS }, "identty")).toEqual(["identity"]);
  });

  test("a cleanup grant needs only its machine and kinds: ages per kind, the maximum, a summary and the lines to tweak it; all covers every machine", async () => {
    const r = (await call(db, "resources.storage.grant", { machine: "all", kinds: ["caches", "fleetq-workspaces", "fleetq-archives", "ci-scratch"] }, OWNER)) as any;
    expect(r.grant.ages).toEqual({ "fleetq-workspaces": 2, "fleetq-archives": 7, "ci-scratch": 7 });
    expect(r.grant.older_than_d).toBe(2);
    expect(Math.abs(r.grant.until - (nowNow() + 90 * DAY))).toBeLessThan(120);
    expect(r.compact.split("\n")).toHaveLength(2);
    expect(r.compact.split("\n")[1]).toMatch(/^Tweak it: chaos grant edit G\d+ --kinds \+…\/-… · --older-than N · --until … · chaos grant revoke G\d+$/);
    expect(r.compact).toMatch(/^Granted cleanup \d+ to any agent: agents apply clean requests on every machine whose every row is ci-scratch idle at least 7 d, fleetq-archives idle at least 7 d, fleetq-workspaces idle at least 2 d, and the board clears every cache class, until \d{4}-\d{2}-\d{2} \d{2}:\d{2} \(the maximum, grants.max_duration\)\./);
    const g = sg.liveCleanGrant(db, "build-9");
    expect("grant" in g && g.grant.id).toBe(r.grant.id); // no grant of its own: the all grant stands in
    if (!("grant" in g)) return;
    expect(sg.uncovered(g.grant, [{ kind: "fleetq-workspaces", what: "ws", age_d: 3 }, { kind: "ci-scratch", what: "ci", age_d: 3 }])).toEqual([{ what: "ci", why: "idle 3 d, under the grant's 7 d" }]);
    expect(("grant" in sg.liveCleanGrant(db, "build-1")) && (sg.liveCleanGrant(db, "build-1") as any).grant.id).toBe(cleanGrant); // a machine's own grant wins
    db.run("UPDATE storage_clean_grants SET ages = ? WHERE id = ?", [JSON.stringify({ "fleetq-workspaces": 0, "fleetq-archives": 7, "ci-scratch": 7 }), r.grant.id]);
    expect(sg.liveCleanGrant(db, "build-9")).toEqual({ why: `cleanup grant ${r.grant.id}'s scope doesn't match its digest: ignored` });
    sg.revokeClean(db, OWNER, r.grant.id);
  });

  test("the old command takes the aliases too", async () => {
    const r = (await call(db, "resources.storage.grant", { machine: "build-2", kinds: ["caches:brew"], older_than: 0, until: day(2) }, OWNER)) as any;
    expect(r.grant.kinds).toEqual(["caches:homebrew"]);
  });

  test("every old grant command names its new form", () => {
    expect(gc.newFormOf(["resources", "storage", "grant", "all", "--kinds", "caches", "--until", "2027-01-13"])).toBe("chaos grant resources storage all --kinds caches --until 2027-01-13");
    expect(gc.newFormOf(["identity", "grant", "github/alt", "--holder", "x"])).toBe("chaos grant identity github alt --holder x");
    expect(gc.newFormOf(["ops", "grant", "deploy", "--until", "2027-01-05"])).toBe("chaos grant ops deploy --until 2027-01-05");
    expect(gc.newFormOf(["perms", "allow", "--external", "git push", "--until", "7d"])).toBe('chaos grant perms external "git push" --until 7d');
    expect(gc.newFormOf(["perms", "allow", "item add *"])).toBe('chaos grant perms board "item add *"');
    expect(gc.newFormOf(["secrets", "allow", "K", "--", "glab", "api"])).toBe("chaos grant secrets K -- glab api");
    expect(gc.newFormOf(["grants"])).toBe("chaos grant list");
    expect(gc.newFormOf(["item", "add", "x"])).toBeNull();
  });
});

describe("one grant shape", () => {
  test("every store's grant in one list, grouped by domain, each with its G id, ledger rows and who made it", () => {
    const rows = gm.grants(db);
    const by = (r: string) => rows.filter((g) => g.resource === r);
    expect(new Set(rows.map((g) => g.domain))).toEqual(new Set(["resources", "identity", "perms", "ops", "approvals", "plugins", "secrets"])); // a cleanup grant is listed once, as itself, not again as its ledger name
    expect(rows.some((g) => g.domain === "ledger" && g.title.startsWith("storage-clean-"))).toBe(false);
    const op = by("ops/app-pin")[0];
    expect(op).toMatchObject({ domain: "ops", target: "alpha", created_by: "owner-terminal", state: "live", scope: expect.objectContaining({ holder: "alpha" }) });
    expect(op.id).toBe(can(db, who("alpha"), { action: "run", resource: "ops/app-pin" }).grant!);
    expect(op.ledger.length).toBeGreaterThan(0);
    expect(op.revoke).toBe(`chaos grant revoke ${op.id}`);
    expect(op.extend).toMatch(/^chaos grant ops app-pin --until \d{4}-\d{2}-\d{2} --holder alpha$/);
    const st = by("resources/storage").find((g) => g.target === "build-1")!;
    expect(st.scope.kinds).toEqual(["caches:npm", "ci-scratch"]);
    expect(by("identity/github/alt")[0]).toMatchObject({ target: "alpha", scope: expect.objectContaining({ commands: ["gh pr"] }) });
    expect(by("perms/external")[0].title).toBe("ssh -T git@example-host");
    expect(by("approvals/alpha")[0].title).toBe("merge !123 at aa618261");
    expect(gm.rules(db).map((r) => `${r.decision} ${r.pattern}`)).toEqual(expect.arrayContaining(["deny table delete *", "ask settings set *", "deny gh auth switch **"]));
    expect(gm.grantById(db, op.id)!.id).toBe(op.id);
    expect(rows.map((g) => gm.DOMAINS.indexOf(g.domain))).toEqual([...rows.map((g) => gm.DOMAINS.indexOf(g.domain))].sort((a, b) => a - b));
  });

  test("what a pane can do: only the grants that cover it", () => {
    const a = gm.whatCan(db, "alpha"), b = gm.whatCan(db, "beta");
    expect(a.grants.some((g) => g.resource === "ops/app-pin")).toBe(true);
    expect(b.grants.some((g) => g.resource === "ops/app-pin")).toBe(false);
    expect(b.grants.some((g) => g.resource === "perms/external")).toBe(true); // a rule for any agent
  });

  test("revoking by the G id ends the grant in its store and in the list", async () => {
    const id = gm.grants(db).find((g) => g.resource === "resources/memory")!.id;
    await call(db, "grants.revoke", { id }, alpha);
    expect(gm.grants(db).some((g) => g.id === id)).toBe(false);
    expect(gm.grants(db, { all: true }).find((g) => g.id === id)?.state).toBe("revoked");
  });
});

describe("the owner's lines from 2026-12-30 work as typed", () => {
  const kinds = "caches,fleetq-workspaces,fleetq-archives,ci-scratch";
  test("(a) no --older-than: each kind's default age", async () => {
    const r = (await call(db, "resources.storage.grant", { machine: "all", kinds, until: day(14) }, OWNER)) as any;
    expect(r.grant.ages).toEqual({ "fleetq-workspaces": 2, "fleetq-archives": 7, "ci-scratch": 7 });
    sg.revokeClean(db, OWNER, r.grant.id);
  });
  test("(b) --older-than 7 --until 14 days out: no boundary refusal", async () => {
    const r = (await call(db, "resources.storage.grant", { machine: "all", kinds, older_than: 7, until: day(14) }, OWNER)) as any;
    expect(r.grant.older_than_d).toBe(7);
    sg.revokeClean(db, OWNER, r.grant.id);
  });
  test("(c) --until 11 days out: the generated scope never trips a field limit", async () => {
    const r = (await call(db, "resources.storage.grant", { machine: "all", kinds, until: day(11) }, OWNER)) as any;
    const row = (await import("../decisions")).grantNamed(db, r.grant.name)!;
    expect(row.scope.length).toBeLessThanOrEqual(300);
    expect(row.scope).toContain("every cache class");
    sg.revokeClean(db, OWNER, r.grant.id);
  });
  test("the shortest form: chaos resources storage grant all", async () => {
    const r = (await call(db, "resources.storage.grant", { machine: "all" }, OWNER)) as any;
    expect(r.grant.kinds).toEqual([...STORAGE_KINDS.kinds].sort());
    sg.revokeClean(db, OWNER, r.grant.id);
  });
});

describe("how long a grant lasts (grants.max_duration)", () => {
  const dur = () => import("../grant-duration");
  const set = (key: string, value: string) => call(db, "settings.set", { key, value }, OWNER);
  const reset = async () => { for (const k of ["grants.max_duration", "grants.max_duration.resources.storage", "grants.max_duration.ops"]) await call(db, "settings.reset", { key: k }, OWNER); };

  test("default 90 days; a 100-day request clamps to 90 with a note", async () => {
    const d = await dur();
    d.drainNotes();
    expect(d.maxDuration(db, "resources.storage")).toEqual({ max: 90 * DAY, key: "grants.max_duration" });
    const r = (await call(db, "resources.storage.grant", { machine: "box-a", kinds: ["caches:npm"], until: day(100) }, OWNER)) as any;
    expect(r.grant.until).toBeLessThanOrEqual(nowNow() + 90 * DAY);
    expect(d.drainNotes().join()).toMatch(/--until is past the 3 months maximum \(grants.max_duration\): it ends \d{4}-\d{2}-\d{2} instead/);
    sg.revokeClean(db, OWNER, r.grant.id);
  });

  test("none: a grant never expires and is listed as such", async () => {
    await set("grants.max_duration", "none");
    try {
      const r = (await call(db, "resources.storage.grant", { machine: "box-b", kinds: ["caches:npm"] }, OWNER)) as any;
      const d = await dur();
      expect(d.noExpiry(r.grant.until)).toBe(true);
      expect(r.compact).toContain("with no expiry");
      expect("grant" in sg.liveCleanGrant(db, "box-b", nowNow() + 3650 * DAY) || sg.liveCacheKinds(db, "box-b", nowNow() + 3650 * DAY).has("caches:npm")).toBe(true);
      const row = gm.grants(db, { no_expiry: true }).find((g) => g.target === "box-b")!;
      expect(row.until_text).toBe("no expiry");
      expect(gm.grants(db, { no_expiry: true }).every((g) => g.until == null || d.noExpiry(g.until))).toBe(true);
      sg.revokeClean(db, OWNER, r.grant.id);
    } finally { await reset(); }
  });

  test("a per-domain override wins when shorter, and can't be longer than the global", async () => {
    try {
      await set("grants.max_duration.resources.storage", "30d");
      const d = await dur();
      expect(d.maxDuration(db, "resources.storage")).toEqual({ max: 30 * DAY, key: "grants.max_duration.resources.storage" });
      expect(d.maxDuration(db, "ops").max).toBe(90 * DAY);
      await expect(set("grants.max_duration.ops", "120d")).rejects.toThrow("grants.max_duration.ops 120d is longer than grants.max_duration (3 months): an override may only be shorter");
      await expect(set("grants.max_duration.ops", "none")).rejects.toThrow("an override may only be shorter");
      await set("grants.max_duration", "none");
      await set("grants.max_duration.ops", "120d"); // under a global of none, any override
      expect(d.maxDuration(db, "ops").max).toBe(120 * DAY);
    } finally { await reset(); }
  });

  test("lowering the global clamps the overrides and the live grants' ends, and says so", async () => {
    try {
      await set("grants.max_duration.ops", "60d");
      const r = (await call(db, "resources.storage.grant", { machine: "box-c", kinds: ["ci-scratch"], older_than: 7, until: day(80) }, OWNER)) as any;
      db.run("UPDATE storage_clean_grants SET at = ? WHERE id = ?", [nowNow() - 40 * DAY, r.grant.id]); // made 40 days ago
      const d = await dur();
      d.drainNotes();
      await set("grants.max_duration", "30d");
      const notes = d.drainNotes().join("\n");
      expect(notes).toContain("grants.max_duration.ops 60d now reads as 30 days");
      expect(notes).toMatch(/G\d+ clean ci-scratch on box-c now ends \d{4}-\d{2}-\d{2} \(was \d{4}-\d{2}-\d{2}\)/);
      expect(d.maxDuration(db, "ops")).toEqual({ max: 30 * DAY, key: "grants.max_duration" });
      expect(sg.liveCleanGrant(db, "box-c")).toEqual({ why: expect.stringContaining("(grants.max_duration was lowered)") });
      expect(gm.grants(db).some((g) => g.target === "box-c")).toBe(false);
      sg.revokeClean(db, OWNER, r.grant.id);
    } finally { await reset(); }
  });
});

describe("edit", () => {
  test("the same grant with the changes named, everything else kept", async () => {
    const r = (await call(db, "resources.storage.grant", { machine: "box-d", kinds: ["ci-scratch", "caches:npm"], older_than: 5, until: day(10) }, OWNER)) as any;
    const id = gm.grants(db).find((g) => g.target === "box-d")!.id;
    const e = gc.editLine(db, id, { kinds: "+brew,-caches:npm" }, nowNow());
    expect(e.argv.slice(0, 9)).toEqual(["resources", "storage", "grant", "box-d", "--kinds", "caches:homebrew,ci-scratch", "--older-than", "5", "--until"]);
    expect(gc.editLine(db, id, { until: "30d" }).argv).toContain("30d");
    expect(() => gc.editLine(db, id, { kinds: "-ci-scratch,-caches:npm" })).toThrow("no kinds");
    expect(() => gc.editLine(db, "G999999", {})).toThrow("no live grant G999999");
    sg.revokeClean(db, OWNER, r.grant.id);
  });
});

describe("explain", () => {
  test("the board's rules first, then the resource's grant, each with its reason", () => {
    const x = gc.explain(db, alpha, "chaos ops run app-pin", { as: "alpha" });
    expect(x.steps.map((s) => s.resource)).toEqual(["perms/board", "ops/app-pin"]);
    expect(x.outcome).toBe("allow");
    expect(x.reason).toMatch(/^covered by grant G\d+ until/);
    const y = gc.explain(db, alpha, "chaos ops run app-pin", { as: "beta" });
    expect(y.outcome).toBe("ask");
    expect(y.line).toContain("chaos ops grant app-pin");
    expect(gc.explain(db, alpha, "chaos table delete Work", { as: "alpha" })).toMatchObject({ outcome: "deny", reason: 'denied by rule "table delete *"' });
    expect(gc.explain(db, alpha, "", { as: "alpha", what: "merge !123 at aa618261" }).outcome).toBe("allow");
    expect(gc.explainText(x)).toContain("Decision: allow, covered by grant G");
  });
});

/** The current second, read fresh (a test that runs long). */
function nowNow() { return Math.floor(Date.now() / 1000); }
void gl;
