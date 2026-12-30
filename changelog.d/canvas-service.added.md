**The Ledger is a map: goals, their agent runs and each run's rows as clickable cards, one level per page.** Map is
the default on the Ledger lane and on each goal's Ledger (List stays one click away, `?lv=list`). A click on a card
opens its details beside the map: every field, Recommended and Chosen side by side, evidence links, attachments and
OK / Question / Reverse. A double-click, or Open its page, goes to the card's page: `/map/ledger?goal=<id>` or
`?run=<id>`, with the trail back. Pan by dragging or scrolling, zoom by pinching or ctrl and scroll, fit and zoom
buttons, a minimap; drag a card to pin it. It is drawn by a stateless canvas service (`canvas.ts`, docs/canvas.md):
a view name plus params in, a graph spec out, rendered as SVG, mermaid (`--style flowchart|mindmap`), a text tree or a
compact phone list (`chaos canvas ledger --format …`, `GET /api/canvas/ledger`). Pins and the selected card are kept
in the board's database per view, user and page (`chaos canvas state`). Layout is @dagrejs/dagre 3.1.5 (MIT) on the
server, pan and zoom @xyflow/system 1.0.2 (MIT, on d3-zoom) in the browser: the board's first pinned packages, which
`chaos update` installs with `bun install --frozen-lockfile`.
