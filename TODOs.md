# TODOs

Upcoming work, in rough order. Not started unless marked.

## Next up

- **One work-item primitive.** Design in `docs/work-items.md`: one `WorkItem` with a kind registry, one lifecycle (open → claimed → done | dismissed | superseded), one append-only `item_events` ledger, sources as adapters, pages as view policies. Waiting on the owner's go.
- **Approval ledger and watch.** Every approval recorded; follow-through states (sent → acted → done, stalled); an Approvals tab.
- **Supersede.** `chaos item supersede <id>` replaces a changed request; request-history chain.
- **Trash and restore.** Clear or delete any row, Undo, a Trash view, purge after N days.
- **Notifications.** 🔔 in the nav with a drop-down; `chaos notify`; Claude Code hook scripts; pull from pane, job and PR transitions.
- **Keyboard multi-select.** `x`, shift+j/k, ⌘a, `a` approve, `esc`.
- **Adapters.** Harness (Claude Code, Codex, opencode) and terminal (cmux, tmux) seams with a conformance suite and fake adapters.
- **Schedules page.** launchd, cron, systemd timers and CI schedules, read-only.
- **Denial patterns.** `chaos denials patterns` plus a skill that suggests general fixes without overfitting.

## Backlog

- **Reply box.** Submitting a typed reply (e.g. "no") does not reach the pane. Reproduce and fix.
- **Done vs ✓/✗.** Do rows need Done if they can be ticked (LGTM) or crossed (No)? Settle with the work-item lifecycle.
- **Item id sigil.** `#60` reads like a GitHub/GitLab issue or PR number. Give board items their own prefix (e.g. `&60`) in the UI, CLI, approval text and footer, accept both forms for a while, and show the id on every row.
- **Hidden behind a maximized pane.** Focus can land on a pane hidden behind a maximized one. Needs a zoom state and an unzoom command from the terminal; until then the board can't tell.
- **Merge Continue/Yes into LGTM.** Pending the owner's call.
