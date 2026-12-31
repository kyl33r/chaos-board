// The Board's one mapping (docs/board-glance.md, "The rule: a card is a door, not a destination"): a card opens the
// subpage that owns its data, and a row in a card opens its item nested in that subpage, by route and params, so back,
// forward and a deep link work. The built-in cards (public/glance.js), the db-row cards (public/layout.js, cards.ts)
// and a retired /work/board/<card> URL (server.ts redirects it) all resolve here. Pure; Bun loads it too.
(() => {
  const enc = encodeURIComponent;
  /** The page each built-in card opens. Health opens the page that fixes its first problem (its rows carry it). */
  const CARDS = {
    compute: () => "/fleet/resources",
    moves: () => "/work/goals#moves",
    running: () => "/fleet/jobs",
    goals: () => "/work/goals",
    spend: () => "/fleet/spend",
    schedules: () => "/work/schedules",
    review: () => "/approvals#review",
    health: (d) => (d?.rows ?? []).find((r) => r.state !== "green" && r.href)?.href ?? "/system/secrets",
    panes: () => "/fleet#panes",
  };
  /** Each row kind: its item, nested in its card's subpage. `r` holds what the row knows about its item. */
  const ROWS = {
    machine: (r) => `/fleet/resources?m=${enc(r.key)}`, // then its cleanup page, from the machine's card there
    cleanup: (r) => `/work/compute/${enc(r.machine)}/cleanup`,
    move: (r) => (r.id != null ? `/work/move/${Number(r.id)}` : "/work/goals#moves"),
    item: (r) => `/work/item/${Number(r.id)}`,
    run: (r) => (r.item ? ROWS.item({ id: r.item }) : r.agent ? ROWS.ledger({ id: r.id }) : "/fleet/resources#runs"),
    goal: (r) => `/work/goals#g-${Number(r.id)}`,
    step: (r) => `/work/goals#g-${Number(r.goal)}-s${Number(r.id)}`,
    "goal-review": (r) => `/work/goals#g-${Number(r.goal)}-ledger`,
    spend: (r) => (r.id ? `/fleet/spend?item=${Number(r.id)}` : "/fleet/spend"),
    schedule: (r) => `/work/schedules?item=${enc(r.key)}`,
    ledger: (r) => `/approvals?d=${Number(r.id)}#ledger`,
    pane: (r) => `/fleet?item=${enc(`ws:${r.id}`)}#panes`,
    table: (r) => `/work/board/t/${enc(r.name)}`,
    problem: (r) => r.href ?? "/system/secrets", // a Health row names the page that fixes it (glance-core.js health)
    connection: (r) => `/fleet/resources?m=${enc(r.machine)}#connection`, // a machine's connection graph (conn-health.ts)
  };
  /** Where a db-row card's source reads from (cards.ts sources), for a card with no link of its own. */
  function source(src) {
    const s = String(src ?? "").trim(), word = s.split(/\s+/)[0];
    if (word === "count") return source(s.slice(5));
    return { ledger: "/approvals#ledger", items: "/work/board", runs: "/fleet/jobs", asks: "/work/goals#moves", spend: "/fleet/spend", tokens: "/fleet/spend" }[word] ?? null;
  }
  /** The page a card opens: a built-in card by key (with its data, for Health), else a db-row card's link or source. */
  function card(c, data) {
    const key = typeof c === "string" ? c : c.kind;
    if (CARDS[key]) return CARDS[key](data);
    if (typeof c === "object" && c.kind === "table") return c.name ? ROWS.table(c) : null;
    if (typeof c === "object") return c.link || source(c.source);
    return null;
  }
  /** The page a row opens, by its kind. */
  const row = (kind, r) => (ROWS[kind] ? ROWS[kind](r) : null);
  /** The page a retired card URL (/work/board/<card>) now opens, or null for a path that never was one. */
  function retired(pathname) {
    const m = /^\/work\/board\/([a-z]+)\/?$/.exec(pathname);
    return m && CARDS[m[1]] ? CARDS[m[1]]() : null;
  }
  globalThis.CardRoutes = { CARDS: Object.keys(CARDS), ROWS: Object.keys(ROWS), card, row, source, retired };
})();
