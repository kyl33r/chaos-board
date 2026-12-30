**See which cmux tabs are worth closing or merging.** `chaos panes audit` and a Panes section on the Fleet page
list every window, workspace and tab with its age, last activity, what runs there (an agent and its state, a
command), CPU and memory, the board pane, its last ledger row, a handoff note, a markdown tab's file, duplicates
and dead localhost links, and a close / merge / keep recommendation with its reason. `chaos panes close` and
`chaos panes merge` preview by default; `--apply` is the owner's, a running process needs `--force`, and every
change is its own ledger row. See docs/panes-audit.md.
