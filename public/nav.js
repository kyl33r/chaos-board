// Page router: four pages share one shell (nav, search, help, toast). Each page file registers
// Pages.<name> = { mount(el), unmount() }; the board page is app.js + keys.js and is always loaded.
// URLs: / /compute /stats /secrets (bookmarkable); keys 1–4 switch.
const Pages = (globalThis.Pages ??= {});
const ROUTES = { "/": "board", "/compute": "compute", "/stats": "stats", "/secrets": "secrets" };
let page = null;
const PRODUCT_NAME = document.querySelector("title").textContent;

function currentPage() { return page; }

function showPage(name, push) {
  if (name === page) return;
  const prev = page;
  if (prev && Pages[prev]?.unmount) Pages[prev].unmount();
  page = name;
  for (const el of document.querySelectorAll("main.page")) el.hidden = el.id !== `page-${name}`;
  for (const a of document.querySelectorAll("#nav a")) a.classList.toggle("on", a.dataset.page === name);
  if (push) history.pushState({ page: name }, "", Object.keys(ROUTES).find((k) => ROUTES[k] === name));
  document.title = `${name === "board" ? "" : name[0].toUpperCase() + name.slice(1) + " · "}${PRODUCT_NAME}`;
  const el = document.getElementById(`page-${name}`);
  if (name !== "board" && Pages[name]?.mount) Pages[name].mount(el);
}

document.getElementById("nav").addEventListener("click", (e) => {
  const a = e.target.closest("a[data-page]");
  if (!a || e.metaKey || e.ctrlKey) return;
  e.preventDefault();
  showPage(a.dataset.page, true);
});
addEventListener("popstate", () => showPage(ROUTES[location.pathname] ?? "board", false));
document.addEventListener("keydown", (e) => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.target.closest?.("input, textarea, [contenteditable]")) return;
  if (document.querySelector("#palette.open, #help.open")) return;
  const n = { 1: "board", 2: "compute", 3: "stats", 4: "secrets" }[e.key];
  if (n) { e.preventDefault(); e.stopImmediatePropagation(); showPage(n, true); }
}, true);
showPage(ROUTES[location.pathname] ?? "board", false);

// Theme picker: ◐ lists the themes (public/themes.js) with a preview swatch; a click applies at once.
// Shift+T cycles them anywhere except while typing. The choice is saved per browser; ?theme=<id> wins on load.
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
  const glowBox = el("input", { type: "checkbox" });
  const glowRow = el("label", { class: "tglow" }, glowBox, "Neon glow on accent text");
  const opts = Themes.CHOICES.map((t) => {
    const b = el("button", { class: "topt", "data-id": t.id, role: "menuitemradio" }, swatch(t), t.name);
    b.addEventListener("click", () => Themes.apply(t.id));
    return b;
  });
  box.append(...opts, glowRow);
  glowBox.addEventListener("change", () => Themes.setGlow(glowBox.checked));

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
    if (e.key !== "T" || !e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target.closest?.("input, textarea, select, [contenteditable]")) return;
    e.preventDefault();
    const t = Themes.cycle(1);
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
