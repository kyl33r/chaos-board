# Processes

The Compute page's Processes section lists every process on each machine the board knows. That's this
machine, plus each host in `compute.host_ssh`, reached with `compute.host_probe`. Each process shows the
board item it works for. Processes nest under the process that started them.

```
chaos procs                 # JSON: per machine, the process tree with tags (system processes folded)
chaos procs --md            # the same as markdown
chaos procs --item 164      # only the processes tagged to item 164
chaos proc tag 41234 164    # tag a process (and everything under it) to item 164
chaos proc tag demo-run 164 # tag every process whose command contains "demo-run"
chaos proc untag demo-run
```

The page and the CLI only read. Nothing here stops a process.

## How it reads

The server reads each machine every `procs.poll_s` seconds (default 30) while someone is watching: a Compute
page asked for processes or runs within the last minute, or a run on the run record is running. Otherwise it
reads every `procs.idle_poll_s` seconds (default 300; 0 stops reads while idle). Opening the Compute page
switches to the faster interval at once. A machine that doesn't answer is read again after twice the wait
each time, up to 10 minutes. It shows as **unreachable** with the error. It never shows as an empty list,
and it never shows old rows.

Each machine gets one call per pass. That call runs one `ps` for the whole process table, then reads working
directories for this user's processes outside system and app paths (`/System`, `/Applications`, `/Library`,
`/usr/libexec`, `/usr/sbin`, kernel threads), never zombies, at most 300 a pass. The working directories come
from one `lsof -d cwd -p <pids>` on macOS and from the `/proc/<pid>/cwd` links on Linux. The output ends
with an end marker, so a read cut off part-way counts as a miss, whatever the last command's exit code.
Remote machines get the same script over ssh. When `compute.host_probe` is ssh with no `ControlPath` of its
own, process reads, probes and schedule reads share one master connection per host (sockets under
`/tmp/chaos-ssh-<uid>/`, kept 15 minutes after the last use). Process environments are never read: no
`ps e`, no `/proc/*/environ`.

A pass that read a machine tags the processes, updates the run record and writes `procs.md_path` (default
`PROCESSES.md` in `data.dir`), the same text as `chaos procs --md`. The write is atomic: a temporary file,
then a rename. A markdown viewer that watches the file shows it live. The poller checks every 5 seconds whose
turn it is. A check with no machine due does nothing else.

`GET /api/procs` serves the last pass with an ETag. The page polls every 10 seconds and gets 304 until the
next read.

### Cost

`bun scripts/procs-cost.ts [--reps N]` measures one pass per machine: wall and CPU time of the read on each
machine, ssh with and without the shared connection, the bytes read and served, and the board's own work.
`sh scripts/procs-soak.sh <seconds>` runs a scratch server (a fresh database with only this board's host
settings, so it can't reach cmux) and prints its CPU per hour, children included.

## Redaction

A command line is redacted while it is parsed. The raw text is never kept, served or written. These are
blanked to `[redacted]`:

- The value of any flag whose name says token, password, pass, secret, key, auth, credential, cookie,
  session or bearer, as either `--token VALUE` or `--token=VALUE`.
- The value of `NAME=value` when the name looks like a key (`KEY`, `TOKEN`, `SECRET`, `PASS`, `AUTH`,
  `CRED`, `COOKIE`, `SESSION`), or when the value itself looks like a secret.
- The words after an `Authorization:` header.
- Any word the secrets value-guard flags (`valueReason` in `secrets.ts`: known token prefixes, credential
  patterns, UUIDs, high-entropy runs), and anything `redact()` catches.

Inline JSON (an `--mcp-config={…}` with an env block, for example) becomes `{…}`. If the value-guard
still flags the redacted line, the whole command shows as hidden.

## Tags

Each process gets the first tag that applies, in this order:

1. **Explicit.** A tag the owner set with `chaos proc tag`, or with **tag** on an unassigned row.
   - A pid tag lasts while that process lives. Its start time is checked, so a reused pid doesn't inherit it.
   - A text tag matches the redacted command.
   - Tags are kept in `proc-tags.json` in `data.dir`.
2. **fleetq job.** A child of a fleetq runner that started within 3 seconds of a running job on that host
   takes the job's `pane=` label. That pane's item is the item it claimed, or else the item it owns that was
   updated last.
3. **Path.** The working directory is under a prefix in `procs.path_items` (prefix → item id; the longest
   prefix wins). Set it with `chaos settings set procs.path_items '{"/path/to/run": "164"}'`.
4. **Pane.** A Claude process on this machine whose pid is a known pane's. Its item is found the same way
   as for a fleetq job.

A process with no tag of its own inherits its parent's (shown with a dashed chip). Untagged ones show as
**unassigned**, with a **tag** button.

A process with its own explicit or path tag that has run for `runs.process_min_s` (default 300) becomes a
run on the run record (docs/runs.md). A process at `runs.heavy_cpu`% or more for `runs.heavy_min` minutes
with no tag and no run is **untracked heavy**: `chaos procs` warns about it, PROCESSES.md lists it first,
and the Compute page shows it under Runs.

Board rows show **⚙ N running** when processes are tagged to the item. It links to `/compute?item=<id>`.

## Folding

init and launchd (pids 0 and 1) always fold, so their children are the roots. Processes of system users
(root, `_…`, daemon, nobody) and shells under 10 seconds old also fold, unless something under them is
tagged. **System processes** shows them. In the tree, each parent shows its subtree's count, CPU and memory.
The tree opens one level deep, and a search or filter opens every branch that matches.

## Tests

`test/procs.test.ts` covers parsing, redaction (a fake token), the tree, each tag source and its priority,
an unreachable host, the markdown and the tag commands. It runs on fixtures only.

`scripts/procs-e2e.ts` runs the page in a real browser. A fake `compute.host_probe` stands in for ssh: one
made-up host answers with a fixture table, the other never answers.
