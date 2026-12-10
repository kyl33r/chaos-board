// Denied page: synthetic transcripts in a temp dir under the worktree's tmp/, a temp board.db, temp
// settings files. Nothing here reads this machine's transcripts or Claude settings.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { Database } from "bun:sqlite";
import { open, UI, type Ctx } from "../store";
import { getSetting, setSetting } from "../settings";
import { uiToken } from "../gate";
import { classifyRisk, shapeOf, copyDenial, denialRow, deps, describe as describeCall, dismiss, handle, listDenials, refresh, sendToPane, type DenialOpts, showDenial } from "../denials";
import { HUMAN_ONLY } from "./ui-only";
import { handle as actHandle } from "../actions";
import { run, tempBoard } from "./helpers";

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

const rows = () => listDenials(db, { state: "all" }).denials;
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
    // Keep the fixture's sessions live, so the cleanup rule (closed = session ended) leaves them new.
    for (const sid of ["s1", "s2", "s3"]) db.run("INSERT OR IGNORE INTO panes (name, state, surface, session_id) VALUES (?, 'idle', ?, ?)", [`live-${sid}`, `surf-${sid}`, sid]);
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

// ---- human only ----

const post = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  (path === "/api/act" ? actHandle : handle)(db, new URL(`http://board.test${path}`), new Request(`http://board.test${path}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }));
const PAGE = () => ({ "x-chaos-ui": uiToken(), "sec-fetch-site": "same-origin" });

describe("human only", () => {
  beforeEach(() => { transcript("s4", denied(NOW - 60, "Bash", { command: "git status --short" })); refresh(db, o); });

  test("every human-only endpoint refuses a non-UI actor with 403 and changes nothing", async () => {
    const id = rows()[0].id;
    const agentish = [{}, { "x-chaos-actor": "cli:builder" }, { "x-chaos-ui": "guess", "sec-fetch-site": "same-origin" }, { "x-chaos-ui": uiToken() }, { ...PAGE(), "x-chaos-actor": "mcp:unknown" }];
    for (const path of HUMAN_ONLY)
      for (const action of ["paste", "submit", "dismiss"])
        for (const h of agentish) {
          const res = (await post(path, { action, denial: id }, h))!;
          expect([path, action, res.status]).toEqual([path, action, 403]);
        }
    expect(rows()[0].state).toBe("new");
    expect(db.query("SELECT COUNT(*) n FROM events WHERE what LIKE 'denial%'").get()).toEqual({ n: 0 });
    const res = (await post("/api/act", { action: "dismiss", denial: id }, PAGE()))!;
    expect(res.status).toBe(200);
    expect(rows()[0].state).toBe("dismissed");
  });

  test("one id per call: no bulk path", async () => {
    const res = (await post("/api/act", { action: "dismiss", denial: [rows()[0].id] }, PAGE()))!;
    expect(res.status).toBe(400);
  });

  test("the CLI has no approve path, and Allow rule is gone everywhere", async () => {
    const b = tempBoard();
    try {
      const env = { ...b.env, CHAOS_CLAUDE_DIR: claude };
      for (const words of [["denials", "approve", "1"], ["denials", "send", "1"], ["denials", "dismiss", "1"], ["denials", "rule", "1"]]) {
        const r = await run(env, [...words, "--json"]);
        expect(r.code).not.toBe(0);
      }
    } finally { b.cleanup(); }
    expect(() => getSetting(db, "denials.allow_rule_writes")).toThrow(/unknown setting/);
    expect(await post("/api/denials/rule", { id: rows()[0].id, action: "preview" }, PAGE())).toBeNull(); // no such route (the server answers 404)
    expect(Object.keys(showDenial(db, rows()[0].id))).not.toContain("rule");
  });

  test("send is one click: pastes the exact approval (no Enter), logs it with actor ui; high risk needs no extra step", async () => {
    transcript("s5", denied(NOW - 30, "Bash", { command: "git push origin main" }));
    refresh(db, o);
    db.run("INSERT INTO panes (name, state, surface, session_id) VALUES ('builder', 'idle', 'surf-9', 's4'), ('shipper', 'idle', 'surf-8', 's5')");
    const pasted: [string, string][] = [];
    const orig = deps.paste;
    deps.paste = async (s, t) => { pasted.push([s, t]); return { sent: true, focused: "surface in workspace" }; };
    try {
      await sendToPane(db, BROWSER, byCmd("git status --short").id, undefined);
      expect(pasted).toEqual([["surf-9", "approve, go with recommended"]]); // approvals.submit_text, never the command
      const push = byCmd("git push origin main");
      await sendToPane(db, BROWSER, push.id, undefined);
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

// ---- no batches ----

test("bulk send has no batch setting: approvals are one click each, still human only", () => {
  expect(() => getSetting(db, "denials.batch_size")).toThrow(/unknown setting/);
  expect(existsSync(`${import.meta.dir}/../public/denials-core.js`)).toBe(false);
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
    expect(one).toMatchObject({ ok: true, approve_text: "git push origin main", risk: ["push"] });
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

test("shape: specifics become typed placeholders; a later success of the same shape resolves the denial", () => {
  expect(shapeOf("Bash", "git push origin fix-123 && curl https://x.test/a?b=1")).toBe("Bash\0git push origin fix-<n> && curl <url>");
  expect(shapeOf("Bash", 'glab mr merge !512 --sha 232e7a10ab -m "ship it"')).toBe("Bash\0glab mr merge <mr> --sha <sha> -m <str>");
  expect(shapeOf("Bash", "cat ~/projects/app/src/x.ts")).toBe("Bash\0cat <path>");
  transcript("s-shape", denied(NOW - 120, "Bash", { command: "git push origin fix-123" }) + ok(NOW - 60, "Bash", { command: "git push origin fix-456" }));
  refresh(db, o);
  expect(byCmd("git push origin fix-123").succeeded_later).toBe(true);
});

