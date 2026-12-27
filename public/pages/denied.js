// Denied page (docs/permissions.md): tool calls the agents were refused, redacted, grouped by pane.
// Every action here is the person's: send to pane (paste, never Enter), copy, dismiss. They
// go to /api/denials/* with the page's token; agents get 403 and have no registry op for them.
// Send to pane is one click (paste, then focus the pane; the person presses Enter there). Bulk: tick
// rows, then "Send N" pastes each into its own pane at once. High risk shows as a red label on the row.
// Uses h(), toast() and UI_TOKEN from app.js.
(() => {
const RISK_LABEL = { merge: "merge", push: "push", delete: "delete", credentials: "credentials", publish: "publish" };
const STATE_LABEL = { new: "new", sent: "sent", copied: "copied", closed: "closed: session ended", resolved: "resolved: succeeded later", stale: "stale: older than a day", dismissed: "dismissed" };
const KIND_LABEL = { classifier: "classifier", safety: "safety check", user: "you said no", hook: "hook" };
let root = null, timer = null, data = null, busy = false;
// This table's own controls (tool, state, show closed, sort). Pane, tags, time, risk and text are the
// filter bar's under the nav: the filter module decides which rows show (Filter.view).
const f = { tool: "", state: "", sort: "last", desc: true, closed: false };
let unsubscribe = null;
const sel = new Set();

async function load() {
  const q = new URLSearchParams(Object.entries({ tool: f.tool, state: f.state, closed: f.closed ? "1" : "" }).filter(([, v]) => v));
  try {
    const r = await fetch(`/api/denials?${q}`);
    data = await r.json();
    if (!r.ok) throw new Error(data.error ?? "failed");
  } catch (e) {
    data = { denials: [], error: String(e.message ?? e) };
  }
  for (const id of [...sel]) if (!data.denials.some((d) => d.id === id)) sel.delete(id);
  if (typeof refreshNeedsBadge === "function") refreshNeedsBadge();
  if (root) render();
}

const risky = (d) => d.risk.length > 0;
const when = (t) => new Date(t * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const actionText = (d) => (d.tool === "Bash" ? d.input.command : d.input.path ? `${d.tool} ${d.input.path} (the change you proposed)` : `${d.tool} ${d.input.args}`);
const ref = (d) => ({ kind: "denial", id: d.id });

// ---- rendering ----

function diffBox(text) {
  return h("pre", { class: "ddiff" }, text.split("\n").map((l) => h("span", { class: l.startsWith("+") ? "add" : l.startsWith("-") ? "del" : "" }, `${l}\n`)));
}

function inputBlock(d) {
  if (d.tool === "Bash") return h("div", { class: "dinput" }, h("pre", { class: "dcmd" }, d.input.command || "(empty)"), d.input.description ? h("div", { class: "muted small" }, d.input.description) : null);
  if (d.input.path !== undefined) return h("div", { class: "dinput" }, h("code", { class: "dpath" }, d.input.path), d.input.diff ? diffBox(d.input.diff) : null);
  return h("div", { class: "dinput" }, h("pre", { class: "dcmd" }, d.input.args));
}

function riskLabels(d) {
  return d.risk.map((k) => h("span", { class: "drisk", title: "high risk: read it before you press Enter in the pane" }, `high risk: ${RISK_LABEL[k] ?? k}`));
}

/** A denied call: the one Row; its buttons are its declared pane actions (rows.js / actions.ts). */
function row(d) {
  const on = sel.has(d.id);
  return Row({
    cls: `drow${risky(d) ? " risky" : ""}${on ? " on" : ""}`, projects: { pane: d.pane },
    attrs: { "data-id": d.id },
    ref: ref(d),
    lead: [h("input", { "data-op": "ui:denial-select", type: "checkbox", class: "dsel", checked: on, "aria-label": `select denial ${d.id}`, onchange: (e) => { e.target.checked ? sel.add(d.id) : sel.delete(d.id); render(); } })],
    title: [h("b", { class: "dtool" }, d.tool), " ", h("span", { class: "dkind muted small" }, KIND_LABEL[d.kind] ?? d.kind)],
    body: [inputBlock(d), h("div", { class: "dreason muted small" }, `reason: ${d.reason}`)],
    pills: [
      h("span", { class: "dtime muted small" }, when(d.at)),
      ...riskLabels(d),
      h("span", { class: `dstate st-${d.state}` }, STATE_LABEL[d.state] ?? d.state),
      d.count > 1 ? h("span", { class: "muted small", title: "identical retries in this session" }, `×${d.count}`) : null,
      d.succeeded_later ? h("span", { class: "dlater small", title: "an identical call in the same session succeeded later" }, "succeeded later") : null,
      d.subagent ? h("span", { class: "muted small" }, "subagent") : null,
    ],
    cta: Actions.buttons(ref(d), d.actions, d.state === "dismissed" ? ["open", "paste", "submit", "copy"] : ["open", "paste", "submit", "copy", "dismiss"],
      { labels: { paste: "Send to pane", submit: Actions.approveLabel() }, titles: { paste: "Send to pane: paste the approval (you stay on the board)", submit: "Approve: tell its pane (Enter)" }, reason: true, queued: d.queued, after: load }),
  });
}

function select(label, key, values) {
  return h("label", { class: "dfilter" }, h("span", { class: "muted small" }, label),
    h("select", { "data-op": "denials.list", onchange: (e) => { f[key] = e.target.value; sel.clear(); load(); } },
      values.map(([v, t]) => h("option", { value: v, selected: f[key] === v }, t))));
}

// ---- bulk send: each selected row pastes into its own pane, at once ----

async function sendSelected() {
  const rows = (data?.denials ?? []).filter((d) => sel.has(d.id));
  const ok = rows.filter((d) => d.actions?.paste?.ok);
  if (!ok.length) return toast("none of the selected rows has a live pane to send to");
  busy = true; render();
  let sent = 0, busyPanes = 0;
  for (const d of ok) {
    const r = await Actions.run("paste", ref(d));
    if (r?.sent) sent++; else if (r) busyPanes++;
    sel.delete(d.id);
  }
  busy = false;
  // Each row sends its own label; stale or unreachable ones are skipped and listed with why.
  const skipped = rows.filter((d) => !d.actions?.paste?.ok).map((d) => `#${d.id}: ${d.actions?.paste?.why ?? "not possible"}`);
  toast(`pasted ${sent} into their panes: press Enter in each${busyPanes ? `; ${busyPanes} composer${busyPanes === 1 ? " was" : "s were"} busy (last one copied)` : ""}${skipped.length ? `; skipped ${skipped.length} (${skipped.join("; ")})` : ""}`);
  await load();
}

function render() {
  if (!root) return;
  const all = data?.denials ?? [];
  const key = f.sort === "first" ? "first_at" : "last_at";
  const ids = new Set(Filter.view("denials", all).visible);
  const shown = all.filter((d) => ids.has(d.id)).sort((a, b) => (f.desc ? b[key] - a[key] : a[key] - b[key]) || b.id - a.id);
  const panes = [...new Set(all.map((d) => d.pane ?? "other"))].sort();
  const tools = [...new Set(all.map((d) => d.tool))].sort();
  const allOn = shown.length > 0 && shown.every((d) => sel.has(d.id));
  const head = h("div", { class: "sect-head dhead" },
    h("h2", {}, "Permission denied ", h("span", { class: "muted" }, "tool calls your agents were refused · you decide, the board never runs them")),
    h("div", { class: "dbar" },
      select("Tool", "tool", [["", "all"], ...[...new Set([...tools, f.tool].filter(Boolean))].map((t) => [t, t])]),
      h("label", { class: "dfilter" }, "Sort ", h("select", { "data-op": "denials.list", "aria-label": "Sort denied calls", onchange: (e) => { const [k, d] = e.target.value.split(":"); f.sort = k; f.desc = d === "desc"; syncUrl(); render(); } },
        ...[["last:desc", "latest first"], ["last:asc", "latest last"], ["first:desc", "first seen, newest"], ["first:asc", "first seen, oldest"]].map(([v, t]) => h("option", { value: v, ...(v === `${f.sort}:${f.desc ? "desc" : "asc"}` ? { selected: true } : {}) }, t)))),
      h("label", { class: "dfilter", title: "also list calls whose session ended (pane exited or closed); they're archived, never approved" }, h("input", { "data-op": "denials.list", type: "checkbox", checked: f.closed, onchange: (e) => { f.closed = e.target.checked; sel.clear(); load(); } }), " show closed panes"),
      select("State", "state", [["", "all but dismissed"], ...Object.entries(STATE_LABEL).map(([k, t]) => [k, t]), ["all", "all"]]),
      h("label", { class: "dfilter" }, h("input", { "data-op": "ui:denial-select", type: "checkbox", checked: allOn, disabled: !shown.length, onchange: (e) => { for (const d of shown) e.target.checked ? sel.add(d.id) : sel.delete(d.id); render(); } }), " all shown"),
      h("button", { "data-op": "ui:denial-send", class: "big", type: "button", disabled: !sel.size || busy, title: "paste each selected call into its own pane (no Enter); rows without a live pane are skipped", onclick: sendSelected }, busy ? "Sending…" : `Send ${sel.size}`)));
  const groups = panes.map((p) => {
    const rows = shown.filter((d) => (d.pane ?? "other") === p);
    return rows.length ? h("div", { class: "table dgroup" }, h("div", { class: "thead" }, h("span", { class: "tname" }, p), h("span", { class: "count" }, String(rows.length)),
      h("span", { class: "spacer" }),
      ...Actions.buttons(ref(rows[0]), rows[0].actions, ["open"], { labels: { open: `Open ${p}` } })), rows.map(row)) : null;
  });
  const body = data?.error ? h("p", { class: "muted" }, `Couldn't load denials: ${data.error}`)
    : !data ? h("p", { class: "muted" }, "Loading…")
    : !shown.length ? h("p", { class: "muted" }, all.length ? "Nothing matches the filters." : "No denied tool calls in this window.")
    : h("div", {}, groups);
  root.replaceChildren(h("section", { class: "denied" }, head, body));
}

/** The denied table's sort lives in the URL (?dsort=last:desc) so the Approvals page is bookmarkable. */
function syncUrl() {
  const u = new URL(location.href);
  const v = `${f.sort}:${f.desc ? "desc" : "asc"}`;
  if (v !== "last:desc") u.searchParams.set("dsort", v); else u.searchParams.delete("dsort");
  history.replaceState(history.state, "", u);
}
{
  const v = new URLSearchParams(location.search).get("dsort");
  if (v) { const [k, d] = v.split(":"); f.sort = k === "first" ? "first" : "last"; f.desc = d !== "asc"; }
}

(globalThis.Pages ??= {}).denied = {
  mount(el) {
    root = el;
    render();
    load();
    unsubscribe = Filter.subscribe("needs", render);
    timer = setInterval(() => { if (!sel.size && !busy) load(); }, 30_000);
  },
  reload() { if (root && !sel.size && !busy) load(); },
  unmount() {
    unsubscribe?.();
    clearInterval(timer);
    timer = null;
    root = null;
  },
};
})();
