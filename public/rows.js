// One row, one set of pane actions, for every page.
//   Row(parts)      the row every page composes: lead (status/checkbox), title, small acts, brief, body,
//                   pills (tags, state, owner chip) and the action buttons. Board items, Your choice rows,
//                   waiting panes and Permission denied rows all render through it.
//   Actions         the client half of the server's action registry (actions.ts): it renders a row's
//                   declared actions as buttons, disabled with the server's reason, and runs them through
//                   the one endpoint, POST /api/act. Pages never call the pane endpoints themselves.
// Uses h(), toast(), confirmed() and uiFetch() from app.js.
(() => {
  // The one icon registry: every row action's icon, hover text and words (aria-label). Icons can be
  // overridden in Settings (ui.icons); Open stays a word, approve uses approvals.button_label.
  const LABEL = { open: "Open", paste: "Paste", submit: "Submit", copy: "Copy prompt", "ask-master": "Ask master", done: "Done", dismiss: "Dismiss", approve: "LGTM", decline: "Decline", details: "Details", yes: "Yes", no: "No", terminal: "Open terminal" };
  const ICON0 = { paste: "⎘", submit: "↵", copy: "📋", "ask-master": "★", done: "☑", dismiss: "⊘", details: "ⓘ", decline: "✗", yes: "✓", no: "✗" };
  const TITLE = {
    open: "Open: focus its pane (or open its link or doc)",
    paste: "Paste into its pane (no Enter); you stay on the board",
    submit: "Submit: paste and press Enter in its pane",
    copy: "Copy prompt",
    "ask-master": "Ask master: paste the prompt into the master's composer (you press Enter)",
    done: "Done",
    dismiss: "Dismiss",
    approve: "LGTM: approve, and tell its pane (or the master)",
    decline: "Decline",
    terminal: "Open terminal: a new terminal with the command typed in (not run); you check it and press Enter",
  };
  const icon = (id) => (typeof SETTINGS !== "undefined" && SETTINGS?.["ui.icons"]?.[id]) || ICON0[id] || "";
  const approveLabel = () => (typeof SETTINGS !== "undefined" && SETTINGS?.["approvals.button_label"]) || "🙏 LGTM";

  const refBody = (ref) => (ref.kind === "item" ? { item: ref.id } : ref.kind === "denial" ? { denial: ref.id } : { pane: ref.pane });

  /** Run one action on one row; resolves to the server's JSON, or null after a toast. */
  async function run(action, ref, extra = {}) {
    if (ref.rev !== undefined && extra.rev === undefined) extra = { ...extra, rev: ref.rev }; // the item as shown: a changed ask is refused as stale
    if (action === "done" && !confirmed("done", "Mark this done?")) return null;
    const post = (more = {}) => uiFetch("/api/act", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, ...refBody(ref), ...extra, quiet: undefined, ...more }) });
    try {
      if (action === "copy") {
        // Start the clipboard write inside the click (WebKit allows it then); fall back to the server's pbcopy.
        const text = post().then((r) => (r.gone ? { ok: false, error: RELOAD } : r.json())).then((j) => { if (!j.ok) throw new Error(j.error); return j.text; });
        try {
          if (!window.ClipboardItem) throw new Error("no ClipboardItem");
          await navigator.clipboard.write([new ClipboardItem({ "text/plain": text.then((t) => new Blob([t], { type: "text/plain" })) })]);
        } catch {
          const r2 = await post({ pbcopy: true });
          const j = r2.gone ? { ok: false, error: RELOAD } : await r2.json();
          if (!j.ok) { toast(j.error ?? "copy failed"); return null; }
        }
        toast("copied");
        return { ok: true };
      }
      const quiet = !!extra.quiet;
      const r = await post();
      if (r.gone) { toast(RELOAD); return null; } // never a gate message: the person is clearly the one clicking
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { if (!quiet) toast(j.error ?? `${LABEL[action]} failed`); return null; }
      if (!quiet) toast(j.note ?? j.message ?? (
        action === "submit" ? `sent to ${j.pane}: "${String(j.text ?? "").slice(0, 60)}"`
        : action === "paste" ? `pasted into ${j.pane}${j.focused ? " (focused)" : ""}: press Enter there`
        : action === "ask-master" ? "prompt in the master composer: review, then Enter"
        : action === "open" ? (j.did ?? []).join("; ") || "opened"
        : action === "done" ? "done" : action === "dismiss" ? "dismissed" : "ok"));
      return j;
    } catch { toast("offline"); return null; }
  }

  /**
   * A row's action buttons: the actions it declares (with labels it may rename), each disabled with the
   * server's reason when it can't run now. `avail` is the row's { action: { ok, why, note } }.
   * Options: labels { action: text }, quick (quick replies + a reply box for submit), compact (icons).
   */
  function buttons(ref, avail, declared, o = {}) {
    const out = [];
    const after = () => o.after?.();
    for (const id of declared) {
      if (id === "unqueue") continue; // shown as the ⏳ queued chip's ✗
      const a = avail?.[id] ?? { ok: false, why: "not available" };
      const label = id === "approve" ? approveLabel() : o.labels?.[id] ?? LABEL[id];
      if (id === "submit" && o.quick) {
        const input = h("input", { "data-op": "ui:quick-reply", class: "nreply", placeholder: "reply…", "aria-label": `Reply in ${o.pane ?? "the pane"}`, disabled: !a.ok, title: a.ok ? "submitted with Enter" : a.why ?? "",
          onkeydown: (e) => { if (e.key === "Enter" && e.target.value.trim()) { e.preventDefault(); run("submit", ref, { text: e.target.value }).then((x) => { if (x) { e.target.value = ""; after(); } }); } } });
        out.push(h("span", { class: "nqr", title: a.ok ? "" : a.why ?? "" },
          ...(o.quick ?? []).map((q) => h("button", { "data-op": "ui:quick-reply", "data-act": "submit", class: `big${a.ok ? "" : " off"}`, "aria-disabled": String(!a.ok), "aria-label": q.label, title: a.ok ? `${q.label}: submit "${q.text}"` : `${q.label}: ${a.why ?? "not possible now"}`, onclick: () => (a.ok ? run("submit", ref, { text: q.text }).then((x) => x && after()) : toast(`${q.label}: ${a.why ?? "not possible now"}`)) }, icon(q.label.toLowerCase()) || q.label)),
          input,
          h("button", { "data-op": "ui:quick-reply", "data-act": "submit", class: `big${a.ok ? "" : " off"}`, "aria-disabled": String(!a.ok), "aria-label": "Submit the reply", title: a.ok ? "Submit the reply (paste and Enter)" : a.why ?? "", onclick: () => (!a.ok ? toast(`Submit: ${a.why ?? "not possible now"}`) : input.value.trim() && run("submit", ref, { text: input.value }).then((x) => { if (x) { input.value = ""; after(); } })) }, icon("submit"))));
        continue;
      }
      out.push(h("button", { "data-op": "ui:act", "data-act": id, class: `big${id === "open" ? " open" : ""}${a.ok ? "" : " off"}`, type: "button", "aria-disabled": String(!a.ok),
        title: a.ok ? `${o.titles?.[id] ?? TITLE[id] ?? label}${a.note ? ` (${a.note})` : ""}` : `${o.titles?.[id] ?? TITLE[id] ?? label}: ${a.why ?? "not possible now"}`, "aria-label": label,
        onclick: (e) => { e.stopPropagation(); if (!a.ok) return toast(`${label}: ${a.why ?? "not possible now"}`); run(id, ref).then((x) => { if (x && a.note && id === "open") toast(a.note); if (x) after(); }); },
      }, ...face(id, label, a)));
    }
    // What the board queued for this row: ⏳ queued for <pane>, with ✗ to cancel.
    if (o.queued?.length) out.unshift(h("span", { class: "spill queued", title: o.queued.map((q) => q.text).join("\n") },
      `⏳ queued for ${o.queued[0].pane}${o.queued.length > 1 ? ` (${o.queued.length})` : ""} `,
      h("button", { "data-op": "ui:act", "data-act": "unqueue", class: "xq", title: "cancel the queued submission", "aria-label": "Cancel queued", onclick: (e) => { e.stopPropagation(); run("unqueue", ref).then((x) => x && after()); } }, "✗")));
    const why = declared.filter((id) => id !== "unqueue").map((id) => avail?.[id]).find((a) => a && !a.ok && a.why);
    if (o.reason !== false && why) out.push(h("span", { class: "muted small rwhy" }, `${why.lock ? "🔒 " : ""}${why.why}`));
    return out;
  }

  /** A button's face: Open a word, approve its label, the rest their icon (the words are the aria-label). */
  function face(id, label, a) {
    const lock = a.lock ? "🔒 " : "";
    if (id === "open" || id === "terminal") return [`${lock}${label}`];
    if (id === "copy" && label !== LABEL.copy) return [`${lock}${label}`]; // "📋 Copy command" spelled out
    if (id === "approve") return [`${lock}${label}`];
    const ic = icon(id);
    return ic ? [`${lock}${ic}`] : [`${lock}${label}`];
  }

  /**
   * The one row. parts: { cls, attrs, lead, title, acts, brief, body, pills, cta } → the structure every
   * page's CSS expects (div.item > .kind, .title, .acts, .brief, .rbody, .foot > .pills + .cta).
   */
  function Row(p) {
    return h("div", { ...(p.attrs ?? {}), class: `item row${p.cls ? ` ${p.cls}` : ""}${p.body ? " hasbody" : ""}` },
      h("span", { class: "kind" }, ...[].concat(p.lead ?? [])),
      h("div", { class: `title${p.details ? " linkish" : ""}`, ...(p.details ? { onclick: (e) => { e.stopPropagation(); p.details(); }, title: "details (Enter or i)" } : {}) }, ...[].concat(p.title ?? [])),
      h("span", { class: "acts" }, ...[].concat(p.acts ?? []), p.details ? h("button", { "data-op": "show", class: "dbtn", title: "Details (Enter or i)", "aria-label": "Details", onclick: (e) => { e.stopPropagation(); p.details(); } }, icon("details")) : null),
      p.brief ? h("div", { class: "brief", title: typeof p.brief === "string" ? p.brief : "" }, p.brief) : null,
      p.body ? h("div", { class: "rbody" }, ...[].concat(p.body)) : null,
      h("div", { class: "foot" },
        h("div", { class: "pills" }, ...[].concat(p.pills ?? []).filter(Boolean)),
        h("span", { class: "cta" }, ...[].concat(p.cta ?? []).filter(Boolean))));
  }

  globalThis.Actions = Object.freeze({ run, buttons, LABEL, icon, approveLabel });
  globalThis.Row = Row;
})();
