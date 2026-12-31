# Pane move: continue a running agent session on another machine

`chaos move` moves a running agent pane to another machine and continues the **same** session there: the same
session id, the same transcript, the same folder path and the same pane name. Work leaves a busy laptop without
losing the conversation. (A fresh session started from a handoff note is a different flow: docs/multi-device.md,
"Handoff".)

```sh
chaos move <pane> --to <machine> --dry-run    # checks and the plan; changes nothing
chaos move <pane> --to <machine>              # sends the pane its move brief; the board finishes once it is ready
chaos move status [<pane>] [--all]            # where each move is; the attach command and the Remote Control link
chaos move attach <pane>                      # this terminal joins the moved session
chaos move cancel <pane>                      # call it off before it switches
chaos move ready <pane>                       # the pane itself: "handoff written, stopped at a clean point"
```

`<machine>` is a name in `compute.host_ssh` (machine → ssh target). The Panes view has **Move to…** on each
pane's row: a dry run first, then you confirm.

## The steps

| Step | What happens | If it fails |
| --- | --- | --- |
| Checks | Read-only: below. `--dry-run` stops here | nothing changed |
| 1 Checkpoint | The board delivers a move brief to the pane: write the handoff note, finish or stop background work, commit work in progress locally, run `chaos move ready <pane>`, then stop. The move waits for the ready mark and an idle pane | it waits; `chaos move cancel` calls it off and tells the pane |
| 2 Sync | A git bundle of the commits the target lacks, a binary patch of the uncommitted changes and a tar of the untracked files land in a worktree at the same path there; its digest must match this one. Then the transcript and its sidecar folder go into the same project folder under the target's `~/.claude/projects/` | the worktree this step made is removed; the laptop's is never touched |
| 3 Start | The machine's session host starts `cd <path> && claude --resume <id> --name <pane> --remote-control <pane>` | the target session is stopped |
| 4 Verify | The session shows up idle in the target's session file, then answers the move notice. Its Remote Control link is read from that file | the target session is stopped; the source pane is **not** closed |
| 5 Switch | If this machine's transcript changed since the sync, it stops (as above). Otherwise a cmux tab opens beside the old one, titled with the pane name and running the attach command; the pane's board row points at it; the old tab closes | the old tab closes only after the new one opens |

Each step writes a ledger row (kind `panes`, "part of D<n>" for the move's own row). Rerunning `chaos move`
picks up where it stopped. Nothing pushes to a remote: the bundle and patch carry the worktree.

## Checks

A move is refused, with nothing changed, when:

- the caller isn't the owner or the master, the pane is the master pane, or a pane tries to move itself;
- the pane isn't live here, has no transcript here, or isn't in a git worktree;
- the machine doesn't answer, or Claude Code isn't installed there, or isn't logged in there. The login is
  checked inside the session host, where the session will run. The board never copies or reads a login: log in on
  that machine yourself;
- the session host isn't installed there, or the clone isn't at the same path;
- the path there is taken by other work, or can't be made (a machine whose home differs, for example);
- the folder isn't trusted by Claude Code there (open `claude` once in the parent folder and accept the prompt);
- a background shell runs in the pane, or a fleetq job labelled `pane=<name>` runs. Only the owner's `--force`
  passes this one.

The target's own Claude Code settings and permissions apply. The board never copies or edits a settings file, and
the source's launch flags aren't carried over (the dry run lists their names). Background shells and subagents
live in the source process and can't move: that's why the move waits for them.

## Session hosts

The move, delivery and attach run through one small interface (`session-hosts.ts`): `start`, `attachCommand`,
`send`, `alive`, `tail`, `stop`, and `inContext` for the login check. The setting `machines.session_host` picks
one per machine (`{"<machine>": "tmux"}`; unlisted machines use tmux).

| Host | attach | send (briefs, Approve) | alive | tail | Missing |
| --- | --- | --- | --- | --- | --- |
| tmux (built) | `tmux attach -t` | `load-buffer`, `paste-buffer -p`, `send-keys Enter` | `has-session` | `capture-pane -p` | nothing |
| zellij | `zellij attach` | `zellij action write-chars` | `list-sessions` | `dump-screen` | sends to the focused pane only |
| GNU screen | `screen -r` | `-X stuff` | `-ls` | `-X hardcopy` | no bracketed paste for multi-line text |
| dtach, abduco | `dtach -a`, `abduco -a` | `dtach -p`; abduco none | the socket | none | scrollback and tail |
| shpool | `shpool attach` | none | `shpool list` | none | send and tail |
| The agent CLI's background service | `claude attach <id>` | none | `claude agents --json` | `claude logs <id>` | send |
| headless (a launchd or systemd unit with `--remote-control`) | Remote Control only | none | the unit | the unit's log | a terminal and send |

## Reaching a moved pane

| From | How |
| --- | --- |
| This machine | the cmux tab the move opened, or `chaos move attach <pane>` in any terminal |
| A phone | the Remote Control link (`https://claude.ai/code/session_…`), on the pane's Panes row and in `chaos move status`. It needs the machine awake and your account logged in there. Fallback: any SSH app over your private network, then the attach command |
| Another computer | ssh to the machine and run the attach command, or `chaos move attach` from a board |

The board's own pages stay on this machine's loopback. Reaching them from a phone is the owner's own setup
(docs/owner-approvals.md, "Reaching the board from the phone"); the move doesn't expose anything.

## After the move

- The pane keeps its name. The board reads its state from the machine's session file on each pane sync, so it
  isn't marked gone. Move briefs, Approve and queued replies reach it through the session host's `send`, with or
  without the tab. While a move is between its checkpoint and its switch, replies to the pane are refused, so the
  copy doesn't miss them.
- What doesn't follow it: the agent CLI's own messaging socket is local to a machine, so agent-to-agent messages
  to the pane stop (the board's delivery still works). The `chaos` CLI isn't on the other machine, so the pane
  reports through the master. Its agent token stays here.
- Rewind history (`file-history`) isn't copied: `/rewind` there can't undo edits made before the move.
- The laptop's worktree and transcript stay as they were; removing them is the owner's call.
