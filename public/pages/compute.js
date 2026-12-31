// Resources page (/fleet/resources): one card per MACHINE (public/machines.js folds every source's spelling of a
// machine into one), each with its facts (each naming its source), its services as chips (fleetq, the probe that
// reads it, this board, the configured ones; a chip opens its detail in place) and its heavy work as one count row.
// One top bar picks the machines and the resource and holds the actions; every section below shows only the
// selection. Polls every 5 s while mounted; the server caches remote probes for 60 s.
(() => {
  const POLL_MS = 5000;
  let timer = null;
  let root = null; // the host cards; the Processes section (procs.js) sits below them and renders itself
  let lastKey = "";

  const GiB = 2 ** 30;
  const gb = (b) => (b == null ? "–" : b >= 100 * GiB ? `${Math.round(b / GiB)}G` : `${(b / GiB).toFixed(1)}G`);
  const num = (n) => (n == null ? "–" : n.toFixed(1));
  function age(s) {
    if (s == null) return "–";
    if (s < 90) return `${s}s`;
    if (s < 5400) return `${Math.round(s / 60)}m`;
    if (s < 172800) return `${(s / 3600).toFixed(1)}h`;
    return `${Math.round(s / 86400)}d`;
  }

  const stat = (label, value, sub, hot) =>
    h("div", { class: `cstat${hot ? " hot" : ""}` }, h("div", { class: "clabel" }, label), h("div", { class: "cval" }, value), sub ? h("div", { class: "csub muted", title: sub }, sub) : null);

  function jobTable(rows, queued) {
    if (!rows.length) return h("p", { class: "muted cempty" }, queued ? "queue empty" : "no jobs running");
    return h("table", { class: "ctable" },
      h("thead", {}, h("tr", {}, queued ? h("th", { class: "n" }, "#") : null, h("th", {}, "id"), h("th", {}, "repo / check"), h("th", {}, "label / pane"), h("th", { class: "n" }, queued ? "waiting" : "age"), h("th", { class: "n" }, queued ? "reserve" : "memory"))),
      h("tbody", {}, rows.map((j, n) => h("tr", {},
        queued ? h("td", { class: "n muted" }, String(n + 1)) : null,
        h("td", { class: "mono" }, j.id, j.heavy ? h("span", { class: "ctag" }, "heavy") : null, j.priority !== "normal" ? h("span", { class: "ctag" }, j.priority) : null),
        h("td", {}, [j.repo, j.check].filter(Boolean).join(" / ") || h("span", { class: "muted" }, "command")),
        h("td", {}, [j.label, j.pane && `pane ${j.pane}`].filter(Boolean).join(" · ") || h("span", { class: "muted" }, "–"), " ", globalThis.Projects?.badgeFor({ item: j.item, items: j.items, pane: j.pane }) ?? null),
        h("td", { class: "n" }, age(j.age_s)),
        h("td", { class: "n" }, gb(j.memory_bytes))))));
  }

  function procTable(p) {
    const src = p.source === "ssh" && p.at ? `ssh probe, ${age(Math.round((Date.now() - p.at) / 1000))} ago` : p.source === "ps" ? "local ps" : "";
    let body;
    if (p.source === "off") body = h("p", { class: "muted cempty" }, "remote probe off (set hostProbe and hostSsh in config)");
    else if (p.error) body = h("p", { class: "cbad cempty" }, p.error);
    else if (!p.list.length) body = h("p", { class: "muted cempty" }, "none");
    else body = h("table", { class: "ctable" },
      h("thead", {}, h("tr", {}, h("th", {}, "command"), h("th", { class: "n" }, "%CPU"), h("th", { class: "n" }, "age"))),
      h("tbody", {}, p.list.map((r) => h("tr", {}, h("td", { class: "mono", title: r.comm }, r.comm), h("td", { class: "n" }, r.cpu.toFixed(1)), h("td", { class: "n" }, age(r.age_s))))));
    return [h("h3", {}, "Top processes ", h("span", { class: "muted" }, src)), body];
  }

  // Memory (memory.ts): the top processes by memory beside the CPU ones (same k, same row shape), the method
  // named in the header, each row's owner (run, item or pane), and a kill line for untracked heavy ones.
  function memTable(m) {
    if (!m) return [h("h3", {}, "Top memory ", h("span", { class: "muted" }, "no process read yet")), h("p", { class: "muted cempty" }, "the process poller hasn't read this machine")];
    const body = !m.top.length ? h("p", { class: "muted cempty" }, "none") : h("table", { class: "ctable" },
      h("thead", {}, h("tr", {}, h("th", {}, "command"), h("th", { class: "n" }, "memory"), h("th", {}, "owner"))),
      h("tbody", {}, m.top.map((r) => h("tr", { class: r.untracked_heavy ? "hot" : "" },
        h("td", { class: "mono", title: `pid ${r.pid} · ${r.method}` }, r.exe),
        h("td", { class: "n" }, gb(r.bytes)),
        h("td", {}, r.owner ?? (r.untracked_heavy ? h("span", { class: "chip hot", title: r.kill ? `to stop it (you run it): ${r.kill}` : "no run, no tag" }, "untracked heavy") : h("span", { class: "muted" }, "—")),
          r.kill ? h("code", { class: "ckill" }, ` ${r.kill}`) : null)))));
    return [h("h3", {}, "Top memory ", h("span", { class: "muted", title: m.method_note }, m.method)), body];
  }
  /** One line per machine: free, active, inactive (file cache), wired, compressed, pressure; available with its definition. */
  function memLine(m) {
    const s = m?.stats;
    if (!s) return null;
    const p = s.pressure;
    const lin = s.platform === "linux";
    return h("p", { class: `cmemline${p.level && p.level !== "normal" ? " hot" : ""}` },
      h("b", { title: s.available_def }, `available ${gb(s.available)}`), h("span", { class: "muted" }, ` (${s.available_def})`), " · ",
      `free ${gb(s.free)} · active ${gb(s.active)} · inactive ${gb(s.inactive)}${s.inactive_file != null ? ` (file cache ${gb(s.inactive_file)})` : ""} · ${lin ? "unevictable" : "wired"} ${gb(s.wired)} · ${lin ? "zswap" : "compressed"} ${gb(s.compressed)}`,
      s.total != null ? ` of ${gb(s.total)}` : "", " · ",
      h("span", { class: "cpressure" }, `pressure ${p.level ?? "?"}${p.detail ? ` (${p.detail})` : ""}`));
  }

  // ---- resources at a glance (docs/processes.md): four small gauges per machine, and pills that pick the detail ----
  const VIEWS = [["all", "All"], ["storage", "Storage"], ["memory", "Memory"], ["cpu", "CPU"], ["gpu", "GPU"], ["identities", "Identities"]];
  const viewNow = () => { const v = new URLSearchParams(location.search).get("res"); return VIEWS.some(([k]) => k === v) ? v : "all"; };
  function setView(v) {
    const u = new URL(location.href);
    v === "all" ? u.searchParams.delete("res") : u.searchParams.set("res", v);
    history.replaceState(history.state, "", u);
    rerender();
  }
  const pills = () => h("div", { class: "cviews", role: "tablist", "aria-label": "Detail tables" }, VIEWS.map(([k, label]) =>
    h("button", { "data-op": "ui:view", class: `chip${viewNow() === k ? " on" : ""}`, role: "tab", "aria-selected": String(viewNow() === k), onclick: () => setView(k) }, label)));
  const gauge = (label, pct, text, hot, title) => h("div", { class: `cgauge${hot ? " hot" : ""}`, title: title ?? text },
    h("span", { class: "glabel" }, label),
    h("span", { class: "gbar" }, pct == null ? null : h("span", { class: "gfill", style: `width:${Math.max(0, Math.min(100, pct)).toFixed(0)}%` })),
    h("span", { class: "gtext muted" }, text));
  function gpuBlock(g) {
    if (!g) return [h("h3", {}, "GPU"), h("p", { class: "muted cempty" }, "the process poller hasn't read this machine")];
    if (g.source === "none") return [h("h3", {}, "GPU"), h("p", { class: "muted cempty" }, g.note)];
    return [h("h3", {}, "GPU ", h("span", { class: "muted" }, g.note)),
      h("table", { class: "ctable" },
        h("thead", {}, h("tr", {}, h("th", {}, "device"), h("th", { class: "n" }, "utilization"), h("th", { class: "n" }, "memory used"), h("th", { class: "n" }, "of"))),
        h("tbody", {}, g.devices.map((d) => h("tr", {}, h("td", {}, d.name), h("td", { class: "n" }, d.util_pct == null ? "not readable" : `${d.util_pct}%`), h("td", { class: "n" }, gb(d.mem_used)), h("td", { class: "n" }, gb(d.mem_total)))))),
      g.procs == null ? h("p", { class: "muted small" }, "Per-process GPU use: not readable here.")
        : !g.procs.length ? h("p", { class: "muted small" }, "No process is using the GPU.")
        : h("table", { class: "ctable" }, h("thead", {}, h("tr", {}, h("th", { class: "n" }, "pid"), h("th", { class: "n" }, "GPU memory"))),
          h("tbody", {}, g.procs.slice(0, 8).map((p) => h("tr", {}, h("td", { class: "n mono" }, String(p.pid)), h("td", { class: "n" }, gb(p.mem))))))];
  }

  /** The main disk's free space over 24 h as a line (lower = fuller). */
  function sparkline(points) {
    if (points.length < 2) return h("span", { class: "muted small" }, "trend: not enough samples yet");
    const W = 160, H = 28, xs = points.map((p) => p.at), ys = points.map((p) => p.free);
    const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
    const pts = points.map((p) => `${(((p.at - x0) / (x1 - x0 || 1)) * W).toFixed(1)},${(H - 2 - ((p.free - y0) / (y1 - y0 || 1)) * (H - 4)).toFixed(1)}`).join(" ");
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`); svg.setAttribute("width", W); svg.setAttribute("height", H); svg.setAttribute("class", "cspark");
    svg.setAttribute("role", "img"); svg.setAttribute("aria-label", `free space over 24 h, from ${gb(ys[0])} to ${gb(ys[ys.length - 1])}`);
    const pl = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
    pl.setAttribute("points", pts); pl.setAttribute("fill", "none"); pl.setAttribute("stroke", "currentColor"); pl.setAttribute("stroke-width", "1.5");
    svg.append(pl);
    return svg;
  }
  function storageBlock(x) {
    const s = x.storage;
    if (!s) return [h("h3", {}, "Storage"), h("p", { class: "muted cempty" }, "not read yet: the process poller reads disks every storage.probe_s (300 s)")];
    const t = s.trend, m = s.main;
    const rate = t.rate_per_h == null ? "rate: needs an hour of samples" : `${t.rate_per_h < 0 ? "−" : "+"}${gb(Math.abs(t.rate_per_h))}/h free`;
    const sc = s.scan;
    return [
      h("h3", {}, "Storage ", h("span", { class: "muted" }, m ? m.label : "no main disk")),
      m ? h("p", { class: `cstoreline${s.level !== "ok" ? " hot" : ""}` },
        h("b", {}, `${gb(m.free)} free of ${gb(m.total)} (${m.free_pct}%)`), s.level === "low" ? h("span", { class: "chip hot" }, "low: on Approvals") : s.level === "warn" ? h("span", { class: "chip hot" }, "warning") : null, " ",
        sparkline(t.points), " ", h("span", { class: "muted" }, rate), t.full_in_s != null ? h("span", { class: "hotText" }, ` · full in about ${age(t.full_in_s)}`) : null) : null,
      h("table", { class: "ctable" },
        h("thead", {}, h("tr", {}, h("th", {}, "volume"), h("th", { class: "n" }, "size"), h("th", { class: "n" }, "used"), h("th", { class: "n" }, "free"), h("th", { class: "n" }, "used %"), h("th", {}, "container"))),
        h("tbody", {}, s.volumes.map((v) => h("tr", {}, h("td", { class: "mono", title: v.fs }, v.mount), h("td", { class: "n" }, gb(v.size)), h("td", { class: "n" }, gb(v.used)), h("td", { class: "n" }, gb(v.free)), h("td", { class: "n" }, `${v.pct}%`), h("td", { class: "muted" }, v.container ?? "–"))))),
      s.containers.length ? h("p", { class: "muted small" }, "APFS containers (the volumes in one share its free space, so a volume's own numbers hide it): ",
        s.containers.map((c) => `${c.id} ${gb(c.free)} free of ${gb(c.total)} (${c.mounts.join(", ")})`).join(" · ")) : null,
      s.swap ? h("p", { class: "muted small" }, `Swap: ${gb(s.swap.used)} used of ${gb(s.swap.total)}`) : null,
      s.fleetq ? (s.fleetq.managed
        ? h("p", { class: "cfleetq" }, h("b", {}, `fleetq workspaces: ${s.fleetq.count}, ${gb(s.fleetq.bytes)}, ${s.fleetq.older.count} older than ${s.fleetq.older.days} d (${gb(s.fleetq.older.bytes)})`),
          h("span", { class: "muted small" }, ` · ${Object.entries(s.fleetq.by_kind).map(([k, v]) => `${v.count} ${k} ${gb(v.bytes)}`).join(", ")} · ${s.fleetq.pinned} pinned, ${s.fleetq.in_use} in use · `),
          h("code", { class: "ckill", title: "fleetq's own call; it refuses anything pinned or in use and a cache holding unpushed work. The board never runs it; ask with board storage clean request --older-than" }, s.fleetq.cmd))
        : h("p", { class: "muted small" }, `fleetq workspaces: ${s.fleetq.note}`)) : null,
      h("div", { class: "cscanhead" }, h("h3", {}, "Biggest folders ", h("span", { class: "muted" }, !sc ? "no scan yet: Measure folders, above" : sc.ok ? `scan ${age(sc.age_s)} ago, took ${Math.round(sc.took_ms / 1000)} s; du sizes are upper bounds (APFS clones count in full)` : `last scan failed: ${sc.error}`))),
      sc?.ok ? h("table", { class: "ctable" }, h("thead", {}, h("tr", {}, h("th", {}, "folder"), h("th", { class: "n" }, "size"))),
        h("tbody", {}, sc.rows.slice(0, 10).map((r) => h("tr", {}, h("td", { class: "mono" }, `~/${r.path}`), h("td", { class: "n" }, gb(r.bytes)))))) : null,
      s.suggestions.length ? h("div", {}, h("h3", {}, "To free space ", h("span", { class: "muted" }, "regenerable; you run these, the board never does")),
        h("table", { class: "ctable" }, h("tbody", {}, s.suggestions.map((g) => h("tr", {}, h("td", { class: "n" }, gb(g.bytes)), h("td", {}, g.what), h("td", {}, h("code", { class: "ckill" }, g.cmd))))))) : null,
    ];
  }
  const copyBtn = (line) => h("button", { "data-op": "ui:copy-text", type: "button", title: "copy the line", onclick: () => navigator.clipboard?.writeText(line).then(() => toast("copied"), () => toast("couldn't copy", "err")) }, "Copy");
  /** The machine's newest request of one kind and what came of it. */
  const lastLine = (x, kind) => { const l = x.last?.[kind]; return l ? h("p", { class: "muted small" }, `Last ${kind} request #${l.id}: ${l.state} ${age(Math.floor(Date.now() / 1000) - l.at)} ago, by ${l.by}${l.note ? ` · ${l.note}` : ""}`) : null; };
  /** The machine's cleanup page (storage-autoclean.ts cleanupPage, public/cleanup-page.js): what is left, by criticality. */
  const cleanupHref = (m) => `/work/compute/${encodeURIComponent(m.opName ?? m.key)}/cleanup`;
  const cleanupLink = (m) => h("a", { "data-op": "focus", class: "chip", href: cleanupHref(m), title: "what is left to clean on this machine, by criticality, and what was cleaned" }, "Cleanup page");

  /**
   * Auto-clean (storage-autoclean.ts) scans every machine on a schedule and deletes the safe classes by itself. Scan now
   * runs that scan at once, on the server in the background (storage.find), one run per machine at once; the page
   * polls GET /api/storage/find and never holds a request open for the minutes a big disk takes. A run the server no
   * longer knows means it restarted (app.js bootChanged says so, one restart check for the page): the page says that.
   */
  const finding = new Set();
  let findTick = null, findAt = 0;
  async function findCleanup(ms) {
    const r = await op("storage.find", { machines: ms.map((m) => m.opName) }, { refresh: false });
    if (!r.ok) return;
    findAt = Date.now();
    for (const m of ms) finding.add(m.key);
    watchFind();
  }
  const machineOf = (host) => machines.find((x) => String(x.opName ?? x.key).toLowerCase() === String(host).toLowerCase());
  function takeRuns(v) {
    const errs = [], said = [];
    for (const run of v.runs) {
      const m = machineOf(run.host);
      if (!m || !finding.has(m.key) || run.state === "running") continue;
      finding.delete(m.key);
      if (run.state === "failed") { errs.push(`${m.name}: ${run.error}`); continue; }
      const n = run.note, needs = (n?.rows ?? []).filter((x) => x.section === "needs").length;
      said.push(`${m.name}: ${n?.cleaned?.line ?? "nothing to clean"}${needs ? `; ${needs} need you` : ""}`);
    }
    if (said.length) toast(said.join(" · "));
    if (errs.length) toast(`Scan: ${errs.join(" · ")}`, "err");
    if (said.length || errs.length) poll();
  }
  function watchFind() {
    if (findTick) return;
    rerender();
    findTick = setInterval(async () => {
      let v = null;
      try { v = await (await fetch("/api/storage/find")).json(); } catch (e) { readFailed("scan", e); rerender(); return; } // away for a moment: the next tick asks again
      const lost = [...finding].filter((k) => !v.runs.some((x) => machineOf(x.host)?.key === k));
      if (lost.length && await bootChanged()) { finding.clear(); toast("the board restarted during the scan, so that run is gone: Scan now again, or wait for the next scheduled scan", "err"); }
      else takeRuns(v);
      if (!finding.size) { clearInterval(findTick); findTick = null; }
      rerender();
    }, 1500);
  }
  /** A run started before this page opened (another tab, a reload): show its progress and take its result. */
  async function resumeFind() {
    try {
      const v = await (await fetch("/api/storage/find")).json();
      const going = v.runs.filter((x) => x.state === "running").map((x) => [x, machineOf(x.host)]).filter(([, m]) => m);
      if (!going.length) return;
      findAt = Math.min(...going.map(([x]) => x.started));
      for (const [, m] of going) finding.add(m.key);
      watchFind();
    } catch {}
  }
  /**
   * What the last scan listed per machine, by danger tier (storage-tiers.ts; drawn by public/cleanup-list.js): Trivial
   * ticked on load, Careful and Dangerous unticked. One Apply in the bar cleans what is ticked on the selected machines:
   * each checked again with a recovery card first; a dangerous row only after its card is shown to the owner. No new scan.
   */
  const ready = new Map(); // machine host → its cleanup view by tier (GET /api/storage/cleanup)
  const readyOf = (m) => { for (const [host, v] of ready) if ([m.key, m.opName, ...m.names].some((n) => String(n ?? "").toLowerCase() === host.toLowerCase())) return { host, v }; return null; };
  const listedOf = (shown) => shown.map((m) => [m, readyOf(m)]).filter(([, x]) => x && CleanupList.rowsOf(x.v).length);
  function applyButton(shown, busy) {
    const per = listedOf(shown).map(([, x]) => ({ ...x, sum: CleanupList.summary(x.host, x.v) })).filter((x) => x.sum.n);
    const n = per.reduce((a, x) => a + x.sum.n, 0), bytes = per.reduce((a, x) => a + x.sum.bytes, 0);
    if (!listedOf(shown).length) return null;
    return h("button", { id: "cleanup-apply", "data-fk": "apply", "data-op": "storage.apply", class: "primary", disabled: busy || !n ? "" : null,
      title: "cleans exactly what is ticked on these machines: trivial and careful rows each checked again with a recovery card first; dangerous rows only after you see their recovery cards; no new scan",
      onclick: async () => {
        for (const x of per) {
          const started = await CleanupList.apply(x.host, x.v, rerender);
          const m = machines.find((mm) => readyOf(mm)?.host === x.host);
          if (started && m) finding.add(m.key);
        }
        findAt = Date.now(); watchFind();
      } }, `Apply (${n}, ${CleanupList.size(bytes)})`);
  }
  /** Every listed machine's tiers, Trivial first, with Select all per tier, per machine and across them all. */
  function readyLists(shown) {
    const blocks = listedOf(shown);
    if (!blocks.length) return null;
    const every = blocks.flatMap(([, x]) => CleanupList.rowsOf(x.v).map((r) => [x.host, r]));
    const allOn = every.some(([m, r]) => r.id && r.how !== "terminal") && every.filter(([, r]) => r.id && r.how !== "terminal").every(([m, r]) => CleanupList.ticked(m, r));
    return h("div", { class: "cready", id: "cleanup-ready" },
      ...CleanupList.ownerPanel(rerender),
      blocks.length > 1 ? h("label", { class: "cselall muted small", id: "cleanup-select-all" }, h("input", { type: "checkbox", "data-op": "ui:pick", checked: allOn, "aria-label": "Select all on every machine", onchange: (e) => { for (const [, x] of blocks) CleanupList.setAll(x.host, CleanupList.rowsOf(x.v), e.target.checked); rerender(); } }), " Select all on every machine") : null,
      ...blocks.map(([m, x]) => h("details", { class: "cfold", open: "" },
        h("summary", { "data-op": "ui:display" }, `To clean on ${m.name}: ${CleanupList.TIERS.map((t) => `${(x.v[t.tier] ?? []).length} ${t.tier}`).join(", ")} `, cleanupLink(m)),
        h("div", { class: "cselrow" }, CleanupList.selectAll(x.host, CleanupList.rowsOf(x.v), rerender, `Select all on ${m.name}`)),
        ...CleanupList.tiers(x.host, x.v, rerender, { limit: 25, hideEmpty: true }))));
  }
  /** The machine's cleanup in a few words on its storage view: the scan's last word and the link to its page. */
  function cleanupPanel(x) {
    return [h("h3", {}, "Cleanup ", h("span", { class: "muted" }, finding.has(x.key) ? "scanning…" : (scanWords(x) ?? "").replace(/^ · /, "")), " ", cleanupLink(x))];
  }
  /**
   * One kind's allocation on one machine (resource-alloc.ts): capacity, the host's reserve, the ceiling, who
   * holds what until when, what is free, and who is waiting with the owner's line to grant it. Agents ask
   * with board resources <kind> allocate; the owner grants at a terminal. Release frees one at once.
   */
  const RELEASE_OP = { storage: "resources.storage.release", memory: "resources.memory.release", cpu: "resources.cpu.release", gpu: "resources.gpu.release" };
  function allocPanel(kind, x) {
    const c = x.alloc?.[kind];
    if (!c) return [];
    const f = (v) => (v == null ? "?" : c.unit === "bytes" ? gb(v) : c.unit === "cores" ? `${Math.round(v * 10) / 10} cores` : `${v} GPU${v === 1 ? "" : "s"}`);
    const until = (t) => new Date(t * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    const waiting = (x.cleans ?? []).filter((r) => r.verb === "allocate" && r.kind === kind);
    return [
      h("div", { class: "cscanhead" }, h("h3", {}, "Allocation ", h("span", { class: "muted" }, "agents ask; the owner grants at a terminal"))),
      c.capacity == null ? h("p", { class: "muted small" }, c.note) : h("p", { class: "calloc" },
        h("b", {}, `${f(c.headroom)} free`), ` of a ${f(c.ceiling)} ceiling · capacity ${f(c.capacity)}, reserve ${f(c.reserve)} for the host, ${f(c.allocated)} allocated`,
        c.measured ? h("span", { class: "muted small" }, ` · now: ${c.measured}`) : null),
      c.holders.length ? h("table", { class: "ctable" }, h("thead", {}, h("tr", {}, h("th", {}, "holder"), h("th", { class: "n" }, "amount"), h("th", {}, "until"), h("th", {}, "granted by"), h("th", {}, ""))),
        h("tbody", {}, c.holders.map((a) => h("tr", {}, h("td", {}, a.holder), h("td", { class: "n" }, f(a.amount)), h("td", { class: "muted" }, until(a.expires_at)), h("td", { class: "muted" }, a.granted_by),
          h("td", {}, h("button", { "data-op": RELEASE_OP[kind], onclick: async () => { const r = await op(RELEASE_OP[kind], { allocation: a.id }, { refresh: false }); if (r.ok) toast(r.result.compact); poll(); } }, "Release")))))) : h("p", { class: "muted small" }, "nothing allocated"),
      ...waiting.map((w) => h("div", { class: "cclean" }, h("b", {}, w.title), h("span", { class: "muted" }, ` · ${w.by} asks: ${w.reason}${w.expired ? " · expired" : ""}`),
        h("div", { class: "capply" }, h("span", { class: "muted small" }, "the owner grants, at a terminal: "), h("code", { class: "ckill" }, w.apply), " ", copyBtn(w.apply)))),
      h("p", { class: "muted small" }, [c.enforced, c.note].filter(Boolean).join("; ")),
    ];
  }
  /**
   * Identities on this machine (identities.ts): each login as a reference (a directory, alias, Keychain item or
   * secret name, never a value), its billing route, health and age, grants and seats. Verify only reads; every
   * change is a line the owner types at a terminal.
   */
  const HEALTH = { ok: "ok", unknown: "", unreachable: "warn", logged_out: "hot", expired: "hot", refresh_failed: "hot", mismatch: "hot" };
  function identityPanel(x) {
    const ids = x.identities ?? [];
    const until = (t) => new Date(t * 1000).toLocaleString([], { month: "short", day: "numeric" });
    const verify = (id) => h("button", { "data-op": "identity.verify", onclick: async () => { const r = await op("identity.verify", { id }, { refresh: false }); if (r.ok) toast(r.result.compact.trim()); poll(); } }, "Verify");
    const revoke = (g) => h("button", { "data-op": "identity.revoke", onclick: async () => { const r = await op("identity.revoke", { grant: g.id, reason: "revoked on the Resources page" }, { refresh: false }); if (r.ok) toast(r.result.compact); poll(); } }, "Revoke");
    return [
      h("div", { class: "cscanhead" }, h("h3", {}, "Identities ", h("span", { class: "muted" }, "references to logins; the board never holds a credential"))),
      ids.length ? h("div", { class: "cidwrap" }, h("table", { class: "ctable cident" },
        h("thead", {}, h("tr", {}, h("th", {}, "identity"), h("th", {}, "handle"), h("th", {}, "method · location"), h("th", {}, "route"), h("th", {}, "health"), h("th", {}, "grants · seats"), h("th", {}, ""))),
        h("tbody", {}, ids.map((i) => h("tr", {},
          h("td", {}, h("b", {}, i.id), i.pool ? h("div", { class: "muted small" }, `pool ${i.pool}`) : null),
          h("td", {}, i.handle || h("span", { class: "muted" }, "–")),
          h("td", {}, `${i.method} · `, h("code", {}, i.location.ref), i.transport_of ? h("div", { class: "muted small" }, `git transport of ${i.transport_of}`) : null,
            i.shared_default && /github|gitlab/.test(i.provider) ? h("div", { class: "muted small" }, "shared default config") : null),
          h("td", {}, i.route, i.cap_usd ? h("div", { class: "muted small" }, `cap $${i.cap_usd}/${i.cap_period}`) : null),
          h("td", {}, h("span", { class: `chip ${HEALTH[i.state] ?? ""}`, title: i.detail || "" }, `${i.state.replace("_", " ")}${i.age_s != null ? ` · ${age(i.age_s)}` : ""}`)),
          h("td", { class: "small" }, ...i.grants.map((g) => h("div", {}, `${g.holder} · ${g.scope.length ? g.scope.join(", ") : "any command"} · until ${until(g.until)} `, revoke(g))),
            i.seats ? h("div", { class: "muted" }, `seats ${i.seats_used}/${i.seats}`) : null,
            i.repos.length ? h("div", { class: "muted" }, `pushes ${i.repos.join(", ")}`) : null),
          h("td", {}, verify(i.id), i.state !== "ok" && i.state !== "unknown" ? h("div", { class: "capply" }, h("code", { class: "ckill" }, i.login), " ", copyBtn(i.login)) : null)))))) : h("p", { class: "muted small" }, "no identities on this machine: board identity import proposes today's setup"),
      h("p", { class: "muted small" }, "Agents run as an identity under a grant: board identity run <id> -- <command>. Same OS user: audit, isolation and consent, not a security boundary."),
    ];
  }
  /** A resource view's detail for one machine: allocation, then that resource. Process tables fold away. */
  const fold = (label, kids) => h("details", { class: "cfold" }, h("summary", { "data-op": "ui:display" }, label), ...kids);
  function detail(m) {
    const v = viewNow();
    const top = (title, kids) => fold(title, kids);
    if (v === "cpu") return h("div", { class: "cdetail" }, ...allocPanel("cpu", m), m.procs ? top("Top processes by CPU", procTable(m.procs)) : null);
    if (v === "memory") return h("div", { class: "cdetail" }, ...allocPanel("memory", m), memLine(m.mem), top("Top processes by memory", memTable(m.mem)));
    if (v === "gpu") return h("div", { class: "cdetail" }, ...allocPanel("gpu", m), ...gpuBlock(m.gpu));
    if (v === "storage") return h("div", { class: "cdetail" }, ...allocPanel("storage", m), ...storageBlock(m));
    if (v === "identities") return h("div", { class: "cdetail" }, ...identityPanel(m));
    return null;
  }

  // ---- one machine: facts with where each came from, its services as chips, heavy work as one count row ----
  const SVC = { up: "ok", degraded: "warn", down: "bad", off: "off" };
  let openSvc = null; // "machine|kind|name": the one service whose detail is open
  const heavyOpen = new Set(); // machines whose heavy row is unfolded
  const svcId = (m, s) => `${m.key}|${s.kind}|${s.name}`;
  function gauges(m) {
    const l = m.facts.load.value, mem = m.facts.memory.value, d = m.facts.disk.value, dev = m.gpu?.devices?.[0];
    const cpu = l && l.cores ? (l.l1 / l.cores) * 100 : null;
    return h("div", { class: "cgauges" },
      gauge("CPU", cpu, cpu == null ? "–" : `load ${num(l.l1)} / ${l.cores} cores`, cpu != null && cpu > 100),
      gauge("Memory", mem?.total ? (1 - mem.available / mem.total) * 100 : null, mem ? `${gb(mem.available)} available of ${gb(mem.total)}` : "–", !!mem?.pressure && mem.pressure !== "normal"),
      dev ? gauge("GPU", dev.util_pct, dev.util_pct == null ? "not readable" : `${dev.util_pct}% · ${dev.name}`, false, m.gpu.note) : null,
      gauge("Storage", d?.total ? (1 - d.free / d.total) * 100 : null, d ? `${gb(d.free)} free${d.total ? ` of ${gb(d.total)}` : ""}` : "not read yet", !!m.storage && m.storage.level !== "ok", m.storage?.main?.label));
  }
  /** Each fact once, with its source as a small note; a fact no source has is left out. */
  function facts(m) {
    const f = m.facts, out = [];
    const add = (label, x, text, extra, hot) => { if (x.value != null) out.push(stat(label, text, [extra, x.src].filter(Boolean).join(" · "), hot)); };
    add("Load 1/5/15", f.load, f.load.value && `${num(f.load.value.l1)} / ${num(f.load.value.l5)} / ${num(f.load.value.l15)}`, f.load.value?.cores ? `${f.load.value.cores} cores` : null, m.alerts.includes("load"));
    add("Memory available", f.memory, f.memory.value && gb(f.memory.value.available), f.memory.value?.total ? `of ${gb(f.memory.value.total)}` : null);
    add("Disk free", f.disk, f.disk.value && gb(f.disk.value.free), null, m.alerts.includes("needs-disk") || m.alerts.includes("storage-low"));
    add("Jobs", f.jobs, f.jobs.value && `${f.jobs.value.running} running`, f.jobs.value && `${f.jobs.value.queued} queued`, m.alerts.includes("queued-while-free"));
    add("Slots", f.slots, f.slots.value && `${f.slots.value.active}/${f.slots.value.slots}`);
    add("Workspaces", f.workspaces, f.workspaces.value && String(f.workspaces.value.count), f.workspaces.value && gb(f.workspaces.value.bytes));
    add("Processes", f.processes, String(f.processes.value));
    add("Runs", f.runs, String(f.runs.value));
    return h("div", { class: "cstats" }, ...out);
  }
  function serviceDetail(m, s) {
    const fq = s.kind === "fleetq" && m.fleetq;
    return h("div", { class: `csvcdetail ${SVC[s.state]}`, "data-kind": s.kind },
      h("h3", {}, s.name, " ", h("span", { class: "muted" }, `${s.state} · from ${s.src}`)),
      h("table", { class: "ctable cfacts" }, h("tbody", {}, s.detail.map(([k, v]) => h("tr", {}, h("td", { class: "muted" }, k), h("td", {}, v))))),
      s.reads ? ProbeTimes.block(s.reads, data?.at) : null,
      fq && fq.role === "runner" ? h("div", {}, h("h3", {}, `Running (${fq.jobs.length})`), jobTable(fq.jobs, false)) : null,
      fq ? h("div", {}, h("h3", {}, `${fq.role === "coordinator" ? "Queue, not pinned to a host" : "Queue"} (${fq.queue.length})`), jobTable(fq.queue, true)) : null);
  }
  function services(m) {
    const open = m.services.find((s) => svcId(m, s) === openSvc);
    return [
      h("div", { class: "csvcs", role: "group", "aria-label": `services on ${m.name}` }, m.services.length ? m.services.map((s) => {
        const on = svcId(m, s) === openSvc;
        return h("button", { "data-op": "ui:display", class: `svc-chip ${SVC[s.state]}${on ? " on" : ""}`, "data-kind": s.kind, "aria-expanded": String(on), title: `${s.name}: ${s.state} (from ${s.src})`,
          onclick: () => { openSvc = on ? null : svcId(m, s); rerender(); } }, h("span", { class: "sdot" }, "●"), ` ${s.name} `, h("span", { class: "smetric" }, s.metric));
      }) : h("span", { class: "muted small" }, "no services known here")),
      open ? serviceDetail(m, open) : null];
  }
  function heavyRow(m) {
    if (!m.heavy.length) return null;
    const open = heavyOpen.has(m.key);
    return h("details", { class: "heavy-row", open: open ? "" : null, ontoggle: (e) => { if (e.target.open === heavyOpen.has(m.key)) return; e.target.open ? heavyOpen.add(m.key) : heavyOpen.delete(m.key); rerender(); } },
      h("summary", { "data-op": "ui:display", class: "hotText" }, `⚠ ${Machines.heavyLine(m.heavy)}`),
      open ? h("table", { class: "ctable" },
        h("thead", {}, h("tr", {}, h("th", { class: "n" }, "pid"), h("th", {}, "command"), h("th", { class: "n" }, "%CPU"), h("th", { class: "n" }, "age"), h("th", {}, "you run it, the board never does"))),
        h("tbody", {}, m.heavy.map((x) => h("tr", { "data-heavy": `${x.machine}:${x.pid}` },
          h("td", { class: "n mono" }, String(x.pid)), h("td", { class: "mono", title: x.cmd }, x.cmd, x.untracked ? h("span", { class: "ctag" }, "no run") : null, x.outside ? h("span", { class: "ctag" }, "outside fleetq") : null),
          h("td", { class: "n" }, x.cpu.toFixed(0)), h("td", { class: "n" }, age(x.elapsed_s)),
          h("td", {}, ...[x.resubmit, x.kill].filter(Boolean).map((line) => h("div", { class: "capply" }, h("code", { class: "ckill" }, line), " ", copyBtn(line)))))))) : null);
  }
  const ROLE = { coordinator: "coordinator", runner: "fleetq runner", probe: null };
  function card(m) {
    const y = FleetHealth.of({ probe: m.probe, storage: m.storage, mem: m.mem, load: m.facts.load.value ?? {}, alerts: m.alerts }, gb, num);
    const badges = [...m.roles.map((r) => ROLE[r]).filter(Boolean), m.fleetq ? null : "not in fleetq", m.here ? "this machine" : null].filter(Boolean);
    return h("section", { class: `ccard machine${y.level !== "ok" ? " hot" : ""}`, id: `host-${m.key}`, "data-machine": m.key },
      h("div", { class: "chead" },
        h("h2", {}, m.name), ...badges.map((b) => h("span", { class: "ctag crole" }, b)),
        m.names.length ? h("span", { class: "muted small", title: "every name the sources use for this machine" }, `also ${m.names.join(", ")}`) : null,
        h("span", { class: `cprobe ${DOT[y.level]}`, title: y.causes.join(" · ") || "nothing wrong" }, `● ${y.level}`),
        h("span", { class: "calerts" }, y.causes.map((c) => h("span", { class: "chip hot" }, "⚠ ", c)))),
      gauges(m),
      facts(m),
      ...services(m),
      heavyRow(m),
      ...cleanupPanel(m),
      detail(m));
  }

  /** Runs on the selected machines (the run record: whatever started them). */
  function runsSection(shown) {
    const only = itemFilter();
    const rows = shown.flatMap((m) => m.runs.map((r) => ({ ...r, key: m.key }))).filter((x) => only == null || x.items.includes(only)).sort((a, b) => a.id - b.id);
    return h("section", { class: "ccard runs", id: "runs" },
      h("div", { class: "chead" }, h("h2", {}, "Runs ", h("span", { class: "muted" }, only == null ? "whatever started them" : `for item #${only}`))),
      rows.length ? h("table", { class: "ctable" },
        h("thead", {}, h("tr", {}, h("th", {}, "run"), h("th", {}, "machine"), h("th", {}, "what"), h("th", {}, "item"), h("th", { class: "n" }, "age"), h("th", { class: "n" }, "last beat"), h("th", {}, "state"))),
        h("tbody", {}, rows.map((x) => h("tr", { class: `run-${x.state}`, "data-run": String(x.id), "data-machine": x.key },
          h("td", { class: "mono" }, `#${x.id}`, h("span", { class: "ctag" }, x.source)),
          h("td", {}, x.key, x.pid ? h("span", { class: "muted" }, ` pid ${x.pid}`) : null),
          h("td", { class: "mono", title: x.label }, x.label, x.note ? h("span", { class: "muted" }, ` · ${x.note}`) : null,
            x.disk?.delta != null ? h("span", { class: `rdisk${x.disk.delta < -GiB ? " hotText" : " muted"}`, title: `main disk free: ${gb(x.disk.start)} at the start, ${gb(x.disk.end)} ${x.ended_at ? "at the end" : "now"}` }, ` · disk ${x.disk.delta < 0 ? "−" : "+"}${gb(Math.abs(x.disk.delta))}`) : null),
          h("td", {}, itemLinks(x.items), x.pane ? h("span", { class: "muted" }, ` ${x.pane}`) : null, " ", globalThis.Projects?.badgeFor({ items: x.items, pane: x.pane }) ?? null),
          h("td", { class: "n" }, age((x.ended_at ?? runs.at) - x.started_at)),
          h("td", { class: "n" }, age(runs.at - x.last_beat)),
          h("td", {}, h("span", { class: `chip${x.state === "stale" || x.state === "failed" ? " hot" : ""}` }, x.state)))))) : h("p", { class: "muted cempty" }, "no runs open"));
  }
  const itemLinks = (ids) => (!ids.length ? h("span", { class: "muted" }, "no item") : ids.map((id, i) =>
    h("a", { "data-op": "show", class: `runitem ichip${i === 0 ? " primary" : ""}`, href: `/item/${id}`, title: i === 0 ? "its primary item" : "also works for this item", onclick: (e) => { e.preventDefault(); openDetails({ kind: "item", id }); } }, `#${id}`)));
  const itemFilter = () => { const v = new URLSearchParams(location.search).get("item"); return v ? Number(v) : null; };

  // ---- the selection: one state for every section, in the URL (?m=) and kept in page.resources.machine ----
  function selNow() {
    const q = new URLSearchParams(location.search);
    const v = q.get("m") ?? q.get("dev"); // ?dev= was the old device pill
    if (v != null) return v || null;
    return SETTINGS["page.resources.machine"] || null;
  }
  function setSel(key) {
    const u = new URL(location.href);
    u.searchParams.delete("dev");
    key ? u.searchParams.set("m", key) : u.searchParams.delete("m");
    history.replaceState(history.state, "", u);
    PageState.set("page.resources.machine", key ?? "", { what: "the machine choice" });
    openSvc = null;
    rerender();
  }
  const DOT = { ok: "ok", warning: "warn", low: "bad", down: "bad" };
  const scanning = new Set();
  let measure = null; // the running Measure folders: { name, i, n, at }, for the progress line
  async function scanFolders(ms) {
    const tick = setInterval(rerender, 1000);
    try {
      for (const [i, m] of ms.entries()) {
        scanning.add(m.key); measure = { name: m.name, i: i + 1, n: ms.length, at: Date.now() }; rerender();
        const r = await op("storage.scan", { machine: m.opName }, { refresh: false });
        scanning.delete(m.key);
        if (r.ok) toast(`measured folders on ${m.name} in ${Math.round(r.result.scan.took_ms / 1000)} s`);
      }
    } finally { clearInterval(tick); measure = null; }
    poll();
  }
  /** The three bar actions in words: what each does, how long it takes. Pinned by the tests. */
  const ACTIONS = {
    find: { label: "Scan now", tip: () => "scans again now (it also scans by itself every few hours); it lists what is safe to clean, Apply cleans what is ticked" },
    measure: { label: "Measure folders", tip: (where) => `walks the disk to find the biggest folders on ${where}; can take minutes; shows where space goes, does NOT decide what is removable` },
    refresh: { label: "Refresh status", tip: () => "re-reads fleetq and probes the machines now; seconds; the page also refreshes on its own" },
  };
  /** One machine's cleanup state for the bar (Machines.cleanupState), from this page's Find and Request. */
  const stateOf = (m) => Machines.cleanupState(m, { finding: finding.has(m.key) }, Math.floor((data?.at ?? Date.now()) / 1000));
  const DISKCLS = { ok: "ok", low: "warn", critical: "bad" };
  /** The disk state in words with its colour, and the last audit's reclaimable space with its age. */
  const atStake = (m, st) => [
    Machines.diskState(m) ? h("span", { class: `cdisk ${DISKCLS[Machines.diskState(m)]}`, title: m.storage?.main ? `${gb(m.storage.main.free)} free of ${gb(m.storage.main.total)}` : "" }, `disk ${Machines.diskState(m)}`) : null,
    st.audit ? h("span", { class: "creclaim", title: `the last scan found this much it could remove, ${age(st.audit.age_s)} ago (upper bound)` }, `reclaimable ${Machines.GB(st.audit.bytes)}`) : null];
  /** The scheduled scan's last word on a machine: "cleaned … · 3 need you · 2h ago · next scan in 4h" (storage-autoclean.ts). */
  const autoOf = (m) => (data?.autoclean?.machines ?? []).find((x) => [m.key, ...m.names].some((n) => String(n).toLowerCase() === x.host.toLowerCase()));
  function scanWords(m) {
    const a = autoOf(m), n = a?.last;
    if (!a) return null;
    if (a.scanning) return " · scanning now";
    const next = a.next_at ? ` · next scan in ${age(Math.max(0, a.next_at - Math.floor(Date.now() / 1000)))}` : " · scheduled scan off";
    if (!n) return ` · not scanned yet${next}`;
    if (!n.ok) return ` · last scan failed ${age(a.age_s)} ago: ${n.error}${next}`;
    const did = n.cleaned?.line && !n.cleaned.line.startsWith("not ") ? n.cleaned.line.split(" on ")[0] : null;
    const t = n.tiers ?? {};
    return ` · ${did ? `${did} · ` : ""}${["trivial", "careful", "dangerous"].map((k) => `${t[k]?.n ?? 0} ${k}`).join(", ")} · ${age(a.age_s)} ago${next}`;
  }
  /** The cleanup state rows for the selection: every machine with something to say, and the selected one always. */
  function stateRows(shown, all) {
    // What auto-clean did and what is left, per machine; the cleanup page has the rest. No request step shows here.
    const rows = shown.filter((m) => !all || finding.has(m.key) || autoOf(m)?.last);
    return h("div", { class: "cstates" }, rows.map((m) => {
      const st = stateOf(m), state = finding.has(m.key) ? "finding" : "idle";
      return h("div", { class: `cstaterow s-${state}`, "data-machine": m.key, "data-state": state },
        h("b", {}, m.name), h("span", { class: "muted small" }, finding.has(m.key) ? " · scanning…" : scanWords(m) ?? (st.audit ? ` · last audit ${age(st.audit.age_s)} ago` : " · not scanned yet")), " ", cleanupLink(m));
    }));
  }

  /** The top bar: which machines, which resource, the cleanup flow first, and the cleanup state. Nothing below repeats them. */
  function controlBar(ms, shown, sel) {
    const all = !sel || shown.length !== 1;
    const storageOn = shown.filter((m) => m.storage || m.here);
    const busy = finding.size > 0 || scanning.size > 0;
    const where = all ? `${storageOn.length} machine${storageOn.length === 1 ? "" : "s"}` : shown[0].name;
    const audits = storageOn.map((m) => stateOf(m).audit).filter(Boolean);
    const stake = audits.length ? `reclaimable ${Machines.GB(audits.reduce((a, x) => a + x.bytes, 0))} · ${age(Math.max(...audits.map((x) => x.age_s)))} ago` : null;
    const scans = storageOn.map((m) => m.storage?.scan).filter((x) => x?.ok);
    const lastScan = scans.length ? `last ${age(Math.max(...scans.map((x) => x.age_s)))} ago` : storageOn.length ? "never measured" : null;
    return h("div", { class: "cbar", role: "toolbar", "aria-label": "Machines and actions" },
      h("div", { class: "cviews cdevs", role: "tablist", "aria-label": "Machines" },
        h("button", { "data-op": "ui:view", "data-fk": "m:", class: `chip${all ? " on" : ""}`, role: "tab", "aria-selected": String(all), onclick: () => setSel(null) }, "All"),
        ...ms.map((m) => {
          const y = FleetHealth.of({ probe: m.probe, storage: m.storage, mem: m.mem, load: m.facts.load.value ?? {}, alerts: m.alerts }, gb, num), on = !all && shown[0].key === m.key;
          return h("button", { "data-op": "ui:view", "data-machine": m.key, "data-fk": `m:${m.key}`, class: `chip${on ? " on" : ""}`, role: "tab", "aria-selected": String(on), title: y.causes.join(" · ") || "ok", onclick: () => setSel(m.key) },
            h("span", { class: `cprobe ${DOT[y.level]}` }, "● "), m.name, y.causes.length ? h("span", { class: "nbadge" }, String(y.causes.length)) : null, ...atStake(m, stateOf(m)));
        })),
      h("div", { class: "cbarrow" },
        h("span", { class: "cactions ccleanup", role: "group", "aria-label": "Cleanup" },
          applyButton(shown, busy),
          h("button", { id: "cleanup-find", "data-fk": "find", "data-op": "storage.find", class: "secondary", disabled: busy || !storageOn.length ? "" : null,
            title: ACTIONS.find.tip(where), onclick: () => findCleanup(storageOn) },
            finding.size ? "Working…" : ACTIONS.find.label, stake && !finding.size ? h("span", { class: "bbadge" }, stake) : null),
          h("span", { class: "muted small" }, `for ${where}`)),
        h("span", { class: "cactions" },
          h("button", { id: "measure-folders", "data-fk": "scan", "data-op": "storage.scan", class: "secondary", disabled: busy || !storageOn.length ? "" : null, title: ACTIONS.measure.tip(where), onclick: () => scanFolders(storageOn) }, scanning.size ? "Measuring…" : ACTIONS.measure.label),
          lastScan && !measure ? h("span", { class: "muted small cscanage" }, lastScan) : null,
          h("button", { id: "refresh-status", "data-fk": "refresh", "data-op": "compute", class: "secondary", title: ACTIONS.refresh.tip(), onclick: () => { lastKey = ""; poll(); } }, ACTIONS.refresh.label))),
      finding.size ? h("div", { class: "cprogress", role: "status", id: "cleanup-progress" }, `Scanning ${machines.filter((m) => finding.has(m.key)).map((m) => m.name).join(", ")}: ${age(Math.round((Date.now() - findAt) / 1000))} so far; each machine's scan reads its disk (git and du), a big home folder takes a couple of minutes`) : null,
      measure ? h("div", { class: "cprogress", role: "status" }, `Measuring folders on ${measure.name}${measure.n > 1 ? ` (${measure.i} of ${measure.n})` : ""}: ${age(Math.round((Date.now() - measure.at) / 1000))} so far; a disk walk can take minutes`) : null,
      stateRows(shown, all),
      readyLists(shown),
      h("div", { class: "cbarrow" }, pills()));
  }

  /** The fleet in numbers over the selected machines. */
  function overview(shown) {
    const sum = (f) => shown.reduce((a, m) => a + (f(m) ?? 0), 0);
    const load = sum((m) => m.facts.load.value?.l1), cores = sum((m) => m.facts.load.value?.cores);
    const memT = sum((m) => m.facts.memory.value?.total), memA = sum((m) => m.facts.memory.value?.available);
    const dT = sum((m) => m.facts.disk.value?.total), dF = sum((m) => (m.facts.disk.value?.total ? m.facts.disk.value.free : 0));
    const running = sum((m) => m.facts.jobs.value?.running), queued = data.queue?.length ?? 0;
    const heavy = sum((m) => m.heavy.length), svcDown = shown.flatMap((m) => m.services.filter((s) => s.state === "down" || s.state === "degraded").map((s) => `${s.name} on ${m.name}`));
    const fact = (label, value) => h("div", { class: "ofact" }, h("span", { class: "olabel" }, label), h("span", {}, value));
    return h("section", { class: "ccard overview", id: "overview" },
      h("div", { class: "cgauges" },
        bar("CPU", pct(load, cores), cores ? `load ${num(load)} of ${cores} cores` : "–", load > cores),
        bar("Memory", memT ? 100 - pct(memA, memT) : null, memT ? `${gb(memA)} available of ${gb(memT)}` : "–"),
        bar("Storage", dT ? 100 - pct(dF, dT) : null, dT ? `${gb(dF)} free of ${gb(dT)}` : "not read yet")),
      h("div", { class: "ofacts" },
        fact("Jobs", `${running} running · ${queued} queued`),
        fact("Services", svcDown.length ? `${svcDown.length} need a look: ${svcDown.join(", ")}` : "all up"),
        fact("Heavy", heavy ? `${heavy} outside fleetq or with no run` : "none")));
  }
  const pct = (a, b) => (b ? (a / b) * 100 : null);
  const bar = (label, p, text, hot) => h("div", { class: `cgauge${hot ? " hot" : ""}` }, h("span", { class: "glabel" }, label),
    h("span", { class: "gbar" }, p == null ? null : h("span", { class: "gfill", style: `width:${Math.max(0, Math.min(100, p)).toFixed(0)}%` })), h("span", { class: "gtext muted" }, text));

  let data = null, runs = null, machines = [], recovery = null, resumed = false;
  /**
   * Cleanup history (storage-recovery.ts): each applied cleanup with the recovery card of every path it removed:
   * what it was, how it comes back, and the restore line. The backups folder against its caps.
   */
  const RECOVER = { recipe: "regenerate", bundle: "bundle + patch", copy: "gzip copy", manifest: "manifest only" };
  const small = (b) => (b >= GiB ? `${(b / GiB).toFixed(1)} GB` : b >= 1024 ** 2 ? `${Math.round(b / 1024 ** 2)} MB` : `${Math.max(1, Math.round((b ?? 0) / 1024))} KB`);
  function historySection(shown) {
    if (!recovery) return null;
    const keys = new Set(shown.flatMap((m) => [m.key, ...m.names].map((n) => String(n).toLowerCase())));
    const rs = recovery.requests.filter((r) => shown.length === machines.length || keys.has(r.host));
    return h("section", { class: "ccard chistory", id: "cleanup-history" },
      h("h2", {}, "Cleanup history ", h("span", { class: "muted", title: `backups folder: ${recovery.dir}` }, `${rs.length} cleanup${rs.length === 1 ? "" : "s"} · backups ${small(recovery.used)} of ${small(recovery.cap)}, kept ${recovery.keep_d} d`)),
      rs.length ? rs.map((r, i) => h("details", { class: "cfold", ...(i === 0 ? { open: "" } : {}) },
        h("summary", { "data-op": "ui:display" }, `${r.request != null ? `request #${r.request}` : "cleanup"} · ${r.host} · ${new Date(r.at * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })} · ${r.cards.length} path${r.cards.length === 1 ? "" : "s"}, ${gb(r.bytes)}`),
        h("div", { class: "capply" }, h("span", { class: "muted small" }, "show or restore: "), h("code", { class: "ckill" }, r.restore), " ", copyBtn(r.restore), " ", h("code", { class: "ckill" }, `${r.restore} --apply`), " ", copyBtn(`${r.restore} --apply`)),
        h("table", { class: "ctable" }, h("thead", {}, h("tr", {}, h("th", {}, "path"), h("th", {}, "kind"), h("th", { class: "n" }, "size"), h("th", {}, "comes back by"), h("th", {}, "outcome"))),
          h("tbody", {}, r.cards.map((c) => h("tr", { title: [c.made_by && `made by ${c.made_by}`, `why: ${c.why}`, c.dropped].filter(Boolean).join("\n") },
            h("td", { class: "mono" }, c.label), h("td", { class: "muted" }, c.kind), h("td", { class: "n" }, gb(c.bytes)),
            h("td", {}, RECOVER[c.recover] ?? c.recover, c.recipe ? h("div", { class: "muted small mono crecipe" }, c.recipe) : null),
            h("td", { class: "muted" }, c.outcome))))))) : h("p", { class: "muted small" }, "nothing cleaned yet: an apply writes a recovery card for each path before it removes it"));
  }
  function render(raw) {
    data = raw;
    // The filter module decides which running jobs show (by their pane's tags, name and state, and age).
    const shownJobs = new Set(Filter.view("compute", raw.hosts.flatMap((x) => x.jobs)).visible);
    const s = { ...raw, hosts: raw.hosts.map((x) => ({ ...x, jobs: x.jobs.filter((j) => shownJobs.has(j.id)) })) };
    const sel = selNow();
    const key = JSON.stringify({ ...s, at: 0, runs: runs && { ...runs, at: 0 }, recovery, ready: [...ready.entries()].map(([k, v]) => [k, CleanupList.TIERS.map((t) => (v[t.tier] ?? []).length), CleanupList.summary(k, v).n]), sel, v: viewNow(), conn: globalThis.ConnHealth?.version() });
    if (key === lastKey) return;
    lastKey = key;
    machines = Machines.merge(s, runs);
    const shown = Machines.select(machines, sel);
    Procs.only(shown.length === machines.length ? null : shown.flatMap((m) => [m.key, ...m.names]));
    const fk = document.activeElement?.closest?.("[data-fk]")?.getAttribute("data-fk");
    root.replaceChildren(...[
      h("div", { class: "sect-head" },
        h("h2", {}, "Resources ", h("span", { class: "muted" }, `updated ${new Date(s.at).toLocaleTimeString()}`)),
        s.alerts.length ? h("span", { class: "chip hot" }, `⚠ ${s.alerts.length} alert${s.alerts.length > 1 ? "s" : ""}`) : h("span", { class: "chip" }, "no alerts")),
      s.ok ? null : h("p", { class: "cbad" }, `fleetq adapter: ${s.error ?? "fleetq did not answer"}`),
      controlBar(machines, shown, sel),
      shown.length > 1 ? overview(shown) : null,
      ...shown.map(card),
      globalThis.ConnHealth?.section(shown, shown.length === machines.length) ?? null, // connection health (public/connection.js)
      runs ? runsSection(shown) : null,
      historySection(shown)].filter(Boolean));
    if (fk) root.querySelector(`[data-fk="${CSS.escape(fk)}"]`)?.focus();
    announce(shown.filter((m) => finding.has(m.key)).map((m) => `${m.name}: scanning`).join(". "));
  }
  // State changes are spoken once: one live region outside the redrawn cards, its text set only when it changes.
  let live = null, said = "";
  function announce(text) { if (live && text !== said) { said = text; live.textContent = text; } }

  const rerender = () => { if (root && data) { lastKey = ""; render(data); } };
  let unsubscribe = null;

  async function poll() {
    try {
      const [r, q, k] = await Promise.all([fetch("/api/compute"), fetch("/api/runs"), fetch("/api/storage/recovery").catch(() => null)]);
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      if (q.ok) runs = await q.json();
      if (k?.ok) recovery = await k.json();
      const s = await r.json();
      // Each machine's rows by tier, for the bar's Apply and the lists under it.
      await Promise.all((s.autoclean?.machines ?? []).map(async (m) => { try { const v = await (await fetch(`/api/storage/cleanup?machine=${encodeURIComponent(m.host)}`)).json(); ready.set(m.host, v); } catch { /* keep the last */ } }));
      if (root) render(s);
      globalThis.ConnHealth?.load(); // its own 30 s pace; a new answer redraws through onChange
      if (root && !resumed) { resumed = true; resumeFind(); }
    } catch (e) {
      if (root) readFailed("compute", e);
    }
  }

  // Ctrl+J: every machine (it selects it), then the sections.
  globalThis.Jump?.register("compute", () => [
    ...machines.map((m) => ({ label: m.name, group: "Machine", badge: m.names.join(", ") || undefined, anchor: () => { setSel(m.key); document.getElementById(`host-${m.key}`)?.scrollIntoView({ block: "start" }); } })),
    { label: "Cleanup: Scan now", anchor: () => document.getElementById("cleanup-find")?.focus(), group: "Section" },
    { label: "Connection", anchor: "connection", group: "Section" },
    { label: "Runs", anchor: "runs", group: "Section" },
    { label: "Cleanup history", anchor: "cleanup-history", group: "Section" },
    { label: "Processes by item", anchor: () => Procs.open(), group: "Section" },
  ]);

  // Jump to the cleanup flow: open this page and focus Scan now (the go-mode key "g c" calls this).
  globalThis.ResourcesCleanup = { go() { if (typeof showPage === "function") showPage("compute", true); setTimeout(() => document.getElementById("cleanup-find")?.focus(), 400); } };

  const page = ((globalThis.Pages ??= {}).compute = {
    mount(el) {
      root = h("div", { class: "ccards" }, h("section", {}, h("h2", {}, "Resources"), h("p", { class: "muted" }, "Loading…")));
      lastKey = "";
      live = h("div", { class: "sr-only", role: "status", "aria-live": "polite", id: "cleanup-live" });
      said = "";
      el.replaceChildren(live, root);
      if (location.hash === "#cleanup") setTimeout(() => document.getElementById("cleanup-find")?.focus(), 600);
      Procs.mount(el);
      globalThis.ConnHealth?.onChange(rerender);
      poll();
      timer = setInterval(poll, POLL_MS);
      unsubscribe = Filter.subscribe("compute", rerender);
    },
    unmount() {
      unsubscribe?.();
      globalThis.ConnHealth?.onChange(null);
      Procs.unmount();
      clearInterval(timer);
      timer = null;
      root = null;
    },
  });
})();
