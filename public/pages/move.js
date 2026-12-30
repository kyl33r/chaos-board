// A move's page (/work/move/<id>, docs/your-moves.md "The move page"): everything about one of Your moves, top to
// bottom: the exact line (Copy, its board button, Done, Drop, its number), WHY in plain words, the cost, what it
// unblocks (the goal step as step N of M, the items and agents waiting), the evidence (each PR and MR live, the ledger
// rows with recommended and chosen, the docs it cites read inline, the attachments), its done-detector now, and its
// history. The server answers it all (GET /api/moves/<id>, the same as `chaos ask show <id> --live`); this file draws.
(() => {
  let root = null, data = null, id = null, brief = null;
  const day = (t) => new Date(t * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
  const copy = (line) => navigator.clipboard?.writeText(line).then(() => toast("copied"), () => toast("couldn't copy", "err"));
  const STATE_CLASS = { open: "s-open", draft: "s-draft", merged: "s-merged", closed: "s-closed", unknown: "s-unknown" };

  // The board's own record first (fast), then again with each PR and MR read live from its forge (gh, glab: seconds).
  async function load() {
    id = Number((/^\/work\/move\/(\d+)/.exec(location.pathname) ?? [])[1]);
    await Moves.load(); // the owner session (Approve counts only with it) and the numbers
    loadPanes();
    fetch(`/api/moves/${id}/brief`).then((r) => r.json()).then((b) => { brief = b; render(); }).catch(() => {});
    for (const live of [false, true]) {
      try {
        const r = await fetch(`/api/moves/${id}${live ? "" : "?live=0"}`);
        const j = await r.json();
        data = r.ok ? { ...j, live } : { error: j.error?.message ?? "couldn't read this move" };
      } catch { if (!data) data = { error: "couldn't read this move" }; }
      render();
      if (data?.error || !root) return;
    }
  }

  const sect = (title, ...body) => h("section", { class: "mvp-sect" }, h("h3", {}, title), ...body.flat().filter(Boolean));
  const itemLink = (i) => h("a", { "data-op": "show", href: `/work/item/${i.id}`, title: "open the item's page" }, `#${i.id} ${i.title}`);
  const ledgerLink = (d, label) => h("a", { "data-op": "decisions", href: `/approvals?d=${d}#ledger`, title: "open this ledger row" }, label ?? `D${d}`);

  // The breadcrumb: Focus › Your moves › 3. Title. The shell's crumb bar shows it when the page has one (it reads the
  // route there too); else it sits on the page.
  function crumbs(d) {
    const trail = Route.crumbs({ view: "move", params: { id } }, { move: d.n ? `${d.n}. ${d.title}` : d.title });
    const bar = document.getElementById("crumbs");
    const parts = trail.flatMap((c, k) => [
      k ? h("span", { class: "crsep", "aria-hidden": "true" }, "›") : null,
      k === trail.length - 1 ? h("span", { class: "crhere", "aria-current": "page" }, c.label) : h("a", { "data-op": "goals", href: Route.href(c.view, c.params) }, c.label),
    ].filter(Boolean));
    if (bar && !bar.closest("main")) { bar.hidden = false; bar.replaceChildren(...parts); return null; }
    return h("nav", { class: "crumbs mvp-crumbs", "aria-label": "Breadcrumb" }, ...trail.flatMap((c, k) => [
      k ? h("span", { class: "crsep", "aria-hidden": "true" }, "›") : null,
      k === trail.length - 1 ? h("span", { class: "crhere", "aria-current": "page" }, c.label) : h("a", { "data-op": "goals", href: Route.href(c.view, c.params) }, c.label),
    ].filter(Boolean)));
  }

  // (1) The line: what to type or press, and the owner's buttons.
  // (1) The line and every action on it: the primary one by type (Approve, Approve with a cap, Open in terminal), then Reject,
  // Hold and Ask why (Moves.act: the owner's page session only), then Copy, Done, Drop and renumber.
  function line(d) {
    const run = async (name, args, done) => { const r = await op(name, args, { refresh: false }); if (r.ok) { toast(done); load(); } };
    const own = async (action, body) => { if ((await Moves.act(id, action, body)).ok) load(); };
    const open = d.status === "open", owner = Moves.isOwner();
    const NO = "your owner session starts in your terminal: chaos owner login";
    const dis = owner ? {} : { disabled: "", title: NO };
    const place = h("input", { type: "number", min: "1", value: String(d.n ?? 1), class: "mvp-to", "data-op": "ask.move", "aria-label": "move it to number" });
    const why = h("input", { type: "text", class: "mvp-why-in", placeholder: "reason or question (optional for Reject and Hold)", "data-op": "ui:move-act", "aria-label": "reason or question" });
    const capIn = d.type === "paid" ? h("input", { type: "number", min: "0", step: "0.01", class: "mvp-cap", value: String((/\d+(?:\.\d+)?/.exec(d.cost.cap ?? "") ?? [""])[0]), "data-op": "ui:move-act", "aria-label": "cap in dollars", title: "lower it if you like; above the move's own cap needs a second confirm" }) : null;
    const primary = d.state === "approved" ? h("span", { class: "mvp-state s-approved" }, `Approved · waiting for the agent (${d.state_why})`)
      : d.type === "terminal" ? h("a", { class: "btn primary", "data-op": "ask.show", href: "#terminal", title: "its lines as a script for your own terminal" }, "Open in terminal")
      : d.type === "paid" ? h("span", { class: "mvp-capbox" }, "cap $", capIn, h("button", { type: "button", class: "primary", "data-op": "ui:move-act", ...dis, onclick: () => own("approve", { cap: Number(capIn.value) }) }, "Approve with cap"))
      : h("button", { type: "button", class: "primary", "data-op": "ui:move-act", ...dis, title: owner ? "approve: the filing agent hears it, checks it (chaos approval check --move) and acts" : NO, onclick: () => own("approve") }, "Approve");
    return h("section", { class: "mvp-sect mvp-line" },
      h("div", { class: "mvp-where muted small" }, d.where === "board" ? "press on the board" : d.where === "terminal" ? "type in a terminal of your own" : "say it to the master, here in chat",
        d.type === "terminal" ? " · terminal only: publishing, logins, secrets and lines you type yourself are never approved from the page" : ""),
      d.fold ? h("ol", { class: "mvp-fold", type: "a" }, ...d.fold.members.map((m) => h("li", {}, h("a", { "data-op": "goals", href: `/work/move/${m.id}` }, m.title), " ", h("code", {}, m.text), " ",
        h("button", { type: "button", "data-op": "ui:copy-text", onclick: () => copy(m.text) }, "Copy")))) : null,
      h("div", { class: "mvp-cmd" }, h("code", { class: "mvp-text" }, d.text),
        h("button", { type: "button", "data-op": "ask.brief", title: "the agent brief: decision, what to do, why, how to verify, the rules, the check line", onclick: () => Moves.copyBrief(id) }, "Copy brief"),
        h("button", { type: "button", "data-op": "ask.brief", title: "the brief as markdown", onclick: () => Moves.copyBrief(id, true) }, "Copy as markdown"),
        d.type === "terminal" ? h("button", { type: "button", "data-op": "ui:copy-text", title: "copy the command line", onclick: () => copy(d.text) }, "Copy command") : null,
        d.op ? h("button", { type: "button", "data-op": d.op, title: `runs ${d.op}`, onclick: () => run(d.op, d.op_args ?? {}, "done") }, "Do it")
          : d.where === "board" && d.unblocks.items[0] ? h("a", { class: "btn", "data-op": "show", href: `/work/item/${d.unblocks.items[0].id}` }, "Decide on its item") : null),
      open ? [
        h("div", { class: "mvp-acts" }, primary,
          d.type === "terminal" ? null : h("button", { type: "button", "data-op": "ui:move-act", ...dis, onclick: () => own("reject", { reason: why.value }) }, "Reject"),
          d.type === "terminal" ? null : h("button", { type: "button", "data-op": "ui:move-act", ...dis, onclick: () => own("hold", { reason: why.value }) }, "Hold"),
          h("button", { type: "button", "data-op": "ui:move-act", ...dis, onclick: () => (why.value.trim() ? own("ask", { question: why.value }) : toast("type the question first", "err")) }, "Ask why"),
          why),
        delivery(d),
        owner ? null : h("p", { class: "mvp-nosession small" }, "Approve, Reject, Hold and Ask count only from your owner session. In your terminal: ", h("code", {}, "chaos owner login")),
        d.state && d.state !== "approved" ? h("p", { class: `mvp-state s-${d.state}` }, `${Moves.STATE_WORD[d.state] ?? d.state}${d.state_why ? `: ${d.state_why}` : ""}`) : null,
        h("div", { class: "mvp-owner muted small" },
          h("button", { type: "button", "data-op": "ask.done", title: "mark it done (its detector usually does)", onclick: () => run("ask.done", { id }, "marked done") }, "Done"),
          h("button", { type: "button", "data-op": "ask.drop", title: "it no longer stands", onclick: () => run("ask.drop", { id }, "dropped") }, "Drop"),
          h("span", {}, "number"), place,
          h("button", { type: "button", "data-op": "ask.move", title: "move it to that number; the others keep their order", onclick: () => run("ask.move", { id, to: Number(place.value) }, "moved") }, "Move"))]
        : h("p", { class: "muted" }, `This move is ${d.status}.`));
  }

  // Who filed it and how the owner's decision reached them; when the filer is gone, Assign to a live pane.
  function delivery(d) {
    const f = d.filer?.pane ? `${d.filer.pane}${d.filer.kind === "master" ? " (the master)" : ""}` : d.by;
    const dl = d.delivery;
    const bad = dl && !["delivered", "queued"].includes(dl.status);
    const pick = bad ? h("select", { "data-op": "ui:move-act", "aria-label": "assign to a live pane", onchange: async (e) => {
      const pane = e.target.value; if (!pane) return;
      const r = await fetch(`/api/moves/${id}/assign`, { method: "POST", headers: { "content-type": "application/json", "x-chaos-csrf": Moves.csrf?.() ?? "" }, body: JSON.stringify({ pane }) });
      const j = await r.json().catch(() => ({})); toast(r.ok ? `assigned to ${pane}: ${j.delivery?.note ?? ""}` : j.error ?? "failed", r.ok ? "" : "err"); load();
    } }, h("option", { value: "" }, "Assign to…"), ...livePanes.map((p) => h("option", { value: p }, p))) : null;
    return h("p", { class: "mvp-deliv small" }, h("span", { class: "muted" }, `Filed by ${f}. `),
      dl ? h("span", { class: `d-${dl.status}`, title: dl.note }, bad ? dl.note : Moves.deliveryWord(dl)) : h("span", { class: "muted" }, "The owner's decision goes to the filer's pane when you act."), " ", pick);
  }
  let livePanes = [];
  async function loadPanes() { try { const r = await op("panes", {}, { quiet: true, refresh: false }); livePanes = (r.result?.panes ?? []).filter((p) => p.state !== "gone").map((p) => p.name); } catch { livePanes = []; } }
  // The brief itself, as the filer gets it.
  const briefSect = (b) => !b ? null : h("details", { class: "mvp-sect mvp-brief", open: !!data?.state }, h("summary", {}, h("b", {}, "Brief"), h("span", { class: "muted small" }, " what the filer's pane gets (Copy brief copies it)")), h("pre", { class: "mvp-script" }, b.text));

  // The terminal script (a terminal move's lines, for the owner to read and run) and the owner's questions with the answers.
  const terminal = (d) => d.type !== "terminal" ? null : h("section", { class: "mvp-sect", id: "terminal" }, h("h3", {}, "Open in terminal"),
    h("p", { class: "muted small" }, "Run these yourself, in a terminal of your own; the board never runs them for you."),
    h("pre", { class: "mvp-script" }, d.script), h("button", { type: "button", "data-op": "ui:copy-text", onclick: () => copy(d.script) }, "Copy script"));
  const qa = (d) => !d.qa?.length ? null : sect("Questions", h("ol", { class: "mvp-hist" }, ...d.qa.map((x) => h("li", {}, h("b", {}, x.kind === "question" ? "You asked: " : `${x.by} answered: `), x.text, h("span", { class: "muted small" }, ` · ${day(x.at)}`)))));

  // (2) WHY, in plain words.
  const why = (d) => sect("Why", d.why ? h("div", { class: "mvp-why md" }, ...Markdown.render(d.why))
    : h("p", { class: "muted" }, "No explanation yet. The agent that filed it fills it in: ", h("code", {}, `chaos ask edit ${id} --why "…"`)));

  // (3) Cost.
  const cost = (d) => sect("Cost and risk", h("p", {}, h("span", { class: `mvcost c-${d.cost.cost}` }, d.cost.cost === "paid" && d.cost.cap ? `paid ≤ ${d.cost.cap}` : d.cost.word), " ", d.cost.note));

  // (4) What it unblocks.
  function unblocks(d) {
    const u = d.unblocks, g = u.goal;
    return sect("What it unblocks",
      u.text ? h("p", {}, u.text, u.count > 1 ? h("span", { class: "muted" }, ` (${u.count} things)`) : null) : null,
      g ? h("p", { class: "mvp-goal" }, g.step ? [h("a", { "data-op": "goals", href: `/work/goals#g-${g.id}-s${g.step.id}` }, h("b", {}, `Step ${g.step.n} of ${g.step.of}`), `: ${g.step.title}`), h("span", { class: "muted" }, ` (${g.step.state})`), " of "] : "Goal ",
        h("a", { "data-op": "goals", href: `/work/goals#g-${g.id}` }, g.title), g.order ? h("span", { class: "muted" }, ` · ${g.order.text}`) : null) : null,
      u.items.length ? h("ul", { class: "mvp-list" }, ...u.items.map((i) => h("li", {}, itemLink(i), h("span", { class: "muted small" }, ` · ${i.status}${i.pane ? ` · ${i.pane}` : ""}`)))) : null,
      u.agents.length ? [h("h4", {}, "Waiting on it"), h("ul", { class: "mvp-list" }, ...u.agents.map((a) => h("li", {}, h("b", {}, a.pane), h("span", { class: "muted small" }, ` ${a.via}`))))] : null,
      u.after_id ? h("p", {}, "Do ", h("a", { "data-op": "goals", href: `/work/move/${u.after_id}` }, u.after ? `move #${u.after}` : "the move it waits on"), " first.") : null,
      !u.text && !g && !u.items.length ? h("p", { class: "muted" }, "Nothing linked.") : null);
  }

  // (5) Evidence.
  function evidence(d) {
    const e = d.evidence;
    const refRow = (r) => h("tr", {},
      h("td", {}, r.url ? h("a", { "data-op": "open", href: r.url, target: "_blank", rel: "noreferrer" }, r.ref) : r.ref),
      h("td", {}, h("span", { class: `mvp-state ${STATE_CLASS[r.state]}` }, r.state)),
      h("td", {}, r.checks ? `${r.checks.pass} pass${r.checks.fail ? ` · ${r.checks.fail} fail` : ""}${r.checks.pending ? ` · ${r.checks.pending} running` : ""}` : "–"),
      h("td", {}, r.review ?? "–"),
      h("td", {}, r.gated == null ? h("span", { class: "muted" }, "–") : r.gated ? h("span", { class: "mvp-gate", title: "a path only the owner's own word merges" }, "owner's word") : "agents may merge"),
      h("td", {}, r.merged_by ? ledgerLink(r.merged_by) : r.why ? h("span", { class: "muted small" }, r.why) : r.title ? h("span", { class: "small" }, r.title) : ""));
    const docs = e.docs.map((x) => h("details", { class: "mvp-doc", open: e.docs.length === 1 && x.content && x.bytes < 20000 },
      h("summary", {}, h("b", {}, x.cited), h("span", { class: "muted small" }, x.content != null ? ` · ${Math.round(x.bytes / 1024)} KB` : !x.found ? " · not found in the doc folders" : !x.allowed ? " · outside the doc folders (moves.doc_dirs)" : " · too large to show")),
      x.content != null ? h("div", { class: "md" }, ...Markdown.render(x.content)) : null));
    const media = [...e.media.items.map((x) => Media.thumbs("item", x, 6)), ...e.media.decisions.map((x) => Media.thumbs("decision", x, 6))];
    return sect("Evidence",
      e.refs.length ? [h("h4", {}, "Pull and merge requests"), h("table", { class: "mvp-table" },
        h("thead", {}, h("tr", {}, ...["", "state", "checks", "review", "merge word", ""].map((t) => h("th", {}, t)))), h("tbody", {}, ...e.refs.map(refRow)))] : null,
      e.ledger.length ? [h("h4", {}, "Ledger"), h("ul", { class: "mvp-list mvp-ledger" }, ...e.ledger.map((r) => h("li", {},
        ledgerLink(r.id), ` ${r.kind} · ${r.status} · ${r.by} · ${day(r.at)}: `, h("b", {}, r.title),
        h("div", { class: "mvp-rc small" }, h("span", { class: "muted" }, "recommended "), r.recommended || "–", h("span", { class: "muted" }, " · chosen "), r.chosen || "–", r.why ? h("span", { class: "muted" }, ` · ${r.why}`) : null))))] : null,
      docs.length ? [h("h4", {}, "Docs"), ...docs] : null,
      [h("h4", {}, "Attachments"), h("div", { class: "mvp-media" }, ...media)],
      !e.refs.length && !e.ledger.length && !docs.length ? h("p", { class: "muted" }, "No PR, ledger row or doc named yet.") : null);
  }

  // (6) The done-detector, now.
  const detector = (d) => sect("Done when", h("p", {}, h("code", {}, d.detector.spec), " ", h("span", { class: `mvp-det d-${d.detector.state}` }, d.detector.text)));

  // (7) History.
  function history(d) {
    const what = (e) => e.kind === "moved" ? `moved #${e.from} → #${e.to}` : e.kind === "edited" ? `edited ${(e.fields ?? []).join(", ") || "its record"}${e.place && e.from ? `, #${e.from} → #${e.place}` : ""}`
      : e.kind === "added" || e.kind === "filed" ? `${e.kind} at #${e.place}${e.unblocks_n ? `, unblocks ${e.unblocks_n}` : ""}` : `${e.kind}${e.why ? `: ${e.why}` : ""}`;
    return sect("History", h("ol", { class: "mvp-hist" }, ...d.history.map((e) => h("li", {}, h("span", { class: "muted" }, day(e.at)), ` ${e.by}: ${what(e)}`))));
  }

  function render() {
    if (!root) return;
    if (!data) { root.replaceChildren(h("p", { class: "muted pad" }, "Loading…")); return; }
    if (data.error) { root.replaceChildren(h("section", { class: "mvp" }, crumbs({ title: `move ${id}` }), h("p", { class: "muted pad" }, data.error))); return; }
    const d = data;
    document.title = `${d.n ? `${d.n}. ` : ""}${d.title} · ${document.title.split(" · ").pop()}`;
    root.replaceChildren(h("article", { class: "mvp" },
      crumbs(d),
      h("header", { class: "mvp-head" }, h("h2", {}, d.n ? h("span", { class: "mvp-n" }, `${d.n}.`) : null, ` ${d.title}`),
        h("span", { class: "muted small" }, d.n ? `move ${d.n} of ${d.of}` : d.status, ` · filed by ${d.filer?.pane || d.by} · ${day(d.created_at)}`, d.live ? "" : " · reading the PRs live…")),
      line(d), briefSect(brief), terminal(d), qa(d), why(d), cost(d), unblocks(d), evidence(d), detector(d), history(d)));
  }

  (globalThis.Pages ??= {}).move = {
    mount(el) { root = el; data = null; render(); load(); },
    reload: () => load(),
    unmount() { root = null; },
  };
})();
