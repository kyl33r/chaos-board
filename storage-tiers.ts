// How dangerous each kind of cleanup item is: the one table the scan, the Apply and both pages read.
//
// Trivial: regenerable; the cleanup page ticks it by default. Careful: restorable or held elsewhere; unticked until the
// owner ticks it. Dangerous: it holds work nothing else has; unticked, and only the owner's session removes it, after
// its recovery card is shown. `how` says who can clean it: Apply under the owner's word, the owner's session, or only a
// terminal (the board never deletes it). `safe` is why it is (or isn't) safe; `restore` is what Restore brings back.

export type Tier = "trivial" | "careful" | "dangerous";
export type How = "apply" | "owner" | "terminal";
export type ItemKind =
  | "cache" | "fq-job" | "scratch" | "node-modules"
  | "fq-cache" | "fq-lane" | "archive" | "worktree-pushed" | "scratch-clone" | "cache-human"
  | "worktree-work" | "clone-work" | "scratch-work" | "archive-work" | "fq-work" | "unknown";

export interface TierRule { kind: ItemKind; tier: Tier; how: How; what: string; safe: string; restore: string }

export const TIER_ORDER: Tier[] = ["trivial", "careful", "dangerous"];

export const CLEANUP_TIERS: Record<ItemKind, TierRule> = {
  "cache": { kind: "cache", tier: "trivial", how: "apply", what: "tool cache", safe: "the tool rebuilds it on the next install or build", restore: "nothing to bring back: the tool downloads it again" },
  "fq-job": { kind: "fq-job", tier: "trivial", how: "apply", what: "finished fleetq job folder", safe: "a finished job's scratch folder; fleetq keeps the job's logs and result", restore: "nothing to bring back: the next job makes a fresh folder" },
  "scratch": { kind: "scratch", tier: "trivial", how: "apply", what: "CI scratch", safe: "build output with no git work in it", restore: "nothing to bring back: the next CI run rebuilds it" },
  "node-modules": { kind: "node-modules", tier: "trivial", how: "apply", what: "node_modules of an idle worktree", safe: "installed packages; the worktree's lock file reinstalls them", restore: "run the install in the worktree (bun install, npm ci, pnpm install or yarn, by its lock file)" },
  "fq-cache": { kind: "fq-cache", tier: "careful", how: "apply", what: "fleetq repository cache", safe: "a clone fleetq keeps for jobs; fleetq refuses it if its refs or stash hold unpushed work", restore: "fleetq clones it again for the next job that needs it" },
  "fq-lane": { kind: "fq-lane", tier: "careful", how: "apply", what: "idle fleetq lane", safe: "fleetq archives the lane (its HEAD and changes) before it removes the folder", restore: "fleetq restore <lane> unpacks its archive" },
  "archive": { kind: "archive", tier: "careful", how: "apply", what: "older fleetq archive", safe: "an older archive of a lane; the lane's current archive stays", restore: "nothing: an older archive is deleted for good; the current one restores the lane" },
  "worktree-pushed": { kind: "worktree-pushed", tier: "careful", how: "apply", what: "git worktree, clean and pushed", safe: "no changes, no untracked files, every commit on a remote, nothing running in it", restore: "chaos storage restore <path> --apply adds the worktree again at its branch" },
  "scratch-clone": { kind: "scratch-clone", tier: "careful", how: "apply", what: "stale scratch clone", safe: "a CI clone whose commits are all on a remote, with no changes", restore: "clone it again: every commit is on the remote" },
  "cache-human": { kind: "cache-human", tier: "careful", how: "terminal", what: "cache that needs a choice", safe: "regenerable, but it needs a choice or a quit app first", restore: "the app downloads it again" },
  "worktree-work": { kind: "worktree-work", tier: "dangerous", how: "owner", what: "git worktree with unique work", safe: "holds unpushed commits, uncommitted changes or untracked files nothing else has", restore: "chaos storage restore <path> --apply: its card's bundle of unpushed commits, patch of changes and untracked files (ignored files are named, not kept)" },
  "clone-work": { kind: "clone-work", tier: "dangerous", how: "terminal", what: "git clone with unique work", safe: "a whole repository with work on no remote; the board removes worktrees only", restore: "none from the board: push it first, or remove it yourself" },
  "scratch-work": { kind: "scratch-work", tier: "dangerous", how: "terminal", what: "CI scratch with unique work", safe: "a CI folder with unpushed or uncommitted git work", restore: "none from the board: push it first" },
  "archive-work": { kind: "archive-work", tier: "dangerous", how: "terminal", what: "fleetq archive holding work", safe: "a lane's current archive or one holding work: the only copy, never purged", restore: "fleetq restore <lane> needs it: it stays" },
  "fq-work": { kind: "fq-work", tier: "dangerous", how: "terminal", what: "fleetq workspace holding work", safe: "fleetq or its recovery card found work in it nothing else has", restore: "none from the board: push or commit it first" },
  "unknown": { kind: "unknown", tier: "dangerous", how: "terminal", what: "large folder, owner unknown", safe: "nothing on the board knows what it is", restore: "none: the board never deletes it" },
};

export const tierOf = (kind: ItemKind): TierRule => CLEANUP_TIERS[kind];
/** A fleetq workspace's kind of item, by fleetq's own kind name. */
export const fqKind = (k: string): ItemKind => (k === "job" ? "fq-job" : k === "cache" ? "fq-cache" : "fq-lane");
