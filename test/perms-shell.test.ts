// Reading a Bash line for the [external] rules: the strict reader only passes one plain command (only its
// result can be allowed); the loose reader finds every command a line might run (deny and ask see it).
import { describe, expect, test } from "bun:test";
import { denySegments, matchArgv, normalizeGit, plainWords, readPush } from "../perms-shell";

describe("plainWords: one plain command or nothing", () => {
  test("words and quotes without $ pass", () => {
    expect(plainWords("git push origin HEAD:main")).toEqual(["git", "push", "origin", "HEAD:main"]);
    expect(plainWords(`git commit -m 'a b' -m "c d"`)).toEqual(["git", "commit", "-m", "a b", "-m", "c d"]);
  });
  test.each([
    "cd x && git push", "a | b", "a; b", "a & b", "git push origin $(git branch --show-current)", "echo `id`",
    "ls *", "ls ~/x", `echo "$HOME"`, "a > f", "a < f", "(a)", "echo 'open", "a\\ b", "git push #x", "echo {a,b}", "a\nb",
  ])("refuses %p", (c) => expect(plainWords(c)).toBeNull());
});

describe("denySegments: every command a line might run", () => {
  const segs = (c: string) => denySegments(c).map((s) => s.join(" "));
  test("splits operators, drops env prefixes and wrappers", () => {
    expect(segs("echo hi && gh auth switch")).toEqual(["echo hi", "gh auth switch"]);
    expect(segs("A=1 B=2 sudo -E git push x")).toEqual(["git push x"]);
    expect(segs("ls | xargs -0 rm -rf /")).toEqual(["ls", "rm -rf /"]);
    expect(segs("x=$(gh auth switch)")).toContain("gh auth switch");
  });
  test("reads inside sh -c and eval", () => {
    expect(segs("bash -c 'gh auth switch'")).toContain("gh auth switch");
    expect(segs(`zsh -lc "echo a && git push -f"`)).toContain("git push -f");
    expect(segs(`eval "gh auth switch"`)).toContain("gh auth switch");
  });
  test("git global options are normalized away, so -C can't hide a push", () => {
    expect(segs("git -C /tmp/x -c a=b push --force")).toEqual(["git push --force"]);
  });
});

describe("matchArgv", () => {
  test("* one word, ** any words, x* a prefix", () => {
    expect(matchArgv(["git", "push", "**", "--force*", "**"], ["git", "push", "origin", "--force-with-lease"])).toBe(true);
    expect(matchArgv(["git", "push", "**", "--no-verify", "**"], ["git", "push", "--no-verify", "origin", "HEAD:main"])).toBe(true);
    expect(matchArgv(["gh", "auth", "switch", "**"], ["gh", "auth", "switch"])).toBe(true);
    expect(matchArgv(["git", "push", "*"], ["git", "push"])).toBe(false);
    expect(matchArgv(["git", "push", "origin", "HEAD:main"], ["git", "push", "origin", "HEAD:main", "--force"])).toBe(false);
  });
  test("normalizeGit reports -C dirs and other options", () => {
    expect(normalizeGit(["git", "-C", "a", "-C", "b", "push"])).toEqual({ argv: ["git", "push"], dirs: ["a", "b"], other: [] });
    expect(normalizeGit(["git", "-c", "alias.p=push -f", "p"]).other).toEqual(["-c alias.p=push -f"]);
  });
});

describe("readPush: what a push can never be approved for", () => {
  const never = (c: string) => readPush(c.split(" "))?.never ?? null;
  test.each(["git push -f origin HEAD:main", "git push -fu origin HEAD:main", "git push --force origin main", "git push --force-with-lease origin main",
    "git push origin +HEAD:main", "git push origin :main", "git push -d origin main", "git push --delete origin main", "git push --mirror origin",
    "git push --all origin", "git push --no-verify origin HEAD:main", "git push origin HEAD:main --force"])("%p", (c) => expect(never(c)).not.toBeNull());
  test("a plain push is readable", () => {
    expect(readPush(["git", "push", "-u", "origin", "HEAD:main"])).toEqual({ remote: "origin", refspecs: ["HEAD:main"], never: null });
  });
});
