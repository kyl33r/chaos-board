// Versions and releases (docs/releasing.md): package.json is the release's one source and equals the newest
// tag; the database records the schema it was opened with and never lowers it; the release scripts refuse
// a missing version, and the notes come from the changelog section.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { closeDb, open } from "../store";
import { RELEASE, SCHEMA, versionLine } from "../version";

const root = `${import.meta.dir}/..`;
const dir = mkdtempSync(`${tmpdir()}/chaos-version-`);
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const sh = (args: string[]) => {
  const p = Bun.spawnSync(args, { cwd: root, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
};

test("the release is package.json's version, and the line names the schema and the code", () => {
  expect(RELEASE).toBe(JSON.parse(readFileSync(`${root}/package.json`, "utf8")).version);
  expect(versionLine("abc123")).toBe(`${RELEASE} (schema ${SCHEMA}, code abc123)`);
});

test("package.json equals the newest v* tag on this branch (when the clone has tags)", async () => {
  const { newest, str } = await import("../release-plan");
  const n = newest(sh(["git", "tag", "--merged", "HEAD", "--list", "v*"]).out.split("\n").filter(Boolean));
  if (n) expect(RELEASE).toBe(str(n));
});

test("opening a database records the schema, and never lowers a newer one", () => {
  const ver = (path: string) => { const db = open(path); const v = db.query<{ user_version: number }, []>("PRAGMA user_version").get()!.user_version; closeDb(db); return v; };
  expect(ver(`${dir}/a.db`)).toBe(SCHEMA);
  const db = open(`${dir}/b.db`);
  db.exec(`PRAGMA user_version = ${SCHEMA + 5}`);
  closeDb(db);
  expect(ver(`${dir}/b.db`)).toBe(SCHEMA + 5);
});

test("release.sh refuses an unknown flag before touching anything (test/release.test.ts covers the rest)", () => {
  expect(sh(["sh", "scripts/release.sh", "auto", "--bogus"])).toMatchObject({ code: 1, err: expect.stringContaining("unknown flag --bogus") });
});

test("the release notes are the version's changelog section without its heading", () => {
  const r = sh(["sh", "scripts/release-notes.sh", "0.1.0"]);
  expect(r.code).toBe(0);
  expect(r.out.split("\n")[0]).toBe("### Added");
  expect(r.out).toContain("- **The board.**");
  expect(r.out).not.toContain("## [");
  expect(r.out).not.toContain("[0.1.0]:");
  expect(sh(["sh", "scripts/release-notes.sh", "0.0.9"])).toMatchObject({ code: 1, err: expect.stringContaining("no section [0.0.9]") });
});
