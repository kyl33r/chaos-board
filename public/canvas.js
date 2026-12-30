// The canvas web layer (docs/canvas.md): mounts one view of the canvas service (canvas.ts). The server lays the
// graph out and draws it as SVG cards (one visual grammar for every surface); this file wires it. Pan and zoom are
// @xyflow/system's XYPanZoom on d3-zoom (served as /vendor/xy.js): drag the background or scroll to pan, pinch or
// ctrl + scroll to zoom, the corner buttons zoom and fit. A minimap in the other corner shows where you are; a
// click on it moves there. Every node is clickable: a click opens its details in a panel (fetched by id), a
// double-click (or Open in the panel) goes to its page when it has more under it. Drag a card to pin it. The map
// autosaves (public/autosave.js) to the board's database through canvas.state, per user, view and page: pins, the
// selected node, where it is panned and zoomed, and which way it grows (Left→Right or Top→Bottom). The Key lists what
// each card's icon means.
(() => {
  const NS = "http://www.w3.org/2000/svg";
  const KIND = { root: "view", goal: "goal", run: "agent run", decision: "decision", action: "action", grant: "grant", ask: "waits on you", more: "more", day: "day" };
  const slug = (s) => String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "none";
  const MIN = 0.2, MAX = 2, READABLE = 0.55;
  /** The pan and zoom library (/vendor/xy.js, server-bundled), loaded once, the first time a map mounts. */
  let xy = null;
  const xyReady = () => (xy ??= globalThis.XY ? Promise.resolve() : new Promise((done) => {
    const s = document.createElement("script");
    s.src = "/vendor/xy.js"; s.onload = done; s.onerror = done;
    document.head.append(s);
  }));

  /** Go to a node's page: a canvas page in place (the router keeps one shell), any other page by URL. */
  function go(href) {
    if (!href) return;
    if (href.startsWith("/map/") && typeof showPage === "function" && globalThis.Pages?.canvas) {
      history.pushState({ page: "canvas" }, "", href);
      if (currentPage() === "canvas") Pages.canvas.reload(); else showPage("canvas", false);
    } else location.href = href;
  }

  /**
   * Mount a view in `el`. opts.view: the view name; opts.params(): its params now (a page's filters);
   * opts.onSpec(spec): after each draw (a page shows the trail).
   */
  function mount(el, opts) {
    const view = () => (typeof opts.view === "function" ? opts.view() : opts.view);
    let past = null, histEl = null;
    let spec = null, panel = null, panelId = null, vp = { x: 0, y: 0, zoom: 1 }, fitted = false, lastKey = "", dir = null, keyEl = null, restore = true;
    const qs = (extra = {}) => new URLSearchParams(Object.entries({ ...opts.params(), ...(dir ? { dir } : {}), ...extra }).filter(([, v]) => v != null && v !== "" && v !== false)).toString();
    const scope = () => { const p = opts.params(), out = {}; for (const k of ["goal", "run"]) if (p[k]) out[k] = String(p[k]); return out; };

    const world = document.createElementNS(NS, "g");
    const svgEl = document.createElementNS(NS, "svg");
    svgEl.setAttribute("class", "cv cv-svg");
    svgEl.append(world);
    const mini = document.createElementNS(NS, "svg");
    mini.setAttribute("class", "cv-mini nopan nowheel");
    mini.setAttribute("aria-label", "minimap: click to move there");
    const ctl = (op, label, title, onclick) => h("button", { "data-op": op, type: "button", class: "cv-ctl", title, "aria-label": title, onclick }, label);
    const controls = h("div", { class: "cv-controls nopan nowheel" },
      ctl("ui:view", "+", "zoom in (=)", () => pz?.scaleBy(1.25, { duration: 150 })),
      ctl("ui:view", "−", "zoom out (-)", () => pz?.scaleBy(0.8, { duration: 150 })),
      ctl("ui:view", "⤢", "fit view (0)", () => fit(true)));
    const stage = h("div", { class: "cv-stage", tabindex: "0", "aria-label": "map: drag to pan, pinch or ctrl and scroll to zoom" }, svgEl, controls, mini);
    const info = h("span", { class: "muted small cv-info" }, "Loading…");
    const saved = Autosave.chip(); // the shared status: saving…, saved ✓ (fades), not saved, retrying in N s
    const dirBtn = (v, label) => h("button", { "data-op": "canvas.state", type: "button", role: "tab", class: "chip", "data-dir": v, title: `the map grows ${label.toLowerCase()} (saved)`, onclick: () => setDir(v) }, label);
    const dirs = h("span", { class: "cv-dirs", role: "tablist", "aria-label": "which way the map grows" }, dirBtn("LR", "Left→Right"), dirBtn("TB", "Top→Bottom"));
    const bar = h("div", { class: "cv-bar" }, info, saved.el, dirs,
      h("button", { "data-op": "ui:view", type: "button", class: "chip", title: "what each icon means", "aria-expanded": "false", onclick: (e) => toggleKey(e.currentTarget) }, "Key"),
      h("button", { "data-op": "canvas.state", type: "button", class: "chip", title: "drop every pin and the saved zoom on this page", onclick: () => resetLayout() }, "Reset layout"),
      h("button", { "data-op": "canvas.snapshots", type: "button", class: "chip", title: "this map as it was: the snapshots taken every 30 minutes", "aria-expanded": "false", onclick: (e) => toggleHistory(e.currentTarget) }, "History"),
      h("button", { "data-op": "canvas", type: "button", class: "chip", title: "this map as mermaid text, for a doc or a cmux pane", onclick: () => mermaid() }, "Mermaid"));
    const wrap = h("div", { class: "cv-wrap" }, stage);
    el.replaceChildren(h("div", { class: "cv-host" }, bar, wrap));

    // ---- pan and zoom: XYPanZoom (xyflow, MIT) on d3-zoom ----
    const apply = () => { world.setAttribute("transform", `translate(${vp.x},${vp.y}) scale(${vp.zoom})`); drawViewport(); };
    let pz = null;
    function startPanZoom() {
    if (globalThis.XY?.XYPanZoom) {
      // A pan or zoom the person made (not one this page set) autosaves where the map is.
      const moved = (ev, v) => { if (ev && v) autosave.set("viewport", `${Math.round(v.x)},${Math.round(v.y)},${Math.round(v.zoom * 1000) / 1000}`, 800); };
      pz = XY.XYPanZoom({ domNode: stage, minZoom: MIN, maxZoom: MAX, translateExtent: [[-Infinity, -Infinity], [Infinity, Infinity]], viewport: vp, onDraggingChange: () => {}, onPanZoomStart: () => {}, onPanZoom: () => {}, onPanZoomEnd: moved });
      pz.update({ noWheelClassName: "nowheel", noPanClassName: "nopan", userSelectionActive: false, panOnScroll: true, panOnDrag: true, panOnScrollMode: "free", panOnScrollSpeed: 0.8,
        preventScrolling: true, zoomOnPinch: true, zoomOnScroll: false, zoomOnDoubleClick: false, zoomActivationKeyPressed: false, lib: "cv", connectionInProgress: false, paneDragThreshold: 1,
        onTransformChange: ([x, y, zoom]) => { vp = { x, y, zoom }; apply(); } });
    } else info.textContent = "pan and zoom didn't load (/vendor/xy.js)";
    }
    const setVp = (v, ms = 0) => { if (pz) pz.setViewport(v, { duration: ms }); else { vp = v; apply(); } };

    // ---- autosave (public/autosave.js, shared with the Board's layouts): every change saves as you go ----
    // One autosave per field of canvas.state, so a pin, the zoom, the direction and the selection each keep their own
    // newest value; the map never waits on a save. Pins dropped this visit ride together (absolute positions).
    const savers = {}, pins = new Map();
    const autosave = {
      set(field, value, delay = 500) {
        const key = field.startsWith("pin:") ? "pin" : field;
        if (key === "pin") pins.set(field.slice(4), value);
        if (field === "unpin") { pins.clear(); savers.pin?.cancel(); }
        const body = key === "pin" ? { pin: [...pins.values()].join(";") } : { [field]: value };
        (savers[key] ??= Autosave.create({ delay, onState: saved.show, save: async (v) => {
          const r = await op("canvas.state", { view: view(), ...scope(), ...v }, { quiet: true, refresh: false });
          if (r.ok && (v.pin || v.unpin)) load();
          return r.ok;
        } })).queue(body);
      },
    };
    function setDir(v) {
      if (v === (spec?.layout.dir ?? dir)) return;
      dir = v;
      fitted = false; restore = false;
      autosave.set("dir", v, 0);
      load();
    }
    function resetLayout() {
      autosave.set("unpin", "*", 0);
      autosave.set("viewport", "", 0);
      pins.clear();
      fitted = false; restore = false;
      load();
    }
    function toggleKey(btn) {
      if (keyEl) { keyEl.remove(); keyEl = null; btn.setAttribute("aria-expanded", "false"); return; }
      btn.setAttribute("aria-expanded", "true");
      const tile = (i) => {
        const s = document.createElementNS(NS, "svg");
        s.setAttribute("viewBox", "0 0 24 24"); s.setAttribute("class", "cv-keytile"); s.setAttribute("aria-hidden", "true");
        s.innerHTML = `<rect width="24" height="24" rx="6" fill="var(${i.cssVar}, ${i.hex})"/><g transform="translate(4,4)"><path d="${i.path}" fill="${["decision", "run", "action"].includes(i.icon) ? "#fff" : "none"}" stroke="#fff" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></g>`;
        return s;
      };
      keyEl = h("div", { class: "cv-key nopan nowheel", role: "dialog", "aria-label": "what each icon means" },
        h("b", {}, "Key"), ...(spec?.legend.icons ?? []).map((i) => h("div", { class: "cv-keyrow" }, tile(i), h("b", {}, i.word), h("span", { class: "muted" }, i.what))),
        h("p", { class: "muted small" }, "The status dot: green applied, blue in progress, amber pending, orange waits on you, red held or reversed."));
      stage.append(keyEl);
    }

    /** Fit the whole map; when that is too small to read, keep it readable and start at the view's root. */
    function fit(animate) {
      if (!spec) return;
      const r = stage.getBoundingClientRect(), W = Math.max(1, r.width), H = Math.max(1, r.height);
      let zoom = Math.min(1, (W - 40) / spec.layout.w, (H - 40) / spec.layout.h);
      let x = (W - spec.layout.w * zoom) / 2, y = (H - spec.layout.h * zoom) / 2;
      if (zoom < READABLE) {
        zoom = READABLE;
        const root = spec.nodes[0];
        if (spec.layout.dir === "TB") { x = 24; y = 24 - root.y * zoom; } // the top, from the newest (left) side
        else { x = 24 - root.x * zoom; y = H / 2 - (root.y + root.h / 2) * zoom; } // the root at the left
      }
      setVp({ x, y, zoom }, animate ? 200 : 0);
    }

    // ---- the minimap ----
    let miniScale = 1, miniView = null;
    function drawMini() {
      if (!spec) return;
      const MW = 180, MH = 120, s = Math.max(spec.layout.w / MW, spec.layout.h / MH);
      miniScale = s;
      mini.setAttribute("viewBox", `0 0 ${spec.layout.w} ${spec.layout.h}`);
      mini.replaceChildren(...spec.nodes.map((n) => { const r = document.createElementNS(NS, "rect"); for (const [k, v] of Object.entries({ x: n.x, y: n.y, width: n.w, height: n.kind === "more" || n.kind === "day" ? n.h : 64, rx: 10, class: `cv-mininode s-${slug(n.status ?? "open")}` })) r.setAttribute(k, v); return r; }));
      miniView = document.createElementNS(NS, "rect");
      miniView.setAttribute("class", "cv-miniview");
      miniView.setAttribute("stroke-width", String(2 * s));
      mini.append(miniView);
      drawViewport();
    }
    function drawViewport() {
      if (!miniView) return;
      const r = stage.getBoundingClientRect();
      for (const [k, v] of Object.entries({ x: -vp.x / vp.zoom, y: -vp.y / vp.zoom, width: r.width / vp.zoom, height: r.height / vp.zoom })) miniView.setAttribute(k, v);
    }
    const miniMove = (e) => {
      const b = mini.getBoundingClientRect(), s = Math.max(spec.layout.w / b.width, spec.layout.h / b.height);
      const ox = (b.width - spec.layout.w / s) / 2, oy = (b.height - spec.layout.h / s) / 2; // preserveAspectRatio centres it
      const wx = (e.clientX - b.left - ox) * s, wy = (e.clientY - b.top - oy) * s, r = stage.getBoundingClientRect();
      setVp({ x: r.width / 2 - wx * vp.zoom, y: r.height / 2 - wy * vp.zoom, zoom: vp.zoom });
    };
    let miniDrag = false;
    mini.addEventListener("pointerdown", (e) => { if (!spec) return; miniDrag = true; mini.setPointerCapture(e.pointerId); miniMove(e); e.stopPropagation(); });
    mini.addEventListener("pointermove", (e) => { if (miniDrag) miniMove(e); });
    mini.addEventListener("pointerup", () => { miniDrag = false; });

    // ---- drawing ----
    async function load() {
      if (past) return; // a past map stays until the slider returns to now
      const key = `${view()}?${qs({ dir: "" })}`; // the page: a change of direction refits on its own (setDir)
      try {
        const r = await fetch(`/api/canvas/${view()}?${qs({ format: "json", with: "svg" })}`);
        const j = await r.json();
        if (!r.ok) { info.textContent = j.error ?? "couldn't draw the map"; return; }
        if (key !== lastKey) fitted = false;
        const same = spec?.svg === j.svg && key === lastKey;
        spec = j; lastKey = key;
        opts.onSpec?.(j);
        if (same) return;
        const doc = new DOMParser().parseFromString(j.svg, "image/svg+xml").documentElement;
        world.replaceChildren(...[...doc.childNodes].map((k) => document.importNode(k, true)));
        const links = j.nodes.filter((n) => n.href).length;
        info.textContent = `${j.nodes.length} node${j.nodes.length === 1 ? "" : "s"}${links ? ` · ${links} open a page (double-click)` : ""} · click a node for its details`;
        drawMini();
        dir = j.layout.dir;
        for (const b of dirs.querySelectorAll("button")) { const on = b.dataset.dir === dir; b.classList.toggle("on", on); b.setAttribute("aria-selected", String(on)); }
        if (!fitted && j.saved?.viewport && restore && !pending) { fitted = true; requestAnimationFrame(() => setVp(j.saved.viewport)); } // where you left it
        restore = false;
        if (pending) { const id = pending; pending = null; requestAnimationFrame(() => centre(id)); }
        else if (!fitted) { fitted = true; requestAnimationFrame(() => fit(false)); } else apply();
        if (panelId) mark(panelId);
        const f = j.nodes.find((n) => n.focused);
        if (f) mark(f.id);
      } catch (e) { info.textContent = `couldn't draw the map: ${e.message}`; }
    }
    const mark = (id) => { for (const g of world.querySelectorAll(".cv-node")) g.classList.toggle("focused", g.dataset.id === id); };

    // ---- history: the map as it was, from its snapshots (canvas-snapshots.ts) ----
    /** Open History at a time (unix seconds): the newest snapshot at or before it; changed: mark today's map instead. */
    async function historyAt(t, changedToo) {
      const btn = bar.querySelector('[data-op="canvas.snapshots"]');
      if (!histEl) await toggleHistory(btn);
      const range = histEl.querySelector('input[type="range"]'), box = histEl.querySelector('input[type="checkbox"]');
      const ats = histEl.__ats ?? [];
      let i = ats.length;
      for (let k = 0; k < ats.length; k++) if (ats[k] <= t) i = k;
      range.value = String(i);
      if (changedToo) box.checked = true;
      range.dispatchEvent(new Event("input"));
    }
    async function toggleHistory(btn) {
      if (histEl) { histEl.remove(); histEl = null; btn.setAttribute("aria-expanded", "false"); if (past) { past = null; spec = null; await load(); } return; }
      btn.setAttribute("aria-expanded", "true");
      const p = new URLSearchParams(scope()).toString();
      const snaps = (await (await fetch(`/api/canvas/${view()}/snapshots${p ? `?${p}` : ""}`)).json()).snapshots ?? [];
      const when = h("span", { class: "small cv-when" }, "now");
      const changed = h("input", { "data-op": "ui:view", type: "checkbox", "aria-label": "show what changed on today's map" });
      const range = h("input", { "data-op": "canvas.at", type: "range", min: "0", max: String(snaps.length), value: String(snaps.length), step: "1", list: "cv-ticks", "aria-label": "when", disabled: !snaps.length });
      const ticks = h("datalist", { id: "cv-ticks" }, ...snaps.map((_, i) => h("option", { value: String(i) })));
      const stamp = (t) => { const d = new Date(t * 1000), z = (n) => String(n).padStart(2, "0"); return `${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`; };
      const show = async () => {
        const i = Number(range.value);
        if (i >= snaps.length) { when.textContent = "now"; if (past) { past = null; spec = null; fitted = true; await load(); } return; }
        const r = await fetch(`/api/canvas/${view()}/at?${new URLSearchParams({ ...scope(), time: String(snaps[i].at) })}`);
        const j = await r.json();
        if (!r.ok) { when.textContent = j.error ?? "couldn't read that snapshot"; return; }
        const n = (c) => Object.values(j.changes).filter((x) => x === c).length;
        when.textContent = `${stamp(j.snapshot.at)} · ${n("changed")} changed, ${n("removed")} gone, ${j.added.length} added since${changed.checked ? " (marked on today's map)" : ""}`;
        past = j;
        const svg = changed.checked ? j.now_svg : j.svg;
        if (!changed.checked) spec = j.spec;
        const doc = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
        world.replaceChildren(...[...doc.childNodes].map((k) => document.importNode(k, true)));
        drawMini();
      };
      range.addEventListener("input", show);
      changed.addEventListener("change", show);
      histEl = h("div", { class: "cv-history" }, h("b", { class: "small" }, "History"), range, ticks, when,
        h("label", { class: "small" }, changed, " what changed, on today's map"),
        snaps.length ? null : h("span", { class: "muted small" }, "no snapshots yet: one is taken every 30 minutes when the map changed"));
      histEl.__ats = snaps.map((x) => x.at);
      bar.after(histEl);
    }

    // ---- the details panel ----
    function linkify(text) {
      const out = [];
      let last = 0;
      for (const m of text.matchAll(/https?:\/\/[^\s,;)]+|(?<![\w/])D(\d+)\b|(?<![\w/])#(\d+)\b/g)) {
        if (m.index > last) out.push(text.slice(last, m.index));
        const t = m[0];
        if (/^https?:/.test(t)) out.push(h("a", { "data-op": "open", href: t, target: "_blank", rel: "noreferrer" }, t.length > 56 ? `${t.slice(0, 55)}…` : t));
        else if (m[1]) out.push(h("a", { "data-op": "canvas.node", href: `/approvals?d=${m[1]}&lv=list&all=1#ledger`, onclick: (e) => { e.preventDefault(); show(`v${m[1]}`); } }, t));
        else out.push(h("a", { "data-op": "show", href: `/item/${m[2]}`, onclick: (e) => { e.preventDefault(); openDetails({ kind: "item", id: Number(m[2]) }); } }, t));
        last = m.index + t.length;
      }
      if (last < text.length) out.push(text.slice(last));
      return out;
    }
    function value(f) {
      if (f.as === "code") return h("span", {}, h("code", {}, f.value), " ", h("button", { "data-op": "ui:copy-text", type: "button", class: "chip", onclick: () => navigator.clipboard?.writeText(f.value).then(() => toast("copied"), () => {}) }, "copy"));
      return h("span", {}, ...(f.as === "evidence" ? linkify(f.value) : [f.value]));
    }
    function actionEl(a) {
      if (!a.input) return h("button", { "data-op": a.op, type: "button", class: a.op === "decide.ok" ? "chip primary" : "chip", onclick: () => run(a, {}) }, a.label);
      const box = h("span", { class: "cv-ask" });
      const open = h("button", { "data-op": a.op, type: "button", class: "chip", onclick: () => {
        const input = h("input", { "data-op": a.op, type: "text", placeholder: a.input.placeholder, "aria-label": a.input.placeholder, onkeydown: (e) => { if (e.key === "Enter" && input.value.trim()) run(a, { [a.input.name]: input.value.trim() }); if (e.key === "Escape") box.replaceChildren(open); } });
        box.replaceChildren(input, h("button", { "data-op": a.op, type: "button", class: "chip primary", onclick: () => (input.value.trim() ? run(a, { [a.input.name]: input.value.trim() }) : input.focus()) }, a.label));
        input.focus();
      } }, a.label);
      box.append(open);
      return box;
    }
    async function run(a, extra) {
      const r = await op(a.op, { ...a.args, ...extra }, { refresh: false });
      if (!r.ok) return;
      toast(r.result?.compact?.split("\n")[0] ?? "done");
      globalThis.Ledger?.reload?.();
      await load();
      if (panelId) show(panelId);
    }
    /** Bring a node into the middle of the map (a node opened from a link starts out of view). */
    let pending = null; // a node to centre once the map is drawn
    function centre(id) {
      const n = spec?.nodes.find((x) => x.id === id || (id.startsWith("v") && x.ref?.kind === "decision" && x.ref.id === Number(id.slice(1))));
      if (!n || !world.childNodes.length) { pending = id; return; }
      fitted = true;
      mark(n.id);
      const r = stage.getBoundingClientRect(), z = Math.min(Math.max(vp.zoom, READABLE), 0.8);
      setVp({ x: r.width / 2 - (n.x + n.w / 2) * z, y: r.height / 2 - (n.y + 32) * z, zoom: z }, 200);
    }
    async function show(id, o = {}) {
      panelId = id;
      mark(id);
      autosave.set("focus", id, 300); // the selected node, autosaved
      if (!panel) { panel = h("aside", { class: "cv-panel", "aria-label": "details" }); wrap.append(panel); }
      if (o.centre) { fitted = true; requestAnimationFrame(() => centre(id)); } // after the panel takes its width; no fit over it
      panel.replaceChildren(h("p", { class: "muted" }, "Loading…"));
      const r = await fetch(`/api/canvas/${view()}/node/${encodeURIComponent(id)}?${qs()}`);
      const d = await r.json();
      if (panelId !== id) return;
      if (!r.ok) { panel.replaceChildren(h("p", { class: "muted" }, d.error ?? "not found")); return; }
      const node = spec?.nodes.find((n) => n.id === id);
      const side = (label, v) => h("div", { class: "cv-side" }, h("div", { class: "clabel" }, label), v ? h("div", {}, v) : h("div", { class: "muted small" }, "not recorded"));
      panel.replaceChildren(...[
        h("header", { class: "cv-phead" },
          h("span", { class: `chip cv-kind` }, KIND[d.kind] ?? d.kind), d.status ? h("span", { class: `chip cv-st s-${slug(d.status)}` }, d.status) : null,
          h("button", { "data-op": "ui:close", type: "button", class: "chip cv-x", title: "close (Esc)", onclick: close }, "×")),
        h("h3", { class: "cv-ptitle" }, d.title),
        node?.href ? h("p", {}, h("a", { "data-op": "canvas", class: "chip primary cv-openpage", href: node.href, onclick: (e) => { e.preventDefault(); go(node.href); } }, "Open its page ›")) : null,
        d.sides && (d.sides.recommended || d.sides.chosen) ? h("div", { class: "cv-sides" }, side("Recommended", d.sides.recommended), side("Chosen", d.sides.chosen)) : null,
        h("dl", { class: "cv-fields" }, ...d.fields.flatMap((f) => [h("dt", {}, f.label), h("dd", {}, value(f))])),
        d.media && globalThis.Media ? Media.thumbs(d.media.kind, d.media.id, 6) : null,
        d.actions.length ? h("div", { class: "cv-actions" }, ...d.actions.map(actionEl)) : null,
        d.links.length ? h("div", { class: "cv-links small" }, ...d.links.filter((l) => l.href !== node?.href).map((l) => h("a", { "data-op": "ui:view", href: l.href, onclick: (e) => { if (l.href.startsWith("/map/")) { e.preventDefault(); go(l.href); } } }, l.label))) : null].filter(Boolean));
    }
    function close() { panel?.remove(); panel = null; panelId = null; mark(null); }

    // ---- Mermaid export ----
    async function mermaid() {
      let style = "flowchart";
      const ta = h("textarea", { "data-op": "canvas", class: "cv-mm", rows: "14", readonly: true, "aria-label": "mermaid text" });
      const fill = async () => { ta.value = await (await fetch(`/api/canvas/${view()}?${qs({ format: "mermaid", style })}`)).text(); };
      const pick = h("select", { "data-op": "canvas", "aria-label": "mermaid style", onchange: (e) => { style = e.target.value; fill(); } }, h("option", { value: "flowchart" }, "flowchart"), h("option", { value: "mindmap" }, "mindmap"));
      const box = h("div", { class: "cv-mmbox" },
        h("div", { class: "cv-bar" }, h("b", {}, "Mermaid"), pick,
          h("button", { "data-op": "ui:copy-text", type: "button", class: "chip primary", onclick: () => navigator.clipboard?.writeText(ta.value).then(() => toast("copied"), () => {}) }, "Copy"),
          h("button", { "data-op": "ui:close", type: "button", class: "chip", onclick: () => box.remove() }, "Close")),
        h("p", { class: "muted small" }, "What this map shows. At a terminal: ", h("code", {}, `chaos canvas ${view()} --format mermaid`)), ta);
      el.querySelector(".cv-host").append(box);
      await fill();
    }

    // ---- cards: click for details, double-click to open, drag to pin ----
    let drag = null, lastClick = { id: null, at: 0 };
    world.addEventListener("pointerdown", (e) => {
      const g = e.target.closest?.(".cv-node");
      if (!g || e.button !== 0) return;
      drag = { id: g.dataset.id, g, x: e.clientX, y: e.clientY, moved: false, base: g.getAttribute("transform") };
      g.setPointerCapture?.(e.pointerId);
    });
    world.addEventListener("pointermove", (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) < 5) return;
      drag.moved = true;
      drag.g.classList.add("dragging");
      drag.g.setAttribute("transform", `${drag.base} translate(${dx / vp.zoom},${dy / vp.zoom})`);
    });
    world.addEventListener("pointerup", (e) => {
      const d = drag;
      drag = null;
      if (!d) return;
      d.g.classList.remove("dragging");
      const n = spec?.nodes.find((x) => x.id === d.id);
      if (!n) return;
      if (d.moved && past) { toast("a past map is read-only"); load(); return; }
      if (d.moved) { // the card stays where it was dropped; its pin autosaves half a second later and the map redraws
        autosave.set(`pin:${d.id}`, `${d.id}:${Math.round(n.x + (e.clientX - d.x) / vp.zoom)},${Math.round(n.y + (e.clientY - d.y) / vp.zoom)}`);
        return;
      }
      const now = Date.now(), twice = lastClick.id === d.id && now - lastClick.at < 350;
      lastClick = { id: d.id, at: now };
      if (twice && n.href) go(n.href); else if (!twice) show(d.id);
    });
    stage.addEventListener("keydown", (e) => {
      const id = document.activeElement?.closest?.(".cv-node")?.dataset.id, n = id && spec?.nodes.find((x) => x.id === id);
      if (n && e.key === "Enter" && !e.shiftKey) { e.preventDefault(); show(id); }
      else if (n && (e.key === "o" || (e.key === "Enter" && e.shiftKey)) && n.href) { e.preventDefault(); go(n.href); }
      else if (e.key === "0") fit(true);
      else if (e.key === "=" || e.key === "+") pz?.scaleBy(1.25, { duration: 150 });
      else if (e.key === "-") pz?.scaleBy(0.8, { duration: 150 });
      else if (e.key === "Escape" && panel) { e.stopPropagation(); close(); }
    });

    xyReady().then(() => { startPanZoom(); load(); });
    const keyBtn = bar.querySelector('[aria-expanded]');
    return { load, show: (id) => show(id, { centre: true }), close, fit, el, toggleKey: () => toggleKey(keyBtn), historyAt, refit: () => { fitted = false; restore = true; dir = null; return load(); } };
  }
  globalThis.Canvas = { mount, go };
})();
