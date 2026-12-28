# Event-driven steps: items that follow their PR, MR or job

An item whose link names a pull request, a merge request or a fleetq job moves when that thing happens. A merge
closes the item; a pipeline or a job reports on it. Nobody has to come back and tick it.

## What is followed

Only an open item whose `link` is exactly one of:

| Link | Followed by |
| --- | --- |
| `https://github.com/<owner>/<repo>/pull/<n>` | the GitHub poller (`gh`) |
| `https://<host>/<group>/<project>/-/merge_requests/<n>`, host in `follow.gitlab_hosts` | the GitLab poller (`glab`) |
| `fleetq:<job id>` (or its first 8 characters) | the fleetq poller |

Set it with `chaos item update <id> --link …`. Nothing is matched by title or by guess. A GitLab link is read from
its own host (`glab api --hostname <host>`).

## What happens

| Event | The item |
| --- | --- |
| The PR or MR merged | done, with the merge as evidence |
| It was closed without merging | a report |
| Every check on its head passed | a report, once per head |
| A check on its head failed | a report naming the checks, once per head |
| The job succeeded | done for a `run` item; a report for any other |
| The job failed, timed out or was cancelled | a report with why |

A needs-you item is never closed by a poller: it gets a report, and the owner closes it, as before. Each event
acts once; a later pass doesn't repeat a report.

## Turning it on

Nothing polls by default. The owner lists the pollers that run:

```sh
chaos settings set follow.providers '["github", "gitlab", "fleetq"]'
```

The fleetq poller also needs the owner's `jobs.read` grant to the fleetq plugin (docs/plugins.md).

A pass is one command. Run it on a schedule (docs/schedules.md), for example every five minutes:

```sh
chaos follow poll
```

## Rate limits

Each provider has its own poller and its own clock.

- A poller runs at most every `follow.interval_s` seconds (default 300). `--force` runs it early.
- A pass checks at most `follow.max_per_pass` links (default 30), the ones checked longest ago first, so a long
  list is covered over a few passes. A link the forge can't read (a deleted PR, a renamed repo) is noted and
  passed over; it doesn't hold up the others.
- GitHub's remaining request budget is read first (`gh api rate_limit`, the lower of the REST and GraphQL
  budgets). When a pass would bring it near the limit, the poller waits for the reset instead.
- A rate-limit answer from a forge backs that poller off until the budget resets (at least a minute), then
  doubling, at most an hour. `--force` never cuts a backoff short. The other pollers carry on.

`chaos follow list` shows what is followed, which pollers are on, and each poller's next pass and backoff.

## Commands

```
chaos follow list
chaos follow poll [--source github|gitlab|fleetq] [--force]
```
