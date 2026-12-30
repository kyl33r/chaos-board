// Cut a release (docs/releasing.md). scripts/release.sh runs this.
//
//   release.sh auto | patch | minor | major | X.Y.Z   (--host H [--fleetq LABEL] | --test-command CMD)
//   release.sh --next                                 the next version and why; changes nothing
//   release.sh auto --dry-run                         the version, the notes and the lines it would run
//   release.sh auto --pre rc                          a release candidate X.Y.Z-rc.N (the fragments stay)
//   release.sh --promote                              the candidate's own release X.Y.Z
//   release.sh --from v0.2.0 patch                    a hotfix on release/0.2, its section merged back to main
//
// One release at a time (a lock in the git dir). If origin moves while it runs, the release commit is undone,
// the branch rebased onto origin, the version worked out again (the next free one) and everything checked
// again, once. A tag is never overwritten. The script never pushes and never reads a credential: it prints
// the lines a person runs.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, openSync, readFileSync, rmSync, unlinkSync, writeFileSync, closeSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { allowedNext, bumpFor, compare, final, insertSection, newest, notes, parse, readFragments, roll, step, str, unreleasedEntries, type Kind, type Step, type Version } from "../release-plan";

class Stop extends Error {}
const die = (m: string): never => { throw new Stop(m); };
const say = (m: string) => console.log(`release: ${m}`);

function sh(cmd: string, args: string[], o: { cwd?: string; input?: string; ok?: boolean } = {}): string {
  const p = spawnSync(cmd, args, { cwd: o.cwd ?? root, input: o.input, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (p.status !== 0 && !o.ok) die(`${cmd} ${args.join(" ")} failed: ${(p.stderr || p.stdout || "").trim().slice(0, 400)}`);
  return (p.stdout ?? "").trim();
}
const git = (...a: string[]) => sh("git", a);
const gitOk = (...a: string[]) => spawnSync("git", a, { cwd: root }).status === 0;

// ---- arguments ----

const argv = process.argv.slice(2);
const flag = (n: string) => argv.includes(n);
const opt = (n: string) => { const i = argv.indexOf(n); return i >= 0 ? argv[i + 1] : undefined; };
const takesValue = new Set(["--host", "--fleetq", "--dir", "--test-command", "--pre", "--from", "--lock-stale-min"]);
const positional = argv.filter((a, i) => !a.startsWith("--") && !takesValue.has(argv[i - 1] ?? ""));
const known = new Set([...takesValue, "--next", "--dry-run", "--promote", "--force-version"]);
for (const a of argv) if (a.startsWith("--") && !known.has(a)) { console.error(`release: unknown flag ${a}`); process.exit(1); }

const root = spawnSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf8" }).stdout.trim();
if (!root) { console.error("release: not in a git repository"); process.exit(1); }

// ---- the lock ----

const gitDir = sh("git", ["rev-parse", "--absolute-git-dir"]);
const LOCK = `${gitDir}/chaos-release.lock`;
function lock() {
  const staleMs = Number(opt("--lock-stale-min") ?? 30) * 60_000;
  for (let i = 0; i < 2; i++) {
    try { const fd = openSync(LOCK, "wx"); writeFileSync(fd, JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now() })); closeSync(fd); return; }
    catch {
      let held: { pid: number; host: string; at: number } | null = null;
      try { held = JSON.parse(readFileSync(LOCK, "utf8")); } catch {}
      const alive = held && held.host === hostname() ? (() => { try { process.kill(held!.pid, 0); return true; } catch { return false; } })() : true;
      if (held && alive && Date.now() - held.at < staleMs) die(`another release is running (pid ${held.pid} on ${held.host}, since ${new Date(held.at).toISOString()}); its lock: ${LOCK}`);
      say(`taking over a stale lock (${held ? `pid ${held.pid} on ${held.host}, ${Math.round((Date.now() - held.at) / 60_000)} min old` : "unreadable"})`);
      try { unlinkSync(LOCK); } catch {}
    }
  }
  die(`couldn't take the release lock ${LOCK}`);
}
const unlock = () => { try { if (JSON.parse(readFileSync(LOCK, "utf8")).pid === process.pid) unlinkSync(LOCK); } catch {} };

// ---- facts ----

const pkgVersion = (rev?: string) => JSON.parse(rev ? git("show", `${rev}:package.json`) : readFileSync(`${root}/package.json`, "utf8")).version as string;
const schemaAt = (rev?: string): number | null => { const t = rev ? sh("git", ["show", `${rev}:version.ts`], { ok: true }) : existsSync(`${root}/version.ts`) ? readFileSync(`${root}/version.ts`, "utf8") : ""; const m = /export const SCHEMA = (\d+);/.exec(t); return m ? +m[1] : null; };
const remoteTags = () => sh("git", ["ls-remote", "--tags", "origin"], { ok: true }).split("\n").map((l) => l.split("\trefs/tags/")[1]).filter((t): t is string => !!t && !t.endsWith("^{}"));
const localTags = () => git("tag", "--list", "v*").split("\n").filter(Boolean);
const remoteHead = (branch: string) => sh("git", ["ls-remote", "--heads", "origin", branch], { ok: true }).split("\t")[0] || null;
const githubUrl = () => {
  const u = sh("git", ["config", "chaos.repoUrl"], { ok: true }) || git("remote", "get-url", "origin").replace(/^git@github\.com:/, "https://github.com/").replace(/^ssh:\/\/git@github\.com\//, "https://github.com/").replace(/\.git$/, "");
  return /^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(u) ? u : die(`origin isn't a GitHub repo (${u}): the changelog links need one`);
};

interface Plan { v: Version; why: string; branch: string; base: string | null; prev: string | null; body: string; fragments: string[]; pre: boolean; hotfix: { tag: string; line: string } | null }

function plan(dry: boolean): Plan {
  const from = opt("--from");
  const branch = git("rev-parse", "--abbrev-ref", "HEAD");
  let hotfix: Plan["hotfix"] = null;
  if (from) {
    const t = parse(from) ?? die(`--from ${from} isn't a tag vX.Y.Z`);
    const line = `release/${t.major}.${t.minor}`;
    if (!gitOk("rev-parse", "-q", "--verify", `refs/tags/${from}`)) die(`no tag ${from} here (git fetch --tags)`);
    if (branch !== line) die(`a hotfix is cut on ${line}: git switch -c ${line} ${from} (or git switch ${line}), cherry-pick the fix and its changelog.d fragment, then run this again`);
    if (!gitOk("merge-base", "--is-ancestor", from, "HEAD")) die(`${line} doesn't start from ${from}`);
    hotfix = { tag: from, line };
  } else if (branch !== "main") die(`release from main (on ${branch}); a hotfix: --from vX.Y.Z on release/X.Y`);
  if (!dry && sh("git", ["status", "--porcelain"])) die("the tree isn't clean: commit or stash first");
  if (!dry) { sh("git", ["fetch", "-q", "origin", "--tags"], { ok: true }); if (remoteHead(branch)) git("fetch", "-q", "origin", branch); }
  const base = dry ? remoteHead(branch) : remoteHead(branch) ? git("rev-parse", `origin/${branch}`) : null;
  if (!dry && base && !gitOk("merge-base", "--is-ancestor", base, "HEAD")) die(`origin/${branch} has commits HEAD lacks: rebase on it first`);

  const tags = [...new Set([...localTags(), ...remoteTags()])];
  const remote = remoteTags();
  const curStr = pkgVersion();
  const cur = parse(curStr) ?? die(`package.json's version ${curStr} isn't X.Y.Z`);
  const lineOf = hotfix ? { major: cur.major, minor: cur.minor } : undefined;
  const merged = sh("git", ["tag", "--merged", "HEAD", "--list", "v*"]).split("\n").filter(Boolean);
  const reachable = newest(merged);
  if (reachable && compare(reachable, cur) !== 0) die(`package.json says ${curStr} but the newest tag on this branch is v${str(reachable)}`);

  const { fragments, problems } = readFragments(`${root}/changelog.d`);
  if (problems.length) die(`fix the changelog fragments first:\n  ${problems.join("\n  ")}`);
  const changelog = readFileSync(`${root}/CHANGELOG.md`, "utf8");
  const entries: { kind: Kind; text: string }[] = [...unreleasedEntries(changelog), ...fragments.map((f) => ({ kind: f.kind, text: f.text }))];
  const kinds = new Set(entries.map((e) => e.kind));

  // The version: promoted, explicit, a named step, or worked out from the kinds; never at or below a tag that exists.
  const target = flag("--promote") ? "promote" : positional[0] ?? (flag("--next") || flag("--dry-run") ? "auto" : die("name the version: auto, patch, minor, major or X.Y.Z (or --next to see it)"));
  const top = newest(remote.concat(localTags()), lineOf);
  const fromV = top && compare(top, cur) > 0 && !cur.pre ? final(top) : cur; // another pane released already: step from theirs
  let v: Version, why: string;
  if (target === "promote") {
    if (!cur.pre) die(`--promote needs a release candidate; package.json says ${curStr}`);
    v = final(cur); why = `promotes ${curStr}`;
  } else if (parse(target)) {
    v = parse(target)!;
    why = "named";
    if (!flag("--force-version") && !allowedNext(fromV).some((x) => compare(final(x), final(v)) === 0)) die(`${str(v)} skips a step from ${str(fromV)} (next: ${allowedNext(fromV).map(str).join(", ")}); --force-version if you mean it`);
  } else if (cur.pre) {
    // From a release candidate, the next release (or candidate) is that candidate's own version.
    v = final(cur); why = `continues ${curStr}`;
  } else if (["patch", "minor", "major"].includes(target)) {
    v = step(final(fromV), target as Step); why = `${target}, as asked`;
  } else if (target === "auto") {
    const b = bumpFor(kinds, fromV) ?? die("nothing to release: no fragments in changelog.d and nothing under Unreleased");
    if (hotfix && b.step !== "patch") die(`a hotfix is a patch, but its changes call for a ${b.step} (${b.why})`);
    v = step(final(fromV), b.step); why = b.why;
  } else return die(`"${target}" isn't auto, patch, minor, major or X.Y.Z`);
  if (hotfix && (v.major !== cur.major || v.minor !== cur.minor)) die(`a hotfix on ${hotfix.line} stays ${cur.major}.${cur.minor}.x; got ${str(v)}`);
  const pre = opt("--pre");
  if (pre) {
    if (!/^[a-z]+$/.test(pre)) die("--pre takes a word such as rc");
    const n = tags.map(parse).filter((x): x is Version => !!x && !!x.pre && x.pre.id === pre && compare(final(x), final(v)) === 0).reduce((m, x) => Math.max(m, x.pre!.n), 0);
    v = { ...final(v), pre: { id: pre, n: n + 1 } }; why += `; release candidate ${n + 1}`;
  }
  const highest = newest(remote, lineOf);
  if (highest && compare(v, highest) <= 0) die(`${str(v)} isn't above v${str(highest)}, the highest tag on origin${hotfix ? ` in ${cur.major}.${cur.minor}.x` : ""}`);
  if (tags.includes(`v${str(v)}`)) die(`tag v${str(v)} exists already`);
  if (!entries.length) die("nothing to release: no fragments in changelog.d and nothing under Unreleased");

  const lastFinal = newest(merged, undefined, true);
  const prev = lastFinal ? str(lastFinal) : null;
  const prevTag = reachable ? `v${str(reachable)}` : null;
  const sFrom = prevTag ? schemaAt(prevTag) : null, sTo = schemaAt();
  const body = notes(entries, sFrom != null && sTo != null ? { from: sFrom, to: sTo } : null);
  return { v, why, branch, base, prev, body, fragments: fragments.map((f) => f.file), pre: !!pre, hotfix };
}

function guard(ref: string, sha: string, remoteSha: string) {
  const p = spawnSync("sh", ["scripts/hooks/pre-push"], { cwd: root, input: `${ref} ${sha} ${ref} ${remoteSha}\n`, encoding: "utf8" });
  if (p.status !== 0) die(`the pre-push guard refused ${ref}:\n${(p.stderr || p.stdout).trim()}`);
}
const ZERO = "0".repeat(40);

function tests(v: string) {
  const host = opt("--host"), label = opt("--fleetq"), local = opt("--test-command"), dir = opt("--dir") ?? "/tmp/chaos-release";
  if (local) { say(`tests: ${local}`); const p = spawnSync("sh", ["-c", local], { cwd: root, stdio: "inherit" }); if (p.status !== 0) die(`the tests failed (${local})`); return; }
  if (!host) die("--host <ssh host> runs the tests there (not on this machine), or --test-command <cmd>");
  const cmd = `cd '${dir}' && PATH=$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH && git init -q && git add -A && bun install --frozen-lockfile && bun test`;
  const archive = spawnSync("git", ["archive", "HEAD"], { cwd: root, maxBuffer: 512 * 1024 * 1024 });
  if (label) {
    sh("ssh", ["-o", "BatchMode=yes", host, `rm -rf '${dir}' && mkdir -p '${dir}' && tar -x -C '${dir}'`], { input: archive.stdout as any });
    const job = spawnSync("fleetq", ["submit", "--json", "--wait", "--label", label, "--timeout", "30m", "--token", `chaos-release-${v}-${git("rev-parse", "--short", "HEAD")}-${process.pid}`, "--", "/bin/bash", "-c", cmd], { encoding: "utf8" }).stdout;
    const id = /"id":"([^"]+)"/.exec(job)?.[1], ran = /"summary":"([^"]+)"/.exec(job)?.[1];
    const log = id ? spawnSync("fleetq", ["logs", id], { encoding: "utf8" }).stdout : "";
    if (!/"exit_code":0,/.test(job)) die(`the tests failed in fleetq job ${id ?? "?"} (${ran ?? "no answer"}):\n${log.split("\n").slice(-20).join("\n")}`);
    say(`fleetq job ${id}: ${ran}; ${log.match(/^ *\d+ (pass|fail|skip)$/gm)?.map((s) => s.trim()).join(", ") ?? ""}`);
  } else {
    const p = spawnSync("ssh", ["-o", "BatchMode=yes", host, `rm -rf '${dir}' && mkdir -p '${dir}' && tar -x -C '${dir}' && ${cmd}`], { input: archive.stdout, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
    if (p.status !== 0) die(`the tests failed on ${host}:\n${(p.stdout + p.stderr).split("\n").slice(-20).join("\n")}`);
    say(`tests on ${host}: ${p.stdout.match(/^ *\d+ (pass|fail|skip)$/gm)?.map((s) => s.trim()).join(", ") ?? "ok"}`);
  }
}

function cut(p: Plan): { sha: string; tag: string } {
  const v = str(p.v), tag = `v${v}`, today = new Date().toISOString().slice(0, 10);
  guard(`refs/heads/${p.branch}`, git("rev-parse", "HEAD"), p.base ?? ZERO);
  tests(v);
  const pkg = readFileSync(`${root}/package.json`, "utf8").replace(/("version":\s*")[^"]*(")/, `$1${v}$2`);
  writeFileSync(`${root}/package.json`, pkg);
  if (!p.pre) {
    writeFileSync(`${root}/CHANGELOG.md`, roll(readFileSync(`${root}/CHANGELOG.md`, "utf8"), v, today, p.body, githubUrl(), p.prev));
    for (const f of p.fragments) git("rm", "-q", `changelog.d/${f}`);
  }
  git("add", "package.json", "CHANGELOG.md");
  git("commit", "-q", "-m", `release: ${tag}`);
  git("tag", "-a", "--cleanup=verbatim", tag, "-m", `Chaos Board ${tag}`, "-m", p.body);
  try { guard(`refs/tags/${tag}`, git("rev-parse", tag), ZERO); }
  catch (e) { undo(tag); throw e; }
  return { sha: git("rev-parse", "HEAD"), tag };
}
function undo(tag: string) { sh("git", ["tag", "-d", tag], { ok: true }); git("reset", "-q", "--keep", "HEAD~1"); }

/** After the cut: has origin moved (a new commit, or someone took the tag)? */
function moved(p: Plan, tag: string): string | null {
  sh("git", ["fetch", "-q", "origin", "--tags"], { ok: true });
  const head = remoteHead(p.branch);
  if (head && head !== p.base) return `origin/${p.branch} moved to ${head.slice(0, 8)}`;
  if (remoteTags().includes(tag)) return `${tag} was tagged on origin meanwhile`;
  return null;
}

function mergeBack(p: Plan, tag: string): string | null {
  if (!p.hotfix) return null;
  const tmp = mkdtempSync(`${tmpdir()}/chaos-mergeback-`);
  rmSync(tmp, { recursive: true });
  git("worktree", "add", "-q", tmp, "main");
  try {
    const path = `${tmp}/CHANGELOG.md`;
    writeFileSync(path, insertSection(readFileSync(path, "utf8"), str(p.v), new Date().toISOString().slice(0, 10), p.body));
    const released = p.fragments.filter((f) => existsSync(`${tmp}/changelog.d/${f}`));
    for (const f of released) sh("git", ["rm", "-q", `changelog.d/${f}`], { cwd: tmp });
    sh("git", ["add", "CHANGELOG.md"], { cwd: tmp });
    sh("git", ["commit", "-q", "-m", `changelog: ${tag} from ${p.hotfix.line}`], { cwd: tmp });
    return sh("git", ["rev-parse", "HEAD"], { cwd: tmp });
  } finally { sh("git", ["worktree", "remove", "--force", tmp], { ok: true }); }
}

// ---- main ----

try {
  if (flag("--next")) {
    const p = plan(true);
    console.log(`${str(p.v)}: ${p.why} (from ${pkgVersion()}; ${p.fragments.length} fragment${p.fragments.length === 1 ? "" : "s"})`);
    process.exit(0);
  }
  if (flag("--dry-run")) {
    const p = plan(true);
    const tag = `v${str(p.v)}`;
    console.log([`release ${tag}: ${p.why} (dry run: nothing changed)`, "", p.body, "",
      `would: guard HEAD, run the tests, set package.json to ${str(p.v)}${p.pre ? "" : `, roll CHANGELOG.md, remove ${p.fragments.length} fragment${p.fragments.length === 1 ? "" : "s"}`}, commit "release: ${tag}", tag ${tag}`,
      `then a person runs: git push --atomic origin ${p.branch}${p.hotfix ? " main" : ""} ${tag}`].join("\n"));
    process.exit(0);
  }
  lock();
  let p = plan(false), r = cut(p);
  const why = moved(p, r.tag);
  if (why) {
    say(`${why}: undoing ${r.tag}, rebasing onto origin/${p.branch}, and checking again`);
    undo(r.tag);
    if (spawnSync("git", ["rebase", "-q", `origin/${p.branch}`], { cwd: root }).status !== 0) { sh("git", ["rebase", "--abort"], { ok: true }); die(`the rebase onto origin/${p.branch} has conflicts: resolve them by hand, then run this again`); }
    p = plan(false); r = cut(p);
    const again = moved(p, r.tag);
    if (again) { undo(r.tag); die(`${again} again: run this again when origin is quiet`); }
  }
  const back = mergeBack(p, r.tag);
  const repo = githubUrl().replace("https://github.com/", "");
  say(`${r.tag} ready at ${r.sha.slice(0, 7)} (nothing pushed)${back ? `; main has its changelog at ${back.slice(0, 7)}` : ""}. A person runs:`);
  console.log(`  git push --atomic origin ${p.branch}${back ? " main" : ""} ${r.tag}`);
  console.log(`  git for-each-ref --format='%(contents:body)' refs/tags/${r.tag} | gh release create ${r.tag} --repo ${repo} --verify-tag --title ${r.tag}${p.pre ? " --prerelease" : ""} --notes-file -`);
} catch (e) {
  if (e instanceof Stop) { console.error(`release: ${e.message}`); process.exitCode = 1; }
  else throw e;
} finally { unlock(); }
