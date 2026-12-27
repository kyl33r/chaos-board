**A decision ledger records what was decided, on what basis, and what followed.** Each row holds the project,
kind, title, the recommended path, what was chosen, the basis (the owner's word, a grant he gave by name, a
standing grant, the default, an agent's judgment, or a step only he takes), the pane that recorded it, the status
and the evidence, linked to items and goals. Rows are append-only and hash-chained; a correction supersedes a row,
and only the owner reverses one or records a grant (its scope and exclusions). `board decide`, `board decisions`
(filter by project, kind, basis, status, actor, time; sort), `board decision <id>` and `board decide import <tsv>`
(checked first, idempotent). A Ledger page (System, key 9) has filter pills, search, sort, group by project and
counts per basis; rows pending the owner join Needs and Next 3.
