// Code forges (docs/merge-train.md): the one module that talks to GitHub (gh) and GitLab (glab) about pull and merge
// requests, for the merge train and the step poller. Each provider answers the same questions in the same shape:
// what state a request is in (head, target, mergeable, how far behind, its checks), what its patch is (to tell a
// rebase that changed nothing from one that did), a server-side rebase, and a merge pinned to a head. Nothing here
// pushes: a rebase is the forge's own, and a merge names the head it expects, so a push in between fails the merge
// instead of merging what nobody checked. The CLIs keep their own logins; no token passes here.
import { createHash } from "node:crypto";

export type ProviderId = "github" | "gitlab";
export type Method = "merge" | "squash" | "rebase";
export type CheckState = "pass" | "fail" | "pending";
export interface Check { name: string; state: CheckState }
export interface PrState {
  url: string;
  state: "open" | "merged" | "closed";
  head: string;
  base: string;
  /** yes; no (with why); unknown while the forge is still working it out. */
  mergeable: "yes" | "no" | "unknown";
  why: string | null;
  /** Commits on the target the head doesn't have; null when the forge didn't say (or wasn't asked). */
  behind: number | null;
  checks: Check[];
  merged_sha: string | null;
}
/** Where a request lives: its repo path, and the forge host when it isn't the CLI's default (GitLab only). */
export interface Where { repo: string; host?: string | null }
export interface Provider {
  id: ProviderId;
  /** `behind: false` skips the extra request that works out how far behind it is (the poller doesn't need it). */
  view(w: Where, n: number, o?: { behind?: boolean }): Promise<PrState>;
  /**
   * A digest of the change from the merge base of `base` and `head` to `head`, ignoring hunk positions (like git
   * patch-id); null when the forge left content out (a large or binary file, a capped file list), so nobody can say.
   */
  patchId(w: Where, base: string, head: string): Promise<string | null>;
  /** Ask the forge to rebase the request onto its target, server-side. */
  rebase(w: Where, n: number): Promise<void>;
  /**
   * Merge, pinned: the forge refuses when the head is no longer `head`. `merged: false` when the forge took the request
   * but didn't merge it yet (a merge queue or a GitLab merge train): the request is still open.
   */
  merge(w: Where, n: number, head: string, method: Method): Promise<{ sha: string | null; merged: boolean }>;
  /** Requests left before the forge's rate limit, and seconds to its reset; null when the forge doesn't say. */
  budget?(): Promise<{ remaining: number; reset_s: number } | null>;
}

export interface Out { code: number; out: string; err: string }
export type Runner = (argv: string[], stdin?: string) => Promise<Out>;
export const realRunner: Runner = async (argv, stdin) => {
  const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: stdin == null ? "ignore" : new Blob([stdin]) });
  const t = setTimeout(() => p.kill(), 120_000);
  try {
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, err };
  } finally { clearTimeout(t); }
};

/** A forge refused for its rate limit: the poller waits `retry_s` before it asks that forge again. */
export class RateLimited extends Error {
  constructor(public provider: ProviderId, public retry_s: number) { super(`${provider} rate limit: retry in ${retry_s}s`); }
}
const RATE = /\bHTTP 429\b|rate limit exceeded|secondary rate limit|too many requests/i;
/**
 * A required check's state when several checks share its name (two workflows with a job of the same name): any
 * failure fails it, then any pending keeps it pending; undefined when no check has that name.
 */
export function checkState(checks: Check[], name: string): CheckState | undefined {
  const states = checks.filter((c) => c.name === name).map((c) => c.state);
  return states.includes("fail") ? "fail" : states.includes("pending") ? "pending" : states.length ? "pass" : undefined;
}
const firstLine = (r: Out) => (r.err || r.out).trim().split("\n")[0]?.slice(0, 200) || `exit ${r.code}`;

async function json(run: Runner, id: ProviderId, argv: string[]): Promise<any> {
  const r = await run(argv);
  if (r.code !== 0) {
    if (RATE.test(r.err) || RATE.test(r.out)) throw new RateLimited(id, 60);
    throw new Error(`${argv.slice(0, 3).join(" ")} failed: ${firstLine(r)}`);
  }
  try { return JSON.parse(r.out); } catch { throw new Error(`${argv.slice(0, 3).join(" ")}: the answer wasn't JSON`); }
}
async function ok(run: Runner, id: ProviderId, argv: string[]) {
  const r = await run(argv);
  if (r.code !== 0) throw RATE.test(r.err) ? new RateLimited(id, 60) : new Error(`${argv.slice(0, 3).join(" ")} failed: ${firstLine(r)}`);
}

/** The files' change, without positions: paths, then only the changed lines, sorted by path. Null when any file's patch is missing. */
export function patchDigest(files: { path: string; change: string; patch: string | null }[]): string | null {
  if (files.some((f) => f.patch == null)) return null;
  const norm = files.map((f) => `${f.path}\t${f.change}\n${f.patch!.split("\n").filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---) /.test(l)).join("\n")}`).sort();
  return createHash("sha256").update(norm.join("\n\0\n")).digest("hex");
}

// ---- GitHub, through gh ----

const ghCheck = (c: any): Check => {
  const name = String(c.name ?? c.context ?? "?");
  if (c.__typename === "StatusContext" || c.context) {
    const s = String(c.state ?? "").toUpperCase();
    return { name, state: s === "SUCCESS" ? "pass" : s === "PENDING" || s === "EXPECTED" ? "pending" : "fail" };
  }
  if (String(c.status ?? "").toUpperCase() !== "COMPLETED") return { name, state: "pending" };
  const k = String(c.conclusion ?? "").toUpperCase();
  return { name, state: k === "SUCCESS" || k === "SKIPPED" || k === "NEUTRAL" ? "pass" : "fail" };
};
/** GitHub's compare lists at most 300 files; a list that long may be cut. */
const GH_FILES_CAP = 300;

export function github(run: Runner = realRunner): Provider {
  const id = "github" as const;
  const view: Provider["view"] = async ({ repo }, n, o = {}) => {
    const v = await json(run, id, ["gh", "pr", "view", String(n), "--repo", repo, "--json", "url,state,headRefOid,baseRefName,mergeable,statusCheckRollup,mergeCommit"]);
    let behind: number | null = null;
    if (v.state === "OPEN" && o.behind !== false) {
      const b = Number((await json(run, id, ["gh", "api", `repos/${repo}/compare/${v.baseRefName}...${v.headRefOid}`])).behind_by);
      behind = Number.isFinite(b) ? b : null;
    }
    const m = String(v.mergeable ?? "UNKNOWN").toUpperCase();
    return {
      url: v.url, state: v.state === "MERGED" ? "merged" : v.state === "CLOSED" ? "closed" : "open", head: String(v.headRefOid).toLowerCase(), base: v.baseRefName,
      mergeable: m === "MERGEABLE" ? "yes" : m === "CONFLICTING" ? "no" : "unknown", why: m === "CONFLICTING" ? "it conflicts with its target" : null,
      behind, checks: (v.statusCheckRollup ?? []).map(ghCheck), merged_sha: v.mergeCommit?.oid ?? null,
    };
  };
  return {
    id, view,
    async patchId({ repo }, base, head) {
      const c = await json(run, id, ["gh", "api", `repos/${repo}/compare/${base}...${head}`]);
      const files: any[] = c.files ?? [];
      if (files.length >= GH_FILES_CAP) return null;
      // A file without a patch is large or binary (or a bare rename): GitHub left its content out, so nobody can say.
      return patchDigest(files.map((f) => ({ path: `${f.previous_filename ?? f.filename}\t${f.filename}`, change: String(f.status), patch: f.patch ?? null })));
    },
    rebase: ({ repo }, n) => ok(run, id, ["gh", "pr", "update-branch", String(n), "--repo", repo, "--rebase"]),
    async merge(w, n, head, method) {
      await ok(run, id, ["gh", "pr", "merge", String(n), "--repo", w.repo, `--${method}`, "--match-head-commit", head]);
      // The command succeeded; a failed read of its commit afterwards must not turn it into a failure. A request still
      // open was queued (a merge queue), not merged.
      try { const v = await view(w, n, { behind: false }); return { sha: v.merged_sha, merged: v.state === "merged" }; } catch { return { sha: null, merged: true }; }
    },
    async budget() {
      try {
        const r = (await json(run, id, ["gh", "api", "rate_limit"])).resources ?? {};
        // gh pr view spends GraphQL, the compare spends core: the lower of the two is what's left.
        const left = [r.core, r.graphql].filter(Boolean).map((x: any) => ({ remaining: Number(x.remaining), reset_s: Math.max(0, Number(x.reset) - Math.floor(Date.now() / 1000)) }));
        return left.length ? left.reduce((a, b) => (b.remaining < a.remaining ? b : a)) : null;
      } catch (e) { return e instanceof RateLimited ? { remaining: 0, reset_s: e.retry_s } : null; }
    },
  };
}

// ---- GitLab, through glab ----

const NOT_MERGEABLE: Record<string, string> = {
  conflict: "it conflicts with its target", draft_status: "it is a draft", discussions_not_resolved: "it has unresolved threads",
  not_approved: "it lacks its required approvals", blocked_status: "it is blocked by another merge request", requested_changes: "a reviewer requested changes",
  not_open: "it isn't open", jira_association_missing: "it lacks its issue link",
};
const glabJob = (j: any): Check => {
  const s = String(j.status);
  return { name: String(j.name), state: s === "success" || s === "skipped" || (s === "failed" && j.allow_failure) ? "pass" : s === "failed" || s === "canceled" ? "fail" : "pending" };
};

export function gitlab(run: Runner = realRunner): Provider {
  const id = "gitlab" as const;
  const p = (repo: string) => `projects/${encodeURIComponent(repo)}`;
  const api = (w: Where, ...rest: string[]) => ["glab", "api", ...(w.host ? ["--hostname", w.host] : []), ...rest];
  return {
    id,
    async view(w, n) {
      const v = await json(run, id, api(w, `${p(w.repo)}/merge_requests/${n}?include_diverged_commits_count=true`));
      const pipe = v.head_pipeline;
      const checks: Check[] = [];
      if (pipe?.id) {
        const s = String(pipe.status);
        checks.push({ name: "pipeline", state: s === "success" ? "pass" : s === "failed" || s === "canceled" ? "fail" : "pending" });
        for (const j of await json(run, id, api(w, `${p(w.repo)}/pipelines/${pipe.id}/jobs?per_page=100`))) checks.push(glabJob(j));
      }
      // ci_must_pass, ci_still_running, checking, preparing: GitLab is still deciding, which the checks answer anyway.
      const dms = String(v.detailed_merge_status ?? v.merge_status ?? "");
      const behind = typeof v.diverged_commits_count === "number" ? v.diverged_commits_count : dms === "need_rebase" ? 1 : null;
      return {
        url: v.web_url, state: v.state === "merged" ? "merged" : v.state === "opened" ? "open" : "closed", head: String(v.sha).toLowerCase(), base: v.target_branch,
        mergeable: dms === "mergeable" || dms === "can_be_merged" || dms === "need_rebase" ? "yes" : NOT_MERGEABLE[dms] ? "no" : "unknown", why: NOT_MERGEABLE[dms] ?? null,
        behind, checks, merged_sha: v.squash_commit_sha ?? v.merge_commit_sha ?? null,
      };
    },
    async patchId(w, base, head) {
      const c = await json(run, id, api(w, `${p(w.repo)}/repository/compare?from=${encodeURIComponent(base)}&to=${head}&straight=false`));
      return patchDigest((c.diffs ?? []).map((d: any) => ({
        path: `${d.old_path}\t${d.new_path}`, change: d.new_file ? "added" : d.deleted_file ? "removed" : d.renamed_file ? "renamed" : "modified",
        patch: d.too_large || d.collapsed || !d.diff ? null : String(d.diff),
      })));
    },
    async rebase(w, n) { await json(run, id, api(w, "-X", "PUT", `${p(w.repo)}/merge_requests/${n}/rebase`)); },
    async merge(w, n, head, method) {
      const argv = api(w, "-X", "PUT", `${p(w.repo)}/merge_requests/${n}/merge`, "-f", `sha=${head}`);
      if (method === "squash") argv.push("-f", "squash=true");
      const v = await json(run, id, argv);
      return { sha: v.squash_commit_sha ?? v.merge_commit_sha ?? null, merged: v.state !== "opened" };
    },
  };
}

/** The providers the board uses; tests replace them with stubs. */
export const PROVIDERS: Record<ProviderId, Provider> = { github: github(), gitlab: gitlab() };
export const isProvider = (s: unknown): s is ProviderId => s === "github" || s === "gitlab";
/** How a request is named in lines: owner/repo#12 on GitHub, group/project!7 on GitLab. */
export const refOf = (e: { provider: ProviderId; repo: string; number: number }) => `${e.repo}${e.provider === "gitlab" ? "!" : "#"}${e.number}`;
