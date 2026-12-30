# Fleet

The Fleet page (`/fleet`, first in the Fleet section, key `5`) shows every agent on one screen, grouped by table.

| Column | What it shows |
|---|---|
| mark | `◆` waiting on you, `⏸` usage limit, `⏳` stale, `▶` running, `□` idle or paused |
| pane | the agent's pane |
| item | the item it claimed, else the open item it owns |
| jobs | its open executor jobs (by the job's `pane=` label) and the oldest wait |
| reported | the age of its newest event on the board |

An agent has one state, the one that most needs you first: waiting on you (or denied), usage limit, stale (a
run of its missed its heartbeat), running, then idle or paused. Exited panes are not listed.

On top: the plugin line (as on Jobs), the counts row, and the executor's queue strip. Until the owner grants
`jobs.read queues.read` (docs/plugins.md), the jobs column is empty and the queue strip is absent.

Under the agents, Devices lists the tailnet's devices from the tailscale plugin (docs/network.md): online or
not, OS, last seen, tags, node ID, and whether each may open the board (owner, viewer, this machine), with the
address the board is served at. Absent when tailscale isn't installed; the plugin line until it is granted.

`chaos fleet --json` returns the page's data; `chaos fleet --short` prints the plugin line, the counts row and
one line per agent.

Under the agents, the Panes section audits every cmux window, workspace and tab and recommends close, merge or
keep, with owner-only Close and Merge buttons (docs/panes-audit.md).
