// Probe times (docs/processes.md, "Probe times"): for each kind of read the board makes of a machine, the
// last attempt (time, age, ok or the error), the cadence and why, and a live countdown to the next one (a
// retry while a machine backs off). The server sends times; this counts down once a second in the browser,
// with no requests, corrected for the gap between the server's clock and this one.
(() => {
  const hms = (ms) => new Date(ms).toTimeString().slice(0, 8);
  const dur = (s) => (s < 90 ? `${Math.max(0, Math.round(s))} s` : s < 5400 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);
  let ticking = null;

  /** Refresh every countdown on the page from its data attributes. */
  const tick = () => document.querySelectorAll(".probe[data-at]").forEach(paint);
  function paint(el) {
    const now = Date.now() + Number(el.dataset.skew || 0);
    const next = el.dataset.next ? Number(el.dataset.next) : null;
    const word = el.dataset.ok === "1" ? "next" : "retry";
    el.querySelector(".pago").textContent = `${dur((now - Number(el.dataset.at)) / 1000)} ago`;
    el.querySelector(".pnext").textContent = next == null ? "next when asked" : next <= now ? `${word} due now` : `${word} in ${dur((next - now) / 1000)}`;
  }

  globalThis.ProbeTimes = {
    /** One line per kind of read. `serverAt` is the response's own time (ms), to correct for clock skew. */
    block(reads, serverAt) {
      if (!reads?.length) return null;
      const skew = serverAt ? serverAt - Date.now() : 0;
      ticking ??= setInterval(tick, 1000);
      const out = h("div", { class: "probes" }, reads.map((p) =>
        h("div", { class: `probe ${p.ok ? "ok" : "bad"}`, "data-kind": p.kind, "data-at": String(p.at), "data-next": p.next_at == null ? "" : String(p.next_at), "data-ok": p.ok ? "1" : "0", "data-skew": String(skew),
          title: `${p.kind}: ${p.cadence_s ? `every ${p.cadence_s} s, ` : ""}${p.why}` },
          h("span", { class: "pkind" }, p.kind), " ", hms(p.at), " · ", h("span", { class: "pago" }, ""), " · ",
          p.ok ? h("span", { class: "pok" }, "ok") : h("span", { class: "pbad" }, `error: ${p.error ?? "no answer"}`), " · ",
          h("span", { class: "pnext" }, ""), " ",
          h("span", { class: "muted pcad" }, p.cadence_s ? `(every ${p.cadence_s} s: ${p.why})` : `(${p.why})`))));
      out.querySelectorAll(".probe").forEach(paint);
      return out;
    },
    tick,
  };
})();
