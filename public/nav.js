// Page router: the pages share one shell (nav, search, help, toast). Each page file registers
// Pages.<name> = { mount(el), unmount() }; the board page is app.js + keys.js and is always loaded.
// URLs: / /focus /compute /stats /secrets /needs /schedules /settings /map (game mode only) (bookmarkable; /denied redirects to /needs); the keymap's page.* keys switch
// (1–7, and , for Settings, the gear at the right of the header). Needs You (6) carries a badge: your choices plus new denied calls.
const Pages = (globalThis.Pages ??= {});
const ROUTES = { "/": "board", "/board": "board", "/compute": "compute", "/stats": "stats", "/secrets": "secrets", "/settings": "settings", "/needs": "needs", "/denied": "needs", "/schedules": "schedules", "/focus": "goals", "/map": "map" };
let page = null;
const PRODUCT_NAME = document.querySelector("title").textContent;

function currentPage() { return page; }

function showPage(name, push) {
  if (name === page) return;
  const prev = page;
  if (prev && Pages[prev]?.unmount) Pages[prev].unmount();
  page = name;
  for (const el of document.querySelectorAll("main.page")) el.hidden = el.id !== `page-${name}`;
  for (const a of document.querySelectorAll("header a[data-page]")) { a.classList.toggle("on", a.dataset.page === name); if (a.dataset.page === name) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current"); }
  if (push) {
    // The shared filter travels with you between pages (?f=…).
    const keep = new URLSearchParams([...new URLSearchParams(location.search)].filter(([k]) => k === "f"));
    history.pushState({ page: name }, "", Object.keys(ROUTES).find((k) => ROUTES[k] === name) + (keep.toString() ? `?${keep}` : ""));
  }
  document.title = `${name === "board" ? "" : name[0].toUpperCase() + name.slice(1) + " · "}${PRODUCT_NAME}`;
  const el = document.getElementById(`page-${name}`);
  globalThis.Filter?.renderBar(); // the bar greys what doesn't apply on this page
  if (name !== "board" && Pages[name]?.mount) Pages[name].mount(el);
}

document.querySelector("header").addEventListener("click", (e) => {
  const a = e.target.closest("a[data-page]");
  if (!a || e.metaKey || e.ctrlKey) return;
  e.preventDefault();
  showPage(a.dataset.page, true);
});
addEventListener("popstate", () => showPage(ROUTES[location.pathname] ?? "board", false));
document.addEventListener("keydown", (e) => {
  if (e.target.closest?.("input, textarea, select, [contenteditable]")) return;
  if (document.querySelector("#palette.open, #help.open, #tagpick.open, #tagman.open")) return;
  if (typeof movePending !== "undefined" && movePending) return; // m then 1–9 moves an item
  const action = Keymap.action(e);
  const n = action?.startsWith("page.") ? action.slice(5) : null;
  if (n && Object.values(ROUTES).includes(n) && Pages[n]?.enabled?.() !== false) { e.preventDefault(); e.stopImmediatePropagation(); showPage(n, true); }
}, true);
showPage(ROUTES[location.pathname] ?? (/^\/item\/\d+$/.test(location.pathname) ? "board" : "board"), false);

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
/** The Needs You link's badge: your choices plus new (unreviewed) denied calls; red when a denied one is high risk. */
async function refreshNeedsBadge() {
  const b = document.getElementById("needs-badge");
  try {
    const [c, n] = await Promise.all([(await fetch("/api/denials?count=1")).json(), (await fetch("/api/needs?since=")).json()]);
    const total = (c.new ?? 0) + (n.total ?? 0);
    b.hidden = !total;
    b.textContent = total > 99 ? "99+" : String(total);
    b.classList.toggle("risky", !!c.new_risky);
    b.title = `${n.total ?? 0} your choice · ${c.new ?? 0} new denied`;
    document.getElementById("needs-link").setAttribute("aria-label", `Needs You${total ? `: ${plural(n.total ?? 0, "choice")}, ${plural(c.new ?? 0, "new denied call")}` : ""}`);
  } catch {}
}
refreshNeedsBadge();
setInterval(refreshNeedsBadge, 60_000);

// Theme picker: ◐ lists the themes (public/themes.js) with a preview swatch; a click applies at once.
// The theme.cycle key (Shift+T) cycles them anywhere except while typing. The choice is saved to the
// ui.theme setting (and mirrored per browser for the first paint); ?theme=<id> wins on load.
(() => {
  const btn = document.getElementById("theme-btn");
  const box = document.getElementById("themepick");
  const el = (tag, attrs = {}, ...kids) => { const e = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v); e.append(...kids); return e; };
  const swatch = (t) => {
    const light = Themes.byId("light").tokens, dark = Themes.byId("dark").tokens;
    const k = t.tokens ?? light;
    const vars = { bg: k.bg, bg2: dark.bg, surface: k.surface, border: k.border, text: k.text, muted: k.muted, accent: k.accent, tag2: k["tag-2"], tag3: k["tag-3"] };
    return el("span", { class: `swatch${t.tokens ? "" : " system"}`, "aria-hidden": "true", style: Object.entries(vars).map(([n, v]) => `--sw-${n}:${v}`).join(";") },
      el("b"), el("b"), el("i"), el("i"), el("i"));
  };
  globalThis.ThemeSwatch = swatch; // the Settings page shows the same swatches
  const glowBox = el("input", { type: "checkbox", "data-op": "settings.set" });
  const glowRow = el("label", { class: "tglow" }, glowBox, "Neon glow on accent text");
  const opts = Themes.CHOICES.map((t) => {
    const b = el("button", { class: "topt", "data-op": "settings.set", "data-id": t.id, role: "menuitemradio" }, swatch(t), t.name);
    b.addEventListener("click", () => { Themes.apply(t.id); saveSetting("ui.theme", t.id); });
    return b;
  });
  box.append(...opts, glowRow);
  glowBox.addEventListener("change", () => { Themes.setGlow(glowBox.checked); saveSetting("ui.glow", glowBox.checked); });

  const sync = () => {
    const id = Themes.current();
    for (const b of opts) { b.classList.toggle("on", b.dataset.id === id); b.setAttribute("aria-checked", String(b.dataset.id === id)); }
    glowRow.hidden = !Themes.byId(id)?.glow;
    glowBox.checked = Themes.glow();
  };
  const open = (on) => {
    box.classList.toggle("open", on);
    btn.setAttribute("aria-expanded", String(on));
    if (on) {
      const r = btn.getBoundingClientRect();
      box.style.top = `${r.bottom + 6}px`;
      box.style.right = `${Math.max(8, innerWidth - r.right)}px`;
      sync();
      (opts.find((b) => b.classList.contains("on")) ?? opts[0]).focus();
    }
  };
  document.addEventListener("themechange", sync);
  btn.addEventListener("click", () => open(!box.classList.contains("open")));
  document.addEventListener("mousedown", (e) => { if (box.classList.contains("open") && !box.contains(e.target) && e.target !== btn) open(false); });
  box.addEventListener("keydown", (e) => {
    const i = opts.indexOf(document.activeElement);
    if (e.key === "Escape") { e.preventDefault(); open(false); btn.focus(); }
    else if (e.key === "ArrowDown" || e.key === "ArrowUp") { e.preventDefault(); opts[(i + (e.key === "ArrowDown" ? 1 : -1) + opts.length) % opts.length].focus(); }
    else if (e.key !== "Enter" && e.key !== " ") return;
    e.stopPropagation();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && box.classList.contains("open")) return open(false);
    if (Keymap.action(e) !== "theme.cycle") return;
    if (e.target.closest?.("input, textarea, select, [contenteditable]")) return;
    e.preventDefault();
    const t = Themes.cycle(1);
    saveSetting("ui.theme", t.id);
    if (typeof toast === "function") toast(`Theme: ${t.name}`);
  });
  sync();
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

document.getElementById("popout-btn").addEventListener("click", () => window.open(location.href, "_blank", "popup,width=1000,height=900"));
