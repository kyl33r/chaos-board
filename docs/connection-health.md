# Connection health

Is the link from this machine to each of the others up, and when it dropped, why? The board probes every machine in
`compute.host_ssh` every 30 s, keeps the answers as a time series, and reads drops and their likely causes from it.
A laptop's sleep shows as a gap, never as an outage.

## Where it shows

| Surface | What |
| --- | --- |
| Resources (`/fleet/resources#connection`) | Per machine: a reachability strip (one cell a minute: green up, red down, amber some probes failed, hatched asleep or board off), the ssh connect time (solid line) and the tailscale ping time (dashed) on a log scale, relayed stretches shaded amber, each drop marked, and the drops table (start, end, length, likely cause, detail). Windows 6h, 24h (default), 7d, 14d (`?conn=7d`). `?m=<machine>` shows that machine only; this board's own machine shows every link from it. |
| Board, Health card | One row per machine with something to say: red `mini: unreachable for 6 min` while it is down (with `(laptop offline)` or `(relayed)` when that is the likely cause), amber `mini: 3 drops in 24 h, longest 4 min` otherwise. The row opens that machine's graph (`/fleet/resources?m=mini#connection`). |
| CLI | `chaos health connection [machine] [--since 24h]`: the line per machine now, each drop under it, and this machine's own line (network, sleep gaps). `--json` for the rows, periods and summary. |
| API | `GET /api/connection[?machine=&since=24h&graph=1&summary=1]` (`summary=1`: only each machine's line and counts, for the Health card). |
| Probe times | `connection` per machine, with its cadence, or `off` and why (docs/processes.md, "Probe times"). |

## The probe

Every `health.conn_probe_s` seconds (default 30), in one pass:

- **Each machine**: one short ssh running `true`, niced, with a fresh handshake (`ControlMaster=no`,
  `ControlPath=none`: a shared master that outlives a drop would hide it) and `BatchMode=yes`. The probe's own
  `ConnectTimeout` (`health.conn_timeout_s`, default 6) is put before `compute.host_probe`'s options, because ssh keeps
  the first value of an option. The row keeps whether it answered, the round time (connect, auth and `true`) and, when
  it failed, the error in a few words (connect timeout, connection reset, name not resolved, no route to host, auth
  refused).
- **The tailscale path**, at the same time: `tailscale ping -c 1` to the machine's tailscale name (its ssh `HostName`
  from `ssh -G`, or `health.conn_tailscale_names`), keeping the time and whether the pong came direct or through a relay
  (DERP, a peer relay). No tailscale, or a machine tailscale does not know: no ping, nothing counted.
- **This machine**: the default route, a ping of its gateway and of `health.conn_internet` (default `1.1.1.1`). No
  route, or neither answering, reads as "laptop offline".

Each answer is one row in `conn_samples`, with no unique key: an append-only series. Rows older than
`health.conn_raw_h` (24 h) are folded into 5-minute rows (probes, answered, mean times, relayed count, the most common
error); rows older than `health.conn_keep_d` (14 days) are deleted. A drop read from 5-minute rows is marked `~`
(its length is counted from the missed probes).

The loop follows the board's loop rules: it never stops itself. A pass that fails is logged once when it starts
failing and once when passes run again, and the next round runs on time. The setting is read every round: 0 records
the probe as off ("off: health.conn_probe_s = 0") and any other value turns it back on. A preview board
(`CHAOS_PREVIEW=1`) runs no probe.

## Reading the rows

A **drop** is a run of failed probes of one machine; it ends at the next probe that answered, or is still open. Its
likely cause:

| Cause | When |
| --- | --- |
| laptop offline | this machine had no network at the time (no default route, or neither the gateway nor the internet answered) |
| relayed | the tailscale path went through a relay during or right before the drop (UDP blocked, or a hard NAT on one side) |
| host unreachable | this machine was online and the other did not answer |

A **gap** is a stretch with none of this machine's own rows for more than three probe periods. A laptop's timers do
not fire while it sleeps, so a gap is the laptop asleep, or the board off when the row after it is a new board
process's first. Gaps are drawn hatched and listed apart; they never count as drops. Failed probes between two gaps
(a dark wake: the laptop woke for a moment without its network) are a **dark wake**, also not a drop.

A **relayed** stretch is two or more probes in a row whose tailscale ping came through a relay while ssh answered:
the link was up, but slower.

## Settings

| Key | Default | Meaning |
| --- | --- | --- |
| `health.conn_probe_s` | 30 | seconds between probes; 0 = no probe |
| `health.conn_timeout_s` | 6 | the probe's ssh ConnectTimeout |
| `health.conn_keep_d` | 14 | days of rows kept |
| `health.conn_raw_h` | 24 | hours rows are kept one per probe, before folding into 5-minute rows |
| `health.conn_tailscale` | `["tailscale"]` | the tailscale CLI; null = no tailscale ping |
| `health.conn_tailscale_names` | `{}` | machine → its tailscale name, when it differs from the ssh `HostName` |
| `health.conn_internet` | `1.1.1.1` | the address pinged to tell this machine's uplink from the far machine; empty = only the gateway |

Machine names come from `compute.host_ssh` (with `compute.host_probe` set); nothing about a network, a host or a
login is in the code.

## Code

`conn-health.ts` (the probe, the loop, retention, the CLI and the API), `public/conn-core.js` (the reading: gaps,
drops and causes, the strip, the SVG and the Health line; the server, the CLI and the page share it),
`public/connection.js` (the Resources section), `test/conn-health.test.ts` (a fake clock and a fake probe).
