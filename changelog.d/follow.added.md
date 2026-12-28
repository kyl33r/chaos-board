**Items follow the PR, MR or fleetq job they link.** `chaos follow poll` closes an item when its PR or MR merges,
reports green or failed checks once per head, and reports a finished job (a run item closes). Nothing polls
until the owner lists the providers in `follow.providers`; each poller keeps its own clock, reads GitHub's budget
first and backs off on a rate limit. Needs-you items get a report, never a close (docs/follow.md).
