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

## The sidebar (the owner, 2026-12-23)

Where the pages go is the `ui.nav_layout` setting, under Appearance in Settings: `top` (the default) puts
them as tabs across the top, and `sidebar` puts them in a sidebar on the left. The change applies at once.
Both show the same pages, badges and URLs, so switching changes no address. Each keeps its own order (see
**Order** below), and the number keys follow the layout in use. In the top bar the tabs are one flat row with
no section dividers, any tab can be dragged anywhere in it, and Settings stays the gear button.

The pages sit in sections:

| Section | Pages | URL |
|---|---|---|
| Approvals | Approvals | `/approvals` |
| Work | Goals, Board, Schedules | `/work/goals`, `/work/board`, `/work/schedules` |
| Fleet | Resources, Jobs, Spend | `/fleet/resources`, `/fleet/jobs`, `/fleet/spend` |
| System | Secrets, Settings | `/system/secrets`, `/system/settings` |
| Game | Map, while game mode is on | `/game/map` |

Machines is the old Compute page, and Spend the old Stats page. Approvals is the old Needs and Ledger pages in
one: its lanes are Decide, Review, Ledger and Grants, and it holds the denied tool calls and the allowlist too
(docs/permissions.md, "The Approvals page"). The old URLs (`/focus`, `/compute`, `/stats`, `/secrets`,
`/settings`, `/schedules`, `/map`, `/board`) redirect to the new ones with their query; `/needs` goes to
`/approvals`, `/system/ledger` to `/approvals#ledger`, and `/denied` and `/system/permissions` to
`/approvals#denied`. `/` stays the Board. The CLI is unchanged.

**Icons first.** The sidebar shows icons only by default, about 48 px wide. Hovering an icon, or tabbing to
it, shows a label beside it: the section and page, its number key, and the reason for any badge. The
`ui.nav_labels` setting (Appearance in Settings) switches to full names, about 220 px: every page shows its
name at all times, a long name wraps onto a second line rather than being cut off, and the section headings
show. `b`, or the » button at the bottom, switches between the two and saves the choice. In the wide view, a section heading folds its pages away, and a folded section shows the sum of its
pages' badges. When icons only, a section heading is a thin divider whose name shows as a tooltip.

**Badges.** Needs shows one count: what waits on you plus the denied calls awaiting a decision, red when a
denied call is high risk. Its tooltip gives the split.

**Number keys.** 1–9 follow the pages as shown: the top bar's tabs left to right, or the sidebar top to bottom.
In the built-in order Needs is 1, Goals 2, and so on (docs/keys.md lists every key). A hidden
page has no number, and the pages after it close up. Settings keeps `,` and Map keeps `M`. A key you set
yourself for a page in the keymap still wins over its position.

**Order.** Each layout keeps its own order, and saving one never changes the other.

- **Top bar.** One flat row. Drag any tab before or after any other tab; a bar on the tab's edge shows where
  it lands, and dragging near an end of the row scrolls it. Alt+Shift+↑ or ↓ moves the current tab one place
  left or right. Until you first drag a tab here, the row follows the sidebar's order read flat.
- **Sidebar.** Drag a page within its section, or drag a section by its heading. A page can't be dropped into
  another section: the sections group pages by what they are about, so a page dropped there says to move its
  whole section instead. Alt+Shift+↑ or ↓ moves the current page within its section, and Ctrl+Alt+Shift+↑ or
  ↓ moves its section.

A drag starts only after the pointer moves a few pixels with the button held, so a click opens the page and a
trackpad swipe scrolls the row. The order is the `ui.nav_order` setting
(`{ sections: [...], pages: { section: [...] }, top: [...] }`), so it survives a reload and a restart. **Reset
page order** in Settings, under the keymap, puts both layouts back to the built-in order.
A saved order is read safely: a section or page the board no longer has is ignored, and a new one is added in
its built-in place.

**Narrow windows.** Under 720 px the sidebar hides, and ☰ in the header opens it over the page, with names.

`public/keymap.js` owns the sections and the order logic (`SECTIONS`, `layout`, `moveInLayout`, `topOrder`, `dropInOrder`), and
`public/nav.js` the sidebar. `test/nav-order.test.ts` tests the order. `test/page-globals.test.ts` runs every
page script in one shared scope, so a script that would fail to load is caught.

## The filter bar (the owner, 2026-12-30)

The filter bar under the header shows only the filters the page takes, and a page that takes none (Fleet, Jobs,
Secrets, Settings, Map, a move, a map page) has no bar at all, so no row of greyed controls. The project scope row
follows the same rule. A filter set on another page stays set and applies again there; **clear all** clears every
page's.

A page declares what it takes once, in `filter/core.js`: `PAGES` lists the page's adapters (the rows it filters),
and each adapter lists its fields (`search`, `is`, `tags`, `pane`, `pstate`, `since`, `risk`, `project`).
`public/filterbar.js` draws exactly those fields and has no per-page code; `test/filter.test.ts` fails when a page in
`public/pages/` has no entry. The bar starts hidden in the page and is drawn when the router knows the page, before
the first paint, so it never appears or changes shape after it.

| Page | Takes |
|---|---|
| Board | text, status, tags, pane state, pane, time |
| Goals | text, status, tags, pane state, pane, time |
| Approvals | text, status, tags, pane state, pane, time, risk |
| Spend | status, tags, pane state, pane, time |
| Resources | tags, pane state, pane, time |
| Schedules | text, pane, time |
| Jobs | the project scope only |

## Page state (the owner, 2026-12-30)

Everything the owner arranges on a page by hand lives in the settings table, goes into the page the server serves,
and is edited through one client store. So the first paint already shows the saved arrangement, on a reload, a link
that opens a new page and a new window alike: nothing paints the built-in order first and jumps.

| What | Setting |
|---|---|
| The page order, per layout | `ui.nav_order` |
| Top bar or sidebar, icons or names | `ui.nav_layout`, `ui.nav_labels` |
| The sidebar's folded sections | `page.sidebar.folded` |
| Theme, density, font size, motion, glow | `ui.theme`, `ui.density`, `ui.font_scale`, `ui.reduced_motion`, `ui.glow` |
| Approvals: folded project groups, the self-grants filter | `page.approvals.folded`, `page.approvals.self_grants` |
| Approvals: which focuses' Next 3 are open | `page.next.open` |
| The Board's Schedules card: ours or all | `page.board.schedules` |
| Spend's grouping | `page.spend.by` |
| The machine Resources shows | `page.resources.machine` (the URL's `?m=` wins) |

**The seam.** The server writes every setting, the Board's cards and layouts (docs/board-layouts.md), the project
scope row's projects and game mode's HUD (its state and theme) into
`<script id="page-seed" type="application/json">` at the top of the page (`seedJson` in `server.ts`, `<` escaped),
and drops the body's `no-game` class when game mode is on. `public/uistate.js` reads it before any other script and
is the one store, `PageState`:

- `PageState.get(key)`, or `SETTINGS[key]` in the page scripts: the value, there from the first line of script.
- `PageState.set(key, value, { what })` and `PageState.update(key, fn, { what })`: the page shows the change at once
  and saves it through `settings.set`, one save at a time per key. A refused save puts the old value back and
  toasts "couldn't save <what>: <why>". `PageState.reset(key)` puts the default back.
- One event, `settingschange` (`detail.keys`), for every change, made on the page or read by `loadSettings()` (a
  restore, an import, a reset-all); it fires only when a value really changed.

**A new piece of page state** is one line in `settings.ts` (`page.<page>.<what>`, group `page`, `display: true`):
read it with `SETTINGS[key]`, write it with `PageState.set`, and redraw on `settingschange`. It needs no storage,
seeding or save code of its own. The page's HTML is never cached, so the next page served after a save carries it.

The page state that browsers kept in `localStorage` before (the sidebar's folds, the Approvals folds and filter, the
Next 3 folds, the Schedules card, Spend's grouping, the Resources machine) is adopted once, where the setting is still
its default, and the browser's copy is dropped; the old appearance and theme mirrors are dropped too.

**Not here, on purpose.** The Board's card layout keeps its own tables, with history, undo and presets per breakpoint
(docs/board-layouts.md), and the maps keep `canvas_state` (docs/canvas.md); the page carries the card layout too, so
the Board's grid is also final at first paint, and a map draws its pins from its first answer. Items' order is board
data (`item.move`), not page state. The filter and the project scope stay in the URL and this browser
(docs/projects.md), and a browser without a server identity keeps its card layout locally.

`scripts/first-paint-e2e.ts` checks it in a real browser: each load's shell (the tabs in order, the layout, the folds,
the theme, game mode, the Board's grid) is drawn once; `--url <board>` checks a running board read-only.
`test/page-state.test.ts` tests the served seed and the store.

## The header (the owner, 2026-12-23)

The header holds only three things: the page tabs (in the top layout), the Settings button, and the
"updated" clock with its dot. Two buttons join the gear when they apply: the Board's Customize pen on its left (on
the Board page), and game mode's off button on its right (while game mode is on; Settings → Misc turns it back on). Everything else it used to hold lives in Settings:

| Was in the header | Now | Key |
|---|---|---|
| Open this view in a new window | Settings → Window. From Settings it opens the page you were on before. | `W` |
| Theme picker | Settings → Appearance (the same swatches) | Shift+T cycles |
| Keyboard shortcuts | Settings → Help, with the start guide and the agent guide | `?` |
| Search (⌘K) | Removed | – |

**Search is gone from the page.** The palette, its button and its keys (`/`, Ctrl+K, ⌘K) and the
`/api/index` route it read are removed. `chaos search` (and `board_search` over MCP) still searches from the
command line. The shared search grammar (`public/search-core.js`) stays, because the board's sort, the tag
pickers and the CLI use it.

**The tabs stay on one row.** When they don't fit, the row scrolls sideways: two-finger swipe, a mouse wheel,
or dragging a tab near an end. A fade and a small arrow appear only on a side where more tabs are hidden. The
scrollbar is hidden, and a long name is cut off with an ellipsis rather than
wrapping. The current tab is brought into view on load, on a number-key jump and when it gets keyboard focus.
Settings and the clock sit outside the row, so they never scroll away. Narrow windows behave the same way; the
☰ button appears only with the sidebar layout.

## Settings → Cleanup (the owner, 2026-12-23)

Settings has a **Cleanup** section (`#set-cleanup`) for the requests that only the owner applies:

- **Requests waiting on you.** Each pending storage clean request (an agent's `chaos storage clean request`)
  and focus close request (`chaos focus close request`): what it does, who asked, when, why, and the exact
  line to type, with Copy and a Review link (Machines → Storage, or the Focus page's close preview). For
  example `chaos storage clean --request 3 --apply`. An expired request says to review it again first. The
  same requests show on Approvals with an Apply button.
- **Disk.** One line per machine: free space, its share of the disk, and the time to full when the disk is
  filling. A machine below `storage.warn_pct` is red. The link goes to Machines → Storage, which has the
  volumes, the biggest folders and the suggested removals.

`chaos cleanup` (`cleanup` over MCP) prints the same, read-only. `cleanup.ts` builds it from
`focus-close.ts` and `storage-clean.ts`.
