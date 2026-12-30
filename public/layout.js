// Board layouts on the page (docs/board-layouts.md): the viewer's own arrangement of the Board's widgets, on a grid
// (gridstack.js, public/vendor/). The Board page hands its widget registry to BoardLayout.render(); with the default
// layout and Customize off it answers false and the page draws its own rows, so nothing changes for a viewer who never
// customizes. Customize (the pen left of the gear, or `e`; off by default) turns the widgets into a grid: drag to move, drag an edge or corner to resize,
// × to hide, the catalogue to add one back, arrows to move and Shift+arrows to resize from the keyboard. Every change
// saves itself (public/autosave.js); Undo and History step back, Done ends Customize. Each breakpoint (desktop, laptop, phone) keeps its own layout. Layouts live in the board's database per user
// (GET/PUT /api/layouts, the layout.* ops), as a diff from the default preset (public/layout-core.js); with no server
// identity they live in this browser instead.
(() => {
  const L = globalThis.LayoutCore;
  if (!L) return;
  const LOCAL_KEY = "chaos.layouts.v1";
  const S = { loaded: false, loading: null, local: false, user: null, layouts: {}, presets: [], editing: false, draft: null, draftBp: null, dirty: false };
  let grid = null, gridBp = null, gridSig = "", wrap = null, gridEl = null, live = null, reg = null, busy = false;

  const bpNow = () => L.breakpointFor(innerWidth).id;
  const cols = (bp) => L.BP[bp].columns;
  const clone = (ps) => ps.map((p) => ({ ...p, ...(p.settings ? { settings: { ...p.settings } } : {}) }));
  const say = (msg) => { if (live) live.textContent = msg; };
  const redraw = () => globalThis.Glance?.render();

  // ---- state: the server's (the viewer's rows in the board db), else this browser's ----
  function localDiffs() { try { const o = JSON.parse(localStorage.getItem(LOCAL_KEY) || "{}"); return o && typeof o === "object" ? o : {}; } catch { return {}; } }
  function resolveLocal() {
    const d = localDiffs();
    const desk = L.merge(L.defaults("desktop"), d.desktop ?? {}, cols("desktop"));
    S.layouts = Object.fromEntries(L.BREAKPOINTS.map((b) => {
      const placements = b.id === "desktop" ? desk : L.merge(L.defaults(b.id, desk), d[b.id] ?? {}, b.columns);
      const diff = L.diff(L.defaults(b.id, b.id === "phone" ? desk : undefined), placements);
      return [b.id, { breakpoint: b.id, columns: b.columns, diff, custom: L.changes(diff) > 0, changes: L.changes(diff), placements: L.order(placements) }];
    }));
  }
  async function load() {
    try {
      const r = await fetch("/api/layouts", { cache: "no-store" });
      const j = r.ok ? await r.json() : null;
      if (!j?.user) throw new Error("no identity");
      Object.assign(S, { user: j.user, layouts: j.layouts, presets: j.presets ?? [], local: false });
    } catch {
      Object.assign(S, { user: null, presets: [], local: true });
      resolveLocal();
    }
    S.loaded = true;
  }
  const defsFor = (bp) => (bp === "phone" ? L.defaults("phone", S.layouts.desktop?.placements) : L.defaults(bp));

  /** Run a layout op (or the browser fallback), then read the layouts again and draw. */
  async function act(name, args, done) {
    if (busy) return false;
    busy = true;
    try {
      const r = await op(name, args, { refresh: false });
      if (!r.ok) return false;
      await load();
      if (done) toast(done);
      return true;
    } finally { busy = false; }
  }
  /** Save one breakpoint's diff: to the board's db, or to this browser. Throws or answers false when it didn't land. */
  async function persist(bp, diff) {
    if (S.local) {
      const d = localDiffs();
      if (L.changes(diff)) d[bp] = diff; else delete d[bp];
      localStorage.setItem(LOCAL_KEY, JSON.stringify(d));
      resolveLocal();
      return true;
    }
    const r = await op("layout.save", { breakpoint: bp, diff }, { refresh: false, quiet: true });
    if (r.ok) S.layouts[bp] = r.result;
    return r.ok;
  }
  // Every change saves itself: optimistic, debounced, retried (public/autosave.js); `status` says so in the bar.
  let status = null;
  const saver = globalThis.Autosave?.create({ delay: 500, onState: (st, info) => status?.show(st, info), save: ({ bp, diff }) => persist(bp, diff) });
  addEventListener("pagehide", () => saver?.flush());

  // ---- edit mode ----
  function start() { Object.assign(S, { editing: true, draft: null, draftBp: null, dirty: false }); syncPen(); redraw(); }
  async function stop() { await saver?.flush(); Object.assign(S, { editing: false, draft: null, draftBp: null, dirty: false }); syncPen(); redraw(); }
  /** After a step back (undo, restore, reset, a preset): the draft starts again from the saved layout. */
  const fresh = () => { S.draft = null; S.draftBp = null; gridSig = ""; redraw(); };
  async function resetBp() {
    const bp = bpNow();
    saver?.cancel();
    if (S.local ? await persist(bp, {}) : await act("layout.reset", { breakpoint: bp }, `${L.BP[bp].label.toLowerCase()} layout back to the default (Undo brings yours back)`)) fresh();
  }
  async function undoBp() { await saver?.flush(); if (await act("layout.undo", { breakpoint: bpNow() }, "undone")) fresh(); }

  /** Read the grid's places into the draft (after a drag, a resize or a key). */
  function syncDraft() {
    if (!grid || !S.draft) return;
    const at = new Map(grid.getGridItems().map((el) => [el.gridstackNode?.id ?? el.getAttribute("gs-id"), el.gridstackNode]));
    S.draft = S.draft.map((p) => { const n = at.get(p.id); return n ? { ...p, x: n.x, y: n.y, w: n.w, h: n.h } : p; });
    S.dirty = true;
    for (const el of grid.getGridItems()) { const n = el.gridstackNode, s = el.querySelector(".glsize"); if (n && s) s.textContent = `${n.w}×${n.h}`; }
    saver?.queue({ bp: S.draftBp, diff: L.diff(defsFor(S.draftBp), S.draft) });
  }
  const where = (p) => `${L.widget(p.id)?.title ?? p.id}: column ${p.x + 1}, row ${p.y + 1}, ${p.w} wide, ${p.h} tall`;
  function hide(id) {
    const el = gridEl?.querySelector(`.grid-stack-item[gs-id="${CSS.escape(id)}"]`);
    if (el) grid.removeWidget(el);
    S.draft = S.draft.map((p) => (p.id === id ? { ...p, hidden: true } : p));
    S.dirty = true;
    syncDraft();
    drawCatalogue();
    say(`${L.widget(id)?.title ?? id} hidden`);
  }
  function add(id) {
    const def = defsFor(S.draftBp).find((p) => p.id === id);
    const p = { ...(S.draft.find((x) => x.id === id) ?? def), ...(def ? { x: def.x, y: def.y, w: def.w, h: def.h } : {}), hidden: false };
    S.draft = S.draft.map((x) => (x.id === id ? p : x));
    const el = item(p, S.draftBp);
    gridEl.append(el);
    grid.makeWidget(el);
    syncDraft();
    drawCatalogue();
    el.focus();
    say(`${where(p)}, added`);
  }

  // ---- drawing ----
  /** A widget's card, or null when the page has nothing to show for it now (the Panes tile without cmux). */
  function build(id) {
    if (!reg.has(id)) return null;
    try { return reg.build(id) ?? null; } catch (e) { return h("section", { class: "gw gw-empty" }, h("span", {}, `${L.widget(id)?.title ?? id}: couldn't draw (${e.message})`)); }
  }
  function item(p, bp, card = build(p.id)) {
    const w = L.widget(p.id), c = cols(bp);
    const el = h("div", { class: "grid-stack-item", "gs-id": p.id, "gs-x": p.x, "gs-y": p.y, "gs-w": p.w, "gs-h": p.h,
      "gs-min-w": Math.min(w.min.w, c), "gs-max-w": Math.min(w.max.w, c), "gs-min-h": w.min.h, "gs-max-h": w.max.h },
    h("div", { class: "grid-stack-item-content" }, card));
    if (S.editing) {
      el.tabIndex = 0;
      el.setAttribute("aria-label", `${where(p)}. Arrows move it, Shift with arrows resizes it, H hides it.`);
      el.append(h("div", { class: "glhandle" },
        h("span", { class: "glname" }, w.title),
        h("span", { class: "glsize" }, `${p.w}×${p.h}`),
        h("button", { type: "button", class: "glhide", "data-op": "layout.save", title: `hide ${w.title}`, "aria-label": `hide ${w.title}`, onclick: (e) => { e.stopPropagation(); hide(p.id); } }, "×")));
    }
    return el;
  }
  function presetPicker() {
    if (S.local) return null;
    const sel = h("select", { class: "chip", "data-op": "layout.preset.use", "aria-label": "switch to a preset", title: "switch every breakpoint to a saved preset" },
      h("option", { value: "" }, S.presets.length ? "Presets…" : "no presets yet"),
      ...S.presets.map((p, i) => h("option", { value: String(i) }, p.from ? `${p.name} (from ${p.from})` : p.name)));
    sel.onchange = async () => {
      const p = S.presets[Number(sel.value)];
      if (p && await act("layout.preset.use", { name: p.name, ...(p.from ? { from: p.from } : {}) }, `switched to preset ${p.name}`)) fresh();
    };
    return sel;
  }
  async function savePreset() {
    const name = prompt("Save every breakpoint's layout as a preset named:", "");
    if (name?.trim()) await act("layout.preset.save", { name: name.trim() }, `preset ${name.trim()} saved`) && redraw();
  }
  async function sharePreset() {
    const mine = S.presets.filter((p) => !p.from);
    if (!mine.length) return toast("save a preset first");
    const name = mine.length === 1 ? mine[0].name : prompt(`Share which preset? (${mine.map((p) => p.name).join(", ")})`, mine[0].name);
    if (!name?.trim()) return;
    const to = prompt(`Share "${name}" with (owner, or pane:<name>):`, "");
    if (to?.trim()) await act("layout.preset.share", { name: name.trim(), with: to.trim() }, `preset ${name.trim()} shared with ${to.trim()}`);
  }
  function historyMenu() {
    if (S.local) return null;
    const list = h("div", { class: "glhist" }, h("span", { class: "muted" }, "reading…"));
    const d = h("details", { class: "glmenu" }, h("summary", { class: "chip", title: "earlier versions of this breakpoint's layout" }, "History"), list);
    d.addEventListener("toggle", async () => {
      if (!d.open) return;
      await saver?.flush();
      const r = await op("layout.history", { breakpoint: bpNow(), limit: 15 }, { quiet: true, refresh: false });
      const vs = r.ok ? r.result.versions : [];
      list.replaceChildren(...(vs.length ? vs.map((v) => h("button", { type: "button", class: "glver", "data-op": "layout.restore", disabled: v.current, title: v.current ? "the layout now" : "put this version back",
        onclick: async () => { await saver?.flush(); if (await act("layout.restore", { version: v.version }, `version ${v.version} restored`)) fresh(); } },
      `${new Date(v.at * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })} · ${v.what} · ${v.changes ? `${v.changes} widget${v.changes === 1 ? "" : "s"} changed` : "default"}${v.current ? " · now" : ""}`)) : [h("span", { class: "muted" }, "no saved versions yet")]));
    });
    return d;
  }
  function editBar(bp) {
    const b = L.BP[bp];
    status ??= globalThis.Autosave?.chip() ?? null;
    return h("div", { class: "gledit", role: "toolbar", "aria-label": "Customize the Board" },
      h("button", { type: "button", class: "chip glsave", "data-op": "layout.save", onclick: stop, title: "stop arranging (every change is already saved)" }, "Done"),
      S.local ? null : h("button", { type: "button", class: "chip", "data-op": "layout.undo", onclick: undoBp, title: "undo the last change" }, "Undo"),
      historyMenu(),
      h("button", { type: "button", class: "chip", "data-op": "layout.reset", onclick: resetBp, title: `back to the default ${b.label.toLowerCase()} layout (Undo brings yours back)` }, "Reset to default"),
      h("span", { class: "glsep" }),
      presetPicker(),
      S.local ? null : h("button", { type: "button", class: "chip", "data-op": "layout.preset.save", onclick: savePreset }, "Save as preset"),
      S.local ? null : h("button", { type: "button", class: "chip", "data-op": "layout.preset.share", onclick: sharePreset, disabled: !S.presets.some((p) => !p.from) }, "Share preset"),
      status?.el ?? null,
      h("span", { class: "glhint muted" }, `${b.label} · ${b.columns} column${b.columns === 1 ? "" : "s"}${S.local ? " · saved in this browser" : ""} · drag to move, edges to resize, saves as you go`));
  }
  let tray = null;
  function drawCatalogue() {
    if (!tray) return;
    const hidden = S.draft.filter((p) => p.hidden && build(p.id));
    tray.replaceChildren(h("span", { class: "gltitle" }, "Widgets"),
      ...(hidden.length ? hidden.map((p) => { const w = L.widget(p.id); return h("button", { type: "button", class: "chip gladd", "data-op": "layout.save", title: w.summary, onclick: () => add(p.id) }, `+ ${w.title}`); })
        : [h("span", { class: "muted" }, "every widget is on the board; × on one hides it")]));
  }

  function teardown() {
    if (grid) { try { grid.destroy(false); } catch {} }
    grid = null; gridBp = null; gridSig = ""; wrap = null; gridEl = null; live = null; tray = null;
  }
  function mount(root, bp, placements) {
    const cards = new Map(placements.filter((p) => !p.hidden).map((p) => [p.id, build(p.id)]).filter(([, c]) => c));
    const shown = placements.filter((p) => cards.has(p.id));
    const sig = `${bp}|${S.editing}|${S.editing ? "" : shown.map((p) => `${p.id}:${p.x},${p.y},${p.w},${p.h}`).join(";")}`;
    if (wrap && root.contains(wrap) && gridSig === sig) {
      // The same grid: new data in each card, places untouched (never mid-drag).
      wrap.querySelector(".glbar").firstChild.replaceWith(reg.tools);
      if (grid && !grid.el.classList.contains("gl-dragging")) {
        const focused = document.activeElement?.closest?.(".grid-stack-item-content [data-card]")?.dataset.card;
        for (const el of grid.getGridItems()) { const c = cards.get(el.getAttribute("gs-id")); if (c) el.querySelector(".grid-stack-item-content")?.replaceChildren(c); }
        if (focused) gridEl.querySelector(`[data-card="${CSS.escape(focused)}"]`)?.focus({ preventScroll: true });
      }
      return;
    }
    teardown();
    gridEl = h("div", { class: "grid-stack", style: `--gl-cols: ${cols(bp)}` });
    for (const p of L.order(shown)) gridEl.append(item(p, bp, cards.get(p.id)));
    live = h("div", { class: "gllive", "aria-live": "polite" });
    tray = S.editing ? h("div", { class: "gltray", "aria-label": "Widget catalogue" }) : null;
    wrap = h("div", { class: `glayout${S.editing ? " editing" : ""}` }, h("div", { class: "glbar" }, reg.tools, S.editing ? editBar(bp) : null), tray, gridEl, live);
    root.replaceChildren(wrap);
    grid = GridStack.init({ column: cols(bp), cellHeight: L.ROW_PX, margin: 3, float: false, animate: true, staticGrid: !S.editing, resizable: { handles: "e,se,s,sw,w" } }, gridEl);
    grid.on("dragstart resizestart", () => gridEl.classList.add("gl-dragging"));
    grid.on("dragstop resizestop", () => { gridEl.classList.remove("gl-dragging"); syncDraft(); });
    grid.on("change", syncDraft);
    gridBp = bp; gridSig = sig;
    if (S.editing) { drawCatalogue(); wireEditing(); }
  }
  function wireEditing() {
    // While customizing, a click on a card arranges it rather than opening its view.
    wrap.addEventListener("click", (e) => { if (e.target.closest(".grid-stack") && !e.target.closest(".glhandle")) { e.preventDefault(); e.stopPropagation(); } }, true);
    wrap.addEventListener("keydown", (e) => {
      const el = e.target.closest?.(".grid-stack-item");
      if (!el || !grid || e.metaKey || e.ctrlKey || e.altKey) return;
      const n = el.gridstackNode, id = el.getAttribute("gs-id");
      if (["h", "H", "Delete", "Backspace"].includes(e.key)) { e.preventDefault(); hide(id); gridEl.querySelector(".grid-stack-item")?.focus(); return; }
      const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (!d || !n) return;
      e.preventDefault();
      grid.update(el, e.shiftKey ? { w: n.w + d[0], h: n.h + d[1] } : { x: Math.max(0, n.x + d[0]), y: Math.max(0, n.y + d[1]) });
      syncDraft();
      el.focus();
      say(where({ id, ...el.gridstackNode }));
    });
  }

  /**
   * The Board page's hook: draw the widgets on the viewer's grid when they have a layout for this breakpoint or are
   * customizing; answer false (the page draws its default rows) otherwise. `r`: {has(id), build(id), tools}.
   */
  function render(root, r) {
    reg = r;
    if (typeof GridStack === "undefined") return false;
    if (!S.loaded) { S.loading ??= load().then(redraw); return false; }
    const bp = bpNow(), lay = S.layouts[bp];
    if (!S.editing && !lay?.custom) { teardown(); return false; }
    if (S.editing && S.draftBp !== bp) { S.draft = clone(lay?.placements ?? defsFor(bp)); S.draftBp = bp; S.dirty = false; }
    mount(root, bp, S.editing ? S.draft : lay.placements);
    return true;
  }
  // The Customize button: the pen left of the gear in the top bar (public/index.html), pressed while customizing. Its
  // tooltip names the key the keymap gives it (board.customize, `e` by default).
  const pen = document.getElementById("customize-btn");
  function syncPen() {
    if (!pen) return;
    const key = globalThis.Keymap?.keyFor?.("board.customize");
    const k = key && key !== "none" ? ` (${Keymap.display(key)})` : "";
    pen.setAttribute("aria-pressed", String(S.editing));
    pen.title = S.editing ? `Done customizing${k}: every change is already saved` : `Customize the Board${k}`;
    pen.setAttribute("aria-label", S.editing ? "Done customizing the Board" : "Customize the Board");
  }
  /** Customize on, or off (the pen, its key). */
  function flip() { (S.editing ? stop : start)(); }
  pen?.addEventListener("click", flip);
  document.addEventListener("settingschange", syncPen); // a changed keymap changes the tooltip
  syncPen();

  // Enter on a card opens its view; while customizing it must not (the glance's own key handler runs after this one).
  addEventListener("keydown", (e) => { if (S.editing && e.key === "Enter" && wrap?.contains(e.target) && !e.target.closest("button, select, summary")) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
  let resizeT = 0;
  addEventListener("resize", () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (S.loaded && bpNow() !== gridBp && (gridBp || S.layouts[bpNow()]?.custom)) redraw(); }, 200); });

  globalThis.BoardLayout = { render, flip, start, stop, state: S, reload: () => load().then(redraw) };
})();
