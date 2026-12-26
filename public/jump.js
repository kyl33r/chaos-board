// The jump palette (docs/work-items.md "Jump palette"): Ctrl+J (the jump.palette key, rebindable in Settings)
// opens a fuzzy list of every place to jump to on the current page, then the other pages. Type to filter, ↑ ↓ and
// Enter to jump, Esc to close. A page declares its targets with one call:
//   Jump.register("goals", () => [{ label, anchor, group, badge }])
// anchor is an element id (the jump scrolls to it, flashes it and puts #anchor in the URL) or a function to run.
// A page that registers nothing still gets its sections: every element with an id and a heading in it.
(() => {
  const providers = new Map(); // page → () => targets
  const register = (page, fn) => { providers.set(page, fn); };

  /** How well a query matches a text: every query character in order (a subsequence), higher for word starts and
   *  runs; -1 when it doesn't match. An empty query matches everything at 0. */
  function score(q, text) {
    q = q.trim().toLowerCase();
    if (!q) return 0;
    const t = String(text).toLowerCase();
    let s = 0, at = -1, run = 0;
    for (const ch of q) {
      if (ch === " ") { run = 0; continue; }
      const i = t.indexOf(ch, at + 1);
      if (i < 0) return -1;
      run = i === at + 1 ? run + 1 : 0;
      s += 1 + run * 2 + (i === 0 || /[\s#/·:>›-]/.test(t[i - 1]) ? 3 : 0);
      at = i;
    }
    return s - t.length / 100; // shorter labels win ties
  }
  /** The targets a query keeps, best first (page order on an empty query). */
  function filter(targets, q) {
    return targets.map((x, i) => ({ x, i, s: score(q, `${x.label} ${x.group ?? ""} ${x.badge ?? ""}`) }))
      .filter((r) => r.s >= 0).sort((a, b) => b.s - a.s || a.i - b.i).map((r) => r.x);
  }

  // A page with no provider: its headed sections (an element with an id holding an h2 or h3).
  function sections(page) {
    const root = document.getElementById(`page-${page}`);
    if (!root) return [];
    return [...root.querySelectorAll("[id]")].filter((el) => el.querySelector(":scope > h2, :scope > h3, :scope > .sect-head h2")).map((el) => ({
      label: (el.querySelector("h2, h3")?.textContent ?? el.id).trim().slice(0, 80), anchor: el.id, group: "Section",
    }));
  }
  function targets() {
    const page = typeof currentPage === "function" ? currentPage() : null;
    let own = [];
    try { own = (providers.get(page) ?? (() => sections(page)))() ?? []; } catch { own = []; }
    const pages = typeof PAGE_META === "object" ? Object.entries(PAGE_META).filter(([p]) => p !== page && globalThis.Pages?.[p]?.enabled?.() !== false)
      .map(([p, m]) => ({ label: m.label, anchor: () => showPage(p, true), group: "Go to page", badge: m.path })) : [];
    return [...own, ...pages];
  }

  /** Scroll to an element, flash it and put its id in the URL (so the link is shareable). */
  function go(anchor) {
    if (typeof anchor === "function") return anchor();
    const el = document.getElementById(anchor);
    if (!el) return;
    el.scrollIntoView({ behavior: "smooth", block: "start" });
    el.classList.remove("jump-flash");
    void el.offsetWidth; // restart the flash
    el.classList.add("jump-flash");
    history.replaceState(history.state, "", `${location.pathname}${location.search}#${anchor}`);
    el.dispatchEvent(new CustomEvent("jump", { bubbles: true }));
  }

  let box = null, list = [], sel = 0;
  const isOpen = () => !!box?.classList.contains("open");
  function close() { if (!box) return; box.classList.remove("open"); box.hidden = true; }
  function draw(input, ul) {
    list = filter(targets(), input.value);
    sel = Math.min(sel, Math.max(0, list.length - 1));
    ul.replaceChildren(...(list.length ? list.map((x, i) => {
      const li = document.createElement("li");
      li.className = i === sel ? "on" : "";
      li.setAttribute("role", "option");
      li.setAttribute("aria-selected", String(i === sel));
      const lab = document.createElement("span"); lab.className = "jlabel"; lab.textContent = x.label;
      const grp = document.createElement("span"); grp.className = "jgroup muted"; grp.textContent = x.group ?? "";
      li.append(lab, grp);
      if (x.badge) { const b = document.createElement("span"); b.className = "jbadge"; b.textContent = x.badge; li.append(b); }
      li.addEventListener("mousedown", (e) => { e.preventDefault(); pick(i); });
      return li;
    }) : [Object.assign(document.createElement("li"), { className: "muted", textContent: "Nothing matches" })]));
    ul.querySelector("li.on")?.scrollIntoView({ block: "nearest" });
  }
  function pick(i) { const x = list[i]; close(); if (x) go(x.anchor); }
  function open() {
    if (!box) {
      box = document.createElement("div");
      box.id = "jump";
      box.setAttribute("role", "dialog");
      box.setAttribute("aria-label", "Jump to");
      box.innerHTML = '<div class="jbox"><input type="text" placeholder="Jump to… (a group, an item, a section, a page)" aria-label="Jump to" autocomplete="off" spellcheck="false"><ul role="listbox"></ul><p class="jhint muted">↑ ↓ choose · Enter jump · Esc close</p></div>';
      document.body.append(box);
      const input = box.querySelector("input"), ul = box.querySelector("ul");
      input.addEventListener("input", () => { sel = 0; draw(input, ul); });
      input.addEventListener("keydown", (e) => {
        if (e.key === "ArrowDown") { e.preventDefault(); sel = Math.min(sel + 1, list.length - 1); draw(input, ul); }
        else if (e.key === "ArrowUp") { e.preventDefault(); sel = Math.max(sel - 1, 0); draw(input, ul); }
        else if (e.key === "Enter") { e.preventDefault(); pick(sel); }
        else if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); close(); }
      });
      box.addEventListener("mousedown", (e) => { if (e.target === box) close(); });
    }
    const input = box.querySelector("input");
    box.hidden = false;
    box.classList.add("open");
    input.value = "";
    sel = 0;
    draw(input, box.querySelector("ul"));
    input.focus();
  }

  if (typeof document !== "undefined") document.addEventListener("keydown", (e) => {
    if (globalThis.Keymap?.action(e) !== "jump.palette") return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (isOpen()) close(); else open();
  }, true);

  globalThis.Jump = { register, score, filter, targets, go, open, close, isOpen };
})();
