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
  const LABEL = { open: "Open", paste: "Paste", submit: "Submit", copy: "Copy prompt", "ask-master": "Ask master", done: "Done", dismiss: "Dismiss", approve: "Approve", decline: "Decline", details: "Details", terminal: "Open terminal", archive: "Archive", trash: "Delete", restore: "Restore" };
  const ICON0 = { paste: "⎘", submit: "↵", copy: "📋", "ask-master": "★", done: "☑", dismiss: "⊘", details: "ⓘ", decline: "✗", archive: "🗄", trash: "✗", restore: "↩" };
  const TITLE = {
    open: "Open: focus its pane (or open its link or doc)",
    paste: "Paste into its pane (no Enter); you stay on the board",
    submit: "Submit: paste and press Enter in its pane",
    copy: "Copy prompt",
    "ask-master": "Ask master: paste the prompt into the master's composer (you press Enter)",
    done: "Done",
    dismiss: "Dismiss",
    approve: "Approve: sends \"Approved: …\" to its pane (or the master)",
    decline: "Decline",
    terminal: "Open terminal: a new terminal with the command typed in (not run); you check it and press Enter",
    archive: "Archive: hide it from every view (chaos trash lists it; Restore brings it back)",
    trash: "Delete: gone from every view and count, nothing sent to any pane (Undo, or Restore under Deleted)",
    restore: "Restore: bring it back from the archive or the trash",
  };
  const icon = (id) => (typeof SETTINGS !== "undefined" && SETTINGS?.["ui.icons"]?.[id]) || ICON0[id] || "";
  const approveLabel = () => (typeof SETTINGS !== "undefined" && SETTINGS?.["approvals.button_label"]) || "✓";

  // A row's own feedback: "✓ sent to api", "⏳ queued", "✗ <why>" next to the button clicked. Kept by row
  // key until it expires, so a re-render (the page reloads after an action) shows it again.
  const FLASH = new Map();
  // The server's kind registry (lifecycle.ts, `chaos kinds`): reply says Submit is a reply box.
  // Until it loads (or for a kind it doesn't name), items and panes take a reply; a denied call doesn't.
  let KINDS = {};
  const kindOf = (ref, o) => (ref.kind === "pane" ? "pane-wait" : ref.kind === "denial" ? "permission" : o.kind ?? "task");
  const useKinds = (list) => { KINDS = Object.fromEntries(list.map((k) => [k.kind, k])); };
  // A typed reply outlives the re-render that replaces its box (pages reload every few seconds): the
  // draft by row key, and which row's box had the cursor.
  const DRAFT = new Map();
  let FOCUS = null;
  const keyOf = (ref) => (ref.kind === "pane" ? `pane:${ref.pane}` : `${ref.kind}:${ref.id}`);
  function flashEl(key) {
    const f = FLASH.get(key);
    if (!f || f.until < Date.now()) { FLASH.delete(key); return null; }
    return h("span", { class: `rflash ${f.kind}`, role: "status", "data-flash": key }, f.text);
  }
  function flash(ref, text, kind = "ok", anchor = null) {
    const key = keyOf(ref), ms = kind === "err" ? 7000 : 5000;
    FLASH.set(key, { text, kind, until: Date.now() + ms });
    const sel = `.rflash[data-flash="${CSS.escape(key)}"]`;
    document.querySelectorAll(sel).forEach((n) => n.remove());
    const where = anchor?.isConnected ? anchor.closest(".cta") ?? anchor.parentElement : null;
    if (where) where.append(flashEl(key)); else toast(text, kind === "err" ? "err" : "");
    setTimeout(() => { if ((FLASH.get(key)?.until ?? 0) <= Date.now()) { FLASH.delete(key); document.querySelectorAll(sel).forEach((n) => n.remove()); } }, ms + 50);
  }

  const refBody = (ref) => (ref.kind === "item" ? { item: ref.id } : ref.kind === "denial" ? { denial: ref.id } : { pane: ref.pane });

  /** Run one action on one row; resolves to the server's JSON, or null after a toast. */
  async function run(action, ref, extra = {}) {
    if (ref.rev !== undefined && extra.rev === undefined) extra = { ...extra, rev: ref.rev }; // the item as shown: a changed ask is refused as stale
    if (action === "done" && !confirmed("done", "Mark this done?")) return null;
    const post = (more = {}) => uiFetch("/api/act", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action, ...refBody(ref), ...extra, quiet: undefined, anchor: undefined, ...more }) });
    // On the row when the click came from one; otherwise the top-center stack.
    const say = (text, kind = "ok") => (extra.anchor ? flash(ref, text, kind, extra.anchor) : toast(text, kind === "err" ? "err" : ""));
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
          if (!j.ok) { say(`✗ ${j.error ?? "copy failed"}`, "err"); return null; }
        }
        say("✓ copied");
        return { ok: true };
      }
      const quiet = !!extra.quiet;
      const r = await post();
      if (r.gone) { toast(RELOAD); return null; } // never a gate message: the person is clearly the one clicking
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { if (!quiet) say(`✗ ${j.error ?? `${LABEL[action]} failed`}`, "err"); return null; }
      if (typeof reloadViews === "function") reloadViews(true); // the row leaves or changes at once, on any page
      // Hidden from every view: the row is gone, so the note goes to the top with Undo.
      if (!quiet && (action === "archive" || action === "trash")) { if (typeof closeDrawer === "function") closeDrawer(); toast(action === "trash" ? "✗ deleted" : "🗄 archived", "", { label: "Undo", run: () => run("restore", ref).then((x) => { if (x) extra.after?.(); if (typeof refresh === "function") refresh(true); }) }); return j; }
      const queued = j.queued === "board" || j.queued === "pane" || j.sent === false;
      if (!quiet) say(`${queued ? "⏳" : "✓"} ${j.note ?? j.message ?? (
        action === "submit" || action === "approve" ? `sent to ${j.to ?? j.pane}`
        : action === "paste" ? `pasted into ${j.pane}${j.focused ? " (focused)" : ""}: press Enter there`
        : action === "ask-master" ? "in the master's composer: review, then Enter"
        : action === "open" ? (j.did ?? []).join("; ") || "opened"
        : action === "done" ? "done" : action === "dismiss" ? "dismissed" : action === "restore" ? "restored" : action === "decline" ? "declined" : "ok")}`, queued ? "queued" : "ok");
      return j;
    } catch { toast((await boardReachable()) ? "the connection dropped (the board restarted?): check, then try again" : "offline: the board isn't answering", "err"); return null; }
  }

  /**
   * A row's action buttons: the actions it declares (with labels it may rename), each disabled with the
   * server's reason when it can't run now. `avail` is the row's { action: { ok, why, note } }.
   * Options: labels { action: text }, pane (named in the reply box), kind (the item's kind), compact
   * (icons). Submit renders as the reply box on kinds that take a reply (the kind registry).
   */
  function buttons(ref, avail, declared, o = {}) {
    const out = [];
    const after = () => o.after?.();
    for (const id of declared) {
      if (id === "unqueue") continue; // shown as the ⏳ queued chip's ✗
      const a = avail?.[id] ?? { ok: false, why: "not available" };
      const label = id === "approve" ? approveLabel() : o.labels?.[id] ?? LABEL[id];
      if (id === "submit" && (KINDS[kindOf(ref, o)]?.reply ?? ref.kind !== "denial")) {
        out.push(replyBox(ref, a, o, after));
        continue;
      }
      out.push(h("button", { "data-op": "ui:act", "data-act": id, class: `big${id === "open" ? " open" : ""}${a.ok ? "" : " off"}`, type: "button", "aria-disabled": String(!a.ok),
        title: a.ok ? `${o.titles?.[id] ?? TITLE[id] ?? label}${a.note ? ` (${a.note})` : ""}` : `${o.titles?.[id] ?? TITLE[id] ?? label}: ${a.why ?? "not possible now"}`, "aria-label": label,
        onclick: (e) => { e.stopPropagation(); const el = e.currentTarget; if (!a.ok) return flash(ref, `✗ ${label}: ${a.why ?? "not possible now"}`, "err", el); run(id, ref, { anchor: el, after }).then((x) => { if (x && a.note && id === "open") flash(ref, `✓ ${a.note}`, "ok", el); if (x) after(); }); },
      }, ...face(id, label, a)));
    }
    // What the board queued for this row: ⏳ queued for <pane>, with ✗ to cancel.
    if (o.queued?.length) out.unshift(h("span", { class: "spill queued", title: o.queued.map((q) => q.text).join("\n") },
      `⏳ queued for ${o.queued[0].pane}${o.queued.length > 1 ? ` (${o.queued.length})` : ""} `,
      h("button", { "data-op": "ui:act", "data-act": "unqueue", class: "xq", title: "cancel the queued submission", "aria-label": "Cancel queued", onclick: (e) => { e.stopPropagation(); run("unqueue", ref, { anchor: e.currentTarget }).then((x) => x && after()); } }, "✗")));
    const why = declared.filter((id) => id !== "unqueue").map((id) => avail?.[id]).find((a) => a && !a.ok && a.why);
    if (o.reason !== false && why) out.push(h("span", { class: "muted small rwhy" }, `${why.lock ? "🔒 " : ""}${why.why}`));
    const live = flashEl(keyOf(ref));
    if (live) out.push(live);
    return out;
  }

  /** The reply box: Submit on every row kind that takes a reply (its text names what it answers, replies.template). */
  function replyBox(ref, a, o, after) {
    const key = keyOf(ref);
    const send = (text, el) => run("submit", ref, { text, anchor: el }).then((x) => { if (x) { DRAFT.delete(key); input.value = ""; after(); } return x; });
    const input = h("input", { "data-op": "ui:quick-reply", class: "nreply", placeholder: "reply…", "aria-label": `Reply in ${o.pane ?? "its pane"}`, disabled: !a.ok, title: a.ok ? "submitted with Enter" : a.why ?? "",
      value: DRAFT.get(key) ?? "",
      oninput: (e) => (e.target.value ? DRAFT.set(key, e.target.value) : DRAFT.delete(key)),
      onfocus: () => { FOCUS = key; },
      onblur: (e) => { if (e.target.isConnected && FOCUS === key) FOCUS = null; }, // removed by a re-render: keep it, the new box takes focus
      onkeydown: (e) => { if (e.key === "Enter" && e.target.value.trim()) { e.preventDefault(); send(e.target.value, e.target); } } });
    if (FOCUS === key && a.ok) requestAnimationFrame(() => {
      if (!input.isConnected || (document.activeElement && document.activeElement !== document.body)) return;
      input.focus({ preventScroll: true });
      input.setSelectionRange(input.value.length, input.value.length);
    });
    const no = (label, el) => flash(ref, `✗ ${label}: ${a.why ?? "not possible now"}`, "err", el);
    return h("span", { class: "nqr", title: a.ok ? "" : a.why ?? "" },
      input,
      h("button", { "data-op": "ui:quick-reply", "data-act": "submit", class: `big${a.ok ? "" : " off"}`, type: "button", "aria-disabled": String(!a.ok), "aria-label": "Submit the reply", title: a.ok ? "Submit the reply (paste and Enter)" : a.why ?? "",
        onclick: (e) => { e.stopPropagation(); if (!a.ok) return no("Submit", e.currentTarget); if (input.value.trim()) send(input.value, e.currentTarget); else input.focus(); } }, icon("submit")));
  }

  // Deleted (✗) items: one collapsed section at the bottom of a page, Restore on each row. Not a page.
  let deletedOpen = false;
  /** Fill `el` with "Deleted (N)": every deleted item, or (needs) only the ones that needed you. */
  async function deleted(el, o = {}) {
    if (!el) return;
    const r = await op("trash", {}, { quiet: true, refresh: false });
    const rows = (r.ok ? r.result.trashed : []).filter((i) => !o.needs || i.needs_you);
    if (!rows.length) return el.replaceChildren();
    const after = () => { o.after?.(); deleted(el, o); };
    el.replaceChildren(h("details", { class: "deleted", ...(deletedOpen ? { open: true } : {}), ontoggle: (e) => { deletedOpen = e.target.open; } },
      h("summary", { "data-op": "trash" }, `Deleted (${rows.length})`),
      h("div", { class: "items" }, rows.map((i) => Row({ ref: { kind: "item", id: i.id }, cls: "drow-deleted", attrs: { "data-id": i.id },
        title: h("span", {}, h("span", { class: "muted" }, `#${i.id} `), i.title), pills: [h("span", { class: "muted small" }, `${i.kind}${i.owner_pane ? ` · ${i.owner_pane}` : ""}`)],
        cta: buttons({ kind: "item", id: i.id }, { restore: { ok: true } }, ["restore"], { after }) })))));
  }

  /** A work item's status mark (its run state, app.js STATUS): the same shape and colour on every page. */
  function statusMark(state) {
    const s = STATUS[state] ?? STATUS.unowned;
    return h("span", { class: `st st-${STATUS[state] ? state : "unowned"}`, title: s.label, "aria-label": s.label, role: "img" }, s.icon);
  }

  /** The row's latest report (chaos item report): what its pane last said, and how long ago. */
  function reportLine(r) {
    const s = Math.max(0, Math.floor(Date.now() / 1000) - r.at);
    const age = s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`;
    return h("div", { class: "rreport", title: `${r.pane ? `${r.pane}, ` : ""}${new Date(r.at * 1000).toLocaleString()}\n${r.text}` },
      h("span", { class: "muted" }, `📝 ${age} ago${r.pane ? ` · ${r.pane}` : ""}: `), r.text);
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
   * The one row. parts: { ref, open, cls, attrs, lead, title, acts, brief, body, report, pills, cta, projects }
   * (projects: the row's { item, pane, name } facts; its project badges lead the pills, scope.js) → the structure
   * every page's CSS expects (div.item > .kind, .title, .acts, .brief, .rbody, .foot > .pills + .cta).
   * `ref` is the row's work item ({ kind: item | denial | pane, … }): the row owns click-to-open, so a click
   * anywhere but a control (or ⓘ) opens the shared drawer on any page. `open` replaces the default opener.
   */
  function Row(p) {
    if (p.ref && !p.details) p = { ...p, details: () => (p.open ?? openDetails)(p.ref) };
    const click = p.ref ? (e) => { if (e.target.closest("button, input, select, textarea, a, summary, label")) return; p.details(); } : undefined;
    return h("div", { ...(p.attrs ?? {}), ...(click ? { onclick: click, "data-ref": keyOf(p.ref) } : {}), class: `item row${p.ref ? " opens" : ""}${p.cls ? ` ${p.cls}` : ""}${p.body ? " hasbody" : ""}` },
      h("span", { class: "kind" }, ...[].concat(p.lead ?? [])),
      h("div", { class: `title${p.details ? " linkish" : ""}`, ...(p.details ? { onclick: (e) => { e.stopPropagation(); p.details(); }, title: "details (Enter or i)" } : {}) }, ...[].concat(p.title ?? [])),
      h("span", { class: "acts" }, ...[].concat(p.acts ?? []), p.details ? h("button", { "data-op": "show", class: "dbtn", title: "Details (Enter or i)", "aria-label": "Details", onclick: (e) => { e.stopPropagation(); p.details(); } }, icon("details")) : null),
      p.brief ? h("div", { class: "brief", title: typeof p.brief === "string" ? p.brief : "" }, p.brief) : null,
      p.body ? h("div", { class: "rbody" }, ...[].concat(p.body)) : null,
      p.report ? reportLine(p.report) : null,
      h("div", { class: "foot" },
        h("div", { class: "pills" }, ...[p.projects ? globalThis.Projects?.badgeFor(p.projects) : null, ...[].concat(p.pills ?? [])].filter(Boolean), p.ref?.kind === "item" ? globalThis.Media?.thumbs("item", p.ref.id) : null),
        h("span", { class: "cta" }, ...[].concat(p.cta ?? []).filter(Boolean))));
  }

  globalThis.Actions = Object.freeze({ run, buttons, flash, LABEL, icon, approveLabel, useKinds, deleted, statusMark });
  globalThis.Row = Row;
})();
