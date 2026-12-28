**Point the board at one thing from the CLI.** `chaos link <page>` prints the exact deep link (project scope,
filter, an item, an Approvals lane, a ledger row, an attachment, or any jump-palette target) and writes nothing.
`chaos view` sends the same view to your open tabs: a tab with **Follow agent views** on switches to it; every
other tab shows a banner with Go, and nothing moves. Every push is journaled (`chaos view log`); `chaos view
--clear` drops the highlight. See docs/views.md.
