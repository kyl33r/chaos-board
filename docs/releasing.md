# Versions and releases

Chaos Board has two version numbers:

- The **release**, `X.Y.Z`. `package.json` is its only source.
- The **store schema**, an integer. `SCHEMA` in `version.ts` holds it.

`chaos --version` prints both, plus the code hash: `chaos 0.2.0 (schema 1, code 1a2b3c4d5e6f)`. `chaos
status` shows the release the running server started with and the schema. Every page shows both in its
footer, as does `/api/health` (`release`, `schema`).

## What each part of the release number means

The board has three surfaces: the CLI and MCP tools, the store (the SQLite file), and the pages. A release
raises one part of `X.Y.Z`, following [Semantic Versioning](https://semver.org/).

| Part | Raise it when the release… | Examples |
|---|---|---|
| Major (X) | …breaks something that worked: a caller, a file or a habit has to change. | A command, flag, MCP tool or JSON field is removed or renamed. A field's meaning changes. A store change is not additive (a dropped or renamed column). A page route goes away. A default changes so that existing data acts differently. A permission rule refuses what it used to allow. |
| Minor (Y) | …adds something, and nothing that worked breaks. | A new command, flag, field, MCP tool, page, setting or table. An additive schema change. |
| Patch (Z) | …only fixes or tidies. | A bug fix with no new surface. Docs, tests, wording, styles. No schema change. |

While the major is 0, a breaking change raises the minor. Its changelog entry is listed under **Changed**
and starts with **Breaking:**.

## The store schema

The schema number goes up by one in any release that changes a table: a new table, column or index. This
applies whether `store.ts` makes the change or a module's own `ensure()` does.

When the board opens a database file, it writes the schema number into the file (`PRAGMA user_version`). It
only ever raises that number. `chaos --version` names the file's schema when it differs from the code's.

**Migration note.** Every migration is additive and runs when the board opens the file:

- `CREATE TABLE IF NOT EXISTS` makes new tables;
- `ALTER TABLE … ADD COLUMN` adds columns, after the board checks they are missing.

Nothing is dropped or rewritten in place, so a newer board opens an older file without a step from you.
There is no downgrade. An older board can open a newer file, but it ignores the tables and columns it doesn't
know. Back up before upgrading across a schema change: `chaos backup create`.

| Schema | Release | Change |
|---|---|---|
| 1 | 0.2.0 | First numbered schema: everything up to 0.2.0, including focus closes, close requests and close notices, and storage (`storage_samples`, `storage_scans`, `storage_clean_requests`). |

## Preview a change before it lands

To look at a branch on real data without touching the live board, serve the branch's checkout read-only against a
copy of the database:

```sh
mkdir -p /tmp/board-preview && sqlite3 "$(chaos status --json | jq -r .db)" ".backup /tmp/board-preview/board.db"
CHAOS_PREVIEW=1 CHAOS_DB=/tmp/board-preview/board.db CHAOS_DATA_DIR=/tmp/board-preview bun cli.ts serve --port 4900
```

A preview runs no loop (no import, pane sync, process poller, identity checks or grant sweeps) and refuses every
request but a GET, the few read ops the pages load with, and what the viewer arranges on a page (the Board's layout,
the map's layout and the display settings: page order, folds, theme, a page's filters), which it keeps in its own copy
(403 "preview: read only" for the rest), so no button reaches a pane, a host or a store. `/api/health` says `preview: true` and the Board shows a "preview" chip. What the poller would add
(CPU per machine, fresh process reads) shows as of the copy.

## Seeing a change on your own board

The live board runs from its own checkout, so a change merged to main can be seen there at once, without a
release:

```sh
chaos update
```

The command works in five steps. When one fails it says which, what the error said, and the server's log
(`logs/serve.log` next to the database); a smoke check that fails also prints the log path.

1. **Fetch.** It fetches origin. If origin's main is ahead, it fast-forwards the checkout. If the checkout is
   ahead of origin (commits not pushed yet), it keeps them and checks them as they are. If both moved, it
   stops and asks you to rebase.
2. **Check the schema.** If the database was last opened by a newer schema than the code's, it stops. If
   the code's schema is newer, it makes a backup first.
3. **Restart.** It restarts the live board: through its OS service when one is installed
   (docs/service.md), else as a plain process.
4. **Smoke check.** It checks that:
   - `/api/health` answers, running the new code;
   - every page URL answers with the page;
   - every page script loads;
   - an old URL redirects;
   - the main APIs answer;
   - every page script loads together in one shared scope, so a script that would break the page is
     caught.
5. **Roll back on failure.** If any check fails, it undoes the fast-forward (`git reset --keep` to the commit
   before) and restarts again. It prints each failed check. It never rolls back commits it didn't move.

It prints the commit before and after, and the build. Run it after every push.

**The build.** `chaos --version`, `chaos status` and the page footer show the release and how far the
checkout is past it, for example "0.2.0 + 4 commits (9fa1c2e)", from `git describe`. On a release tag it is
the release alone, and changed files add ", changed files". A release is for people who install from GitHub;
the owner's own board is always on main.

## Changes go in fragments

Several panes land changes at the same time, so no one edits a shared changelog section. Each change adds
one file, `changelog.d/<slug>.<kind>.md`:

| Kind | Use it for |
|---|---|
| `added` | A new command, flag, page, setting or table. |
| `changed` | Different behaviour of something that exists. |
| `fixed` | A bug fix. |
| `removed` | Something taken away. |
| `security` | A fix or a change for safety. |
| `breaking` | A change that makes a caller, a file or a habit change. |

The file holds one entry: one bold lead sentence that says what changed for the person using the board,
then the facts. For example, `changelog.d/nav-tab-order.added.md`:

```
**The page tabs can be dragged into any order, and the number keys follow.** The order is saved, …
```

Entries still written under `## [Unreleased]` in CHANGELOG.md keep working, and the release adds them to its
notes too. The pre-push hook prints an advisory, without refusing, when a push changes code or pages and adds
no fragment.

## The next version

The release works the version out from the kinds of the changes waiting:

| Changes | Before 1.0 | From 1.0 |
|---|---|---|
| breaking or removed | minor | major |
| added or changed | minor | minor |
| fixed or security only | patch | patch |

`chaos version next` and `scripts/release.sh --next` print the next version and why, for example "0.3.0:
added: a minor". `chaos status` shows it too: "v0.2.0 (4 unreleased fragments, next: 0.3.0)".

## Cutting a release

```sh
GIT_AUTHOR_NAME=<public name> GIT_COMMITTER_NAME=<public name> scripts/release.sh auto --host <ssh host> --fleetq <label>
```

The release commit and the tag carry the name of the person who runs the script, and the guard checks the
tag's header too, so run it under the name the repo publishes.

The version argument is one of:

- `auto`: the version the fragments call for;
- `patch`, `minor` or `major`: that step;
- an explicit `X.Y.Z`. It must be the next patch, minor or major of the newest version. To skip ahead, add
  `--force-version`.

Whatever the argument, the version must be above the highest tag on origin. The script reads origin's tags
with `git ls-remote`, after a fetch. When another pane has released meanwhile, `auto` and the named steps
count from that pane's version.

The script checks, and stops at the first check that fails:

1. You are on `main` (or on `release/X.Y` for a hotfix), with a clean tree, and origin's branch is contained
   in `HEAD`.
2. `package.json` equals the newest tag on this branch.
3. There is something to release, and every fragment is well formed.
4. The pre-push guard passes over the tree and every commit not yet on origin: private names, merge-request
   numbers, secrets and commit emails.
5. The test suite passes on `--host`, from a copy of `HEAD` sent over ssh (`git archive`), never on the
   machine running the script. With `--fleetq <label>`, `bun test` runs as a fleetq job with that label.
   `--test-command <cmd>` runs a command here instead, for a repository with no test host.

Then it:

1. sets `package.json` to the version;
2. writes the dated section from the fragments and the Unreleased entries, grouped by kind. When the store
   schema changed since the last tag, the section names the change. It also updates the compare links;
3. deletes the fragments it used;
4. commits `release: vX.Y.Z`, with no trailer lines, and tags `vX.Y.Z` (annotated, with the notes);
5. runs the guard on the tag;
6. prints the lines a person runs:

```sh
git push --atomic origin main v0.3.0
git for-each-ref --format='%(contents:body)' refs/tags/v0.3.0 | gh release create v0.3.0 --repo <owner>/chaos-board --verify-tag --title v0.3.0 --notes-file -
```

The script never pushes, and it never reads or holds a credential.

### Two panes at once

- **The lock.** `.git/chaos-release.lock` holds the pid, host and start time of the release running now, so
  a second release refuses to start. A lock older than 30 minutes (`--lock-stale-min`), or one whose process
  on this host has died, is taken over.
- **When origin moves.** After tagging, the script fetches again. If origin's branch moved, or someone took
  the tag, it deletes its own tag, undoes its release commit and rebases the branch onto origin. It then works
  out the version again (the next free one), checks and tests again, and cuts again. It does this once; if
  origin moves a second time, it stops and says so. A tag is never overwritten. A rebase with conflicts stops
  for you to resolve.

### Candidates, dry runs, hotfixes

- `--dry-run` changes nothing (it reads origin with `ls-remote`, not a fetch). It prints the version, the
  notes and the lines it would run.
- `--pre rc` cuts a release candidate, `0.3.0-rc.1`, then `-rc.2`, and so on. It sets `package.json` and
  tags the candidate with the notes, but keeps the fragments and leaves CHANGELOG.md as it is. `--promote` cuts
  the candidate's own release, `0.3.0`, from those fragments. The `gh` line then adds `--prerelease`.
- A hotfix for an older release, while `main` has moved on, goes on a maintenance branch:

```sh
git switch -c release/0.2 v0.2.0
git cherry-pick <the fix and its changelog.d fragment>
scripts/release.sh --from v0.2.0 patch --host <ssh host>
```

  The script tags `v0.2.1` on `release/0.2`. It also commits that version's section into `main`'s CHANGELOG.md,
  among the older versions, and drops any of the hotfix's fragments that `main` also has. The push line then
  pushes both branches: `git push --atomic origin release/0.2 main v0.2.1`.

## Keeping the version and the tags in step

Two checks hold `package.json` equal to the newest tag on its branch, with no CI:

- `test/version.test.ts` fails when `package.json` differs from the newest `v*` tag reachable from `HEAD`.
- The pre-push hook refuses a tag `vX.Y.Z` whose commit's `package.json` says anything other than `X.Y.Z`.

## The changelog

`CHANGELOG.md` follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), with a `### Breaking`
heading first when a release has one, and `### Store schema` when the schema changed. The entries come from
the fragments. Each starts with one bold sentence that says what changed for the person using the board.
They use generic examples only, and the pre-push guard checks them like any other file.
