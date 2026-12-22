# Changelog

All notable changes to this project are listed here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- **Agents can preview and request a focus close, and the panes hear back.** `focus close preview` and
  `focus close request` are open to agents. A request waits as one needs-you row that only the owner applies.
  An out-of-date request is refused with a fresh preview. Each owning pane gets one report with a table of its
  items, and the caller and the master get a summary. A reopen sends the same notices.
- Board: tables for kinds of work, items in priority order, Inbox for imported items, Parked tables.
- Items: title, brief, owner pane, link, needs-you flag, pin, agent priority P0–P3, stable keys for
  idempotent upserts, history of every change with actor and reason.
- Tags: many-to-many, colours, pill priority; a strict name gate (a–z 0–9 with single - _ ., 1–24
  chars; invisible, bidi, emoji and look-alike characters refused by codepoint); tag manager; pane tags.
- Filtering and search: one grammar for the filter bar, Ctrl-K and the CLI (`tag:a tag:b`, `tag:a,b`,
  `-tag:x`, `is:needs`, `is:running`, `pane:`, `table:`, `state:`, `sort:`, `!123`).
- Sorting: manual, created, updated, title, priority, needs-you first, tokens used.
- Item status: running, needs you, blocked, queued, unowned, parked, done; a legend.
- Detail drawer, keyboard control, group by tag, move to top or bottom.
- Compute page: hosts, runners, jobs and queue from fleetq, with optional per-host process probes.
- Stats page: token usage per item, table and pane from local agent transcripts (usage fields only),
  reloads, throughput.
- Secrets page: a metadata-only inventory of credentials with existence and login-state checks.
- Panes: every live agent pane with state, tags and context size.
- Themes: Light, Dark, Candy, SynthWave '84, Tokyo Night, Night Owl; contrast checked by tests.
- CLI (`chaos`) over one operation registry shared with the UI, with JSON in and out, typed errors,
  exit codes, batches and a generated agent guide; UI ⇄ CLI parity enforced by tests.
- Settings and all other state in SQLite; neutral defaults; restart and fresh-install tests.
- Responsive layout from 360 px to wide screens and at browser zoom.
