**Agent tokens and approvals relayed by the master.** `chaos token mint` issues a pane its board token; approval
requests, checks, `ops run` and `decide` name the caller by it. A pane without one works as before, labelled
"unknown: no token" (the `agents.tokens` setting: warn by default, or enforce, or off). `--file` gives a running
pane its token with no restart.
`chaos approval relay` lets the master, by its token only, write a single-use approval quoting the owner's
words; it shows in Approvals → Grants with the quote. See docs/owner-approvals.md.
