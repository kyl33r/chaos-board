// Grant kinds (docs/grants.md, "Kinds and aliases"): the words a grant's --kinds takes, per domain and resource, with
// the aliases people type for them (caches:brew is caches:homebrew) and a did-you-mean for a typo. One table, read by
// `chaos grant kinds`, by the new grammar and by the old commands, so `resources storage grant … --kinds caches:brew`
// and `chaos grant resources storage … --kinds brew` both land on caches:homebrew.
import { BoardError } from "./store";

/** What a cleanup grant can let agents remove (storage-grants.ts). */
export const CLEAN_KINDS = ["fleetq-workspaces", "fleetq-archives", "ci-scratch"] as const;
/** The cache classes the board runs with the tool's own command (storage-caches.ts); a grant can name each. */
export const CACHE_KINDS = ["caches:npm", "caches:npx", "caches:pnpm", "caches:yarn", "caches:bun", "caches:uv", "caches:gradle", "caches:homebrew", "caches:go", "caches:pip", "caches:cargo", "caches:docker", "caches:xcode", "caches:simulator"] as const;

export interface KindSpec {
  /** The canonical words, in the order help lists them. */
  kinds: readonly string[];
  /** A word that stands for several kinds (caches: every cache class). */
  groups: Record<string, readonly string[]>;
  /** Other words for one kind. */
  aliases: Record<string, string>;
}

const CACHE_ALIASES: Record<string, string> = {
  brew: "caches:homebrew", "caches:brew": "caches:homebrew",
  sim: "caches:simulator", "caches:sim": "caches:simulator", simulators: "caches:simulator", "caches:simulators": "caches:simulator", "caches:coresimulator": "caches:simulator",
  rust: "caches:cargo", "caches:rust": "caches:cargo",
  golang: "caches:go", "caches:golang": "caches:go",
  python: "caches:pip", "caches:python": "caches:pip", pip3: "caches:pip", "caches:pip3": "caches:pip",
  "caches:deriveddata": "caches:xcode", deriveddata: "caches:xcode",
  gradlew: "caches:gradle",
};
// Every cache class by its bare name too: npm is caches:npm.
for (const k of CACHE_KINDS) CACHE_ALIASES[k.slice("caches:".length)] = k;

export const STORAGE_KINDS: KindSpec = {
  kinds: [...CLEAN_KINDS, ...CACHE_KINDS],
  groups: { caches: CACHE_KINDS, "caches:*": CACHE_KINDS, "caches:all": CACHE_KINDS },
  aliases: { ...CACHE_ALIASES, workspaces: "fleetq-workspaces", "fleetq-workspace": "fleetq-workspaces", archives: "fleetq-archives", "fleetq-archive": "fleetq-archives", scratch: "ci-scratch", ci: "ci-scratch" },
};

const lev = (a: string, b: string) => {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
};

/** The closest words a spec knows to a typo (canonical names, groups and aliases), nearest first; none when nothing is close. */
export function suggest(spec: Pick<KindSpec, "kinds"> & Partial<KindSpec>, word: string, max = 3): string[] {
  const w = word.toLowerCase();
  const names = [...spec.kinds, ...Object.keys(spec.groups ?? {}).filter((g) => !g.includes("*") && !g.endsWith(":all")), ...Object.keys(spec.aliases ?? {})];
  // Edit distance first; a name the typed word begins (storag → storage) counts as one edit.
  const scored = names.map((n) => ({ n, d: Math.min(lev(w, n), n.startsWith(w) ? 1 : Infinity) })).filter((x) => x.d <= Math.max(2, Math.floor(w.length / 3)));
  const out: string[] = [];
  for (const x of scored.sort((a, b) => a.d - b.d || a.n.length - b.n.length)) {
    const canon = spec.aliases?.[x.n] ?? x.n;
    if (!out.includes(canon)) out.push(canon);
  }
  return out.slice(0, max);
}

export interface Resolved { kinds: string[]; aliased: { typed: string; kind: string }[] }

/**
 * The canonical kinds for what was typed: aliases resolved, groups expanded, duplicates dropped, sorted. A word the
 * spec doesn't know is refused, naming the nearest kinds and the line that lists them all.
 */
export function resolveKinds(spec: KindSpec, typed: readonly string[], where: { label: string; path: string; never?: Record<string, string> }): Resolved {
  const kinds = new Set<string>(), aliased: Resolved["aliased"] = [], bad: string[] = [];
  for (const raw of typed.flatMap((t) => String(t).split(",")).map((t) => t.trim()).filter(Boolean)) {
    const w = raw.toLowerCase();
    if (where.never?.[w]) throw new BoardError(`not a ${where.label} kind: ${raw}: ${where.never[w]}`, "invalid", `chaos grant kinds ${where.path} lists every kind and its aliases`);
    if (spec.groups[w]) { for (const k of spec.groups[w]) kinds.add(k); continue; }
    if (spec.kinds.includes(w)) { kinds.add(w); continue; }
    const a = spec.aliases[w];
    if (a) { kinds.add(a); aliased.push({ typed: raw, kind: a }); continue; }
    bad.push(raw);
  }
  if (bad.length) {
    const hints = bad.map((b) => { const s = suggest(spec, b); return s.length ? `${b} (did you mean ${s.join(" or ")}?)` : b; });
    throw new BoardError(`not a ${where.label} kind: ${hints.join(", ")}`, "invalid", `chaos grant kinds ${where.path} lists every kind and its aliases`);
  }
  return { kinds: [...kinds].sort(), aliased };
}

/** Kind lines for help: each canonical kind with the aliases that reach it, then the groups. */
export function kindLines(spec: KindSpec): string[] {
  const byKind = new Map<string, string[]>();
  for (const [a, k] of Object.entries(spec.aliases)) (byKind.get(k) ?? byKind.set(k, []).get(k)!).push(a);
  const w = Math.max(...spec.kinds.map((k) => k.length));
  return [
    ...spec.kinds.map((k) => `  ${k.padEnd(w)}${byKind.get(k)?.length ? `  also: ${byKind.get(k)!.sort().join(", ")}` : ""}`),
    ...Object.entries(spec.groups).filter(([g]) => !g.includes("*") && !g.endsWith(":all")).map(([g, ks]) => `  ${g.padEnd(w)}  all of: ${ks.join(", ")}`),
  ];
}

/** What a cleanup grant covers when it names no kinds: every cache class and every removal kind (never a git worktree). */
export const SAFE_STORAGE_KINDS: readonly string[] = [...CLEAN_KINDS, ...CACHE_KINDS];

/** How the storage resource names itself in errors, and the words it never takes (a grant never covers a git worktree). */
export const STORAGE_WHERE = { label: "cleanup", path: "resources storage", never: { worktree: "git worktrees and clones are never covered", worktrees: "git worktrees and clones are never covered", clones: "git worktrees and clones are never covered" } };
