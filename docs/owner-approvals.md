# Owner approvals from the phone

Status: built and in use: approval records, requests, `chaos approve` at a terminal, `chaos approval check`
and `--use`, revoke, and enforcement in `chaos ops run` for merge and release ops. **The passkey (Face ID on the
phone) is parked, off**: the owner approves by typing in panes, or with `chaos approve` at a terminal. The passkey
code and its tests stay; the `approvals.passkey` setting turns it on (off by default). Built too: per-agent
tokens, and approvals **relayed by the master** (below), so a pane needn't wait for the owner to type in it. The
approval checks in `chaos identity run` and paid runs are dropped from the plan unless asked for. A mock is in
`docs/mocks/owner-approvals.html`.

## Every grant goes to the ledger

Agents may grant themselves permissions. Every grant is still written down, and you can review and undo each one.

**What writes a row.** Any command that widens or narrows what an agent may do writes one row to the decision
ledger (kind `grant`). The row is written in the same transaction as the change. If the row can't be written,
the change fails too. The commands:

- `chaos ops grant | revoke | halt | resume | clear`
- `chaos perms allow | ask | deny | rm | accept | mode`, with or without `--external`, and `chaos perms review accept | revoke`
- `chaos approve`, `chaos approval revoke`, `chaos approval enroll` and `chaos approval passkey revoke`
- `chaos identity grant | revoke | retire`, `chaos resources <kind> grant | revoke` (cleanup grants too) and `chaos storage clean revoke`
- `chaos plugin grant | revoke` and `chaos secrets allow | disallow`
- `chaos decide grant`, and a supersede of a grant row
- `chaos settings set | reset` for settings that change permissions: `perms.*`, `ops.*`, `spawn.*`, `agents.*`, `approvals.passkey` and `approvals.origin`
- `chaos grants revoke` and `chaos grants reviewed`

When a grant ends on its own, the board writes an expiry row once (it checks every minute).

**What a row says.**

| Field | What it holds |
|---|---|
| What | The command, its scope, its end and its cap |
| Holder | Who may use it: a pane, `any`, or `(no pane)` |
| Pane | The pane the command ran in, from `OM_PANE` or the cmux surface |
| Token | The agent token, or `no token` |
| Harness | `claude` or `codex` if one runs above the command, `pty-wrapper` for `script` or `expect`, else `shell` |
| tty | Whether the command had a terminal |
| Class | `owner-terminal`, `owner-page` or `agent-self-grant` (see below) |

The class:

- `owner-terminal`: a real terminal, with no Claude or Codex process above it, no pty wrapper, and no allow rule acting for the owner.
- `owner-page`: the board page.
- `agent-self-grant`: anything else.

A line you type with `!` in a Claude pane runs under Claude, so it counts as an agent self-grant. To be counted
as the owner, type grants in a terminal tab that runs no agent.

**Holders.** A grant covers only its holder.

- An agent's own grant is for its own pane.
- Your grant is for any agent unless you name one with `--holder <pane>`. This works on `ops grant`, `perms allow --external` and `resources storage grant`. For a board rule, write `perms allow "@<pane> <pattern>"`.
- A `chaos ops request` asks you for a grant with that pane already in the line.
- A grant made for one pane is refused for any other pane, and the refusal is a row in the review journal.

**Reviewing.** Go to Approvals → Grants:

- The **agent self-grants** filter is on by default. It lists every grant an agent made for itself, newest first. Each row shows its pane, harness, token and state.
- A live grant has a **Revoke** button, or the line to type for grants the page can't end.
- A chip counts the agent self-grants since your last review. **Mark reviewed** writes its own row and resets the count.
- A mark made from an agent's shell is still written, but it doesn't reset the count.

In the CLI:

```sh
chaos grants review          # the same list, with the count
chaos grants review --all    # every grant row, yours too
chaos grants revoke D123     # end one grant from its row
chaos grants reviewed        # mark them reviewed
```

**Writes no rule covers.** `chaos perms hook` has no opinion on most commands. When it has no opinion on a write,
it writes a row in the review journal (`chaos perms review`) that names the harness:

- Under Claude Code, Claude Code asks you first.
- Under Codex (`codex exec`), nothing asks you, so the row is the only record that the write ran.

The setting `perms.no_opinion_default` decides what happens to those writes:

- `allow` (the default): the harness decides, as before.
- `deny`: the hook refuses them.

To install the hook in Codex, add this to `~/.codex/config.toml`:

```toml
[[hooks.PreToolUse]]
matcher = "Bash"
hooks = [{ type = "command", command = "chaos perms hook", timeout = 5 }]
```

Then trust the hook once (`codex exec --trust`, or trust it in Codex's UI).

**Nothing turns the rows off.**

- No setting, command or grant switches off the grant rows. A test sets every setting to another value and checks that grants still write rows.
- Rows can't be edited or deleted. A supersede of one is refused.
- The ledger is hash-chained, so `chaos decisions` shows a row that was removed outside the board.

**The limit.** Your shell and the agents run as the same OS user. An agent can change the board's files or its
database directly, and it can hide its ancestors from the check. So this is an audit trail you review, not a wall.
The passkey on the phone (parked above) is the only channel an agent can't reach.

**Agent tokens** (the `feat/agent-tokens` branch, not merged yet) fill in the token field:

- A grant made by a caller with a token is bound to that token as well as its pane, so another session in the same pane can't use it.
- `chaos token mint | revoke` and the master's relayed approvals will need their own rows when that branch lands. The test fails until they have them.

## Setting up the phone (parked: only with `chaos settings set approvals.passkey true`)

1. In a terminal of your own on the board's machine (not a Claude pane), run `chaos approval enroll`. The
   first time, it prints the lines that put the board on your tailnet for your phone (docs/network.md):

   ```sh
   chaos grant network device <your phone> --as owner
   chaos network serve on
   chaos settings set approvals.origin https://<machine>.<tailnet>.ts.net
   ```

2. On the phone, open `https://<machine>.<tailnet>.ts.net/approvals#grants`, tap **Enroll this phone**, and
   confirm with Face ID. The phone shows a 6-character code.
3. Back at the laptop, run `chaos approval enroll` again and type the code. The passkey is active.

From then on every approval is made on the phone, with **Approve with Face ID** in Approvals → Decide.
`chaos approve` at a terminal is refused, and stays refused even if the key is later revoked
(`chaos approval passkey revoke <id>`, at a terminal). A backup security key is added from the phone later.

Why the terminal step: a code shown in a chat or a page an agent can read would let an agent enrol a software
authenticator of its own. The code appears only on the phone, and only a person at the laptop's terminal types
it back. The terminal check refuses commands that run under a Claude session.

## Using it (step 1)

```sh
# the pane asks; the request shows in Approvals → Decide with the line to type
chaos approval request "merge !123 at aa618261" --why "CI green on aa618261"
# the owner, in a terminal of their own (not a Claude pane)
chaos approve 7                          # single use, 24 hours
chaos approve --what "go #312" --for pane-alpha --uses 2 --until 12h
# the pane, right before it acts; exit 1 with the reason when it doesn't count
chaos approval check "merge !123 at aa618261" --use
# either side
chaos approval list
chaos approval revoke A12                # the owner, or the pane giving its own up
chaos approval decline 7                 # the owner
```

The action grammar, one action per approval:

| Kind | Text |
| --- | --- |
| merge | `merge <ref> at <sha>` |
| merge train | `merge train <name> at <digest>` (docs/merge-train.md: the whole list, one approval) |
| go, hold | `go #<item>`, `hold #<item>` |
| release | `release <version> at <sha>` |
| paid run | `paid run <what> via <billing route> cap $<n>` |
| apply | `apply request <id>` |

Spacing and the case of a sha don't matter; everything else must match exactly. A check passes only for the
pane the approval names, while it has uses left, before it ends, unrevoked, with its row matching its digest
and its owner entry in the permission journal, and the journal's chain intact. `--use` consumes one use and
writes a ledger row with basis `owner:approval A<id>`; approving writes one too.

**How strong the terminal channel is (before a passkey).** `chaos approve` needs the owner's actor (a terminal), stdin and stdout
on a terminal, and no Claude process among its ancestors, so an agent's shell and a `!` line in a pane are
refused. That is the same trust every owner-only command already relies on, plus the ancestry check. It is not
proof against an agent that deliberately detaches itself from its session or types into the owner's terminal
through cmux. The passkey on the phone (step 2) is the channel an agent can't reach.

## The problem

The owner often has only the master pane, from a phone over Remote Control. The other panes refuse words
relayed by the master: a pane acts on "merge", "go", "hold" or "apply" only when the owner types them in that
pane. The board's owner-only commands need the owner at a real terminal. From the phone the owner has neither,
so every approval waits until they are back at a desk.

This design lets the owner approve one exact action for one pane from the phone, and lets that pane check the
approval before it acts. No agent creates an approval, with one exception the owner chose: the master may relay
the owner's quoted words as a single-use approval ("Relayed by the master").

## What the board can and cannot tell apart today

| Channel | Can an agent on this machine produce it? | Usable as owner proof? |
| --- | --- | --- |
| A terminal with a tty and no pane id (`cli:owner`) | No (agents run without a tty, with a pane id) | Yes, as today |
| The board page in a browser (`fromBrowserUi`: same-origin header, page token) | **Yes.** The token is in the page HTML and in the database; curl can send any header | No: the owner's session is (docs/permissions.md, "Who an HTTP request is") |
| A `!` line the owner types in the master pane | **Yes** (see below) | No |
| Words the owner types to the master, relayed by the master | **Yes.** The board sees only the master's command | No |
| A passkey signature made on the owner's phone with Face ID or Touch ID | No: the private key never leaves the phone's secure hardware, and each signature needs the owner's biometric | **Yes** |

### Why a `!` line can't count

A `!` line in Claude Code runs as a shell child of the same `claude` process that runs the agent's own Bash
calls, as the same user, in the same working directory. On this machine an agent's shell has no tty on stdin,
the `claude` process as parent, and the session's `CLAUDE*` and `CMUX*` variables (observed in this pane).
The `!` path differs at most in details such as an environment variable or a pseudo-terminal (inferred, not
observed: I can't type a `!` line myself). Whatever the difference, an agent can reproduce it in its own
command: set the variable, or run the command under `script` to get a pty. The board would have to trust a
marker the agent controls. So this design does not use `!` lines, and a pane must not treat one as the owner.

## The design

### 1. Owner approvals are board records

An approval is one row in a new table, `owner_approvals`. Each row names exactly one action:

| Field | Example | Rule |
| --- | --- | --- |
| `what` | `merge !123 at aa618261` | The exact action text. Whitespace is normalised; nothing else is. |
| `kind` | `merge` | One of the kinds in the table below. The kind decides which bindings are required. |
| `binding` | `{"ref":"!123","sha":"aa618261"}` | Required per kind: a merge names its commit, a paid run names its cap. |
| `for` | `pane-alpha` | The pane that may use it. Always one pane; `any` isn't allowed. |
| `until` | 24 h after approval (the default) | At most 7 days. |
| `uses` | 1 | Single use by default; the owner may allow up to 5. |
| `by` | `passkey:owner` or `cli:owner` | Which owner channel approved it. |
| `proof` | the WebAuthn assertion | Kept so `chaos approval verify` can re-check the signature at any time. |

Each row is also appended to the permission journal (`perm-journal.ts`, hash-chained), the same way grants
are, so an edited or deleted row breaks the chain and stops counting.

**Kinds and their limits.**

| Kind | Required binding |
| --- | --- |
| `merge` | the MR or PR ref and the head commit sha (a new push voids the approval) |
| `go` / `hold` | an item id |
| `release` | the version (`v0.24.0`) and the commit sha |
| `paid-run` | the cap in dollars (`cap $20`), and the billing route |
| `apply` | a request id (a cleanup, a schedule change) |

**Never approvable from the phone; terminal only:** publishing (npm, app stores), settings and permission
edits, logins, secrets, and creating grants. An approval can never create another approval or a grant.

### 2. Who counts as the owner

Two channels make an approval. Both are owner-only, and no agent can use either.

**a. At the terminal, as today.**
`chaos approve <request>` or `chaos approve --what "<exact action>" --for <pane> [--until 12h] [--uses 2]`
works only for `cli:owner` with a tty, like every owner command now.

**b. On the phone, with a passkey.**

- **Enrolment, once, at the terminal.** The owner runs `chaos owner passkey enroll`. It prints a one-time link
  (valid 10 minutes) to open on the phone. The phone creates a passkey with Face ID and shows a 6-character
  code; the owner types that code back at the terminal. The terminal step binds the passkey: an agent that
  saw the link can't enrol a key of its own, because it can't type at the owner's terminal. A new passkey also
  posts an FYI and a ledger row. `chaos owner passkey list` and `revoke` manage keys, at the terminal only.
- **Reaching the board from the phone.** WebAuthn needs HTTPS. The owner serves the board on the tailnet with
  `chaos network serve on` (`https://<machine>.<tailnet>.ts.net`, docs/network.md), for the devices the owner
  allowed by node ID. The board keeps binding to loopback; Tailscale forwards to a loopback port of its own.
- **Approving.** A pane files a request: `chaos approval request --what "merge !123 at aa618261"`. The
  request shows in the Approvals page's Decide lane with the exact text, the pane, the bindings and the
  expiry. On the phone the owner taps **Approve with Face ID**. The browser signs a challenge that is the
  sha256 of the approval's canonical form (`what`, `kind`, `binding`, `for`, `until`, `uses`, and a one-time
  server nonce). The server checks the signature against an enrolled key, that user verification happened,
  the signature counter, the origin and the nonce. Only then does it write the row.

An agent can file requests. It can't approve them: it has no passkey and no terminal.

### 3. Using an approval

Before acting, the pane runs:

```sh
chaos approval check --pane pane-alpha --what "merge !123 at aa618261" --use
```

The check passes only when one row matches all of: the exact `what`; the pane; not expired, revoked
or used up; the journal chain intact; and the stored signature still verifies against an enrolled key. With
`--use` it consumes one use in the same transaction and prints the approval id. The pane cites it in its
report and ledger row (`basis: approval:A12`). Without `--use` it is a dry run.

For a merge, the pane also checks that the branch head is still the approved sha. A different sha means a new
approval.

### 4. What the panes' rules change

Only R9 changes. Today it says "merge", "go", "hold" and "apply" count only when the owner types them in the
pane. The new wording:

> "merge", "go", "hold" and "apply" count when the owner types them in your pane, **or** when
> `chaos approval check --use` confirms an owner approval for that exact action and your pane.

Everything else in R1 to R9 stays. The global rule on paid runs still applies: the approval text must state
the credential, the billing route and the cap, and a run above the standing limit (about $100) needs that
cap in the approval.

### 5. Where the owner sees them

- **Decide lane.** Requests waiting on the owner, each with Approve and Decline.
- **Grants lane.** Live approvals: what, for which pane, uses left, until when, and Revoke.
- **Ledger.** Each use, with `basis: approval:<id>`.

Revoking works from the terminal (`chaos approval revoke A12`) and from the phone with the passkey.

## Threats and answers

| Threat | Answer |
| --- | --- |
| An agent writes an approval row into the database | Rows count only with a journal entry by an owner channel and a signature that verifies; the check re-verifies both every time. |
| An agent replays an old phone approval | Each signature covers a one-time nonce and the row's exact fields; single use; expiry. |
| An agent asks for a vague approval ("merge everything") | One action per row; merges and releases must name a commit; the owner sees the exact text before Face ID. |
| A prompt-injected master pane | It can relay: write a single-use approval quoting words the owner never said. Every relay shows in Grants with its quote, is in the journal and the ledger, and dies with the master's token (`chaos token revoke <master>`). Publishes, settings, logins, secrets, grants and applies can't be relayed. |
| A pane claims another's name | The calls that matter take the caller from its token. Without one, it is an unknown agent. |
| The phone is lost | The passkey needs the owner's biometric; `chaos owner passkey revoke` at the terminal. |
| An agent edits the board's code to skip the check | The check runs from the installed release (`~/.local/bin/board`), not a worktree. Residual risk: an agent with write access to the release tree. A release-tree integrity check is a separate item. |
| The board is reachable on the tailnet | Only devices on `network.allowed_devices` reach it, each proven by whois on its node ID (docs/network.md); approve needs a passkey signature, not the page token. |

## Decisions

The owner accepted the defaults: an approval lasts 24 hours unless it says otherwise; go and hold always name a
pane (no approval is for any pane); the phone is the first passkey, and a backup security key can be enrolled
later.

## Harness-agnostic by design

An approval must hold whatever an agent runs on: Claude Code, Codex, another CLI, a cloud agent or a plain
script. Nothing here depends on one harness.

1. **Record.** Approvals live in the board, as rows bound to the permission journal. No harness stores them.
2. **Check, through every surface an agent has.** The `chaos` CLI from any shell; the MCP tools
   `approval_request`, `approval_check`, `approval_show` and `approval_list` for MCP-capable harnesses. An
   approval names the agent (its pane or agent id), never the harness.
3. **Enforce at the resource.** The things that carry out a consequential action require the approval at use
   time, so an agent that skips the check still can't act:
   - `chaos ops run` for merge and release ops that declare `approves` (built): the run checks the approval,
     consumes it right before apply, and refuses without it. A plain shell script with no harness is refused,
     then allowed once with an approval (test/approvals-enforce.test.ts).
   - `chaos identity run` and the paid-run executor seam: dropped from the plan unless asked for.

Harness hooks, such as Claude Code's PreToolUse hook through `chaos perms hook`, give an early warning. They are
never the only gate.

**Identity.** For most calls a pane is who its environment says it is (`OM_PANE`, or its cmux surface). For the
calls that matter (approval request, check and relay, `ops run`, `decide`) it is the pane its agent token names;
see "Agent tokens".

## Agent tokens

The board issues each agent (pane) a token and keeps only its sha256 in `agent_tokens`. A process carries it in
`CHAOS_AGENT_TOKEN`, or in a file named by `CHAOS_AGENT_TOKEN_FILE`. With neither set, the CLI and the MCP server
read the pane's own token file, `<data dir>/agent-tokens/<pane>/token` (0600, in a 0700 folder of its own), on
every call, so a running pane gets its token without a restart. The file is bound to the cmux surface the pane ran on
when it was written, and counts only for a caller on that surface whose token names that same pane. A caller that
names its pane only with `OM_PANE`, or whose `OM_PANE` names a pane other than its surface's, gets no token from a
file; nor does a file that another user, or anyone but its owner, can read. A pane the board knows no surface for
gets no file: `--file` is refused before a token is minted (use `--out` or `-- <command…>`). The value is never
journaled, listed or logged.

```
chaos token mint <pane> [--master]          the owner, at a terminal of their own: shows it once, as an export line
chaos token mint <pane> -- <command…>       the owner, or the master by its own token: runs the command with it in its env
chaos token mint <pane> --out <new file>    the owner, or the master: writes a new 0600 file
chaos token mint <pane> --file              the owner, or the master: writes the pane's own token file (no restart)
chaos token list                            live tokens: pane, role, who minted it, last used (never the value)
chaos token revoke <pane | T<id>>           anyone: it only takes a permission away
```

- Only the owner mints the master's token (`--master`). The master mints agent tokens for the panes it starts,
  never into its own output.
- A new token for a pane replaces the old one.
- The `agents.tokens` setting decides what happens in approval request and check, `ops run`, `decide` and `decide
  supersede` to a caller whose pane comes only from its environment:
  - `warn` (the default): it works as before, and its actor is labelled `(unknown: no token)` in the request,
    the decision row and the journal.
  - `enforce`: it is `unknown`. Its requests and checks fail, and so does an op run that needs an approval.
  - `off`: as before, with no label.
- A token that isn't live gives `unknown` in every mode, never the owner.
- Relaying needs the master's token in every mode.
- The owner at a terminal, and a plain shell with no pane, stay the owner as before.

**The limit.** Every agent runs as the same OS user, so a determined agent can read another agent's token file or
environment. A token gives attribution and stops accidental impersonation. It is not a hard wall. A separate OS
user per agent is the real boundary.

## Relayed by the master

The owner often talks only to the master session. The master relays the owner's words as an approval:

```
chaos approval relay "<exact action>" --for <pane> --quote "<the owner's exact words>" [--sha …] [--cap-usd …] [--until 12h]
```

- Only a caller carrying the master's token may relay. A plain script with that token can; one without can't.
- The row's channel is `relayed:master`. It quotes the owner verbatim and names the master and its token. The
  quote is in the row's digest and its journal line, so an edit afterwards makes it stop counting.
- Single use. 24 hours unless `--until` (at most 7 days). One exact action for one pane, in the same grammar.
- The pane uses it exactly like a terminal approval: `chaos approval check --use`, and `chaos ops run` for merge
  and release ops with `approves`.
- Never for publishes, settings, logins, secrets, permissions or grants, and not for `apply request`: those stay
  the owner's own line at a terminal.
- Revoking the master's token, or minting a new one, makes its unused relays stop counting.
- Each live relay shows in Approvals → Grants with the quote, and its ledger row says who relayed it.
- With passkeys on and a key enrolled (phone-only), nothing can be relayed.

This trusts the master to quote the owner faithfully. The board can't check that the owner said the words. It
records who claimed they did, and makes each relay visible and revocable.

## Build plan

1. Built: `owner_approvals` table, `chaos approve` (terminal), `approval request`, `approval check`, `show`,
   `list`, `revoke`, journal and ledger rows, tests.
2. Built: enforcement in `chaos ops run` for merge and release ops with `approves`.
3. Built, parked (off): passkey enrolment and Face ID approvals, behind the `approvals.passkey` setting.
4. Built: per-agent tokens and approvals relayed by the master.
5. Dropped unless asked: approval checks in `chaos identity run` and in the paid-run executor seam.
6. The R9 wording in the pane rules.
