// Release planning (docs/releasing.md): versions, the bump a set of changes calls for, changelog fragments,
// and the notes they make. Pure, except the small readers at the end; scripts/release.ts drives git with it,
// and `chaos version next` / `chaos status` read the next version from it.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import type { Command } from "./api";

// ---- versions ----

export interface Version { major: number; minor: number; patch: number; pre: { id: string; n: number } | null }
export function parse(v: string): Version | null {
  const m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([a-z]+)\.(\d+))?$/.exec(v.trim());
  return m ? { major: +m[1], minor: +m[2], patch: +m[3], pre: m[4] ? { id: m[4], n: +m[5] } : null } : null;
}
export const str = (v: Version) => `${v.major}.${v.minor}.${v.patch}${v.pre ? `-${v.pre.id}.${v.pre.n}` : ""}`;
/** Semver order: a pre-release comes before its release. */
export function compare(a: Version, b: Version): number {
  return a.major - b.major || a.minor - b.minor || a.patch - b.patch || (a.pre ? (b.pre ? a.pre.id.localeCompare(b.pre.id) || a.pre.n - b.pre.n : -1) : b.pre ? 1 : 0);
}
export const final = (v: Version): Version => ({ ...v, pre: null });
export type Step = "patch" | "minor" | "major";
export function step(v: Version, s: Step): Version {
  const f = final(v);
  // From a pre-release, its own release is the next step of the kind it was cut for.
  if (v.pre) return f;
  return s === "major" ? { major: f.major + 1, minor: 0, patch: 0, pre: null } : s === "minor" ? { ...f, minor: f.minor + 1, patch: 0 } : { ...f, patch: f.patch + 1 };
}
/** The newest of these tags (vX.Y.Z), optionally only one minor line (for a hotfix branch). */
export function newest(tags: string[], line?: { major: number; minor: number }, finalsOnly = false): Version | null {
  const vs = tags.map(parse).filter((v): v is Version => !!v && (!line || (v.major === line.major && v.minor === line.minor)) && (!finalsOnly || !v.pre));
  return vs.sort(compare).at(-1) ?? null;
}

// ---- changes and the bump they call for ----

export const KINDS = ["breaking", "added", "changed", "removed", "fixed", "security"] as const;
export type Kind = (typeof KINDS)[number];
export const HEADING: Record<Kind, string> = { breaking: "Breaking", added: "Added", changed: "Changed", removed: "Removed", fixed: "Fixed", security: "Security" };

/**
 * The bump a set of change kinds calls for. Before 1.0: breaking, removed, added or changed is a minor;
 * fixed or security alone is a patch. From 1.0: breaking or removed is a major, added or changed a minor,
 * fixed or security a patch. Null: nothing to release.
 */
export function bumpFor(kinds: Set<Kind>, cur: Version): { step: Step; why: string } | null {
  const has = (...k: Kind[]) => k.filter((x) => kinds.has(x));
  const pre1 = cur.major === 0;
  const big = has("breaking", "removed"), mid = has("added", "changed"), small = has("fixed", "security");
  if (big.length) return pre1 ? { step: "minor", why: `${big.join(" and ")} before 1.0: a minor` } : { step: "major", why: `${big.join(" and ")}: a major` };
  if (mid.length) return { step: "minor", why: `${mid.join(" and ")}: a minor` };
  if (small.length) return { step: "patch", why: `${small.join(" and ")} only: a patch` };
  return null;
}

/** The versions an explicit X.Y.Z may be without --force-version: the next patch, minor or major (or their release candidates). */
export function allowedNext(cur: Version): Version[] {
  return (["patch", "minor", "major"] as Step[]).map((s) => step(final(cur), s)).concat(cur.pre ? [final(cur)] : []);
}

// ---- fragments ----

export interface Fragment { file: string; slug: string; kind: Kind; text: string }
const FRAG = /^([a-z0-9][a-z0-9-]*)\.(breaking|added|changed|removed|fixed|security)\.md$/;

/** Every changelog.d/<slug>.<kind>.md, checked: one entry that starts with a bold lead sentence. */
export function readFragments(dir: string): { fragments: Fragment[]; problems: string[] } {
  const fragments: Fragment[] = [], problems: string[] = [];
  if (!existsSync(dir)) return { fragments, problems };
  for (const f of readdirSync(dir).sort()) {
    if (f === "README.md" || f.startsWith(".")) continue;
    const m = FRAG.exec(f);
    if (!m) { problems.push(`changelog.d/${f}: name it <slug>.<kind>.md, kind one of ${KINDS.join(", ")}`); continue; }
    const text = readFileSync(`${dir}/${f}`, "utf8").trim().replace(/^- /, "");
    if (!/^\*\*[^*]+\*\*/.test(text)) problems.push(`changelog.d/${f}: start with one bold lead sentence (**What changed for the person using the board.**)`);
    else fragments.push({ file: f, slug: m[1], kind: m[2] as Kind, text });
  }
  return { fragments, problems };
}

/** Entries still written in the changelog's Unreleased section (it keeps working beside the fragments). */
export function unreleasedEntries(changelog: string): { kind: Kind; text: string }[] {
  const m = /^## \[Unreleased\][^\n]*\n([\s\S]*?)(?=^## \[|^\[[^\]]+\]: |(?![\s\S]))/m.exec(changelog);
  if (!m) return [];
  const body = m[1].replace(/<!--[\s\S]*?-->/g, "");
  const out: { kind: Kind; text: string }[] = [];
  let kind: Kind = "changed";
  for (const block of body.split(/\n(?=### |- )/)) {
    const h = /^### (\w+)/.exec(block.trim());
    if (h) { kind = (KINDS.find((k) => HEADING[k].toLowerCase() === h[1].toLowerCase()) ?? "changed"); continue; }
    const t = block.trim();
    if (t.startsWith("- ")) out.push({ kind: /^- \*\*Breaking:/.test(t) ? "breaking" : kind, text: t.slice(2).replace(/\n\s+/g, "\n  ") });
  }
  return out;
}

/** The notes for a release: each kind under its heading, fragments and Unreleased entries together, and the schema change. */
export function notes(entries: { kind: Kind; text: string }[], schema: { from: number; to: number; note?: string } | null): string {
  const out: string[] = [];
  for (const k of KINDS) {
    const es = entries.filter((e) => e.kind === k);
    if (es.length) out.push(`### ${HEADING[k]}`, ...es.map((e) => `- ${e.text.replace(/\n(?! {2})/g, "\n  ")}`), "");
  }
  if (schema && schema.from !== schema.to) out.push("### Store schema", `- **The store schema goes from ${schema.from} to ${schema.to}.** ${schema.note ?? "Migrations run on open; back up first: chaos backup create."}`, "");
  return out.join("\n").trim();
}

/** The changelog with Unreleased emptied (its entries are in the notes) and the new section under it. */
export function roll(changelog: string, v: string, date: string, body: string, url: string, prev: string | null): string {
  const head = changelog.indexOf("## [Unreleased]");
  if (head < 0) throw new Error("CHANGELOG.md has no ## [Unreleased] section");
  const afterHead = changelog.indexOf("\n", head) + 1;
  const rest = changelog.slice(afterHead);
  const next = rest.search(/^## \[|^\[[^\]]+\]: /m);
  const keepComment = (/<!--[\s\S]*?-->/.exec(next < 0 ? rest : rest.slice(0, next))?.[0] ?? "").trim();
  const tail = next < 0 ? "" : rest.slice(next);
  const links = tail.split("\n").filter((l) => /^\[[^\]]+\]: /.test(l) && !l.startsWith("[Unreleased]: "));
  const sections = tail.split("\n").filter((l) => !/^\[[^\]]+\]: /.test(l)).join("\n").trimEnd();
  const link = prev ? `${url}/compare/v${prev}...v${v}` : `${url}/releases/tag/v${v}`;
  return [changelog.slice(0, afterHead).trimEnd(), "", ...(keepComment ? [keepComment, ""] : []), `## [${v}] - ${date}`, "", body, "", ...(sections ? [sections, ""] : []),
    `[Unreleased]: ${url}/compare/v${v}...HEAD`, `[${v}]: ${link}`, ...links, ""].join("\n");
}

/** A hotfix's section placed among the older versions on another branch's changelog (newest first). */
export function insertSection(changelog: string, v: string, date: string, body: string): string {
  const target = parse(v)!;
  const lines = changelog.split("\n");
  let at = lines.findIndex((l) => { const m = /^## \[([^\]]+)\]/.exec(l); const p = m && parse(m[1]); return !!p && compare(p, target) < 0; });
  if (at < 0) at = lines.findIndex((l) => /^\[[^\]]+\]: /.test(l));
  if (at < 0) at = lines.length;
  lines.splice(at, 0, `## [${v}] - ${date}`, "", body, "");
  return lines.join("\n");
}

// ---- what the board shows ----

/** "0.2.0 (3 unreleased fragments, next: 0.3.0)" from this checkout's fragments and tags. */
export function nextFor(root: string, tags: string[], current: string): { current: string; fragments: number; unreleased: number; next: string | null; why: string; problems: string[] } {
  const { fragments, problems } = readFragments(`${root}/changelog.d`);
  const un = existsSync(`${root}/CHANGELOG.md`) ? unreleasedEntries(readFileSync(`${root}/CHANGELOG.md`, "utf8")) : [];
  const cur = parse(current) ?? parse(newest(tags) ? str(newest(tags)!) : "0.0.0")!;
  const b = bumpFor(new Set([...fragments.map((f) => f.kind), ...un.map((e) => e.kind)]), cur);
  return { current, fragments: fragments.length, unreleased: un.length, next: b ? str(step(cur, b.step)) : null, why: b?.why ?? "nothing unreleased", problems };
}
export const statusLine = (n: ReturnType<typeof nextFor>) =>
  `${n.current} (${n.fragments} unreleased fragment${n.fragments === 1 ? "" : "s"}${n.unreleased ? `, ${n.unreleased} in Unreleased` : ""}, next: ${n.next ?? "none"})`;

/** This checkout's version facts, from its own files and local tags (no network). */
export function here(root = import.meta.dir) {
  const tags = spawnSync("git", ["tag", "--list", "v*"], { cwd: root, encoding: "utf8" }).stdout?.split("\n").filter(Boolean) ?? [];
  const current = JSON.parse(readFileSync(`${root}/package.json`, "utf8")).version as string;
  return nextFor(root, tags, current);
}

export const COMMANDS: Command[] = [
  {
    name: "version.next", tool: "version_next",
    summary: "The next release version and why: from the changelog fragments (changelog.d/<slug>.<kind>.md) and the Unreleased section, by the bump rules in docs/releasing.md. Read-only; local tags only.",
    props: {},
    run: () => { const n = here(); return { ...n, compact: `${statusLine(n)}: ${n.why}${n.problems.length ? `\n${n.problems.join("\n")}` : ""}` }; },
  },
];
export async function handle(): Promise<Response | null> { return null; }
