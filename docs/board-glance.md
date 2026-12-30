# The Board at a glance

The Board page is the master page, and an overview only: every other page as one widget, so the work in flight
reads in one look, then one card per table. A card opens its table's own page; an item there opens the item's page.
Focus, Resources, Jobs and the other pages stay the deep views; every widget and row clicks through to one of them.

## Levels

Three levels, each with its own URL, so back, forward and a deep link work at every level. A level is a view name and
its params (`public/route.js`), so anything that shows a page can name the same nesting.

| Level | View and params | URL | Shows |
| --- | --- | --- | --- |
| Overview | `board` | `/work/board` | The widgets, then one card per table (Inbox too): rank, name, glance line, the top two items as one-liners and `+N more`, a link to the table's page. No rows open in place. Parked tables are one line each, each a link. |
| Table | `board.table` `{table}` | `/work/board/t/<table>` (the old `?table=` too) | The breadcrumb `Board › Launch`, then the table's numbered items with machine chips and status badges. |
| Card | `compute`, `moves`, `running`, `goals`, `spend`, `schedules`, `review`, `health` | `/work/board/<card>` | That card's own view ("Card views" below). |
| Item | `item` `{id}` | `/work/item/<id>` (the old `/item/<id>` too) | The breadcrumb `Board › Launch › 3. Title`, then the item: its actions, fields, reports, media, brief and linked docs, pane, open runs, the ledger rows that name it, and its history. |
| Move | `move` `{id}` | `/work/move/<id>` | One of your moves in detail; the page is the Your-moves list's. Each Your moves row on the overview opens it. |

Keys: `j`/`k` move between rows, Enter opens one level down (on a table's page, the item's page), Esc closes what is
open, else clears the filter, else goes up a level; Backspace goes up a level. The split and columns views keep the
drawer.

## The widgets

Each widget is one frame (`Glance.widget` in `public/glance.js`): a headline, its top rows numbered, a link to its
page and, when it has nothing, one line. Colours mean one thing everywhere: green ok, amber soon, red act now. Each
colour also has a word in the row or its tooltip.

| Row | Widget | From | Headline and rows | Click goes to |
| --- | --- | --- | --- | --- |
| 1 | Compute | Resources (`/api/compute`, `/api/runs`) | One line of what needs a look across every machine, worst first, a few words each (`mini disk 98% full`, `emu swap 100%`), and how many are ok; when nothing does, `3 machines ok`. A chip opens a popover with that machine's facts and a link to Resources | the Compute view |
| 2 | Your moves | the Your-moves list on Focus when it is installed; otherwise the needs-you items | `N moves · N older`; a numbered batch (keys `ask:<day>-<n>` or `k/N` titles) in its order, then the rest, pinned first, then newest; the top 5 show, each opening its move's page (`/work/move/<id>`; an item's page before the Your-moves list is installed), with Copy for its line; `+N more` and `+N older` (untouched for 3 days) link to Focus `#moves` | Focus `#moves` |
| 2 | Running now | the run record (`/api/runs`) and agents' start rows (ledger rows of kind `run` in progress; a policy or a decision row is not work) | `N running · $spent of $cap`, and stale ones as an amber `N stale` link; each live one: what, machine, elapsed, cost of cap, step N of M, and `stop`; a row opens its item's page, else the run record or the Ledger | Jobs (running) |
| 3 | Goals | Focus (`/api/goals`) | One line per open goal: its rank, a progress bar, done of total and its next step as "step N of M" | the goal, or the step, on Focus |
| 4 | Spend | Spend (`/api/stats`), the logins' caps | Dollars first: what the items' spend logs say for 24 h and 7 d, against the logins' monthly caps; tokens on the line under it; the top 3 items; the burn, use per hour over 24 h | Spend |
| 4 | Schedules | Schedules | Ours only by default (origin `ours`; `chaos schedule label <key> ours` marks one), the system's and others' behind the `ours · +N` toggle (kept in this browser); failed (red), never ran (amber), then the next 3 by time | Schedules |
| 4 | Review | the Ledger's review queue and agent self-grants | `N to review · N new self-grants`; self-grants, then goals by rows to review | the Ledger |
| 4 | Health | Resources identities, Secrets, Grants, the ledger, failed runs, `/api/health` | Logins expired or ending in 3 days, secrets expired or expiring, grants ending soon, agents quiet past `ledger.active_stale_h`, runs failed today, the board running by hand | the page that fixes it |
| 4 | Panes | `chaos panes audit`, when that command exists | Workspaces to close or merge, with the reason | Fleet `#panes` |

**Machine colours.** Red is rare and means act now: a probe that fails, free disk under the floor (fleetq's
`min_free`, else 5% of the disk), memory pressure critical, swap nearly full while memory is nearly gone, or fleetq's
NEEDS-DISK. Amber means look soon: the storage poller's low or warning level, swap nearly full on its own (a Mac fills
swap long before it hurts), memory pressure warn, load over the cores, CPU at 90% or more. A card's tooltip gives
every fact and why it is the colour it is. CPU is every process's %CPU over the cores, from the process poller; with
no poller read (a preview), it is the last probe's top processes, a floor, and the tooltip says so. The strip leaves
out a name with only a disk read (no CPU, load, memory or jobs). The Map is a link next to the density toggle. The project scope (`P`) narrows every row it can name to an item or a pane.

**Running now.** Cost, cap and step are read from what the run says about itself (its label and note, or the
ledger row): `cost 1.20 USD` or `spent $3`, `cap $500`, `step 3 of 8` or `12/24 case-runs`. A run that names none
shows none. `stop` copies the line that stops it, for you to run: `fleetq cancel <job>` for a fleetq job, `kill
<pid>` for a process on this machine, else `chaos run end <id> --state failed`, which ends the record only. The
board never runs it.

**Reads.** The widgets show the data their pages already serve, in one answer (`/api/overview`) from server-side
snapshots: a source is rebuilt when a table it read changes, or when its time runs out (30 s for compute and runs, 60 s
for goals, review and health, 5 min for schedules, secrets and spend), and a slow one (compute, schedules, spend) is
served from its last answer while it rebuilds. The live stream says when a source changed, so the page reads again
only then, and only that source; nothing runs while the Board is off screen. A glance read (`?glance=1`) never speeds
up the process poller the way an open Resources page does. See docs/performance.md.

## Card views

A click anywhere on an overview card (or `j`/`k` to it, then Enter) opens the card's own view at `/work/board/<card>`,
made for its job, with the breadcrumb `Board › <card>`, its headline numbers, links to the deep pages, and the content.
On the overview a card shows at most three one-line rows; each row opens its own page (an item, a move, a run's item, a
ledger row), or a popover for a small thing (a machine alert, a schedule) with a link to its page.

| View | Shows |
| --- | --- |
| Compute | What needs attention, worst first; one panel per machine with CPU, memory, swap and disk gauges, free disk over the last day, fleetq running, queued and reserved, top processes and a link to Resources; the fleetq queue. |
| Your moves | One move at a time: its number, what to say or type, its facts, Previous and Next (`k`, `j`), Copy (`c`), Done (`o`) and its page (Enter); then the whole queue, numbered. |
| Running now | Live runs, fleetq jobs and agents grouped by machine: elapsed, cost against cap, step N of M, the stop line; stale ones apart. |
| Goals | Each open goal as a numbered step ladder: progress, the current step marked, blocked steps with what blocks them. |
| Spend | Dollars for 24 h and 7 d against the monthly caps, tokens, the burn per hour over 24 h, top spenders and spend by project. |
| Schedules | Failed and never ran first, then the next 24 hours on a timeline; ours unless toggled. |
| Review | The Ledger's review queue (the component the Approvals page shows). |
| Health | A checklist by kind (logins, secrets, grants, agents, runs failed today, the board service), each problem with the line that fixes it. |

## The tables

- **Numbers.** Every item shows its number: its place in its table's explicit order (pinned first, then position),
  1..N, the same number `chaos focus` gives as `position`. Another sort shows the rows in another order; each keeps
  its number. A reorder renumbers the table, and the moved row shows `↑3` or `↓2` for a day, with who moved it and
  why in its tooltip. The move is in the item's history (`chaos history <id>`).
- **Status badges.** Always shown, in words: running, paused, blocked, needs me, done (an unowned item has its ○ mark and no badge).
- **Machine chip.** Which machine the item's work runs on, in this order:
  1. the item's own field: `chaos item add "Work" "Train" --machine mini`, `chaos item edit 12 --machine mini`
     (`--machine -` clears it);
  2. the host of its active run, else of the run that ended last: a fleetq job's host, or the host its command sends
     work to (`remote-run --host mini`, `fleetq submit --host=mini`), else the machine the run was recorded on;
  3. its pane's machine (panes run on this machine);
  4. else `unassigned`.

  Names fold the way Resources folds them (local names, a domain dropped, `compute.machine_aliases`), so a chip and a
  compute card name a machine the same way. A name Resources cannot fold (an agent that wrote `--machine laptop`)
  needs an alias. The chip's tooltip says which rule chose it; clicking it opens that machine on Resources.
- **Glance line.** On each table's card and its page: `12 items · 3 need you · 2 running on mini · 1 blocked`. On the
  table's page the ⚠ and ▶ next to it filter to what needs you and what runs.

## Density

The `comfortable` / `compact` chip at the end of the compute strip sets `ui.density` (Settings, Appearance), which
tightens the widgets, the rows and the table heads.
