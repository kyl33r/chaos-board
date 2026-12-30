// Board cards and layouts (docs/board-layouts.md), the pure part: the card kinds, the breakpoints, and the folding of a
// viewer's layout. The cards themselves are rows in the board's database (cards.ts): each has a key, a kind, its default
// place on a 12-column grid and the sizes it reads well at. A viewer's layout is stored only as its DIFF from those
// defaults, so a card added later still appears and "Reset to default" is deleting the diff. Places are packed the way
// the grid on the page packs them (no overlaps, everything moved up as far as it goes), so the CLI and the page agree.
// Runs in the browser (public/layout.js) and in Bun (cards.ts, layouts.ts, the CLI and tests): no DOM, no fetch.
(() => {
  /** Breakpoints by viewport width, narrowest first. Each keeps its own layout. */
  const BREAKPOINTS = [
    { id: "phone", label: "Phone", max: 719, columns: 1 },
    { id: "laptop", label: "Laptop", max: 1439, columns: 12 },
    { id: "desktop", label: "Desktop", max: Infinity, columns: 12 },
  ];
  const BP = Object.fromEntries(BREAKPOINTS.map((b) => [b.id, b]));
  const ROW_PX = 28;

  // The card kinds. A built-in kind draws one of the Board's own cards (one card each; `table` one per table, kept in
  // step with the tables). A generic kind is a card anyone can add from the CLI with no code: its params say what it
  // shows. `at` is a built-in card's default place; `size` the default size of a new card of that kind.
  const KINDS = [
    { kind: "compute", builtin: true, title: "Compute", summary: "every machine: CPU, memory, disk, fleetq jobs", at: { x: 0, y: 0 }, size: { w: 12, h: 2 }, min: { w: 4, h: 1 }, max: { w: 12, h: 6 } },
    { kind: "moves", builtin: true, title: "Your moves", summary: "what waits on you, in order", at: { x: 0, y: 2 }, size: { w: 7, h: 6 }, min: { w: 3, h: 3 }, max: { w: 12, h: 14 } },
    { kind: "running", builtin: true, title: "Running now", summary: "live runs: machine, elapsed, cost of cap", at: { x: 7, y: 2 }, size: { w: 5, h: 6 }, min: { w: 3, h: 3 }, max: { w: 12, h: 14 } },
    { kind: "goals", builtin: true, title: "Goals", summary: "each open goal's progress and next step", at: { x: 0, y: 8 }, size: { w: 12, h: 7 }, min: { w: 4, h: 2 }, max: { w: 12, h: 14 } },
    { kind: "spend", builtin: true, title: "Spend", summary: "dollars and tokens, 24 h and 7 d", at: { x: 0, y: 15 }, size: { w: 3, h: 5 }, min: { w: 2, h: 2 }, max: { w: 12, h: 10 } },
    { kind: "schedules", builtin: true, title: "Schedules", summary: "failed, never ran, next three", at: { x: 3, y: 15 }, size: { w: 3, h: 5 }, min: { w: 2, h: 2 }, max: { w: 12, h: 10 } },
    { kind: "review", builtin: true, title: "Review", summary: "ledger rows and self-grants to read", at: { x: 6, y: 15 }, size: { w: 3, h: 5 }, min: { w: 2, h: 2 }, max: { w: 12, h: 10 } },
    { kind: "health", builtin: true, title: "Health", summary: "logins, secrets, grants, quiet agents", at: { x: 9, y: 15 }, size: { w: 3, h: 5 }, min: { w: 2, h: 2 }, max: { w: 12, h: 10 } },
    { kind: "panes", builtin: true, title: "Panes", summary: "workspaces to close or merge", at: { x: 0, y: 100 }, size: { w: 3, h: 5 }, min: { w: 2, h: 2 }, max: { w: 12, h: 10 } },
    { kind: "table", builtin: true, per: "table", title: "Table", summary: "one table: its glance line and its top items", size: { w: 3, h: 5 }, min: { w: 2, h: 3 }, max: { w: 12, h: 12 } },
    { kind: "query", generic: true, title: "Query", summary: "a board query (items, ledger rows, runs or asks) with filters: a count and the top rows", size: { w: 4, h: 5 }, min: { w: 2, h: 2 }, max: { w: 12, h: 14 },
      params: { source: 'items <search filter> | ledger <link:N goal:N status:"in progress" kind:x project:x actor:x since:24h words> | runs [running|stale|done|failed|all] | asks', rows: "rows to show (default 5)" } },
    { kind: "metric", generic: true, title: "Metric", summary: "one number: a query's count, or spend and tokens", size: { w: 2, h: 3 }, min: { w: 2, h: 2 }, max: { w: 6, h: 6 },
      params: { source: "count <a query source> | spend 24h|7d | tokens 24h|7d" } },
    { kind: "note", generic: true, title: "Note", summary: "a note in markdown", size: { w: 4, h: 4 }, min: { w: 2, h: 2 }, max: { w: 12, h: 14 }, params: { text: "the markdown" } },
    { kind: "link", generic: true, title: "Link", summary: "a pinned page or view", size: { w: 2, h: 2 }, min: { w: 2, h: 2 }, max: { w: 6, h: 4 }, params: { link: "a board path, e.g. /approvals#ledger or /work/board/t/Launch", text: "one line under the title" } },
    { kind: "canvas", generic: true, title: "Canvas", summary: "a board page or view embedded in the card (a canvas, a ledger view)", size: { w: 6, h: 8 }, min: { w: 3, h: 4 }, max: { w: 12, h: 24 }, params: { link: "a board path, e.g. /approvals#ledger" } },
  ];
  const KIND = new Map(KINDS.map((k) => [k.kind, k]));
  const FIELDS = ["x", "y", "w", "h"];
  const MAX_Y = 1000;
  const MAX_SETTINGS = 20;

  const breakpointFor = (width) => BREAKPOINTS.find((b) => width <= b.max) ?? BREAKPOINTS[BREAKPOINTS.length - 1];
  const clampN = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  /** Reading order: top to bottom, then left to right (the phone's one column, keyboard order). */
  const order = (ps) => [...ps].sort((a, b) => a.y - b.y || a.x - b.x || String(a.id).localeCompare(String(b.id)));
  const hit = (a, b) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

  /** Fit one placement into its card's sizes and the grid's columns. A placement carries its card's min and max. */
  function clamp(p, columns) {
    const min = p.min ?? { w: 1, h: 1 }, max = p.max ?? { w: 12, h: 50 };
    const minW = Math.min(min.w, columns), maxW = Math.max(minW, Math.min(max.w, columns));
    const out = { id: p.id, w: clampN(Math.round(p.w), minW, maxW), h: clampN(Math.round(p.h), min.h, Math.max(min.h, max.h)) };
    out.x = clampN(Math.round(p.x), 0, columns - out.w);
    out.y = clampN(Math.round(p.y), 0, MAX_Y);
    out.hidden = !!p.hidden;
    out.min = { ...min }; out.max = { ...max };
    if (p.settings && Object.keys(p.settings).length) out.settings = { ...p.settings };
    return out;
  }

  /**
   * Pack placements the way the page's grid does: the keys in `first` keep their spot, every other card goes where it
   * asked unless that overlaps one already placed, then moves down until it fits; then each moves up as far as it can.
   */
  function pack(ps, columns, first = []) {
    const pri = new Map(first.map((k, i) => [k, i]));
    const rank = (p) => (pri.has(p.id) ? pri.get(p.id) : Infinity);
    const todo = ps.filter((p) => !p.hidden).map((p) => clamp(p, columns)).sort((a, b) => rank(a) - rank(b) || a.y - b.y || a.x - b.x || String(a.id).localeCompare(String(b.id)));
    const placed = [];
    for (const q of todo) { while (placed.some((o) => hit(o, q))) q.y++; placed.push(q); }
    for (const q of order(placed)) while (q.y > 0 && !placed.some((o) => o !== q && hit(o, { ...q, y: q.y - 1 }))) q.y--;
    const at = new Map(placed.map((q) => [q.id, q]));
    return ps.map((p) => at.get(p.id) ?? clamp(p, columns));
  }

  /**
   * The default layout for a breakpoint from the cards' default places (`cards`: {key, x, y, w, h, min, max}).
   * Desktop and laptop: those places, packed. Phone: one column in the reading order of `base` (the viewer's own
   * desktop layout when given, else the default), each at its desktop height.
   */
  function defaults(bpId, cards, base) {
    const bp = BP[bpId];
    if (!bp) throw new Error(`no breakpoint ${bpId}`);
    const desk = pack(cards.map((c) => ({ id: c.key, x: c.x, y: c.y, w: c.w, h: c.h, min: c.min, max: c.max, hidden: !!c.hidden })), 12);
    if (bp.columns >= 12) return desk;
    const lim = new Map(desk.map((p) => [p.id, p]));
    const src = (base ?? desk).filter((p) => lim.has(p.id));
    let y = 0;
    const seen = new Set();
    const out = order(src.filter((p) => !p.hidden)).map((p) => { seen.add(p.id); const q = clamp({ ...lim.get(p.id), x: 0, y, w: 1, h: p.h, hidden: false }, bp.columns); y += q.h; return q; });
    for (const p of desk) if (!seen.has(p.id)) out.push(clamp({ ...p, x: 0, y, w: 1, hidden: true }, bp.columns));
    return out;
  }

  /** A saved diff applied to the defaults: every card once, clamped and packed, the cards the viewer placed first. */
  function merge(defs, diff, columns) {
    const d = diff && typeof diff === "object" ? diff : {};
    const ps = defs.map((p) => {
      const o = d[p.id];
      if (!o || typeof o !== "object") return p;
      const next = { ...p };
      for (const f of FIELDS) if (Number.isFinite(o[f])) next[f] = o[f];
      if (typeof o.hidden === "boolean") next.hidden = o.hidden;
      if (o.settings && typeof o.settings === "object") next.settings = { ...(p.settings ?? {}), ...o.settings };
      return next;
    });
    return pack(ps, columns, Object.keys(d).filter((k) => d[k] && FIELDS.some((f) => Number.isFinite(d[k][f]))));
  }

  /** What a layout changes against the defaults, field by field: {key: {x?, y?, w?, h?, hidden?, settings?}}. */
  function diff(defs, placements) {
    const base = new Map(defs.map((p) => [p.id, p]));
    const out = {};
    for (const p of placements) {
      const b = base.get(p.id);
      if (!b) continue;
      const o = {};
      if (!p.hidden) for (const f of FIELDS) if (p[f] !== b[f]) o[f] = p[f];
      if (!!p.hidden !== !!b.hidden) o.hidden = !!p.hidden;
      if (p.settings && JSON.stringify(p.settings) !== JSON.stringify(b.settings ?? {})) o.settings = p.settings;
      if (Object.keys(o).length) out[p.id] = o;
    }
    return out;
  }

  /**
   * Check a diff someone sent (the page, the CLI, a preset) and normalise it: known cards only, whole numbers for places,
   * a flat object of scalars for settings; then merged, packed and folded back, so a clamped or no-op field is not stored.
   * Returns {diff, placements} or throws an Error whose message names the field.
   */
  function check(input, bpId, defs) {
    const bp = BP[bpId];
    if (!bp) throw new Error(`breakpoint must be one of ${BREAKPOINTS.map((b) => b.id).join(", ")}`);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("a layout is an object: {card key: {x, y, w, h, hidden, settings}}");
    const keys = new Set(defs.map((p) => p.id));
    for (const [id, o] of Object.entries(input)) {
      if (!keys.has(id)) throw new Error(`no card "${id}" (chaos card list)`);
      if (!o || typeof o !== "object" || Array.isArray(o)) throw new Error(`${id}: an object of x, y, w, h, hidden, settings`);
      for (const [k, v] of Object.entries(o)) {
        if (FIELDS.includes(k)) { if (!Number.isInteger(v)) throw new Error(`${id}.${k} must be a whole number`); }
        else if (k === "hidden") { if (typeof v !== "boolean") throw new Error(`${id}.hidden must be true or false`); }
        else if (k === "settings") {
          if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${id}.settings must be an object`);
          const ks = Object.keys(v);
          if (ks.length > MAX_SETTINGS) throw new Error(`${id}.settings: at most ${MAX_SETTINGS} keys`);
          for (const s of ks) if (!/^[a-z][a-z0-9_]{0,31}$/.test(s) || !["string", "number", "boolean"].includes(typeof v[s]) || String(v[s]).length > 200) throw new Error(`${id}.settings.${s}: a short name and a string, number or boolean`);
        } else throw new Error(`${id}: unknown field "${k}" (x, y, w, h, hidden, settings)`);
      }
    }
    const placements = merge(defs, input, bp.columns);
    return { diff: diff(defs, placements), placements };
  }

  /** A whole layout as the page's grid reports it ([{id, x, y, w, h, hidden}]) turned into a checked diff. */
  function fromPlacements(list, bpId, defs) {
    if (!Array.isArray(list)) throw new Error("placements is a list of {id, x, y, w, h, hidden}");
    const base = new Map(defs.map((p) => [p.id, p]));
    const sent = new Map();
    for (const p of list) {
      if (!p || !base.has(p.id)) continue; // a card removed since the page read it
      const o = {};
      for (const f of FIELDS) if (Number.isInteger(p[f])) o[f] = p[f];
      if (typeof p.hidden === "boolean") o.hidden = p.hidden;
      sent.set(p.id, o);
    }
    const ps = defs.map((b) => clamp({ ...b, ...(sent.get(b.id) ?? {}) }, BP[bpId].columns));
    return check(diff(defs, ps), bpId, defs);
  }

  /**
   * Move one card in a layout: before another (it takes that card's place and the rest make room), or to a cell.
   * Returns the new placements, packed.
   */
  function move(placements, key, to, columns) {
    const ps = placements.map((p) => ({ ...p }));
    const me = ps.find((p) => p.id === key);
    if (!me) throw new Error(`no card "${key}" in this layout`);
    me.hidden = false;
    if (to.before != null) {
      const t = ps.find((p) => p.id === to.before && !p.hidden);
      if (!t) throw new Error(`no card "${to.before}" shown in this layout`);
      if (t.id === key) return pack(ps, columns);
      const tx = t.x, ty = t.y;
      // Everything at or after the target in reading order steps down to make room.
      for (const p of ps) if (p !== me && !p.hidden && (p.y > ty || (p.y === ty && p.x >= tx))) p.y += me.h;
      me.x = tx; me.y = ty;
    } else { me.x = to.x; me.y = to.y; }
    return pack(ps, columns, [key]);
  }

  const changes = (d) => Object.keys(d ?? {}).length;
  const kind = (k) => KIND.get(k) ?? null;

  globalThis.LayoutCore = { BREAKPOINTS, BP, KINDS, ROW_PX, breakpointFor, defaults, merge, diff, check, fromPlacements, move, clamp, pack, order, changes, kind };
})();
