// Keeps the repo generic: no terminal surface ids, home paths or email addresses in tracked files,
// plus any words from a private denylist that lives outside the repo (never committed).
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { ROOT } from "./helpers";

// Tracked files plus new, not-ignored files: a generated doc must not slip past the check before it is added.
const files = [
  ...Bun.spawnSync(["git", "ls-files", "-z"], { cwd: ROOT }).stdout.toString().split("\0"),
  ...Bun.spawnSync(["git", "ls-files", "-z", "--others", "--exclude-standard"], { cwd: ROOT }).stdout.toString().split("\0"),
].filter(Boolean);
const texts = files
  .map((f) => ({ f, buf: readFileSync(`${ROOT}/${f}`) }))
  .filter(({ buf }) => !buf.subarray(0, 8000).includes(0)) // skip binary files
  .map(({ f, buf }) => ({ f, lines: buf.toString("utf8").split("\n") }));

function hits(re: RegExp, allow?: RegExp) {
  const out: string[] = [];
  for (const { f, lines } of texts)
    lines.forEach((line, n) => {
      for (const m of line.matchAll(new RegExp(re.source, re.flags.includes("g") ? re.flags : re.flags + "g")))
        if (!allow?.test(m[0])) out.push(`${f}:${n + 1}: ${m[0]}`);
    });
  return out;
}

// Built from parts so this file never matches its own patterns.
const HOME = ["Users", "home"].map((d) => `/${d}/`).join("|");

describe("generic leaks", () => {
  test("tracked files are found", () => expect(files.length).toBeGreaterThan(0));

  test("no cmux surface ids", () => expect(hits(new RegExp("surface" + ":\\d{6,}"))).toEqual([]));

  test("no absolute home paths", () => expect(hits(new RegExp(`(?:${HOME})[A-Za-z][\\w.-]*`))).toEqual([]));

  // A merge-request number names private work; the docs and tests use the !123 placeholder.
  test("no merge-request numbers but the !123 placeholder", () => expect(hits(new RegExp("!" + "\\d{3,}\\b"), /^!123$/)).toEqual([]));

  test("no email addresses", () =>
    expect(hits(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/, /@example\.(?:com|org|net)$/i)).toEqual([]));
});

const DENYLIST = (process.env.CHAOS_DENYLIST ?? process.env.FOCUS_DENYLIST ?? "~/.config/chaos-board/denylist.txt").replace(/^~(?=\/)/, homedir());
const words = existsSync(DENYLIST)
  ? readFileSync(DENYLIST, "utf8").split("\n").map((w) => w.trim()).filter((w) => w && !w.startsWith("#"))
  : null;

describe("private denylist", () => {
  if (!words) {
    console.warn(`denylist: no file at ${process.env.CHAOS_DENYLIST || process.env.FOCUS_DENYLIST ? "CHAOS_DENYLIST" : "the default path"}; skipping the private word check`);
    test.skip(`no denylist at CHAOS_DENYLIST (default ~/.config/chaos-board/denylist.txt); one word per line enables this check`, () => {});
    return;
  }
  test(`no denylisted words (${words.length})`, () => {
    const esc = (w: string) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expect(hits(new RegExp(`\\b(?:${words.map(esc).join("|")})\\b`, "i"))).toEqual([]);
  });
});
