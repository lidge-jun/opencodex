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
| [`ocx-wasm-bridge.md`](ocx-wasm-bridge.md) | Zero-I/O Rust core (ocx-protocol, quota parser, pool selector, circuit breaker), JSON ABI, and optional WASM/TS parity bridge. |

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
| [`providers/claude-cli-replay.md`](providers/claude-cli-replay.md) | Claude CLI stable replay, canonical tool schemas, capture-only client tool ownership and subscription usage admission. |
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
| [`unified-quota.md`](unified-quota.md) | The GET /api/unified-quotas projection (ocx.unified-quotas/1), server-side Meta Muse 429 observation, shared frontend quota model/clock/cadence, and unified component family. |
| [`pricing.md`](pricing.md) | User price policies, prompt-length rate selection, provider pricing registrations, automatic price catalog tiers, relay multiplier, credit-billing bounds and provenance, persistence and estimate cache invalidation. |
| [`clients/export-model-names.md`](clients/export-model-names.md) | Per-connection naming policy, router-proven aliases and passive export previews. |
| [`clients/omo-export-dialect.md`](clients/omo-export-dialect.md) | Opt-in Responses dialect for the managed Pi-based omo export and its refresh lifecycle. |
| [`clients/integrations.md`](clients/integrations.md) | Third-party client config ownership, snapshots, refresh, disable, and restore. |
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

## Which doc describes which source

A source area can be described by more than one doc, because these docs are organised by topic and
`src/` is organised by module. Changing an area requires review of every listed document. Edit only the documents whose local explanation changes; named cross-cutting authorities and dependents are listed below.

| Source path | Described by |
| --- | --- |
| `.github/` | [`ops/docs-and-release.md`](ops/docs-and-release.md)<br>[`ops/windows-code-signing.md`](ops/windows-code-signing.md) |
| `app/` | [`overview.md`](overview.md)<br>[`companion.md`](companion.md) |
| `bin/` | [`runtime.md`](runtime.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md) |
| `bin/ocx.mjs` | [`codex-cli-update.md`](codex-cli-update.md)<br>[`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `desktop/` | [`companion.md`](companion.md)<br>[`desktop-shell.md`](desktop-shell.md) |
| `desktop/src-tauri/src/claim.rs` | [`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `desktop/src-tauri/src/cli_command.rs` | [`desktop-terminal-command.md`](desktop-terminal-command.md) |
| `desktop/src-tauri/src/cli_command_posix.rs` | [`desktop-terminal-command.md`](desktop-terminal-command.md) |
| `desktop/src-tauri/src/cli_command_record.rs` | [`desktop-terminal-command.md`](desktop-terminal-command.md) |
| `desktop/src-tauri/src/cli_command_windows.rs` | [`desktop-terminal-command.md`](desktop-terminal-command.md) |
| `desktop/src-tauri/src/first_run.rs` | [`desktop-start-at-login.md`](desktop-start-at-login.md)<br>[`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `desktop/src-tauri/src/identity.rs` | [`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `desktop/src-tauri/src/login_registration.rs` | [`desktop-start-at-login.md`](desktop-start-at-login.md) |
| `desktop/src-tauri/src/ownership.rs` | [`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `desktop/src-tauri/src/recovery.rs` | [`desktop-recovery.md`](desktop-recovery.md) |
| `desktop/src-tauri/src/recovery_activity.rs` | [`desktop-recovery.md`](desktop-recovery.md) |
| `desktop/src-tauri/src/recovery_presence.rs` | [`desktop-recovery.md`](desktop-recovery.md) |
| `desktop/src-tauri/src/resolve.rs` | [`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `desktop/src-tauri/src/runtime_stop.rs` | [`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `desktop/src-tauri/src/startup.rs` | [`desktop-recovery.md`](desktop-recovery.md)<br>[`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `desktop/src-tauri/src/supervisor.rs` | [`desktop-recovery.md`](desktop-recovery.md) |
| `desktop/src-tauri/src/tray_login.rs` | [`desktop-start-at-login.md`](desktop-start-at-login.md) |
| `desktop/ui/cli.html` | [`desktop-terminal-command.md`](desktop-terminal-command.md) |
| `desktop/ui/cli.js` | [`desktop-terminal-command.md`](desktop-terminal-command.md) |
| `docs-site/` | [`clients/client-support-matrix.md`](clients/client-support-matrix.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md) |
| `gui/` | [`overview.md`](overview.md)<br>[`transports/native-reasoning-retention.md`](transports/native-reasoning-retention.md)<br>[`fallback-policy.md`](fallback-policy.md)<br>[`gui-and-management-api.md`](gui-and-management-api.md)<br>[`provider-completion-diagnostic.md`](provider-completion-diagnostic.md)<br>[`dashboard-and-usage.md`](dashboard-and-usage.md)<br>[`clients/connections.md`](clients/connections.md)<br>[`companion.md`](companion.md)<br>[`design-methodology.md`](design-methodology.md) |
| `gui/src/account-pause-display.ts` | [`account-auto-pause.md`](account-auto-pause.md) |
| `gui/src/api-access-models.ts` | [`api-key-policies.md`](api-key-policies.md) |
| `gui/src/components/ModelPriceDialog.tsx` | [`pricing.md`](pricing.md) |
| `gui/src/components/apikeys-workspace/` | [`api-key-policies.md`](api-key-policies.md) |
| `gui/src/components/pool/` | [`providers/generic-account-pool.md`](providers/generic-account-pool.md) |
| `gui/src/components/quota/` | [`unified-quota.md`](unified-quota.md) |
| `gui/src/components/session-inspector/` | [`session-inspector.md`](session-inspector.md) |
| `gui/src/hooks/useProviderAccountPools.ts` | [`account-auto-pause.md`](account-auto-pause.md) |
| `gui/src/i18n/unified-quota-copy.ts` | [`unified-quota.md`](unified-quota.md) |
| `gui/src/pages/Sessions.tsx` | [`session-inspector.md`](session-inspector.md) |
| `gui/src/pages/integrations/OrcaRoute.tsx` | [`clients/orca.md`](clients/orca.md) |
| `gui/src/quota/` | [`unified-quota.md`](unified-quota.md) |
| `native/ocx-child/` | [`remote-link.md`](remote-link.md) |
| `native/ocx-core-wasm/` | [`ocx-wasm-bridge.md`](ocx-wasm-bridge.md) |
| `scripts/` | [`overview.md`](overview.md)<br>[`clients/client-support-matrix.md`](clients/client-support-matrix.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md)<br>[`ops/windows-code-signing.md`](ops/windows-code-signing.md) |
| `scripts/generate-ocx-skill-surface.ts` | [`cli-management.md`](cli-management.md) |
| `scripts/test-run-lock-gate.ts` | [`ops/test-sandbox-cleanup.md`](ops/test-sandbox-cleanup.md) |
| `scripts/test-run-lock.ts` | [`ops/test-sandbox-cleanup.md`](ops/test-sandbox-cleanup.md) |
| `services/telemetry-collector/` | [`telemetry.md`](telemetry.md) |
| `skills/ocx/` | [`cli-management.md`](cli-management.md) |
| `src/adapters/` | [`runtime.md`](runtime.md)<br>[`transports/byte-accounting.md`](transports/byte-accounting.md)<br>[`transports/native-reasoning-retention.md`](transports/native-reasoning-retention.md)<br>[`transports/responses-wire-shapes.md`](transports/responses-wire-shapes.md)<br>[`transports/inventory.md`](transports/inventory.md)<br>[`data-planes/inbound-compat.md`](data-planes/inbound-compat.md)<br>[`providers/anthropic-progress.md`](providers/anthropic-progress.md)<br>[`providers/anthropic-per-message-effort.md`](providers/anthropic-per-message-effort.md)<br>[`providers/claude-cli-replay.md`](providers/claude-cli-replay.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md)<br>[`providers/cursor.md`](providers/cursor.md)<br>[`providers/chat-compat.md`](providers/chat-compat.md)<br>[`adapters/registry.md`](adapters/registry.md) |
| `src/adapters/acp-core/` | [`providers/grok-acp.md`](providers/grok-acp.md)<br>[`providers/acp-parked-tools.md`](providers/acp-parked-tools.md) |
| `src/adapters/agy-acp/` | [`providers/antigravity-acp.md`](providers/antigravity-acp.md) |
| `src/adapters/anthropic-rejection-memo.ts` | [`transports/anthropic-thinking-recovery.md`](transports/anthropic-thinking-recovery.md) |
| `src/adapters/anthropic-replay.ts` | [`transports/anthropic-thinking-recovery.md`](transports/anthropic-thinking-recovery.md) |
| `src/adapters/anthropic-tool-catalog.ts` | [`transports/anthropic-thinking-recovery.md`](transports/anthropic-thinking-recovery.md) |
| `src/adapters/anthropic.ts` | [`providers/anthropic-cache-lifecycle.md`](providers/anthropic-cache-lifecycle.md) |
| `src/adapters/base.ts` | [`providers/completed-tool-blocks.md`](providers/completed-tool-blocks.md) |
| `src/adapters/codex-app-server/` | [`providers/codex-app-server.md`](providers/codex-app-server.md) |
| `src/adapters/cursor-acp/` | [`providers/cursor-acp.md`](providers/cursor-acp.md) |
| `src/adapters/dsh-account.ts` | [`providers/dsh-account.md`](providers/dsh-account.md) |
| `src/adapters/google-error-details.ts` | [`providers/google.md`](providers/google.md) |
| `src/adapters/grok-acp/` | [`providers/grok-acp.md`](providers/grok-acp.md) |
| `src/adapters/kiro/` | [`providers/kiro.md`](providers/kiro.md) |
| `src/adapters/m365-copilot.ts` | [`providers/m365-copilot.md`](providers/m365-copilot.md) |
| `src/adapters/m365-copilot/` | [`providers/m365-copilot.md`](providers/m365-copilot.md) |
| `src/adapters/openai-chat.ts` | [`providers/completed-tool-blocks.md`](providers/completed-tool-blocks.md)<br>[`providers/mimo-bare-calls.md`](providers/mimo-bare-calls.md) |
| `src/adapters/openai-chat/` | [`providers/lm-studio-chat.md`](providers/lm-studio-chat.md)<br>[`providers/mimo-bare-calls.md`](providers/mimo-bare-calls.md) |
| `src/adapters/openai-chat/completed-tool-blocks.ts` | [`providers/completed-tool-blocks.md`](providers/completed-tool-blocks.md) |
| `src/adapters/openai-chat/destination-policy.ts` | [`providers/mistral-chat.md`](providers/mistral-chat.md) |
| `src/adapters/openai-chat/messages.ts` | [`providers/chat-compat.md`](providers/chat-compat.md) |
| `src/adapters/openai-chat/native-content.ts` | [`providers/mistral-chat.md`](providers/mistral-chat.md) |
| `src/adapters/openai-chat/qwen-code-mode.ts` | [`providers/chat-compat.md`](providers/chat-compat.md) |
| `src/adapters/openai-chat/required-tool-result.ts` | [`providers/chat-required-tool-results.md`](providers/chat-required-tool-results.md) |
| `src/adapters/openai-chat/serialized-tool-call-content.ts` | [`providers/completed-tool-blocks.md`](providers/completed-tool-blocks.md) |
| `src/adapters/openai-responses/` | [`transports/response-citations.md`](transports/response-citations.md) |
| `src/adapters/openai-responses/opengateway-input.ts` | [`providers/opengateway.md`](providers/opengateway.md) |
| `src/adapters/openai-responses/passthrough.ts` | [`transports/compaction-protection.md`](transports/compaction-protection.md)<br>[`transports/responses-citations.md`](transports/responses-citations.md)<br>[`providers/codex-installation-identity.md`](providers/codex-installation-identity.md)<br>[`providers/opengateway.md`](providers/opengateway.md)<br>[`providers/zai-image-detail.md`](providers/zai-image-detail.md) |
| `src/adapters/openai-responses/persistent-mode-input.ts` | [`catalog-effort-clamp.md`](catalog-effort-clamp.md) |
| `src/adapters/openai-responses/request-strips.ts` | [`transports/responses-citations.md`](transports/responses-citations.md) |
| `src/adapters/openai-responses/tool-schema.ts` | [`providers/hosted-tool-denials.md`](providers/hosted-tool-denials.md) |
| `src/adapters/openai-responses/transport.ts` | [`providers/codex-installation-identity.md`](providers/codex-installation-identity.md) |
| `src/adapters/openai-responses/zai-input.ts` | [`providers/zai-image-detail.md`](providers/zai-image-detail.md) |
| `src/adapters/registry.ts` | [`data-planes/embeddings.md`](data-planes/embeddings.md) |
| `src/adapters/step-cli/` | [`providers/step-cli-transport.md`](providers/step-cli-transport.md) |
| `src/adapters/unique-tool-call-ids.ts` | [`providers/completed-tool-blocks.md`](providers/completed-tool-blocks.md) |
| `src/adapters/vibe-acp/` | [`providers/mistral-vibe-acp.md`](providers/mistral-vibe-acp.md) |
| `src/adapters/workbuddy-schema.ts` | [`providers/workbuddy.md`](providers/workbuddy.md) |
| `src/adapters/workbuddy.ts` | [`providers/workbuddy.md`](providers/workbuddy.md) |
| `src/advisor/` | [`advisor.md`](advisor.md) |
| `src/agy-delegation/` | [`agy-delegation.md`](agy-delegation.md) |
| `src/bridge.ts` | [`transports/responses.md`](transports/responses.md) |
| `src/bridge/` | [`transports/response-citations.md`](transports/response-citations.md)<br>[`transports/responses.md`](transports/responses.md)<br>[`transports/responses-wire-shapes.md`](transports/responses-wire-shapes.md)<br>[`providers/anthropic-progress.md`](providers/anthropic-progress.md) |
| `src/bridge/max-output-completion.ts` | [`transports/max-output-completion.md`](transports/max-output-completion.md) |
| `src/bridge/response-json.ts` | [`transports/max-output-completion.md`](transports/max-output-completion.md) |
| `src/bridge/sse.ts` | [`transports/response-turn-membership.md`](transports/response-turn-membership.md)<br>[`transports/max-output-completion.md`](transports/max-output-completion.md) |
| `src/chat/` | [`runtime.md`](runtime.md)<br>[`transports/byte-accounting.md`](transports/byte-accounting.md)<br>[`transports/inventory.md`](transports/inventory.md)<br>[`data-planes/inbound-compat.md`](data-planes/inbound-compat.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md)<br>[`providers/chat-compat.md`](providers/chat-compat.md) |
| `src/chat/failure-verdict.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/chat/reasoning-details.ts` | [`data-planes/chat-reasoning-details.md`](data-planes/chat-reasoning-details.md) |
| `src/chatgpt/` | [`clients/chatgpt-desktop.md`](clients/chatgpt-desktop.md) |
| `src/claude/` | [`runtime.md`](runtime.md)<br>[`transports/native-reasoning-retention.md`](transports/native-reasoning-retention.md)<br>[`data-planes/claude-tool-loading.md`](data-planes/claude-tool-loading.md)<br>[`providers/anthropic-progress.md`](providers/anthropic-progress.md)<br>[`clients/claude-desktop.md`](clients/claude-desktop.md)<br>[`clients/claude-remote-1p.md`](clients/claude-remote-1p.md)<br>[`clients/connections.md`](clients/connections.md)<br>[`clients/claude-desktop-config-reads.md`](clients/claude-desktop-config-reads.md)<br>[`clients/claude-desktop-model-visibility.md`](clients/claude-desktop-model-visibility.md) |
| `src/claude/failure-verdict.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/claude/outbound.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/claude/persistent-mode.ts` | [`catalog-effort-clamp.md`](catalog-effort-clamp.md) |
| `src/cli.ts` | [`runtime.md`](runtime.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md) |
| `src/cli/` | [`runtime.md`](runtime.md)<br>[`config.md`](config.md)<br>[`remote-messaging.md`](remote-messaging.md)<br>[`local-messaging.md`](local-messaging.md)<br>[`fallback-policy.md`](fallback-policy.md)<br>[`cli-management.md`](cli-management.md)<br>[`provider-completion-diagnostic.md`](provider-completion-diagnostic.md)<br>[`clients/export-model-names.md`](clients/export-model-names.md)<br>[`clients/integrations.md`](clients/integrations.md)<br>[`clients/codex-desktop.md`](clients/codex-desktop.md)<br>[`clients/chatgpt-desktop.md`](clients/chatgpt-desktop.md)<br>[`clients/claude-desktop.md`](clients/claude-desktop.md)<br>[`clients/claude-remote-1p.md`](clients/claude-remote-1p.md)<br>[`clients/hermes.md`](clients/hermes.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md) |
| `src/cli/access.ts` | [`api-key-policies.md`](api-key-policies.md) |
| `src/cli/account-preservation.ts` | [`providers/openai-signed-in-preservation.md`](providers/openai-signed-in-preservation.md) |
| `src/cli/agy-delegation-env.ts` | [`providers/antigravity-acp.md`](providers/antigravity-acp.md) |
| `src/cli/agy-task-command.ts` | [`agy-delegation.md`](agy-delegation.md) |
| `src/cli/alias.ts` | [`routing-policy.md`](routing-policy.md) |
| `src/cli/codex-cli-update.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/cli/codex-provider.ts` | [`codex-provider-routing.md`](codex-provider-routing.md) |
| `src/cli/desktop-runtime-guidance.ts` | [`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `src/cli/ensure-desktop-cold-start.ts` | [`desktop-recovery.md`](desktop-recovery.md) |
| `src/cli/gateway-client-command.ts` | [`clients/antigravity-gateway.md`](clients/antigravity-gateway.md) |
| `src/cli/link-apply-restart.ts` | [`remote-link.md`](remote-link.md) |
| `src/cli/link-child-ops.ts` | [`remote-link.md`](remote-link.md) |
| `src/cli/link-ephemeral.ts` | [`remote-link.md`](remote-link.md) |
| `src/cli/link-local-control.ts` | [`remote-link.md`](remote-link.md) |
| `src/cli/link-recover.ts` | [`remote-link.md`](remote-link.md) |
| `src/cli/link-routes.ts` | [`remote-link.md`](remote-link.md) |
| `src/cli/link-status-child.ts` | [`remote-link.md`](remote-link.md) |
| `src/cli/models-runtime.ts` | [`pricing.md`](pricing.md) |
| `src/cli/status-codex-settings.ts` | [`remote-link.md`](remote-link.md) |
| `src/cli/status-link.ts` | [`remote-link.md`](remote-link.md) |
| `src/cli/stop-windows-checked.ts` | [`ops/windows-checked-stop.md`](ops/windows-checked-stop.md) |
| `src/cli/storage-ledger.ts` | [`usage-ledger-storage.md`](usage-ledger-storage.md) |
| `src/cli/telemetry.ts` | [`telemetry.md`](telemetry.md) |
| `src/cli/update-restart.ts` | [`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `src/client/` | [`runtime.md`](runtime.md)<br>[`fallback-policy.md`](fallback-policy.md)<br>[`clients/claude-desktop.md`](clients/claude-desktop.md)<br>[`clients/claude-remote-1p.md`](clients/claude-remote-1p.md) |
| `src/client/hub-client.ts` | [`usage-client-attribution.md`](usage-client-attribution.md) |
| `src/client/hub-relay.ts` | [`remote-link.md`](remote-link.md) |
| `src/client/hub-session.ts` | [`remote-link.md`](remote-link.md) |
| `src/client/link-connection.ts` | [`remote-link.md`](remote-link.md) |
| `src/client/link-home.ts` | [`remote-link.md`](remote-link.md) |
| `src/client/link-management-relay.ts` | [`usage-client-attribution.md`](usage-client-attribution.md) |
| `src/client/link-parity-reporter.ts` | [`remote-link.md`](remote-link.md) |
| `src/client/link-relay.ts` | [`data-planes/replay-refusals.md`](data-planes/replay-refusals.md) |
| `src/client/machine-listener.ts` | [`remote-link.md`](remote-link.md) |
| `src/client/runtime-recycle.ts` | [`remote-link.md`](remote-link.md) |
| `src/client/runtime-restart.ts` | [`remote-link.md`](remote-link.md) |
| `src/client/runtime-rollback.ts` | [`remote-link.md`](remote-link.md) |
| `src/clients/` | [`clients/integrations.md`](clients/integrations.md)<br>[`clients/qoder.md`](clients/qoder.md)<br>[`clients/client-support-matrix.md`](clients/client-support-matrix.md)<br>[`clients/t3code.md`](clients/t3code.md)<br>[`clients/github-copilot-app.md`](clients/github-copilot-app.md)<br>[`clients/github-copilot.md`](clients/github-copilot.md) |
| `src/clients/config-export.ts` | [`transports/timeouts.md`](transports/timeouts.md)<br>[`clients/export-model-names.md`](clients/export-model-names.md)<br>[`clients/omo-export-dialect.md`](clients/omo-export-dialect.md) |
| `src/clients/config-export/` | [`clients/export-model-names.md`](clients/export-model-names.md) |
| `src/clients/config-export/opencode.ts` | [`transports/timeouts.md`](transports/timeouts.md) |
| `src/clients/orca/` | [`clients/orca.md`](clients/orca.md) |
| `src/codex/` | [`runtime.md`](runtime.md)<br>[`config.md`](config.md)<br>[`codex-home.md`](codex-home.md)<br>[`codex-prompts.md`](codex-prompts.md)<br>[`catalog.md`](catalog.md)<br>[`subagents.md`](subagents.md)<br>[`subagent-capacity.md`](subagent-capacity.md)<br>[`transports/responses-failover.md`](transports/responses-failover.md)<br>[`fallback-policy.md`](fallback-policy.md)<br>[`providers/openai-tiers.md`](providers/openai-tiers.md)<br>[`providers/openai-accounts.md`](providers/openai-accounts.md)<br>[`gui-and-management-api.md`](gui-and-management-api.md)<br>[`dashboard-and-usage.md`](dashboard-and-usage.md)<br>[`clients/codex-desktop.md`](clients/codex-desktop.md)<br>[`clients/chatgpt-desktop.md`](clients/chatgpt-desktop.md)<br>[`clients/connections.md`](clients/connections.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md) |
| `src/codex/account-pause.ts` | [`account-auto-pause.md`](account-auto-pause.md) |
| `src/codex/account-preservation.ts` | [`providers/openai-signed-in-preservation.md`](providers/openai-signed-in-preservation.md) |
| `src/codex/account-resume-health.ts` | [`account-auto-pause.md`](account-auto-pause.md) |
| `src/codex/affinity-debug.ts` | [`providers/codex-installation-identity.md`](providers/codex-installation-identity.md) |
| `src/codex/app-server-processes.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/auth-api/account-preservation.ts` | [`providers/openai-signed-in-preservation.md`](providers/openai-signed-in-preservation.md) |
| `src/codex/auth-api/pool-mode-gate.ts` | [`providers/pool-credit-renewal.md`](providers/pool-credit-renewal.md) |
| `src/codex/auth-context-provider.ts` | [`providers/codex-installation-identity.md`](providers/codex-installation-identity.md) |
| `src/codex/auth-context.ts` | [`providers/codex-installation-identity.md`](providers/codex-installation-identity.md)<br>[`providers/codex-request-owned-affinity.md`](providers/codex-request-owned-affinity.md) |
| `src/codex/catalog/effort.ts` | [`catalog-vendor-context.md`](catalog-vendor-context.md)<br>[`catalog-effort-clamp.md`](catalog-effort-clamp.md) |
| `src/codex/catalog/m365-copilot-models.ts` | [`providers/m365-copilot.md`](providers/m365-copilot.md) |
| `src/codex/catalog/model-hints.ts` | [`catalog-vendor-context.md`](catalog-vendor-context.md) |
| `src/codex/catalog/model-visibility.ts` | [`data-planes/embeddings.md`](data-planes/embeddings.md) |
| `src/codex/catalog/ownership.ts` | [`catalog-routed-ownership.md`](catalog-routed-ownership.md) |
| `src/codex/catalog/parsing.ts` | [`catalog-vendor-context.md`](catalog-vendor-context.md) |
| `src/codex/catalog/provider-models.ts` | [`data-planes/embeddings.md`](data-planes/embeddings.md) |
| `src/codex/catalog/routed-defaults.ts` | [`catalog-routed-defaults.md`](catalog-routed-defaults.md) |
| `src/codex/catalog/routed-gather.ts` | [`catalog-vendor-context.md`](catalog-vendor-context.md)<br>[`providers/opengateway.md`](providers/opengateway.md) |
| `src/codex/catalog/vendor-context.ts` | [`catalog-vendor-context.md`](catalog-vendor-context.md) |
| `src/codex/cli-update-apply.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-update-artifacts.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-update-files.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-update-inspection-context.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-update-job-execution.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-update-job-store-windows.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-update-job-worker.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-update-job.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-update-lease.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-update-plan.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-update-recovery-cleanup.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-update-recovery.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-update-selection-gate.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-update-windows-apply.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-update-windows-layout.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-update-windows-observation.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-update-windows-paths.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-update-worker-recovery.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-update-worker.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-windows-plan-provenance.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/cli-windows-standalone-provenance.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/forward-transport-headers.ts` | [`providers/codex-installation-identity.md`](providers/codex-installation-identity.md) |
| `src/codex/installation-id.ts` | [`providers/codex-installation-identity.md`](providers/codex-installation-identity.md) |
| `src/codex/main-account.ts` | [`providers/native-main-login-retention.md`](providers/native-main-login-retention.md) |
| `src/codex/native-main-credentials.ts` | [`providers/native-main-login-retention.md`](providers/native-main-login-retention.md) |
| `src/codex/provider-routing.ts` | [`codex-provider-routing.md`](codex-provider-routing.md) |
| `src/codex/quota-observation-freshness.ts` | [`providers/reset-near-weighted.md`](providers/reset-near-weighted.md) |
| `src/codex/quota.ts` | [`quota-snapshots.md`](quota-snapshots.md) |
| `src/codex/request-owned-affinity.ts` | [`providers/codex-request-owned-affinity.md`](providers/codex-request-owned-affinity.md) |
| `src/codex/request-owned-main-pin.ts` | [`providers/codex-request-owned-affinity.md`](providers/codex-request-owned-affinity.md) |
| `src/codex/routing/selection.ts` | [`providers/codex-round-robin-placement.md`](providers/codex-round-robin-placement.md)<br>[`providers/reset-near-weighted.md`](providers/reset-near-weighted.md) |
| `src/codex/routing/thread-affinity-store.ts` | [`providers/codex-pool-affinity.md`](providers/codex-pool-affinity.md) |
| `src/codex/routing/thread-affinity.ts` | [`providers/codex-pool-affinity.md`](providers/codex-pool-affinity.md) |
| `src/codex/runtime.ts` | [`catalog-effort-clamp.md`](catalog-effort-clamp.md) |
| `src/codex/shim.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/signed-in-identity.ts` | [`providers/openai-signed-in-preservation.md`](providers/openai-signed-in-preservation.md) |
| `src/codex/windows-cli-child-native.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/windows-cli-child-pipe.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/windows-cli-child.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/windows-cli-recovery-guardian.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/windows-cli-recovery.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/windows-installation-files.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/codex/windows-npm-execution.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/combos/` | [`runtime.md`](runtime.md)<br>[`fallback-policy.md`](fallback-policy.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md)<br>[`providers/jev-decision.md`](providers/jev-decision.md) |
| `src/combos/request-capability.ts` | [`ops/service-logging.md`](ops/service-logging.md) |
| `src/combos/request.ts` | [`ops/service-logging.md`](ops/service-logging.md) |
| `src/combos/resolve.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md)<br>[`ops/service-logging.md`](ops/service-logging.md) |
| `src/companion/` | [`overview.md`](overview.md)<br>[`gui-and-management-api.md`](gui-and-management-api.md)<br>[`companion.md`](companion.md) |
| `src/compatibility/` | [`runtime.md`](runtime.md)<br>[`adapters/compatibility-contracts.md`](adapters/compatibility-contracts.md) |
| `src/config.ts` | [`overview.md`](overview.md)<br>[`runtime.md`](runtime.md)<br>[`config.md`](config.md)<br>[`providers/openai-accounts.md`](providers/openai-accounts.md) |
| `src/config/` | [`runtime.md`](runtime.md)<br>[`config.md`](config.md)<br>[`transports/native-reasoning-retention.md`](transports/native-reasoning-retention.md)<br>[`fallback-policy.md`](fallback-policy.md)<br>[`transports/upload-reduction.md`](transports/upload-reduction.md)<br>[`providers/lm-studio-chat.md`](providers/lm-studio-chat.md) |
| `src/config/account-auto-pause-revisions.ts` | [`account-auto-pause.md`](account-auto-pause.md) |
| `src/config/diagnostics.ts` | [`transports/compaction-protection.md`](transports/compaction-protection.md) |
| `src/config/live-reconcile.ts` | [`pricing.md`](pricing.md) |
| `src/config/load-degrade.ts` | [`transports/compaction-protection.md`](transports/compaction-protection.md) |
| `src/config/persisted-mutation.ts` | [`runtime.md`](runtime.md) |
| `src/config/persisted-projections.ts` | [`codex-reserve-capability.md`](codex-reserve-capability.md) |
| `src/config/reserve-capability.ts` | [`codex-reserve-capability.md`](codex-reserve-capability.md) |
| `src/config/schema/account-auto-pause.ts` | [`account-auto-pause.md`](account-auto-pause.md) |
| `src/config/schema/agy-acp-references.ts` | [`providers/antigravity-acp.md`](providers/antigravity-acp.md) |
| `src/config/schema/compaction-protection.ts` | [`transports/compaction-protection.md`](transports/compaction-protection.md) |
| `src/config/schema/config-schema.ts` | [`transports/compaction-protection.md`](transports/compaction-protection.md)<br>[`transports/max-output-completion.md`](transports/max-output-completion.md)<br>[`clients/omo-export-dialect.md`](clients/omo-export-dialect.md) |
| `src/config/schema/leaf-validators.ts` | [`transports/timeouts.md`](transports/timeouts.md)<br>[`data-planes/embeddings.md`](data-planes/embeddings.md)<br>[`providers/hosted-tool-denials.md`](providers/hosted-tool-denials.md)<br>[`api-key-policies.md`](api-key-policies.md)<br>[`pricing.md`](pricing.md)<br>[`clients/omo-export-dialect.md`](clients/omo-export-dialect.md) |
| `src/config/schema/routed-catalog-defaults.ts` | [`catalog-routed-defaults.md`](catalog-routed-defaults.md) |
| `src/config/schema/vibe-acp-references.ts` | [`providers/mistral-vibe-acp.md`](providers/mistral-vibe-acp.md) |
| `src/config/telemetry-carry.ts` | [`telemetry.md`](telemetry.md) |
| `src/desktop-update/` | [`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `src/generated/` | [`runtime.md`](runtime.md) |
| `src/github/` | [`runtime.md`](runtime.md) |
| `src/grok/` | [`runtime.md`](runtime.md) |
| `src/images/` | [`runtime.md`](runtime.md)<br>[`transports/inventory.md`](transports/inventory.md)<br>[`providers/anthropic-progress.md`](providers/anthropic-progress.md) |
| `src/images/loop.ts` | [`providers/anthropic-cache-lifecycle.md`](providers/anthropic-cache-lifecycle.md) |
| `src/index.ts` | [`runtime.md`](runtime.md) |
| `src/integrations/` | [`clients/export-model-names.md`](clients/export-model-names.md)<br>[`clients/integrations.md`](clients/integrations.md)<br>[`clients/connections.md`](clients/connections.md)<br>[`clients/hermes.md`](clients/hermes.md)<br>[`clients/qoder.md`](clients/qoder.md)<br>[`clients/client-support-matrix.md`](clients/client-support-matrix.md)<br>[`clients/t3code.md`](clients/t3code.md)<br>[`clients/github-copilot-app.md`](clients/github-copilot-app.md)<br>[`clients/github-copilot.md`](clients/github-copilot.md) |
| `src/integrations/gateway-clients/` | [`clients/antigravity-gateway.md`](clients/antigravity-gateway.md) |
| `src/lab/` | [`runtime.md`](runtime.md)<br>[`adapters/compatibility-lab.md`](adapters/compatibility-lab.md) |
| `src/lib/` | [`overview.md`](overview.md)<br>[`runtime.md`](runtime.md)<br>[`transports/byte-accounting.md`](transports/byte-accounting.md)<br>[`transports/responses-wire-shapes.md`](transports/responses-wire-shapes.md)<br>[`transports/responses-failover.md`](transports/responses-failover.md)<br>[`transports/responses-spend.md`](transports/responses-spend.md)<br>[`transports/inventory.md`](transports/inventory.md)<br>[`gui-and-management-api.md`](gui-and-management-api.md)<br>[`dashboard-and-usage.md`](dashboard-and-usage.md)<br>[`clients/integrations.md`](clients/integrations.md)<br>[`clients/connections.md`](clients/connections.md)<br>[`ops/service-and-sidecars.md`](ops/service-and-sidecars.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md) |
| `src/lib/abort.ts` | [`transports/timeouts.md`](transports/timeouts.md) |
| `src/lib/account-auto-pause-response.ts` | [`account-auto-pause.md`](account-auto-pause.md) |
| `src/lib/advisor-activation.ts` | [`advisor.md`](advisor.md) |
| `src/lib/advisor-model.ts` | [`advisor.md`](advisor.md) |
| `src/lib/bounded-body.ts` | [`transports/timeouts.md`](transports/timeouts.md) |
| `src/lib/client-error-body.ts` | [`transports/compaction-protection.md`](transports/compaction-protection.md)<br>[`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/lib/client-retry-after.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/lib/config-ownership-removal.ts` | [`config-ownership.md`](config-ownership.md) |
| `src/lib/config-ownership.ts` | [`config-ownership.md`](config-ownership.md)<br>[`providers/codex-pool-affinity.md`](providers/codex-pool-affinity.md) |
| `src/lib/decision-quota-sink.ts` | [`providers/jev-decision.md`](providers/jev-decision.md) |
| `src/lib/destination-policy.ts` | [`data-planes/embeddings.md`](data-planes/embeddings.md) |
| `src/lib/durable-sync.ts` | [`usage-ledger-storage.md`](usage-ledger-storage.md) |
| `src/lib/error-destination.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/lib/failure-detail.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/lib/gui-pair-intent.ts` | [`remote-link.md`](remote-link.md) |
| `src/lib/json-container-count.ts` | [`transports/request-container-budget.md`](transports/request-container-budget.md) |
| `src/lib/local-control-socket.ts` | [`remote-link.md`](remote-link.md) |
| `src/lib/local-destinations.ts` | [`api-key-policies.md`](api-key-policies.md) |
| `src/lib/local-upstream.ts` | [`transports/timeouts.md`](transports/timeouts.md) |
| `src/lib/messages-error-body.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/lib/messages-sse-error-presentation.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/lib/model-identity.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/lib/ocx-wasm-bridge.ts` | [`ocx-wasm-bridge.md`](ocx-wasm-bridge.md) |
| `src/lib/response-service-tier.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/lib/sse-idle-keepalive.ts` | [`transports/streaming-health.md`](transports/streaming-health.md) |
| `src/lib/state-store-registrations.ts` | [`transports/responses-state-persistence.md`](transports/responses-state-persistence.md)<br>[`transports/upload-reduction.md`](transports/upload-reduction.md) |
| `src/lib/tool-argument-integers.ts` | [`providers-and-adapters.md`](providers-and-adapters.md) |
| `src/lib/upstream-condition.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/lib/upstream-retry.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md)<br>[`data-planes/replay-refusals.md`](data-planes/replay-refusals.md) |
| `src/lib/upstream-validation-detail.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/lib/windows-owner-acl.ts` | [`codex-cli-update.md`](codex-cli-update.md)<br>[`remote-link.md`](remote-link.md) |
| `src/link/` | [`remote-messaging.md`](remote-messaging.md)<br>[`remote-link.md`](remote-link.md) |
| `src/local-credentials/` | [`remote-link.md`](remote-link.md) |
| `src/messaging/` | [`remote-messaging.md`](remote-messaging.md)<br>[`local-messaging.md`](local-messaging.md) |
| `src/oauth/` | [`runtime.md`](runtime.md)<br>[`transports/inventory.md`](transports/inventory.md)<br>[`providers/generic-account-pool.md`](providers/generic-account-pool.md)<br>[`providers/anthropic-account-thresholds.md`](providers/anthropic-account-thresholds.md)<br>[`providers/oauth-reconciliation.md`](providers/oauth-reconciliation.md)<br>[`providers/oauth-credential-siblings.md`](providers/oauth-credential-siblings.md)<br>[`providers/antigravity-account-import.md`](providers/antigravity-account-import.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md)<br>[`providers/anthropic-account-pool.md`](providers/anthropic-account-pool.md)<br>[`providers/oauth-code-display-login.md`](providers/oauth-code-display-login.md)<br>[`providers/xai-grok.md`](providers/xai-grok.md) |
| `src/oauth/account-auto-pause-policy.ts` | [`account-auto-pause.md`](account-auto-pause.md) |
| `src/oauth/account-auto-pause.ts` | [`account-auto-pause.md`](account-auto-pause.md) |
| `src/oauth/account-resume-health.ts` | [`account-auto-pause.md`](account-auto-pause.md) |
| `src/oauth/anthropic-routing.ts` | [`providers/reset-near-weighted.md`](providers/reset-near-weighted.md) |
| `src/oauth/api-key-pool-preserve.ts` | [`account-auto-pause.md`](account-auto-pause.md) |
| `src/oauth/dsh.ts` | [`providers/dsh-account.md`](providers/dsh-account.md) |
| `src/oauth/generic-account-failover.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/oauth/index.ts` | [`providers/aimlapi.md`](providers/aimlapi.md) |
| `src/oauth/login-cli.ts` | [`providers/meta-muse.md`](providers/meta-muse.md) |
| `src/oauth/m365-copilot-browser.ts` | [`providers/m365-copilot.md`](providers/m365-copilot.md) |
| `src/oauth/m365-copilot-web-session.ts` | [`providers/m365-copilot.md`](providers/m365-copilot.md) |
| `src/oauth/m365-copilot.ts` | [`providers/m365-copilot.md`](providers/m365-copilot.md) |
| `src/oauth/meta-muse-errors.ts` | [`providers/meta-muse.md`](providers/meta-muse.md) |
| `src/oauth/meta-muse-keychain.ts` | [`providers/meta-muse.md`](providers/meta-muse.md) |
| `src/oauth/meta-muse.ts` | [`providers/meta-muse.md`](providers/meta-muse.md) |
| `src/oauth/pool-kernel.ts` | [`providers/reset-near-weighted.md`](providers/reset-near-weighted.md) |
| `src/oauth/workbuddy.ts` | [`providers/workbuddy.md`](providers/workbuddy.md) |
| `src/plugins/` | [`ops/plugins.md`](ops/plugins.md) |
| `src/protocols/` | [`data-planes/protocol-paths.md`](data-planes/protocol-paths.md) |
| `src/protocols/codecs/gemini-interactions.ts` | [`data-planes/gemini-inbound.md`](data-planes/gemini-inbound.md) |
| `src/protocols/codecs/gemini.ts` | [`data-planes/gemini-inbound.md`](data-planes/gemini-inbound.md) |
| `src/protocols/codecs/ollama.ts` | [`data-planes/ollama-inbound.md`](data-planes/ollama-inbound.md) |
| `src/protocols/encoders/adapter-events.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/protocols/encoders/messages.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/protocols/forced-tool-choice.ts` | [`data-planes/forced-tool-choice.md`](data-planes/forced-tool-choice.md) |
| `src/providers/` | [`runtime.md`](runtime.md)<br>[`subagents.md`](subagents.md)<br>[`transports/inventory.md`](transports/inventory.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md)<br>[`providers/anthropic-account-pool.md`](providers/anthropic-account-pool.md)<br>[`providers/xai-grok.md`](providers/xai-grok.md)<br>[`providers/lm-studio-chat.md`](providers/lm-studio-chat.md) |
| `src/providers/account-pool/` | [`providers/generic-account-pool.md`](providers/generic-account-pool.md) |
| `src/providers/account-pool/selector.ts` | [`providers/antigravity-acp.md`](providers/antigravity-acp.md) |
| `src/providers/account-quota-disk.ts` | [`quota-snapshots.md`](quota-snapshots.md) |
| `src/providers/alibaba-region-startup.ts` | [`api-key-policies.md`](api-key-policies.md) |
| `src/providers/anthropic-billing-ownership.ts` | [`providers/anthropic-key-billing.md`](providers/anthropic-key-billing.md) |
| `src/providers/anthropic-billing-recovery.ts` | [`providers/anthropic-key-billing.md`](providers/anthropic-key-billing.md) |
| `src/providers/anthropic-billing-refusal.ts` | [`providers/anthropic-key-billing.md`](providers/anthropic-key-billing.md) |
| `src/providers/anthropic-output-caps.ts` | [`providers/anthropic-output-caps.md`](providers/anthropic-output-caps.md) |
| `src/providers/antigravity-quota-identity.ts` | [`providers/jev-decision.md`](providers/jev-decision.md) |
| `src/providers/api-key-pause.ts` | [`account-auto-pause.md`](account-auto-pause.md) |
| `src/providers/cc-switch-import-bytes.ts` | [`cli-management.md`](cli-management.md) |
| `src/providers/cc-switch-import-source.ts` | [`cli-management.md`](cli-management.md) |
| `src/providers/cc-switch-import.ts` | [`cli-management.md`](cli-management.md) |
| `src/providers/codex-capacity.ts` | [`providers/openai-tiers.md`](providers/openai-tiers.md) |
| `src/providers/default-aliases.ts` | [`routing-policy.md`](routing-policy.md) |
| `src/providers/devin-provider-merge-migration.ts` | [`api-key-policies.md`](api-key-policies.md) |
| `src/providers/dsh-account-destination.ts` | [`providers/dsh-account.md`](providers/dsh-account.md) |
| `src/providers/grok-legacy-oauth.ts` | [`providers/grok-acp.md`](providers/grok-acp.md) |
| `src/providers/m365-copilot-discovery-fetch.ts` | [`providers/m365-copilot.md`](providers/m365-copilot.md) |
| `src/providers/m365-copilot-discovery.ts` | [`providers/m365-copilot.md`](providers/m365-copilot.md) |
| `src/providers/m365-copilot-models.ts` | [`providers/m365-copilot.md`](providers/m365-copilot.md) |
| `src/providers/meta-muse-plan-refusal.ts` | [`providers/meta-muse.md`](providers/meta-muse.md) |
| `src/providers/model-rename-migration.ts` | [`api-key-policies.md`](api-key-policies.md) |
| `src/providers/model-rename-startup.ts` | [`api-key-policies.md`](api-key-policies.md) |
| `src/providers/provider-id-rewrite.ts` | [`api-key-policies.md`](api-key-policies.md) |
| `src/providers/quota-decision-antigravity.ts` | [`providers/jev-decision.md`](providers/jev-decision.md) |
| `src/providers/quota-decision-publication.ts` | [`providers/jev-decision.md`](providers/jev-decision.md) |
| `src/providers/quota-decision-snapshot.ts` | [`providers/jev-decision.md`](providers/jev-decision.md) |
| `src/providers/quota-unified/` | [`unified-quota.md`](unified-quota.md) |
| `src/providers/quota-unified/types.ts` | [`providers/antigravity-acp.md`](providers/antigravity-acp.md) |
| `src/providers/quota/account-cache.ts` | [`providers/reset-near-weighted.md`](providers/reset-near-weighted.md) |
| `src/providers/quota/agy-acp.ts` | [`providers/antigravity-acp.md`](providers/antigravity-acp.md) |
| `src/providers/quota/anthropic-account-quota.ts` | [`providers/anthropic-account-pool.md`](providers/anthropic-account-pool.md) |
| `src/providers/quota/anthropic-cooldown-recovery-worker.ts` | [`providers/anthropic-account-pool.md`](providers/anthropic-account-pool.md) |
| `src/providers/quota/dsh-account.ts` | [`providers/dsh-account.md`](providers/dsh-account.md) |
| `src/providers/quota/workbuddy.ts` | [`providers/workbuddy.md`](providers/workbuddy.md) |
| `src/providers/reasoning-effort-diagnostic.ts` | [`transports/responses-combo-boundaries.md`](transports/responses-combo-boundaries.md) |
| `src/providers/reasoning-metadata.ts` | [`transports/responses-combo-boundaries.md`](transports/responses-combo-boundaries.md) |
| `src/providers/registry-static-headers.ts` | [`providers/aimlapi.md`](providers/aimlapi.md) |
| `src/providers/registry.ts` | [`providers/aimlapi.md`](providers/aimlapi.md) |
| `src/providers/registry/cursor-acp-models.ts` | [`providers/cursor-acp.md`](providers/cursor-acp.md) |
| `src/providers/registry/entries-gateways.ts` | [`providers/aimlapi.md`](providers/aimlapi.md)<br>[`providers/mistral-chat.md`](providers/mistral-chat.md) |
| `src/providers/request-pacing.ts` | [`providers/anthropic-key-billing.md`](providers/anthropic-key-billing.md) |
| `src/providers/routed-config.ts` | [`providers/aimlapi.md`](providers/aimlapi.md) |
| `src/providers/workbuddy-credit-balance.ts` | [`providers/workbuddy.md`](providers/workbuddy.md) |
| `src/providers/workbuddy-models.ts` | [`providers/workbuddy.md`](providers/workbuddy.md) |
| `src/providers/workbuddy.ts` | [`providers/workbuddy.md`](providers/workbuddy.md) |
| `src/quota-pool/` | [`quota-pool.md`](quota-pool.md) |
| `src/quota/` | [`dashboard-and-usage.md`](dashboard-and-usage.md) |
| `src/reasoning-effort.ts` | [`runtime.md`](runtime.md) |
| `src/remote-control/` | [`remote-workspace.md`](remote-workspace.md) |
| `src/remote/` | [`runtime.md`](runtime.md)<br>[`fallback-policy.md`](fallback-policy.md) |
| `src/remote/hub-management-relay.ts` | [`remote-link.md`](remote-link.md) |
| `src/remote/hub-usage.ts` | [`usage-client-attribution.md`](usage-client-attribution.md) |
| `src/responses/` | [`runtime.md`](runtime.md)<br>[`transports/byte-accounting.md`](transports/byte-accounting.md)<br>[`transports/responses.md`](transports/responses.md)<br>[`transports/native-reasoning-retention.md`](transports/native-reasoning-retention.md)<br>[`transports/responses-wire-shapes.md`](transports/responses-wire-shapes.md)<br>[`providers/anthropic-progress.md`](providers/anthropic-progress.md)<br>[`providers/anthropic-per-message-effort.md`](providers/anthropic-per-message-effort.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md)<br>[`providers/kiro.md`](providers/kiro.md)<br>[`providers/xai-grok.md`](providers/xai-grok.md)<br>[`providers/chat-compat.md`](providers/chat-compat.md) |
| `src/responses/compaction-history-budget.ts` | [`transports/compaction-protection.md`](transports/compaction-protection.md) |
| `src/responses/hosted-tool-policy.ts` | [`providers/hosted-tool-denials.md`](providers/hosted-tool-denials.md) |
| `src/responses/reasoning-replay-cache.ts` | [`transports/anthropic-thinking-recovery.md`](transports/anthropic-thinking-recovery.md) |
| `src/responses/state.ts` | [`transports/responses-state-persistence.md`](transports/responses-state-persistence.md) |
| `src/responses/state/delta-journal.ts` | [`transports/responses-state-persistence.md`](transports/responses-state-persistence.md) |
| `src/responses/state/persist-writer.ts` | [`transports/responses-state-persistence.md`](transports/responses-state-persistence.md) |
| `src/responses/state/persistence-mode.ts` | [`transports/responses-state-persistence.md`](transports/responses-state-persistence.md) |
| `src/responses/state/snapshot-codec.ts` | [`transports/responses-state-persistence.md`](transports/responses-state-persistence.md) |
| `src/responses/state/snapshot-select.ts` | [`transports/responses-state-persistence.md`](transports/responses-state-persistence.md) |
| `src/responses/state/spill-inspect.ts` | [`transports/responses-state-persistence.md`](transports/responses-state-persistence.md) |
| `src/responses/state/spill-queue.ts` | [`transports/responses-state-persistence.md`](transports/responses-state-persistence.md) |
| `src/responses/state/temp-recovery.ts` | [`transports/responses-state-persistence.md`](transports/responses-state-persistence.md) |
| `src/responses/turn-membership.ts` | [`transports/response-turn-membership.md`](transports/response-turn-membership.md) |
| `src/router.ts` | [`runtime.md`](runtime.md)<br>[`routing-policy.md`](routing-policy.md) |
| `src/routing/` | [`catalog.md`](catalog.md)<br>[`fallback-policy.md`](fallback-policy.md) |
| `src/routing/health.ts` | [`providers/generic-account-pool.md`](providers/generic-account-pool.md) |
| `src/routing/history/` | [`request-history-index.md`](request-history-index.md) |
| `src/routing/machine-weighted-routing.ts` | [`providers/reset-near-weighted.md`](providers/reset-near-weighted.md) |
| `src/server/` | [`runtime.md`](runtime.md)<br>[`codex-prompts.md`](codex-prompts.md)<br>[`catalog.md`](catalog.md)<br>[`subagents.md`](subagents.md)<br>[`transports/timeouts.md`](transports/timeouts.md)<br>[`transports/byte-accounting.md`](transports/byte-accounting.md)<br>[`transports/responses.md`](transports/responses.md)<br>[`transports/native-reasoning-retention.md`](transports/native-reasoning-retention.md)<br>[`transports/responses-wire-shapes.md`](transports/responses-wire-shapes.md)<br>[`transports/responses-failover.md`](transports/responses-failover.md)<br>[`transports/responses-combo-boundaries.md`](transports/responses-combo-boundaries.md)<br>[`transports/policy-fallback.md`](transports/policy-fallback.md)<br>[`transports/streaming-health.md`](transports/streaming-health.md)<br>[`transports/inventory.md`](transports/inventory.md)<br>[`data-planes/images.md`](data-planes/images.md)<br>[`data-planes/embeddings.md`](data-planes/embeddings.md)<br>[`data-planes/inbound-compat.md`](data-planes/inbound-compat.md)<br>[`fallback-policy.md`](fallback-policy.md)<br>[`providers/generic-account-pool.md`](providers/generic-account-pool.md)<br>[`providers/anthropic-progress.md`](providers/anthropic-progress.md)<br>[`providers/anthropic-per-message-effort.md`](providers/anthropic-per-message-effort.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md)<br>[`providers/jev-decision.md`](providers/jev-decision.md)<br>[`providers/xai-grok.md`](providers/xai-grok.md)<br>[`adapters/registry.md`](adapters/registry.md)<br>[`gui-and-management-api.md`](gui-and-management-api.md)<br>[`provider-completion-diagnostic.md`](provider-completion-diagnostic.md)<br>[`dashboard-and-usage.md`](dashboard-and-usage.md)<br>[`clients/claude-desktop.md`](clients/claude-desktop.md)<br>[`clients/claude-remote-1p.md`](clients/claude-remote-1p.md)<br>[`clients/connections.md`](clients/connections.md)<br>[`clients/claude-desktop-model-visibility.md`](clients/claude-desktop-model-visibility.md)<br>[`clients/hermes.md`](clients/hermes.md)<br>[`ops/service-and-sidecars.md`](ops/service-and-sidecars.md) |
| `src/server/admission-model-scope.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md)<br>[`api-key-policies.md`](api-key-policies.md) |
| `src/server/admitted-http-turn.ts` | [`transports/request-container-budget.md`](transports/request-container-budget.md)<br>[`data-planes/ollama-inbound.md`](data-planes/ollama-inbound.md) |
| `src/server/advisor-admission-scope.ts` | [`advisor.md`](advisor.md) |
| `src/server/advisor-destination.ts` | [`advisor.md`](advisor.md) |
| `src/server/anthropic-rate-limit-headers.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/server/api-key-budgets/` | [`api-key-policies.md`](api-key-policies.md) |
| `src/server/audio-dictation.ts` | [`providers/codex-installation-identity.md`](providers/codex-installation-identity.md) |
| `src/server/audio-live.ts` | [`providers/codex-installation-identity.md`](providers/codex-installation-identity.md) |
| `src/server/auth-cors.ts` | [`transports/response-turn-membership.md`](transports/response-turn-membership.md)<br>[`providers/lm-studio-chat.md`](providers/lm-studio-chat.md)<br>[`providers/hosted-tool-denials.md`](providers/hosted-tool-denials.md)<br>[`api-key-policies.md`](api-key-policies.md) |
| `src/server/background-lifecycle.ts` | [`telemetry.md`](telemetry.md) |
| `src/server/capture-admission-policy.ts` | [`advisor.md`](advisor.md)<br>[`api-key-policies.md`](api-key-policies.md) |
| `src/server/chat-native-eligibility.ts` | [`advisor.md`](advisor.md)<br>[`data-planes/chat-reasoning-details.md`](data-planes/chat-reasoning-details.md) |
| `src/server/claude-messages.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md)<br>[`providers/codex-installation-identity.md`](providers/codex-installation-identity.md) |
| `src/server/context-history.ts` | [`providers/codex-installation-identity.md`](providers/codex-installation-identity.md) |
| `src/server/gemini-inbound.ts` | [`data-planes/gemini-inbound.md`](data-planes/gemini-inbound.md)<br>[`api-key-policies.md`](api-key-policies.md) |
| `src/server/gemini-interactions-inbound.ts` | [`data-planes/gemini-inbound.md`](data-planes/gemini-inbound.md) |
| `src/server/gemini-interactions-store.ts` | [`data-planes/gemini-inbound.md`](data-planes/gemini-inbound.md) |
| `src/server/gemini-native-catalog.ts` | [`data-planes/gemini-native.md`](data-planes/gemini-native.md) |
| `src/server/gemini-native-log.ts` | [`data-planes/gemini-native.md`](data-planes/gemini-native.md) |
| `src/server/gemini-native-paths.ts` | [`data-planes/gemini-inbound.md`](data-planes/gemini-inbound.md) |
| `src/server/gemini-native-wire.ts` | [`data-planes/gemini-native.md`](data-planes/gemini-native.md) |
| `src/server/gemini-native.ts` | [`data-planes/gemini-native.md`](data-planes/gemini-native.md) |
| `src/server/gui-pair-delivery.ts` | [`remote-link.md`](remote-link.md) |
| `src/server/hub-relay-auth.ts` | [`remote-link.md`](remote-link.md)<br>[`api-key-policies.md`](api-key-policies.md) |
| `src/server/hub-usage-windows.ts` | [`api-key-policies.md`](api-key-policies.md) |
| `src/server/hub-usage.ts` | [`usage-client-attribution.md`](usage-client-attribution.md) |
| `src/server/images.ts` | [`providers/codex-installation-identity.md`](providers/codex-installation-identity.md) |
| `src/server/index.ts` | [`adapters/compatibility-lab.md`](adapters/compatibility-lab.md) |
| `src/server/index/` | [`usage-client-attribution.md`](usage-client-attribution.md) |
| `src/server/index/chat-listener-admission-policy.ts` | [`api-key-policies.md`](api-key-policies.md) |
| `src/server/index/gemini-routes.ts` | [`data-planes/gemini-native.md`](data-planes/gemini-native.md)<br>[`data-planes/gemini-inbound.md`](data-planes/gemini-inbound.md) |
| `src/server/index/key-scoped-reads.ts` | [`api-key-policies.md`](api-key-policies.md) |
| `src/server/index/link-management.ts` | [`remote-link.md`](remote-link.md) |
| `src/server/index/link-websocket-limits.ts` | [`remote-link.md`](remote-link.md) |
| `src/server/index/link-websocket.ts` | [`remote-link.md`](remote-link.md) |
| `src/server/index/live-sideband-admission.ts` | [`api-key-policies.md`](api-key-policies.md) |
| `src/server/index/live-sideband.ts` | [`providers/codex-installation-identity.md`](providers/codex-installation-identity.md) |
| `src/server/index/local-control-listener.ts` | [`remote-link.md`](remote-link.md) |
| `src/server/index/ollama-routes.ts` | [`data-planes/ollama-inbound.md`](data-planes/ollama-inbound.md) |
| `src/server/index/optional-listeners.ts` | [`api-key-policies.md`](api-key-policies.md) |
| `src/server/index/passive-management-read.ts` | [`remote-link.md`](remote-link.md) |
| `src/server/index/serve-models-route.ts` | [`routing-policy.md`](routing-policy.md) |
| `src/server/index/serve-options.ts` | [`routing-policy.md`](routing-policy.md)<br>[`providers/codex-installation-identity.md`](providers/codex-installation-identity.md) |
| `src/server/index/startup-warnings.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/server/index/websocket-handler.ts` | [`transports/request-container-budget.md`](transports/request-container-budget.md)<br>[`providers/codex-installation-identity.md`](providers/codex-installation-identity.md)<br>[`api-key-policies.md`](api-key-policies.md) |
| `src/server/inference/advisor-diagnostics.ts` | [`advisor.md`](advisor.md) |
| `src/server/link-turn.ts` | [`remote-link.md`](remote-link.md) |
| `src/server/live.ts` | [`providers/codex-installation-identity.md`](providers/codex-installation-identity.md) |
| `src/server/management/` | [`providers/oauth-code-display-login.md`](providers/oauth-code-display-login.md)<br>[`providers/lm-studio-chat.md`](providers/lm-studio-chat.md)<br>[`clients/export-model-names.md`](clients/export-model-names.md) |
| `src/server/management/advisor-routes.ts` | [`advisor.md`](advisor.md) |
| `src/server/management/agy-account-routes.ts` | [`providers/antigravity-acp.md`](providers/antigravity-acp.md) |
| `src/server/management/anthropic-pool-settings.ts` | [`providers/anthropic-account-pool.md`](providers/anthropic-account-pool.md) |
| `src/server/management/codex-cli-update-routes.ts` | [`codex-cli-update.md`](codex-cli-update.md) |
| `src/server/management/codex-role-auto-assign.ts` | [`api-key-policies.md`](api-key-policies.md) |
| `src/server/management/companion-routes.ts` | [`desktop-shell.md`](desktop-shell.md) |
| `src/server/management/consent-session.ts` | [`telemetry.md`](telemetry.md) |
| `src/server/management/gateway-client-routes.ts` | [`clients/antigravity-gateway.md`](clients/antigravity-gateway.md) |
| `src/server/management/history-response.ts` | [`request-history-index.md`](request-history-index.md) |
| `src/server/management/link-child-ops-routes.ts` | [`remote-link.md`](remote-link.md) |
| `src/server/management/link-enrollment.ts` | [`remote-link.md`](remote-link.md) |
| `src/server/management/link-ephemeral-routes.ts` | [`remote-link.md`](remote-link.md) |
| `src/server/management/link-recover-route.ts` | [`remote-link.md`](remote-link.md) |
| `src/server/management/link-route-edit.ts` | [`remote-link.md`](remote-link.md) |
| `src/server/management/link-routes.ts` | [`remote-link.md`](remote-link.md) |
| `src/server/management/logs-usage-routes.ts` | [`usage-client-attribution.md`](usage-client-attribution.md) |
| `src/server/management/model-routes.ts` | [`pricing.md`](pricing.md) |
| `src/server/management/model-row-price.ts` | [`pricing.md`](pricing.md) |
| `src/server/management/orca-routes.ts` | [`clients/orca.md`](clients/orca.md) |
| `src/server/management/provider-agy-acp-fields.ts` | [`providers/antigravity-acp.md`](providers/antigravity-acp.md) |
| `src/server/management/provider-credential-release.ts` | [`providers/oauth-credential-siblings.md`](providers/oauth-credential-siblings.md) |
| `src/server/management/provider-key-routes.ts` | [`api-key-policies.md`](api-key-policies.md) |
| `src/server/management/provider-overwrite-carry.ts` | [`providers/hosted-tool-denials.md`](providers/hosted-tool-denials.md) |
| `src/server/management/quota-pool-routes.ts` | [`quota-pool.md`](quota-pool.md) |
| `src/server/management/request-history-routes.ts` | [`request-history-index.md`](request-history-index.md) |
| `src/server/management/session-inspector-routes.ts` | [`session-inspector.md`](session-inspector.md) |
| `src/server/management/system-routes.ts` | [`transports/responses-state-persistence.md`](transports/responses-state-persistence.md)<br>[`transports/upload-reduction.md`](transports/upload-reduction.md) |
| `src/server/management/telemetry-routes.ts` | [`telemetry.md`](telemetry.md) |
| `src/server/management/unified-quota-routes.ts` | [`unified-quota.md`](unified-quota.md) |
| `src/server/management/usage-aggregate-cache.ts` | [`usage-client-attribution.md`](usage-client-attribution.md) |
| `src/server/memory-watchdog.ts` | [`transports/settled-request-reclaim.md`](transports/settled-request-reclaim.md) |
| `src/server/messages-native-eligibility.ts` | [`advisor.md`](advisor.md) |
| `src/server/messages-native-tool-guard.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/server/messages-native.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/server/messages-response-headers.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/server/messages-shared.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/server/messages-sse-error-filter.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/server/native-chat-bridge.ts` | [`data-planes/gemini-inbound.md`](data-planes/gemini-inbound.md) |
| `src/server/native-final-log.ts` | [`data-planes/ollama-inbound.md`](data-planes/ollama-inbound.md) |
| `src/server/ollama-inbound.ts` | [`data-planes/ollama-inbound.md`](data-planes/ollama-inbound.md)<br>[`api-key-policies.md`](api-key-policies.md) |
| `src/server/ollama-native-paths.ts` | [`data-planes/ollama-inbound.md`](data-planes/ollama-inbound.md) |
| `src/server/ollama-route-policy.ts` | [`data-planes/ollama-inbound.md`](data-planes/ollama-inbound.md) |
| `src/server/request-container-budget.ts` | [`transports/request-container-budget.md`](transports/request-container-budget.md) |
| `src/server/request-history-maintenance.ts` | [`request-history-index.md`](request-history-index.md) |
| `src/server/request-log-failure-detail.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/server/request-log-usage-row.ts` | [`api-key-policies.md`](api-key-policies.md) |
| `src/server/request-log.ts` | [`usage-client-attribution.md`](usage-client-attribution.md)<br>[`api-key-policies.md`](api-key-policies.md) |
| `src/server/reserve-capability-startup.ts` | [`codex-reserve-capability.md`](codex-reserve-capability.md) |
| `src/server/responses/` | [`data-planes/claude-tool-loading.md`](data-planes/claude-tool-loading.md) |
| `src/server/responses/account-auto-pause-recovery.ts` | [`account-auto-pause.md`](account-auto-pause.md) |
| `src/server/responses/adapter-delivery.ts` | [`transports/response-turn-membership.md`](transports/response-turn-membership.md)<br>[`transports/max-output-completion.md`](transports/max-output-completion.md) |
| `src/server/responses/adapter-dispatch.ts` | [`transports/response-turn-membership.md`](transports/response-turn-membership.md)<br>[`providers/anthropic-cache-lifecycle.md`](providers/anthropic-cache-lifecycle.md) |
| `src/server/responses/advisor-plan-slot.ts` | [`advisor.md`](advisor.md) |
| `src/server/responses/advisor-question.ts` | [`advisor.md`](advisor.md) |
| `src/server/responses/advisor-slot.ts` | [`advisor.md`](advisor.md) |
| `src/server/responses/agent-task-recovery.ts` | [`data-planes/policy-task-recovery.md`](data-planes/policy-task-recovery.md) |
| `src/server/responses/agy-acp-preflight.ts` | [`providers/antigravity-acp.md`](providers/antigravity-acp.md) |
| `src/server/responses/anthropic-image-context.ts` | [`providers/anthropic-cache-lifecycle.md`](providers/anthropic-cache-lifecycle.md) |
| `src/server/responses/anthropic-thinking-recovery.ts` | [`transports/anthropic-thinking-recovery.md`](transports/anthropic-thinking-recovery.md) |
| `src/server/responses/codex-ws-exchange.ts` | [`transports/upload-reduction.md`](transports/upload-reduction.md) |
| `src/server/responses/codex-ws-incremental.ts` | [`transports/upload-reduction.md`](transports/upload-reduction.md) |
| `src/server/responses/codex-ws-pool.ts` | [`providers/codex-installation-identity.md`](providers/codex-installation-identity.md)<br>[`transports/upload-reduction.md`](transports/upload-reduction.md) |
| `src/server/responses/codex-ws-request.ts` | [`providers/codex-installation-identity.md`](providers/codex-installation-identity.md)<br>[`transports/upload-reduction.md`](transports/upload-reduction.md) |
| `src/server/responses/codex-ws-session.ts` | [`transports/upload-reduction.md`](transports/upload-reduction.md) |
| `src/server/responses/compact-response-body.ts` | [`transports/timeouts.md`](transports/timeouts.md) |
| `src/server/responses/compact.ts` | [`transports/responses-citations.md`](transports/responses-citations.md)<br>[`providers/codex-installation-identity.md`](providers/codex-installation-identity.md) |
| `src/server/responses/compaction-loop-guard.ts` | [`transports/compaction-protection.md`](transports/compaction-protection.md) |
| `src/server/responses/compaction-protection.ts` | [`transports/compaction-protection.md`](transports/compaction-protection.md) |
| `src/server/responses/core-combo.ts` | [`ops/service-logging.md`](ops/service-logging.md) |
| `src/server/responses/core-pipeline.ts` | [`transports/compaction-protection.md`](transports/compaction-protection.md) |
| `src/server/responses/fetch-helpers.ts` | [`data-planes/replay-refusals.md`](data-planes/replay-refusals.md)<br>[`transports/upload-reduction.md`](transports/upload-reduction.md) |
| `src/server/responses/history-slim.ts` | [`transports/upload-reduction.md`](transports/upload-reduction.md) |
| `src/server/responses/image-context-recovery.ts` | [`data-planes/replay-refusals.md`](data-planes/replay-refusals.md)<br>[`providers/anthropic-cache-lifecycle.md`](providers/anthropic-cache-lifecycle.md) |
| `src/server/responses/input-admission.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/server/responses/mandatory-tool-choice.ts` | [`data-planes/forced-tool-choice.md`](data-planes/forced-tool-choice.md) |
| `src/server/responses/native-terminal-replay.ts` | [`data-planes/replay-refusals.md`](data-planes/replay-refusals.md) |
| `src/server/responses/non-replayable-error.ts` | [`data-planes/replay-refusals.md`](data-planes/replay-refusals.md) |
| `src/server/responses/opengateway-completion-guard.ts` | [`providers/opengateway.md`](providers/opengateway.md) |
| `src/server/responses/passthrough-build-error.ts` | [`providers/codex-installation-identity.md`](providers/codex-installation-identity.md) |
| `src/server/responses/passthrough-completion.ts` | [`providers/opengateway.md`](providers/opengateway.md) |
| `src/server/responses/passthrough-dispatch.ts` | [`providers/opengateway.md`](providers/opengateway.md) |
| `src/server/responses/request-prepare.ts` | [`transports/response-turn-membership.md`](transports/response-turn-membership.md) |
| `src/server/responses/request-transport.ts` | [`account-auto-pause.md`](account-auto-pause.md)<br>[`transports/response-turn-membership.md`](transports/response-turn-membership.md)<br>[`providers/anthropic-cache-lifecycle.md`](providers/anthropic-cache-lifecycle.md) |
| `src/server/responses/run-turn-execution.ts` | [`transports/max-output-completion.md`](transports/max-output-completion.md) |
| `src/server/responses/turn-membership.ts` | [`transports/response-turn-membership.md`](transports/response-turn-membership.md) |
| `src/server/responses/vibe-acp-preflight.ts` | [`providers/mistral-vibe-acp.md`](providers/mistral-vibe-acp.md) |
| `src/server/responses/ws-upstream.ts` | [`transports/upload-reduction.md`](transports/upload-reduction.md) |
| `src/server/safe-response-headers.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/server/search.ts` | [`providers/codex-installation-identity.md`](providers/codex-installation-identity.md) |
| `src/server/sse-payload-rewrite.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/server/stop-service-route.ts` | [`ops/windows-checked-stop.md`](ops/windows-checked-stop.md) |
| `src/server/usage-ledger-compaction.ts` | [`usage-ledger-storage.md`](usage-ledger-storage.md) |
| `src/server/ws-bridge.ts` | [`providers/codex-installation-identity.md`](providers/codex-installation-identity.md) |
| `src/service-manager-probe.ts` | [`ops/service-and-sidecars.md`](ops/service-and-sidecars.md) |
| `src/service.ts` | [`runtime.md`](runtime.md)<br>[`ops/docs-and-release.md`](ops/docs-and-release.md) |
| `src/service/` | [`runtime.md`](runtime.md) |
| `src/service/cli-windows-stop.ts` | [`ops/windows-checked-stop.md`](ops/windows-checked-stop.md) |
| `src/service/cli.ts` | [`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `src/service/desktop-command-guard.ts` | [`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `src/service/desktop-recovery-process.ts` | [`desktop-recovery.md`](desktop-recovery.md) |
| `src/service/desktop-recovery.ts` | [`desktop-recovery.md`](desktop-recovery.md) |
| `src/service/desktop-startup.ts` | [`desktop-start-at-login.md`](desktop-start-at-login.md)<br>[`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `src/service/desktop-supervision.d.mts` | [`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `src/service/desktop-supervision.mjs` | [`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `src/service/health-sentinel-launch.ts` | [`ops/service-health-recovery.md`](ops/service-health-recovery.md) |
| `src/service/health-sentinel-linux.ts` | [`ops/service-health-recovery.md`](ops/service-health-recovery.md) |
| `src/service/health-sentinel-main.ts` | [`ops/service-health-recovery.md`](ops/service-health-recovery.md) |
| `src/service/health-sentinel-policy.ts` | [`ops/service-health-recovery.md`](ops/service-health-recovery.md) |
| `src/service/health-sentinel-probe.ts` | [`ops/service-health-recovery.md`](ops/service-health-recovery.md) |
| `src/service/health-sentinel-windows.ts` | [`ops/service-health-recovery.md`](ops/service-health-recovery.md) |
| `src/service/logging.ts` | [`ops/service-logging.md`](ops/service-logging.md) |
| `src/service/orchestration.ts` | [`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `src/service/repair.ts` | [`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `src/service/windows-checked-stop-live.ts` | [`ops/windows-checked-stop.md`](ops/windows-checked-stop.md) |
| `src/service/windows-checked-stop.ts` | [`ops/windows-checked-stop.md`](ops/windows-checked-stop.md) |
| `src/service/windows-process-evidence.ts` | [`ops/windows-checked-stop.md`](ops/windows-checked-stop.md) |
| `src/service/windows-process-native.ts` | [`ops/windows-checked-stop.md`](ops/windows-checked-stop.md) |
| `src/service/windows-service-stop.ts` | [`ops/windows-checked-stop.md`](ops/windows-checked-stop.md) |
| `src/service/windows-stop-binding.ts` | [`ops/windows-checked-stop.md`](ops/windows-checked-stop.md) |
| `src/service/windows-stop-budget.ts` | [`ops/windows-checked-stop.md`](ops/windows-checked-stop.md) |
| `src/service/windows-stop-confirm.ts` | [`ops/windows-checked-stop.md`](ops/windows-checked-stop.md) |
| `src/service/windows-stop-deadline.ts` | [`ops/windows-checked-stop.md`](ops/windows-checked-stop.md) |
| `src/service/windows-task-instance-stop.ts` | [`ops/windows-checked-stop.md`](ops/windows-checked-stop.md) |
| `src/session-inspector/` | [`session-inspector.md`](session-inspector.md) |
| `src/sidecar/` | [`ops/service-and-sidecars.md`](ops/service-and-sidecars.md) |
| `src/sidecar/anthropic-binding.ts` | [`providers/anthropic-account-pool.md`](providers/anthropic-account-pool.md) |
| `src/stall-timeout.ts` | [`runtime.md`](runtime.md)<br>[`transports/timeouts.md`](transports/timeouts.md) |
| `src/storage/` | [`runtime.md`](runtime.md) |
| `src/telemetry/` | [`telemetry.md`](telemetry.md) |
| `src/tray/` | [`runtime.md`](runtime.md) |
| `src/types.ts` | [`runtime.md`](runtime.md)<br>[`config.md`](config.md) |
| `src/types/` | [`transports/native-reasoning-retention.md`](transports/native-reasoning-retention.md)<br>[`fallback-policy.md`](fallback-policy.md)<br>[`providers/generic-account-pool.md`](providers/generic-account-pool.md)<br>[`providers/anthropic-progress.md`](providers/anthropic-progress.md)<br>[`providers/anthropic-per-message-effort.md`](providers/anthropic-per-message-effort.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md)<br>[`providers/lm-studio-chat.md`](providers/lm-studio-chat.md) |
| `src/types/account-auto-pause.ts` | [`account-auto-pause.md`](account-auto-pause.md) |
| `src/types/admission-policy.ts` | [`advisor.md`](advisor.md)<br>[`api-key-policies.md`](api-key-policies.md) |
| `src/types/api-key-policy.ts` | [`api-key-policies.md`](api-key-policies.md) |
| `src/types/claude-tool-loading.ts` | [`data-planes/claude-tool-loading.md`](data-planes/claude-tool-loading.md) |
| `src/types/config.ts` | [`config.md`](config.md)<br>[`transports/compaction-protection.md`](transports/compaction-protection.md)<br>[`transports/timeouts.md`](transports/timeouts.md)<br>[`transports/max-output-completion.md`](transports/max-output-completion.md)<br>[`clients/omo-export-dialect.md`](clients/omo-export-dialect.md) |
| `src/types/provider.ts` | [`pricing.md`](pricing.md) |
| `src/types/request.ts` | [`transports/compaction-protection.md`](transports/compaction-protection.md) |
| `src/types/routed-catalog-defaults.ts` | [`catalog-routed-defaults.md`](catalog-routed-defaults.md) |
| `src/types/telemetry.ts` | [`telemetry.md`](telemetry.md) |
| `src/update/` | [`runtime.md`](runtime.md)<br>[`ops/service-and-sidecars.md`](ops/service-and-sidecars.md) |
| `src/update/guarded-port-reclaim.ts` | [`ops/update-supervised-recovery.md`](ops/update-supervised-recovery.md) |
| `src/update/guarded-runtime-ops.ts` | [`ops/update-supervised-recovery.md`](ops/update-supervised-recovery.md) |
| `src/update/guarded-tray-ops.ts` | [`ops/update-supervised-recovery.md`](ops/update-supervised-recovery.md) |
| `src/update/index.ts` | [`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `src/update/job-pinned-start.ts` | [`ops/update-supervised-recovery.md`](ops/update-supervised-recovery.md) |
| `src/update/job-supervised-restart.ts` | [`ops/update-supervised-recovery.md`](ops/update-supervised-recovery.md) |
| `src/update/job.ts` | [`ops/update-supervised-recovery.md`](ops/update-supervised-recovery.md) |
| `src/update/mutation-guard.mjs` | [`ops/update-supervised-recovery.md`](ops/update-supervised-recovery.md) |
| `src/update/restart-ownership.ts` | [`ops/desktop-supervision.md`](ops/desktop-supervision.md) |
| `src/update/supervised-recovery.mjs` | [`ops/update-supervised-recovery.md`](ops/update-supervised-recovery.md) |
| `src/usage/` | [`runtime.md`](runtime.md)<br>[`providers/jev-decision.md`](providers/jev-decision.md)<br>[`gui-and-management-api.md`](gui-and-management-api.md)<br>[`dashboard-and-usage.md`](dashboard-and-usage.md)<br>[`companion.md`](companion.md) |
| `src/usage/client.ts` | [`usage-client-attribution.md`](usage-client-attribution.md) |
| `src/usage/cost.ts` | [`pricing.md`](pricing.md) |
| `src/usage/credit-billing.ts` | [`pricing.md`](pricing.md) |
| `src/usage/error-detail.ts` | [`data-planes/error-detail.md`](data-planes/error-detail.md) |
| `src/usage/ledger-compaction-worker.ts` | [`usage-ledger-storage.md`](usage-ledger-storage.md) |
| `src/usage/ledger-compaction.ts` | [`usage-ledger-storage.md`](usage-ledger-storage.md) |
| `src/usage/ledger-file.ts` | [`usage-ledger-storage.md`](usage-ledger-storage.md) |
| `src/usage/ledger-layout.ts` | [`usage-ledger-storage.md`](usage-ledger-storage.md) |
| `src/usage/ledger-lines.ts` | [`request-history-index.md`](request-history-index.md) |
| `src/usage/ledger-outgoing.ts` | [`usage-ledger-storage.md`](usage-ledger-storage.md) |
| `src/usage/ledger-part.ts` | [`usage-ledger-storage.md`](usage-ledger-storage.md) |
| `src/usage/ledger-retention.ts` | [`usage-ledger-storage.md`](usage-ledger-storage.md) |
| `src/usage/ledger-row.ts` | [`usage-ledger-storage.md`](usage-ledger-storage.md) |
| `src/usage/ledger-status.ts` | [`usage-ledger-storage.md`](usage-ledger-storage.md) |
| `src/usage/link-log-fields.ts` | [`remote-link.md`](remote-link.md) |
| `src/usage/price-catalog-version.ts` | [`pricing.md`](pricing.md) |
| `src/usage/price-catalog.ts` | [`pricing.md`](pricing.md) |
| `src/usage/price-reference-snapshot.ts` | [`pricing.md`](pricing.md) |
| `src/usage/provider-cost.ts` | [`pricing.md`](pricing.md) |
| `src/usage/provider-pricing.ts` | [`pricing.md`](pricing.md) |
| `src/usage/source-filter.ts` | [`usage-client-attribution.md`](usage-client-attribution.md) |
| `src/usage/summary.ts` | [`usage-client-attribution.md`](usage-client-attribution.md) |
| `src/usage/timeline.ts` | [`gui-and-management-api.md`](gui-and-management-api.md) |
| `src/usage/user-cost-overlays.ts` | [`pricing.md`](pricing.md) |
| `src/usage/user-cost-validation.ts` | [`pricing.md`](pricing.md) |
| `src/vision/` | [`runtime.md`](runtime.md)<br>[`gui-and-management-api.md`](gui-and-management-api.md) |
| `src/web-search/` | [`runtime.md`](runtime.md)<br>[`providers/anthropic-progress.md`](providers/anthropic-progress.md)<br>[`providers-and-adapters.md`](providers-and-adapters.md) |
| `src/web-search/header-deadline.ts` | [`transports/timeouts.md`](transports/timeouts.md) |
| `src/web-search/loop.ts` | [`providers/anthropic-cache-lifecycle.md`](providers/anthropic-cache-lifecycle.md) |
| `tests/` | [`ops/test-sandbox-cleanup.md`](ops/test-sandbox-cleanup.md) |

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

