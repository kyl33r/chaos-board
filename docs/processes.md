# Processes

The Compute page's Processes section lists every process on each machine the board knows. That's this
machine, plus each host in `compute.host_ssh`, reached with `compute.host_probe`. Each process shows the
chaos item it works for. Processes nest under the process that started them.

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
`/tmp/chaos-ssh-<uid>/`, kept 15 minutes after the last use). After a sleep or a network change that
master can go stale: it still answers, but its channels never do. So a read that fails over the shared
master runs `ssh -O exit` for it and, when a master was there to drop, tries once more on a fresh
connection. Only a second failure reports the machine offline. A read that worked this way says so in its
probe reason: "reconnected (dropped a stale ssh connection)". With no master to drop, a failure is reported
at once, as before. Process environments are never read: no `ps e`, no `/proc/*/environ`.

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

## Memory

Each machine's memory comes from the same read as its processes (`memory.ts` parses it), so it costs no
extra ssh call. The Compute page shows two things per machine.

**The category line** splits memory into free, active, inactive (with its file-cache part), wired and
compressed, then gives the pressure level. On Linux, wired is the unevictable memory and compressed is
zswap. The line also shows an **available** figure, with its definition beside it:

- **macOS:** free + speculative + purgeable + inactive file cache. The inactive file cache is the smaller
  of the inactive and file-backed page counts, from `vm_stat`. The pressure level is the kernel's
  `kern.memorystatus_vm_pressure_level` (normal, warn or critical), with `kern.memorystatus_level` as the
  percent free.
- **Linux:** `MemAvailable` from `/proc/meminfo`, the kernel's own estimate. The pressure level comes from
  PSI: `/proc/pressure/memory` "some" over 10 s. Under 10% is normal, under 40% is warn, and anything
  higher is critical.

Inactive memory is not all free. On macOS it also holds anonymous pages that would have to be compressed
or swapped out first. So a "free" figure that counts all of inactive overstates what a new job can get.

**Top memory** is a table beside the top-CPU one. It shows the same number of rows (`TOP_K`) and one line
per process: the command, its memory, and its owner. The table header names how memory was measured:

- **footprint** on macOS, when `procs.footprint_s` is set. That is the phys_footprint from one
  `top -l 1 -o mem` sample, read at most every `procs.footprint_s` seconds, because each sample costs about
  4 s of system time. Between samples the last one is used, until it is twice the interval old. The
  default is 0, which means RSS only. `top` is setuid, so a job monitor that watches its process group,
  such as fleetq's, can't follow it.
- **PSS** on Linux, from `smaps_rollup`, for the 16 biggest processes by RSS whose files are readable.
  PSS splits shared pages between the processes that share them.
- **RSS** for everything else. RSS counts shared pages in every process that maps them, so the rows can
  add up to more than the machine has.

A row's owner is the open run whose process it runs under, else its item tag, else its pane. A process
with no owner that uses at least `runs.heavy_mem_mb` (2 GiB by default) is marked **untracked heavy**. It
also gets the line the owner can run to stop it: `kill <pid>` on this machine, or
`ssh <target> kill <pid>` on a remote one. The run record's untracked-heavy list (busy CPU for a long time,
docs/runs.md) shows the same line. **The board never runs it.** It is text for the owner to copy.

## GPU

Each process read also reads the GPU, as far as the OS shows it to an ordinary user. `gpu.ts` owns it.

| Machine | What the board reads | Per process |
|---|---|---|
| Linux with `nvidia-smi` | Utilization, memory used and total, for each GPU. | GPU memory for each process. |
| macOS | Device utilization and GPU memory in use, from the IOAccelerator's statistics (`ioreg`). | Not readable: it needs root (`powermetrics`). The page says so. |
| Anything else | Nothing. The page says there is no GPU it can read. | – |

The board never estimates a number it can't read.

## Storage

`storage.ts` owns storage. It makes three kinds of read, each with its own cost.

**The disk probe** is cheap. It runs on the process poller's pass, at most every `storage.probe_s` seconds
(default 300), as a second command over the same ssh connection:

- `df -kP` for every real volume: device-backed, not a loop device, and not a macOS helper volume such as
  `/System/Volumes/VM`;
- on macOS, `diskutil info` for each volume, which names its APFS container and the container's total and
  free space;
- swap: `vm.swapusage` on macOS, `SwapTotal` and `SwapFree` on Linux.

On macOS, the volumes in one APFS container share its free space, so each volume's own "free" figure hides
how full the disk is. The page shows both, and the **main disk** is the container behind `/`. On Linux, the
main disk is the `/` volume. Each probe keeps one sample of the main disk's free space in `storage_samples`
for 7 days.

**The trend** is drawn from the last 24 hours of samples. The page shows it as a sparkline, with the rate (a
least-squares fit, in GB per hour). When free space is falling, it also shows the time until the disk is
full. The rate needs at least three samples across an hour.

**The folder scan** is slow, so it never runs on the probe. It runs only:

- on demand: `chaos storage scan [<machine>] [--path <folder>] [--depth N]`, or **Measure folders** in the Resources top bar (for the selected machines);
- every `storage.scan_s` seconds (default 0: on demand only);
- once, when the main disk goes low and the last scan is over an hour old, so the alert can name the
  biggest folders.

A scan runs `du -xk` two levels deep over the home folder, on one filesystem, at `nice -n 19`, one top-level
folder at a time, so each folder's sizes come back as it finishes. The last good scan's biggest folders go first.
It also sizes each known cache folder. Only one scan runs at a time, across all machines. The script keeps its own
budget, `storage.scan_timeout_s` (default 180) less 10 seconds: past it, a running `du` is stopped and its finished
subfolders stand for it (a lower bound), and the folders not reached are named. A full home with hundreds of
repositories still answers with what it reached ("partial: … not reached: …"), and the next scan starts with this
one's biggest. The page shows the last scan's age and how long it took.
`du` counts an APFS clone (a copy-on-write file) in full, so every size is an upper bound.

A scan suggests commands for space that can be regenerated:

- known caches, such as Homebrew downloads (`brew cleanup --prune=all`), the npm cache (`npm cache clean
  --force`), the bun cache (`bun pm cache rm`), pip, uv, pnpm, Yarn, Go modules, Cargo downloads, Gradle, and
  Xcode build output;
- build output found two levels down: `node_modules`, `target`, `dist`, `build`, `.next` and the like.

Each suggestion prints the exact command, through `ssh <target>` for another machine. The scan only measures; the
caches the board clears itself are in "Caches the board clears".

**The alert** uses the main disk's free space:

| Free space | What happens |
|---|---|
| Below `storage.warn_pct` (15%) | The card shows a warning, and the Storage gauge turns amber. |
| Below `storage.alert_pct` (10%) | A needs-you item opens on Approvals: "Storage low on <machine>: N GB free". Its brief lists the biggest folders from the last scan, and the commands. |
| Back above `storage.clear_pct` (12%) | The item closes itself, with "recovered: N GB free" as its evidence. |

The gap between 10% and 12% stops the item from flapping. If the disk fills again, the same item reopens.

**Runs.** Each run in the run record shows the main disk's free space at its start and at its end (or now),
from the samples within 15 minutes of each moment. The page shows the difference, such as "disk −3.2G", next
to the run.

`chaos storage status [--machine <machine>]` prints all of this (MCP: `storage_status`). `chaos storage scan`
(`storage_scan`) runs a scan: the home folder 2 levels deep by default, or `--path ~/folder --depth N` (1 to
4). Each scan is kept with its age.

## Cleaning up

`storage-clean.ts` owns cleanup. Agents audit and ask; only the owner removes anything. Each step has the same
action path from the CLI, MCP and the page.

| Command | MCP tool | Who | What it does |
|---|---|---|---|
| `chaos storage candidates [<machine>] [--roots ~/a,~/b] [--min-age D]` | `storage_candidates` | anyone | A read-only audit of the git worktrees and clones under the roots. |
| `chaos storage clean request [<machine>] --candidates <folders> --reason "…"` | `storage_clean_request` | anyone | Records a pending cleanup with its plan frozen. Removes nothing. |
| `chaos storage clean --request N [--apply]` | `storage_clean` | the owner only, to apply | Shows the plan, or applies it. |
| `chaos storage clean --all [--apply]` | `storage_clean` | the owner only, to apply | Every open clean request on every machine: the list and the total, or applies them all. |
| `chaos storage find [--machines a,b]` | `storage_find` | anyone | Scan now: the scheduled scan started at once on each machine, in the background. |
| `chaos storage autoclean` | `storage_autoclean` | anyone | Each machine's last scan, what a grant let it clean, the filed request, the next scan. Read-only. |
| `chaos storage recovery [<request>] [--machine M]` | `storage_recovery` | anyone | The recovery cards of cleaned paths. Read-only. |
| `chaos storage restore <request\|path> [--apply]` | `storage_restore` | anyone | Shows the cards; with `--apply`, restores into fresh folders. |

**The audit** (`storage-repos.ts`) runs in three read-only passes on the machine, each inside
`storage.scan_timeout_s`. Git never fetches during it (`GIT_NO_LAZY_FETCH`: a partial clone would otherwise fetch a
missing object from its remote) and never prompts.

1. **Facts.** For each repository under the roots (`storage.candidate_roots`, default `~`, searched
   `storage.candidate_depth` levels deep, skipping `node_modules`): tracked changes, untracked files and ignored
   files (one `git status --porcelain --ignored`), a stash, commits on no pushed ref (HEAD, and a clone's every
   branch, against the refs of its network remotes only: https, ssh, `git@host:path`), the last commit, the last
   git use (the newest of `index`, `HEAD`, `logs/HEAD`, `FETCH_HEAD`), every process whose working folder or
   program is in it (`lsof -d cwd,txt`) and its pane, and a worktree's size. The walk also lists every repository's
   remotes and alternates, and the bare repositories.
2. **Reach.** For a repository whose only blocker is commits on no pushed ref, the board asks the stores on the
   machine whether they hold every tip, with one `git rev-list` per store: the network remotes' refs of any working
   repository there, any ref of a bare repository (a hub that something pushes into, such as an offload repo; a
   fleetq workspace never counts, since fleetq deletes it), the repository's own local-path remotes, and, for a
   clone from a bundle file in a lasting folder (not `/tmp`), that bundle when it has no prerequisites. A tip a store
   holds is not unpushed work. A hub counts by its refs only, never by a worktree's HEAD, and a worktree's own
   repository never counts as its store (it holds the worktree's branch whatever was pushed).
3. **Sizes.** `du -sk` of each removable clone, niced, until the budget runs out (the rest show "?").

A worktree or a clone can be removed only when it has no tracked changes, no untracked files, no stash, no ignored
file that a build makes again (`node_modules`, `.venv`, `dist`, `target` and similar are; an `.env`, a local
database or a log is not), every tip pushed or held by a store, no process in it, and it is unused for at least
`--min-age` days (default `storage.candidate_min_age_d`, 7), counting its last git use as well as its last commit.
A clone also stays when other repositories borrow its objects (alternates), clone from it (it is their origin), or
are its linked worktrees, and when it sits in a hidden folder (`~/.codex/…`: an app keeps it). A repository inside
a fleetq workspace (an adopted lane) stays for fleetq to clean, which archives it. Each kept row says
why, for example "no pushed ref or store on this machine holds HEAD (12 commits on no network remote)" or "in use:
pid 4242 (pane-a)"; a removable one says where its commits are ("kept in ~/hub/repo.git (a bare hub's refs)").
The audit also lists the regenerable caches from the last scan, each with its command.

**Sizes are upper bounds.** `du` counts an APFS clone (a copy-on-write file, such as a `node_modules` that a
package manager cloned) in full. The sum of `du` sizes can exceed what the disk holds, and removing them can
free much less. Space freed is measured by `df` on the APFS container (or the `/` volume), before and after
each batch.

**The request** names the worktrees and clones (`--candidates`, or `--all-removable` with `--roots` to narrow it
to the scratch folders) and a reason. The board audits them again and freezes the plan: what goes, what stays and
why, the pane working in each, and the stores that held each one's commits. The plan shows as one row on Approvals,
in `chaos mine`, and on the machine's Compute card: "Clean <machine>: 2 worktrees and 40 clones, up to X GB (du upper
bound; df measures each batch)", with the exact line the owner types to apply it and a Copy button. A new request for
the same machine replaces the old one, and a request expires after 24 hours.

**Caches the board clears** (`storage-caches.ts`). Each board-run class is cleared with the tool's own command, or
the removal of exactly that one cache folder when the tool has none, on the machine where it lives, never while a
fleetq job runs there (it waits for the next scan), a recovery card first (recipe only: a cache rebuilds itself), and
du before and after gives the space freed per class:

| Class (`--kinds`) | Command |
|---|---|
| `caches:npm`, `caches:npx` | `npm cache clean --force`; `rm -rf ~/.npm/_npx` |
| `caches:pnpm`, `caches:yarn`, `caches:bun`, `caches:uv`, `caches:pip` | `pnpm store prune`, `yarn cache clean`, `bun pm cache rm`, `uv cache clean`, `pip cache purge` |
| `caches:gradle`, `caches:cargo`, `caches:xcode` | the one folder: `~/.gradle/caches`, `~/.cargo/registry/cache`, Xcode's DerivedData |
| `caches:homebrew`, `caches:go`, `caches:simulator` | `brew cleanup --prune=all`, `go clean -modcache`, `xcrun simctl delete unavailable` |
| `caches:docker` | `docker image prune -a -f && docker builder prune -a -f` (never containers or volumes) |

Who may run them: the owner at a terminal (an apply of a request that names caches clears them and says what each
freed; `chaos storage caches <machine> --apply`), an owner's grant naming the classes for that machine or for all
(`chaos resources storage grant <machine|all> --kinds caches:npm,caches:docker --until <date>`, or `--kinds caches`
for every class; at most 14 days, revocable, ledgered), which auto-clean then runs on every scan for caches over
256 MB, or an agent passing the owner's own words for this run (`--word "…"`, quoted in the ledger row). Each run is a
ledger row and a notification. Never board-run, because they need a choice or a quit app: VS Code extensions and its
caches, per-app `~/Library/Caches` folders, Codex runtime downloads; they show under Needs you with Open in terminal.

**Auto-clean** (`storage-autoclean.ts`, on the owner's word: "no need for filing, it should just instantly start
cleaning up"). Every `storage.autoscan_h` hours (default 6) per machine, and sooner when the machine's main disk is
under its floor (any state but ok) or fleetq's NEEDS-DISK notice is there (never sooner than `storage.autoscan_gap_m`,
30 minutes, after the last scan), the board scans every machine at once (`storage candidates` with the known caches,
CI scratch and fleetq's archives, `du` niced) and, while `storage.autoclean` is on (default; `storage.autoclean_off`
lists machines that only get listed), deletes the safe classes at once, a recovery card before each path:

| Class | Goes after | Never |
|---|---|---|
| fleetq job folder of a finished job | `storage.autoclean_job_d` idle days (2) | a workspace a job uses, anything pinned |
| fleetq repo cache, fleetq archive, CI scratch | `storage.autoclean_age_d` idle days (7) | a folder holding unpushed commits or uncommitted changes (its card read refuses it) |
| board-run caches (see "Caches the board clears"), by the tool's own command | every scan, for the classes an owner's grant names | while a fleetq job runs on the machine |

A git worktree, a clone and a fleetq lane are never auto-cleaned. Each batch is one ledger row (basis: the owner's
word) and one notification item ("cleaned 31 GB on mini: 214 fleetq workspaces cleaned, 3 archives purged"). Inside,
a batch is an internal clean request applied at once (the same checks, cards, df and run record as an owner's apply);
nothing is filed for anyone. A machine whose scan fails is retried at its next time, with one log line when it starts
failing and one when it recovers; `storage.autoscan_h = 0` stops the scan and the views say so.

**The cleanup page** of each machine, `/work/compute/<machine>/cleanup` (linked from the Compute card, the Resources
bar and the Health card), shows free disk against its floor and how long until full at the current pace, then what
auto-clean left, by criticality: **Needs you** (worktrees and clones holding unpushed commits or changes, clean old
worktrees, idle fleetq lanes, folders over 20 GB nothing on the board explains; never auto-deleted), with **Keep**
(`chaos storage keep`), **Clean with recovery bundle** (copies `chaos storage clean-path <machine> <path> --apply`, the
owner at a terminal: the card with a bundle of the unpushed commits and a patch of the changes, then `git worktree
remove --force`; the branch stays) and **Open in terminal**; **Will clean next run** (safe, under its age); **Recently
cleaned** (30 days, each with Restore, which copies `chaos storage restore <path> --apply`); and what you kept.
Every action is a button on the page, with no terminal step: **Apply now** (header; also on Resources) scans the
machine and cleans the safe classes at once under auto-clean's rules, a card before each delete; **Clear now** on a
cache clears it at once when a grant covers its class (the grant is the authority) and is otherwise the owner's click;
**Clean with recovery bundle** and an ungranted **Clear now** are the owner's: they go with this browser's owner
session (`POST /api/storage/owner`, its cookie and CSRF token, `owner-session.ts`), and without one the page says to
run `chaos owner login` once in a terminal of your own; **Restore** brings a card back into a fresh folder. A **dry
run** switch makes every button say what it would do and delete nothing (`storage find --dry-run`).
`chaos storage autoclean [<machine>]` prints the same. The Board's Health card has one row per machine: "auto-clean on
for mini (…)" or "off" with why and the line that turns it on.

**On the Resources page.** Each machine's row in the bar says what the last scan did and when ("cleaned 31 GB ·
3 need you · 2h ago · next scan in 4h") with a link to its cleanup page. **Scan now** (secondary) runs the same scan at once on the selected
machines, in the background (`storage find`): the click returns at once, a progress line names the machines still
being read and for how long, and the page polls `GET /api/storage/find`. A scan started in another tab or before a
reload shows its progress too. A run the server no longer knows means it restarted (the page's one restart check,
`bootChanged` in `public/app.js`), and the page says exactly that. A failed machine says why ("no way to reach …"). The machine's storage view shows the same line and the link. No button on this page deletes anything.

**Apply** is the owner's, typed at a terminal, unless the owner's cleanup grant for that machine covers the
whole request (see "Cleanup grants"). Otherwise an agent, the master, the board page and a command that audit
mode lets through are all refused ("only the owner, at a terminal, applies a cleanup"). Audit mode classes `storage clean` as A7, and `storage clean
request` as P2. Apply:

1. audits each worktree and clone in the plan again, asking the stores the plan named, and skips one that changed
   since the plan (new changes, untracked files, commits no store holds, a process in it, a different branch, a
   moved HEAD or branch, a git use since), naming why;
2. removes the rest in batches of 5: a worktree with `git worktree remove`, never `--force`, so the branch stays; a
   clone whole, and only when, checked again on the machine just before, it is still a clone (a `.git` folder, not
   a symlink) under the home folder, clean, with no stash and the same HEAD and branch tips as planned. Its
   recovery card (kind `clone`) holds the line that clones it again from its remote, the hub or the bundle;
3. measures the main disk with `df` before and after each batch, and writes each batch to a run record ("batch
   1: 5/5 removed, df 20.1 GB → 21.3 GB free (+1.2 GB)");
4. stops when a batch frees less than `storage.clean_min_batch_mb` (default 256 MB), and marks the rest "not
   attempted";
5. notifies each pane that owned a worktree, once: a table of worktree, action, space freed by its batch, and
   the line that recreates it, such as `git -C ~/code/app worktree add ~/wt/feature-x feature-x`. The caller
   and the master get the whole table.

**Several at once.** `chaos storage clean --request 4 5 --apply` (also `--request 4,5`, or `chaos resources
storage apply 4 5`) applies each request in order. Each is checked again on its own, under the owner or a
cleanup grant. One that is refused, expired or fails is reported and the rest still run. The output is one
line per request and a total. Needs shows a **Copy all** line with every pending clean request in it.

**All of them.** `chaos storage clean --all` lists every open, unexpired clean request on every machine (an agent can
still file one by hand), what each would remove and the most they free together, and `chaos storage clean --all
--apply` applies them in order exactly like `--request 4 5`, under the same rules.

### Recovery cards

`storage-recovery.ts`. Before an apply deletes a path, the board writes the path's **recovery card**: enough to get it
back, or to know what it was, without keeping a copy of anything that regenerates. A path whose card can't be written
(the machine didn't answer the read, the backups folder can't be written) is kept, and its row says "skipped: no
recovery card (why)".

Every card has the path, machine, kind, size, file count, newest change (`node_modules` and `.git` aside), who or
what made it (the pane, fleetq's owner and job, the branch and HEAD, pushed or not), why it was cleanable, what came
of it, and how it comes back:

| Kind | Kept | Comes back by |
|---|---|---|
| git worktree | branch, HEAD, upstream; a `git bundle` of only its unpushed commits and a patch of its uncommitted changes (a removable worktree normally has neither) | `git worktree add` from its repository, then the bundle and the patch |
| fleetq workspace, CI scratch (build output, caches, job folders) | the recipe: fleetq's restore line, the commit, the first lockfile and its sha256 with its install command; a gzip copy of its small logs (`*.log`, `*.out`, `*.err`, `*.txt`, each under 1 MB) | the regenerate line; `restore --apply` unpacks the logs |
| purged fleetq archive | the manifest | nothing: the card is what is left |

The cards live in the board's database (`cleanup_cards`) and as one small gzip'd JSON file each in the backups folder:
`storage.backup_dir`, by default `cleanup-backups` next to the board's database, on the machine that runs the board,
so never on a remote disk being cleaned and never inside a path being cleaned (a clean of this machine with the
folder inside a target writes no card and removes nothing). Caps, all settings: at most `storage.backup_request_mb`
(20) of bundles, patches and logs per request (past it a card keeps the manifest and says so); the folder at most
`storage.backup_cap_mb` (200), the oldest files dropped first (their cards keep the manifest and say when the file
went); cards older than `storage.backup_keep_d` (30) days dropped with their files.

**Restore.** `chaos storage restore <request>` (or a path) prints the cards. With `--apply` it brings back what can
come back, each into a fresh folder: the path itself when it is free, else `<path>.restored-<card>`, never over
anything. A worktree comes back from its repository at its HEAD (on its own branch when that still points there,
else on `<branch>-restored-<card>`), with the bundle fetched first when the commits were never pushed and the patch
applied after. Logs are unpacked. Everything else prints its regenerate line. A payload too large to send in one
command is unpacked under the backups folder's `restore/` with the line that finishes it.

**Every apply and every restore writes a ledger row** (kind cleanup): the owner's at a terminal (basis owner), under a
grant (its basis), or an agent's restore (judgment). The apply output ends with "N recovery cards written first:
chaos storage restore <request>". Resources → **Cleanup history** lists each cleanup with its cards (what, kind, size,
how it comes back, outcome), the restore lines with Copy, and the backups folder against its caps.

### CI scratch and fleetq archives

Two more kinds free disk for real:

- **CI scratch** (`--scratch-older-than N`, or `--scratch <paths>`): folders named `target-*`, `fleetq-*`
  or `wt-*` directly under the folders in the setting `storage.scratch_roots` (for example `~/build`).
  Only folders, never a file or a symlink, and never one a process has open (`lsof +D` on each root; with
  no `lsof` on the host, nothing is removed). A folder that is a git repository with tracked changes,
  untracked files or commits on no remote is kept. Age is the newest change two levels down. Apply checks
  each folder again and removes it with `rm -rf` in batches of 5, with `df` around each batch.
- **fleetq archives** (`--archives-older-than N`, or `--archives <name@stamp>`): the archives `fleetq
  clean` leaves when it archives a lane. They are purged with `fleetq clean --purge`. Purging a workspace's
  current archive means it can no longer be restored. fleetq's own GC also purges archives that hold no work
  once they are older than its `archive_max_age` (30 days by default) or over its `archive_budget`, so
  this kind is for reclaiming space sooner.

`chaos storage candidates --scratch --archives` lists both.

**What freed space means.** `fleetq clean` deletes caches and job folders but archives lanes, so a lane's
bytes move into fleetq's archives and stay on disk until purged. The apply output says deleted and archived
bytes apart. `df` measures the whole disk: other jobs writing at the same time move it too, so a df delta
is not the cleanup's effect alone.

### Cleanup grants

The owner can let agents apply cleanups on one machine without asking each time:

```
chaos resources storage grant mini --kinds fleetq-workspaces,fleetq-archives,ci-scratch --older-than 7 --until 2027-01-07
chaos storage clean grants          # each grant, live or why not, and its revoke line
chaos storage clean revoke <id>     # anyone
```

- Only the owner at a terminal grants. A grant names one machine, the kinds it covers, the youngest age it
  covers, and lasts at most 14 days. It is bound to its row in the review journal and to a digest of its
  scope: an edited row stops counting.
- An agent may apply a request on that machine when **every** row the request removes is of a granted kind
  and at least that old. Anything else refuses the whole apply, naming each row not covered and the owner's
  line. A git worktree or clone is never covered.
- The grant is also a grant row in the decision ledger (`storage-clean-<machine>-<id>`). Each apply under it
  writes a ledger row (kind `cleanup`, basis `grant:<that name>`) and a needs-you FYI on Approvals (Review) with what was
  removed and the df change.
- Revoking it, or its expiry, refuses the next apply.
- `chaos resources storage grant` without `--kinds` is still the storage allocation grant (`--holder`,
  `--max`).

## Resources: allocation

`chaos resources` is how the owner allocates a machine's memory, storage, CPU and GPU to fleet agents,
and gets it back. Each kind is a provider behind one interface.

| Per machine and kind | What it is |
|---|---|
| capacity | memory total, main-disk total, cores, or whole GPUs (an integrated GPU counts as one, shared), from the probes the board already runs |
| reserve | what the host keeps for itself: setting `resources.reserve` (defaults: memory 25%, storage 15%, cpu 2 cores, gpu 0) |
| ceiling | capacity less the reserve, or the owner's own (`resources.ceiling`, `"<machine>.<kind>": amount`). Storage's is also bounded by free disk now, less the reserve |
| allocated | the sum of live leases |
| free (headroom) | ceiling less allocated; never negative |

An **allocation** is a lease: a holder (an agent pane, or `#item`), a machine, a kind, an amount and an
expiry, with who granted it.

```
chaos resources [<machine>]                                         # every kind: free of ceiling, capacity, reserve, allocated
chaos resources <kind> capacity|headroom [<machine>]                 # one kind, with holders and who is waiting
chaos resources <kind> allocations [<machine>] [--holder H]          # who holds what, and the standing grants
chaos resources <kind> allocate <machine> --amount 8GiB [--for H] [--hours 24] --reason "…"
chaos resources <kind> apply --request N                              # the owner, at a terminal: grants the lease
chaos resources <kind> grant <machine> --holder H --max 8GiB --until YYYY-MM-DD   # the owner, at a terminal
chaos resources <kind> revoke <grant>                                 # anyone
chaos resources <kind> release <allocation>                           # the holder or the owner
```

- **Asking.** An agent's `allocate` is a request, numbered with every other request, and it shows on Approvals
  You and the Resources page with the owner's line. A request over the headroom is refused, so nothing
  over-commits.
- **Granting.** The owner grants at a terminal. A **standing grant** lets one holder allocate up to a cap of
  one kind on one machine without asking, until a date at most 14 days away. It is bound to its journal row
  as ops grants are: a row edited outside the board stops counting. A lease under a grant ends by the
  grant's date.
- **Ending.** Leases end on their own at expiry (`resources.default_lease_h`, 24; at most
  `resources.max_lease_h`, 336). `release` frees one at once.

**Enforcement.** The allocations are a ledger: they bound what the board grants, not what a process uses.
fleetq enforces per-job memory and slots for the jobs it runs:

- **Memory:** in `reserved` mode a job reserves its declared `--max-memory` against the host's `memory_cap`,
  and the watchdog stops it over that size, measured as RSS on Linux or physical footprint on macOS.
- **What's left out:** an allocation isn't passed to fleetq yet; that comes with the fleetq plugin. Memory
  outside fleetq jobs isn't counted against `memory_cap`, so a machine can still swap.
- **On the page:** memory shows swap or pagefile used and the OS's pressure next to the ledger, as a
  reading.

**Freeing storage** stays: `chaos resources storage candidates|request|apply|history` (and `chaos storage …`)
work as described in "Cleaning up". Audit mode classes reads and `allocate` as P2, granting a lease
(`apply`) as A4, `resources storage apply` as A7, and a standing grant (`grant`) with secrets and
permissions: always an exact allow rule.

On the Resources page each kind's view starts with its allocation: free of the ceiling, the reserve, each
holder with its lease and a Release button, and the requests waiting with the owner's line to copy.

## fleetq workspaces

fleetq, the job queue, keeps workspaces on each host it manages:

| Kind | What it is | What `fleetq clean` does | How it comes back |
|---|---|---|---|
| lane | A checkout a job works in. | Archives it (HEAD, uncommitted changes, untracked files). | `fleetq restore <name>` |
| adopted | A lane fleetq registered but didn't make. | Archives it. | `fleetq restore <name>` |
| cache | A repo cache jobs clone from. | Deletes it. | The next job that needs the repo clones it again. |
| job | A finished job's folder. | Deletes it. | Nothing to restore. |
| archive | An archived lane. | Kept (`--purge` deletes it). | – |

`storage-fleetq.ts` reads them with `fleetq workspaces --json` on the machine that runs the board, which
answers for every host fleetq manages. A workspace can be cleaned only when it is live, not pinned, not in
use, and idle for at least the age (default `storage.candidate_min_age_d`, 7 days). A repo cache needs only
`storage.fleetq_cache_idle_d` (default 1 day): fleetq deletes it and the next job that needs the repo clones it
again, and fleetq refuses one whose refs or stash hold unpushed work. Auto-clean keeps its own ages
(`storage.autoclean_age_d`). Sizes are fleetq's own measure.

fleetq's rules always hold. It refuses anything pinned or in use, and a repo cache whose refs or stash hold
unpushed work. The board can't see refs ahead of time, so it shows each refusal in the result.

- **The Storage pill** shows one line per host: "fleetq workspaces: N, X GiB, Y older than 7 d", the split by
  kind, how many are pinned and in use, and fleetq's own command (`fleetq clean --host <host> --older-than
  7d`). The board never runs that command. The list is read at most every `storage.probe_s` while the page is
  open.
- **`chaos storage candidates`** adds a fleetq section with every workspace on that machine: its owner,
  size, age, pinned, in use, its action (clean or keep, with why), what clean does to it, and how it comes
  back.
- **`chaos storage clean request <machine> --older-than D`** (or `--workspaces <names>`) freezes the
  workspaces to clean into the same plan as any worktrees. It is one row on Approvals, and only the owner
  applies it. Apply checks each workspace again, and skips one that is gone, now pinned, in use, or used since
  the plan. It then runs `fleetq clean --json --host <host> <names>` in chunks of 50, with `df` on the host
  before and after, written to the run record. Each pane that owned a workspace gets one notice with its
  table, including fleetq's refusals.

When fleetq isn't installed, or doesn't manage a machine, the provider says so and the worktree audit still
runs. `storage.fleetq` set to false turns the provider off.

## Not via fleetq

Heavy work that doesn't go through fleetq loses what fleetq gives a job: queueing and load limits, stall and
timeout handling, workspace tracking and cleanup, and an owner pane. Examples are a raw `ssh host
long-job`, a local `bun test`, or a long `git log -S` search.

A heavy process (over `runs.heavy_cpu` for `runs.heavy_min`) that is neither a fleetq job nor under one is
flagged "not via fleetq":

- in the Runs section of the Compute page, next to the untracked heavy flag;
- in `chaos procs`, as a warning and in `not_via_fleetq`;
- in `PROCESSES.md`.

Each flagged row prints the line that resubmits it, such as `cd ~/code/app && fleetq submit --label
pane=pane-a -- bun test`. The board never runs it. Agent sessions and apps (Claude, editors, browsers) are
sessions, not jobs, and are not flagged. Neither are system processes.

## Resources (the page that was Machines, and before that Compute)

The page is at `/fleet/resources`; `/fleet/machines` and `/compute` redirect there with their query. Its
place in the tab order and its number key are unchanged: the page's key is still `compute`, and
`ui.nav_order` stores keys.

**The machine is the page's one entity.** Each source names machines its own way: fleetq's host names, the
process poller's names from `compute.host_ssh`, the run record's names and `localhost`. `public/machines.js`
folds them into one machine each, in this order:

1. `localhost`, `local` and `this mac` are this machine; a domain is dropped (`studio-mac.lan`).
2. `compute.machine_aliases` (other name → machine) maps a name.
3. A name whose words hold every word of exactly one other name folds into it: `ci-build-1` into `build-1`.
   Two names one source lists apart never fold (fleetq's hosts are distinct machines, and so are the
   poller's), and a name that could fold into two is left alone; map it with an alias.

The machine's key is its fleetq name when it has one, else its shortest name. The server adds every machine
the poller reads to `/api/compute`, with role `probe` when fleetq does not manage it, so it gets a card too.

**One top bar** holds everything you choose: the machine pills (All, then each machine with its state's dot
and its cause count), the resource pills (All, Storage, Memory, CPU, GPU, Identities) and the actions for the
selected machines: Scan now, Measure folders (where space goes; it decides nothing) and Refresh status.
Nothing below repeats a selector or an action. The selection is one state for every section: the cards, the
runs, the heavy rows and the Processes section all show only the selected machine. It is in the URL
(`?m=build-1`; any of the machine's names works, and the old `?dev=` still does) and remembered per browser.

**Cleanup runs by itself**, so Scan now is a secondary button. Before anyone clicks, the button and each machine pill show the last audit's reclaimable space with its
age (`storage candidates` records it), and each pill shows the disk state in words: ok, low or critical. Under
the buttons, one row per machine says where its cleanup stands, in words: idle, finding…, N picked and how
much, request #N filed and waiting for you (with the apply line and Copy, and who applies: you at a terminal,
or "covered by grant <name>, I can apply it"), applying, applied with the space `df` measured as freed,
refused with why, or expired (find again and refile). `storage-clean.ts` `cleanupView` reads the newest
request; one live region announces a change. The bar's controls keep keyboard focus across refreshes and show
the theme's focus ring; `ResourcesCleanup.go()` opens the page with Scan now focused (go mode's `g c`).

**A machine's card** shows its role badges (coordinator, fleetq runner, not in fleetq, this machine), its
other names, its worst state with each cause, four gauges, and its facts: load, memory, disk, jobs, slots,
fleetq workspaces, processes and runs, each with its source as a small note (local ps, ssh probe, fleetq
facts, the process poller, the storage poller, the run record). Then:

- **Services**, one chip each: name, state (up, degraded, down or off) and one number, such as
  `fleetq runner 3/4 slots` or `ssh probe 12 s ago`. A chip opens its detail in place, one at a time: the
  fleetq daemon and runners show their running and queued jobs, a probe shows its probe times. Every service
  has one shape (`kind`, `name`, `state`, `metric`, `src`, `detail`); the kinds are fleetq, probe, board and
  process, and `Machines.registerKind` adds one without a new section. The process kind comes from
  `compute.services`: `[{label, pattern}]`, the pattern matched against each command line the poller reads;
  a label ending `@machine,…` is expected there and shows down when nothing matches.
- **Heavy work**, one folded row: "2 heavy processes outside fleetq". Unfolded, each process has its
  resubmit line or its kill line, with Copy; the board never runs them.
- **Pending requests**, each with the owner's apply line and Copy, and the picks from the last scan.
- **The chosen resource**: its allocation and its tables. Process tables fold under "Top processes".

With All, a fleet line over the selected machines sits above the cards: CPU, memory and storage gauges, jobs,
services that need a look, and heavy work. The run record follows the cards. The process tree is folded
under "Processes by item" at the bottom; `?item=` or `#procs` opens it. Cleanup history (see "Recovery cards") is the last section.

## Probe times

Each machine shows one line per kind of read the board makes of it, on the Compute page (host cards and
Processes cards), in `chaos brief`, in PROCESSES.md and in `chaos procs|compute --json`:

```
process 12:41:07 · 14 s ago · ok · next in 16 s (every 30 s: page open)
health  12:41:02 · 19 s ago · error: ssh probe failed · retry in 41 s (every 60 s: on demand, cached 60 s; page open)
```

| kind | what | cadence |
| --- | --- | --- |
| process | the process poller (this doc) | `procs.poll_s` (30 s) while a Compute page is open ("page open") or a run is running ("run active"); else `procs.idle_poll_s` (300 s, "idle"). A machine that misses backs off ("backing off (N missed)"): the next time is its retry. |
| health | the Compute page's host probe (load, top processes) | on demand: each Compute page poll for this machine, and every 60 s per remote host (cached) |
| fleetq | `fleetq --json queues` and `jobs` | each Compute page poll, and with every process pass. fleetq runs on one machine; the others show that read. |
| schedule | the Schedules read (crontab, launchd) | on demand, cached `compute.probe_ttl_s` |

An on-demand read has a next time only while a page that asks for it is open; otherwise it says "next when
asked". Opening the Compute page after an idle spell starts a process read at once, so the page opens on
fresh times. The page counts down once a second in the browser, from the times it was sent, corrected for
clock skew, with no extra requests.

The times live in the `probes` table (kind, host, last attempt, ok, error, cadence, why, next attempt), so
the CLI shows what the server last did. `chaos procs --json` carries `last_probe_at`, `last_probe_ok`,
`last_probe_error`, `next_probe_at`, `cadence_s` and `cadence_why` per machine from the process read, and
`chaos compute --json` the same from the health probe; both list every kind in `reads`. Times are ms since
the epoch.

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

A process can work for several items, and an item has many processes. Each process carries a list of item
tags, one of them **primary**. A tag comes from one of these sources:

1. **Explicit.** A tag the owner set with `chaos proc tag`, or with **tag** (or **+**) on a row.
   - A pid tag lasts while that process lives. Its start time is checked, so a reused pid doesn't inherit it.
   - A text tag matches the redacted command.
   - Tagging a process to another item adds that item. It doesn't replace the first one.
     `--primary` makes the new item the primary one.
   - Tags are kept in `proc-tags.json` in `data.dir`.
2. **fleetq job.** A child of a fleetq runner that started within 3 seconds of a running job on that host
   takes the items of the job's `pane=` pane.
3. **Path.** The working directory is under a prefix in `procs.path_items` (prefix → item id; the longest
   prefix wins). Set it with `chaos settings set procs.path_items '{"/path/to/run": "164"}'`.
4. **Pane.** A Claude process on this machine whose pid is a known pane's takes that pane's items.

A pane's items are every open item it claimed (running first). If it claimed none, they are the open item it
owns that changed last. Each item is listed once; the first source that names it wins. The primary is an
explicit tag marked primary, else the first in the order above.

A process also inherits every item its parent carries. Its own tags come first, so its own primary leads.
For example, a worker under an eval launched for #165, #166 and #172 serves all three. Inherited chips are
dashed. Each chip's tooltip names its source and, for an inherited one, the process it came from. A process
with no item shows as **unassigned**, with a **tag** button.

```
chaos proc tag "eval --all" 165              # every process whose command contains the text
chaos proc tag "eval --all" 166              # …now serves 165 and 166 (165 stays primary)
chaos proc tag "eval --all" 172 --primary    # …and 172, now the primary
chaos proc untag "eval --all" 166            # drop one item; without an item, drop them all
```

A process with its own explicit or path tags that has run for `runs.process_min_s` (default 300) becomes a
run with all those items on the run record (docs/runs.md). A process at `runs.heavy_cpu`% or more for
`runs.heavy_min` minutes with no tag and no run is **untracked heavy**. `chaos procs` warns about it,
PROCESSES.md lists it, and the Compute page shows it under Runs.

The same command line running more than once on a host is a **duplicate command**, for example overlapping
runs of one job. `chaos procs --json` lists them under `duplicates` (host, command, pids) and warns about
each. Only work counts: a process tied to an item (any tag) that has run a minute or more. A re-exec (a
child with its parent's command line) counts once. An agent session's own servers (its MCP servers),
shells, waits and agent sessions don't count.

Board rows show **⚙ N running** when processes are tagged to the item. It links to `/compute?item=<id>`.

## What the page shows

By default the Processes section shows only what the work needs. A process is shown when any of these is
true:

- it is tagged to an item in scope, by any source, inherited tags included;
- it is under an open run in scope;
- it is untracked heavy;
- it belongs to a Claude pane.

Each row says why it is shown. A hidden process's shown children move up to its nearest shown ancestor.
Each machine's line counts the rest as **other**. **Show all processes**, with that count beside it, lists
every one.

The scope control picks **my items** (the default) or **all items**. My items are open needs-you items, open
items no pane owns, and items carrying a tag in `procs.my_tags` or one of its phases (`<tag>-p<N>`). Set it
with `chaos settings set procs.my_tags '["launch"]'`. A link with `?item=` opens with all items.

Two views show the same data:

- **By machine.** One tree per machine. Each row shows all of its item chips: the primary solid, the others
  outlined. Each Claude pane starts folded to one line with a count of what runs under it.
- **By item.** Pick an item to see its processes grouped by machine, with each machine's CPU, the item's
  total CPU and its open runs.

Above both views, the **items × machines** table counts each item's processes on each machine and its open
runs. Each cell's tooltip shows how many of those processes have the item as primary, and their CPU. An item
or a count opens By item. A machine heading opens By machine.

`chaos procs` gives the same answer as JSON: `--show all` lists every process, and `--scope mine` limits it
to my items (the CLI default is all items).

## PROCESSES.md

The file lists items first, then the rest:

1. The items × machines table.
2. By item: each item's processes on every machine. Each row is a process tagged to the item itself, with its
   subtree's CPU, memory and process count, and every item it carries. The primary is bold.
3. Untracked heavy processes.
4. Claude panes with no item.
5. A line per machine: when it was read, its processes, how many the file shows, and the rest. An
   unreachable machine shows its error instead.

It covers relevant processes only, for every item.

## Folding

With every process shown, init and launchd (pids 0 and 1) always fold, so their children are the roots.
Processes of system users (root, `_…`, daemon, nobody) and shells under 10 seconds old also fold, unless
something under them is tagged. **System processes** shows them. In the tree, each parent shows its
subtree's count, CPU and memory. The tree opens one level deep, and a search or filter opens every branch
that matches.

## Tests

`test/procs.test.ts` covers parsing, redaction (a fake token), the tree, each tag source and the primary, an
unreachable host, the markdown and the tag commands. `test/procs-items.test.ts` covers the many-to-many
model: several items per process and per run, a pane with two items, tag and untag with `--primary`,
relevance, my items and the items × machines totals. `test/procs-cost.test.ts` covers the cadence, idle
ticks, the end marker, the cwd filter and its cap (the real script, with a fake `ps` and `lsof`), and the
page's 304 answers. `test/probes.test.ts` covers the probe times: each read, a retry, a page opening, the
on-demand reads, and where the times show. They run on fixtures only.

`scripts/procs-e2e.ts` runs the page in a real browser. A fake `compute.host_probe` stands in for ssh: one
made-up host answers with a fixture table, the other never answers. The script registers itself as a Claude
pane, so the server and the browser it starts run under a pane.
