// Resolved elsewhere (docs/permissions.md, "Resolved elsewhere"): a row waiting on the owner whose merge or go
// already happened another way. The owner approved the exact action directly (not through the pane's request), a
// merge row in the ledger names the same pull or merge request or commit, every entry of a merge train merged,
// the owner's own later ledger row cites the pending row, or the item a "go #N" names is closed. Each such row is
// marked with why, the evidence and the one line that closes it; nothing is closed or hidden here. The owner (or the
// row's pane) types the line, so a wrong match costs a look, never a lost ask.
//
//   chaos needs stale       the rows that look resolved, each with its evidence and its close line
import type { Database } from "bun:sqlite";
import type { Command } from "./api";
import type { NeedRow } from "./needs";
import { all as ledgerRows, type Out } from "./decisions";
import { pendingRequests } from "./owner-approvals";
import { askFor } from "./ask";
import { localDay } from "./clock";

export interface Resolved { why: string; evidence: string; close: string }

/** A pull or merge request reference: repo (when the text names one), # for GitHub or ! for GitLab, the number. */
interface Ref { repo: string | null; sigil: "#" | "!"; n: number }

const URL_RE = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)|https:\/\/[\w.-]+\/([\w.-]+(?:\/[\w.-]+)+)\/-\/merge_requests\/(\d+)/g;
const REF_RE = /(?<![\w/#!])((?:[\w.-]+\/)+[\w.-]+)?([#!])(\d{2,})\b/g;
const SHA_RE = /\b[0-9a-f]{7,40}\b/g;
const MERGE_WORD = /\bmerge[sd]?\b/i;
const GO_RE = /\bgo #?(\d+)\b/i;

/** The PR and MR refs a text names. A bare #N that is an item on this board is an item, not a PR. */
export function refsIn(text: string, isItem: (n: number) => boolean = () => false): Ref[] {
  const out: Ref[] = [];
  for (const m of text.matchAll(URL_RE)) out.push(m[1] ? { repo: m[1], sigil: "#", n: Number(m[2]) } : { repo: m[3], sigil: "!", n: Number(m[4]) });
  const bare = text.replace(URL_RE, " ");
  for (const m of bare.matchAll(REF_RE)) {
    const n = Number(m[3]);
    if (!m[1] && m[2] === "#" && isItem(n)) continue;
    out.push({ repo: m[1] ?? null, sigil: m[2] as "#" | "!", n });
  }
  return out;
}
/** Commit shas a text names: 7 to 40 hex characters with at least one digit and one letter. */
export const shasIn = (text: string) => [...text.toLowerCase().matchAll(SHA_RE)].map((m) => m[0]).filter((s) => /\d/.test(s) && /[a-f]/.test(s));

const sameRef = (a: Ref, b: Ref) => a.sigil === b.sigil && a.n === b.n && (!a.repo || !b.repo || a.repo.toLowerCase() === b.repo.toLowerCase());
const sameSha = (a: string, b: string) => a.startsWith(b) || b.startsWith(a);
const refText = (r: Ref) => `${r.repo ?? ""}${r.sigil}${r.n}`;
const quote = (s: string) => s.replace(/["\\$`]/g, "");

interface Facts {
  merges: { row: Out; refs: Ref[]; shas: string[] }[];
  ledger: Out[];
  approvals: { id: number; at: number; what: string; pane: string }[];
  itemState: (id: number) => string | null;
  isItem: (n: number) => boolean;
}

function facts(db: Database): Facts {
  const has = (t: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
  const itemQ = db.query<{ status: string; archived_at: number | null; trashed_at: number | null }, [number]>("SELECT status, archived_at, trashed_at FROM items WHERE id = ?");
  const itemState = (id: number) => { const i = itemQ.get(id); return !i ? null : i.trashed_at ? "deleted" : i.status !== "open" ? i.status : i.archived_at ? "archived" : "open"; };
  const isItem = (n: number) => itemState(n) != null;
  let ledger: Out[] = [];
  try { ledger = ledgerRows(db); } catch { /* no ledger yet */ }
  // A merge that happened: not the owner's approval of one (its own row), a train's queued or stopped row, or a reversed row.
  const merges = ledger.filter((r) => r.kind === "merge" && r.status === "applied" && r.shown_status !== "reversed"
    && !/^(owner approved:|queue )/i.test(r.title) && !/\b(stopped|not merged)\b/i.test(r.chosen)).map((row) => {
    const text = `${row.title} ${row.chosen} ${row.evidence}`;
    return { row, refs: refsIn(text, isItem), shas: shasIn(text) };
  });
  const approvals = has("owner_approvals") ? db.query<{ id: number; at: number; what: string; pane: string }, []>("SELECT id, at, what, pane FROM owner_approvals WHERE revoked_at IS NULL").all() : [];
  return { merges, ledger, approvals, itemState, isItem };
}

/** A merge row naming one of these refs or shas, or null. */
function mergedBy(f: Facts, refs: Ref[], shas: string[]): { row: Out; what: string } | null {
  for (const m of f.merges) {
    const r = refs.find((a) => m.refs.some((b) => sameRef(a, b)));
    if (r) return { row: m.row, what: refText(r) };
    const s = shas.find((a) => m.shas.some((b) => sameSha(a, b)));
    if (s) return { row: m.row, what: s.slice(0, 12) };
  }
  return null;
}

/** The merge or go a text asks for, done elsewhere: why and the evidence, or null. */
function doneElsewhere(f: Facts, text: string): { why: string; evidence: string } | null {
  if (MERGE_WORD.test(text)) {
    const m = mergedBy(f, refsIn(text, f.isItem), shasIn(text));
    if (m) return { why: `${m.what} merged (D${m.row.id}, ${localDay(m.row.at * 1000)})`, evidence: `D${m.row.id}: ${m.row.title}` };
  }
  const go = GO_RE.exec(text);
  if (go) {
    const n = Number(go[1]), st = f.itemState(n);
    if (st && st !== "open") return { why: `#${n} is ${st}`, evidence: `item #${n}` };
  }
  return null;
}

/** Every row of the list that looks resolved elsewhere, by its key (an item's is item:<id>). */
export function resolvedElsewhere(db: Database, rows: NeedRow[]): Map<string, Resolved> {
  const f = facts(db), out = new Map<string, Resolved>();
  const requests = new Map(pendingRequests(db).map((r) => [r.id, r]));
  const itemQ = db.query<{ title: string; meta: string; ask: string }, [number]>("SELECT title, meta, ask FROM items WHERE id = ?");
  for (const r of rows) {
    const key = r.key ?? (r.id != null ? `item:${r.id}` : "");
    if (!key) continue;
    let hit: { why: string; evidence: string } | null = null, close = "";
    if (key.startsWith("approval:")) {
      const q = requests.get(Number(key.slice(9)));
      if (!q) continue;
      const direct = f.approvals.find((a) => a.what === q.what && a.pane === q.pane && a.at >= q.at);
      if (direct) hit = { why: `approved directly as A${direct.id} (${localDay(direct.at * 1000)})`, evidence: `A${direct.id}: ${direct.what} for ${direct.pane}` };
      else if (q.kind === "merge-train" && r.clean?.train?.matches && r.clean.train.entries.length) {
        const by = r.clean.train.entries.map((e) => mergedBy(f, refsIn(e.ref), [e.sha]));
        if (by.every(Boolean)) hit = { why: `every entry of train ${r.clean.train.name} merged`, evidence: by.map((b) => `D${b!.row.id}`).join(" ") };
      } else hit = doneElsewhere(f, q.what);
      close = `chaos approval decline ${q.id}`;
    } else if (r.source === "decision" && r.decision) {
      const id = r.decision.id, cite = new RegExp(`\\bD${id}\\b`);
      const owner = f.ledger.find((x) => x.id > id && x.basis === "owner" && x.shown_status !== "reversed" && cite.test(`${x.title} ${x.chosen} ${x.evidence} ${x.status_why}`));
      if (owner) hit = { why: `the owner decided it in D${owner.id} (${localDay(owner.at * 1000)})`, evidence: `D${owner.id}: ${owner.title}` };
      else {
        const d = f.ledger.find((x) => x.id === id);
        hit = d ? doneElsewhere(f, `${d.title} ${d.recommended}`) : null;
      }
      close = `chaos decide supersede ${id} --status applied --basis owner --why "resolved elsewhere: ${hit ? quote(hit.why) : ""}"`;
    } else if ((r.source === "item" || r.source === "prompt") && r.id != null) {
      const it = itemQ.get(r.id);
      if (!it) continue;
      hit = doneElsewhere(f, `${it.title} ${askFor(it)}`);
      close = `chaos item done ${r.id} "resolved elsewhere: ${hit ? quote(hit.why) : ""}"`;
    }
    if (hit) out.set(key, { ...hit, close });
  }
  return out;
}

export function staleText(rows: (NeedRow & { resolved?: Resolved })[], total: number): string {
  if (!rows.length) return `none of the ${total} rows waiting on the owner looks resolved elsewhere`;
  return [...rows.flatMap((r) => [`${r.id != null ? `#${r.id}` : r.key}  ${r.title}`, `    resolved elsewhere: ${r.resolved!.why}  [${r.resolved!.evidence}]`, `    close: ${r.resolved!.close}`]),
    "", `${rows.length} of ${total} rows waiting on the owner look resolved elsewhere. Nothing was closed: the owner types each close line, or keeps the row.`].join("\n");
}

export const COMMANDS: Command[] = [
  {
    name: "needs.stale", tool: "needs_stale",
    summary: "Rows waiting on the owner whose merge or go already happened elsewhere (approved directly, a ledger merge row naming the same PR, MR or sha, every train entry merged, the owner's later row citing it, the item a go names closed), each with its evidence and the line that closes it. Read-only: nothing is closed.",
    props: {},
    run: async (db) => {
      const { needsList } = await import("./needs");
      const all = needsList(db), rows = all.filter((r) => (r as any).resolved);
      return { stale: rows, total: all.length, compact: staleText(rows as any, all.length) };
    },
  },
];

export async function handle(): Promise<Response | null> { return null; }

/**
 * A done-detector's merges (moves.ts, `--done-when merged:app!123,web#45`): each ref as written (an optional repo
 * word, # or !, the number) and the ledger's merge row that names it, or null while none does.
 */
export function mergedRefs(db: Database, refs: string): { ref: string; row: number | null }[] {
  const f = facts(db);
  return refs.split(/[\s,]+/).filter(Boolean).map((t) => {
    const m = /^(.*?)([#!])(\d+)$/.exec(t);
    if (!m) return { ref: t, row: null };
    // A repo word matches a ledger ref's last path part (app matches group/app); either side without one matches any.
    const repo = m[1] ? m[1].toLowerCase().split("/").pop()! : null, sigil = m[2], n = Number(m[3]);
    const hit = f.merges.find((x) => x.refs.some((r) => r.sigil === sigil && r.n === n && (!repo || !r.repo || r.repo.toLowerCase().split("/").pop() === repo)));
    return { ref: t, row: hit?.row.id ?? null };
  });
}
