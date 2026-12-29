# Spawn: start an agent pane in one command

`chaos spawn` starts a new agent in its own worktree and session, gives it its brief, and registers it in the
fleet.

```sh
chaos spawn review-fix --repo app --brief ./brief.md [--model sonnet] [--window window:2] [--project atlas]
```

## What it does

1. Checks the name, the repo, the brief (a file under 100 KB, inside a brief root: below), the model and the
   worktree folder.
2. Checks that the agent CLI trusts the folder. A session in an untrusted folder stops at the CLI's trust
   prompt and waits for a person, so spawn refuses instead. Nothing is created before this check passes.
3. `git fetch origin`, then `git worktree add -b feat/<name> <root>/<name> <base>`. The base is origin's HEAD
   unless `--base` names one; `--branch` overrides the branch.
4. Starts a session there: a new cmux workspace named `<name>`, running `spawn.command`, with `OM_PANE=<name>`
   so the board knows the pane by that name. If the session doesn't start, the worktree and branch it made are
   removed again.
5. Waits up to 90 seconds for the CLI to show its prompt (`spawn.ready_pattern` on its screen), then pastes the
   brief and submits it. If the prompt never shows, the session stays up and the result prints the paste line.
6. Registers the pane (the Fleet page shows it), tags it with `--project`, and records the repo, worktree,
   branch, brief path and session in `chaos spawn list`.
7. Writes a ledger row: kind `panes`, basis `--basis` (default `judgment`), the brief path as evidence.

## Setup, once

| Setting | What it is |
| --- | --- |
| `spawn.worktrees_root` | The folder worktrees go in. Required. |
| `spawn.command` | The agent CLI to start; `{model}` is filled in. Default `claude --model {model}`. |
| `spawn.model` | The model without `--model`. Default `opus`. |
| `spawn.repos` | Short names for checkouts: `{"app": "~/src/app"}`, so `--repo app` works. |
| `spawn.ready_pattern` | A regex the screen matches when the CLI reads input. Default `for shortcuts`. |
| `spawn.trust_file` | The agent CLI's config with its trusted folders. Default `~/.claude.json`. |
| `spawn.brief_roots` | The folders a brief may come from. Empty (the default) means the board's data folder (`data.dir`) and the user's cache folder (`$XDG_CACHE_HOME`, else `~/.cache`). |
| `spawn.provider` | Where sessions start. `cmux` for now. |

**Trust the root once.** Open the agent CLI in `spawn.worktrees_root` yourself and accept its trust prompt.
Claude Code records that in its config (`projects[<folder>].hasTrustDialogAccepted`), and a folder under a
trusted folder is trusted. Spawn reads only that flag. It never accepts a trust prompt for you.

## Who can run it

`spawn` is its own gate class in audit mode (docs/permissions.md): an agent needs an exact allow rule from the
owner. In explicit mode, as for every command, the owner's rules decide and spawn's own checks apply; add a deny
or ask rule for `spawn` there if agents shouldn't start panes. `spawn list` is a read.

The brief is pasted into the new session as is, so spawn reads it only from a brief root (`spawn.brief_roots`): a
path anywhere else is refused before anything is created, and a symlink is followed first, so a link inside a root
to a file outside it is refused too. Keep secrets out of briefs, as from any prompt.

## Providers

A session provider starts a session, says when the CLI is ready, and pastes text. cmux is the first:
`cmux new-workspace --cwd … --command … --env OM_PANE=…`, `cmux read-screen`, `cmux paste --submit`. Another
terminal or a cloud runner is a second implementation of the same three calls (`SessionProvider` in `spawn.ts`).

## Commands

```
chaos spawn <name> --repo R --brief FILE [--model M] [--window W] [--project P] [--branch B] [--base REF] [--basis …]
chaos spawn list
```
