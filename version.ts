// The code version: a hash of the board's own source (the .ts beside this file, filter/ and public/),
// so a running server can be told apart from the working tree. serve records it at start and
// /api/health returns it; chaos up restarts a server whose version differs from the files on disk.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";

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
