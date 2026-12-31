// One machine's cleanup page (/work/compute/<machine>/cleanup, storage-autoclean.ts cleanupPage), nested under that
// machine on Resources: free disk against its floor, then what is left by criticality, then what went. The Board's cards
// open their subpages (public/card-routes.js); this is the one page the glance draws in the Board's place, from the
// data it already reads (public/glance.js hands it ctx).
(() => {
  const GiB = 2 ** 30;
  const gb = (b) => (b == null ? "–" : b >= 100 * GiB ? `${Math.round(b / GiB)}G` : `${(b / GiB).toFixed(1)}G`);

  // ---- the frame ----
  /** { title, stats: [{ label, value, state }], actions: [Nodes], body: [Nodes], cls } */
  function frame(o) {
    return h("section", { class: `cv${o.cls ? ` ${o.cls}` : ""}`, "aria-label": o.title },
      h("header", { class: "cvhead" },
        h("h2", { class: "cvtitle" }, o.title),
        h("div", { class: "cvstats" }, ...(o.stats ?? []).filter(Boolean).map((s) => h("span", { class: `cvstat${s.state ? ` s-${s.state}` : ""}` }, h("b", {}, s.value), " ", h("span", { class: "muted" }, s.label)))),
        h("span", { class: "spacer" }),
        h("div", { class: "cvacts" }, ...(o.actions ?? []).filter(Boolean))),
      h("div", { class: "cvbody" }, ...[].concat(o.body ?? []).filter(Boolean)));
  }
  const link = (href, label, op = "focus", cls = "chip") => h("a", { "data-op": op, class: cls, href }, label);
  const empty = (text) => h("p", { class: "muted cvempty" }, text);
  const section = (title, ...kids) => h("section", { class: "cvsect" }, h("h3", {}, title), ...kids);

  // ---- the page ----
  // What the last scan listed, by danger tier (storage-tiers.ts, drawn by public/cleanup-list.js): Trivial ticked on load,
  // Careful and Dangerous unticked; one Apply cleans exactly what is ticked. Then what went, each with its restore line.
  const cleanupData = new Map(); // machine → { at, v }
  let cleanupDry = false, dropIgnored = false; // dry run; "drop ignored files" (a dangerous worktree's ignored files go too)
  /** A board op from the page (op() in app.js), then the page reads again. */
  async function cleanOp(x, machine, name, args) {
    const r = await op(name, args, { refresh: false });
    if (r.ok) { toast(String(r.result?.compact ?? "done").split("\n")[0]); cleanupData.delete(machine); x.render?.(); }
    return r;
  }
  const copyLine = (line, label) => h("button", { type: "button", "data-op": "ui:copy-text", title: line, onclick: () => navigator.clipboard?.writeText(line).then(() => toast(`copied: ${line}`), () => toast("couldn't copy", "err")) }, label);
  function cleanup(x) {
    const machine = x.params?.machine ?? "";
    const got = cleanupData.get(machine);
    const node = h("div", { class: "cvcleanupwrap" });
    const draw = (v) => node.replaceChildren(cleanupFrame(x, machine, v));
    if (got) draw(got.v); else node.append(frame({ title: `Cleanup · ${machine}`, body: empty("reading the last scan…") }));
    if (!got || Date.now() - got.at > 15_000) fetch(`/api/storage/cleanup?machine=${encodeURIComponent(machine)}`).then((r) => r.json()).then((v) => { cleanupData.set(machine, { at: Date.now(), v }); if (node.isConnected) draw(v); else x.render?.(); }).catch(() => {}); // a newer draw replaced this node: draw again with the answer
    return node;
  }
  /** Apply and Scan now run in the background on the server (storage.apply, storage.find): read the run until it ends, then say what it did. */
  function watchCleanup(x, machine) {
    toast(`${machine}: working… (a recovery card before each delete)`);
    const t = setInterval(async () => {
      let v = null;
      try { v = await (await fetch("/api/storage/find")).json(); } catch { return; }
      const run = v.runs.find((r) => r.host.toLowerCase() === machine.toLowerCase());
      if (!run || run.state === "running") return;
      clearInterval(t);
      toast(run.state === "failed" ? `${machine}: ${run.error}` : run.note?.cleaned?.line ?? `nothing to clean on ${machine}`, run.state === "failed" ? "err" : "");
      cleanupData.delete(machine); x.render?.();
    }, 2000);
  }
  function cleanupFrame(x, machine, v) {
    const ago = (s) => (s == null ? "–" : x.age ? x.age(s) : `${Math.round(s / 60)}m`);
    const d = v.disk, redraw = () => x.render?.();
    const keep = (r, off = false) => h("button", { type: "button", "data-op": "storage.keep", title: off ? "list it in its tier again" : "the scan lists it under Kept by you, unticked, until you unkeep it", onclick: async () => { const res = await op("storage.keep", { machine, path: r.path, ...(off ? { off: true } : {}) }, { refresh: false }); if (res.ok) { toast(res.result.compact); cleanupData.delete(machine); redraw(); } } }, off ? "Unkeep" : "Keep");
    const acts = (r) => [r.section === "trivial" ? null : keep(r), copyLine(r.terminal, "Terminal")].filter(Boolean);
    const all = CleanupList.rowsOf(v), sum = CleanupList.summary(machine, v);
    const stats = [
      d ? { label: `free · floor ${d.floor_pct}%`, value: `${gb(d.free)} (${d.free_pct}%)`, state: d.level === "ok" ? "green" : d.level === "low" ? "red" : "amber" } : { label: "disk", value: "not read yet" },
      d?.full_in_s ? { label: "until full at this pace", value: ago(d.full_in_s), state: d.full_in_s < 3 * 86_400 ? "red" : null } : null,
      { label: "dangerous", value: v.dangerous.length, state: v.dangerous.length ? "amber" : "green" },
      v.scan ? { label: v.scan.ok ? `since the last scan (${v.scan.trigger})` : `since the scan failed: ${v.scan.error}`, value: ago(v.scan.age_s), state: v.scan.ok ? null : "red" } : { label: "scan", value: "not yet" },
    ];
    return frame({ title: `Cleanup · ${machine}`, cls: "cv-cleanup", stats,
      actions: [
        // One Apply cleans exactly what is ticked: trivial and careful rows checked again with a card before each delete,
        // dangerous rows only after their recovery cards are shown to the owner. No new scan.
        h("button", { type: "button", id: "cleanup-page-apply", "data-op": "storage.apply", class: "primary", disabled: sum.n && !v.scanning ? null : "",
          title: "cleans exactly what is ticked: trivial and careful rows each checked again with a recovery card first; dangerous rows only after you see their recovery cards (your owner session); no new scan",
          onclick: async () => { if (await CleanupList.apply(machine, v, redraw, { dry: cleanupDry, dropIgnored, done: () => cleanupData.delete(machine) })) watchCleanup(x, machine); } },
          v.scanning ? "Working…" : `Apply (${sum.n}, ${CleanupList.size(sum.bytes)})${cleanupDry ? " dry run" : ""}`),
        h("button", { type: "button", "data-op": "storage.find", class: "secondary", title: "scans this machine again now (it also scans by itself every few hours); it lists, it cleans nothing",
          onclick: async () => { const r = await op("storage.find", { machines: [machine] }, { refresh: false }); if (r.ok) watchCleanup(x, machine); } }, "Scan now"),
        CleanupList.selectAll(machine, all, redraw, `Select all on ${machine}`),
        h("label", { class: "muted small", title: "every button on this page says what it would do and deletes nothing" }, h("input", { type: "checkbox", "data-op": "ui:display", checked: cleanupDry, onchange: (e) => { cleanupDry = e.target.checked; redraw(); } }), " dry run"),
        link(`/fleet/resources?m=${encodeURIComponent(machine)}`, "Resources", "compute")],
      body: [
        h("p", { class: "muted small" }, "Trivial rows are ticked; tick Careful or Dangerous ones to clean them too. A recovery card is written before every delete. ",
          v.partial ? h("span", { class: "risky" }, `${v.partial}: its git rows are the last scan's. `) : null,
          v.scan?.cleaned ? h("span", {}, `Last run: ${v.scan.cleaned.line}.`) : null),
        ...CleanupList.ownerPanel(redraw),
        ...CleanupList.tiers(machine, v, redraw, { acts }),
        v.dangerous.some((r) => r.how === "owner") ? h("label", { class: "muted small", title: "a dangerous worktree's ignored files (build output, .env files): its card names them but never copies them; unticked, such a worktree stays" },
          h("input", { type: "checkbox", "data-op": "ui:display", checked: dropIgnored, onchange: (e) => { dropIgnored = e.target.checked; } }), " drop ignored files of the dangerous worktrees I remove") : null,
        section(`Recently cleaned (${v.recent.length})`, v.recent.length ? h("table", { class: "cvtable cvcleanup" }, h("tbody", {}, ...v.recent.map((c) => h("tr", { title: c.recipe },
          h("td", { class: "mono" }, c.label), h("td", { class: "muted" }, c.kind), h("td", { class: "n" }, gb(c.bytes)), h("td", { class: "muted" }, x.age ? `${x.age(Math.floor(Date.now() / 1000) - c.at)} ago` : ""), h("td", {}, c.outcome),
          h("td", {}, h("button", { type: "button", "data-op": "storage.restore", title: "brings it back into a fresh folder (never over anything), or says how it regenerates", onclick: () => cleanOp(x, machine, "storage.restore", { ref: c.restore.replace(/^chaos storage restore /, "").replace(/ --apply$/, ""), ...(cleanupDry ? {} : { apply: true }) }) }, cleanupDry ? "Restore (dry run)" : "Restore")))))) : empty("nothing in the last 30 days")),
        v.kept.length ? h("details", { class: "cvsect" }, h("summary", { "data-op": "ui:display" }, `Kept by you (${v.kept.length})`), CleanupList.table(machine, v.kept, redraw, 1000, (r) => [keep(r, true), copyLine(r.terminal, "Terminal")])) : null,
      ] });
  }

  globalThis.CleanupPage = { render: cleanup };
  // glance.js draws before this file loads, so the page's own URL would show the overview until some data changed: draw now.
  if (globalThis.Route?.isGlancePage(Route.parse(location.pathname, location.search))) globalThis.Glance?.render();
})();
