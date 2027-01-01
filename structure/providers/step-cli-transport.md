# StepCode CLI Transport

`src/adapters/step-cli/` runs StepCode's own harness as a Step Plan transport. It shares the profile
discovery, the scoped child environment and the client tool-catalog limits with the other CLI
families, and differs from them in four contract decisions.

## Its own wire

`src/adapters/step-cli/stdio-frames.ts` implements StepCode's `step-agent-sdk` envelope: a 4-byte
big-endian length prefix, UTF-8 JSON, an 8 MiB frame ceiling and a `{protocol, version, kind, id,
method | replyTo, sequence, payload | error}` envelope. This is **not** `step --mode rpc`, which is
newline-delimited JSONL; a peer that mixes the two is answered with silence. Unknown protocol
versions pass the envelope guard so `initialize.protocolRange` can negotiate rather than being
rejected before the peer has had a chance to offer a range.

## One process per conversation

`query.input` reduces every message to text and images, so an assistant turn, a declared tool call
and its result cannot be replayed through the wire: StepCode's conversation context lives only inside
its own process. `conversation.ts` namespaces thread, session-affinity (`x-session-id`, `session_id`, `session-id`, `x-session-affinity`), `_acpResumeOwner`, and headerless prefix handles by the server's admitted `_admissionPrincipalId` / `_reasoningReplayScope.clientPrincipalId` (or verified HTTP `keylessLoopback` scope) and physical provider identity. Untrusted headers and `providerState` cannot supply principal authority. Requests without an admitted principal, verified loopback scope, or active `_acpResumeOwner` receive a private process that closes when the request ends; they cannot continue a held call across requests. A process that dies mid-turn fails fast through `session.onExit()` rather than waiting out the turn deadline or restarting — a restart would lose tool results the client already delivered, which this route cannot replay from a transcript. Periodic heartbeats keep the stream alive while waiting.

Events name the active turn's exact `queryId`. SDK reverse callbacks name the owning `sessionId`
and carry a request ID allocated after the active query ID by the host's shared counter. If a
callback also carries a query ID, it must match. Permissions require an owning turn and a tool in
that query's declared catalog. Other permissions are denied. A `sdk_tool.invoke` batch (single or parallel) is held unanswered on the session and answered by matching `toolCallId` on the client's **next** request, with the original query and catalog (a partial batch returns 400 while preserving the remaining holds for aggregate resubmission, and inline data-URL images in `toolResult` content project into SDK image blocks while `hasImageInput()` continues to refuse non-toolResult user images). Changing the catalog while returning a held result closes the session. When `requireToolCall` is set and the model finishes with text only, the turn fails with `required_tool_contract_unsatisfied`. Abandoning a held call
detaches its owner, interrupts it and confirms its input end before registering a replacement turn.
An empty user follow-up returns `step_cli_no_user_text` and preserves the hold for a matching result.
Restored Responses history supplies neither replacement text nor an answer to a held call.
The parser marks where current input starts in parsed history. Removing hosted-search pairs adjusts that position;
retaining the pairs keeps their generated results out of held-call matching. A new result can resume the call without user text.
After acquiring the conversation lock, a cancelled turn leaves held state untouched. Cancellation
also stops new query starts, busy retries and input that has yet to be sent. Per-conversation
serialization (`withConversationLock` in `src/adapters/step-cli/conversation.ts`) keeps one shared
lock record per active handle, tracking the live running-plus-queued turn count against
`MAX_QUEUED_TURNS + 1` and refusing arrivals past the cap with `ConversationQueueFullError` without
disturbing active or queued turns. Each turn decrements the shared counter on completion or failure
and deletes the map entry once the count reaches zero, so rolling overlapping turns reclaim queue
capacity immediately.

Child response errors are classified at the transport boundary. The adapter emits locally defined
error codes and messages for login failures, subscription limits, busy queries, timeouts and
permission denials.

`session-pool.ts` latches shutdown before awaiting sessions and in-flight opens. The pool owns
each session before workspace setup, so shutdown can close an opening session before it spawns.
Each home pool admits eight sessions total. The per-principal share applies only under contention:
a principal alone in the pool may fill all eight, but once any session belongs to another owner, a
new open is refused when its principal already owns four across threads and provider rows. Requests
without an admitted principal count as one owner for this share. Each still opens its own private
session. Sessions opened before contention are never evicted to restore the share. At either limit the pool refuses a new
conversation with retryable `step_cli_pool_full`. Existing handles and coalesced opens still work.
Opening and quarantined sessions count toward both limits. Only confirmed cleanup releases capacity.
A fresh session requires user text. A turn containing only a tool result can join its existing or
opening conversation, where the conversation lock and held-call checks decide whether it resumes.
The pool retains ownership of adapter, idle-timer and sweep closes until termination is
confirmed. Shutdown drains those receipts and propagates failures.
Closing handles refuse replacement. Session close is idempotent and clears held-request timers.
Termination gets at most two attempts. An exhausted retry budget or loss of process ownership
permanently quarantines the handle in the pool and preserves the errors as the cleanup failure's
cause. Repeated closes return that failure without restarting the retry budget. The normal cleanup
queue runs up to four sessions concurrently across pools, including idle and late-opening sessions.
POSIX cleanup sends TERM to the detached
group and escalates to KILL after the grace period. It signals the group only while the original
leader is observed alive. A successful KILL or an ESRCH from signalling ends group signalling.
Cleanup then waits for the original leader's exit through its child handle. If the leader exits before either outcome,
cleanup quarantines the session and logs `StepCode POSIX process cleanup is incomplete because the process group leader exited before group termination.`
Descendants that outlive their leader cannot be safely signalled once the PGID can be reused.

Bun 1.4.4 can reap the child before JavaScript receives the exit event. On Linux, the native
waiter thread is a fallback when pidfd monitoring is unavailable. Between reap and exit
notification, a group signal could reach a reused PGID. Bun exposes no `pidfd` or other
syscall-level ownership handle to JavaScript. Closing this window requires a native supervisor
or a Bun change. The owner accepted this residual risk on 2026-11-19.

On Windows, StepCode checks that the original wrapper is still alive before launching the asynchronous
helper in `src/adapters/coding-agent/process-tree.ts` (`taskkill /T /F`, up to five seconds per
attempt). The helper resolves the numeric PID after launch. If the wrapper exits and Windows reuses its PID
between the liveness check and that lookup, the signal could reach an unrelated process tree.
Closing this window requires establishing ownership at launch, for example with a kill-on-close
Job Object, and terminating through that handle. The owner accepted this residual risk on
2026-11-19 alongside the POSIX reap-ordering risk.

Cleanup can retry a confirmed helper launch failure while the wrapper still appears alive.
If the wrapper has already exited or cleanup is unconfirmed after the helper may have run, the
session is quarantined and cleanup logs the fixed Windows warning. A successful tree-kill
receipt allows an OS liveness check if Bun still reports null exit fields.
Explicit registry clears await every pool and retain failed pools, so clearing state cannot bypass
quarantine. Graceful proxy shutdown passes the absolute [proxy stop deadline](../runtime.md#lifecycle)
through the registry and pool, including to sessions already closing. POSIX TERM grace is capped
at two seconds and ends at least 250 ms before the deadline when that time is available. At that
margin, queued sessions bypass the four slots and proceed directly to group KILL or Windows
tree kill. The hook reports incomplete confirmation as a shutdown failure. Before returning
an incomplete receipt, it runs a final synchronous KILL sweep of pending POSIX groups whose original
leaders are still observed alive and starts any Windows tree kills still in the queue.
If the group operation fails, the sweep can still signal the leader through its child handle
and reports the tree cleanup as incomplete.

## Tools arrive as inline SDK tools, not an MCP catalog

The client's catalog is projected into `query.start.options.sdkTools` (`tool-bridge.ts`), each
registered by StepCode as `${serverName}__${toolName}` under the `ocx` namespace. A call comes back as
a `sdk_tool.invoke` reverse request, which the adapter captures and **holds unanswered**: it emits the
client's `tool_call` events and ends the turn with `stopReason: "tool_use"`. Nothing is invented in
between — the client executes the tool, reports it on its next request, and that report is what
releases the held reverse request into the query the model is already running. No MCP server is
staged and no tool executes inside StepCode, so approval never leaves the client.

**Bounded tool-result window.** StepCode's `SDK_TOOL_TIMEOUT_MS` is 120s and answering late produces a
`permission_denied` message inside the model's context rather than a transport error. The hold timer is
deliberately shorter and reports `step_cli_tool_result_too_late` instead of resuming a call the model
believes was denied.

## No credential, and a fail-closed capability check

Executable discovery resolves PATH hits against the proxy's working directory before spawning.
The session creates its isolated working directory before starting StepCode and reports a
workspace error if creation fails.

The CLI resolves its own `step login`, so the child environment adds only `USER` (StepCode resolves its
sign-in by account name) and a redirected `STEP_CODING_AGENT_SESSION_DIR`. The operator's config
directory stays where StepCode put it: copying `auth.json` into `~/.opencodex` would put a second copy
of a live subscription token on disk and give this adapter a secret to redact. Host MCP servers in that
config may still initialize, which is what `--no-tools` makes unreachable. `permissionMode` and
`hasPermissionCallback` are always sent explicitly — the CLI otherwise starts in "Full Access
(auto-resume)" — and `handshake()` rejects a runtime that does not advertise `sdk-tools`, because such a
runtime answers text only while looking healthy and a routed coding session would silently degrade
into a chat.

## Module layout

`src/adapters/step-cli/` is one dependency-ordered layer per concern, so a reader looking for one
question does not have to read the whole route:

| Module | Owns |
|---|---|
| `adapter.ts` | orchestration only — what one turn is, in what order, when it is terminal |
| `conversation.ts` | conversation identity (which thread owns which process) and turn ordering |
| `events.ts` | what the CLI says and what this peer owes it back |
| `projection.ts` | pure request/response conversions, testable without a session |
| `registry.ts` | state that must outlive a request, plus shutdown wiring |
| `errors.ts` | failure text and the status a client can retry on |
| `session.ts` / `session-pool.ts` / `stdio-frames.ts` | the framed transport itself |
| `env.ts` / `profiles.ts` / `constants.ts` | the scoped child environment, binary discovery and shared identifiers |

The graph is one-way: `adapter` → {`conversation`, `events`, `projection`, `registry`, `errors`},
`events` → {`projection`, `registry`}, and nothing imports `adapter`. Two edges are cut to keep it that
way — `poolFor` receives the session handlers as an argument instead of importing `events`, and the
idle timeout lives in `registry` next to the pool that reads it. `events` reaches turn state only
through `registry`'s accessors (`currentTurn`, `endTurn`, `recordAssistantUsage`, …), never by
touching its maps, so the storage shape can change without every caller changing with it.

## Tool-catalog ceiling (shared with the CLI family)

The client's tool catalog travels as inline-schema `sdkTools`, but it is still built by the shared
`buildCodingAgentToolCatalog`, so this route inherits the same **128-tool / 2 MiB** ceiling that
`codebuddy`, `qoder` and `claude-cli` enforce. A real Codex client can exceed it: Codex 0.162.0 was
measured sending **1749 declared tools / 2.5 MB**, because it flattens every MCP server's tools into the
function catalog. The route fails closed — a tool the client believes exists but that never reaches the
model is worse than a refusal — and the refusal names the declared count, the ceiling and the operator
action, since "exceeds tool count limit" alone cannot distinguish an oversized catalog from a malformed
one. A stock Codex install without MCP servers carries roughly ten built-in tools and works.

Raising the ceiling for this transport alone is technically affordable (the catalog rides in one frame
under an 8 MiB ceiling rather than a staged file), but it is deliberately NOT done here: it would change
a bound the sibling routes share, and 2.5 MB of tool schemas is not something to push into a model
prompt anyway. That is a family decision for maintainers, and this PR only makes the constraint visible.

## Published contract

The registry row publishes text-only models: `noVisionModels` covers every id, including
`step-5-preview` and `step-3.7-flash`, which accept images upstream, because nothing verifies that a
headless StepCode turn hands image bytes to the model. Only the three reasoning rungs Step serves are
advertised — `xhigh` and `max` are mapped server-side onto `high` and must not be offered as if the
client had chosen them. The four `stepaudio-*` entries the same catalog endpoint returns are absent
from the roster: they hold no chat tools and answer `model_invalid` on a text turn. The CLI's session
system prompt cannot be replaced through this protocol, so the client's instructions are prepended to
the turn and the registry note says so.

Tests: tests/adapters/step-cli-frames.test.ts, tests/adapters/step-cli-session.test.ts,
tests/adapters/step-cli-tool-bridge.test.ts and tests/providers/step-cli-provider.test.ts. The
session tests drive a scripted peer, so permission hand-off, tool capture, the held reverse request
and the single release of a tool result are all asserted without a real CLI or a real model call.
Caller/query/catalog isolation is covered by tests/adapters/step-cli-ownership.test.ts and
tests/adapters/step-cli-query-race.test.ts; shutdown races and a real dispatcher/descendant fixture
are covered by tests/adapters/step-cli-process-lifecycle.test.ts. Cleanup failure, bounded recovery,
handle quarantine, already-started shutdown drains, the async receipt deadline and the concurrency cap are covered by
tests/adapters/step-cli-cleanup-ownership.test.ts. Turn orchestration, held-result ordering and
conversation-lock queue capacity (including rolling overlapping and failed-turn release) are covered
by tests/adapters/step-cli-run-turn.test.ts.
