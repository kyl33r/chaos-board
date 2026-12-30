// Your moves (moves.ts, docs/your-moves.md): the owner's next moves, numbered in their stored order, at the top of Focus
// and, scoped, on each goal. The server files, numbers and closes them (/api/moves, the same list as `chaos ask list`);
// this file only draws them. Each row: its number, its cost badge, what to type or press, Copy, its board button when
// it has one, and what it unblocks (the goal step it moves, "after #n"). Done and Drop are the owner's.
// A shared component: Moves.mount(el, { limit: 5, more: "link" }) draws it on any page (the Board page's band), loading
// it itself; Focus calls load() with its own poll and strip() inside its render.
(() => {
  const ago = (s) => (s < 5400 ? `${Math.max(1, Math.round(s / 60))}m` : s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`);
  const copy = (line) => navigator.clipboard?.writeText(line).then(() => toast("copied"), () => toast("couldn't copy", "err"));
  const COST_TITLE = { free: "costs nothing", paid: "spends money, up to its cap", irreversible: "can't be taken back", credential: "uses a login or a credential" };
  const WHERE_TITLE = { chat: "say it to the master, here in chat", terminal: "type it in a terminal of your own", board: "press its button on the board" };

  let data = null; // null until the first answer, so a page that shows a stand-in (the Board's glance) keeps it until then
  async function load() {
    try { data = await (await fetch("/api/moves")).json(); } catch { /* keep the last list */ }
    return data;
  }

  const badge = (m) => h("span", { class: `mvcost c-${m.cost}`, title: COST_TITLE[m.cost] ?? m.cost }, m.cost === "paid" && m.cap ? `paid ≤ ${m.cap}` : m.cost_word);
  const close = (kind, ids, after) => async () => {
    for (const id of ids) { const r = await op(kind, { id }, { refresh: false }); if (!r.ok) return; }
    toast(kind === "ask.done" ? "marked done" : "dropped");
    after?.();
  };

  /** The row's board button: its op when it has one, else Open on the item it came from. */
  function boardButton(m, after) {
    if (m.op) return h("button", { class: "primary", type: "button", "data-op": m.op, title: `runs ${m.op}`, onclick: async () => { const r = await op(m.op, m.op_args ?? {}); if (r.ok) { toast("done"); after?.(); } } }, "Do it");
    if (m.where === "board" && m.links.length) return h("button", { class: "primary", type: "button", "data-op": "show", title: "open it to decide", onclick: () => openDetails({ kind: "item", id: m.links[0] }) }, "Decide");
    return null;
  }

  /** Where the move lands: the goal step it unblocks (a link to it), else the goal. */
  function lands(m) {
    if (m.goal == null) return null;
    const href = m.step != null ? `/work/goals#g-${m.goal}-s${m.step}` : `/work/goals#g-${m.goal}`;
    return h("a", { class: "mvgoal", "data-op": "goals", href, title: m.closes_step ? "finishing this move finishes that step" : "the goal step this move unblocks" },
      m.step_n != null ? `step ${m.step_n}` : "goal", ` of ${m.goal_title ?? `#${m.goal}`}${m.closes_step ? " ✓" : ""}`);
  }

  function row(m, o) {
    const facts = [
      h("span", { class: `mvwhere w-${m.where}`, title: WHERE_TITLE[m.where] ?? "" }, m.where_word),
      m.unblocks || m.unblocks_n ? h("span", { title: `${m.unblocks_n} thing${m.unblocks_n === 1 ? "" : "s"} wait on it` }, `unblocks${m.unblocks_n > 1 ? ` ${m.unblocks_n}` : ""}${m.unblocks ? `: ${m.unblocks}` : m.unblocks_n === 1 ? " 1" : ""}`) : null,
      lands(m),
      m.after ? h("span", { class: "mvafter", title: "do that move first" }, `after #${m.after}`) : null,
      h("span", { class: "muted", title: `filed by ${m.by}` }, `${m.by} · ${ago(m.age_s)}`),
    ].filter(Boolean);
    const members = m.members.length ? h("ol", { class: "mvmembers", type: "a" }, ...m.members.map((x) => h("li", {},
      h("a", { class: "mvmtitle", "data-op": "ask.show", href: `/work/move/${x.id}`, title: "open this move" }, x.title !== x.text ? x.title : `move`), " ",
      h("code", { title: x.text }, x.text), " ",
      h("button", { type: "button", "data-op": "ui:copy-text", title: "copy it", onclick: () => copy(x.text) }, "Copy")))) : null;
    const owner = o.owner !== false;
    return h("li", { class: `mvrow${m.after ? " mvwait" : ""}`, value: String(m.n), "data-ids": m.ids.join(","), id: `move-${m.n}` },
      h("span", { class: "mvn", "aria-hidden": "true" }, String(m.n)),
      h("div", { class: "mvbody" },
        h("div", { class: "mvhead" }, badge(m), h("a", { class: "mvtitle", "data-op": "ask.show", href: `/work/move/${m.ids[0]}`, title: "open this move: why, evidence, what it unblocks" }, m.title)),
        !m.members.length && m.text !== m.title ? h("code", { class: "mvtext", title: m.text }, m.text) : null,
        members,
        h("div", { class: "mvfacts" }, ...facts.flatMap((f, i) => (i ? [h("span", { class: "muted" }, " · "), f] : [f])))),
      h("span", { class: "mvacts" },
        m.members.length ? null : h("button", { type: "button", "data-op": "ui:copy-text", title: `copy: ${m.text}`, onclick: () => copy(m.text) }, "Copy"),
        boardButton(m, o.after),
        owner ? h("button", { type: "button", "data-op": "ask.done", title: "mark it done (its detector usually does)", onclick: close("ask.done", m.ids, o.after) }, "Done") : null,
        owner ? h("button", { type: "button", class: "link", "data-op": "ask.drop", title: "it no longer stands", onclick: close("ask.drop", m.ids, o.after) }, "Drop") : null));
  }

  /**
   * The strip: an ordered list, numbered by the server (the numbers stay the same on every goal). goal: only that goal's
   * moves; limit: how many before "N more" (0 = all); more: "fold" (default, opens in place) or "link" (+N more → Focus).
   */
  function strip(o = {}) {
    const all = data?.moves ?? [];
    const ms = o.goal != null ? all.filter((m) => m.goal === o.goal || (o.steps && (m.links.some((x) => o.steps.has(x)) || o.steps.has(m.step)))) : all;
    if (o.goal != null && !ms.length) return null;
    const limit = o.limit ?? 0, top = limit ? ms.slice(0, limit) : ms, rest = ms.slice(top.length);
    const list = (xs) => h("ol", { class: "mvlist" }, ...xs.map((m) => row(m, o)));
    return h("section", { class: `moves${o.goal != null ? " mvscoped" : ""}`, "aria-label": "Your moves", id: o.goal != null ? `g-${o.goal}-moves` : "moves" },
      h("div", { class: "mvh" }, h(o.goal != null ? "h4" : "h3", {}, "Your moves"),
        h("span", { class: "muted small" }, o.goal != null ? `${ms.length} for this goal, same numbers` : !ms.length ? "nothing waits on you" : `${ms.length}, numbered in their stored order (placed by what each unblocks, then age)`),
        data?.done_today && o.goal == null ? h("span", { class: "chip" }, `${data.done_today} done today`) : null),
      ms.length ? list(top) : null,
      !rest.length ? null : o.more === "link"
        ? h("a", { class: "mvmore", "data-op": "goals", href: "/work/goals#moves", title: `#${rest[0].n}–#${rest[rest.length - 1].n} on Focus` }, `+${rest.length} more`)
        : h("details", { class: "mvrest" }, h("summary", {}, `${rest.length} more (#${rest[0].n}–#${rest[rest.length - 1].n})`), list(rest)));
  }

  /** Draw the strip into el on any page: loads the list, and again on reload(). */
  function mount(el, o = {}) {
    const draw = () => el.replaceChildren(...[strip({ ...o, after: () => reload() })].filter(Boolean));
    const reload = async () => { await load(); draw(); };
    reload();
    return { reload };
  }

  /** The open moves that unblock a step (its own, or one linking it), for the step's "move #n" badge. */
  const forStep = (id) => (data?.moves ?? []).filter((m) => m.step === id || m.links.includes(id));
  /** The open move an item is (its needs-you row filed as a move), or null: the Approvals rows link to it. */
  const forItem = (id) => (data?.moves ?? []).find((m) => m.links[0] === id && m.source === "needs") ?? (data?.moves ?? []).find((m) => m.links.includes(id)) ?? null;

  globalThis.Moves = { load, strip, mount, forStep, forItem, hasPage: true, get data() { return data; } }; // hasPage: each move has its page (public/pages/move.js), which the Board links to
})();
