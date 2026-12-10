// "Copy prompt": a short, self-contained markdown ask about one item, for pasting to any agent.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { CONFIG } from "./config";
import { state, type Item, type Pane } from "./store";
import { resolveItem } from "./jump";

const dataDir = () => CONFIG.dataDir;
const trackerPath = () => (CONFIG.trackerFile ? `${dataDir()}/${CONFIG.trackerFile}` : null);

/** Blank out anything shaped like a credential, in case a row or note ever carries one. */
export function redact(s: string): string {
  return s
    .replace(/\b(sk-[\w-]{10,}|gl(pat|ptt|dt)-[\w-]{10,}|gh[pousr]_\w{20,}|xox[abpr]-[\w-]{10,}|npm_\w{20,}|AKIA[0-9A-Z]{16})\b/g, "[redacted]")
    .replace(/\b((?:[A-Z][A-Z0-9_]*_)?(?:TOKEN|KEY|SECRET|PASSWORD|PASS))=\S+/g, "$1=[redacted]")
    .replace(/\beyJ[\w-]{8,}\.[\w-]{8,}(\.[\w-]+)?/g, "[redacted]")
    .replace(/\b(bearer)(\s+)\S{8,}/gi, "$1$2[redacted]")
    .replace(/\b(token|password)(\s*[:=]\s*)\S{8,}/gi, "$1$2[redacted]")
    .replace(/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, (m) => (/^https?:|\//.test(m) ? m : "[redacted]"));
}

const STOP = new Set("that this with from into your have will after before when what than then them they their only once each over also just more about which there where while".split(" "));
const words = (s: string) => new Set((s.toLowerCase().match(/[a-z0-9!#.]{4,}|![0-9]+|#[0-9]+/g) ?? []).filter((w) => !STOP.has(w)));

export interface TrackerRow { section: string; cells: string[]; raw: string }

export function trackerRows(): TrackerRow[] {
  const TRACKER = trackerPath();
  if (!TRACKER || !existsSync(TRACKER)) return [];
  const out: TrackerRow[] = [];
  let section = "";
  for (const l of readFileSync(TRACKER, "utf8").split("\n")) {
    if (l.startsWith("## ")) section = l.slice(3).trim();
    else if (/^\|\s*\d+\s*\|/.test(l)) out.push({ section, cells: l.split("|").slice(1, -1).map((c) => c.trim()), raw: l });
  }
  return out;
}

/** The tracker row sharing the most words with the item (at least 3, and over a third of the item's words). */
export function trackerMatch(i: Item, where: string) {
  // A PR matches the row that cites its ref (e.g. "!123", "#4567").
  const ref = i.kind === "pr" ? /(?:^|\s)(![0-9]+|#[0-9]+)\b/.exec(i.title)?.[1] : undefined;
  if (ref) {
    const re = new RegExp(`(^|[^0-9])${ref.replace(/[!#]/, "[!#]?")}\\b`);
    const hit = trackerRows().find((r) => re.test(r.cells.slice(1).join(" ")) && r.cells.join(" ").includes(ref[0]));
    if (hit) return hit;
  }
  const want = words(`${i.title} ${where}`);
  let best: { row: TrackerRow; score: number } | null = null;
  for (const row of trackerRows()) {
    const have = words(row.cells.slice(1).join(" "));
    const score = [...want].filter((w) => have.has(w)).length;
    if (!best || score > best.score) best = { row, score };
  }
  return best && best.score >= 3 && best.score > want.size / 3 ? best.row : null;
}

/** The needs.d line an imported item came from, verbatim. */
export function needsLine(i: Item): { file: string; line: string } | null {
  const m = /^auto:needs:(.+)$/.exec(i.source);
  const f = m && `${dataDir()}/needs.d/${m[1]}.tsv`;
  if (!f || !existsSync(f)) return null;
  const head = i.title.replace(/^(\S.*? \d+): /, "").slice(0, 40);
  const line = readFileSync(f, "utf8").split("\n").find((l) => l.split("\t")[2]?.includes(head));
  return line ? { file: `needs.d/${m![1]}.tsv`, line } : null;
}

function needsRow(i: Item): string | null {
  const n = needsLine(i);
  if (!n) return null;
  const [prio, at, text, w, note] = n.line.split("\t");
  return `${n.file} row (${prio}, ${at}): ${[note, w].filter(Boolean).join(" · ") || text}`;
}

export function itemPrompt(db: Database, i: Item): string {
  const s = state(db);
  const rank = s.focus.findIndex((t) => t.id === i.table_id);
  const table = rank >= 0 ? s.focus[rank] : s.parked.find((t) => t.id === i.table_id) ?? s.inbox;
  const place = rank >= 0 ? `ranked ${rank + 1} of ${s.focus.length}` : table === s.inbox ? "unsorted" : "parked";
  const status = [i.status, i.needs_you ? "needs the owner" : "", i.pinned ? "pinned" : ""].filter(Boolean).join(", ");
  const [where = "", ...noteParts] = (i.meta ?? "").split(" · ");
  const jump = resolveItem(db, i);
  const pane = i.owner_pane || jump?.pane?.name || (table as { panes?: Pane[] }).panes?.map((p) => p.name).join(", ");

  const links = [i.link, jump?.doc?.replace(`${homedir()}/`, "~/")].filter(Boolean);
  const bg: string[] = [];
  const t = trackerMatch(i, where);
  if (t) {
    const c = t.cells;
    bg.push(t.section === "Waiting on you" ? `Tracker (waiting on the owner #${c[0]}): ${c[1]} → ${c[2]}` : `Tracker (ask #${c[0]}, ${c[2]}): ${c[1]}`);
    if (t.section !== "Waiting on you" && c[3]) bg.push(`Where it stands: ${c[3]}${c[4] && c[4] !== "—" ? ` (owner ${c[4]})` : ""}`);
  }
  const n = needsRow(i);
  if (n) bg.push(n);

  const lines = [
    `## ${i.title}`,
    `- Table: ${table.name} (${place}) · status: ${status}`,
    pane ? `- ${pane.includes(", ") ? "Table panes" : "Owner pane"}: ${pane}` : "",
    links.length ? `- Links: ${links.join(" · ")}` : "",
    i.kind === "pr" && i.meta ? `- MR state: ${i.meta}` : where ? `- Where / note: ${[where, ...noteParts].join(" · ")}` : "",
    bg.length ? `\nBackground:\n${bg.slice(0, 4).map((b) => `- ${b}`).join("\n")}` : "",
    `\nTell me the current status and what's blocking it, with evidence.`,
  ];
  return redact(lines.filter(Boolean).join("\n"));
}
