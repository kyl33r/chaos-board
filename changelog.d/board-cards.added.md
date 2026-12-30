**Every card on the Board is a row in the database, and agents add cards from the CLI.** The page is stateless: the
built-in cards (Compute, Your moves, Running now, Goals, Spend, Schedules, Review, Health, Panes) are seeded rows, a
card per table and the Inbox is kept in step, and each viewer's layout places them all on one grid, table cards
included. `chaos card add query|metric|note|link|canvas --title … [--source …] [--rows N] [--link /path] [--size WxH]
[--key K] [--for all|owner|pane:<name>]` adds a card with no code (idempotent under `--key`); `chaos card kinds`,
`list`, `show`, `edit`, `rm`, `move --before|--to`, `resize`, `hide`, `unhide`. Every card change is a ledger row of
kind `card`; a card is removed by the owner or by whoever added it. A query card shows a count and the top rows of
items, ledger rows, runs or asks; a metric card one number (docs/board-layouts.md).
