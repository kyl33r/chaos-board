// Panes audit on the Fleet page (docs/panes-audit.md): every cmux window, one row per workspace with its
// recommendation (close, merge, keep) and reason, expandable to its tabs and their facts. The owner's buttons
// preview first (op panes.close / panes.merge without apply), then confirm; a tab where a process runs asks
// the owner to type "force". Every applied cmux call is a ledger row. Refreshes every 30 s while open.
(() => {
  const POLL_MS = 30_000;
  let root = null, timer = null, data = null, busy = false;
  const open = new Set(); // workspace ids shown expanded
  const age = (s) => (s == null ? "–" : s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 172800 ? `${(s / 3600).toFixed(1)}h` : `${(s / 86400).toFixed(1)}d`);
  const mb = (b) => (b == null ? "–" : b >= 1e9 ? `${(b / 1e9).toFixed(1)}G` : `${Math.round(b / 1e6)}M`);
  const ago = (t) => (t == null || !data ? "–" : `${age(Math.max(0, Math.floor(data.at / 1000) - t))} ago`);
  const KIND = { terminal: "term", markdown: "md", browser: "web" };
  const REC = { close: "CLOSE", merge: "MERGE", keep: "keep" };

  function runs(r) {
    if (r.what === "nothing") return "";
    if (r.what === "command") return `runs ${r.command}`;
    if (r.what === "shell") return r.state === "exited" ? "agent exited" : "shell";
    if (r.what === "unknown") return "?";
    return `${r.what} ${r.state ?? "?"}`;
  }

  /** Preview, confirm (or have the owner type "force"), then apply; the result's first line as a toast. */
  async function act(kind, args, label) {
    if (busy) return;
    busy = true;
    try {
      const pre = kind === "merge" ? await op("panes.merge", args, { refresh: false }) : await op("panes.close", args, { refresh: false });
      if (!pre.ok) return;
      const steps = pre.result.steps;
      if (!steps.length) return toast("nothing to do");
      const forceable = steps.some((s) => s.refused && /--force/.test(s.refused));
      const hard = steps.filter((s) => s.refused && !/--force/.test(s.refused));
      if (hard.length === steps.length) return toast(`refused: ${hard[0].refused}`);
      let force = false;
      if (forceable) {
        const typed = prompt(`${label}\n\nA process runs there (an agent or a command); closing ends it.\nType force to close it anyway.`);
        if (typed === null) return;
        if (typed.trim() !== "force") return toast("not forced: nothing closed");
        force = true;
      } else if (!confirm(`${label}?\n\n${pre.result.compact}`)) return;
      const out = kind === "merge" ? await op("panes.merge", { ...args, apply: true }, { refresh: false }) : await op("panes.close", { ...args, apply: true, force }, { refresh: false });
      if (out.ok) toast(out.result.compact.split("\n")[0]);
    } finally { busy = false; load(); }
  }

  const btn = (op, label, onclick, title) => h("button", { class: "small", "data-op": op, title, onclick: (e) => { e.stopPropagation(); onclick(); } }, label);

  function tabRow(t) {
    const facts = [];
    if (t.board) facts.push(h("span", { class: "mono" }, t.board.pane));
    if (t.ledger) facts.push(h("span", { class: t.ledger.finished ? "muted" : "pwarn", title: t.ledger.title }, ` D${t.ledger.id} ${t.ledger.finished ? t.ledger.status : "in progress"}`));
    if (t.handoff) facts.push(h("span", { class: "muted", title: t.handoff }, " handoff"));
    if (t.file) facts.push(h("span", { class: t.file.exists === false ? "pbad" : "muted", title: t.file.path ?? "" }, t.file.exists === false ? " file gone" : t.file.path ? "" : " path unknown"));
    if (t.url) facts.push(h("span", { class: t.url_up === false ? "pbad" : "muted", title: t.url }, t.url_up === false ? " down" : t.url_up ? " up" : ""));
    if (t.duplicate_of) facts.push(h("span", { class: "muted" }, " duplicate"));
    const closer = t.protected === "self" ? null
      : btn("panes.close", t.running ? "Force close…" : "Close", () => act("close", { targets: t.surface }, `Close tab "${t.title}" in ${t.workspace_title}`), t.running ? "a process runs here: you type force to close it" : "close this tab (preview first)");
    return h("tr", { class: `ptab p-${t.rec}` },
      h("td", {}), h("td", { class: "mono muted" }, KIND[t.kind] ?? t.kind),
      h("td", { class: "ptitle", title: t.title }, t.title, t.protected ? h("span", { class: "muted" }, ` (${t.protected === "self" ? "you" : "master"})`) : null),
      h("td", { class: "n muted", title: "first seen" }, age(t.age_s)), h("td", { class: "n", title: t.activity_from ? `last ${t.activity_from}` : "no activity on record" }, ago(t.last_activity)),
      h("td", { class: t.runs.state === "waiting" ? "pwarn" : "" }, runs(t.runs)),
      h("td", { class: "n muted" }, t.cpu == null ? "–" : `${t.cpu.toFixed(0)}%`), h("td", { class: "n muted" }, mb(t.mem)),
      h("td", {}, facts),
      h("td", { class: `prec r-${t.rec}` }, REC[t.rec]), h("td", { class: "pwhy", title: t.why }, t.why),
      h("td", {}, closer));
  }

  function wsRows(w) {
    const shown = open.has(w.id);
    const toggle = () => { shown ? open.delete(w.id) : open.add(w.id); render(); };
    const action = w.rec === "close" ? btn("panes.close", "Close workspace", () => act("close", { targets: w.id }, `Close workspace "${w.title}" (${w.tabs.length} tabs)`))
      : w.rec === "merge" && w.into ? btn("panes.merge", `Merge into ${w.into.title}`, () => act("merge", { workspaces: w.id, into: w.into.id }, `Merge "${w.title}" into "${w.into.title}"`))
      : null;
    const row = h("tr", { class: `pws p-${w.rec}`, "data-key": `ws:${w.id}`, onclick: toggle }, // ?item=ws:<id> (public/view.js)
      h("td", { class: "ptoggle" }, shown ? "▾" : "▸"), h("td", { class: "n muted" }, `${w.tabs.length}`),
      h("td", { class: "ptitle", title: w.title }, h("b", {}, w.title), w.project ? h("span", { class: "muted" }, ` ${w.project}`) : null),
      h("td", {}), h("td", { class: "n" }, ago(w.last_activity)), h("td", {}),
      h("td", { class: "n muted" }, w.cpu == null ? "–" : `${w.cpu.toFixed(0)}%`), h("td", { class: "n muted" }, mb(w.mem)),
      h("td", { class: "muted" }, w.counts.close ? `${w.counts.close} close` : ""),
      h("td", { class: `prec r-${w.rec}` }, REC[w.rec]), h("td", { class: "pwhy", title: w.why }, w.why),
      h("td", {}, action));
    return [row, ...(shown ? w.tabs.map(tabRow) : [])];
  }

  function render() {
    if (!root) return;
    const head = h("div", { class: "sect-head" },
      h("h2", {}, "Panes ", h("span", { class: "muted" }, data?.ok ? `close, merge or keep · updated ${new Date(data.at).toLocaleTimeString()}` : "every cmux window, workspace and tab")),
      h("button", { class: "small", "data-op": "panes.audit", onclick: () => load() }, "Refresh"));
    if (!data) return root.replaceChildren(h("section", { class: "paudit" }, head, h("p", { class: "muted" }, "Loading…")));
    if (!data.ok) return root.replaceChildren(h("section", { class: "paudit" }, head, h("p", { class: "muted" }, data.error)));
    const c = data.counts;
    const counts = `${c.windows} windows · ${c.workspaces} workspaces · ${c.tabs} tabs · close ${c.close_workspaces} workspaces and ${c.close_tabs} tabs · merge ${c.merge} · keep ${c.keep}`;
    root.replaceChildren(h("section", { class: "paudit" }, head,
      h("p", { class: "fcounts" }, counts, data.top ? null : h("span", { class: "muted" }, " · cmux top unreadable: CPU, memory and processes unknown")),
      h("p", { class: "muted small" }, `Close: finished and idle over ${data.idle_hours} h, a duplicate, a dead local link or a missing file. Merge: workspaces of at most ${data.merge_max_tabs} tabs sharing a project or label. Buttons preview first; every applied change is a ledger row.`),
      data.windows.map((w) => h("div", { class: "ptable" }, h("h3", {}, `Window ${w.index + 1}`, h("span", { class: "muted" }, ` ${w.workspaces.length} workspaces`)),
        h("table", { class: "ctable" }, h("tbody", {}, w.workspaces.flatMap(wsRows)))))));
  }

  async function load() {
    const r = await op("panes.audit", {}, { quiet: true, refresh: false });
    if (r.ok) data = r.result;
    else if (!data) data = { ok: false, error: r.error };
    render();
  }

  (globalThis.PanesAudit ??= {}).mount = (el) => { root = el; render(); load(); timer = setInterval(() => { if (!busy) load(); }, POLL_MS); };
  globalThis.PanesAudit.unmount = () => { clearInterval(timer); timer = null; root = null; };
})();
