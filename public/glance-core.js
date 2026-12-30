// The Board's glance (docs/board-glance.md), its pure half: every subpage's data folded into the few facts a widget
// shows (a headline, its state, its top rows in order). No DOM and no fetch: public/glance.js draws, the tests (and
// machine-chip.ts, for hostNamed) load this file in Bun. One colour language: green ok, amber soon, red act now.
(() => {
  const STATES = ["green", "amber", "red"];
  const worst = (xs) => xs.reduce((a, x) => (STATES.indexOf(x) > STATES.indexOf(a) ? x : a), "green");
  const GiB = 2 ** 30;
  const gb = (b) => (b == null ? "–" : b >= 100 * GiB ? `${Math.round(b / GiB)}G` : `${(b / GiB).toFixed(1)}G`);
  const num = (n) => (n == null ? "–" : Number(n).toFixed(1));

  /** The host a command line sends its work to: `--host mini` or `--host=mini` (a remote-run wrapper, fleetq submit). */
  function hostNamed(text) {
    const m = /(?:^|\s)--host(?:=|\s+)([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(text ?? "");
    return m ? m[1] : null;
  }

  // ---- the compute strip: one card per machine (Machines.merge's machines, so the Resources page's folding) ----
  /**
   * One card's state, with each cause in words. Red is rare and means act now: a probe that fails, free disk under the
   * floor (fleetq's min_free, else 5% of the disk), memory pressure critical, swap nearly full while memory is nearly
   * gone, or fleetq's NEEDS-DISK. Amber means look soon: the storage poller's low or warning level, swap nearly full on
   * its own (a Mac fills swap long before it hurts), memory pressure warn, load over the cores, CPU at 90% or more.
   */
  function stateOf(m, c) {
    const causes = [], alerts = [];
    let state = "green";
    // why: the cause in words (the tooltip, the compute view); short: the same in a few words, numbers first (the overview's attention line)
    const bump = (s, why, short) => { causes.push(why); alerts.push({ state: s, why, short }); if (STATES.indexOf(s) > STATES.indexOf(state)) state = s; };
    for (const x of m.hosts ?? []) if (x.probe && x.probe.ok === false) bump("red", `probe failed: ${x.probe.error ?? "no answer"}`, "probe failed");
    if ((m.alerts ?? []).includes("needs-disk")) bump("red", "fleetq NEEDS-DISK", "fleetq NEEDS-DISK");
    if (c.disk?.free != null) {
      const floor = c.disk.floor ?? (c.disk.total ? 0.05 * c.disk.total : null);
      if (floor != null && c.disk.free < floor) bump("red", `disk ${gb(c.disk.free)} free, under the ${gb(floor)} floor${c.disk.floor == null ? " (5% of the disk)" : ""}`, `disk ${gb(c.disk.free)} free · under floor`);
    }
    const lv = m.storage?.level;
    if (lv === "low" || lv === "warn") bump("amber", `storage ${m.storage.main?.free_pct ?? "?"}% free${lv === "low" ? " (low)" : ""}`, `disk ${Math.round(100 - (m.storage.main?.free_pct ?? 0))}% full`);
    const p = c.mem?.pressure;
    if (p === "critical") bump("red", "memory pressure critical", "memory pressure critical");
    else if (p === "warn") bump("amber", "memory pressure warn", "memory pressure warn");
    if (c.swap && c.swap.used / c.swap.total >= 0.9) {
      const scarce = c.mem && c.mem.total - c.mem.used < 0.1 * c.mem.total;
      const pct = Math.round((100 * c.swap.used) / c.swap.total);
      bump(scarce ? "red" : "amber", scarce ? `swap ${pct}% with memory nearly gone (thrashing)` : `swap ${pct}% (memory still free)`, scarce ? `swap ${pct}% · memory gone` : `swap ${pct}%`);
    }
    if (c.load?.l1 != null && c.load.cores && c.load.l1 > c.load.cores) bump("amber", `load ${num(c.load.l1)} over ${c.load.cores} cores`, `load ${num(c.load.l1)}/${c.load.cores}`);
    if (c.cpu != null && c.cpu >= 90) bump("amber", `CPU ${c.cpu}%`, `CPU ${c.cpu}%`);
    return { state, causes, alerts };
  }
  /**
   * One card: CPU (the poller's summed %CPU over the cores; else the last probe's top processes, a floor), memory used
   * of total and its pressure, swap, free disk against the floor, load, fleetq running and queued jobs and the memory
   * they reserve, and the state with its causes.
   */
  function card(m) {
    const f = m.facts ?? {};
    const load = f.load?.value ?? null, mem = f.memory?.value ?? null, disk = f.disk?.value ?? null, jobs = f.jobs?.value ?? null;
    const polled = m.hosts?.map((x) => x.machine?.cpu).find((v) => v != null) ?? null;
    const top = polled == null && m.procs?.list?.length ? m.procs.list.reduce((a, x) => a + (x.cpu ?? 0), 0) : null;
    const sum = polled ?? top;
    const cpu = sum != null && load?.cores ? Math.min(100, Math.round(sum / load.cores)) : null;
    const c = {
      key: m.key, name: m.name ?? m.key, here: !!m.here,
      cpu, cpu_src: cpu == null ? null : polled != null ? "poller" : "top processes",
      load: load ? { l1: load.l1, cores: load.cores } : null,
      mem: mem?.total ? { used: mem.total - (mem.available ?? 0), total: mem.total, pressure: mem.pressure ?? null } : null,
      swap: m.storage?.swap?.total ? { used: m.storage.swap.used, total: m.storage.swap.total } : null,
      disk: disk ? { free: disk.free, total: disk.total ?? null, floor: m.fleetq?.disk?.min_free_bytes ?? null } : null,
      jobs: jobs ? { running: jobs.running, queued: jobs.queued, reserved: m.fleetq?.memory?.reserved_bytes ?? null } : null,
    };
    return { ...c, ...stateOf(m, c) };
  }
  /** Every machine's card, this machine first, then the Resources page's order. A name with no CPU, load, memory or jobs read (only a disk, say) is left out. */
  function strip(machines) {
    const cards = machines.map((m) => card(m)).filter((c) => c.cpu != null || c.load || c.mem || c.jobs);
    return [...cards.filter((c) => c.here), ...cards.filter((c) => !c.here)];
  }
  const g0 = (b) => (b == null ? "–" : b >= 10 * GiB ? `${Math.round(b / GiB)}` : (b / GiB).toFixed(1)); // a number of GiB, short
  /** What needs a look across every machine, worst first (red, then amber, then the strip's order): one line each. */
  function attention(cards) {
    const out = cards.flatMap((c, k) => (c.alerts ?? []).map((a) => ({ key: c.key, name: c.name, here: c.here, ...a, k })));
    return out.sort((a, b) => STATES.indexOf(b.state) - STATES.indexOf(a.state) || a.k - b.k).map(({ k, ...a }) => a);
  }
  /** A card's facts as short strings, in the order the strip shows them; the floor shows once the disk is within twice it. */
  function cardFacts(c) {
    return [
      c.cpu != null ? ["cpu", `${c.cpu}%`] : c.load ? ["load", `${num(c.load.l1)}/${c.load.cores ?? "?"}`] : null,
      c.mem ? ["mem", `${g0(c.mem.used)}/${g0(c.mem.total)}G${c.mem.pressure && c.mem.pressure !== "normal" ? ` ${c.mem.pressure}` : ""}`] : null,
      c.swap ? ["swap", `${Math.round((100 * c.swap.used) / c.swap.total)}%`] : null,
      c.disk ? ["disk", `${g0(c.disk.free)}G${c.disk.floor != null && c.disk.free != null && c.disk.free < 2 * c.disk.floor ? ` (min ${g0(c.disk.floor)}G)` : ""}`] : null,
      c.jobs ? ["fq", `${c.jobs.running}▶ ${c.jobs.queued}⏸${c.jobs.reserved ? ` ${g0(c.jobs.reserved)}G` : ""}`] : null,
    ].filter(Boolean);
  }
  /** The card's tooltip: every fact in words, then why it is not green. */
  function cardTitle(c) {
    return [
      `${c.name}${c.here ? " (this machine)" : ""}`,
      c.cpu != null ? `CPU ${c.cpu}% (${c.cpu_src === "poller" ? "every process" : "the last probe's top processes"} over ${c.load?.cores ?? "?"} cores)` : null,
      c.load ? `load ${num(c.load.l1)} on ${c.load.cores ?? "?"} cores` : null,
      c.mem ? `memory ${gb(c.mem.used)} used of ${gb(c.mem.total)}, pressure ${c.mem.pressure ?? "?"}` : null,
      c.swap ? `swap ${gb(c.swap.used)} of ${gb(c.swap.total)}` : null,
      c.disk ? `disk ${gb(c.disk.free)} free${c.disk.total ? ` of ${gb(c.disk.total)}` : ""}${c.disk.floor != null ? `, floor ${gb(c.disk.floor)}` : ""}` : null,
      c.jobs ? `fleetq ${c.jobs.running} running, ${c.jobs.queued} queued${c.jobs.reserved ? `, ${gb(c.jobs.reserved)} reserved` : ""}` : null,
      c.state === "green" ? "green: ok" : `${c.state === "red" ? "red, act now" : "amber, look soon"}: ${c.causes.join("; ")}`,
    ].filter(Boolean).join("\n");
  }

  // ---- numbers: an item's place in its table's explicit order ----
  /** id → number (1..N) in the order given (the server's table order: pinned, then position). Stable under any sort. */
  const numbering = (items) => new Map(items.map((i, k) => [i.id, i.n ?? k + 1]));

  // ---- the status badges every row shows, always: running, paused, stopped or blocked, needs me, done ----
  const BADGE = {
    running: { word: "running", state: "green" }, queued: { word: "paused", state: "amber" }, blocked: { word: "blocked", state: "red" },
    needs: { word: "needs me", state: "red" }, done: { word: "done", state: "green" }, parked: { word: "paused", state: "amber" }, // unowned: no badge, its ○ mark says it
  };
  function badges(i) {
    const out = [];
    const b = BADGE[i.run_state] ?? null;
    if (b && i.run_state !== "needs") out.push({ word: b.word, state: b.state, why: i.run_state });
    if (i.needs_you) out.push({ word: "needs me", state: "red", why: "waiting on you" });
    return out;
  }

  // ---- the glance line under each table's name ----
  /** "12 items · 3 need you · 2 running on mini": counts, and where the running ones run. */
  function tableLine(t) {
    const items = t.items ?? [];
    const needs = items.filter((i) => i.needs_you).length;
    const running = items.filter((i) => i.run_state === "running");
    const blocked = items.filter((i) => i.run_state === "blocked").length;
    const on = new Map();
    for (const i of running) { const m = i.machine_chip?.machine ?? "unassigned"; on.set(m, (on.get(m) ?? 0) + 1); }
    const where = [...on].sort((a, b) => b[1] - a[1]);
    const runText = !running.length ? null : where.length === 1 ? `${running.length} running on ${where[0][0]}` : `${running.length} running (${where.map(([m, n]) => `${n} ${m}`).join(", ")})`;
    return [`${items.length} item${items.length === 1 ? "" : "s"}`, needs ? `${needs} need${needs === 1 ? "s" : ""} you` : null, runText, blocked ? `${blocked} blocked` : null].filter(Boolean).join(" · ");
  }

  // ---- running now: every live run, fleetq job and background agent as one numbered list ----
  /** "$1.20" from "cost 1.20 USD" or "spent $3"; the cap from "cap $500"; "step 3 of 8" or "12/24 case-runs". */
  function money(text) {
    const s = String(text ?? "");
    const cost = /\b(?:cost|spent)(?: so far)?:?\s*\$?\s*([\d]+(?:\.\d+)?)/i.exec(s) ?? /\$([\d]+(?:\.\d+)?)\s+spent\b/i.exec(s);
    const cap = /\bcap:?\s*\$\s*([\d]+(?:\.\d+)?)/i.exec(s) ?? /\$([\d]+(?:\.\d+)?)\s+cap\b/i.exec(s);
    return { cost: cost ? Number(cost[1]) : null, cap: cap ? Number(cap[1]) : null };
  }
  function stepOf(text) {
    const s = String(text ?? "");
    const m = /\bstep (\d+) of (\d+)\b/i.exec(s) ?? /\b(\d+)\s*\/\s*(\d+)\s+(?:done|steps?|cases?|case-runs?|runs?)\b/i.exec(s);
    return m && Number(m[1]) <= Number(m[2]) ? { n: Number(m[1]), of: Number(m[2]) } : null;
  }
  /** The line that stops a run (the owner runs it; the board never does): fleetq cancel, kill, or end its record. */
  function stopLine(r, hereKey) {
    if (r.source === "fleetq" && r.ext) return { line: `fleetq cancel ${r.ext}`, how: "cancels the fleetq job" };
    if (r.pid && String(r.machine).toLowerCase() === String(hereKey).toLowerCase()) return { line: `kill ${r.pid}`, how: "stops its process on this machine" };
    return { line: `chaos run end ${r.id} --state failed`, how: "ends its record (stop the work where it runs)" };
  }
  /**
   * runs: /api/runs's open runs; active: /api/decisions/active's rows (background agents). Running first, then stale;
   * newest first inside each. Each row: what, machine, elapsed, cost and cap, step, the stop line, where it opens.
   */
  function running(runs, active, o = {}) {
    const now = o.now ?? Math.floor(Date.now() / 1000), key = o.key ?? ((n) => String(n ?? "").toLowerCase()), here = o.here ?? "";
    const rows = [];
    for (const r of runs ?? []) {
      if (r.ended_at != null) continue;
      const text = `${r.label} ${r.note ?? ""}`, { cost, cap } = money(text);
      const host = r.source === "fleetq" ? r.machine : hostNamed(r.label) ?? r.machine;
      rows.push({ kind: r.source === "fleetq" ? "job" : "run", id: r.id, what: r.note && r.label.length > 60 ? r.note : r.label, machine: key(host), elapsed_s: Math.max(0, now - r.started_at),
        cost, cap, step: stepOf(text), stale: r.state === "stale", item: r.item ?? null, pane: r.pane ?? null, stop: stopLine(r, here) });
    }
    for (const a of (active ?? []).filter((x) => x.kind === "run")) { // an agent's start row; a policy or a decision is not work
      const text = `${a.title} ${a.chosen ?? ""} ${a.status_why ?? ""}`, { cost, cap } = money(text);
      rows.push({ kind: "agent", id: a.id, what: a.title, machine: key(here), elapsed_s: a.age_s ?? Math.max(0, now - a.at), cost, cap, step: stepOf(text), stale: !!a.stale,
        item: a.links?.[0] ?? null, pane: a.by ?? null, stop: null });
    }
    rows.sort((a, b) => Number(a.stale) - Number(b.stale) || a.elapsed_s - b.elapsed_s);
    return rows.map((r, k) => ({ ...r, n: k + 1 }));
  }
  /** "3 running · $12 of $500": the live ones, and the money they say they spent of the caps they name (stale ones are counted apart). */
  function runningHeadline(rows) {
    const live = rows.filter((r) => !r.stale);
    const spent = live.reduce((a, r) => a + (r.cost ?? 0), 0), cap = live.reduce((a, r) => a + (r.cap ?? 0), 0);
    const costed = live.some((r) => r.cost != null);
    const money = cap && costed ? `$${spent.toFixed(spent < 10 ? 2 : 0)} of $${cap}` : cap ? `caps $${cap}` : costed ? `$${spent.toFixed(2)} spent` : null;
    return [`${live.length} running`, money].filter(Boolean).join(" · ");
  }

  // ---- your moves, until the Your-moves list is on this board: the needs-you items in their order ----
  /**
   * Needs-you items as moves: a numbered batch (key ask:<day>-<n>, or a "k/N" title) first, in its own order; then the
   * rest, pinned first, then newest. Items untouched for `olderS` (3 days) and not in a batch are counted as "N older".
   */
  function movesFallback(items, now = Math.floor(Date.now() / 1000), olderS = 3 * 86_400) {
    const nOf = (i) => Number(/^ask:[\w.-]*?-(\d+)$/.exec(i.key ?? "")?.[1] ?? /^(\d+)\/\d+\b/.exec(i.title ?? "")?.[1] ?? NaN);
    const xs = items.filter((i) => i.needs_you).map((i) => ({ i, b: nOf(i), t: i.updated_at ?? now }));
    const batch = xs.filter((x) => !Number.isNaN(x.b)).sort((a, b) => a.b - b.b);
    const rest = xs.filter((x) => Number.isNaN(x.b)).sort((a, b) => Number(!!b.i.pinned) - Number(!!a.i.pinned) || b.t - a.t);
    const recent = rest.filter((x) => now - x.t < olderS || x.i.pinned), older = rest.filter((x) => !(now - x.t < olderS || x.i.pinned));
    const move = ({ i }, k) => ({ n: k + 1, id: i.id, title: i.title.replace(/^\d+\/\d+\s+/, ""), ask: i.ask || "", table: i.table ?? null });
    const moves = [...batch, ...recent].map(move);
    return { moves, older: older.map((x, k) => move(x, moves.length + k)) };
  }

  // ---- goals: one line per focused goal, its next step numbered ----
  function goalLines(goals) {
    return (goals ?? []).filter((g) => g.status === "open").map((g, k) => {
      const ord = g.order ?? null;
      const done = ord?.done ?? g.progress?.done ?? 0, total = ord?.total ?? g.progress?.total ?? 0;
      const nextId = ord?.current?.id ?? g.next?.[0] ?? null;
      const s = nextId != null ? (g.steps ?? []).find((x) => x.id === nextId) ?? ord?.current ?? null : null;
      const n = s ? s.n ?? ord?.current?.n ?? Math.min(total, done + 1) : null;
      const needs = (g.steps ?? []).filter((x) => x.needs_you && x.state !== "done").length;
      return { rank: g.rank ?? k + 1, id: g.id, title: g.title, done, total, pct: total ? Math.round((100 * done) / total) : 0,
        next: s ? { id: s.id, title: s.title, n, state: s.state ?? null } : null, needs };
    });
  }

  // ---- the tiles ----
  /** Schedules: the next three to run, and the ones that failed or never ran (a day after the board first saw them); ours only unless `all` (system and other ones behind a toggle). */
  function schedules(rows, now = Math.floor(Date.now() / 1000), all = false) {
    const on = (rows ?? []).filter((s) => s.enabled !== false && (all || s.origin === "ours"));
    const failed = on.filter((s) => s.last === "failed" || s.last === "error" || (s.flags ?? []).includes("failed"));
    const never = on.filter((s) => s.last_at == null && s.first_seen != null && now - s.first_seen > 86_400 && (s.next_at == null || s.next_at < now));
    const next = on.filter((s) => s.next_at != null && s.next_at >= now).sort((a, b) => a.next_at - b.next_at).slice(0, 3);
    return { next, failed, never, state: failed.length ? "red" : never.length ? "amber" : "green", shown: on.length, others: (rows ?? []).filter((s) => s.enabled !== false && s.origin !== "ours").length };
  }
  /** Health: logins expired or ending soon, grants ending soon, secrets not set, stale agents, failed runs today, the service. */
  function health(o, now = Math.floor(Date.now() / 1000)) {
    const soon = 3 * 86_400, rows = [];
    for (const i of o.identities ?? []) {
      if (i.state && i.state !== "ok" && i.state !== "unknown") rows.push({ state: "red", text: `login ${i.handle || i.provider || i.id}: ${i.state.replace("_", " ")}`, href: "/fleet/resources?res=identities" });
      else if (i.expires_at && i.expires_at - now < soon) rows.push({ state: "amber", text: `login ${i.handle || i.provider || i.id} ends in ${Math.max(0, Math.round((i.expires_at - now) / 3600))} h`, href: "/fleet/resources?res=identities" });
    }
    for (const g of o.grants ?? []) if (g.until && g.until - now < soon && g.until > now) rows.push({ state: "amber", text: `grant ${g.title} ends ${g.until_text ?? "soon"}`, href: "/approvals#grants" });
    for (const s of o.secrets ?? []) if (s.status === "expired" || s.status === "expiring") rows.push({ state: s.status === "expired" ? "red" : "amber", text: `secret ${s.name} ${s.status}${s.why ? `: ${s.why}` : ""}`, href: "/system/secrets" });
    const stale = (o.active ?? []).filter((a) => a.stale);
    if (stale.length) rows.push({ state: "amber", text: `${stale.length} agent${stale.length === 1 ? "" : "s"} quiet over ${o.stale_h ?? 6} h: ${stale.slice(0, 2).map((a) => a.by).join(", ")}`, href: "/approvals#ledger" });
    const failed = (o.failed ?? []).filter((r) => r.ended_at != null && r.ended_at >= (o.midnight ?? 0));
    if (failed.length) rows.push({ state: "red", text: `${failed.length} run${failed.length === 1 ? "" : "s"} failed today: ${failed.slice(0, 2).map((r) => `#${r.id}`).join(", ")}`, href: "/fleet/jobs" });
    // Auto-clean per machine (storage-autoclean.ts): on, with its ages, or off with why and the line that turns it on.
    for (const m of o.autoclean?.machines ?? []) rows.push(m.auto.on
      ? { state: "green", text: `auto-clean on for ${m.host} (fleetq job folders after ${m.auto.job_d} d; repo caches, archives, CI scratch after ${m.auto.age_d} d; caches: ${m.auto.caches?.length ? m.auto.caches.map((k) => k.slice(7)).join(", ") : `none granted (${m.auto.grant_caches})`})${m.last?.needs ? `; ${m.last.needs} need you` : ""}`, href: `/work/compute/${encodeURIComponent(m.host)}/cleanup` }
      : { state: "amber", text: `auto-clean off for ${m.host}: ${m.auto.why} (${m.auto.line})`, href: `/work/compute/${encodeURIComponent(m.host)}/cleanup` });
    if (o.service === "by hand") rows.push({ state: "amber", text: "board runs by hand, not as a service (chaos service install)", href: "/system/settings" });
    rows.sort((a, b) => STATES.indexOf(b.state) - STATES.indexOf(a.state));
    return { rows, state: worst(rows.map((r) => r.state)) };
  }

  /** Spend in dollars: what the items' spend logs say over the window, and the monthly caps the logins carry. */
  function dollars(usage, identities) {
    const rows = (usage?.rows ?? []).filter((r) => r.spend_usd != null);
    const caps = [...new Map((identities ?? []).filter((i) => i.cap_usd && (i.cap_period ?? "month") === "month").map((i) => [i.id, i.cap_usd])).values()];
    return { usd: rows.length ? rows.reduce((a, r) => a + r.spend_usd, 0) : null, items: rows.length, cap: caps.length ? caps.reduce((a, x) => a + x, 0) : null };
  }

  globalThis.GlanceCore = { STATES, worst, hostNamed, card, strip, attention, cardFacts, cardTitle, numbering, badges, tableLine, money, stepOf, stopLine, running, runningHeadline, movesFallback, goalLines, schedules, health, dollars, gb };
})();
