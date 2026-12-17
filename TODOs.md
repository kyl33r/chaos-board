# TODOs

Upcoming work, in rough order. Not started unless marked.

## Next up

- **One work-item primitive.** Design in `docs/work-items.md`: one `WorkItem` with a kind registry, one lifecycle (open → claimed → done | dismissed | superseded), one append-only `item_events` ledger, sources as adapters, pages as view policies. Approved 2026-12-11 with the proposed defaults; building in its 5 steps.
- **Approval ledger and watch.** Every approval recorded; follow-through states (sent → acted → done, stalled); an Approvals tab.
- **Supersede.** `chaos item supersede <id>` replaces a changed request; request-history chain.
- **Trash and restore.** Built: ✗ deletes (Undo), a collapsed Deleted (N) section on Board and Needs You restores. Left: purge after N days.
- **Notifications.** 🔔 in the nav with a drop-down; `chaos notify`; Claude Code hook scripts; pull from pane, job and PR transitions.
- **Fresh-database race.** Two CLI processes creating a brand-new database at once can both run a column migration (`duplicate column name`). Run `open()`'s schema setup under one write lock. Existing databases are fine (`test/concurrency.test.ts`).
- **Keyboard multi-select.** `x`, shift+j/k, ⌘a, `a` approve, `esc`.
- **Adapters.** Harness (Claude Code, Codex, opencode) and terminal (cmux, tmux) seams with a conformance suite and fake adapters.
- **Denial patterns.** `chaos denials patterns` plus a skill that suggests general fixes without overfitting.

## Backlog

- **Done vs ✓/✗.** Do rows need Done if they can be ticked (LGTM) or crossed (No)? Settle with the work-item lifecycle.
- **Item id sigil.** `#60` reads like a GitHub/GitLab issue or PR number. Give board items their own prefix (e.g. `&60`) in the UI, CLI, approval text and footer, accept both forms for a while, and show the id on every row.
- **Hidden behind a maximized pane.** Focus can land on a pane hidden behind a maximized one. Needs a zoom state and an unzoom command from the terminal; until then the board can't tell.
