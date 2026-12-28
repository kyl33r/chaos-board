**`chaos spawn` starts an agent pane in one command.** It makes a worktree under `spawn.worktrees_root`, starts
the agent CLI there in a new cmux workspace, pastes the brief once the CLI is ready, registers the pane in the
fleet with its project and brief, and writes a ledger row. A folder the agent CLI doesn't trust is refused before
anything is created (docs/spawn.md).
