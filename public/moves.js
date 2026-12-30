// Your moves (moves.ts, docs/your-moves.md): the owner's next moves, numbered in their stored order, at the top of Focus
// and, scoped, on each goal. The server files, numbers and closes them (/api/moves, the same list as `chaos ask list`);
// this file only draws them. Each row: its number, its cost badge, what to type or press, Copy, its board button when
// it has one, and what it unblocks (the goal step it moves, "after #n"). Done and Drop are the owner's.
// A shared component: Moves.mount(el, { limit: 5, more: "link" }) draws it on any page (the Board page's band), loading
// it itself; Focus calls load() with its own poll and strip() inside its render.
// A whole row opens the move's page. Its one primary button is by type (moves.ts moveType): Approve (an agent acts on your
// word), Approve with a cap (a paid run), or Open in terminal (publishing, logins, secrets: never approved from the page).
// Approve, Reject, Hold and Ask why go through Moves.act, which counts only with your owner session (owner-session.ts:
// `chaos owner login` in your terminal sets it); Copy, Done and Drop sit in the row's ⋯ menu.
(() => {
  const ago = (s) => (s < 5400 ? `${Math.max(1, Math.round(s / 60))}m` : s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`);
  const copy = (line) => navigator.clipboard?.writeText(line).then(() => toast("copied"), () => toast("couldn't copy", "err"));
  /** Copy a move's agent brief (move-brief.ts): enough for any agent pane to continue. The fetch rides the click (ClipboardItem). */
  function copyBrief(id, markdown = false) {
    const text = fetch(`/api/moves/${id}/brief`).then((r) => r.json()).then((j) => (markdown ? j.markdown : j.text) ?? "");
    try {
      if (globalThis.ClipboardItem && navigator.clipboard?.write) return navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })]).then(() => toast("brief copied"), () => text.then(copy));
    } catch { /* fall back */ }
    return text.then(copy);
  }
  const COST_TITLE = { free: "costs nothing", paid: "spends money, up to its cap", irreversible: "can't be taken back", credential: "uses a login or a credential" };
  const WHERE_TITLE = { chat: "say it to the master, here in chat", terminal: "type it in a terminal of your own", board: "press its button on the board" };

  let data = null; // null until the first answer, so a page that shows a stand-in (the Board's glance) keeps it until then
  let owner = null; // this browser's owner session: { owner, csrf } (GET /api/owner/session)
  async function load() {
    try { data = await (await fetch("/api/moves")).json(); } catch { /* keep the last list */ }
    if (!owner) { try { owner = await (await fetch("/api/owner/session")).json(); } catch { owner = { owner: false }; } }
    return data;
  }
  const isOwner = () => !!owner?.owner;
  const NO_SESSION = "your owner session starts in your terminal: chaos owner login";

  /** The owner's action on a move (move-actions.ts): approve, reject, hold or ask, with the session's CSRF token. */
  async function act(id, action, body = {}) {
    if (!isOwner()) { toast(NO_SESSION, "err"); return { ok: false }; }
    let r, j = {};
    try { r = await fetch(`/api/moves/${id}/act`, { method: "POST", headers: { "content-type": "application/json", "x-chaos-csrf": owner.csrf }, body: JSON.stringify({ action, ...body }) }); j = await r.json().catch(() => ({})); }
    catch { toast("offline", "err"); return { ok: false }; }
    if (!r.ok) { if (j.code === "conflict" && /confirm/.test(j.error ?? "") && confirm(`${j.error}\n\nApprove the higher cap?`)) return act(id, action, { ...body, over: true }); toast(j.error ?? "failed", "err"); return { ok: false, ...j }; }
    toast(action === "approve" ? `approved${j.to ? `: ${j.to} told (${j.delivery})` : ""}` : action === "ask" ? "asked" : action === "hold" ? "on hold" : "rejected");
    return { ok: true, ...j };
  }
  const hhmm = (t) => new Date(t * 1000).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  /** How the owner's decision reached the filer: "delivered to <pane> 16:42", "filer gone: copy the brief". */
  const deliveryWord = (d) => (d.status === "delivered" ? `delivered to ${d.to} ${hhmm(d.at)}` : d.status === "queued" ? `queued for ${d.to} ${hhmm(d.at)}` : d.status === "gone" ? "filer gone: copy the brief" : d.status === "unreachable" ? "not delivered (no cmux here): copy the brief" : `not delivered: copy the brief`);
  const STATE_WORD = { approved: "approved · waiting for agent", held: "on hold", rejected: "rejected", asked: "question asked", answered: "answered" };
  const capNum = (s) => { const m = /\$?\s*(\d+(?:\.\d+)?)/.exec(s ?? ""); return m ? Number(m[1]) : null; };

  /** The row's primary action, by type, or its state once the owner acted. */
  function primary(m, after) {
    if (m.members.length) return h("a", { class: "btn", "data-op": "ask.show", href: `/work/move/${m.ids[0]}` }, "Open");
    if (m.state === "approved") return h("span", { class: "mvstate s-approved", title: m.state_why }, STATE_WORD.approved);
    if (m.type === "terminal") return h("a", { class: "btn", "data-op": "ask.show", href: `/work/move/${m.ids[0]}#terminal`, title: "its lines as a script you run in your own terminal" }, "Open in terminal");
    const dis = isOwner() ? {} : { disabled: "", title: NO_SESSION };
    if (m.type === "paid") {
      const cap = h("input", { class: "mvcap", type: "number", min: "0", step: "0.01", value: String(capNum(m.cap) ?? ""), "data-op": "ui:move-act", "aria-label": "cap in dollars", title: "the cap: lower it if you like; above the move's cap needs a second confirm" });
      return h("span", { class: "mvcapbox" }, "$", cap, h("button", { class: "primary", type: "button", "data-op": "ui:move-act", ...dis, onclick: async () => { if ((await act(m.ids[0], "approve", { cap: Number(cap.value) })).ok) after?.(); } }, "Approve with cap"));
    }
    return h("button", { class: "primary", type: "button", "data-op": "ui:move-act", ...dis, title: isOwner() ? "approve: the filing agent hears it, checks it and acts" : NO_SESSION, onclick: async () => { if ((await act(m.ids[0], "approve")).ok) after?.(); } }, "Approve");
  }
  /** The row's ⋯ menu: Copy, Done, Drop, Reject, Hold, Ask why. */
  function menu(m, after) {
    const words = async (action, label) => { const t = prompt(`${label} (optional):`); if (t === null) return; if ((await act(m.ids[0], action, action === "ask" ? { question: t } : { reason: t })).ok) after?.(); };
    return h("details", { class: "mvmenu" }, h("summary", { title: "more" }, "⋯"),
      h("div", { class: "mvmenubox" },
        m.members.length ? null : h("button", { type: "button", "data-op": "ask.brief", title: "copy the agent brief: the decision, what to do, why, how to verify, the rules and the check line", onclick: () => copyBrief(m.ids[0]) }, "Copy brief"),
        m.type === "terminal" && !m.members.length ? h("button", { type: "button", "data-op": "ui:copy-text", title: `copy: ${m.text}`, onclick: () => copy(m.text) }, "Copy command") : null,
        boardButton(m, after),
        m.type === "terminal" ? null : h("button", { type: "button", "data-op": "ui:move-act", onclick: () => words("reject", "Reject: why") }, "Reject"),
        m.type === "terminal" ? null : h("button", { type: "button", "data-op": "ui:move-act", onclick: () => words("hold", "Hold: why") }, "Hold"),
        h("button", { type: "button", "data-op": "ui:move-act", onclick: () => words("ask", "Ask the agent") }, "Ask why"),
        h("button", { type: "button", "data-op": "ask.done", title: "mark it done (its detector usually does)", onclick: close("ask.done", m.ids, after) }, "Done"),
        h("button", { type: "button", "data-op": "ask.drop", title: "it no longer stands", onclick: close("ask.drop", m.ids, after) }, "Drop")));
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
    const go = (e) => { if (!e.target.closest("button, a, input, select, textarea, summary, details, code")) location.href = `/work/move/${m.ids[0]}`; };
    return h("li", { class: `mvrow${m.after ? " mvwait" : ""}${m.state ? ` st-${m.state}` : ""}`, value: String(m.n), "data-ids": m.ids.join(","), id: `move-${m.n}`, onclick: go, title: "open this move" },
      h("span", { class: "mvn", "aria-hidden": "true" }, String(m.n)),
      h("div", { class: "mvbody" },
        h("div", { class: "mvhead" }, badge(m), h("a", { class: "mvtitle", "data-op": "ask.show", href: `/work/move/${m.ids[0]}`, title: "open this move: why, evidence, what it unblocks" }, m.title),
          m.state && m.state !== "approved" ? h("span", { class: `mvstate s-${m.state}`, title: m.state_why }, STATE_WORD[m.state] ?? m.state) : null,
          m.delivery ? h("span", { class: `mvdeliv d-${m.delivery.status}`, title: m.delivery.note }, deliveryWord(m.delivery)) : null),
        !m.members.length && m.text !== m.title ? h("code", { class: "mvtext", title: m.text }, m.text) : null,
        members,
        h("div", { class: "mvfacts" }, ...facts.flatMap((f, i) => (i ? [h("span", { class: "muted" }, " · "), f] : [f])))),
      h("span", { class: "mvacts" }, primary(m, o.after), menu(m, o.after)));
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
        data?.done_today && o.goal == null ? h("span", { class: "chip" }, `${data.done_today} done today`) : null,
        o.goal == null && owner && !isOwner() && ms.length ? h("span", { class: "chip mvnosession", title: "Approve, Reject and Hold count only from your owner session" }, "Approve needs your owner session: run chaos owner login") : null),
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

  globalThis.Moves = { load, strip, mount, forStep, forItem, act, isOwner, csrf: () => owner?.csrf, copyBrief, deliveryWord, STATE_WORD, hasPage: true, get data() { return data; } }; // hasPage: each move has its page (public/pages/move.js), which the Board links to
})();
