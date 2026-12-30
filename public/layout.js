// The Board's cards on the page (docs/board-layouts.md). The page is stateless: which cards there are comes from the
// cards rows (cards.ts) and where each sits from the viewer's layout (layouts.ts), both read from GET /api/layouts. Every
// card is one cell of a grid (gridstack.js, public/vendor/): the built-in cards (Compute, Your moves, Running now,
// Goals, Spend, Schedules, Review, Health, Panes), one per table and the Inbox, and the generic cards anyone adds from
// the CLI (query, metric, note, link, canvas). Customize (off by default, so a click never drags by accident) makes
// them movable (the pen left of the gear, or `e`): drag to move, drag an edge or corner to resize, × to hide, the catalogue to add one back, arrows to
// move and Shift+arrows to resize from the keyboard. Every change saves itself (public/autosave.js); Undo and History
// step back. Each breakpoint (desktop, laptop, phone) keeps its own layout. With no server identity the layout lives
// in this browser.
(() => {
  const L = globalThis.LayoutCore;
  if (!L) return;
  const LOCAL_KEY = "chaos.layouts.v2";
  const DATA_EVERY = 60_000;
  const S = { loaded: false, loading: null, local: false, user: null, cards: [], layouts: {}, presets: [], editing: false, data: {}, dataAt: 0 };
  const hiddenNow = new Set(); // cards hidden since the grid was drawn
  let grid = null, gridBp = null, gridSig = "", wrap = null, gridEl = null, live = null, tray = null, reg = null, busy = false, status = null;

  const bpNow = () => L.breakpointFor(innerWidth).id;
  const cols = (bp) => L.BP[bp].columns;
  const say = (msg) => { if (live) live.textContent = msg; };
  const redraw = () => globalThis.Glance?.render();
  const cardOf = (key) => S.cards.find((c) => c.key === key);
  const titleOf = (key) => cardOf(key)?.title ?? key;

  // ---- state: the server's (cards and the viewer's layout rows), else this browser's ----
  function localDiffs() { try { const o = JSON.parse(localStorage.getItem(LOCAL_KEY) || "{}"); return o && typeof o === "object" ? o : {}; } catch { return {}; } }
  function resolveLocal() {
    const d = localDiffs();
    const desk = L.merge(L.defaults("desktop", S.cards), d.desktop ?? {}, cols("desktop"));
    S.layouts = Object.fromEntries(L.BREAKPOINTS.map((b) => {
      const defs = L.defaults(b.id, S.cards, b.id === "phone" ? desk : undefined);
      const placements = b.id === "desktop" ? desk : L.merge(defs, d[b.id] ?? {}, b.columns);
      const diff = L.diff(defs, placements);
      return [b.id, { breakpoint: b.id, columns: b.columns, diff, custom: L.changes(diff) > 0, placements: L.order(placements) }];
    }));
  }
  /** Take a GET /api/layouts answer (or the copy the server put into the page). */
  function use(j) {
    Object.assign(S, { user: j.user ?? null, cards: j.cards, layouts: j.layouts, presets: j.presets ?? [], local: !j.user });
    if (S.local) resolveLocal();
    S.loaded = true;
  }
  async function load() {
    try {
      const r = await uiFetch("/api/layouts", { cache: "no-store" }); // the page's token: without it the server reads another caller's layouts (http-gate.ts)
      const j = r.ok ? await r.json() : null;
      if (!j?.cards) throw new Error("no cards");
      use(j);
    } catch { Object.assign(S, { local: true, presets: [], loaded: true }); if (S.cards.length) resolveLocal(); }
    loadData(true);
  }
  // The served page carries the cards and layouts (server.ts), so the Board's first drawing is its grid.
  if (globalThis.PageState?.seed.layouts?.cards) use(PageState.seed.layouts);
  /** What the query and metric cards show, read in one go at its own slow pace. */
  async function loadData(force = false) {
    if (!S.cards.some((c) => c.kind === "query" || c.kind === "metric")) return;
    if (!force && Date.now() - S.dataAt < DATA_EVERY) return;
    S.dataAt = Date.now();
    try { const j = await (await fetch("/api/cards/data", { cache: "no-store" })).json(); S.data = Object.fromEntries((j.cards ?? []).map((d) => [d.key, d])); redraw(); } catch { /* keep the last answer */ }
  }
  const defsFor = (bp) => L.defaults(bp, S.cards, bp === "phone" ? S.layouts.desktop?.placements : undefined);

  // ---- saving: optimistic, debounced, retried (public/autosave.js) ----
  const saver = globalThis.Autosave?.create({
    delay: 500,
    onState: (s, info) => status?.show(s, info),
    save: async ({ bp, placements }) => {
      if (S.local) {
        const d = localDiffs();
        const diff = L.fromPlacements(placements, bp, defsFor(bp)).diff;
        if (L.changes(diff)) d[bp] = diff; else delete d[bp];
        localStorage.setItem(LOCAL_KEY, JSON.stringify(d));
        resolveLocal();
        return true;
      }
      const r = await uiFetch("/api/layouts", { method: "PUT", keepalive: true, headers: { "content-type": "application/json" }, body: JSON.stringify({ breakpoint: bp, placements }) });
      if (!r.ok) return false;
      const j = await r.json();
      if (j?.result?.placements) S.layouts[bp] = j.result;
      return true;
    },
  });
  addEventListener("pagehide", () => saver?.flush());
  /** The grid as it is now, as a whole layout: every card shown with its place, every other card hidden. */
  function snapshot() {
    const at = new Map(grid.getGridItems().map((el) => [el.getAttribute("gs-id"), el.gridstackNode]));
    // A card off the grid is hidden only when someone hid it; one the page has nothing to draw for keeps its place.
    return (S.layouts[gridBp]?.placements ?? []).map((p) => { const n = at.get(p.id); return n ? { id: p.id, x: n.x, y: n.y, w: n.w, h: n.h, hidden: false } : { id: p.id, x: p.x, y: p.y, w: p.w, h: p.h, hidden: p.hidden || hiddenNow.has(p.id) }; });
  }
  function changed() {
    if (!grid || !S.editing) return;
    for (const el of grid.getGridItems()) { const n = el.gridstackNode, s = el.querySelector(".glsize"); if (n && s) s.textContent = `${n.w}×${n.h}`; }
    const placements = snapshot();
    S.layouts[gridBp] = { ...S.layouts[gridBp], placements: placements.map((p) => ({ ...(S.layouts[gridBp].placements.find((q) => q.id === p.id) ?? {}), ...p })) }; // optimistic
    saver?.queue({ bp: gridBp, placements });
  }

  /** Run a layout op (or the browser fallback), then read the cards and layouts again and draw. */
  async function act(name, args, done) {
    if (busy) return false;
    busy = true;
    try {
      await saver?.flush();
      const r = await op(name, args, { refresh: false });
      if (!r.ok) return false;
      await load();
      gridSig = "";
      if (done) toast(done);
      redraw();
      return true;
    } finally { busy = false; }
  }
  async function resetBp() {
    const bp = bpNow();
    if (S.local) { saver?.cancel(); const d = localDiffs(); delete d[bp]; try { localStorage.setItem(LOCAL_KEY, JSON.stringify(d)); } catch {} resolveLocal(); gridSig = ""; redraw(); return; }
    await act("layout.reset", { breakpoint: bp }, `${L.BP[bp].label.toLowerCase()} layout back to the default (Undo brings yours back)`);
  }

  // ---- hide, add, keys ----
  function hide(key) {
    const el = gridEl?.querySelector(`.grid-stack-item[gs-id="${CSS.escape(key)}"]`);
    if (el) grid.removeWidget(el);
    hiddenNow.add(key);
    changed();
    drawCatalogue();
    say(`${titleOf(key)} hidden`);
  }
  function add(key) {
    const p = S.layouts[gridBp].placements.find((x) => x.id === key);
    const def = defsFor(gridBp).find((x) => x.id === key) ?? p;
    const card = cardOf(key), body = card && build(card);
    if (!p || !body) return;
    hiddenNow.delete(key);
    const el = item({ ...p, x: def.x, y: def.y, w: def.w, h: def.h, hidden: false }, gridBp, body);
    gridEl.append(el);
    grid.makeWidget(el);
    changed();
    drawCatalogue();
    el.focus();
    say(`${titleOf(key)} added`);
  }
  const where = (n, key) => `${titleOf(key)}: column ${n.x + 1}, row ${n.y + 1}, ${n.w} wide, ${n.h} tall`;

  // ---- drawing the cards ----
  /** A card's body, or null when the page has nothing to show for it now (the Panes tile without cmux). */
  function build(card) {
    try {
      const k = L.kind(card.kind);
      if (card.kind === "table") return globalThis.BoardTables?.card(Number(card.source)) ?? null;
      if (k?.builtin) return reg.has(card.kind) ? reg.build(card.kind) ?? null : null;
      return generic(card);
    } catch (e) { return h("section", { class: "gw gw-empty" }, h("span", {}, `${card.title}: couldn't draw (${e.message})`)); }
  }
  /**
   * A generic card, in the glance's own frame (Glance.widget). It opens the page the one mapping gives it (its link, else
   * where its source reads from: public/card-routes.js); a card with no route is not drawn.
   */
  function generic(c) {
    const G = globalThis.Glance;
    const id = `card-${c.kind}`, href = globalThis.CardRoutes?.card(c);
    if (!href) return null;
    if (c.kind === "query") {
      const d = S.data[c.key];
      return G.widget({ id, title: c.title, href, headline: d ? d.headline : "reading…", sub: d?.error ?? null, more: d?.more ?? 0, empty: d?.error ? `can't read: ${d.error}` : d ? "nothing matches" : "reading…",
        rows: (d?.rows ?? []).map((r) => G.row({ n: r.n, text: r.text, href: r.href ?? null, meta: [r.meta] })) });
    }
    if (c.kind === "metric") {
      const d = S.data[c.key];
      return G.widget({ id, title: c.title, href, empty: "reading…", body: d ? h("div", { class: "glmetric", title: c.source }, d.error ? h("span", { class: "muted" }, "can't read") : d.headline) : null });
    }
    if (c.kind === "note") return G.widget({ id, title: c.title, href, empty: "an empty note", body: c.text ? h("div", { class: "glnote markdown" }, globalThis.Markdown ? Markdown.render(c.text) : c.text) : null });
    if (c.kind === "link") return G.widget({ id, title: c.title, href, empty: "", body: h("div", { class: "gllink" }, c.text ? h("span", { class: "muted" }, c.text) : null, h("a", { "data-op": "focus", class: "chip", href }, "Open ↗")) });
    if (c.kind === "canvas") return G.widget({ id, title: c.title, href, headline: href, body: h("iframe", { class: "glcanvas", src: c.link, title: c.title, loading: "lazy", sandbox: "allow-same-origin allow-scripts" }) });
    return null;
  }
  function item(p, bp, body) {
    const c = cols(bp), card = cardOf(p.id);
    const min = p.min ?? card?.min ?? { w: 1, h: 1 }, max = p.max ?? card?.max ?? { w: 12, h: 50 };
    const el = h("div", { class: "grid-stack-item", "gs-id": p.id, "gs-x": p.x, "gs-y": p.y, "gs-w": p.w, "gs-h": p.h, "data-kind": card?.kind ?? "",
      "gs-min-w": Math.min(min.w, c), "gs-max-w": Math.min(max.w, c), "gs-min-h": min.h, "gs-max-h": max.h },
    h("div", { class: "grid-stack-item-content" }, body));
    if (S.editing) {
      el.tabIndex = 0;
      el.setAttribute("aria-label", `${where(p, p.id)}. Arrows move it, Shift with arrows resizes it, H hides it.`);
      el.append(h("div", { class: "glhandle" },
        h("span", { class: "glname" }, titleOf(p.id)),
        h("span", { class: "glsize" }, `${p.w}×${p.h}`),
        h("button", { type: "button", class: "glhide", "data-op": "card.hide", title: `hide ${titleOf(p.id)}`, "aria-label": `hide ${titleOf(p.id)}`, onclick: (e) => { e.stopPropagation(); hide(p.id); } }, "×")));
    }
    return el;
  }

  // ---- the Customize bar ----
  function presetPicker() {
    if (S.local) return null;
    const sel = h("select", { class: "chip", "data-op": "layout.preset.use", "aria-label": "switch to a preset", title: "switch every breakpoint to a saved preset" },
      h("option", { value: "" }, S.presets.length ? "Presets…" : "no presets yet"),
      ...S.presets.map((p, i) => h("option", { value: String(i) }, p.from ? `${p.name} (from ${p.from})` : p.name)));
    sel.onchange = () => { const p = S.presets[Number(sel.value)]; if (p) act("layout.preset.use", { name: p.name, ...(p.from ? { from: p.from } : {}) }, `switched to preset ${p.name}`); };
    return sel;
  }
  async function savePreset() {
    const name = prompt("Save every breakpoint's layout as a preset named:", "");
    if (name?.trim()) await act("layout.preset.save", { name: name.trim() }, `preset ${name.trim()} saved`);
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
        onclick: () => act("layout.restore", { version: v.version }, `version ${v.version} restored`) },
      `${new Date(v.at * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })} · ${v.what} · ${v.changes ? `${v.changes} card${v.changes === 1 ? "" : "s"} moved` : "default"}${v.current ? " · now" : ""}`)) : [h("span", { class: "muted" }, "no saved versions yet")]));
    });
    return d;
  }
  function editBar(bp) {
    const b = L.BP[bp];
    status ??= globalThis.Autosave?.chip() ?? null;
    return h("div", { class: "gledit", role: "toolbar", "aria-label": "Customize the Board" },
      h("button", { type: "button", class: "chip glsave", "data-op": "layout.save", onclick: stop, title: "stop arranging (every change is already saved)" }, "Done"),
      S.local ? null : h("button", { type: "button", class: "chip", "data-op": "layout.undo", onclick: () => act("layout.undo", { breakpoint: bpNow() }, "undone"), title: "undo the last change" }, "Undo"),
      historyMenu(),
      h("button", { type: "button", class: "chip", "data-op": "layout.reset", onclick: resetBp, title: `back to the default ${b.label.toLowerCase()} layout (Undo brings yours back)` }, "Reset to default"),
      h("span", { class: "glsep" }),
      presetPicker(),
      S.local ? null : h("button", { type: "button", class: "chip", "data-op": "layout.preset.save", onclick: savePreset }, "Save as preset"),
      S.local ? null : h("button", { type: "button", class: "chip", "data-op": "layout.preset.share", onclick: sharePreset, disabled: !S.presets.some((p) => !p.from) }, "Share preset"),
      status?.el ?? null,
      h("span", { class: "glhint muted" }, `${b.label} · ${b.columns} column${b.columns === 1 ? "" : "s"}${S.local ? " · saved in this browser" : ""} · drag to move, edges to resize, saves as you go`));
  }
  function drawCatalogue() {
    if (!tray) return;
    const shown = new Set(grid ? grid.getGridItems().map((el) => el.getAttribute("gs-id")) : []);
    const hidden = (S.layouts[gridBp]?.placements ?? []).filter((p) => !shown.has(p.id)).map((p) => cardOf(p.id)).filter((c) => c && build(c));
    tray.replaceChildren(h("span", { class: "gltitle" }, "Cards"),
      ...(hidden.length ? hidden.map((c) => h("button", { type: "button", class: "chip gladd", "data-op": "card.unhide", title: L.kind(c.kind)?.summary ?? c.kind, onclick: () => add(c.key) }, `+ ${c.title}`))
        : [h("span", { class: "muted" }, "every card is on the board; × on one hides it")]),
      h("span", { class: "glhint muted", title: "agents and the CLI add cards: chaos card kinds lists what a card can show" }, "new card: chaos card add query --title \"…\" --source '…'"));
  }

  function teardown() {
    if (grid) { try { grid.destroy(false); } catch {} }
    hiddenNow.clear();
    grid = null; gridBp = null; gridSig = ""; wrap = null; gridEl = null; live = null; tray = null;
  }
  function mount(root, bp, placements) {
    const cards = new Map(placements.filter((p) => !p.hidden).map((p) => { const c = cardOf(p.id); return [p.id, c ? build(c) : null]; }).filter(([, b]) => b));
    const shown = placements.filter((p) => cards.has(p.id));
    const sig = `${bp}|${S.editing}|${S.cards.map((c) => `${c.key}:${c.updated_at}`).join(",")}|${S.editing ? "" : shown.map((p) => `${p.id}:${p.x},${p.y},${p.w},${p.h}`).join(";")}`;
    if (wrap && root.contains(wrap) && gridSig === sig) {
      // The same grid: new data patched into each card in place (public/morph.js), places untouched (never mid-drag),
      // so a card's scroll, focus, hover and open popover survive the update.
      Morph.patch(wrap.querySelector(".glbar").firstChild, reg.tools);
      if (grid && !gridEl.classList.contains("gl-dragging")) {
        for (const el of grid.getGridItems()) { const b = cards.get(el.getAttribute("gs-id")), c = el.querySelector(".grid-stack-item-content"); if (b && c) Morph.children(c, [b]); }
      }
      return;
    }
    teardown();
    gridEl = h("div", { class: "grid-stack", style: `--gl-cols: ${cols(bp)}` });
    for (const p of L.order(shown)) gridEl.append(item(p, bp, cards.get(p.id)));
    live = h("div", { class: "gllive", "aria-live": "polite" });
    tray = S.editing ? h("div", { class: "gltray", "aria-label": "Card catalogue" }) : null;
    wrap = h("div", { class: `glayout${S.editing ? " editing" : ""}` }, h("div", { class: "glbar" }, reg.tools, S.editing ? editBar(bp) : null), tray, gridEl, live);
    root.replaceChildren(wrap);
    grid = GridStack.init({ column: cols(bp), cellHeight: L.ROW_PX, margin: 3, float: false, animate: true, staticGrid: !S.editing, resizable: { handles: "e,se,s,sw,w" } }, gridEl);
    grid.on("dragstart resizestart", () => gridEl.classList.add("gl-dragging"));
    grid.on("dragstop resizestop", () => { gridEl.classList.remove("gl-dragging"); changed(); });
    grid.on("change", changed);
    gridBp = bp; gridSig = sig;
    if (S.editing) { drawCatalogue(); wireEditing(); }
  }
  function wireEditing() {
    // While customizing, a click on a card arranges it rather than opening its view.
    wrap.addEventListener("click", (e) => { if (e.target.closest(".grid-stack") && !e.target.closest(".glhandle")) { e.preventDefault(); e.stopPropagation(); } }, true);
    wrap.addEventListener("keydown", (e) => {
      const el = e.target.closest?.(".grid-stack-item");
      if (!el || !grid || e.metaKey || e.ctrlKey || e.altKey) return;
      const n = el.gridstackNode, key = el.getAttribute("gs-id");
      if (["h", "H", "Delete", "Backspace"].includes(e.key)) { e.preventDefault(); hide(key); gridEl.querySelector(".grid-stack-item")?.focus(); return; }
      const d = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (!d || !n) return;
      e.preventDefault();
      grid.update(el, e.shiftKey ? { w: n.w + d[0], h: n.h + d[1] } : { x: Math.max(0, n.x + d[0]), y: Math.max(0, n.y + d[1]) });
      changed();
      el.focus();
      say(where(el.gridstackNode, key));
    });
  }

  function start() { S.editing = true; syncPen(); redraw(); }
  async function stop() { S.editing = false; syncPen(); await saver?.flush(); redraw(); }

  /**
   * The Board page's hook: draw every card the viewer sees on their grid. `r`: {has(kind), build(kind), tools}: the
   * builders of the built-in cards. Answers false (the page draws its own rows) only before the cards are read or
   * without the grid library.
   */
  function render(root, r) {
    reg = r;
    if (typeof GridStack === "undefined") return false;
    if (!S.loaded) { S.loading ??= load().then(redraw); return false; }
    if (!S.cards.length) return false;
    loadData();
    const bp = bpNow();
    if (bp !== gridBp && saver?.dirty) saver.flush();
    mount(root, bp, S.layouts[bp]?.placements ?? defsFor(bp));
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
  /** Is the grid drawing the cards (so the page leaves out its own table cards)? */
  const active = () => !!wrap && document.contains(wrap);

  // Enter on a card opens its view; while customizing it must not (the glance's own key handler runs after this one).
  addEventListener("keydown", (e) => { if (S.editing && e.key === "Enter" && wrap?.contains(e.target) && !e.target.closest("button, select, summary")) { e.preventDefault(); e.stopImmediatePropagation(); } }, true);
  let resizeT = 0;
  addEventListener("resize", () => { clearTimeout(resizeT); resizeT = setTimeout(() => { if (S.loaded && bpNow() !== gridBp) redraw(); }, 200); });
  // A card added or changed from the CLI shows up without a reload: the cards are read again every 30 s.
  setInterval(() => { if (S.loaded && !S.editing && document.visibilityState === "visible" && !saver?.dirty) load().then(redraw); }, 30_000);

  globalThis.BoardLayout = { render, flip, start, stop, active, state: S, reload: () => load().then(redraw) };
})();
