// Code forges (docs/merge-train.md): the one module that talks to GitHub (gh) and GitLab (glab) about pull and merge
// requests, for the merge train and the step poller. Each provider answers the same four questions in the same
// shape: what state a request is in (head, target, mergeable, how far behind, its checks), what its patch is
// (to tell a rebase that changed nothing from one that did), a server-side rebase, and a merge pinned to a head.
// Nothing here pushes: a rebase is the forge's own, and a merge names the head it expects, so a push in between
// fails the merge instead of merging what nobody checked. The CLIs keep their own logins; no token passes here.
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
  /** Commits on the target the head doesn't have; null when the forge didn't say. */
  behind: number | null;
  checks: Check[];
  merged_sha: string | null;
}
export interface Provider {
  id: ProviderId;
  view(repo: string, n: number): Promise<PrState>;
  /** A digest of the change from the merge base of `base` and `head` to `head`, ignoring hunk positions (like git patch-id). */
  patchId(repo: string, base: string, head: string): Promise<string>;
  /** Ask the forge to rebase the request onto its target, server-side. */
  rebase(repo: string, n: number): Promise<void>;
  /** Merge, pinned: the forge refuses when the head is no longer `head`. */
  merge(repo: string, n: number, head: string, method: Method): Promise<{ sha: string | null }>;
  /** Requests left before the forge's rate limit, and seconds to its reset; null when the forge doesn't say. */
  budget?(): Promise<{ remaining: number; reset_s: number } | null>;
}

export interface Out { code: number; out: string; err: string }
export type Runner = (argv: string[]) => Promise<Out>;
export const realRunner: Runner = async (argv) => {
  const p = Bun.spawn(argv, { stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const t = setTimeout(() => p.kill(), 60_000);
  try {
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, out, err };
  } finally { clearTimeout(t); }
};

/** A forge refused for its rate limit: the poller waits `retry_s` before it asks that forge again. */
export class RateLimited extends Error {
  constructor(public provider: ProviderId, public retry_s: number) { super(`${provider} rate limit: retry in ${retry_s}s`); }
}
const RATE = /rate limit|secondary rate|429|too many requests/i;

async function json(run: Runner, id: ProviderId, argv: string[]): Promise<any> {
  const r = await run(argv);
  if (r.code !== 0) {
    if (RATE.test(r.err) || RATE.test(r.out)) throw new RateLimited(id, Number(/retry[- ]after:?\s*(\d+)/i.exec(r.err)?.[1] ?? 60));
    throw new Error(`${argv.slice(0, 3).join(" ")} failed: ${(r.err || r.out).trim().split("\n")[0]?.slice(0, 200) || `exit ${r.code}`}`);
  }
  try { return JSON.parse(r.out); } catch { throw new Error(`${argv.slice(0, 3).join(" ")}: the answer wasn't JSON`); }
}

/** One file's change, without positions: its paths, then only the changed lines. Sorted by path, so order doesn't count. */
export function patchDigest(files: { path: string; change: string; patch: string }[]): string {
  const norm = files.map((f) => `${f.path}\t${f.change}\n${f.patch.split("\n").filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---) /.test(l)).join("\n")}`).sort();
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

export function github(run: Runner = realRunner): Provider {
  const id = "github" as const;
  return {
    id,
    async view(repo, n) {
      const v = await json(run, id, ["gh", "pr", "view", String(n), "--repo", repo, "--json", "url,state,headRefOid,baseRefName,mergeable,statusCheckRollup,mergeCommit"]);
      let behind: number | null = null;
      if (v.state === "OPEN") {
        try { behind = Number((await json(run, id, ["gh", "api", `repos/${repo}/compare/${v.baseRefName}...${v.headRefOid}`])).behind_by ?? NaN); } catch (e) { if (e instanceof RateLimited) throw e; }
        if (Number.isNaN(behind)) behind = null;
      }
      const m = String(v.mergeable ?? "UNKNOWN").toUpperCase();
      return {
        url: v.url, state: v.state === "MERGED" ? "merged" : v.state === "CLOSED" ? "closed" : "open", head: String(v.headRefOid).toLowerCase(), base: v.baseRefName,
        mergeable: m === "MERGEABLE" ? "yes" : m === "CONFLICTING" ? "no" : "unknown", why: m === "CONFLICTING" ? "it conflicts with its target" : null,
        behind, checks: (v.statusCheckRollup ?? []).map(ghCheck), merged_sha: v.mergeCommit?.oid ?? null,
      };
    },
    async patchId(repo, base, head) {
      const c = await json(run, id, ["gh", "api", `repos/${repo}/compare/${base}...${head}`]);
      return patchDigest((c.files ?? []).map((f: any) => ({ path: `${f.previous_filename ?? f.filename}\t${f.filename}`, change: String(f.status), patch: String(f.patch ?? "") })));
    },
    async rebase(repo, n) {
      const r = await run(["gh", "pr", "update-branch", String(n), "--repo", repo, "--rebase"]);
      if (r.code !== 0) throw RATE.test(r.err) ? new RateLimited(id, 60) : new Error(`gh pr update-branch --rebase failed: ${r.err.trim().split("\n")[0] ?? r.code}`);
    },
    async merge(repo, n, head, method) {
      const r = await run(["gh", "pr", "merge", String(n), "--repo", repo, `--${method}`, "--match-head-commit", head]);
      if (r.code !== 0) throw RATE.test(r.err) ? new RateLimited(id, 60) : new Error(`gh pr merge failed: ${r.err.trim().split("\n")[0] ?? r.code}`);
      return { sha: (await this.view(repo, n)).merged_sha };
    },
    async budget() {
      try {
        const c = (await json(run, id, ["gh", "api", "rate_limit"])).resources?.core;
        return c ? { remaining: Number(c.remaining), reset_s: Math.max(0, Number(c.reset) - Math.floor(Date.now() / 1000)) } : null;
      } catch (e) { if (e instanceof RateLimited) return { remaining: 0, reset_s: e.retry_s }; return null; }
    },
  };
}

// ---- GitLab, through glab ----

const NOT_MERGEABLE: Record<string, string> = {
  conflict: "it conflicts with its target", draft_status: "it is a draft", discussions_not_resolved: "it has unresolved threads",
  not_approved: "it lacks its required approvals", blocked_status: "it is blocked by another merge request", requested_changes: "a reviewer requested changes",
  not_open: "it isn't open", jira_association_missing: "it lacks its issue link", ci_must_pass: "its pipeline must pass first",
};
const glabJob = (j: any): Check => {
  const s = String(j.status);
  return { name: String(j.name), state: s === "success" || s === "skipped" || (s === "failed" && j.allow_failure) ? "pass" : s === "failed" || s === "canceled" ? "fail" : "pending" };
};

export function gitlab(run: Runner = realRunner): Provider {
  const id = "gitlab" as const;
  const p = (repo: string) => `projects/${encodeURIComponent(repo)}`;
  return {
    id,
    async view(repo, n) {
      const v = await json(run, id, ["glab", "api", `${p(repo)}/merge_requests/${n}?include_diverged_commits_count=true`]);
      const pipe = v.head_pipeline;
      const checks: Check[] = [];
      if (pipe?.id) {
        const s = String(pipe.status);
        checks.push({ name: "pipeline", state: s === "success" ? "pass" : s === "failed" || s === "canceled" ? "fail" : "pending" });
        for (const j of await json(run, id, ["glab", "api", `${p(repo)}/pipelines/${pipe.id}/jobs?per_page=100`])) checks.push(glabJob(j));
      }
      const dms = String(v.detailed_merge_status ?? v.merge_status ?? "");
      const behind = typeof v.diverged_commits_count === "number" ? v.diverged_commits_count : dms === "need_rebase" ? 1 : null;
      return {
        url: v.web_url, state: v.state === "merged" ? "merged" : v.state === "opened" ? "open" : "closed", head: String(v.sha).toLowerCase(), base: v.target_branch,
        mergeable: dms === "mergeable" || dms === "can_be_merged" || dms === "need_rebase" ? "yes" : NOT_MERGEABLE[dms] ? "no" : "unknown", why: NOT_MERGEABLE[dms] ?? null,
        behind, checks, merged_sha: v.squash_commit_sha ?? v.merge_commit_sha ?? null,
      };
    },
    async patchId(repo, base, head) {
      const c = await json(run, id, ["glab", "api", `${p(repo)}/repository/compare?from=${encodeURIComponent(base)}&to=${head}&straight=false`]);
      return patchDigest((c.diffs ?? []).map((d: any) => ({ path: `${d.old_path}\t${d.new_path}`, change: d.new_file ? "added" : d.deleted_file ? "removed" : d.renamed_file ? "renamed" : "modified", patch: String(d.diff ?? "") })));
    },
    async rebase(repo, n) { await json(run, id, ["glab", "api", "-X", "PUT", `${p(repo)}/merge_requests/${n}/rebase`]); },
    async merge(repo, n, head, method) {
      const argv = ["glab", "api", "-X", "PUT", `${p(repo)}/merge_requests/${n}/merge`, "-f", `sha=${head}`];
      if (method === "squash") argv.push("-f", "squash=true");
      const v = await json(run, id, argv);
      return { sha: v.squash_commit_sha ?? v.merge_commit_sha ?? null };
    },
  };
}

/** The providers the board uses; tests replace them with stubs. */
export const PROVIDERS: Record<ProviderId, Provider> = { github: github(), gitlab: gitlab() };
export const isProvider = (s: unknown): s is ProviderId => s === "github" || s === "gitlab";
