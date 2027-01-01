# Parked client tool calls for ACP adapters

An ACP agent calls client tools through an MCP server that opencodex names in `session/new`. The modules described here
keep such a call open while the client runs the tool, and continue the same prompt when the result arrives on a later
client request. They belong to the [shared ACP core](grok-acp.md#shared-acp-core-srcadaptersacp-core). An adapter opts in
by opening a bridge and parking its turn. Antigravity selects this path for owned turns with a verifiable login, client tools and HTTP MCP support. Other turns retain the capture path.

## Endpoint

`src/adapters/acp-core/parked-mcp.ts` serves MCP over HTTP from inside the proxy, so a tool call starts no process.

- One listener on `127.0.0.1` with an ephemeral port serves all bridges. The first bridge starts it and the last one stops
  it. Opening a bridge is refused after the shutdown sweep.
- Each ACP session has its own bridge with a random path and a random bearer token. The token appears only in the
  `mcpServers` entry and is never logged. A wrong path or token gets 401. A foreign `Host` or any `Origin` gets 403.
- `tools/call` answers with an SSE stream that opens at once and carries a comment every 15 seconds. The HTTP idle timeout is
  off, because Bun would close a silent request after ten seconds.
- Calls that arrive within 75 ms of each other form one batch, for at most 500 ms. A call without a batch handler stays
  queued for the next client request.
- A dropped connection counts as a lost call. The MCP text says a disconnect is no cancellation, but without resumable
  streams the result cannot be delivered.
- An adapter needs `acpAgentSupportsHttpMcp` to be true before it uses the bridge. `acpToolPermissionReply` allows a call
  once when structured agent fields name this server and one of its tools. It cancels every other permission request.

## Waiting turn

`src/adapters/acp-core/parked-turn.ts` reads the agent's stdout between two client requests. It keeps the output for the next
request, up to 1 MiB, and answers requests of the agent.

The wait ends 150 seconds after the oldest unanswered call arrived. That is five sixths of a 180 second MCP client timeout.
An adapter whose agent has another timeout passes `clientTimeoutMs`. The limit plus two grace periods of two seconds must end
before that timeout. The age belongs to the call, so a late sibling does not get a new limit.

When the limit is reached, the agent gives the call up, or the client sends more than the results, the turn sends
`session/cancel` and waits for the agent to confirm. After the first grace period it fails the open calls, since some agents
confirm only after their call returned. A confirmed turn keeps its child, and the next prompt carries the calls and results as
text. Any other end loses the turn. Its child is reaped and the next request replays the full history in a new session.

On delivery the new stdout consumer is attached first and the calls are answered after it, in one step.

## Pool

`src/adapters/acp-core/parked-store.ts` holds waiting turns for `createAcpSessionPool`, apart from the idle sessions.

- Turns are found by tool call id within one owner. A request without such an id, for example a title request on the same
  thread, leaves the turn alone.
- Model, system prompt, tools, profile, executable and the hash of the messages before the calls must match. The assistant
  message is matched by its call ids, because clients may split it or rename namespaced tools.
- A complete batch may include text-only developer reminders. The final call receives them once as a labelled context
  note. New user input still requires a new prompt. The store reserves the batch before awaiting any image fitting.
  It checks negotiated media capabilities and accounts for inline payloads across the batch before answering any call.
- A request with only some of the results releases the child, and the full history is replayed.
- A claimed turn cannot be claimed again. The pool owns the child until the next request has taken it over. Owner abort, abort
  of that request, `clear` and proxy shutdown all release it before then.
- At most 32 turns wait. A confirmed cancelled turn makes room. Otherwise the new turn is released and its next request
  replays the history. A confirmed turn that nobody continues is released after the live idle limit.
- `releaseAcpLiveChild` reaps the child and then closes its bridge, also when the reap fails.

A client request without a resume owner has nothing to find a turn by, so an adapter keeps its capture path there. HTTP
requests get one under [the ownership rules below](#http-acp-conversation-ownership). An HTTP client that disconnects during the wait gives no signal,
so the time limit ends that wait.

## Account rules

`src/adapters/acp-core/account-switch.ts` decides whether a client request may move to another account after a 429 or a quota
refusal.

- A switch is allowed while the current client request has emitted nothing. Text, reasoning, a tool call, any terminal event
  and a heartbeat marked `replayUnsafe` count as output. Plain heartbeats do not.
- Approval ends the refused attempt, so its later events are dropped. It covers one further attempt.
- While calls wait, the account is locked. `pinnedAccount` names the account of the turn that a request answers. A request
  under another account gets `account_mismatch` and the turn stays parked.
- Delivery ends the lock. A refusal before any output of that request may then switch, and the new account receives the full
  history. The lock also ends when a request takes over a confirmed cancelled turn, and when the turn is lost or given up.
- An adapter that runs more than once per client request passes the same `request` object to each guard. After output from one
  account, no guard of that request starts another one. Output that another layer of the request wrote is not visible to
  the guard.

Tests: tests/adapters/acp-parked-mcp.test.ts and tests/adapters/acp-parked-mcp-edges.test.ts, against the agent in
`tests/fixtures/acp-parked-mcp/agent.ts`.

## HTTP ACP conversation ownership

`src/server/responses/replay-owner.ts` decides whether an HTTP turn may keep or resume a local CLI session
(`_acpResumeOwner`). Authority is the caller's context principal. Without one, a loopback admission gets a random
process-local namespace, and only when `src/lib/request-peer-scope.ts` recorded the request as local. A relay that
adds forwarding headers therefore gets no owner; a raw TCP forward is indistinguishable from a local client. The namespace is not a principal: it grants no
replay, history or data-plane authority, and WebSocket turns keep their connection scope.

The conversation is `thread-id`. Chat and Responses clients that send none may name it with `session-id`,
`session_id`, `x-session-id`, `x-session-affinity`, `x-opencode-session`, `x-conversation-id` or a `prompt_cache_key`
that is not a shared cohort, in that order, up to 256 characters. These names never become a Codex thread: strict
replay and lineage still read `thread-id` alone. Messages turns and turns that name only a parent thread get no
session owner, because subagents share those values. Internal helper calls get none either. Explicit continuation selectors keep their
fresh path. Adapters still match the exact history before they reuse a session.
tests/server/http-acp-affinity.test.ts covers the sources, caller isolation and live reuse.
