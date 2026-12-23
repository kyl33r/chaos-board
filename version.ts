// The code version: a hash of the board's own source (the .ts beside this file, filter/ and public/),
// so a running server can be told apart from the working tree. serve records it at start and
// /api/health returns it; chaos up restarts a server whose version differs from the files on disk.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

/** The release version (docs/releasing.md): package.json is its one source; a release tag vX.Y.Z matches it. */
export const RELEASE: string = JSON.parse(readFileSync(`${import.meta.dir}/package.json`, "utf8")).version;

/**
 * The store's schema version, separate from the release: raised by one whenever a release changes a table
 * (a new table, column or index), whether store.ts or a module's own ensure() makes it. open() records it in
 * the database file (PRAGMA user_version). Migrations are additive and run on open; there is no downgrade.
 */
export const SCHEMA = 1;

/** "0.2.0 + 4 commits (9fa1c2e)" from `git describe --tags --long --dirty`; the release alone on its own tag. */
export function buildLabel(describe: string | null, release: string): string {
  const m = describe ? /^v?(.+)-(\d+)-g([0-9a-f]+)(-dirty)?$/.exec(describe) : null;
  if (!m) return release;
  const n = Number(m[2]);
  return n === 0 && !m[4] ? m[1] : `${m[1]}${n ? ` + ${n} commit${n === 1 ? "" : "s"}` : ""} (${m[3]}${m[4] ? ", changed files" : ""})`;
}
/** This checkout's `git describe`, or null outside git (an installed copy). */
export const describeHere = (cwd = import.meta.dir) => { const p = spawnSync("git", ["describe", "--tags", "--long", "--dirty", "--match", "v[0-9]*"], { cwd, encoding: "utf8" }); return p.status === 0 ? p.stdout.trim() : null; };

/** "0.2.0 + 4 commits (9fa1c2e) (schema 1, code 1a2b3c4d5e6f)": what `chaos --version` shows. */
export const versionLine = (code = codeVersion(), label = buildLabel(describeHere(), RELEASE)) => `${label} (schema ${SCHEMA}, code ${code})`;

export function codeVersion(root = import.meta.dir): string {
  const h = createHash("sha256");
  const files: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.isDirectory()) walk(`${d}/${e.name}`, `${rel}${e.name}/`);
      else if (/\.(ts|js|css|html)$/.test(e.name)) files.push(`${rel}${e.name}`);
    }
  };
  for (const e of readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)))
    if (e.isFile() && e.name.endsWith(".ts")) files.push(e.name);
  walk(`${root}/filter`, "filter/");
  walk(`${root}/public`, "public/");
  for (const f of files) h.update(f).update("\0").update(readFileSync(`${root}/${f}`)).update("\0");
  return h.digest("hex").slice(0, 12);
}
