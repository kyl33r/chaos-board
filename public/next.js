// Next 3 per focus (next.ts, docs/work-items.md): the server ranks (/api/next, the same nextList as `board next`);
// this file only draws it, in two places:
//   NextView.cards(el): one card per focus on the Approvals page (Decide lane), its top 3 and a fold ("N more (k blocking)") that
//     opens in place; whether a focus is open is this viewer's own (localStorage, one key per focus);
//   NextView.table(el): the Full list, the Board page's needs view (/work/board?view=needs&focus=…&state=…&kind=…
//     &owner=…&sort=…): every row of one focus (or all), its filters and sort in the URL.
(() => {
  const FOLD = (f) => `chaos.next.open.${f ?? "none"}`;
  const isOpen = (f) => { try { return localStorage.getItem(FOLD(f)) === "1"; } catch { return false; } };
  const setOpen = (f, on) => { try { on ? localStorage.setItem(FOLD(f), "1") : localStorage.removeItem(FOLD(f)); } catch {} };
  const ago = (s) => (s < 5400 ? `${Math.max(1, Math.round(s / 60))} m` : s < 129600 ? `${Math.round(s / 3600)} h` : `${Math.round(s / 86400)} d`);
  const FILTERS = { state: ["open", "blocking", "live", "older"], kind: ["any", "type", "decide", "fyi"], owner: ["any", "me", "agents"], sort: ["rank", "needs", "waits", "age"] };
  const LABEL = { owner: { me: "me (owner only)", agents: "agents" }, sort: { rank: "rank", needs: "kind first", waits: "most waiting", age: "oldest" } };

  /** The Full list's address for a focus, with the filters (defaults left out). */
  function fullUrl(focus, over = {}) {
    const u = new URL("/work/board", location.origin);
    u.searchParams.set("view", "needs");
    const p = { focus: focus ?? "none", ...over };
    for (const [k, v] of Object.entries(p)) if (v && v !== FILTERS[k]?.[0]) u.searchParams.set(k, v);
    return `${u.pathname}${u.search}`;
  }
  const copy = (line) => navigator.clipboard?.writeText(line).then(() => toast("copied"), () => toast("couldn't copy", "err"));
  const refOf = (x) => (x.id != null ? { kind: "item", id: x.id } : null);

  /** One row: rank (or ! for a pin), #id, the ask with why it ranks there, and its one action. */
  function row(x, n) {
    const ref = refOf(x);
    const act = x.owner_only || x.kind === "type"
      ? [h("code", { class: "x3line", title: x.line }, x.line), h("button", { "data-op": "ui:copy-text", type: "button", title: "copy the line to type", onclick: () => copy(x.line) }, "Copy")]
      : [h("button", { class: x.kind === "decide" ? "primary" : "", "data-op": "show", type: "button", title: ref ? "open its details" : "open it", onclick: () => (ref ? openDetails(ref) : x.link ? (location.href = x.link) : null) }, x.kind === "decide" ? "Decide" : "Open")];
    return h("div", { class: `x3row${x.pinned ? " pin" : ""}`, "data-key": x.key },
      h("span", { class: "x3rank" }, x.pinned ? "!" : String(n + 1)),
      h("button", { class: "x3id", "data-op": "show", type: "button", title: ref ? "open its details" : x.key, onclick: () => ref && openDetails(ref) }, x.id != null ? `#${x.id}` : x.key.replace(/:.*/, "")),
      h("span", { class: "x3ask" }, h("b", { title: x.ask }, x.title), h("span", { class: "x3why" }, x.why)),
      h("span", { class: "x3act" }, ...act));
  }

  function card(f, rest) {
    const open = isOpen(f.focus);
    const restEl = h("div", { class: "x3rest", hidden: !open }, ...rest.map((x, i) => row(x, f.next.length + i)));
    const tog = f.more ? h("button", { class: "x3tog", "data-op": "ui:view", type: "button", "aria-expanded": String(open), onclick: () => {
      const on = restEl.hidden; restEl.hidden = !on; setOpen(f.focus, on); tog.setAttribute("aria-expanded", String(on));
      tog.firstChild.textContent = on ? "▾ Show less " : `▸ ${f.more} more `;
    } }, open ? "▾ Show less " : `▸ ${f.more} more `, h("span", { class: f.more_blocking ? "x3hot" : "muted" }, `(${f.more_blocking} blocking)`)) : h("span", { class: "muted" }, "nothing more");
    const proj = f.goal != null ? Projects.of({ item: f.goal })[0] : null;
    return h("section", { class: "x3card", "data-focus": f.focus ?? "", ...(proj ? { "data-project": proj, style: `border-left:3px solid ${Projects.color(proj)}` } : {}) },
      h("div", { class: "x3head" }, h("h4", {}, f.title), h("span", { class: "chip" }, f.focus ? "focus" : "no focus"),
        f.blocking ? h("span", { class: "chip x3hotchip" }, `${f.blocking} blocking`) : null,
        h("span", { class: "muted small" }, `${f.total} item${f.total === 1 ? "" : "s"} need${f.total === 1 ? "s" : ""} you`)),
      f.total ? h("p", { class: "x3n" }, "NEXT 3") : null,
      ...(f.total ? f.next.map(row) : [h("p", { class: "muted small" }, "Nothing waits on you here.")]),
      f.more ? restEl : null,
      h("div", { class: "x3more" }, tog, h("a", { href: fullUrl(f.focus), "data-op": "ui:view" }, "Full list →")));
  }

  /** The Approvals page's cards: the top 3 per focus, the rest of each focus fetched once so the fold opens in place. */
  async function cards(el) {
    let top, all;
    try { [top, all] = await Promise.all([fetch("/api/next").then((r) => r.json()), fetch("/api/next?n=0").then((r) => r.json())]); }
    catch { el.replaceChildren(h("p", { class: "muted" }, "couldn't read Next 3")); return; }
    const rest = new Map((all.focuses ?? []).map((f) => [f.focus, f.next]));
    // The project scope (scope.js): a focus shows when its goal is in it; "No focus" when one of its rows is.
    const inScope = (f) => (f.goal != null ? Projects.inScope({ item: f.goal }) || Projects.scope().includes(f.focus) : f.next.some((x) => Projects.inScope({ item: x.id, pane: x.pane })));
    const fs = (top.focuses ?? []).filter((f) => (f.total || f.focus) && inScope(f));
    el.replaceChildren(...(fs.length ? fs.map((f) => card(f, (rest.get(f.focus) ?? []).slice(f.next.length))) : [h("p", { class: "muted" }, "No open focus, and nothing waits on you.")]));
  }

  /** The Board page's needs view: the Full list of one focus (or every focus), filters and sort in the URL. */
  async function table(el) {
    const q = new URLSearchParams(location.search);
    const p = Object.fromEntries(Object.keys(FILTERS).map((k) => [k, q.get(k) ?? FILTERS[k][0]]));
    const focus = q.get("focus") ?? "";
    const set = (k, v) => { const u = new URL(location.href); v && v !== (FILTERS[k]?.[0] ?? "") ? u.searchParams.set(k, v) : u.searchParams.delete(k); history.replaceState(history.state, "", u); table(el); };
    const api = new URLSearchParams({ n: "0", ...p, ...(focus ? { focus } : {}) });
    let j;
    try { j = await (await fetch(`/api/next?${api}`)).json(); } catch { j = { focuses: [] }; }
    let names = [];
    try { names = ((await (await fetch("/api/next?n=1")).json()).focuses ?? []).map((f) => [f.focus ?? "none", f.title]); } catch {}
    const sel = (k, opts, cur) => h("label", { class: "x3f" }, h("span", { class: "muted" }, `${k}:`),
      h("select", { "data-op": "ui:view", "aria-label": `Next 3 ${k}`, onchange: (e) => set(k, e.target.value) },
        ...opts.map(([v, t]) => h("option", { value: v, ...(v === cur ? { selected: true } : {}) }, t))));
    const bar = h("div", { class: "x3filters" },
      sel("focus", [["", "every focus"], ...names], focus),
      ...Object.entries(FILTERS).map(([k, vs]) => sel(k, vs.map((v) => [v, LABEL[k]?.[v] ?? v]), p[k])),
      h("button", { "data-op": "view.url", type: "button", title: "back to the board's own view", onclick: () => { location.href = "/work/board"; } }, "Board view"));
    const err = j.ok === false ? h("p", { class: "muted" }, j.error?.message ?? "couldn't read it") : null;
    const rows = (j.focuses ?? []).flatMap((f) => f.next.map((x, i) => ({ f, x, i })));
    const tbl = h("table", { class: "x3table" },
      h("thead", {}, h("tr", {}, ...["rank", "#", "ask", "focus", "kind", "waits", "age", ""].map((t) => h("th", {}, t)))),
      h("tbody", {}, ...rows.map(({ f, x, i }) => h("tr", { class: x.pinned ? "pin" : "" },
        h("td", {}, x.pinned ? "!" : String(i + 1)),
        h("td", {}, h("button", { class: "x3id", "data-op": "show", type: "button", onclick: () => refOf(x) && openDetails(refOf(x)) }, x.id != null ? `#${x.id}` : x.key.replace(/:.*/, ""))),
        h("td", {}, h("span", { title: x.ask }, x.title), x.pinned ? h("span", { class: "x3why" }, `pinned: ${x.pinned}`) : null),
        h("td", { class: "muted" }, f.title), h("td", {}, x.kind), h("td", {}, String(x.unblocks_n)), h("td", {}, ago(x.age_s)),
        h("td", {}, x.owner_only || x.kind === "type" ? h("button", { "data-op": "ui:copy-text", type: "button", title: x.line, onclick: () => copy(x.line) }, "Copy") : null)))));
    el.replaceChildren(h("div", { class: "x3full" }, h("h3", {}, "Needs you ", h("span", { class: "muted" }, `${rows.length} row${rows.length === 1 ? "" : "s"}, ranked as Next 3`)), bar, err ?? (rows.length ? tbl : h("p", { class: "muted" }, "Nothing matches."))));
  }

  globalThis.NextView = { cards, table, fullUrl };
})();
