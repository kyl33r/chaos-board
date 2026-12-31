// chaos move (docs/pane-move.md) against a fake session host and a "remote" that is bash on this machine under a
// path prefix, with real git: the dry run changes nothing, the refusals come before anything is touched, a full move
// lands the worktree (commits, staged, unstaged and untracked work) and the transcript at the same path, starts and
// verifies the session, then switches the tab; a session that never answers is stopped and the source pane kept;
// delivery to a moved pane goes through its session host. No test needs tmux or ssh.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open, type Ctx } from "../store";
import { all as ledgerRows } from "../decisions";
import { deps as submitDeps, submitReply } from "../submit";
import * as pm from "../pane-move";
import { tmuxHost, type Handle, type Remote, type SessionHost } from "../session-hosts";

const root = realpathSync(mkdtempSync(`${tmpdir()}/chaos-pane-move-`)); // git names real paths (macOS: /tmp is /private/tmp)
const T = `${root}/target`; // the target machine's filesystem: a laptop path p lives at T + p there
const THOME = `${root}/thome`;
const OWNER: Ctx = { actor: "cli:owner", role: "owner" };
const MASTER: Ctx = { actor: "cli:master", role: "master" };
let db: ReturnType<typeof open>;
const sh = (cwd: string, ...argv: string[]) => {
  const p = Bun.spawnSync(argv, { cwd, stdout: "pipe", stderr: "pipe" });
  if (p.exitCode) throw new Error(`${argv.join(" ")}: ${p.stderr}`);
  return p.stdout.toString().trim();
};
const git = (cwd: string, ...a: string[]) => sh(cwd, "git", "-c", "user.email=t@t", "-c", "user.name=t", ...a);

const SID = "11111111-2222-3333-4444-555555555555", SID2 = "66666666-2222-3333-4444-555555555555";
const enc = (p: string) => p.replace(/[^a-zA-Z0-9]/g, "-");
let WT = "", WT2 = "";
const transcriptAt = (home: string, cwd: string, sid: string) => `${home}/.claude/projects/${enc(cwd)}/${sid}.jsonl`;

// ---- fakes ----
const remote: Remote = {
  machine: "box", target: "u@box",
  async run(script, stdin) {
    const p = Bun.spawn(["bash", "-c", script], { env: { ...process.env, HOME: THOME }, stdin: stdin == null ? "ignore" : typeof stdin === "string" ? new Blob([stdin]) : stdin, stdout: "pipe", stderr: "pipe" });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, err };
  },
  terminal: (cmd) => ["fake-ssh", cmd],
};
const log = { started: [] as any[], sent: [] as string[], stopped: [] as string[], delivered: [] as { pane: string; text: string }[], opened: [] as any[], closed: [] as string[] };
let answers = true, killed = false, onStart: (() => void) | null = null;
const host: SessionHost = {
  id: "fake", installed: "true",
  async start(o) {
    log.started.push(o);
    const sid = o.name === "chaos-worker" ? SID : SID2;
    mkdirSync(`${THOME}/.claude/sessions`, { recursive: true });
    writeFileSync(`${THOME}/.claude/sessions/${sid.slice(0, 4)}.json`, JSON.stringify({ sessionId: sid, status: "idle", bridgeSessionId: "session_01TEST" }));
    killed = false;
    onStart?.();
    return { host: "fake", machine: "box", id: o.name };
  },
  attachCommand: (h: Handle) => ["fake-attach", h.id],
  async send(h, text) {
    log.sent.push(text);
    const cwd = h.id === "chaos-worker" ? WT : WT2, sid = h.id === "chaos-worker" ? SID : SID2;
    if (answers) appendFileSync(transcriptAt(THOME, cwd, sid), `{"type":"assistant","message":{"content":"moved-ok"}}\n`);
    return true;
  },
  alive: async () => !killed,
  tail: async () => "",
  async stop(h) { log.stopped.push(h.id); killed = true; },
  inContext: async () => ({ code: 0, out: "", err: "" }),
};
const okFacts: pm.TargetFacts = { reachable: true, claude: "2.1.332 (Claude Code)", host: true, loggedIn: true, repo: true, path: "absent", trusted: true, home: THOME };
let facts: pm.TargetFacts = okFacts, shells = 0;
const deps: pm.Deps = {
  remote: (m) => { if (m !== "box") throw new Error(`unknown ${m}`); return remote; },
  host: () => host,
  targetPath: (p) => `${T}${p}`,
  pane: async (_pid, sid) => {
    const cwd = sid === SID ? WT : WT2;
    return { cwd, status: "idle", transcript: transcriptAt(`${root}/lhome`, cwd, sid), childShells: shells, flags: ["--model"] };
  },
  probe: async () => facts,
  jobs: async () => 0,
  deliver: async (_db, _ctx, pane, text) => { log.delivered.push({ pane, text }); return {}; },
  cmux: { openAttach: async (old, title, argv) => { log.opened.push({ old, title, argv }); return "SURF-NEW"; }, close: async (s) => { log.closed.push(s); return true; } },
  local: pm.local,
  sleep: async () => {},
  verifyS: 1,
};

beforeAll(() => {
  // origin, the laptop's clone with a feature worktree full of work, and the target's clone at the mapped path.
  sh(root, "git", "init", "-q", "--bare", "-b", "main", "origin.git");
  git(root, "clone", "-q", "origin.git", "app");
  writeFileSync(`${root}/app/a.txt`, "one\n");
  git(`${root}/app`, "add", "a.txt");
  git(`${root}/app`, "commit", "-q", "-m", "first");
  git(`${root}/app`, "push", "-q", "origin", "HEAD:main");
  WT = `${root}/wt/feature`;
  WT2 = `${root}/wt/second`;
  git(`${root}/app`, "worktree", "add", "-q", "-b", "feat/x", WT);
  git(`${root}/app`, "worktree", "add", "-q", "-b", "feat/y", WT2);
  writeFileSync(`${WT}/b.txt`, "committed on the branch, not pushed\n");
  git(WT, "add", "b.txt");
  git(WT, "commit", "-q", "-m", "local only");
  writeFileSync(`${WT}/a.txt`, "one\nedited, not staged\n");
  writeFileSync(`${WT}/c.txt`, "staged\n");
  git(WT, "add", "c.txt");
  writeFileSync(`${WT}/notes.md`, "untracked\n");
  mkdirSync(`${T}${root}`, { recursive: true });
  git(`${T}${root}`, "clone", "-q", `${root}/origin.git`, "app");
  // The laptop's transcripts.
  for (const [cwd, sid] of [[WT, SID], [WT2, SID2]]) {
    mkdirSync(`${root}/lhome/.claude/projects/${enc(cwd)}/${sid}/tool-results`, { recursive: true });
    writeFileSync(transcriptAt(`${root}/lhome`, cwd, sid), `{"type":"user"}\n{"type":"assistant"}\n`);
    writeFileSync(`${root}/lhome/.claude/projects/${enc(cwd)}/${sid}/tool-results/big.txt`, "a large tool output\n");
  }
  db = open(`${root}/t.db`);
  db.run("INSERT INTO panes (name, surface, session_id, pid, state, seen_at) VALUES ('worker', 'SURF-OLD', ?, 4242, 'idle', unixepoch())", [SID]);
  db.run("INSERT INTO panes (name, surface, session_id, pid, state, seen_at) VALUES ('second', 'SURF-TWO', ?, 4343, 'idle', unixepoch())", [SID2]);
});
afterAll(() => { closeDb(db); rmSync(root, { recursive: true, force: true }); });

const moves = () => db.query<any, []>("SELECT * FROM pane_moves ORDER BY id").all();

test("a dry run checks and plans every step, and changes nothing", async () => {
  const r: any = await pm.move(db, OWNER, { pane: "worker", to: "box", dry_run: true }, deps);
  expect(r.ok_to_move).toBe(true);
  for (const step of ["1 checkpoint", "2 sync", "3 start", "4 verify", "5 switch"]) expect(r.compact).toContain(step);
  expect(r.compact).toContain("claude --resume 11111111… --name worker --remote-control worker");
  expect(r.compact).toContain("launch flags not carried over");
  expect(moves()).toEqual([]);
  expect(log.delivered).toEqual([]);
  expect(log.started).toEqual([]);
  expect(existsSync(`${T}${WT}`)).toBe(false);
});

test("only the owner or the master moves a pane, and never the pane itself", async () => {
  await expect(pm.move(db, { actor: "cli:other", role: "agent" }, { pane: "worker", to: "box" }, deps)).rejects.toThrow(/owner's or the master's call/);
  await expect(pm.move(db, { actor: "cli:worker", role: "master" }, { pane: "worker", to: "box" }, deps)).rejects.toThrow(/doesn't move itself/);
  await expect(pm.move(db, MASTER, { pane: "worker", to: "box", force: true }, deps)).rejects.toThrow(/--force is the owner's/);
  expect(moves()).toEqual([]);
});

test("a target without a login, without Claude Code or without the same path is refused before anything is touched", async () => {
  for (const [f, why] of [
    [{ ...okFacts, loggedIn: false }, /log in to Claude Code on box yourself/],
    [{ ...okFacts, claude: null }, /install Claude Code on box yourself/],
    [{ ...okFacts, path: "unwritable" as const }, /can't be made on box/],
    [{ ...okFacts, trusted: false }, /accept the trust prompt/],
  ] as const) {
    facts = f;
    await expect(pm.move(db, OWNER, { pane: "worker", to: "box" }, deps)).rejects.toThrow(why);
  }
  facts = okFacts;
  expect(moves()).toEqual([]);
  expect(log.delivered).toEqual([]);
});

test("a background shell in the pane refuses the move unless the owner forces it", async () => {
  shells = 1;
  await expect(pm.move(db, MASTER, { pane: "worker", to: "box" }, deps)).rejects.toThrow(/background shell/);
  const forced: any = await pm.move(db, OWNER, { pane: "worker", to: "box", dry_run: true, force: true }, deps);
  expect(forced.ok_to_move).toBe(true);
  shells = 0;
  expect(moves()).toEqual([]);
});

test("a full move: brief, ready, then the worktree, the transcript, the session and the tab, with a ledger row per step", async () => {
  const before = sh(WT, "git", "status", "--porcelain");
  const first: any = await pm.move(db, MASTER, { pane: "worker", to: "box" }, deps);
  expect(first.move.status).toBe("waiting");
  expect(log.delivered).toHaveLength(1);
  expect(log.delivered[0].text).toContain("chaos move ready worker");
  expect(log.started).toEqual([]); // nothing moves before the pane says ready

  expect(() => pm.ready(db, { actor: "cli:other", role: "agent" }, "worker")).toThrow(/only worker itself/);
  pm.ready(db, { actor: "cli:worker", role: "agent" }, "worker");
  const [m] = await Promise.all(await pm.tick(db, deps));
  expect(m.status).toBe("moved");

  // The worktree: same commit, the same staged, unstaged and untracked work; the laptop's copy untouched.
  const there = `${T}${WT}`;
  expect(sh(there, "git", "rev-parse", "HEAD")).toBe(sh(WT, "git", "rev-parse", "HEAD"));
  expect(sh(there, "git", "branch", "--show-current")).toBe("feat/x");
  expect(readFileSync(`${there}/a.txt`, "utf8")).toBe("one\nedited, not staged\n");
  expect(readFileSync(`${there}/c.txt`, "utf8")).toBe("staged\n");
  expect(readFileSync(`${there}/notes.md`, "utf8")).toBe("untracked\n");
  expect(sh(there, "git", "status", "--porcelain")).toBe(before); // staged stays staged, unstaged stays unstaged
  expect(sh(WT, "git", "status", "--porcelain")).toBe(before);
  // The transcript and its sidecar folder, in the same project folder under the target's home.
  expect(readFileSync(transcriptAt(THOME, WT, SID), "utf8")).toStartWith(`{"type":"user"}\n{"type":"assistant"}\n`);
  expect(existsSync(`${THOME}/.claude/projects/${enc(WT)}/${SID}/tool-results/big.txt`)).toBe(true);
  // The session, resumed at the same folder with Remote Control on, told it moved; its link read from its session file.
  expect(log.started).toEqual([{ name: "chaos-worker", cwd: `${T}${WT}`, command: `cd '${T}${WT}' && claude --resume '${SID}' --name 'worker' --remote-control 'worker'` }]);
  expect(log.sent[0]).toContain("You were moved");
  expect(m.rc_url).toBe("https://claude.ai/code/session_01TEST");
  // The switch: a tab attached to it, the pane row pointed there, the old tab closed only now.
  expect(log.opened).toEqual([{ old: "SURF-OLD", title: "worker", argv: ["fake-attach", "chaos-worker"] }]);
  expect(log.closed).toEqual(["SURF-OLD"]);
  expect(db.query<any, []>("SELECT surface, pid FROM panes WHERE name = 'worker'").get()).toEqual({ surface: "SURF-NEW", pid: null });
  const titles = ledgerRows(db).map((r: any) => r.title);
  for (const step of ["checkpoint", "sync", "start", "verify", "switch"]) expect(titles).toContain(`pane-move: worker → box: ${step}`);
  const startRow = ledgerRows(db).find((r: any) => r.title === "pane-move: worker → box" && r.current)!;
  expect(startRow.shown_status).toBe("applied");
  const st: any = await pm.status(db, OWNER, { pane: "worker" }, deps);
  expect(st.compact).toContain("chaos move attach worker");
  expect(st.compact).toContain("https://claude.ai/code/session_01TEST");
  expect(pm.attachArgv(db, "worker", deps)).toEqual(["fake-attach", "chaos-worker"]);
});

test("a reply to a moved pane goes through its session host, not a tab here", async () => {
  const keep = submitDeps.remote;
  submitDeps.remote = (d, pane) => pm.remoteSender(d, pane, deps);
  try {
    const sent = log.sent.length;
    const r: any = await submitReply(db, OWNER, { pane: "worker", session_id: SID }, "hello from the board", "reply");
    expect(r.submitted).toBe(true);
    expect(log.sent.slice(sent)).toEqual(["hello from the board"]);
  } finally { submitDeps.remote = keep; }
});

test("the pane sync keeps a moved pane, reads its state there, and lets it go when its session ends", async () => {
  expect(pm.movedNames(db)).toEqual(["worker"]);
  db.run("UPDATE pane_moves SET updated_at = 0 WHERE pane = 'worker'");
  writeFileSync(`${THOME}/.claude/sessions/${SID.slice(0, 4)}.json`, JSON.stringify({ sessionId: SID, status: "busy", bridgeSessionId: "session_01TEST" }));
  await pm.tick(db, deps);
  expect(db.query<any, []>("SELECT state FROM panes WHERE name = 'worker'").get().state).toBe("busy");
  killed = true;
  db.run("UPDATE pane_moves SET updated_at = 0 WHERE pane = 'worker'");
  await pm.tick(db, deps);
  expect(db.query<any, []>("SELECT state FROM panes WHERE name = 'worker'").get().state).toBe("gone");
  expect(pm.movedNames(db)).toEqual([]);
});

test("a session that never answers is stopped, and the source pane is kept", async () => {
  answers = false;
  const opened = log.opened.length, closed = log.closed.length;
  const r: any = await pm.move(db, OWNER, { pane: "second", to: "box", no_checkpoint: true }, deps);
  expect(r.move.status).toBe("rolled back");
  expect(r.move.note).toMatch(/didn't answer/);
  expect(log.stopped).toContain("chaos-second");
  expect(log.opened.length).toBe(opened);
  expect(log.closed.length).toBe(closed);
  expect(db.query<any, []>("SELECT surface, pid FROM panes WHERE name = 'second'").get()).toEqual({ surface: "SURF-TWO", pid: 4343 });
  answers = true;
});

test("a laptop session that moved on after the sync stops the target and keeps the source", async () => {
  // The worktree from the last try is still there at the same commit, clean: the retry reuses it.
  onStart = () => appendFileSync(transcriptAt(`${root}/lhome`, WT2, SID2), `{"type":"user","late":true}\n`);
  const closed = log.closed.length;
  const r: any = await pm.move(db, OWNER, { pane: "second", to: "box", no_checkpoint: true }, deps);
  onStart = null;
  expect(r.move.status).toBe("rolled back");
  expect(r.move.note).toMatch(/moved on after the sync/);
  expect(log.closed.length).toBe(closed);
});

test("a move can be called off before it switches; the pane is told", async () => {
  db.run("INSERT INTO panes (name, surface, session_id, pid, state, seen_at) VALUES ('third', 'SURF-3', ?, 4444, 'idle', unixepoch())", [SID2]);
  await pm.move(db, OWNER, { pane: "third", to: "box" }, deps);
  const r: any = await pm.cancel(db, OWNER, "third", deps);
  expect(r.compact).toContain("cancelled at checkpoint");
  expect(log.delivered.at(-1)).toEqual({ pane: "third", text: "[Chaos Board] The move to box is off: carry on here." });
  expect(pm.openMove(db, "third")).toBeNull();
});

test("the tmux host runs everything through the machine's remote, by session name", async () => {
  const calls: { script: string; stdin?: unknown }[] = [];
  const rec: Remote = { machine: "box", target: "u@box", run: async (script, stdin) => { calls.push({ script, stdin }); return { code: 0, out: "", err: "" }; }, terminal: (c) => ["ssh", "-t", "u@box", c] };
  const t = tmuxHost(rec);
  const h = await t.start({ name: "chaos-w", cwd: "/w", command: "claude --resume x" });
  expect(calls[0].script).toStartWith("tmux new-session -d -s 'chaos-w' -c '/w' ");
  await t.send(h, "two\nlines");
  expect(calls[1]).toMatchObject({ stdin: "two\nlines" });
  expect(calls[1].script).toContain("paste-buffer -p");
  expect(t.attachCommand(h).slice(0, 3)).toEqual(["ssh", "-t", "u@box"]);
  expect(t.attachCommand(h)[3]).toContain("exec tmux attach -t 'chaos-w'");
});

test("a main checkout (not a linked worktree) lands whole in a fresh clone at the path", async () => {
  const src = `${root}/solo`;
  mkdirSync(src);
  git(src, "init", "-q", "-b", "trunk");
  writeFileSync(`${src}/x.txt`, "x\n");
  git(src, "add", "x.txt");
  git(src, "commit", "-q", "-m", "one");
  writeFileSync(`${src}/x.txt`, "x\nchanged\n");
  writeFileSync(`${src}/new.txt`, "new\n");
  const st = (await pm.gitState(src))!;
  expect(st.repo).toBe(src);
  const pk = await pm.packWorktree(src, []);
  const out = await remote.run(pm.applyScript({ repo: `${T}${src}`, path: `${T}${src}`, branch: st.branch, head: st.head }), Bun.file(pk.tar));
  rmSync(pk.dir, { recursive: true, force: true });
  expect(out.code).toBe(0);
  expect(out.out).toContain(`digest=${st.digest}`);
  expect(sh(`${T}${src}`, "git", "branch", "--show-current")).toBe("trunk");
  expect(readFileSync(`${T}${src}/new.txt`, "utf8")).toBe("new\n");
});
