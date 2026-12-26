# Adapter Registry Authority

`workbuddy-ai` inherits the `openai-chat` contract with a fixed-origin subscription adapter; see [WorkBuddy AI](../providers/workbuddy.md).
Native result continuations and function-result injection follow [the mode-specific result and control contract](../transports/streaming-health.md#experimental-native-function-result-injection); this surface does not infer upstream support or alter its defaults.

Native steering follows [the shared WebSocket contract](../transports/streaming-health.md#experimental-native-mid-turn-steering); this surface's defaults remain unchanged.

Request-local adapter bindings are separate from registry authority in the Responses
[core module ownership](../transports/responses.md#core-module-ownership). This surface retains its existing behavior.

The configuration-only [plaintext V2 contract](../subagents.md#plaintext-v2-agent-messages)
is scoped to canonical ChatGPT Responses forwarding; other source-area behavior described here is unchanged. Cursor's localized native-shell names follow the [routing-commentary guard contract](../providers/cursor.md#cursor-native-exec).

Shared parsing and streaming follow the [request-copy](../transports/byte-accounting.md#request-copy-accounting) and [stream-buffer accounting](../transports/byte-accounting.md#stream-buffer-accounting) contracts. Response-attached WebSocket telemetry follows the [stage record identity contract](../transports/responses-wire-shapes.md#passthrough-sse-stream-shapes-314).

## Decision

Runtime adapter construction has one authority: `src/adapters/registry.ts`.

[Chronological instruction ordering](../providers/chat-compat.md#chronological-in-conversation-instructions)
is now uniform across destinations, so the Chat adapter no longer consults the provider registry's
destination identity for it; it adds no adapter factory.

`src/server/adapter-resolve.ts` may resolve a provider/model onto an adapter id, but it does not maintain a second adapter factory inventory. The selected persisted/configured adapter id remains an untrusted string until the registry lookup succeeds. Unknown ids fail with the existing `Unknown adapter: <id>` error instead of widening configuration types around a closed compile-time union.

## Semantic inheritance is not constructor inheritance

Some adapters share another adapter's routed-tool semantics while retaining independent runtime construction:

- `azure` and `azure-openai` inherit the `openai-responses` contract.
  The inherited contract includes Meta Muse's host-gated 64-character tool-name alias when the
  constructed send URL is `api.meta.ai` (`src/responses/muse-tool-name-alias.ts`).
- `mimo-free` inherits the `openai-chat` contract. Its registry entry is `deprecated`: saved
  providers keep resolving to this adapter with their stored configuration, while new-provider
  discovery (presets, the init menu, the featured list, and key logins) excludes it and
  `provider add` warns before creating one.
- `claude-cli` inherits the `codebuddy` contract. Claude Code speaks the same stream-json
  protocol this repository already parses for CodeBuddy and Qoder, so the wire is inherited and the
  family module (`src/adapters/claude-cli/`) supplies its arguments, child environment and stable
  replay. Native image blocks remain with their labelled message, including tool-result images;
  the shared `src/adapters/coding-agent/protocol.ts` owns base64/URL image encoding.
  That profile is the first credentialless one: it omits `tokenEnv`, the CLI reads the operator's
  own Claude Code sign-in, and the turn neither requires nor injects an API key. The proxy-safety
  controls are set per invocation, through CLI arguments and the child environment, and
  `tests/providers/claude-cli-adapter.test.ts` pins them: `--tools ""`, `--strict-mcp-config`,
  `--setting-sources ""`, `--no-session-persistence` for stateless replay, no permission bypass, a folded prompt staged
  in a 0600 per-turn file and passed as `--system-prompt-file` rather than as a world-readable
  argument, and a child environment that carries no inherited `ANTHROPIC_*` value.
  Its registry row is `authKind: "key"` with `keyOptional: true`, NOT `local`: the turn leaves the
  machine for `api.anthropic.com`, and `local` (Ollama, vLLM, LM Studio) is the classification for
  traffic that never does. `keyOptional` is the existing exemption from key enforcement, and key
  rows are what `deriveProviderPresets` lists, so the entry needs no `dashboardPreset` flag either.
The shared `src/adapters/coding-agent/turn.ts` calls the synchronous `IncomingMeta.beforePhysicalSend` fence after awaited tool-bridge setup and before spending its dispatch permit or spawning. Cancellation and stale selections produce no child process; cleanup still returns permits and removes temporary tool files.

- `cursor` stays direct because its `runTurn` transport and gated native-file fallback are distinct.
- ACP session creation and resume carry `disabledTools` for native `schedule` (also `run_workflow` on CLI 1.4.2–1.4.5); when client tools are staged via the `opencodex` MCP server, or on every routed-provider session under the [delegation opt-in](#antigravity-acp-delegation-opt-in), `disabledTools` also disables built-in local file, command, and subagent tools (`read_file`, `write_file`, `edit_file`, `run_command`, `manage_task`, `run_workflow`, `define_subagent`, `invoke_subagent`, `manage_subagents`, `send_message`, `ask_question`, `update_steps`, `swarm`, `list_resources`, `read_resource`) while keeping `search_web` enabled. Metadata coexists with appended system instructions, and live discovery uses the plain creation frame. The bounded leading envelope gate maps a whole-turn upstream INVALID_ARGUMENT to a fixed 400 without exposing child text. Opt-in provider debug reports every translated prompt's replay mode (full-replay or resume-delta) and bounded byte, block, image and latest-user preservation facts, reports clipping as byte and block counts, image count and latest-user preservation flags, and reports fixed failure codes without prompt or child content or content hashes.
- `agy-acp` is direct and `runTurn`-only: it starts the official Antigravity CLI (`agy acp --sandbox`) as a local
  child and drives Agent Client Protocol sessions with CLI 1.5.3 or later (`src/adapters/agy-acp/`; #8480, plan 080 of the
  Google protocol parity unit in lidge-jun/opencodex#8771). When `initialize` advertises `sessionCapabilities.resume`,
  completed `end_turn` and captured client-tool turns keep their ACP session ID and private workspace in a bounded in-memory
  map (30 min TTL, capped at 64 entries) and keep the initialized child alive for up to 15 minutes (capped at 8 live processes).
  Proxy shutdown reaps retained children and removes their workspaces after successful reaping.
  Retention requires a local Responses WebSocket pinned to its handshake thread. A keyed socket must
  retain its verified admission principal. A keyless loopback socket uses its server-issued connection
  scope for ACP continuation only. Revoking either proof retires the affected generation.
  HTTP Chat and Responses requests retain a session only for a current API key principal and a nonblank
  `thread-id` header. Both identify the conversation. A missing or blank header starts a fresh session.
  A live-config observer retires the principal's sessions on key revocation. A keyless HTTP request, a reconnect, an
  unowned turn, or an explicit continuation selector starts a fresh session.
  Closing the socket or switching its conversation retires that generation's retained children and workspaces.
  A frame whose metadata names another thread, or forks away from the handshake thread, also retires the generation and
  starts fresh; frames of the handshake thread itself, including a forked thread's own follow-ups, keep it. A `history_initialization: "new"` frame retires the generation once per turn: Codex Desktop repeats it on every tool round, so a repeat whose turn metadata names the same `turn_id`, `request_kind: "turn"` and the handshake thread with no fork parent, with no other frame in between, keeps the generation (`src/server/ws-bridge.ts`; #9734).
  Within that scope, tool continuations match a proxy-minted random call ID and the canonical history before that call,
  including each tool result's call ID and error flag (a compacted, pruned, edited or reassociated prefix retires the kept
  session and starts fresh); end-turn continuations match the model,
  system text and canonical visible history. A claim consumes the entry synchronously, so only one concurrent request claims it.
  A follow-up turn reuses the session only when it continues the same conversation with the same model, selected Antigravity
  account, and system text: it sends `session/prompt` directly on the live child when the effective client tool catalog
  (tools plus tool choice) and CLI binary identity are unchanged, or starts a child and resumes via `session/resume` with
  only the new messages; otherwise, or if resume fails, names another session ID, or its reply carries no usable model
  selector, it falls back to `session/new` with full replay. Before launching ACP, `agy --version` must exit zero
  and print a single numeric version at or above the minimum. The verdict binds to the executable’s
  real path, device, inode, size, modification time and change time. The adapter checks this identity
  after workspace setup, re-probes a replacement and launches the verified real path. A cancelled request reaps its uncached probe without recording a verdict. The CLI owns its Google sign-in,
  and `src/adapters/agy-acp/profiles.ts` resolves the explicitly selected local CLI home once per turn. The default inherits the host login; named accounts on POSIX use agy-owned private file storage and fail closed if unavailable. OpenCodex checks file metadata only. Thus the `antigravity-acp` row is keyless (`authKind: "key"`, `keyOptional`). Live discovery opens an empty ACP session for the selected CLI profile, reads the model selector, and collects the thought levels only from states acknowledging each requested Gemini or Claude model. The process exits before any prompt. Missing thought selectors produce empty effort lists. A confirmed model with no thought option runs with CLI-managed thinking even if the client sends a global effort. Advertised selectors still require acknowledgement. Cache entries and cooldowns are scoped to the selected profile directory identity, including when a label is deleted and registered again. Manual refresh also converges the Codex catalog. The init wizard skips the key question
  and omits the key field for ACP. The login command prints the host sign-in command, and API-key validation
  refuses ACP before any request. Key-optional LiteLLM still accepts a key or an environment reference. Structural config validation
  `src/adapters/agy-acp/binary.ts` honors the absolute override and PATH first. POSIX fallback checks root or effective-user ownership through every link and rejects group or other write access on directories and the executable.
  The quota dashboard reads selected-profile usage through `src/providers/quota/agy-acp.ts`: CLI 1.5.20 or newer is required before the local `/usage` command runs, and its windows are display-only. Probes for one selected profile and binary run one at a time, and concurrent requests share a flight only for the same proxy route; cached reports are invalidated when that identity changes. An unconfirmed process-tree cleanup keeps the probe workspace. On Windows a probe whose `agy -p` exited by itself keeps its answer without a tree confirmation, because taskkill can only address a live leader.
  (`src/config/schema/agy-acp-references.ts`) shares the static model roster in `src/providers/registry/agy-acp-models.ts`
  with the registry and refuses keys, pools, account settings,
  non-Gemini/Claude models and any use as a combo target, a combo's `decisionModel`, a subagent fallback, a managed subagent default, automatic compaction, a `memoryModels` phase or the
  `shadowCallIntercept` target. Validation masks credential-shaped diagnostic path segments. A disk
  read drops an ACP memory phase and ACP subagent fallback entries, disables an ACP shadow-call target or
  managed subagent default sync, and removes the automatic trigger from an ACP compaction override. Per-model fallback chains emptied by the repair are removed individually. File diagnostics
  report the repairs. Candidate writes reject those selectors, including
  matches from an ACP provider's built-in aliases or model alias template. Canonical OpenAI model routing retains
  precedence for bare native OpenAI IDs when the OpenAI row is enabled. The use policy
  (`src/adapters/agy-acp/policy.ts`) refuses subagent turns (`x-codex-parent-thread-id`), turns Codex labels as spawned threads (`isThreadSpawnRequest`) or as
  its memory pipeline (`detectMemoryModelPhase`, `x-openai-subagent: memory_consolidation`, `x-openai-memgen-request`), or as automatic compaction (`request_kind: "compaction"` with `trigger: "auto"`; manual compaction runs).
  Chat Completions and routed Compact classify the original HTTP headers and body before bridging them to Responses.
  Responses captures its own HTTP header classification at ingress. The policy carries that decision as a typed
  flag to preflight and `runTurn`, independently of the upstream header allowlist and body serialization.
  A spawn label in the WebSocket frame body is sufficient. Explicit user-turn metadata there supersedes a stale spawn
  label from the upgrade's turn metadata. A connection labeled `collab_spawn` still refuses every frame. A spawn
  label in the upgrade's turn metadata still refuses frames without explicit user provenance. An HTTP memory label in the header is sufficient even
  when the body metadata is malformed. For WebSocket memory turns, the frame's metadata decides independently
  of memory headers from the handshake.
  The policy also refuses combo members, a combo's internal
  decision call (`IncomingMeta.internalDecisionCall`, set only by the JEV decision invoke), routes chosen by subagent
  fallback (`IncomingMeta.subagentFallback`, set only where request-prepare's fallback moves the route), and requests
  classified as remote. Locality uses the observed connection at the listener and recognized forwarding headers
  (`src/lib/request-peer-scope.ts`, recorded per HTTP request and per WebSocket). Declared `dashboardTrustedProxy`
  peers are treated as remote on the public listener only. A loopback relay that carries no recognized forwarding
  headers can appear local. For refused turns,
  `src/server/responses/agy-acp-preflight.ts` answers those with a 403 before sidecars run, and `runTurn` repeats the
  check before any probe or spawn. Chat preserves both ACP refusal codes. Direct unattended
  Compact turns are refused before reasoning retention can write an archive. In a combo, the
  preflight refusal excludes the candidate without treating it as an attempted send.
  The interactive-only and local-only request refusals in this entry are defaults that the
  [delegation opt-in](#antigravity-acp-delegation-opt-in) lifts. The selector checks and load repairs above apply in both modes.
  Each `session/prompt` reserves and reports one physical inference send from
  the shared request budget, including a retried turn. Model selection is phase-aware and fails closed when the selected Gemini or Claude model is not
  confirmed against the current complete selector, including after a reply that reuses an opaque model ID.
  Explicit disallowed or contradictory model-family evidence in the model ID or label invalidates the selection. The adapter checks the model and thinking level again after processing all complete frames in the current stdout batch and before spending the dispatch permit.
  Selection rejects duplicate setting IDs, oversized snapshots and nested groups. The adapter ignores updates
  until it has a session ID and accepts updates only for that session. Permission requests are answered `cancelled`; if a refused non-client permission request causes the prompt to end with `end_turn` and neither assistant text nor a captured client tool call, the adapter fails closed with `agy_acp_cancelled` instead of completing empty.
  Caller-advertised tools use the capture-only CodeBuddy MCP helper, sorted canonically by tool name so reordered caller catalogs keep the staged catalog, system instruction, and live-child key byte-identical across turns. Each leg captures the first matching call and any
  sibling calls from the same model step received before the prompt reply (or, on the cancel path, before the 3-second
  cancel wait expires), emitting them in order once the cancelled prompt replies (or after child cleanup on the cold path);
  calls that agy reports as failed or cancelled before OpenCodex cancels the prompt are not emitted, and if the first call
  fails the next surviving sibling becomes the first. The host executes them under its own tool permissions.
  Staged tool schemas fill missing array items at schema positions while preserving literal values and caller definitions; the resulting catalog is revalidated before writing.
  Both argument aliases are limited to depth 64, 10,000 JSON values, and 2 MiB of serialized UTF-8.
  A frame handling error fails the current turn through the usual child cleanup.
  Updates are tracked by call ID so a same-batch failure or non-permission cancellation drops a pending call.
  With automatic tool choice, a catalog over the 128-tool bridge cap is reduced to Codex code mode's `exec` (plus
  `wait`) when it has exactly one bare freeform `exec` whose description advertises `ALL_TOOLS` and no bare shell
  bridge (`src/adapters/agy-acp/client-tools.ts`); every other oversized automatic catalog, and a `required` choice,
  fails with a fixed actionable `agy_acp_tool_catalog` 400. Named and allowed-tools choices keep the bridge's own cap
  and its generic catalog-preparation error.
  `src/adapters/agy-acp/images.ts` fits retained images to the ACP caps before the prompt is built: images that
  already fit stay byte-identical; oversized ones are re-encoded with the shared image codec behind the normalizer's
  pre-decode guards (never its shared emitted-position store), the oldest are demoted until the total fits, and a valid
  image that still cannot fit becomes a text note. An image that needs fitting but cannot be decoded safely leaves the
  request unchanged, so the existing cap error applies. A prompt admits at most 100 image parts before parsing or codec
  work, aggregate accounting is incremental, and one request shares a fixed codec-work budget across its delta and a
  possible full replay. A retained session fits its delta first; full history is fitted only if resume actually falls
  back to `session/new`. Pending full-replay fitting is cancelled when its continuation settles, including while it
  waits for a shared codec slot. An in-flight codec attempt may finish, then fitting stops before another quality
  or tier attempt. Session keys keep using the raw request.
  Inline user and tool-result images require ACP image capability and enforce per-image and aggregate
  encoded byte limits before sending `session/prompt`. System and client-tool instructions travel on
  `session/new` when the server advertises either `sessionCapabilities.systemPrompt` or
  `_meta.antigravity.systemPrompt.append`. Text replay under pressure bounds total prompt text
  (including any fallback tool-instruction prefix) to 180,000 UTF-8 bytes without splitting surrogate
  pairs, keeps the latest substantive user request (skipping pure Codex metadata envelopes and empty
  user turns for anchor selection, falling back to the last nonblank user message—including a
  metadata envelope—when no substantive user message exists), preceding proposal and paired tool result,
  reports bounded byte, block-count, image-count and latest-user-preservation facts with the `full-replay` or
  `resume-delta` mode as `prompt-delivery` on every translated prompt, reports pre-clip `ingressBytes` alongside
  post-clip budget stats as `prompt-budget` on debug clipping diagnostics, and fills older turns
  contiguously from newest backwards without leaving orphan tool calls.
  Every nonblank user block newer than the latest substantive request also stays a priority block even when it looks
  like a metadata envelope, because text alone cannot prove provenance (a real request may consist solely of a supported
  tag); only the substantive request receives the latest-request allowance, so a very long tag-only request can still be
  clipped. Byte counts measure flattened prompt text with image placeholders; image payloads travel as separate blocks
  under their own caps.
  Unusable config options received while idle or during cancellation prevent live reuse; the next turn cold-resumes with fresh options.
  Selection errors use fixed text. Answer and reasoning
  deltas each pass through a bounded streaming redactor for minted OpenCodex credentials, Bearer values,
  OAuth token fields, and token-shaped JWT and API-key strings. Long values stay masked across frames.
  For quoted JSON OAuth fields, `src/adapters/agy-acp/output-redaction.ts` recognizes JSON whitespace on both sides
  of the colon across frames. It retains an unfinished separator up to the lookahead limit, then releases the
  whitespace and keeps the next value masked even if the colon is missing. Scanning resumes after the value.
  The redactor publishes safe prefixes on each update and reports buffered activity to the streaming
  watchdog. It preserves ACP arrival order across channels. If an uncertain suffix holds up a full queue,
  it masks that suffix and continues scanning for its continuation in the original channel. Protocol errors may include a numeric
  code. `src/adapters/agy-acp/env.ts` keeps `agy --version` strictly offline while forwarding proxy
  and CA trust variables (`HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY`/`NO_PROXY` and `SSL_CERT_FILE`/`SSL_CERT_DIR`/`AGY_CA_CERT`/`NODE_EXTRA_CA_CERTS`)
  — or the provider row's `proxy`/`noProxy` override — to networked `agy acp` subprocesses with loopback bypass and fixed-text refusal on malformed proxy settings. Probe and turn workspaces are created under the
  system temporary directory outside the OpenCodex home. Windows requires a private NTFS ACL before either
  child can start. Retained workspaces can accumulate when cleanup repeatedly cannot be confirmed.
  A confirmed spawn failure without an assigned PID leaves no process to reap. Deferred startup errors
  are handled even if the child has no pipes. The adapter parses a final stdout reply without a trailing newline and fails an unanswered turn at EOF.
  The probe and turn workspaces start empty when created, and a turn workspace may persist across matched follow-ups of the same session. A turn with caller tools stages a private catalog in its temp directory and captures both direct `mcp_opencodex_*` calls and lazy `call_mcp_tool` envelopes scoped to the `opencodex` server.
  Before a retained workspace is removed or handed to a new child, cleanup waits for the previous child's process tree exit to be confirmed; when it cannot be confirmed, the workspace is retained.
  On POSIX, workspace removal follows confirmed leader exit and a group check returning ESRCH after SIGKILL or
  ESRCH. Descendants that deliberately leave the process group are outside that check. Removing the workspace
  exposes no pre-existing user files. Windows requires successful
  tree taskkill and leader closure. An inconclusive cleanup retains the workspace and logs a fixed warning.
  An inconclusive cleanup fails the turn, except that an existing dispatch refusal keeps its original error.
  If directory removal fails after reaping, cleanup reports a fixed error and keeps its ACL bookkeeping.
  A completed Windows version probe can supply its version when the exited leader prevents taskkill from confirming
  cleanup. A POSIX probe requires group cleanup confirmation before supplying a version.
  `mapAcpUsage` and `mapAcpUsageUpdate` in `src/adapters/agy-acp/acp.ts` map ACP prompt usage (`inputTokens`, `outputTokens`, `cachedReadTokens`, `cachedWriteTokens`, `thoughtTokens`) and mid-turn `usage_update` snapshots (`used`/`usage`) onto `OcxUsage`, folding Antigravity CLI's exclusive `inputTokens` with `cachedReadTokens` and `cachedWriteTokens` into the canonical inclusive `OcxUsage.inputTokens` contract so tool-use turns keep mid-turn context counts, final prompt replies supersede provisional updates, and downstream cache-hit, cost, and Responses accounting stay aligned. `src/adapters/agy-acp/transcript-usage.ts` then raises only the terminal `contextTotalTokens` checkpoint to an estimate of the whole client request (plus this turn's output) when a resumed or clipped ACP session reports less; `inputTokens` and cache counters stay the CLI's own, so request logs, cost and quota are unchanged. An automatic compaction refusal (not delegated) names `/compact` and `compactionRouting` with `"auto"` in its `triggers` instead of the API-key advice.
  Headless browser-unavailable authentication failures map to the fixed login-required response; child error text is discarded. `src/adapters/agy-acp/recovery.ts` classifies mid-turn RPC errors (and error/fatal stderr lines via `src/adapters/agy-acp/stderr.ts`) without exposing child text: transient gRPC/HTTP2/transport drops fail retryably without retaining the wedged child; RPC quota exhaustion maps to fixed HTTP 429 `agy_acp_quota_exhausted` carrying only a strictly validated RFC 3339 reset timestamp when present; corrupted thinking/thought signatures retire the poisoned session ID in a bounded FIFO registry so subsequent turns open `session/new` instead of looping on `session/resume`. `src/adapters/agy-acp/idle-resume.ts` tracks cleanly idle-reclaimed live sessions (`LIVE_TTL_MS` or `MAX_LIVE` eviction) in a bounded in-memory registry so a cold `session/resume` suppresses `agy`'s false `"stopped due to server restart"` notice and prepends a neutral one-shot clarification on that resumed turn only without masking crashes or forced stops. A bounded stderr line scanner detects known harness failures without exposing child output, fails the turn and retires the child; an idle failure forces a cold resume. Prompt errors, timeouts and caller cancellation do not retain the affected child. Caller cancellation waits up to 1.5 seconds for prompt settlement before forced process-tree cleanup. Tracked child process trees also have a synchronous best-effort force-kill fallback (`src/adapters/agy-acp/shutdown.ts`): it is the `agy-acp-sessions` async cleanup's incomplete handler and a process-exit handler, never ahead of that cleanup. A tracked id is forgotten when its leader exits or its reap is confirmed, so the fallback never signals a group or PID number the system could have recycled.
  The terminal event is published after cleanup settles. Coverage:
  `tests/adapters/agy-acp-adapter.test.ts`, `tests/adapters/agy-acp-protocol.test.ts`,
  `tests/adapters/agy-acp-policy.test.ts`, `tests/adapters/agy-acp-builtin-permission.test.ts`,
  `tests/adapters/agy-acp-recovery.test.ts`, `tests/adapters/agy-acp-idle-resume.test.ts`,
  `tests/config/agy-acp-config.test.ts`,
  `tests/server/server-agy-acp.test.ts` covers all three HTTP surfaces and frame-local automatic compaction.
  Explicit local task delegation (`src/agy-delegation/`, `ocx agy-task`) reuses the leaf binary, env, process, redaction, and ACP framing modules separately from `adapter.ts` and leaves these provider routing restrictions unchanged; see [Explicit Antigravity Task Delegation](../agy-delegation.md).
- `devin` is direct for a related reason. It streams Cognition's
  `ApiServerService/GetChatMessage` over Connect-RPC from `runTurn` with hand-written protobuf
  framing, so like Cursor it never travels the `buildRequest`/`parseStream` path. Login is
  import-first: the installed CLI's own `credentials.toml` holds an ordinary
  `devin-session-token`, the same credential `RegisterUser` mints for a browser sign-in, so
  `devin` imports that token when one exists and falls back to the Auth0 browser flow when it
  does not. `devin-cli` survives only as a deprecated alias — `ocx login devin-cli` routes to
  `devin`, and a startup merge migration rewrites any saved row still keyed under the old
  provider id, so the registry carries one Devin provider, not two.
  Its `GetChatMessage` inference POSTs pass through the provider executor and shared send budget.
  The adapter allows no reset wait; the shared helper retains bounded replays for opted-in callers.
  Catalog and JWT RPCs remain adapter support traffic rather than inference sends.
  `AdapterFactoryContext.providerId` still tells the shared adapter which configured row it is
  serving: the Cognition tenant is recorded on the credential, not in the registry, so the
  adapter has to know the row before it can resolve a host. That adapter advertises bare local
  tool names to Cognition, so `runTurn` also owns a request-scoped return map from each unique
  bare name to the canonical Codex namespace identity. Unknown names remain subject to the shared
  undeclared-tool guard; duplicate bare names fail before dispatch rather than selecting a request
  tool by declaration order. Canonical identities are registered in that map as well, because the
  adapter accepts them on return. One tool's canonical identity can be another tool's advertised
  local name, and resolving that name to either owner would dispatch the call to a tool the caller
  may not have named, so it is treated as ambiguous and fails before dispatch too.
  Assistant reasoning replay likewise follows the Cognition wire shape. One history prompt carries
  a single thinking/signature pair, so every block with text is replayed at #11 and #12 is attached
  only when the text being replayed is the text that signature attests — the single-block case.
  Several independently signed blocks send the joined chain unsigned rather than pairing one
  block's attestation with another block's words, and rather than dropping reasoning the turn
  produced to keep a pair. A signature-only block carries encrypted thinking that is not replayed,
  so it contributes neither the text nor the signature. The signature is replayed only when the
  source envelope actually carried one: the serialized reasoning item the Responses parser parks
  on unsigned thinking parts is provider state, not an attestation, and
  `isProviderIssuedThinkingSignature` in `src/responses/reasoning-envelope.ts` denies that one
  shape beside the code that writes it. It is a deny-list rather than a guess at what an opaque
  token looks like; the stricter base64 allow-list in `src/adapters/anthropic.ts` is a fact about
  Anthropic's wire and is not assumed of Cognition's.

  There is no second Devin transport. An Agent Client Protocol adapter that spawned a local
  `devin acp` child once existed under the `devin-cli` adapter id and was removed: the CLI's
  credential turned out to be the ordinary cloud token, so the child process bought nothing that
  importing the token did not, and it cost a placeholder `buildRequest`, a disabled
  `parseStream`, an identity-only `baseUrl`, and a subprocess running in the operator's tree.
  The merge migration rewrites the canonical `devin-cli` provider id. A custom-named row that
  still names the retired adapter is left on that unknown id so requests fail closed until the
  operator explicitly selects `devin` and configures Devin authentication.

  Before spending a chat roundtrip the adapter runs a catalog pre-flight:
  `src/adapters/devin/cloud-direct/catalog.ts` fetches `GetCascadeModelConfigs` and preserves
  `ClientModelConfig` field #4 as the per-account disabled gate, field #18 as the per-account
  context window, and field #5 as an optional `supportsImages` tri-state — a present value
  asserts image support or its absence, while an omitted field stays unknown (the #1796
  precedent). `src/adapters/devin/live-models.ts` collapses that tri-state across the
  rows each base model's collapsed UID gathers — the EFFORT_TOKENS suffixes, tier rows
  like `-1m` included: unmeasured rows abstain, unanimous measured rows advertise
  `["text"]` or `["text", "image"]`, and measured disagreement stays unadvertised.
  The degraded static roster includes `grok-4-7` with its catalog-measured ladder but
  omits `grok-4-6` until a Devin-specific ladder is measured; live discovery can still
  return 4.6 for an account that offers it.

  At dispatch the adapter reads the same per-account/host cache once more for the
  exact selected wire UID and forwards `completionOpts.maxInputTokens`: the smallest
  of that row's field #18 window and any valid configured model/provider input
  hints, so `CompletionConfiguration` field #3 no longer serializes the encoder's
  128000 fallback. Smaller operator hints cap live evidence and never enlarge it;
  with no evidence the adapter hint is omitted and the encoder still serializes
  its own 128000 fallback for field #3. Connect trailer diagnostics expose only an
  allowlisted error code, hexadecimal trace id and typed `retryAfterSeconds`, optionally rendered as
  generated `retry after ~Ns` wording; the shared retry-delay parser accepts that generated
  approximation marker and preserves the same lower-bound delay when the diagnostic returns as an
  outer error message. Each bounded replay evaluates its own typed delay or compatible message, so
  a later refusal may change between the raw reset sentence and the generated diagnostic without
  losing the next wait. Raw text stays internal because it can reflect credentials. Investigation and limits:
  `devlog/_fin/260917_devin_input_ceiling/000_review.md`.

The registry records those relationships with `contractParent`. A parent relationship does **not** mean the registry recursively constructs a parent adapter and injects it into the child. Azure and MiMo keep owning their existing internal composition. This avoids making production constructors depend on test/conformance needs and keeps this authority refactor behavior-neutral.

Behavior that belongs to a wire asks the registry for the adapter's resolved wire (`effectiveAdapterContract()`, or `resolvedAdapterWire()` in `src/responses/continuation-ownership.ts`) instead of comparing adapter names, so a wrapper inherits it by declaring its parent. Responses opaque-blob recovery is one such consumer: Azure recovers from another provider's reasoning state because `azure-openai` declares `contractParent: "openai-responses"` (#5583).

Codex Spark retirement removes model-specific exceptions from the Responses adapter, without
changing contract inheritance or generic Responses Lite handling; see
[Responses transport](../transports/responses.md#responses-httpsse).

## Antigravity ACP delegation opt-in

The published Node launcher (`bin/ocx.mjs`) passes a literal 1 only for the parent's explicit opt-in
and reserves the variable with 0 otherwise. Other project settings still load normally in Bun.
Direct Bun and standalone launches use the same rule. When Bun sees a 1, `src/adapters/agy-acp/delegation.ts`
checks that single value in the OS environment. If the check fails, delegation stays off.
`src/cli/agy-delegation-env.ts` pins the result before detached starts and restarts inherit the environment.

Setting `OCX_AGY_ACP_DELEGATION=1` at process startup (`AGY_ACP_DELEGATION` re-exported by `src/adapters/agy-acp/acp.ts`, read
once at module load and imported by `src/adapters/agy-acp/policy.ts`) makes `agyAcpPolicyRefusal` return no refusal,
which lifts both the interactive-only and local-only refusals for every request that authentication and admission
accept and whose route resolves to this provider. Direct and hub-linked subagent turns that select the provider can
therefore reach it. Because those turns can arrive without a client tool catalog, the adapter passes the flag to
`sessionNewFrame` and `sessionResumeFrame`, which then disable the `AGY_CLIENT_TOOL_DISABLED_BUILTINS` set on
every routed-provider session, so no turn inherits the CLI profile's local actions. Explicit `agy-task` delegation
(`src/agy-delegation/runner.ts`) builds its own frame without the flag and keeps the CLI's tools. The opt-in adds no selector. Config rules do not change:
`src/config/schema/agy-acp-references.ts` still refuses the provider as a direct combo target, combo `decisionModel`
and unattended selector, disk loads still repair those selectors, and salvage still drops a hand-edited combo that
names it. An unqualified model ID or an existing redirect that already resolves to the provider can still reach it.
Provider field checks, authentication, admission and quotas are unchanged. Every admitted client can then use the
quota on the selected Google account, so the opt-in is for one user's own clients. The flag lives in the process
environment, so opting out takes a stop and a fresh start without it. Saved config needs no change. Unset, or with any
other value, the policy is the default described above.

## Wrapper-cycle and runtime validation policy

`effectiveAdapterContract()` follows `contractParent` links at runtime with a visited set. Unknown parents and cycles fail closed. This is intentionally runtime validation: registry/config values can originate in persisted files written by older or hand-edited installations, so compile-time typing alone is not an adequate boundary.

## Extension policy

Adding a production adapter requires:

1. one `ADAPTER_REGISTRY` entry with its factory;
2. either a direct `wire` + mutation contract or an explicit `contractParent`;
3. provider/model adapter ids that point only at registered ids;
4. registry-derived conformance coverage in the follow-up conformance layer.

Do not add a second switch/list of adapter factories in request routing. Focused tests may construct a concrete adapter directly when they are testing that adapter itself; cross-adapter production routing should use registry authority.

## Scope boundary

This decision does not change routed `apply_patch` behavior, Cursor structured-edit conversion, Azure/MiMo request construction, or provider wire selection. Those behaviors remain owned by their existing modules and focused tests. The registry exposes the universe and semantic relationships; the next stack layer consumes that metadata for generic conformance.

Registry selection neither derives nor consumes Google's endpoint-scoped
[tool-schema loss report](../providers/google.md#google-tool-schema-loss-reporting). That report is
owned by the selected adapter's final compiler and cannot affect adapter selection.

The shared Responses path follows the [bounded multipart recovery contract](../subagents.md#multipart-encrypted-task-recovery); credential admission and retry policy remain unchanged.

## Empty assistant history

`src/adapters/openai-chat/messages.ts` omits an assistant turn whose joined text is empty and
that carries neither tool calls nor serialized reasoning while earlier tool calls still await
their results, so the empty turn cannot split a call from its result. Outside that window, a
standalone answer made of explicit blank text parts keeps `content: ""`, because dropping it
would put two user turns next to each other on chat templates that require strict alternation.
A message with no text parts at all (`content: ""` or `[]` on input) is still omitted, as it
was before. Whitespace and nonempty answer text stay byte-exact; tool-call and reasoning-only
continuations keep their existing content shape.

On native Responses, `src/adapters/openai-responses/empty-assistant.ts` removes only explicit
content-empty assistant message items sent to `api.kimi.com/coding/v1/responses`. Refusals,
nonempty annotations, unknown parts/fields, reasoning and tools are retained. A same-input `item_reference` keeps its target message, even
when empty, so filtering cannot create a dangling reference. Independent
reasoning/call/result items, caller-owned raw history and other destinations are unchanged.
`tests/adapters/openai/openai-empty-assistant-history.test.ts` covers both final wires.

## Moonshot `$ref`-with-siblings normalization

Moonshot/Kimi enforce the draft-07 reading where `$ref` must stand alone and 400 the whole
request when a node carries both. Codex's own deferred tool catalog emits exactly that shape,
so the schema is not something a user can fix from configuration (issue #2673).

> Decision record: [ADR-0093](../decisions/ADR-0093-moonshot-ref-with-siblings-normalization.md)

Usage consumers preserve positive incomplete-history metadata as specified in [usage accounting](../dashboard-and-usage.md#usage-accounting); readable totals are not represented as a complete ledger. Upstream API-key usage follows the [physical-attempt account attribution contract](../dashboard-and-usage.md#upstream-key-account-attribution), independently of subscription quota observations.

Connected CLI usage follows the [client-scoped hub usage contract](../dashboard-and-usage.md#usage-accounting); local management and account data remain separate.

Remote Workspace uses a separate, explicitly enabled server surface with structural WebSocket callbacks and awaited per-server cleanup; [its contract](../remote-workspace.md) owns that integration.

Listener startup diagnostics follow [the runtime lifecycle contract](../runtime.md#lifecycle); malformed optional listener blocks follow [config loading](../config.md#config-surface).
## Translated Anthropic OAuth instructions

Translated Anthropic OAuth requests preserve caller instructions in top-level `system` by default.
Only operator configuration `providers.<name>.anthropicOAuthUserInstructions: true` moves
caller-authored instructions into the first user turn and gives them user-role priority. The adapter adds an
initial user turn for assistant-leading histories and preserves tool call and result adjacency.
`src/adapters/anthropic.ts` keeps the compatibility identity, tool contract, checkpoint continuation
guidance, and system prompts on proxy-originated turns in `system`. In
`src/server/responses/request-prepare.ts`, trusted handler options identify JEV decision turns and
Chat self-fetches (Advisor, routed vision and role sizing). Chat validates the existing process
capability and live registration before setting those options. Request JSON and the vision
recursion header carry no provenance. With prompt caching enabled, the relocated caller prefix
receives an explicit breakpoint. The option applies only to translated OAuth requests.
`tests/adapters/anthropic/anthropic-oauth-caller-system-shape.test.ts` covers default and opt-in
request shapes. `tests/adapters/anthropic/anthropic-oauth-internal-system-wire.test.ts` covers
proxy-originated wire placement and caller-supplied provenance lookalikes.

## Truncated tool finalization

The bridge keeps an open function, custom, or tool-search call incomplete when an adapter ends with a recognized truncated stop reason. Streaming emits no argument/input completion frame for that open call, and buffered JSON applies the same status. A call already closed by its own tool-call end retains its completed state. The response remains incomplete, partial output is preserved, and truncated compaction never replaces history.

A provider web search still in flight at that truncated terminal is finalized as `failed`, the same status it already receives from the error and explicit-incomplete terminals. It never returned results, so reporting it as `completed` would leave the client showing a finished search for a turn the provider cut short.

`src/adapters/anthropic.ts` maps a `refusal` or `content_filter` stop reason to an explicit `incomplete` adapter event with `reason: "content_filter"` and `retryable: false` instead of `done` with that stopReason (#4312). A `done` with that stopReason would reach the client as an incomplete with no verdict at all. `src/adapters/kiro/stream.ts` emits the same event for a `CONTENT_FILTERED` or `GUARDRAIL_INTERVENED` stop. `src/adapters/agy-acp/adapter.ts` emits it for an ACP `refusal`, and `src/adapters/agy-acp/quota-banner.ts` intercepts a standalone leading `⚠` quota-exhaustion banner returned on `end_turn` (with no thinking or tool calls) and maps it to a fixed HTTP 429 `agy_acp_quota_exhausted` `rate_limit_error` without echoing child-authored text. The verdict alone does not stop Codex, which retries every `response.incomplete`; the Responses bridge turns the Anthropic, Kiro and ACP event into a terminal `response.failed` for a Responses client ([Adapter-to-Responses bridge](../transports/responses.md#adapter-to-responses-bridge)). Partial output, tool-call integrity, and usage are preserved; `max_tokens` remains a `done` so a legitimate truncation can continue.

The translated Anthropic stream ends at `message_stop` after emitting its existing terminal
classification and usage. The parser does not inspect later records in that response body;
pre-terminal named pings, data-only pings and SSE comments remain heartbeats. Iterator closure
releases decoder reservations, attempts reader cancellation and unlocking on a best-effort basis,
and closes any remaining tool-call budget entry. A never-settling cancellation can delay direct-parser
cleanup. `src/web-search/progress-stream.ts` continues to reject post-terminal adapter events.
Buffered Anthropic `parseResponse` also fails closed on any 2xx error envelope (`type: "error"`, `error`, or `last_error`) by emitting a terminal `error` event mirroring the streaming `error` frame rather than falling through to an empty `done`. In `src/adapters/zed.ts`, `zedEventStream` appends a synthetic provider terminal payload on `stream_ended`, `completed`, or `[DONE]` only when no provider-matched non-empty native terminal event was already forwarded, preserving native `length`, `content_filter`, and `MAX_TOKENS` finish reasons for last-wins delegate parsers; clean EOF closes cleanly when such a native terminal was already forwarded and fails closed otherwise.

Chat helper admission in `src/server/responses/core.ts` follows the
[deferred stored-main contract](../providers/openai-tiers.md): only a needed Direct OpenAI helper
claims stored main, after terminal vision, routed vision and search exclusions.

The management quota DTO keeps Combo editing aligned with scoped inference evidence;
see [Combo editor routing quota](../dashboard-and-usage.md#combo-editor-routing-quota).

Codex pool settings and their consumers follow the [reset-first ordering contract](../providers/openai-accounts.md#reset-first-account-ordering), including independent-quota fallback and preserved affinity.

Canonical Spark Lite metadata follows the final serialized model and surviving nonempty Lite tool catalog; see [Responses transport](../transports/responses.md).

Optional Codex transport-hint suppression is scoped to canonical Responses client output;
its defaults and exclusions are owned by [Responses transport](../transports/responses.md).

Adapter events distinguish raw reasoning content from summary-channel thinking; CCA Gemini classification is request-local. See [Google provenance](../providers/google.md).

Claude replay carries [Go conversation affinity](../data-planes/inbound-compat.md#claude-affinity-at-final-go-dispatch)
privately to final dispatch; preliminary route selection does not inject Go-only headers.

Native Chat applies qualifying effort ceilings independently of model pins; pin selection precedes the cap and only pins or cap rewrites enter wire mapping. The [catalog effort contract](../catalog.md#ultra-reasoning-level) records the V1/compaction exemptions and caller-preservation boundary.

Pool quota producers and account commands follow the [bounded raw-observation contract](../providers/openai-accounts.md#bounded-pool-quota-observations), separate from the latest display snapshot and capacity estimates.

Account quota surfaces use [safe probe diagnostics](../transports/inventory.md#account-quota-failure-diagnostics) separately from quota validity, credential health and routing authority.

Combo child requests normalize effort and thinking controls against the selected target while retaining reasoning summaries; strict unknown targets preserve caller controls. The [Responses transport owner](../transports/responses.md) documents this boundary. Translated and native Chat builders share explicit gateway-object and tool-bearing effort-omission policy after provider resolution; native Chat otherwise preserves caller controls and removes effort for an explicit empty declaration or no-reasoning model. The [canonical Mistral wire policy](../providers/mistral-chat.md) additionally clamps native effort to the declared model ladder.

Live sideband admission and its bounded upstream handshake follow the [runtime contract](../runtime.md#live-sideband-handshake); the ordinary Responses WebSocket exchange remains separate.

Translated Chat request construction uses the [inline-image budget](../transports/streaming-health.md#translated-chat-inline-image-budget); the shared normalizer counts retained bytes even when a wire-specific drop callback keeps the image attached, rejects inputs above the safe decoded-pixel ceiling, caps native decode work process-wide, and stops queued work when the request is cancelled.

The [explicit model-capability contract](../config.md#explicit-per-model-capability-declarations) preserves operator declarations through provider storage and catalog capture; it does not infer upstream capability or change this surface's routing behavior.

Provider-scoped approval reviewer settings are projected by the [catalog owner](../catalog.md#provider-scoped-approval-reviewer); this surface retains its existing routing, transport and account-selection behavior.

## SWE-2 model effort selection

`src/adapters/devin.ts` resolves an explicit SWE-2 reasoning effort to the native
medium/high/max UID before accepting a suffix already present in the model id.
The merged `devin` provider uses this resolver for every account, whichever login
path minted the credential. Omitted effort preserves an explicit
variant; unrelated model families retain their existing suffix precedence.


## Untranslated input media

`src/responses/input-media.ts` inspects actual content blocks and typed tool-output arrays
without parsing text or function arguments, resolving file IDs, or fetching URLs. It returns only
an input-kind name, never client content. For the Chat audio path it calls the same
`audioContentFromRaw` predicate as the parser to decide whether an inline attachment has a
lossless carrier; the payload is not returned, logged, or included in an error.

Inline WAV/MP3 audio is supported only on the effective `openai-chat` wire, in user message
content and tool output. `src/responses/audio.ts` accepts a data URL, or raw base64 with an
explicit `wav`/`mp3` format, and produces an `OcxAudioContent` part. The parser in
`src/responses/parser-content.ts` preserves that part, and
`src/adapters/openai-chat/messages.ts` emits it as an `input_audio` content part. A tool-result
audio part cannot ride the text-only `role:"tool"` message; the adapter promotes it into a
follow-up user message after the paired tool results, including audio from orphan tool results.

The effective `anthropic` wire cannot carry audio, but `input_audio` in tool output is not refused
there. The client replays that output on every later turn, so a refusal would lock the whole
conversation. The parser's text marker is sent instead, and `src/adapters/anthropic-wire.ts` adds
that an inline clip was not delivered. Audio in user content is still refused on this wire.

Apart from that marker, remote audio, unsupported formats, the
top-level `audio` spelling, developer audio, and audio in system or assistant content are
refused. Native Responses, including both Azure aliases, forwards the original body; native Chat
keeps its existing wire; the separate Chat-to-Responses projection still rejects audio/file
parts, as described in the inbound compatibility contract.

A document that carries its own base64 bytes is the other lossless carrier, and only in user or
developer message content: `src/responses/inline-document.ts` decodes it into the
`OcxDocumentContent` part, which the Anthropic, OpenAI Chat and Gemini wires emit as a native
document, file part and `inline_data` respectively. Every other position — tool output, system
and assistant content — is still refused, because those converters reduce their content to text
and exempting them would restore the silent drop the scanner exists to prevent. The scanner and
the decoder share one predicate so a request cannot be exempted here and reduced to a marker
there.

Video is the one kind whose carrier depends on the model. `src/adapters/video-input-carrier.ts`
checks the normalized request's `video` parts (`src/responses/video-input.ts`) after the typed
scan, which refuses an `input_video` block outside user or developer content because no
converter there builds a part.

OpenAI video understanding (#9564) has no translated carrier on any wire: the typed scan classifies an `input_video_reference` part and the `video_metadata_call`, `video_read_call` and matching `*_output` items as video, including inside `agent_message` content and shell outputs whose unknown parts the parser would drop, so every translated adapter refuses them with `unsupported_input_modality`, while native Responses passthrough forwards them and the hosted `video_read` declaration verbatim from the raw body (deniable per provider through `unsupportedHostedTools`; the two call types keep their ids under `store: false`). A `video_read` declaration is a nameless hosted tool for the undeclared-tool guard, and either video call satisfies a combo `tool_choice: "required"` contract.

Every inline video goes through one decoder, `parseMediaDataUrl` in `src/lib/media-data-url.ts`,
called as `parseInlineVideo` with the `MAX_INLINE_VIDEO_BYTES` (50 MiB decoded) cap. It accepts
exactly `data:<type>/<subtype>[;<attribute>=<value>]...;base64,<payload>` with canonical standard
base64 (length a multiple of four, at most two trailing `=`, zero unused bits), which is the set
of payloads that decode and re-encode to themselves; the size verdict comes from the payload
length before any scan, and nothing is decoded on the request path. Input admission charges its
`decodedBytes` (for a URL it refuses, a conservative upper bound: native Responses passthrough
skips the guard and forwards the original body), the guard refuses on its refusal, both Chat conversions (`chatBodyVideoRefusal`)
refuse before they build or serialize anything, and the Gemini `inline_data` and translated-Chat
`video_url` builders send its `mime` and canonical `base64`. Rounds 4–6 of the review on #9131
each found a different consumer reading a data URL its own way; `tests/lib/media-data-url.test.ts`
holds the decoder to a strict decode-and-re-encode oracle and `tests/adapters/video-input-guard.test.ts`
checks every consumer against the decoder over seeded mutations.

The `google` wire carries decoded-valid inline video and the YouTube and Files API URIs that
`src/adapters/google-video-uri.ts` allowlists; any other remote URL is refused. The translated Chat
builder (`provider.adapter === "openai-chat"`, not merely the inherited wire) emits the Chat
`video_url` part only in user messages and only for a model whose `modelCapabilities`,
`modelInputModalities` or provider `inputModalities` declares `video`; absent evidence is a
refusal. Every other wire refuses. The exempt Responses wire and native Chat forward the original
body. Each refusal is fixed vocabulary and names no URL or byte. A builder-path video refusal throws
`UnsupportedInputModalityError`, which `adapterBuildRefusal` in
`src/server/responses/passthrough-build-error.ts` answers as 400 `unsupported_input_modality` (the
code `runTurn` emits, and a combo hop code); audio, file and declaration refusals keep the generic
builder 400. Both Chat conversions also refuse a `video_url` outside user content (the typed scan
reads the Chat spelling too); the Chat handler applies `chatBodyVideoRefusal` before the
Cursor/Kiro usage estimate serializes the messages, and its routing catch returns that refusal
before the protocol check. Those Chat refusals are `ChatUnsupportedInputModalityError` and reach
the client as 400 `unsupported_input_modality` too. The builder refusal is not marked
non-replayable: nothing was sent, and the marker would stop the combo loop before it reads the hop
code (`tests/responses/responses-combo-video-hop.test.ts`). The Gemini and Chat builders no longer
write a video text marker.

`src/adapters/input-media-guard.ts` guards adapters created by the registry after effective
wire selection. It enables the audio exemption only for `openai-chat`. A translated
`buildRequest` refuses unsupported inputs through the existing 400 error path; `runTurn` emits
one nonretryable `unsupported_input_modality` error without starting its underlying transport.
`localTerminal` declines a success shortcut for such a request, letting the guarded builder
return the error instead. The original raw body stays unchanged, including when another final
adapter is selected after a failed attempt.

The effective Responses wire, including both Azure aliases, is excluded: it forwards the
original body and leaves native media acceptance to its upstream. This exception does not
claim that every Responses model supports every attachment. Native Chat also keeps its
existing wire; only an actual Chat-to-Responses projection rejects audio/file blocks before
losing them. Legacy function-result images fail explicitly because that projection does not
implement legacy call/result pairing. Modern tool-image carriers are unchanged.

`src/server/responses/input-admission.ts` charges supported inline audio by decoded payload
size at a conservative 256-bytes-per-token proxy. That is an admission estimate, not an
upstream token formula; base64 inflation is not charged, and the scanner and guard never log
the payload. The combo checks charge tool-result audio for an `anthropic` wire as its text marker,
because that adapter does not send the clip.

`tests/adapters/openai/openai-chat-audio.test.ts` covers user and tool-result audio mapping;
`tests/adapters/video-input-guard.test.ts` covers each video carrier and refusal through registered
adapters. `tests/adapters/adapter-input-media-guard.test.ts` covers hook ordering, refusal positions and
raw passthrough; `tests/responses/chat-media-translation.test.ts` reaches the real HTTP
translation boundary and verifies that supported audio is forwarded while unsupported media
sends no upstream request; `tests/server/input-admission.test.ts` covers decoded-byte charging.
Canonical Responses identity sanitation and narrowly scoped pre-output combo recovery follow [request-local target compatibility](../runtime.md#request-local-target-compatibility); other adapter contracts remain unchanged.

Shared response-log retention and native SSE inspection pacing follow the [bounded inspection contract](../transports/byte-accounting.md#response-log-inspection); other subsystem behavior remains unchanged.

Native steering retains fixed phase deadlines and reconciled replay output; see the [steering stability contract](../transports/streaming-health.md#steering-deadlines-and-replay-completeness).

Native steering generation overrides, explicit public-API eligibility and the consent-gated wire probe follow the [shared control contract](../transports/streaming-health.md#steering-settings-public-api-and-diagnostic-probe); this owner does not change routing or execute diagnostic tools.

Unicode pattern normalization uses [copy-on-write traversal](../transports/byte-accounting.md#unicode-pattern-normalization) while preserving the existing schema and wire semantics.

Dashboard Fast-row persistence and client refresh follow the [Fast selector rows setting contract](../gui-and-management-api.md#fast-selector-rows-setting).

## Devin image boundary

The registered Devin implementation in `src/adapters/devin.ts` maps data URLs to its native image field. Its textual fallback accepts only bounded HTTPS references and emits a fixed-size omission marker for unsupported or oversized values.

A [compaction routing override](../transports/responses-failover.md#compaction-routing-overrides) selects its target before adapter resolution and uses the existing registry factory.

## Devin consecutive tool results

`mapOcxMessagesToDevin` in `src/adapters/devin.ts` combines only consecutive original-message
tool results with the same call ID into one history prompt. Chunks retain arrival order, image
parts and each in-band error marker; any failed chunk sets the combined prompt's error flag.
Any intervening message, including one omitted by mapping, or a different call ID ends the run,
so later results keep their chronological slots. The parsed request remains unchanged. Structured
parts append to mapper-owned arrays; text-only runs join once at their boundary or first
structured transition. Accumulation does not re-copy its growing prefix. The signed send reuses
the initially mapped history; signature-withheld retries still build their separate variant.
This is linear accumulation, not a global request-memory or execution-time bound.
`tests/providers/devin-chat-wire-fixes.test.ts` covers these boundaries and protobuf fields #7,
#9 and #10. This normalization addresses duplicate consecutive tool prompts, not every
upstream `invalid_argument`.

`src/adapters/unique-tool-call-ids.ts` forwards optional per-exchange stream context while
retaining tool-call ID reminting; [completed tool blocks](../providers/completed-tool-blocks.md)
require that context independently of request construction.

## Microsoft 365 Copilot

The `m365-copilot` registry factory in `src/adapters/registry.ts` inherits the Chat tool-lowering contract while `src/adapters/m365-copilot.ts` owns a native ChatHub `runTurn`. The Microsoft transport, account-bound sessions and managed-browser OAuth are described in [the provider contract](../providers/m365-copilot.md). No second adapter factory inventory is introduced.

## Google retry lease ordering

`createAdapterPhysicalSend` reserves dispatch budget before its optional
`beforePacing` callback, acquires a provider slot afterwards, and preserves the
existing post-admission `beforeDispatch` callback. Google retries cancel the
previous response body before abort-aware backoff in `beforePacing`; neither
the previous response lease nor the next lease is held during backoff. Budget
refusal preserves the previous response for the caller, including Retry-After.
Cancellation releases internally owned pending responses; a returned response
is no longer owned by the retry loop. No account, model, deadline, retry budget
or concurrency limit changes. The saturated five-response regression is in
`tests/adapters/google/google-retry-held-lease.test.ts`.
