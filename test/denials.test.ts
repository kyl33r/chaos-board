// Denied page: synthetic transcripts in a temp dir under the worktree's tmp/, a temp board.db, temp
// settings files. Nothing here reads this machine's transcripts or Claude settings.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Database } from "bun:sqlite";
import { open, UI, type Ctx } from "../store";
import { getSetting, setSetting } from "../settings";
import { uiToken } from "../gate";
import { classifyRisk, copyDenial, denialRow, deps, describe as describeCall, dismiss, exactRule, handle, lineDiff, listDenials, planRule, refresh, sendToPane, writeRule, type DenialOpts } from "../denials";
import { HUMAN_ONLY } from "./ui-only";
import { run, tempBoard } from "./helpers";
import "../public/denials-core.js";

const DenialsCore = (globalThis as any).DenialsCore;
const ROOT = `${import.meta.dir}/../tmp/denials-test-${process.pid}`;
const NOW = Math.floor(Date.now() / 1000);
const iso = (t: number) => new Date(t * 1000).toISOString();
const SECRET = "assistant-prose-that-must-not-be-stored";
const FEEDBACK = "private-feedback-the-person-typed";
const OUTPUT = "tool-output-that-must-not-be-stored";
const BROWSER: Ctx = { ...UI, browser: true };

const prevClaude = process.env.CHAOS_CLAUDE_DIR;
let n = 0, dir: string, claude: string, proj: string, db: Database, o: DenialOpts;

beforeEach(() => {
  dir = `${ROOT}/${++n}`;
  claude = `${dir}/claude`;
  proj = `${dir}/project`;
  mkdirSync(`${claude}/projects/p`, { recursive: true });
  mkdirSync(proj, { recursive: true });
  process.env.CHAOS_CLAUDE_DIR = claude; // CONFIG.claudeDir for the HTTP handler and the user target
  db = open(`${dir}/board.db`);
  o = { claudeDir: claude, keepDays: 14, now: NOW };
});
afterAll(() => {
  if (prevClaude === undefined) delete process.env.CHAOS_CLAUDE_DIR; else process.env.CHAOS_CLAUDE_DIR = prevClaude;
  rmSync(ROOT, { recursive: true, force: true });
});

// ---- transcript lines ----

let tid = 0;
const id = () => `toolu_${String(++tid).padStart(6, "0")}`;
const use = (at: number, tu: string, name: string, input: object) =>
  JSON.stringify({ type: "assistant", sessionId: "x", cwd: proj, timestamp: iso(at), message: { role: "assistant", content: [{ type: "text", text: SECRET }, { type: "tool_use", id: tu, name, input }] } }) + "\n";
const result = (at: number, tu: string, text: string, isError: boolean) =>
  JSON.stringify({ type: "user", sessionId: "x", timestamp: iso(at), message: { role: "user", content: [{ type: "tool_result", tool_use_id: tu, content: text, ...(isError ? { is_error: true } : {}) }] } }) + "\n";
const chatter = (at: number) =>
  JSON.stringify({ type: "user", timestamp: iso(at), message: { role: "user", content: `${SECRET} please run git push` } }) + "\n";

const CLASSIFIER = "Permission for this action has been denied by the auto mode classifier. Reason: pushes straight to the default branch.\n\nIf you have other tasks, continue with those.";
const USER_NO = `The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). The user said:\n${FEEDBACK}`;
const HOOK = "PreToolUse:Bash hook returned blocking error: [guard]: blocked: force pushes are not allowed";

/** One tool call and its result. */
const call = (at: number, name: string, input: object, res: string, isError: boolean) => { const t = id(); return use(at, t, name, input) + result(at + 1, t, res, isError); };
const denied = (at: number, name: string, input: object, text = CLASSIFIER) => call(at, name, input, text, true);
const ok = (at: number, name: string, input: object) => call(at, name, input, OUTPUT, false);

function transcript(sid: string, body: string, agent?: string) {
  const d = agent ? `${claude}/projects/p/${sid}/subagents` : `${claude}/projects/p`;
  mkdirSync(d, { recursive: true });
  const f = agent ? `${d}/agent-${agent}.jsonl` : `${d}/${sid}.jsonl`;
  writeFileSync(f, body);
  return f;
}

const rows = () => listDenials(db, { state: "all" }, NOW).denials;
const byCmd = (c: string) => rows().find((r: any) => r.input.command === c)!;
const dump = () => JSON.stringify(db.query("SELECT * FROM denials").all()) + JSON.stringify(db.query("SELECT * FROM denial_pending").all());

// ---- the scan ----

describe("transcript scan", () => {
  const t = NOW - 3600;
  function fixture() {
    transcript("s1",
      chatter(t) +
      denied(t + 10, "Bash", { command: "git push origin main", description: "Push the branch" }, CLASSIFIER) +
      denied(t + 20, "Edit", { file_path: `${proj}/app.ts`, old_string: "const a = 1;", new_string: "const a = 2;" }, USER_NO) +
      denied(t + 30, "Write", { file_path: `${proj}/notes.md`, content: "line one\nline two\n" }, "Blocked by the PreToolUse hook: denied writes to notes") +
      denied(t + 40, "Bash", { command: "git push --force", description: "Force" }, HOOK) +
      denied(t + 50, "Bash", { command: "bun test", description: "Run tests" }) +
      ok(t + 60, "Bash", { command: "ls" }) +
      ok(t + 70, "Bash", { command: "bun   test" }) + // same normalised input: succeeded later
      denied(t + 80, "Bash", { command: "rm -rf build", description: "Clean" }) +
      denied(t + 90, "Bash", { command: "rm -rf build", description: "Clean" }) +
      denied(t + 95, "Bash", { command: "rm -rf build", description: "Clean again" }) +
      call(t + 99, "Bash", { command: "false" }, "Exit code 1", true) + // an ordinary failure, not a denial
      chatter(t + 100));
    transcript("s1", denied(t + 110, "Bash", { command: "npm publish" }), "a1");
  }

  test("finds all three denial kinds, Edit and Write, retries and later success, and keeps no other text", () => {
    fixture();
    const r = refresh(db, o);
    expect(r.denials).toBe(9); // 7 rows; the identical rm retries count once each
    const all = rows();
    expect(all.length).toBe(7);

    const push = byCmd("git push origin main");
    expect(push).toMatchObject({ tool: "Bash", kind: "classifier", session: "s1", subagent: false, count: 1, state: "new", risk: ["push"], succeeded_later: false });
    expect(push.input.description).toBe("Push the branch");
    expect(push.reason).toContain("pushes straight to the default branch");
    expect(push.reason).not.toContain("other tasks");

    const edit = all.find((x: any) => x.tool === "Edit")!;
    expect(edit.kind).toBe("user");
    expect(edit.reason).toBe("the person answered no");
    expect(edit.input).toEqual({ path: `${proj}/app.ts`, diff: "- const a = 1;\n+ const a = 2;" });

    const write = all.find((x: any) => x.tool === "Write")!;
    expect(write.kind).toBe("hook");
    expect(write.input.diff).toBe("+ line one\n+ line two");

    expect(byCmd("git push --force")).toMatchObject({ kind: "hook", risk: ["push"] });
    expect(byCmd("bun test").succeeded_later).toBe(true);
    expect(byCmd("rm -rf build")).toMatchObject({ count: 3, risk: ["delete"], at: t + 96, first_at: t + 81 });
    expect(all.some((x: any) => x.input.command === "ls" || x.input.command === "false")).toBe(false);

    const sub = byCmd("npm publish");
    expect(sub).toMatchObject({ session: "s1", subagent: true, risk: ["publish"] });

    const stored = dump();
    for (const s of [SECRET, FEEDBACK, OUTPUT, "other tasks", "please run"]) expect(stored).not.toContain(s);
  });

  test("incremental: a rescan adds nothing; a result after the scan boundary pairs with its earlier tool_use", () => {
    fixture();
    refresh(db, o);
    const before = dump();
    expect(refresh(db, o).changed).toBe(0);
    expect(dump()).toBe(before);
    const f = `${claude}/projects/p/s1.jsonl`;
    const tu = id();
    appendFileSync(f, use(t + 200, tu, "Bash", { command: "git merge feature" }));
    refresh(db, o);
    expect(rows().some((x: any) => x.input.command === "git merge feature")).toBe(false);
    appendFileSync(f, result(t + 201, tu, CLASSIFIER, true));
    refresh(db, o);
    expect(byCmd("git merge feature")).toMatchObject({ risk: ["merge"], count: 1 });
    expect(byCmd("git push origin main").count).toBe(1);
  });

  test("session → pane through the panes table; rows older than denials.keep_days are dropped", () => {
    transcript("s2", denied(NOW - 20 * 86400, "Bash", { command: "old thing" }) + denied(NOW - 60, "Bash", { command: "new thing" }));
    db.run("INSERT INTO panes (name, state, surface, session_id) VALUES ('builder', 'idle', 'surf-1', 's2')");
    refresh(db, o);
    expect(rows().map((x: any) => [x.input.command, x.pane])).toEqual([["new thing", "builder"]]);
  });
});

// ---- redaction and risk ----

describe("redaction", () => {
  test("tokens in commands, descriptions, paths and diffs are redacted before storage", () => {
    const tok = `ghp_${"a1B2c3D4e5".repeat(4)}`;
    transcript("s3",
      denied(NOW - 60, "Bash", { command: `GITHUB_TOKEN=${tok} gh api user`, description: `uses ${tok}` }) +
      denied(NOW - 50, "Edit", { file_path: `${proj}/cfg.ts`, old_string: "key = ''", new_string: `key = '${tok}'` }) +
      denied(NOW - 40, "Bash", { command: tok }));
    refresh(db, o);
    expect(dump()).not.toContain(tok);
    const all = rows();
    const gh = all.find((x: any) => x.input.command?.includes("gh api"))!;
    expect(gh.input.command).toBe("GITHUB_TOKEN=[redacted] gh api user");
    expect(gh).toMatchObject({ redacted: true, risk: ["credentials"] });
    expect(all.find((x: any) => x.tool === "Edit")!.input.diff).toContain("[redacted]");
    expect(all.find((x: any) => x.input.command === "[redacted]")).toBeTruthy(); // nothing useful left
    expect("why" in exactRule({ tool: "Bash", command: gh.input.command, path: "", redacted: 1 })).toBe(true);
  });

  test("describe(): identical calls hash alike after whitespace normalisation; other tools are truncated", () => {
    expect(describeCall("Bash", { command: "bun  test" }).hash).toBe(describeCall("Bash", { command: "bun test " }).hash);
    expect(describeCall("Bash", { command: "bun test" }).hash).not.toBe(describeCall("Bash", { command: "bun test x" }).hash);
    expect(describeCall("WebFetch", { url: "https://example.com", prompt: "x".repeat(2000) }).args.length).toBeLessThan(700);
  });
});

describe("risk classification", () => {
  test.each([
    ["git merge main", ["merge"]], ["gh pr merge 12 --squash", ["merge"]], ["glab mr merge 7", ["merge"]],
    ["git push origin HEAD", ["push"]], ["git -C repo push", ["push"]],
    ["rm -rf dist", ["delete"]], ["git branch -D old", ["delete"]], ["psql -c 'DROP TABLE users'", ["delete"]], ["git push origin --delete old", ["push", "delete"]],
    ["cat .env.local", ["credentials"]], ["security find-generic-password -s x -w", ["credentials"]], ["cat ~/.npmrc", ["credentials"]],
    ["npm publish", ["publish"]], ["npm unpublish pkg@1.0.0", ["publish"]], ["gh release create v1", ["publish"]],
    ["ls -la", []], ["cat .env.example", []], ["bun test", []], ["git status", []], ["echo merge sort", []],
  ])("%s → %p", (cmd, want) => expect(classifyRisk("Bash", { command: cmd })).toEqual(want as string[]));

  test("file tools: credentials by path", () => {
    expect(classifyRisk("Edit", { file_path: "/x/.env", old_string: "a", new_string: "b" })).toEqual(["credentials"]);
    expect(classifyRisk("Write", { file_path: "/x/auth.json", content: "{}" })).toEqual(["credentials"]);
    expect(classifyRisk("Write", { file_path: "/x/readme.md", content: "hello" })).toEqual([]);
  });
});

// ---- exact rules ----

describe("exact rules only", () => {
  const r = (tool: string, command = "", path = "") => exactRule({ tool, command, path, redacted: 0 });
  test("the narrowest rule for exactly this call, never a wildcard or a prefix", () => {
    expect(r("Bash", "git push origin main")).toEqual({ rule: "Bash(git push origin main)" });
    expect(r("Edit", "", "/repo/app.ts")).toEqual({ rule: "Edit(//repo/app.ts)" });
    expect(r("Write", "", "/repo/new.md")).toEqual({ rule: "Write(//repo/new.md)" });
    for (const bad of ["rm *.log", "git push:*", "echo a\necho b", "npm run:"]) expect("why" in r("Bash", bad)).toBe(true);
    expect("why" in r("Edit", "", "/repo/*.ts")).toBe(true);
    expect("why" in r("Edit", "", "relative.ts")).toBe(true);
    expect("why" in r("WebFetch")).toBe(true);
    expect("why" in r("mcp__srv__tool")).toBe(true);
  });
});

// ---- human only ----

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  handle(db, new URL(`http://board.test${path}`), new Request(`http://board.test${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }));
const PAGE = () => ({ "x-chaos-ui": uiToken(), "sec-fetch-site": "same-origin" });

describe("human only", () => {
  beforeEach(() => { transcript("s4", denied(NOW - 60, "Bash", { command: "git status --short" })); refresh(db, o); });

  test("every human-only endpoint refuses a non-UI actor with 403 and changes nothing", async () => {
    const id = rows()[0].id;
    const agentish = [{}, { "x-chaos-actor": "cli:builder" }, { "x-chaos-ui": "guess", "sec-fetch-site": "same-origin" }, { "x-chaos-ui": uiToken() }, { ...PAGE(), "x-chaos-actor": "mcp:unknown" }];
    for (const path of HUMAN_ONLY)
      for (const h of agentish) {
        const res = (await post(path, { id, action: "copy" }, h))!;
        expect([path, res.status]).toEqual([path, 403]);
      }
    expect(rows()[0].state).toBe("new");
    expect(db.query("SELECT COUNT(*) n FROM events WHERE what LIKE 'denial%'").get()).toEqual({ n: 0 });
    const res = (await post("/api/denials/dismiss", { id }, PAGE()))!;
    expect(res.status).toBe(200);
    expect(rows()[0].state).toBe("dismissed");
  });

  test("one id per call: no bulk path", async () => {
    const res = (await post("/api/denials/dismiss", { id: [rows()[0].id] }, PAGE()))!;
    expect(res.status).toBe(400);
  });

  test("the CLI has no approve path, and can't turn rule writes on", async () => {
    const b = tempBoard();
    try {
      const env = { ...b.env, CHAOS_CLAUDE_DIR: claude };
      for (const words of [["denials", "approve", "1"], ["denials", "send", "1"], ["denials", "dismiss", "1"], ["denials", "rule", "1"]]) {
        const r = await run(env, [...words, "--json"]);
        expect(r.code).not.toBe(0);
      }
      const s = await run(env, ["settings", "set", "denials.allow_rule_writes", "true", "--json"]);
      expect(s.out.error.code).toBe("forbidden");
      const as = await run(env, ["settings", "set", "denials.allow_rule_writes", "true", "--as", "owner", "--json"]);
      expect(as.out.error.code).toBe("forbidden");
    } finally { b.cleanup(); }
    expect(() => setSetting(db, UI, "denials.allow_rule_writes", true)).toThrow(/only be changed on the Settings page/);
    expect(setSetting(db, BROWSER, "denials.allow_rule_writes", true)).toBe(true);
  });

  test("send pastes the exact approval (no Enter), logs it with actor ui; high risk needs its name confirmed", async () => {
    transcript("s5", denied(NOW - 30, "Bash", { command: "git push origin main" }));
    refresh(db, o);
    db.run("INSERT INTO panes (name, state, surface, session_id) VALUES ('builder', 'idle', 'surf-9', 's4'), ('shipper', 'idle', 'surf-8', 's5')");
    const pasted: [string, string][] = [];
    const orig = deps.paste;
    deps.paste = async (s, t) => { pasted.push([s, t]); return { sent: true, focused: "surface in workspace" }; };
    try {
      await sendToPane(db, BROWSER, byCmd("git status --short").id, undefined);
      expect(pasted).toEqual([["surf-9", "Approved by the owner: git status --short"]]);
      const push = byCmd("git push origin main");
      await expect(sendToPane(db, BROWSER, push.id, undefined)).rejects.toThrow(/high risk \(push\)/);
      await sendToPane(db, BROWSER, push.id, "push");
      expect(pasted.length).toBe(2);
    } finally { deps.paste = orig; }
    const ev = db.query<{ what: string; actor: string }, []>("SELECT what, actor FROM events WHERE what LIKE 'denial%' ORDER BY id").all();
    expect(ev).toEqual([
      { what: `denial #${byCmd("git status --short").id} send: Bash git status --short → pane builder`, actor: "ui" },
      { what: `denial #${byCmd("git push origin main").id} send: Bash git push origin main → pane shipper`, actor: "ui" },
    ]);
    expect(byCmd("git status --short").state).toBe("sent");
    const c = await copyDenial(db, BROWSER, byCmd("git status --short").id);
    expect(c.text).toBe("git status --short");
    dismiss(db, BROWSER, byCmd("git status --short").id);
    expect(db.query<{ what: string }, []>("SELECT what FROM events ORDER BY id DESC LIMIT 2").all().map((e) => e.what.split(":")[0])).toEqual([`denial #${byCmd("git status --short").id} dismiss`, `denial #${byCmd("git status --short").id} copy`]);
  });
});

// ---- allow-rule writes, against temp settings files only ----

describe("allow-rule writes", () => {
  const file = () => `${proj}/.claude/settings.local.json`;
  const ORIGINAL = JSON.stringify({ permissions: { allow: ["Bash(ls)"], deny: [] }, env: { FOO: "bar" } }, null, 2) + "\n";
  beforeEach(() => {
    mkdirSync(`${proj}/.claude`, { recursive: true });
    writeFileSync(file(), ORIGINAL);
    transcript("s6", denied(NOW - 60, "Bash", { command: "bun run lint" }) + denied(NOW - 50, "Bash", { command: "git push origin main" }));
    refresh(db, o);
  });
  const files = () => readdirSync(`${proj}/.claude`).sort();

  test("writes off (the default): nothing is written", async () => {
    expect(getSetting(db, "denials.allow_rule_writes")).toBe(false);
    const d = byCmd("bun run lint");
    const p = planRule(db, denialRow(db, d.id), "project");
    expect(p).toMatchObject({ rule: "Bash(bun run lint)", writable: false, file: file() });
    expect(p.write_why).toMatch(/rule writes are off/);
    expect(() => writeRule(db, BROWSER, d.id, "project", p.before_sha)).toThrow(/rule writes are off/);
    const res = (await post("/api/denials/rule", { id: d.id, action: "write", before_sha: p.before_sha }, PAGE()))!;
    expect(res.status).toBe(403);
    expect(readFileSync(file(), "utf8")).toBe(ORIGINAL);
    expect(files()).toEqual(["settings.local.json"]);
  });

  test("writes on: exactly one rule plus a backup, and the diff shown matches the write", async () => {
    setSetting(db, BROWSER, "denials.allow_rule_writes", true);
    const d = byCmd("bun run lint");
    const preview = await (await post("/api/denials/rule", { id: d.id, action: "preview" }, PAGE()))!.json();
    expect(preview).toMatchObject({ ok: true, rule: "Bash(bun run lint)", writable: true, file: file() });
    const res = (await post("/api/denials/rule", { id: d.id, action: "write", before_sha: preview.before_sha }, PAGE()))!;
    expect(res.status).toBe(200);
    const after = readFileSync(file(), "utf8");
    const j = JSON.parse(after);
    expect(j.permissions.allow).toEqual(["Bash(ls)", "Bash(bun run lint)"]);
    expect(j.permissions.deny).toEqual([]);
    expect(j.env).toEqual({ FOO: "bar" });
    expect(lineDiff(ORIGINAL, after)).toBe(preview.diff);
    const ind = "      "; // the file's own indent for allow entries
    expect(preview.diff.split("\n").filter((l: string) => l.startsWith("+") || l.startsWith("-"))).toEqual([`- ${ind}"Bash(ls)"`, `+ ${ind}"Bash(ls)",`, `+ ${ind}"Bash(bun run lint)"`]);
    const bak = files().filter((f) => f.startsWith("settings.local.json.bak-"));
    expect(bak.length).toBe(1);
    expect(readFileSync(`${proj}/.claude/${bak[0]}`, "utf8")).toBe(ORIGINAL);
    expect(byCmd("bun run lint").state).toBe("rule_written");
    expect(db.query<{ what: string; actor: string }, []>("SELECT what, actor FROM events WHERE what LIKE 'denial%'").get()).toMatchObject({ actor: "ui", what: expect.stringContaining("rule written: Bash(bun run lint) → ") });
    // A second write of the same rule adds nothing.
    const again = await (await post("/api/denials/rule", { id: d.id, action: "preview" }, PAGE()))!.json();
    expect(again).toMatchObject({ already: true, writable: false });
  });

  test("writes on: a high-risk item stays copy only; a changed file needs a fresh diff", async () => {
    setSetting(db, BROWSER, "denials.allow_rule_writes", true);
    const push = byCmd("git push origin main");
    const p = await (await post("/api/denials/rule", { id: push.id, action: "preview" }, PAGE()))!.json();
    expect(p).toMatchObject({ rule: "Bash(git push origin main)", writable: false });
    expect(p.write_why).toMatch(/high risk \(push\)/);
    expect((await post("/api/denials/rule", { id: push.id, action: "write", before_sha: p.before_sha }, PAGE()))!.status).toBe(403);
    expect((await post("/api/denials/rule", { id: push.id, action: "copy" }, PAGE()))!.status).toBe(409); // risk not confirmed
    expect((await post("/api/denials/rule", { id: push.id, action: "copy", confirm_risk: "push" }, PAGE()))!.status).toBe(200);
    const lint = byCmd("bun run lint");
    const q = await (await post("/api/denials/rule", { id: lint.id, action: "preview" }, PAGE()))!.json();
    writeFileSync(file(), ORIGINAL.replace("bar", "baz"));
    expect((await post("/api/denials/rule", { id: lint.id, action: "write", before_sha: q.before_sha }, PAGE()))!.status).toBe(409);
    expect(readFileSync(file(), "utf8")).toBe(ORIGINAL.replace("bar", "baz"));
    expect(files()).toEqual(["settings.local.json"]);
  });

  test("user target: the settings file in the (temp) Claude dir", async () => {
    setSetting(db, BROWSER, "denials.allow_rule_writes", true);
    const d = byCmd("bun run lint");
    const p = await (await post("/api/denials/rule", { id: d.id, target: "user", action: "preview" }, PAGE()))!.json();
    expect(p.file).toBe(`${claude}/settings.json`);
    expect(p.exists).toBe(false);
    expect((await post("/api/denials/rule", { id: d.id, target: "user", action: "write", before_sha: p.before_sha }, PAGE()))!.status).toBe(200);
    expect(JSON.parse(readFileSync(`${claude}/settings.json`, "utf8"))).toEqual({ permissions: { allow: ["Bash(bun run lint)"] } });
    expect(existsSync(file())).toBe(true);
    expect(readFileSync(file(), "utf8")).toBe(ORIGINAL);
  });
});

// ---- batching ----

describe("bulk review in batches", () => {
  const items = (k: number, risky: number[] = []) => Array.from({ length: k }, (_, i) => ({ id: i + 1, risk: risky.includes(i + 1) ? ["push"] : [] }));

  test("batch size: setting default 5, max 10", () => {
    expect(getSetting(db, "denials.batch_size")).toBe(5);
    expect(() => setSetting(db, UI, "denials.batch_size", 11)).toThrow(/must be 1-10/);
    expect(setSetting(db, UI, "denials.batch_size", 10)).toBe(10);
    expect([DenialsCore.batchSize(undefined), DenialsCore.batchSize(0), DenialsCore.batchSize(7), DenialsCore.batchSize(50), DenialsCore.batchSize("x")]).toEqual([5, 5, 7, 10, 5]);
  });

  test("pages through the selection; the next batch appears only after confirming this one", () => {
    const r = DenialsCore.review(items(12), undefined);
    expect(r.total).toBe(3);
    expect(r.current().map((x: any) => x.id)).toEqual([1, 2, 3, 4, 5]);
    expect(r.current().map((x: any) => x.id)).toEqual([1, 2, 3, 4, 5]); // looking doesn't advance
    expect(r.confirm().map((x: any) => x.id)).toEqual([1, 2, 3, 4, 5]);
    expect(r.current().map((x: any) => x.id)).toEqual([6, 7, 8, 9, 10]);
    r.confirm();
    expect(r.current().map((x: any) => x.id)).toEqual([11, 12]);
    r.confirm();
    expect(r.done()).toBe(true);
    expect(() => r.confirm()).toThrow();
    expect(Object.keys(r).filter((k) => /skip|all|next|jump/i.test(k))).toEqual([]);
    expect(DenialsCore.review(items(25), 10).total).toBe(3);
    expect(DenialsCore.review(items(25), 99).current().length).toBe(10);
  });

  test("a high-risk item in the batch needs its own confirmation before the batch confirms", () => {
    const r = DenialsCore.review(items(7, [2, 6]), 5);
    expect(() => r.confirm()).toThrow(/confirm the risk of 1 high-risk item/);
    r.ack(6); // not in this batch: ignored
    expect(r.unacked().map((x: any) => x.id)).toEqual([2]);
    r.ack(2);
    r.confirm();
    expect(() => r.confirm()).toThrow(/high-risk/);
    r.ack(6);
    expect(r.confirm().map((x: any) => x.id)).toEqual([6, 7]);
  });
});

// ---- CLI ----

test("chaos denials [--risk] --json and denials show <id>: read-only, from the temp Claude dir", async () => {
  transcript("s7", denied(NOW - 60, "Bash", { command: "git push origin main" }) + denied(NOW - 50, "Bash", { command: "bun run build" }));
  const b = tempBoard();
  try {
    const env = { ...b.env, CHAOS_CLAUDE_DIR: claude };
    const all = (await run(env, ["denials", "--json"])).out;
    expect(all.ok).toBe(true);
    expect(all.denials.map((d: any) => d.input.command).sort()).toEqual(["bun run build", "git push origin main"]);
    const risky = (await run(env, ["denials", "--risk", "push", "--since", "24h", "--json"])).out;
    expect(risky.denials.map((d: any) => d.input.command)).toEqual(["git push origin main"]);
    const one = (await run(env, ["denials", "show", String(risky.denials[0].id), "--json"])).out;
    expect(one).toMatchObject({ ok: true, rule: "Bash(git push origin main)", approve_text: "git push origin main", risk: ["push"] });
  } finally { b.cleanup(); }
});

test("denial kinds match the real wordings", async () => {
  const { denialKind } = await import("../denials");
  expect(denialKind("Permission for this action was denied by the Claude Code auto mode classifier. Reason: …")).toBe("classifier");
  expect(denialKind("Permission for this action has been denied by the auto mode classifier")).toBe("classifier");
  expect(denialKind("Permission for this command was denied by a built-in Claude Code safety check, not by the user.")).toBe("safety");
  expect(denialKind("The user doesn't want to proceed with this tool use. The tool use was rejected")).toBe("user");
  expect(denialKind("The user doesn't want to take this action right now")).toBe("user");
  expect(denialKind("PreToolUse:Bash hook returned blocking error")).toBe("hook");
  expect(denialKind("PreModelSwitch hook blocked the switch")).toBe("hook");
  expect(denialKind("command not found: foo")).toBe(null);
});
