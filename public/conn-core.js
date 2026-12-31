// Connection health, the reading of it (docs/connection-health.md): from the probe's rows (conn-health.ts), this
// board's own sleep gaps, each machine's drops with a likely cause, the per-minute strip and the graph. Pure; the page,
// the server and `chaos health connection` read the same file, so the card, the graph and the CLI agree. Bun loads it.
(() => {
  const MIN = 60_000;
  /** A gap in this board's own rows longer than this many probe periods reads as the laptop asleep (or the board off). */
  const GAP_PERIODS = 3;
  const CAUSES = ["laptop asleep", "dark wake", "board off", "laptop offline", "relayed", "host unreachable"];

  const failed = (r) => r.ok_n < r.n;
  const endOf = (r) => r.at + (r.span_s ? r.span_s * 1000 : 0);

  /**
   * The times nobody probed: a gap between two of this board's own rows (kind self) longer than GAP_PERIODS probe
   * periods. The row after a gap that says `start` began a new board process: "board off"; else "laptop asleep" (a
   * laptop's timers do not fire while it sleeps). A gap still open (no row since) ends at `now`.
   */
  function gaps(self, probeS, now = null) {
    const p = probeS * 1000, limit = Math.max(GAP_PERIODS * p, 90_000), out = [];
    const rows = [...(self ?? [])].sort((a, b) => a.at - b.at);
    for (let i = 1; i < rows.length; i++) {
      const prev = endOf(rows[i - 1]), next = rows[i].at;
      if (next - prev > limit) out.push({ start: prev + p, end: next, cause: rows[i].note === "start" ? "board off" : "laptop asleep" });
    }
    const last = rows[rows.length - 1];
    if (last && now != null && now - endOf(last) > limit) out.push({ start: endOf(last) + p, end: null, cause: "laptop asleep" });
    return out;
  }
  const inGap = (gs, t) => gs.some((g) => t >= g.start && t < (g.end ?? Infinity));
  /** A gap that falls between two times. */
  const gapBetween = (gs, a, b) => gs.find((g) => g.start > a && g.start < b) ?? null;

  /** This board's own state near a time: the self row closest to it within one period and a half. */
  function selfAt(self, t, probeS) {
    let best = null, d = probeS * 1500;
    for (const r of self ?? []) { const x = Math.abs(r.at - t); if (x <= d) { best = r; d = x; } }
    return best;
  }
  /** This board offline at that row: no default route, or neither the gateway nor the internet answered (conn-health.ts). */
  const offline = (s) => !!s && (s.ok_n < s.n || s.error === "internet silent");

  /** The most common text in a list (the run's error), or null. */
  function common(xs) {
    const c = new Map();
    for (const x of xs) if (x) c.set(x, (c.get(x) ?? 0) + 1);
    return [...c.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
  }

  /**
   * One machine's periods worth naming, oldest first: each drop (kind outage) with its likely cause, each stretch the
   * path was relayed (kind relayed), and this board's sleep gaps (kind asleep). A drop is a run of failed rows; it ends
   * at the next row that answered, or is still open (end null). A sleep gap splits a run, and is never a drop itself.
   *   laptop offline   this board had no network (no default route, or neither the gateway nor the internet answered)
   *   relayed          the path to the machine went through a relay (tailscale DERP) during or right before the drop
   *   host unreachable everything else: this board was online and the machine did not answer
   */
  function periods(rows, self, probeS, now = null) {
    const p = probeS * 1000, gs = gaps(self, probeS, now), out = gs.map((g) => ({ kind: "asleep", start: g.start, end: g.end, cause: g.cause, detail: null }));
    const rs = [...(rows ?? [])].sort((a, b) => a.at - b.at);
    let run = null, relay = null, lastOk = null, woke = false; // woke: a sleep gap just ended and nothing answered since
    const close = (end, byGap = false) => {
      if (!run) return;
      // Failures only between two sleep gaps: the laptop woke for a moment (a dark wake) without its network. Not a drop.
      if (run.woke && byGap) { out.push({ kind: "asleep", start: run.start, end, cause: "dark wake", detail: common(run.rows.map((r) => r.error)) }); run = null; return; }
      const near = run.rows.map((r) => selfAt(self, r.at, probeS));
      const relayed = run.rows.some((r) => r.relay_n > 0) || (lastOk?.relay_n > 0);
      const cause = near.some(offline) ? "laptop offline" : relayed ? "relayed" : "host unreachable";
      const counted = run.rows.reduce((a, r) => a + (r.span_s ? (r.n - r.ok_n) * p : p), 0); // a 5-minute row: its misses; a raw one: a period
      const length = run.rows.every((r) => !r.span_s) ? (end ?? now ?? run.rows[run.rows.length - 1].at) - run.start : counted;
      out.push({ kind: "outage", start: run.start, end, cause, length_ms: Math.max(length, 0), samples: run.rows.reduce((a, r) => a + r.n - r.ok_n, 0),
        detail: cause === "laptop offline" ? common(near.map((s) => s?.error)) ?? "no network" : common(run.rows.map((r) => r.error)), approx: run.rows.some((r) => r.span_s > 0) });
      run = null;
    };
    const closeRelay = (end) => {
      if (relay && relay.rows.length >= 2) out.push({ kind: "relayed", start: relay.start, end, cause: "relayed", detail: common(relay.rows.map((r) => r.relay)), length_ms: end - relay.start });
      relay = null;
    };
    for (let i = 0; i < rs.length; i++) {
      const r = rs[i], prev = rs[i - 1];
      const g = prev ? gapBetween(gs, prev.at, r.at) : gs.find((x) => x.end != null && x.end <= r.at && r.at - x.end <= 2 * p) ?? null;
      if (g) { close(g.start, true); closeRelay(g.start); woke = true; }
      if (failed(r) && r.ok_n === 0) {
        closeRelay(r.at);
        if (!run) run = { start: r.at, rows: [], woke };
        run.rows.push(r);
      } else {
        if (failed(r)) { // a 5-minute row with some misses: a drop, its length counted from its misses; the next such row joins it
          if (run && endOf(run.rows[run.rows.length - 1]) >= r.at) run.rows.push(r);
          else { close(r.at); run = { start: r.at, rows: [r], woke: false }; }
        } else close(r.at);
        lastOk = r; woke = false;
        if (r.ts_n && r.relay_n * 2 > r.ts_n) { if (!relay) relay = { start: r.at, rows: [] }; relay.rows.push(r); }
        else closeRelay(r.at);
      }
    }
    const last = rs[rs.length - 1], tail = last ? gs.find((x) => x.start > last.at) : null; // asleep since the last row
    close(tail ? tail.start : null, !!tail);
    closeRelay(tail ? tail.start : last ? endOf(last) : now ?? 0);
    return out.sort((a, b) => a.start - b.start);
  }

  /** One machine over a window: drops (outages only, never sleep), the longest, whether it is down now, time relayed. */
  function summary(ps, from, now) {
    const drops = ps.filter((x) => x.kind === "outage" && (x.end ?? now) >= from);
    const longest = drops.reduce((a, x) => Math.max(a, x.length_ms ?? 0), 0);
    const open = drops.find((x) => x.end == null) ?? null;
    const relayed = ps.filter((x) => x.kind === "relayed" && (x.end ?? now) >= from).reduce((a, x) => a + (x.length_ms ?? 0), 0);
    const asleep = ps.filter((x) => x.kind === "asleep" && (x.end ?? now) >= from).reduce((a, x) => a + ((x.end ?? now) - Math.max(x.start, from)), 0);
    return { drops: drops.length, longest_ms: longest, down_since: open ? open.start : null, down_cause: open ? open.cause : null, relayed_ms: relayed, asleep_ms: asleep,
      causes: Object.fromEntries(CAUSES.map((c) => [c, drops.filter((x) => x.cause === c).length]).filter(([, n]) => n)) };
  }

  /** "45 s", "4 min", "2.5 h", "24 h". */
  function dur(ms) {
    const s = Math.round((ms ?? 0) / 1000);
    if (s < 90) return `${s} s`;
    if (s < 5400) return `${Math.round(s / 60)} min`;
    const h = s / 3600;
    return Number.isInteger(h) ? `${h} h` : `${h.toFixed(1)} h`; // a window reads "24 h", a length "2.5 h"
  }
  const hm = (t) => { const d = new Date(t), p = (n) => String(n).padStart(2, "0"); return `${p(d.getHours())}:${p(d.getMinutes())}`; };
  const md = (t) => { const d = new Date(t), p = (n) => String(n).padStart(2, "0"); return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${hm(t)}`; };

  /** The Health card's row for a machine, or null when it has nothing to say: "mini: 3 drops in 24 h, longest 4 min". */
  function healthLine(machine, s, windowMs, now) {
    if (s.down_since != null) return { state: "red", text: `${machine}: unreachable for ${dur(now - s.down_since)}${s.down_cause && s.down_cause !== "host unreachable" ? ` (${s.down_cause})` : ""}` };
    if (!s.drops) return null;
    return { state: "amber", text: `${machine}: ${s.drops} drop${s.drops === 1 ? "" : "s"} in ${dur(windowMs)}, longest ${dur(s.longest_ms)}` };
  }

  /**
   * The reachability strip: one cell per step (a minute by default) from `from` to `to`, each up, down, partial (some
   * probes failed), asleep (this board was not probing: laptop asleep or board off) or none (no row).
   */
  function strip(rows, ps, from, to, step = MIN) {
    const n = Math.max(1, Math.ceil((to - from) / step)), cells = Array.from({ length: n }, () => ({ ok: 0, bad: 0, relay: 0 }));
    for (const r of rows ?? []) {
      const a = Math.floor((r.at - from) / step), b = Math.floor((endOf(r) - 1 - from) / step);
      for (let i = Math.max(0, a); i <= Math.min(n - 1, Math.max(a, b)); i++) { cells[i].ok += r.ok_n; cells[i].bad += r.n - r.ok_n; cells[i].relay += r.relay_n ?? 0; }
    }
    const sleeps = ps.filter((x) => x.kind === "asleep");
    const over = (g, t) => t + step > g.start && t < (g.end ?? Infinity);
    return cells.map((c, i) => {
      const t = from + i * step;
      // a dark wake's failed probe is the laptop half awake, not the machine down: drawn asleep like the gap around it
      const dark = c.bad && !c.ok && sleeps.some((g) => g.cause === "dark wake" && over(g, t));
      const state = c.bad && c.ok ? "partial" : dark ? "asleep" : c.bad ? "down" : c.ok ? "up" : sleeps.some((g) => over(g, t)) ? "asleep" : "none";
      return { t, state, relayed: c.relay > 0 };
    });
  }

  /** Axis ticks on local hour (or day) boundaries. */
  function ticks(from, to, tick) {
    const d = new Date(from), hrs = tick / 3_600_000;
    d.setMinutes(0, 0, 0);
    d.setHours(hrs >= 24 ? 0 : Math.floor(d.getHours() / hrs) * hrs);
    const out = [];
    for (let t = d.getTime(); t <= to; t += tick) if (t >= from) out.push(t);
    return out;
  }
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const COLOUR = { up: "var(--ok)", down: "var(--err)", partial: "var(--warn)", asleep: "url(#conn-hatch)", none: "transparent" };

  /**
   * The graph, as an SVG string: the reachability strip on top (green up, red down, amber partial, hatched asleep),
   * then ssh connect time (solid) and tailscale ping time (dashed) on a log scale, relayed stretches shaded amber and
   * sleep gaps hatched and named, so a gap never reads as an outage.
   */
  function svg(rows, ps, from, to, o = {}) {
    const W = o.width ?? 720, H = o.height ?? 170, L = 44, R = 8, T0 = 4, SH = 12, PT = SH + 14, PB = H - 18;
    const x = (t) => L + ((t - from) / (to - from)) * (W - L - R);
    const ms = (v) => Math.max(1, Math.min(20_000, v));
    const y = (v) => PB - ((Math.log10(ms(v)) - 0) / (Math.log10(20_000) - 0)) * (PB - PT);
    const step = to - from <= 2 * 86_400_000 ? MIN : Math.ceil((to - from) / (W - L - R) / MIN) * MIN; // a cell a minute up to two days
    const cells = strip(rows, ps, from, to, step);
    const parts = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="100%" class="conn-svg" role="img" aria-label="${esc(o.label ?? "connection health")}">`,
      `<defs><pattern id="conn-hatch" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" fill="var(--surface)"/><line x1="0" y1="0" x2="0" y2="6" stroke="var(--muted)" stroke-width="2" opacity=".5"/></pattern></defs>`];
    // the shading behind the lines: relayed stretches, then sleep gaps
    for (const p of ps.filter((q) => q.kind === "relayed")) parts.push(`<rect class="conn-relay" x="${x(Math.max(p.start, from)).toFixed(1)}" y="${PT}" width="${Math.max(1, x(Math.min(p.end ?? to, to)) - x(Math.max(p.start, from))).toFixed(1)}" height="${PB - PT}" fill="var(--warn)" opacity=".15"><title>relayed ${esc(md(p.start))} for ${esc(dur(p.length_ms))}${p.detail ? ` via ${esc(p.detail)}` : ""}</title></rect>`);
    for (const p of ps.filter((q) => q.kind === "asleep" && (q.end ?? to) > from && q.start < to)) {
      const a = x(Math.max(p.start, from)), b = x(Math.min(p.end ?? to, to));
      parts.push(`<rect class="conn-asleep" x="${a.toFixed(1)}" y="${PT}" width="${Math.max(1, b - a).toFixed(1)}" height="${PB - PT}" fill="url(#conn-hatch)"><title>${esc(p.cause)} ${esc(md(p.start))} to ${p.end ? esc(hm(p.end)) : "now"}: not an outage</title></rect>`);
      if (b - a > 40) parts.push(`<text x="${((a + b) / 2).toFixed(1)}" y="${PT + 12}" text-anchor="middle" font-size="10" fill="var(--muted)">${esc(p.cause === "board off" ? "board off" : "asleep")}</text>`);
    }
    // the strip
    const cw = (W - L - R) / cells.length;
    // one rect per run of equal cells (a day is a handful of rects, not 1440), each titled with its times; a minute's
    // drop is drawn at least 1.5 px wide so it shows
    for (let i = 0; i < cells.length;) {
      let j = i;
      while (j + 1 < cells.length && cells[j + 1].state === cells[i].state) j++;
      const c = cells[i];
      if (c.state !== "none") parts.push(`<rect class="conn-cell s-${c.state}" x="${(L + i * cw).toFixed(1)}" y="${T0}" width="${Math.max((j - i + 1) * cw + 0.3, c.state === "up" ? 0 : 1.5).toFixed(2)}" height="${SH}" fill="${COLOUR[c.state]}"><title>${esc(hm(c.t))}–${esc(hm(cells[j].t + step))} ${c.state}</title></rect>`);
      i = j + 1;
    }
    // the axes: ms on a log scale, hours along the bottom
    for (const v of [10, 100, 1000, 10_000]) parts.push(`<line x1="${L}" x2="${W - R}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}" stroke="var(--border)" stroke-width="1"/><text x="${L - 4}" y="${(y(v) + 3).toFixed(1)}" text-anchor="end" font-size="10" fill="var(--muted)">${v >= 1000 ? `${v / 1000} s` : `${v} ms`}</text>`);
    const span = to - from, tick = span > 3 * 86_400_000 ? 86_400_000 : span > 36 * 3_600_000 ? 6 * 3_600_000 : span > 12 * 3_600_000 ? 3 * 3_600_000 : 3_600_000;
    for (const t of ticks(from, to, tick)) parts.push(`<text x="${x(t).toFixed(1)}" y="${H - 4}" text-anchor="middle" font-size="10" fill="var(--muted)">${esc(tick >= 86_400_000 ? md(t).slice(0, 5) : hm(t))}</text>`);
    // the lines: one point per pixel column (the mean of its rows), broken where no row answered for GAP_PERIODS probes
    const colMs = (to - from) / (W - L - R), brk = Math.max(GAP_PERIODS * (o.probeS ?? 30) * 1000, 1.5 * colMs);
    const line = (key, cls, dash) => {
      const cols = new Map();
      for (const r of rows) {
        const v = r[key];
        if (v == null || r.at < from || r.at > to) continue;
        const k = Math.floor((r.at - from) / colMs), c = cols.get(k) ?? { sum: 0, n: 0, at: r.at };
        c.sum += v; c.n++; cols.set(k, c);
      }
      let d = "", prev = null;
      for (const k of [...cols.keys()].sort((a, b) => a - b)) {
        const c = cols.get(k), t = from + (k + 0.5) * colMs, px = `${x(t).toFixed(1)},${y(c.sum / c.n).toFixed(1)}`;
        d += prev != null && t - prev <= brk ? `L${px}` : `M${px}l0.01,0`; // a point on its own still shows (round caps)
        prev = t;
      }
      return d ? `<path class="${cls}" d="${d}" fill="none" stroke="var(--accent)" stroke-width="1.4" stroke-linecap="round"${dash ? ' stroke-dasharray="3 2" opacity=".75"' : ""}/>` : "";
    };
    parts.push(line("ssh_ms", "conn-ssh", false), line("ts_ms", "conn-ts", true));
    // a drop's start, marked on the strip
    for (const p of ps.filter((q) => q.kind === "outage" && q.start >= from)) parts.push(`<line class="conn-drop" x1="${x(p.start).toFixed(1)}" x2="${x(p.start).toFixed(1)}" y1="${T0}" y2="${PB}" stroke="var(--err)" stroke-width="1" opacity=".5"><title>drop ${esc(md(p.start))}, ${esc(dur(p.length_ms))}: ${esc(p.cause)}</title></line>`);
    parts.push("</svg>");
    return parts.join("");
  }

  globalThis.ConnCore = { CAUSES, GAP_PERIODS, gaps, periods, summary, strip, svg, healthLine, dur, hm, md };
})();
