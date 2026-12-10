// An item's ask: the exact action the master will take once the owner approves ("merge eval !512 at sha
// 232e7a10"). The item's own ask field wins; else the note's leading run: / say, else the first one in
// the note or title (askOf). Used by chaos mine, the approvals and the rows.
import type { Item } from "./store";

/**
 * The one-line ask from an item's note (or title): a leading "run:" or "say …" wins; else the first one
 * in the text (say "…", a `command`, or a run: line). Null when there is none.
 */
export function askOf(note: string | null | undefined): string | null {
  const n = String(note ?? "").trim();
  const say = (m: RegExpExecArray) => `say "${m[1].trim()}"`;
  const cmd = (s: string) => `run: ${s.replace(/^`|`$/g, "").trim()}`;
  // A leading ask is the ask.
  let m = /^run:\s*`([^`]+)`/i.exec(n) ?? /^run:\s*([^·\n]+)/i.exec(n);
  if (m) return cmd(m[1]);
  m = /^say[:\s]+[“"]([^”"]+)[”"]/i.exec(n);
  if (m) return say(m);
  // Else the first one in the text.
  const found = [
    [/\bsay[:\s]+[“"]([^”"]+)[”"]/i, say],
    [/\bsay[:\s]+'([^']+)'/i, say],
    [/`([^`]{3,})`/, (x: RegExpExecArray) => cmd(x[1])],
    [/\b(?:run|command|cmd):\s*([^·\n]+)/i, (x: RegExpExecArray) => cmd(x[1])],
  ].map(([re, f]) => { const x = (re as RegExp).exec(n); return x ? { at: x.index, ask: (f as (x: RegExpExecArray) => string)(x) } : null; }).filter(Boolean) as { at: number; ask: string }[];
  return found.sort((a, b) => a.at - b.at)[0]?.ask ?? null;
}

/** The item's ask, or "" when it has none. */
export function askFor(i: Pick<Item, "title" | "meta"> & { ask?: string }): string {
  return (i.ask ?? "").trim() || askOf(i.meta) || askOf(i.title) || "";
}
