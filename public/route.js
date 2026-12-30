// The Board's levels as routes (docs/board-glance.md, "Levels"): a route is a view name and its params, so the same
// nesting can be named by anything that shows a page (a URL here; a canvas later). Three levels:
//   board        /work/board                 the overview: the glance and one card per table
//   board.table  /work/board/t/<table>       one table's numbered items
//   item         /work/item/<id>             one item: its notes, reports, runs, ledger rows, media and actions
//   <card>       /work/board/<card>          an overview card's own view: compute, moves, running, goals, spend,
//                                            schedules, review, health (public/cardviews.js)
// and Focus's (docs/your-moves.md, "The move page"):
//   focus        /work/goals                 Focus
//   focus.moves  /work/goals#moves           its Your moves strip
//   move         /work/move/<id>             one move: the line, why, cost, what it unblocks, evidence, detector, history
// Each level's parent is one step up (item → its table → board; move → Your moves → Focus). Pure; Bun loads it too.
(() => {
  const VIEWS = {
    board: { href: () => "/work/board", up: () => null },
    "board.table": { href: (p) => `/work/board/t/${encodeURIComponent(p.table)}`, up: () => ({ view: "board", params: {} }) },
    item: { href: (p) => `/work/item/${Number(p.id)}`, up: (p) => (p.table ? { view: "board.table", params: { table: p.table } } : { view: "board", params: {} }) },
    focus: { href: () => "/work/goals", up: () => null },
    "focus.moves": { href: () => "/work/goals#moves", up: () => ({ view: "focus", params: {} }) },
    move: { href: (p) => `/work/move/${Number(p.id)}`, up: () => ({ view: "focus.moves", params: {} }) },
  };
  /** The overview's cards that have a view of their own, with the name the breadcrumb shows. */
  const CARDS = { compute: "Compute", moves: "Your moves", running: "Running now", goals: "Goals", spend: "Spend", schedules: "Schedules", review: "Review", health: "Health" };
  for (const c of Object.keys(CARDS)) VIEWS[c] = { href: () => `/work/board/${c}`, up: () => ({ view: "board", params: {} }) };
  // One machine's cleanup page (storage-autoclean.ts cleanupPage): what is left to clean, by criticality, under Compute.
  VIEWS.cleanup = { href: (p) => `/work/compute/${encodeURIComponent(p.machine)}/cleanup`, up: () => ({ view: "compute", params: {} }) };

  /** The route a URL names, or null for a page that isn't one of the Board's levels. `search` may carry ?table= (the old one-table scope). */
  function parse(pathname, search = "") {
    let m;
    if ((m = /^\/work\/board\/t\/([^/]+)\/?$/.exec(pathname))) return { view: "board.table", params: { table: decodeURIComponent(m[1]) } };
    if ((m = /^\/work\/board\/([a-z]+)\/?$/.exec(pathname)) && CARDS[m[1]]) return { view: m[1], params: {} };
    if ((m = /^\/(?:work\/)?item\/(\d+)\/?$/.exec(pathname))) return { view: "item", params: { id: Number(m[1]) } };
    if ((m = /^\/work\/move\/(\d+)\/?$/.exec(pathname))) return { view: "move", params: { id: Number(m[1]) } };
    if ((m = /^\/work\/compute\/([^/]+)\/cleanup\/?$/.exec(pathname))) return { view: "cleanup", params: { machine: decodeURIComponent(m[1]) } };
    if (["/", "/board", "/work/board"].includes(pathname)) {
      const t = new URLSearchParams(search).get("table");
      return t ? { view: "board.table", params: { table: t } } : { view: "board", params: {} };
    }
    return null;
  }
  /** The URL of a route. */
  const href = (view, params = {}) => VIEWS[view].href(params);
  /** One level up, or null at the top. An item's parent is its table when the route names it (params.table). */
  const up = (r) => (r ? VIEWS[r.view].up(r.params) : null);
  /** The trail from the top to this route: [{view, params, label}], labels from `names` ({ table, item }). */
  function crumbs(r, names = {}) {
    const out = [];
    for (let x = r; x; x = up(x)) out.unshift(x);
    const LABEL = { board: () => "Board", "board.table": (x) => x.params.table, focus: () => "Focus", "focus.moves": () => "Your moves", move: (x) => names.move ?? `move ${x.params.id}`, item: (x) => names.item ?? `#${x.params.id}`, cleanup: (x) => `${x.params.machine} cleanup` };
    return out.map((x) => ({ ...x, label: LABEL[x.view] ? LABEL[x.view](x) : CARDS[x.view] }));
  }
  const nested = (r) => !!r && r.view !== "board" && r.view !== "focus";

  /** Is this route one of the overview cards' own views? */
  const isCard = (r) => !!r && (r.view in CARDS || r.view === "cleanup");
  globalThis.Route = { VIEWS: Object.keys(VIEWS), CARDS, parse, href, up, crumbs, nested, isCard };
})();
