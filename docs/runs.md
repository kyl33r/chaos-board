# Runs

The run record is one table of the work running on each machine, whatever started it: a pane's shell,
`nohup`, a launcher script, an eval, a subagent, or fleetq. The Compute page's counters read this table only.
fleetq is one source among several, not the thing being counted.

## A run

| Field | What |
| --- | --- |
| `id` | the run's number |
| `source` | `pane` (submitted by a pane or a launcher), `fleetq` (the fleetq adapter) or `process` (the process adapter) |
| `machine` | where it runs (default: this machine) |
| `pid` | optional. A pane run with a pid heartbeats itself while that pid is alive in the process view. |
| `label` | a short command summary, stored redacted the way the process view redacts a command line |
| `item`, `items`, `pane` | the board items it works for. `item` is the primary one, and `items` lists them all, primary first (stored as `item` plus an `also` column). `--item N --also M,K` sets them. Without `--item`, they're the items the pane claimed, or the open item it owns that changed last. |
| `started_at`, `last_beat`, `ended_at` | epoch seconds |
| `state` | `running`, `done`, `failed`, or `stale`: running with no heartbeat for `runs.stale_min` minutes (default 10). Stale is read, not stored, so a late beat brings a run back. |
| `exit_code`, `note` | how it ended. The note holds a cost or token count, for example. |

## Submitting

```sh
board run exec --item 12 -- bun run eval --cases all     # bin/board-run is the same
board run exec --item 165 --also 166,172 -- bun eval --all   # one run for three items; 165 is the primary
id=$(board run start --item 12 --machine mini --pid 4242 -- "eval all cases")
board run beat "$id"
board run end "$id" --state done --note "cost 1.20 USD"
board run list --json            # open runs, per-machine counters, untracked heavy processes
board run list --state all       # with the last week's ended runs
```

`board run exec` records the run, runs the command with its stdin, stdout, stderr and environment passed
through untouched, heartbeats it every minute, and ends it with the command's exit code (0 is done,
anything else failed). It exits with that code. It prints only the run's id and outcome, on stderr. It
never prints the command line, and it doesn't read the environment.

A launcher that can't run the CLI posts to the board's server on the same machine:

```sh
curl -s -X POST localhost:4798/api/runs/start -H "x-chaos-run-token: $(cat <data.dir>/run-token)" \
  -d '{"label":"eval all cases","item":12,"pane":"launcher-1","pid":4242}'
# then /api/runs/beat {"id":N} and /api/runs/end {"id":N,"state":"done","exit":0,"note":"…"}
```

The server makes `run-token` (mode 0600) in `data.dir` when it starts. A POST without it is refused (401).
`GET /api/runs` is the same as `board run list`.

## Adapters

Each runs after every pass of the process poller (`procs.poll_s`):

- **fleetq.** Each running fleetq job becomes a run with `source=fleetq`, keyed by the job id, its item
  taken from its `pane=` label. When a job leaves fleetq's running list, its run ends as done. This only
  happens on a pass where fleetq answered: when fleetq is down or absent, its runs go stale.
- **process.** A process with its own explicit or path tag (docs/processes.md) that has run for
  `runs.process_min_s` seconds becomes a run with `source=process`, keyed by machine, pid and start
  time. When the process is gone from a machine that answered, its run ends as done.
- **pane pids.** A pane run that named a `--pid` gets a heartbeat on every pass where that pid is alive.

Anyone can end a `pane` run. An adapter run ends when its source does, or when the owner ends it.

## Untracked heavy

A process at `runs.heavy_cpu`% CPU or more (default 80) for `runs.heavy_min` minutes or longer (default
60) counts as heavy. It is **untracked** when it has no tag, inherited or its own, and no open run covers
it or a parent. Untracked heavy processes are:

- warned about by `board procs` (a `warnings` list, not an error);
- listed at the top of PROCESSES.md;
- shown on the Compute page under Runs.

## The Compute page

The **Runs** section comes first. It shows:

- one figure per machine: runs running, stale, the longest-running one with its item, and heavy and
  untracked-heavy counts;
- the open runs, each with a chip per item (the primary solid), linking to the item;
- the untracked heavy processes.

`?item=12` shows the runs that carry item 12, primary or not. Each fleetq host card shows **Runs** from the
record and **fleetq slots** separately, labelled as the fleetq adapter's own figure. Board rows show **▶ N runs**,
linking to the Compute page for that item.

## For a pane brief

> Anything you start that runs longer than a few minutes goes on the board's run record, however you
> start it: `board run exec --item <your item> -- <command>`. If something else launches it, record it with
> `board run start --item <id> --machine <host> --pid <pid> -- "<label>"`, beat it with
> `board run beat <id>`, and end it with `board run end <id> --state done|failed --note "<cost or tokens>"`.
> Never put a secret in a label.

## Tests

`test/runs.test.ts` covers:

- the lifecycle, stale detection and label redaction;
- each adapter, and the scope of its endings;
- heavy and untracked processes;
- counters with no fleetq on PATH;
- the launcher token;
- the wrapper.

`scripts/runs-e2e.ts` drives the Compute page and the Board in a real browser, against a server that has
no fleetq.

## The Jobs page (the owner, 2026-12-23)

Jobs (Fleet, `/fleet/jobs`, key 6 in the built-in order) is every unit of work across machines in one table: fleetq's jobs, and
the board's runs that didn't go through fleetq (a pane's run, a long process). It shows running and queued
work, then the last 24 hours of finished work, newest first, up to 300 rows. Each row gives:

- the state, and whether it is a fleetq job, a fleetq probe, or a board run;
- what ran: the repository and check, or its labels;
- the machine, the owner pane (from the job's `pane=` label, else the run's pane) and the board items (from
  the run record);
- the queue, how long it waited, when it started and how long it took;
- CPU as average cores, peak memory, the exit code, and the main disk's change over the run;
- when it didn't succeed, why, in plain words: "exited 1", "hit its 30 min limit", "stalled: no progress, so
  fleetq stopped it", "cancelled on request", "killed by signal 9", "couldn't start during setup: …". The stage
  shows where fleetq names it;
- `fleetq logs <id>` and `fleetq result <id>`, to copy.

Above the table, a queue strip shows each fleetq queue's waiting and running jobs and its oldest wait, and
says when fleetq's admission or dispatch is closed. Pills filter by state (running, queued, failed, done) and
class (jobs, probes), and two lists filter by machine and pane. All the filters are in the URL, for example
`/fleet/jobs?state=failed&host=emu`. Below the table, the "not via fleetq" group lists heavy work that skipped
fleetq, each with the line that resubmits it.

The board reads fleetq only through its CLI's JSON (`fleetq jobs --all --json`, `fleetq queues --json`),
at most every 15 s while the page is open. It never calls anything that changes fleetq. When fleetq is down,
not installed, or its daemon times out, the page keeps the last good read and says how old it is. `chaos jobs`
(MCP `jobs`) answers the same from the command line. fleetq's workspaces stay on the Machines page's Storage
pill.

## The jobs rollup (Spend page)

Spend (`/fleet/spend`) has a **Jobs** section (`#jobs`) under the token usage. It uses the same fleetq read as
the Jobs page (`fleetq jobs --all --json`, shared within 15 s, the last good read when fleetq is down) and the
same window as the page's time filter (24 h, or 7 days).

- **Per pane** and **per class**: jobs, failed, CPU, wall, wait and peak memory. CPU is the jobs' user +
  system time: the compute cost. Wall is how long they ran, wait how long they queued. The pane is the job's
  `pane=` label ("no pane" without one). The class is fleetq's kind (`check:tests`, `check:run`,
  `check:typecheck`), or `command` for a plain submission. A job counts in the window it ended in; a running
  job counts now.
- **CPU per pane, last 7 days**: one point a day, today last, for the top 5 panes by CPU and the rest as
  "other". fleetq keeps about 7 days of jobs, so the trend stops there.
- Each pane and class links to the Jobs page filtered to it (`/fleet/jobs?pane=…`, `?kind=…`), and the Jobs
  page links back here ("Cost per pane and class").

`chaos jobs rollup --since 24h|7d` (`jobs_rollup` over MCP) returns the same numbers. `rollup()` in `jobs.ts`
works them out; `test/jobs.test.ts` tests them.
