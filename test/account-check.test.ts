// scripts/hooks/account-check (docs/ops.md, "One account per repo"): a push that would authenticate as
// another account than git config chaos.account is refused, for SSH and HTTPS remotes. Fake ssh and gh
// stand in for GitHub.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const dir = mkdtempSync(`${tmpdir()}/chaos-acct-`);
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const bin = `${dir}/bin`, repo = `${dir}/repo`;
mkdirSync(bin); mkdirSync(repo);
const tool = (name: string, body: string) => { writeFileSync(`${bin}/${name}`, `#!/bin/sh\n${body}\n`); chmodSync(`${bin}/${name}`, 0o755); };
// GitHub answers ssh -T on stderr and exits 1; the alias decides the account
tool("ssh", 'for a; do h=$a; done; case "$h" in *github-alpha*) echo "Hi alpha! You have successfully authenticated." >&2;; *) echo "Hi beta! You have successfully authenticated." >&2;; esac; exit 1');
tool("gh", 'echo "$FAKE_GH_LOGIN"');
const sh = (args: string[], env: Record<string, string> = {}) => Bun.spawnSync(["git", ...args], { cwd: repo, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env } });
sh(["init", "-q"]);
const check = (url: string, env: Record<string, string> = {}) => {
  const p = Bun.spawnSync(["sh", `${import.meta.dir}/../scripts/hooks/account-check`, url], { cwd: repo, env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env } });
  return { code: p.exitCode, err: p.stderr.toString() };
};

test("unset chaos.account: nothing is checked", () => {
  expect(check("git@github-beta:org/app.git").code).toBe(0);
});

test("an SSH remote pushes as its key's account; the wrong alias is refused with the fix", () => {
  sh(["config", "chaos.account", "alpha"]);
  expect(check("git@github-alpha:org/app.git").code).toBe(0);
  expect(check("ssh://git@github-alpha/org/app.git").code).toBe(0);
  const bad = check("git@github-beta:org/app.git");
  expect(bad.code).toBe(1);
  expect(bad.err).toContain("would go out as 'beta', and this repo pushes as 'alpha'");
});

test("an HTTPS remote goes by gh's active account, so a switch by another session is caught", () => {
  sh(["config", "chaos.account", "alpha"]);
  expect(check("https://github.com/org/app.git", { FAKE_GH_LOGIN: "alpha" }).code).toBe(0);
  const flipped = check("https://github.com/org/app.git", { FAKE_GH_LOGIN: "beta" });
  expect(flipped.code).toBe(1);
  expect(flipped.err).toContain("an SSH remote bound to alpha's key");
});
