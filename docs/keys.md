# Keys

Generated from `public/keymap.js` by `bun scripts/keys-doc.ts`; do not edit by hand. These are the built-in
keys. Change any of them in Settings → Keyboard shortcuts (presets, or click a key and press the new one);
`?` on any page shows the keys in use.

The page keys 1–9 follow the order on screen: the top bar's tabs left to right, or the sidebar top to
bottom (docs/layout.md, "Order"). The numbers below are the built-in order.

## Pages

| Key | Action | What it does |
|---|---|---|
| `1` | `page.approvals` | Approvals: decide, review, the ledger and the grants |
| `2` | `page.goals` | Goals |
| `3` | `page.board` | Board |
| `4` | `page.schedules` | Schedules |
| `5` | `page.fleet` | Fleet: every agent, its item, jobs and last report |
| `6` | `page.compute` | Resources |
| `7` | `page.jobs` | Jobs: fleetq jobs and runs across machines |
| `8` | `page.stats` | Spend |
| `9` | `page.secrets` | Secrets |
| `M` | `page.map` | Map: game mode's map, quests and character (game mode on) |
| `P` | `scope.pick` | project scope: then 0 all, 1-9 or a project's first letter |
| `,` | `page.settings` | Settings |
| `Alt-Shift-↑` | `nav.up` | move this page up (left in the top bar, up in its sidebar section; the number keys follow) |
| `Alt-Shift-↓` | `nav.down` | move this page down (right in the top bar, down in its sidebar section; the number keys follow) |
| `Ctrl-Alt-Shift-↑` | `nav.section_up` | move this page's sidebar section up |
| `Ctrl-Alt-Shift-↓` | `nav.section_down` | move this page's sidebar section down |
| `b` | `nav.toggle` | sidebar: icons only, or icons and names |
| `T` | `theme.cycle` | next theme |
| `G` | `game.toggle` | game mode on / off: XP, streaks and confetti for closing items |
| `Ctrl-j` | `jump.palette` | jump to: a group, item or section on this page, or another page (type, ↑ ↓, Enter) |
| `?` | `help` | this help (also Settings → Help) |
| `W` | `view.popout` | open this view in a new window (also Settings → Window) |
| `g` | `go.mode` | go mode: then a key below (Groups, Pages); Esc cancels |

## Move

| Key | Action | What it does |
|---|---|---|
| `Esc` | `close` | close the drawer or help; clear the filter |
| `j` | `row.next` | next row |
| `↓` | `row.next.alt` | next row (second key) |
| `k` | `row.prev` | previous row |
| `↑` | `row.prev.alt` | previous row (second key) |
| `J` | `table.next` | next table |
| `K` | `table.prev` | previous table |
| `Enter` | `item.details` | item details |

## Selected item

| Key | Action | What it does |
|---|---|---|
| `o` | `item.open` | open: its pane, doc or PR |
| `c` | `item.copy` | copy prompt |
| `a` | `item.ask` | ask master (pasted, not sent) |
| `p` | `item.pin` | pin / unpin |
| `#` | `item.tags` | tags: type to add or create |
| `d` | `item.done` | done |
| `m` | `item.move` | move to table N (then 1–9) |
| `n` | `item.new` | new item in this table |
| `{` | `item.up` | move up (Manual sort) |
| `}` | `item.down` | move down (Manual sort) |
| `Home` | `item.top` | move to top |
| `End` | `item.bottom` | move to bottom |

## Tables

| Key | Action | What it does |
|---|---|---|
| `s` | `sort.cycle` | cycle the sort |
| `[` | `table.rank_up` | rank the item's table up |
| `]` | `table.rank_down` | rank the item's table down |
| `z` | `table.park` | park its table; on a parked table, unpark |
| `t` | `table.new` | new table |
| `v` | `view.cycle` | cycle the view: list, columns, split |
| `\` | `drawer.pin` | pin the detail drawer (split view) |
| `f` | `board.filter` | filter the board (tag:a tag:b, tag:a,b, -tag:x) |
| `e` | `board.customize` | customize the Board: drag, resize and hide its cards (again to finish) |

## Go to

| Key | Action | What it does |
|---|---|---|
| `g 1` | `go.group1` | Focus: task group 1 |
| `g 2` | `go.group2` | Focus: task group 2 |
| `g 3` | `go.group3` | Focus: task group 3 |
| `g 4` | `go.group4` | Focus: task group 4 |
| `g 5` | `go.group5` | Focus: task group 5 |
| `g a` | `go.approvals` | Approvals |
| `g d` | `go.decide` | Approvals: Decide lane |
| `g v` | `go.review` | Approvals: Review lane |
| `g l` | `go.ledger` | Approvals: Ledger lane |
| `g G` | `go.grants` | Approvals: Grants lane |
| `g g` | `go.goals` | Focus |
| `g b` | `go.board` | Board |
| `g s` | `go.schedules` | Schedules |
| `g f` | `go.fleet` | Fleet |
| `g r` | `go.compute` | Resources |
| `g j` | `go.jobs` | Jobs |
| `g $` | `go.stats` | Spend |
| `g k` | `go.secrets` | Secrets |
| `g m` | `go.map` | Map (game mode on) |
| `g ,` | `go.settings` | Settings |
| `g t` | `tags.manage` | Tags: list, rename, merge, colour |
| `g p` | `go.project` | Project scope: then 0 all, 1-9 or a project's first letter |
