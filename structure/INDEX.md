# opencodex Structure Index

This folder is the maintainer source of truth for the current system shape. Public user workflows
belong in `docs-site/`. Development work is recorded in `devlog/` units — `_plan/` while open,
`_fin/` once closed.

Generated from `structure/manifest.json` and the doc files it lists by `bun run structure:index`. Do not edit by hand; `bun run structure:check` fails when this file and the manifest disagree. The rules for
changing anything in this folder are in [`AGENTS.md`](AGENTS.md).

## Reading order

### Tier 1 — Foundation

What opencodex is, what it owns on disk, and the invariants nothing may break.

| Doc | Scope |
| --- | --- |
| [`overview.md`](overview.md) | Product boundary, local state ownership, and the non-negotiable invariants index. |
| [`runtime.md`](runtime.md) | Entrypoints, process lifecycle, CLI surface, and the Remote Hub, sideband, and request-compatibility contracts on that path. |
| [`routing-policy.md`](routing-policy.md) | Frozen ResolvedModelPolicy attached to each route, the virtual model identity transition, the hard denylist, blockedModelRedirects and alias resolution. |

### Tier 2 — Configuration and catalog

Persisted config, the Codex home it writes into, and the model catalog it publishes.

| Doc | Scope |
| --- | --- |
| [`config.md`](config.md) | Persisted config schema, both injection forms, provider validation, and restore. |
| [`state-formats.md`](state-formats.md) | The table of on-disk stores with format, kind and rollback rule, state-manifest.json, the update contract in the npm package, and the registry check. |
| [`codex-provider-routing.md`](codex-provider-routing.md) | Explicit provider-ID routing consent, URL-only publication and recovery. |
| [`codex-home.md`](codex-home.md) | CODEX_HOME resolution, the files opencodex manages there, and Codex-home diagnostics. |
| [`codex-prompts.md`](codex-prompts.md) | Prompt-layer repair, base import previews and bounded text-probe sources. |
| [`codex-cli-update.md`](codex-cli-update.md) | Content-bound planning and explicit POSIX/Windows x64 apply with isolated npm, artifact validation, installation leases and readback. |
| [`catalog.md`](catalog.md) | Shared Codex catalog assembly, account namespaces, pool rotation, and effort ladders. |
| [`catalog-vendor-context.md`](catalog-vendor-context.md) | Bundled model-ID window fallback, ambiguity handling, and inferred-capacity provenance. |
| [`catalog-effort-clamp.md`](catalog-effort-clamp.md) | Persisted effort-clamp observation identity and idempotent sync notices; Claude Code Persistent selection and instruction texts. |
| [`catalog-routed-ownership.md`](catalog-routed-ownership.md) | Generated routed-row ownership signals and combo catalog description overrides. |
| [`catalog-routed-defaults.md`](catalog-routed-defaults.md) | Config-first routed-row instruction and verbosity defaults, their validation, capture and precedence. |
| [`subagents.md`](subagents.md) | Multi-agent surface mode and subagent roster ordering. |
| [`subagent-capacity.md`](subagent-capacity.md) | Surface mode, hybrid global flag, concurrent child limits and canonical Codex setting ownership. |
| [`advisor.md`](advisor.md) | The optional expert consultation sidecar: manual/preflight/adaptive policies, evidence, durable task allowance, metadata activity, and loopback routing. |
| [`config-proxy.md`](config-proxy.md) | Global proxy activation, start flags, and credential-safe CLI output. |
| [`account-auto-pause.md`](account-auto-pause.md) | Opt-in permanent account refusal classification, credential fences, durable pause metadata, bounded recovery and resume. |

### Tier 3 — Data planes and transports

The wire surfaces a client actually talks to.

| Doc | Scope |
| --- | --- |
| [`transports/compaction-protection.md`](transports/compaction-protection.md) | Opt-in outbound history budgeting and bounded rapid-compaction protection without editing canonical replay. |
| [`transports/timeouts.md`](transports/timeouts.md) | Local header and JSON body deadlines, cancellation and optional OpenCode timeout export. |
| [`remote-messaging.md`](remote-messaging.md) | Explicit peer enrollment, connection-bound capabilities, bounded foreground SSH ownership and queued remote replies. |
| [`local-messaging.md`](local-messaging.md) | Loaded-session Unix messaging and opt-in stored-queue MCP tools, explicit final-turn reads, receipts and owned helper bounds. |
| [`transports/byte-accounting.md`](transports/byte-accounting.md) | Request-copy and stream-buffer byte accounting shared by parsing, SSE rewriting, the adapters, and the translator budget, plus durable spill admission. |
| [`transports/request-container-budget.md`](transports/request-container-budget.md) | The shared limit on JSON objects and arrays of large client requests in progress, its owner, release and refusal. |
| [`transports/settled-request-reclaim.md`](transports/settled-request-reclaim.md) | The collection that runs once finished turns carried enough request body, even while other turns are active, and the request copies a running turn still holds. |
| [`transports/anthropic-thinking-recovery.md`](transports/anthropic-thinking-recovery.md) | One-shot exact signature-binding recovery before output, and successful-retry memo boundaries. |
| [`transports/response-turn-membership.md`](transports/response-turn-membership.md) | Embedding-owned signing material, dedicated authenticated caller/own-thread scope and pre-parser structural normalization. |
| [`transports/response-citations.md`](transports/response-citations.md) | OpenAI-operated outbound citation repair and generated JSON/SSE annotation titles. |
| [`transports/max-output-completion.md`](transports/max-output-completion.md) | Default-off translated Responses text-only token-limit completion and exclusions. |
| [`transports/responses.md`](transports/responses.md) | The Responses HTTP/SSE endpoint, dispatch, credential and upload boundaries, and core module ownership. |
| [`transports/responses-state-persistence.md`](transports/responses-state-persistence.md) | Global memory-only persistence mode and incremental continuation state persistence. |
| [`transports/native-reasoning-retention.md`](transports/native-reasoning-retention.md) | Optional native reasoning ciphertext forwarding on model/account switches, configuration and management controls; the empty reasoning run limit on translated Messages. |
| [`transports/responses-citations.md`](transports/responses-citations.md) | Destination-gated citation repair for ordinary Responses and every native compact send. |
| [`transports/responses-wire-shapes.md`](transports/responses-wire-shapes.md) | Mixed-wire model defaults, xAI agent-message continuation, declared-tool membership, and passthrough SSE stream shapes. |
| [`transports/responses-failover.md`](transports/responses-failover.md) | Upstream reset retry, the ambiguous-resend gate, combo failover and commit boundaries, compaction routing, and output headroom. |
| [`transports/responses-combo-boundaries.md`](transports/responses-combo-boundaries.md) | Combo preflight output commitment, turn lease lifetime, and bounded hop warnings. Reasoning-effort diagnostic limits for repair and fallback. Original client labels on terminal envelopes and failed-turn request identities. |
| [`transports/policy-fallback.md`](transports/policy-fallback.md) | Original policy authorization, concrete candidate retries and physical destination deduplication. |
| [`transports/responses-spend.md`](transports/responses-spend.md) | Credential-hop and durable spend reservations, and what a spent budget tells the client. |
| [`transports/streaming-health.md`](transports/streaming-health.md) | Heartbeat and stall deadlines, plus the opt-in WebSocket transport. |
| [`transports/inventory.md`](transports/inventory.md) | The per-provider transport table and diagnostic outbound safety. |
| [`data-planes/images.md`](data-planes/images.md) | Standalone image generation/edit relay and local hosted Responses image display. |
| [`data-planes/embeddings.md`](data-planes/embeddings.md) | OpenAI-compatible POST /v1/embeddings, embeddingModels, and chat exclusion. |
| [`data-planes/search.md`](data-planes/search.md) | Hosted search relay and exact account selectors. |
| [`data-planes/inbound-compat.md`](data-planes/inbound-compat.md) | Chat Completions inbound, Anthropic-shaped clients, and JSON-upstream streaming clients. |
| [`data-planes/claude-tool-loading.md`](data-planes/claude-tool-loading.md) | Physical-adapter tool-loading projections (Responses additional_tools and the Chat use_loaded_tool dispatcher with its response rewrite), preserved catalogs, fallback exclusions and opt-in prerequisites. |
| [`data-planes/gemini-native.md`](data-planes/gemini-native.md) | Opt-in source-preserving Gemini requests over Antigravity OAuth within the shared Gemini ingress. |
| [`data-planes/ollama-inbound.md`](data-planes/ollama-inbound.md) | Ollama-shaped version/tags/show/chat/generate routes translated onto Chat Completions, their admission, native error shape and final request-log ownership. |
| [`data-planes/gemini-inbound.md`](data-planes/gemini-inbound.md) | Gemini-shaped models/generateContent/streamGenerateContent and Interactions API routes translated onto Chat Completions, the x-goog-api-key and ?key= credential move, the native error shape, SSE and JSON-array streaming, the Interactions SSE vocabulary, and the Chat bridge shared with the Ollama inbound. |
| [`data-planes/error-detail.md`](data-planes/error-detail.md) | Closed error codes, upstream condition classification, numeric quota reset, closed failure detail, service tier and model identity bounds on request-log rows; response metadata header normalization and the client Retry-After format. Chat client error envelopes, literal tables, proxy-authored message provenance, collector verdicts and internal evidence channels; fixed undeclared-tool refusals, producer-owned incomplete-event origins and constructor-bounded destination labels, branded original client selectors, bounded combo exclusions and fixed retry-evidence diagnostics. Original model labels on synthetic terminal envelopes and compact/Messages ingress handoffs. Messages error envelopes, construction-registered fixed local-refusal guidance, sliced outcome comparisons and baseline client recovery outcomes across special codes and catch returns, non-2xx passthrough envelopes and unchanged 2xx passthrough bodies and original collector evidence and error-event identity, overflow/native-stream golden parity and normalized Anthropic response headers with full-fraction reset dates and success media types. |
| [`data-planes/replay-refusals.md`](data-planes/replay-refusals.md) | Terminal replay verdicts, fixed HTTP and SSE projection, transport provenance, quota evidence and image-summary accounting across recovery boundaries. |
| [`data-planes/chat-reasoning-details.md`](data-planes/chat-reasoning-details.md) | The reasoning_details carrier that lets Chat Completions clients round-trip signed Anthropic thinking across tool steps (#7429), and the extra_content carrier for Gemini thought signatures on tool calls, including the native Chat decline for non-Google destinations. |
| [`data-planes/protocol-paths.md`](data-planes/protocol-paths.md) | Shared protocol vocabulary, declared feature dispositions, the ingress-by-upstream baseline, plan/trace shapes, and protocol settings. |
| [`providers/codex-installation-identity.md`](providers/codex-installation-identity.md) | Per-account Pool wire installation identity, private secret, existence gates and fail-closed delivery. |
| [`providers/codex-request-owned-affinity.md`](providers/codex-request-owned-affinity.md) | Opt-in conversation affinity for a caller's own ChatGPT bearer in Pool mode, honest selection-time affinity labels, and the persistence exclusion contract. |
| [`providers/native-main-login-retention.md`](providers/native-main-login-retention.md) | Retention of the last complete native-main login while Codex rewrites its login file, and the events that end it. |
| [`fallback-policy.md`](fallback-policy.md) | OCX-11 fallback off: what is a model or provider fallback (and what intra-pool rotation is not), scope precedence, the guarded hop sites, the fallback_refused and home_unreachable contracts, and the ocx.fallback/1 state. |
| [`remote-workspace.md`](remote-workspace.md) | Opt-in workspace identity, executor grants, runtime adapters, management and dashboard integration. |
| [`remote-link.md`](remote-link.md) | SSH machine linking, tunnel and link storage, pairing, and connected-client management relay. |
| [`transports/upload-reduction.md`](transports/upload-reduction.md) | Opt-in lossy historical image/tool slimming and acknowledged native WS input-prefix deltas. |
| [`ocx-wasm-bridge.md`](ocx-wasm-bridge.md) | Zero-I/O Rust core (ocx-protocol, quota parser, pool selector, circuit breaker, credential generation), JSON ABI, optional WASM/TS parity bridge, and shared answer vectors. |

### Tier 4 — Providers and adapters

Per-vendor contracts and the adapter authority that constructs them.

| Doc | Scope |
| --- | --- |
| [`quota-snapshots.md`](quota-snapshots.md) | Bounded write deferral and cancellation for Codex and provider account quota snapshots. |
| [`providers/generic-account-pool.md`](providers/generic-account-pool.md) | Unified multi-account pool contract, active-by-default pool.kernel strategies, circuit-breaker states, cross-provider routing health, and opt-in conversation ownership for generic OAuth and API-key pools. |
| [`providers/m365-copilot.md`](providers/m365-copilot.md) | Native ChatHub turns, managed browser OAuth, account model discovery, images and admission evidence. |
| [`providers/cursor-acp.md`](providers/cursor-acp.md) | Official cursor-agent ACP transport, Grok Build refusal, capture-only client tools, and prefix-guarded live session cache. |
| [`providers/grok-acp.md`](providers/grok-acp.md) | Shared ACP v1 framing/process/profile/session primitives, multi-profile Grok Build (ACP) adapter and quota probe, cursor-acp migration metadata, and standalone Legacy xAI Grok OAuth RFC 8628 device flow and billing credits probe. |
| [`providers/antigravity-acp.md`](providers/antigravity-acp.md) | Default-open use policy with the operator opt-out, permanently disabled CLI built-in tools, account quota from the CLI, account pool and same-turn failover. |
| [`providers/acp-parked-tools.md`](providers/acp-parked-tools.md) | Loopback HTTP MCP endpoint of the ACP core, waiting turns and their time limit, the parked turn pool, and the account switch rules. |
| [`providers/mistral-vibe-acp.md`](providers/mistral-vibe-acp.md) | Local vibe-acp transport, credential-free child environment, no API fallback, and the interactive-only use policy. |
| [`providers/codex-app-server.md`](providers/codex-app-server.md) | Separate codex app-server stdio adapter, multi-CODEX_HOME profile isolation, D8 SIWC no-rotation guard, and 0-turn account/rateLimits quota probe. |
| [`codex-reserve-capability.md`](codex-reserve-capability.md) | codexReserveEnabled, its one-time seed from codexDesktopAuthless, and the shared writer projection. |
| [`config-ownership.md`](config-ownership.md) | Owner marker, uninstall manifest, its cross-process lock, and the uninstall tombstone. |
| [`providers/anthropic-progress.md`](providers/anthropic-progress.md) | Opus 5.5 progress display, visible commentary, and exact signed-block replay. |
| [`providers/anthropic-per-message-effort.md`](providers/anthropic-per-message-effort.md) | Experimental default-off effort history that keeps the Anthropic prompt cache across mid-conversation effort changes. |
| [`providers/anthropic-account-thresholds.md`](providers/anthropic-account-thresholds.md) | Account-owned usage thresholds, inheritance, routing boundaries and durable policy changes. |
| [`providers/meta-muse.md`](providers/meta-muse.md) | CLI credential import, approval lifecycle, explicit recovery, account-free login diagnostics and the runtime plan-refusal classification. |
| [`providers/oauth-reconciliation.md`](providers/oauth-reconciliation.md) | Operator limits and per-model declarations across startup reconciliation and OAuth upsert. |
| [`providers/oauth-credential-siblings.md`](providers/oauth-credential-siblings.md) | Provider rows that sign in through another provider's login: one auth-store slot, owner-named refresh, sibling-only login publication and last-row credential release. |
| [`providers/antigravity-account-import.md`](providers/antigravity-account-import.md) | Cockpit Tools import schema, identity check, probe-gated project_id fallback and no-write failure paths. |
| [`providers/claude-cli-replay.md`](providers/claude-cli-replay.md) | Claude Code (SDK) stable replay, canonical tool schemas, capture-only client tool ownership, multi-account CLAUDE_CONFIG_DIR profiles, 0-turn quota probing, default-open delegation, and zero-output same-turn failover. |
| [`providers-and-adapters.md`](providers-and-adapters.md) | Provider and adapter selection, the adapter inventory, live model discovery, and the hosted-search continuation bridge. |
| [`providers/step-cli-transport.md`](providers/step-cli-transport.md) | StepCode as a Step Plan transport: its own framed stdio wire, one process per conversation, inline SDK tools instead of an MCP catalog, and the bounded tool-result window. |
| [`providers/opengateway.md`](providers/opengateway.md) | Preset discovery, paired Responses tool-result projection and bounded empty-completion recovery. |
| [`providers/zai-image-detail.md`](providers/zai-image-detail.md) | Exact-destination Responses projection that degrades unsupported original image detail to high for Z.AI. |
| [`providers/aimlapi.md`](providers/aimlapi.md) | Type-filtered Chat discovery, seeded models and attribution headers bound to the preset destination. |
| [`providers/jev-decision.md`](providers/jev-decision.md) | JEV Combo decision methods (TypeSafe, self-hosted System One rows, opencodex models), the decision request path, dashboard surfaces, and the content-free statistics projection. |
| [`providers/anthropic-output-caps.md`](providers/anthropic-output-caps.md) | Routed omitted-output caps for adapter:anthropic rows keyed by Claude model id, precedence and unknown-id fallback. |
| [`providers/anthropic-cache-lifecycle.md`](providers/anthropic-cache-lifecycle.md) | Default-off one-shot image-413 recovery and its physical credential, destination, and budget fences. |
| [`providers/anthropic-key-billing.md`](providers/anthropic-key-billing.md) | Exact billing refusal evidence, immutable physical credential ownership, pacing provenance and bounded pre-output key recovery. |
| [`providers/workbuddy.md`](providers/workbuddy.md) | Browser login, account-bound refresh and catalogs, fixed-origin Chat transport, tool continuity and display-only credit balances. |
| [`providers/dsh-account.md`](providers/dsh-account.md) | Explicit read-only DSH credential import, verified account identity, disabled refresh, pinned inference and probe destinations, and authoritative-empty quota. |
| [`providers/anthropic-account-pool.md`](providers/anthropic-account-pool.md) | Anthropic OAuth instances (primary and Pool 2), account pause, model routes, quota labels, and pool-bound helpers, quota, reset grants and management surfaces. |
| [`providers/oauth-code-display-login.md`](providers/oauth-code-display-login.md) | Headless code-display OAuth login: flow ownership, expiry, unsupported providers, single-operator store. |
| [`providers/openai-tiers.md`](providers/openai-tiers.md) | Pool/Direct account modes, API-key separation, and the public provider and quota contract. |
| [`providers/codex-pool-affinity.md`](providers/codex-pool-affinity.md) | Restart persistence of Codex pool pins and conversation-state issuers: store, fences, single-writer lease, fail-closed recovery. |
| [`providers/pool-credit-renewal.md`](providers/pool-credit-renewal.md) | Independent credit-evidence renewal for opted-in exhausted Codex pool accounts. |
| [`providers/openai-accounts.md`](providers/openai-accounts.md) | Migration and restore, wire identity, store concurrency, pool ordering and exclusions, quota observations, and account-bound retention. |
| [`providers/codex-round-robin-placement.md`](providers/codex-round-robin-placement.md) | Round-robin new-conversation placement preferring accounts under their effective auto-switch threshold, with all-over fallback and bound, failover and lineage boundaries. |
| [`providers/reset-near-weighted.md`](providers/reset-near-weighted.md) | Opt-in Codex and Anthropic placement weights, observation freshness, eligibility and affinity. |
| [`providers/openai-signed-in-preservation.md`](providers/openai-signed-in-preservation.md) | Opt-in effective priority bands that spend other pool accounts before the signed-in identity, its identity observation and management API. |
| [`providers/cursor.md`](providers/cursor.md) | Cursor native exec, parameterized models, checkpoints, and active-context usage. |
| [`providers/google.md`](providers/google.md) | Gemini thought-text, response parts, thought-signature replay, adjacency repair, and Google error classification. |
| [`providers/kiro.md`](providers/kiro.md) | Kiro parallel-tool hints, Responses text controls, structured-output emulation, and reasoning round-trip. |
| [`providers/xai-grok.md`](providers/xai-grok.md) | Grok Build contract parity and hardening. |
| [`providers/lm-studio-chat.md`](providers/lm-studio-chat.md) | Preset-scoped single-leading-system normalization, configuration and editor policy. |
| [`providers/mistral-chat.md`](providers/mistral-chat.md) | Canonical Mistral request-field projection, native effort clamping and typed-content normalization. |
| [`providers/chat-compat.md`](providers/chat-compat.md) | Cross-vendor Chat Completions behavior: reasoning, tool results, structured output, parallel tools. |
| [`providers/hosted-tool-denials.md`](providers/hosted-tool-denials.md) | Provider-declared Responses hosted-tool denials, unconditional and conditional on client tools, with their validation and save carry. |
| [`providers/completed-tool-blocks.md`](providers/completed-tool-blocks.md) | Explicit response-only block completion, ordered safe-call delivery and terminal ownership. |
| [`providers/mimo-bare-calls.md`](providers/mimo-bare-calls.md) | Standalone MiMo bare-block recovery into declared freeform calls, separate from identified-wrapper reconciliation. |
| [`providers/chat-required-tool-results.md`](providers/chat-required-tool-results.md) | Translated Chat terminal guard that fails a clean completion missing a mandatory client tool call. |
| [`adapters/registry.md`](adapters/registry.md) | The single adapter construction authority and contract inheritance. |
| [`adapters/compatibility-contracts.md`](adapters/compatibility-contracts.md) | Versioned provider compatibility claims and fixture-evidence boundaries. |
| [`adapters/compatibility-lab.md`](adapters/compatibility-lab.md) | Optional Lab evidence, automation, and its core-runtime isolation boundary. |
| [`agy-delegation.md`](agy-delegation.md) | Opt-in local task delegation over stdio MCP and ocx agy-task to agy acp --sandbox, separate from model routing. |
| [`data-planes/forced-tool-choice.md`](data-planes/forced-tool-choice.md) | Refusal, the auto setting and the OpenCode 1.x exception for Claude models that reject a forced tool_choice. |
| [`data-planes/policy-task-recovery.md`](data-planes/policy-task-recovery.md) | How a routing profile reads an encrypted agent task once per request and passes no ChatGPT login to its candidates. |

### Tier 5 — Surfaces and clients

The dashboard, the management API, and third-party client config ownership.

| Doc | Scope |
| --- | --- |
| [`cli-management.md`](cli-management.md) | Terminal help and capability metadata, management-client output and the generated operating reference. |
| [`gui-and-management-api.md`](gui-and-management-api.md) | Dashboard serving, authentication boundaries, /api/* ownership, and startup safety. |
| [`provider-completion-diagnostic.md`](provider-completion-diagnostic.md) | Explicit single-model completion test: consent, applicability gate, send-time authority fingerprint, bounded streaming and metadata comparison. |
| [`session-inspector.md`](session-inspector.md) | Opt-in local session prompt/context capture, wire-order parsing, cache breakpoint and prefix divergence analysis, and the Sessions dashboard tab. |
| [`dashboard-and-usage.md`](dashboard-and-usage.md) | Dashboard page contracts, usage accounting and request metrics, and per-surface management settings. |
| [`usage-ledger-storage.md`](usage-ledger-storage.md) | How usage.jsonl is stored: the single reader, compressed parts, crash safety, the size limit and the way back to one plain file. |
| [`request-history-index.md`](request-history-index.md) | The derived routing-history.sqlite projection: row storage, rebuilds, integrity checks and file removal. |
| [`usage-client-attribution.md`](usage-client-attribution.md) | Privacy-bounded client labels carried from request ingress into usage records. |
| [`api-key-policies.md`](api-key-policies.md) | Disabled and expired data-plane keys, per-key budgets enforced through the admission scope, the durable budget store and its history import, and the policy surfaces. |
| [`quota-pool.md`](quota-pool.md) | The passive GET /api/quota-pool read GOAT consumes (ocx.quota-pool/1): sources, window mapping, absent-not-zero, and the install identity behind homeId and accountRef. |
| [`unified-quota.md`](unified-quota.md) | The GET /api/unified-quotas projection (ocx.unified-quotas/1), server-side Meta Muse 429 observation, OpenAI API prepaid balance state, shared frontend quota model/clock/cadence, and unified component family. |
| [`pricing.md`](pricing.md) | User price policies, prompt-length rate selection, provider pricing registrations, automatic price catalog tiers, relay multiplier, credit-billing bounds and provenance, persistence and estimate cache invalidation. |
| [`clients/export-model-names.md`](clients/export-model-names.md) | Per-connection naming policy, router-proven aliases and passive export previews. |
| [`clients/omo-export-dialect.md`](clients/omo-export-dialect.md) | Opt-in Responses dialect for the managed Pi-based omo export and its refresh lifecycle. |
| [`clients/integrations.md`](clients/integrations.md) | Third-party client config ownership, snapshots, refresh, disable, and restore. |
| [`clients/integration-writer-lock.md`](clients/integration-writer-lock.md) | Cross-process lock on client configuration files: file format, holder identity, abandoned locks, takeover and lock order. |
| [`clients/integration-recovery.md`](clients/integration-recovery.md) | Interrupted client configuration changes: pending file format, settlement rules, entry points and the torn history row. |
| [`clients/orca.md`](clients/orca.md) | Dashboard-only Windows launch, process-scoped Codex routing and pooled usage display. |
| [`clients/codex-desktop.md`](clients/codex-desktop.md) | Windows package activation, restart context, and protected compatibility authority persistence. |
| [`clients/chatgpt-desktop.md`](clients/chatgpt-desktop.md) | Experimental macOS app-server stdout shim, opt-in launch, restore and failure boundaries. |
| [`clients/claude-desktop.md`](clients/claude-desktop.md) | Claude Desktop profile ownership and config-library resolution. |
| [`clients/claude-remote-1p.md`](clients/claude-remote-1p.md) | Headless Linux SSH desktop-entrypoint routing, Linked Child 1P intercept, ocx claude remote reverse SSH tunnels and provisioning, and unified 1P doctor diagnostics. |
| [`clients/connections.md`](clients/connections.md) | Read-only Connections view (desired, observed, owner, drift, restore preview) and the Claude Code first-party preview. |
| [`clients/claude-desktop-config-reads.md`](clients/claude-desktop-config-reads.md) | Verified regular-file reads of Claude Desktop config-library metadata, profiles and snapshots. |
| [`clients/claude-desktop-model-visibility.md`](clients/claude-desktop-model-visibility.md) | Per-client selection of the rows the Claude Desktop 3P model list carries. |
| [`clients/antigravity-gateway.md`](clients/antigravity-gateway.md) | One-click connect and disconnect of the Antigravity app and agy CLI to the OpenCodex gateway: files written, stash and restore, override precedence, refusal rules. |
| [`clients/hermes.md`](clients/hermes.md) | Hermes profile discovery, per-profile selection, ownership stores, and boundaries. |
| [`clients/qoder.md`](clients/qoder.md) | Qoder settings.json provider and custom-model ownership, export and loopback placeholder rules. |
| [`clients/client-support-matrix.md`](clients/client-support-matrix.md) | Generated client support page: registry sources, curated protocol and test claims, drift checks. |
| [`clients/t3code.md`](clients/t3code.md) | T3 Code settings.json Claude provider-instance ownership, proxy environment, custom models and loopback marker rules. |
| [`clients/github-copilot-app.md`](clients/github-copilot-app.md) | SQLite provider and model row ownership, catalog refresh, active sessions, and rollback. |
| [`clients/github-copilot.md`](clients/github-copilot.md) | GitHub Copilot CLI providers.json OpenAI-provider ownership, model rows and loopback placeholder rules. |
| [`companion.md`](companion.md) | Shared timeline filtering, usage/quotas, native and web tray title, and WidgetKit display contracts. |
| [`codex-account-controls.md`](codex-account-controls.md) | Account selection order, custom usage thresholds, and stable account-card editing. |
| [`telemetry.md`](telemetry.md) | Anonymous daily usage telemetry contract, consent state, install identity, ledger aggregation, scheduler, management API, CLI, and Cloudflare Worker collector. |

### Tier 6 — Operations and process

Background service, docs, release, and design discipline.

| Doc | Scope |
| --- | --- |
| [`desktop-shell.md`](desktop-shell.md) | Tauri desktop shell, proxy attachment and sidecar lifecycle, tray controls, bootstrap navigation, and desktop companion presence. |
| [`desktop-recovery.md`](desktop-recovery.md) | Native recovery intent, independently anchored executable and accepted-connection proof, cold-start decisions and installation scope. |
| [`desktop-terminal-command.md`](desktop-terminal-command.md) | Desktop-owned ocx command on PATH: record and journal, POSIX shim and shell blocks, Windows user Path, private-path ACL policy, and the local Terminal command page. |
| [`desktop-start-at-login.md`](desktop-start-at-login.md) | macOS tray Start at Login judgment shared with Startup safety, its parity fixture, click rules, and the guarded launch-origin migration. |
| [`ops/service-and-sidecars.md`](ops/service-and-sidecars.md) | Service install/repair, platform launchers, tray, and sidecar processes. |
| [`ops/desktop-supervision.md`](ops/desktop-supervision.md) | Durable Desktop ownership read, takeover-consent handling, live-supervision evidence, the Windows probe's trusted system-directory acquisition, and the supervision latch blocking contract consumed by service and update guards. |
| [`ops/service-logging.md`](ops/service-logging.md) | Service-only console timestamps and bounded copy-truncate log retention. Producer bounds for combo positions, target providers and effort diagnostics. |
| [`ops/service-health-recovery.md`](ops/service-health-recovery.md) | Opt-in sentinel that turns a hung but listening managed service proxy into an exit its manager restarts. |
| [`ops/windows-checked-stop.md`](ops/windows-checked-stop.md) | Windows process evidence, the wrapper binding rule, the checked manager stop and port confirmation, and their wiring into every Windows stop path (ocx stop, uninstall, /api/stop, service commands, install/switch, updater). |
| [`ops/update-supervised-recovery.md`](ops/update-supervised-recovery.md) | Manager-first recovery after a failed post-update service refresh, and the non-zero unsupervised fallback. |
| [`ops/plugins.md`](ops/plugins.md) | Plugin loading from OPENCODEX_HOME/plugins and the upstream rewrite slot plugins attach to. |
| [`ops/docs-and-release.md`](ops/docs-and-release.md) | Docs site, workflow map, branch policy, release flow, and cross-platform CI. |
| [`ops/windows-code-signing.md`](ops/windows-code-signing.md) | SignPath Authenticode signing in the release legs and the per-release signing statement in the release body. |
| [`design-methodology.md`](design-methodology.md) | Stage ordering for new GUI, CLI, and user-facing surfaces. |
| [`ops/cross-platform-ci.md`](ops/cross-platform-ci.md) | Test lanes, platform coverage, aggregate gating, and release CI proof. |
| [`ops/test-sandbox-cleanup.md`](ops/test-sandbox-cleanup.md) | Test-runner home, case-scoped lifecycle teardown, and Bun test lock generation ownership. |
| [`ops/release-home-fixtures.md`](ops/release-home-fixtures.md) | Homes written by published releases for update tests: capture safety, manifest, and content rules. |

## Which doc describes which source

A source area can be described by more than one doc, because these docs are organised by topic and
`src/` is organised by module. Changing an area requires review of every listed document. Edit only the documents whose local explanation changes; named cross-cutting authorities and dependents are listed below.

| Source path | Described by |
| --- | --- |
| `.github/` | [`ops/docs-and-release.md`](ops/docs-and-release.md)<br>[`ops/windows-code-signing.md`](ops/windows-code-signing.md) |
| `app/` | [`overview.md`](overview.md)<br>[`companion.md`](companion.md) |
| `bin/` | [`runtime.md`](runtime.md)<br>[`codex-cli-update.md`](codex-cli-update.md)<br>[`ops/desktop-supervision.md`](ops/desktop-supervision.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md) |
| `desktop/` | [`companion.md`](companion.md)<br>[`desktop-shell.md`](desktop-shell.md) |
| `desktop/src-tauri/src/` | [`desktop-recovery.md`](desktop-recovery.md)<br>[`desktop-terminal-command.md`](desktop-terminal-command.md)<br>[`desktop-start-at-login.md`](desktop-start-at-login.md)<br>[`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `desktop/ui/` | [`desktop-terminal-command.md`](desktop-terminal-command.md) |
| `docs-site/` | [`clients/client-support-matrix.md`](clients/client-support-matrix.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md) |
| `gui/` | [`overview.md`](overview.md)<br>[`transports/native-reasoning-retention.md`](transports/native-reasoning-retention.md)<br>[`fallback-policy.md`](fallback-policy.md)<br>[`gui-and-management-api.md`](gui-and-management-api.md)<br>[`provider-completion-diagnostic.md`](provider-completion-diagnostic.md)<br>[`dashboard-and-usage.md`](dashboard-and-usage.md)<br>[`clients/connections.md`](clients/connections.md)<br>[`companion.md`](companion.md)<br>[`design-methodology.md`](design-methodology.md) |
| `gui/src/` | [`account-auto-pause.md`](account-auto-pause.md)<br>[`api-key-policies.md`](api-key-policies.md) |
| `gui/src/components/` | [`pricing.md`](pricing.md) |
| `gui/src/components/apikeys-workspace/` | [`api-key-policies.md`](api-key-policies.md) |
| `gui/src/components/pool/` | [`providers/generic-account-pool.md`](providers/generic-account-pool.md) |
| `gui/src/components/quota/` | [`unified-quota.md`](unified-quota.md) |
| `gui/src/components/session-inspector/` | [`session-inspector.md`](session-inspector.md) |
| `gui/src/hooks/` | [`account-auto-pause.md`](account-auto-pause.md) |
| `gui/src/i18n/` | [`unified-quota.md`](unified-quota.md) |
| `gui/src/pages/` | [`session-inspector.md`](session-inspector.md) |
| `gui/src/pages/integrations/` | [`clients/orca.md`](clients/orca.md) |
| `gui/src/quota/` | [`unified-quota.md`](unified-quota.md) |
| `native/ocx-child/` | [`remote-link.md`](remote-link.md) |
| `native/ocx-core-wasm/` | [`ocx-wasm-bridge.md`](ocx-wasm-bridge.md) |
| `native/ocx-e2e/vectors/` | [`ocx-wasm-bridge.md`](ocx-wasm-bridge.md) |
| `scripts/` | [`overview.md`](overview.md)<br>[`cli-management.md`](cli-management.md)<br>[`clients/client-support-matrix.md`](clients/client-support-matrix.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md)<br>[`ops/windows-code-signing.md`](ops/windows-code-signing.md)<br>[`ops/test-sandbox-cleanup.md`](ops/test-sandbox-cleanup.md)<br>[`ops/release-home-fixtures.md`](ops/release-home-fixtures.md) |
| `scripts/lib/` | [`ops/release-home-fixtures.md`](ops/release-home-fixtures.md) |
| `services/telemetry-collector/` | [`telemetry.md`](telemetry.md) |
| `skills/ocx/` | [`cli-management.md`](cli-management.md) |
| `src/adapters/` | [`runtime.md`](runtime.md)<br>[`transports/byte-accounting.md`](transports/byte-accounting.md)<br>[`transports/anthropic-thinking-recovery.md`](transports/anthropic-thinking-recovery.md)<br>[`transports/native-reasoning-retention.md`](transports/native-reasoning-retention.md)<br>[`transports/responses-wire-shapes.md`](transports/responses-wire-shapes.md)<br>[`transports/inventory.md`](transports/inventory.md)<br>[`data-planes/embeddings.md`](data-planes/embeddings.md)<br>[`data-planes/inbound-compat.md`](data-planes/inbound-compat.md)<br>[`providers/m365-copilot.md`](providers/m365-copilot.md)<br>[`providers/anthropic-progress.md`](providers/anthropic-progress.md)<br>[`providers/anthropic-per-message-effort.md`](providers/anthropic-per-message-effort.md)<br>[`providers/claude-cli-replay.md`](providers/claude-cli-replay.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md)<br>[`providers/anthropic-cache-lifecycle.md`](providers/anthropic-cache-lifecycle.md)<br>[`providers/workbuddy.md`](providers/workbuddy.md)<br>[`providers/dsh-account.md`](providers/dsh-account.md)<br>[`providers/cursor.md`](providers/cursor.md)<br>[`providers/google.md`](providers/google.md)<br>[`providers/chat-compat.md`](providers/chat-compat.md)<br>[`providers/completed-tool-blocks.md`](providers/completed-tool-blocks.md)<br>[`providers/mimo-bare-calls.md`](providers/mimo-bare-calls.md)<br>[`adapters/registry.md`](adapters/registry.md) |
| `src/adapters/acp-core/` | [`providers/grok-acp.md`](providers/grok-acp.md)<br>[`providers/acp-parked-tools.md`](providers/acp-parked-tools.md) |
| `src/adapters/agy-acp/` | [`providers/antigravity-acp.md`](providers/antigravity-acp.md) |
| `src/adapters/claude-cli/` | [`providers/claude-cli-replay.md`](providers/claude-cli-replay.md) |
| `src/adapters/codex-app-server/` | [`providers/codex-app-server.md`](providers/codex-app-server.md) |
| `src/adapters/cursor-acp/` | [`providers/cursor-acp.md`](providers/cursor-acp.md) |
| `src/adapters/grok-acp/` | [`providers/grok-acp.md`](providers/grok-acp.md) |
| `src/adapters/kiro/` | [`providers/kiro.md`](providers/kiro.md) |
| `src/adapters/m365-copilot/` | [`providers/m365-copilot.md`](providers/m365-copilot.md) |
| `src/adapters/openai-chat/` | [`providers/lm-studio-chat.md`](providers/lm-studio-chat.md)<br>[`providers/mistral-chat.md`](providers/mistral-chat.md)<br>[`providers/chat-compat.md`](providers/chat-compat.md)<br>[`providers/completed-tool-blocks.md`](providers/completed-tool-blocks.md)<br>[`providers/mimo-bare-calls.md`](providers/mimo-bare-calls.md)<br>[`providers/chat-required-tool-results.md`](providers/chat-required-tool-results.md) |
| `src/adapters/openai-responses/` | [`catalog-effort-clamp.md`](catalog-effort-clamp.md)<br>[`transports/compaction-protection.md`](transports/compaction-protection.md)<br>[`transports/response-citations.md`](transports/response-citations.md)<br>[`transports/responses-citations.md`](transports/responses-citations.md)<br>[`providers/codex-installation-identity.md`](providers/codex-installation-identity.md)<br>[`providers/opengateway.md`](providers/opengateway.md)<br>[`providers/zai-image-detail.md`](providers/zai-image-detail.md)<br>[`providers/hosted-tool-denials.md`](providers/hosted-tool-denials.md) |
| `src/adapters/step-cli/` | [`providers/step-cli-transport.md`](providers/step-cli-transport.md) |
| `src/adapters/vibe-acp/` | [`providers/mistral-vibe-acp.md`](providers/mistral-vibe-acp.md) |
| `src/advisor/` | [`advisor.md`](advisor.md) |
| `src/agy-delegation/` | [`agy-delegation.md`](agy-delegation.md) |
| `src/bridge.ts` | [`transports/responses.md`](transports/responses.md) |
| `src/bridge/` | [`transports/response-turn-membership.md`](transports/response-turn-membership.md)<br>[`transports/response-citations.md`](transports/response-citations.md)<br>[`transports/max-output-completion.md`](transports/max-output-completion.md)<br>[`transports/responses.md`](transports/responses.md)<br>[`transports/responses-wire-shapes.md`](transports/responses-wire-shapes.md)<br>[`providers/anthropic-progress.md`](providers/anthropic-progress.md) |
| `src/chat/` | [`runtime.md`](runtime.md)<br>[`transports/byte-accounting.md`](transports/byte-accounting.md)<br>[`transports/inventory.md`](transports/inventory.md)<br>[`data-planes/inbound-compat.md`](data-planes/inbound-compat.md)<br>[`data-planes/error-detail.md`](data-planes/error-detail.md)<br>[`data-planes/chat-reasoning-details.md`](data-planes/chat-reasoning-details.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md)<br>[`providers/chat-compat.md`](providers/chat-compat.md) |
| `src/chatgpt/` | [`clients/chatgpt-desktop.md`](clients/chatgpt-desktop.md) |
| `src/claude/` | [`runtime.md`](runtime.md)<br>[`catalog-effort-clamp.md`](catalog-effort-clamp.md)<br>[`transports/native-reasoning-retention.md`](transports/native-reasoning-retention.md)<br>[`data-planes/claude-tool-loading.md`](data-planes/claude-tool-loading.md)<br>[`data-planes/error-detail.md`](data-planes/error-detail.md)<br>[`providers/anthropic-progress.md`](providers/anthropic-progress.md)<br>[`clients/claude-desktop.md`](clients/claude-desktop.md)<br>[`clients/claude-remote-1p.md`](clients/claude-remote-1p.md)<br>[`clients/connections.md`](clients/connections.md)<br>[`clients/claude-desktop-config-reads.md`](clients/claude-desktop-config-reads.md)<br>[`clients/claude-desktop-model-visibility.md`](clients/claude-desktop-model-visibility.md) |
| `src/cli.ts` | [`runtime.md`](runtime.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md) |
| `src/cli/` | [`runtime.md`](runtime.md)<br>[`routing-policy.md`](routing-policy.md)<br>[`config.md`](config.md)<br>[`codex-provider-routing.md`](codex-provider-routing.md)<br>[`codex-cli-update.md`](codex-cli-update.md)<br>[`remote-messaging.md`](remote-messaging.md)<br>[`local-messaging.md`](local-messaging.md)<br>[`fallback-policy.md`](fallback-policy.md)<br>[`remote-link.md`](remote-link.md)<br>[`providers/antigravity-acp.md`](providers/antigravity-acp.md)<br>[`providers/openai-signed-in-preservation.md`](providers/openai-signed-in-preservation.md)<br>[`agy-delegation.md`](agy-delegation.md)<br>[`cli-management.md`](cli-management.md)<br>[`provider-completion-diagnostic.md`](provider-completion-diagnostic.md)<br>[`usage-ledger-storage.md`](usage-ledger-storage.md)<br>[`api-key-policies.md`](api-key-policies.md)<br>[`pricing.md`](pricing.md)<br>[`clients/export-model-names.md`](clients/export-model-names.md)<br>[`clients/integrations.md`](clients/integrations.md)<br>[`clients/integration-recovery.md`](clients/integration-recovery.md)<br>[`clients/codex-desktop.md`](clients/codex-desktop.md)<br>[`clients/chatgpt-desktop.md`](clients/chatgpt-desktop.md)<br>[`clients/claude-desktop.md`](clients/claude-desktop.md)<br>[`clients/claude-remote-1p.md`](clients/claude-remote-1p.md)<br>[`clients/antigravity-gateway.md`](clients/antigravity-gateway.md)<br>[`clients/hermes.md`](clients/hermes.md)<br>[`telemetry.md`](telemetry.md)<br>[`desktop-recovery.md`](desktop-recovery.md)<br>[`ops/desktop-supervision.md`](ops/desktop-supervision.md)<br>[`ops/windows-checked-stop.md`](ops/windows-checked-stop.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md) |
| `src/client/` | [`runtime.md`](runtime.md)<br>[`data-planes/replay-refusals.md`](data-planes/replay-refusals.md)<br>[`fallback-policy.md`](fallback-policy.md)<br>[`remote-link.md`](remote-link.md)<br>[`usage-client-attribution.md`](usage-client-attribution.md)<br>[`clients/claude-desktop.md`](clients/claude-desktop.md)<br>[`clients/claude-remote-1p.md`](clients/claude-remote-1p.md) |
| `src/clients/` | [`transports/timeouts.md`](transports/timeouts.md)<br>[`clients/export-model-names.md`](clients/export-model-names.md)<br>[`clients/omo-export-dialect.md`](clients/omo-export-dialect.md)<br>[`clients/integrations.md`](clients/integrations.md)<br>[`clients/qoder.md`](clients/qoder.md)<br>[`clients/client-support-matrix.md`](clients/client-support-matrix.md)<br>[`clients/t3code.md`](clients/t3code.md)<br>[`clients/github-copilot-app.md`](clients/github-copilot-app.md)<br>[`clients/github-copilot.md`](clients/github-copilot.md) |
| `src/clients/config-export/` | [`transports/timeouts.md`](transports/timeouts.md)<br>[`clients/export-model-names.md`](clients/export-model-names.md) |
| `src/clients/orca/` | [`clients/orca.md`](clients/orca.md) |
| `src/codex/` | [`runtime.md`](runtime.md)<br>[`config.md`](config.md)<br>[`codex-provider-routing.md`](codex-provider-routing.md)<br>[`codex-home.md`](codex-home.md)<br>[`codex-prompts.md`](codex-prompts.md)<br>[`codex-cli-update.md`](codex-cli-update.md)<br>[`catalog.md`](catalog.md)<br>[`catalog-effort-clamp.md`](catalog-effort-clamp.md)<br>[`subagents.md`](subagents.md)<br>[`subagent-capacity.md`](subagent-capacity.md)<br>[`account-auto-pause.md`](account-auto-pause.md)<br>[`transports/responses-failover.md`](transports/responses-failover.md)<br>[`providers/codex-installation-identity.md`](providers/codex-installation-identity.md)<br>[`providers/codex-request-owned-affinity.md`](providers/codex-request-owned-affinity.md)<br>[`providers/native-main-login-retention.md`](providers/native-main-login-retention.md)<br>[`fallback-policy.md`](fallback-policy.md)<br>[`quota-snapshots.md`](quota-snapshots.md)<br>[`providers/openai-tiers.md`](providers/openai-tiers.md)<br>[`providers/openai-accounts.md`](providers/openai-accounts.md)<br>[`providers/reset-near-weighted.md`](providers/reset-near-weighted.md)<br>[`providers/openai-signed-in-preservation.md`](providers/openai-signed-in-preservation.md)<br>[`gui-and-management-api.md`](gui-and-management-api.md)<br>[`dashboard-and-usage.md`](dashboard-and-usage.md)<br>[`clients/codex-desktop.md`](clients/codex-desktop.md)<br>[`clients/chatgpt-desktop.md`](clients/chatgpt-desktop.md)<br>[`clients/connections.md`](clients/connections.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md) |
| `src/codex/auth-api/` | [`providers/pool-credit-renewal.md`](providers/pool-credit-renewal.md)<br>[`providers/openai-signed-in-preservation.md`](providers/openai-signed-in-preservation.md) |
| `src/codex/catalog/` | [`catalog-vendor-context.md`](catalog-vendor-context.md)<br>[`catalog-effort-clamp.md`](catalog-effort-clamp.md)<br>[`catalog-routed-ownership.md`](catalog-routed-ownership.md)<br>[`catalog-routed-defaults.md`](catalog-routed-defaults.md)<br>[`data-planes/embeddings.md`](data-planes/embeddings.md)<br>[`providers/m365-copilot.md`](providers/m365-copilot.md)<br>[`providers/opengateway.md`](providers/opengateway.md) |
| `src/codex/routing/` | [`providers/codex-pool-affinity.md`](providers/codex-pool-affinity.md)<br>[`providers/codex-round-robin-placement.md`](providers/codex-round-robin-placement.md)<br>[`providers/reset-near-weighted.md`](providers/reset-near-weighted.md) |
| `src/combos/` | [`runtime.md`](runtime.md)<br>[`data-planes/error-detail.md`](data-planes/error-detail.md)<br>[`fallback-policy.md`](fallback-policy.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md)<br>[`providers/jev-decision.md`](providers/jev-decision.md)<br>[`ops/service-logging.md`](ops/service-logging.md) |
| `src/companion/` | [`overview.md`](overview.md)<br>[`gui-and-management-api.md`](gui-and-management-api.md)<br>[`companion.md`](companion.md) |
| `src/compatibility/` | [`runtime.md`](runtime.md)<br>[`adapters/compatibility-contracts.md`](adapters/compatibility-contracts.md) |
| `src/config.ts` | [`overview.md`](overview.md)<br>[`runtime.md`](runtime.md)<br>[`config.md`](config.md)<br>[`providers/openai-accounts.md`](providers/openai-accounts.md) |
| `src/config/` | [`runtime.md`](runtime.md)<br>[`config.md`](config.md)<br>[`account-auto-pause.md`](account-auto-pause.md)<br>[`transports/compaction-protection.md`](transports/compaction-protection.md)<br>[`transports/native-reasoning-retention.md`](transports/native-reasoning-retention.md)<br>[`fallback-policy.md`](fallback-policy.md)<br>[`transports/upload-reduction.md`](transports/upload-reduction.md)<br>[`codex-reserve-capability.md`](codex-reserve-capability.md)<br>[`providers/lm-studio-chat.md`](providers/lm-studio-chat.md)<br>[`pricing.md`](pricing.md)<br>[`telemetry.md`](telemetry.md) |
| `src/config/schema/` | [`catalog-routed-defaults.md`](catalog-routed-defaults.md)<br>[`account-auto-pause.md`](account-auto-pause.md)<br>[`transports/compaction-protection.md`](transports/compaction-protection.md)<br>[`transports/timeouts.md`](transports/timeouts.md)<br>[`transports/max-output-completion.md`](transports/max-output-completion.md)<br>[`data-planes/embeddings.md`](data-planes/embeddings.md)<br>[`providers/antigravity-acp.md`](providers/antigravity-acp.md)<br>[`providers/mistral-vibe-acp.md`](providers/mistral-vibe-acp.md)<br>[`providers/codex-app-server.md`](providers/codex-app-server.md)<br>[`providers/hosted-tool-denials.md`](providers/hosted-tool-denials.md)<br>[`api-key-policies.md`](api-key-policies.md)<br>[`pricing.md`](pricing.md)<br>[`clients/omo-export-dialect.md`](clients/omo-export-dialect.md) |
| `src/desktop-update/` | [`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `src/generated/` | [`runtime.md`](runtime.md) |
| `src/github/` | [`runtime.md`](runtime.md) |
| `src/grok/` | [`runtime.md`](runtime.md) |
| `src/images/` | [`runtime.md`](runtime.md)<br>[`transports/inventory.md`](transports/inventory.md)<br>[`providers/anthropic-progress.md`](providers/anthropic-progress.md)<br>[`providers/anthropic-cache-lifecycle.md`](providers/anthropic-cache-lifecycle.md) |
| `src/index.ts` | [`runtime.md`](runtime.md) |
| `src/integrations/` | [`clients/export-model-names.md`](clients/export-model-names.md)<br>[`clients/integrations.md`](clients/integrations.md)<br>[`clients/integration-writer-lock.md`](clients/integration-writer-lock.md)<br>[`clients/integration-recovery.md`](clients/integration-recovery.md)<br>[`clients/connections.md`](clients/connections.md)<br>[`clients/hermes.md`](clients/hermes.md)<br>[`clients/qoder.md`](clients/qoder.md)<br>[`clients/client-support-matrix.md`](clients/client-support-matrix.md)<br>[`clients/t3code.md`](clients/t3code.md)<br>[`clients/github-copilot-app.md`](clients/github-copilot-app.md)<br>[`clients/github-copilot.md`](clients/github-copilot.md) |
| `src/integrations/gateway-clients/` | [`clients/antigravity-gateway.md`](clients/antigravity-gateway.md) |
| `src/lab/` | [`runtime.md`](runtime.md)<br>[`adapters/compatibility-lab.md`](adapters/compatibility-lab.md) |
| `src/lib/` | [`overview.md`](overview.md)<br>[`runtime.md`](runtime.md)<br>[`codex-cli-update.md`](codex-cli-update.md)<br>[`advisor.md`](advisor.md)<br>[`account-auto-pause.md`](account-auto-pause.md)<br>[`transports/compaction-protection.md`](transports/compaction-protection.md)<br>[`transports/timeouts.md`](transports/timeouts.md)<br>[`transports/byte-accounting.md`](transports/byte-accounting.md)<br>[`transports/request-container-budget.md`](transports/request-container-budget.md)<br>[`transports/responses-state-persistence.md`](transports/responses-state-persistence.md)<br>[`transports/responses-wire-shapes.md`](transports/responses-wire-shapes.md)<br>[`transports/responses-failover.md`](transports/responses-failover.md)<br>[`transports/responses-spend.md`](transports/responses-spend.md)<br>[`transports/streaming-health.md`](transports/streaming-health.md)<br>[`transports/inventory.md`](transports/inventory.md)<br>[`data-planes/embeddings.md`](data-planes/embeddings.md)<br>[`data-planes/error-detail.md`](data-planes/error-detail.md)<br>[`data-planes/replay-refusals.md`](data-planes/replay-refusals.md)<br>[`remote-link.md`](remote-link.md)<br>[`transports/upload-reduction.md`](transports/upload-reduction.md)<br>[`ocx-wasm-bridge.md`](ocx-wasm-bridge.md)<br>[`config-ownership.md`](config-ownership.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md)<br>[`providers/jev-decision.md`](providers/jev-decision.md)<br>[`providers/codex-pool-affinity.md`](providers/codex-pool-affinity.md)<br>[`gui-and-management-api.md`](gui-and-management-api.md)<br>[`dashboard-and-usage.md`](dashboard-and-usage.md)<br>[`usage-ledger-storage.md`](usage-ledger-storage.md)<br>[`api-key-policies.md`](api-key-policies.md)<br>[`clients/integrations.md`](clients/integrations.md)<br>[`clients/connections.md`](clients/connections.md)<br>[`ops/service-and-sidecars.md`](ops/service-and-sidecars.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md) |
| `src/link/` | [`remote-messaging.md`](remote-messaging.md)<br>[`remote-link.md`](remote-link.md) |
| `src/local-credentials/` | [`remote-link.md`](remote-link.md) |
| `src/messaging/` | [`remote-messaging.md`](remote-messaging.md)<br>[`local-messaging.md`](local-messaging.md) |
| `src/oauth/` | [`runtime.md`](runtime.md)<br>[`account-auto-pause.md`](account-auto-pause.md)<br>[`transports/inventory.md`](transports/inventory.md)<br>[`data-planes/error-detail.md`](data-planes/error-detail.md)<br>[`providers/generic-account-pool.md`](providers/generic-account-pool.md)<br>[`providers/m365-copilot.md`](providers/m365-copilot.md)<br>[`providers/anthropic-account-thresholds.md`](providers/anthropic-account-thresholds.md)<br>[`providers/meta-muse.md`](providers/meta-muse.md)<br>[`providers/oauth-reconciliation.md`](providers/oauth-reconciliation.md)<br>[`providers/oauth-credential-siblings.md`](providers/oauth-credential-siblings.md)<br>[`providers/antigravity-account-import.md`](providers/antigravity-account-import.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md)<br>[`providers/aimlapi.md`](providers/aimlapi.md)<br>[`providers/workbuddy.md`](providers/workbuddy.md)<br>[`providers/dsh-account.md`](providers/dsh-account.md)<br>[`providers/anthropic-account-pool.md`](providers/anthropic-account-pool.md)<br>[`providers/oauth-code-display-login.md`](providers/oauth-code-display-login.md)<br>[`providers/reset-near-weighted.md`](providers/reset-near-weighted.md)<br>[`providers/xai-grok.md`](providers/xai-grok.md) |
| `src/plugins/` | [`ops/plugins.md`](ops/plugins.md) |
| `src/protocols/` | [`data-planes/protocol-paths.md`](data-planes/protocol-paths.md)<br>[`data-planes/forced-tool-choice.md`](data-planes/forced-tool-choice.md) |
| `src/protocols/codecs/` | [`data-planes/ollama-inbound.md`](data-planes/ollama-inbound.md)<br>[`data-planes/gemini-inbound.md`](data-planes/gemini-inbound.md) |
| `src/protocols/encoders/` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/providers/` | [`runtime.md`](runtime.md)<br>[`routing-policy.md`](routing-policy.md)<br>[`subagents.md`](subagents.md)<br>[`account-auto-pause.md`](account-auto-pause.md)<br>[`transports/responses-combo-boundaries.md`](transports/responses-combo-boundaries.md)<br>[`transports/inventory.md`](transports/inventory.md)<br>[`quota-snapshots.md`](quota-snapshots.md)<br>[`providers/m365-copilot.md`](providers/m365-copilot.md)<br>[`providers/grok-acp.md`](providers/grok-acp.md)<br>[`providers/meta-muse.md`](providers/meta-muse.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md)<br>[`providers/aimlapi.md`](providers/aimlapi.md)<br>[`providers/jev-decision.md`](providers/jev-decision.md)<br>[`providers/anthropic-output-caps.md`](providers/anthropic-output-caps.md)<br>[`providers/anthropic-key-billing.md`](providers/anthropic-key-billing.md)<br>[`providers/workbuddy.md`](providers/workbuddy.md)<br>[`providers/dsh-account.md`](providers/dsh-account.md)<br>[`providers/anthropic-account-pool.md`](providers/anthropic-account-pool.md)<br>[`providers/openai-tiers.md`](providers/openai-tiers.md)<br>[`providers/xai-grok.md`](providers/xai-grok.md)<br>[`providers/lm-studio-chat.md`](providers/lm-studio-chat.md)<br>[`cli-management.md`](cli-management.md)<br>[`api-key-policies.md`](api-key-policies.md) |
| `src/providers/account-pool/` | [`providers/generic-account-pool.md`](providers/generic-account-pool.md)<br>[`providers/antigravity-acp.md`](providers/antigravity-acp.md) |
| `src/providers/quota-unified/` | [`providers/antigravity-acp.md`](providers/antigravity-acp.md)<br>[`unified-quota.md`](unified-quota.md) |
| `src/providers/quota/` | [`providers/antigravity-acp.md`](providers/antigravity-acp.md)<br>[`providers/claude-cli-replay.md`](providers/claude-cli-replay.md)<br>[`providers/workbuddy.md`](providers/workbuddy.md)<br>[`providers/dsh-account.md`](providers/dsh-account.md)<br>[`providers/anthropic-account-pool.md`](providers/anthropic-account-pool.md)<br>[`providers/reset-near-weighted.md`](providers/reset-near-weighted.md) |
| `src/providers/registry/` | [`providers/cursor-acp.md`](providers/cursor-acp.md)<br>[`providers/grok-acp.md`](providers/grok-acp.md)<br>[`providers/codex-app-server.md`](providers/codex-app-server.md)<br>[`providers/aimlapi.md`](providers/aimlapi.md)<br>[`providers/mistral-chat.md`](providers/mistral-chat.md) |
| `src/quota-pool/` | [`quota-pool.md`](quota-pool.md) |
| `src/quota/` | [`dashboard-and-usage.md`](dashboard-and-usage.md) |
| `src/reasoning-effort.ts` | [`runtime.md`](runtime.md) |
| `src/remote-control/` | [`remote-workspace.md`](remote-workspace.md) |
| `src/remote/` | [`runtime.md`](runtime.md)<br>[`fallback-policy.md`](fallback-policy.md)<br>[`remote-link.md`](remote-link.md)<br>[`usage-client-attribution.md`](usage-client-attribution.md) |
| `src/responses/` | [`runtime.md`](runtime.md)<br>[`transports/compaction-protection.md`](transports/compaction-protection.md)<br>[`transports/byte-accounting.md`](transports/byte-accounting.md)<br>[`transports/anthropic-thinking-recovery.md`](transports/anthropic-thinking-recovery.md)<br>[`transports/response-turn-membership.md`](transports/response-turn-membership.md)<br>[`transports/responses.md`](transports/responses.md)<br>[`transports/responses-state-persistence.md`](transports/responses-state-persistence.md)<br>[`transports/native-reasoning-retention.md`](transports/native-reasoning-retention.md)<br>[`transports/responses-wire-shapes.md`](transports/responses-wire-shapes.md)<br>[`providers/anthropic-progress.md`](providers/anthropic-progress.md)<br>[`providers/anthropic-per-message-effort.md`](providers/anthropic-per-message-effort.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md)<br>[`providers/kiro.md`](providers/kiro.md)<br>[`providers/xai-grok.md`](providers/xai-grok.md)<br>[`providers/chat-compat.md`](providers/chat-compat.md)<br>[`providers/hosted-tool-denials.md`](providers/hosted-tool-denials.md) |
| `src/responses/state/` | [`transports/responses-state-persistence.md`](transports/responses-state-persistence.md) |
| `src/router.ts` | [`runtime.md`](runtime.md)<br>[`routing-policy.md`](routing-policy.md) |
| `src/routing/` | [`catalog.md`](catalog.md)<br>[`fallback-policy.md`](fallback-policy.md)<br>[`providers/generic-account-pool.md`](providers/generic-account-pool.md)<br>[`providers/reset-near-weighted.md`](providers/reset-near-weighted.md) |
| `src/routing/history/` | [`request-history-index.md`](request-history-index.md) |
| `src/server/` | [`runtime.md`](runtime.md)<br>[`codex-prompts.md`](codex-prompts.md)<br>[`catalog.md`](catalog.md)<br>[`subagents.md`](subagents.md)<br>[`advisor.md`](advisor.md)<br>[`transports/timeouts.md`](transports/timeouts.md)<br>[`transports/byte-accounting.md`](transports/byte-accounting.md)<br>[`transports/request-container-budget.md`](transports/request-container-budget.md)<br>[`transports/settled-request-reclaim.md`](transports/settled-request-reclaim.md)<br>[`transports/response-turn-membership.md`](transports/response-turn-membership.md)<br>[`transports/responses.md`](transports/responses.md)<br>[`transports/native-reasoning-retention.md`](transports/native-reasoning-retention.md)<br>[`transports/responses-wire-shapes.md`](transports/responses-wire-shapes.md)<br>[`transports/responses-failover.md`](transports/responses-failover.md)<br>[`transports/responses-combo-boundaries.md`](transports/responses-combo-boundaries.md)<br>[`transports/policy-fallback.md`](transports/policy-fallback.md)<br>[`transports/streaming-health.md`](transports/streaming-health.md)<br>[`transports/inventory.md`](transports/inventory.md)<br>[`data-planes/images.md`](data-planes/images.md)<br>[`data-planes/embeddings.md`](data-planes/embeddings.md)<br>[`data-planes/inbound-compat.md`](data-planes/inbound-compat.md)<br>[`data-planes/gemini-native.md`](data-planes/gemini-native.md)<br>[`data-planes/ollama-inbound.md`](data-planes/ollama-inbound.md)<br>[`data-planes/gemini-inbound.md`](data-planes/gemini-inbound.md)<br>[`data-planes/error-detail.md`](data-planes/error-detail.md)<br>[`data-planes/chat-reasoning-details.md`](data-planes/chat-reasoning-details.md)<br>[`providers/codex-installation-identity.md`](providers/codex-installation-identity.md)<br>[`fallback-policy.md`](fallback-policy.md)<br>[`remote-link.md`](remote-link.md)<br>[`providers/generic-account-pool.md`](providers/generic-account-pool.md)<br>[`codex-reserve-capability.md`](codex-reserve-capability.md)<br>[`providers/anthropic-progress.md`](providers/anthropic-progress.md)<br>[`providers/anthropic-per-message-effort.md`](providers/anthropic-per-message-effort.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md)<br>[`providers/jev-decision.md`](providers/jev-decision.md)<br>[`providers/xai-grok.md`](providers/xai-grok.md)<br>[`providers/lm-studio-chat.md`](providers/lm-studio-chat.md)<br>[`providers/hosted-tool-denials.md`](providers/hosted-tool-denials.md)<br>[`adapters/registry.md`](adapters/registry.md)<br>[`adapters/compatibility-lab.md`](adapters/compatibility-lab.md)<br>[`gui-and-management-api.md`](gui-and-management-api.md)<br>[`provider-completion-diagnostic.md`](provider-completion-diagnostic.md)<br>[`dashboard-and-usage.md`](dashboard-and-usage.md)<br>[`usage-ledger-storage.md`](usage-ledger-storage.md)<br>[`request-history-index.md`](request-history-index.md)<br>[`usage-client-attribution.md`](usage-client-attribution.md)<br>[`api-key-policies.md`](api-key-policies.md)<br>[`clients/claude-desktop.md`](clients/claude-desktop.md)<br>[`clients/claude-remote-1p.md`](clients/claude-remote-1p.md)<br>[`clients/connections.md`](clients/connections.md)<br>[`clients/claude-desktop-model-visibility.md`](clients/claude-desktop-model-visibility.md)<br>[`clients/hermes.md`](clients/hermes.md)<br>[`telemetry.md`](telemetry.md)<br>[`ops/service-and-sidecars.md`](ops/service-and-sidecars.md)<br>[`ops/windows-checked-stop.md`](ops/windows-checked-stop.md) |
| `src/server/api-key-budgets/` | [`api-key-policies.md`](api-key-policies.md) |
| `src/server/index/` | [`routing-policy.md`](routing-policy.md)<br>[`transports/request-container-budget.md`](transports/request-container-budget.md)<br>[`data-planes/gemini-native.md`](data-planes/gemini-native.md)<br>[`data-planes/ollama-inbound.md`](data-planes/ollama-inbound.md)<br>[`data-planes/gemini-inbound.md`](data-planes/gemini-inbound.md)<br>[`data-planes/error-detail.md`](data-planes/error-detail.md)<br>[`providers/codex-installation-identity.md`](providers/codex-installation-identity.md)<br>[`remote-link.md`](remote-link.md)<br>[`usage-client-attribution.md`](usage-client-attribution.md)<br>[`api-key-policies.md`](api-key-policies.md) |
| `src/server/inference/` | [`advisor.md`](advisor.md) |
| `src/server/management/` | [`codex-cli-update.md`](codex-cli-update.md)<br>[`advisor.md`](advisor.md)<br>[`transports/responses-state-persistence.md`](transports/responses-state-persistence.md)<br>[`remote-link.md`](remote-link.md)<br>[`transports/upload-reduction.md`](transports/upload-reduction.md)<br>[`providers/grok-acp.md`](providers/grok-acp.md)<br>[`providers/antigravity-acp.md`](providers/antigravity-acp.md)<br>[`providers/codex-app-server.md`](providers/codex-app-server.md)<br>[`providers/oauth-credential-siblings.md`](providers/oauth-credential-siblings.md)<br>[`providers/claude-cli-replay.md`](providers/claude-cli-replay.md)<br>[`providers/anthropic-account-pool.md`](providers/anthropic-account-pool.md)<br>[`providers/oauth-code-display-login.md`](providers/oauth-code-display-login.md)<br>[`providers/lm-studio-chat.md`](providers/lm-studio-chat.md)<br>[`providers/hosted-tool-denials.md`](providers/hosted-tool-denials.md)<br>[`session-inspector.md`](session-inspector.md)<br>[`request-history-index.md`](request-history-index.md)<br>[`usage-client-attribution.md`](usage-client-attribution.md)<br>[`api-key-policies.md`](api-key-policies.md)<br>[`quota-pool.md`](quota-pool.md)<br>[`unified-quota.md`](unified-quota.md)<br>[`pricing.md`](pricing.md)<br>[`clients/export-model-names.md`](clients/export-model-names.md)<br>[`clients/orca.md`](clients/orca.md)<br>[`clients/antigravity-gateway.md`](clients/antigravity-gateway.md)<br>[`telemetry.md`](telemetry.md)<br>[`desktop-shell.md`](desktop-shell.md) |
| `src/server/responses/` | [`advisor.md`](advisor.md)<br>[`account-auto-pause.md`](account-auto-pause.md)<br>[`transports/compaction-protection.md`](transports/compaction-protection.md)<br>[`transports/timeouts.md`](transports/timeouts.md)<br>[`transports/anthropic-thinking-recovery.md`](transports/anthropic-thinking-recovery.md)<br>[`transports/response-turn-membership.md`](transports/response-turn-membership.md)<br>[`transports/max-output-completion.md`](transports/max-output-completion.md)<br>[`transports/responses-citations.md`](transports/responses-citations.md)<br>[`data-planes/claude-tool-loading.md`](data-planes/claude-tool-loading.md)<br>[`data-planes/error-detail.md`](data-planes/error-detail.md)<br>[`data-planes/replay-refusals.md`](data-planes/replay-refusals.md)<br>[`providers/codex-installation-identity.md`](providers/codex-installation-identity.md)<br>[`transports/upload-reduction.md`](transports/upload-reduction.md)<br>[`providers/antigravity-acp.md`](providers/antigravity-acp.md)<br>[`providers/mistral-vibe-acp.md`](providers/mistral-vibe-acp.md)<br>[`providers/opengateway.md`](providers/opengateway.md)<br>[`providers/anthropic-cache-lifecycle.md`](providers/anthropic-cache-lifecycle.md)<br>[`data-planes/forced-tool-choice.md`](data-planes/forced-tool-choice.md)<br>[`data-planes/policy-task-recovery.md`](data-planes/policy-task-recovery.md)<br>[`ops/service-logging.md`](ops/service-logging.md) |
| `src/service-manager-probe.ts` | [`ops/service-and-sidecars.md`](ops/service-and-sidecars.md) |
| `src/service.ts` | [`runtime.md`](runtime.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md) |
| `src/service/` | [`runtime.md`](runtime.md)<br>[`desktop-recovery.md`](desktop-recovery.md)<br>[`desktop-start-at-login.md`](desktop-start-at-login.md)<br>[`ops/desktop-supervision.md`](ops/desktop-supervision.md)<br>[`ops/service-logging.md`](ops/service-logging.md)<br>[`ops/service-health-recovery.md`](ops/service-health-recovery.md)<br>[`ops/windows-checked-stop.md`](ops/windows-checked-stop.md) |
| `src/session-inspector/` | [`session-inspector.md`](session-inspector.md) |
| `src/sidecar/` | [`providers/anthropic-account-pool.md`](providers/anthropic-account-pool.md)<br>[`ops/service-and-sidecars.md`](ops/service-and-sidecars.md) |
| `src/stall-timeout.ts` | [`runtime.md`](runtime.md)<br>[`transports/timeouts.md`](transports/timeouts.md) |
| `src/state/` | [`state-formats.md`](state-formats.md) |
| `src/storage/` | [`runtime.md`](runtime.md) |
| `src/telemetry/` | [`telemetry.md`](telemetry.md) |
| `src/tray/` | [`runtime.md`](runtime.md) |
| `src/types.ts` | [`runtime.md`](runtime.md)<br>[`config.md`](config.md) |
| `src/types/` | [`config.md`](config.md)<br>[`catalog-routed-defaults.md`](catalog-routed-defaults.md)<br>[`advisor.md`](advisor.md)<br>[`account-auto-pause.md`](account-auto-pause.md)<br>[`transports/compaction-protection.md`](transports/compaction-protection.md)<br>[`transports/timeouts.md`](transports/timeouts.md)<br>[`transports/max-output-completion.md`](transports/max-output-completion.md)<br>[`transports/native-reasoning-retention.md`](transports/native-reasoning-retention.md)<br>[`data-planes/claude-tool-loading.md`](data-planes/claude-tool-loading.md)<br>[`fallback-policy.md`](fallback-policy.md)<br>[`providers/generic-account-pool.md`](providers/generic-account-pool.md)<br>[`providers/anthropic-progress.md`](providers/anthropic-progress.md)<br>[`providers/anthropic-per-message-effort.md`](providers/anthropic-per-message-effort.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md)<br>[`providers/lm-studio-chat.md`](providers/lm-studio-chat.md)<br>[`api-key-policies.md`](api-key-policies.md)<br>[`pricing.md`](pricing.md)<br>[`clients/omo-export-dialect.md`](clients/omo-export-dialect.md)<br>[`telemetry.md`](telemetry.md) |
| `src/update/` | [`runtime.md`](runtime.md)<br>[`ops/service-and-sidecars.md`](ops/service-and-sidecars.md)<br>[`ops/desktop-supervision.md`](ops/desktop-supervision.md)<br>[`ops/update-supervised-recovery.md`](ops/update-supervised-recovery.md) |
| `src/usage/` | [`runtime.md`](runtime.md)<br>[`data-planes/error-detail.md`](data-planes/error-detail.md)<br>[`remote-link.md`](remote-link.md)<br>[`providers/jev-decision.md`](providers/jev-decision.md)<br>[`gui-and-management-api.md`](gui-and-management-api.md)<br>[`dashboard-and-usage.md`](dashboard-and-usage.md)<br>[`usage-ledger-storage.md`](usage-ledger-storage.md)<br>[`request-history-index.md`](request-history-index.md)<br>[`usage-client-attribution.md`](usage-client-attribution.md)<br>[`pricing.md`](pricing.md)<br>[`companion.md`](companion.md) |
| `src/vision/` | [`runtime.md`](runtime.md)<br>[`gui-and-management-api.md`](gui-and-management-api.md) |
| `src/web-search/` | [`runtime.md`](runtime.md)<br>[`transports/timeouts.md`](transports/timeouts.md)<br>[`providers/anthropic-progress.md`](providers/anthropic-progress.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md)<br>[`providers/anthropic-cache-lifecycle.md`](providers/anthropic-cache-lifecycle.md) |
| `tests/` | [`ops/test-sandbox-cleanup.md`](ops/test-sandbox-cleanup.md) |
| `tests/fixtures/homes/` | [`ops/release-home-fixtures.md`](ops/release-home-fixtures.md) |

Areas are directories and top-level modules. To find the documents that name one file, search this folder for its path.

### Not described by any doc

| Source path | Why |
| --- | --- |

## Cross-cutting contracts

Source review remains defined by the source-to-doc map above. This registry names each authoritative statement and the documents that review it. Link validation proves declared topology, not behavioral correctness.

| Contract | Authority | Review dependents |
| --- | --- | --- |
| `paginated-history-writer` | [`codex-home.md#paginated-history-writer-boundary`](codex-home.md#paginated-history-writer-boundary) | [`catalog.md`](catalog.md)<br>[`config.md`](config.md)<br>[`dashboard-and-usage.md`](dashboard-and-usage.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md)<br>[`providers/openai-accounts.md`](providers/openai-accounts.md)<br>[`runtime.md`](runtime.md)<br>[`subagents.md`](subagents.md) |
| `reasoning-effort-diagnostic-limits` | [`transports/responses-combo-boundaries.md#reasoning-effort-diagnostics`](transports/responses-combo-boundaries.md#reasoning-effort-diagnostics) | [`providers-and-adapters.md`](providers-and-adapters.md) |
| `request-copy-accounting` | [`transports/byte-accounting.md#request-copy-accounting`](transports/byte-accounting.md#request-copy-accounting) | [`adapters/registry.md`](adapters/registry.md)<br>[`catalog.md`](catalog.md)<br>[`clients/claude-desktop.md`](clients/claude-desktop.md)<br>[`clients/integrations.md`](clients/integrations.md)<br>[`data-planes/images.md`](data-planes/images.md)<br>[`data-planes/inbound-compat.md`](data-planes/inbound-compat.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md)<br>[`ops/service-and-sidecars.md`](ops/service-and-sidecars.md)<br>[`overview.md`](overview.md)<br>[`providers/chat-compat.md`](providers/chat-compat.md)<br>[`providers/cursor.md`](providers/cursor.md)<br>[`providers/xai-grok.md`](providers/xai-grok.md)<br>[`runtime.md`](runtime.md)<br>[`subagents.md`](subagents.md)<br>[`transports/inventory.md`](transports/inventory.md)<br>[`transports/streaming-health.md`](transports/streaming-health.md) |
| `stream-buffer-accounting` | [`transports/byte-accounting.md#stream-buffer-accounting`](transports/byte-accounting.md#stream-buffer-accounting) | [`adapters/registry.md`](adapters/registry.md)<br>[`catalog.md`](catalog.md)<br>[`clients/claude-desktop.md`](clients/claude-desktop.md)<br>[`clients/integrations.md`](clients/integrations.md)<br>[`data-planes/images.md`](data-planes/images.md)<br>[`data-planes/inbound-compat.md`](data-planes/inbound-compat.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md)<br>[`ops/service-and-sidecars.md`](ops/service-and-sidecars.md)<br>[`overview.md`](overview.md)<br>[`providers/chat-compat.md`](providers/chat-compat.md)<br>[`providers/cursor.md`](providers/cursor.md)<br>[`providers/xai-grok.md`](providers/xai-grok.md)<br>[`runtime.md`](runtime.md)<br>[`subagents.md`](subagents.md)<br>[`transports/inventory.md`](transports/inventory.md)<br>[`transports/streaming-health.md`](transports/streaming-health.md) |

## Decision records

Superseded reasoning lives in `decisions/` as numbered records. A doc states the contract that holds now and
links the record that explains why; it never carries the reasoning inline.

