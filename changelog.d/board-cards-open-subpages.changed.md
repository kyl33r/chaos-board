**A card on the Board opens its page, and a row in it opens that item there.** Compute opens Resources and a machine
chip that machine on Resources (then its cleanup page); Your moves opens Focus `#moves` and a move its page; Running now
opens Jobs; Goals opens Focus and a goal or step its place there; Spend opens Spend and an item its row; Schedules opens
Schedules and a schedule its row; Review opens Approvals `#review` and a self-grant its Ledger row; Health opens the
page that fixes its first problem; Panes opens Fleet `#panes` and a workspace its row. The card-only views at
`/work/board/<card>` are gone and their URLs redirect to those pages; db-row cards open their link, else where their
source reads from. One table, `public/card-routes.js`, says all of it (docs/board-glance.md, "The rule"). The Board tab
from a table, an item or a cleanup page opens the overview again, and the Review card's self-grants say what each
granted, from which pane and harness.
