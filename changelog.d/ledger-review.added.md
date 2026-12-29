**The Ledger has a Review mode, and every goal has its own Ledger.** Review (`/approvals?review=1#ledger`) shows the
rows agents wrote on their own that the owner hasn't reviewed, oldest first, as cards with Recommended and Chosen side
by side, a "differs from recommended" badge and filter, clickable evidence and attachments; a run folds under its start
row. OK, Question (a needs-you item linked to the row) and Reverse (a supersede with status reversed) each write the
owner's own ledger row, from the page or `chaos decide ok|question|reverse`; reviewed state and the "last reviewed, N new
since" cursor come from those rows. Keys j/k, o, q, r, A. Each goal on the Focus page gets the same Ledger, scoped to its
rows (linked, auto from evidence, by run, by project), with "N to review" on its header, Link to goal for an unlinked
row, and `chaos decide list --goal <id>`.
