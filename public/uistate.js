// Settings and page state on the page: one store, one write path, one change event (docs/layout.md, "Page state").
// The server puts every setting into the page it serves (<script id="page-seed">, server.ts), so the first paint already
// shows the saved page order, layout, theme and folds. PageState.get reads a key; PageState.set shows the change at
// once, saves it through settings.set, and on a refusal puts the old value back and says why. Every change, made here
// or read by refresh(), fires one "settingschange" event (detail.keys), and only when a value really changed. A new piece
// of page state is one settings.ts SCHEMA line (page.<page>.<what>) and no state code of its own.
(() => {
  let seed = {};
  try { seed = JSON.parse(document.getElementById("page-seed")?.textContent || "{}"); } catch {}
  const values = {}, kinds = {}, defaults = {};
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  /** Take settings rows ({key, value, kind, default}); answers the keys whose value changed. */
  function take(rows) {
    const changed = [];
    for (const r of rows ?? []) {
      kinds[r.key] = r.kind;
      if ("default" in r) defaults[r.key] = r.default;
      if (!(r.key in values) || !same(values[r.key], r.value)) { values[r.key] = r.value; changed.push(r.key); }
    }
    return changed;
  }
  take(seed.settings);

  function emit(keys) {
    if (!keys.length) return;
    globalThis.Appearance?.apply(values);
    globalThis.Keymap?.use(values["ui.keymap"]);
    document.dispatchEvent(new CustomEvent("settingschange", { detail: { keys } }));
  }

  const Q = { quiet: true, refresh: false };
  async function write(key, value, reset) {
    const r = reset
      ? await op("settings.reset", { key }, Q)
      : await op("settings.set", { key, value: value === null ? "null" : typeof value === "string" && kinds[key] !== "keymap" ? value : JSON.stringify(value) }, Q);
    return r.ok ? { ok: true, value: reset ? defaults[key] : r.result.value } : r;
  }
  // One save at a time per key, in order; a change made while one is saving wins over its answer. `fn` (update): the
  // value is worked out again from the server's value just before it is written, so two windows editing one list (a
  // fold here, a fold there) each add their own change instead of writing back the copy their page loaded with.
  const gen = {}, chain = {};
  async function fresh(key, fallback) {
    const r = await op("settings.get", { key }, Q);
    return r.ok && r.result?.value !== undefined ? r.result.value : fallback;
  }
  function change(key, value, reset, o = {}, fn = null) {
    const before = values[key], shown = reset ? defaults[key] : value;
    if (same(before, shown) && !chain[key] && !fn) return Promise.resolve({ ok: true, value: before });
    const mine = (gen[key] = (gen[key] ?? 0) + 1);
    if (!same(before, shown)) { values[key] = shown; emit([key]); }
    const run = (chain[key] ?? Promise.resolve()).then(async () => write(key, fn ? fn(await fresh(key, before)) : value, reset));
    const tail = (chain[key] = run.catch(() => ({ ok: false, error: "failed" })).finally(() => { if (chain[key] === tail) delete chain[key]; }));
    return tail.then((r) => {
      if (mine !== gen[key]) return r;
      const now = r.ok ? r.value : before;
      if (!same(values[key], now)) { values[key] = now; emit([key]); }
      if (!r.ok && !o.quiet && typeof toast === "function") toast(`couldn't save ${o.what ?? key}: ${r.error}`, "err");
      return r;
    });
  }

  // Page state this browser kept before it moved to the settings table: adopted once (when the setting is still its
  // default), then dropped. The appearance and theme copies were only mirrors of their settings.
  const LEGACY = [
    ["chaos.sidebar.folded", "page.sidebar.folded", (v) => JSON.parse(v)],
    ["chaos.approvals.folded", "page.approvals.folded", (v) => JSON.parse(v)],
    ["chaos.approvals.selfGrants", "page.approvals.self_grants", (v) => v !== "off"],
    ["chaos.glance.schedules", "page.board.schedules", String],
    ["stats.by", "page.spend.by", String],
    ["chaos.resources.machine", "page.resources.machine", String],
  ];
  function adoptLegacy() {
    let ls;
    try { ls = localStorage; if (!ls) return; } catch { return; }
    const adopt = (key, v) => { if (key in values && same(values[key], defaults[key]) && !same(v, defaults[key])) change(key, v, false, Q); };
    for (const [old, key, parse] of LEGACY) {
      const raw = ls.getItem(old);
      if (raw == null) continue;
      try { adopt(key, parse(raw)); } catch {}
      ls.removeItem(old);
    }
    const NEXT = "chaos.next.open.";
    const open = Object.keys(ls).filter((k) => k.startsWith(NEXT));
    if (open.length) adopt("page.next.open", open.filter((k) => ls.getItem(k) === "1").map((k) => k.slice(NEXT.length)));
    for (const k of [...open, "ui-prefs", "theme", "theme-glow"]) ls.removeItem(k);
  }
  if (seed.settings) addEventListener("DOMContentLoaded", adoptLegacy);

  globalThis.PageState = {
    /** Every setting's value (key → value); SETTINGS in the page scripts. Changed only through set, reset and refresh. */
    values,
    /** What else the server put into the page: the Board's cards and layouts (layout.js). */
    seed,
    get: (key) => values[key],
    /**
     * Show a new value at once and save it; answers {ok, value} or {ok: false, error}. "" puts a setting back to its
     * default ("string?" settings: none). o.what names it in the toast a refused save shows; o.quiet: no toast.
     */
    set: (key, value, o) => (value === "" && kinds[key] !== "string?" ? change(key, undefined, true, o) : change(key, value === "" ? null : value, false, o)),
    /** set() with a function of the current value: shown at once from this page's value, saved from the server's. */
    update: (key, fn, o) => change(key, fn(values[key]), false, o, fn),
    /** Put a setting back to its default. */
    reset: (key, o) => change(key, undefined, true, o),
    /** Take a fresh settings.list answer; tells listeners only about what changed. */
    refresh: (rows) => emit(take(rows)),
  };
})();
