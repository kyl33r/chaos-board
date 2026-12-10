// Denied page (docs/permissions.md): tool calls the agents were refused, redacted, grouped by pane.
// Every action here is the person's: send to pane (paste, never Enter), copy, allow rule, dismiss. They
// go to /api/denials/* with the page's token; agents get 403 and have no registry op for them.
// Bulk review pages through the selection in batches (DenialsCore), each confirmed before the next.
// Uses h(), toast() and UI_TOKEN from app.js.
(() => {
const RISK_LABEL = { merge: "merge", push: "push", delete: "delete", credentials: "credentials", publish: "publish" };
const STATE_LABEL = { new: "new", sent: "sent", copied: "copied", rule_copied: "rule copied", rule_written: "rule written", dismissed: "dismissed" };
const KIND_LABEL = { classifier: "classifier", safety: "safety check", user: "you said no", hook: "hook" };
let root = null, timer = null, data = null, busy = false;
const f = { pane: "", tool: "", risk: "", since: "7d", state: "", sort: "last", desc: true };
const sel = new Set();
const rules = new Map(); // id → { target, plan } while a row's Allow rule panel is open
let rv = null; // the bulk review: { r: DenialsCore.review, choice: Map(id → option) }

async function load() {
  const q = new URLSearchParams(Object.entries({ tool: f.tool, risk: f.risk, since: f.since, state: f.state }).filter(([, v]) => v));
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

/** POST a human-only action. Returns the JSON, or null after a toast. */
async function act(what, body) {
  try {
    const r = await fetch(`/api/denials/${what}`, { method: "POST", headers: { "content-type": "application/json", "x-chaos-ui": UI_TOKEN }, body: JSON.stringify(body) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { toast(r.status === 403 && !j.code ? "reload the page (the server restarted)" : j.error ?? "failed"); return null; }
    return j;
  } catch { toast("offline"); return null; }
}

const risky = (d) => d.risk.length > 0;
const riskText = (d) => d.risk.map((k) => RISK_LABEL[k] ?? k).join(", ");
const when = (t) => new Date(t * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
const actionText = (d) => (d.tool === "Bash" ? d.input.command : d.input.path ? `${d.tool} ${d.input.path} (the change you proposed)` : `${d.tool} ${d.input.args}`);
const canSend = (d) => !!d.pane && !d.redacted;

/** The second confirmation of a high-risk item names the risk. */
function riskOk(d, verb) {
  return !risky(d) || confirm(`HIGH RISK: ${riskText(d)}.\n\n${verb} this anyway? It is yours to approve; the board never runs it.\n\n${actionText(d)}`);
}

async function writeClipboard(text, d) {
  try { await navigator.clipboard.writeText(text); return true; } catch {}
  return !!(await act("copy", { id: d.id, confirm_risk: d.risk.join(",") || undefined, pbcopy: true }));
}

async function send(d) {
  if (!confirm(`Paste into pane ${d.pane}'s composer (Enter is not pressed; you submit it there):\n\nApproved by the owner: ${actionText(d)}`)) return;
  if (!riskOk(d, "Send")) return;
  const r = await act("send", { id: d.id, confirm_risk: d.risk.join(",") || undefined });
  if (r) toast(r.message ?? (r.sent ? `pasted into ${r.pane}: press Enter there to approve` : `${r.pane}'s composer is busy: copied to your clipboard`));
  load();
}

async function copy(d) {
  if (risky(d) && !riskOk(d, "Copy")) return;
  const r = await act("copy", { id: d.id, confirm_risk: d.risk.join(",") || undefined });
  if (r && (await writeClipboard(r.text, d))) toast("copied");
  load();
}

async function dismiss(d) {
  if (await act("dismiss", { id: d.id })) toast("dismissed");
  load();
}

async function openRule(d, target = rules.get(d.id)?.target ?? "project") {
  const r = await act("rule", { id: d.id, target, action: "preview" });
  if (!r) return;
  rules.set(d.id, { target, plan: r });
  render();
}

async function copyRule(d) {
  const st = rules.get(d.id);
  if (!st?.plan.rule || !riskOk(d, "Copy the allow rule for")) return;
  const r = await act("rule", { id: d.id, target: st.target, action: "copy", confirm_risk: d.risk.join(",") || undefined });
  if (r) {
    try { await navigator.clipboard.writeText(r.rule); toast(`rule copied: add it to ${r.file} (or with /permissions)`); } catch { toast("couldn't reach the clipboard; select the rule and copy it"); }
  }
  load();
}

async function writeRule(d) {
  const st = rules.get(d.id);
  if (!st?.plan.writable) return;
  if (!confirm(`Write one rule into ${st.plan.file}?\n\n${st.plan.rule}\n\nA backup is made first. The diff shown is exactly what is written.`)) return;
  const r = await act("rule", { id: d.id, target: st.target, action: "write", before_sha: st.plan.before_sha });
  if (r) { toast(`rule written${r.backup ? `; backup ${r.backup}` : ""}`); rules.delete(d.id); }
  load();
}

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
  return d.risk.map((k) => h("span", { class: "drisk", title: "high risk: a second confirmation names it; allow rules are copy only" }, `high risk: ${RISK_LABEL[k] ?? k}`));
}

function rulePanel(d) {
  const st = rules.get(d.id);
  if (!st) return null;
  const p = st.plan;
  return h("div", { class: "drule" },
    h("div", { class: "drule-head" },
      h("label", {}, "Target ", h("select", { "data-op": "ui:denial-rule", onchange: (e) => openRule(d, e.target.value) },
        h("option", { value: "project", selected: st.target === "project" }, "project .claude/settings.local.json"),
        h("option", { value: "user", selected: st.target === "user" }, "user settings.json"))),
      h("button", { "data-op": "ui:close", class: "big", type: "button", onclick: () => { rules.delete(d.id); render(); } }, "Close")),
    p.rule ? h("div", {}, h("span", { class: "muted small" }, "exact rule (never a wildcard): "), h("code", { class: "dcode" }, p.rule)) : h("p", { class: "muted small" }, `No exact rule: ${p.why}`),
    h("div", { class: "muted small" }, `file: ${p.file}${p.exists ? "" : " (new)"}`),
    p.diff ? diffBox(p.diff) : p.already ? h("p", { class: "muted small" }, "Already in this file.") : null,
    h("div", { class: "dacts" },
      h("button", { "data-op": "ui:denial-rule", class: "big", type: "button", disabled: !p.rule, onclick: () => copyRule(d) }, "Copy rule"),
      h("button", { "data-op": "ui:denial-rule", class: "big", type: "button", disabled: !p.writable, title: p.write_why ?? "writes this one rule after a backup", onclick: () => writeRule(d) }, "Write rule"),
      p.write_why ? h("span", { class: "muted small" }, p.write_why) : null));
}

function row(d) {
  const on = sel.has(d.id);
  return h("div", { class: `drow${risky(d) ? " risky" : ""}${on ? " on" : ""}`, "data-id": d.id },
    h("input", { "data-op": "ui:denial-select", type: "checkbox", class: "dsel", checked: on, "aria-label": `select denial ${d.id}`, onchange: (e) => { e.target.checked ? sel.add(d.id) : sel.delete(d.id); render(); } }),
    h("div", { class: "dmeta" },
      h("span", { class: "dtime" }, when(d.at)), h("b", { class: "dtool" }, d.tool), h("span", { class: "dkind" }, KIND_LABEL[d.kind] ?? d.kind),
      ...riskLabels(d),
      h("span", { class: `dstate st-${d.state}` }, STATE_LABEL[d.state] ?? d.state),
      d.count > 1 ? h("span", { class: "muted small", title: "identical retries in this session" }, `×${d.count}`) : null,
      d.succeeded_later ? h("span", { class: "dlater small", title: "an identical call in the same session succeeded later" }, "succeeded later") : null,
      d.subagent ? h("span", { class: "muted small" }, "subagent") : null),
    h("div", { class: "dbody" }, inputBlock(d), h("div", { class: "dreason muted small" }, `reason: ${d.reason}`), rulePanel(d)),
    h("div", { class: "dacts" },
      h("button", { "data-op": "ui:denial-send", class: "big", type: "button", disabled: !canSend(d), title: !d.pane ? "no live pane known for this session" : d.redacted ? "holds a credential the board never stores" : `paste "Approved by the owner: …" into ${d.pane} (no Enter)`, onclick: () => send(d) }, "Send to pane"),
      h("button", { "data-op": "ui:denial-copy", class: "big", type: "button", title: "copy the exact command or action", onclick: () => copy(d) }, "Copy"),
      h("button", { "data-op": "ui:denial-rule", class: "big", type: "button", title: "the narrowest exact allow rule, its file and diff", onclick: () => (rules.has(d.id) ? (rules.delete(d.id), render()) : openRule(d)) }, "Allow rule…"),
      d.state !== "dismissed" ? h("button", { "data-op": "ui:denial-dismiss", class: "big", type: "button", onclick: () => dismiss(d) }, "Dismiss") : null));
}

function select(label, key, values) {
  return h("label", { class: "dfilter" }, h("span", { class: "muted small" }, label),
    h("select", { "data-op": "denials.list", onchange: (e) => { f[key] = e.target.value; sel.clear(); load(); } },
      values.map(([v, t]) => h("option", { value: v, selected: f[key] === v }, t))));
}

// ---- bulk review ----

function startReview() {
  const items = (data?.denials ?? []).filter((d) => sel.has(d.id));
  if (!items.length) return;
  rv = { r: DenialsCore.review(items, data.batch_size), choice: new Map(items.map((d) => [d.id, canSend(d) ? "send" : "copy"])) };
  render();
}

async function confirmBatch() {
  let batch;
  try { batch = rv.r.confirm(); } catch (e) { return toast(e.message); }
  busy = true; render();
  const copies = [];
  let done = 0;
  for (const d of batch) {
    const c = rv.choice.get(d.id);
    const conf = d.risk.join(",") || undefined;
    if (c === "send" && (await act("send", { id: d.id, confirm_risk: conf }))) done++;
    else if (c === "copy") { const r = await act("copy", { id: d.id, confirm_risk: conf }); if (r) { copies.push(r.text); done++; } }
    else if (c === "dismiss" && (await act("dismiss", { id: d.id }))) done++;
  }
  if (copies.length) try { await navigator.clipboard.writeText(copies.join("\n")); } catch { toast("couldn't reach the clipboard"); }
  for (const d of batch) sel.delete(d.id);
  busy = false;
  toast(`batch ${rv.r.index} of ${rv.r.total}: ${done} done`);
  if (rv.r.done()) rv = null;
  await load();
}

function reviewPanel() {
  if (!rv) return null;
  const b = rv.r.current();
  if (!b) return null;
  const left = rv.r.unacked().length;
  return h("section", { class: "dreview", "aria-label": "Review selected" },
    h("div", { class: "drev-head" },
      h("h3", {}, `Batch ${rv.r.index + 1} of ${rv.r.total} `, h("span", { class: "muted small" }, `${b.length} item${b.length === 1 ? "" : "s"} · batches of ${rv.r.size}; the next appears after you confirm this one`)),
      h("button", { "data-op": "ui:close", class: "big", type: "button", onclick: () => { rv = null; render(); } }, "Stop review")),
    h("p", { class: "muted small" }, "Allow rules are never applied in bulk: open a row's Allow rule… to see, copy or write each one on its own."),
    b.map((d) => h("div", { class: `drev-item${risky(d) ? " risky" : ""}` },
      h("div", { class: "dmeta" }, h("b", {}, d.pane ?? "other"), h("b", { class: "dtool" }, d.tool), ...riskLabels(d), h("span", { class: "muted small" }, `reason: ${d.reason}`)),
      inputBlock(d),
      h("div", { class: "drev-opts" },
        h("label", {}, "Option ", h("select", { "data-op": "ui:denial-review", onchange: (e) => { rv.choice.set(d.id, e.target.value); render(); } },
          [["send", "Send to pane (paste, no Enter)", !canSend(d)], ["copy", "Copy"], ["dismiss", "Dismiss"], ["skip", "Skip"]].map(([v, t, off]) => h("option", { value: v, selected: rv.choice.get(d.id) === v, disabled: !!off }, t)))),
        risky(d) ? h("label", { class: "drev-ack" }, h("input", { "data-op": "ui:denial-approve", type: "checkbox", checked: rv.r.acked(d.id), onchange: (e) => { if (e.target.checked) rv.r.ack(d.id); render(); } }), ` I confirm the risk: ${riskText(d)}`) : null))),
    h("div", { class: "dacts" },
      h("button", { "data-op": "ui:denial-approve", class: "big primary", type: "button", disabled: busy || left > 0, title: left ? "confirm each high-risk item's risk first" : "carry out the options above for this batch", onclick: confirmBatch },
        busy ? "Working…" : `Confirm batch ${rv.r.index + 1}`),
      left ? h("span", { class: "muted small" }, `${left} high-risk item${left === 1 ? "" : "s"} still to confirm`) : null));
}

function render() {
  if (!root) return;
  const all = data?.denials ?? [];
  const key = f.sort === "first" ? "first_at" : "last_at";
  const shown = (f.pane ? all.filter((d) => (d.pane ?? "other") === f.pane) : all).slice().sort((a, b) => (f.desc ? b[key] - a[key] : a[key] - b[key]) || b.id - a.id);
  const panes = [...new Set(all.map((d) => d.pane ?? "other"))].sort();
  const tools = [...new Set(all.map((d) => d.tool))].sort();
  const allOn = shown.length > 0 && shown.every((d) => sel.has(d.id));
  const head = h("div", { class: "sect-head dhead" },
    h("h2", {}, "Permission denied ", h("span", { class: "muted" }, "tool calls your agents were refused · you decide, the board never runs them")),
    h("div", { class: "dbar" },
      select("Pane", "pane", [["", "all"], ...panes.map((p) => [p, p])]),
      select("Tool", "tool", [["", "all"], ...[...new Set([...tools, f.tool].filter(Boolean))].map((t) => [t, t])]),
      select("Risk", "risk", [["", "all"], ["any", "high risk"], ["none", "no risk"], ...Object.keys(RISK_LABEL).map((k) => [k, k])]),
      select("Time", "since", [["1h", "1 h"], ["24h", "24 h"], ["7d", "7 days"], ["14d", "14 days"], ["", "all kept"]]),
      h("label", { class: "dfilter" }, "Sort ", h("select", { "data-op": "denials.list", "aria-label": "Sort denied calls", onchange: (e) => { const [k, d] = e.target.value.split(":"); f.sort = k; f.desc = d === "desc"; syncUrl(); render(); } },
        ...[["last:desc", "latest first"], ["last:asc", "latest last"], ["first:desc", "first seen, newest"], ["first:asc", "first seen, oldest"]].map(([v, t]) => h("option", { value: v, ...(v === `${f.sort}:${f.desc ? "desc" : "asc"}` ? { selected: true } : {}) }, t)))),
      select("State", "state", [["", "all but dismissed"], ...Object.entries(STATE_LABEL).map(([k, t]) => [k, t]), ["all", "all"]]),
      h("label", { class: "dfilter" }, h("input", { "data-op": "ui:denial-select", type: "checkbox", checked: allOn, disabled: !shown.length, onchange: (e) => { for (const d of shown) e.target.checked ? sel.add(d.id) : sel.delete(d.id); render(); } }), " all shown"),
      h("button", { "data-op": "ui:denial-review", class: "big", type: "button", disabled: !sel.size || !!rv, onclick: startReview }, `Review ${sel.size} selected`)));
  const groups = panes.filter((p) => !f.pane || p === f.pane).map((p) => {
    const rows = shown.filter((d) => (d.pane ?? "other") === p);
    return rows.length ? h("div", { class: "table dgroup" }, h("div", { class: "thead" }, h("span", { class: "tname" }, p), h("span", { class: "count" }, String(rows.length))), rows.map(row)) : null;
  });
  const body = data?.error ? h("p", { class: "muted" }, `Couldn't load denials: ${data.error}`)
    : !data ? h("p", { class: "muted" }, "Loading…")
    : !shown.length ? h("p", { class: "muted" }, all.length ? "Nothing matches the filters." : "No denied tool calls in this window.")
    : h("div", {}, groups);
  root.replaceChildren(h("section", { class: "denied" }, head, reviewPanel(), body));
}

/** The denied table's sort lives in the URL (?dsort=last:desc) so the Needs You page is bookmarkable. */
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
  /** Filters shared with the Needs You page (pane, time window). */
  setShared(x) { if ("pane" in x) f.pane = x.pane; if ("since" in x) f.since = x.since; if (root) load(); },
  mount(el) {
    root = el;
    render();
    load();
    timer = setInterval(() => { if (!rv && !rules.size && !busy) load(); }, 30_000);
  },
  unmount() {
    clearInterval(timer);
    timer = null;
    root = null;
  },
};
})();
