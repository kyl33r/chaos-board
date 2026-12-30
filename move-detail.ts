// One move in full (docs/your-moves.md, "The move page"): what the owner reads before he types the line. The move page
// (/work/move/<id>, GET /api/moves/<id>) and `chaos ask show` answer from here: the exact line and its place, WHY in plain
// words, the cost, what it unblocks (the goal step with "step N of M", the items and the agents waiting on it), the
// evidence (every PR or MR it names with its live state and whether it needs the owner's own merge word, the ledger rows
// with recommended and chosen, the docs it cites, read inline, and the attachments), its done-detector and how that
// stands now, and its history. Read-only.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { homedir } from "node:os";
import { BoardError } from "./store";
import { get, numbered, show, moveType, COST_WORD, WHERE_WORD, type Ask } from "./moves";
import { mergedRefs } from "./resolved";
import { all as ledgerRows } from "./decisions";
import { getSetting } from "./settings";
import { goalsView } from "./views";
import { briefAllowed, briefRoots } from "./spawn";
import { redact } from "./prompt";
import { realRunner, type Runner } from "./forge";
import type { Command } from "./api";

export interface Ref { ref: string; repo: string | null; sigil: "#" | "!"; n: number }
export interface Live {
  ref: string; repo: string | null; n: number; where: string | null; url: string | null; title: string | null;
  /** open, draft, merged, closed; unknown when the board couldn't read it (why says so), or no forge is set for its repo. */
  state: "open" | "draft" | "merged" | "closed" | "unknown"; why: string | null;
  checks: { pass: number; fail: number; pending: number } | null; review: string | null;
  /** Does it need the owner's own merge word (forge.gate_commands)? null when no command is set or it couldn't say. */
  gated: boolean | null;
  /** The ledger's merge row that names it, when one does. */
  merged_by: number | null;
  /** Its head commit, read live (an approval binds to it). */
  head: string | null;
}

// ---- refs ----

/**
 * The PRs and MRs a text names. A repo word before a ref names its repo, and the bare refs after it inherit it ("app !123
 * then web #45" names one of app and one of web). A word counts as a repo only when the board knows it
 * (forge.repos or import.repo_aliases). A bare #N with no repo that is an item on this board is an item, not a PR.
 */
export function refsOf(text: string, repoWords: Set<string>, isItem: (n: number) => boolean = () => false): Ref[] {
  const out: Ref[] = [];
  let repo: string | null = null;
  for (const m of text.matchAll(/(?:\b([A-Za-z][\w.-]*)[\s:]+)?([#!])(\d{2,})\b|([,;.]\s+(?=[A-Za-z]))|(\n)/g)) {
    if (m[4] || m[5]) { if (m[5]) repo = null; continue; }
    const word = m[1]?.toLowerCase() ?? null;
    if (word && repoWords.has(word)) repo = word;
    else if (word && !/^(and|or|then|merge[sd]?|merges|pr|mr|close|read|see|on|of|the|for|after|before|into|from|to|with)$/i.test(word)) repo = null;
    const sigil = m[2] as "#" | "!", n = Number(m[3]);
    if (!repo && sigil === "#" && isItem(n)) continue;
    if (!out.some((x) => x.sigil === sigil && x.n === n && x.repo === repo)) out.push({ ref: `${repo ?? ""}${sigil}${n}`, repo, sigil, n });
  }
  return out;
}

/** Where a repo word's requests live (forge.repos): provider, path and host. */
function forgeOf(db: Database, repo: string | null): { provider: "github" | "gitlab"; path: string; host: string | null } | null {
  if (!repo) return null;
  const v = (getSetting<Record<string, string>>(db, "forge.repos") ?? {})[repo];
  if (!v) return null;
  const m = /^(github|gitlab):(?:([\w.-]+\.[a-z]{2,}):)?(.+)$/.exec(String(v));
  return m ? { provider: m[1] as "github" | "gitlab", host: m[2] ?? null, path: m[3] } : null;
}

const cache = new Map<string, { at: number; v: unknown }>();
const TTL_MS = 120_000;
async function cached<T>(key: string, f: () => Promise<T>): Promise<T> {
  const c = cache.get(key);
  if (c && Date.now() - c.at < TTL_MS) return c.v as T;
  const v = await f();
  cache.set(key, { at: Date.now(), v });
  return v;
}

/** A request's live state through gh or glab (their own logins; read-only). */
async function view(run: Runner, f: NonNullable<ReturnType<typeof forgeOf>>, n: number): Promise<Pick<Live, "url" | "title" | "state" | "why" | "checks" | "review" | "head">> {
  const json = async (argv: string[]) => { const r = await run(argv); if (r.code) throw new Error(r.err.trim().split("\n").filter(Boolean).slice(0, 2).join(" ") || `${argv[0]} exited ${r.code}`); return JSON.parse(r.out); };
  const tally = (xs: ("pass" | "fail" | "pending")[]) => ({ pass: xs.filter((x) => x === "pass").length, fail: xs.filter((x) => x === "fail").length, pending: xs.filter((x) => x === "pending").length });
  if (f.provider === "github") {
    const v = await json(["gh", "pr", "view", String(n), "--repo", f.path, "--json", "url,title,state,isDraft,reviewDecision,statusCheckRollup,headRefOid"]);
    const checks = (v.statusCheckRollup ?? []).map((c: any) => {
      const s = String(c.state ?? "").toUpperCase(), st = String(c.status ?? "").toUpperCase(), k = String(c.conclusion ?? "").toUpperCase();
      if (s) return s === "SUCCESS" ? "pass" : s === "PENDING" || s === "EXPECTED" ? "pending" : "fail";
      return st !== "COMPLETED" ? "pending" : k === "SUCCESS" || k === "SKIPPED" || k === "NEUTRAL" ? "pass" : "fail";
    });
    const state = v.state === "MERGED" ? "merged" : v.state === "CLOSED" ? "closed" : v.isDraft ? "draft" : "open";
    const rd = String(v.reviewDecision ?? "");
    return { url: v.url, title: v.title, state, why: null, checks: tally(checks), review: rd === "APPROVED" ? "approved" : rd === "CHANGES_REQUESTED" ? "changes requested" : rd === "REVIEW_REQUIRED" ? "review required" : null, head: v.headRefOid ? String(v.headRefOid).toLowerCase() : null };
  }
  const p = `projects/${encodeURIComponent(f.path)}`, api = (...rest: string[]) => ["glab", "api", ...(f.host ? ["--hostname", f.host] : []), ...rest];
  const v = await json(api(`${p}/merge_requests/${n}`));
  let review: string | null = null;
  try { const ap = await json(api(`${p}/merge_requests/${n}/approvals`)); const k = (ap.approved_by ?? []).length; review = k ? `${k} approval${k === 1 ? "" : "s"}${ap.approved ? "" : `, ${ap.approvals_left ?? "?"} more needed`}` : ap.approved ? "no approval required" : `${ap.approvals_left ?? "?"} approval${ap.approvals_left === 1 ? "" : "s"} needed`; } catch { /* approvals unread */ }
  const pipe = String(v.head_pipeline?.status ?? "");
  const checks = pipe ? tally([pipe === "success" ? "pass" : pipe === "failed" || pipe === "canceled" ? "fail" : "pending"]) : null;
  const state = v.state === "merged" ? "merged" : v.state === "opened" ? (v.draft || v.work_in_progress ? "draft" : "open") : "closed";
  return { url: v.web_url, title: v.title, state, why: null, checks, review, head: v.sha ? String(v.sha).toLowerCase() : null };
}

/** Does it need the owner's own merge word? The repo's gate command answers: exit 3 gated, 0 not, anything else unknown. */
async function gate(db: Database, run: Runner, repo: string | null, n: number): Promise<boolean | null> {
  const cmd = repo ? (getSetting<Record<string, string>>(db, "forge.gate_commands") ?? {})[repo] : null;
  if (!cmd) return null;
  const argv = String(cmd).replace(/\{n\}/g, String(n)).split(/\s+/).filter(Boolean);
  try { const r = await run(argv); return r.code === 3 ? true : r.code === 0 ? false : null; } catch { return null; }
}

// ---- docs ----

const DOC_RE = /(?:~\/|\/)?(?:[\w.-]+\/)*[\w.-]+\.(?:md|txt|tsv)\b/g;
const expandHome = (p: string) => (p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
/** A cited doc: where it was found (in the doc folders, or the brief roots), read inline when it is inside them. */
function readDoc(db: Database, cited: string) {
  const roots = briefRoots(db);
  const dirs = ((getSetting<string[]>(db, "moves.doc_dirs") ?? []).length ? getSetting<string[]>(db, "moves.doc_dirs") : roots).map((d) => { const p = resolve(expandHome(String(d))); try { return realpathSync(p); } catch { return p; } });
  const allowed = [...roots, ...dirs];
  const p = expandHome(cited);
  const tries = isAbsolute(p) ? [p] : dirs.flatMap((d) => [join(d, p), join(d, basename(p))]);
  const file = tries.find((f) => { try { return existsSync(f) && statSync(f).isFile(); } catch { return false; } }) ?? null;
  if (!file) return { cited, path: null, found: false, allowed: false, content: null, bytes: 0 };
  if (!briefAllowed(file, allowed)) return { cited, path: file, found: true, allowed: false, content: null, bytes: statSync(file).size };
  const bytes = statSync(file).size;
  const content = bytes > 400_000 ? null : redact(readFileSync(file, "utf8"));
  return { cited, path: file, found: true, allowed: true, content, bytes };
}

// ---- the detector, now ----

function detectorNow(db: Database, a: Ask, live: Map<string, Live>): { state: "waiting" | "fired" | "manual" | "closed"; text: string } {
  if (a.status !== "open") return { state: "closed", text: `${a.status}${a.closed_by ? ` by ${a.closed_by}` : ""}${a.closed_why ? `: ${a.closed_why}` : ""}` };
  const d = a.detector, arg = d.slice(d.indexOf(":") + 1);
  if (d === "manual") return { state: "manual", text: "by hand: it closes when the owner marks it done" };
  if (d.startsWith("source:")) {
    const id = /^needs:(\d+)$/.exec(arg)?.[1];
    return { state: "waiting", text: id ? `waiting: #${id} is still in your queue; this closes when it leaves it (done, or resolved elsewhere)` : `waiting: ${arg.replace(/^needs:/, "")} is still in your queue` };
  }
  if (d.startsWith("item:")) {
    const i = db.query<{ status: string; title: string }, [number]>("SELECT status, title FROM items WHERE id = ?").get(Number(arg));
    return { state: i && i.status === "open" ? "waiting" : "fired", text: i ? `${i.status === "open" ? "waiting" : "fired"}: #${arg} ${i.title} is ${i.status}` : `fired: #${arg} is gone` };
  }
  if (d.startsWith("merged:")) {
    const rs = mergedRefs(db, arg);
    const open = rs.filter((r) => r.row == null), done = rs.filter((r) => r.row != null);
    const word = (r: { ref: string }) => { const l = [...live.values()].find((x) => x.ref === r.ref || `${x.repo}${x.ref.replace(/^\w+/, "")}` === r.ref); return l && l.state !== "unknown" ? `${r.ref} ${l.state}` : r.ref; };
    return { state: open.length ? "waiting" : "fired", text: `${open.length ? `waiting: ${open.map(word).join(", ")}` : "fired"}${done.length ? `${open.length ? "; " : ": "}merged: ${done.map((r) => `${r.ref} (D${r.row})`).join(", ")}` : ""}` };
  }
  if (d.startsWith("ledger:")) {
    const [kind, ...w] = arg.split(":");
    return { state: "waiting", text: `waiting: a ${kind} row${w.length ? ` with "${w.join(":")}"` : ""} in the ledger, written after this move was filed` };
  }
  if (d.startsWith("approval:")) {
    const has = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'approval_requests'").get();
    const q = has ? db.query<{ state: string; what: string }, [number]>("SELECT state, what FROM approval_requests WHERE id = ?").get(Number(arg)) : null;
    return { state: q && q.state !== "pending" ? "fired" : "waiting", text: q ? `${q.state === "pending" ? "waiting" : "fired"}: approval request ${arg} (${q.what}) is ${q.state}` : `waiting: approval request ${arg} (not found)` };
  }
  if (d.startsWith("setting:")) {
    const [key, ...v] = arg.split("="), want = v.join("=");
    let cur = "?"; try { cur = String(getSetting(db, key)); } catch {}
    return { state: cur === want ? "fired" : "waiting", text: `${cur === want ? "fired" : "waiting"}: ${key} is ${cur}${cur === want ? "" : `, wants ${want}`}` };
  }
  return { state: "waiting", text: d };
}

// ---- the page ----

/** A terminal move as a script to copy: its lines split at "then" or ";" (the owner reads it before running it). */
export function scriptOf(a: Pick<Ask, "text" | "title" | "id">): string {
  const parts = a.text.split(/\s*(?:;|,?\s+then\s+|\s+\(or:\s*)\s*/i).map((x) => x.replace(/\)\s*$/, "").trim()).filter(Boolean);
  return [`# move: ${a.title}`, "# read each line, then run it in a terminal of your own", ...parts.map((p) => (/^(chaos|om|om-\w+|git|gh|glab|bun|npm|npx|ssh|fleetq)\b/.test(p) ? p : `# ${p}`))].join("\n");
}

export async function moveDetail(db: Database, id: number, o: { live?: boolean; run?: Runner; fresh?: boolean } = {}) {
  const a = get(db, id);
  const run = o.run ?? realRunner;
  const rows = numbered(db).moves, row = rows.find((r) => r.ids.includes(id)) ?? null;
  const links: number[] = JSON.parse(a.links || "[]");
  const itemQ = db.query<{ id: number; title: string; status: string; run_state: string; owner_pane: string; claimed_by: string | null; needs_you: number; meta: string; link: string; kind: string }, [number]>(
    "SELECT id, title, status, run_state, owner_pane, claimed_by, needs_you, meta, link, kind FROM items WHERE id = ?");
  const ids = [...new Set([...links, ...(a.step_id != null ? [a.step_id] : [])])];
  const items = ids.map((x) => itemQ.get(x)).filter(Boolean).map((i) => ({ id: i!.id, title: i!.title, kind: i!.kind, status: i!.status === "open" ? i!.run_state || "unowned" : i!.status, needs_you: !!i!.needs_you, pane: i!.claimed_by || i!.owner_pane || null, note: i!.meta, link: i!.link || null }));
  // The goal step it unblocks, as the goal numbers it.
  const g = a.goal_id != null ? (goalsView(db).goals as any[]).find((x) => x.id === a.goal_id) ?? null : null;
  const st = g && a.step_id != null ? g.steps.find((s: any) => s.id === a.step_id) ?? null : null;
  const goal = g ? { id: g.id, title: g.title, order: g.order, step: st ? { id: st.id, n: st.n, of: g.steps.length, title: st.title, state: st.state } : null } : null;
  // Who waits on it: the panes that own what it unblocks, and the agents whose open ledger row names it or its goal.
  let ledger: ReturnType<typeof ledgerRows> = [];
  try { ledger = ledgerRows(db); } catch { /* no ledger yet */ }
  const touch = new Set([...ids, ...(a.goal_id != null ? [a.goal_id] : [])]);
  const agents = [
    ...new Set(items.map((i) => i.pane).filter(Boolean) as string[]),
  ].map((pane) => ({ pane, via: "owns an item it unblocks" }));
  for (const r of ledger.filter((r) => r.current && r.status === "in progress" && r.links.some((l) => touch.has(l))))
    agents.push({ pane: r.agent || r.title.split(":")[0] || r.by, via: `D${r.id} in progress: ${r.title}` });
  // Evidence.
  const repoWords = new Set([...Object.keys(getSetting<Record<string, string>>(db, "forge.repos") ?? {}), ...Object.values(getSetting<Record<string, string>>(db, "import.repo_aliases") ?? {})].map((w) => String(w).toLowerCase()));
  const isItem = (n: number) => !!db.query("SELECT 1 FROM items WHERE id = ?").get(n);
  const said = [a.title, a.text, a.why, a.unblocks, ...items.map((i) => `${i.title}\n${i.note}`)].join("\n");
  // A bare !N names a merge request: when exactly one repo in forge.repos lives on GitLab, it is that repo's.
  const gitlabs = Object.entries(getSetting<Record<string, string>>(db, "forge.repos") ?? {}).filter(([, v]) => String(v).startsWith("gitlab:")).map(([k]) => k.toLowerCase());
  const refs = refsOf(said, repoWords, isItem).map((r) => (!r.repo && r.sigil === "!" && gitlabs.length === 1 ? { ...r, repo: gitlabs[0], ref: `${gitlabs[0]}!${r.n}` } : r))
    .filter((r, i, all) => all.findIndex((x) => x.ref === r.ref) === i)
    .filter((r, _i, all) => r.repo || !all.some((x) => x.repo && x.sigil === r.sigil && x.n === r.n)); // a bare #N that a repo's #N names already
  const merged = new Map(mergedRefs(db, refs.map((r) => r.ref).join(",")).map((x) => [x.ref, x.row]));
  const live = new Map<string, Live>();
  await Promise.all(refs.map(async (r) => {
    const f = forgeOf(db, r.repo);
    const base: Live = { ref: r.ref, repo: r.repo, n: r.n, where: f ? `${f.provider}:${f.path}` : null, url: null, title: null, state: "unknown", why: f ? null : r.repo ? `no forge.repos entry for ${r.repo}` : "no repo named", checks: null, review: null, gated: null, merged_by: merged.get(r.ref) ?? null, head: null };
    if (f && o.live) {
      try { Object.assign(base, o.fresh ? await view(run, f, r.n) : await cached(`view:${base.where}:${r.n}`, () => view(run, f, r.n))); } catch (e) { base.why = `couldn't read it: ${String((e as Error).message).slice(0, 160)}`; }
      if (base.state === "open" || base.state === "draft") base.gated = await cached(`gate:${r.repo}:${r.n}`, () => gate(db, run, r.repo, r.n));
    }
    if (base.state === "unknown" && base.merged_by != null) base.state = "merged";
    live.set(r.ref, base);
  }));
  // Ledger rows: those that name what it unblocks, its goal, a D id it cites, or a merge of a ref it names.
  const cites = new Set([...said.matchAll(/\bD(\d+)\b/g)].map((m) => Number(m[1])));
  const mergeRows = new Set([...merged.values()].filter((x): x is number => x != null));
  const rowsOut = ledger.filter((r) => r.current && r.kind !== "review" && (cites.has(r.id) || mergeRows.has(r.id) || r.links.some((l) => ids.includes(l))))
    .slice(-20).reverse()
    .map((r) => ({ id: r.id, at: r.at, kind: r.kind, title: r.title, status: r.shown_status, recommended: r.recommended, chosen: r.chosen, why: r.status_why, by: r.by, media: r.media ? r.media.split(",").length : 0 }));
  // Docs: the ones it names, then any path in what it says.
  const cited = [...new Set([...(JSON.parse(a.docs || "[]") as string[]), ...[...said.matchAll(DOC_RE)].map((m) => m[0]).filter((p) => !/^(?:AGENTS|README|CHANGELOG)\.md$/.test(p))])];
  const tilde = (p: string | null) => (p && p.startsWith(`${homedir()}/`) ? `~${p.slice(homedir().length)}` : p);
  const docs = cited.map((c) => readDoc(db, c)).map((d) => ({ ...d, cited: tilde(d.path) ?? d.cited, path: tilde(d.path) })).filter((d, i, all) => !d.path || all.findIndex((x) => x.path === d.path) === i); // one per file
  const { events } = show(db, id);
  const qa = events.filter((e: any) => e.kind === "question" || e.kind === "answer").map((e: any) => ({ kind: e.kind, at: e.at, by: e.by, text: e.text }));
  return {
    id, n: row?.n ?? null, of: rows.length, status: a.status,
    type: moveType(a), state: a.state ?? "", state_why: a.state_why ?? "", approval_id: a.approval_id ?? null, qa, script: scriptOf(a),
    filer: { pane: a.filer_pane ?? "", kind: a.filer_kind ?? "", session: a.filer_session ?? "" }, delivery: a.delivery ? JSON.parse(a.delivery) : null,
    title: a.title, text: a.text, where: a.where_, where_word: WHERE_WORD[a.where_] ?? a.where_, op: a.op, op_args: JSON.parse(a.op_args || "{}"),
    fold: row && row.members.length ? { title: row.title, members: row.members } : null,
    why: a.why || null,
    cost: { cost: a.cost, word: COST_WORD[a.cost] ?? a.cost, cap: a.cap || null, note: a.cost === "irreversible" ? "it can't be taken back once done" : a.cost === "credential" ? "it uses a login or a credential, at your own terminal" : a.cost === "paid" ? `it spends money, up to ${a.cap}` : "it costs nothing" },
    unblocks: { text: a.unblocks || null, count: a.unblocks_n, goal, items, agents, after: row?.after ?? null, after_id: a.after_id },
    evidence: { refs: refs.map((r) => live.get(r.ref)!).filter(Boolean), ledger: rowsOut, docs, media: { items: ids, decisions: rowsOut.filter((r) => r.media).map((r) => r.id) } },
    detector: { spec: a.detector, ...detectorNow(db, a, live) },
    history: events, by: a.by, created_at: a.created_at, source: a.source,
  };
}

/** GET /api/moves/<id>[?live=0]: one move in full (live PR and MR states unless live=0). */
export async function handle(db: Database, url: URL): Promise<Response | null> {
  const m = /^\/api\/moves\/(\d+)$/.exec(url.pathname);
  if (!m) return null;
  try { return Response.json(await moveDetail(db, Number(m[1]), { live: url.searchParams.get("live") !== "0" })); }
  catch (e) { if (e instanceof BoardError) return Response.json({ ok: false, error: { code: e.code, message: e.message, fix: e.fix } }, { status: e.code === "not_found" ? 404 : 400 }); throw e; }
}
export const COMMANDS: Command[] = [
  {
    name: "ask.show", tool: "ask_show",
    summary: "One move in full, as its page shows it (/work/move/<id>): the exact line and its number, WHY, the cost, what it unblocks (the goal step as step N of M, the items and agents waiting), the evidence (each PR or MR it names, the ledger rows with recommended and chosen, the docs it cites, read inline), its done-detector and how it stands, and its history. --live reads each PR and MR's state from its forge (forge.repos).",
    props: { id: { type: "integer", description: "the ask id (ask list prints it)" }, live: { type: "boolean", description: "read each PR and MR's live state (gh, glab)" } }, required: ["id"], positional: ["id"],
    run: (db, a) => moveDetail(db, a.id, { live: !!a.live }),
  },
];
