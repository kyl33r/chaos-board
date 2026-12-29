**Every background agent at work shows on the board: `chaos decide start` and `chaos decide finish`.** `decide start`
opens a ledger row in progress for the calling pane and its agent and prints its id; `decide finish <id> --status …`
supersedes it with how it ended and how long it ran. The Ledger lane of Approvals opens with an Active agents strip
(age, project, agent; stale after `ledger.active_stale_h` hours, default 6), the Focus page carries the count, and
`chaos decide list --active` lists them. The plain supersede path is unchanged (docs/decisions.md, "Agent activity").
