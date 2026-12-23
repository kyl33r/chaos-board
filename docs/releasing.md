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

## Cutting a release

You always name the version. There is no default bump.

```sh
GIT_AUTHOR_NAME=<public name> GIT_COMMITTER_NAME=<public name> scripts/release.sh 0.2.0 --host <ssh host> --fleetq <label>
```

The release commit and the tag carry the name of the person who runs the script, and the guard checks
the tag's header too. Run it under the name the repo publishes. A tag that names a private word is refused,
and the script then undoes its own commit and tag.

The script checks, and stops at the first check that fails:

1. The version is `X.Y.Z` and higher than `package.json`'s. Tag `vX.Y.Z` is free here and on origin.
2. You are on `main` with a clean tree. Origin's `main` is contained in `HEAD`.
3. `package.json` equals the newest tag.
4. The changelog's Unreleased section has entries.
5. The pre-push guard passes: private names, merge-request numbers, secrets and commit emails, over the
   tree and every commit not yet on origin.
6. The test suite passes on `--host`. The script copies `HEAD` to that host over ssh (`git archive`) and
   runs `bun test` there, never on the machine running the script. With `--fleetq <label>`, `bun test` runs
   as a fleetq job with that label, queued and load-limited like any other job; the label must place it on
   `--host`.

Then it:

1. sets `package.json` to the version;
2. moves the Unreleased entries under `## [X.Y.Z] - <today>`, and updates the compare links at the end of
   the changelog;
3. commits `release: vX.Y.Z`, with no trailer lines;
4. tags `vX.Y.Z` (annotated, with the changelog section as its message), and runs the guard on the tag;
5. prints the two lines a person runs.

The script never pushes, and it never reads or holds a credential:

```sh
git push --atomic origin main v0.2.0
sh scripts/release-notes.sh 0.2.0 | gh release create v0.2.0 --repo <owner>/chaos-board --verify-tag --title v0.2.0 --notes-file -
```

`scripts/release-notes.sh X.Y.Z` prints that version's changelog section without its heading. That text is
the GitHub release body. The person who creates the release runs `gh` with their own login.

## Keeping the version and the tags in step

Two checks hold `package.json` equal to the newest tag, with no CI:

- `test/version.test.ts` fails when `package.json` differs from the newest `v*` tag in the clone.
- The pre-push hook refuses a tag `vX.Y.Z` whose commit's `package.json` says anything other than `X.Y.Z`.

## The changelog

`CHANGELOG.md` follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). New work goes under
`## [Unreleased]`, in Added, Changed, Removed, Fixed or Security. Each entry starts with one bold sentence
that says what changed for the person using the board. One or two plain sentences can follow. Entries use
generic examples only, and the pre-push guard checks them like any other file.
