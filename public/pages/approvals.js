// Approvals (key 1; docs/permissions.md, "The Approvals page"): everything the owner approves, reads or has
// granted, in four lanes that scroll in one view, each with an anchor and a pill at the top:
//   Decide  (#decide)  what waits on the owner now: Next 3 per focus (public/next.js), Waiting on you (needs-you
//                      items, prompts, panes waiting, close and clean requests, ledger rows pending the owner; each
//                      with its exact line and Copy), and the denied tool calls (public/pages/denied.js);
//   Review  (#review)  what to read: the rows whose lane is review (needs-view.ts laneOf: an FYI, a report, an ask
//                      to review or read);
//   Ledger  (#ledger)  the decision trail (public/pages/ledger.js, mounted as it is), with its Review mode (?review=1);
//   Grants  (#grants)  every grant in force with its end and the line that revokes it (/api/grants, grants.ts),
//                      and the allow rules (#rules).
// Shared filters (pane, tag, time) apply to Decide, Review and the denied calls; Waiting on you has its own sort.
// [ focuses Waiting on you and ] the denied calls (the keymap's table.rank_up/down keys, so rebinding follows),
// Tab toggles; j/k move inside the focused table; Enter or i opens its details.
(() => {
  let unsubscribe = null;
  let root = null, choice = null, denied = null, deletedEl = null, cleanAllEl = null, reviewEl = null, ledgerEl = null, grantsEl = null, grants = null, timer = null, rows = [], focusSide = "denied", selChoice = 0, selDenied = 0;
  const q = new URLSearchParams(location.search);
  // Sort is this page's own (a view, not a filter); every filter is the bar's under the nav.
  const st = { sort: q.get("nsort") ?? "", desc: q.get("ndesc") !== "0" };
  let shown = []; // the rows the filter module says are visible
  const picked = new Set(); // ticked row keys (the selection bar)
  const keyOf = (r) => r.key ?? r.id ?? `pane:${r.pane}`;

  function syncUrl() {
    const u = new URL(location.href);
    for (const [k, v, def] of [["nsort", st.sort, "created"], ["ndesc", st.desc ? "1" : "0", "1"]])
      v && v !== def ? u.searchParams.set(k, v) : u.searchParams.delete(k);
    history.replaceState(history.state, "", u);
  }

  async function load() {
    const p = new URLSearchParams({ sort: st.sort || "created", desc: st.desc ? "1" : "0" });
    try { const j = await (await fetch(`/api/needs?${p}`)).json(); rows = j.needs ?? []; focusInfo = j.focus ?? null; cleanAll = j.clean_all ?? null; } catch { rows = []; }
    await Moves.load(); // each row that is one of Your moves links to its move page
    renderChoice();
    renderTop();
    if (nextEl) NextView.cards(nextEl);
    if (ledgerEl && !ledgerEl.dataset.mounted) { ledgerEl.dataset.mounted = "1"; LedgerLane.mount(ledgerEl); }
    Actions.deleted(deletedEl, { needs: true, after: load });
    if (typeof refreshNeedsBadge === "function") refreshNeedsBadge();
  }

  const ago = (t) => { const s = Math.max(0, Math.floor(Date.now() / 1000) - t); return s < 90 ? `${s}s` : s < 5400 ? `${Math.round(s / 60)}m` : s < 129600 ? `${Math.round(s / 3600)}h` : `${Math.round(s / 86400)}d`; };
  const SRC = { item: "item", prompt: "prompt", pane: "pane waiting", close: "close request", clean: "clean request", decision: "decision" };
  /** A row's source label: an owner-approval request rides the clean row's shape (needs.ts) but says what it is. */
  const srcOf = (r) => (String(r.key ?? "").startsWith("approval:") ? "approval request" : SRC[r.source]);
  const copyBtn = (line, title = "the owner types it at a terminal", label = "Copy") => h("button", { "data-op": "ui:copy-text", type: "button", title, onclick: () => navigator.clipboard?.writeText(line).then(() => toast("copied"), () => toast("couldn't copy", "err")) }, label);
  /** Open a ledger row in the Ledger lane, on this page. */
  const openLedger = (e, r) => { e.preventDefault(); LedgerLane.open(r.decision.id); };
  // A ledger row pending the owner (decisions.ts): the line to type, or open it in the Ledger lane.
  const decisionRow = (r) => Row({
    ref: null, projects: { name: r.decision?.project, pane: r.pane }, cls: "nrow needs ndecisionrow", attrs: { "data-key": r.key, "data-n": shown.indexOf(r) },
    title: [h("span", { class: "nsrc src-decision" }, SRC.decision), " ", r.title],
    brief: r.brief,
    pills: [h("span", { class: "nage", title: new Date(r.created_at * 1000).toLocaleString() }, ago(r.created_at)), r.pane ? h("span", { class: "muted small" }, `from ${r.pane}`) : null, Media.thumbs("decision", r.decision.id)],
    cta: [h("code", { class: "nlinetext" }, r.decision.line), copyBtn(r.decision.line), h("a", { "data-op": "decisions", href: r.link, onclick: (e) => openLedger(e, r) }, "Open in Ledger")],
  });
  // An agent's clean request (storage-clean.ts): the owner applies it by typing the line at a terminal.
  // A pane's request for an owner approval (owner-approvals.ts): Approve with Face ID signs the exact action on the phone.
  const isApproval = (r) => String(r.key ?? "").startsWith("approval:");
  /** Face ID buttons only with passkeys on (the approvals.passkey setting, parked by default); else the terminal line. */
  const phoneApproval = (r) => isApproval(r) && r.clean?.passkey === true;
  const approvalButtons = (r) => h("span", { class: "ncta" },
    h("button", { type: "button", class: "primary", "data-op": "ui:passkey", title: "your phone signs exactly this action, for this pane, single use, 24 h",
      onclick: async (e) => {
        e.stopPropagation();
        if (!globalThis.Passkey?.supported()) { toast("Passkeys need the board's HTTPS address on a phone or laptop with Face ID or Touch ID"); return; }
        try { const x = await Passkey.approve(r.clean.id); toast(`A${x.approval.id} approved: ${x.approval.what} for ${x.approval.pane}`); load(); loadGrants(); }
        catch (err) { toast(`Not approved: ${err.message}`); }
      } }, "Approve with Face ID"),
    h("button", { type: "button", "data-op": "ui:passkey", onclick: async (e) => { e.stopPropagation(); try { await Passkey.decline(r.clean.id); toast(`Request ${r.clean.id} declined`); load(); } catch (err) { toast(err.message); } } }, "Decline"));
  /** A merge train ask (needs.ts trainEntries): every entry it would merge (repo, ref, head sha), not only its digest. */
  const trainList = (r) => {
    const t = r.clean?.train;
    if (!t) return null;
    if (t.error) return h("p", { class: "ntrain bad small" }, `train ${t.name}: ${t.error}`);
    return h("div", { class: `ntrain${t.matches ? "" : " changed"}` },
      h("p", { class: "small muted" }, t.matches ? `train ${t.name} at ${t.digest.slice(0, 12)}: ${t.entries.length} entr${t.entries.length === 1 ? "y" : "ies"}, merged in this order`
        : `train ${t.name}: the list changed since the ask (its digest is now ${t.digest.slice(0, 12)}), so this approval wouldn't cover it; the pane asks again`),
      h("table", { class: "ntraintbl" }, h("thead", {}, h("tr", {}, h("th", {}, "#"), h("th", {}, "repo"), h("th", {}, "ref"), h("th", {}, "head"))),
        h("tbody", {}, ...t.entries.map((e, i) => h("tr", {}, h("td", {}, String(i + 1)), h("td", {}, e.repo), h("td", { class: "mono" }, e.ref.slice(e.repo.length)), h("td", { class: "mono" }, e.sha))))));
  };
  const cleanRow = (r) => Row({
    ref: null, projects: { pane: r.pane }, cls: "nrow needs ncleanrow", attrs: { "data-key": r.key, "data-n": shown.indexOf(r) },
    title: [h("span", { class: "nsrc src-clean" }, srcOf(r)), " ", r.title],
    brief: r.brief, body: trainList(r),
    pills: [h("span", { class: "nage", title: new Date(r.created_at * 1000).toLocaleString() }, ago(r.created_at)), r.pane ? h("span", { class: "muted small" }, `from ${r.pane}`) : null],
    cta: phoneApproval(r) ? [approvalButtons(r)] : isApproval(r) ? [h("code", { class: "nlinetext" }, r.clean.apply), copyBtn(r.clean.apply)] : [
      h("code", { class: "nlinetext" }, r.clean.apply),
      copyBtn(r.clean.apply),
      h("a", { "data-op": "open", href: "/fleet/resources?res=storage" }, "Review"),
    ],
  });
  // An agent's request to close a focus (focus-close.ts): one row; Apply defaults applies it as asked. A request
  // that expired or whose items changed is refused, and the Focus page opens the fresh preview.
  const closeRow = (r) => Row({
    ref: r.request.goal != null ? { kind: "item", id: r.request.goal } : null, // the focus's goal: its details
    cls: "nrow needs ncloserow", attrs: { "data-key": r.key, "data-n": shown.indexOf(r) },
    title: [h("span", { class: "nsrc src-close" }, SRC.close), " ", r.title],
    brief: r.brief,
    pills: [h("span", { class: "nage", title: new Date(r.created_at * 1000).toLocaleString() }, ago(r.created_at)), r.pane ? h("span", { class: "muted small" }, `from ${r.pane}`) : null, h("span", { class: "tag" }, `#${r.request.tag}`)],
    cta: [
      h("button", { class: "primary", "data-op": "focus.close", onclick: async () => {
        const x = await op("focus.close", { tag: r.request.tag, request: r.request.id, apply: true });
        if (x.ok) toast(x.result.applied.summary);
        else if (x.code === "conflict") location.href = `/work/goals?close=${encodeURIComponent(r.request.tag)}`;
        load();
      } }, "Apply defaults"),
      h("a", { "data-op": "open", href: `/work/goals?close=${encodeURIComponent(r.request.tag)}&request=${r.request.id}` }, "Review"),
    ],
  });

  function title() {
    return h("div", { class: "sect-head nhead" },
      h("h2", {}, "Approvals ", h("span", { class: "muted" }, "decide, review, the decision ledger, and what you have granted")));
  }

  // ---- one page, four lanes (docs/permissions.md, "The Approvals page"): Decide (Next 3, Waiting on you, Denied
  // calls), Review, Ledger, Grants (and the Allow rules). A summary line and pills at the top jump to each lane
  // (#decide, #review, #ledger, #grants); the sections keep their own anchors (#next, #waiting, #denied, #rules). ----
  let summaryEl = null, pillsEl = null, rulesEl = null, nextEl = null, perms = null, deniedCount = 0;
  const LANES = [["decide", "Decide"], ["review", "Review"], ["ledger", "Ledger"], ["grants", "Grants"]];
  const laneOf = (r) => r.view?.lane ?? "decide";
  function jump(id) {
    document.getElementById(id)?.scrollIntoView({ block: "start" });
    history.replaceState(history.state, "", `${location.pathname}${location.search}#${id}`);
  }
  function renderTop() {
    if (!summaryEl) return;
    // Every pending clean request in one line, applied in order (each re-checked; a refused one doesn't stop the rest).
    if (cleanAllEl) cleanAllEl.replaceChildren(...(cleanAll ? [h("p", { class: "ncleanall" }, "All clean requests: ", h("code", { class: "nlinetext" }, cleanAll), " ", copyBtn(cleanAll, undefined, "Copy all"))] : []));
    const waiting = rows.filter((r) => laneOf(r) === "decide").length, toRead = rows.length - waiting, audit = perms?.mode === "audit";
    const ledger = globalThis.LedgerLane?.counts?.();
    summaryEl.textContent = `${waiting} to decide, ${toRead} to review, ${deniedCount} denied, ${grants ? `${grants.length} grant${grants.length === 1 ? "" : "s"} in force, ` : ""}audit mode ${audit ? "on" : "off"}${perms?.journal?.needs_review ? `, ${perms.journal.needs_review} journal entr${perms.journal.needs_review === 1 ? "y" : "ies"} to review` : ""}`;
    const count = { decide: waiting + deniedCount, review: toRead, ledger: ledger?.rows ?? null, grants: grants?.length ?? null };
    pillsEl.replaceChildren(...LANES.map(([id, label]) => h("button", { "data-op": "ui:view", class: "chip", type: "button", onclick: () => jump(id) }, label, count[id] != null ? h("b", {}, ` ${count[id]}`) : null)));
  }
  async function loadRules() {
    try { perms = await (await fetch("/api/perms")).json(); } catch { perms = null; }
    try { deniedCount = (await (await fetch("/api/denials?count=1")).json()).new ?? 0; } catch {}
    renderRules();
    renderTop();
  }
  async function loadGrants() {
    try { grants = (await (await fetch("/api/grants")).json()).grants ?? []; } catch { grants = null; }
    try { selfGrants = await (await fetch("/api/grants/self")).json(); } catch { selfGrants = null; }
    renderGrants();
    renderTop();
  }
  const SOURCE = { ops: "op", external: "external rule", identity: "identity", resource: "resources", ledger: "ledger grant", "storage-clean": "cleanup", approval: "owner approval" };
  const left = (t) => { const s = t - Math.floor(Date.now() / 1000); return s <= 0 ? "ended" : s < 5400 ? `${Math.max(1, Math.round(s / 60))}m left` : s < 129600 ? `${Math.round(s / 3600)}h left` : `${Math.round(s / 86400)}d left`; };
  /** The passkey that approves from the phone (passkey.ts): enrol this device, or which key is active. */
  let pkState = null, pkCode = null;
  const loadPasskey = async () => { pkState = await globalThis.Passkey?.state?.(); renderGrants(); };
  function passkeyBlock() {
    if (!pkState?.enabled) return null; // parked unless approvals.passkey is on
    if (pkState.active.length) return h("div", { class: "gpasskey", id: "passkeys" }, h("span", { class: "nsrc" }, "passkey"),
      h("span", {}, h("b", {}, pkState.active.map((k) => k.label).join(", ")), h("span", { class: "muted small" }, " · approvals are phone-only: Approve with Face ID in Decide")));
    if (pkCode) return h("div", { class: "gpasskey", id: "passkeys" }, h("span", { class: "nsrc" }, "passkey"),
      h("span", {}, "At your laptop, in a terminal of your own, type ", h("code", {}, "chaos approval enroll"), " then this code: ", h("b", { class: "pkcode" }, pkCode)));
    return h("div", { class: "gpasskey", id: "passkeys" }, h("span", { class: "nsrc" }, "passkey"),
      h("span", {}, "No passkey yet. On your phone, at ", h("code", {}, pkState.origin || "the board's HTTPS address"), ": "),
      h("button", { type: "button", class: "primary", "data-op": "ui:passkey", disabled: !pkState.origin_ok || !globalThis.Passkey?.supported(),
        title: pkState.origin_ok ? "make a passkey on this device; then confirm its code at your laptop" : "open the board at its approvals.origin address (chaos approval enroll prints it)",
        onclick: async () => {
          try { pkCode = (await Passkey.enrol()).code; renderGrants(); } catch (err) { toast(`Not enrolled: ${err.message}`); return; }
          // Until the owner types the code at the laptop: then the line says which key approves.
          const t0 = Date.now(), poll = setInterval(async () => {
            const st = await Passkey.state();
            if (st?.active?.length || Date.now() - t0 > 600_000 || !grantsEl?.isConnected) { clearInterval(poll); if (st?.active?.length) { pkState = st; pkCode = null; renderGrants(); toast("Passkey active: approvals are phone-only now"); } }
          }, 3000);
        } }, "Enroll this phone"));
  }
  // Agent self-grants (grant-ledger.ts): every grant an agent made for itself, newest first, with a Revoke button, and a
  // count since the owner's last review. The filter is on by default; off shows every grant in force. Remembered per viewer.
  let selfGrants = null;
  const SELF_KEY = "chaos.approvals.selfGrants";
  const selfOn = () => { try { return localStorage.getItem(SELF_KEY) !== "off"; } catch { return true; } };
  const setSelf = (on) => { try { localStorage.setItem(SELF_KEY, on ? "on" : "off"); } catch {} renderGrants(); };
  function selfBlock() {
    const v = selfGrants;
    const n = v?.since_review ?? 0;
    const head = h("div", { class: "gself-head" },
      h("label", { class: "chip gself-filter", title: "show only the grants agents made for themselves" },
        h("input", { type: "checkbox", "data-op": "grants.review", checked: selfOn(), onchange: (e) => setSelf(e.target.checked) }), " agent self-grants"),
      v ? h("span", { class: `chip${n ? " hot" : ""}`, title: v.last_review ? `last reviewed D${v.last_review.id}, ${new Date(v.last_review.at * 1000).toLocaleString()}` : "never reviewed" },
        `${n} agent self-grant${n === 1 ? "" : "s"} since your last review`) : h("span", { class: "muted small" }, "couldn't read the grant ledger"),
      v ? h("button", { class: "chip", type: "button", "data-op": "grants.reviewed", disabled: !n, onclick: async () => {
        const r = await op("grants.reviewed", {}, { refresh: false });
        if (r.ok) { toast(r.result.compact); loadGrants(); }
      } }, "Mark reviewed") : null);
    if (!selfOn()) return [head];
    if (!v) return [head];
    if (!v.rows.length) return [head, h("p", { class: "muted" }, "No agent has granted itself anything.")];
    return [head, h("div", { class: "glist gself" }, ...v.rows.map((g) => h("div", { class: `grow g-self state-${g.state}`, "data-id": `D${g.id}` },
      h("span", { class: "nsrc" }, g.source),
      h("span", { class: "gwhat" }, h("b", {}, g.command), h("span", { class: "muted small" }, ` · ${g.pane ?? "no pane"} · ${g.harness}${g.wrapper ? ` via ${g.wrapper}` : ""} · ${g.agent_token}${g.holder ? ` · for ${g.holder}` : ""}`)),
      h("span", { class: "guntil", title: new Date(g.at * 1000).toLocaleString() }, g.state === "live" ? (g.until ? `until ${new Date(g.until * 1000).toLocaleDateString()}` : "until revoked") : g.state, h("span", { class: "muted small" }, ` D${g.id}`)),
      h("span", { class: "grevoke" }, g.can_revoke ? h("button", { class: "chip hot", type: "button", "data-op": "grants.revoke", onclick: async () => {
        const r = await op("grants.revoke", { id: String(g.id) }, { refresh: false });
        if (r.ok) { toast(r.result.compact); loadGrants(); }
      } }, "Revoke") : g.state === "live" ? [h("code", {}, g.revoke), copyBtn(g.revoke, "type this at a terminal")] : null))))];
  }
  /** Every grant in force (grants.ts): what it allows, for whom, until when, and the exact line that revokes it. */
  function renderGrants() {
    if (!grantsEl) return;
    if (pkState === null && globalThis.Passkey) { pkState = false; loadPasskey(); }
    if (selfOn()) { grantsEl.replaceChildren(...[passkeyBlock(), ...selfBlock()].filter(Boolean)); return; }
    if (!grants) { grantsEl.replaceChildren(...selfBlock(), h("p", { class: "muted" }, "couldn't read the grants")); return; }
    if (!grants.length) { grantsEl.replaceChildren(...[passkeyBlock(), ...selfBlock(), h("p", { class: "muted" }, "No grant in force. The owner grants at a terminal: ", h("code", {}, "chaos ops grant …"), ", ", h("code", {}, "chaos perms allow --external … --until 7d"), ", ", h("code", {}, "chaos identity grant …"), ", ", h("code", {}, "chaos resources <kind> grant …"), ", ", h("code", {}, "chaos decide grant …"))].filter(Boolean)); return; }
    // The project scope narrows the ledger's grants to their project's; a grant for all projects, or an op or rule
    // grant (no project), always shows.
    const inScope = (g) => !g.project || g.project === "all" || Projects.inScope({ name: g.project });
    grantsEl.replaceChildren(...[passkeyBlock(), ...selfBlock()].filter(Boolean), h("div", { class: "glist" }, ...grants.filter(inScope).map((g) => {
      const under = g.source === "ledger" ? globalThis.LedgerLane?.rowsUnder?.(g.title) : null;
      return h("div", { class: `grow g-${g.source}${g.until != null && g.until - Date.now() / 1000 < 86400 ? " soon" : ""}`, "data-source": g.source, "data-id": g.id },
        h("span", { class: "nsrc" }, SOURCE[g.source] ?? g.source),
        h("span", { class: "gwhat" }, h("b", {}, g.title), " ", g.project && g.project !== "all" ? Projects.badgeFor({ name: g.project }) : null, g.holder ? h("span", { class: "muted small" }, ` · ${g.holder}`) : null, g.scope ? h("span", { class: "muted small" }, ` · ${g.scope}`) : null,
          g.note ? h("span", { class: "chip hot" }, g.note) : null),
        h("span", { class: "guntil", title: g.until != null ? new Date(g.until * 1000).toLocaleString() : "no end: until revoked" }, g.until_text, g.until != null ? h("span", { class: "muted small" }, ` (${left(g.until)})`) : null),
        h("span", { class: "grevoke" }, h("code", {}, g.revoke), copyBtn(g.revoke, "revoke it: type this at a terminal"),
          g.source === "ledger" ? h("button", { "data-op": "ui:view", class: "chip", type: "button", onclick: () => LedgerLane.filterGrant(g.title) }, under != null ? `${under} row${under === 1 ? "" : "s"} under it` : "rows under it") : null));
    })));
  }
  /** The allowlist, the mode and the review journal. Only the owner at a terminal changes them (chaos perms …). */
  function renderRules() {
    if (!rulesEl) return;
    if (!perms) { rulesEl.replaceChildren(h("p", { class: "muted" }, "couldn't read the rules")); return; }
    const list = (kind, why) => h("div", { class: "nrlist" }, h("h4", {}, `${kind} `, h("span", { class: "muted" }, why)),
      perms.rules[kind].length ? h("ul", {}, perms.rules[kind].map((r) => h("li", {}, h("code", {}, r)))) : h("p", { class: "muted small" }, "none"));
    const chain = perms.journal.chain;
    rulesEl.replaceChildren(
      h("p", {}, h("b", {}, `Mode: ${perms.mode}`), h("span", { class: "muted" }, perms.mode === "audit" ? " · an agent's command with no rule goes by its class" : " · each command's own checks apply; owner-only commands refuse agents"),
        perms.trusted ? null : h("span", { class: "chip hot" }, "the file changed outside the board: only deny counts until chaos perms accept")),
      h("div", { class: "nrgrid" }, list("allow", "runs as the owner"), list("ask", "refused, and put on Approvals with the command"), list("deny", "refused, always")),
      h("p", {}, h("b", {}, "Review journal: "), `${perms.journal.needs_review} to review`, " · ", chain.ok ? `chain intact (${chain.rows} entries)` : h("span", { class: "chip hot" }, `chain broken: ${chain.why}`)),
      h("p", { class: "muted small" }, "Change them at a terminal (the owner only): ", h("code", {}, "chaos perms allow \"<command>\""), ", ", h("code", {}, "chaos perms deny …"), ", ", h("code", {}, "chaos perms mode audit|explicit"), ", ", h("code", {}, "chaos perms review"), ". File: ", h("code", {}, perms.path)));
  }

  /** One choice as the full Row: its buttons are its declared pane actions (rows.js / actions.ts). */
  function fullRow(r, n) {
    if (r.source === "close") return closeRow(r);
    if (r.source === "clean") return cleanRow(r);
    if (r.source === "decision") return decisionRow(r);
    const ref = r.id !== null ? { kind: "item", id: r.id, rev: r.revision } : { kind: "pane", pane: r.pane };
    // ✓ approves (its pane is told, or the master when it has none), ✗ deletes (nothing sent; Undo), and the
    // reply box answers in words. Only the owner can run it (a password, a login, sudo): Copy command and
    // Open terminal, no ✓.
    const declared = r.owner_runs ? ["copy", "terminal", ...(r.pane ? ["open"] : []), "done", "trash"]
      : r.id !== null ? ["approve", "trash", "submit", ...(r.pane ? ["open", "paste"] : []), "copy", "ask-master", "done"] : ["open", "submit"];
    const el = Row({
      cls: `nrow${r.status === "needs" || r.source !== "pane" ? " needs" : ""}${focusSide === "choice" && n === selChoice ? " sel" : ""}`,
      attrs: { "data-n": n }, projects: { item: typeof r.id === "number" ? r.id : null, pane: r.pane },
      ref, report: r.last_report,
      lead: [
        h("input", { "data-op": "ui:quick-reply", type: "checkbox", "aria-label": `Select ${r.title}`, checked: picked.has(keyOf(r)), onchange: (e) => { e.target.checked ? picked.add(keyOf(r)) : picked.delete(keyOf(r)); renderChoice(); } }),
      ],
      title: [h("span", { class: `nsrc src-${r.source}` }, srcOf(r)), " ", r.title],
      brief: r.brief,
      pills: [
        h("span", { class: "nage", title: new Date(r.created_at * 1000).toLocaleString() }, ago(r.created_at)),
        r.pane ? h("span", { class: "muted small" }, `pane ${r.pane}`) : null,
        r.closed_owner ? ownerClosed(r.closed_owner, r.handoff) : null,
        r.table ? h("span", { class: "muted small" }, r.table) : null,
        ...(r.tags ?? []).slice(0, 4).map((t) => h("span", { class: "tag" }, `#${t}`)),
      ],
      cta: [r.owner_runs ? h("span", { class: "spill ownrun", title: "an agent can't run this (a password, a login or sudo)" }, "run it yourself") : null,
        ...Actions.buttons(ref, r.actions, declared, { pane: r.pane, kind: "needs-you", reason: !r.owner_runs, queued: r.queued, labels: { open: r.pane ? `Open ${r.pane}` : "Open", ...(r.owner_runs ? { copy: "📋 Copy command" } : {}) }, after: load })],
    });
    return el;
  }

  // ---- Waiting on you, by kind of ask (needs-view.ts gives each row its kind, line, unblocks, focus, live):
  // Type this line, Decide, FYI; at most 5 live rows, focus first, then "+N more"; the rest folded under
  // "Older, not this focus". ?nview=list shows every row in full instead; ?nview=project groups them by project
  // (projects.ts), each group folding on its own, the default while there are several projects and the scope
  // is not one of them. ----
  const KIND = { type: "Type this line", decide: "Decide", fyi: "FYI" }, ORDER = ["type", "decide", "fyi"], LIVE_MAX = 5;
  const viewNow = () => {
    const v = new URLSearchParams(location.search).get("nview");
    if (v === "list" || v === "kind" || v === "project") return v;
    return Projects.list().length > 1 && Projects.scope().length !== 1 ? "project" : "kind";
  };
  const byKind = () => viewNow() !== "list"; // both grouped views draw one line per row
  const FOLDED = "chaos.approvals.folded"; // the project groups this viewer folded
  const folded = () => { try { return new Set(JSON.parse(localStorage.getItem(FOLDED) ?? "[]")); } catch { return new Set(); } };
  const factsOf = (r) => ({ item: typeof r.id === "number" ? r.id : null, pane: r.pane, name: r.decision?.project });
  /** Waiting on you by project: one fold per project in its colour, ranked as by kind, then rows in no project. */
  function byProject() {
    const groups = new Map([...Projects.list().map((p) => [p.id, []]), ["", []]]);
    for (const r of shown) { const p = Projects.of(factsOf(r))[0] ?? ""; (groups.get(p) ?? groups.set(p, []).get(p)).push(r); }
    const f = folded();
    return [...groups].filter(([, rs]) => rs.length).map(([id, rs]) => {
      const d = h("details", { class: "ngroup gproj", "data-project": id, style: id ? `--pc:${Projects.color(id)}` : "" },
        h("summary", { class: "ngh" }, id ? h("i", { class: "sdot" }) : null, ` ${id ? Projects.title(id) : "No project"} `, h("span", { class: "muted" }, `(${rs.length})`),
          rs.some((r) => r.view?.pinned) ? h("span", { class: "chip x3hotchip" }, "blocking") : null),
        ...rs.sort(rank).flatMap(lineRow));
      d.open = !f.has(id || "-");
      d.addEventListener("toggle", () => { const n = folded(); d.open ? n.delete(id || "-") : n.add(id || "-"); try { localStorage.setItem(FOLDED, JSON.stringify([...n])); } catch {} });
      return d;
    });
  }
  let allLive = false, focusInfo = null, cleanAll = null;
  const opened = new Set(); // rows expanded to their full Row
  const clip = (t, n) => (t.length > n ? `${t.slice(0, n - 1)}…` : t);
  // A blocking alert first, then focus, then the server's one ranking (needs-view.ts compareNeeds "needs": the
  // ask kind before what waits on it, then the oldest), the same code Next 3 and board next rank with.
  const rank = (a, b) => (b.view?.pinned ? 1 : 0) - (a.view?.pinned ? 1 : 0) || (b.view?.focus ? 1 : 0) - (a.view?.focus ? 1 : 0)
    || (a.view?.rank ?? Infinity) - (b.view?.rank ?? Infinity) || a.created_at - b.created_at;
  /** The row's attachments (public/media.js): an item's, or a pending ledger row's. */
  const rowMedia = (r, ref) => (r.source === "decision" ? Media.thumbs("decision", r.decision.id, 3) : ref ? Media.thumbs("item", ref.id, 3) : null);
  /** Its merge or go already happened another way (resolved.ts): a mark with the evidence and the line that closes it. Nothing is closed for you. */
  const resolvedMark = (r) => (r.resolved ? h("span", { class: "nresolved" },
    h("span", { class: "chip hot", title: `${r.resolved.why} · ${r.resolved.evidence}. Close it with the line, or keep it.` }, "resolved elsewhere"),
    copyBtn(r.resolved.close, `copy the line that closes it: ${r.resolved.close}`, "Copy close")) : null);
  // pos: the row's place in the ranked list it is drawn in (its group's order), shown as its number.
  function lineRow(r, pos) {
    const v = r.view ?? { ask_kind: "decide", line: r.title }, key = keyOf(r), n = shown.indexOf(r);
    const ref = r.id !== null ? { kind: "item", id: r.id, rev: r.revision } : r.request?.goal != null ? { kind: "item", id: r.request.goal } : null;
    const isOpen = opened.has(key);
    const toggle = () => { isOpen ? opened.delete(key) : opened.add(key); renderChoice(); };
    // n: the row's place in Waiting on you (j/k); a Review row has none.
    const cta = r.source === "close" ? h("button", { class: "primary", "data-op": "focus.close", onclick: async () => { const x = await op("focus.close", { tag: r.request.tag, request: r.request.id, apply: true }); if (x.ok) toast(x.result.applied.summary); else if (x.code === "conflict") location.href = `/work/goals?close=${encodeURIComponent(r.request.tag)}`; load(); } }, "Apply defaults")
      : r.source === "clean" && phoneApproval(r) ? approvalButtons(r)
      : r.source === "clean" ? h("span", { class: "ncta" }, h("code", { class: "nlinecmd", title: r.clean.apply }, clip(r.clean.apply, 60)), copyBtn(r.clean.apply))
      : r.source === "decision" ? h("span", { class: "ncta" }, h("code", { class: "nlinecmd", title: r.decision.line }, clip(r.decision.line, 60)), copyBtn(r.decision.line), h("a", { "data-op": "decisions", href: r.link, onclick: (e) => openLedger(e, r) }, "Ledger"))
      : v.ask_kind === "type" ? copyBtn(v.line, "copy the line")
      : null;
    return [h("div", { class: `nline k-${v.ask_kind}${v.focus ? " infocus" : ""}${isOpen ? " open" : ""}`, "data-key": key, "data-n": n },
      h("input", { "data-op": "ui:quick-reply", type: "checkbox", "aria-label": `Select ${r.title}`, checked: picked.has(key), onchange: (e) => { e.target.checked ? picked.add(key) : picked.delete(key); renderChoice(); } }),
      h("span", { class: "nrank", title: typeof pos === "number" ? `number ${pos + 1} in this list's order` : "" }, typeof pos === "number" ? `${pos + 1}.` : "",
        (() => { const m = r.id != null ? Moves.forItem(r.id) : null; return m ? h("a", { class: "nmove", "data-op": "ask.show", href: `/work/move/${m.ids[0]}`, title: `your move #${m.n}: open its page` }, ` move #${m.n}`) : null; })()),
      h("button", { class: "nid", "data-op": "show", type: "button", title: ref ? "open its details" : srcOf(r), onclick: () => (ref ? openDetails(ref) : toggle()) }, r.id !== null ? `#${r.id}` : srcOf(r)),
      v.stale ? h("span", { class: "nage nstale", title: `stale: nothing has happened on it for ${v.idle_d} days (asked ${new Date(r.created_at * 1000).toLocaleString()}). Still live? Close it, or report why it waits` }, `${v.idle_d}d`)
        : h("span", { class: "nage", title: new Date(r.created_at * 1000).toLocaleString() }, ago(r.created_at)),
      h(v.ask_kind === "type" ? "code" : "span", { class: "nlinetext", title: v.line }, clip(v.line, 100)),
      resolvedMark(r),
      v.unblocks ? h("span", { class: "nunb muted", title: `unblocks ${v.unblocks}` }, `→ ${clip(v.unblocks, 40)} `, rowMedia(r, ref)) : h("span", { class: "nunb" }, rowMedia(r, ref)),
      cta,
      h("button", { class: "nmore", "data-op": "ui:view", type: "button", "aria-expanded": String(isOpen), title: isOpen ? "hide the actions" : "all its actions", onclick: toggle }, isOpen ? "▾" : "▸")),
      !isOpen && r.source === "clean" ? trainList(r) : null,
      isOpen ? (r.source === "close" ? closeRow(r) : r.source === "clean" ? cleanRow(r) : r.source === "decision" ? decisionRow(r) : fullRow(r, n)) : null];
  }
  function grouped() {
    const live = shown.filter((r) => r.view?.live).sort(rank), older = shown.filter((r) => !r.view?.live).sort((a, b) => b.created_at - a.created_at);
    const top = allLive ? live : live.slice(0, LIVE_MAX);
    const f = focusInfo?.table ? `focus ${focusInfo.table}${focusInfo.goals?.length ? ` (${focusInfo.goals.slice(0, 2).map((g) => `#${g.id} ${clip(g.title, 30)}`).join(", ")})` : ""}` : "no focus table";
    const out = [h("p", { class: "nviewsum muted small" }, `${f} · ${live.length} live, ${older.length} older`)];
    for (const k of ORDER) {
      const rs = top.filter((r) => (r.view?.ask_kind ?? "decide") === k);
      if (rs.length) out.push(h("div", { class: `ngroup g-${k}` }, h("h4", { class: "ngh" }, `${KIND[k]} `, h("span", { class: "muted" }, `(${live.filter((r) => (r.view?.ask_kind ?? "decide") === k).length})`)), ...rs.flatMap(lineRow)));
    }
    if (!live.length) out.push(h("p", { class: "muted pad" }, "Nothing live waits on you."));
    if (live.length > LIVE_MAX) out.push(h("button", { class: "chip nplus", "data-op": "ui:view", type: "button", onclick: () => { allLive = !allLive; renderChoice(); } }, allLive ? "show 5" : `+${live.length - LIVE_MAX} more`));
    if (older.length) {
      const d = h("details", { class: "nolder" }, h("summary", {}, `Older, not this focus (${older.length})`), h("div", {}, ...older.flatMap(lineRow)));
      if (olderOpen) d.open = true;
      d.addEventListener("toggle", () => { olderOpen = d.open; });
      out.push(d);
    }
    return out;
  }
  let olderOpen = false;
  function setView(v) {
    const u = new URL(location.href);
    u.searchParams.set("nview", v);
    history.replaceState(history.state, "", u);
    selChoice = 0;
    renderChoice();
  }

  function renderChoice() {
    if (!choice) return;
    const ids = new Set(Filter.view("needs", rows).visible);
    shown = rows.filter((r) => ids.has(keyOf(r)) && laneOf(r) === "decide");
    const lane = rows.filter((r) => laneOf(r) === "decide");
    selChoice = Math.min(selChoice, Math.max(0, shown.length - 1));
    const head = h("div", { class: "thead" },
      h("span", { class: "tname" }, "Your choice"), h("span", { class: "count" }, shown.length === lane.length ? String(lane.length) : `${shown.length} of ${lane.length}`),
      (() => { const n = lane.filter((r) => r.view?.stale).length; return n ? h("span", { class: "chip nstale", title: "no activity for approvals.stale_d days (Settings)" }, `${n} stale`) : null; })(),
      ...bulkBar(),
      h("span", { class: "spacer" }),
      h("div", { class: "cviews", role: "tablist", "aria-label": "How the choices show" },
        Projects.list().length ? h("button", { "data-op": "ui:view", class: `chip${viewNow() === "project" ? " on" : ""}`, role: "tab", type: "button", title: "grouped by project, each group folds on its own", onclick: () => setView("project") }, "By project") : null,
        h("button", { "data-op": "ui:view", class: `chip${viewNow() === "kind" ? " on" : ""}`, role: "tab", type: "button", title: "grouped by what you do: type a line, decide, or just know", onclick: () => setView("kind") }, "By kind"),
        h("button", { "data-op": "ui:view", class: `chip${viewNow() === "list" ? " on" : ""}`, role: "tab", type: "button", title: "every choice as a full row with all its buttons", onclick: () => setView("list") }, "Full rows")),
      h("select", { "data-op": "needs", "aria-label": "Sort your choices", onchange: (e) => { const [k, d] = e.target.value.split(":"); st.sort = k; st.desc = d === "desc"; syncUrl(); load(); } },
        ...[["created:desc", "newest first"], ["created:asc", "oldest first"], ["updated:desc", "recently updated"], ["updated:asc", "least recently updated"]].map(([v, t]) => h("option", { value: v, ...(v === `${st.sort}:${st.desc ? "desc" : "asc"}` ? { selected: true } : {}) }, t))));
    // Each choice is the one Row; its buttons are its declared pane actions (rows.js / actions.ts).
    const empty = [h("p", { class: "muted pad" }, lane.length ? "Nothing matches the filters." : "Nothing waits on you.")];
    const body = !shown.length ? empty : viewNow() === "project" ? byProject() : byKind() ? grouped() : shown.map((r, n) => fullRow(r, n));

    choice.replaceChildren(h("div", { class: `table ntable${focusSide === "choice" ? " focused" : ""}` }, head, h("div", { class: "items" }, body)));
    if (byKind()) choice.querySelectorAll(".nline").forEach((el, n) => el.classList.toggle("sel", focusSide === "choice" && n === selChoice));
    renderReview();
  }

  // ---- Review: what to read (needs-view.ts laneOf), one line each, the same row as Waiting on you ----
  function renderReview() {
    if (!reviewEl) return;
    const ids = new Set(Filter.view("needs", rows).visible);
    const lane = rows.filter((r) => laneOf(r) === "review"), vis = lane.filter((r) => ids.has(keyOf(r))).sort(rank);
    reviewEl.replaceChildren(h("div", { class: "table ntable nreview" },
      h("div", { class: "thead" }, h("span", { class: "tname" }, "To read"), h("span", { class: "count" }, vis.length === lane.length ? String(lane.length) : `${vis.length} of ${lane.length}`),
        h("span", { class: "muted small" }, "FYIs, reports and asks to review: read, then Done from ▸")),
      h("div", { class: "items" }, vis.length ? vis.flatMap(lineRow) : [h("p", { class: "muted pad" }, lane.length ? "Nothing matches the filters." : "Nothing to read.")])));
  }

  // ---- the selection: every row can be ticked; the bar counts what each action would do ----
  const pickedRows = () => rows.filter((x) => picked.has(keyOf(x)));
  const refOfRow = (x) => (x.id !== null ? { kind: "item", id: x.id, rev: x.revision } : { kind: "pane", pane: x.pane });
  function bulkBar() {
    if (!picked.size) return [];
    const sel = pickedRows();
    const can = (id) => sel.filter((x) => x.actions?.[id]?.ok).length;
    const noPane = sel.filter((x) => !x.pane).length;
    const btn = (id, label, title, fn, n) => h("button", { "data-op": "ui:act", "data-act": id, class: `big${n ? "" : " off"}`, "aria-label": `${title}: ${n} of ${sel.length}`, title: `${title}: ${n} of ${sel.length} selected can`, onclick: () => (n ? fn() : toast(`${title}: none of the selected rows can`)) }, `${label} ${n}`);
    return [h("span", { class: "nbulk" },
      h("span", { class: "muted small" }, `${sel.length} selected`),
      btn("approve", Actions.approveLabel(), "Approve", () => bulk("approve"), can("approve")),
      noPane ? h("span", { class: "muted small" }, `(${noPane} with no pane: ✓ goes to the master)`) : null,
      btn("trash", Actions.icon("trash"), "Delete", () => bulk("trash"), can("trash")),
      btn("done", Actions.icon("done"), "Done", () => bulk("done"), can("done")),
      h("button", { "data-op": "ui:act", class: "big", title: "clear the selection (Esc)", "aria-label": "Clear the selection", onclick: () => { picked.clear(); renderChoice(); } }, "⊘"))];
  }
  /** Run one action over the selection, row by row; report what was sent, queued or skipped, and why. */
  async function bulk(id, extra = {}) {
    const out = { sent: [], queued: [], skipped: [] };
    for (const x of pickedRows()) {
      const tag = x.id !== null ? `#${x.id}` : x.pane;
      if (!x.actions?.[id]?.ok) { out.skipped.push(`${tag}: ${x.actions?.[id]?.why ?? "not possible"}`); continue; }
      const j = await Actions.run(id, refOfRow(x), { ...extra, quiet: true });
      if (!j) out.skipped.push(`${tag}: refused`);
      else if (j.queued === "board") out.queued.push(`${tag} (board, for ${j.pane})`);
      else if (j.queued === "pane") out.queued.push(`${tag} (in ${j.to ?? j.pane})`);
      else out.sent.push(j.to ? `${tag} → ${j.to}` : tag);
    }
    picked.clear();
    toast([`sent ${out.sent.length}${out.sent.length ? `: ${out.sent.join(", ")}` : ""}`, out.queued.length ? `queued ${out.queued.length}: ${out.queued.join(", ")}` : "", out.skipped.length ? `skipped ${out.skipped.length}: ${out.skipped.join("; ")}` : ""].filter(Boolean).join(" · "));
    load();
  }

  // ---- keyboard: [ left (Permission denied), ] right (Your choice), Tab toggles, j/k move, Enter opens ----
  function onKey(e) {
    if (!root || e.metaKey || e.ctrlKey || e.altKey || e.target.closest?.("input, select, textarea")) return;
    if (document.querySelector("#help.open")) return;
    if (globalThis.Ledger?.wantsKeys?.()) return; // the Ledger's review has the keys (public/pages/ledger.js)
    const act = Keymap.action(e);
    const tab = e.key === "Tab" && !e.shiftKey && document.activeElement === document.body;
    if (act === "table.rank_up" || act === "table.rank_down" || tab) {
      e.preventDefault(); e.stopImmediatePropagation();
      focusSide = act === "table.rank_up" ? "choice" : act === "table.rank_down" ? "denied" : focusSide === "denied" ? "choice" : "denied";
      paint();
      return;
    }
    const step = act === "row.next" || act === "row.next.alt" ? 1 : act === "row.prev" || act === "row.prev.alt" ? -1 : 0;
    if (!step && act !== "item.details" && e.key !== "i") return;
    e.preventDefault(); e.stopImmediatePropagation();
    if (focusSide === "choice") {
      const lines = choice.querySelectorAll(choiceSel());
      if (!step) { const el = lines[selChoice]; (el?.querySelector(".dbtn") ?? el?.querySelector(".nmore"))?.click(); return; } // Enter or i: details (by kind: expand)
      selChoice = Math.max(0, Math.min(lines.length - 1, selChoice + step));
    } else {
      if (!step) { denied.querySelectorAll(".drow")[selDenied]?.querySelector(".dbtn")?.click(); return; } // Enter or i: details
      selDenied = Math.max(0, Math.min(denied.querySelectorAll(".drow").length - 1, selDenied + step));
    }
    paint();
  }
  const choiceSel = () => (byKind() ? ".nline" : ".nrow");
  function paint() {
    choice?.querySelector(".ntable")?.classList.toggle("focused", focusSide === "choice");
    denied?.classList.toggle("focused", focusSide === "denied");
    choice?.querySelectorAll(choiceSel()).forEach((el, n) => el.classList.toggle("sel", focusSide === "choice" && n === selChoice));
    denied?.querySelectorAll(".drow").forEach((el, n) => el.classList.toggle("sel", focusSide === "denied" && n === selDenied));
    (focusSide === "choice" ? choice?.querySelectorAll(choiceSel())[selChoice] : denied?.querySelectorAll(".drow")[selDenied])?.scrollIntoView({ block: "nearest" });
  }

  globalThis.Jump?.register("approvals", () => [
    ...LANES.map(([id, label]) => ({ label, anchor: id, group: "Lane" })),
    ...[["next", "Next 3 per focus"], ["waiting", "Waiting on you"], ["denied", "Denied calls"], ["rules", "Allow rules"]].map(([id, label]) => ({ label, anchor: id, group: "Section" })),
    ...(globalThis.LedgerLane?.jumpTargets?.() ?? []),
  ]);
  (globalThis.Pages ??= {}).approvals = {
    mount(el) {
      root = el;
      if (!st.sort) st.sort = S?.prefs?.needs_sort ?? "created";
      focusSide = "choice";
      denied = h("div", { class: "ncol ndenied" });
      choice = h("div", { class: "ncol nchoice focused" });
      deletedEl = h("div", { class: "ndeleted" });
      summaryEl = h("p", { class: "nsummary" });
      pillsEl = h("div", { class: "cviews njump", role: "navigation", "aria-label": "Sections" });
      rulesEl = h("div", { class: "nrules" });
      nextEl = h("div", { class: "x3cards" });
      cleanAllEl = h("div", { class: "ncleanallbox" });
      reviewEl = h("div", { class: "nreviewlane" });
      ledgerEl = h("div", {});
      grantsEl = h("div", { class: "ngrants" });
      const sec = (id, label, body) => h("section", { id, class: "nsec", "aria-label": label }, h("h3", { class: "nsech" }, label), body);
      const lane = (id, label, why, ...body) => h("section", { id, class: `nlane lane-${id}`, "aria-label": label }, h("h2", { class: "nlaneh" }, `${label} `, h("span", { class: "muted" }, why)), ...body);
      el.replaceChildren(h("section", { class: "needs approvals" }, title(), summaryEl, pillsEl,
        lane("decide", "Decide", "what waits on you now", cleanAllEl, sec("next", "Next 3 per focus", nextEl), sec("waiting", "Waiting on you", choice), sec("denied", "Denied calls", denied)),
        lane("review", "Review", "things to read", reviewEl),
        lane("ledger", "Ledger", "the decision trail", ledgerEl),
        lane("grants", "Grants", "what you have granted, until when, and how to revoke it", grantsEl, sec("rules", "Allow rules", rulesEl)),
        deletedEl));
      Pages.denied?.mount(denied);
      // A hash inside the Ledger lane (#ledger-active, the Focus page's Active agents chip) exists once the lane has loaded.
      let ledgerHash = /^#ledger-/.test(location.hash) ? location.hash.slice(1) : null;
      el.addEventListener("ledgerload", () => { renderGrants(); renderTop(); if (ledgerHash) { jump(ledgerHash); ledgerHash = null; } });
      load();
      loadRules();
      loadGrants();
      timer = { i: setInterval(() => { load(); loadRules(); loadGrants(); }, 30_000) };
      if (location.hash) requestAnimationFrame(() => jump(location.hash.slice(1)));
      addEventListener("keydown", onKey, true);
      unsubscribe = Filter.subscribe("approvals", () => { renderChoice(); renderGrants(); if (nextEl) NextView.cards(nextEl); });
    },
    unmount() {
      clearInterval(timer?.i);
      Pages.denied?.unmount();
      if (ledgerEl?.dataset.mounted) LedgerLane.unmount();
      removeEventListener("keydown", onKey, true);
      unsubscribe?.();
      root = choice = denied = deletedEl = cleanAllEl = summaryEl = pillsEl = rulesEl = nextEl = reviewEl = ledgerEl = grantsEl = null;
    },
    reload() { load(); loadGrants(); Pages.denied?.reload?.(); },
  };
})();
