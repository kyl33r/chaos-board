// The Board's levels as routes (docs/board-glance.md, "Levels"): a route is a view name and its params, so the same
// nesting can be named by anything that shows a page (a URL here; a canvas later). Three levels:
//   board        /work/board                 the overview: the glance and one card per table
//   board.table  /work/board/t/<table>       one table's numbered items
//   item         /work/item/<id>             one item: its notes, reports, runs, ledger rows, media and actions
//   move         /work/move/<id>             one of your moves, in detail (its page is the Your-moves list's)
// Each level's parent is one step up (item → its table → board). Pure; Bun loads it too.
(() => {
  const VIEWS = {
    board: { href: () => "/work/board", up: () => null },
    "board.table": { href: (p) => `/work/board/t/${encodeURIComponent(p.table)}`, up: () => ({ view: "board", params: {} }) },
    item: { href: (p) => `/work/item/${Number(p.id)}`, up: (p) => (p.table ? { view: "board.table", params: { table: p.table } } : { view: "board", params: {} }) },
    move: { href: (p) => `/work/move/${Number(p.id)}`, up: () => ({ view: "board", params: {} }) },
  };

  /** The route a URL names, or null for a page that isn't one of the Board's levels. `search` may carry ?table= (the old one-table scope). */
  function parse(pathname, search = "") {
    let m;
    if ((m = /^\/work\/board\/t\/([^/]+)\/?$/.exec(pathname))) return { view: "board.table", params: { table: decodeURIComponent(m[1]) } };
    if ((m = /^\/(?:work\/)?item\/(\d+)\/?$/.exec(pathname))) return { view: "item", params: { id: Number(m[1]) } };
    if ((m = /^\/work\/move\/(\d+)\/?$/.exec(pathname))) return { view: "move", params: { id: Number(m[1]) } };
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
    return out.map((x) => ({ ...x, label: x.view === "board" ? "Board" : x.view === "board.table" ? x.params.table : x.view === "move" ? names.move ?? `move ${x.params.id}` : names.item ?? `#${x.params.id}` }));
  }
  const nested = (r) => !!r && r.view !== "board";

  globalThis.Route = { VIEWS: Object.keys(VIEWS), parse, href, up, crumbs, nested };
})();
