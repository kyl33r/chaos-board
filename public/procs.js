// Compute page, Processes (docs/processes.md): every process on each machine from /api/procs, as rows or as a
// tree, each with the board item it works for. Search, a tagged/unassigned filter, a CPU floor, folded system
// processes, and ?item=<id> for one item's processes. Tagging an unassigned process is the owner's
// (proc.tag); nothing here stops a process. Polls every 10 s while the Compute page is mounted; redraws only
// when the server's pass changed.
(() => {
  const POLL_MS = 10_000;
  const MAX_ROWS = 400;
  const q0 = new URLSearchParams(location.search);
  const ui = { mode: q0.get("procs") === "rows" ? "rows" : "tree", text: "", show: "all", cpu: 0, system: false, item: Number(q0.get("item")) || null };
  const open = new Set(); // "host:pid" expanded in the tree
  const shut = new Set(); // "host:pid" collapsed by the owner
  let data = null, box = null, list = null, timer = null, tagging = null;

  const mb = (b) => (b >= 2 ** 30 ? `${(b / 2 ** 30).toFixed(1)}G` : `${Math.round(b / 2 ** 20)}M`);
  const ago = (s) => (s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 172800 ? `${(s / 3600).toFixed(1)}h` : `${Math.round(s / 86400)}d`);
  const walk = (ns, f, depth = 0) => { for (const n of ns) { f(n, depth); walk(n.children, f, depth + 1); } };

  function matches(n) {
    if (ui.item != null && n.tag?.item !== ui.item) return false;
    if (ui.show === "tagged" && n.tag?.item == null) return false;
    if (ui.show === "unassigned" && n.tag?.item != null) return false;
    if (n.cpu < ui.cpu) return false;
    const t = ui.text.trim().toLowerCase();
    return !t || n.cmd.toLowerCase().includes(t) || n.exe.toLowerCase().includes(t) || String(n.pid) === t;
  }
  const filtering = () => ui.item != null || ui.show !== "all" || ui.cpu > 0 || !!ui.text.trim();

  function chip(host, n) {
    const t = n.tag;
    if (t?.item != null)
      return h("a", { "data-op": "show", class: `ptag src-${t.source}`, href: `/item/${t.item}`, title: `${t.source}: ${t.via}`, onclick: (e) => { e.preventDefault(); openDetails({ kind: "item", id: t.item }); } },
        `#${t.item} ${t.title ?? ""}`.trim());
    const key = `${host}:${n.pid}`;
    if (tagging === key)
      return h("form", { class: "ptagform", onsubmit: async (e) => {
          e.preventDefault();
          const item = Number(e.target.elements.item.value);
          if (!item) return;
          const r = await op("proc.tag", { target: String(n.pid), item, host }, { refresh: false });
          if (r.ok) { tagging = null; toast(`tagged ${n.exe} (${n.pid}) to #${item}`); poll(); }
        } },
        h("input", { "data-op": "proc.tag", name: "item", type: "number", min: "1", placeholder: "item #", "aria-label": `item id for process ${n.pid}`, autofocus: true }),
        h("button", { "data-op": "proc.tag", type: "submit" }, "Tag"),
        h("button", { "data-op": "ui:display", type: "button", onclick: () => { tagging = null; draw(); } }, "✕"));
    return h("span", { class: "punassigned" }, t?.pane ? `pane ${t.pane}, no item` : "unassigned",
      h("button", { "data-op": "proc.tag", class: "ptagbtn", title: "tag this process to a board item", onclick: () => { tagging = key; draw(); } }, "tag"));
  }

  function row(host, n, depth, kids, isOpen) {
    const key = `${host}:${n.pid}`;
    const toggle = kids
      ? h("button", { "data-op": "ui:display", class: "ptoggle", "aria-expanded": String(isOpen), title: isOpen ? "fold" : "unfold", onclick: () => { if (isOpen) { open.delete(key); shut.add(key); } else { shut.delete(key); open.add(key); } draw(); } }, isOpen ? "▾" : "▸")
      : h("span", { class: "ptoggle" });
    const sub = kids ? h("span", { class: "muted psub", title: "this process and everything below it" }, ` ${n.total.count} · ${n.total.cpu.toFixed(1)}% · ${mb(n.total.mem_bytes)}`) : null;
    return h("tr", { class: `prow${n.tag?.item != null ? " tagged" : ""}`, "data-host": host, "data-pid": String(n.pid), "data-item": n.tag?.item ?? "" },
      h("td", { class: "n muted" }, String(n.pid)),
      h("td", { class: "pcmd mono", title: n.cmd, style: `padding-left:${depth * 14}px` }, ui.mode === "tree" ? toggle : null, n.cmd, sub),
      h("td", {}, chip(host, n)),
      h("td", { class: "n" }, n.cpu.toFixed(1)),
      h("td", { class: "n" }, mb(n.mem_bytes)),
      h("td", { class: "n" }, ago(n.elapsed_s)),
      h("td", { class: "muted" }, n.state),
      h("td", { class: "muted" }, n.user));
  }

  /** The tree with folded system processes lifted out (their children move up), as [node, depth, children] rows. */
  function treeRows(host, roots) {
    const out = [];
    const tagged = (n) => n.tag?.item != null || n.children.some(tagged);
    const visible = (ns) => ns.flatMap((n) => (n.noise && !ui.system ? visible(n.children) : [n]));
    const keep = (n) => matches(n) || visible(n.children).some(keep);
    const go = (ns, depth) => {
      for (const n of ns) {
        if (filtering() && !keep(n)) continue;
        const kids = visible(n.children);
        const key = `${host}:${n.pid}`;
        // Open by default: the first level, and every branch that leads to a tagged process.
        const isOpen = kids.length > 0 && (filtering() || open.has(key) || (!shut.has(key) && (depth < 1 || kids.some(tagged))));
        out.push([n, depth, kids.length > 0, isOpen]);
        if (isOpen) go(kids, depth + 1);
      }
    };
    // Roots with a tagged process at or under them first, then by their subtree's CPU.
    go(visible(roots).sort((a, b) => tagged(b) - tagged(a) || b.total.cpu - a.total.cpu), 0);
    return out;
  }

  function hostSection(x) {
    const head = h("h3", {}, x.host, " ", h("span", { class: "muted" }, x.local ? "this machine" : "ssh"));
    if (!x.reachable)
      return h("section", { class: "pcard unreachable", "data-host": x.host }, head, h("p", { class: "cbad" }, `Unreachable: ${x.error ?? "no answer"}. Tried again with backoff; no rows are shown until it answers.`));
    let rows;
    if (ui.mode === "tree") rows = treeRows(x.host, x.roots);
    else { rows = []; walk(x.roots, (n) => { if ((ui.system || !n.noise) && matches(n)) rows.push([n, 0, false, false]); }); rows.sort((a, b) => b[0].cpu - a[0].cpu); }
    const shown = rows.slice(0, MAX_ROWS);
    return h("section", { class: "pcard", "data-host": x.host }, head,
      h("p", { class: "muted small" }, `${x.count} processes, ${x.tagged} tagged to an item · read ${x.at ? ago(Math.max(0, Math.round((Date.now() - x.at) / 1000))) : "?"} ago`),
      shown.length
        ? h("div", { class: "pwrap" }, h("table", { class: "ctable ptable" },
            h("thead", {}, h("tr", {}, ...["pid", "command", "item", "%CPU", "mem", "age", "state", "user"].map((c, i) => h("th", { class: [0, 3, 4, 5].includes(i) ? "n" : "" }, c)))),
            h("tbody", {}, shown.map(([n, d, kids, isOpen]) => row(x.host, n, d, kids, isOpen)))))
        : h("p", { class: "muted cempty" }, "no process matches"),
      rows.length > MAX_ROWS ? h("p", { class: "muted small" }, `…${rows.length - MAX_ROWS} more; narrow the search`) : null);
  }

  function toolbar() {
    const set = (k) => (e) => { ui[k] = e.target.type === "checkbox" ? e.target.checked : e.target.type === "number" ? Number(e.target.value) || 0 : e.target.value; draw(); };
    return h("div", { class: "ptools" },
      h("span", { class: "fview" }, ["tree", "rows"].map((m) => h("button", { "data-op": "procs", class: ui.mode === m ? "on" : "", "data-mode": m, "aria-pressed": String(ui.mode === m), onclick: () => { ui.mode = m; box.querySelectorAll(".ptools .fview button").forEach((b) => b.classList.toggle("on", b.dataset.mode === m)); draw(); } }, m === "tree" ? "Tree" : "Rows"))),
      h("input", { "data-op": "procs", type: "search", class: "psearch", placeholder: "command, pid…", "aria-label": "search processes", oninput: set("text") }),
      h("select", { "data-op": "procs", "aria-label": "which processes", onchange: set("show") }, ["all", "tagged", "unassigned"].map((v) => h("option", { value: v }, v))),
      h("label", { class: "muted small" }, "CPU ≥ ", h("input", { "data-op": "procs", type: "number", min: "0", step: "1", value: "0", class: "pcpu", "aria-label": "minimum CPU percent", oninput: set("cpu") })),
      h("label", { class: "muted small" }, h("input", { "data-op": "procs", type: "checkbox", "aria-label": "show system processes", onchange: set("system") }), " system processes"),
      ui.item != null ? h("span", { class: "chip pitem" }, `item #${ui.item}`, h("button", { "data-op": "procs", title: "all items", onclick: () => { ui.item = null; const u = new URL(location.href); u.searchParams.delete("item"); history.replaceState(history.state, "", u); box.querySelector(".pitem")?.remove(); draw(); } }, "✕")) : null);
  }

  function draw() {
    if (!list) return;
    if (!data) { list.replaceChildren(h("p", { class: "muted" }, "Reading processes…")); return; }
    list.replaceChildren(...data.hosts.map(hostSection));
    list.querySelector(".ptagform input")?.focus();
  }

  async function poll() {
    try {
      const r = await fetch("/api/procs");
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json();
      if (data && d.version && d.version === data.version) return; // same pass (the server answered 304)
      data = d;
      if (!tagging) draw();
    } catch (e) { if (list) list.replaceChildren(h("p", { class: "cbad" }, `processes: ${e.message}`)); }
  }

  globalThis.Procs = {
    /** The Processes section, appended once under the compute cards; it re-renders only its list. */
    mount(parent) {
      box = h("section", { class: "procs", id: "procs" }, h("div", { class: "sect-head" }, h("h2", {}, "Processes ", h("span", { class: "muted" }, "per machine, each with the item it works for"))), toolbar());
      list = h("div", { class: "plist" });
      box.append(list);
      parent.append(box);
      draw();
      poll();
      timer = setInterval(poll, POLL_MS);
    },
    unmount() { clearInterval(timer); timer = null; box = list = null; },
  };
})();
