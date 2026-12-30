# Panes audit

`chaos panes audit` and the Panes section of the Fleet page (`/fleet`, under the agents) show every cmux window,
workspace and tab with the facts that decide whether to close it, merge it or keep it, and one recommendation
with its reason per tab and per workspace. Reading is free; closing and merging are the owner's.

## Per tab

| Fact | Where it comes from |
|---|---|
| kind, title | `cmux tree`: terminal, markdown or browser |
| age | the first time the board saw the surface (the pane sync records every surface; a spawned pane counts from its spawn) |
| last activity | the agent's last turn (the board's pane tracking), the tty's last output (its modification time; screens are never read), a markdown file's last change |
| what runs | a Claude session the board tracks and its state (working, waiting on you, idle, usage limit, exited); else cmux's agent status tag (Claude, Codex, …); else the foreground program (a long-running command) or a shell prompt |
| CPU, memory | `cmux top` for the surface's processes (a browser tab: its web content process) |
| board pane | the pane name, its table and project |
| ledger | the pane's newest ledger row, and whether a run of it is still in progress |
| handoff | a note for the pane in `panes.handoff_dir`: `<pane>.md`, `<pane>-<anything>.md` or `<anything>-<pane>.md` |
| file | a markdown tab's file path (from cmux's saved session, `panes.cmux_state_file`; only that path is read) and whether it still exists |
| link | a browser tab's URL; for a localhost URL, whether anything listens on its port |
| duplicate | the same file or URL open in another tab (the one seen first stays) |

A fact that can't be read is shown as unknown (`–` or `?`), never guessed. Without `cmux top`, CPU, memory and
what runs are unknown, and every terminal counts as running a process.

## Recommendations

A tab:

- **keep** the caller's own pane and the master pane, always.
- **keep** an agent that is working, waiting on you or out of usage.
- **close** a markdown tab whose file is gone, a localhost link nothing listens on, and a duplicate.
- **keep** a tab whose pane has a ledger run in progress, or with activity in the last `panes.audit_idle_hours`
  hours (default 12), or running a command.
- **close** a terminal where the board saw an agent start (a tracked Claude session, or `chaos spawn`), once that
  agent is idle or exited, its ledger run finished, and it has been idle longer than `panes.audit_idle_hours`.
- **keep** everything else, with the reason: a terminal the board never saw an agent start, a doc that is still
  there, a page that is up.

A workspace:

- **close** when every tab in it closes.
- **merge** when it has at most `panes.audit_merge_max_tabs` tabs (default 3) and shares a project (its panes'
  board project) or, failing that, a label prefix (the first word of its title, three letters or more) with
  another workspace; the target is the biggest of them, which says "merge target for …". A workspace holding
  your own pane or the master pane is never merged.
- **keep** otherwise, with what keeps it (working, waiting, how many tabs close).

## Closing and merging

```sh
chaos panes audit                        # the table; --json for the data; --rec close|merge|keep narrows it
chaos panes close                        # preview: every close the audit recommends, with the cmux command
chaos panes close <surface|workspace>…   # preview for the ids named (ids from chaos panes audit --json)
chaos panes close … --apply              # the owner: run it
chaos panes close … --apply --force      # the owner: also where a process runs (an agent or a command)
chaos panes merge                        # preview: every merge the audit recommends
chaos panes merge <workspace> --into <workspace> --apply
```

- Nothing changes without `--apply`, and only the owner applies (an agent, or a command run as the owner through
  an allow rule, is refused; `panes close` and `panes merge` are an A5 gate in audit mode).
- Closing a tab where a process runs (an agent session, a command) needs `--force`. On the Fleet page the owner
  types `force` to confirm. Your own pane is never closed; the master pane needs `--force`.
- Every cmux call that succeeded is its own ledger row (kind `panes`, basis owner-only), with the command and
  the recommendation it followed. A refused call is reported in the output and not logged.
- A merge moves each tab with `cmux move-surface` into the target workspace; a workspace the merge emptied is
  closed (and that close is a row too).
- On the Fleet page, Close and Merge preview first and then ask to confirm; the result's first line shows as a
  toast and the section refreshes.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `panes.audit_idle_hours` | 12 | a finished agent tab idle this long is recommended for closing |
| `panes.audit_merge_max_tabs` | 3 | a workspace with at most this many tabs can be merged |
| `panes.cmux_state_file` | `~/Library/Application Support/cmux/session-com.cmuxterm.app.json` | cmux's saved session, read for markdown file paths only |
| `panes.handoff_dir` | empty | the folder of handoff notes |
