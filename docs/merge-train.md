# Merge trains: one approval for a batch of merges

A merge train is a list of pull requests (GitHub) and merge requests (GitLab), merged in order under one owner
approval. The owner types one line for the whole batch. The train checks each entry before it merges it, merges
it pinned to the head it checked, and stops at the first entry that fails.

## The train file

One file per train, `<name>.train.toml`, in the ops folder (setting `ops.dir`, or `CHAOS_OPS_DIR`). The folder
sits outside the repo, so repository names never enter it.

```toml
provider = "github"          # the default for every entry; each entry may name its own
method   = "squash"          # merge, squash or rebase (default merge)

[[pr]]
repo   = "org/app"
number = 12
head   = "aa618261c0de4b7e9f3a2d1c5b6e7f8091a2b3c4"   # the full head you reviewed
checks = ["test", "lint"]    # the required checks, by name

[[pr]]
provider = "gitlab"
host     = "gitlab.example.com" # only for a GitLab other than glab's default
repo     = "group/sub/lib"
number   = 7
head     = "bb03c1d2e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9"
checks   = ["pipeline"]      # GitLab: "pipeline" is the whole pipeline; a job name is one job
rebase   = true              # the forge may rebase it onto its target (see below)
```

A train holds at most 25 entries, and an entry may appear once. `[[mr]]` is accepted in place of `[[pr]]`.
A head is the full 40-character sha: a short prefix could be matched by a commit made to match it. GitLab
entries take `merge` or `squash`; the project's own settings decide fast-forward.

## The approval

`chaos train show <name>` prints the entries, the train's digest and the line the owner types:

```sh
chaos approve --what "merge train batch-1 at 3f9c0a12b7de4a6f81c2d3e4f5a6b7c8" --for <pane>
```

Read the list (`chaos train show <name>`) before you type the line: the line names the digest, not the entries.
When a pane asks for the approval (`chaos approval request --what "merge train <name> at <digest>"`), its card in
the Decide lane of Approvals lists the entries under the line, in merge order: repo, ref and head sha (12
characters), read from the train file as it is now. If the file no longer hashes to the digest the pane asked
about, the card says the list changed and the pane must ask again; if the file can't be read, it says why. The
same entries are in the row's brief, so `chaos needs` shows them too.

The digest is a hash of every field that decides what merges: each entry's provider, repo, number, head, required
checks, method, rebase setting and host, in order. It is 32 hex characters (128 bits). Editing anything in the list changes the digest, so the old
approval no longer covers it. The grammar is `merge train <name> at <digest>` (docs/owner-approvals.md).

## A run

```sh
chaos train run <name> --dry-run    # checks every entry; merges nothing, consumes nothing
chaos train run <name>
```

For each entry, in order:

1. It is open. An entry already merged at its listed head is skipped.
2. Its head is the listed head.
3. It is not behind its target. When it is behind and the entry has `rebase = true`, the forge rebases it
   (`gh pr update-branch --rebase`, or GitLab's rebase endpoint). The train then compares the patch before and
   after: the same files with the same changed lines, ignoring hunk positions (like `git patch-id`). An
   identical patch continues at the new head; a changed one stops the train. So does a patch the forge can't
   show in full (a large or binary file, a file list at the forge's cap), and an entry still behind after its
   rebase because the target moved.
4. The forge says it can merge (no conflict, no blocking rule).
5. Every required check passed on that head. Pending checks are waited for, up to `train.wait_min` minutes.
6. Merge, pinned: `gh pr merge --match-head-commit <head>`, or GitLab's merge with `sha=<head>`. A push in
   between makes the forge refuse the merge.
7. A ledger row: kind `merge`, basis `owner:approval A<id>`, the PR's URL as evidence.

A required check counts as passed only when every check of that name passed: two workflows with a job of the
same name both have to pass. When the forge queues the merge instead of merging (a merge queue), the train writes
a `queue` row and stops; running it again resumes, finds the entry merged at the same head and goes on.

The approval is consumed once, right before the first rebase or merge. A dry run consumes nothing.

**When it stops.** The run ends at the first entry that fails, with the reason and the owner's line. The ledger
gets a `held` row. Examples:

| Stop | Owner line |
| --- | --- |
| No approval | `chaos approve --what "merge train <name> at <digest>" --for <pane>` |
| The head moved | review it, set the new head in the file, then approve the new digest (printed) |
| A required check failed | fix it; the new head needs a new approval |
| Behind, rebase not allowed | rebase it, or set `rebase = true` and approve the new digest |
| The rebase changed the patch | review it at the new head, then approve the new digest |

**Resuming.** Running the same train again, with the list unchanged, resumes under the approval the stopped run
consumed. Entries that merged are skipped. A run that stopped before its first rebase or merge consumed nothing,
so the next run consumes the approval then. A resume needs all of: the newest run of that list for that pane
stopped (a finished train never resumes), the approval it recorded names this exact train and pane, a use of it by
that pane is on record, and it is not revoked or expired and its row and journal entry still check out.

## Who can run it

- A pane holding a live owner approval for the train's exact text, for that pane.
- The owner at a real terminal, with no approval.

`train run` is class A1 in audit mode (docs/permissions.md): an agent needs an allow rule for it, and the train
still requires the approval behind that rule. `train show` and `train list` are reads.

## What it will not do

- Push, force-push, or rewrite a branch itself. A rebase is the forge's own, and only for an entry that allows it.
- Merge a head it didn't check, or an entry after one that failed.
- Read or pass a token: `gh` and `glab` use their own logins.

## Commands

```
chaos train list
chaos train show <name>
chaos train run <name> [--dry-run]
```
