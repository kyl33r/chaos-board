# Board cards and layouts

The Board page is stateless: which cards it shows comes from the `cards` rows in the board's database, and where each
sits comes from the viewer's layout, also in the database. The page draws what those rows say. Every card is one
container on a grid that the viewer can move, resize and hide.

## The cards

| Card | Kind | One per |
| --- | --- | --- |
| Compute, Your moves, Running now, Goals, Spend, Schedules, Review, Health, Panes | the built-in kind of the same name | board (seeded once) |
| a table card | `table` | unparked table, and the Inbox (kept in step: a new table gets one, a parked table's card is set aside and comes back with it) |
| anything an agent or the owner adds | `query`, `metric`, `note`, `link`, `canvas` | `chaos card add` |

A card row holds its key, kind, title, source (what a generic card reads), display (rows, columns, template, a note's
text), link (the view it opens), its default place and size on the 12-column grid, the smallest and largest size it
reads well at, who sees it (`all`, `owner` or `pane:<name>`), and who added it. `chaos card kinds` lists every kind
with its params, default size, min and max.

### The generic kinds

| Kind | Shows | Takes |
| --- | --- | --- |
| `query` | a headline count and the top N rows | `--source` `items <search filter>`, `ledger <link:N goal:N status:"in progress" kind:x project:x actor:x since:24h words>`, `runs [running\|stale\|done\|failed\|all]` or `asks`; `--rows N` |
| `metric` | one number | `--source` `count <a query source>`, `spend 24h\|7d` or `tokens 24h\|7d` |
| `note` | markdown | `--text` |
| `link` | a pinned page or view | `--link /path`, `--text` (one line) |
| `canvas` | a board page or view, embedded | `--link /path` (a canvas view, a ledger view) |

A source is checked when the card is added, so a bad filter fails at the CLI, not on the page. The page reads every
query and metric card's data in one request (`GET /api/cards/data`) once a minute.

## From the CLI (agents too)

Every command takes `--json`. `--key` makes `card add` idempotent: the same call again changes nothing, a changed
call updates the card, and a removed card's key brings it back.

```sh
chaos card kinds
chaos card add query --title "Release fixes" --source 'ledger link:12 status:"in progress"' --key track:release-fixes --size 6x5 --goal 12
chaos card add metric --title "In flight" --source 'count ledger status:"in progress"'
chaos card add note --title "Read me" --text "**Freeze** on Friday" --for owner
chaos card add link --title "Ledger" --link /approvals#ledger
chaos card list [--all] | show <card> | edit <card> --rows 3 | rm <card>
chaos card move <card> --before <card>      # it takes that card's place; the rest make room
chaos card move <card> --to 0,0             # x,y in grid cells
chaos card resize <card> 6x5
chaos card hide <card> | unhide <card>      # --breakpoint phone|laptop|desktop (default desktop)
```

Rules:

- **Agents may add cards.** Each add, change and removal is a ledger row of kind `card`, attributed to the caller,
  on the basis `agent judgment` for an agent (the owner's word for the owner), with `--recommended`, `--basis` and
  `--goal` (the item the row links to) when given. The owner reviews them on the Ledger like any agent's rows.
- **A card is removed by the owner or by whoever added it.** Another agent can hide it in its own layout, not remove
  it. A built-in card is never removed; anyone can hide it. A built-in card's title and default size are the owner's.
- **move, resize, hide and unhide edit the caller's own layout**, and each is a ledger row too.
- **An agent tracking a multi-hour piece of work** may add a `query` card for it under a stable `--key`, and removes
  it when the work is done (`chaos card rm <key>`).

## On the page

**Customize** (the pen button left of the ⚙ in the top bar, or the key `e`; off by default, so a click never drags
by accident) makes the cards movable; the pen stays pressed while you customize:

| To | Mouse | Keyboard (a card focused) |
| --- | --- | --- |
| Move | drag the card | arrows |
| Resize | drag an edge or a corner | Shift + arrows |
| Hide | × on its tag | H, Delete or Backspace |
| Add back | `+ name` in the Cards row | Tab to it, Enter |

Every change saves itself (see Autosave): the bar says `saving…`, then `saved ✓` (fading out), or `not saved,
retrying in N s` until it lands. **Done** (or the pen, or `e`) ends Customize. While customizing, a click
arranges a card instead of opening its view. A resize stops at the card's min and max.

The bar also holds **Undo** (the last change; again to keep going back), **History** (the last 15 versions of this
breakpoint; click one to put it back), **Reset to default** (this breakpoint back to the cards' default places; Undo
brings yours back) and the presets: switch every breakpoint to a saved preset, **Save as preset**, **Share preset**.

A card added from the CLI shows up within 30 seconds, without a reload.

## Breakpoints

| Breakpoint | Width | Grid |
| --- | --- | --- |
| desktop | 1440 px and wider | 12 columns |
| laptop | 720 to 1439 px | 12 columns |
| phone | under 720 px | 1 column; its default is the viewer's desktop layout in reading order |

Each keeps its own layout. Crossing one (resizing the window) redraws with that breakpoint's layout.

## How a layout is stored

A layout is placed cards `{id, x, y, w, h, hidden, settings}` (rows are 28 px). What is stored is only its diff from
the cards' default places, so:

- a card added later appears in its default place in every saved layout;
- a removed card drops out of every layout;
- Reset to default is deleting the diff.

Places are packed the way the grid packs them (no overlaps; every card moved up as far as it goes; the cards the viewer
placed keep their spot first), so `chaos layout show` and the page agree. Every write is checked and normalised: known
cards only, whole numbers, sizes clamped to the card's min and max and the grid, a field equal to the default dropped.

| Table | Holds |
| --- | --- |
| `cards` | every card (soft-removed rows keep their key) |
| `layouts` | the current diff per user and breakpoint (no row = the default) |
| `layout_versions` | every save, reset, undo, restore, preset switch and card move, the last 100 per user and breakpoint |
| `layout_presets` | named snapshots of a user's three breakpoints |
| `layout_preset_shares` | which preset is shared with whom |

Layout versions are their own table, not the ledger: a drag on the page is the viewer's display state. Card changes
from the CLI are ledger rows.

## Who writes a layout

A user writes only their own layout. The board page and the owner's terminal are the owner (`owner`); a pane is
`pane:<name>`, also when an allow rule runs its command as the owner. A write that names another user is refused, so
is restoring another user's version. To give someone a layout, share a preset: it shows in their preset list, and
switching to it copies it into their own layout. Signed-in viewers will each be a user of their own; until then a
page with no identity from the server keeps its layout in that browser (`localStorage`), without presets or history.

```sh
chaos layout list                                  # your breakpoints (custom or default) and presets
chaos layout show laptop --json                    # every card's place on that breakpoint
chaos layout save desktop --diff '{"goals":{"y":0},"panes":{"hidden":true}}'
chaos layout reset [phone]                         # one breakpoint, or all three
chaos layout history desktop
chaos layout undo desktop
chaos layout restore 42
chaos layout preset save "focus"
chaos layout preset use "focus" [--from owner]
chaos layout preset share "focus" pane:web-ui
chaos layout preset list | delete "focus"
```

HTTP: `GET /api/layouts` (the viewer's cards, breakpoints and presets), `PUT /api/layouts {breakpoint, placements |
diff}` (the page's autosave) and `GET /api/cards/data`. A preview (`CHAOS_PREVIEW=1`, docs/releasing.md) takes the
card and layout writes and nothing else: they touch only the tables above and the copy's ledger.

## Autosave

`public/autosave.js` is one small helper for any state a page arranges by hand and keeps on the server (the Board's
layout; map positions can use it too). `Autosave.create({save, delay, onState})` gives `queue(value)`: the page shows
the change at once (optimistic), only the latest value is kept, and it is saved after `delay` ms with no further
change, one save at a time. A save that fails (`save` throws or answers false) is tried again after 1, 3, 10, then
every 30 s, unless a newer change replaces it. `flush()` saves now (the page calls it before Undo, History and on
leaving); `Autosave.chip()` is the status line.

## The grid library

gridstack.js 14.1.1 (MIT, by Alain Dumesny), vendored byte for byte from the npm tarball into `public/vendor/`:
`gridstack-all.js` (99 KB, 27 KB gzipped) and `gridstack.min.css` (6 KB). The board has no dependencies to install and
no CDN at runtime, so it works offline. `public/vendor/vendor.json` records the version, licence, tarball and sizes;
`test/vendor.test.ts` holds each file's sha256 and checks them.

## Adding a built-in card kind

1. Add its entry to `KINDS` in `public/layout-core.js`: kind, title, summary, its default place and size, min and max.
   `cards.ts` seeds its row on the next read.
2. Add its builder to the registry in `render()` in `public/glance.js`. A builder that returns null (nothing to show
   now) leaves the card off the grid and out of the catalogue.

A card that needs no new code is a generic card: `chaos card add`.
