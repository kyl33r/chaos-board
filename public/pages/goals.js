// Focus (page 2): the owner's major asks (items of kind goal) and how each step moves them forward.
// views.ts answers it (GET /api/goals, `chaos goals`): each goal's progress and its steps in order (done
// with evidence and date → doing with its pane → waiting on you → next), each saying what it contributes.
// Steps render through the shared Row with their registry actions (✓ ✗ and the reply box). Polls every 30 s.
(() => {
  const POLL_MS = 30_000;
  const STATE = { done: ["✓", "done"], doing: ["▶", "in progress"], waiting: ["⏳", "waiting on you"], next: ["○", "next"] };
  const DECLARED = { done: [], doing: ["submit", "open"], waiting: ["approve", "trash", "submit", "open"], next: ["approve", "trash", "submit", "open"] };
  let root = null, timer = null, unsubscribe = null, data = { goals: [] }, loaded = false;

  const day = (t) => new Date(t * 1000).toLocaleDateString([], { month: "short", day: "numeric" });

  async function load() {
    try { data = await (await fetch("/api/goals")).json(); loaded = true; } catch { toast("couldn't load the focus goals", "err"); }
    render();
  }

  function step(s) {
    const [icon, label] = STATE[s.state];
    const ref = { kind: "item", id: s.id, rev: s.revision };
    const meta = s.state === "done" ? `done ${day(s.done_at)}${s.evidence ? ` · ${s.evidence}` : ""}` : s.state === "doing" && s.pane ? `${label} · ${s.pane}` : label;
    return Row({
      ref, report: s.last_report, cls: `gstep s-${s.state}`, attrs: { "data-id": s.id },
      lead: h("span", { title: label, "aria-label": label }, icon),
      title: [h("span", { class: "muted" }, `#${s.id} `), s.link ? h("a", { "data-op": "open", href: s.link, target: "_blank", rel: "noreferrer" }, s.title) : s.title],
      brief: s.contributes ? h("span", { class: "gcontrib" }, s.contributes) : null,
      pills: [h("span", { class: `spill st-${s.state}`, title: meta }, meta), h("span", { class: "muted small" }, s.kind)],
      cta: DECLARED[s.state].length ? Actions.buttons(ref, s.actions, DECLARED[s.state], { compact: true, reason: false, pane: s.pane ?? undefined, kind: s.kind, after: load }) : [],
    });
  }

  function goal(g) {
    const pct = g.progress.total ? Math.round((100 * g.progress.done) / g.progress.total) : 0;
    return h("section", { class: "goal", "data-id": g.id },
      h("div", { class: "ghead opens", "data-ref": `item:${g.id}`, title: "details", onclick: (e) => { if (!e.target.closest("button, a, input")) openDetails({ kind: "item", id: g.id }); } },
        h("h3", {}, h("span", { class: "gid" }, `#${g.id} `), g.title),
        h("span", { class: "gcount", title: `${g.progress.done} of ${g.progress.total} steps done${g.dropped ? `; ${g.dropped} dropped` : ""}` },
          `${g.progress.done} of ${g.progress.total} done${g.dropped ? ` · ${g.dropped} dropped` : ""}`),
        g.status === "done" ? h("span", { class: "spill st-done" }, "goal done") : null),
      h("div", { class: "gbar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": "100", "aria-valuenow": String(pct), "aria-label": `${g.title}: ${pct}% done` }, h("span", { style: `width:${pct}%` })),
      g.note ? h("p", { class: "gnote" }, g.note) : null,
      g.steps.length ? h("div", { class: "items" }, g.steps.map(step)) : h("p", { class: "muted small" }, `No steps yet: chaos item update <id> --parent ${g.id} --contributes "…"`));
  }

  function render() {
    if (!root) return;
    const ids = new Set(Filter.view("goals", data.goals).visible);
    const shown = data.goals.filter((g) => ids.has(g.id));
    const head = h("div", { class: "sect-head" }, h("h2", {}, "Focus ", h("span", { class: "muted" }, "your major asks, and the steps getting each one there")));
    const body = shown.length ? shown.map(goal)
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
    unmount() { clearInterval(timer); unsubscribe?.(); root = null; },
  };
})();
