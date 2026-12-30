// The merge train (docs/merge-train.md): a list of pull and merge requests, merged in order under ONE owner approval.
// The owner approves "merge train <name> at <digest>", the digest covering every entry's repo, number, expected
// head, required checks, method and rebase permission, so one typed line covers a batch and any edit to the list
// needs a new one. For each entry the train checks, then merges pinned to the head:
//   open · head unchanged · rebased on its target (or rebased by the forge when the entry allows it and the
//   patch is identical) · mergeable · every required check green → merge --match-head-commit → a ledger row
// It stops at the first entry that fails, with the reason and the owner's line. It never pushes. A dry run checks
// everything and consumes nothing. A stopped run resumes under the approval it already consumed while that
// approval still stands (not revoked, not expired, its row and journal intact) and the list is unchanged.
//
//   chaos train show <name>          the entries, the digest and the approval line
//   chaos train run <name> [--dry-run]
//   chaos train list
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import type { Command } from "./api";
import { BoardError, logEvent, type Ctx } from "./store";
import { nowS } from "./clock";
import { getSetting } from "./settings";
import { opsDir } from "./ops";
import * as ledger from "./decisions";
import { PROVIDERS, RateLimited, checkState, isProvider, refOf, type Method, type PrState, type Provider, type ProviderId, type Where } from "./forge";
import { get, ownerAtTerminalNow, paneOf, whyNot } from "./owner-approvals";

export { refOf };

/** host: a GitLab instance other than glab's default. head: the full 40-hex sha reviewed (a prefix could be ground to match). */
export interface Entry { provider: ProviderId; host: string | null; repo: string; number: number; head: string; checks: string[]; rebase: boolean; method: Method }
export interface Train { name: string; file: string; entries: Entry[]; digest: string; what: string }

const NAME = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const REPO = /^[\w.-]+(\/[\w.-]+)+$/;
const METHODS: Method[] = ["merge", "squash", "rebase"];
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const whereOf = (e: Entry): Where => ({ repo: e.repo, host: e.host });

// ---- the train file ----

export const trainFile = (db: Database, name: string) => `${opsDir(db)}/${name}.train.toml`;

/** The digest the approval names: every field that decides what merges, in order. 32 hex characters (128 bits). */
export function digestOf(entries: Entry[]): string {
  const canon = entries.map((e) => [e.provider, e.host, e.repo, e.number, e.head.toLowerCase(), [...e.checks].sort(), e.rebase, e.method]);
  return createHash("sha256").update(JSON.stringify(canon)).digest("hex").slice(0, 32);
}
export const approvalText = (name: string, digest: string) => `merge train ${name} at ${digest}`;

export function parseTrain(name: string, text: string, file = `${name}.train.toml`): Train {
  const bad = (why: string) => new BoardError(`${file}: ${why}`, "invalid", "docs/merge-train.md lists the fields");
  if (!NAME.test(name)) throw bad(`"${name}" isn't a train name (a-z, 0-9, . _ -, up to 40)`);
  let t: any;
  try { t = Bun.TOML.parse(text); } catch (e) { throw bad(`not valid TOML: ${(e as Error).message}`); }
  if (t.name != null && t.name !== name) throw bad(`name = "${t.name}" but the file is ${name}`);
  const rows: any[] = t.pr ?? t.mr ?? [];
  if (!Array.isArray(rows) || !rows.length) throw bad("no [[pr]] entries");
  if (rows.length > 25) throw bad(`${rows.length} entries: a train holds at most 25`);
  const entries = rows.map((r, i): Entry => {
    const at = `entry ${i + 1}`;
    const provider = r.provider ?? t.provider;
    if (!isProvider(provider)) throw bad(`${at}: provider is github or gitlab`);
    const host = r.host ?? t.host ?? null;
    if (host != null && (provider !== "gitlab" || typeof host !== "string" || !HOST.test(host))) throw bad(`${at}: host is a GitLab host name (only for gitlab entries)`);
    if (typeof r.repo !== "string" || !REPO.test(r.repo)) throw bad(`${at}: repo is owner/name (or group/sub/name)`);
    if (!Number.isInteger(r.number) || r.number < 1) throw bad(`${at}: number is the PR or MR number`);
    if (typeof r.head !== "string" || !/^[0-9a-f]{40}$/i.test(r.head)) throw bad(`${at}: head is the full 40-character head commit you reviewed`);
    const checks = r.checks ?? t.checks;
    if (!Array.isArray(checks) || !checks.length || !checks.every((c: unknown) => typeof c === "string" && c.trim()))
      throw bad(`${at}: checks names the required checks (at least one; GitLab's whole pipeline is "pipeline")`);
    const method = r.method ?? t.method ?? "merge";
    if (!METHODS.includes(method)) throw bad(`${at}: method is merge, squash or rebase`);
    if (provider === "gitlab" && method === "rebase") throw bad(`${at}: GitLab merges with merge or squash; its project settings decide fast-forward`);
    const rebase = r.rebase ?? t.rebase ?? false;
    if (typeof rebase !== "boolean") throw bad(`${at}: rebase is true or false`);
    return { provider, host: host ? host.toLowerCase() : null, repo: r.repo, number: r.number, head: r.head.toLowerCase(), checks: checks.map((c: string) => c.trim()), rebase, method };
  });
  const refs = entries.map(refOf);
  const dup = refs.find((r, i) => refs.indexOf(r) !== i);
  if (dup) throw bad(`${dup} is listed twice`);
  const digest = digestOf(entries);
  return { name, file, entries, digest, what: approvalText(name, digest) };
}

export function loadTrain(db: Database, name: string): Train {
  const n = String(name ?? "").trim().toLowerCase();
  const f = trainFile(db, n);
  if (!NAME.test(n) || !existsSync(f)) throw new BoardError(`no train "${name}"`, "not_found", `write ${trainFile(db, "<name>")} (docs/merge-train.md)`);
  return parseTrain(n, readFileSync(f, "utf8"), f);
}

// ---- runs ----

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS train_runs (id INTEGER PRIMARY KEY, name TEXT NOT NULL, digest TEXT NOT NULL, actor TEXT NOT NULL, pane TEXT,
      mode TEXT NOT NULL, state TEXT NOT NULL, approval_id INTEGER, started_at INTEGER NOT NULL, ended_at INTEGER, stopped_at TEXT,
      reason TEXT NOT NULL DEFAULT '', owner_line TEXT NOT NULL DEFAULT '', heads TEXT NOT NULL DEFAULT '{}', steps TEXT NOT NULL DEFAULT '[]');`);
}

export interface Step { ref: string; outcome: "merged" | "queued" | "already merged" | "would merge" | "stopped"; head: string | null; sha?: string | null; ledger?: number; note?: string }
export interface RunOut {
  run: number; train: string; digest: string; what: string; mode: "run" | "dry-run";
  outcome: "done" | "stopped" | "refused" | "dry-run ok";
  steps: Step[]; stopped_at: string | null; reason: string | null; owner_line: string | null; approval: number | null; ask: string | null;
}
export interface RunOpts {
  dryRun?: boolean; providers?: Record<ProviderId, Provider>; sleep?: (ms: number) => Promise<void>; now?: () => number;
  /** How long to wait for a forge to settle (mergeable known, checks finished, a rebase landed). */
  waitS?: number; pollS?: number;
}

/**
 * The approval a stopped run already consumed, when it still covers this run: the newest real run of this list for
 * this pane stopped, it recorded the approval it used, that approval names this exact train and pane, a use of it
 * by this pane is on record, and it is not revoked, expired or tampered with.
 */
function resumable(db: Database, t: Train, pane: string, now: number): { approval: number; heads: Record<string, string> } | null {
  const last = db.query<{ state: string; approval_id: number | null; heads: string }, [string, string, string]>(
    "SELECT state, approval_id, heads FROM train_runs WHERE name = ? AND digest = ? AND pane = ? AND mode = 'run' AND state IN ('stopped', 'done') ORDER BY id DESC LIMIT 1").get(t.name, t.digest, pane);
  if (!last || last.state !== "stopped" || last.approval_id == null) return null;
  const a = get(db, last.approval_id);
  if (a.what !== t.what || a.pane !== pane) return null;
  if (!db.query("SELECT 1 FROM approval_uses WHERE approval_id = ? AND pane = ?").get(a.id, pane)) return null;
  return whyNot(db, a, now, { spent: true }) ? null : { approval: a.id, heads: JSON.parse(last.heads) };
}

/** Run (or dry-run) a train. Never throws for a train that stops: the result says where and why. */
export async function runTrain(db: Database, ctx: Ctx, name: string, o: RunOpts = {}): Promise<RunOut> {
  ensure(db);
  const t = loadTrain(db, name);
  const providers = o.providers ?? PROVIDERS, sleep = o.sleep ?? ((ms) => Bun.sleep(ms)), now = o.now ?? nowS;
  const waitS = o.waitS ?? Number(getSetting(db, "train.wait_min")) * 60, pollS = o.pollS ?? 30;
  const pane = paneOf(ctx), owner = ownerAtTerminalNow(ctx);
  const mode = o.dryRun ? "dry-run" : "run";
  const forLine = pane ? ` --for ${pane}` : "";
  const out: RunOut = { run: 0, train: t.name, digest: t.digest, what: t.what, mode, outcome: "refused", steps: [], stopped_at: null, reason: null, owner_line: null, approval: null, ask: null };

  // The approval: the owner at a terminal needs none; a pane resumes the one its stopped run consumed, or holds a live one.
  let approval: number | null = null, consumed = false, heads: Record<string, string> = {};
  if (!o.dryRun && !owner) {
    if (!pane) throw new BoardError("a train runs from the pane its approval names, or for the owner at a real terminal", "forbidden", `chaos train run ${t.name} from your pane`);
    const prior = resumable(db, t, pane, now());
    if (prior) { approval = prior.approval; consumed = true; heads = prior.heads; }
    else {
      const c = (require("./rules") as typeof import("./rules")).can<import("./owner-approvals").CheckOut>(db, { pane, agent_token: "" }, { action: t.what, resource: "approvals", detail: { ctx, pane } }).hold;
      if (!c.ok) {
        out.reason = `needs an owner approval for "${t.what}": ${c.why}`;
        out.owner_line = `chaos train show ${t.name}, then: chaos approve --what "${t.what}"${forLine}`;
        out.ask = `chaos approval request "${t.what}"`;
        out.run = record(db, ctx, t, out, pane, mode, now, heads);
        return out;
      }
    }
  }
  out.approval = approval;
  // The approval id lands on the run only once it is consumed (spend), so a resume never trusts one that wasn't.
  const runId = record(db, ctx, t, { ...out, outcome: "stopped", reason: "running" }, pane, mode, now, heads, "running");
  out.run = runId;
  const spend = () => {
    if (o.dryRun || owner || consumed) return null;
    const u = (require("./rules") as typeof import("./rules")).can<import("./owner-approvals").CheckOut>(db, { pane, agent_token: "" }, { action: t.what, resource: "approvals", detail: { ctx, pane, use: true } }).hold;
    if (!u.ok) return `the owner approval for "${t.what}" no longer counts: ${u.why}`;
    consumed = true; approval = out.approval = u.approval!.id;
    db.run("UPDATE train_runs SET approval_id = ? WHERE id = ?", [approval, runId]);
    return null;
  };
  const stop = (e: Entry, why: string, line: string, head: string | null) => {
    out.outcome = "stopped"; out.stopped_at = refOf(e); out.reason = why; out.owner_line = line;
    out.steps.push({ ref: refOf(e), outcome: "stopped", head, note: why });
  };
  const settle = async (p: Provider, e: Entry, done: (s: PrState) => boolean): Promise<PrState> => {
    let s = await p.view(whereOf(e), e.number);
    for (let waited = 0; !done(s) && !o.dryRun && waited < waitS; waited += pollS) { await sleep(pollS * 1000); s = await p.view(whereOf(e), e.number); }
    return s;
  };

  let cur = 0;
  try {
    for (const [i, e] of t.entries.entries()) {
      cur = i;
      const p = providers[e.provider], ref = refOf(e);
      const expected = heads[ref] ?? e.head;
      const rest = (h: string) => approvalText(t.name, digestOf(t.entries.map((x, j) => (j === i ? { ...x, head: h } : x))));
      let s = await p.view(whereOf(e), e.number);
      if (s.state === "merged") {
        if (s.head === expected) { out.steps.push({ ref, outcome: "already merged", head: s.head, sha: s.merged_sha }); continue; }
        stop(e, `${ref} was merged at ${s.head.slice(0, 8)}, not the listed ${expected.slice(0, 8)}`, `drop ${ref} from ${t.file}, then approve the new digest (chaos train show ${t.name})`, s.head); break;
      }
      if (s.state !== "open") { stop(e, `${ref} is closed`, `drop ${ref} from ${t.file} or reopen it`, s.head); break; }
      if (s.head !== expected) {
        stop(e, `${ref}'s head moved: ${expected.slice(0, 8)} listed, ${s.head.slice(0, 8)} now`, `review ${ref} at ${s.head}, set head = "${s.head}" in ${t.file}, then chaos approve --what "${rest(s.head)}"${forLine}`, s.head); break;
      }
      if (s.behind == null) s = await settle(p, e, (x) => x.behind != null);
      if (s.behind == null) { stop(e, `${s.url}: the forge didn't say whether ${ref} is behind its target`, `chaos train run ${t.name} again in a minute`, s.head); break; }
      if (s.behind > 0) {
        if (!e.rebase) { stop(e, `${ref} is ${s.behind} commit${s.behind === 1 ? "" : "s"} behind ${s.base} and its entry doesn't allow a rebase`, `rebase ${ref} (the pane, then a new head and approval), or set rebase = true for it and approve the new digest`, s.head); break; }
        if (o.dryRun) { out.steps.push({ ref, outcome: "would merge", head: s.head, note: `would ask the forge to rebase onto ${s.base} (behind ${s.behind}), then check the patch is identical` }); continue; }
        const why = spend();
        if (why) { stop(e, why, `chaos approve --what "${t.what}"${forLine}`, s.head); break; }
        const before = await p.patchId(whereOf(e), s.base, s.head);
        if (before == null) { stop(e, `${ref}'s patch can't be compared (the forge leaves out large or binary files), so a rebase can't be proven identical`, `rebase ${ref} (the pane, then a new head and approval)`, s.head); break; }
        await p.rebase(whereOf(e), e.number);
        const old = s.head;
        s = await settle(p, e, (x) => x.head !== old && x.behind === 0);
        if (s.head === old || s.behind !== 0) { stop(e, s.head === old ? `the forge didn't rebase ${ref} within ${Math.round(waitS / 60)} min` : `${ref} is still behind ${s.base} after its rebase (the target moved)`, `chaos train run ${t.name} again`, s.head); break; }
        const after = await p.patchId(whereOf(e), s.base, s.head);
        if (after == null || after !== before) { stop(e, `rebasing ${ref} changed its patch, or it can't be compared (${old.slice(0, 8)} → ${s.head.slice(0, 8)})`, `review ${ref} at ${s.head}, set head = "${s.head}" in ${t.file}, then chaos approve --what "${rest(s.head)}"${forLine}`, s.head); break; }
        heads[ref] = s.head;
        db.run("UPDATE train_runs SET heads = ? WHERE id = ?", [JSON.stringify(heads), runId]);
      }
      if (s.mergeable === "unknown") s = await settle(p, e, (x) => x.mergeable !== "unknown");
      if (s.mergeable !== "yes") { stop(e, `${ref} can't merge: ${s.why ?? "the forge still hasn't decided whether it can"}`, s.mergeable === "no" ? `fix ${ref} (its new head needs a new approval)` : `chaos train run ${t.name} again in a minute`, s.head); break; }
      const pending = (x: PrState) => e.checks.some((c) => { const k = checkState(x.checks, c); return !k || k === "pending"; });
      if (pending(s)) s = await settle(p, e, (x) => !pending(x) || e.checks.some((c) => checkState(x.checks, c) === "fail"));
      const failed = e.checks.filter((c) => checkState(s.checks, c) === "fail");
      const missing = e.checks.filter((c) => checkState(s.checks, c) === undefined);
      const running = e.checks.filter((c) => checkState(s.checks, c) === "pending");
      if (failed.length || missing.length || running.length) {
        const why = [failed.length && `failed: ${failed.join(", ")}`, running.length && `still running: ${running.join(", ")}`, missing.length && `missing: ${missing.join(", ")}`].filter(Boolean).join("; ");
        stop(e, `${ref} at ${s.head.slice(0, 8)}: required checks ${why}`, failed.length ? `fix ${ref} (its new head needs a new approval)` : `chaos train run ${t.name} again once they finish`, s.head); break;
      }
      if (o.dryRun) { out.steps.push({ ref, outcome: "would merge", head: s.head, note: i ? "checked now; an earlier merge may move its target" : undefined }); continue; }
      const why = spend();
      if (why) { stop(e, why, `chaos approve --what "${t.what}"${forLine}`, s.head); break; }
      const m = await p.merge(whereOf(e), e.number, s.head, e.method);
      // The forge took the merge: from here nothing may stop the step before its ledger row is written.
      if (!m.merged) {
        // A merge queue took it: not merged yet, and the next entry may need it on its target. A rerun resumes and
        // finds it merged at the same head, or merges it again if the queue dropped it.
        const row = ledger.decide(db, ctx, {
          kind: "merge", project: "all", title: `queue ${ref} at ${s.head.slice(0, 8)} (train ${t.name})`, chosen: `queued at ${s.head.slice(0, 8)}, not merged yet`,
          basis: approval != null ? `owner:approval A${approval}` : "owner", status: "in progress", why: `${i + 1} of ${t.entries.length} in ${t.what}`, evidence: s.url,
        });
        out.steps.push({ ref, outcome: "queued", head: s.head, ledger: row.id });
        stop(e, `${ref} was queued by the forge (a merge queue), not merged yet`, `chaos train run ${t.name} again once it lands`, s.head); break;
      }
      const row = ledger.decide(db, ctx, {
        kind: "merge", project: "all", title: `merge ${ref} at ${s.head.slice(0, 8)} (train ${t.name})`, chosen: `merged at ${s.head.slice(0, 8)}${m.sha ? ` as ${m.sha.slice(0, 8)}` : ""}`,
        basis: approval != null ? `owner:approval A${approval}` : "owner", status: "applied", why: `${i + 1} of ${t.entries.length} in ${t.what}`, evidence: s.url,
      });
      out.steps.push({ ref, outcome: "merged", head: s.head, sha: m.sha, ledger: row.id });
      logEvent(db, ctx, {}, `train ${t.name}: merged ${ref} at ${s.head.slice(0, 8)}`);
    }
  } catch (err) {
    const e = t.entries[cur];
    const why = err instanceof RateLimited ? `${err.message}` : `the forge failed: ${(err as Error).message}`;
    stop(e, why, `chaos train run ${t.name} again${err instanceof RateLimited ? " once the rate limit resets" : " once the forge answers"}`, null);
  }
  if (out.outcome !== "stopped") out.outcome = o.dryRun ? "dry-run ok" : "done";
  if (out.outcome === "stopped" && !o.dryRun) {
    ledger.decide(db, ctx, { kind: "merge", project: "all", title: `merge train ${t.name} stopped at ${out.stopped_at}`, chosen: "stopped", basis: approval != null ? `owner:approval A${approval}` : owner ? "owner" : "judgment",
      status: "held", why: shortShas(out.reason ?? "").slice(0, 300), evidence: `owner line: ${shortShas(out.owner_line ?? "")} (full: chaos train run ${t.name} --dry-run)` });
  }
  db.run("UPDATE train_runs SET state = ?, ended_at = ?, stopped_at = ?, reason = ?, owner_line = ?, steps = ? WHERE id = ?",
    [out.outcome === "stopped" ? "stopped" : out.outcome === "done" ? "done" : "dry-run", now(), out.stopped_at, out.reason ?? "", out.owner_line ?? "", JSON.stringify(out.steps), runId]);
  return out;
}

/** The ledger's secret guard reads a 40-hex run as a possible secret: rows carry 12 characters of a sha. */
const shortShas = (text: string) => text.replace(/\b([0-9a-f]{12})[0-9a-f]{28}\b/g, "$1");

function record(db: Database, ctx: Ctx, t: Train, out: RunOut, pane: string | null, mode: string, now: () => number, heads: Record<string, string>, state = "refused"): number {
  return Number(db.run("INSERT INTO train_runs (name, digest, actor, pane, mode, state, approval_id, started_at, ended_at, reason, owner_line, heads) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [t.name, t.digest, ctx.actor, pane, mode, state, out.approval, now(), state === "running" ? null : now(), out.reason ?? "", out.owner_line ?? "", JSON.stringify(heads)]).lastInsertRowid);
}

export function runText(r: RunOut): string {
  const head = r.outcome === "done" ? `train ${r.train}: done, ${r.steps.filter((s) => s.outcome === "merged").length} merged`
    : r.outcome === "dry-run ok" ? `train ${r.train}: dry run ok, nothing merged`
    : r.outcome === "refused" ? `train ${r.train}: refused` : `train ${r.train}: stopped at ${r.stopped_at}`;
  const lines = [head, ...r.steps.map((s) => `  ${s.ref}  ${s.outcome}${s.head ? ` at ${s.head.slice(0, 8)}` : ""}${s.ledger ? `  D${s.ledger}` : ""}${s.note ? `  (${s.note})` : ""}`)];
  if (r.reason) lines.push(`Why: ${r.reason}`);
  if (r.owner_line) lines.push(`Owner: ${r.owner_line}`);
  if (r.ask) lines.push(`Ask: ${r.ask}`);
  return lines.join("\n");
}

export function listTrains(db: Database) {
  ensure(db);
  const dir = opsDir(db);
  const files = existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith(".train.toml")).sort() : [];
  return files.map((f) => {
    const name = f.slice(0, -".train.toml".length);
    try {
      const t = loadTrain(db, name);
      const last = db.query<{ state: string; stopped_at: string | null; ended_at: number | null }, [string, string]>("SELECT state, stopped_at, ended_at FROM train_runs WHERE name = ? AND digest = ? ORDER BY id DESC LIMIT 1").get(t.name, t.digest);
      return { name, entries: t.entries.length, digest: t.digest, what: t.what, last: last ?? null, error: null };
    } catch (e) { return { name, entries: 0, digest: null, what: null, last: null, error: (e as Error).message }; }
  });
}

export async function handle(): Promise<Response | null> { return null; }

export const COMMANDS: Command[] = [
  {
    name: "train.show", tool: "train_show",
    summary: "A merge train: its entries in order (repo, number, expected head, required checks), its digest, and the one approval line that covers it.",
    props: { name: { type: "string", description: "the train (its file is <ops dir>/<name>.train.toml)" } }, required: ["name"], positional: ["name"],
    run: (db, a, ctx) => {
      const t = loadTrain(db, a.name);
      const pane = paneOf(ctx);
      return { ...t, compact: [`train ${t.name}: ${t.entries.length} entr${t.entries.length === 1 ? "y" : "ies"}, digest ${t.digest}`,
        ...t.entries.map((e, i) => `  ${i + 1}. ${e.host ? `${e.host}/` : ""}${refOf(e)} at ${e.head}  checks ${e.checks.join(", ")}  ${e.method}${e.rebase ? ", may rebase" : ""}`),
        `Approve, after reading the list: chaos approve --what "${t.what}"${pane ? ` --for ${pane}` : " --for <pane>"}`].join("\n") };
    },
  },
  {
    name: "train.list", tool: "train_list", summary: "Merge trains in the ops folder, each with its digest and its last run.", props: {},
    run: (db) => {
      const ts = listTrains(db);
      return { trains: ts, compact: ts.length ? ts.map((t) => t.error ? `${t.name}  refused: ${t.error}` : `${t.name}  ${t.entries} entries  ${t.digest}  ${t.last ? `last ${t.last.state}${t.last.stopped_at ? ` at ${t.last.stopped_at}` : ""}` : "never run"}`).join("\n") : "no trains: write <ops dir>/<name>.train.toml (docs/merge-train.md)" };
    },
  },
  {
    name: "train.run", tool: "train_run", write: true,
    summary: "Merge a train's PRs/MRs in order under ONE owner approval (\"merge train <name> at <digest>\"): each must keep its head, be rebased on its target (or rebased by the forge with an identical patch, when allowed), be mergeable and have its checks green; each merge is pinned to the head and gets a ledger row. Stops at the first failure with why and the owner's line. --dry-run checks only.",
    props: { name: { type: "string", description: "the train" }, dry_run: { type: "boolean", description: "check every entry, merge nothing, consume nothing" } },
    required: ["name"], positional: ["name"],
    run: async (db, a, ctx) => {
      const r = await runTrain(db, ctx, a.name, { dryRun: !!a.dry_run });
      if (r.outcome === "refused") throw new BoardError(runText(r), "forbidden", r.owner_line ?? "", r);
      if (r.outcome === "stopped") throw new BoardError(runText(r), "conflict", r.owner_line ?? "", r);
      return { ...r, compact: runText(r) };
    },
  },
];
