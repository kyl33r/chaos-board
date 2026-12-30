// The project scope (docs/projects.md): the row under the header that narrows every page to one project, a
// few, or all of them. A project is an open goal with key domain:<id> (projects.ts). Pills: All, then one per
// project in its colour with its needs-you count; a click picks only that project (again: back to All),
// Shift/Ctrl/Cmd-click adds or drops one. The choice is the shared filter's projects (filterbar.js: ?p= and
// this viewer's saved scope), so every page's adapter applies it. P then 0-9 or a project's first letter
// switches from the keyboard (so does g p in go mode: Projects.startPick). Projects.badge(ids) is the one project badge every page draws on its rows.
(() => {
  const POLL_MS = 30_000;
  let list = []; // /api/projects: [{ id, title, color, needs, blocking, agents, runs, tokens_today, next }]
  let picking = false;

  const color = (id) => list.find((p) => p.id === id)?.color ?? "var(--muted)";
  const title = (id) => list.find((p) => p.id === id)?.title ?? id;

  /** A row's projects from its facts ({ item, pane, name, items }), through the filter's one index. */
  const of = (facts) => ChaosFilterCore.projectsOf(facts) ?? [];
  /** Is a row in the scope (every row is when the scope is all projects)? */
  const inScope = (facts) => { const s = Filter.scope(); return !s.length || !list.length || of(facts).some((p) => s.includes(p)); };
  /** A row's project badges: a dot and the short name in the project's colour. None when there are no projects,
   *  or when the scope is one project (every row would say the same). */
  function badge(ids) {
    if (!list.length || !ids?.length || Filter.scope().length === 1) return null;
    return h("span", { class: "pbadges" }, ...ids.map((id) => h("span", { class: "pbadge", style: `--pc:${color(id)}`, title: `project: ${title(id)}` }, title(id))));
  }

  function pick(id, add) {
    const now = Filter.scope();
    if (id == null) return Filter.setScope([]);
    if (add) return Filter.setScope(now.includes(id) ? now.filter((x) => x !== id) : [...now, id]);
    Filter.setScope(now.length === 1 && now[0] === id ? [] : [id]);
  }

  /** Does this page take the project scope (filter/core.js PAGES)? The row shows only where it does. */
  const takes = () => typeof currentPage === "function" && !!currentPage() && ChaosFilterCore.pageFields(currentPage()).includes("project");
  function render() {
    const row = document.getElementById("scoperow");
    if (!row) return;
    row.hidden = !list.length || !takes();
    if (row.hidden) return row.replaceChildren();
    const sel = Filter.scope();
    const known = new Set(list.map((p) => p.id));
    const tip = (p) => [`${p.title}: ${p.needs} need you${p.blocking ? `, ${p.blocking} blocking` : ""}`, `${p.agents} agents moving · ${p.runs} runs`, p.next ? `next: ${p.next.title}` : "nothing waits on you"].join("\n");
    Morph.children(row, [
      h("span", { class: "muted slabel" }, picking ? "project: 0 all · 1-9 · first letter" : "projects"),
      h("button", { "data-op": "ui:filter", class: `spill${sel.length ? "" : " on"}`, "aria-pressed": String(!sel.length), title: "every project (P 0)", onclick: () => pick(null) },
        picking ? h("kbd", {}, "0") : null, "All"),
      ...list.map((p, n) => {
        const on = sel.includes(p.id);
        return h("button", { "data-op": "ui:filter", "data-project": p.id, class: `spill${on ? " on" : ""}`, style: `--pc:${p.color}`, "aria-pressed": String(on), title: `${tip(p)}\n(click: only ${p.title}; Shift-click: add or drop)`,
          onclick: (e) => pick(p.id, e.shiftKey || e.metaKey || e.ctrlKey) },
          picking && n < 9 ? h("kbd", {}, String(n + 1)) : null, h("i", { class: "sdot", "aria-hidden": "true" }), p.title,
          p.needs ? h("b", { class: p.blocking ? "risky" : "", title: `${p.needs} need you` }, String(p.needs)) : null);
      }),
      ...sel.filter((id) => !known.has(id)).map((id) => h("button", { "data-op": "ui:filter", class: "spill on gone", title: "no open project with this id: click to drop it", onclick: () => pick(id, true) }, `${id} ✕`)),
    ]);
  }

  /** Take a GET /api/projects answer. */
  function use(j) {
    list = j.projects ?? [];
    Filter.projectsLoaded(j.index ?? { items: {}, panes: {}, names: {} });
  }
  async function load() {
    try { use(await (await fetch("/api/projects")).json()); } catch {}
    render();
  }

  // P, then 0 (All), 1-9 (that project) or a letter (the first project starting with it). Escape cancels.
  document.addEventListener("keydown", (e) => {
    if (e.target.closest?.("input, textarea, select, [contenteditable]") || e.metaKey || e.ctrlKey || e.altKey) return;
    if (picking) {
      e.preventDefault();
      e.stopImmediatePropagation();
      picking = false;
      const n = Number(e.key);
      const p = /^[0-9]$/.test(e.key) ? (n === 0 ? null : list[n - 1]) : list.find((x) => x.title.toLowerCase().startsWith(e.key.toLowerCase()) || x.id.startsWith(e.key.toLowerCase()));
      if (e.key !== "Escape" && (p || n === 0)) pick(p ? p.id : null);
      else if (e.key !== "Escape") toast(`no project for ${e.key}`);
      return render();
    }
    if (list.length && takes() && Keymap.action(e) === "scope.pick") { e.preventDefault(); e.stopImmediatePropagation(); startPick(); }
  }, true);
  /** The picker the P key starts: the next key picks (0 all, 1-9, a first letter); nothing while there are no projects. */
  function startPick() { if (!list.length || !takes()) return false; picking = true; render(); return true; }

  globalThis.Projects = Object.freeze({ scope: () => Filter.scope(), pick: (ids) => Filter.setScope(ids), badge, badgeFor: (facts) => badge(of(facts)), of, inScope, startPick, picking: () => picking, color, title, list: () => list, reload: load, render });
  Filter.subscribe("*scope", render);
  // The served page carries the first answer (server.ts), so the row is drawn with the page (nav.js renders it once it
  // knows the page) instead of pushing it down later.
  if (globalThis.PageState?.seed.projects) use(PageState.seed.projects); else load();
  setInterval(load, POLL_MS);
})();
