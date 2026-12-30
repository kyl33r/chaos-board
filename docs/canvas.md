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

## Direction, the Key and autosave

- **Direction.** Every map grows Left→Right or Top→Bottom (the toggle above it; `chaos canvas <view> --dir LR|TB`
  for one call). The ledger starts Top→Bottom. Top→Bottom, three or more leaves under one parent are set out as a
  block of rows (at most 4 across) in a dashed frame, joined to the parent by one edge; mermaid still lists each edge.
- **The Key.** The Key button lists every icon: its colour, its word and one line on what it means. Each card's icon
  shows its word on hover, and every card's subtitle starts with that word (`agent run · D331 · in progress · …`).
- **Autosave.** Nothing on the map has a Save button. Pins (half a second after a drop), the selected node, where
  the map is panned and zoomed, and its direction save as you go to `canvas_state`, per user, view and page, through
  `public/autosave.js`: the map never waits; a small status says "saved ✓" and fades, or "not saved, retrying" (backoff
  1 s to 30 s). Last write wins per field. Reset layout drops the pins and the saved zoom; turning the map drops the
  pins too, since they were placed for the other direction. The helper is the one the Board's layouts use
  (`Autosave.create({ save, delay, onState }).queue(value)`, `Autosave.chip()` for the status); the map keeps one per
  field of `canvas.state`.
- **A preview** (CHAOS_PREVIEW=1) takes `canvas.state` writes into its own copy of the database, so its map
  autosaves like the live one.

## Snapshots

Every `canvas.snapshot_min` minutes (30) the board stores each map, the whole ledger and each open goal's, as a row
of `canvas_snapshots`: the spec as drawn for the owner (graph, layout, saved state), gzip-compressed and
content-hashed, and skipped when that map hasn't changed since its last snapshot. A destructive action takes one
first: `storage.clean --apply`, `focus.close --apply`, a layout reset (`canvas.state --reset` or `--unpin '*'`).
Retention keeps every snapshot for `canvas.snapshot_keep_all_days` (7), then the last of each day until
`canvas.snapshot_keep_days` (90), under `canvas.snapshot_cap_mb` (64). Snapshots are rows: any server copy renders any
of them.

- On a map, History opens a slider: now and one tick per snapshot. A tick shows the map as it was (read-only), with
  the cards that changed since in amber and the ones gone since in red; "what changed, on today's map" marks today's
  map instead (added in green, changed in amber).
- `chaos canvas snapshots ledger [--goal N]` lists them; `chaos canvas at ledger --time 2h --format text|mermaid|json`
  renders one, with the counts of changed, gone and added; `chaos canvas snapshot` takes one now.
- HTTP: `GET /api/canvas/<view>/snapshots`, `GET /api/canvas/<view>/at?time=<unix seconds or 2h>`.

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
