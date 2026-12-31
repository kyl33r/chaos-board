// node_modules of an idle repository: a trivial cleanup item (storage-tiers.ts). Each one is checked again right before
// it goes (still idle, nothing running in it, its lock file still there), gets a recovery card whose recipe is the
// install its lock file names, and only then goes, one folder named node_modules and never a link.

import type { Database } from "bun:sqlite";
import type { Exec } from "./compute";
import { exec, reach } from "./compute";
import { getSetting } from "./settings";
import type { Ctx } from "./store";
import * as clean from "./storage-clean";
import * as recovery from "./storage-recovery";
import * as ledger from "./decisions";

const INSTALL: Record<string, string> = { "bun.lock": "bun install", "bun.lockb": "bun install", "package-lock.json": "npm ci", "pnpm-lock.yaml": "pnpm install --frozen-lockfile", "yarn.lock": "yarn install --frozen-lockfile" };
export const installLine = (repo: string, lock: string) => `cd '${repo.replace(/'/g, "'\\''")}' && ${INSTALL[lock] ?? "npm install"}`;
const shq = (s: string) => `'${s.replace(/'/g, "'\\''")}'`;

export interface NmRow { repo: string; action: string; bytes: number | null }

/** Remove the node_modules of these repositories on the machine: checked again, a card each, then rm -rf of that folder only. */
export async function clearNodeModules(db: Database, ctx: Ctx, host: string, repos: string[], basis: string, run: Exec = exec): Promise<{ rows: NmRow[]; line: string }> {
  const minWt = Number(getSetting(db, "storage.candidate_min_age_d") ?? 7);
  const fresh = new Map((await clean.candidates(db, host, { only: repos, minAgeD: 0, fleetq: false }, run)).candidates.map((c) => [c.path, c]));
  const rows: NmRow[] = [], go: { repo: string; lock: string; bytes: number | null }[] = [];
  for (const repo of repos) {
    const c = fresh.get(repo);
    const no = !c ? "the repository is gone" : !c.node_modules ? "no node_modules any more" : !c.lock ? "its lock file is gone" : c.in_use.length ? `in use by pid ${c.in_use.map((u) => u.pid).join(", ")}` : (c.age_d ?? 0) < minWt ? `used ${c.age_d} d ago, under ${minWt} d` : null;
    if (no) rows.push({ repo, action: `skipped: ${no}`, bytes: null });
    else go.push({ repo, lock: c!.lock!, bytes: c!.node_modules ?? null });
  }
  const w = await recovery.writeCards(db, host, null, go.map((x) => ({ kind: "package-cache", path: `${x.repo}/node_modules`, label: `${x.repo}/node_modules`, by: null, why: `node_modules of an idle repository; ${x.lock} reinstalls it`, recipe: installLine(x.repo, x.lock), bytes: x.bytes })), run);
  const carded = go.filter((x) => { const ok = w.cards.has(`${x.repo}/node_modules`); if (!ok) rows.push({ repo: x.repo, action: `skipped: no recovery card (${w.missing.get(`${x.repo}/node_modules`)})`, bytes: null }); return ok; });
  const outcomes: { id: number; outcome: string }[] = [];
  // One folder named node_modules, never a link; chunked under the one-argument limit of a remote call.
  const script = (xs: typeof carded) => xs.map((x) => { const p = shq(`${x.repo}/node_modules`); return `if [ -d ${p} ] && [ ! -L ${p} ]; then rm -rf ${p} && echo "ok ${x.repo}" || echo "fail ${x.repo}"; else echo "fail ${x.repo}"; fi`; }).join("; ") + '; echo "#end"';
  for (const part of recovery.scriptChunks(carded, script)) {
    const out = (await reach(recovery.argvOn(host, script(part.items)), 300_000, run)).out ?? "";
    for (const x of part.items) {
      const ok = out.split("\n").includes(`ok ${x.repo}`);
      rows.push({ repo: x.repo, action: ok ? "removed" : "not removed", bytes: ok ? x.bytes : null });
      outcomes.push({ id: w.cards.get(`${x.repo}/node_modules`)!, outcome: ok ? "removed" : "not removed" });
    }
  }
  recovery.noteOutcomes(db, outcomes);
  const done = rows.filter((x) => x.action === "removed");
  const line = done.length ? `removed node_modules of ${done.length} idle repositor${done.length === 1 ? "y" : "ies"} on ${host} (${Math.round(done.reduce((s, x) => s + (x.bytes ?? 0), 0) / 1024 ** 2)} MB); each reinstalls from its lock file` : rows.length ? `node_modules on ${host}: nothing removed (${rows[0].action})` : "";
  if (done.length) try { ledger.decide(db, ctx, { kind: "cleanup", project: "chaos-board", title: line.slice(0, 200), recommended: "remove idle node_modules, each checked again, a recovery card with its install line first", chosen: line.slice(0, 500), basis, evidence: rows.map((x) => `${x.repo}/node_modules: ${x.action}`).join("\n").slice(0, 2000) }); } catch {}
  return { rows, line };
}
