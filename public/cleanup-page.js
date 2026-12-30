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
  // Auto-clean (storage-autoclean.ts) deletes the safe classes by itself; this page is what it left: Needs you (never
  // auto-deleted), Ready to clean (ticked; one Apply cleans them), Recently cleaned (each with its recovery card's restore line).
  const cleanupData = new Map(); // machine → { at, v }
  let cleanupDry = false, ownerHint = false, dropIgnored = false; // dry run; the "run chaos owner login once" line; "drop ignored files"
  /**
   * What only the owner may do (remove a worktree with unique work, clear caches no grant covers): sent with this browser's
   * owner session (owner-session.ts: its cookie and CSRF token). With none, the page says to run `chaos owner login` once.
   */
  async function ownerClean(x, body, machine) {
    let s = null;
    try { s = await (await fetch("/api/owner/session", { cache: "no-store" })).json(); } catch {}
    if (!s?.owner) { ownerHint = true; x.render?.(); return; }
    const r = await fetch("/api/storage/owner", { method: "POST", headers: { "content-type": "application/json", "x-chaos-csrf": s.csrf }, body: JSON.stringify({ ...body, machine, apply: !cleanupDry, ...(dropIgnored ? { drop_ignored: true } : {}) }) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { if (j.code === "owner_login") { ownerHint = true; x.render?.(); } else toast(j.error ?? "failed", "err"); return; }
    toast(String(j.result?.compact ?? "done").split("\n")[0]);
    cleanupData.delete(machine); x.render?.();
  }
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
    const d = v.disk;
    const row = (r, acts) => h("tr", { class: `cvcrow s-${r.section}`, title: r.why },
      h("td", { class: "mono" }, r.label), h("td", { class: "muted" }, r.cls), h("td", { class: "n" }, gb(r.bytes)), h("td", { class: "n muted" }, r.age_d == null ? "–" : `${r.age_d} d`), h("td", {}, r.why), h("td", { class: "cvcacts" }, ...acts(r)));
    const table = (rows, acts) => h("table", { class: "cvtable cvcleanup" }, h("thead", {}, h("tr", {}, ...["what", "class", "size", "age", "why", ""].map((t) => h("th", {}, t)))), h("tbody", {}, ...rows.map((r) => row(r, acts))));
    const keep = (r, off = false) => h("button", { type: "button", "data-op": "storage.keep", onclick: async () => { const res = await op("storage.keep", { machine, path: r.path, ...(off ? { off: true } : {}) }, { refresh: false }); if (res.ok) { toast(res.result.compact); cleanupData.delete(machine); x.render?.(); } } }, off ? "Unkeep" : "Keep");
    const btn = (label, title, onclick, op = "ui:owner-clean") => h("button", { type: "button", "data-op": op, title, onclick }, cleanupDry ? `${label} (dry run)` : label);
    const needsActs = (r) => [keep(r),
      r.clean?.startsWith("chaos storage clean-path") ? btn("Clean with recovery bundle", "the owner's call: its recovery card (a bundle of its unpushed commits, a patch of its changes) first, then git worktree remove --force; the branch stays", () => ownerClean(x, { action: "clean-path", path: r.path }, machine))
        : r.clean ? copyLine(r.clean, r.clean.startsWith("fleetq") ? "Clean (fleetq archives it)" : "Clean") : null,
      copyLine(r.terminal, "Open in terminal")].filter(Boolean);
    const stats = [
      d ? { label: `free · floor ${d.floor_pct}%`, value: `${gb(d.free)} (${d.free_pct}%)`, state: d.level === "ok" ? "green" : d.level === "low" ? "red" : "amber" } : { label: "disk", value: "not read yet" },
      d?.full_in_s ? { label: "until full at this pace", value: ago(d.full_in_s), state: d.full_in_s < 3 * 86_400 ? "red" : null } : null,
      { label: "need you", value: v.needs.length, state: v.needs.length ? "amber" : "green" },
      v.scan ? { label: v.scan.ok ? `since the last scan (${v.scan.trigger})` : `since the scan failed: ${v.scan.error}`, value: ago(v.scan.age_s), state: v.scan.ok ? null : "red" } : { label: "scan", value: "not yet" },
    ];
    return frame({ title: `Cleanup · ${machine}`, cls: "cv-cleanup", stats,
      actions: [(() => {
          // One Apply cleans what is ticked under Ready to clean: each checked again, a recovery card first. No new scan.
          const sum = CleanupList.summary(machine, v.ready);
          return h("button", { type: "button", "data-op": "storage.apply", class: "primary", disabled: sum.n && !v.scanning ? null : "", title: "cleans every ticked row below: each checked again (in use, pinned, changed, unique work), a recovery card before each delete; no new scan",
            onclick: async () => { const r = await op("storage.apply", { machine, ...(sum.ids ? { items: sum.ids } : {}), ...(cleanupDry ? { dry_run: true } : {}) }, { refresh: false }); if (r.ok) watchCleanup(x, machine); } },
            v.scanning ? "Working…" : `Apply (${sum.n}, ${CleanupList.size(sum.bytes)})${cleanupDry ? " dry run" : ""}`);
        })(),
        h("button", { type: "button", "data-op": "storage.find", class: "secondary", title: "scans this machine again now (it also scans by itself every few hours); it lists, it cleans nothing unless auto-clean is on",
          onclick: async () => { const r = await op("storage.find", { machines: [machine] }, { refresh: false }); if (r.ok) watchCleanup(x, machine); } }, "Scan now"),
        h("label", { class: "muted small", title: "every button on this page says what it would do and deletes nothing" }, h("input", { type: "checkbox", "data-op": "ui:display", checked: cleanupDry, onchange: (e) => { cleanupDry = e.target.checked; x.render?.(); } }), " dry run"),
        link(`/fleet/resources?m=${encodeURIComponent(machine)}`, "Resources", "compute")],
      body: [
        h("p", { class: "muted small" }, v.auto?.on ? `Auto-clean is on: each scan also cleans the ready rows by itself. ` : "The scan lists what is safe to clean; Apply cleans what you leave ticked. ",
          "A recovery card is written before every delete; no cache is cleared while a fleetq job runs here.",
          v.scan?.cleaned ? h("span", {}, ` Last run: ${v.scan.cleaned.line}.`) : null),
        ownerHint ? h("div", { class: "cvhint", role: "status" }, "That one is yours to do: run ", h("code", {}, "chaos owner login"), " once in a terminal of your own; its link opens the board as you, then press it again. ", copyLine("chaos owner login", "Copy"),
          " ", h("button", { type: "button", "data-op": "ui:display", onclick: () => { ownerHint = false; x.render?.(); } }, "Dismiss")) : null,
        section(`Needs you (${v.needs.length})`, ...(v.needs.length ? [h("label", { class: "muted small", title: "Clean with recovery bundle also removes a worktree's ignored files (build output, .env files): the card names them but never copies them" },
          h("input", { type: "checkbox", "data-op": "ui:display", checked: dropIgnored, onchange: (e) => { dropIgnored = e.target.checked; } }), " drop ignored files"), table(v.needs, needsActs)] : [empty("nothing needs you")])),
        section(`Ready to clean (${v.ready.length})`, v.ready.length ? CleanupList.table(machine, v.ready, () => x.render?.(), 1000) : empty(v.scan ? "nothing: the last scan found nothing safe to clean" : "not scanned yet: Scan now")),
        section(`Recently cleaned (${v.recent.length})`, v.recent.length ? h("table", { class: "cvtable cvcleanup" }, h("tbody", {}, ...v.recent.map((c) => h("tr", { title: c.recipe },
          h("td", { class: "mono" }, c.label), h("td", { class: "muted" }, c.kind), h("td", { class: "n" }, gb(c.bytes)), h("td", { class: "muted" }, x.age ? `${x.age(Math.floor(Date.now() / 1000) - c.at)} ago` : ""), h("td", {}, c.outcome), h("td", {}, btn("Restore", "brings it back into a fresh folder (never over anything), or says how it regenerates", () => cleanOp(x, machine, "storage.restore", { ref: c.restore.replace(/^chaos storage restore /, "").replace(/ --apply$/, ""), ...(cleanupDry ? {} : { apply: true }) }), "storage.restore")))))) : empty("nothing in the last 30 days")),
        v.kept.length ? h("details", { class: "cvsect" }, h("summary", { "data-op": "ui:display" }, `Kept by you (${v.kept.length})`), table(v.kept, (r) => [keep(r, true), copyLine(r.terminal, "Open in terminal")])) : null,
      ] });
  }

  globalThis.CleanupPage = { render: cleanup };
  // glance.js draws before this file loads, so the page's own URL would show the overview until some data changed: draw now.
  if (globalThis.Route?.isGlancePage(Route.parse(location.pathname, location.search))) globalThis.Glance?.render();
})();
