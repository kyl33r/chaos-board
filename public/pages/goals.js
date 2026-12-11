// Focus (page 2): the owner's major asks (items of kind goal) and how each step moves them forward.
// views.ts answers it (GET /api/goals, `chaos goals`): each goal's progress and its steps in order (done
// with evidence and date, then by run state: running, queued, blocked, needs you, unowned), each saying what it
// contributes. Steps are work items like any other: the shared Row, the shared status mark, and the shared
// filter ("steps" adapter: the Board's facts), so the status pills count and filter them as on the Board.
// The page's policy only shows done steps by default. Polls every 30 s.
(() => {
  const POLL_MS = 30_000;
  const OPEN = ["approve", "trash", "submit", "open"];
  let root = null, timer = null, unsubscribe = null, data = { goals: [] }, loaded = false;

  const day = (t) => new Date(t * 1000).toLocaleDateString([], { month: "short", day: "numeric" });

  async function load() {
    try { data = await (await fetch("/api/goals")).json(); loaded = true; } catch { toast("couldn't load the focus goals", "err"); }
    render();
  }

  function step(s) {
    const ref = { kind: "item", id: s.id, rev: s.revision };
    const word = s.state === "needs" ? "needs you" : s.state;
    const meta = s.state === "done" ? `done ${day(s.done_at)}${s.evidence ? ` · ${s.evidence}` : ""}` : s.pane && s.state !== "unowned" ? `${word} · ${s.pane}` : word;
    return Row({
      ref, report: s.last_report, cls: `gstep s-${s.state}`, attrs: { "data-id": s.id },
      lead: Actions.statusMark(s.state),
      title: [h("span", { class: "muted" }, `#${s.id} `), s.link ? h("a", { "data-op": "open", href: s.link, target: "_blank", rel: "noreferrer" }, s.title) : s.title],
      brief: s.contributes ? h("span", { class: "gcontrib" }, s.contributes) : null,
      pills: [h("span", { class: `spill st-${s.state}`, title: meta }, meta), h("span", { class: "muted small" }, s.kind)],
      cta: s.state === "done" ? [] : Actions.buttons(ref, s.actions, OPEN, { compact: true, reason: false, pane: s.pane ?? undefined, kind: s.kind, after: load }),
    });
  }

  function goal(g, shown) {
    const pct = g.progress.total ? Math.round((100 * g.progress.done) / g.progress.total) : 0;
    return h("section", { class: "goal", "data-id": g.id },
      h("div", { class: "ghead opens", "data-ref": `item:${g.id}`, title: "details", onclick: (e) => { if (!e.target.closest("button, a, input")) openDetails({ kind: "item", id: g.id }); } },
        h("h3", {}, h("span", { class: "gid" }, `#${g.id} `), g.title),
        h("span", { class: "gcount", title: `${g.progress.done} of ${g.progress.total} steps done${g.dropped ? `; ${g.dropped} dropped` : ""}` },
          `${g.progress.done} of ${g.progress.total} done${g.dropped ? ` · ${g.dropped} dropped` : ""}`),
        g.status === "done" ? h("span", { class: "spill st-done" }, "goal done") : null),
      h("div", { class: "gbar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(pct), "aria-label": `${g.title}: ${pct}% done` }, h("span", { style: `width:${pct}%` })),
      g.note ? h("p", { class: "gnote" }, g.note) : null,
      shown.length ? h("div", { class: "items" }, shown.map(step)) : g.steps.length ? h("p", { class: "muted small" }, "No step matches the filters.") : h("p", { class: "muted small" }, `No steps yet: chaos item update <id> --parent ${g.id} --contributes "…"`));
  }

  function render() {
    if (!root) return;
    // The filter applies to the steps (the same facts and status pills as the Board); a goal shows while
    // any of its steps does, or while it has none yet.
    const ids = new Set(Filter.view("steps", data.goals.flatMap((g) => g.steps)).visible);
    const shown = data.goals.map((g) => [g, g.steps.filter((s) => ids.has(s.id))]).filter(([g, st]) => st.length || !g.steps.length);
    const head = h("div", { class: "sect-head" }, h("h2", {}, "Focus ", h("span", { class: "muted" }, "your major asks, and the steps getting each one there")));
    const body = shown.length ? shown.map(([g, st]) => goal(g, st))
      : h("div", { class: "muted pad gempty" }, !loaded ? "Loading…" : data.goals.length ? "Nothing matches the filters." :
        h("p", {}, "No goals yet. Make one: ", h("code", {}, 'chaos item add Work "Ship the beta" --kind goal'), ", then attach its steps: ", h("code", {}, 'chaos item update <id> --parent <goal> --contributes "what it adds"')));
    root.replaceChildren(h("section", { class: "goals" }, head, ...[].concat(body)));
  }

  (globalThis.Pages ??= {}).goals = {
    mount(el) {
      root = el;
      render();
      load();
      timer = setInterval(load, POLL_MS);
      unsubscribe = Filter.subscribe("goals", render);
    },
    reload: () => load(),
    unmount() { clearInterval(timer); unsubscribe?.(); root = null; },
  };
})();
