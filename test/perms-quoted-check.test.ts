// The hook reads every part of a line for deny rules, quotes or not. The one exception: `perms hook --dry "<line>"`
// and `perms check "<line>"`, the two board commands that only read the line they are given. Only when the whole
// line is that one plain command; anything outside the quotes, or a substitution inside them, is read as before.
import { describe, expect, test } from "bun:test";
import { decideExternal, type Policy } from "../perms-external";

const rule = { id: "x1", decision: "deny", argv: ["git", "push", "--force*", "**"] } as any;
const policy = (board: Policy["board"] = () => null): Policy => ({ external: [rule], board });
const decide = (cmd: string, p = policy()) => decideExternal(p, cmd, "/");
const SWITCH = "gh auth switch -u alt";

describe("quoted command lines of the two read-only board commands", () => {
  test.each([
    `board perms hook --dry "cd ~/x && ${SWITCH}"`,
    `chaos perms hook --dry "ls; ${SWITCH}" --cwd /tmp/x`,
    `board perms check "ls; ${SWITCH}"`,
    `board perms check 'git push --force origin main; ${SWITCH}'`,
    `/usr/local/bin/board perms check "x && git push --force origin main"`,
  ])("%s is not denied", (cmd) => {
    expect(decide(cmd).decision).toBe("none");
  });

  test.each([
    [`board perms hook --dry "ls" && ${SWITCH}`, "an operator outside the quotes"],
    [`board perms check "ls"; git push --force origin main`, "a second command"],
    [`board perms hook --dry "$(${SWITCH})"`, "a substitution inside double quotes"],
    [`board perms hook --dry "\`${SWITCH}\`"`, "backticks inside double quotes"],
    [`board item note 3 "then; ${SWITCH}"`, "any other board command"],
    [`board perms hook --dry "ls; ${SWITCH}" --json`, "an extra flag"],
    [`board perms allow "ls; ${SWITCH}"`, "a perms command that writes"],
    [`echo board perms check "ls; ${SWITCH}"`, "not a board command at all"],
  ])("%s is still denied (%s)", (cmd) => {
    expect(decide(cmd).decision).toBe("deny");
  });

  test("the owner's [board] rules still decide the board command itself", () => {
    const r = decide(`board perms check "ls; ${SWITCH}"`, policy((line) => (line.startsWith("perms check") ? "ask" : null)));
    expect(r).toMatchObject({ decision: "ask", rule: "board" });
  });
});
