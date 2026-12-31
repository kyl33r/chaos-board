# The Board at a glance

The Board page is the master page, and an overview only: every other page as one widget, so the work in flight
reads in one look, then one card per table. A card opens its table's own page; an item there opens the item's page.
Focus, Resources, Jobs and the other pages stay the deep views; every widget and row clicks through to one of them. Every change to this page follows "The rule: a card is a
door, not a destination" below.

## Levels

Each level has its own URL, so back, forward and a deep link work at every level. A level is a view name and
its params (`public/route.js`), so anything that shows a page can name the same nesting.

| Level | View and params | URL | Shows |
| --- | --- | --- | --- |
| Overview | `board` | `/work/board` | The widgets, then one card per table (Inbox too): rank, name, glance line, the top two items as one-liners and `+N more`, a link to the table's page. No rows open in place. Parked tables are one line each, each a link. |
| Table | `board.table` `{table}` | `/work/board/t/<table>` (the old `?table=` too) | The breadcrumb `Board › Launch`, then the table's numbered items with machine chips and status badges. |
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
| 1 | Compute | Resources (`/api/compute`, `/api/runs`) | One line of what needs a look across every machine, worst first, a few words each (`mini disk 98% full`, `emu swap 100%`), and how many are ok; when nothing does, `3 machines ok`. A chip opens that machine on Resources | Resources |
| 2 | Your moves | the Your-moves list on Focus when it is installed; otherwise the needs-you items | `N moves · N older`; a numbered batch (keys `ask:<day>-<n>` or `k/N` titles) in its order, then the rest, pinned first, then newest; the top 5 show, each opening its move's page (`/work/move/<id>`; an item's page before the Your-moves list is installed), with Copy for its line; `+N more` and `+N older` (untouched for 3 days) link to Focus `#moves` | Focus `#moves` |
| 2 | Running now | the run record (`/api/runs`) and agents' start rows (ledger rows of kind `run` in progress; a policy or a decision row is not work) | `N running · $spent of $cap`, and stale ones as an amber `N stale` link; each live one: what, machine, elapsed, cost of cap, step N of M, and `stop`; a row opens its item's page, else the run record or the Ledger | Jobs (running) |
| 3 | Goals | Focus (`/api/goals`) | One line per open goal: its rank, a progress bar, done of total and its next step as "step N of M" | the goal, or the step, on Focus |
| 4 | Spend | Spend (`/api/stats`), the logins' caps | Dollars first: what the items' spend logs say for 24 h and 7 d, against the logins' monthly caps; tokens on the line under it; the top 3 items; the burn, use per hour over 24 h | Spend |
| 4 | Schedules | Schedules | Ours only by default (origin `ours`; `chaos schedule label <key> ours` marks one), the system's and others' behind the `ours · +N` toggle; failed (red), never ran (amber), then the next 3 by time; a row opens the schedule on Schedules | Schedules |
| 4 | Review | the Ledger's review queue and agent self-grants | `N to review · N new self-grants`; self-grants (what each granted, the pane and harness), then goals by rows to review | Approvals `#review` |
| 4 | Health | Resources identities, Secrets, Grants, the ledger, failed runs, `/api/health`, `/api/connection?summary=1` | Logins expired or ending in 3 days, secrets expired or expiring, grants ending soon, agents quiet past `ledger.active_stale_h`, runs failed today, a machine unreachable now or its drops in 24 h ("mini: 3 drops in 24 h, longest 4 min"; docs/connection-health.md), the board running by hand | the page that fixes it; a connection row opens that machine's graph on Resources |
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

## The rule: a card is a door, not a destination

Owner's rule for every change to the Board page. The Board is a map of the other pages. It is never a
place work lives.

1. **Every card opens its subpage.** A click on a card, or Enter on it, goes to the existing page that owns
   its data. There are no card-only views, and no path spun off from the Board (`/work/board/<card>` is not a
   destination).
2. **Every row in a card opens its item, nested in that subpage.** A machine opens that machine on Resources,
   then its cleanup page. A goal step opens the step on Goals. A move opens its move page. A pane opens it on
   Fleet. A ledger row opens it in the Ledger. The URL is the subpage's route and params, so back, forward
   and a deep link work.
3. **The Board shows the surface only.** A headline, the critical numbers across all machines or items, and
   a few truncated rows. Detail lives on the subpage. If a card needs more room to make sense, the subpage
   is missing something; fix the subpage, not the card.
4. **One mapping, no special cases.** A single table maps a card to its route and a row kind to its item
   route. Built-in cards and db-row cards (`chaos card add`) both resolve through it, and a card with no
   route does not render. A test opens every card and every row kind and asserts that the target page
   renders with data.
5. **Old links never strand you.** A retired card URL redirects to its subpage. It never draws an empty
   Board.

| Card | Opens | A row opens |
| --- | --- | --- |
| Compute | Resources (`/fleet/resources`) | that machine on Resources (`/fleet/resources?m=<machine>`), then its cleanup page (`/work/compute/<machine>/cleanup`, from the machine's card there) |
| Your moves | Focus `#moves` (`/work/goals#moves`) | the move's page (`/work/move/<id>`) |
| Running now | Jobs (`/fleet/jobs`) | the run's item page, else its run record (`/fleet/resources#runs`); an agent's start row in the Ledger (`/approvals?d=<id>#ledger`) |
| Goals | Focus (`/work/goals`) | the goal (`/work/goals#g-<id>`), or the step (`/work/goals#g-<id>-s<step>`), on Focus |
| Spend | Spend (`/fleet/spend`) | the item's spend on Spend (`/fleet/spend?item=<id>`) |
| Schedules | Schedules (`/work/schedules`) | the schedule on Schedules (`/work/schedules?item=<key>`) |
| Review | Approvals `#review` (`/approvals#review`) | a self-grant's row in the Ledger (`/approvals?d=<id>#ledger`); a goal's rows to review in its Ledger on Focus (`/work/goals#g-<id>-ledger`) |
| Health | the page that fixes its first problem (Resources logins, Secrets, Approvals `#grants`, the Ledger); `/system/secrets` when all is well | the login, secret, grant or run on that page |
| Panes | Fleet `#panes` (`/fleet#panes`) | the workspace on Fleet (`/fleet?item=ws:<id>#panes`) |
| A table card | the table (`/work/board/t/<table>`) | the item's page (`/work/item/<id>`) |
| A db-row card | its link, else where its source reads from (ledger: `/approvals#ledger`, items: `/work/board`, runs: `/fleet/jobs`, asks: `/work/goals#moves`, spend and tokens: `/fleet/spend`); with neither it is not drawn | the route its row kind maps to (a ledger row, an item, a table, a run) |

The table is `public/card-routes.js` (`CardRoutes.card`, `CardRoutes.row`), which the page, the db-row cards' rows
(`cards.ts`) and the server's redirect of a retired `/work/board/<card>` URL all read. `?item=` lands on the row
(`public/view.js`: an item id, or a row's own key). Checks: `test/card-routes.test.ts` resolves every built-in card and
every row kind to a route the server serves and that row's page anchors; `bun scripts/board-cards-e2e.ts` clicks every
card and a row of each kind on the Board in a real browser and asserts the subpage it lands on, and that every retired
card URL redirects, on a throwaway board or, with `--url`, read-only on a running one.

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
