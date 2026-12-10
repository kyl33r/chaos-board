// Board search, shared by the browser palette (keys.js) and the server (CLI `board search`, MCP
// board_search). Pure: takes the board state (/api/state shape) and the index (/api/index shape).
(() => {
/** Fuzzy score of q in s: 0 = no match. Substring beats subsequence; word starts and contiguity score. */
function fuzzy(q, s) {
  if (!q) return 1;
  s = s.toLowerCase();
  const at = s.indexOf(q);
  if (at >= 0) return 1000 - at + (at === 0 || /\W/.test(s[at - 1]) ? 200 : 0) + q.length * 10;
  let score = 0, si = 0, run = 0;
  for (const c of q) {
    const f = s.indexOf(c, si);
    if (f < 0) return 0;
    run = f === si ? run + 1 : 0;
    score += 10 + run * 5 + (f === 0 || /\W/.test(s[f - 1]) ? 15 : 0) - Math.min(f - si, 10);
    si = f + 1;
  }
  return Math.max(1, score);
}

/**
 * Filter grammar, shared by the palette, the board's filter bar and the CLI:
 *   is:needs is:pinned pane:X table:"Y" state:draft|ready|merged
 *   tag:a tag:b  → both (AND);  tag:a,b → either (OR);  -tag:x → not x
 * Returns { f, words }: f.tags is a list of OR-groups that must all match; f.notTags excludes.
 */
function parseQuery(raw) {
  const f = {};
  const rest = raw.replace(/(^|\s)(-?)(is|pane|table|state|tag|sort|pstate|ostate):("([^"]*)"|(\S+))/gi, (_, lead, neg, k, __, quoted, bare) => {
    const v = (quoted ?? bare).toLowerCase();
    k = k.toLowerCase();
    if (k === "tag") {
      const names = v.split(",").map((t) => t.replace(/^#/, "")).filter(Boolean);
      if (neg) (f.notTags ??= []).push(...names); else if (names.length) (f.tags ??= []).push(names);
    } else if (k === "pstate" || k === "ostate") {
      const names = v.split(",").filter(Boolean);
      if (names.length) (f[k + "s"] ??= []).push(names);
    } else if (k === "sort") { f.sort = v.replace(/-desc$/, ""); f.desc = /-desc$/.test(v) || !!neg; }
    else if (k === "is") (f.is ??= []).push(v);
    else f[k] = v;
    return lead || " ";
  });
  return { f, words: rest.toLowerCase().split(/\s+/).filter(Boolean) };
}

/** Does an item pass the non-text filters? `t` is its table. */
function matchItem(i, t, f) {
  // is:a is:b = all of them; is:a,b = any of them. needs, pinned, or a status (running, queued, …).
  const isOne = (v) => (v === "needs" ? !!i.needs_you || i.run_state === "needs" : v === "pinned" ? !!i.pinned : i.run_state === v);
  if (f.is && !f.is.every((g) => g.split(",").some(isOne))) return false;
  if (f.pane && !(i.owner_pane || "").toLowerCase().includes(f.pane) && !(i.open || "").toLowerCase().includes(f.pane)) return false;
  if (f.table && !t.name.toLowerCase().includes(f.table)) return false;
  if (f.state && (i.kind !== "pr" || !(i.meta || "").toLowerCase().startsWith(f.state))) return false;
  const tags = i.tags ?? [];
  if (f.tags && !f.tags.every((group) => group.some((g) => tags.includes(g)))) return false;
  if (f.notTags && f.notTags.some((g) => tags.includes(g))) return false;
  if (f.ostates && !f.ostates.every((group) => group.some((g) => (i.owner_states ?? []).includes(g)))) return false;
  return true;
}

/** Item filter for a whole query: filters plus every word fuzzy-matching title, note, owner or tags. */
function itemFilter(query) {
  const { f, words } = parseQuery(query);
  return (i, t) => matchItem(i, t, f) && words.every((w) => fuzzy(w, `${i.title} ${i.meta} ${i.owner_pane} ${(i.tags ?? []).join(" ")}`) > 0);
}

/** Ranked, grouped results for a query. `S`: board state; `index`: {docs, tracker, closedPrs, secrets?}. */
function run(S, index, query) {
  const { f, words } = parseQuery(query);
  const hasFilter = Object.keys(f).length > 0;
  const score = (text) => words.reduce((acc, w) => (acc === 0 ? 0 : (() => { const x = fuzzy(w, text); return x ? acc + x : 0; })()), 1);
  const out = [];
  const ref = /^[!#]\d+$/.test(words[0] ?? "") && words.length === 1 ? words[0] : null;
  const refRe = ref && new RegExp(`(^|\\s)${ref}\\b`);
  const tables = [...S.focus.map((t, n) => ({ t, rank: n + 1 })), ...S.parked.map((t) => ({ t, rank: 50 })), { t: S.inbox, rank: 99 }];

  for (const { t, rank } of tables)
    for (const i of t.items) {
      if (!matchItem(i, t, f)) continue;
      if (ref && i.kind === "pr" && refRe.test(i.title)) { out.push({ kind: "item", s: 1e6, rank, i, t }); continue; }
      const s = score(`${i.title} ${i.meta} ${i.owner_pane} ${(i.tags ?? []).join(" ")}`);
      if (s) out.push({ kind: "item", s, rank, i, t });
    }
  if (f.state === "merged" || f.state === "closed" || ref)
    for (const c of index?.closedPrs ?? []) {
      const s = ref ? (refRe.test(c.title) ? 9e5 : 0) : score(c.title);
      if (s) out.push({ kind: "closed", s, rank: 100, c });
    }
  if (!hasFilter || (f.pane && Object.keys(f).length === 1)) {
    for (const p of [...S.focus.flatMap((t) => t.panes), ...S.untagged]) {
      if (f.pane && !p.name.toLowerCase().includes(f.pane)) continue;
      const s = score(`${p.name} ${p.state} ${p.workspace}`); if (s) out.push({ kind: "pane", s, rank: 98, p });
    }
  }
  if (!hasFilter) {
    for (const { t, rank } of tables) { const s = score(t.name); if (s) out.push({ kind: "table", s: s + 50, rank, t }); }
    for (const d of index?.docs ?? []) { const s = score(`${d.path} ${d.heading}`); if (s) out.push({ kind: "doc", s, rank: 100, d }); }
    for (const r of index?.tracker ?? []) { const s = score(`${r.n} ${r.text}`); if (s) out.push({ kind: "tracker", s, rank: 100, r }); }
    // Secrets inventory rows (metadata only), when the caller put them in the index.
    for (const x of index?.secrets ?? []) { const s = score(`${x.name} ${x.kind} ${x.machine} ${x.purpose} ${x.location} ${x.owner} ${x.used_by}`); if (s) out.push({ kind: "secret", s, rank: 100, x }); }
  }
  if (f.sort) {
    const its = sortItems(out.filter((r) => r.kind === "item").map((r) => ({ ...r.i, _r: r })), f.sort, f.desc);
    const rest = out.filter((r) => r.kind !== "item");
    out.length = 0;
    out.push(...its.map((x, n) => ({ ...x._r, s: 1e7 - n })), ...rest);
  }
  const ORDER = ["item", "table", "pane", "doc", "tracker", "secret", "closed"];
  const best = {};
  for (const r of out) best[r.kind] = Math.max(best[r.kind] ?? 0, r.s);
  out.sort((a, b) => (words.length || ref ? best[b.kind] - best[a.kind] : 0) || ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || b.s - a.s || a.rank - b.rank);
  // keep each kind together, capped
  const grouped = [];
  for (const k of [...new Set(out.map((r) => r.kind))]) grouped.push(...out.filter((r) => r.kind === k).slice(0, k === "item" ? 30 : 8));
  return grouped;
}

/**
 * Item order inside a table. "manual" keeps the owner's order (pinned first, then position); every
 * other key falls back to manual order to break ties. desc reverses the main key only.
 */
const SORTS = {
  manual: () => 0,
  created: (a, b) => b.created_at - a.created_at, // newest first
  updated: (a, b) => b.updated_at - a.updated_at, // last changed first
  title: (a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true }),
  priority: (a, b) => (a.priority ?? 9) - (b.priority ?? 9), // P0 first, none last
  needs: (a, b) => (b.needs_you ? 1 : 0) - (a.needs_you ? 1 : 0),
};
function sortItems(items, key = "manual", desc = false, tokens) {
  const by = key === "tokens" ? (a, b) => (tokens?.[b.id] ?? -1) - (tokens?.[a.id] ?? -1) : SORTS[key] ?? SORTS.manual;
  const idx = new Map(items.map((x, n) => [x.id, n]));
  return [...items].sort((a, b) => (desc ? -1 : 1) * by(a, b) || idx.get(a.id) - idx.get(b.id));
}

/** Pane filter for pstate: groups (pstate:a,b = any; repeated = all). */
function paneMatch(states, f) { return !f.pstates || f.pstates.every((g) => g.some((x) => (states ?? []).includes(x))); }

globalThis.BoardSearch = { run, fuzzy, parseQuery, matchItem, itemFilter, sortItems, paneMatch, SORT_KEYS: [...Object.keys(SORTS), "tokens"] };
})();
