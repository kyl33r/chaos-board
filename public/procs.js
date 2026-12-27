// Compute page, Processes (docs/processes.md): from /api/procs, only the processes the work needs by default
// (tagged to an item, under an open run, untracked heavy, or a Claude pane's), for my items or all of them;
// "show all processes" lists every one. A process can serve several items: chips show them all, the primary
// solid. Two views over the same data: by machine (a tree per machine, each Claude pane folded to one line)
// and by item (one item's processes grouped by machine). The items × machines table links into both.
// Tagging is the owner's (proc.tag); nothing here stops a process. The section starts folded (the Resources page
// shows machines and services, not process lists) and opens for ?item= or #procs; it polls every 10 s while open,
// redraws only when the server's pass changed, and shows only the machines the page has selected (Procs.only).
(() => {
  const POLL_MS = 10_000;
  const MAX_ROWS = 400;
  const q0 = new URLSearchParams(location.search);
  const startItem = Number(q0.get("item")) || null;
  const ui = {
    view: startItem || q0.get("pview") === "item" ? "item" : "machine",
    scope: startItem ? "all" : "mine", all: false,
    mode: q0.get("procs") === "rows" ? "rows" : "tree", text: "", cpu: 0, system: false, item: startItem,
  };
  const open = new Set(); // "host:pid" unfolded by the owner
  const shut = new Set(); // "host:pid" folded by the owner
  let data = null, box = null, list = null, timer = null, tagging = null, inflight = null;
  let only = null; // the lower-case names of the selected machines (every spelling), or null for all
  const inSel = (host) => !only || only.has(String(host).toLowerCase());

  const mb = (b) => (b >= 2 ** 30 ? `${(b / 2 ** 30).toFixed(1)}G` : `${Math.round(b / 2 ** 20)}M`);
  const ago = (s) => (s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 172800 ? `${(s / 3600).toFixed(1)}h` : `${Math.round(s / 86400)}d`);
  const walk = (ns, f, depth = 0) => { for (const n of ns) { f(n, depth); walk(n.children, f, depth + 1); } };
  const isPane = (n) => n.tag?.source === "pane";
  const query = () => `/api/procs?show=${ui.all ? "all" : "relevant"}&scope=${ui.scope}`;

  function matches(n) {
    if (n.cpu < ui.cpu) return false;
    const t = ui.text.trim().toLowerCase();
    return !t || n.cmd.toLowerCase().includes(t) || n.exe.toLowerCase().includes(t) || String(n.pid) === t || n.tags.some((x) => `#${x.item}` === t);
  }
  const filtering = () => ui.cpu > 0 || !!ui.text.trim();

  function showItem(id) {
    ui.view = "item"; ui.item = id; tagging = null;
    const u = new URL(location.href); u.searchParams.set("item", String(id)); history.replaceState(history.state, "", u);
    draw();
    box?.scrollIntoView({ block: "start" });
  }
  function showMachine(host) {
    ui.view = "machine"; draw();
    list?.querySelector(`.pcard[data-host="${CSS.escape(host)}"]`)?.scrollIntoView({ block: "start" });
  }

  /** One chip per item: the primary solid, the others outlined, inherited ones dashed; the source in the tooltip. */
  function chips(host, n) {
    const named = n.tags.filter((t) => t.item != null);
    const out = named.map((t) =>
      h("a", { "data-op": "show", class: `ptag ${t.primary ? "primary" : "also"} src-${t.source}`, "data-item": String(t.item), href: `/item/${t.item}`,
        title: `${t.primary ? "primary · " : ""}${t.source}: ${t.via}`, onclick: (e) => { e.preventDefault(); showItem(t.item); } },
        `#${t.item}${t.primary && t.title ? ` ${t.title}` : ""}`));
    const key = `${host}:${n.pid}`;
    if (tagging === key) out.push(tagForm(host, n));
    else {
      if (!named.length) out.push(h("span", { class: "punassigned" }, n.tag?.pane ? `pane ${n.tag.pane}, no item` : "unassigned"));
      out.push(h("button", { "data-op": "proc.tag", class: "ptagbtn", title: named.length ? "tag this process to another item too" : "tag this process to a board item", onclick: () => { tagging = key; draw(); } }, named.length ? "+" : "tag"));
    }
    return out;
  }

  function tagForm(host, n) {
    return h("form", { class: "ptagform", onsubmit: async (e) => {
        e.preventDefault();
        const item = Number(e.target.elements.item.value);
        if (!item) return;
        const primary = e.target.elements.primary.checked;
        const r = await op("proc.tag", { target: String(n.pid), item, host, ...(primary ? { primary: true } : {}) }, { refresh: false });
        if (r.ok) { tagging = null; toast(`tagged ${n.exe} (${n.pid}) to #${item}${primary ? " (primary)" : ""}`); poll(true); }
      } },
      h("input", { "data-op": "proc.tag", name: "item", type: "number", min: "1", placeholder: "item #", "aria-label": `item id for process ${n.pid}`, autofocus: true }),
      h("label", { class: "muted small" }, h("input", { "data-op": "proc.tag", name: "primary", type: "checkbox", checked: !n.tags.some((t) => t.item != null) }), " primary"),
      h("button", { "data-op": "proc.tag", type: "submit" }, "Tag"),
      h("button", { "data-op": "ui:display", type: "button", onclick: () => { tagging = null; draw(); } }, "✕"));
  }

  function row(host, n, depth, kids, isOpen) {
    const key = `${host}:${n.pid}`;
    const toggle = kids
      ? h("button", { "data-op": "ui:display", class: "ptoggle", "aria-expanded": String(isOpen), title: isOpen ? "fold" : "unfold", onclick: () => { if (isOpen) { open.delete(key); shut.add(key); } else { shut.delete(key); open.add(key); } draw(); } }, isOpen ? "▾" : "▸")
      : h("span", { class: "ptoggle" });
    const folded = kids && !isOpen ? h("span", { class: "chip pkids", title: "processes under it; unfold to see them" }, `+${n.total.count - 1} under it`) : null;
    const sub = kids ? h("span", { class: "muted psub", title: "this process and everything below it" }, ` ${n.total.count} · ${n.total.cpu.toFixed(1)}% · ${mb(n.total.mem_bytes)}`) : null;
    return h("tr", { class: `prow${n.tag?.item != null ? " tagged" : ""}${isPane(n) ? " ppane" : ""}`, "data-host": host, "data-pid": String(n.pid), "data-items": n.tags.map((t) => t.item).filter((i) => i != null).join(" "), "data-why": (n.why ?? []).join(" ") },
      h("td", { class: "n muted" }, String(n.pid)),
      h("td", { class: "pcmd mono", title: n.cmd, style: `padding-left:${depth * 14}px` }, ui.mode === "tree" && ui.view === "machine" ? toggle : null, folded, folded ? " " : null, n.cmd, folded ? null : sub),
      h("td", { class: "pchips" }, ...chips(host, n)),
      h("td", { class: "n" }, n.cpu.toFixed(1)),
      h("td", { class: "n" }, mb(n.mem_bytes)),
      h("td", { class: "n" }, ago(n.elapsed_s)),
      h("td", { class: "muted" }, (n.why ?? []).join(", ") || n.state));
  }

  /** The tree as [node, depth, hasKids, isOpen] rows. Showing all: system processes fold away, one level open. Relevant: open, each Claude pane folded to one line. */
  function treeRows(host, roots) {
    const out = [];
    const visible = (ns) => ns.flatMap((n) => (ui.all && n.noise && !ui.system ? visible(n.children) : [n]));
    const keep = (n) => matches(n) || visible(n.children).some(keep);
    const tagged = (n) => n.tag?.item != null || n.children.some(tagged);
    const go = (ns, depth) => {
      for (const n of ns) {
        if (filtering() && !keep(n)) continue;
        const kids = visible(n.children);
        const key = `${host}:${n.pid}`;
        const byDefault = ui.all ? depth < 1 || kids.some(tagged) : !isPane(n);
        const isOpen = kids.length > 0 && (filtering() || open.has(key) || (!shut.has(key) && byDefault));
        out.push([n, depth, kids.length > 0, isOpen]);
        if (isOpen) go(kids, depth + 1);
      }
    };
    go(visible(roots).sort((a, b) => tagged(b) - tagged(a) || b.total.cpu - a.total.cpu), 0);
    return out;
  }

  const head = (cols) => h("thead", {}, h("tr", {}, ...cols.map((c) => h("th", { class: ["pid", "%CPU", "mem", "age"].includes(c) ? "n" : "" }, c))));
  const COLS = ["pid", "command", "items", "%CPU", "mem", "age", "why"];

  function hostSection(x) {
    const title = h("h3", {}, x.host, " ", h("span", { class: "muted" }, x.local ? "this machine" : "ssh"));
    if (!x.reachable)
      return h("section", { class: "pcard unreachable", "data-host": x.host }, title, h("p", { class: "cbad" }, `Unreachable: ${x.error ?? "no answer"}. Tried again with backoff; no rows are shown until it answers.`), ProbeTimes.block(x.reads, data.at));
    let rows;
    if (ui.mode === "tree") rows = treeRows(x.host, x.roots);
    else { rows = []; walk(x.roots, (n) => { if ((!ui.all || ui.system || !n.noise) && matches(n)) rows.push([n, 0, false, false]); }); rows.sort((a, b) => b[0].cpu - a[0].cpu); }
    const shown = rows.slice(0, MAX_ROWS);
    const line = ui.all ? `${x.count} processes, ${x.relevant} the work needs` : `${x.shown} the work needs · ${x.other} other`;
    return h("section", { class: "pcard", "data-host": x.host }, title,
      h("p", { class: "muted small pcount" }, line),
      ProbeTimes.block(x.reads, data.at),
      shown.length
        ? h("div", { class: "pwrap" }, h("table", { class: "ctable ptable" }, head(COLS), h("tbody", {}, shown.map(([n, d, kids, isOpen]) => row(x.host, n, d, kids, isOpen)))))
        : h("p", { class: "muted cempty" }, filtering() ? "no process matches" : "nothing the work needs here"),
      rows.length > MAX_ROWS ? h("p", { class: "muted small" }, `…${rows.length - MAX_ROWS} more; narrow the search`) : null);
  }

  /** One item: its processes on each machine (its own tags and inherited ones), each machine's CPU, and the item's runs. */
  function itemSection() {
    const items = data.items;
    if (!items.length) return [h("p", { class: "muted cempty" }, ui.scope === "mine" ? "none of my items has processes or runs; try all items" : "no item has processes or runs")];
    if (ui.item == null || !items.some((r) => r.item === ui.item)) ui.item = items[0].item;
    const r = items.find((x) => x.item === ui.item);
    const on = Object.keys(r.machines).length;
    const pick = h("select", { "data-op": "procs", class: "ppick", "aria-label": "item", onchange: (e) => showItem(Number(e.target.value)) },
      items.map((x) => h("option", { value: String(x.item), selected: x.item === ui.item }, `#${x.item} ${x.title ?? ""}`.trim())));
    const groups = data.hosts.filter((x) => x.reachable && inSel(x.host)).map((x) => {
      const ns = [];
      walk(x.roots, (n) => { if (n.tags.some((t) => t.item === ui.item) && matches(n)) ns.push(n); });
      return [x, ns.sort((a, b) => b.cpu - a.cpu)];
    }).filter(([, ns]) => ns.length);
    return [
      h("div", { class: "pitemhead", "data-item": String(r.item) }, pick, " ",
        h("a", { "data-op": "show", class: "ptag primary", href: `/item/${r.item}`, onclick: (e) => { e.preventDefault(); openDetails({ kind: "item", id: r.item }); } }, `#${r.item}`),
        h("span", { class: "muted pitemstat" }, ` ${r.procs} process${r.procs === 1 ? "" : "es"} on ${on} machine${on === 1 ? "" : "s"} · ${r.cpu.toFixed(1)}% CPU · `),
        h("a", { "data-op": "run.list", class: "pitemruns", href: `/fleet/resources?item=${r.item}#runs` }, `${r.runs} open run${r.runs === 1 ? "" : "s"}`)),
      ...(groups.length ? groups.map(([x, ns]) => h("section", { class: "pcard pigroup", "data-host": x.host },
        h("h3", {}, x.host, " ", h("span", { class: "muted" }, `${ns.length} process${ns.length === 1 ? "" : "es"} · ${ns.reduce((s, n) => s + n.cpu, 0).toFixed(1)}% CPU`)),
        h("div", { class: "pwrap" }, h("table", { class: "ctable ptable" }, head(COLS), h("tbody", {}, ns.slice(0, MAX_ROWS).map((n) => row(x.host, n, 0, false, false)))))))
        : [h("p", { class: "muted cempty" }, "no process carries this item now (its runs are listed under Runs)")]),
    ];
  }

  /** Items × machines: process counts (primaries and CPU in the tooltip) and open runs. An item or a count opens By item; a machine opens By machine. */
  function matrix() {
    const items = data.items;
    if (!items.length) return null;
    const hosts = data.machines.filter(inSel);
    const toItem = (r, cls, text) => h("a", { "data-op": "procs", class: cls, href: `/fleet/resources?item=${r.item}#procs`, onclick: (e) => { e.preventDefault(); showItem(r.item); } }, text);
    return h("div", { class: "pwrap pmatrixwrap" }, h("table", { class: "ctable pmatrix" },
      h("thead", {}, h("tr", {}, h("th", {}, "item"),
        ...hosts.map((m) => h("th", { class: "n" }, h("a", { "data-op": "procs", class: "pmhost", href: "#procs", "data-machine": m, onclick: (e) => { e.preventDefault(); showMachine(m); } }, m))),
        h("th", { class: "n" }, "CPU"), h("th", { class: "n" }, "runs"))),
      h("tbody", {}, items.slice(0, 40).map((r) => h("tr", { "data-item": String(r.item), class: r.item === ui.item && ui.view === "item" ? "on" : "" },
        h("td", {}, toItem(r, "pmitem", `#${r.item} ${r.title ?? ""}`.trim()), r.mine ? null : h("span", { class: "muted" }, " · not mine")),
        ...hosts.map((m) => { const c = r.machines[m]; return h("td", { class: "n", "data-machine": m, title: c ? `${c.procs} processes, ${c.primary} with it as primary, ${c.cpu.toFixed(1)}% CPU` : "" },
          c ? toItem(r, "pmcell", String(c.procs)) : h("span", { class: "muted" }, "·")); }),
        h("td", { class: "n" }, r.cpu.toFixed(1)),
        h("td", { class: "n" }, r.runs ? h("a", { "data-op": "run.list", href: `/fleet/resources?item=${r.item}#runs` }, String(r.runs)) : h("span", { class: "muted" }, "·")))))));
  }

  const otherCount = () => data.hosts.reduce((s, x) => s + (ui.all ? x.count - (x.relevant ?? 0) : x.other ?? 0), 0);

  function syncTools() {
    if (!box) return;
    box.querySelectorAll(".ptools .pviews button").forEach((b) => { b.classList.toggle("on", b.dataset.view === ui.view); b.setAttribute("aria-pressed", String(b.dataset.view === ui.view)); });
    box.querySelectorAll(".ptools .pmodes button").forEach((b) => b.classList.toggle("on", b.dataset.mode === ui.mode));
    box.querySelector(".ptools .pmodes").hidden = ui.view !== "machine";
    box.querySelector(".ptools .psystem").hidden = !ui.all;
    box.querySelector(".ptools .pother").textContent = data ? ` (${otherCount()} other)` : "";
  }

  function toolbar() {
    const set = (k) => (e) => { ui[k] = e.target.type === "checkbox" ? e.target.checked : e.target.type === "number" ? Number(e.target.value) || 0 : e.target.value; draw(); };
    const refetch = (k) => (e) => { ui[k] = e.target.type === "checkbox" ? e.target.checked : e.target.value; syncTools(); poll(true); };
    return h("div", { class: "ptools" },
      h("span", { class: "fview pviews" }, [["machine", "By machine"], ["item", "By item"]].map(([v, label]) =>
        h("button", { "data-op": "procs", "data-view": v, class: ui.view === v ? "on" : "", "aria-pressed": String(ui.view === v), onclick: () => { ui.view = v; draw(); } }, label))),
      h("select", { "data-op": "procs", class: "pscope", "aria-label": "which items", onchange: refetch("scope") },
        h("option", { value: "mine", selected: ui.scope === "mine" }, "my items"), h("option", { value: "all", selected: ui.scope === "all" }, "all items")),
      h("label", { class: "small pall" }, h("input", { "data-op": "procs", type: "checkbox", "aria-label": "show all processes", onchange: refetch("all") }), " show all processes", h("span", { class: "muted pother" }, "")),
      h("span", { class: "fview pmodes" }, ["tree", "rows"].map((m) => h("button", { "data-op": "procs", class: ui.mode === m ? "on" : "", "data-mode": m, "aria-pressed": String(ui.mode === m), onclick: () => { ui.mode = m; draw(); } }, m === "tree" ? "Tree" : "Rows"))),
      h("input", { "data-op": "procs", type: "search", class: "psearch", placeholder: "command, pid, #item…", "aria-label": "search processes", oninput: set("text") }),
      h("label", { class: "muted small" }, "CPU ≥ ", h("input", { "data-op": "procs", type: "number", min: "0", step: "1", value: "0", class: "pcpu", "aria-label": "minimum CPU percent", oninput: set("cpu") })),
      h("label", { class: "muted small psystem" }, h("input", { "data-op": "procs", type: "checkbox", "aria-label": "show system processes", onchange: set("system") }), " system processes"));
  }

  function draw() {
    if (!list) return;
    syncTools();
    if (!data) { list.replaceChildren(h("p", { class: "muted" }, "Reading processes…")); return; }
    const body = ui.view === "item" ? itemSection() : data.hosts.filter((x) => inSel(x.host)).map(hostSection);
    list.replaceChildren(...[matrix(), ...body].filter(Boolean));
    list.querySelector(".ptagform input")?.focus();
  }

  async function poll(force = false) {
    const q = query();
    if (inflight === q && !force) return;
    inflight = q;
    try {
      const r = await fetch(q);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      if (q !== query()) return; // the controls changed meanwhile; their own fetch draws
      if (!force && data && d.version && d.version === data.version && d.show === data.show && d.scope === data.scope) return; // same pass (304)
      data = d;
      if (!tagging) draw();
    } catch (e) { if (list) list.replaceChildren(h("p", { class: "cbad" }, `processes: ${e.message}`)); }
    finally { if (inflight === q) inflight = null; }
  }

  const start = () => { if (timer) return; poll(); timer = setInterval(poll, POLL_MS); };
  const stop = () => { clearInterval(timer); timer = null; };
  globalThis.Procs = {
    /** The Processes section, appended once under the machine cards, folded; it re-renders only its list. */
    mount(parent) {
      box = h("details", { class: "procs", id: "procs", ontoggle: (e) => (e.target.open ? (draw(), start()) : stop()) },
        h("summary", { "data-op": "procs", class: "sect-head" }, h("h2", {}, "Processes by item ", h("span", { class: "muted" }, "tag processes to items; folded until you need it"))), toolbar());
      list = h("div", { class: "plist" });
      box.append(list);
      parent.append(box);
      if (startItem || location.hash === "#procs") box.open = true;
    },
    /** Show only these machines (every spelling of each), or every machine for null. */
    only(names) {
      const next = names ? new Set(names.map((n) => String(n).toLowerCase())) : null;
      if (JSON.stringify(next && [...next].sort()) === JSON.stringify(only && [...only].sort())) return;
      only = next;
      if (box?.open) draw();
    },
    /** Unfold the section and scroll to it (Ctrl+J). */
    open() { if (!box) return; box.open = true; box.scrollIntoView({ block: "start" }); },
    unmount() { stop(); box = list = null; },
  };
})();
