# Codex (App Server) Provider

`src/adapters/codex-app-server/` drives the official `codex app-server` JSON-RPC stdio transport as a
completely separate provider (`codex-app-server`) from `OpenAI (Codex OAuth)` (`openai-codex`). It
never reads, mutates, or falls back into `~/.codex` or OpenCodex's `openai-codex` OAuth pool store.

## Multi-`CODEX_HOME` Profile Isolation

- `src/adapters/codex-app-server/profiles.ts` stores isolated named profiles under
  `<configDir>/codex-app-server-profiles/<name>` using strict lowercase slugs (`^[a-z][a-z0-9-]{0,31}$`)
  with `"default"` reserved so a named profile never aliases `~/.codex`.
- Every profile directory and root rejects symbolic links, enforces private ownership and `0o700`
  permissions on POSIX (or private NTFS ACL hardening via `hardenSecretDirAsync` on Windows), and
  refuses any path that overlaps default `~/.codex` or a configured host `CODEX_HOME`.
- Explicit manual profile selection is stored atomically (`0o600` under `withConfigMutationLockSync`)
  in `<configDir>/codex-app-server-selected-profile`. Removing an active profile clears its selection
  before detaching and deleting the directory.
- Codex owns `<profile>/auth.json`. `readProfileAuthKind` inspects it read-only to classify
  `"siwc"` (Sign in with ChatGPT), `"api_key"`, `"none"`, or `"unknown"` and never writes it.
- `buildCodexAppServerEnv` builds an allowlisted child environment, validates optional `proxy` /
  `noProxy` via `resolveProviderEgress`, strips host credentials and proxy-loop variables
  (`OPENAI_*`, `CODEX_*`, `ANTHROPIC_*`, `GEMINI_*`, `XAI_*`, `MISTRAL_*`, `OPENCODEX_*`, `OCX_*`,
  and `*API_KEY` / `*TOKEN` / `*SECRET` / `*PASSWORD` / `*CREDENTIALS?`), sets `OCX_SHIM_BYPASS=1` so
  an installed OpenCodex `codex` shim never injects proxy tokens, and pins `CODEX_HOME` and
  `CODEX_SQLITE_HOME` last to the isolated profile directory.

## D8 SIWC No-Account-Rotation Guard

- `src/adapters/codex-app-server/policy.ts` enforces the D8 no-account-rotation rule on SIWC
  accounts (and fails closed on `"unknown"` or `"none"` auth kinds): only `selectionMode: "manual"`
  with a single explicit named profile is permitted. Automated preflight checks the selected profile's auth kind.
  Dispatch repeats the policy check against the pinned home immediately before spawn.
  An unreadable selection stays protected. A combo cannot fall back to the OAuth pool even with API-key auth.
- Automatic cycling (`auto_rotate`, `pool_failover`, `round_robin`, `least_used`), multi-candidate
  profile lists, quota/rate-limit/error failover triggers, and fallback into the separate
  `openai-codex` OAuth pool are refused before process spawn with a non-retryable `403`
  (`codex_app_server_siwc_rotation_blocked`).

## Official 0-Turn Quota Probe

- `src/adapters/codex-app-server/usage.ts` executes a 0-turn probe (`initialize` -> `initialized` ->
  `account/read` -> `account/rateLimits/read`, never `thread/start` or `turn/start`) against the
  isolated profile `CODEX_HOME`, folds `limitId`-matched `account/rateLimits/updated` notifications
  via `mergeRateLimitsUpdate` (secondary limits upsert only `customWindows` and never overwrite the
  primary limit; absent windows are never zero-filled), and normalizes into the unified 5-hour /
  weekly / monthly / status shape (`status: "ok" | "needs_login" | "unavailable"` plus a display-only
  `ProviderQuota` via `markDisplayOnlyQuota`).
- Measured `0%` windows are preserved; null, NaN, or out-of-range percentages fail closed; short
  windows (`<= 24h`) are never misfiled as weekly, and windows `> 14d` map to monthly. Signed-in
  `apiKey` profiles return `status: "unavailable"` with `failureCode: "unsupported_auth_mode"` rather
  than `needs_login`.

## Native Turn Input, Options and Limits

`src/adapters/codex-app-server/input.ts` builds the chronological `UserInput[]` and the options of
`turn/start`. `buildCodexTurnPlan` checks the whole request before a child process starts. Two later
checks need the running child: the selected model's input support and the exact frame size. Every
refusal uses fixed wording that names no path, URL or payload.

| Input | Sent as | Limit |
| --- | --- | --- |
| Text from every role | `{ type: "text" }`, adjacent text joined, role labels kept for a conversation | [Model-dependent replay budget](grok-acp.md#shared-acp-core-srcadaptersacp-core) |
| Image in a user message or matched tool result | `{ type: "image", url }` with an inline `data:` URL and an `auto`, `high` or `original` `detail` | PNG, JPEG, WebP or GIF by magic bytes matching the declared type, 3 MiB decoded each, 16 per turn |
| Audio in a user message | `{ type: "audio", url }` with an inline `data:` URL | WAV or MP3, 4 MiB decoded each |
| All media of the turn | | 5 MiB decoded |

- The adapter prioritizes the latest request, recent tool batch and early skill or playbook reads.
  It keeps tool calls and their results together. An oversized current text message is cut on a character
  boundary. Media in discarded history consumes no budget. The shared image codec fits oversized retained
  screenshots before the adapter enforces the decoded byte limits.
- Refused with 400 `unsupported_input_modality`: SVG and mismatched image types, remote or
  file-backed images, media outside user messages or Codex function results, tool-output audio, local paths, skills,
  mentions, video and documents. `src/adapters/codex-app-server/raw-media.ts` reads the original Chat
  or Responses body, because the parsers drop some of these blocks before the adapter sees them.
- The CLI accepts media its model cannot read and replaces it with a text note. A turn with media
  therefore reads `model/list` after the child starts and before `thread/start`, and is refused with 400
  `unsupported_input_modality` when the model's `inputModalities` lack it. A listed model without declared
  modalities accepts no media. The CLI treats an unlisted model as reading images and not audio, and so
  does this check, also when the CLI has no `model/list` method. Pages are read until the model is found.
  A malformed page, or a further page after four without the model, ends the turn with 502.
- The CLI replaces an image with `detail: "low"` in the same way, so that hint is left out and the image
  is sent at the default detail.
- Client functions require [isolated tool custody](#isolated-tool-custody). A compaction summary and
  `tool_choice: "none"` omit the catalog.
- `outputSchema` carries a `json_schema` text format, `serviceTierForTurn` carries `flex`,
  `default` or `priority` (also for `fast`, a name the CLI ignores), and `summary` is `none` when the caller hides reasoning summaries. Other
  tiers and `json_object` have no counterpart and are not sent. `src/providers/fastwire.ts` lets a caller's
  tier reach this adapter without advertising a Fast lane.
- One JSONL frame holds at most `MAX_APP_SERVER_FRAME_BYTES` (8 MiB, newline included), the limit
  `src/adapters/codex-app-server/client.ts` enforces on write. The thread id is only known after `thread/start`,
  so the size is checked twice. Before the spawn, the frame is measured with a 512-byte placeholder id
  and must leave a 64 KiB margin. After `thread/start`, the exact line is measured with the real id
  before anything is written. Either refusal is a 400, and the second also removes the child and its
  workspace.
- An app-server that rejects `turn/start` with `-32602` or `-32600` while media or options (the
  reasoning effort included) were sent is a 400 (`unsupported_input_modality` or `unsupported_capability`). One that exits before any output is a
  502 naming the exit code. Output that arrives before the `turn/start` result is held until the turn is
  accepted, up to 1,024 events or 1,048,576 characters, and more is a 502. None of these is retried,
  and the turn is never resent without the input or option.
- `src/server/responses/codex-app-server-refusal.ts` preserves the status of proxy-authored input,
  profile, authentication, rate limit, availability and protocol failures. Context overflow returns 400
  and a missing model returns 404. The adapter prefers cumulative token usage across tool steps.
  For an error
  after dispatch, it depends on whether the response is already committed. A streaming response is
  committed with 200 when the turn is accepted, or after 30 seconds without acceptance. Before that
  point the code's status is the response status, and later the error arrives in-stream. A buffered
  request answers with the status whenever no output came before the error.
- The registry declares `text` and `image` input, so images skip the vision description step. Audio
  depends on the model, so it is accepted and not advertised.

## Isolated Tool Custody

`src/adapters/codex-app-server/dynamic-tools.ts` admits plain client functions with automatic choice
and a live `_acpResumeOwner` from `src/server/responses/replay-owner.ts`. The binding includes its key,
the selected profile and its launch auth kind (D8), model, system prompt digest and tool catalog digest. The owner
signal cancels the turn on revocation or connection close. Missing ownership, unsupported declarations
and absent or false isolation confirmation produce 400 `unsupported_capability`. The experimental
`thread/start` carries `dynamicTools`, `isolatedDynamicTools: true`, both instruction fields and
`environments: []`. The launch overrides disable freeform patching and retain thread lockdown. The adapter emits a heartbeat every 15 seconds during a long turn.

`src/adapters/codex-app-server/parked-turn.ts` serializes events for each accepted turn. A request
must match the thread and turn, carry a nonempty call id, name a declared non-reserved function and
have at most 256 KiB of JSON arguments. The client sees only `ocx_cas_` plus 16 random bytes in hex.
The store reserves one of 16 slots before the first call reaches a client. A promoted batch inherits
that slot through delivery. Aborting, closing or continuing without another batch releases the slot.
`src/server/responses/codex-tool-delivery.ts` checks the translated call ids and confirms normal body
EOF before the batch becomes claimable and the 150-second park begins. Cancellation before delivery interrupts the turn.

Early tool requests wait for the accepted turn identity. Only the exact set of outstanding results can
claim a parked turn once. Text-only developer reminders can accompany the results. A continuation can omit
history or replay the original user and developer messages. Mixing new messages with current
results returns 400 without claiming the batch or starting another child. An ordinary terminal
waits for outstanding calls even if it shares their stdout chunk. A transport failure immediately
retires the turn and releases its slot. Declined calls return empty `contentItems` and `success: false`.

A consumed result can precede a new user message without an intervening assistant reply. For a new
developer-only turn, a complete echoed batch and a changed note must match a successful completion
under the same owner. The process keeps digests of up to 1,024 completed batches per owner lifetime.
The store
identifies outstanding results by call ID. A fresh turn validates replayed Codex function images
as native image input under the usual type, size, count and model limits. A resume sends only
the current results to the child. For an image result the parked child reads `model/list`
while the response holds exclusive custody, using the same modality rules as initial input. The park deadline stays active and the
dispatcher checks ownership and the batch again after lookup or cancellation. An unsupported image
returns 400 `unsupported_input_modality` without consuming the batch. A lookup timeout, protocol
failure or client disconnect interrupts the matching turn and releases its slot. The request settles
after process and workspace cleanup. A stale lookup cannot retire a promoted batch.

The original RPCs receive `inputText` and validated inline `inputImage` parts. Each write must
finish before the resume commits. Up to 32 late calls wait separately and take
priority over a buffered terminal. Text and reasoning retain their order relative to those calls,
bounded to 1,024 events and 1,048,576 code units. Each promoted batch goes through delivery and parking again.
Otherwise the resume streams the remaining output. A failed write, overflow, timeout, cancellation
or shutdown interrupts the turn, reaps its process tree and removes its workspace.

## Process Bridge, Tool Lockdown, and Teardown

- `src/adapters/codex-app-server/binary.ts` resolves an absolute `OPENCODEX_CODEX_APP_SERVER_BIN`
  override (refusing relative paths fail-closed), then `codex` on `PATH`, then standard POSIX
  install locations. It verifies the resolved target is an executable regular file while preserving
  the original absolute path so multi-command launchers (`codex -> vp`) retain their command name.
- `src/adapters/codex-app-server/protocol.ts` handles `codex app-server` JSONL framing (accepting
  both omitted `jsonrpc` and `"2.0"`, correlating request IDs by type + value), bounds
  line/total output sizes, passes `approvalPolicy: "untrusted"`, `sandbox: "read-only"`,
  `CODEX_APP_SERVER_LOCKDOWN_CONFIG`, explicit per-server `mcp_servers.<name>.enabled=false` entries,
  and explicit per-skill `skills.config` disables to `thread/start`, and immediately declines any
  server-initiated approval or unhandled tool request and cancels `mcpServer/elicitation/request`. A completed
  `agentMessage` item supplies the answer text only when no delta arrived for it, and commentary items
  never do.
- `src/adapters/codex-app-server/workspace.ts` and `src/adapters/codex-app-server/client.ts` spawn
  `codex` with `CODEX_APP_SERVER_ARGS` (forcing `model_provider="openai"` and disabling shell,
  unified_exec, view_image, multi_agent, apps, plugins, browser_use, computer_use, image_generation,
  sleep_tool, and web_search) in a private workspace outside the OpenCodex home. Before `thread/start`,
  `src/adapters/codex-app-server/adapter.ts` enumerates configured MCP servers (`config/read`) and
  discovered host/profile skills (`method: "skills/list"`) and refuses the turn fail-closed if either
  read fails. Active clients and PIDs stay tracked until process-tree reap finishes so concurrent
  `runOptionalShutdownHooks` awaits full teardown, and spawns during/after shutdown are refused.
- On Windows `codex` is usually the `codex.cmd` of npm, started as described under
  [Windows batch launchers](../home-lease.md#windows-batch-launchers). `close()` kills the process tree before it ends
  the input there. Codex exits at the end of its input, and `taskkill` can only confirm the tree of a live leader.
- `src/adapters/codex-app-server/adapter.ts` exposes the `runTurn`-only `codex-app-server`
  `ProviderAdapter`, reserves physical sends against `IncomingMeta.sendBudget`, propagates
  `beforePhysicalSend` exceptions directly, maps `TurnError` failures to fixed non-retryable proxy
  messages, and guarantees cleanup.

## Production Wiring, D18 Optional Labels, and Management Routes

- Registered as a first-class separate preset (`data/providers/registry.v1.json`) and live adapter (`src/adapters/registry.ts`),
  excluded from API-key pools (`src/providers/account-pool/unified-pool-contract.ts`) and HTTP
  `/models` probing (`src/codex/catalog/provider-models.ts`, `src/server/management/provider-routes.ts`).
- `src/config/schema/codex-app-server-references.ts` and `src/server/responses/vibe-acp-preflight.ts`
  enforce D8 at config validation and turn preflight: `codex-app-server` rows accept no API key,
  key pool, or `codexAccountMode`, cannot appear in failover combos or unattended selectors, and
  emit a non-replayable `403` (`codex_app_server_siwc_rotation_blocked`) if invoked from a combo,
  routing profile, or subagent fallback.
- `src/adapters/acp-core/profile-metadata.ts` persists optional D18 display labels and observed
  `account/read` email/plan metadata in an atomic `0o600` JSON file under `configDir` without
  touching `<codexHome>/auth.json`, purging metadata automatically when a profile is removed.
- `src/server/management/codex-app-server-routes.ts` (mounted lazily in `src/server/management-api.ts`
  and declared in `src/server/management/route-registry.ts`) serves loopback-only
  `GET /api/codex-app-server/accounts`, `POST /api/codex-app-server/accounts` (add/use/label/remove
  with D8 SIWC no-rotation `403` enforcement), and `GET /api/codex-app-server/quota` (0-turn
  `account/read` + `account/rateLimits/read` probe that persists observed email/plan metadata and
  projects email through `projectEmail`). `add` also answers `created` with the `CODEX_HOME=... codex login`
  command of the new profile, because only the server knows its directory.
- `ocx account codex-app-server` (`src/cli/account-acp-profiles.ts`) drives all three routes. It offers no
  rotation or failover action: `use` takes one name and always sends `selectionMode: "manual"`.

Tests: tests/adapters/codex-app-server-profiles.test.ts,
tests/adapters/codex-app-server-usage.test.ts,
tests/adapters/codex-app-server-adapter.test.ts,
tests/adapters/codex-app-server-native-inputs.test.ts,
tests/adapters/codex-app-server-dynamic-tools.test.ts, and
tests/adapters/codex-app-server-wiring.test.ts.
