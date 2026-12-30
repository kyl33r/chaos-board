# Board layouts

Each viewer arranges the Board's widgets their own way. The layout is the viewer's display state: it changes what the
Board shows where, never what the board holds.

## On the page

**Customize** (the pen button left of the ⚙ in the top bar, on the Board page, or the key `e`; off by default) turns
the widgets into a grid; the pen stays pressed while you customize, and pressing it again (or `e`) finishes:

| To | Mouse | Keyboard (a widget focused) |
| --- | --- | --- |
| Move | drag the widget | arrows |
| Resize | drag an edge or a corner | Shift + arrows |
| Hide | × on its tag | H, Delete or Backspace |
| Add back | `+ name` in the Widgets row | Tab to it, Enter |

Every change saves itself: half a second after you let go, the layout is saved, and the bar says `saving…`, then
`saved ✓` (fading out), or `not saved, retrying in N s` until it lands. **Done** (or the pen, or `e`) ends
Customize. While customizing, a click arranges a card instead of opening its view. Each widget declares the smallest and largest size it reads well at; a resize stops there.

The bar also holds:

- **Reset to default**: back to the default preset for this breakpoint, at once (Undo brings it back).
- **Undo**: the last change; again to keep going back.
- **History**: the last 15 versions of this breakpoint, each with what made it; click one to put it back.
- **Presets**: switch every breakpoint to a saved preset; **Save as preset** names the current layouts; **Share
  preset** gives one to another user.

With the default layout and Customize off, the Board draws its own rows exactly as before (docs/board-glance.md).

## Breakpoints

| Breakpoint | Width | Grid |
| --- | --- | --- |
| desktop | 1440 px and wider | 12 columns |
| laptop | 720 to 1439 px | 12 columns |
| phone | under 720 px | 1 column; its default is the viewer's desktop layout in reading order |

Each keeps its own layout. Crossing one (resizing the window) redraws with that breakpoint's layout.

## How it is stored

A layout is placed widgets `{id, x, y, w, h, hidden, settings}` (rows are 28 px). What is stored is only its diff from
the built-in default preset (`public/layout-core.js`, the widget catalogue), so:

- a widget added to the Board later appears in its default place in every saved layout;
- a widget removed from the Board drops out of every layout;
- Reset to default is deleting the diff.

Every write is checked and normalised: known widgets only, whole numbers, sizes clamped to the widget's min and max and
the grid, and a field equal to the default is dropped. The server keeps no state: the rows are in the board's database.

| Table | Holds |
| --- | --- |
| `layouts` | the current diff per user and breakpoint (no row = the default) |
| `layout_versions` | every save, reset, undo, restore and preset switch, the last 100 per user and breakpoint |
| `layout_presets` | named snapshots of a user's three breakpoints |
| `layout_preset_shares` | which preset is shared with whom |

Versions are their own table, not the decision ledger: a layout is display state.

## Who writes

A user writes only their own layout. The board page and the owner's terminal are the owner (`owner`); a pane is
`pane:<name>`, also when an allow rule runs its command as the owner. A write that names another user is refused, so
is restoring another user's version. To give someone a layout, share a preset: it shows in their preset list, and
switching to it copies it into their own layout. Signed-in viewers will each be a user of their own; until then a
page with no identity from the server keeps its layout in that browser (`localStorage`), without presets or history.

## Commands

```sh
chaos layout list                                  # your breakpoints (custom or default) and presets
chaos layout show laptop --json                    # every widget's place on that breakpoint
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

HTTP: `GET /api/layouts` (the viewer's breakpoints, presets and the widget catalogue) and `PUT /api/layouts
{breakpoint, diff}`. A preview (`CHAOS_PREVIEW=1`, docs/releasing.md) takes the layout writes and nothing else: they
touch only the tables above.

## The grid library

gridstack.js 14.1.1 (MIT, by Alain Dumesny), vendored byte for byte from the npm tarball into `public/vendor/`:
`gridstack-all.js` (99 KB, 27 KB gzipped) and `gridstack.min.css` (6 KB). The board has no dependencies to install and
no CDN at runtime, so it works offline. `public/vendor/vendor.json` records the version, the tarball's integrity and
each file's sha256; `test/vendor.test.ts` checks them.

## Adding a widget

1. Add its entry to `WIDGETS` in `public/layout-core.js`: id, title, summary, its default place on the 12-column grid
   and its min and max size.
2. Add its builder to the registry in `render()` in `public/glance.js`. A builder that returns null (nothing to show
   now) leaves the widget off the grid and out of the catalogue.

## Autosave

`public/autosave.js` is one small helper for any state a page arranges by hand and keeps on the server (the Board's
layout; map positions can use it too). `Autosave.create({save, delay, onState})` gives `queue(value)`: the page shows
the change at once (optimistic), only the latest value is kept, and it is saved after `delay` ms with no further change,
one save at a time. A save that fails (`save` throws or answers false) is tried again after 1, 3, 10, then every 30 s,
unless a newer change replaces it. `flush()` saves now (the page calls it before Undo, History and on leaving);
`Autosave.chip()` is the status line.
