# The decision ledger

When agents work on their own under the owner's grant, the owner needs to see what they decided and why. The
ledger is that trail: one row per decision, recommendation or action, with the recommended path, what was
chosen, the basis it ran on, who recorded it, its status and the evidence. It lives in `decisions.ts`; the CLI,
MCP and the Ledger lane of the Approvals page read the same rows.

## A row

| Field | What |
| --- | --- |
| `id` | the row's number, shown as `D12` |
| `at` | when (epoch seconds; `--at YYYY-MM-DD` for a past decision) |
| `project` | free text, filterable (`alpha`). When it is a valid tag, a pending row joins that focus in Next 3. |
| `kind` | one of the kinds in the registry (below) |
| `title` | what was decided or done |
| `recommended` | the path that was recommended |
| `chosen` | what was chosen or done |
| `basis`, `basis_ref` | on what basis (below), and the grant's name or the owner's words |
| `grant_id` | the grant row a `grant:<name>` basis resolved to when the row was written |
| `actor` | who recorded it: the owner, or the pane (`cli:<pane>`, `mcp:<pane>`) |
| `status`, `status_why` | `applied`, `in progress`, `pending`, `pending owner`, `held` or `reversed`, and a short word on it |
| `evidence` | links, shas, item ids |
| `links` | the items and goals it belongs to (`--link 12,34`) |
| `supersedes`, `reverses` | the row it corrects, and the row it reverses (a reversal does both) |
| `scope`, `excludes` | a grant's scope and what it doesn't cover |
| `agent` | the background agent a row of work belongs to (`decide start`); empty otherwise |
| `review` | on the owner's review rows only: the verdict (`ok`, `question`, `reverse`, `link`), the rows it covers, and the item or goal it names (below) |

`superseded` is never stored. A row that a later row supersedes reads `superseded`, or `reversed` when the
later row reverses it. Lists show the current rows (the end of each chain); `--all` and the page's History box
show the rest.

## Fields

Every row a pane writes says what was recommended and what was chosen, so the owner never reads two blank columns.
`decide`, `decide start`, `decide finish`, `decide supersede`, `decide import` and the API check it at write time:

- A row that is `applied` or `pending owner` needs `--chosen` (for an action row, what was done: `merged !123 at
  1a2b3c4d`; for a row waiting on the owner, `waits on the owner: …`). A `recommendation` is exempt: its chosen is
  the owner's to give.
- A decision kind (`decision`, `recommendation`, `design`, `policy`, `rule`, `settings`, `spend`, `release`,
  `identity`) needs `--recommended`.
- Any other kind is an action row (`run`, `merge`, `publish`, `cleanup`, …). Without `--recommended` it records
  `only path`, and the command's output says so. A chosen of an action row is never judged against `only path`.
- A reversal, a grant and the owner's review rows are outside the rule.

A refusal names the missing flag and the line that fixes it. Rows written before the rule may still lack a field:
`missing` on each row lists which. The Ledger lane, the Review cards and each goal's Ledger show such a field as
`not recorded` in muted text; an action row shows `action` for its recommended path and its evidence for what it
did. The "differs from recommended" badge needs a recorded recommended path, so it never marks those rows. The
review's **missing fields** chip (`chaos decide review --missing`) shows only them.

`chaos decide backfill-fields` (the owner or the master) fills in the chosen field. For each current row that is
applied or pending owner with no chosen, it reads what was done from the title (less the agent before its colon)
and the sha its evidence lands on, and writes a supersede row with that chosen, `only path` as an action row's
recommended path, and the reason `backfill: field not recorded at write time`. It never edits a row. A decision row
with no recommended path is skipped, because nothing in the row says what was recommended. `--dry-run` (the
default) lists what it would write; `--apply` writes it.

## Basis

| Typed | Means |
| --- | --- |
| `owner`, `owner:"merge the 6"` | the owner's own word, quoted when it helps |
| `grant:<name>` | a grant the owner recorded (it must exist and be current) |
| `standing:<name>` | a standing rule or grant kept elsewhere, named |
| `default` | the recommended default |
| `judgment` | the agent's own judgment |
| `owner-only[:<what>]` | a step only the owner can take (a login, a publish, a settings edit), recorded while it waits on him |

The basis is required. A ledger file may spell it the way people write it: `full-autonomy grant`, `owner word
(pane)`, `agent judgment`, `recommended` and `owner-only npm` all read to the forms above.

## Grants

A grant is a row of kind `grant`: its name, its scope and its exclusions. Only the owner records one, at a
terminal:

```sh
chaos decide grant full-autonomy --scope "project development" \
  --exclude "publishes; settings edits; logins; destructive applies; paid runs above \$100 without a typed cap"
```

Action rows cite it with `--basis grant:full-autonomy`. Recording the same name again supersedes the old grant,
and the owner revokes one with `chaos decide supersede <id> --status reversed`. The Grants lane of Approvals lists
the current grants with that line and how many rows ran under each.

## Kinds

The registry holds `decision`, `recommendation`, `grant`, `merge`, `release`, `publish`, `run`, `spend`,
`cleanup`, `design`, `policy`, `rule`, `settings`, `identity`, `audit`, `media`, `fix`, `ci`, `status`, `panes`,
`kind` and `review` (the owner's review rows; only `decide ok`, `question` and `link` write one). It is an open set: `chaos decide kind <name> "<what it is>"` adds one, and `chaos decisions kinds`
lists them. An unknown kind is refused with that command as the fix.

## Append-only

The table is hash-chained like the review journal (docs/permissions.md): each row's hash covers the row before
it, the head is kept apart, and triggers refuse every `UPDATE` and `DELETE`. `chaos decisions --json` and the
page carry the chain's state; an edit, an insert, a removal or a truncation is named by row.

A correction is a new row:

```sh
chaos decide supersede 12 --status applied --evidence "merged 1a2b3c4d"
```

It carries over every field it doesn't change. Only the current row of a chain can be superseded; an older one is
refused, and the error names the current one.

## Agent activity

A background agent opens one row when it starts and ends it when it stops, so the owner sees every agent at work
in one place.

```sh
chaos decide start "board-build: ship the Active agents strip" --project chaos-board [--agent board-build] [--basis grant:full-autonomy]
# D160
chaos decide finish 160 --status applied --chosen "landed 1a2b3c4d" --evidence "1a2b3c4d"
chaos decide list --active
```

- `decide start` writes a row with status `in progress`, attributed to the calling pane, and prints its id. The
  agent is `--agent`, or the title's word before its colon. Kind defaults to `run`, basis to `judgment`.
- `decide finish <id> --status applied|"pending owner"|held` supersedes it with how it ended, what was done and
  the evidence. The new row carries how long the work ran (`ran_s`, shown as `Ran` in `chaos decision`). Finishing
  a row that isn't in progress is refused. A plain `decide supersede` still works on any row; one that stays
  `in progress` keeps the run's start, so its age doesn't reset.
- `decide list --active` (also `decisions --active`) lists the rows in progress, oldest first, with their age, project
  and agent. A row in progress for longer than `ledger.active_stale_h` hours (default 6) is marked stale.

Any row with status `in progress` counts, including one written by plain `decide --status "in progress"`; the list
reads its agent from a title of the form `name: task`.

The Ledger lane opens with an **Active agents** strip: one line per row in progress with its id, agent (or pane),
age and project, stale ones in the warning colour. The Focus page's head carries a chip with the count (and how
many are stale) that opens the strip.

## Who may do what

| Who | May |
| --- | --- |
| an agent pane | add rows (attributed to it, basis required), supersede rows, add kinds, read |
| the master | the same, import a ledger file and backfill fields |
| the owner, at a terminal | everything: record or revoke a grant, mark a row `reversed`, import, review |
| the owner, on the page | review: OK, Question, Reverse (a row he reverses, never a grant) and Link to goal |

Apart from the review, the page is read-only; every write is a command. An agent running a command as the owner
through an allow rule can't review: a review is the owner's own. In audit mode `decide`, `decide supersede`, `decide start`,
`decide finish`, `decide kind`, `decide review`, `decisions` and `decision` are a go class, `decide import` a gate, and `decide grant`,
`decide ok`, `decide question`, `decide reverse` and `decide link` need an exact allow rule (docs/permissions.md).

## Commands

```sh
chaos decide "<title>" --project P --kind K --recommended "…" --chosen "…" --basis grant:full-autonomy \
  [--status applied] [--why "…"] [--evidence "…"] [--link 12,34] [--at 2026-01-05]
chaos decide supersede <id> [--status … --chosen … --evidence … --why … --basis …]
chaos decide start "<title>" --project P [--agent A] [--kind run] [--basis …] [--evidence …] [--link …]
chaos decide finish <id> --status applied|"pending owner"|held [--chosen … --recommended … --why … --evidence …]
chaos decide backfill-fields [--dry-run | --apply]               # the owner or the master (see Fields)
chaos decide list [--active] [--goal <id>] [the decisions filters]
chaos decide review [--goal <id>] [--basis a,b] [--differs] [--missing] [--project …] [--all]   # what waits for the owner's review
chaos decide ok <id>[,<id>…]                                    # the owner: mark reviewed
chaos decide question <id> "<question>"                         # the owner: a needs-you item linked to the row
chaos decide reverse <id> --why "…" [--chosen "…"]              # the owner: supersede with status reversed
chaos decide link <id> <goal>                                   # the owner: put the row under a goal
chaos decide grant <name> --scope "…" --exclude "…; …"           # the owner
chaos decide kind <name> "<what it is>"
chaos decide import <file.tsv> [--dry-run]                       # the owner or the master
chaos decisions [--project --kind --basis --status --actor --since --grant --link --goal --text] [--sort at|project|kind|status] [--all] [--active] [--json]
chaos decision <id> [--json]
chaos decisions kinds
```

Text output is one line per row and a tally per basis; `--json` carries the rows, the counts and the chain.

## Importing a ledger file

A ledger file is tab-separated with the header `date project kind title recommended chosen basis status
evidence`. Every line is checked before anything is written: a bad date, an unknown kind, a basis that can't be
read or a grant that isn't recorded stops the whole file, and each problem is named by its line. A status may
carry a word after it (`pending owner listen` reads as `pending owner`, why `listen`). Each line's key is its
date, project and title, so importing the same file again skips every line it already holds.

`test/fixtures/decisions-seed.tsv` is a small example.

## The Ledger lane

The ledger is the Ledger lane of the Approvals page (`/approvals#ledger`; docs/permissions.md, "The Approvals
page"). `/system/ledger` redirects there with its query, and key `9` is free. On top, Active agents (above), then a count per basis and how
many rows wait on the owner (each a filter). Below, pills by project, kind and actor with counts, a search, a status
filter, sort, group by project and a History box, all kept in the URL. A row opens to its full record and the
line that supersedes it. `?d=<id>` opens one row. The grants themselves, with their scope, exclusions and the
rows under each, are in the Grants lane beside it. Ctrl+J jumps to the counts, each project and each row.

**Map | List.** The lane and each goal's Ledger open on Map (`?lv=list` keeps List): the canvas service's ledger
view (docs/canvas.md), goals and the agent runs and rows under them as cards. A click opens a card's details beside
the map, with OK, Question and Reverse for a row waiting on your review; a double-click opens a goal's or a run's own
page (`/map/ledger?goal=<id>`, `&run=<id>`). The pills, search, status and History above steer the map too. Review
mode stays cards.

## Pending owner

A current row with status `pending owner` is a decision in the Decide lane of Approvals and in Next 3 (its focus is the tag its project
names, or a goal it links to), and in `chaos mine`. Its ask is the line that records the owner's call:
`chaos decide supersede <id> --status applied --basis owner`. Once a later row supersedes it, it leaves the queue.

## Review

The owner granted agents wide autonomy and goes back over what they did. Review is the ledger read that way: the
rows agents wrote on their own that he hasn't reviewed yet, oldest first.

- **What waits.** Every current row an agent wrote, whatever its basis: an agent's row that cites the owner's word
  (`--basis owner:"merge as you deem fit"`) is exactly what he goes back over. Rows the owner wrote himself, grants
  (the Grants lane reviews those) and review rows stay out. The basis chips narrow it.
- **A review is a row.** OK, Question, Reverse and Link each write the owner's own row (kind `review`, basis
  `owner`, the verdict in `review`). Whether a row is reviewed, and the cursor, are worked out from those rows on
  every read; nothing is a flag that changes. A row a later row supersedes is a new row, so a correction waits for
  review again.
  - **OK** marks rows reviewed. One row covers every row it names (Mark all shown reviewed writes one row).
  - **Question** adds a needs-you item with the owner's words, owned by the pane that wrote the row and linked to it
    (`/approvals?d=<id>#ledger`), in the table the setting `ledger.question_table` names (default the Inbox).
  - **Reverse** supersedes the row with status `reversed`, the owner's reason (`--why`, required) and what should be
    done instead. It records his call; undoing the work is a separate step. A grant is reversed only at a terminal.
  - **Link to goal** puts the row under a goal's Ledger. The row itself never changes.
- **The cursor.** "last reviewed <time> (D<id>), N new since": the owner's last review row, and how many rows
  waiting were written after it.
- **Chosen differs.** A row whose chosen path was set and isn't the recommended one wears a "differs from
  recommended" badge, and the review can show only those.
- **Runs.** A chain whose first row was in progress (`decide start`) is a run; every row whose evidence says
  `part of D<id>` (any row of the run) belongs to it. The review shows a run as one card, its current head (the
  finish row), with its rows inside; OK run marks them all.

On the page: the **Review** toggle in the Ledger lane (`/approvals?review=1#ledger`) shows each row as a card: title,
project, kind, agent and pane, time, Recommended and Chosen side by side in full, basis, status and why, evidence
with links (MR and PR numbers and item ids open their item or PR, `D<id>` opens that row, a sha copies), goals and
attachments. Keys: `j`/`k` move, `o` OK, `q` question, `r` reverse, `A` mark all shown reviewed. The Focus page's
head shows "N decisions to review". `chaos decide review` lists the same queue at a terminal.

## A goal's Ledger

Every goal on the Focus page has a Ledger section: the same Ledger as the Approvals lane (`public/pages/ledger.js`),
with its Review toggle, cards and run folding, showing only the rows that belong to the goal. The goal's header
shows "N to review"; `#g-<id>-ledger` opens it. A row belongs to a goal, in this order:

| How | When |
| --- | --- |
| linked | its `--link` names the goal or any item under it (its steps, an umbrella goal's phase items, recursively), or the owner linked it (Link to goal) |
| auto | its evidence names an item under the goal (`#n`), or an MR or PR (`!n`, `#n`, a link) that one of them references in its link or key |
| run | it is in a run, or a supersede chain, already in the goal |
| by project | the goal is a domain goal (`domain:<id>`) and the row's project is that project |

The page marks auto, run and by project rows. `chaos decide list --goal <id>` lists the same rows, with the same marks.
