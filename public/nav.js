// Page router and the sidebar (docs/layout.md, "The sidebar"): the pages share one shell (sidebar, search,
// help, toast). Each page file registers Pages.<name> = { mount(el), unmount() }; the board page is app.js +
// keys.js and is always loaded. Pages sit in sections (keymap.js SECTIONS): Approvals; Work: Goals, Board,
// Schedules; Fleet: Fleet, Resources, Jobs, Spend; System: Secrets, Settings; Game: Map (game mode only).
// The sidebar is icons only by default; hover or focus shows the page's name, section, key and badge; b
// widens it to icons and names. The number keys 1–9 follow the shown pages top to bottom. The old URLs
// (/focus, /compute, /stats, /needs, /system/ledger, …) redirect to the new ones on the server; the router knows both.
const Pages = (globalThis.Pages ??= {});
/** Each page: its URL, its name in the sidebar, and its icon (the icon registry's page.<name>, overridable by ui.icons). */
const PAGE_META = {
  approvals: { path: "/approvals", label: "Approvals", icon: "⚠", op: "needs" },
  goals: { path: "/work/goals", label: "Goals", icon: "◎", op: "goals" },
  board: { path: "/work/board", label: "Board", icon: "▤", op: "focus" },
  schedules: { path: "/work/schedules", label: "Schedules", icon: "⏲", op: "schedules" },
  fleet: { path: "/fleet", label: "Fleet", icon: "⛬", op: "fleet" },
  compute: { path: "/fleet/resources", label: "Resources", icon: "▣", op: "compute" },
  jobs: { path: "/fleet/jobs", label: "Jobs", icon: "⇶", op: "jobs" },
  stats: { path: "/fleet/spend", label: "Spend", icon: "∑", op: "stats" },
  secrets: { path: "/system/secrets", label: "Secrets", icon: "⚿", op: "secret.list" },
  settings: { path: "/system/settings", label: "Settings", icon: "⚙", op: "settings.list" },
  map: { path: "/game/map", label: "Map", icon: "⚑", op: "game.map" },
};
const ROUTES = {
  ...Object.fromEntries(Object.entries(PAGE_META).map(([name, m]) => [m.path, name])),
  "/": "board", "/board": "board", "/compute": "compute", "/stats": "stats", "/secrets": "secrets", "/settings": "settings",
  "/schedules": "schedules", "/focus": "goals", "/map": "map", "/needs": "approvals", "/system/ledger": "approvals",
};
let page = null;
const PRODUCT_NAME = document.querySelector("title").textContent;

function currentPage() { return page; }

function showPage(name, push) {
  // The Board's levels (a table, an item, a machine's cleanup page) are read once, as the page loads (app.js ROUTE):
  // going to another level of the Board is a load of it, so the Board never shows the level it left. The Board tab
  // from a level opens the overview; back and forward between levels load the level they land on.
  if (name === "board") {
    const keep = new URLSearchParams([...new URLSearchParams(location.search)].filter(([k]) => k === "f" || k === "p"));
    const want = push ? { view: "board", params: {} } : Route.parse(location.pathname, location.search) ?? { view: "board", params: {} };
    if (JSON.stringify(want) !== JSON.stringify(ROUTE)) { if (push) location.assign(`/work/board${keep.toString() ? `?${keep}` : ""}`); else location.reload(); return; }
  }
  if (name === page) return;
  const prev = page;
  if (prev && Pages[prev]?.unmount) Pages[prev].unmount();
  if (prev && prev !== "settings") lastPage = prev;
  page = name;
  for (const el of document.querySelectorAll("main.page")) el.hidden = el.id !== `page-${name}`;
  NavBar.mark(name === "move" ? "goals" : name);
  if (push) {
    // The shared filter and the project scope travel with you between pages (?f=…&p=…).
    const keep = new URLSearchParams([...new URLSearchParams(location.search)].filter(([k]) => k === "f" || k === "p"));
    history.pushState({ page: name }, "", (PAGE_META[name]?.path ?? "/") + (keep.toString() ? `?${keep}` : ""));
  }
  document.title = `${name === "board" ? "" : (PAGE_META[name]?.label ?? name) + " · "}${PRODUCT_NAME}`;
  const el = document.getElementById(`page-${name}`);
  globalThis.Filter?.renderBar(); // the bar and the scope row show only the filters this page takes
  globalThis.Projects?.render();
  if (name !== "board" && Pages[name]?.mount) Pages[name].mount(el);
}


// ---- the sidebar ----
const NavBar = (() => {
  const bar = document.getElementById("sidebar");
  const SETTING = "ui.nav_order";
  const lay = () => Keymap.layout(SETTINGS[SETTING]);
  const shown = (p) => p !== "map" || !document.body.classList.contains("no-game");
  // Icons only, or icons and full names (ui.nav_labels): a setting, so it follows the owner to every browser.
  const isWide = () => SETTINGS["ui.nav_labels"] === "full";
  const FOLDED = "page.sidebar.folded"; // the sections folded away, a setting like the order
  const folded = () => new Set(SETTINGS[FOLDED] ?? []);
  const badges = {}; // page → { n, risky, dot, title }
  const icon = (p) => (SETTINGS["ui.icons"]?.[`page.${p}`]) || PAGE_META[p].icon;

  const top = () => (SETTINGS["ui.nav_layout"] ?? "top") !== "sidebar";
  /** The top bar (ui.nav_layout top, the default): the same pages, order, keys and badges as tabs in the header. */
  let topSig = "";
  function renderTop(l) {
    const host = document.getElementById("topnav");
    // The strip is rebuilt only when its tabs change (order, keys, which are shown). A badge or a page change
    // updates the tabs in place: rebuilding mid-swipe dropped the scroll position and jumped back to the
    // current tab.
    const sig = JSON.stringify(l.map((p) => `${p}:${Keymap.keyFor(`page.${p}`)}`));
    if (sig === topSig && host.querySelector(".tstrip")) return updateTabs(host);
    topSig = sig;
    const tab = (p) => {
      const m = PAGE_META[p], k = Keymap.keyFor(`page.${p}`), b = badges[p];
      return h("a", { "data-op": m.op, href: m.path, "data-page": p, id: p === "approvals" ? "needs-link" : p === "map" ? "map-link" : undefined, class: `tab${p === page ? " on" : ""}`, draggable: "true",
        title: b?.title ? `${m.label}: ${b.title}` : m.label, "aria-label": `${m.label}${k ? `, key ${Keymap.display(k)}` : ""}${b?.n ? `, ${b.n}` : ""}`, ...(p === page ? { "aria-current": "page" } : {}) },
        k ? h("kbd", {}, Keymap.display(k)) : null, h("span", { class: "tlabel" }, m.label),
        b?.n ? h("span", { class: `nbadge${b.risky ? " risky" : ""}`, id: p === "approvals" ? "needs-badge" : undefined, "data-v": `${b.n > 99 ? "99+" : b.n}|${b.risky ? 1 : 0}` }, b.n > 99 ? "99+" : String(b.n)) : b?.dot ? h("span", { class: "sbdot", "data-v": "dot" }) : null);
    };
    const strip = h("div", { class: "tstrip" }, h("nav", { id: "nav", "aria-label": "Pages" },
      ...l.map(tab)));
    const arrow = (side) => h("button", { "data-op": "ui:nav", class: `tarrow ${side}`, type: "button", tabindex: "-1", "aria-label": `more pages ${side === "left" ? "to the left" : "to the right"}`,
      onclick: () => strip.scrollBy({ left: (side === "left" ? -0.7 : 0.7) * strip.clientWidth, behavior: "smooth" }) }, side === "left" ? "‹" : "›");
    const wrap = h("div", { class: "twrap" }, arrow("left"), strip, arrow("right"));
    host.replaceChildren(wrap);
    // Edges: a fade and an arrow only where more tabs are hidden; a mouse wheel scrolls the row sideways.
    let edgeFrame = 0; // at most one edge update per frame, however many scroll events arrive
    const edges = () => { edgeFrame ||= requestAnimationFrame(() => { edgeFrame = 0; const e = Keymap.stripEdges(strip.scrollLeft, strip.scrollWidth, strip.clientWidth); wrap.classList.toggle("more-left", e.left); wrap.classList.toggle("more-right", e.right); }); };
    strip.addEventListener("scroll", edges, { passive: true });
    strip.addEventListener("wheel", (e) => { if (Math.abs(e.deltaY) > Math.abs(e.deltaX) && strip.scrollWidth > strip.clientWidth) { e.preventDefault(); strip.scrollLeft += e.deltaY; } }, { passive: false });
    stripResize?.disconnect();
    stripResize = new ResizeObserver(edges);
    stripResize.observe(strip);
    requestAnimationFrame(() => { reveal(page); edges(); });
    bar.replaceChildren();
  }
  /** Badges and the current tab, in place (no rebuild, no scroll). */
  function updateTabs(host) {
    for (const a of host.querySelectorAll("a[data-page]")) {
      const p = a.dataset.page, b = badges[p], m = PAGE_META[p], k = Keymap.keyFor(`page.${p}`);
      a.classList.toggle("on", p === page);
      a.title = b?.title ? `${m.label}: ${b.title}` : m.label;
      a.setAttribute("aria-label", `${m.label}${k ? `, key ${Keymap.display(k)}` : ""}${b?.n ? `, ${b.n}` : ""}`);
      const want = b?.n ? `${b.n > 99 ? "99+" : b.n}|${b.risky ? 1 : 0}` : b?.dot ? "dot" : "";
      const cur = a.querySelector(".nbadge, .sbdot");
      if ((cur?.dataset.v ?? "") === want) continue;
      cur?.remove();
      if (want) a.append(b?.n ? h("span", { class: `nbadge${b.risky ? " risky" : ""}`, id: p === "approvals" ? "needs-badge" : undefined, "data-v": want }, b.n > 99 ? "99+" : String(b.n)) : h("span", { class: "sbdot", "data-v": want }));
    }
  }
  let stripResize = null;
  /** Bring a page's tab into view in the top bar's strip (on load, a number-key jump, or focus). */
  function reveal(p) {
    const strip = document.querySelector("#topnav .tstrip"), a = strip?.querySelector(`a[data-page="${p}"]`);
    if (!strip || !a) return;
    strip.scrollLeft = Keymap.stripScrollTo(a.offsetLeft, a.offsetWidth, strip.scrollLeft, strip.clientWidth);
  }

  /** The top bar's tabs: its own flat order (ui.nav_order's top), the pages shown. */
  const topTabs = () => Keymap.topOrder(SETTINGS[SETTING]).filter(shown);
  function render() {
    const l = lay();
    // The number keys follow the order on screen: the top bar's flat order, or the sidebar's sections top to bottom.
    Keymap.order((top() ? topTabs() : l.flatMap((x) => x.pages)).filter((p) => Keymap.NUMBERED.includes(p) && shown(p)));
    document.body.classList.toggle("nav-top", top());
    if (top()) return renderTop(topTabs());
    document.getElementById("topnav")?.replaceChildren();
    const wide = isWide();
    document.body.classList.toggle("sb-wide", wide);
    const item = (sec, p) => {
      const m = PAGE_META[p], k = Keymap.keyFor(`page.${p}`), b = badges[p];
      const pre = sec.pages.length > 1 || sec.id !== p ? `${sec.label} · ` : "", label = `${pre}${m.label}`;
      return h("a", { "data-op": m.op, href: m.path, "data-page": p, id: p === "approvals" ? "needs-link" : p === "map" ? "map-link" : null, class: `sbitem${p === page ? " on" : ""}`, draggable: "true",
        "aria-label": `${label}${k ? `, key ${Keymap.display(k)}` : ""}${b?.n ? `, ${b.n}` : ""}`, ...(p === page ? { "aria-current": "page" } : {}), hidden: shown(p) ? null : "" },
        h("span", { class: "sbicon", "aria-hidden": "true" }, icon(p)),
        b?.n ? h("span", { class: `sbbadge${b.risky ? " risky" : ""}`, id: p === "approvals" ? "needs-badge" : null, title: b.title ?? "" }, b.n > 99 ? "99+" : String(b.n)) : b?.dot ? h("span", { class: "sbdot", title: b.title ?? "" }) : null,
        h("span", { class: "sblabel" }, h("span", { class: "sbname" }, pre ? h("span", { class: "sbpre" }, pre) : null, m.label), k ? h("kbd", {}, Keymap.display(k)) : null, b?.title ? h("span", { class: "sbwhy muted" }, b.title) : null));
    };
    bar.replaceChildren(h("nav", { id: "nav", "aria-label": "Pages" },
      ...l.filter((sec) => sec.pages.some(shown)).map((sec) => {
        const isFolded = folded().has(sec.id) && sec.pages.length > 1;
        const roll = sec.pages.reduce((s, p) => s + (badges[p]?.n ?? 0), 0), dot = sec.pages.some((p) => badges[p]?.dot);
        return h("div", { class: `sbsec${isFolded ? " folded" : ""}`, "data-section": sec.id, draggable: sec.pages.length > 1 ? "true" : null },
          sec.pages.length > 1 ? h("button", { class: "sbhead", "data-op": "ui:nav", type: "button", title: `${sec.label}${isFolded ? " (folded: click to open)" : ""}`, "aria-expanded": String(!isFolded),
            onclick: () => PageState.update(FOLDED, (l = []) => (isFolded ? l.filter((x) => x !== sec.id) : [...l, sec.id]), { what: "the sidebar's folds" }) },
            h("span", { class: "sbheadtext" }, sec.label), isFolded && roll ? h("span", { class: "sbbadge" }, String(roll)) : isFolded && dot ? h("span", { class: "sbdot" }) : null) : null,
          ...(isFolded ? [] : sec.pages.map((p) => item(sec, p))));
      }),
      h("button", { class: "sbtoggle", "data-op": "ui:nav", type: "button", title: `${wide ? "Icons only" : "Icons and names"} (${Keymap.display(Keymap.keyFor("nav.toggle") ?? "b")})`, "aria-pressed": String(wide), onclick: toggle }, h("span", { class: "sbicon" }, wide ? "«" : "»"), h("span", { class: "sblabel" }, h("span", { class: "sbname" }, wide ? "Icons only" : "Icons and names")))));
  }
  const toggle = () => PageState.set("ui.nav_labels", isWide() ? "icons" : "full", { what: "the sidebar labels" });
  // Each layout keeps its own order in ui.nav_order: the sidebar's sections and pages, and the top bar's flat
  // list (top). Saving one leaves the other as it was.
  const store = (value, what) => PageState.set(SETTING, value, { what: `the ${what} order` });
  const save = (next) => store(Keymap.toSaved(next, SETTINGS[SETTING]), "sidebar");
  function saveTop(order) {
    if (JSON.stringify(order) === JSON.stringify(Keymap.topOrder(SETTINGS[SETTING]))) return false;
    store(Keymap.withTop(SETTINGS[SETTING], order), "top bar");
    return true;
  }
  function move(p, by, whole) {
    if (top()) {
      if (whole) { toast("sections are the sidebar's (Settings → Appearance → where the pages go); in the top bar, move a tab with Alt-Shift-← →"); return; }
      if (!saveTop(Keymap.movePage(Keymap.topOrder(SETTINGS[SETTING]), p, by))) return;
      const k = Keymap.keyFor(`page.${p}`);
      toast(`${PAGE_META[p]?.label ?? p} moved${k ? `: key ${Keymap.display(k)}` : ""}`);
      return;
    }
    const l = lay(), next = Keymap.moveInLayout(l, p, by, whole);
    if (JSON.stringify(next) === JSON.stringify(l)) return;
    save(next);
    const k = Keymap.keyFor(`page.${p}`);
    toast(`${PAGE_META[p]?.label ?? p}${whole ? "'s section moved" : " moved"}${k ? `: key ${Keymap.display(k)}` : ""}`);
  }
  // Drag a tab anywhere in the top bar's one row; in the sidebar, a page within its section, or a section by
  // its heading. A marker shows where it lands. The browser starts a drag only after the pointer moves a few
  // pixels with the button held, so a click and a trackpad swipe along the row never start one.
  let drag = null, marked = null;
  const unmark = () => { marked?.classList.remove("drop-before", "drop-after"); marked = null; };
  const navRoots = [bar, document.getElementById("topnav")].filter(Boolean);
  for (const root of navRoots) {
  root.addEventListener("dragstart", (e) => {
    const a = e.target.closest?.("a[data-page]"), s = e.target.closest?.(".sbsec");
    drag = a ? { page: a.dataset.page } : s ? { section: s.dataset.section } : null;
    if (!drag) return;
    e.dataTransfer.effectAllowed = "move"; e.dataTransfer.setData("text/plain", drag.page ?? drag.section);
  });
  // After the target: right of its middle in the top bar, below its middle in the sidebar.
  const after = (e, el) => { const r = el.getBoundingClientRect(); return top() ? e.clientX > r.left + r.width / 2 : e.clientY > r.top + r.height / 2; };
  /** Where a drop would land in the top bar: before or after a tab, or after the last one past the row's end. */
  function topTarget(e) {
    const a = e.target.closest?.("a[data-page]");
    if (a) return { el: a, page: a.dataset.page, after: after(e, a) };
    const tabs = [...(e.target.closest?.(".tstrip")?.querySelectorAll("a[data-page]") ?? [])];
    const last = tabs[tabs.length - 1];
    return last ? { el: last, page: last.dataset.page, after: true } : null;
  }
  root.addEventListener("dragover", (e) => {
    if (!drag) return;
    const strip = e.target.closest?.(".tstrip");
    if (strip && drag.page) {
      e.preventDefault();
      const t = topTarget(e);
      if (t && t.page !== drag.page) { if (marked !== t.el) unmark(); marked = t.el; t.el.classList.toggle("drop-after", t.after); t.el.classList.toggle("drop-before", !t.after); } else unmark();
      // Near either end, keep scrolling so a tab can be dropped past the visible ones.
      const r = strip.getBoundingClientRect(); if (e.clientX < r.left + 40) strip.scrollLeft -= 12; else if (e.clientX > r.right - 40) strip.scrollLeft += 12;
      return;
    }
    if (e.target.closest?.("a[data-page]") || e.target.closest?.(".sbsec")) e.preventDefault();
  });
  root.addEventListener("dragleave", (e) => { if (!root.contains(e.relatedTarget)) unmark(); });
  root.addEventListener("drop", (e) => {
    if (!drag) return;
    e.preventDefault();
    unmark();
    if (top()) {
      const t = drag.page && topTarget(e);
      if (t) saveTop(Keymap.dropInOrder(Keymap.topOrder(SETTINGS[SETTING]), drag.page, t.page, t.after));
      return;
    }
    const l = lay(), a = e.target.closest?.("a[data-page]"), s = e.target.closest?.(".sbsec");
    if (drag.page && a) {
      const sec = l.find((x) => x.pages.includes(drag.page));
      if (!sec || a.dataset.page === drag.page) return;
      if (!sec.pages.includes(a.dataset.page)) { toast(`${PAGE_META[drag.page]?.label} stays in ${sec.label}: drag the ${sec.label} heading to move the whole section`); return; }
      const pages = sec.pages.filter((p) => p !== drag.page);
      pages.splice(pages.indexOf(a.dataset.page) + (after(e, a) ? 1 : 0), 0, drag.page);
      save(l.map((x) => (x.id === sec.id ? { ...x, pages } : x)));
    } else if (s && (drag.section || drag.page)) {
      const from = drag.section ?? l.find((x) => x.pages.includes(drag.page))?.id;
      if (!from || from === s.dataset.section || (drag.page && !drag.section)) return;
      const ids = l.map((x) => x.id).filter((x) => x !== from);
      ids.splice(ids.indexOf(s.dataset.section) + (after(e, s) ? 1 : 0), 0, from);
      save(ids.map((id) => l.find((x) => x.id === id)));
    }
  });
  root.addEventListener("dragend", () => { drag = null; unmark(); });
  root.addEventListener("focusin", (e) => { const a = e.target.closest?.("#topnav a[data-page]"); if (a) reveal(a.dataset.page); });
  root.addEventListener("click", (e) => {
    const a = e.target.closest("a[data-page]");
    if (!a || e.metaKey || e.ctrlKey) return;
    e.preventDefault();
    document.body.classList.remove("sb-open");
    showPage(a.dataset.page, true);
  });
  }
  // Narrow windows: the ☰ in the header opens the sidebar over the page.
  document.getElementById("nav-menu")?.addEventListener("click", () => document.body.classList.toggle("sb-open"));
  document.addEventListener("settingschange", render);
  return {
    render, toggle, move,
    mark(p) { for (const a of document.querySelectorAll("#sidebar a[data-page], #topnav a[data-page]")) { a.classList.toggle("on", a.dataset.page === p); if (a.dataset.page === p) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current"); } reveal(p); },
    /** A page's badge: a count (risky: red), or a dot; title says why. Rendered at once and rolled up on a folded section. */
    badge(p, b) { badges[p] = b; render(); },
  };
})();

document.querySelector("header").addEventListener("click", (e) => {
  const a = e.target.closest("a[data-page]");
  if (!a || e.metaKey || e.ctrlKey) return;
  e.preventDefault();
  showPage(a.dataset.page, true);
});
/** The page a URL shows: a sidebar page, a canvas page (/map/<view>, public/pages/canvas.js), else the board. */
const routeOf = (path) => ROUTES[path] ?? (/^\/map\/[a-z][a-z-]*$/.test(path) ? "canvas" : /^\/work\/move\/\d+\/?$/.test(path) ? "move" : "board");
addEventListener("popstate", () => showPage(routeOf(location.pathname), false));
document.addEventListener("keydown", (e) => {
  if (e.target.closest?.("input, textarea, select, [contenteditable]")) return;
  if (document.querySelector("#palette.open, #help.open, #tagpick.open, #tagman.open")) return;
  if (typeof movePending !== "undefined" && movePending) return; // m then 1–9 moves an item
  const action = Keymap.action(e);
  const moves = { "nav.up": [-1, false], "nav.down": [1, false], "nav.section_up": [-1, true], "nav.section_down": [1, true] };
  if (moves[action]) { e.preventDefault(); e.stopImmediatePropagation(); NavBar.move(page, ...moves[action]); return; }
  if (action === "nav.toggle") { e.preventDefault(); e.stopImmediatePropagation(); NavBar.toggle(); return; }
  const n = action?.startsWith("page.") ? action.slice(5) : null;
  if (n && PAGE_META[n] && Pages[n]?.enabled?.() !== false) { e.preventDefault(); e.stopImmediatePropagation(); showPage(n, true); }
}, true);
NavBar.render();
// A move (/work/move/<id>, public/pages/move.js) is a page under Focus: the sidebar marks Goals.
showPage(routeOf(location.pathname), false);

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** One badge on Approvals: what waits on you plus the denied calls awaiting a decision (red when one is high risk), the split in its tooltip. */
async function refreshNeedsBadge() {
  try {
    const [c, n] = await Promise.all([(await fetch("/api/denials?count=1")).json(), (await fetch("/api/needs?since=")).json()]);
    const b = Keymap.needsBadge(n.total ?? 0, c.new ?? 0, !!c.new_risky);
    NavBar.badge("approvals", b);
  } catch {}
}

refreshNeedsBadge();
setInterval(refreshNeedsBadge, 60_000);

// Themes live in Settings → Appearance (the same swatches); the theme.cycle key (Shift+T) cycles them
// anywhere except while typing. The choice is saved to the ui.theme setting, which the served page carries
// for the first paint; ?theme=<id> wins on load.
(() => {
  const el = (tag, attrs = {}, ...kids) => { const e = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); e.append(...kids); return e; };
  globalThis.ThemeSwatch = (t) => {
    const light = Themes.byId("light").tokens, dark = Themes.byId("dark").tokens;
    const k = t.tokens ?? light;
    const vars = { bg: k.bg, bg2: dark.bg, surface: k.surface, border: k.border, text: k.text, muted: k.muted, accent: k.accent, tag2: k["tag-2"], tag3: k["tag-3"] };
    return el("span", { class: `swatch${t.tokens ? "" : " system"}`, "aria-hidden": "true", style: Object.entries(vars).map(([n, v]) => `--sw-${n}:${v}`).join(";") },
      el("b"), el("b"), el("i"), el("i"), el("i"));
  };
  document.addEventListener("keydown", (e) => {
    if (Keymap.action(e) !== "theme.cycle") return;
    if (e.target.closest?.("input, textarea, select, [contenteditable]")) return;
    e.preventDefault();
    const t = Themes.cycle(1);
    PageState.set("ui.theme", t.id, { what: "the theme" });
    if (typeof toast === "function") toast(`Theme: ${t.name}`);
  });
})();

// Keys only reach the page when it has focus (not the address bar). Focus the page on load, and
// show a hint while the window doesn't have focus.
(() => {
  for (const m of document.querySelectorAll("main.page")) m.tabIndex = -1;
  const hint = document.getElementById("focus-hint");
  const update = () => { hint.hidden = document.hasFocus(); };
  addEventListener("load", () => { if (!document.activeElement || document.activeElement === document.body) document.querySelector("main.page:not([hidden])")?.focus({ preventScroll: true }); update(); });
  addEventListener("focus", update);
  addEventListener("blur", update);
  hint.addEventListener("click", () => { document.querySelector("main.page:not([hidden])")?.focus({ preventScroll: true }); update(); });
  setInterval(update, 1500);
})();

/** Open a page in a new window (Settings → Window, or the view.popout key): this view, or from Settings the page before it. */
let lastPage = null;
function popOut(url = page === "settings" && lastPage ? (PAGE_META[lastPage]?.path ?? "/") + location.search : location.href) { window.open(url, "_blank", "popup,width=1000,height=900"); }
document.addEventListener("keydown", (e) => {
  if (Keymap.action(e) !== "view.popout" || e.target.closest?.("input, textarea, select, [contenteditable]")) return;
  e.preventDefault();
  popOut();
});
