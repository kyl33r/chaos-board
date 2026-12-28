# Owner approvals from the phone

Status: built: approval rows, requests, check and use, revoke, `chaos approve` at the terminal, enforcement in
`chaos ops run`, and the passkey on the phone. Next: the HTTP API with per-agent tokens, and the panes' rule.
A mock is in `docs/mocks/owner-approvals.html`.

## Setting up the phone, once (about 2 minutes at the laptop)

1. In a terminal of your own on the board's machine (not a Claude pane), run `chaos approval enroll`. The
   first time, it prints two lines for you to type (the board doesn't run them):

   ```sh
   tailscale serve --bg http://127.0.0.1:<port>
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
approval before it acts, without letting any agent, the master included, create an approval.

## What the board can and cannot tell apart today

| Channel | Can an agent on this machine produce it? | Usable as owner proof? |
| --- | --- | --- |
| A terminal with a tty and no pane id (`cli:owner`) | No (agents run without a tty, with a pane id) | Yes, as today |
| The board page in a browser (`fromBrowserUi`: same-origin header, page token) | **Yes.** The token is in the page HTML and in the database; curl can send any header | No |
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
  `tailscale serve` (`https://<machine>.<tailnet>.ts.net`). That's the owner's own configuration step; the board
  doesn't change Tailscale settings. The board keeps binding to loopback; Tailscale forwards to it.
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
| A prompt-injected master pane | The master can file requests like any pane. It can't approve. |
| The phone is lost | The passkey needs the owner's biometric; `chaos owner passkey revoke` at the terminal. |
| An agent edits the board's code to skip the check | The check runs from the installed release (`~/.local/bin/board`), not a worktree. Residual risk: an agent with write access to the release tree. A release-tree integrity check is a separate item. |
| The board is reachable on the tailnet | Approve needs a passkey signature, not the page token; the rest of the page stays as it is today. Tailnet ACLs limit who reaches it. |

## Decisions

The owner accepted the defaults: an approval lasts 24 hours unless it says otherwise; go and hold always name a
pane (no approval is for any pane); the phone is the first passkey, and a backup security key can be enrolled
later.

## Harness-agnostic by design

An approval must hold whatever an agent runs on: Claude Code, Codex, another CLI, a cloud agent or a plain
script. Nothing here depends on one harness.

1. **Record.** Approvals live in the board, as rows bound to the permission journal. No harness stores them.
2. **Check, through every surface an agent has.** The `chaos` CLI from any shell; the MCP tools
   `approval_request`, `approval_check`, `approval_show` and `approval_list` for MCP-capable harnesses; and,
   next, the board's HTTP API with a per-agent token. An approval names the agent (its pane or agent id), never
   the harness.
3. **Enforce at the resource.** The things that carry out a consequential action require the approval at use
   time, so an agent that skips the check still can't act:
   - `chaos ops run` for merge and release ops that declare `approves` (built): the run checks the approval,
     consumes it right before apply, and refuses without it. A plain shell script with no harness is refused,
     then allowed once with an approval (test/approvals-enforce.test.ts).
   - `chaos identity run` (planned): credentials for an approval-class action are released only with a matching
     approval.
   - The executor seam for paid runs (planned): `fleetq` submissions of a paid-run class need an approval naming
     the cap.
   - The master's merge path (planned): the master merges through the op, not with its own credential.

Harness hooks, such as Claude Code's PreToolUse hook through `chaos perms hook`, give an early warning. They are
never the only gate.

**Identity today.** A pane is who its environment says it is (`OM_PANE`, or its cmux surface). That is enough to
keep honest agents apart, not to stop one agent from claiming another's name. Per-agent tokens on the HTTP API
(below) close that gap.

## Build plan

1. Built: `owner_approvals` table, `chaos approve` (terminal), `approval request`, `approval check`, `show`,
   `list`, `revoke`, journal and ledger rows, tests.
2. Built: enforcement in `chaos ops run` for merge and release ops with `approves`.
3. Built: passkey enrolment (phone, then the code at the terminal) and verification (WebAuthn, ES256, no new
   dependency), Approve with Face ID and Decline in the Decide lane, the passkey line in Grants; approvals are
   phone-only after the first enrolment. Each check re-verifies the stored signature against the row.
4. The board HTTP API for agents with a per-agent token (`approval_request`, `approval_check`), the agent id in
   place of a self-declared pane name; enforcement in `chaos identity run` and the paid-run executor seam.
5. The R9 wording in the pane rules, and docs.
