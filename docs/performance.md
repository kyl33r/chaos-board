# Performance: how a page loads fast

The board answers its pages from the database on every read. Most reads take a few milliseconds; a few reach another
program or host (fleetq, `ps`, ssh probes, launchd over ssh, the transcript scan) and take up to a second. This page
says how the board keeps those off a page load, and how to measure a change.

## Read snapshots

`snapshot.ts` keeps the last answer of a read and hands it out again until it could be different:

- **A table it read changed.** Every table has three triggers that bump its row in `table_versions` on insert,
  update and delete. Writes from any process count: the CLI, an agent, the importer, the poller. While an answer is
  built, every SELECT it runs is noted; the tables those statements name (a view's base tables, for a view) are the
  answer's dependencies. The answer is stale as soon as one of their versions moves.
- **Its time ran out.** The clock, files and other hosts are not in the database. Each snapshot has a time to live,
  at most the refresh its widget had before it was cached, so no answer is older than it could be before.
- **Never for its own writes.** A read that caches what it fetched (a probe's `cache` row, the scan's offsets) is
  stamped with the version it left, so its own write doesn't make it stale at once.

The cache is a pure function of the database: drop it (restart the server) and the next read builds the same answer.
The triggers cost about 12 µs per row written.

A **slow** snapshot (one that reaches another program or host) is never waited for once it exists: the last answer
comes back and a rebuild starts in the background (stale-while-revalidate). A **lazy** one is served stale the same
way when only its time ran out; after a write it is always rebuilt first, so a change made on the board shows at once.

## The Board's overview

`GET /api/overview` is every glance widget's data in one answer: each source (`OVERVIEW_SOURCES`) as its own URL
answers it, from its snapshot.

- `?have=<mark>` sends back the mark of what the page holds (each source and the hash of its answer). Only the
  sources whose hash changed come back; nothing changed is a 304 with no body.
- `pending` names a slow source with no answer yet (the first read after a start); its widget says "reading…" until
  it lands.
- `Server-Timing` says, per source, whether this request hit the snapshot, built it, served it stale or found it
  pending, and what it cost (the browser's network panel shows it).
- The server builds the overview once at start, so the first page load paints from snapshots.

**Push, not polling.** While a tab listens on the live stream (`/api/events`), the stream's 500 ms tick rebuilds, in
the background, any source a page asked for in the last two minutes whose tables changed or whose time ran out. When
an answer changes, the stream sends `overview`; the page then asks with its mark and gets only that source. The
page's own timer (30 s) is a fallback for a closed stream. A widget source the server does not list (a widget newer
than the server) is still read on its own URL at its own pace.

## /api/state

The Board's tables come from `/api/state`, a snapshot too: rebuilt when a table it read changes, at most 15 s old,
with the machines (kept in memory by their own loop) added fresh. It carries an ETag; the same answer again is a 304,
and the page skips parsing and rendering it.

## Static files

`index.html` tags every script and stylesheet with the build (`?v=`). A file requested with the current build and
unchanged since the server started is sent with `cache-control: immutable`, so a reload reads it from the browser
cache with no request. Any other file is checked each time and answered 304 while its size and mtime are unchanged.

## Measuring

The numbers behind this page came from three probes, kept outside the repository:

- a headless browser load of `/work/board`, cold (empty cache) and warm (a reload): every request with its bytes,
  server time and start order, when each widget first painted with data, and the page's script, style and layout
  time;
- each endpoint timed one at a time with `curl`;
- each endpoint's handler run against a copy of the database with every SQL statement counted and timed, and every
  process spawned or URL fetched on the request path listed.

Run them against a preview (`CHAOS_PREVIEW=1`, docs/releasing.md) on a copy of the database, never the live board.
