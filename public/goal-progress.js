// A goal's progress along its numbered steps (views.ts orderOf, /api/goals `order`), as one shared component: Focus draws
// it on every goal, and any page that lists goals reuses it. GoalProgress.text(g): "4 of 9 steps done · now: step 5 ·
// then: step 6"; .bar(g): the bar; .now(g): "Now: step 5 <title> · then step 6: <title>"; .parts(g): all three.
(() => {
  /** The goal's order, or a done-of-total fallback for a goal read from an older board. */
  const orderOf = (g) => g.order ?? { done: g.progress?.done ?? 0, total: g.progress?.total ?? 0, text: `${g.progress?.done ?? 0} of ${g.progress?.total ?? 0} done`, current: null, next: null };
  const text = (g) => h("span", { class: "gcount", title: "steps done of all steps in the goal's order (later steps don't count); now: the first one not done" }, orderOf(g).text);
  function bar(g) {
    const o = orderOf(g), pct = o.total ? Math.round((100 * o.done) / o.total) : 0;
    return h("div", { class: "gbar", role: "progressbar", "aria-valuemin": "0", "aria-valuemax": String(o.total), "aria-valuenow": String(o.done), "aria-label": `${g.title}: ${o.text}` }, h("span", { style: `width:${pct}%` }));
  }
  function now(g) {
    const o = orderOf(g), c = o.current;
    return c ? h("p", { class: "gnow" }, h("b", {}, `Now: step ${c.n}`), ` ${c.title}`, o.next ? h("span", { class: "muted" }, ` · then step ${o.next.n}: ${o.next.title}`) : null) : null;
  }
  globalThis.GoalProgress = { orderOf, text, bar, now, parts: (g) => [text(g), bar(g), now(g)] };
})();
