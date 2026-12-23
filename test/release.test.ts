// The release script (docs/releasing.md), against real git: a temp repository with a bare origin, the board's
// own scripts and hook, and the changelog fragments. Every rule: the bump table, the refusals, the lock, a
// remote that moves during a release, candidates and their promotion, a hotfix merged back, and a dry run.
import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { allowedNext, bumpFor, notes, parse, str, type Kind } from "../release-plan";

const src = `${import.meta.dir}/..`;
const temps: string[] = [];
afterAll(() => { for (const t of temps) rmSync(t, { recursive: true, force: true }); });
const ENV = { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com" };
const run = (cwd: string, cmd: string, ...args: string[]) => {
  const p = spawnSync(cmd, args, { cwd, env: ENV, encoding: "utf8" });
  return { code: p.status, out: (p.stdout ?? "").trim(), err: (p.stderr ?? "").trim() };
};
const git = (cwd: string, ...a: string[]) => { const r = run(cwd, "git", ...a); if (r.code) throw new Error(`git ${a.join(" ")}: ${r.err}`); return r.out; };
const CL = `# Changelog\n\n## [Unreleased]\n\n## [0.2.0] - 2026-12-01\n\n### Added\n- **The first release.** It works.\n\n[0.2.0]: https://github.com/acme/widget/releases/tag/v0.2.0\n`;

/** A repository at v0.2.0 (tagged and pushed), with the board's release scripts, hook and secret scan. */
function repo() {
  const t = mkdtempSync(`${tmpdir()}/chaos-rel-`); temps.push(t);
  const w = `${t}/work`;
  mkdirSync(w);
  for (const f of readdirSync(src)) if (f.endsWith(".ts")) cpSync(`${src}/${f}`, `${w}/${f}`);
  for (const d of ["scripts", "filter", "public"]) cpSync(`${src}/${d}`, `${w}/${d}`, { recursive: true, filter: (p) => !p.includes("/media") });
  writeFileSync(`${w}/package.json`, JSON.stringify({ name: "widget", version: "0.2.0" }, null, 2) + "\n");
  writeFileSync(`${w}/CHANGELOG.md`, CL);
  writeFileSync(`${t}/denylist.txt`, "zzqx-private-word\n");
  git(t, "init", "-q", "--bare", "origin.git");
  git(w, "init", "-q", "-b", "main");
  for (const [k, v] of [["chaos.allowedEmail", ".*"], ["chaos.denylist", `${t}/denylist.txt`], ["chaos.repoUrl", "https://github.com/acme/widget"]]) git(w, "config", k, v);
  git(w, "remote", "add", "origin", `${t}/origin.git`);
  git(w, "add", "-A"); git(w, "commit", "-q", "-m", "base");
  git(w, "tag", "-a", "v0.2.0", "-m", "v0.2.0");
  git(w, "push", "-q", "origin", "main", "v0.2.0");
  return { t, w };
}
const frag = (w: string, name: string, text = `**Something ${name} for the person using it.** The facts.`) => {
  mkdirSync(`${w}/changelog.d`, { recursive: true });
  writeFileSync(`${w}/changelog.d/${name}.md`, `${text}\n`);
  git(w, "add", "-A"); git(w, "commit", "-q", "-m", `change ${name}`);
};
const rel = (w: string, ...a: string[]) => run(w, "bun", "scripts/release.ts", ...a, ...(a.some((x) => x.startsWith("--next") || x === "--dry-run") ? [] : ["--test-command", "true"]));
/** A second clone that pushes to origin (another pane). */
function other(t: string, f: (o: string) => void) {
  const o = mkdtempSync(`${t}/other-`);
  git(t, "clone", "-q", `${t}/origin.git`, o);
  f(o);
}

describe("the bump table", () => {
  const b = (v: string, ...k: Kind[]) => bumpFor(new Set(k), parse(v)!)?.step ?? null;
  test("before 1.0: breaking, removed, added or changed is a minor; fixed or security alone a patch", () => {
    expect([b("0.2.0", "breaking"), b("0.2.0", "removed"), b("0.2.0", "added"), b("0.2.0", "changed"), b("0.2.0", "fixed"), b("0.2.0", "security", "fixed"), b("0.2.0")]).toEqual(["minor", "minor", "minor", "minor", "patch", "patch", null]);
  });
  test("from 1.0: breaking or removed is a major", () => {
    expect([b("1.4.2", "breaking"), b("1.4.2", "removed", "fixed"), b("1.4.2", "added"), b("1.4.2", "fixed")]).toEqual(["major", "major", "minor", "patch"]);
  });
  test("the steps an explicit version may take, and the semver order", () => {
    expect(allowedNext(parse("0.2.3")!).map(str)).toEqual(["0.2.4", "0.3.0", "1.0.0"]);
    expect(allowedNext(parse("0.3.0-rc.2")!).map(str)).toContain("0.3.0");
  });
  test("the notes name a store schema change", () => {
    expect(notes([{ kind: "fixed", text: "**A fix.**" }], { from: 1, to: 2 })).toContain("**The store schema goes from 1 to 2.**");
  });
});

describe("a release from fragments", () => {
  test("auto: the fragments and the old Unreleased text become the dated section; package, commit and tag; no trailers", () => {
    const { w } = repo();
    writeFileSync(`${w}/CHANGELOG.md`, CL.replace("## [Unreleased]\n", "## [Unreleased]\n\n### Fixed\n- **An old entry still in Unreleased.** Kept.\n"));
    git(w, "commit", "-qam", "old entry");
    frag(w, "tabs.added"); frag(w, "crash.fixed");
    expect(rel(w, "--next").out).toBe("0.3.0: added and changed: a minor (from 0.2.0; 2 fragments)".replace("added and changed", "added"));
    const r = rel(w, "auto");
    expect(r.code).toBe(0);
    expect(r.out).toContain("git push --atomic origin main v0.3.0");
    const cl = readFileSync(`${w}/CHANGELOG.md`, "utf8");
    expect(cl).toMatch(/## \[Unreleased\]\n\n## \[0\.3\.0\] - \d{4}-\d\d-\d\d\n\n### Added\n- \*\*Something tabs\.added/);
    expect(cl).toContain("### Fixed\n- **An old entry still in Unreleased.** Kept.\n- **Something crash.fixed");
    expect(cl).toContain("[0.3.0]: https://github.com/acme/widget/compare/v0.2.0...v0.3.0");
    expect(existsSync(`${w}/changelog.d/tabs.added.md`)).toBe(false);
    expect(JSON.parse(readFileSync(`${w}/package.json`, "utf8")).version).toBe("0.3.0");
    expect(git(w, "log", "-1", "--format=%B")).toBe("release: v0.3.0");
    expect(git(w, "cat-file", "-p", "v0.3.0")).toContain("### Added");
  }, 60_000);

  test("refusals: a skipped step, at or below origin's highest tag, nothing to release, a bad fragment", () => {
    const { t, w } = repo();
    expect(rel(w, "auto").err).toContain("nothing to release");
    frag(w, "a.fixed");
    expect(rel(w, "0.5.0").err).toContain("0.5.0 skips a step from 0.2.0 (next: 0.2.1, 0.3.0, 1.0.0); --force-version");
    other(t, (o) => { // another line of work released 0.4.0 on a branch of its own
      git(o, "switch", "-q", "-c", "side");
      writeFileSync(`${o}/package.json`, JSON.stringify({ name: "widget", version: "0.4.0" }, null, 2) + "\n");
      git(o, "commit", "-qam", "release: v0.4.0"); git(o, "tag", "-a", "v0.4.0", "-m", "x"); git(o, "push", "-q", "origin", "v0.4.0");
    });
    expect(rel(w, "0.3.0").err).toContain("0.3.0 skips a step from 0.4.0");
    expect(rel(w, "0.3.0", "--force-version").err).toContain("0.3.0 isn't above v0.4.0, the highest tag on origin");
    writeFileSync(`${w}/changelog.d/bad.added.md`, "no bold lead\n"); git(w, "add", "-A"); git(w, "commit", "-qm", "bad");
    expect(rel(w, "auto").err).toContain("changelog.d/bad.added.md: start with one bold lead sentence");
  }, 60_000);

  test("a dry run touches nothing and prints the version, the notes and the lines", () => {
    const { w } = repo();
    frag(w, "b.changed");
    const head = git(w, "rev-parse", "HEAD");
    const r = rel(w, "--dry-run");
    expect(r.out.split("\n")[0]).toBe("release v0.3.0: changed: a minor (dry run: nothing changed)");
    expect(r.out).toContain("then a person runs: git push --atomic origin main v0.3.0");
    expect(git(w, "rev-parse", "HEAD")).toBe(head);
    expect(git(w, "tag", "--list", "v0.3.0")).toBe("");
    expect(git(w, "status", "--porcelain")).toBe("");
  }, 60_000);

  test("a schema change is named in the notes", () => {
    const { w } = repo();
    writeFileSync(`${w}/version.ts`, readFileSync(`${w}/version.ts`, "utf8").replace(/export const SCHEMA = \d+;/, "export const SCHEMA = 99;"));
    git(w, "commit", "-qam", "schema");
    frag(w, "c.changed");
    expect(rel(w, "--dry-run").out).toMatch(/### Store schema\n- \*\*The store schema goes from \d+ to 99\.\*\*/);
  }, 60_000);
});

describe("concurrency", () => {
  test("one release at a time: a fresh lock refuses, a stale one is taken over", () => {
    const { w } = repo();
    frag(w, "d.fixed");
    const lock = `${w}/.git/chaos-release.lock`;
    writeFileSync(lock, JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now() }));
    expect(rel(w, "auto").err).toContain(`another release is running (pid ${process.pid}`);
    writeFileSync(lock, JSON.stringify({ pid: process.pid, host: hostname(), at: Date.now() - 3_600_000 }));
    const r = rel(w, "auto");
    expect(r.out).toContain("taking over a stale lock");
    expect(r.out).toContain("v0.2.1 ready");
    expect(existsSync(lock)).toBe(false);
  }, 60_000);

  test("origin moves during the release: undone, rebased, the next free version, checked again; no tag overwritten", () => {
    const { t, w } = repo();
    frag(w, "e.added");
    // The test step is where the other pane lands its commit and takes v0.3.0 (once).
    const hook = `[ -f "${t}/moved" ] || { touch "${t}/moved"; cd "$(mktemp -d)" && git clone -q "${t}/origin.git" o && cd o && sed -i.bak 's/"0.2.0"/"0.3.0"/' package.json && rm package.json.bak && git commit -qam other && git tag -a v0.3.0 -m theirs && git push -q origin main v0.3.0; }`;
    const r = run(w, "bun", "scripts/release.ts", "auto", "--test-command", hook);
    expect(r.code).toBe(0);
    expect(r.out).toContain("origin/main moved");
    expect(r.out).toContain("v0.4.0 ready");
    expect(git(w, "log", "-1", "--format=%s", "HEAD~1")).toBe("change e.added");
    expect(git(w, "log", "--format=%s", "-3")).toContain("other");
    expect(git(w, "rev-parse", "v0.3.0^{}")).toBe(git(w, "rev-parse", "origin/main"));
  }, 90_000);
});

describe("candidates and hotfixes", () => {
  test("--pre rc cuts rc.1 then rc.2 with the fragments kept; --promote releases them", () => {
    const { w } = repo();
    frag(w, "f.added");
    expect(rel(w, "auto", "--pre", "rc").out).toContain("v0.3.0-rc.1 ready");
    expect(existsSync(`${w}/changelog.d/f.added.md`)).toBe(true);
    expect(readFileSync(`${w}/CHANGELOG.md`, "utf8")).not.toContain("0.3.0");
    expect(rel(w, "auto", "--pre", "rc").out).toContain("v0.3.0-rc.2 ready");
    const p = rel(w, "--promote");
    expect(p.out).toContain("v0.3.0 ready");
    expect(readFileSync(`${w}/CHANGELOG.md`, "utf8")).toContain("## [0.3.0]");
    expect(existsSync(`${w}/changelog.d/f.added.md`)).toBe(false);
  }, 90_000);

  test("a hotfix on release/0.2 while main has moved on: v0.2.1 there, its section merged back to main", () => {
    const { w } = repo();
    frag(w, "g.added");
    expect(rel(w, "auto").out).toContain("v0.3.0 ready");
    expect(rel(w, "--from", "v0.2.0", "patch").err).toContain("git switch -c release/0.2 v0.2.0");
    git(w, "switch", "-q", "-c", "release/0.2", "v0.2.0");
    frag(w, "h.fixed", "**A crash on start is fixed.** It was the config.");
    const r = rel(w, "--from", "v0.2.0", "patch");
    expect(r.code).toBe(0);
    expect(r.out).toContain("git push --atomic origin release/0.2 main v0.2.1");
    expect(git(w, "show", "main:CHANGELOG.md")).toMatch(/## \[0\.3\.0\][\s\S]*## \[0\.2\.1\][\s\S]*A crash on start is fixed[\s\S]*## \[0\.2\.0\]/);
    expect(git(w, "log", "-1", "--format=%s", "main")).toBe("changelog: v0.2.1 from release/0.2");
    expect(JSON.parse(git(w, "show", "main:package.json")).version).toBe("0.3.0");
  }, 90_000);
});
