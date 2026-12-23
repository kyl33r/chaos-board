// First-run start guide: a short spotlight tour. Shows once (setting onboarding.done), replays from
// "▶ Play start guide" at the top of ? help. Keyboard: → next, ← back, Esc skip.
(() => {
  /** Steps: a selector to spotlight and one fact. Rows may be missing on an empty board. */
  const BOARD_STEPS = [
    { sel: "#help-btn", title: "Help", text: "Shortcuts and the icon legend live here. You can replay this guide from it too." },
    { sel: "#nav", title: "Pages", text: "The sidebar: Needs You first, then Work (Goals, Board, Schedules), Fleet (Machines, Spend) and System. Hover an icon for its name and key; b shows the names." },
    { sel: ".item .st", title: "Status", text: "The left icon says what an item is doing: ▶ running, ⚠ needs you, ⏸ queued, ⛔ blocked, ○ unowned." },
    { sel: ".item > .title", title: "Title and brief", text: "Each item shows its title, then a short brief. Click it for the full details." },
    { sel: "#filterrow", title: "Filter", text: "One filter for every page: words, tags, status, pane, time and risk. Clicking a tag on a row filters by it too." },
    { sel: "#filterbar select", title: "Sort", text: "Manual is your own order. Other sorts are views; switch back to Manual to reorder." },
    { sel: ".item .cta", title: "Act", text: "Open jumps to the item's pane, doc or link. Copy prompt and Ask master hand it to an agent." },
    { sel: "#search-btn", title: "Search", text: "Press / or Ctrl-K to search items, tables, panes and docs." },
  ];
  const EMPTY_STEPS = [
    BOARD_STEPS[0],
    BOARD_STEPS[1],
    { sel: "form.add input", title: "Add an item", text: "Type a title here and press Enter. Start with ! if it needs you." },
    { sel: "#new-table input", title: "Add a table", text: "Tables are kinds of work, such as Work, Backlog or Personal. Group related items with tags." },
    BOARD_STEPS[7],
  ];

  let steps = [], at = 0, root = null;
  const visible = (el) => { if (!el) return false; const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
  const target = (s) => [...document.querySelectorAll(s.sel)].find(visible) ?? null;

  function start() {
    if (typeof showPage === "function" && currentPage() !== "board") showPage("board", true);
    document.getElementById("help")?.classList.remove("open");
    const hasItems = !!document.querySelector(".item");
    steps = (hasItems ? BOARD_STEPS : EMPTY_STEPS).filter((s) => target(s));
    if (!steps.length) return;
    at = 0;
    root?.remove();
    root = h("div", { id: "tour", role: "dialog", "aria-modal": "true", "aria-labelledby": "tour-title" },
      h("div", { class: "tour-spot" }),
      h("div", { class: "tour-card" },
        h("div", { class: "tour-count muted" }),
        h("h3", { id: "tour-title" }),
        h("p", {}),
        h("div", { class: "tour-btns" },
          h("button", { "data-op": "onboarding.done", class: "big", "data-act": "skip" }, "Skip"),
          h("span", { class: "spacer" }),
          h("button", { "data-op": "ui:tour", class: "big", "data-act": "back" }, "Back"),
          h("button", { "data-op": "ui:tour", class: "big open", "data-act": "next" }, "Next"))));
    root.addEventListener("click", (e) => {
      const act = e.target.closest("[data-act]")?.dataset.act;
      if (act === "next") go(1); else if (act === "back") go(-1); else if (act === "skip") finish();
    });
    document.body.append(root);
    addEventListener("keydown", onKey, true);
    addEventListener("resize", place);
    addEventListener("scroll", place, true);
    show();
  }

  function onKey(e) {
    if (!root) return;
    if (e.key === "ArrowRight" || e.key === "Enter") { e.preventDefault(); go(1); }
    else if (e.key === "ArrowLeft") { e.preventDefault(); go(-1); }
    else if (e.key === "Escape") { e.preventDefault(); finish(); }
    else if (e.key !== "Tab") return;
    e.stopImmediatePropagation();
  }

  function go(d) {
    if (at + d >= steps.length) return finish();
    at = Math.max(0, at + d);
    show();
  }

  function show() {
    const s = steps[at];
    root.querySelector(".tour-count").textContent = `${at + 1} / ${steps.length}`;
    root.querySelector("#tour-title").textContent = s.title;
    root.querySelector(".tour-card p").textContent = s.text;
    root.querySelector('[data-act="back"]').disabled = at === 0;
    root.querySelector('[data-act="next"]').textContent = at === steps.length - 1 ? "Done" : "Next";
    target(s)?.scrollIntoView({ block: "center", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
    setTimeout(place, 60);
    root.querySelector('[data-act="next"]').focus({ preventScroll: true });
  }

  /** Spotlight the target (a cutout via a huge box-shadow) and put the card beside it, inside the viewport. */
  function place() {
    if (!root) return;
    const el = target(steps[at]);
    const spot = root.querySelector(".tour-spot"), card = root.querySelector(".tour-card");
    if (!el) { spot.style.cssText = "display:none"; card.style.cssText = "left:50%;top:50%;transform:translate(-50%,-50%)"; return; }
    const b = el.getBoundingClientRect(), pad = 6;
    spot.style.cssText = `left:${b.left - pad}px;top:${b.top - pad}px;width:${b.width + 2 * pad}px;height:${b.height + 2 * pad}px`;
    spot.dataset.for = steps[at].sel;
    const cw = Math.min(card.offsetWidth || 320, innerWidth - 16), ch = card.offsetHeight || 150;
    const below = b.bottom + pad + 10 + ch < innerHeight;
    const top = below ? b.bottom + pad + 10 : Math.max(8, b.top - pad - 10 - ch);
    const left = Math.min(Math.max(8, b.left), innerWidth - cw - 8);
    card.style.cssText = `left:${left}px;top:${top}px`;
  }

  function finish() {
    removeEventListener("keydown", onKey, true);
    removeEventListener("resize", place);
    removeEventListener("scroll", place, true);
    root?.remove();
    root = null;
    if (!S?.prefs?.onboarding_done) op("onboarding.done", {});
  }

  globalThis.startTour = start;
  globalThis.tourActive = () => !!root;

  // ? help: a clear replay button at the top, beside the legend.
  // The "▶ Play start guide" button at the top of ? help is built by renderHelp (keys.js).

  // First visit: once the board has rendered and the guide isn't done.
  let tries = 0;
  const auto = setInterval(() => {
    if (++tries > 40) return clearInterval(auto);
    if (!S) return;
    clearInterval(auto);
    if (!S.prefs?.onboarding_done && currentPage() === "board") setTimeout(start, 300);
  }, 250);
})();
