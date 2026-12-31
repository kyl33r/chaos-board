**A running agent pane moves to another machine and carries on there: `chaos move <pane> --to <machine>`.**
The pane gets a move brief and says `chaos move ready`; the board then lands its worktree (a git bundle, the
uncommitted changes and untracked files) and its transcript at the same path there, resumes the same session under
the machine's session host (tmux first; `machines.session_host`) with Remote Control on, checks it answers, opens a
cmux tab attached to it, and only then closes the old tab. `--dry-run` checks and plans only; a session that doesn't
come up is stopped and the source pane kept. `chaos move status` shows the attach command and the Remote Control
link, `chaos move attach <pane>` joins it from any terminal, and the Panes view has **Move to…**. Briefs and Approve
still reach the pane by name (docs/pane-move.md).
