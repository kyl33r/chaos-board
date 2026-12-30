// Settings: every deployment choice and preference lives in the `settings` table (key → JSON value),
// validated against one schema, written through the one write path (actor + event). The only thing
// outside the database is the database's own location (CHAOS_DB). A legacy JSON config file, if one
// exists, is migrated into the table once on first run and ignored afterwards.
import type { Database } from "bun:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { BoardError, logEvent, type Ctx } from "./store";
import { DEFAULTS } from "./defaults";
import "./public/keymap.js";

const Keymap = (globalThis as any).Keymap as { check: (o: unknown) => string[] };

type Kind = "string" | "string?" | "int" | "bool" | "string[]" | "record" | "lines" | "enum" | "command?" | "keymap" | "navlayout";
interface Spec {
  kind: Kind;
  default: unknown;
  group: "data" | "integrations" | "board" | "appearance" | "agents" | "server" | "page";
  help: string;
  min?: number;
  max?: number;
  values?: string[];
  /** Display-only: the owner's preference; agents leave it alone unless asked. */
  display?: boolean;
  /** Old config-file field this key migrates from. */
  legacy?: string;
  /** Changeable only from the board page in a browser (never the CLI, MCP or an agent). */
  uiOnly?: boolean;
  /** Changeable only by the owner at a terminal of their own (never the page, MCP or an agent): it widens who reaches the board. */
  ownerTerminal?: boolean;
  /** A check beyond the kind's: why the value is wrong, or null. */
  validate?: (v: any) => string | null;
}

const home = homedir();
/** A tailnet device's stable node ID (what `tailscale status --json` calls ID): letters and digits, never a name. */
export const NODE_ID = /^[A-Za-z0-9]{4,64}$/;
function allowedDevices(v: Record<string, string>): string | null {
  for (const [k, r] of Object.entries(v)) {
    if (!NODE_ID.test(k)) return `"${k}" isn't a stable node ID (chaos grant network device <device> looks it up from a name)`;
    if (r !== "owner" && r !== "viewer") return `"${k}": the role is owner or viewer, not "${r}"`;
  }
  return null;
}
export const expand = (p: string) => p.replace(/^~(?=\/|$)/, home);

export const SCHEMA: Record<string, Spec> = {
  "data.dir": { kind: "string", default: DEFAULTS.dataDir, group: "data", help: "folder holding imported inputs (needs.d/, docs, caches)", legacy: "dataDir" },
  "data.tracker_file": { kind: "string?", default: null, group: "data", help: "markdown asks tracker, relative to data.dir", legacy: "trackerFile" },
  "data.doc_dirs": { kind: "string[]", default: ["docs"], group: "data", help: "doc folders (relative to data.dir) for search and doc jumps", legacy: "docDirs" },
  "data.status_file": { kind: "string?", default: null, group: "data", help: "optional status file (relative to data.dir)", legacy: "statusFile" },
  "data.status_lines": { kind: "lines", default: [], group: "data", help: "status-file lines to read: [{label, pattern}]", legacy: "statusLines" },
  "data.autocompact_log": { kind: "string?", default: null, group: "data", help: "auto-compaction log (relative to data.dir)", legacy: "autocompactLog" },
  "spawn.worktrees_root": { kind: "string?", default: null, group: "agents", help: "folder chaos spawn creates worktrees in; the owner trusts it once in the agent CLI (docs/spawn.md)" },
  "spawn.command": { kind: "string", default: "claude --model {model}", group: "agents", help: "the agent CLI chaos spawn starts in a new session; {model} is filled in" },
  "spawn.model": { kind: "string", default: "opus", group: "agents", help: "the model chaos spawn uses without --model" },
  "spawn.provider": { kind: "enum", values: ["cmux"], default: "cmux", group: "agents", help: "where chaos spawn starts sessions" },
  "spawn.ready_pattern": { kind: "string", default: "for shortcuts", group: "agents", help: "a regex the session's screen matches once the agent CLI reads input; chaos spawn pastes the brief then" },
  "spawn.trust_file": { kind: "string", default: "~/.claude.json", group: "agents", help: "the agent CLI's config holding its trusted folders (only the trust flags are read)" },
  "spawn.brief_roots": { kind: "string[]", default: [], group: "agents", help: "folders chaos spawn reads a brief from; a brief anywhere else (a symlink is followed first) is refused. Empty = the board's data folder (data.dir) and the user's cache folder" },
  "spawn.repos": { kind: "record", default: {}, group: "agents", help: "short name → checkout path, for chaos spawn --repo" },
  "forge.repos": { kind: "record", default: {}, group: "integrations", help: "repo word → where its PRs or MRs live, for a move's live evidence: github:<owner/repo>, gitlab:<group/project> or gitlab:<host>:<group/project>" },
  "forge.gate_commands": { kind: "record", default: {}, group: "integrations", help: "repo word → a command that says whether a PR needs the owner's own merge word ({n} is its number): exit 3 gated, 0 not" },
  "moves.deliver": { kind: "bool", default: true, group: "board", help: "deliver the owner's decision on a move (its brief) to the pane that filed it; off: the move page offers Copy brief only" },
  "moves.doc_dirs": { kind: "string[]", default: [], group: "board", help: "folders a move's cited docs are read from (a bare file name is looked up there); empty = spawn.brief_roots" },
  "follow.providers": { kind: "string[]", default: [], group: "agents", help: "step pollers that run: github, gitlab, fleetq (none by default); an item whose link is a PR, an MR or fleetq:<job> moves when it merges or finishes (docs/follow.md)" },
  "follow.interval_s": { kind: "int", default: 300, min: 30, max: 86400, group: "agents", help: "seconds between two passes of one step poller" },
  "follow.max_per_pass": { kind: "int", default: 30, min: 1, max: 500, group: "agents", help: "links one step poller checks per pass, oldest-checked first" },
  "follow.gitlab_hosts": { kind: "string[]", default: ["gitlab.com"], group: "agents", help: "hosts whose -/merge_requests/<n> links the GitLab poller follows" },
  "ledger.active_stale_h": { kind: "int", default: 6, min: 1, max: 720, group: "agents", help: "a ledger row still in progress after this many hours reads as stale in Active agents (chaos decide list --active); finish it with chaos decide finish" },
  "train.wait_min": { kind: "int", default: 20, min: 0, max: 240, group: "agents", help: "minutes a merge train waits for a forge to settle (a rebase landing, checks finishing) before it stops (docs/merge-train.md)" },
  "ops.dir": { kind: "string", default: DEFAULTS.opsDir, group: "data", help: "folder of op files for chaos ops (docs/ops.md); kept outside the repo" },
  "data.backup_dir": { kind: "string?", default: null, group: "data", help: `folder for backups (null = a ${DEFAULTS.backupDir}/ folder next to the database)` },
  "import.repo_aliases": { kind: "record", default: {}, group: "data", help: "repo name → short label in PR titles", legacy: "repoAliases" },
  "board.import_table": { kind: "string", default: "Inbox", group: "board", help: "table where imported items land" },
  "board.group_by": { kind: "enum", values: ["none", "tag"], default: "none", group: "board", help: "default grouping inside tables" },
  "board.default_filter": { kind: "string", default: "", group: "board", help: "filter applied on load (same grammar as search)" },
  "board.view": { kind: "enum", values: ["list", "columns", "split"], default: "list", group: "board", help: "default board view: list, columns (kanban), or split (list with a pinned detail drawer)" },
  "board.default_sort": { kind: "enum", values: ["manual", "created", "updated", "title", "priority", "needs", "tokens"], default: "manual", group: "board", help: "default item sort" },
  "board.click": { kind: "enum", values: ["drawer", "jump"], default: "drawer", group: "board", help: "what clicking a row does" },
  "board.confirm": { kind: "string[]", default: [], group: "board", help: "actions to confirm first: done, park, delete" },
  "focus.limit": { kind: "int", default: 5, min: 1, max: 50, group: "board", help: "task groups (goals) the Focus page shows; the rest fold under \"N more groups\" (chaos focus limit N)" },
  "board.poll_ms": { kind: "int", default: 2000, min: 1000, max: 60000, group: "board", help: "UI refresh interval (ms)" },
  "cmux.master_session": { kind: "string?", default: null, group: "integrations", help: "the coordinating master pane: its Claude session id (survives cmux restarts and --resume), its pane name, or its surface UUID; resolved live" },
  "cmux.master_surface": { kind: "string?", default: null, group: "integrations", help: "legacy: a surface:N ref of the master pane (breaks when cmux restarts); use cmux.master_session. Migrated to it on the next pane sync", legacy: "masterSurface" },
  "compute.host_probe": { kind: "command?", default: null, group: "integrations", help: "command that reaches a host (ssh target appended); null = no remote probes", legacy: "hostProbe" },
  "secrets.primary": { kind: "string", default: "", group: "integrations", help: "the machine whose Keychain holds the central secrets and pushes them to the other hosts (empty: this machine). Moving it: chaos secrets set each one there, then change this" },
  "compute.host_ssh": { kind: "record", default: {}, group: "integrations", help: "fleetq host name → ssh target", legacy: "hostSsh" },
  "machines.session_host": { kind: "record", default: {}, group: "integrations", help: "machine (a compute.host_ssh name) → the session host a moved pane runs under there (tmux; docs/pane-move.md lists the others); unlisted = tmux" },
  "compute.machine_aliases": { kind: "record", default: {}, group: "integrations", help: "other name → machine, for names the Resources page can't fold on its own (an ssh alias, a fleetq name): every alias of one machine shows as one card" },
  "compute.services": { kind: "lines", default: [], group: "integrations", help: "first-class services the Resources page names on each machine: [{label, pattern}], pattern matched against command lines; a label ending @m1,m2 is expected on those machines (down when missing)" },
  "compute.probe_ttl_s": { kind: "int", default: 60, min: 15, max: 3600, group: "integrations", help: "seconds a remote probe result is reused" },
  "procs.poll_s": { kind: "int", default: 30, min: 0, max: 3600, group: "integrations", help: "seconds between process reads per machine while a Compute page is open or a run is open (doubles per miss while a host doesn't answer); 0 = no poller" },
  "procs.idle_poll_s": { kind: "int", default: 300, min: 0, max: 86400, group: "integrations", help: "seconds between process reads while no Compute page is open and no run is open (procs.poll_s otherwise); 0 = no reads while idle" },
  "procs.footprint_s": { kind: "int", default: 0, min: 0, max: 86400, group: "integrations", help: "macOS: read each Mac's per-process memory footprint (one `top` sample, about 4 s of system time) at most this often, in seconds; 0 = RSS only. Linux always reads PSS" },
  "procs.my_tags": { kind: "string[]", default: [], group: "integrations", help: "tags whose items (and their -p<N> phases) count as mine on the Compute page's \"my items\" scope, with needs-you and unowned items" },
  "procs.md_path": { kind: "string", default: "PROCESSES.md", group: "integrations", help: "the markdown the poller writes each pass (relative to data.dir); empty = none" },
  "media.max_image_mb": { kind: "int", default: 10, min: 1, max: 200, group: "data", help: "the largest image (png, jpg, webp, gif) an attachment may be, in MB (docs/media.md)" },
  "media.max_video_mb": { kind: "int", default: 25, min: 1, max: 500, group: "data", help: "the largest clip (mp4) an attachment may be, in MB" },
  "canvas.snapshot_min": { kind: "int", default: 30, min: 5, max: 1440, group: "data", help: "the board snapshots each map (the ledger, each open goal's) this often, when it changed (chaos canvas snapshots ledger)" },
  "canvas.snapshot_keep_all_days": { kind: "int", default: 7, min: 1, max: 90, group: "data", help: "every map snapshot is kept this many days; older ones thin to one a day" },
  "canvas.snapshot_keep_days": { kind: "int", default: 90, min: 1, max: 3650, group: "data", help: "map snapshots older than this many days are deleted" },
  "canvas.snapshot_cap_mb": { kind: "int", default: 64, min: 1, max: 4096, group: "data", help: "map snapshots take at most this much space; past it the oldest go first" },
  "media.shot_timeout_s": { kind: "int", default: 30, min: 5, max: 600, group: "data", help: "chaos shot gives up after this many seconds (start the browser, load the page, capture), with the stage it was in" },
  "media.max_pdf_mb": { kind: "int", default: 10, min: 1, max: 200, group: "data", help: "the largest PDF an attachment may be, in MB" },
  "runs.stale_min": { kind: "int", default: 10, min: 1, max: 1440, group: "integrations", help: "a running run with no heartbeat for this many minutes reads as stale" },
  "runs.heavy_cpu": { kind: "int", default: 80, min: 1, max: 10000, group: "integrations", help: "a process at or above this %CPU…" },
  "storage.probe_s": { kind: "int", default: 300, min: 0, max: 86400, group: "integrations", help: "read each machine's disks (df, the APFS containers, swap) at most this often, in seconds, on the process poller's pass; 0 = never" },
  "storage.scan_s": { kind: "int", default: 0, min: 0, max: 604800, group: "integrations", help: "scan each machine's home folder for its biggest folders (du, niced, one at a time) this often, in seconds; 0 = on demand only (chaos storage scan, or the Scan button)" },
  "storage.scan_timeout_s": { kind: "int", default: 180, min: 10, max: 3600, group: "integrations", help: "give up a folder scan after this many seconds" },
  "storage.autoscan_timeout_s": { kind: "int", default: 900, min: 60, max: 7200, group: "integrations", help: "give up the background cleanup scan's git audit after this many seconds (a machine with hundreds of repositories needs minutes); the rest of the scan lists either way" },
  "storage.fleetq": { kind: "bool", default: true, group: "integrations", help: "list and clean fleetq's workspaces (lanes, repo caches, job folders) as a storage provider, through `fleetq workspaces` and `fleetq clean`" },
  "storage.candidate_roots": { kind: "string[]", default: ["~"], group: "integrations", help: "folders `storage candidates` searches for git worktrees and clones (~ is each machine's home folder)" },
  "storage.candidate_depth": { kind: "int", default: 4, min: 1, max: 8, group: "integrations", help: "how many folder levels below each root `storage candidates` searches" },
  "storage.candidate_min_age_d": { kind: "int", default: 7, min: 0, max: 3650, group: "integrations", help: "a worktree's last commit must be at least this many days old before a cleanup can remove it" },
  "storage.scratch_roots": { kind: "string[]", default: [], group: "integrations", help: "folders whose target-*, fleetq-* and wt-* folders are CI scratch a clean request can remove (e.g. ~/build); empty = none" },
  "health.conn_probe_s": { kind: "int", default: 30, min: 0, max: 3600, group: "integrations", help: "seconds between connection probes of each machine in compute.host_ssh (one short ssh, a tailscale ping, this machine's network; docs/connection-health.md); 0 = no probe" },
  "health.conn_timeout_s": { kind: "int", default: 6, min: 2, max: 30, group: "integrations", help: "the connection probe's ssh ConnectTimeout, in seconds (it wins over compute.host_probe's own)" },
  "health.conn_keep_d": { kind: "int", default: 14, min: 1, max: 90, group: "integrations", help: "days of connection probe rows kept" },
  "health.conn_raw_h": { kind: "int", default: 24, min: 1, max: 168, group: "integrations", help: "hours connection probe rows are kept one per probe; older ones are folded into 5-minute rows" },
  "health.conn_tailscale": { kind: "command?", default: ["tailscale"], group: "integrations", help: "the tailscale CLI the connection probe pings each machine with (direct or relayed); null = no tailscale ping" },
  "health.conn_tailscale_names": { kind: "record", default: {}, group: "integrations", help: "machine → its tailscale name, when it differs from the ssh target's HostName (ssh -G)" },
  "health.conn_internet": { kind: "string", default: "1.1.1.1", group: "integrations", help: "an address the connection probe pings to tell this machine's uplink from the far machine; empty = only the gateway" },
  "storage.autoscan_h": { kind: "int", default: 6, min: 0, max: 720, group: "integrations", help: "the cleanup scan runs by itself on each machine this often, in hours (sooner when a disk is low or fleetq needs disk); with storage.autoclean it deletes the safe classes, a recovery card first; 0 = no scan" },
  "storage.autoclean": { kind: "bool", default: false, group: "integrations", help: "off (the default): the scan only lists what is safe to clean and Apply on the cleanup page cleans it; on: the scan also deletes the safe classes by itself (finished jobs' fleetq folders, repo caches, archives, CI scratch, granted caches), never a running job's folder or anything holding unpushed work" },
  "storage.autoclean_off": { kind: "string[]", default: [], group: "integrations", help: "machines where the scan only lists and never deletes" },
  "storage.autoclean_job_d": { kind: "int", default: 2, min: 0, max: 365, group: "integrations", help: "a finished job's fleetq folder goes after this many idle days" },
  "storage.autoclean_age_d": { kind: "int", default: 7, min: 0, max: 365, group: "integrations", help: "fleetq repo caches and archives and CI scratch go after this many idle days" },
  "storage.autoscan_gap_m": { kind: "int", default: 30, min: 5, max: 1440, group: "integrations", help: "a low disk or fleetq's NEEDS-DISK starts the cleanup scan early, but never sooner than this many minutes after the last one" },
  "storage.autoscan_caches": { kind: "bool", default: true, group: "integrations", help: "the scheduled cleanup scan also measures the known caches (du); off: it lists them from the last folder scan" },
  "storage.backup_dir": { kind: "string?", default: null, group: "integrations", help: "where recovery cards' backups go, on the machine that runs the board (default: cleanup-backups next to the board's database); never inside a path being cleaned" },
  "storage.backup_cap_mb": { kind: "int", default: 200, min: 1, max: 102400, group: "integrations", help: "the recovery backups folder's size cap: over it, the oldest backup files go first (their cards keep the manifest)" },
  "storage.backup_keep_d": { kind: "int", default: 30, min: 1, max: 3650, group: "integrations", help: "recovery cards and their backups older than this many days are dropped" },
  "storage.backup_request_mb": { kind: "int", default: 20, min: 0, max: 10240, group: "integrations", help: "at most this much backup (bundles, patches, gzip'd logs) per clean request; past it a card keeps the manifest and says so" },
  "storage.clean_min_batch_mb": { kind: "int", default: 256, min: 0, max: 1048576, group: "integrations", help: "a cleanup stops when a batch of 5 worktree removals frees less than this (measured by df)" },
  "storage.warn_pct": { kind: "int", default: 15, min: 1, max: 99, group: "integrations", help: "the main disk below this percent free shows a warning on the Compute page" },
  "resources.reserve": { kind: "record", default: {}, group: "integrations", help: "kind → what each machine keeps for itself and never allocates, as a size, a count or a percent of capacity (defaults: memory 25%, storage 15%, cpu 2, gpu 0)" },
  "resources.ceiling": { kind: "record", default: {}, group: "integrations", help: "<machine>.<kind> → the most that may be allocated there (a size, count or percent), instead of capacity less the reserve" },
  "resources.default_lease_h": { kind: "int", default: 24, min: 1, max: 336, group: "integrations", help: "an allocation's lease when the request doesn't say, in hours" },
  "resources.max_lease_h": { kind: "int", default: 336, min: 1, max: 8760, group: "integrations", help: "the longest lease an allocation may ask for, in hours" },
  "identity.check_h": { kind: "int", default: 6, min: 1, max: 168, group: "integrations", help: "how often each identity's read-only status check runs, in hours" },
  "identity.fresh_min": { kind: "int", default: 30, min: 1, max: 1440, group: "integrations", help: "identity run checks first when the last check is older than this, in minutes" },
  "identity.warn_d": { kind: "int", default: 3, min: 0, max: 60, group: "integrations", help: "raise a needs-you item this many days before an identity's login expires" },
  "storage.alert_pct": { kind: "int", default: 10, min: 1, max: 99, group: "integrations", help: "the main disk below this percent free opens a needs-you item, \"Storage low on <machine>\"" },
  "storage.clear_pct": { kind: "int", default: 12, min: 1, max: 99, group: "integrations", help: "the Storage low item resolves itself once free space is back above this percent" },
  "runs.heavy_mem_mb": { kind: "int", default: 2048, min: 64, max: 1048576, group: "integrations", help: "a process using at least this much memory with no run or tag is untracked heavy in the Compute page's memory table" },
  "runs.heavy_min": { kind: "int", default: 60, min: 1, max: 100000, group: "integrations", help: "…for at least this many minutes is heavy; with no run or tag it is listed as untracked heavy" },
  "runs.process_min_s": { kind: "int", default: 300, min: 0, max: 86400, group: "integrations", help: "a process tagged to an item (explicitly or by path) becomes a run once it has run this many seconds" },
  "procs.path_items": { kind: "record", default: {}, group: "integrations", help: "working-directory prefix → item id: a process running under it is tagged to that item" },
  "stats.claude_dir": { kind: "string", default: DEFAULTS.claudeDir, group: "integrations", help: "Claude Code home (projects/ and sessions/)", legacy: "claudeDir" },
  "stats.backfill_days": { kind: "int", default: 8, min: 1, max: 90, group: "integrations", help: "first scan window (days)", legacy: "statsBackfillDays" },
  "stats.run_dirs": { kind: "string[]", default: [], group: "integrations", help: "local copies of run dirs with spend.log (relative to data.dir)", legacy: "runDirs" },
  "voice.needs_limit": { kind: "int", default: 5, min: 1, max: 20, group: "integrations", help: "how many needs-you items `focus --needs` returns by default" },
  "secrets.local_names": { kind: "string[]", default: [], group: "integrations", help: "machine names in the Secrets list that mean this machine (its hostname always does)" },
  "denials.stale_after_hours": { kind: "int", default: 24, min: 1, max: 720, group: "agents", help: "an open denied call older than this many hours is archived as stale (handled another way by now): hidden, out of the badge" },
  "denials.resolve_after_minutes": { kind: "int", default: 30, min: 1, max: 10080, group: "agents", help: "a denied call whose identical call later succeeded is marked resolved (and hidden) after this many minutes" },
  "panes.exited_hide_hours": { kind: "int", default: 6, min: 1, max: 720, group: "integrations", help: "exited panes leave the Panes list after this many hours (their rows stay for Stats; panes --include-exited lists them)" },
  "panes.handoff_dir": { kind: "string", default: "", group: "integrations", help: "folder of handoff notes named <anything>-<pane>.md; an item whose owner pane closed links its note. Empty = none" },
  "panes.audit_idle_hours": { kind: "int", default: 12, min: 1, max: 720, group: "integrations", help: "chaos panes audit recommends closing a finished agent tab idle this many hours (docs/panes-audit.md)" },
  "panes.audit_merge_max_tabs": { kind: "int", default: 3, min: 1, max: 50, group: "integrations", help: "chaos panes audit suggests merging a workspace of at most this many tabs into a bigger one of its project or label prefix" },
  "panes.cmux_state_file": { kind: "string", default: "~/Library/Application Support/cmux/session-com.cmuxterm.app.json", group: "integrations", help: "cmux's saved session; chaos panes audit reads only each markdown tab's file path from it. Empty = none" },
  "panes.denied_minutes": { kind: "int", default: 60, min: 5, max: 1440, group: "integrations", help: "a pane counts as denied while it has new Denied rows from this many minutes" },
  "grants.max_duration": { kind: "string", default: "90d", group: "agents", help: "how long a grant may last at most (docs/grants.md): a duration (14d, 3mo, 90d) or none for no expiry. Every grant command clamps --until to it and says so; without --until a grant lasts this long. Per domain: grants.max_duration.<domain>[.<resource>]" },
  "grants.max_duration.resources": { kind: "string?", default: null, group: "agents", help: "grants.max_duration for resources grants only (a duration or none); unset: the wider key's" },
  "grants.max_duration.resources.storage": { kind: "string?", default: null, group: "agents", help: "grants.max_duration for resources storage grants only (a duration or none); unset: the wider key's" },
  "grants.max_duration.identity": { kind: "string?", default: null, group: "agents", help: "grants.max_duration for identity grants only (a duration or none); unset: the wider key's" },
  "grants.max_duration.perms": { kind: "string?", default: null, group: "agents", help: "grants.max_duration for perms grants only (a duration or none); unset: the wider key's" },
  "grants.max_duration.perms.external": { kind: "string?", default: null, group: "agents", help: "grants.max_duration for perms external grants only (a duration or none); unset: the wider key's" },
  "grants.max_duration.ops": { kind: "string?", default: null, group: "agents", help: "grants.max_duration for ops grants only (a duration or none); unset: the wider key's" },
  "grants.max_duration.approvals": { kind: "string?", default: null, group: "agents", help: "grants.max_duration for approvals grants only (a duration or none); unset: the wider key's" },
  "grants.max_duration.plugins": { kind: "string?", default: null, group: "agents", help: "grants.max_duration for plugins grants only (a duration or none); unset: the wider key's" },
  "perms.no_opinion_default": { kind: "enum", values: ["allow", "deny"], default: "allow", group: "agents", help: "what chaos perms hook does with a write no rule covers: allow = no opinion, the harness decides (Claude Code prompts; Codex exec runs it), deny = refuse it. Either way each one is a journal row naming the harness (docs/permissions.md)" },
  "perms.edit_hook": { kind: "enum", values: ["off", "worktrees", "checkouts"], default: "off", group: "agents", help: "whether chaos perms hook decides Claude Code's Edit and Write calls by the owner's Edit rules: worktrees = only in a repo's linked worktrees, checkouts = any checkout of it (docs/permissions.md, \"File edits\"); the hook's matcher must include Edit|Write" },
  "schedules.ours": { kind: "string[]", default: [], group: "integrations", help: "launchd labels and unit names that start with one of these are ours on the Schedules page (e.g. com.example.); the board's own and GitLab's always are" },
  "schedules.dormant_d": { kind: "int", default: 14, min: 1, max: 365, group: "integrations", help: "a schedule that's on but hasn't run in this many days is flagged dormant" },
  "agents.require_reason": { kind: "bool", default: true, group: "agents", help: "agent panes must pass --reason for owner's calls (rank, park, cross-table moves)" },
  "denials.keep_days": { kind: "int", default: 14, min: 1, max: 90, group: "agents", help: "days a denied tool call stays on the Denied page" },
  "agents.tokens": { kind: "enum", values: ["off", "warn", "enforce"], default: "warn", group: "agents", help: "agent tokens (docs/owner-approvals.md): warn = a pane with no token works as before, labelled \"unknown: no token\" in decide rows and journals; enforce = it is an unknown agent in approval requests and checks, ops run and decide; off = no label. Relays always need the master's token" },
  "approvals.passkey": { kind: "bool", default: false, group: "board", help: "parked: approve from the phone with a passkey (docs/owner-approvals.md). Off: no passkey buttons, approvals at the terminal" },
  "approvals.origin": { kind: "string", default: "", group: "board", help: "the board's HTTPS address on the tailnet (https://<machine>.<tailnet>.ts.net) that passkeys are bound to; empty: only a loopback address" },
  "approvals.stale_d": { kind: "int", default: 5, min: 1, max: 365, group: "board", help: "a row on Approvals with no activity for this many days shows stale" },
  "filter.tags": { kind: "string[]", default: [], group: "board", help: "the tag filter every page starts with (shared by Board, Approvals, Stats and Compute; the URL's ?tags= wins)" },
  "filter.tag_mode": { kind: "enum", values: ["all", "any"], default: "all", group: "board", help: "the starting tag filter matches all of its tags, or any of them" },
  "approvals.submit_text": { kind: "string", default: "", group: "agents", help: "optional words for the {submit_text} token in approvals.submit_template (the default template, Approved: {what}, doesn't use it)" },
  "approvals.submit_template": { kind: "string", default: "Approved: {what}", group: "agents", help: "how an approval reads in the pane: {what} is a headline of at most 80 characters (the item's #id and ask or title, or the denied command's first line); {submit_text} adds approvals.submit_text if you want it" },
  "approvals.button_label": { kind: "string", default: "✓", group: "agents", help: "the approve button (✓) on every work item and denied row: it sends approvals.submit_template to its pane, or the master" },
  "replies.template": { kind: "string", default: "Re {what}: {reply}", group: "agents", help: "how a typed reply or a quick reply (Yes / No) to an item reads in its pane or the master: {what} is the same headline as an approval (#id and the ask or title, at most 80 characters), {reply} is what you typed" },
  "approvals.agent_footer": { kind: "string", default: " — track: chaos item report {id} \"<progress>\" · chaos item done {id} \"<evidence>\"", group: "agents", help: "one line appended to every ✓ and reply on an item, so the pane that gets it (in any repo) knows how to report progress and close it; {id} is the item; empty = none" },
  "ui.icons": { kind: "record", default: {}, group: "ui", display: true, help: "override the row action icons: {\"copy\":\"📋\", \"paste\":\"⎘\", …} (keys: paste, submit, copy, ask-master, done, dismiss, details, continue, yes, no)" },
  "needs.focus_after_submit": { kind: "bool", default: false, group: "agents", help: "after a quick reply, also focus the pane (off: stay on the board to click through a list)" },
  "needs.sort": { kind: "enum", values: ["created", "updated"], default: "created", group: "agents", help: "Approvals page: the default sort of Your choice (newest first; the page's dropdown can flip it)" },
  "server.port": { kind: "int", default: DEFAULTS.port, min: DEFAULTS.portMin, max: DEFAULTS.portMax, group: "server", help: "web UI port", legacy: "port" },
  "server.bind": { kind: "string", default: DEFAULTS.bind, group: "server", help: "address the web UI binds to" },
  "network.allowed_devices": { kind: "record", default: {}, group: "server", ownerTerminal: true, validate: allowedDevices,
    help: "tailnet devices that may open the board through chaos network serve: stable node ID → owner or viewer; every other device gets 403. Only the owner, at a terminal widens it: chaos grant network device <device> --as owner|viewer (docs/network.md)" },
  "network.port": { kind: "int", default: 0, min: 0, max: DEFAULTS.portMax, group: "server", validate: (v: number) => (v !== 0 && v < DEFAULTS.portMin ? `must be 0 or ${DEFAULTS.portMin}-${DEFAULTS.portMax}` : null),
    help: "the loopback port tailscale serve forwards tailnet requests to (0 = the board's port + 1); it answers proven tailnet devices only (docs/network.md)" },
  "onboarding.done": { kind: "bool", default: false, group: "appearance", help: "the first-run guide has been finished or skipped (reset to show it again)" },
  "ui.theme": { kind: "string", default: "system", group: "appearance", help: "theme id", display: true },
  "ui.glow": { kind: "bool", default: false, group: "appearance", help: "neon glow on accent text (themes that support it)", display: true },
  "ui.density": { kind: "enum", values: ["comfortable", "compact"], default: "comfortable", group: "appearance", help: "row density", display: true },
  "ui.font_scale": { kind: "int", default: 100, min: 80, max: 150, group: "appearance", help: "font size (% of browser default)", display: true },
  "ui.reduced_motion": { kind: "bool", default: false, group: "appearance", help: "turn off transitions", display: true },
  "ui.nav_layout": { kind: "enum", values: ["top", "sidebar"], default: "top", group: "appearance", help: "where the pages are: tabs across the top, or a sidebar on the left (same pages, order, keys and URLs)", display: true },
  "ui.nav_labels": { kind: "enum", values: ["icons", "full"], default: "icons", group: "appearance", help: "the sidebar: icons only (each name, key and badge on hover or focus), or icons and full names, which wrap rather than cut off (b switches)", display: true },
  "ui.nav_order": { kind: "navlayout", default: {}, group: "appearance", help: "the pages' order, kept per layout: the sidebar's { sections: [ids], pages: { section: [pages] } } and the top bar's flat top: [pages] (drag them; the number keys 1–9 follow the layout in use); a top bar never dragged follows the sidebar; empty = the built-in order", display: true },
  // Page state (docs/layout.md, "Page state"): what the owner arranges on a page by hand. Edited on the page through
  // PageState (public/uistate.js), seeded into the served page so the first paint is final; one line here per key.
  "page.sidebar.folded": { kind: "string[]", default: [], group: "page", help: "the sidebar sections folded away (click a heading)", display: true },
  "page.approvals.folded": { kind: "string[]", default: [], group: "page", help: "the project groups folded on Approvals (- is No project)", display: true },
  "page.approvals.self_grants": { kind: "bool", default: true, group: "page", help: "Approvals → Grants shows only the grants agents made for themselves", display: true },
  "page.next.open": { kind: "string[]", default: [], group: "page", help: "the focuses whose Next 3 fold is open on Approvals (none is no focus)", display: true },
  "page.board.schedules": { kind: "enum", values: ["ours", "all"], default: "ours", group: "page", help: "the Board's Schedules card: ours, or every schedule", display: true },
  "page.spend.by": { kind: "enum", values: ["item", "table", "pane", "project"], default: "pane", group: "page", help: "what Spend groups token usage by", display: true },
  "page.resources.machine": { kind: "string", default: "", group: "page", help: "the machine Resources shows (empty = every machine; the URL's ?m= wins)", display: true },
  "ui.keymap": { kind: "keymap", default: {}, group: "appearance", help: "action → key overrides (empty = defaults)", display: true },
};

function check(key: string, v: unknown): unknown {
  const out = checkKind(key, v);
  const why = SCHEMA[key].validate?.(out);
  if (why) throw new BoardError(`${key}: ${why}`, "invalid", SCHEMA[key].help);
  return out;
}

function checkKind(key: string, v: unknown): unknown {
  const s = SCHEMA[key];
  if (!s) throw new BoardError(`unknown setting "${key}"`, "not_found", "chaos settings list");
  const bad = (why: string) => { throw new BoardError(`${key}: ${why}`, "invalid", s.help); };
  switch (s.kind) {
    case "string": if (typeof v !== "string") bad("must be a string"); return v;
    case "string?": if (v !== null && typeof v !== "string") bad("must be a string or null"); return v === "" ? null : v;
    case "int": {
      const n = typeof v === "string" ? Number(v) : v;
      if (!Number.isInteger(n)) bad("must be an integer");
      if ((s.min !== undefined && (n as number) < s.min) || (s.max !== undefined && (n as number) > s.max)) bad(`must be ${s.min}-${s.max}`);
      return n;
    }
    case "bool": {
      if (typeof v === "boolean") return v;
      if (/^(true|on|yes|1)$/i.test(String(v))) return true;
      if (/^(false|off|no|0)$/i.test(String(v))) return false;
      return bad("must be true or false");
    }
    case "enum": if (!s.values!.includes(String(v))) bad(`must be one of ${s.values!.join(", ")}`); return String(v);
    case "string[]": {
      const a = typeof v === "string" ? v.split(",").map((x) => x.trim()).filter(Boolean) : v;
      if (!Array.isArray(a) || a.some((x) => typeof x !== "string")) bad("must be a list of strings");
      return a;
    }
    case "navlayout": {
      // The sidebar's order (public/keymap.js layout): sections, and each section's pages; unknown ids are ignored when read.
      const ok = v && typeof v === "object" && !Array.isArray(v) && (v.sections === undefined || (Array.isArray(v.sections) && v.sections.every((x: unknown) => typeof x === "string")))
        && (v.pages === undefined || (typeof v.pages === "object" && !Array.isArray(v.pages) && Object.values(v.pages).every((x) => Array.isArray(x) && x.every((y) => typeof y === "string"))))
        && (v.top === undefined || (Array.isArray(v.top) && v.top.every((x: unknown) => typeof x === "string")));
      if (!ok) bad("must be { sections: [ids], pages: { section: [pages] }, top: [pages] }");
      return v;
    }
    case "record": if (!v || typeof v !== "object" || Array.isArray(v) || Object.values(v).some((x) => typeof x !== "string")) bad("must be an object of strings"); return v;
    case "lines": {
      if (!Array.isArray(v) || v.some((x: any) => typeof x?.label !== "string" || typeof x?.pattern !== "string")) bad("must be a list of {label, pattern}");
      for (const x of v as { pattern: string }[]) { try { new RegExp(x.pattern, "m"); } catch { bad(`bad pattern ${x.pattern}`); } }
      return v;
    }
    case "command?": if (v !== null && (!Array.isArray(v) || !v.length || v.some((x) => typeof x !== "string"))) bad("must be a command (list of strings) or null"); return v;
    case "keymap": {
      const errs = Keymap.check(v);
      if (errs.length) bad(errs.join("; "));
      return v;
    }
  }
}

/** Check a value against a setting's schema without writing it; returns the stored form. */
export function validateSetting(key: string, raw: unknown) {
  return check(key, parseValue(key, raw));
}

/** Parse a CLI/UI string into the setting's type (JSON when it looks like JSON). */
export function parseValue(key: string, raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  const s = SCHEMA[key];
  // A plain string setting takes the text as is (a template like "{submit_text}: {what}" isn't JSON).
  if (s && (s.kind === "string" || (s.kind === "string?" && raw !== "null"))) return raw;
  if (s && ["record", "lines", "keymap", "command?", "navlayout"].includes(s.kind) || /^[[{]/.test(raw) || raw === "null") {
    try { return JSON.parse(raw); } catch { throw new BoardError(`${key}: not valid JSON`, "invalid", s?.help ?? ""); }
  }
  return raw;
}

const read = (db: Database, key: string) => db.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?").get(key);

export function getSetting<T = unknown>(db: Database, key: string): T {
  const s = SCHEMA[key];
  if (!s) throw new BoardError(`unknown setting "${key}"`, "not_found", "chaos settings list");
  const r = read(db, key);
  return (r ? JSON.parse(r.value) : s.default) as T;
}

/** A UI-only setting can be changed only by the board page in a browser (gate.ts sets ctx.browser). */
const fromUi = (ctx: Ctx) => ctx.actor === "ui" && ctx.browser === true;
/** The owner at a terminal of their own (owner-approvals.ts: a tty and no agent among the ancestors). */
const ownerTerminal = (ctx: Ctx) => (require("./owner-approvals") as typeof import("./owner-approvals")).ownerAtTerminalNow(ctx);
/** Does `after` only take entries away from `before` (both records)? Anyone may narrow an owner-terminal setting. */
const narrows = (before: unknown, after: unknown) => !!before && !!after && typeof before === "object" && typeof after === "object" && !Array.isArray(before) && !Array.isArray(after)
  && Object.entries(after as Record<string, unknown>).every(([k, x]) => (before as Record<string, unknown>)[k] === x);
function guardUiOnly(ctx: Ctx, key: string, change?: { before: unknown; after: unknown }) {
  if (SCHEMA[key]?.uiOnly && !fromUi(ctx))
    throw new BoardError(`${key} can only be changed on the Settings page in the browser`, "forbidden", "open Settings → Agents in the board");
  if (SCHEMA[key]?.ownerTerminal && !(change && narrows(change.before, change.after)) && !ownerTerminal(ctx))
    throw new BoardError(`${key} can only be widened by the owner, at a terminal of their own`, "forbidden", `the owner types it: chaos settings set ${key} …`);
}

/** Settings that widen or narrow what an agent may do: a change to one is a grant-ledger row (grant-ledger.ts). */
export const PERMISSION_SETTING = /^(grants\.|perms\.|ops\.|spawn\.|agents\.|identit|secrets\.|plugins?\.|network\.|approvals\.(passkey|origin)$)/;
const ledgerSetting = (db: Database, ctx: Ctx, key: string, command: string, scope: string) => {
  const gl = require("./grant-ledger") as typeof import("./grant-ledger");
  gl.record(db, ctx, { event: "grant", source: "settings", ref: key, command, scope });
};

/** `ledger: false`: the caller writes its own grant-ledger row for this change, in the same transaction (network.ts). */
export function setSetting(db: Database, ctx: Ctx, key: string, raw: unknown, o: { ledger?: boolean } = {}) {
  if (!SCHEMA[key]) throw new BoardError(`unknown setting "${key}"`, "not_found", "chaos settings list");
  const v = check(key, parseValue(key, raw));
  if (key.startsWith("grants.max_duration") && v != null) {
    const gd = require("./grant-duration") as typeof import("./grant-duration");
    if (gd.parseDuration(v) === undefined) throw new BoardError(`${key} is a duration (14d, 3mo, 90d) or none; got "${v}"`, "invalid", `chaos settings set ${key} 90d`);
    for (const l of gd.checkSetting(db, key, v)) gd.note(l); // what lowering the cap does to the overrides and the live grants
  }
  const before = getSetting(db, key);
  guardUiOnly(ctx, key, { before, after: v });
  if (o.ledger === false) return writeSetting(db, ctx, key, v, before);
  if (PERMISSION_SETTING.test(key) && JSON.stringify(before) !== JSON.stringify(v)) {
    const gl = require("./grant-ledger") as typeof import("./grant-ledger");
    return gl.inTx(db, () => { const out = writeSetting(db, ctx, key, v, before); ledgerSetting(db, ctx, key, `settings set ${key} ${JSON.stringify(v).slice(0, 200)}`, `${key}: ${JSON.stringify(before).slice(0, 100)} → ${JSON.stringify(v).slice(0, 100)}`); return out; });
  }
  return writeSetting(db, ctx, key, v, before);
}
function writeSetting(db: Database, ctx: Ctx, key: string, v: unknown, before: unknown) {
  db.run(
    "INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, unixepoch(), ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by",
    [key, JSON.stringify(v), ctx.actor],
  );
  if (JSON.stringify(before) !== JSON.stringify(v)) logEvent(db, ctx, {}, `setting ${key} = ${JSON.stringify(v).slice(0, 120)}`);
  return v;
}

export function resetSetting(db: Database, ctx: Ctx, key?: string) {
  if (key && SCHEMA[key]) guardUiOnly(ctx, key, { before: getSetting(db, key), after: SCHEMA[key].default });
  // Reset-all from anywhere but the page leaves UI-only settings alone, and from anywhere but the owner's terminal the owner-terminal ones.
  const keys = key ? [key] : db.query<{ key: string }, []>("SELECT key FROM settings").all().map((r) => r.key)
    .filter((k) => (fromUi(ctx) || !SCHEMA[k]?.uiOnly) && (!SCHEMA[k]?.ownerTerminal || narrows(getSetting(db, k), SCHEMA[k].default) || ownerTerminal(ctx)));
  const gl = require("./grant-ledger") as typeof import("./grant-ledger");
  gl.inTx(db, () => {
    for (const k of keys) {
      if (!SCHEMA[k] && key) throw new BoardError(`unknown setting "${k}"`, "not_found", "chaos settings list");
      const had = db.query("SELECT 1 FROM settings WHERE key = ?").get(k);
      const before = PERMISSION_SETTING.test(k) && had ? getSetting(db, k) : undefined;
      db.run("DELETE FROM settings WHERE key = ?", [k]);
      if (PERMISSION_SETTING.test(k) && had && JSON.stringify(before) !== JSON.stringify(SCHEMA[k]?.default)) ledgerSetting(db, ctx, k, `settings reset ${k}`, `${k}: ${JSON.stringify(before).slice(0, 100)} → default ${JSON.stringify(SCHEMA[k]?.default).slice(0, 100)}`);
    }
  });
  if (keys.length) logEvent(db, ctx, {}, key ? `setting ${key} reset to default` : `all settings reset to defaults (${keys.length})`);
  return keys;
}

/** The tags in a filter (filter.tags, or tag:a,b in board.default_filter) whose focus was closed and not reopened. */
export function closedFocusTags(db: Database, tags: string[]): { tag: string; closed_at: number }[] {
  if (!tags.length || !db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'focus_closes'").get()) return [];
  const q = db.query<{ at: number }, [string]>("SELECT at FROM focus_closes WHERE tag = ? AND reopened_at IS NULL ORDER BY id DESC LIMIT 1");
  return tags.flatMap((tag) => { const r = q.get(tag); return r ? [{ tag, closed_at: r.at }] : []; });
}
export const filterTags = (f: string) => [...f.matchAll(/(?:^|\s)tag:(\S+)/g)].flatMap((m) => m[1].split(",")).filter(Boolean);

/** The filter a fresh page starts with: board.default_filter plus filter.tags, less any tag of a closed focus (named in dropped). */
export function filterDefaults(db: Database): { filter: string; dropped: { tag: string; closed_at: number }[] } {
  const def = String(getSetting(db, "board.default_filter") ?? "");
  const raw = ((getSetting(db, "filter.tags") as string[]) ?? []).map(String);
  const dropped = closedFocusTags(db, [...new Set([...raw, ...filterTags(def)])]);
  const gone = new Set(dropped.map((c) => c.tag));
  const tags = raw.filter((x) => !gone.has(x));
  const t = !tags.length ? "" : getSetting(db, "filter.tag_mode") === "any" ? `tag:${tags.join(",")}` : tags.map((x) => `tag:${x}`).join(" ");
  const kept = def.split(/\s+/).map((w) => { const m = /^tag:(.+)$/.exec(w); if (!m) return w; const left = m[1].split(",").filter((x) => !gone.has(x)); return left.length ? `tag:${left.join(",")}` : ""; }).filter(Boolean).join(" ");
  return { filter: [kept, t].join(" ").trim(), dropped };
}

export function listSettings(db: Database) {
  const rows = new Map(db.query<{ key: string; value: string; updated_at: number; updated_by: string }, []>("SELECT * FROM settings").all().map((r) => [r.key, r]));
  return Object.entries(SCHEMA).map(([key, s]) => {
    const r = rows.get(key);
    return {
      key, group: s.group, value: r ? JSON.parse(r.value) : s.default, default: s.default, is_default: !r,
      kind: s.kind, help: s.help, ...(s.values ? { values: s.values } : {}), ...(s.min !== undefined ? { min: s.min, max: s.max } : {}),
      display: !!s.display, ui_only: !!s.uiOnly, ...(s.ownerTerminal ? { owner_terminal: true } : {}), updated_at: r?.updated_at ?? null, updated_by: r?.updated_by ?? null,
      ...(key === "filter.tags" || key === "board.default_filter" ? (() => { const v = getSetting(db, key); const c = closedFocusTags(db, Array.isArray(v) ? v.map(String) : filterTags(String(v ?? ""))); return c.length ? { warn: `names a closed focus (${c.map((x) => `${x.tag}, closed ${new Date(x.closed_at * 1000).toISOString().slice(0, 10)}`).join("; ")}): pages don't apply it; reset it` } : {}; })() : {}),
    };
  });
}

/**
 * One-time migration from a legacy JSON config file (CHAOS_CONFIG / FOCUS_CONFIG). Runs only while the
 * settings table is empty; afterwards the file is ignored.
 */
export function migrateLegacyConfig(db: Database, file: string | undefined) {
  if (!file || !existsSync(file)) return 0;
  if (db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM settings").get()!.n) return 0;
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch { return 0; }
  const ctx: Ctx = { actor: "migrate", role: "owner", reason: "one-time import of the legacy config file" };
  let n = 0;
  for (const [key, s] of Object.entries(SCHEMA)) {
    if (!s.legacy || raw[s.legacy] === undefined) continue;
    const v = s.kind === "string" && typeof raw[s.legacy] === "string" ? expand(raw[s.legacy] as string) : raw[s.legacy];
    try { setSetting(db, ctx, key, v); n++; } catch (e) { console.error(`settings migration: skipped ${key}: ${(e as Error).message}`); }
  }
  return n;
}
