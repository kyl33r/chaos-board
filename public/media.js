// Media (docs/media.md): the screenshots, images, clips and PDFs agents attach to what they report, shown where the
// owner reviews. One index from /api/media (every file still on the board, with its links), read every 30 s.
//   Media.thumbs(kind, id)  a strip of lazy thumbnails for a row (an item's includes its reports and approvals)
//   Media.open(att)         the lightbox: the full image, clip or PDF, its caption, who attached it, its hash
//   Media.gallery()         the gallery section (the Approvals page's Ledger lane): every attachment, filterable by project, kind, date
(() => {
  const POLL_MS = 30_000;
  let index = null, chain = null, loading = null;
  const waiting = new Set(); // strips drawn before the index arrived

  async function load() {
    loading ??= fetch("/api/media").then((r) => (r.ok ? r.json() : null)).then((d) => {
      if (d) { index = d.attachments; chain = d.chain; }
      for (const f of [...waiting]) { waiting.delete(f); f(); }
    }).catch(() => {}).finally(() => { loading = null; });
    return loading;
  }
  setInterval(() => { if (!document.hidden) load(); }, POLL_MS);

  const linked = (a, kind, id) => a.links.some((l) => (l.kind === kind && l.target === id) || (kind === "item" && l.item === id));
  const filesFor = (kind, id) => (index ?? []).filter((a) => linked(a, kind, id));
  const isImage = (a) => a.mime.startsWith("image/");
  const day = (s) => new Date(s * 1000).toISOString().slice(0, 10);
  const kb = (b) => (b >= 1048576 ? `${(b / 1048576).toFixed(1)} MB` : `${Math.ceil(b / 1024)} KB`);
  const captionOf = (a, kind, id) => (a.links.find((l) => l.kind === kind && l.target === id && l.caption) ?? a.links.find((l) => l.caption))?.caption ?? "";

  function thumb(a, label) {
    const inner = isImage(a) ? h("img", { src: a.url, alt: label || "attachment", loading: "lazy", decoding: "async", width: 48, height: 32 })
      : h("span", { class: "mthumb-kind", "aria-hidden": "true" }, a.mime === "video/mp4" ? "▶" : "PDF");
    return h("button", { type: "button", "data-op": "media.show", class: "mthumb", title: label || `${a.mime} · ${kb(a.bytes)}`, "aria-label": `Open attachment${label ? `: ${label}` : ""}`,
      onclick: (e) => { e.stopPropagation(); open(a, label); } }, inner);
  }

  /** A row's thumbnails (empty when it has none); fills itself once the index loads. */
  function thumbs(kind, id, max = 4) {
    const box = h("span", { class: "mthumbs" });
    const fill = () => {
      const files = filesFor(kind, id);
      box.replaceChildren(...files.slice(0, max).map((a) => thumb(a, captionOf(a, kind, id))),
        ...(files.length > max ? [h("span", { class: "muted small" }, `+${files.length - max}`)] : [])); // replaceChildren prints a null
    };
    if (index) fill(); else { waiting.add(fill); load(); }
    return box;
  }

  let box = null, lastFocus = null;
  function close() { box?.remove(); box = null; lastFocus?.focus?.(); }
  /** The lightbox. Esc or a click outside closes it. */
  function open(a, label = "") {
    close();
    lastFocus = document.activeElement;
    const body = isImage(a) ? h("img", { src: a.url, alt: label || "attachment" })
      : a.mime === "video/mp4" ? h("video", { src: a.url, controls: true, preload: "metadata" })
      : h("iframe", { src: a.url, title: label || "PDF attachment" });
    const where = a.links.map((l) => `${l.kind} ${l.kind === "decision" ? "D" : "#"}${l.target}`).join(", ");
    const closeBtn = h("button", { type: "button", "data-op": "ui:close", class: "x", "aria-label": "Close", onclick: close }, "✕");
    box = h("div", { class: "mlightbox", role: "dialog", "aria-modal": "true", "aria-label": label || "Attachment", onclick: (e) => { if (e.target === box) close(); },
      onkeydown: (e) => { if (e.key === "Escape") { e.stopPropagation(); close(); } } },
      h("figure", {}, closeBtn, body,
        h("figcaption", {}, label ? h("div", {}, label) : "",
          h("div", { class: "muted small" }, `${a.mime} · ${kb(a.bytes)}${a.width ? ` · ${a.width}×${a.height}` : ""} · ${day(a.first_at)} by ${a.first_by} · on ${where}`),
          h("div", { class: "muted small mono", title: "sha256: board media verify re-hashes it" }, a.sha256),
          h("a", { "data-op": "media.open", href: a.url, target: "_blank", rel: "noreferrer", class: "small" }, "Open the file"))));
    document.body.append(box);
    closeBtn.focus();
  }

  // ---- the gallery ----
  function gallery() {
    const sect = h("section", { id: "ledger-media", class: "mgallery" });
    let proj = "", kind = "", since = "";
    const draw = () => {
      if (!index) { sect.replaceChildren(h("h3", {}, "Media"), h("p", { class: "muted small" }, "Loading…")); return; }
      const projects = [...new Set(index.flatMap((a) => a.links.map((l) => l.project).filter(Boolean)))].sort();
      const kinds = [...new Set(index.flatMap((a) => a.links.map((l) => l.kind)))].sort();
      const from = since ? Date.now() / 1000 - Number(since) * 86400 : 0;
      const rows = index.filter((a) => a.links.some((l) => (!proj || l.project === proj) && (!kind || l.kind === kind) && l.at >= from));
      const pick = (label, value, opts, set) => h("select", { "data-op": "media.list", "aria-label": label, onchange: (e) => { set(e.target.value); draw(); } },
        ...opts.map(([v, t]) => h("option", { value: v, ...(v === value ? { selected: true } : {}) }, t)));
      sect.replaceChildren(
        h("div", { class: "sect-head" }, h("h3", {}, "Media ", h("span", { class: "muted" }, `${rows.length} of ${index.length}`)),
          h("span", { class: chain?.ok === false ? "chip hot" : "muted small" }, chain?.ok === false ? `media ledger broken: ${chain.why}` : "private to this board · board media verify")),
        h("div", { class: "lctl" },
          pick("project", proj, [["", "all projects"], ...projects.map((p) => [p, p])], (v) => (proj = v)),
          pick("kind", kind, [["", "all kinds"], ...kinds.map((k) => [k, k])], (v) => (kind = v)),
          pick("since", since, [["", "any date"], ["1", "today"], ["7", "7 days"], ["30", "30 days"]], (v) => (since = v))),
        rows.length ? h("div", { class: "mgrid" }, rows.map((a) => {
          const l = a.links.find((x) => (!proj || x.project === proj) && (!kind || x.kind === kind)) ?? a.links[0];
          const label = l?.caption || captionOf(a, l?.kind, l?.target);
          return h("div", { class: "mcell" }, thumb(a, label),
            h("div", { class: "small" }, label || h("span", { class: "muted" }, a.mime)),
            h("div", { class: "muted small" }, `${day(Math.max(...a.links.map((x) => x.at)))} · ${a.links.map((x) => `${x.kind} ${x.kind === "decision" ? "D" : "#"}${x.target}`).join(", ")}`));
        })) : h("p", { class: "muted small" }, index.length ? "Nothing matches." : "No attachments yet. Agents add them with: board attach item <id> <file>, or --attach <file> on item report, item done and decide."));
    };
    draw();
    if (!index) { waiting.add(draw); load(); }
    return sect;
  }

  /** An attachment by its sha256 or a prefix of it (a view pushed from the CLI names one). */
  const bySha = (sha) => (index ?? []).find((a) => a.sha256.startsWith(String(sha).toLowerCase())) ?? null;

  load();
  globalThis.Media = Object.freeze({ thumbs, open, gallery, load, filesFor, bySha });
})();
