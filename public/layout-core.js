// Board layouts (docs/board-layouts.md): the widget catalogue, the built-in default preset and the pure folding of a
// saved layout. A layout is placed widgets {id, x, y, w, h, hidden, settings}; what is stored is only its DIFF from the
// default preset, so a widget added later still appears in its default place and "Reset to default" is deleting the diff.
// Runs in the browser (public/layout.js) and in Bun (layouts.ts, the CLI and tests) alike: no DOM, no fetch.
(() => {
  /** Breakpoints by viewport width, narrowest first. Each keeps its own layout. */
  const BREAKPOINTS = [
    { id: "phone", label: "Phone", max: 719, columns: 1 },
    { id: "laptop", label: "Laptop", max: 1439, columns: 12 },
    { id: "desktop", label: "Desktop", max: Infinity, columns: 12 },
  ];
  const BP = Object.fromEntries(BREAKPOINTS.map((b) => [b.id, b]));

  // Every widget the Board can place, in catalogue order, with its default place on a 12-column grid (desktop and
  // laptop) and the sizes it still reads well at. Heights are rows of ROW_PX. A widget the page does not build is
  // left out of the page, never out of a saved layout.
  const ROW_PX = 28;
  const WIDGETS = [
    { id: "compute", title: "Compute", summary: "every machine: CPU, memory, disk, fleetq jobs", at: { x: 0, y: 0, w: 12, h: 2 }, min: { w: 4, h: 1 }, max: { w: 12, h: 6 } },
    { id: "moves", title: "Your moves", summary: "what waits on you, in order", at: { x: 0, y: 2, w: 7, h: 6 }, min: { w: 3, h: 3 }, max: { w: 12, h: 14 } },
    { id: "running", title: "Running now", summary: "live runs: machine, elapsed, cost of cap", at: { x: 7, y: 2, w: 5, h: 6 }, min: { w: 3, h: 3 }, max: { w: 12, h: 14 } },
    { id: "goals", title: "Goals", summary: "each open goal's progress and next step", at: { x: 0, y: 8, w: 12, h: 7 }, min: { w: 4, h: 2 }, max: { w: 12, h: 14 } },
    { id: "spend", title: "Spend", summary: "dollars and tokens, 24 h and 7 d", at: { x: 0, y: 15, w: 3, h: 5 }, min: { w: 2, h: 2 }, max: { w: 12, h: 10 } },
    { id: "schedules", title: "Schedules", summary: "failed, never ran, next three", at: { x: 3, y: 15, w: 3, h: 5 }, min: { w: 2, h: 2 }, max: { w: 12, h: 10 } },
    { id: "review", title: "Review", summary: "ledger rows and self-grants to read", at: { x: 6, y: 15, w: 3, h: 5 }, min: { w: 2, h: 2 }, max: { w: 12, h: 10 } },
    { id: "health", title: "Health", summary: "logins, secrets, grants, quiet agents", at: { x: 9, y: 15, w: 3, h: 5 }, min: { w: 2, h: 2 }, max: { w: 12, h: 10 } },
    { id: "panes", title: "Panes", summary: "workspaces to close or merge", at: { x: 0, y: 20, w: 3, h: 5 }, min: { w: 2, h: 2 }, max: { w: 12, h: 10 } },
  ];
  const BY_ID = new Map(WIDGETS.map((w) => [w.id, w]));
  const FIELDS = ["x", "y", "w", "h"];
  const MAX_Y = 500;
  const MAX_SETTINGS = 20;

  const breakpointFor = (width) => BREAKPOINTS.find((b) => width <= b.max) ?? BREAKPOINTS[BREAKPOINTS.length - 1];
  const clampN = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
  /** Reading order: top to bottom, then left to right (the phone's one column, keyboard order). */
  const order = (ps) => [...ps].sort((a, b) => a.y - b.y || a.x - b.x || WIDGETS.findIndex((w) => w.id === a.id) - WIDGETS.findIndex((w) => w.id === b.id));

  /** Fit one placement into its widget's sizes and the grid's columns. */
  function clamp(p, columns) {
    const w = BY_ID.get(p.id);
    const minW = Math.min(w.min.w, columns), maxW = Math.min(w.max.w, columns);
    const out = { id: p.id, w: clampN(Math.round(p.w), minW, maxW), h: clampN(Math.round(p.h), w.min.h, w.max.h) };
    out.x = clampN(Math.round(p.x), 0, columns - out.w);
    out.y = clampN(Math.round(p.y), 0, MAX_Y);
    out.hidden = !!p.hidden;
    if (p.settings && Object.keys(p.settings).length) out.settings = { ...p.settings };
    return out;
  }

  /**
   * The default preset for a breakpoint. Desktop and laptop: the catalogue's places. Phone: one column in the reading
   * order of `base` (the viewer's own desktop layout when given, else the default), each at its desktop height.
   */
  function defaults(bpId, base) {
    const bp = BP[bpId];
    if (!bp) throw new Error(`no breakpoint ${bpId}`);
    const desk = WIDGETS.map((w) => ({ id: w.id, ...w.at, hidden: !!w.hidden }));
    if (bp.columns >= 12) return desk.map((p) => clamp(p, bp.columns));
    let y = 0;
    return order(base ?? desk).map((p) => {
      const out = clamp({ id: p.id, x: 0, y, w: 1, h: p.h, hidden: p.hidden }, bp.columns);
      if (!out.hidden) y += out.h;
      return out;
    });
  }

  /** A saved diff applied to the defaults: every catalogue widget, once, clamped. Unknown ids in the diff are dropped. */
  function merge(defs, diff, columns) {
    const d = diff && typeof diff === "object" ? diff : {};
    return defs.map((p) => {
      const o = d[p.id];
      if (!o || typeof o !== "object") return clamp(p, columns);
      const next = { ...p };
      for (const f of FIELDS) if (Number.isFinite(o[f])) next[f] = o[f];
      if (typeof o.hidden === "boolean") next.hidden = o.hidden;
      if (o.settings && typeof o.settings === "object") next.settings = { ...(p.settings ?? {}), ...o.settings };
      return clamp(next, columns);
    });
  }

  /** What a layout changes against the defaults, field by field: {id: {x?, y?, w?, h?, hidden?, settings?}}. */
  function diff(defs, placements) {
    const base = new Map(defs.map((p) => [p.id, p]));
    const out = {};
    for (const p of placements) {
      const b = base.get(p.id);
      if (!b) continue;
      const o = {};
      for (const f of FIELDS) if (p[f] !== b[f]) o[f] = p[f];
      if (!!p.hidden !== !!b.hidden) o.hidden = !!p.hidden;
      if (p.settings && JSON.stringify(p.settings) !== JSON.stringify(b.settings ?? {})) o.settings = p.settings;
      if (Object.keys(o).length) out[p.id] = o;
    }
    return out;
  }

  /**
   * Check a diff someone sent (the page, the CLI, a preset) and normalise it: known widgets only, numbers for places,
   * a flat object of scalars for settings; then merged and folded back, so a clamped or no-op field is not stored.
   * Returns {diff, placements} or throws an Error whose message names the field.
   */
  function check(input, bpId, defs) {
    const bp = BP[bpId];
    if (!bp) throw new Error(`breakpoint must be one of ${BREAKPOINTS.map((b) => b.id).join(", ")}`);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("a layout is an object: {widget id: {x, y, w, h, hidden, settings}}");
    for (const [id, o] of Object.entries(input)) {
      if (!BY_ID.has(id)) throw new Error(`no widget "${id}" (widgets: ${WIDGETS.map((w) => w.id).join(", ")})`);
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

  const changes = (d) => Object.keys(d ?? {}).length;
  const widget = (id) => BY_ID.get(id) ?? null;

  globalThis.LayoutCore = { BREAKPOINTS, BP, WIDGETS, ROW_PX, breakpointFor, defaults, merge, diff, check, clamp, order, changes, widget };
})();
