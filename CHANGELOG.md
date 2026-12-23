# Changelog

All notable changes to this project are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/). The release process and the version policy are in
[docs/releasing.md](docs/releasing.md).

## [Unreleased]

### Added
- **The page tabs can be dragged into any order, and the number keys follow.** The order is saved, Alt+Shift+←
  and → move the current tab, and Settings has **Reset tab order**. A hidden tab gives up its number, and a
  stored order with a retired or a new page still works.
- **fleetq's workspaces are a storage provider.** The Storage pill shows each host's lanes, caches and job
  folders with what is old. `storage candidates` lists them, and a clean request can include them. The owner's
  apply runs `fleetq clean`, honours fleetq's pins and refusals, and measures each host with df.
- **Heavy work that skipped fleetq is flagged "not via fleetq".** The Compute page, `chaos procs` and
  PROCESSES.md show it, each with the line that resubmits it through fleetq.

## [0.2.0] - 2026-12-23

### Added
- **The Compute page shows storage, and warns before a disk fills.** Each machine shows its real volumes,
  the APFS container behind them, swap, a 24 h trend with the time until full, and its biggest folders from a
  bounded, on-demand scan. Regenerable caches come with the command to clear them, which the board never runs.
  Below 10% free, a Needs You item opens, and it closes itself once the disk recovers. Runs show how much disk
  they used.
- **Agents can audit worktrees and ask for a cleanup; only the owner removes.** `storage candidates` lists
  each worktree's changes, untracked files, commits on no remote, last commit and any process in it. `storage
  clean request` freezes a plan as one needs-you row. The owner's apply checks each worktree again, removes the
  unchanged ones with `git worktree remove` in batches of 5, measures each batch with df, and tells each pane
  how to recreate its worktree.
- **Each machine card shows CPU, memory, GPU and storage gauges.** Pills pick the detail tables for every
  machine at once, and the choice is kept in the URL. GPU use is read where the OS allows it, and shown as not
  readable otherwise.
- **The board has a release version and a store schema version.** `chaos --version`, `chaos status`,
  `/api/health` and every page's footer show them. `package.json` is the single source of the release. The
  database file records the schema it was opened with.
- **Releases are cut by one script that never pushes.** `scripts/release.sh X.Y.Z --host <host>` checks the
  tree, the changelog, the private-name guard and the tests on another host, as a fleetq job with `--fleetq`. It then bumps, rolls the
  changelog, commits and tags, and prints the push and `gh release` lines. `scripts/release-notes.sh` prints
  the release body.
- **Agents can preview and request a focus close, and the panes hear back.** `focus close preview` and
  `focus close request` are open to agents. A request waits as one needs-you row that only the owner applies.
  An out-of-date request is refused with a fresh preview. Each owning pane gets one report with a table of
  its items, and the caller and the master get a summary. A reopen sends the same notices.
- **A focus closes in one step, and reopens.** `chaos focus close <tag>` previews every open item with its
  action already chosen (carry, park, keep or close). The owner applies it in one transaction, and `focus
  reopen` restores it from the journal.
- **The Compute page shows memory per machine.** Each machine shows free, active, inactive, wired and
  compressed memory, what "available" means there, and the pressure level. A table lists the top processes
  by memory with the run, item or pane that owns them. A big process nobody owns gets a kill line to copy.
- **The Focus page shows what waits on you, by pane, with live goal counts.**
- **Audit mode classes every command, and a hash-chained journal records each decision.** An agent's
  command runs, or is refused, by its class. The owner reviews the journal with `chaos perms review`.
- **A command allowlist replaces `--as owner`.** `chaos perms` edits the allow, ask and deny rules. A hook
  blocks changes made to the file from outside the board.
- **Compact reads for the master and panes.** `chaos brief`, `--short` and `--ids` print one line per item
  instead of JSON.
- **Runs: one record of what runs on each machine, whatever started it.**
- **The Compute page lists the processes on each machine, each tagged to its board item.** Probes read
  only when due, share one ssh connection per host, and show their last read, cadence and next read. A
  process can belong to several items. Duplicate commands are flagged.
- **A command can run on a host with a secret, and the value travels over ssh stdin only.** Output comes
  back whole, in order and scrubbed. One primary machine keeps the values and pushes them to the hosts.
  Agents run allowed commands with a secret but never read it, and every attempt is logged.
- **Game mode (off by default).** Closing items earns XP, streaks, combos, quests, milestones and a boss
  fight. The web page adds a realm map, quest log, character sheet, effects, sound and a digest.
- **The Focus page shows each goal and the steps that get it there.** A list view puts one row per step
  under phase headers. One item can be a step of several goals.
- **Work items are one primitive.** One lifecycle, one kind registry and one event ledger cover every kind.
  Sources are adapters with one upsert.
- **Every work-item row has ✓, ✗ and a reply box.** ✓ approves and says what it approves. ✗ deletes, with
  Undo and a Deleted section. A reply names what it answers. Approvals to a busy pane are queued, and the
  pane an approval went to may close the item. Items only the owner can run get Copy command and Open
  terminal.
- **Agents keep items current.** Every ✓ and reply carries a track line. Rows show the latest report, and
  a closing pane leaves a hand-off.
- **The Schedules page lists every scheduled task the board can see, read-only.**
- **`chaos mine` ranks what's next for the owner in one list.**
- **`chaos up`, `down` and `status` run the board from anywhere.** `up` restarts a board that runs older
  code.
- **The Needs You page puts your choices beside denied tool calls.** Denied calls can be sent to a pane,
  copied or dismissed.
- **Pages stay live across windows.** Changes arrive over server-sent events, and items open in pop-out
  windows, item pages, split views and column views.
- **The Settings page holds one keymap, appearance, board behaviour, backups and export and import.**
- **One filter row under the nav works on every page.**
- **Screenshots and a demo video come from a fictional demo board.**

### Changed
- **Panes keep their identity across a cmux restart.** Panes are named by session, with one row per
  surface, and closed surfaces leave the list.
- **Rows leave at once on every page.** Live changes and row actions reload the page you're on.
- **Feedback appears where you're looking:** on the row, else at the top center.
- **A needs-you flag ends with its item.**

### Removed
- **`--as owner`.** `chaos perms` is the only route to grant an agent a command.
- **The Continue button and the Allow rule button on denied rows.**

### Security
- **The pre-push guard keeps private work out of the public repo.** It checks the pushed tree and the
  messages of new commits for private words and merge-request numbers. It also runs a secret scan and checks
  commit emails, and it refuses the private history branch. A release tag must match its `package.json`.

## [0.1.0] - 2026-12-10

### Added
- **The board.** Tables for kinds of work, items in priority order, an Inbox for imported items, and Parked
  tables.
- **Items.** Each item has a title, brief, owner pane, link, needs-you flag, pin and agent priority P0–P3.
  Stable keys make upserts idempotent, and every change is recorded with its actor and reason.
- **Tags.** Tags are many-to-many, with colours and pill priority. A strict name gate allows a–z, 0–9 and
  single `-`, `_` or `.`, 1–24 characters, and refuses invisible, bidi, emoji and look-alike characters. A
  tag manager and pane tags come with it.
- **One filter and search grammar.** The filter bar, Ctrl-K and the CLI share it (`tag:a tag:b`,
  `tag:a,b`, `-tag:x`, `is:needs`, `is:running`, `pane:`, `table:`, `state:`, `sort:`, `!123`).
- **Sorting.** Manual, created, updated, title, priority, needs-you first and tokens used.
- **Item status.** Running, needs you, blocked, queued, unowned, parked and done, with a legend.
- **A detail drawer and keyboard control.** Group by tag, and move to top or bottom.
- **The Compute page.** Hosts, runners, jobs and queue from fleetq, with optional per-host process probes.
- **The Stats page.** Token usage per item, table and pane from local agent transcripts (usage fields
  only), reloads and throughput.
- **The Secrets page.** A metadata-only inventory of credentials with existence and login-state checks.
- **Panes.** Every live agent pane with its state, tags and context size.
- **Themes.** Light, Dark, Candy, SynthWave '84, Tokyo Night and Night Owl, with contrast checked by tests.
- **The CLI (`chaos`).** One operation registry shared with the UI, with JSON in and out, typed errors,
  exit codes, batches and a generated agent guide. Tests enforce UI ⇄ CLI parity.
- **State in SQLite.** Settings and all other state live in SQLite, with neutral defaults and restart and
  fresh-install tests.
- **A responsive layout.** From 360 px to wide screens, and at browser zoom.

[0.1.0]: https://github.com/kyl33r/chaos-board/commit/598468f
[Unreleased]: https://github.com/kyl33r/chaos-board/compare/v0.2.0...HEAD
[0.2.0]: https://github.com/kyl33r/chaos-board/releases/tag/v0.2.0
