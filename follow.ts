// Event-driven steps (docs/follow.md): the board follows what an item links to and moves the item when it happens.
// An open item whose link is a pull request (github.com/<owner>/<repo>/pull/<n>), a merge request
// (<gitlab host>/<path>/-/merge_requests/<n>) or a fleetq job (fleetq:<job id>) is followed; nothing else is.
//   merged            → the item is done (a needs-you item gets a report instead: the owner closes it)
//   closed unmerged   → a report
//   checks all green  → a report, once per head (and failed checks, once per head)
//   job succeeded     → a report; a run item is done
//   job failed        → a report with why
// Allowlist first: only the providers in follow.providers are polled (none by default), fleetq only under the
// owner's jobs.read grant. Each provider has its own poller, on its own clock (follow.interval_s), with at most
// follow.max_per_pass links a pass, oldest-checked first; a rate-limit answer backs that poller off (doubling, from
// the forge's own retry time), and GitHub's remaining budget is read first so a pass never spends the last of it.
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import { ops, type Ctx } from "./store";
import { transition } from "./lifecycle";
import { getSetting } from "./settings";
import { nowS } from "./clock";
import { PROVIDERS, RateLimited, refOf, type PrState, type Provider, type ProviderId } from "./forge";
import { gate, read as readFleetq, run as fleetqExec } from "./executor-fleetq";

export type Source = ProviderId | "fleetq";
export const SOURCES: Source[] = ["github", "gitlab", "fleetq"];
export type Link = { source: "github" | "gitlab"; host: string | null; repo: string; number: number } | { source: "fleetq"; job: string };

/** What an item's link names, or null when it names nothing the board follows. */
export function linkOf(link: string, gitlabHosts: string[] = ["gitlab.com"]): Link | null {
  const s = link.trim();
  let m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)\/?(?:[#?].*)?$/.exec(s);
  if (m) return { source: "github", host: null, repo: m[1], number: Number(m[2]) };
  m = /^https:\/\/([\w.-]+)\/([\w.-]+(?:\/[\w.-]+)+)\/-\/merge_requests\/(\d+)\/?(?:[#?].*)?$/.exec(s);
  if (m && gitlabHosts.includes(m[1])) return { source: "gitlab", host: m[1], repo: m[2], number: Number(m[3]) };
  m = /^fleetq:([0-9a-f][0-9a-f-]{7,})$/i.exec(s);
  if (m) return { source: "fleetq", job: m[1].toLowerCase() };
  return null;
}

export function ensure(db: Database) {
  db.exec(`CREATE TABLE IF NOT EXISTS follow_seen (key TEXT PRIMARY KEY, item_id INTEGER NOT NULL, at INTEGER NOT NULL, what TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS follow_checked (item_id INTEGER PRIMARY KEY, at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS follow_pollers (source TEXT PRIMARY KEY, next_at INTEGER NOT NULL DEFAULT 0, backoff_s INTEGER NOT NULL DEFAULT 0,
      last_at INTEGER, last_error TEXT, checked INTEGER NOT NULL DEFAULT 0, acted INTEGER NOT NULL DEFAULT 0);`);
}

export interface Followed { id: number; title: string; link: string; kind: string; needs_you: number; target: Link }
export function followed(db: Database): Followed[] {
  const hosts = getSetting(db, "follow.gitlab_hosts") as string[];
  return db.query<{ id: number; title: string; link: string; kind: string; needs_you: number }, []>(
    "SELECT i.id, i.title, i.link, i.kind, i.needs_you FROM live_items i LEFT JOIN follow_checked c ON c.item_id = i.id WHERE i.status = 'open' AND i.link != '' ORDER BY COALESCE(c.at, 0), i.id").all()
    .flatMap((i) => { const target = linkOf(i.link, hosts); return target ? [{ ...i, target }] : []; });
}

export interface Act { item: number; source: Source; did: "done" | "report"; text: string }
export interface Deps { providers: Record<ProviderId, Provider>; fleetq: () => Promise<{ ok: boolean; jobs: any[] }>; now: () => number }
const defaults = (db: Database): Deps => ({
  providers: PROVIDERS, now: nowS,
  fleetq: async () => { const g = gate(db); if (!g.jobs) return { ok: false, jobs: [] }; const r = await readFleetq(fleetqExec, Date.now(), g); return { ok: r.ok, jobs: r.raw?.jobs ?? [] }; },
});

/** One pass: each enabled poller that is due reads its links and acts on what happened. */
export async function poll(db: Database, o: { source?: Source; force?: boolean } = {}, d: Deps = defaults(db)) {
  ensure(db);
  const enabled = (getSetting(db, "follow.providers") as string[]).filter((s): s is Source => SOURCES.includes(s as Source));
  const interval = Number(getSetting(db, "follow.interval_s")), cap = Number(getSetting(db, "follow.max_per_pass"));
  const now = d.now();
  const all = followed(db);
  const acts: Act[] = [];
  const pollers: { source: Source; ran: boolean; why: string; checked: number }[] = [];
  for (const source of SOURCES) {
    if (o.source && o.source !== source) continue;
    const links = all.filter((f) => f.target.source === source);
    if (!enabled.includes(source)) { pollers.push({ source, ran: false, why: links.length ? `off: ${links.length} linked, not in follow.providers` : "off", checked: 0 }); continue; }
    const p = db.query<{ next_at: number; backoff_s: number }, [string]>("SELECT next_at, backoff_s FROM follow_pollers WHERE source = ?").get(source) ?? { next_at: 0, backoff_s: 0 };
    if (now < p.next_at && (!o.force || p.backoff_s > 0)) { pollers.push({ source, ran: false, why: `next pass in ${p.next_at - now}s${p.backoff_s ? " (rate-limit backoff)" : ""}`, checked: 0 }); continue; }
    const set = (next: number, backoff: number, err: string | null, checked: number, acted: number) =>
      db.run(`INSERT INTO follow_pollers (source, next_at, backoff_s, last_at, last_error, checked, acted) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(source) DO UPDATE SET next_at = excluded.next_at, backoff_s = excluded.backoff_s, last_at = excluded.last_at, last_error = excluded.last_error,
        checked = checked + excluded.checked, acted = acted + excluded.acted`, [source, next, backoff, now, err, checked, acted]);
    if (!links.length) { set(now + interval, 0, null, 0, 0); pollers.push({ source, ran: true, why: "nothing linked", checked: 0 }); continue; }
    const before = acts.length;
    let checked = 0;
    const errors: string[] = [];
    try {
      if (source === "fleetq") {
        const r = await d.fleetq();
        if (!r.ok) throw new Error("fleetq didn't answer, or jobs.read isn't granted");
        for (const f of links.slice(0, cap)) { checked++; await onJob(db, f, r.jobs.find((j) => String(j.id).toLowerCase().startsWith((f.target as { job: string }).job)), acts); mark(db, f.id, now); }
      } else {
        const prov = d.providers[source];
        const b = prov.budget ? await prov.budget() : null;
        // A link costs one view (its checks ride along); keep a margin for the owner's own use of the CLI.
        if (b && b.remaining < Math.min(cap, links.length) + 50) throw new RateLimited(source, Math.max(60, b.reset_s));
        for (const f of links.slice(0, cap)) {
          const t = f.target as Extract<Link, { repo: string }>;
          checked++;
          // One dead link (a deleted PR, a renamed repo) is recorded and passed over; only a rate limit ends the pass.
          try { await onPr(db, f, t, await prov.view({ repo: t.repo, host: t.host }, t.number, { behind: false }), acts); }
          catch (e) { if (e instanceof RateLimited) throw e; errors.push(`#${f.id}: ${(e as Error).message.slice(0, 120)}`); }
          mark(db, f.id, now);
        }
      }
      set(now + interval, 0, errors[0] ?? null, checked, acts.length - before);
      pollers.push({ source, ran: true, why: `checked ${checked} of ${links.length}${errors.length ? `, ${errors.length} unreadable (${errors[0]})` : ""}`, checked });
    } catch (e) {
      const rl = e instanceof RateLimited;
      // The CLIs don't print a retry time: ask the forge when its budget resets, and wait at least that long.
      const reset = rl && source !== "fleetq" && d.providers[source].budget ? ((await d.providers[source].budget!().catch(() => null))?.reset_s ?? 0) : 0;
      const backoff = rl ? Math.min(3600, Math.max(e.retry_s, reset, p.backoff_s * 2)) : 0;
      set(now + (rl ? backoff : interval), backoff, (e as Error).message.slice(0, 200), checked, acts.length - before);
      pollers.push({ source, ran: true, why: rl ? `rate limited: backing off ${backoff}s` : `failed: ${(e as Error).message}`, checked });
    }
  }
  return { acts, pollers };
}

const mark = (db: Database, id: number, at: number) => db.run("INSERT INTO follow_checked (item_id, at) VALUES (?, ?) ON CONFLICT(item_id) DO UPDATE SET at = excluded.at", [id, at]);

/** Act once per event: the key records it, so a later pass never repeats a report. */
function once(db: Database, key: string, f: Followed, what: string, act: () => void): boolean {
  if (db.query("SELECT 1 FROM follow_seen WHERE key = ?").get(key)) return false;
  act();
  db.run("INSERT INTO follow_seen (key, item_id, at, what) VALUES (?, ?, unixepoch(), ?)", [key, f.id, what]);
  return true;
}
const ctxOf = (s: Source): Ctx => ({ actor: `follow:${s}`, role: "import" });
function report(db: Database, f: Followed, key: string, text: string, acts: Act[]) {
  once(db, key, f, text, () => { ops.itemReport(db, ctxOf(f.target.source), f.id, text, f.link.startsWith("http") ? f.link : ""); acts.push({ item: f.id, source: f.target.source, did: "report", text }); });
}
/** Done, unless the item waits on the owner: then a report, and the owner closes it. */
function close(db: Database, f: Followed, key: string, text: string, acts: Act[]) {
  if (f.needs_you) return report(db, f, key, `${text}; this needs-you item stays open for the owner to close`, acts);
  once(db, key, f, text, () => { transition(db, ctxOf(f.target.source), f.id, "done", text, text); acts.push({ item: f.id, source: f.target.source, did: "done", text }); });
}

async function onPr(db: Database, f: Followed, t: Extract<Link, { repo: string }>, s: PrState, acts: Act[]) {
  const ref = refOf({ provider: t.source, repo: t.repo, number: t.number });
  const k = `${f.id}|${f.link}`;
  if (s.state === "merged") return close(db, f, `${k}|merged`, `merged: ${ref}${s.merged_sha ? ` as ${s.merged_sha.slice(0, 8)}` : ""}`, acts);
  if (s.state === "closed") return report(db, f, `${k}|closed|${s.head}`, `${ref} was closed without merging`, acts);
  if (!s.checks.length) return;
  const failed = s.checks.filter((c) => c.state === "fail").map((c) => c.name);
  if (failed.length) return report(db, f, `${k}|failed|${s.head}`, `checks failed on ${ref} at ${s.head.slice(0, 8)}: ${failed.slice(0, 6).join(", ")}`, acts);
  if (s.checks.every((c) => c.state === "pass")) report(db, f, `${k}|green|${s.head}`, `pipeline green on ${ref} at ${s.head.slice(0, 8)} (${s.checks.length} checks)`, acts);
}

async function onJob(db: Database, f: Followed, j: any, acts: Act[]) {
  if (!j || j.state === "queued" || j.state === "running") return;
  const id = String(j.id).slice(0, 8);
  if (j.state === "succeeded") {
    const text = `fleetq job ${id} succeeded${j.host ? ` on ${j.host}` : ""}`;
    return f.kind === "run" ? close(db, f, `${f.id}|${f.link}|done`, text, acts) : report(db, f, `${f.id}|${f.link}|done`, text, acts);
  }
  const { reason } = await import("./jobs");
  report(db, f, `${f.id}|${f.link}|${j.state}`, `fleetq job ${id} ${reason(j) ?? j.state}`, acts);
}

export function listText(db: Database) {
  ensure(db);
  const fs = followed(db);
  const ps = db.query<any, []>("SELECT * FROM follow_pollers ORDER BY source").all();
  const on = getSetting(db, "follow.providers") as string[];
  return { followed: fs, pollers: ps, enabled: on, compact: [
    `follow.providers: ${on.length ? on.join(", ") : "none (nothing is polled)"}`,
    ...ps.map((p) => `${p.source}: next ${new Date(p.next_at * 1000).toISOString().slice(11, 16)}${p.backoff_s ? `, backoff ${p.backoff_s}s` : ""}${p.last_error ? `, last error: ${p.last_error}` : ""}`),
    fs.length ? fs.map((f) => `  #${f.id}  ${f.target.source}  ${f.link}`).join("\n") : "no open item links a PR, an MR or a fleetq job",
  ].join("\n") };
}

export async function handle(): Promise<Response | null> { return null; }

export const COMMANDS: Command[] = [
  {
    name: "follow.poll", tool: "follow_poll", write: true,
    summary: "One pass of the step pollers: for each open item linking a PR, an MR or a fleetq job (fleetq:<id>), a merge closes it, green or failed checks and a finished job are reported, once each. Only the providers in follow.providers poll, each on its own clock with rate-limit backoff. --force runs a poller early (never during a backoff).",
    props: { source: { type: "string", description: "only this poller", enum: SOURCES }, force: { type: "boolean", description: "run now even if the poller isn't due" } },
    run: async (db, a) => {
      const r = await poll(db, { source: a.source, force: !!a.force });
      return { ...r, compact: [...r.pollers.map((p) => `${p.source}: ${p.why}`), ...r.acts.map((x) => `  #${x.item} ${x.did}: ${x.text}`)].join("\n") };
    },
  },
  {
    name: "follow.list", tool: "follow_list", summary: "What the step pollers follow: the items whose link is a PR, an MR or a fleetq job, the enabled providers, and each poller's next pass and backoff.", props: {},
    run: (db) => listText(db),
  },
];
