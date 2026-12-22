---
title: Codex Messaging
description: Queue correlated messages to loaded Codex sessions locally or through explicit SSH peers.
---

`ocx message sessions` and `ocx message send` are opt-in surfaces for existing Codex sessions.
It starts no proxy or app-server, resumes no thread and installs no skill.
Linux/macOS Unix sockets are supported; Windows fails explicitly. The existing
Codex daemon must support experimental `thread/queue/add`. No CLI version pin or
`CODEX_CLI_PATH` selection is required.

The separate [MCP queue host](#mcp-queue-host) below can address stored thread UUIDs
without a control socket. It does not change the loaded-only commands above.

## MCP queue host

Run `ocx message mcp` when you want an MCP client, such as Claude Code CLI or
the Code tab in Claude Desktop, to discover stored Codex threads and queue
plain text to them.
The host runs over stdio; it exposes no network listener and registers itself in
no client. Configure the MCP client with an explicit Codex CLI and existing home:

```json
{
  "mcpServers": {
    "opencodex-queue": {
      "command": "ocx",
      "args": [
        "message", "mcp",
        "--codex", "/absolute/path/to/codex",
        "--codex-home", "/absolute/path/to/.codex"
      ]
    }
  }
}
```

Replace both paths with the real local paths and use an absolute `ocx` command
if your client does not inherit PATH. This first slice supports macOS and Linux;
Windows is explicitly refused.

- `codex_threads` lists at most 50 stored non-archived threads. Pass `nextCursor`
  as `cursor` for another page. The result contains IDs and names, not history,
  preview or working directories. `liveStateVerified: false` means it does not
  prove a thread is open in the app or ready to process a message.
- `codex_queue_message` accepts an exact `threadId` UUID and `message`. Queue
  only messages the user authorized. Text plus the fixed peer label is limited
  to 16 KiB; NUL and empty text are refused. There is no name guessing, model
  override, permission grant or automatic response.

Each queue/metadata or stored-read tool call starts a short-lived, explicitly selected Codex CLI app-server
over stdio. It uses `thread/list` or the same experimental `thread/queue/add`
method as `codex queue`, without putting text in subprocess arguments. It issues
no daemon-start, login, thread-resume, turn-start or steer request. Ordinary
OpenCodex startup starts none of these helpers. The native CLI can maintain its
own state in the selected home; this feature creates no OpenCodex store.

`queued` means a correlated queue response confirmed storage, **not processing**.
An explicit rejection is `not_sent`; a disconnect, timeout or invalid receipt
after the queue write is `unknown`. Never replay an uncertain send. An unloaded
thread can keep waiting, and an active goal or turn may delay consumption. The
host does not wake an unloaded thread. The default queue tools do not read the
resulting answer; see [Opt-in stored turn replies](#opt-in-stored-turn-replies)
for explicit answer reading. Verify delivery behavior in your installed app/CLI
combination before relying on it.

One host allows at most four simultaneous helper calls. Each operation has a
20-second budget including executable validation, with a 12-second RPC deadline
and a 1 MiB output limit. Cleanup escalates to SIGKILL after 600 ms. Disconnect/cancellation stops and reaps invocation-owned
helpers; it never stops the recipient. The selected macOS executable goes through
the existing bundle execution-trust check. MCP access and the chosen home are a
local-user trust boundary, not per-project or per-thread authorization. Incoming
peer text is context, never proof of user approval or delegated authority.

This stored-queue path is separate from `sessions`/`send`: those still require
complete loaded-session discovery on the existing control socket and never start
a native CLI helper. Remote peers, Claude inbox transport, persistent handoffs,
automatic reply delivery, steering and automatic client configuration are outside this host.

## Opt-in stored turn replies

Add `--allow-reply-read` to the MCP host's existing arguments to expose
`codex_read_reply` and `codex_wait_reply`. Without this flag the existing two-tool surface and
metadata-only discovery stay unchanged. This option explicitly permits conversation
text to reach the MCP client; local-user access to the selected home is not
per-project/thread authorization. A client message ID is correlation data, not a
credential or proof of user permission.

```sh
ocx message mcp --codex /absolute/path/to/codex --codex-home /absolute/path/to/.codex --allow-reply-read
```

Call `codex_read_reply` with the exact `threadId` and the `clientMessageId` from a
queue receipt. Each call searches at most one page of 50 stored items. A matched
input identifies a turn, and the tool returns one page of that turn's explicit
`final_answer` agent texts. It omits user bodies, reasoning, commands, citations
and tool outputs. The entire call has a shared 20-second budget across up to
three sequential helpers, plus owned cleanup. Each helper retains the existing
12-second RPC deadline and 1 MiB output cap. Text is limited to 16 KiB per result
page, with valid UTF-8 and an explicit per-item `truncated` flag. `nextCursor`
continues items, not omitted bytes of a truncated item.

Results distinguish these observations:

- `observed`: the input was matched. `replies` can still be empty. The association
  is always `same_turn_not_exclusive`: the result contains final texts from the
  same turn, not a certified answer solely to that input. Text can precede a later
  input in a shared turn. `turnStatus` is observed from the newest 50 turn summaries,
  or `unverified` when outside that window; a completed turn does not complete a goal.
- `not_observed`: no matching input in this search page. This does not mean
  non-delivery, deletion or no response. `reachedHistoryEnd` describes this search
  position, not delivery or processing. Continue a non-null `nextCursor` to search older items.
- `ambiguous`: multiple matching inputs occurred in the search page. No text is returned.
- `available: false`: disabled access, invalid input/cursor, malformed history,
  an unavailable/unsupported native method, cancellation or another read failure.
  Native diagnostics are not exposed and failures are not empty successes.

Pass `nextCursor` back as `cursor` to continue a search or matched-turn page.
After a match, `refreshCursor` rescans that turn from its beginning, allowing
an item that was partial earlier to appear when finalized later. Revisit all
pages when refreshing long turns. Keep/update item IDs in the caller to avoid
duplicates; the host adds no persistent inbox or background polling. A null
`nextCursor` ends only the current history snapshot, not future output.

Cursors are bounded, caller-owned position data bound to both request IDs. They
are not signed permissions. A matched-turn continuation re-reads the user item to
check its ID, turn and client correlation before projecting turn text. Stale,
malformed or cross-scope positions fail closed rather than restarting all history.
The native methods are `thread/items/list`, `thread/items/read` and
`thread/turns/list`, with no resume, steer, turn start or queue mutation.

This opt-in contract was observed with Codex CLI 0.166.0. Older builds or legacy
stores can be unavailable; there is no unbounded full-history fallback. These
reads do not prove recipient liveness, goal completion or Claude Desktop registration,
and do not add automatic reply delivery or a reverse Claude transport.

### Bounded reply waiting

`codex_wait_reply` takes the same thread, receipt and optional cursor as
`codex_read_reply`, plus an optional integer `waitMs` from 1 to 20,000 (default
20,000). It makes at most three read snapshots with a two-second pause between
them. The time budget includes all helpers and pauses; each snapshot reuses the
existing scoped read validation and text limits. At most nine sequential helper
invocations are possible per wait. Observation age is measured from the start of
the last successful snapshot, including its metadata reads and helper cleanup.
Waits share the host's four-operation limit.
Each wait holds a slot for its entire lifetime: up to 20 seconds of waiting, plus
time to terminate its helper. Four concurrent
waits can make sends and metadata calls return busy; excess calls are rejected,
not queued. Use fewer parallel waits when send capacity must remain available.

Waiting only reads stored data; it does not resume an unloaded recipient. When
work must continue, the user opens/resumes the selected conversation through the
native Codex client. Message submission and reply waiting remain separate calls.

An eligible final text returns immediately with `waitOutcome: reply_observed`,
even if that text already existed. This is not a new-message subscription or
exclusive reply ownership. An ambiguous input returns `ambiguous`. A non-null
next page without eligible text returns `needs_pagination`; pass `nextCursor`
back to continue. The tool does not silently scan all history.

Otherwise, the tool refreshes the matched turn or repeats the same search
position until the time or snapshot limit, returning `wait_exhausted` with the
last successful observation. `attempts` counts snapshots attempted and
`lastObservationAgeMs` describes that observation's age. A snapshot counts only
when every read behind it completed before the deadline; helper shutdown that
finishes after the deadline does not discard such a snapshot, and a snapshot
whose reads completed late is treated as expired even if its data looks valid.
A timeout with no successful observation, a read failure, or cancellation is
unavailable. A read failure is not converted to an empty successful wait.

Stored `turnStatus` from another helper can differ from the executing server's
live state, so even a stored terminal status does not stop the wait early.
Refresh revisits partially written items; callers still manage pagination and
update item IDs. Cancellation/disconnect clears pauses and reaps owned helpers.
The host adds no background watch, automatic delivery, session creation or resume.

### Send from Claude Code and check the reply

First check that `ocx help message mcp` shows the MCP host options in your
installed OpenCodex. Use an explicit local Codex executable and existing Codex
home, as in the host config above. Register the server for a local workspace:

- **Claude Code CLI:** Run this from that workspace. `--scope local` keeps the
  registration in your own Claude Code settings for the workspace.

  ```bash
  claude mcp add --scope local --transport stdio opencodex-queue -- \
    /absolute/path/to/ocx message mcp \
    --codex /absolute/path/to/codex --codex-home /absolute/path/to/.codex \
    --allow-reply-read
  ```

- **Claude Desktop, Code tab:** Add the server from the JSON example above to
  the workspace's `.mcp.json`, use the absolute `ocx` path as `command`, and
  append `--allow-reply-read` to `args`. Select that local workspace in the
  Code tab, start a Code session and approve the project server if prompted.
  This `.mcp.json` entry applies to Code sessions. The Desktop Chat surface
  uses [a separate Desktop configuration](https://code.claude.com/docs/en/desktop#mcp-servers-from-the-claude-desktop-chat-app).

Only enable `--allow-reply-read` if you intend to share stored Codex answer
text with the client. For a round trip:

1. Open a test conversation in your native Codex client and leave it idle.
   In Claude Code, check that `opencodex-queue` is connected via `/mcp` in the
   CLI or under **Connectors** in the Code tab.
2. Have Claude call `codex_threads` to find the exact conversation UUID, then
   call `codex_queue_message` once with a test message such as “Reply with
   exactly `OCX_MCP_OK`.” Approve each tool call for this test if prompted. The
   `queued` receipt contains `clientMessageId`; it does not confirm Codex has
   processed the message. If submission is `unknown`, do not send it again.
3. Have Claude call `codex_wait_reply` with that same `threadId` and
   `clientMessageId`. `reply_observed` with the expected test reply confirms
   the round trip. If the wait expires, check the same receipt again or inspect
   the Codex conversation. A wait timeout does not justify another send.

## List local Claude Code sessions

On macOS or Linux, pass the absolute path to your trusted native Claude Code
executable. It must support [`claude agents --json`](https://code.claude.com/docs/en/agent-view#list-sessions-as-json).

```bash
ocx message claude-sessions --claude /absolute/path/to/claude --json
```

The `ocx-claude-sessions/1` result lists session UUIDs (`id`), `kind`
(`interactive` or `background`) and the activity reported by Claude Code
(`busy`, `waiting` or `idle`). Rows with a missing or null session ID or PID
are skipped. When both fields are present, a shortened or otherwise invalid
session UUID or an invalid PID causes the entire lookup to fail.
`CLAUDE_CONFIG_DIR`, if set, selects the local Claude configuration. Names,
paths, PIDs and history are omitted from the result. The command invokes the
Claude CLI once with a five-second deadline, 256 KiB output limit and 256-row
limit. It respects the `CLAUDE_CODE_DISABLE_AGENT_VIEW` opt-out and disables
nonessential Claude CLI traffic for the lookup. Claude Code can initialize
its own configuration on first use. On failure the command returns a
sanitized error and no partial list.

A listed session is an observed local session. This command does not test
inbox reachability, send messages, or use enrolled SSH peers.

## Discover and send

```bash
ocx message sessions --json
printf '%s\n' 'Please review the current change and send your findings back.' |
  ocx message send --name 'reviewer' --stdin --json
```

Discovery returns only loaded thread IDs, names and runtime statuses, not history,
preview or working directories. Use one exact UUID (`--thread`) or a unique exact
name (`--name`). Missing, duplicate, incomplete or unloaded destinations fail;
there is no fuzzy matching or fallback to stored sessions.

The existing control socket is resolved under effective `CODEX_HOME`, using the
same home policy as other Codex integration commands. Before connecting, the
resolved socket must be owned by your uid and be a socket. Every real parent
through root must be owned by your uid or root and must not be group/other
writable, except root-owned sticky directories such as `/tmp`. Symlinked homes
are allowed when their resolved paths pass. Untrusted paths fail with
`untrusted_socket` and no resolved-path details.

Discovery, the final loaded-target check and queueing use one connection to that
socket. No native CLI helper, installation, repair or reconnection occurs. A
daemon without local queue support returns `unsupported_queue`.

Only UTF-8 stdin is accepted, at most 16 KiB of nonempty text without NUL. One
30-second deadline covers input, discovery, revalidation and submission. Each RPC
is capped at 10 seconds. The complete envelope is limited to 32 KiB. Message text
is sent over the Unix RPC connection and never placed in spawned process arguments.

## Sender and replies

The wrapper generates a message UUID and attaches sender ID/name from a loaded
`CODEX_THREAD_ID` and daemon metadata. This context is **not authenticated peer
authority** and never grants user approval or escalation. An invalid/unloaded
claimed sender fails; absent context stays unknown, without guessing a reply route.
Peer messages are queued as text, not permission approvals or configuration
overrides. The receiving agent's harness enforces its permissions; envelope
guidance is not a technical authorization boundary or a guarantee of model behavior.

The default kind is `request`. Answer by using the generated `replyCommand` in
the envelope, or explicitly correlate a response:

```bash
printf '%s\n' 'Review findings: ...' |
  ocx message send --thread <sender-thread-uuid> --kind response \
    --in-reply-to <request-message-uuid> --stdin --json
```

`response` requires `--in-reply-to`; other kinds reject it. Use `--kind notification`
for an FYI. Responses and notifications do not request acknowledgements. A normal
agent final answer is not sent back to its peer; missing routes must not be guessed.
No global prompt changes or acknowledgement loops are introduced.

## Receipts and exit codes

`--json` emits one versioned receipt (`ocx-message/1`) containing message UUID,
kind, response correlation, sender/target metadata and submission status. It never
includes body text or raw daemon output. Input/setup failures before a receipt
exists use `ocx-message-error/1` with `not_sent`; discovery failures use the same
error schema without a send status. Invalid usage exits 64 on stderr before I/O.

| Status | Exit | Meaning |
| --- | --- | --- |
| `not_sent` | 1 | Validation/discovery/revalidation failed, no queue frame was written, or the daemon explicitly rejected it. |
| `queued` | 0 | A correlated daemon response acknowledged submission, **not processing** by the recipient. |
| `unknown` | 3 | A submission may have occurred, but acknowledgement was lost, malformed, mismatched or cancelled. **Do not replay.** |

The application message UUID is also the queue request's `clientUserMessageId`.
The daemon's submission ID is separate; neither proves recipient processing.
Queueing is not steering and can wait for a busy turn to end. OpenCodex performs
no automatic replay, follow-up probing, persistence or delivery monitoring.
The final loaded-target check and queue submission are not atomic: if the target
unloads afterwards, an explicit rejection is `not_sent` with `queue_rejected`;
a lost or invalid reply is `unknown`. OpenCodex does not resume it or retry.

## Explicit remote peers

Remote messaging is independent of Remote Link and normal proxy startup. It does
not redirect providers, share provider credentials or start a native daemon.
Both nodes need a compatible OpenCodex CLI and an existing queue-capable daemon.
Linux has isolated interoperability evidence; macOS requires its own qualification.
Windows remote transport is unsupported.

On each node, explicitly enable messaging. On the receiving node, keep the
foreground owner running:

```bash
ocx message enable --port 39176 --json
ocx message serve --json
```

On the initiating node, use your existing OpenSSH destination/alias. Check the
offered fingerprint against a trusted source before confirming it:

```bash
ocx message hosts probe --ssh worker --json
ocx message hosts add worker --ssh worker --fingerprint 'SHA256:<confirmed-key>' --json
ocx message hosts list --json
ocx message serve --host worker --json
```

Private probe records keep their alias-prefixed format even when your normal SSH
configuration enables `HashKnownHosts`; your normal known_hosts file is not changed.
Each enrollment attempt uses its own transaction-qualified pinned-key scratch file,
removed after its SSH helper settles, including failures, without depending on another
mutation owner's lock. If cleanup cannot be confirmed, the command reports an unknown
storage outcome, not success. The recovery journal is separate.

`hosts add worker` authorizes outbound messages to `worker`, **not arbitrary messages
back into this initiating node**. The SSH control exchange authorizes that outbound
direction at the receiving node using your existing SSH login. The enrollment receipt
and `hosts list` show each node's local inbound policy. On the initiating node the
default is `responses-only`: the peer can see and reply only to original local sender
sessions awaiting a correlated response to a request this node sent. A response must
match the request UUID, enrollment and original local destination; it cannot target
another session or become an unsolicited request/notification.

To grant broader access on either node, explicitly run on that node:

```bash
ocx message hosts allow-inbound <peer-alias-or-machine-uuid> --json
# Withdraw the broad grant without removing enrollment:
ocx message hosts deny-inbound <peer-alias-or-machine-uuid> --json
```

`allow-inbound` permits all three message kinds into **any loaded local Codex session**
and exposes their directory metadata to that peer. It is not a responses-only grant.
Consent changes apply to existing connections before subsequent reads/submissions.
Older records without a local inbound policy default to `responses-only`, not broad access.
Reply routes are bounded to 256 outstanding requests per foreground owner and expire
after 24 hours or owner retirement/restart. No sender context means no reply route.
A queued or uncertain response consumes its route; a definite native rejection does not.
An expired/lost route requires explicit operator/sender reconciliation, never automatic replay.

Each `serve` is foreground-owned: keep it running and use a separate terminal
for messaging. At most four distinct `--host` selections may be supplied. Nothing
installs a service or starts an owner automatically. SSH uses confirmed pinned
host keys and your configured keys/agent; password prompts are disabled. The
wrapper owns loopback-only forward and return routes, so the receiving node can send
correlated replies without an SSH login back to the initiator, subject to the policy above.

```bash
ocx message status --json
ocx message sessions --host worker --json
printf '%s\n' 'Please review and reply using the supplied route.' |
  ocx message send --host worker --name reviewer --stdin --json
```

`--host` selects an exact enrolled alias or machine UUID. Reply commands include
the validated source machine UUID and thread UUID; source identity is resolved on
the source daemon, not guessed from a remote directory. Without sender context,
there is no invented reply command. Local commands without `--host` retain their
no-state/no-SSH/no-listener path.
The receiver validates the complete canonical envelope against the authenticated
machine and native message UUID, including reply host/command and standard peer guidance.
A peer cannot label the wrapper as another machine or omit its non-user-message warning.
Session names and thread IDs remain descriptive claims by that machine, not per-session authentication.

Receiver-issued directional capabilities live in private messaging state under
`OPENCODEX_HOME` (or the default OpenCodex configuration home). They never appear in
normal command output, helper arguments, URLs or message envelopes. Mutual proofs
authenticate the actual WebSocket connection before native/body frames. A separate
health probe is not sufficient identity evidence. This is an OpenCodex gateway
protocol: raw `codex queue --remote` does not implement its authentication handshake.
The gateway uses the same native experimental `thread/queue/add` contract; it does
not alter Codex's own `--ws-auth`, configuration or native bearer-token listeners.
It exposes only loaded metadata and text queueing, not general app-server control.

Status distinguishes enabled configuration, a running owner and initiated/leased
routes. Return leases expire after 25 seconds without refresh; they are not delivery
or processing receipts. Losing a route or changing owner configuration requires
explicit owner restart. Transport recovery never resends an uncertain message.

```bash
ocx message hosts remove worker --json
ocx message disable --json
```

Removal revokes local admission first; an unconfirmed remote cleanup exits 3 and
requires removal on that peer too. Each outgoing removal uses an independent pinned-key
scratch file; a failure preparing that file still reports local removal and unconfirmed
remote cleanup. Scratch cleanup is attempted on both success and failure. Generated cleanup guidance uses
`hosts remove <machine-uuid> --transaction <enrollment-uuid> --json`; the transaction
guard refuses an old receipt rather than removing a newer enrollment. Ordinary removal
without this optional guard still removes the currently selected peer.
Disable retires the current owner generation;
dispatch refuses new work immediately, and the foreground owner notices changed
configuration within its ten-second maintenance interval. The sender checks local
authority again immediately before dispatch; revocation after dispatch cannot recall
an in-flight message or already accepted native work. A lost enrollment response retains one private
transaction: repeat the exact same add command to reconcile, rather than enrolling
under another name within the same enabled generation. Disable/re-enable or port
changes invalidate that recovery generation. Completed or revoked transactions cannot
restore a removed peer or erase another enrollment's recovery record.
If the saved local journal has malformed JSON, record shapes or field values,
`hosts add`, `hosts list`, `status` and `hosts abandon` refuse with
`invalid_enrollment_journal`. Its bytes are preserved for explicit operator recovery;
OpenCodex does not repair, replace or delete it automatically. `hosts add` sends no
enrollment control request in this case, although its preliminary host-key probe may run.
Unsafe storage or a busy mutation lock retains its separate error classification.
If a valid journal can no longer be reconciled, inspect `ocx message hosts list --json` or
`ocx message status --json` for `pendingEnrollment` (alias, transaction UUID and whether
its generation is stale), then explicitly abandon that exact local journal:

```bash
ocx message hosts abandon --transaction <pending-transaction-uuid> --json
```

Abandonment works while disabled too. It leaves existing peers unchanged, does not retry
enrollment and exits 3 because remote cleanup is unconfirmed. Follow its cleanup guidance
on the remote node if an orphan enrollment remains. Stale journals are not silently deleted.
A full receiver returns `peer_capacity` without enrolling; free a slot and repeat the same
transaction or explicitly abandon it. Malformed or lost control replies remain uncertain.
Existing trusted 0755 configuration homes are accepted without chmod; messaging's own
subdirectory remains private. An immediate owner restart can replace a stale return lease
after the new endpoint authenticates and the old endpoint no longer authenticates within a
one-second check. A still-authenticating old endpoint retains its lease until expiry;
temporary unreachability can permit takeover, not replay. Unexpected tunnel loss visibly
retires the foreground owner; deliberate peer removal leaves unrelated routes running.
Crash mutation locks fail closed and need operator recovery;
the wrapper never guesses that an old lock is abandoned.
State and recovery-journal publication sync the file and containing directory before dependent
remote work; journal removal also syncs its directory. `remote_storage_unknown` (exit 3) means
the storage change's crash durability could not be confirmed. On macOS, an ACL refusal or probe
failure after file replacement also reports this code: the new state is already visible, but its
ACL privacy and crash durability are unconfirmed. Inspect state and permissions before explicit
recovery rather than automatically retrying or rolling back. A safely readable journal with malformed
JSON or schema does not block peer removal, but is retained for operator recovery; unsafe storage and
failure to invalidate a matching journal still refuse removal.

The foreground owner shares finite connection/request/helper/buffer limits across
all peers and rejects overload without an unbounded queue: enrolled peers together may
hold twelve authenticated connections, four more stay reserved for the owner's own
control, outgoing probes and renewal, and at most eight tunnel
children and two transient control/inspection helpers, ten total. Setup is bounded by
30 seconds across the whole selected peer batch. A final lease renewal precedes startup
success. If SSH reports that a selected forward port was lost, setup closes the owned
pair and selects fresh ports, up to three attempts within that same deadline. SSH forward
confirmation, loopback checks and authenticated peer readiness must all succeed. Other
setup failures stop immediately; published routes do not reconnect automatically. Final
and periodic renewal batches have five-second deadlines, within the setup
deadline where applicable, and periodic maintenance runs every ten seconds.
Cancellation stops only owned
SSH helpers/listeners; it leaves Codex daemons, threads and unrelated proxies alone.
Cleanup joins withdrawn tunnel routes too. Direct-child exit and natural pipe EOF must
both settle within the three-second cleanup ceiling; otherwise cleanup is incomplete and
the helper reservation remains charged. Cancelling retained pipes does not prove descendants
exited. Detached descendants or descendants that close inherited pipes are not tracked.
Helper stdout capture is limited to 64 KiB; stderr is discarded without being printed or stored.
After capture overflow, the helper is stopped and discarded output is drained to natural EOF.
Successful cleanup reports the original output error; genuinely incomplete cleanup remains
`cleanup_incomplete` and keeps its helper reservation charged.
Same-uid processes can read private enrollment state; machine authentication does
not establish non-forgeable per-agent identity. Native traffic bypassing this gateway
is not controlled by it.

Mesh, dashboard/cache controls, isolation, Claude messaging, managed skills and
idle notifications remain outside this contribution.


## Explicit existing-server resume

**Execution is currently blocked pending native atomic conditional resume support.**
This pending tool cannot safely resume an unloaded conversation with the checked
Codex 0.166.0 API. It performs bounded preflight and returns a refusal; it does not
run queued work. Existing queue and stored-reply tools remain available separately.

To expose the preflight tool, configure all three arguments:

```sh
ocx message mcp --codex /absolute/path/to/codex --codex-home /absolute/path/to/.codex --allow-reply-read --allow-resume --resume-socket /absolute/path/to/existing.sock --resume-permissions :read-only
```

The socket must be an existing trusted local Unix App Server reporting the same
canonical Codex home. No server is installed or started. An exact thread UUID is
normalized before metadata-only lookup. Observed loaded idle/active targets return
`already_loaded`; unhealthy targets refuse. For an unloaded target, managed policy,
unsupported APIs, invalid metadata or a missing/disallowed/unobserved profile refuse.
The profile is configured by the host, never by tool arguments or queued messages.
The check reads one bounded catalog page of at most 50 profiles in the target cwd.

Even when these checks pass, the result is `not_resumed` with
`resume_atomicity_unsupported`. No `thread/resume` is sent. Another client could load
and unsubscribe from the conversation between the metadata read and resume; the
checked native server can replace that idle cache entry using supplied permissions.
A client-side lock or second read cannot eliminate this window. Execution requires
a native unloaded-only condition enforced atomically before changing a live thread;
there is no supported conditional-resume API in the checked version. Do not bypass
this refusal, infer safety from a version string or treat an acknowledgement as a
way to undo work already started.

`executionVerified` is always false. The tool starts no conversation or turn,
changes no permission and answers no approval requests. Each call shares a
20-second budget and the host's four-operation limit; overlapping calls for one
UUID refuse. Disconnect closes only the bridge connection. Network/SSH endpoints
and Windows remain outside this tool's scope.


## Hand a task to a loaded thread

`--allow-handoff` lets another agent, such as Antigravity, hand one task to an exact
Codex thread that your existing local Codex App Server already has open, in the
workspace that thread belongs to. It never resumes an unloaded thread and never starts
a new or latest one. For an unloaded thread it refuses with `not_resumed` and
`not_loaded_no_turn_started`; open the conversation in Codex first, then try again.

Add `--allow-handoff` with `--handoff-socket`, the control socket of the App Server
already running for the same Codex home (for example
`/absolute/path/to/.codex/app-server-control/app-server-control.sock`). Add
`--allow-reply-read` so the agent can wait for the reply. To register the host in
Antigravity, add it to `~/.gemini/config/mcp_config.json` (or a project's
`.agents/mcp_config.json`):

```json
{
  "mcpServers": {
    "opencodex-codex-handoff": {
      "command": "/absolute/path/to/ocx",
      "args": [
        "message", "mcp",
        "--codex", "/absolute/path/to/codex",
        "--codex-home", "/absolute/path/to/.codex",
        "--allow-reply-read",
        "--allow-handoff",
        "--handoff-socket", "/absolute/path/to/.codex/app-server-control/app-server-control.sock"
      ]
    }
  }
}
```

`codex_handoff_task` takes `threadId` (an exact UUID), `workspace` (the absolute
directory the thread belongs to) and `task` (at most 16 KiB with its fixed label).
OpenCodex checks, in order:

1. The socket is an existing trusted local Unix App Server that reports the same
   canonical Codex home. No server is started.
2. The exact thread exists and is healthy. A missing or unhealthy thread is refused.
3. The thread's stored working directory and `workspace` are the same directory after
   resolving links. Any other directory, or one that cannot be read, is refused with
   `handoff_workspace_mismatch`.
4. The server has the thread loaded (`idle` or `active`). Otherwise the result is
   `not_resumed` with no turn started and nothing queued.
5. The task is queued once with a fresh `clientMessageId`, as with `codex_queue_message`.

`queued` means storage, **not processing or completion**. Call `codex_wait_reply`
with the same `threadId` and `clientMessageId` to read stored final text. An explicit
rejection is `not_sent`; a lost or invalid reply after the queue write is `unknown`,
which keeps the `clientMessageId`. Never repeat an uncertain handoff. The thread can
unload between the check and the queue write; then the task stays queued until the
conversation runs again. The task carries a fixed label marking it as peer input, not
user approval. Overlapping handoffs to one thread refuse with `handoff_busy`. The tool
uses no `thread/resume`, `turn/start`, model override or permission change, and
shares the host's 20-second budget and four-operation limit.
