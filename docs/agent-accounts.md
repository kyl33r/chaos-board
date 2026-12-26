# Agent harnesses and accounts (design)

Status: proposal, not built. Its accounts table is superseded by [identities.md](identities.md) (a harness account is a `claude/<name>` or `codex/<name>` identity). Nothing else here runs until the owner has read it and answered
[Decisions for the owner](#decisions-for-the-owner).

Scope:

1. Run Codex CLI and opencode sessions as work panes beside Claude Code panes.
2. Keep several saved logins per provider and switch between them when one hits its usage limit
   (ask by default; automatic only behind an owner-only toggle).
3. Make the board harness-neutral, behind one adapter interface per harness.

Companion design: [multi-device.md](multi-device.md). Its `chaos handoff` is the switch mechanism
used here.

## Verdict

- **All three CLIs can keep separate logins side by side.** Each isolates its login by one
  environment variable:
  - Claude Code: `CLAUDE_CONFIG_DIR`. The Keychain entry is keyed to the directory.
  - Codex: `CODEX_HOME`.
  - opencode: `XDG_DATA_HOME`.

  Each variable also moves *other* state (transcripts, memory, session DBs). So an account home must
  be a thin directory: its own credentials, plus symlinks back to the one shared store. Verified on
  this machine with empty homes; see [Evidence](#evidence).
- **Each harness exposes a usable limit signal with a reset time, and no message text is needed to
  read it:**
  - Claude: a transcript record with `"error":"rate_limit"` that reads `… limit · resets <time>`.
  - Codex: `token_count.rate_limits.{primary,secondary}.used_percent` reaching 100, with
    `resets_at` in epoch seconds.
  - opencode: weakest of the three; a `retry` session status or an `APIError` on the message.
- **Session discovery is cheaper than expected.** `cmux sessions list --json` already maps
  surface → agent → session id, pid, transcript path and lifecycle for Claude, Codex *and*
  opencode, from cmux's own hooks. Devices without cmux (tmux) need small hooks of our own.
  Codex has native lifecycle hooks; opencode has plugins.
- **The board CLI already works as a harness-neutral bus.** Codex and opencode read `AGENTS.md`
  natively. The gap is that Codex's `workspace-write` sandbox blocks writes to the board's database
  unless the launcher adds it as a writable root.
- **Policy risk (the owner decides):**
  - Switching from a limited Claude account to Codex, on its own paid plan, is ordinary use.
  - Rotating *several Claude accounts* (or several ChatGPT accounts) to get past usage limits sits
    close to provider terms on bypassing limits. Details are in [Risks](#risks).
  - A Claude Pro/Max login inside opencode is explicitly not allowed. The opencode adapter must use
    an OpenAI login or an API key, never a Claude subscription.

## Per-harness table

Versions checked: Claude Code 2.1.332, codex-cli 0.171.0, opencode 1.18.31.

| | Claude Code | Codex CLI | opencode |
| --- | --- | --- | --- |
| Account isolation | `CLAUDE_CONFIG_DIR=<home>` | `CODEX_HOME=<home>` | `XDG_DATA_HOME=<home>` (holds `opencode/auth.json` and the DB); `OPENCODE_DB` can point back to a shared DB |
| What else the variable moves | `projects/` (transcripts, auto memory), `sessions/`, `settings.json`, `skills/`, `plugins/`, `.claude.json`, `history.jsonl` | `config.toml`, `sessions/`, `history.jsonl`, sqlite state, `log/`, `hooks/`, `AGENTS.md` | session DB, `log/`, snapshots, and every other XDG-data user in the process tree (including this board's default data dir) |
| Credential store | macOS Keychain `Claude Code-credentials[-<hash of dir>]`, fallback `.credentials.json` | `auth.json` in the home, or the keyring (`cli_auth_credentials_store`); keyring account `cli\|<sha256(home)[:16]>` | `auth.json` (one credential per provider); console login in the DB `account` table |
| Login check (no LLM call) | `claude auth status` → JSON `loggedIn`, `authMethod`, `subscriptionType` | `codex login status` → `Logged in using ChatGPT` / `Not logged in` | `opencode auth list` → provider list |
| Login (the owner runs it) | `CLAUDE_CONFIG_DIR=<home> claude` then `/login` | `CODEX_HOME=<home> codex login` (`--device-auth` on a headless host) | `XDG_DATA_HOME=<home> opencode auth login` |
| Pane → session | `<dir>/sessions/<pid>.json` + tty (today); `cmux sessions list` | `cmux sessions list` (cmux injects Codex hooks); elsewhere our own `SessionStart` hook | `cmux sessions list` (cmux plugin `cmux-session.js`); elsewhere a plugin of our own or `--port` + `/session/status` |
| Status | `sessions/<pid>.json` `status` (busy/idle/waiting); cmux `agent_lifecycle` (running, idle, needsInput, backgroundWorkPending) | hooks: `UserPromptSubmit` → moving, `PermissionRequest` → waiting, `Stop` → idle; cmux `agent_lifecycle` (running/idle) | `session.status` event: idle, busy, `retry{attempt,message,next}`; `permission.asked`/`permission.replied` |
| Transcript | `projects/<p>/<session>.jsonl` | `sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl` | SQLite `message`, `part`, `session` tables |
| Usage fields (metadata only) | `message.usage` per assistant record (input, output, cache write, cache read) | `event_msg/token_count.info.last_token_usage`: `input_tokens`, `cached_input_tokens`, `cache_write_input_tokens`, `output_tokens`, `reasoning_output_tokens`, `total_tokens` | `message.data.tokens.{input,output,reasoning,cache.read,cache.write}`, `cost`; per-session totals on `session.tokens_*`, `cost` |
| Context size | last usage record (today) | `last_token_usage` vs `info.model_context_window` (258,400 here) | last assistant `tokens.input + cache.read` vs the model limit |
| Limit signal | `isApiErrorMessage:true`, `error:"rate_limit"`, text `You've hit your <5-hour\|session\|weekly\|Opus\|Sonnet\|individual spend> limit · resets <time> (<tz>)`; also statusline `rate_limits.five_hour\|seven_day.{used_percentage,resets_at}` | `rate_limits.primary\|secondary.used_percent` ≥ 100 + `resets_at` (epoch s); `rate_limit_reached_type` exists but was never set in 85,901 records; the error text (`You've hit your usage limit. Try again at …`) is **not** persisted | `retry` status message; `message.data.error` (`APIError` + message); exact limit wording not found |
| Login lost | `error:"authentication_failed"` (`Login expired · Please run /login`) | `codex login status` | `APIError` `Invalid API key.` |
| Approvals / denials | `tool_result` texts (today, `denials.ts`) | not in the rollout (approval events aren't persisted); `item_completed` with `status:"declined"`; live: `PermissionRequest` hook | `permission.asked`/`replied` events (server SSE or plugin) |
| Compact / clear | `/compact`, `/clear` | `/compact`, `/new` | `/compact` (alias `/summarize`), `/new` |
| Fresh launch from a brief | `claude --model <m> --name <n> "Read and follow <brief>"` | `codex -m <m> -s workspace-write -a on-request -c sandbox_workspace_write.writable_roots='["<board data dir>"]' "Read and follow <brief>"` | `opencode --port <p> --prompt "Read and follow <brief>"` (flag to verify on 1.18) |
| Instructions file | `CLAUDE.md` | `AGENTS.md` (global `$CODEX_HOME/AGENTS.md`, then git root → cwd, 32 KiB cap) | `AGENTS.md`, falling back to `CLAUDE.md` per directory and `~/.claude/CLAUDE.md` globally |
| Own server API | none | `app-server` (not needed here) | `opencode serve` / TUI `--port`: `GET /session/status`, `GET /event` (SSE), `POST /session/:id/permissions/:id` |
| Not available | — | approval prompts and error text in logs; a session-name flag | limit wording; a status file without cmux, a plugin or `--port` |

## Evidence

Commands run on 2026-12-10 on the laptop. Credentials were never read: only names, field shapes and
counts. Emails were redacted in the output.

- **Claude, isolation.** Ran `CLAUDE_CONFIG_DIR=<empty scratch dir> claude auth status`.
  - It returned `"loggedIn": false` and `"projectsDirectory": "<scratch>/projects"`; the default
    dir returned `loggedIn: true`, `subscriptionType: "max"`.
  - Conclusion: the login is per directory, and so are transcripts and memory unless `projects/` is
    shared.
  - The docs say the same: <https://code.claude.com/docs/en/iam> ("keys the macOS Keychain entry to
    that directory too") and <https://code.claude.com/docs/en/claude-directory>.
  - `child-logs/` stays in `~/.claude` either way.
- **Claude, Keychain.** `security dump-keychain` (service names only) lists
  `Claude Code-credentials` and one `Claude Code-credentials-<8 hex>`: a second directory's login
  already exists on this machine. Issue: <https://github.com/anthropics/claude-code/issues/79223>.
- **Claude, limit records.** I grouped every `isApiErrorMessage:true` record under
  `~/.claude/projects` by `error` and the first 70 characters:
  - `rate_limit` (21 records) with three wordings:
    - `You've hit your weekly limit · resets Nov 10 at 11pm (<tz>)`
    - `You've hit your 5-hour limit · resets 8:10pm (<tz>)`
    - `You've hit your individual spend limit · run /usage-credits …`
  - `authentication_failed` (16): `Login expired · Please run /login`, `Not logged in · Please run /login`.
  - `server_error` (215): sleep, DNS and connection drops. These are *not* limits.

  The wording list matches <https://code.claude.com/docs/en/errors>. Today `panes.ts` sets
  `limited` with a loose regex over the last record, so it can match a `server_error` that mentions
  a limit.
- **Claude, statusline.** `rate_limits.five_hour|seven_day.{used_percentage,resets_at}` are present
  for subscription logins after the first response. This is an early warning (for example 85%) and
  gives an exact epoch reset time. <https://code.claude.com/docs/en/statusline>
- **Codex, isolation.** `CODEX_HOME=<empty scratch dir> codex login status` returned
  `Not logged in`; the default home returned `Logged in using ChatGPT`.
- **Codex, rollouts.** 776 rollouts under `~/.codex/sessions`.
  - Record types: `session_meta`, `turn_context` (with `approval_policy` and `sandbox_policy`),
    `response_item`, and `event_msg` of `token_count`, `task_started`, `task_complete`,
    `turn_aborted`, `item_completed` and `thread_settings_applied`.
  - Across all rollouts: 85,910 `token_count` records; `used_percent` peaked at 100.0;
    `rate_limit_reached_type` was always null. There were no `error` records.
  - `item_completed` statuses include `FileChange declined` (4).
  - Source agrees: the rollout persistence policy drops `Error`, `ExecApprovalRequest` and
    `RequestPermissions`
    (<https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/rollout/src/policy.rs>). The
    error wording is in `codex-rs/protocol/src/error.rs` at the same tag.
  - Codex's own log DB (`logs_2.sqlite`) had 0 rows with the usage-limit text.
- **Codex, hooks.** The cmux wrapper (`cmux-codex-wrapper`) injects Codex hooks per invocation.
  Its header lists `SessionStart`, `UserPromptSubmit`, `Stop`, `PreToolUse`, `PostToolUse` and
  `PermissionRequest`, "with Codex's real session_id". `notify = [...]` gets
  `{"type":"agent-turn-complete", "thread-id", "turn-id", "cwd", …}`
  (<https://github.com/openai/codex/blob/rust-v0.171.0/codex-rs/hooks/src/legacy_notify.rs>).
- **cmux sessions.** `cmux sessions list --all --json` returned 89 records: claude 60, opencode 27,
  codex 2.
  - Fields: `agent`, `surface_id`, `workspace_id`, `session_id`, `pid`, `transcript_path`,
    `runtime_status`, `agent_lifecycle`, `session_home`, `cwd`.
  - `agent_lifecycle` values seen: claude `idle`, `running`, `backgroundWorkPending`, `needsInput`;
    codex `running`, `idle`; opencode `idle`, `unknown`.
- **opencode, isolation.** `XDG_DATA_HOME=<empty scratch dir> opencode auth list` returned
  `0 credentials` at `<scratch>/opencode/auth.json`; the default shows 2 credentials (an API one
  and an OpenAI OAuth one).
  - DB tables include `session` (with `tokens_input`, `tokens_output`, `tokens_reasoning`,
    `tokens_cache_read`, `tokens_cache_write` and `cost`), `message`, `part`, `event`,
    `permission`, `account` and `credential`.
  - Message `error.name` values seen: `MessageAbortedError`, `APIError` (`Insufficient balance`,
    `Invalid API key.`), `ContextOverflowError`, `UnknownError`.
  - `OPENCODE_DB` overrides the DB path
    (<https://github.com/anomalyco/opencode/blob/v1.18.31/packages/core/src/database/database.ts>);
    `OPENCODE_CONFIG_DIR` moves only config.
  - Status and permission event schemas:
    <https://github.com/anomalyco/opencode/blob/v1.18.31/packages/schema/src/session-status-event.ts>,
    `…/schema/src/v1/permission.ts`.

## Harness adapter interface

Every Claude-specific reader today goes through four places:

- `importer.ts` `livePanes` (sessions dir + tty);
- `stats.ts` (transcripts, `stats.claude_dir`);
- `denials.ts` (`tool_result` texts);
- `panes.ts` `contextOf` (context, `limited`).

Each becomes a call on an adapter. `store.ts` `derivePaneStates` keeps computing `pstates`; it gets
its inputs from the adapter instead of from Claude paths.

```ts
type Harness = "claude" | "codex" | "opencode";
type Status = "moving" | "idle" | "waiting" | "limited" | "exited";

interface SessionRef { harness: Harness; account: string; pid: number; sessionId: string;
  transcript: string | null; surface: string | null; cwd: string }

interface HarnessAdapter {
  id: Harness;
  instructionsFile: "CLAUDE.md" | "AGENTS.md";
  /** env that selects an account home; {} for the default home */
  homeEnv(home: string): Record<string, string>;
  /** no LLM call; never reads the credential itself */
  loginStatus(home: string): Promise<{ loggedIn: boolean; plan?: string } | null>;
  loginCommand(home: string): string;                 // printed for the owner to run
  launch(o: { home: string; model?: string; cwd: string; brief: string; name: string }): string[];
  sessions(): Promise<SessionRef[]>;                   // live sessions on this device
  status(s: SessionRef): Status | null;                 // null = unknown, leave as is
  context(s: SessionRef): { tokens: number; window: number | null } | null;
  usage(sinceMs: number): UsageRow[];                   // token counts only, never text
  limit(s: SessionRef): { kind: string; resetsAt: number | null } | null;
  loginLost(s: SessionRef): boolean;
  denials(sinceMs: number): DenialRow[];                // redacted, as today
  controls: { compact: string; clear: string; safeWhen: Status[] };  // safeWhen: ["idle"]
}
```

Rules shared by every adapter:

- **Metadata only.** Read token counts, record types, status words, ids and the single limit or
  error record. Never read message text, tool inputs past what `denials.ts` already redacts, or a
  credential.
- **Discovery order:**
  1. `cmux sessions list --json` where cmux runs. It covers all three harnesses and gives the
     surface directly.
  2. Our own hook or plugin sidecar files.
  3. The harness's native file: Claude `sessions/<pid>.json`; Codex rollout mtime; opencode DB.
- **Fallback with no status source.** Use the pid's CPU and child processes, and the transcript's
  mtime and size. This tells *moving* from *not moving*. It **can't** tell waiting-on-the-owner
  from idle, and it can't tell limited from idle. Show those panes as `idle?`, never `waiting`.
- **Sidecar for devices without cmux.** One small hook script per harness writes
  `<dataDir>/harness-sessions/<harness>-<pid>.json` with
  `{harness, account, pid, sessionId, transcript, status, statusAt}`. This is the same shape as
  Claude's `sessions/<pid>.json`, so one reader serves all.
  - Codex: entries in the shared `hooks.json` for `SessionStart`, `UserPromptSubmit`,
    `PermissionRequest` and `Stop`.
  - opencode: a plugin on `session.status` and `permission.asked`.
  - Claude: none needed.

## Account homes

Layout: one thin home per (harness, label). The label `default` means the CLI's normal home, with
no environment variable set.

```
~/.agent-accounts/
  claude/<label>/                 CLAUDE_CONFIG_DIR
    .claude.json                  per account (holds the account identity)
    projects  -> ~/.claude/projects     transcripts + auto memory: ONE store
    sessions  -> ~/.claude/sessions     so the board sees every pane
    settings.json, CLAUDE.md, skills, plugins, agents, commands, hooks,
    plans, todos, file-history, history.jsonl  -> ~/.claude/…
  codex/<label>/                  CODEX_HOME
    auth.json                     per account (0600), or keyring
    config.toml, AGENTS.md, hooks.json, hooks, rules, skills, plugins,
    memories, sessions, archived_sessions, history.jsonl  -> ~/.codex/…
  opencode/<label>/               XDG_DATA_HOME
    opencode/auth.json            per account
    (OPENCODE_DB=~/.local/share/opencode/opencode.db shared)
```

Rules:

- **Share by allowlist, keep the rest per account.** Credentials, `.claude.json` (it carries
  `oauthAccount`), telemetry, daemon state and caches stay in the account home. Everything in the
  allowlist above is a symlink.
- **Seed `.claude.json` from the default.** It also carries project trust and user-scope MCP
  servers. `chaos account add` copies those keys, and not the identity keys, from the default file.
  `chaos account sync` repeats the copy on demand. Drift between accounts is the main cost of this
  layout.
- **Codex SQLite state stays per home.** That covers thread index, logs and queue. The rollouts
  themselves are shared through `sessions/`, so Stats sees them all. `codex resume` across accounts
  won't list the other account's threads, which is fine: a switch is always a fresh session.
- **opencode's `XDG_DATA_HOME` leaks.** Every tool started inside that pane inherits it, including
  this board's CLI, whose default data dir is `$XDG_DATA_HOME/chaos-board`. So the launcher also sets
  `CHAOS_DATA_DIR` (or `CHAOS_SERVER` once multi-device lands) explicitly. The same applies to any
  other XDG-data tool the pane runs.
- **Memory must not split. Check it before any account is used:**
  `CLAUDE_CONFIG_DIR=<home> claude auth status` must print a `projectsDirectory` that resolves
  (`realpath`) to `~/.claude/projects`. `chaos account check` runs that comparison for every
  Claude home and refuses to list a home as usable if it fails.
- **Logins belong to the owner.** `chaos account add <harness> <label>` creates the home (with
  `--dry-run` first), prints the login command from the table, and records a Secrets row:
  metadata only, giving location (Keychain entry or file path), machine and created date. The board
  never runs the login and never reads the credential.

## Accounts table

New table `accounts` (metadata only):

| Field | Meaning |
| --- | --- |
| `harness`, `label` | key |
| `home` | absolute path, or `default` |
| `device` | where the home lives (multi-device) |
| `rank` | switch order within the harness |
| `state` | `ok`, `limited`, `logged_out`, `unknown` |
| `limit_kind` | `5-hour`, `weekly`, `opus`, `spend`, `codex-primary`, … |
| `limited_until` | epoch ms, or null when no reset time is given (spend limits) |
| `checked_at`, `source` | when, and from which signal (transcript record, rollout, statusline, login status) |
| `plan` | from the login check (`max`, `pro`, `plus`, …), optional |

Pane rows gain `harness` (default `claude`) and `account` (default `default`). Stats rows gain
`harness`. Denials rows gain `harness`. The Panes, Stats and Denied pages get a harness column and
filter, like the device column in multi-device.md.

New ops (one registry, as usual):

| Op | Kind | |
| --- | --- | --- |
| `chaos account list` | read | accounts with state and reset time |
| `chaos account add <harness> <label> [--dry-run]` | write | create the thin home; print the login command |
| `chaos account check [label]` | read | login status + shared-memory check per home (no LLM call) |
| `chaos account rank <harness> <label> <to>` | write | owner's call, `--reason` |
| `chaos account switch <pane> --to <harness>/<label>` | write | answer a limit ask: fresh pane via handoff |
| `chaos account wait <pane>` | write | answer a limit ask: do nothing; re-notify at reset |

## Limit detection

The board reads one record per signal, never the message text around it.

- **Claude.**
  - The newest main-chain record has `isApiErrorMessage:true` **and** `error:"rate_limit"`. This
    replaces the current regex, which also fires on `server_error` records.
  - Parse `· resets <when> (<IANA tz>)`. `<when>` is either a time of day (`8:10pm`: today, or
    tomorrow if that time has passed) or a date and time (`Nov 10 at 11pm`, `Mon 12:00am`).
  - The kind is the word before `limit`. `individual spend limit` has no reset: set
    `limited_until = null` and say so.
  - `error:"authentication_failed"` sets the account to `logged_out`.
  - Optional early warning: a statusline wrapper tees `rate_limits` (epoch `resets_at`) into the
    sidecar. That gives exact times and an 85%+ warning before the wall. It needs the owner's OK,
    because the statusline config is theirs.
- **Codex.**
  - The newest `token_count` has `primary` or `secondary` `used_percent >= 100`. The reset is
    `resets_at × 1000`, and the kind comes from `window_minutes` (300 = 5-hour, 10080 = weekly).
  - Because the error itself isn't persisted, confirm it with the turn shape: the last
    `task_started` has no `task_complete` after it, or a `turn_aborted` follows.
  - `rate_limits` is also a per-account gauge before the wall (`used_percent`, `plan_type`), so the
    accounts row stays current even when no pane is limited.
- **opencode.**
  - `session.status` = `retry` whose message or `action.reason` names a rate or usage limit, or a
    message `error` of type `APIError` with a 429 status.
  - No reset time is guaranteed; use `next` from the retry status when present.
  - Gap: the exact wording is unverified. Collect it the first time it happens; don't guess.

A pane's `limited` pstate is set from the account's state while that pane's last turn ended on the
limit. It clears when a later turn completes or the reset time passes.

## On a limit: ask (default) and auto (owner toggle)

A limited pane can't run a turn, so it can't write its own handoff note. The note is mechanical:

- the item's prompt (`chaos prompt`) and the last board notes on the item;
- the pane's cwd, git branch and HEAD, and whether that commit is pushed;
- the rules line from the brief.

The master pane may enrich it if the master is on a working account. Nothing waits on an LLM.

**Ask (default)**

1. The detector sets `accounts.state = limited` and `limited_until`, and marks the pane `limited`.
2. It upserts one needs-you item, with key `limit:<pane>:<harness>/<label>` so repeats don't
   duplicate. Title: `<pane> hit <harness> <kind> limit on <label> (resets 18:00)`. The note lists
   the choices that are actually available:
   - switch to `<next ok account of the same harness>`;
   - switch to Codex `<label>`;
   - wait.
3. `cmux notify` with the same line. On a device without cmux, the reporter's notification.
4. The owner answers with a drawer button or `chaos account switch <pane> --to codex/main`, or
   `chaos account wait <pane>`. Switching runs handoff steps 2-4 from multi-device.md, with the
   chosen harness and account. It is always a **fresh** session from the note, never a resume of
   the large context. The old pane is left as it is, marked handed off, for the owner to close.
5. Wait: at the reset time, the board re-notifies "`<label>` is back". It never re-prompts the pane
   by itself.

**Auto (off by default)**

- **The toggle.** Setting `accounts.auto_switch` (bool, default `false`) is marked `uiOnly`. The
  existing gate in `settings.ts` refuses it from any non-UI actor, and import skips it. So no agent,
  the master included, can turn it on.
- **A second toggle for multiple Claude accounts.** `accounts.auto_switch_same_harness` (bool,
  default `false`, also `uiOnly`). While it is off, auto mode goes straight to the next harness and
  never rotates Claude→Claude or ChatGPT→ChatGPT. See [Risks](#risks).
- **What happens.** Pick the next `ok` account in `rank` order: same harness first only if the
  second toggle is on; then Codex accounts; then opencode with a non-Anthropic provider. Run the
  switch, then notify afterwards ("switched <pane> from claude/a to codex/main; claude/a resets
  18:00"). The event actor is `auto`, with the reason naming the limit record.
- **Loop guards.**
  - At most 2 auto switches per item per 24 h.
  - Never switch to an API-key (pay-per-token) account unless that account row is flagged
    `auto_ok` by the owner.
  - If nothing is `ok`, fall back to the ask flow.

## Coordination protocol (any harness)

Codex and opencode panes have no `SendMessage`, and Claude panes can't message them. The board is
the bus. This text goes into `AGENTS.md` (harness-neutral; Codex and opencode read it natively, and
Claude reads it through `CLAUDE.md`):

```
## Working as a pane (any harness)
- Your pane name is $OM_PANE (set by the launcher). Every chaos write is logged as you.
- Start:      chaos claim <id> --reason "starting"
- Progress:   chaos item note <id> "<one line>"            (at milestones, not every step)
- Blocked:    chaos item update <id> --needs-you --reason "<what you need from the owner>"
- Done:       chaos item done <id> "<merged PR / run id / file>"
- PRs:        chaos item add <table> "<title>" --key pr:<repo>!<n> --link <url>
- Listen:     chaos events --since <last id> --wait 60      (items and notes addressed to you)
- Never put message text, secrets or credentials in a note.
```

Harness-specific requirements:

- **Codex sandbox.** `workspace-write` allows writes only under the cwd and the writable roots, so
  the launcher passes the board's data dir as a writable root:
  `-c sandbox_workspace_write.writable_roots='["<board data dir>"]'`. Once multi-device lands,
  `chaos --server` needs network access to the board server instead. Codex has no per-host network
  allowlist, so turning network on is broad; the owner chooses.
- **Codex approvals.** The default is `-a on-request`. `never` together with `danger-full-access`
  is the owner's call per item, never the launcher default.
- **Messages to a Codex or opencode pane.** Use a board item addressed to that pane, plus a paste
  into its composer through cmux (the same path `chaos ask-master` uses). That keeps it
  draft-not-submit by default.

### If the master is not Claude

A Codex master on `chaos events --wait` works, but with gaps:

- Interactive Codex doesn't wake on its own. A no-LLM dispatcher (a shell loop on
  `chaos events --wait`) has to paste each event batch into the master's composer, and each paste
  costs a turn. That's fine at board-event rates, but worse than Claude's idle wake-ups.
- Lost when the master isn't Claude: `SendMessage`/`ListAgents` with Claude peers, Remote Control,
  Claude skills, and the Denied page's "send to pane" for Claude permission rules. Claude panes then
  reach the master only through the board.
- The dispatcher is harness-neutral and also helps a Claude master, so build it first.

Recommendation: keep the master on Claude while any Claude account is `ok`. If all are limited,
ask whether to start a Codex master from a master handoff note.

## Risks

- **Provider terms on multiple accounts.**
  - Neither Anthropic nor OpenAI says one person may not hold two paid personal accounts. Both
    forbid sharing credentials.
  - Anthropic's Usage Policy forbids "Intentionally bypass or interfere with capabilities,
    restrictions, or guardrails established within our products", and Claude Code's legal page says
    plan limits "assume ordinary, individual usage"
    (<https://www.anthropic.com/legal/aup>, <https://code.claude.com/docs/en/legal-and-compliance>).
  - OpenAI's terms forbid attempts to "circumvent any rate limits or restrictions"
    (<https://openai.com/policies/row-terms-of-use/>).
  - Anthropic reserves enforcement "without prior notice".
  - Plainly: automatic Claude→Claude rotation to get past limits is the pattern those clauses
    describe. A provider may treat it as limit evasion and act on the accounts.
  - Claude→Codex (or opencode on an OpenAI login) is ordinary use of a second product. That's why
    same-harness auto is a separate toggle and off.
- **Claude subscription inside opencode.** It is explicitly not allowed: Anthropic's legal page, and
  opencode's own docs ("Anthropic explicitly prohibits this"). The opencode adapter refuses an
  Anthropic OAuth provider.
- **Memory split.** A missing symlink means a session writes memory and transcripts into the
  account home, where nothing else reads them. `chaos account check` refuses such a home. There is
  also a known report of usage seeming to drain on the second account after switching
  (<https://github.com/anthropics/claude-code/issues/114395>); watch for it.
- **`.claude.json` drift.** MCP servers and project trust have to be re-seeded per account.
- **cmux dependency.** `cmux sessions list` is a user-facing command, but its JSON fields aren't a
  documented contract. Keep the native fallbacks and pin a test on the fields the board reads.
- **Codex blind spots.** The rollout holds no approval prompts and no error text. Without hooks,
  `waiting` and the exact limit wording are invisible.
- **opencode `XDG_DATA_HOME`** leaks into child tools (see [Account homes](#account-homes)).
- **Stats comparability.** Token weights differ per provider. Stats shows raw tokens per harness and
  keeps the weighted "cost" Claude-only unless weights per harness are set.

## Build plan

Small steps; each one ships with its test and changes nothing user-visible until step 6.

1. **Schema.** Add `panes.harness`, `panes.account`, `stats.harness`, `denials.harness` (defaults
   `claude`/`default`), the `accounts` table, and `chaos account list|check` (read-only). Test:
   migration on a copy of a real DB; `account check` on a temp home with and without the
   `projects` symlink.
2. **Adapter seam.** Move the Claude readers behind `ClaudeAdapter` with no behavior change. Test:
   the existing suites pass unchanged.
3. **Sharper Claude limit.** Use `error:"rate_limit"`, parse the reset time and kind, handle
   `authentication_failed`. Test: fixtures of the observed wordings (with the timezone as written)
   and a `server_error` that must *not* count.
4. **cmux discovery.** Use `cmux sessions list --json` for pane → session across harnesses, falling
   back to today's path. Test: a recorded JSON fixture with all three agents.
5. **Codex read side.** Usage → Stats (dedupe repeated `token_count`), context, limit from
   `rate_limits`, harness column and filter. Test: a fixture rollout cut to metadata records.
6. **Account homes.** `chaos account add` (dry run, symlink allowlist, `.claude.json` seeding,
   Secrets row, printed login command). The owner logs in.
7. **Launch.** `--harness` and `--account` on the device launcher and on `chaos handoff`, including
   the Codex writable root and `CHAOS_DATA_DIR`. Test: `--dry-run` command lines per harness.
8. **Ask flow.** Needs item, notify, `account switch|wait`, and the mechanical handoff note. Depends
   on handoff from multi-device.md (a local-only handoff can ship first).
9. **Auto flow.** The two `uiOnly` settings, rank order and loop guards. Test: an agent actor
   setting them gets `forbidden`, and a third switch in 24 h is refused.
10. **Hook sidecars** for devices without cmux (Codex hooks, opencode plugin). Codex `declined`
    items and `PermissionRequest` go to the Needs You page (Permission denied table) with a harness column.
11. **opencode adapter** (OpenAI or API-key providers only).
12. **AGENTS.md protocol section**, the events dispatcher, and `chaos docs`.

## Build notes

- **cmux discovery.** The importer runs on every pane sync (about every 2 s), so `cmux sessions list
  --json` needs a short timeout and a cache. Pin the fields read and fall back to the
  `sessions/<pid>.json` path when the shape changes. Put the call behind a seam that tests stub, like
  `cmux.run` and `cmux.tree` in `jump.ts`.
- **Limit.** Keep the result in the `cache` table per session (`ctx:<sid>`). Store the parsed reset
  time on the pane row (for example `limited_until`) so `derivePaneStates` clears `limited` when it
  passes, without rereading the transcript.
- **Credentials.** `account check` never reads a credential value. It runs the harness's own login
  status command and keeps only logged in or out; that output is never logged.
- **Schema.** New columns go through the `open()` migrations with defaults; the stateless test covers a
  fresh install, a restart and a legacy import.
- **Settings and ops.** The two auto settings are `uiOnly` in the `settings.ts` schema, so the existing
  gate applies. `account.*` ops go in the one registry; writes take a reason and log an event, and every
  UI control carries a `data-op`.

## Decisions for the owner

1. **Multiple Claude (or ChatGPT) accounts:** go ahead given the terms above, or keep Claude→Codex
   only? Either way, same-harness auto stays a separate, off toggle.
2. **Codex credential store:** a per-home `auth.json` file (0600) or the macOS keyring. The keyring
   is per home automatically, but it changes how the current login is stored.
3. **Codex network:** writable root only (local board), or network on once the board is remote.
4. **Master:** stays Claude, with a Codex master only on an explicit ask (recommended), or a Codex
   master allowed under auto.
5. **Statusline tee** for early-warning limits: yes or no (it touches the owner's statusline config).
6. **opencode provider:** OpenAI login, or an API key flagged `auto_ok`.
