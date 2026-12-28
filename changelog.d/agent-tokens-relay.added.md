**Agent tokens and approvals relayed by the master.** `chaos token mint` issues a pane its board token; approval
requests, checks, `ops run` and `decide` name the caller by it, and a caller without one is an unknown agent.
`chaos approval relay` lets the master, by its token only, write a single-use approval quoting the owner's
words; it shows in Approvals → Grants with the quote. See docs/owner-approvals.md.
