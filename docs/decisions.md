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

`superseded` is never stored. A row that a later row supersedes reads `superseded`, or `reversed` when the
later row reverses it. Lists show the current rows (the end of each chain); `--all` and the page's History box
show the rest.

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
`cleanup`, `design`, `policy`, `rule`, `settings`, `identity`, `audit`, `media`, `fix`, `ci`, `status`, `panes`
and `kind`. It is an open set: `chaos decide kind <name> "<what it is>"` adds one, and `chaos decisions kinds`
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
| the master | the same, and import a ledger file |
| the owner, at a terminal | everything: record or revoke a grant, mark a row `reversed`, import |

The page is read-only; every write is a command. In audit mode `decide`, `decide supersede`, `decide start`,
`decide finish`, `decide kind`, `decisions` and `decision` are a go class, `decide import` a gate and `decide grant` needs an exact allow rule
(docs/permissions.md).

## Commands

```sh
chaos decide "<title>" --project P --kind K --recommended "…" --chosen "…" --basis grant:full-autonomy \
  [--status applied] [--why "…"] [--evidence "…"] [--link 12,34] [--at 2026-01-05]
chaos decide supersede <id> [--status … --chosen … --evidence … --why … --basis …]
chaos decide start "<title>" --project P [--agent A] [--kind run] [--basis …] [--evidence …] [--link …]
chaos decide finish <id> --status applied|"pending owner"|held [--chosen … --why … --evidence …]
chaos decide list [--active] [the decisions filters]
chaos decide grant <name> --scope "…" --exclude "…; …"           # the owner
chaos decide kind <name> "<what it is>"
chaos decide import <file.tsv> [--dry-run]                       # the owner or the master
chaos decisions [--project --kind --basis --status --actor --since --grant --link --text] [--sort at|project|kind|status] [--all] [--active] [--json]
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

## Pending owner

A current row with status `pending owner` is a decision in the Decide lane of Approvals and in Next 3 (its focus is the tag its project
names, or a goal it links to), and in `chaos mine`. Its ask is the line that records the owner's call:
`chaos decide supersede <id> --status applied --basis owner`. Once a later row supersedes it, it leaves the queue.
