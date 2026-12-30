# The canvas service

Everything the board draws goes through one stateless service, `canvas.ts`. A view is a name plus params, the same
scheme as the board's pages: `ledger`, `ledger?goal=244`, `ledger?goal=244&run=331`. The service reads the database
and returns a graph spec; renderers turn that spec into whatever a surface shows.

| Part | What it is |
| --- | --- |
| Input | A view name and its params |
| Output | A spec (JSON): nodes (kind, label, subtitle, status, badges, where a click goes, x, y, w, h), edges, the trail, the legend |
| Renderers | `json`, `svg` (cards; what the web page shows), `mermaid` (`--style flowchart` or `mindmap`), `text` (a tree), `compact` (a phone) |
| State | The `canvas_state` table: pinned positions and the selected node, per view, user and page |
| Doors | `GET /api/canvas`, `/api/canvas/<view>?…&format=…`, `/api/canvas/<view>/node/<id>`; `chaos canvas`, `chaos canvas node`, `chaos canvas state`, `chaos canvas views`; the module itself |

## Stateless

The service keeps nothing between calls. The same database gives the same spec, byte for byte, so any number of
copies can serve it. Everything a person changes is a row in `canvas_state` (written by `canvas.state`, keyed by
view, user and the page's `goal` and `run`). The layout is a pure function of the graph and the pins; the in-process
memo by content hash, and the browser bundle, are caches that can be dropped at any time.

## Pages, not expanding

Nothing expands in place. A node with more under it carries `nav` (a view name and params) and its `href`; a
double-click, or Open its page in its details, goes there. A leaf opens its details in a panel beside the map, and so
does a single click on any node. `PAGE_OF` in `canvas.ts` maps a view to a board page that embeds it (a goal's page,
when the Board has one); every other view has the canvas page, `/map/<view>?<params>`, with the trail back.

## The ledger view

| Page | Shows |
| --- | --- |
| `ledger` | The goals (newest activity first), each with its 3 newest runs and rows and a "N more" card; rows under no goal last |
| `ledger?goal=<id>` | The goal, its runs and rows; past 10, under one card per day |
| `ledger?goal=<id>&run=<id>` | The run (the row `decide start` opened) and every row that says it is part of it |

A chain (a row and the rows that superseded it) is one card, named by its first row, showing its current row; with
`all=1` each earlier version hangs under it on a supersedes edge. The Ledger's filters (project, kind, actor, status,
text, the project scope) are params too, and ride into every page's links.

## The look

Cards: a coloured kind tile with its own icon on the left (goal, agent run, decision, action, merge, waits on you,
grant), a bold title, a muted line (row, status, when), a status dot top right, ports on the left and right edges,
badges under the card. Edges are left-to-right curves with a small arrow, named on hover (part of, supersedes,
reverses, unblocks). The canvas is a dotted grid with zoom and fit buttons and a minimap; every colour is a theme
token, so dark themes apply. Icons and styles are our own.

## Libraries

| Package | Version | Licence | Where | Size |
| --- | --- | --- | --- | --- |
| @dagrejs/dagre | 3.1.5 | MIT | server: the `dagre-lr` layout (rankdir LR) | 1.4 MB unpacked, with @dagrejs/graphlib |
| @xyflow/system | 1.0.2 | MIT | browser: XYPanZoom on d3-zoom; server: getBezierPath | 0.9 MB unpacked; the browser bundle (`/vendor/xy.js`, built on first request) is 67 KB minified |

Both are pinned exactly in `package.json` with `bun.lock`. `chaos update` runs `bun install --frozen-lockfile` when
the lockfile moved. They load when a map is drawn, not at start: without them the board still serves every page,
the layout falls back to the built-in `tidy-lr` and the curves to the same shape drawn by hand. Adapters (`LAYOUTS`,
`RENDERERS`) take a new layout or format without touching a view, the spec or the state.

## A new view

One entry in `VIEWS`: its params, the params that key its state, `build(db, params)` returning nodes, edges and its
trail, and `detail(db, id, params)`. Every renderer, surface and page comes with it.
