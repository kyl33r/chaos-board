// Go mode (docs/keys.md "Go to"): press the go.mode key (g), then one more key. 1–5 jump to Focus task group N,
// letters open a page (g a Approvals, g b Board, …) or an Approvals lane (g d Decide, g v Review, g l Ledger,
// g G Grants), g t the tags manager, g p the project scope (then 0, 1-9 or a letter, as after P). While the mode is on, a small which-key
// hint lists every target and its key; Esc, a 1.5 s pause or an unknown key cancels. It never starts while you
// type in a field or while a dialog is open. The keys live in the keymap's "go" scope, so they are rebindable in
// Settings and never clash with the single keys (plain 3 still opens nav page 3). A page offers its own targets:
//   GoMode.register("goals", () => [{ label, run }])   // in order: the first answers go.group1, and so on
(() => {
  const TIMEOUT_MS = 1500;
  const providers = new Map(); // page → () => [{ label, run }]
  const register = (page, fn) => { providers.set(page, fn); };
  const page = () => (typeof currentPage === "function" ? currentPage() : null);

  /** Open a page's lane: switch to the page if needed, then scroll to the lane and put #lane in the URL. */
  function lane(p, anchor) {
    if (page() !== p) showPage(p, true);
    requestAnimationFrame(() => globalThis.Jump?.go(anchor));
  }
  /** Every target now: { id, key, label, group, run }. Groups first (this page's), then pages, lanes and tools. */
  function targets() {
    const K = globalThis.Keymap;
    const out = [];
    let own = [];
    try { own = providers.get(page())?.() ?? []; } catch { own = []; }
    own.slice(0, 5).forEach((t, i) => out.push({ id: `go.group${i + 1}`, label: t.label, group: "Groups", run: t.run }));
    const meta = typeof PAGE_META === "object" ? PAGE_META : {};
    for (const a of K.ACTIONS) {
      if (a.scope !== "go" || a.id.startsWith("go.group")) continue;
      const p = a.page ?? a.id.slice(3);
      if (a.id === "tags.manage") out.push({ id: a.id, label: "Tags", group: "Tools", run: () => globalThis.openTagManager?.() });
      else if (a.id === "go.project") { if (globalThis.Projects?.list().length) out.push({ id: a.id, label: "Project scope", group: "Tools", run: () => globalThis.Projects.startPick() }); }
      else if (!meta[p] || globalThis.Pages?.[p]?.enabled?.() === false) continue;
      else if (a.anchor) out.push({ id: a.id, label: a.label.replace(/^.*: | lane$/g, ""), group: meta[p].label ?? p, run: () => lane(p, a.anchor) });
      else out.push({ id: a.id, label: meta[p].label ?? a.label, group: "Pages", run: () => showPage(p, true) });
    }
    return out.map((t) => ({ ...t, key: K.keyFor(t.id) })).filter((t) => t.key);
  }

  let box = null, timer = 0;
  const isOn = () => !!box && !box.hidden;
  function hint() {
    if (!box) {
      box = document.createElement("div");
      box.id = "gomode";
      box.setAttribute("role", "status");
      box.setAttribute("aria-live", "polite");
      document.body.append(box);
    }
    const K = globalThis.Keymap, ts = targets(), groups = [...new Set(ts.map((t) => t.group))];
    box.replaceChildren(
      Object.assign(document.createElement("div"), { className: "gmhead", textContent: `${K.display(K.keyFor("go.mode"))} … go to` }),
      ...groups.map((g) => {
        const sec = document.createElement("section");
        sec.append(Object.assign(document.createElement("h4"), { textContent: g }));
        for (const t of ts.filter((x) => x.group === g)) {
          const row = document.createElement("div");
          row.className = "gmrow";
          row.dataset.go = t.id;
          row.append(Object.assign(document.createElement("kbd"), { textContent: K.display(t.key) }), Object.assign(document.createElement("span"), { textContent: t.label }));
          sec.append(row);
        }
        return sec;
      }),
      Object.assign(document.createElement("div"), { className: "gmfoot muted", textContent: "Esc cancels" }));
    box.hidden = false;
  }
  function stop() { clearTimeout(timer); timer = 0; if (box) box.hidden = true; }
  function start() { hint(); clearTimeout(timer); timer = setTimeout(stop, TIMEOUT_MS); }
  /** Run the target bound to this keydown; false when the key names none. */
  function run(e) {
    const id = globalThis.Keymap.goAction(e);
    const t = id && targets().find((x) => x.id === id);
    if (!t) return false;
    t.run();
    return true;
  }

  const typing = (e) => !!e.target?.closest?.("input, textarea, select, [contenteditable]");
  const busy = () => !!document.querySelector("#jump.open, #help.open, #palette.open, #tagpick.open, #tagman.open") || globalThis.Projects?.picking?.() || globalThis.tourActive?.() || (typeof movePending !== "undefined" && movePending);
  if (typeof addEventListener === "function") addEventListener("keydown", (e) => {
    const K = globalThis.Keymap;
    if (isOn()) {
      if (!K.keyOf(e)) return; // a lone Shift (for $) keeps the mode
      e.preventDefault();
      e.stopImmediatePropagation();
      stop();
      if (e.key === "Escape" || run(e)) return;
      if (typeof toast === "function") { const g = K.display(K.keyFor("go.mode")); toast(`${g} ${K.display(K.keyOf(e))}: no target. Press ${g} to see the keys`); }
      return;
    }
    if (K.action(e) !== "go.mode" || typing(e) || busy()) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    start();
  }, true);

  globalThis.GoMode = { register, targets, start, stop, isOn, TIMEOUT_MS };
})();
