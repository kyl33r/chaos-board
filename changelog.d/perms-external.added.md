**`chaos perms` gains an `[external]` section, enforced by a Claude Code hook.** The owner, at a terminal,
allows an exact command outside the board (`git`, `ssh` …) for at most 14 days; a write is scoped to one
repository by its identity, and a push also to one remote URL and one branch. `chaos perms hook` runs as a
PreToolUse hook: it allows only such a rule's command, checks deny rules on every part of a line (pipes,
`&&`, `sh -c`), journals each allow, ask and deny, and has no opinion on anything it can't read. A force push
is never allowed. `chaos perms list` shows both sections; `chaos perms migrate` prints the lines that move
Claude Code's own Bash rules over.
