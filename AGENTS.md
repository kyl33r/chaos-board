# AGENTS.md

Un-chaos all the chaos that is agents in the era of agents.

A guide for agents (Claude Code panes and scripts) that read or change the Chaos Board.
Short version: `chaos help agents`.

## What it is

A small web app (Bun + TypeScript, SQLite) that holds the owner's work: items in a few tables,
grouped by tags, with the Claude Code panes working on them. It has these pages:

| Page | Shows |
| --- | --- |
| Board | The master page. On top, every other page as one widget (compute per machine, your moves, running now, goals, spend, schedules, review, health; docs/board-glance.md, whose rule binds every Board change: a card opens its subpage and a row opens its item there, never a card-only view); then the tables (kinds of work: e.g. Work, Backlog, Personal, Parked) with numbered items in priority order, each with its machine chip and status badges, tags, panes. |
| Compute | Hosts, runners, jobs and the processes loading each host. |
| Stats | Token usage per item, table and pane; reloads; item and PR throughput. |
| Secrets | Which secrets exist and where they live. Metadata only, never values. |
| Approvals (key `1`) | What waits on the owner, in four lanes: Decide (each ask with its exact line), Review (what to read), Ledger (the decision trail: what was decided, on what basis, by whom, and what followed; docs/decisions.md) and Grants (every grant in force, its end and its revoke line; `chaos grant list`). docs/permissions.md, "The Approvals page"; every grant is made, changed and ended with `chaos grant` (docs/grants.md). |
| Project scope (key `P`) | Not a page: the row under the header narrows every page to one project, a few, or all (`?p=`). A project is an open goal with key `domain:<id>`; `chaos projects`, `--filter project:x`. docs/projects.md. |
| Settings (⚙, key `,`) | Every setting, the keymap, backups, export/import, and who has written. |

**The CLI is the agent surface.** `chaos …` runs the same registry (`api.ts`) as the web UI: one
schema and one write path per command. Don't edit the database, and don't register an MCP server
(its tool schemas would ride in every session's prompt).

## Data model

- **Table**: a kind of work (Work, Backlog, Personal, Parked). Unparked tables are ranked. Inbox
  catches imported items for the owner to triage. Group related work with tags, not tables.
- **Item**: `id`, `title`, `table`, `position` (inside its table; that order is the priority, and the number
  the Board shows beside it), `kind`, `status`, `needs_you`, `pinned`, `owner` (a pane), `link`, `note` (the brief),
  `tags`, an optional `machine` (where it runs; derived from its runs and pane when unset) and an optional `key` (a stable idempotency key such as `pr:repo!123`).
- **Tag**: 1-24 chars, `a-z 0-9` with single `- _ .` between them. Anything else is refused,
  including invisible, bidi, emoji and look-alike characters. Tags have a colour and a pill priority.
- **Pane**: a Claude Code pane by title, tagged to a table and to topic tags.
- **Event**: every write logs `what`, `actor` (`ui`, `cli:<pane>`, `import`) and `reason`.
- **Secret**: name, location and purpose only. Never put a secret value anywhere on the board.

## Most-used commands

```sh
chaos focus --json                               # the board, tables in rank order
chaos focus --needs --json                       # the owner's needs-you queue
chaos mine -k 5 --json                           # what's next for the owner, ranked, each with its ask
chaos next --json                                # per focus, the top 3 that need the owner (docs/work-items.md)
chaos ask add "<exact line>" --where terminal --unblocks "…" --done-when item:12   # a move only the owner can make (docs/your-moves.md)
chaos search "tag:roadmap is:needs" --json       # tag:a tag:b (and), tag:a,b (or), -tag:x, !123
chaos show 12 --json                             # everything about one item
chaos item add "Work" "Review !123" --key pr:repo!123 --link <url> --json   # upsert
chaos item tag 12 +roadmap -old --json
chaos item done 12 "merged !123" --json          # evidence required by convention
chaos item note 12 "blocked on CI" --json
chaos item report 12 "pushed the fix; CI running" --link <url> --json   # append to the item's log
chaos history 12 --json
```

Batch: `--json '[…]'`, or `--json -` reads a JSON array (or one object per line) from stdin.
Errors are `{"ok":false,"error":{"code","message","fix"}}`, with codes `not_found`, `invalid`,
`conflict` and `forbidden`. Exit codes: 0 ok, 1 board error, 2 invalid input.

## Rules

1. **Owner's calls (soft, with `--reason`).** Re-rank or park tables, or reorder and move items
   outside your own table, only when the owner or the master asked, and quote the ask:
   `--reason 'owner: "put Roadmap first"'`. An agent pane without a reason is refused.
2. **Hard rules (enforced).** A table with open items can't be deleted. Needs-you items are marked
   done only by the owner or the master pane, or by the pane an open approval was sent to (🙏 LGTM
   names it in `chaos approvals --pending`), with evidence: `chaos item done <id> "<evidence>"`. A void
   (the ask changed) or declined approval gives no such right; `chaos item report <id> "…"` is always
   open. Agents can't clear the needs-you flag either.
3. **No secrets.** Never put secret values in titles, notes, links, reasons or evidence.
4. **File your PRs.** One item per PR, with `--key pr:<repo>!<n>`, the link and your topic tag.
5. **Done means evidence.** `chaos item done <id> "<merged PR, run id, file>"`.
6. **Report on your item.** Whenever you finish a step or get blocked, append it to your item:
   `chaos item report <id> "<what I did, or what blocks me>" [--link <url or file>]`. Reports are
   append-only and show newest first in the drawer and in `chaos show`; report to your item, not only
   to the master.
7. **Display prefs are the owner's.** Theme, density and similar settings are for the owner. Don't change
   them unless asked.
8. **Link your work to its goals.** The Focus page (2) shows the owner's major asks (items of kind
   `goal`) and the steps toward each. When your item moves one forward, link it and say what it adds, in
   one line: `chaos goal link <goal id> <item id> --contributes "<what it adds to that goal>"`. One item can
   be a step of several goals (link it to each, with its own line); it is one item, so done is done in every
   goal. `chaos goal unlink <goal> <item>` removes one link; `chaos goals` lists the goals and their steps.
   Only the owner or the master makes new goals.

9. **Record what you run.** Anything that runs for more than a few minutes (an eval, a training job, a
   `nohup`, a detached script, a subagent fleet), whatever starts it, goes on the run record so the Compute
   page counts it. Wrap the command, or record it yourself:

   ```sh
   chaos run exec --item <id> -- <command> [args…]      # bin/board-run; ends with the command's exit code
   id=$(chaos run start --item <id> --machine <host> --pid <pid> -- "<short label>")
   chaos run beat "$id"                                  # at least every runs.stale_min minutes (a --pid run beats itself while it lives)
   chaos run end "$id" --state done --note "cost 1.20 USD, 340k tokens"
   chaos run list --json                                 # what runs where; stale and untracked heavy
   ```

   fleetq jobs and processes tagged to an item join the record by themselves. Don't put secrets in a
   label (it is stored redacted anyway). docs/runs.md.

10. **Record what you decide.** A decision, a recommendation or an action taken on your own (a merge, a run, a
   cleanup, a design call) is one ledger row, attributed to your pane, with the basis it ran on. Cite the owner's
   grant by name when it covers the step; a step only the owner takes is `--status "pending owner"`, which puts it
   on Approvals (Decide) and Next 3. Rows are append-only: correct one with `decide supersede`. Only the owner records a grant
   or marks a row reversed. A background agent opens one row when it starts (`decide start`, which prints its id)
   and ends it when it stops (`decide finish`), so the owner sees it under Active agents. docs/decisions.md.

   ```sh
   chaos decide start "builder: wire the login form" --project alpha    # D9, in progress
   chaos decide finish 9 --status applied --chosen "landed" --evidence "1a2b3c4d"
   chaos decide "Merge the login form" --project alpha --kind merge --recommended "merge after checks" \
     --chosen "merged 1a2b3c4d" --basis grant:full-autonomy --evidence "alpha main 1a2b3c4d" --link 12
   chaos decide supersede 7 --status applied --evidence "<sha>"   # the next step on row D7
   chaos decisions --project alpha --status "pending owner"        # filter: --kind --basis --actor --since --sort
   ```

11. **Show what you changed.** When a report, a done or a decision is about something visible, attach the
   evidence: a screenshot of the page you changed, an image, a short clip or a PDF. It shows as a thumbnail where
   the owner reviews, and its hash joins the media ledger. Files stay on this board; never paste them into a pull
   request. docs/media.md.

   ```sh
   chaos shot board --attach item:12 --caption "the row after the fix"   # a page of the local board
   chaos item report 12 "pushed the fix" --attach after.png              # also on item done and decide
   chaos media verify                                                    # re-hash every file and both chains
   ```

## What's next for the owner

When anyone asks "what's next for the owner" (or what needs them), answer from `chaos mine --json`, not
from memory. It ranks everything waiting on the owner in one list: panes waiting on them now first, then
needs-you items in board order (table rank, pinned, priority, the owner's manual order). Each entry has
the one-line `ask` (the exact words to say or the command to run), `link`, `pane`, `age_s` and `why`
it ranks there. `-k` takes up to 10; the shared filter flags (`--tag`, `--pane`, `--since`, …) apply.
Give every needs-you item you create an exact ask in its note (`say "…"` or a command in backticks), so
`mine` can show it.

## Asks and approvals

Every needs-you item you create carries an exact ask: the action you'll take once the owner approves,
`chaos item add … --needs-you --ask "merge eval !123 at sha 1a2b3c4d"` (or `item update <id> --ask …`).
The owner approves or declines it on the board; the decision binds to that exact ask and its revision,
so editing the ask voids it. Your inbox is `chaos approvals --pending --json`: act on exactly
`ask_text`, then `chaos item report <id> "<what I did>"` and `chaos item done <id> "<evidence>"`, which
closes the approval. Deciding is the owner's only.

## Who you are

The actor comes from `OM_PANE` (a pane name) or, failing that, from the cmux surface of
`CMUX_SURFACE_ID` (looked up with `cmux identify`). The CLI with neither counts as the owner (`cli`), and
so does a terminal: the person at a tty is the owner even inside a pane (your shell has none). The master
pane is the one at `masterSurface` in the config.

What you may run beyond your own items is the owner's allowlist (`chaos perms list`, docs/permissions.md).
`chaos perms check <command>` says which rule decides it. You can't change the rules. There is no
`--as` flag.

## Config

A JSON file at `CHAOS_CONFIG` (default `~/.config/chaos-board/config.json`). Every field is
optional; `config.ts` documents each. Environment variables override the file (the old `FOCUS_*`
names still work):

| Variable | Meaning |
| --- | --- |
| `CHAOS_CONFIG` | config file path |
| `CHAOS_DATA_DIR` | data folder (inputs, default DB location) |
| `CHAOS_DB` | SQLite file (default `<dataDir>/board.db`) |
| `CHAOS_MASTER_SURFACE` | cmux surface ref of the master pane |
| `CHAOS_PORT` | web UI port |
| `CHAOS_DENYLIST` | private denylist for the leak test |

## Tests

```sh
bun test                       # temp DB, CHAOS_CONFIG=/nonexistent, no pane identity
bun scripts/keys-e2e.ts        # real-browser keyboard check (any Chromium-family browser)
bun scripts/focus-e2e.ts       # real-browser Focus list view check
bun scripts/procs-e2e.ts       # real-browser Processes check (Compute page; docs/processes.md)
bun scripts/runs-e2e.ts        # real-browser run record check (Compute page, fleetq absent; docs/runs.md)
bun scripts/game-live-e2e.ts   # real-browser game mode: an agent's done plays on the open page
scripts/responsive-check.sh <cmux-browser-surface>   # every page at 360-1440 px, no overflow
```

Before pushing, enable the guard once per clone: `git config core.hooksPath scripts/hooks`, plus
`git config chaos.allowedEmail '<regex>'` and `git config chaos.denylist <path>`. The pre-push hook
refuses the private history branch, commits with other emails, secret-scan findings and denylist words
in the exact pushed tree.

After every push, run `chaos update` (`board` is the same command). It fast-forwards the live board's checkout to
origin/main, restarts the board and smoke-checks it, and rolls back on its own if the check fails
(docs/releasing.md, "Seeing a change on your own board"). A release is only for people who install from
GitHub.

`test/denylist.test.ts` searches `git ls-files` for cmux surface ids, home paths, emails and each
word of a private denylist kept outside the repo. `test/parity.test.ts` fails when the UI calls an op
or endpoint the registry doesn't have, or when this file's op list is stale (`chaos docs` rewrites it).

## All ops

<!-- ops:begin (generated by `chaos docs`; do not edit) -->
307 ops. Every one takes `--json` and `--help`; writes also take `--reason`.

| Command | | What it does |
| --- | --- | --- |
| `chaos focus [--fields --all --filter --tag --tag-mode --status --pane --pane-state --since --risk --text --project --any --needs --sort --desc --owner-state --group --limit --short --ids]` | read | The ranked board: tables in priority order with their open items and panes. --short: one line per item; --ids: the ids, comma-separated. |
| `chaos table list` | read | Tables with rank, parked flag, open item count and tagged panes. |
| `chaos search <query> [--limit --fields]` | read | Fuzzy search items, tables, panes, review docs, asks-tracker rows and merged PRs. Filters: tag:a tag:b (and) tag:a,b (or) -tag:x ostate:waiting (owner pane state) is:needs is:pinned pane:X table:"Y" state:draft\|ready\|merged; !123 or #4567 finds that MR/PR. |
| `chaos find <words> [--kind --all --limit]` | read | Items whose title holds every word (case ignored): id, kind, table and title, one line each; open items first. find launch gate [--kind goal] [--all]. |
| `chaos show <id> [--short --ids]` | read | Everything known about one item: fields, MR state, tracker and needs.d rows, owner pane status/context, history. --short: one line per item; --ids: the ids, comma-separated. |
| `chaos history [id] [--table --limit]` | read | Who changed what: events for an item or a table (newest last), with actor and reason. |
| `chaos item add <table> <title> [--note --link --owner --kind --needs-you --owner-runs --ask --machine --key --pinned --reason]` | write | Add an item to a table. With key, upserts: an existing item with that key gets the given fields updated and is never moved or duplicated. |
| `chaos item report <id> <text> [--link --reason --attach --caption]` | write | Append a report to an item's log: what you did, or what blocks you (newest first in the drawer and in show). Call it on your own item whenever you finish or get blocked. Append-only. |
| `chaos item update [id] [--key --title --note --link --owner --kind --needs-you --owner-runs --ask --machine --reason]` | write | Edit an item's title, note, link, owner pane, kind, machine or needs-you flag (by id or key). |
| `chaos item move <id> [table] [--position --before --reason]` | write | Move an item to another table and/or position (top, bottom, or 1-based N; default bottom). |
| `chaos item reorder <id> <to> [--reason]` | write | Change an item's priority inside its table: up, down, top, bottom or a 1-based position. |
| `chaos item pin <id> [--on --reason]` | write | Pin (on=true) or unpin an item; pinned items sit at the top of their table. |
| `chaos item done <id> [evidence] [--on --reason --attach --caption]` | write | Mark an item done (on=false reopens), with evidence (MR merged, run id, file). Needs-you items: only the owner or the master, or the pane an open approval was sent to (with evidence). |
| `chaos item reopen <id> [--reason]` | write | Reopen a done or dismissed item. |
| `chaos item dismiss <id> [--reason]` | write | Dismiss an open item: not done, no longer needed. Agents: never a needs-you item. |
| `chaos item archive <id> [--reason]` | write | Archive an item: hidden from every view until restored (chaos trash lists it). Agents: own items only, never needs-you. |
| `chaos item trash <id> [--reason]` | write | Move an item to the trash: hidden from every view until restored or purged. The owner or the master only. |
| `chaos item restore <id> [--reason]` | write | Bring back an archived or trashed item (agents: own archived items only). |
| `chaos item purge <id> [--reason]` | write | Delete a trashed item for good. The owner only. |
| `chaos trash` | read | Trashed and archived items, newest first: what chaos item restore <id> brings back. |
| `chaos kinds` | read | The kind registry: every kind of row, whether it is stored as an item yet, and whether it takes a reply (Yes / No and the reply box). |
| `chaos claim <id> [--release --pane --reason]` | write | Say your pane is working on an item now (shows it as running while your pane is busy); --release stops. |
| `chaos item priority <id> <priority> [--reason]` | write | Set an item's agent priority P0-P3 (or none): urgency as agents see it, separate from the owner's manual order. Agents: own items only, with --reason. |
| `chaos item tag <id> [tags] [--add --remove --reason]` | write | Add or remove tags on an item: tags "+a +b -c" (or add/remove lists). Tags are created on first use. |
| `chaos tag list` | read | All tags with colour and open-item count. |
| `chaos tag rename <name> <to> [--reason]` | write | Rename a tag on every item (fails if the new name exists; merge instead). |
| `chaos tag merge <name> <into> [--reason]` | write | Merge one tag into another: items keep the second, the first is removed. |
| `chaos tag delete <name> [--reason]` | write | Delete a tag from every item. |
| `chaos tag priority <name> <priority> [--reason]` | write | Set a tag's pill priority 0-9 (higher shows first on rows; 0 = order by usage). |
| `chaos tag audit` | read | Existing tags that fail the tag-name gate (reported only; rename them with tag.rename). |
| `chaos tag color <name> [color] [--reason]` | write | Set a tag's colour (#rgb or #rrggbb; empty clears). |
| `chaos table new <name> [--parked --reason]` | write | Create a table (a group of related items); it is ranked last. |
| `chaos table rename <name> <to> [--reason]` | write | Rename a table. |
| `chaos table rank <name> <to> [--reason]` | write | Set a table's priority: up, down or a 1-based rank. The owner's call: pass reason quoting the owner's or the master's ask. |
| `chaos table park <name> [--reason]` | write | Park a table (off the ranked list, items kept). The owner's call: pass reason. |
| `chaos table unpark <name> [--reason]` | write | Unpark a table; it comes back ranked last. The owner's call: pass reason. |
| `chaos table delete <name> [--reason]` | write | Delete a table with no open items (its done items go to Inbox, its panes are untagged). |
| `chaos pane tag <pane> [table] [--reason]` | write | Tag a pane to the table it works for (table "-" or omitted untags). |
| `chaos pane tags <pane> <tags> [--reason]` | write | Tag a pane with topic tags ("+a -b"); its chip then shows on those tag groups. |
| `chaos settings list [--group]` | read | Every setting with its value, default, type and help (display-only ones are the owner's preference). |
| `chaos settings get <key>` | read | One setting's value. |
| `chaos settings set <key> <value> [--reason]` | write | Set a setting (validated against its schema; JSON for lists and objects). |
| `chaos settings reset [key] [--reason]` | write | Reset one setting (or all, with no key) to its default. |
| `chaos view url [--table --filter --sort --desc --group --view --item]` | read | A link to a board view for a person to open: one table, a filter, a sort, grouping, a view (list, columns, split), or one item's page. |
| `chaos ops list` | read | Every operation in the registry with its CLI usage (what the UI and the CLI share). |
| `chaos onboarding reset [--reason]` | write | Show the first-run guide again on the next visit (same as Start guide in ? help). |
| `chaos onboarding done [--reason]` | write | Mark the first-run guide finished or skipped. |
| `chaos open [id] [--pane --doc --go]` | read | Where the Open button would jump for an item, a pane or a doc (pane, doc, link, master); --go performs the jump in the owner's cmux. |
| `chaos prompt <id>` | read | The Copy-prompt text for an item (printed, not copied). |
| `chaos ask-master <id>` | read | Paste an item's prompt into the master pane's composer (not submitted). |
| `chaos compute [--host --probe --filter --tag --tag-mode --status --pane --pane-state --since --risk --text --project]` | read | Compute per host (the fleetq coordinator and each fleetq host): runners in use/slots, queue, load vs cores, memory, disk, running jobs, top processes and overload alerts. |
| `chaos procs [--host --item --show --scope --md --system]` | read | Processes on each machine (this one and compute.host_ssh's), as a tree, each with the board items it works for (explicit tags, fleetq jobs, procs.path_items, the Claude pane, or its parent; a process can serve several, the primary first). By default only what the work needs: tagged to an item, under an open run, untracked heavy, or a Claude pane's. Commands are redacted. md: the same markdown the server writes to procs.md_path. |
| `chaos proc tag <target> <item> [--primary --host --reason]` | write | Tag a process (by pid) or every process whose redacted command contains some text to a board item; children inherit it. A process can carry several items: tagging it to another item adds one, and primary makes this one its main item. A pid tag lasts while that process lives. |
| `chaos proc untag <target> [item] [--host --reason]` | write | Remove a process tag: every item the pid or text was tagged to, or only the one given. |
| `chaos run start <label> [--item --also --machine --pid --pane --note --reason]` | write | Record a run you started (any launcher: a shell, nohup, a script, an eval): returns its id. Heartbeat it with run.beat, end it with run.end. The label is stored redacted. A run can serve several items: item is the primary, also the rest. No item: the pane's current ones. |
| `chaos run beat <id> [--reason]` | write | Heartbeat a run (no beat for runs.stale_min minutes reads as stale). |
| `chaos run end <id> [--state --note --exit --reason]` | write | End a run: done or failed, with an optional note (cost, tokens, result) and exit code. |
| `chaos run list [--state --machine --item]` | read | The run record: open runs (running and stale) by default, with per-machine counters (running, stale, longest, heavy and untracked heavy processes). Never read from fleetq. |
| `chaos stats [--by --limit --filter --tag --tag-mode --status --pane --pane-state --since --risk --text --project]` | read | Claude token usage from local transcripts, ranked by weighted cost (output ×5, input ×1, cache write ×1.25, cache read ×0.1), by item, table, pane or project. |
| `chaos secret add <name> [--kind --purpose --location --machine --owner --scope --created --expires --last-rotated --status --used-by --fix-command --notes --check --pane --doc --reason]` | write | Add a secret's metadata (where it lives, owner, dates, check), or update it if the name exists. Values are refused. |
| `chaos secret update <name> [--kind --purpose --location --machine --owner --scope --created --expires --last-rotated --status --used-by --fix-command --notes --check --pane --doc --reason]` | write | Edit fields of an existing secret by name. Values are refused. |
| `chaos secret list [--machine --status --kind]` | read | Secrets inventory, expired and expiring first, with shown status, why, and the cached check. |
| `chaos secret show <name>` | read | One secret's metadata, shown status and why, and its cached check. |
| `chaos secret check [name]` | read | Probe this machine's secrets (keychain item exists, gh/glab logged in, ssh-agent key, path exists). Each secret at most hourly; remote machines are not probed. |
| `chaos panes [--state --include-exited --filter --tag --tag-mode --status --pane --pane-state --since --risk --text --project]` | read | Claude panes (live, and exited within panes.exited_hide_hours; --include-exited for all): states (moving, waiting, denied, idle, paused, exited, limited), since when, table, tags, context size. |
| `chaos events [--since --wait]` | read | Board changes after event id `since` (actor, what, item, table); with --wait N, waits up to N seconds for the next change. |
| `chaos about` | read | Product name, version, database file and size, theme credits, and the MCP registration line (not registered by default). |
| `chaos actors list` | read | Everyone who has written to the board: actor, last write and number of writes (from history). |
| `chaos backup create [--reason]` | write | Back up the database (VACUUM INTO) into the backups folder (setting data.backup_dir). |
| `chaos backup list` | read | Backups in the backups folder, newest first. |
| `chaos backup restore <name> [--confirm --reason]` | write | Replace the board with a backup. Takes a safety backup first; needs confirm=true. |
| `chaos export` | read | The board as JSON: tables, tags, items (with tags) and non-default settings. |
| `chaos import json <data> [--apply --reason]` | write | Import an export: upserts tables and tags by name, items by key (else table + title), settings by key. Dry run unless apply=true. |
| `chaos denials list [--filter --tag --tag-mode --status --pane --pane-state --since --risk --text --project --tool --state --include-closed --limit]` | read | Tool calls your agents were denied (classifier, the person's no, or a hook), redacted, newest first; identical retries collapse with a count. Read-only: approving is the person's, on the Denied page. |
| `chaos denials show <id>` | read | One denied tool call: redacted input, reason, risk, retries, whether it later succeeded, and the exact text Send to pane and Copy carry. |
| `chaos needs [--sort --desc --filter --tag --tag-mode --status --pane --pane-state --since --risk --text --project]` | read | Everything waiting on the owner's choice: needs-you items and imported prompts, plus panes waiting for input. Read-only; clearing is the owner's. |
| `chaos needs stale` | read | Rows waiting on the owner whose merge or go already happened elsewhere (approved directly, a ledger merge row naming the same PR, MR or sha, every train entry merged, the owner's later row citing it, the item a go names closed), each with its evidence and the line that closes it. Read-only: nothing is closed. |
| `chaos next [--focus --n --state --kind --owner --sort]` | read | Next 3 per focus: the items that need the owner, ranked (a blocking alert pinned first, then the most items waiting on it, then a line only the owner types, a decision, an FYI, then the oldest), each with its one-line ask and the exact line. Read-only; --focus picks one (its tag or title, or none), --n how many (default 3, 0 = all); --state, --kind, --owner and --sort are the Full list's filters. |
| `chaos projects` | read | The owner's projects (open goals with key domain:<id>), one line each: needs-you and blocking counts, agents moving, open runs, tokens today and the next thing for the owner. Narrow any read with --filter project:<id>[,<id>]. Read-only. |
| `chaos goal add <title> [--gate --step --later --table --owner --reason]` | write | Make a goal and its steps in one line: goal add "Launch" --gate "run done" --gate "audit read" --later "policy compare". Gate steps make its landing bar; --step adds plain steps; --later steps are a later phase (off the bar). Prints the next line to type. |
| `chaos goal gate <goal> <steps> [--reason]` | write | Mark steps as gate steps of a goal (its landing bar counts them): goal gate 228 233,234. Ids or short titles; a step not linked yet is linked. |
| `chaos goal later <goal> <steps> [--reason]` | write | Mark steps as later-phase steps of a goal (shown as later, off the landing bar): goal later 228 235. |
| `chaos goal step <goal> <steps> [--reason]` | write | Make steps plain steps of a goal again (neither gate nor later), linking any that aren't: goal step 228 236. |
| `chaos step add <goal> <title> [--gate --later --owner --reason]` | write | Add a step to a goal: step add 228 "write the audit" [--gate \| --later]. The goal by id or a few words of its title; the step lands in the goal's table. |
| `chaos step move <goal> <step> <to> [--reason]` | write | Move a step to another place in its goal's numbered order: step move 228 233 1 puts #233 first. The others keep their order; the move is logged. Reordering is the owner's call: an agent passes --reason quoting the ask. |
| `chaos step done <step> <evidence> [--reason]` | write | Mark a step done with its evidence: step done 233 "run 41 green". The step by id or a few words of its title; prints its goal's landing and the next step. |
| `chaos focus limit [n] [--reason]` | write | How many task groups (goals) the Focus page shows before the rest fold under "N more groups" (default 5): focus limit 5. With no number, prints it. |
| `chaos focus pin <goal> [--reason]` | write | Pin a goal to the top of the Focus page (before blocking and critical-path goals): focus pin 228. Id or title words. |
| `chaos focus unpin <goal> [--reason]` | write | Unpin a goal: it ranks by blocking, critical path and recency again. |
| `chaos act <action> [--item --denial --pane]` | read | Run an agent-safe row action from the board's action registry: copy (the row's prompt or command text) or open (where it would jump; a dry run). Owner actions (paste, submit, ask-master, done, dismiss) are the owner's, on the page. |
| `chaos mine [--k --filter --tag --tag-mode --status --pane --pane-state --since --risk --text --project --short --ids]` | read | What's next for the owner: one ranked list (panes waiting on them, then needs-you items in board order: table rank, pinned, priority, manual order), each with the one-line ask (say "…" / the command), link, pane, age and why it ranks there. Read-only; -k N (default 5, max 10); the shared filter flags apply. --short: one line per item; --ids: the ids, comma-separated. |
| `chaos brief [id]` | read | One screen on one item (with no id: who is waiting on whom, by pane): title, state, owner, phase, blocked-by ids (from its note or latest report), the last report line, the needs-you line, linked MRs (!n), its runs and goals. Read-only; prints text (--json for the fields). |
| `chaos goal <id> [--short --ids]` | read | One goal: live counts (open, needs-you by pane, runs in flight; an umbrella goal counts its phases' items too), its steps counted per phase (a <tag>-p<N> tag; done of total) and the open step ids. --short prints that as text, --ids only the open ids. Read-only. |
| `chaos approvals [--pending]` | read | The owner's decisions on needs-you items' asks: approved (pending until you act), declined, closed (done) or void (the ask changed). --pending lists only what the owner approved and nobody acted on yet: your inbox. Each says where it was sent (sent_to, sent_session) and how (delivery). Act exactly on ask_text at item_revision, then chaos item report <id> "<what I did>" and chaos item done <id> "<evidence>": the pane it was sent to may close it while it's pending. Read-only: deciding is the owner's. |
| `chaos schedules [--fresh --filter --tag --tag-mode --status --pane --pane-state --since --risk --text --project]` | read | Every scheduled task the board can see, read-only: launchd and crontab on this Mac and the Compute hosts, systemd --user timers on Linux hosts, GitLab pipeline schedules of the configured projects, and manual entries; plus always-on services (launchd KeepAlive, enabled systemd --user services). Each with the schedule in words, next and last run, last result (ok, failed, never, unknown), enabled, origin (system, ours, other), creator, owner, note and flags (never ran, failed, inactive, not running, dormant, new); and the schedules agents asked for. --fresh skips the cache; the shared filter flags apply (text, owner as pane, time). |
| `chaos schedule add [--name --where --cron --tz --owner --note --link --reason]` | write | Add a manual schedule, for one the board can't discover (a cloud routine). The owner's is added; an agent's is a request on Approvals that the owner applies (schedule apply <id>). |
| `chaos schedule requests` | read | Schedules agents asked for, waiting for the owner: each with the line to apply it. |
| `chaos schedule apply <id> [--reason]` | write | Apply an agent's schedule request: it becomes a manual schedule, created by that agent. Owner only. |
| `chaos schedule drop <id> [--reason]` | write | Drop a schedule request: the owner, or the agent that asked. |
| `chaos schedule label <key> <origin> [--creator --reason]` | write | Say what a schedule is: ours or system (clears its new flag), optionally who made it. Owner only. |
| `chaos schedule rm <id> [--reason]` | write | Remove a manual schedule by id (discovered ones can't be edited here). Owner only. |
| `chaos schedule sources` | read | Where schedules are discovered: each source, whether it's on, and its last result. |
| `chaos schedule source add <kind> <target> [--reason]` | write | Add a place to discover schedules: host ("local" (this Mac) or a Compute host name (compute.host_ssh)) or gitlab (host/group/project, e.g. gitlab.com/group/project (read with glab)). Owner only. |
| `chaos schedule source rm <kind> <target> [--reason]` | write | Stop discovering schedules from a source (it stays listed as off). Owner only. |
| `chaos goal link <goal> <item> [--contributes --reason]` | write | Link an item to a goal it moves forward (one item can be a step of several goals), with one line on what it adds; linking again updates the line. Agents: your own items (others need --reason). |
| `chaos goal unlink <goal> <item> [--reason]` | write | Unlink an item from one goal (its other goals keep it). Agents: your own items (others need --reason). |
| `chaos goals [--filter --tag --tag-mode --status --pane --pane-state --since --risk --text --project]` | read | The Focus page: each goal (a major ask) with its steps numbered 1..N in its declared order (state, evidence and date when done, pane, what each contributes) and its progress along them (order: done of total, the step it is on now, the next one, how many are stuck). Link your item to a goal with chaos goal link <goal> <item> --contributes "…". Read-only; the shared filter flags apply. |
| `chaos secrets status` | read | Central secrets: the primary machine, each secret (set or not, its fingerprint), the hosts that need it with their last push and check, and the commands. Never a value. |
| `chaos secrets need <name> <host> <path> [--reason]` | write | Declare that a host needs a secret, in which env file (a path it sources). The owner only. chaos secrets push sends it. |
| `chaos secrets unneed <name> <host> [--reason]` | write | A host no longer needs a secret (its file is left as it is). The owner only. |
| `chaos secrets verify [name]` | read | Check each host's copy by fingerprint: present, stale (differs from the last set), missing, unreachable. Agents may run it; it never reads a value. Present proves the push, not that the key works: test that with chaos secrets run NAME -- <a cheap API call>. |
| `chaos secrets allow <name> [--command --reason]` | write | Let a command use a secret through chaos secrets run: its resolved executable and an argument prefix. Shells, env, printenv, cat and interpreters with inline code are never allowed. The owner only. |
| `chaos secrets disallow <name> [--command --reason]` | write | Remove a command from a secret's allowlist. The owner only. |
| `chaos secrets uses [--limit]` | read | Every attempt to use a central secret, newest first: who, session, pane, host, names, the command (redacted), allowed / refused / blocked, why. |
| `chaos game status` | read | Game mode: on or off, XP, level and rank, streak, combo, today's quests, the boss (oldest open item), the next quick win, progress per goal and tag. |
| `chaos game set [on] [--sound --volume --notify --reason]` | write | Turn game mode on or off, or its bell. The owner only. Off is a no-op: nothing scored, nothing printed. |
| `chaos game catchup [since] [--reason]` | write | Score items whose first done nothing scored yet (closed while the mode was off, or by agents before every done counted), each once, now. The owner only. |
| `chaos game theme [name] [--reason]` | write | Game mode's theme: list them, or pick one (copy, art, colors and sounds; never XP or the map). The owner only to pick. |
| `chaos game sounds` | read | Game mode's sounds: each one, which events play it, its synth settings in the current theme (for the page) and its terminal bell pattern. chaos game sound test plays each once. |
| `chaos game map` | read | Game mode's map: zones (tags) with each item as a node, campaigns (goals) with their steps, the boss gate per zone, you-are-here. Layout as plain numbers. |
| `chaos focus close <tag> [--apply --carry --park --close --keep --to --request --reason]` | write | Close a focus (a goal tag): a preview where every open item has its action chosen (carry to the next focus, park, close, keep in another focus), needs-you first, nothing changed. --apply (the owner only) does it in one step; per-row flags change a row; --request N --apply applies an agent's request. Each owning pane then gets one report with its table. Reversible: focus reopen. |
| `chaos focus close preview <tag> [--to --overrides]` | read | Preview closing a focus, for agents: the same table and text as focus close, changes nothing, free to call. --overrides changes rows (12=park,14=keep); --to picks the focus carried to. |
| `chaos focus close request <tag> [--to --overrides --reason]` | write | Ask the owner to close a focus: records the preview (with your overrides and reason) as one needs-you row, "Close <focus>: N items, defaults pre-selected". Only the owner applies it; it expires in 24 h, and one whose items changed is refused with a fresh preview. |
| `chaos focus close notices [tag]` | read | The notices a close or reopen sent: one per owning pane (its items, action, default or choice, reopen line) and the summary for the caller and the master, as plain text and markdown. --tag: that focus's; else the ones addressed to you. |
| `chaos focus close notify <tag> [--reason]` | write | Send the notices a focus's latest close (and its reopen) owes, from its journal row: each owning pane, then the caller and the master. Idempotent: a pane already told gets nothing more. |
| `chaos focus reopen <tag> [--reason]` | write | Reopen a closed focus (the owner only): each item back to its table, needs-you flag, tags and links from before the close, its goals reopened. An item changed since the close is left as it is, and named. |
| `chaos storage status [--machine]` | read | Storage per machine, as on the Compute page's Storage pill: every real volume (size, used, free), the APFS container behind each on macOS (the real shared pool), swap, the main disk's 24 h trend and time to full, the last home-folder scan, and commands that clear regenerable caches (printed, never run). Read-only. |
| `chaos storage scan [machine] [--path --depth --reason]` | write | Scan a folder on a machine for its biggest subfolders: du --depth levels deep (default the home folder, 2), one filesystem, niced, one scan at a time across machines, stopped after storage.scan_timeout_s. The result is kept with its age. du sizes are upper bounds: an APFS clone (a copy-on-write file) counts in full, so deleting it can free far less; df before and after measures what was freed. |
| `chaos storage candidates [machine] [--roots --min-age --caches --scratch --archives]` | read | Audit a machine's git worktrees and clones under --roots (default storage.candidate_roots): tracked changes, untracked files, commits on no remote, last commit age, any process working in it (and its pane). A clean, pushed, unused worktree older than --min-age days is removable; the rest are kept with why. Plus regenerable caches with the command to run (never run by the board). Read-only. Sizes: du upper bound: APFS clones count in full, so removing one can free far less; df measures each batch. |
| `chaos storage clean request [machine] [--candidates --workspaces --older-than --caches --reason --min-age --scratch-older-than --scratch --archives-older-than --archives --all-removable --roots]` | write | Ask the owner to remove worktrees, clean fleetq workspaces or clear known caches: audits the chosen ones now and freezes the plan (what goes, what stays and why, the pane working in each) as one row on Approvals and the Compute page. Only the owner applies it; it expires in 24 h. |
| `chaos storage clean [more] [--request --apply --all --reason]` | write | Apply a clean request (the owner, typed at a terminal; or an agent under the owner's cleanup grant for that machine when it covers every row; never the page): each worktree checked again, the unchanged ones removed with git worktree remove in batches of 5 (branches kept), df before and after each batch in a run record, stopping when a batch frees under storage.clean_min_batch_mb; each owning pane gets a table with the line that recreates its worktree. A recovery card is written for every path before it goes (chaos storage restore). --all: every open clean request on every machine. Without --apply: the plan. |
| `chaos storage clean refile <request> [--reason]` | write | File an expired (or any unapplied) clean request again: its own worktrees, workspaces, caches, scratch folders and archives audited now, under a new id with the same reason. The old one is superseded. |
| `chaos storage clean grants` | read | The owner's cleanup grants: machine, kinds, age, expiry, whether each is live, and its revoke line. Read-only. The owner grants with chaos resources storage grant <machine> --kinds … --older-than N --until DATE. |
| `chaos storage clean revoke <grant> [--reason]` | write | Revoke a cleanup grant (anyone): the next apply under it is refused. |
| `chaos storage recovery [request] [--machine --limit]` | read | Recovery cards of cleaned paths, newest first: what each was (size, files, newest change, who made it), why it was cleanable, what came of it and how to get it back. --request or --machine narrows. Read-only. |
| `chaos storage restore <ref> [--apply --reason]` | write | Show the recovery cards of a clean request (a number) or of a path; with --apply, bring back what can come back into a fresh folder (a worktree from its repository plus the bundle of its unpushed commits and its patch; the gzip copy of small logs) and print the regenerate line for the rest. Never writes over anything; writes a ledger row. |
| `chaos storage find [--machines --dry-run]` | read | Scan now, in the background: the scheduled scan started at once on each machine (all at once). It deletes the safe classes when auto-clean is on (recovery cards first) and lists the rest on the machine's cleanup page. Returns at once; GET /api/storage/find reads each run. |
| `chaos storage apply <machine> [--items --dry-run --reason]` | write | Clean what the last scan listed on a machine: its trivial rows, or --items by id (trivial and careful rows; a dangerous one goes with clean-path, the owner's call). Each checked again, a recovery card before each delete, a ledger row and a notification. No new scan. Runs in the background; GET /api/storage/find reads it. |
| `chaos storage autoclean [machine]` | read | The cleanup scan per machine: the last scan, what it or the last Apply cleaned, how many trivial, careful and dangerous items it listed, the next scan, and whether auto-clean is on. With a machine: its cleanup page, by danger tier. Read-only. |
| `chaos storage clean-path <machine> <path> [--apply --drop-ignored --reason]` | write | Remove one git worktree the owner names, even with unpushed commits or changes: its recovery card (a bundle of the unpushed commits, a patch of the changes, a tar of its untracked files) is written first, and it stays unless the card holds all of that (ignored files only with --drop-ignored); then git worktree remove --force; the branch stays. The owner only, at a terminal or the page with an owner session. Without --apply: what it holds. |
| `chaos storage caches <machine> [--kinds --apply --word --reason]` | write | The board-run caches on a machine (npm, npx, pnpm, yarn, bun, uv, Gradle, Homebrew, Go, pip, Cargo, Docker images and build cache, Xcode, simulators): their size and whether the board may clear them; with --apply, clear them with each tool's own command, a recovery card first, never while a fleetq job runs there. The owner at a terminal, a grant naming the classes, or an agent passing the owner's words with --word. |
| `chaos storage keep <machine> <path> [--off --reason]` | write | Keep a path that needs you (it leaves Needs you on the machine's cleanup page); --off puts it back. Auto-clean never touches those rows either way. |
| `chaos resources [machine]` | read | Each machine's resources for allocation: per kind (storage, memory, CPU, GPU) the capacity, the host's reserve, what is allocated and what is free. Read-only. `chaos resources <kind> capacity\|headroom\|allocations\|allocate\|apply\|grant\|revoke\|release`; storage also has candidates\|request\|history (freeing disk); `chaos storage …` still works. |
| `chaos resources storage capacity [machine]` | read | Storage on each machine (or one): capacity, the host's reserve (resources.reserve), the ceiling, what is allocated and to whom, what is free, and who is waiting. Read-only. |
| `chaos resources storage headroom [machine]` | read | How much storage is free to allocate on each machine (or one): one line each. Read-only. |
| `chaos resources storage allocations [machine] [--holder]` | read | Who holds storage where: live allocations (and the last day's ended ones) and standing grants, by machine or holder. Read-only. |
| `chaos resources storage allocate [machine] [--amount --for --hours --reason]` | write | Ask for storage on a machine for a holder (default: the calling pane) for --hours (default resources.default_lease_h, 24). Granted at once under the owner's standing grant for that holder, machine and kind; otherwise a request the owner applies at a terminal. Refused over the headroom: no over-commit. |
| `chaos resources storage apply <request> [--reason]` | write | Apply a storage request (the owner only, typed at a terminal): an allocation request grants the lease; a cleanup request removes the worktrees and workspaces in measured batches (same as storage clean --apply). |
| `chaos resources storage grant [machine] [--holder --max --until --kinds --older-than --reason]` | write | A standing grant (the owner only, typed at a terminal): one holder may allocate up to --max of storage on one machine without asking, until --until (clamped to grants.max_duration, the default). Bound to its journal row; anyone can revoke it. With --kinds (fleetq-workspaces, fleetq-archives, ci-scratch) and --older-than N instead: a cleanup grant, letting agents apply clean requests on that machine whose every row is of those kinds and idle N days (git worktrees never); chaos storage clean grants lists them. |
| `chaos resources storage revoke <grant> [--reason]` | write | Revoke a standing grant (anyone): no new allocations under it; the live ones stay until released or expired. |
| `chaos resources storage release <allocation> [--reason]` | write | Release a storage allocation (its holder or the owner): free at once. |
| `chaos resources memory capacity [machine]` | read | Memory on each machine (or one): capacity, the host's reserve (resources.reserve), the ceiling, what is allocated and to whom, what is free, and who is waiting. Read-only. |
| `chaos resources memory headroom [machine]` | read | How much memory is free to allocate on each machine (or one): one line each. Read-only. |
| `chaos resources memory allocations [machine] [--holder]` | read | Who holds memory where: live allocations (and the last day's ended ones) and standing grants, by machine or holder. Read-only. |
| `chaos resources memory allocate [machine] [--amount --for --hours --reason]` | write | Ask for memory on a machine for a holder (default: the calling pane) for --hours (default resources.default_lease_h, 24). Granted at once under the owner's standing grant for that holder, machine and kind; otherwise a request the owner applies at a terminal. Refused over the headroom: no over-commit. |
| `chaos resources memory apply <request> [--reason]` | write | Grant a memory allocation request (the owner only, typed at a terminal), checked against the headroom again. |
| `chaos resources memory grant [machine] [--holder --max --until --reason]` | write | A standing grant (the owner only, typed at a terminal): one holder may allocate up to --max of memory on one machine without asking, until --until (clamped to grants.max_duration, the default). Bound to its journal row; anyone can revoke it. |
| `chaos resources memory revoke <grant> [--reason]` | write | Revoke a standing grant (anyone): no new allocations under it; the live ones stay until released or expired. |
| `chaos resources memory release <allocation> [--reason]` | write | Release a memory allocation (its holder or the owner): free at once. |
| `chaos resources cpu capacity [machine]` | read | CPU on each machine (or one): capacity, the host's reserve (resources.reserve), the ceiling, what is allocated and to whom, what is free, and who is waiting. Read-only. |
| `chaos resources cpu headroom [machine]` | read | How much cpu is free to allocate on each machine (or one): one line each. Read-only. |
| `chaos resources cpu allocations [machine] [--holder]` | read | Who holds cpu where: live allocations (and the last day's ended ones) and standing grants, by machine or holder. Read-only. |
| `chaos resources cpu allocate [machine] [--amount --for --hours --reason]` | write | Ask for cpu on a machine for a holder (default: the calling pane) for --hours (default resources.default_lease_h, 24). Granted at once under the owner's standing grant for that holder, machine and kind; otherwise a request the owner applies at a terminal. Refused over the headroom: no over-commit. |
| `chaos resources cpu apply <request> [--reason]` | write | Grant a cpu allocation request (the owner only, typed at a terminal), checked against the headroom again. |
| `chaos resources cpu grant [machine] [--holder --max --until --reason]` | write | A standing grant (the owner only, typed at a terminal): one holder may allocate up to --max of cpu on one machine without asking, until --until (clamped to grants.max_duration, the default). Bound to its journal row; anyone can revoke it. |
| `chaos resources cpu revoke <grant> [--reason]` | write | Revoke a standing grant (anyone): no new allocations under it; the live ones stay until released or expired. |
| `chaos resources cpu release <allocation> [--reason]` | write | Release a cpu allocation (its holder or the owner): free at once. |
| `chaos resources gpu capacity [machine]` | read | GPU on each machine (or one): capacity, the host's reserve (resources.reserve), the ceiling, what is allocated and to whom, what is free, and who is waiting. Read-only. |
| `chaos resources gpu headroom [machine]` | read | How much gpu is free to allocate on each machine (or one): one line each. Read-only. |
| `chaos resources gpu allocations [machine] [--holder]` | read | Who holds gpu where: live allocations (and the last day's ended ones) and standing grants, by machine or holder. Read-only. |
| `chaos resources gpu allocate [machine] [--amount --for --hours --reason]` | write | Ask for gpu on a machine for a holder (default: the calling pane) for --hours (default resources.default_lease_h, 24). Granted at once under the owner's standing grant for that holder, machine and kind; otherwise a request the owner applies at a terminal. Refused over the headroom: no over-commit. |
| `chaos resources gpu apply <request> [--reason]` | write | Grant a gpu allocation request (the owner only, typed at a terminal), checked against the headroom again. |
| `chaos resources gpu grant [machine] [--holder --max --until --reason]` | write | A standing grant (the owner only, typed at a terminal): one holder may allocate up to --max of gpu on one machine without asking, until --until (clamped to grants.max_duration, the default). Bound to its journal row; anyone can revoke it. |
| `chaos resources gpu revoke <grant> [--reason]` | write | Revoke a standing grant (anyone): no new allocations under it; the live ones stay until released or expired. |
| `chaos resources gpu release <allocation> [--reason]` | write | Release a gpu allocation (its holder or the owner): free at once. |
| `chaos resources storage candidates [machine] [--roots --min-age --caches --scratch --archives]` | read | Audit a machine's git worktrees and clones under --roots (default storage.candidate_roots): tracked changes, untracked files, commits on no remote, last commit age, any process working in it (and its pane). A clean, pushed, unused worktree older than --min-age days is removable; the rest are kept with why. Plus regenerable caches with the command to run (never run by the board). Read-only. Sizes: du upper bound: APFS clones count in full, so removing one can free far less; df measures each batch. |
| `chaos resources storage request [machine] [--candidates --workspaces --older-than --caches --reason --min-age --scratch-older-than --scratch --archives-older-than --archives --all-removable --roots]` | write | Ask the owner to remove worktrees, clean fleetq workspaces or clear known caches: audits the chosen ones now and freezes the plan (what goes, what stays and why, the pane working in each) as one row on Approvals and the Compute page. Only the owner applies it; it expires in 24 h. |
| `chaos resources storage history [machine]` | read | The last 20 storage requests (cleanups and allocation requests) with their state and what came of them. Read-only. |
| `chaos identity list [--provider --state --machine --pool]` | read | Every identity (a login, as a reference): provider, handle, method, location (a directory, alias, Keychain item or secret name, never a value), machine, billing route and cap, health, grants and seats. Read-only. |
| `chaos identity status [id]` | read | One identity (or the summary by provider): health with its age, expiry, the last 5 uses, live grants, leases and repo bindings, and the login line. Read-only. |
| `chaos identity add <provider> <name> [--method --location --machine --route --cap-usd --cap-period --pool --seats --transport-of --verify --dry-run --reason]` | write | Record an identity (the owner, at a terminal): a reference, never a credential. Creates its own directory (0700) under <data dir>/identities/<provider>/<name> unless --location says where (default = the tool's normal home). An API-key identity points at a board secrets NAME and needs --cap-usd. Prints the login line. --dry-run shows what it would add. |
| `chaos identity verify [id] [--provider --due --reason]` | write | Run the read-only status checks (gh/glab auth status in the identity's directory, claude auth status, codex login status, npm whoami, ssh -T, the secret's fingerprint): state, handle, plan and expiry are kept; raw output never is. A wrong account reads mismatch; a login that needs the owner raises a needs-you item on Approvals. Agents may run it. |
| `chaos identity env <id>` | read | The env `identity run` sets (locations only, plus the credential variables it unsets), for spawn wrappers. The owner, or an agent whose live grant has no scope limit. |
| `chaos identity grant <id> [--holder --scope --until --reason]` | write | Let one holder (a pane, or #item) run commands as an identity (the owner, at a terminal): optional --scope command prefixes (required for API-key identities), until --until (at most 14 days). Bound to its journal row; every use is logged; anyone can revoke it. |
| `chaos identity revoke <grant> [--reason]` | write | Revoke an identity grant (anyone: revoking only ever removes access). |
| `chaos identity repo <repo> [id] [--reason]` | write | Bind a repo to the identity it pushes as (the owner, at a terminal); the pre-push account check reads it before git config chaos.account. With only --url, prints the binding (read-only). |
| `chaos identity retire <id> [--reason]` | write | Retire an identity (the owner, at a terminal): hidden, its grants revoked; the tool's login store is left as it is and the line to clear it is printed. |
| `chaos identity uses [id] [--limit]` | read | Every attempt to run as an identity, newest first: who, pane, machine, the command (redacted), allowed or refused, why. Read-only. |
| `chaos identity lease [id] [--pool --for --hours --reason]` | write | Hold a seat on an identity (or the first healthy one with a free seat in --pool) for --hours, through the resources ledger: the owner, or a holder with a live grant on it. Refused when no healthy seat is free. |
| `chaos identity release <lease> [--reason]` | write | Release an identity lease (its holder or the owner). |
| `chaos identity need <item> <provider> [--handle --pool --clear --reason]` | write | Declare that an item's work needs an identity of a provider (optionally one handle or a pool); placement and the page use it. --clear removes it. |
| `chaos identity import [--dry-run --reason]` | write | Propose identities from today's setup (the shared gh config's accounts, ssh aliases for git hosts, the default Claude and Codex homes): prints the lines for the owner to type. It never logs in and never reads a credential. |
| `chaos version next` | read | The next release version and why: from the changelog fragments (changelog.d/<slug>.<kind>.md) and the Unreleased section, by the bump rules in docs/releasing.md. Read-only; local tags only. |
| `chaos jobs rollup [--since]` | read | fleetq's jobs summed per pane, per class (check:tests, check:run, …) and per project over a window: jobs, failed, CPU seconds (the compute cost), wall time, queue wait, peak memory; and each pane's CPU per day for the last 7 days. The same read as `jobs`. Read-only. |
| `chaos jobs [--state --host]` | read | Every unit of work across machines: fleetq's jobs (running, queued, and the last 24 h) and the board's runs that didn't go through fleetq, each with state, queue, machine, pane, item, times, CPU, peak memory, exit, disk delta and a reason in plain words; fleetq's queue strip; heavy work not via fleetq. Read-only; never changes fleetq. |
| `chaos plugin list` | read | The plugins the board knows: whether each is installed, its version, its contract and whether the board speaks it, what it asks for and what the owner granted. Read-only. |
| `chaos plugin grant <plugin> <permissions> [--expires --reason]` | write | Grant a plugin exact permissions (the owner only, typed at a terminal), for --expires (default 30d; a duration or none, clamped to grants.max_duration). Bound to the plugin's manifest and binary: a new binary drops it. |
| `chaos plugin grants [--plugin]` | read | Every plugin grant, newest first, and why each one no longer counts (expired, revoked, binary changed). Read-only. |
| `chaos plugin revoke <grant> [--reason]` | write | Revoke a plugin grant. Anyone may; the plugin's reads stop at once. |
| `chaos fleet [--short]` | read | Every agent, grouped by table: its state (waiting on you, limited, stale, running, idle, paused), its item, its open executor jobs and the oldest wait, and when it last reported; the counts row; the executor's queue strip and plugin line. Read-only. --short prints one line per agent. |
| `chaos cleanup` | read | The pending storage clean and focus close requests, each with the owner's exact apply line, and one line of disk per machine (free, %, time to full). Read-only; applying stays the owner's. |
| `chaos decide <title> [--project --kind --recommended --chosen --basis --status --why --evidence --link --at --attach --caption --reason]` | write | Add a row to the decision ledger: what was decided or done, the recommended path, what was chosen, on what basis (owner[:"<words>"], grant:<name>, standing:<name>, default, judgment, owner-only[:<what>]), its status and evidence. A row applied or pending the owner needs --chosen; a decision kind (decision, recommendation, design, policy, rule, settings, spend, release, identity) needs --recommended, and an action row without one records "only path". Attributed to the calling pane; append-only (correct with decide supersede). |
| `chaos decide supersede <id> [--title --project --kind --recommended --chosen --basis --status --why --evidence --link --at --reason]` | write | Correct or move on a row: a new row that supersedes it, with what changed (--status, --chosen, --evidence, …) and the rest carried over. --status reversed is the owner's only. |
| `chaos decide start <title> [--agent --project --kind --basis --recommended --why --evidence --link --status --reason]` | write | Open a row of work for a background agent: status in progress, attributed to the calling pane, with the agent (--agent, or the title's word before its colon). Prints its id; end it with decide finish. Kind defaults to run, basis to judgment. |
| `chaos decide finish <id> [--status --recommended --chosen --why --evidence --link --reason]` | write | End a row in progress: a row that supersedes it with how it ended (--status applied, pending owner or held), what was done, the evidence, and how long it ran. |
| `chaos decide grant <name> [--scope --exclude --project --evidence --reason]` | write | Record a grant the owner gives (the owner only, at a terminal): its name, scope and exclusions, so action rows cite it with --basis grant:<name>. Recording the same name again supersedes the old grant. |
| `chaos decide kind <kind> <summary> [--reason]` | write | Add a kind of ledger row (an open set): its name and what it is. |
| `chaos decide import <file> [--dry-run --reason]` | write | Import a ledger file (the owner or the master): tab-separated, columns date, project, kind, title, recommended, chosen, basis, status, evidence. Every line is checked first and nothing is written if one fails; a line already imported (same date, project and title) is skipped, so importing twice adds nothing. |
| `chaos decide backfill-fields [--dry-run --apply --reason]` | write | Backfill the fields rows were written without (the owner or the master): each current row applied or pending the owner with no chosen gets a supersede row with chosen read from its title and evidence, recommended "only path" for an action row, and the reason "backfill: field not recorded at write time". Only adds rows; --dry-run (the default) lists them, --apply writes them. |
| `chaos decisions [--project --kind --basis --status --actor --since --sort --all --text --grant --link --goal --active]` | read | The decision ledger: current rows (--all adds superseded ones), filtered by --project, --kind, --basis, --status, --actor, --since, --grant, --link or --text, sorted by --sort at\|project\|kind\|status, with counts per basis. Read-only. |
| `chaos decisions kinds` | read | The kinds a ledger row can be (built in, and those added with decide kind). Read-only. |
| `chaos decision <id>` | read | One ledger row in full: recommended, chosen, basis (and the grant it cites), status, evidence, links, and what superseded it. Read-only. |
| `chaos decide review [--goal --basis --differs --missing --project --text --all]` | read | What waits for the owner's review: every row an agent wrote (any basis, the owner's word included; not grants, not the owner's own rows), oldest first, a run folded under its start row, with the cursor (last reviewed, N new since) and a mark where chosen differs from recommended. Read-only. |
| `chaos decide ok <ids> [--reason]` | write | Mark rows reviewed (the owner, at a terminal or on the page): one review row of its own covers them. chaos decide ok 12,13. |
| `chaos decide question <id> <text> [--reason]` | write | Ask about a row (the owner): a needs-you item with your words, owned by the pane that wrote the row and linked to it, and its review row. |
| `chaos decide reverse <id> [--why --chosen --evidence --reason]` | write | Reverse a row (the owner, at a terminal or on the page): a row that supersedes it with status reversed and your reason. It records the call; undoing the work is a separate step. |
| `chaos decide link <id> <goal> [--reason]` | write | Link a row to a goal (the owner): an owner row that puts it under that goal's Ledger; the row itself never changes. |
| `chaos grants [--source]` | read | Every grant in force: ops grants, external allow rules with an expiry, identity grants, resource allocation grants, cleanup grants, tailnet devices allowed onto the board and the ledger's grant rows, each with when it ends and the exact line that revokes it. Read-only; --source keeps one kind. |
| `chaos grants review [--all --limit]` | read | The grant ledger's agent self-grants, newest first: what each granted, which pane and harness, whether it still stands and the line that revokes it, and how many came since the owner's last review. --all lists every grant row (the owner's too). Read-only. |
| `chaos grants reviewed [--reason]` | write | Mark every agent self-grant so far as reviewed (the owner, at a terminal or on the page): its own ledger row. A mark from an agent's shell is recorded but doesn't reset the count. |
| `chaos grants revoke <id> [--reason]` | write | End a grant from its grant-ledger row (D<id>): the store's own revoke (ops, identity, approval, cleanup, resources, plugin, an allow rule). Anyone may: it only takes access away. Writes the revoke row. |
| `chaos grant list [--domain --resource --holder --self --no-expiry --all --rules]` | read | Every grant in force, one shape for every kind (domain, resource, target, scope, until, who made it, state, ledger rows), grouped by domain, with the deny and ask rules that come before any grant. --domain, --resource, --holder (what covers one pane), --self (agent self-grants), --all (ended ones too). Read-only. |
| `chaos grant show <id>` | read | One grant by its id (G42, or a store id like ops:3): every field, its ledger rows, and the lines that revoke and extend it. Read-only. |
| `chaos grant explain [command] [--for --cwd --what]` | read | Why a command would run or not, for a pane: every gate it meets in order (the board's rules, then the resource's grants), each with its decision and reason ("covered by grant G42 until …", "needs an owner approval", "denied by rule …"), and the line that would allow it. --what explains an owner approval instead. Read-only. |
| `chaos grant kinds [domain] [resource]` | read | What a grant can name: every domain and resource with its grammar, and for one resource its kinds with their aliases (caches:brew is caches:homebrew). A typo gets did-you-mean. Read-only. |
| `chaos grant can <pane>` | read | What one pane can do: every grant that covers it, by domain, and the deny and ask rules that stop it. Read-only. |
| `chaos attach <kind> <id> <file> [--caption --reason]` | write | Attach a screenshot, image, short clip or PDF to a row (item, report, decision, run, goal, approval): stored content-addressed on this board, metadata stripped, its hash in the media ledger. |
| `chaos media list [--kind --id --project --since]` | read | The attachments on this board, newest first: hash, type, size, who attached them and what they are linked to. Filter by --kind, --id, --project or --since (days). |
| `chaos media show <sha>` | read | One attachment by its hash (or 8+ leading characters): its facts, its file path on this machine, and every row it is linked to. |
| `chaos media open <sha> [--go]` | read | Where an attachment opens: the board URL and its file; --go opens it on this machine. |
| `chaos media rm <sha> [--reason]` | write | Remove an attachment for good: its file goes, a tombstone row stays in the media ledger. The owner only. |
| `chaos media verify` | read | Re-hash every attachment and walk the media ledger's chain and the decision rows' hashes: a swapped, edited or missing file shows here. |
| `chaos media clean request [--older-than --reason]` | write | Ask the owner to remove attachments older than N days that no open row links (an open item or goal, a live decision, a run in flight, an open approval). Request only: the owner applies. |
| `chaos media clean [--request --apply --reason]` | write | Apply a media cleanup request (the owner only): each file is checked again and removed; a tombstone row stays for each. |
| `chaos shot <page> [--select --attach --caption --out --allow-remote --reason]` | write | Screenshot a page of the local board (a page name, a path or a local URL; --select a CSS selector for one element) with the headless capture driver, and attach it with --attach <kind> <id>. Remote URLs are refused. |
| `chaos link [page] [--project --filter --item --lane --d --media --target]` | read | The deep link to a board view: page, project scope, filter, an item, an Approvals lane, a ledger row, an attachment, or any jump-palette target. Prints the URL; changes nothing. |
| `chaos view [page] [--project --filter --item --lane --d --media --target --tab --clear]` | read | Show a view in the owner's open board tabs (the same flags as link). A tab with Follow agent views on switches to it; every other tab shows a banner with Go. Journaled (chaos view log); changes no board data. --clear drops a pushed highlight. |
| `chaos view log [--limit]` | read | Views pushed to the owner's tabs, newest first: who, what, when, which tabs. |
| `chaos approval request <what> [--for --sha --cap-usd --why --reason]` | write | Ask the owner to approve one exact action for your pane (one of: "merge <ref> at <sha>", "merge train <name> at <digest>", "go #<item>", "hold #<item>", "release <version> at <sha>", "paid run <what> via <billing route> cap $<n>", "apply request <id>", "move <ask> at <digest>"). It shows in Approvals → Decide with the line the owner types; an agent can't approve it. |
| `chaos approval check [what] [--pane --sha --cap-usd --use --move]` | read | Before acting: does an owner approval cover this exact action for your pane? --use consumes one use and writes the ledger row (cite A<id> in your report). Exit 1 when it doesn't count, with why. |
| `chaos approval relay <what> [--for --quote --sha --cap-usd --until --reason]` | write | The master only, by its board token: write a single-use owner approval for one exact action for one pane, quoting the owner's words verbatim. Never publishes, settings, logins, secrets, grants or applies. |
| `chaos approval revoke <id> [--reason]` | write | Revoke an owner approval. Anyone may: it only takes a permission away. |
| `chaos approval decline <request> [--reason]` | write | The owner declines a pane's approval request, at a terminal. |
| `chaos approval show <id>` | read | One owner approval: its action, pane, uses, end, who approved it, each use, and whether it counts now (and why not). |
| `chaos approval list` | read | Pending approval requests (with the line the owner types) and live owner approvals. |
| `chaos approval passkeys` | read | The passkeys that approve from the owner's phone, and whether approvals are phone-only. Enrolling and revoking are the owner's, at a terminal: chaos approval enroll, chaos approval passkey revoke <id>. |
| `chaos train show <name>` | read | A merge train: its entries in order (repo, number, expected head, required checks), its digest, and the one approval line that covers it. |
| `chaos train list` | read | Merge trains in the ops folder, each with its digest and its last run. |
| `chaos train run <name> [--dry-run --reason]` | write | Merge a train's PRs/MRs in order under ONE owner approval ("merge train <name> at <digest>"): each must keep its head, be rebased on its target (or rebased by the forge with an identical patch, when allowed), be mergeable and have its checks green; each merge is pinned to the head and gets a ledger row. Stops at the first failure with why and the owner's line. --dry-run checks only. |
| `chaos spawn <name> [--repo --brief --model --window --project --branch --base --basis --reason]` | write | Start an agent pane: a git worktree under spawn.worktrees_root, a new session running spawn.command (cmux), the brief pasted once the CLI is ready, the pane registered in the fleet with its project and brief, a ledger row. Refuses a folder the agent CLI doesn't trust instead of prompting. |
| `chaos spawn list` | read | Panes started with chaos spawn: name, worktree, branch, brief, project, session and whether the brief was pasted. |
| `chaos follow poll [--source --force --reason]` | write | One pass of the step pollers: for each open item linking a PR, an MR or a fleetq job (fleetq:<id>), a merge closes it, green or failed checks and a finished job are reported, once each. Only the providers in follow.providers poll, each on its own clock with rate-limit backoff. --force runs a poller early (never during a backoff). |
| `chaos follow list` | read | What the step pollers follow: the items whose link is a PR, an MR or a fleetq job, the enabled providers, and each poller's next pass and backoff. |
| `chaos ask add <text> [--item --why --doc --title --where --op --args --unblocks --count --link --goal --step --closes-step --cost --cap --done-when --fold --after --at --reason]` | write | File a move only the owner can make (it shows numbered under Your moves, top of Focus): the exact text to type or click, where (chat: say it to the master here; terminal; board: a board button, --op), what it unblocks, its cost class and a done-detector. Placed once by how many things it unblocks, then age; it keeps that place until moved. Agents file; the owner closes. e.g. chaos ask add "chaos identity grant github/acct --holder master --scope gh" --where terminal --cost credential --unblocks "13 PRs" --link 12 --done-when ledger:grant:github/acct |
| `chaos ask edit <id> [--why --doc --text --title --where --op --args --unblocks --count --link --goal --step --closes-step --cost --cap --done-when --after --reason]` | write | Edit an open move: --why (plain words: what this decision is, and what happens after the owner makes it: who acts next, what runs, what it costs), --doc (docs and launch packs it rests on), or any field ask add takes. Only the fields given change; each edit is ledgered. Agents fill WHY when they file. e.g. chaos ask edit 7 --why "Grants the master's gh login for 7 days, so the fleetq PRs can merge; nothing runs until a merge word." |
| `chaos ask list [--goal --all]` | read | Your moves: every open move only the owner can make, numbered in their stored order (a fold of same-action asks counts once), each with its exact text, where, cost, what it unblocks, its goal step and "after #n". Files the owner queues' rows (Decide, ledger rows pending the owner, approval requests) and closes asks whose done-detector fired first. --goal keeps one goal's moves (their numbers kept); --all adds the closed ones. |
| `chaos ask done <id> [why] [--reason]` | write | The owner marks a move done (its detector usually does this alone). With --closes-step on the ask, its goal step is marked done too. Owner (or master) only. |
| `chaos ask drop <id> [why] [--reason]` | write | The owner drops a move that no longer stands (the ask changed, or won't happen). Owner (or master) only; a filed queue row stays dropped. |
| `chaos ask move <id> <to> [--reason]` | write | Move an open move to another number: ask move 7 1 puts ask 7 first. The others keep their order; the move is ledgered. The owner's call: an agent passes --reason quoting the ask. |
| `chaos canvas snapshots [view] [--goal --run]` | read | A map's snapshots (every canvas.snapshot_min minutes when it changed, and before destructive board actions), oldest first: when, its hash, its size and why. Read-only. |
| `chaos canvas at [view] [--time --format --style --goal --run]` | read | A map as it was at a time (--time 2h, 1d or a date: the newest snapshot at or before it), rendered like chaos canvas (--format text, mermaid, json, svg, compact); each node marked changed or removed since, and the ids added since. Read-only. |
| `chaos canvas snapshot [--reason]` | write | Take a snapshot of every map now (the ledger and each open goal's), skipping those unchanged since their last one, and prune past the retention settings. |
| `chaos canvas [view] [--format --style --dir --goal --run --project --projects --kind --basis --status --actor --text --all]` | read | Draw a view as a graph spec, or render it. ledger: the goals and each one's newest runs and rows; --goal <id> a goal's runs and rows; --run <id> one run's rows. --format json (the spec), svg, mermaid (--style flowchart or mindmap), text (a tree; a node with more under it names the command that opens it) or compact (a phone). Read-only. |
| `chaos canvas node <view> <id> [--goal --run --project --projects --kind --basis --status --actor --text --all]` | read | One node of a canvas view in full: for a ledger row every field, recommended and chosen, evidence, versions, and the review actions open to the owner. Read-only. |
| `chaos canvas state <view> [--pin --unpin --focus --dir --viewport --reset --goal --run --reason]` | write | Change your saved state for a view (kept in the board's database, per view, user and page; the map autosaves through it): --pin <id>:<x>,<y>, --unpin <id> ('*' every pin), --focus <id> ('' none), --dir LR\|TB, --viewport <x>,<y>,<zoom> ('' none), --reset. Last write wins. |
| `chaos canvas views` | read | The views the canvas service draws, with their params and the formats it renders. Read-only. |
| `chaos panes audit [--rec]` | read | Every cmux window, workspace and tab with what decides close, merge or keep: kind, title, age, last activity, what runs (agent and its state, a command), CPU and memory, the board pane and its last ledger row, a handoff note, a markdown tab's file, duplicates and dead local links (a URL on this machine nothing listens on); a recommendation with its reason per tab and per workspace. Read-only. |
| `chaos panes close [targets] [--apply --force --reason]` | write | Close cmux tabs or workspaces: the ids named, or every close the audit recommends. Previews by default; --apply is the owner's and writes one ledger row per close; a tab with a running process (an agent or a command) also needs --force, typed by the owner. Never your own pane. |
| `chaos panes merge [workspaces] [--into --apply --reason]` | write | Merge small cmux workspaces into another: each workspace named (or each the audit recommends) moves its tabs into --into (or the audit's target), and an emptied workspace closes. Previews by default; --apply is the owner's and writes one ledger row per move. |
| `chaos ask show <id> [--live]` | read | One move in full, as its page shows it (/work/move/<id>): the exact line and its number, WHY, the cost, what it unblocks (the goal step as step N of M, the items and agents waiting), the evidence (each PR or MR it names, the ledger rows with recommended and chosen, the docs it cites, read inline), its done-detector and how it stands, and its history. --live reads each PR and MR's state from its forge (forge.repos). |
| `chaos card kinds` | read | The card kinds: the Board's built-in cards (one each, a table card per table) and the generic kinds anyone adds with chaos card add (query, metric, note, link, canvas), each with its params, default size and min and max. |
| `chaos card list [--all]` | read | The Board's cards you see (or --all, every card), in default reading order: id, key, kind, title, source, who added it and who sees it. |
| `chaos card show <card>` | read | One card: its row, and for a query or metric card what it shows now. |
| `chaos card add <kind> [--title --source --rows --columns --template --text --link --size --for --project --goal --recommended --basis --key --reason]` | write | Add a card to the Board: a generic kind (query, metric, note, link, canvas; chaos card kinds). With --key the same call again updates it (idempotent). Agents may add cards; each add is a ledger row (kind card). Remove yours when done: chaos card rm <key>. |
| `chaos card edit <card> [--title --source --rows --columns --template --text --link --size --for --project --goal --recommended --basis --reason]` | write | Change a card (its creator or the owner; a built-in card: the owner, title and size only). A ledger row (kind card). |
| `chaos card rm <card> [--recommended --basis --reason]` | write | Remove a card from the Board (its creator or the owner; built-in cards are hidden instead). A ledger row (kind card). |
| `chaos card data [--card]` | read | What the generic cards you see show now (query rows and counts, metric numbers), or one card's. |
| `chaos card move <card> [--before --to --breakpoint --reason]` | write | Move a card in your Board layout: --before <card> (it takes that card's place and the rest make room) or --to x,y (grid cells). A ledger row (kind card). |
| `chaos card resize <card> <size> [--breakpoint --reason]` | write | Resize a card in your Board layout to WxH grid cells (within its kind's min and max). A ledger row (kind card). |
| `chaos card hide <card> [--breakpoint --reason]` | write | Hide a card in your Board layout (it stays in the catalogue; chaos card unhide brings it back). A ledger row (kind card). |
| `chaos card unhide <card> [--breakpoint --reason]` | write | Show a hidden card again in your Board layout, at its last place. A ledger row (kind card). |
| `chaos layout list [--user]` | read | Your Board layouts: each breakpoint (desktop, laptop, phone) custom or default, with how many cards it places differently, and your presets (and those shared with you). |
| `chaos layout show [breakpoint] [--user]` | read | One Board layout resolved: every card's place (x, y, w, h on the breakpoint's grid), hidden or not, and what is custom. |
| `chaos layout save <breakpoint> [--diff --placements --user --reason]` | write | Save your Board layout for a breakpoint: a diff from the cards' default places, {card key: {x, y, w, h, hidden, settings}}, or the whole layout as placements [{id, x, y, w, h, hidden}]. Sizes are clamped to each card's min and max; places are packed; a field equal to the default is dropped. The page saves this way as you drag. |
| `chaos layout reset [breakpoint] [--user --reason]` | write | Reset your Board layout to the cards' default places: one breakpoint, or all three. Kept in the history, so undo brings it back. |
| `chaos layout history [breakpoint] [--limit]` | read | Your layout's versions on a breakpoint, newest first: when, who, what (save, reset, undo, restore, preset, a card move) and how many cards each places differently. |
| `chaos layout undo [breakpoint] [--reason]` | write | Undo your last layout change on a breakpoint; again to keep going back. |
| `chaos layout restore <version> [--reason]` | write | Put a past version of your layout back (chaos layout history lists them); itself a new version. |
| `chaos layout preset list` | read | Your layout presets, and presets other users shared with you (with who shared them). |
| `chaos layout preset save <name> [--reason]` | write | Save your current layouts (all three breakpoints) as a named preset; the same name again replaces it. |
| `chaos layout preset use <name> [--from --reason]` | write | Switch your layouts to a preset: yours, or one shared with you (--from its user). Undo goes back per breakpoint. |
| `chaos layout preset share <name> <with> [--reason]` | write | Share one of your presets with another user (the owner, or pane:<name>); they see it in their preset list and can switch to it. Their own layout stays theirs. |
| `chaos layout preset delete <name> [--reason]` | write | Delete one of your presets (and its shares). |
| `chaos ask answer <id> <text> [--reason]` | write | Answer the owner's question on a move (Ask why on its page): the answer shows on the move page under the question. |
| `chaos token list` | read | Live agent tokens: pane, role (agent or master), who minted it, last used. Never the token itself. |
| `chaos token revoke <which> [--reason]` | write | Revoke a pane's agent token (by pane or T<id>). Anyone may: it only takes a permission away; the master's unused relayed approvals stop counting. |
| `chaos ask brief <id> [--markdown --live]` | read | A move's agent brief: who filed it, the owner's decision in his words, what to do (the action, pinned heads, the cap, the order), why (WHY, the goal step, live PR and MR states), how to verify it, the rules (the owner-path gate, merge only reviewed work, no spend past the cap), the approval and its check line, and the links. Enough to continue in any pane. --markdown for the markdown variant. |
| `chaos ask inbox` | read | Your inbox of owner decisions: the moves you filed that the owner approved, rejected, held or asked about, with the check line for an approval. Read it when the board couldn't paste a decision into your pane. |
| `chaos move <pane> [--to --dry-run --force --no-checkpoint --wait-s --reason]` | write | Move a running agent pane to another machine (compute.host_ssh) and continue the same session there: checkpoint, sync (git bundle + patch + the transcript), start under the machine's session host, verify, switch the cmux tab; closes nothing here until the new session answers. --dry-run checks and plans only. The owner or the master. |
| `chaos move ready <pane> [--reason]` | write | A pane being moved says it has written its handoff and stopped at a clean point; the board then syncs and resumes it on the target. |
| `chaos move status [pane] [--all --tail]` | read | Pane moves: step, machine, session host, the attach command and the Remote Control link. --tail N (the owner) shows a moved session's last lines. |
| `chaos move cancel <pane> [--reason]` | write | Call off a pane move before it switches: stops a session it started on the target and tells the pane to carry on here. |
| `chaos health connection [machine] [--since]` | read | Connection health per machine (compute.host_ssh), from the probe every health.conn_probe_s: up or down now, ssh and tailscale ping times, direct or relayed, and each drop in the window with its start, length and likely cause (laptop offline, relayed, host unreachable); this machine's own sleep gaps are listed apart and never count as drops. Read-only. |
| `chaos network devices` | read | The tailnet's devices (from the tailscale plugin): online or not, OS, last seen, tags, node ID, and whether each may open the board (owner, viewer) under network serve. Read-only. |
| `chaos network add <device> [--role --reason]` | write | Let a tailnet device open the board under network serve, as owner (the owner's page rights) or viewer (read-only). The owner only, at a terminal of their own. The device is named by its node ID, MagicDNS name or host name and stored by its node ID; never the board's own machine. |
| `chaos network remove <device> [--reason]` | write | Take a device off the board's tailnet allowlist; its page sessions end. Anyone may: it only takes access away. |
| `chaos network serve <action> [--reason]` | write | on: serve the board on the tailnet (tailscale serve, HTTPS on 443, tailnet only, never funnel) for the allowed devices; the owner only, at a terminal, and refused while no device is allowed. off: stop (anyone). status: the address, what 443 serves, the listener. |
<!-- ops:end -->
