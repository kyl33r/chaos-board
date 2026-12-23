# Multi-window and large screens (design)

Status: proposal, not built. Builds on the stateless base: every window reads the same SQLite state through the server.

## 1. Multi-window, one board

### Live sync (server-sent events)

- `GET /api/events` is an SSE stream. Every committed write emits `{seq, table_ids, item_ids, kind}`, published by `logEvent` (the one write path, so the UI, the CLI and agents all emit). Importer and pane syncs emit `panes` and `status` events.
- The CLI runs in another process, so it can't reach the server's in-memory subscribers. Instead the server polls `MAX(events.id)` every 500 ms and fans out the new rows. That covers every writer with no IPC, and the cost is one indexed query.
- Clients refetch `/api/state` on an event (debounced 100 ms) and drop the 2 s poll. The poll comes back as a fallback after 10 s with no heartbeat. The server sends `: ping` every 15 s.
- Op: `events.since <seq>` returns the same feed as JSON, for agents that want to wait (`chaos events --since 120 --wait 30`).

### Pop out

- A ↗ on a table header, a tag group header, the item drawer, each page, and a saved filter opens that view in a new window with its own URL:
  - `/board?table=Work&f=tag:x&sort=priority&view=columns` (a board scoped to one table);
  - `/item/42` (the drawer as a page);
  - `/compute`, `/stats`, `/health`, `/flow`.
- The URL holds the whole view state, so a popped-out window is just a bookmark.
- Op: `view.url {table?, filter?, sort?, group?, view?}` returns that URL (so agents can hand the owner a link).

### Linked windows (off by default)

- A BroadcastChannel `chaos-link`. Each window has a role: none, controller or detail.
- A controller broadcasts selection and filter changes. A detail window follows the selection, showing that item's drawer full-size. Other board windows follow the filter.
- The role is per window, kept in the URL (`&link=controller`) and in sessionStorage. It's toggled from the ⋯ menu in the nav.
- This is display state only, with no op: it never writes.

### Window layouts

- Table `layouts(name PRIMARY KEY, windows JSON, updated_at, updated_by)`. `windows` is `[{url, x?, y?, w?, h?}]`.
- Save: the UI collects its own URL plus any windows it opened (via `window.open` handles; sizes and positions only where the browser exposes them), or the owner types URLs.
- Ops: `layout.save {name, windows}`, `layout.list`, `layout.delete {name}`, `layout.open {name}`.
  - `layout.open` returns the URLs.
  - `chaos layout open <name> --go` opens them: inside cmux it opens browser panes (`cmux browser open <url>`); otherwise it runs the platform opener once per URL (macOS `open -na <browser> --args --new-window <url>`). Positions apply only where the browser honours them.
- Example: "Desk" = Board (list) + Flow + Compute.

## 2. Large screens (≥ 1600 px, ultrawide)

### Width

No max-width cap above 1600 px. `main` becomes a responsive grid. The board column and the side columns (panes, pinned drawer) share the width through `minmax()`; there are no fixed px widths. This rule is already enforced by the literals and responsive tests.

### Board views (per window, in the URL as `&view=`; the default comes from setting `board.view`)

- **list:** today's view.
- **columns:** kanban style. One column per table, or one per tag group when grouping by tag. Columns are `minmax(18rem, 1fr)` and scroll horizontally inside the board area, never the page. Dragging between columns is `item.move` (to another table) or `item.tag` (to another tag group: add the target tag, remove the source).
- **split:** the board list on the left and a pinned drawer on the right (`minmax(24rem, 36%)`). It stays open while j/k moves through items.
- Keys: `v` cycles list → columns → split, and `\` toggles the pinned drawer. Both go in the keymap, so they're rebindable.

### Dashboard page (`/dash`)

- A grid of panels in 12 columns. Panels can be resized and moved by drag, with a keyboard alternative (arrows plus Shift to resize).
- Panel types:
  - board list, with a filter;
  - needs-you queue;
  - running now;
  - flow mini-map;
  - compute tiles;
  - a stats sparkline;
  - health alerts.
- Each panel is a small view of an existing endpoint, so there is no new data path.
- Table `dashboards(name, panels JSON)`. Ops: `dash.save`, `dash.list`, `dash.get`.

### Density

- Setting `ui.density` (comfortable or compact) already exists; it adds a `[data-density]` CSS block.
- On wide screens in list view, a table's items flow into 2 or 3 columns (`columns: 28rem auto`) when the table is long and there is room. Order still reads top to bottom, then left to right.

## Tests

- Extend `scripts/responsive-check.sh` and `scripts/keys-e2e.ts` to 1920, 2560 and 3440 px. They keep the same assertions: no horizontal page overflow, and every title visible and at least a line tall. Each view gets its own run.
- SSE: a write from the CLI reaches an open `EventSource` within 1 s. Checked with a test server and a CLI write.
- Layout ops: save, list, open (dry run returns the URLs), delete, with CLI parity.
- Parity: every new control carries `data-op`, and every op is in the registry with a CLI form.

## Order of work

1. SSE live sync (the biggest win, and small).
2. Pop-out URLs and `view.url`.
3. Board views: split, then columns.
4. Layouts.
5. Linked windows.
6. Dashboard.

## Page tabs (the owner, 2026-12-23)

The page tabs in the nav can be reordered. Drag a tab to a new place, or press Alt+Shift+← or Alt+Shift+→ to
move the current page's tab one place. The order is saved in the `ui.nav_order` setting, so it survives a
reload and a restart. **Reset tab order** in Settings, under the keymap, goes back to the built-in order.

The number keys follow the tabs as they are shown: the first tab is 1, the second is 2, and so on up to 9. The
hint on each tab changes as soon as you drop it. A hidden tab has no number, and the tabs after it close up,
so N is always the count of tabs shown. Map (M) and Settings (,) keep their keys. A key you set yourself for a
page in the keymap still wins over its position.

A stored order is read safely: a page the board no longer has is ignored, and a page the order doesn't name
(a new one) is added at the end, in the built-in order. `public/keymap.js` owns this logic (`pageOrder`,
`movePage`), and `test/nav-order.test.ts` tests it.
