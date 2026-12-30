#!/usr/bin/env bun
// Secret scan of the tracked tree, for when gitleaks/trufflehog aren't installed: the same token
// patterns the prompt redaction uses, plus a high-entropy check on long runs. Prints file:line and the
// rule, never the matched text. Exit 1 on any finding.
import { readFileSync } from "node:fs";
import { redact } from "../prompt";

// Usage: bun scripts/secret-scan.ts [dir]   (default: the tracked files of this repo; with dir: every file under it)
const base = process.argv[2] ?? `${import.meta.dir}/..`;
const list = process.argv[2]
  ? Bun.spawnSync(["find", ".", "-type", "f"], { cwd: base }).stdout.toString().split("\n").map((f) => f.replace(/^\.\//, ""))
  : Bun.spawnSync(["git", "ls-files"], { cwd: base }).stdout.toString().split("\n");
const files = list.filter((f) => f && !/\.(png|jpg|ico|woff2?)$/.test(f));
const entropy = (s: string) => { const m = new Map<string, number>(); for (const c of s) m.set(c, (m.get(c) ?? 0) + 1); return [...m.values()].reduce((e, n) => e - (n / s.length) * Math.log2(n / s.length), 0); };
let found = 0;
for (const f of files) {
  readFileSync(`${base}/${f}`, "utf8").split("\n").forEach((raw, n) => {
    // Test files hold synthetic token shapes on purpose (the refusal tests); only real-looking ones matter.
    if (f.startsWith("test/")) return;
    // The lockfile's package checksums (npm's public sha512 integrity values) are hashes, not secrets.
    const line = f === "bun.lock" ? raw.replace(/"sha512-[A-Za-z0-9+/]+={0,2}"/g, '""') : raw;
    if (redact(line) !== line) { console.log(`${f}:${n + 1} token pattern`); found++; return; }
    for (const run of line.replace(/\bhttps?:\/\/\S+/g, "").match(/[A-Za-z0-9+/_=-]{32,}/g) ?? []) // URLs aren't secrets
      if (entropy(run) > 4.3 && /\d/.test(run) && /[A-Z]/.test(run) && /[a-z]/.test(run)) { console.log(`${f}:${n + 1} high-entropy run (${run.length} chars)`); found++; }
  });
}
console.log(`${files.length} files scanned, ${found} finding${found === 1 ? "" : "s"}`);
process.exit(found ? 1 : 0);
