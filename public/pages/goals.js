// Focus (page 2): the owner's major asks (items of kind goal) and how each step moves them forward.
// views.ts answers it (GET /api/goals, `chaos goals`): each goal's progress and its steps in order (done
// with evidence and date when done), numbered 1..N in the goal's declared order with the step it is on now marked, and
// its progress along that order (done of total, now, next). Your moves (public/moves.js) head the page, and each goal
// shows its own moves; a step a move unblocks wears that move's number. Each step says what it contributes. Steps are work items like any other: the shared Row, the shared status mark, and the shared
// filter ("steps" adapter: the Board's facts), so the status pills count and filter them as on the Board.
// The page's policy only shows done steps by default. Polls every 30 s. Two views (docs/work-items.md): List,
// one row per step under phase headers (the default with a tag filter), and Cards, one card per goal.
(() => {
  const POLL_MS = 30_000;
  const OPEN = ["approve", "trash", "submit", "open"];
  let root = null, timer = null, unsubscribe = null, data = { goals: [] }, loaded = false;
  let agents = null; // the ledger's rows in progress (/api/decisions/active): the head's Active agents chip
  let reviews = null; // what waits for the owner's review (/api/decisions/review): the head's chip and each goal's count
  // Each goal's Ledger (public/pages/ledger.js, the same component as the Approvals lane, scoped to the goal): its
  // <details> lives across renders, and the Ledger mounts while it is open.
  const ledgers = new Map(); // goal id → { el, body, sum, inst }
  let closing = null; // the "Close focus" panel open now: { goal, tag, preview, chosen: Map id → action, request? }
  let fromUrl = new URLSearchParams(location.search).get("close"); // ?close=<tag>[&request=N]: open that close once loaded
  const collapsed = new Set(); // phases the owner folded in the list view; kept across polls
  const opened = new Set(); // "N more" folds the owner opened; kept across polls
  const revealed = new Set(); // groups past the limit opened by a jump (pill, palette, #g-<id>)
  let active = null; // the current group: its pill highlights, and on a narrow screen it is the one tab shown
  let hashDone = false; // #g-<id> (or #g-<id>-s<step>) is honoured once, on the first load

  const day = (t) => new Date(t * 1000).toLocaleDateString([], { month: "short", day: "numeric" });

  async function load() {
    try { data = await (await fetch("/api/goals")).json(); loaded = true; } catch { toast("couldn't load the focus goals", "err"); }
    try { agents = await (await fetch("/api/decisions/active")).json(); } catch { agents = null; }
    try { reviews = await (await fetch("/api/decisions/review")).json(); } catch { reviews = null; }
    await Moves.load();
    if (fromUrl) {
      const tag = fromUrl, req = (data.requests ?? []).find((r) => r.tag === tag && String(r.id) === new URLSearchParams(location.search).get("request"));
      fromUrl = null;
      if (req) review(req); else return openTag(tag);
    }
    render();
  }

  // A step's small badges, each a plain word with a tooltip: its state, owner pane, risk, age, and its role.
  const age = (sec) => (sec < 5400 ? `${Math.max(1, Math.round(sec / 60))}m` : sec < 129_600 ? `${Math.round(sec / 3600)}h` : `${Math.round(sec / 86_400)}d`);
  function badges(s) {
    return [
      ...(s.state === "done" ? [] : Moves.forStep(s.id).map((m) => h("a", { class: "gbadge g-move", "data-op": "goals", href: `#move-${m.n}`, title: `your move #${m.n} unblocks it: ${m.title}`,
        onclick: (e) => { const el = document.getElementById(`move-${m.n}`); if (el) { e.preventDefault(); el.closest("details")?.setAttribute("open", ""); el.scrollIntoView({ block: "center" }); el.classList.add("jump-flash"); } } }, `your move #${m.n}`))),
      s.role === "gate" ? h("span", { class: "gbadge g-gate", title: "a gate step: the landing bar counts it" }, "gate") : null,
      s.role === "later" ? h("span", { class: "gbadge g-later", title: "a later-phase step: not on the landing bar" }, "later") : null,
      s.state !== "done" ? h("span", { class: "gbadge", title: s.pane ? `owner pane: ${s.pane}` : "no pane owns it" }, s.pane || "nobody") : null,
      s.risk ? h("span", { class: "gbadge g-risk", title: /^P\d$/.test(s.risk) ? `agent priority ${s.risk}: urgent` : `blocking: ${s.risk}` }, s.risk) : null,
      s.age_s != null && s.state !== "done" ? h("span", { class: "gbadge muted", title: `opened ${age(s.age_s)} ago` }, age(s.age_s)) : null,
    ];
  }

  function step(s, anchor, current = false) {
    const ref = { kind: "item", id: s.id, rev: s.revision };
    const word = s.state === "needs" ? "needs you" : s.state;
    const meta = s.state === "done" ? `done ${day(s.done_at)}${s.evidence ? ` · ${s.evidence}` : ""}` : s.pane && s.state !== "unowned" ? `${word} · ${s.pane}` : word;
    return Row({
      ref, report: s.last_report, projects: { item: s.id, pane: s.pane }, cls: `gstep s-${s.state}${current ? " current" : ""}`, attrs: { "data-id": s.id, ...(anchor ? { id: anchor } : {}), ...(current ? { "aria-current": "step" } : {}) },
      lead: [h("span", { class: "gsn", title: current ? `step ${s.n}: the step this goal is on now` : `step ${s.n} of the goal's order` }, String(s.n)), Actions.statusMark(s.state)],
      title: [h("span", { class: "muted" }, `#${s.id} `), s.link ? h("a", { "data-op": "open", href: s.link, target: "_blank", rel: "noreferrer" }, s.title) : s.title],
      brief: s.contributes ? h("span", { class: "gcontrib" }, s.contributes) : null,
      pills: [h("span", { class: `spill st-${s.state}`, title: meta }, meta), ...badges(s), h("span", { class: "muted small" }, s.kind)],
      cta: s.state === "done" ? [] : Actions.buttons(ref, s.actions, OPEN, { compact: true, reason: false, pane: s.pane ?? undefined, kind: s.kind, after: load }),
    });
  }

  // A task group (focus-groups.ts): its landing line and bar, its next 3 steps, the rest folded under "N more".
  const stepAnchor = (g, s) => `g-${g.id}-s${s.id}`;
  const needsIn = (g) => g.steps.filter((s) => s.needs_you && s.state !== "done").length;
  const toReview = (g) => reviews?.goals?.[g.id] ?? 0;
  /** The goal's Ledger section: folded until opened; opening it mounts the Ledger, in review mode while rows wait. */
  function ledgerFor(g) {
    let x = ledgers.get(g.id);
    if (!x) {
      const sum = h("summary", {}), body = h("div", { class: "gledgerbody" });
      const el = h("details", { class: "gledger", id: `g-${g.id}-ledger` }, sum, body);
      x = { el, body, sum, inst: null };
      el.addEventListener("toggle", () => {
        if (el.open && !x.inst) { x.inst = Ledger.create({ goal: g.id, review: toReview(g) > 0 }); x.inst.mount(body); }
        else if (!el.open && x.inst) { x.inst.unmount(); x.inst = null; body.replaceChildren(); }
      });
      ledgers.set(g.id, x);
    }
    const n = toReview(g);
    x.sum.replaceChildren(h("b", {}, "Ledger"), h("span", { class: "muted" }, " decisions and actions on this goal"), n ? h("span", { class: "chip hot gtoreview" }, ` ${n} to review`) : null);
    return x.el;
  }
  function openLedger(g) {
    const el = ledgerFor(g);
    el.open = true;
    el.scrollIntoView({ block: "start" });
  }
  // A goal's steps as one numbered list in its declared order: the steps before the one it is on now fold under "steps
  // 1–k done", the current step and the two after it show, the rest fold under "N more". Every step keeps its number.
  function stepsOf(g, shown) {
    const cur = g.order?.current?.id ?? null;
    let ci = shown.findIndex((s) => s.id === cur);
    if (ci < 0) ci = shown.findIndex((s) => s.state !== "done" && s.role !== "later");
    if (ci < 0) ci = shown.length;
    const before = shown.slice(0, ci), win = shown.slice(ci, ci + 3), after = shown.slice(ci + 3);
    const ol = (xs, cls = "") => h("ol", { class: `items gsteps${cls}` }, ...xs.map((s) => h("li", { value: String(s.n) }, step(s, stepAnchor(g, s), s.id === cur))));
    const range = (xs) => (xs.length === 1 ? `step ${xs[0].n}` : `steps ${xs[0].n}–${xs[xs.length - 1].n}`);
    const fold = (key, xs, label) => h("details", { class: "gmore-steps", open: opened.has(key), ontoggle: (e) => { if (e.target.open) opened.add(key); else opened.delete(key); } },
      h("summary", {}, label), ol(xs));
    const doneN = (xs) => xs.filter((s) => s.state === "done").length;
    return [
      before.length ? fold(`done:${g.id}`, before, [`${range(before)} `, h("span", { class: "muted" }, doneN(before) === before.length ? "done" : `(${doneN(before)} done)`)]) : null,
      win.length ? ol(win, " gnext") : null,
      after.length ? fold(`more:${g.id}`, after, [`${after.length} more: ${range(after)}`, h("span", { class: "muted" }, ` (${doneN(after)} done${after.some((s) => s.role === "later") ? `, ${after.filter((s) => s.role === "later").length} later` : ""})`)]) : null,
    ];
  }
  // The goal's progress along its order (public/goal-progress.js, shared with the pages that list goals).
  const orderOf = (g) => GoalProgress.orderOf(g);
  function goal(g, shown) {
    return h("section", { class: `goal${active === g.id ? " active" : ""}`, id: `g-${g.id}`, "data-id": g.id },
      h("div", { class: "ghead opens", "data-ref": `item:${g.id}`, title: "details", onclick: (e) => { if (!e.target.closest("button, a, input")) openDetails({ kind: "item", id: g.id }); } },
        h("h3", {}, g.rank ? h("span", { class: "grank", title: `group ${g.rank} in the Focus order` }, `${g.rank}. `) : null, h("span", { class: "gid" }, `#${g.id} `), g.title),
        g.why && g.status === "open" ? h("span", { class: "gbadge g-why", title: "why it ranks here: pinned, then blocking, then items waiting on its steps, then recent" }, g.why) : null,
        GoalProgress.text(g),
        g.landing?.gates ? h("span", { class: "gcount muted small", title: "gate steps done of all gate steps" }, g.landing.text) : null,
        g.status === "done" ? h("span", { class: "spill st-done" }, "goal done") : null,
        toReview(g) ? h("button", { class: "chip hot gtoreview", type: "button", "data-op": "decisions", title: "ledger rows on this goal you haven't reviewed: open its Ledger in review mode", onclick: () => openLedger(g) }, `${toReview(g)} to review`) : null,
        g.status === "open" && focusTag(g) ? h("button", { class: "fclose-btn", "data-op": "focus.close", onclick: () => openClose(g) }, "Close focus") : null),
      GoalProgress.bar(g),
      GoalProgress.now(g),
      summary(g),
      closing?.goal === g.id ? closePanel() : null,
      g.note ? h("p", { class: "gnote" }, g.note) : null,
      Moves.strip({ goal: g.id, steps: new Set(g.steps.map((s) => s.id)), limit: 3 }),
      !shown.length && g.steps.length ? h("p", { class: "muted small" }, "No step matches the filters.") : null,
      !g.steps.length ? h("p", { class: "muted small" }, `No steps yet: chaos step add ${g.id} "<step>" --gate`) : null,
      ...stepsOf(g, shown),
      ledgerFor(g));
  }

  // ---- group pills: one shortcut per visible group, sticky; the current group's pill follows the scroll ----
  const short = (t) => (t.length > 22 ? `${t.slice(0, 21)}…` : t);
  /** The pill's go-mode keys ("g 1"), or null past group 5 or when unbound. */
  const goKey = (i) => (i < 5 && Keymap.keyFor(`go.group${i + 1}`) && Keymap.keyFor("go.mode") ? Keymap.displayFor(`go.group${i + 1}`) : null);
  function pills(groups, hidden = []) {
    if (groups.length + hidden.length < 2) return null;
    // The groups past the limit: one "+N more" pill that opens their list (each is also in Ctrl+J).
    const more = hidden.length ? h("a", { class: "gpill gpmore", "data-op": "goals", href: "#g-more", title: hidden.map(([g]) => g.title).join(" · "),
      onclick: (e) => { e.preventDefault(); const d = root.querySelector("#g-more"); if (d) { d.open = true; Jump.go("g-more"); } } }, `+${hidden.length} more`) : null;
    return h("nav", { class: "gpills", "aria-label": "Task groups" }, ...groups.map(([g], i) => {
      const n = needsIn(g), land = orderOf(g);
      return h("a", { "data-op": "goals", class: `gpill${active === g.id ? " on" : ""}`, href: `#g-${g.id}`, "data-goal": g.id, ...(active === g.id ? { "aria-current": "true" } : {}),
        title: `${g.rank ? `${g.rank}. ` : ""}${g.title}: ${land.text}${n ? ` · ${n} need${n === 1 ? "s" : ""} you` : ""}${goKey(i) ? ` (keys ${goKey(i)})` : ""}`,
        onclick: (e) => { e.preventDefault(); jumpTo(g.id); } },
        goKey(i) ? h("kbd", { class: "gpkey" }, goKey(i)) : h("span", { class: "gpkey muted" }, `${g.rank ?? i + 1}.`), h("span", { class: "gpname" }, short(g.title)),
        n ? h("span", { class: "gpneeds", title: `${n} need${n === 1 ? "s" : ""} you` }, String(n)) : null,
        h("span", { class: "gpprog muted" }, `${land.done}/${land.total}`));
    }), more);
  }
  function jumpTo(id) {
    if (!data.goals.some((g) => g.id === id)) return;
    if (!visibleGroups().some(([g]) => g.id === id)) revealed.add(id); // a folded group: show it, then jump
    active = id;
    jumping = true;
    const settle = () => { if (!jumping) return; jumping = false; removeEventListener("scrollend", settle, true); spyMark?.(); };
    addEventListener("scrollend", settle, true);
    setTimeout(settle, 1500);
    render();
    Jump.go(`g-${id}`);
  }
  // The pills stick just under the sticky top bar (whatever its height now).
  function stickBelowBars() {
    const px = document.getElementById("top")?.offsetHeight ?? 0; // the sticky top bar, with the filter bar inside it
    root?.querySelector("section.goals")?.style.setProperty("--gp-top", `${Math.round(px)}px`);
  }
  // Scroll-spy: the current group is the last one whose top has passed a line just under the pills.
  let spyMark = null, jumping = false, spyFrame = 0;
  const onScroll = () => { if (!jumping && !spyFrame) spyFrame = requestAnimationFrame(() => { spyFrame = 0; spyMark?.(); }); };
  function watchScroll() {
    spyMark = () => {
      if (!root) return;
      const bar = root.querySelector(".gpills"), line = (bar ? bar.getBoundingClientRect().bottom : 0) + 60;
      const cards = [...root.querySelectorAll("section.goal")];
      const hit = cards.filter((el) => el.getBoundingClientRect().top <= line).pop() ?? cards[0];
      if (!hit) return;
      active = Number(hit.dataset.id);
      for (const p of root.querySelectorAll(".gpill[data-goal]")) { const on = Number(p.dataset.goal) === active; p.classList.toggle("on", on); if (on) p.setAttribute("aria-current", "true"); else p.removeAttribute("aria-current"); }
    };
  }


  // A goal's live counts (brief.ts goalSummary): worked out on every load, so they never go stale like a note.
  const summary = (g) => g.summary ? h("p", { class: "gsum", title: "open steps (with its phases' items), needs-you by pane, runs in flight" }, g.summary.text) : null;

  // Who is waiting on whom: every needs-you item grouped by pane, each with its exact line, so the owner
  // clears a whole pane in one visit.
  // All projects (projects.ts): one line per project in the scope, the owner's overview across domains. A line's
  // name narrows every page to it.
  const tokens = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n));
  function projectsBlock() {
    const sel = Projects.scope(), ps = Projects.list().filter((p) => !sel.length || sel.includes(p.id));
    if (!ps.length) return null;
    const cell = (n, word, hot) => h("span", { class: `gpn${n ? "" : " muted"}${hot && n ? " hot" : ""}` }, h("b", {}, String(n)), ` ${word}`);
    return h("section", { class: "gprojects", "aria-label": "All projects" },
      h("div", { class: "gphead" }, h("b", {}, sel.length ? "Projects in scope" : "All projects"), h("span", { class: "muted" }, " next · needs you · blocking · agents moving · runs · tokens today")),
      ...ps.map((p) => h("div", { class: "gprow", style: `--pc:${p.color}` },
        h("button", { "data-op": "ui:filter", class: "gpname", title: sel.length === 1 ? "back to every project" : `only ${p.title}`, onclick: () => Projects.pick(sel.length === 1 && sel[0] === p.id ? [] : [p.id]) }, h("i", { class: "sdot" }), p.title),
        h("span", { class: "gpnext" }, p.next ? h("a", { "data-op": "show", href: p.next.id != null ? `/item/${p.next.id}` : "/needs", onclick: (e) => { if (p.next.id == null) return; e.preventDefault(); openDetails({ kind: "item", id: p.next.id }); } }, p.next.id != null ? `#${p.next.id} ` : "", p.next.title) : h("span", { class: "muted" }, "nothing waits on you")),
        cell(p.needs, "need you"), cell(p.blocking, "blocking", true), cell(p.agents, "moving"), cell(p.runs, "runs"),
        h("span", { class: "gpn muted", title: "weighted tokens, last 24 h, by the project's panes" }, tokens(p.tokens_today)))));
  }

  function waitingBlock() {
    const w = (data.waiting ?? []).map((p) => ({ ...p, items: p.items.filter((i) => Projects.inScope({ item: i.id, pane: p.pane })) })).filter((p) => p.items.length);
    if (!w.length) return null;
    const n = w.reduce((k, p) => k + p.items.length, 0);
    return h("details", { class: "gwaiting", open: true },
      h("summary", {}, h("b", {}, `Waiting on you: ${n}`), h("span", { class: "muted" }, ` in ${w.length} pane${w.length === 1 ? "" : "s"}`)),
      ...w.map((p) => h("div", { class: "gwpane" },
        h("div", { class: "gwhead" }, h("b", {}, p.pane ?? "no pane"), h("span", { class: "muted" }, ` ${p.items.length}`)),
        ...p.items.map((i) => h("div", { class: "gwitem opens", "data-ref": `item:${i.id}`, title: i.title, onclick: (e) => { if (!e.target.closest("button, a, input")) openDetails({ kind: "item", id: i.id }); } },
          h("span", { class: "gid" }, `#${i.id} `), h("code", {}, i.line), " ", Projects.badgeFor({ item: i.id, pane: p.pane }))))));
  }

  // ---- Close focus (focus-close.ts): the preview with every row's action already chosen; the owner changes
  // only the rows they disagree with, then one click applies. Nothing changes until Apply.
  // A goal's focus tag: the filter's tag when it carries it; else the tag that has phases (launch over web,
  // when other goals carry launch-p1…); else its first tag without a phase.
  function focusTag(g) {
    const tags = g.tags ?? [];
    const f = filterTags().find((t) => tags.includes(t));
    if (f) return f;
    const phased = (t) => data.goals.some((o) => (o.tags ?? []).some((x) => x.toLowerCase().startsWith(`${t.toLowerCase()}-p`) && /-p\d+$/i.test(x)));
    return tags.find((t) => !/-p\d+$/i.test(t) && phased(t)) ?? tags.find((t) => !/-p\d+$/i.test(t)) ?? tags[0] ?? null;
  }
  const ACTS = ["carry", "park", "close", "keep"];
  async function openClose(g) {
    const tag = focusTag(g);
    const r = await op("focus.close", { tag }, { refresh: false });
    if (!r.ok) return;
    closing = { goal: g.id, tag, preview: r.result.preview, chosen: new Map() };
    render();
  }
  // A fresh preview with no goal card under it (a request was out of date): shown with the requests.
  async function openTag(tag) {
    const r = await op("focus.close", { tag }, { refresh: false });
    if (r.ok) closing = { goal: null, tag, preview: r.result.preview, chosen: new Map() };
    render();
  }
  // An agent's request, its frozen preview opened for review: the caller's rows show as theirs.
  function review(req) { closing = { goal: null, tag: req.tag, preview: req.preview, chosen: new Map(), request: req.id }; render(); }
  function closePanel() {
    const p = closing.preview;
    const yours = [...closing.chosen].filter(([id, a]) => p.rows.find((r) => r.id === id)?.action !== a);
    const actOf = (r) => closing.chosen.get(r.id) ?? r.action;
    const row = (r) => {
      const mine = actOf(r) !== r.action;
      const sel = h("select", { "data-op": "focus.close", "aria-label": `#${r.id} action`, onchange: (e) => { closing.chosen.set(r.id, e.target.value); render(); } },
        ACTS.filter((a) => a !== "carry" || p.target).map((a) => h("option", { value: a }, a === "carry" ? `carry → ${p.target.title}` : a === "keep" && r.also.length ? `keep (also #${r.also.join(" #")})` : a)));
      sel.value = actOf(r); // the chosen action shows as the selection: the default, the caller's, or yours
      return h("div", { class: `fcrow${mine ? " yours" : ""}` }, h("span", { class: "gid" }, `#${r.id}`), sel,
        h("span", { class: "fcchoice muted small" }, mine ? "yours" : r.choice === "yours" && closing.request ? "caller's" : "default"), h("span", { class: "muted small" }, `${r.age_d}d`),
        h("span", { class: "fctitle" }, r.title, r.blocks.length ? h("span", { class: "muted small" }, ` · blocks #${r.blocks.join(" #")}`) : r.for ? h("span", { class: "muted small" }, ` · for: ${r.for}`) : null));
    };
    const groups = [["Needs you", p.rows.filter((r) => r.needs_you)], ["By pane", p.rows.filter((r) => !r.needs_you && r.owner)], ["No owner", p.rows.filter((r) => !r.needs_you && !r.owner)]];
    const blocked = p.runs.running.length > 0;
    const list = (ids) => ids.join(",");
    const apply = async () => {
      // A request reviewed without a change applies as asked; else every row that isn't its default is sent.
      const asAsked = closing.request && !yours.length;
      const args = asAsked ? { tag: closing.tag, request: closing.request, apply: true } : { tag: closing.tag, apply: true };
      const explicit = p.rows.filter((r) => actOf(r) !== r.action || r.choice !== "default");
      if (!asAsked) for (const a of ACTS) { const ids = explicit.filter((r) => actOf(r) === a).map((r) => r.id); if (ids.length) args[a] = list(ids); }
      const r = await op("focus.close", args);
      if (!r.ok) { if (asAsked && r.code === "conflict") openTag(closing.tag); return; }
      toast(r.result.applied.summary);
      closing = null;
      load();
    };
    return h("div", { class: "fclose" },
      h("p", {}, h("b", {}, `Close focus "${p.title}"`), h("span", { class: "muted" }, ` · every row has its action chosen; change only what you disagree with. ${p.done} done items stay done.`)),
      p.runs.running.map((x) => h("p", { class: "fcwarn" }, `Run ${x.id} on #${x.item} is running (${x.label}): it blocks the close.`)),
      p.runs.stale.map((x) => h("p", { class: "muted small" }, `Stale run ${x.id} on #${x.item} (${x.label}): a warning only.`)),
      ...groups.filter(([, rs]) => rs.length).map(([name, rs]) => h("div", { class: "fcgroup" }, h("div", { class: "fcghead" }, `${name} (${rs.length})`), rs.map(row))),
      h("p", { class: "muted small" }, `Goals closed with it: ${p.goals.map((g) => `#${g}`).join(" ")}`),
      h("div", { class: "fcbar" },
        h("button", { class: "primary", "data-op": "focus.close", disabled: blocked ? "" : null, onclick: apply }, yours.length ? `Apply (${yours.length} yours)` : closing.request ? "Apply as asked" : "Apply defaults"),
        h("button", { "data-op": "focus.close", onclick: () => { closing = null; render(); } }, "Cancel")));
  }
  // Agents' close requests (focus close request): one row each, applied by the owner here or on Approvals.
  const requestLines = () => {
    const reqs = data.requests ?? [];
    if (!reqs.length && !(closing && closing.goal === null)) return null;
    return h("div", { class: "freqs" }, reqs.map((q) => h("div", { class: "freq" },
      h("p", {}, h("b", {}, `Close ${q.title}: ${q.items} items, defaults pre-selected`),
        h("span", { class: "muted" }, ` · ${q.by} asks: ${q.reason}${q.expired ? " · expired: Apply shows a fresh preview" : ""}`), " ",
        h("button", { class: "primary", "data-op": "focus.close", onclick: async () => {
          const r = await op("focus.close", { tag: q.tag, request: q.id, apply: true });
          if (r.ok) { toast(r.result.applied.summary); closing = null; load(); } else if (r.code === "conflict") openTag(q.tag);
        } }, "Apply defaults"), " ",
        h("button", { "data-op": "focus.close", onclick: () => review(q) }, "Review")),
      closing?.request === q.id ? closePanel() : null)),
      closing && closing.goal === null && !closing.request ? closePanel() : null);
  };
  // Closed focuses: one line each, reopenable.
  const closedLines = () => (data.closed ?? []).length ? h("div", { class: "fclosed" }, data.closed.map((c) =>
    h("p", { class: "muted" }, c.summary, " ", h("button", { class: "link", "data-op": "focus.reopen", onclick: async () => { const r = await op("focus.reopen", { tag: c.tag }); if (r.ok) { toast(r.result.compact.split("\n")[0]); load(); } } }, "Reopen")))) : null;

  // The view: "list" (one row per step, under phase headers) or "cards" (one card per goal). ?view= wins;
  // with no ?view=, a tag filter opens the list and no tag filter opens the cards.
  const urlView = () => { const v = new URLSearchParams(location.search).get("view"); return v === "list" || v === "cards" ? v : null; };
  // The tags the filter keeps, read from its serialized query (pages never read the filter's state).
  const filterTags = () => [...Filter.query().matchAll(/(?:^|\s)tag:([^\s]+)/g)].flatMap((m) => m[1].split(","));
  const viewNow = () => urlView() ?? (filterTags().length ? "list" : "cards");
  function setView(v) {
    const u = new URL(location.href);
    u.searchParams.set("view", v);
    history.replaceState(history.state, "", u);
    render();
  }

  // A step's phase: its tag "<filter tag>-p<N>" (launch-p1 under tag:launch), or any "<tag>-p<N>" when no tag is set.
  function phaseOf(tags, bases) {
    for (const t of tags ?? []) {
      const m = /^(.+)-p(\d+)$/.exec(t);
      if (m && (!bases.length || bases.includes(m[1]))) return Number(m[2]);
    }
    return null;
  }

  function listRow(s, phase) {
    const row = step(s);
    const chips = h("span", { class: "fchips" },
      phase != null ? h("span", { class: "fphase" }, `P${phase}`) : null,
      h("span", { class: "fstepn muted small", title: `step ${s.n} of ${s.goal_title}` }, `step ${s.n} of #${s.goal_id}`),
      s.needs_you && s.state !== "done" ? h("span", { class: "fneeds" }, "needs you") : null,
      h("span", { class: "fowner muted small" }, s.owner_pane || s.claimed_by || "no owner"));
    row.classList.add("frow");
    row.querySelector(".pills").prepend(chips);
    return row;
  }

  function listBody(visibleIds) {
    const bases = filterTags();
    const seen = new Set(), steps = [];
    for (const g of data.goals) for (const s of g.steps) if (visibleIds.has(s.id) && !seen.has(s.id)) { seen.add(s.id); steps.push(s); }
    const groups = new Map();
    for (const s of steps) { const p = phaseOf(s.tags, bases); if (!groups.has(p)) groups.set(p, []); groups.get(p).push(s); }
    const order = [...groups.keys()].sort((a, b) => (a == null) - (b == null) || a - b);
    // The goals that carry the tag but no phase (an umbrella goal) give the list its intro line.
    const intro = data.goals.filter((g) => g.status !== "done" && bases.length && bases.every((t) => g.tags?.includes(t)) && phaseOf(g.tags, bases) == null);
    const headGoal = (p) => data.goals.find((g) => phaseOf(g.tags, bases) === p);
    return [
      ...intro.map((g) => h("div", { class: "fintro opens", "data-ref": `item:${g.id}`, onclick: (e) => { if (!e.target.closest("button, a, input, select, .fclose")) openDetails({ kind: "item", id: g.id }); } },
        h("h3", {}, h("span", { class: "gid" }, `#${g.id} `), g.title,
          focusTag(g) ? h("button", { class: "fclose-btn", "data-op": "focus.close", onclick: () => openClose(g) }, "Close focus") : null),
        summary(g), closing?.goal === g.id ? closePanel() : null, g.note ? h("p", { class: "gnote" }, g.note) : null)),
      ...order.map((p) => {
        const rows = groups.get(p).slice().sort((a, b) => a.goal_id - b.goal_id || a.n - b.n); // each goal's steps in its declared order
        const g = headGoal(p);
        const done = rows.filter((s) => s.state === "done").length;
        const key = p == null ? "" : String(p);
        return h("details", { class: "fphase-group", open: !collapsed.has(key), "data-phase": key, ontoggle: (e) => { if (e.target.open) collapsed.delete(key); else collapsed.add(key); } },
          h("summary", { class: "fphase-head" },
            h("b", {}, p == null ? "Other steps" : `P${p}`),
            g ? h("span", {}, ` · ${g.title.replace(/^.*?P\d+:\s*/, "")} `, h("span", { class: "gid" }, `#${g.id}`)) : null,
            h("span", { class: "gcount" }, ` ${done} of ${rows.length} done`)),
          g?.note ? h("p", { class: "gnote" }, g.note) : null,
          h("div", { class: "items" }, rows.map((s) => listRow(s, p))));
      }),
    ];
  }

  // The groups the filter leaves (a goal shows while any of its steps does, or while it has none yet), in rank order.
  function shownGroups() {
    const ids = new Set(Filter.view("steps", data.goals.flatMap((g) => g.steps)).visible);
    return data.goals.map((g) => [g, g.steps.filter((s) => ids.has(s.id))]).filter(([g, st]) => st.length || (!g.steps.length && Projects.inScope({ item: g.id })));
  }
  const allGroups = () => new URLSearchParams(location.search).get("groups") === "all";
  // At most focus.limit open groups (default 5; board focus limit N), plus any a jump opened; ?groups=all shows every one.
  function visibleGroups(shown = shownGroups()) {
    if (allGroups()) return shown;
    const limit = data.limit ?? 5;
    const open = shown.filter(([g]) => g.status === "open");
    return open.filter(([g], i) => i < limit || revealed.has(g.id));
  }
  function moreGroups(hidden) {
    if (!hidden.length) return null;
    const url = new URL(location.href);
    url.searchParams.set("groups", "all");
    url.hash = "";
    return h("details", { class: "gmore", id: "g-more" },
      h("summary", {}, h("b", {}, `${hidden.length} more group${hidden.length === 1 ? "" : "s"}`), " ", h("a", { "data-op": "goals", href: url.pathname + url.search, onclick: (e) => { e.preventDefault(); history.replaceState(history.state, "", url.pathname + url.search); render(); } }, "Full list →")),
      h("div", { class: "gmore-list" }, hidden.map(([g]) => h("div", { class: "gmore-row" },
        h("a", { "data-op": "goals", href: `#g-${g.id}`, onclick: (e) => { e.preventDefault(); jumpTo(g.id); } }, h("span", { class: "gid" }, `#${g.id} `), g.title),
        h("span", { class: "muted small" }, ` ${orderOf(g).text}${g.status === "done" ? " · done" : ""}`)))));
  }
  // #g-<id>[-s<step>] in the URL: open that group (even past the limit) and scroll to it.
  function restoreHash() {
    const m = /^#g-(\d+)(?:-s\d+|-ledger)?$/.exec(location.hash);
    if (!m) return;
    const id = Number(m[1]);
    if (!data.goals.some((g) => g.id === id)) return;
    if (!visibleGroups().some(([g]) => g.id === id)) revealed.add(id);
    active = id;
    render();
    const el = document.getElementById(location.hash.slice(1)) ?? document.getElementById(`g-${id}`);
    el?.scrollIntoView({ block: "start" });
    el?.classList.add("jump-flash");
    if (location.hash.endsWith("-ledger")) { const g = data.goals.find((x) => x.id === id); if (g) openLedger(g); }
  }
  // Go mode (public/gomode.js): g then 1–5 jumps to group N, in pill order.
  const goTargets = () => (root && viewNow() === "cards" ? visibleGroups().slice(0, 5).map(([g]) => ({ label: g.title, run: () => jumpTo(g.id) })) : []);
  const narrow = typeof matchMedia === "function" ? matchMedia("(max-width: 640px)") : null;
  // The palette's targets on this page: each group, its next 3 steps, the other sections, the folded groups.
  function jumpTargets() {
    const shown = shownGroups(), vis = visibleGroups(shown);
    const out = [];
    for (const [g, st] of vis) {
      out.push({ label: g.title, anchor: () => jumpTo(g.id), group: "Task group", badge: orderOf(g).text });
      const cur = st.findIndex((s) => s.id === g.order?.current?.id);
      for (const s of cur < 0 ? [] : st.slice(cur, cur + 3)) out.push({ label: `step ${s.n}: #${s.id} ${s.title}`, anchor: () => { jumpTo(g.id); Jump.go(stepAnchor(g, s)); }, group: g.title, badge: s.state === "needs" ? "needs you" : s.state });
    }
    if (root?.querySelector(".gwaiting")) out.push({ label: "Waiting on you", anchor: () => root.querySelector(".gwaiting").scrollIntoView({ behavior: "smooth" }), group: "Section" });
    if (root?.querySelector("#moves")) out.push({ label: "Your moves", anchor: () => root.querySelector("#moves").scrollIntoView({ behavior: "smooth" }), group: "Section" });
    for (const [g] of shown.filter(([g]) => !vis.some(([x]) => x.id === g.id))) out.push({ label: g.title, anchor: () => jumpTo(g.id), group: "More groups", badge: orderOf(g).text });
    return out;
  }

  function render() {
    if (!root) return;
    // The filter applies to the steps (the same facts and status pills as the Board); a goal shows while
    // any of its steps does, or while it has none yet.
    const shown = shownGroups();
    const view = viewNow();
    const groups = visibleGroups(shown), hidden = shown.filter(([g]) => !groups.some(([x]) => x.id === g.id));
    if (active == null || !groups.some(([g]) => g.id === active)) active = groups[0]?.[0].id ?? null;
    const ids = new Set(Filter.view("steps", data.goals.flatMap((g) => g.steps)).visible);
    const toggle = h("span", { class: "fview" }, ["list", "cards"].map((v) =>
      h("button", { "data-op": "goals", class: v === view ? "on" : "", "data-view": v, "aria-pressed": String(v === view), onclick: () => setView(v) }, v === "list" ? "List" : "Cards")));
    // Background agents at work (docs/decisions.md, "Agent activity"): their count, the stale ones hot; opens the strip.
    const agentChip = agents ? h("a", { "data-op": "decisions", class: `chip fagents${agents.stale ? " hot" : ""}`, href: "/approvals#ledger-active",
      title: agents.count ? `${agents.count} ledger row${agents.count === 1 ? "" : "s"} in progress${agents.stale ? `, ${agents.stale} over ${agents.stale_h} h` : ""}` : "no agent has a row in progress" },
      `${agents.count} agent${agents.count === 1 ? "" : "s"} active${agents.stale ? ` · ${agents.stale} stale` : ""}`) : null;
    // The ledger rows waiting for the owner's review (docs/decisions.md, "Review"): opens the review on Approvals.
    const reviewChip = reviews ? h("a", { "data-op": "decisions", class: `chip freview${reviews.count ? " hot" : ""}`, href: "/approvals?review=1#ledger",
      title: reviews.last ? `last reviewed ${new Date(reviews.last.at * 1000).toLocaleString()} (D${reviews.last.id}), ${reviews.new_since} new since` : "never reviewed" },
      `${reviews.count} decision${reviews.count === 1 ? "" : "s"} to review`) : null;
    const head = h("div", { class: "sect-head" }, h("h2", {}, "Focus ", h("span", { class: "muted" }, "your major asks, and the steps getting each one there")), agentChip, reviewChip, toggle);
    const empty = h("div", { class: "muted pad gempty" }, !loaded ? "Loading…" : data.goals.length ? "Nothing matches the filters." :
      h("p", {}, "No goals yet. Make one: ", h("code", {}, 'chaos item add Work "Ship the beta" --kind goal'), ", then attach its steps: ", h("code", {}, 'chaos item update <id> --parent <goal> --contributes "what it adds"')));
    const body = !shown.length ? empty : view === "list" ? listBody(ids) : [pills(groups, hidden), ...groups.map(([g, st]) => goal(g, st)), moreGroups(hidden)];
    root.replaceChildren(h("section", { class: `goals view-${view}${narrow?.matches && view === "cards" ? " tabs" : ""}` }, head, loaded ? Moves.strip({ limit: 8, after: load }) : null, projectsBlock(), waitingBlock(), requestLines(), ...[].concat(body), closedLines()));
    if (view === "cards") { stickBelowBars(); watchScroll(); }
    if (loaded && !hashDone) { hashDone = true; restoreHash(); }
  }

  globalThis.Jump?.register("goals", jumpTargets);
  globalThis.GoMode?.register("goals", goTargets);
  (globalThis.Pages ??= {}).goals = {
    mount(el) {
      root = el;
      narrow?.addEventListener?.("change", render);
      addEventListener("resize", stickBelowBars);
      addEventListener("scroll", onScroll, true);
      render();
      load();
      timer = setInterval(load, POLL_MS);
      unsubscribe = Filter.subscribe("goals", render);
    },
    reload: () => load(),
    unmount() { clearInterval(timer); unsubscribe?.(); for (const x of ledgers.values()) x.inst?.unmount(); ledgers.clear(); removeEventListener("resize", stickBelowBars); removeEventListener("scroll", onScroll, true); narrow?.removeEventListener?.("change", render); root = null; },
  };
})();
