// Secrets page: where each dev credential lives, who owns it and whether it still works. Metadata only:
// the server refuses values, and nothing here ever fetches one. Uses h(), toast() and jump() from app.js.
(() => {
const LABEL = { expired: "expired", expiring: "expiring", unknown: "unknown", ok: "ok" };
let root = null, timer = null, data = null, filter = "", reveal = null, checking = false, central = null, verifying = false, uses = [];

async function load() {
  try { central = await (await fetch("/api/central-secrets")).json(); } catch { central = null; }
  try { const r = await op("secrets.uses", { limit: 30 }, { quiet: true, refresh: false }); uses = r.ok ? r.result.uses : []; } catch { uses = []; }
  try {
    const r = await fetch("/api/secrets");
    data = await r.json();
    if (!r.ok) throw new Error(data.error ?? "failed");
  } catch (e) {
    data = { secrets: [], error: String(e.message ?? e) };
  }
  if (root) render();
}

async function checkNow() {
  checking = true; render();
  try {
    const r = await (await fetch("/api/secrets/check", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json();
    if (r.error) toast(r.error);
    else toast(`checked ${r.probed.length} · ${r.fresh.length} still cached (hourly) · ${r.remote.length} remote, not probed`);
  } finally {
    checking = false;
    await load();
  }
}

async function copyFix(s) {
  try {
    await navigator.clipboard.writeText(s.fix_command);
  } catch {
    const r = await fetch("/api/secrets/copy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: s.name }) });
    if (!r.ok) return toast((await r.json()).error ?? "copy failed");
  }
  toast("fix command copied");
}

const openTarget = (s) => (s.pane ? { pane: s.pane } : s.doc ? { doc: s.doc } : null);

const when = (t) => (t ? new Date(t * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "never");

function matches(s) {
  if (!filter) return true;
  const hay = [s.name, s.kind, s.purpose, s.location, s.machine, s.owner, s.scope, s.used_by, s.notes, s.status].join(" ").toLowerCase();
  return filter.toLowerCase().split(/\s+/).every((w) => hay.includes(w));
}

function row(s, showMachine) {
  const target = openTarget(s);
  const chk = s.check_result;
  const dates = [s.expires && `expires ${s.expires}`, s.last_rotated && `rotated ${s.last_rotated}`, s.created && `created ${s.created}`].filter(Boolean);
  return h("tr", { class: `srow st-${s.status}`, "data-name": s.name },
    h("td", { class: "sst" }, h("span", { class: `spill ${s.status}`, title: s.why }, LABEL[s.status] ?? s.status)),
    h("td", { class: "sname" },
      h("div", {}, h("b", {}, s.name), " ", h("span", { class: "muted small" }, s.kind)),
      s.purpose ? h("div", { class: "small" }, s.purpose) : null,
      h("div", { class: "muted small swhy" }, s.why)),
    h("td", { class: "sloc" },
      h("code", {}, s.location || "—"),
      showMachine ? h("div", { class: "muted small" }, `on ${s.machine || "?"}`) : null),
    h("td", { class: "small" },
      s.owner ? h("div", {}, s.owner) : null,
      s.scope ? h("div", { class: "muted" }, s.scope) : null),
    h("td", { class: "small sdates" }, dates.length ? dates.map((d) => h("div", {}, d)) : h("span", { class: "muted" }, "—")),
    h("td", { class: "small" },
      chk ? h("div", { title: s.check }, h("span", { class: `cdot ${chk.ok === true ? "ok" : chk.ok === false ? "bad" : ""}` }), " ", chk.detail) : h("span", { class: "muted" }, "no check"),
      chk?.at ? h("div", { class: "muted" }, when(chk.at)) : null),
    h("td", { class: "small" },
      s.used_by ? h("div", {}, s.used_by) : null,
      s.notes ? h("div", { class: "muted" }, s.notes) : null),
    h("td", { class: "sact" },
      h("button", { "data-op": "open", class: "big open", disabled: !target, title: target ? (target.pane ? `focus pane ${target.pane}` : `open ${target.doc}`) : "no pane or doc set (board secret update <name> --pane …)", onclick: () => target && jump(target) }, "Open"),
      h("button", { "data-op": "secret.show", class: "big", disabled: !s.fix_command, title: s.fix_command || "no fix command set", onclick: () => copyFix(s) }, "📋 Copy fix")));
}

function group(title, rows, opts = {}) {
  if (!rows.length) return null;
  return h("div", { class: `table sgroup${opts.hot ? " hot" : ""}` },
    h("div", { class: "thead" }, h("span", { class: "tname" }, title), h("span", { class: "count" }, `${rows.length}`), opts.note ? h("span", { class: "muted small" }, opts.note) : null),
    h("table", { class: "stable" },
      h("thead", {}, h("tr", {}, ["Status", "Secret", "Where", "Owner · scope", "Dates", "Check", "Used by · notes", ""].map((c) => h("th", {}, c)))),
      h("tbody", {}, rows.map((s) => row(s, opts.showMachine)))));
}

// Central secrets (central.ts): the primary machine pushes each to the hosts that need it. The page shows
// where each goes and how it stands, and copies the commands; set and push run only in the owner's terminal.
const STATE_CLS = { present: "ok", stale: "expiring", missing: "expired", unreachable: "unknown", "never pushed": "unknown", pushed: "ok", failed: "expired", unknown: "unknown" };
async function verifyNow() {
  verifying = true; render();
  const r = await op("secrets.verify", {}, { quiet: true, refresh: false });
  verifying = false;
  if (!r.ok) toast(`verify: ${r.error ?? "failed"}`, "err");
  await load();
}
function copyBtn(cmd, label) {
  return h("button", { "data-op": "ui:copy-text", class: "big", title: `Copy: ${cmd}`, onclick: async (e) => { try { await navigator.clipboard.writeText(cmd); toast(`copied: ${cmd}`); } catch { toast(cmd); } e.currentTarget.blur(); } }, label);
}
function centralSection() {
  const c = central;
  if (!c?.secrets) return null;
  const rows = c.secrets.filter((x) => !filter || x.name.toLowerCase().includes(filter.toLowerCase()));
  return h("div", { class: "central" },
    h("h3", {}, "Central ", h("span", { class: "muted" }, `kept on ${c.primary} and pushed to the hosts that need them; run set and push in your own terminal there`),
      h("button", { "data-op": "secrets.verify", class: "big", disabled: verifying, title: "Fingerprint each host's copy and compare (never reads a value)", onclick: verifyNow }, verifying ? "Verifying…" : "Verify now")),
    !rows.length ? h("p", { class: "muted small" }, c.secrets.length ? "Nothing matches the filter." : "None yet. Declare one: chaos secrets need <NAME> <host> <path>, then chaos secrets set <NAME> and chaos secrets push <NAME>.")
    : h("table", { class: "stable ctable" },
      h("thead", {}, h("tr", {}, ...["Name", "Set", "Host", "File", "State", "Last push", "Agents may run", "Commands"].map((t) => h("th", {}, t)))),
      h("tbody", {}, rows.flatMap((x) => (x.targets.length ? x.targets : [null]).map((t, n) => h("tr", { "data-name": x.name },
        h("td", {}, n ? "" : x.name),
        h("td", {}, n ? "" : x.set ? h("span", { title: `fingerprint ${x.fingerprint}` }, `yes, ${when(x.set_at)}`) : h("span", { class: "muted" }, "not set")),
        h("td", {}, t?.host ?? h("span", { class: "muted" }, "no host yet")),
        h("td", { class: "mono small" }, t?.path ?? ""),
        h("td", {}, t ? h("span", { class: `chip st-${STATE_CLS[t.state] ?? "unknown"}`, title: t.detail || t.state }, t.state) : ""),
        h("td", { class: "small" }, t?.pushed_at ? when(t.pushed_at) : "–"),
        h("td", { class: "mono small" }, n ? "" : x.allowed?.length ? x.allowed.map((a) => h("div", {}, a.join(" "))) : h("span", { class: "muted" }, "nothing (board secrets allow)")),
        h("td", {}, n ? "" : h("span", { class: "ccmds" }, copyBtn(x.commands.set, "📋 set"), copyBtn(x.commands.push, "📋 push"), copyBtn(x.commands.verify, "📋 verify")))))))));
}

// Every attempt to use a central secret (secret-guard.ts), newest first; refused and blocked stand out.
function usesSection() {
  if (!uses.length) return null;
  const bad = uses.filter((u) => u.decision !== "allowed").length;
  return h("details", { class: "suses", ...(bad ? { open: true } : {}) },
    h("summary", { "data-op": "secrets.uses" }, `Secret use (${uses.length} latest${bad ? `, ${bad} refused or blocked` : ""})`),
    h("table", { class: "stable" },
      h("thead", {}, h("tr", {}, ...["When", "Who", "Host", "Secret", "Command", "Decision", "Why"].map((t) => h("th", {}, t)))),
      h("tbody", {}, uses.map((u) => h("tr", { class: `use-${u.decision}` },
        h("td", { class: "small" }, when(u.at)), h("td", {}, u.pane || u.actor), h("td", {}, u.host), h("td", {}, u.names.join(", ")),
        h("td", { class: "mono small" }, u.command), h("td", {}, h("span", { class: `chip st-${u.decision === "allowed" ? "ok" : "expired"}` }, u.decision)), h("td", { class: "small" }, u.why))))));
}

function render() {
  if (!root) return;
  const all = data?.secrets ?? [];
  const shown = all.filter(matches);
  const count = (st) => all.filter((s) => s.status === st).length;
  const hot = shown.filter((s) => s.status === "expired" || s.status === "expiring");
  const rest = shown.filter((s) => !hot.includes(s));
  const local = new Set(data?.local_machines ?? []);
  const machines = [...new Set(rest.map((s) => s.machine || "?"))].sort((a, b) => (local.has(b.toLowerCase()) - local.has(a.toLowerCase())) || a.localeCompare(b));

  const head = h("div", { class: "sect-head shead" },
    h("h2", {}, "Secrets ", h("span", { class: "muted" }, "metadata only: where each credential lives, never its value")),
    h("div", { class: "sbar" },
      ...["expired", "expiring", "unknown", "ok"].map((st) => h("span", { class: `chip${st === "expired" && count(st) ? " hot" : ""}` }, h("b", {}, String(count(st))), ` ${st}`)),
      h("input", { "data-op": "secret.list", class: "sfilter", placeholder: "filter", "aria-label": "Filter secrets", value: filter, oninput: (e) => { filter = e.target.value; render(); } }),
      h("button", { "data-op": "secret.check", class: "big", disabled: checking, title: "Probe this machine: keychain item exists, gh/glab logged in, ssh-agent key, path exists. Each secret at most hourly; other machines show unknown.", onclick: checkNow }, checking ? "Checking…" : "Check now"),
      h("span", { class: "muted small" }, `last check ${when(data?.checked_at)}`)));

  const body = data?.error ? h("p", { class: "muted" }, `Couldn't load secrets: ${data.error}`)
    : !all.length ? h("p", { class: "muted" }, "No secrets yet. Add one: board secret add <name> --kind api-key --machine laptop --location \"keychain item <name>\"")
    : !shown.length ? h("p", { class: "muted" }, "Nothing matches the filter.")
    : h("div", {},
      group("Needs attention", hot, { hot: true, showMachine: true, note: "expired or expiring, any machine" }),
      ...machines.map((m) => group(m, rest.filter((s) => (s.machine || "?") === m), { note: local.has(m.toLowerCase()) ? "this machine: probed on Check now" : "not probed" })));

  const pos = root.querySelector(".sfilter")?.selectionStart;
  root.replaceChildren(h("section", { class: "secrets" }, head, centralSection(), usesSection(), body));
  const f = root.querySelector(".sfilter");
  if (f && document.activeElement !== f && pos != null && filter) { f.focus(); f.setSelectionRange(pos, pos); }
  if (reveal) {
    const el = root.querySelector(`tr[data-name="${CSS.escape(reveal)}"]`);
    if (el) { el.classList.add("sflash"); el.scrollIntoView({ block: "center" }); reveal = null; }
  }
}

(globalThis.Pages ??= {}).secrets = {
  mount(el) {
    root = el;
    render();
    load();
    timer = setInterval(load, 60_000);
  },
  unmount() {
    clearInterval(timer);
    timer = null;
    root = null;
  },
  /** Scroll to and flash one secret (search palette). */
  reveal(name) {
    reveal = name;
    filter = "";
    if (root) render();
  },
};
})();
