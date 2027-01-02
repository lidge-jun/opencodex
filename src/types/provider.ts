import type { UpstreamHttpVersion, ReasoningSummaryDelivery, CodexAccountMode, ThinkingDisplayPolicy } from "./wire";
import type { AccountAutoPausePolicy, AccountPauseDetails } from "./account-auto-pause";
import type { AnthropicAccountPoolConfig } from "./anthropic-account-pool";
import type { OpenRouterProviderRouting } from "../providers/openrouter-routing-contract";

export type { OpenRouterProviderRouting };

/** Per-provider proactive-refresh policy. */
export type RefreshPolicy = "proactive" | "lazy-only" | "disabled";

/**
 * Per-provider conversation affinity to the credential that served a conversation's last turn, so
 * that credential's upstream prompt cache is read again instead of rebuilt on another key. `auto`
 * keeps a binding only while the cache it built is measured to be worth keeping and still warm;
 * `session` keeps it while the credential stays eligible; `turn` only across immediate continuations;
 * `off` disables binding entirely.
 */
export type CacheAffinityMode = "auto" | "session" | "turn" | "off";

/** Video job wires a provider row can speak (see `OcxProviderConfig.videoApi`). */
export const OCX_VIDEO_APIS = ["xai", "openai"] as const;
export type OcxVideoApi = typeof OCX_VIDEO_APIS[number];

/** Provider cache-affinity outcome recorded on a request-log row. */
export type CacheAffinityOutcome = "kept" | "bound" | "released";
/** Why that outcome happened; mirrors the store's keep reasons plus lifecycle outcomes. */
export type CacheAffinityLogReason = "cache" | "session" | "turn" | "continuation" | "new" | "quota" | "auth";

/** Request-owned identity of the configured key, before env/keychain resolution. */
export interface ProviderApiKeySelection {
  entryId?: string;
  reference?: string;
  revision?: string;
  /** Request-local allocation; does not replace the saved active key. */
  distributed?: boolean;
  /** Request-local cache-affinity pick; survives selection re-reads while its entry stays live. */
  cacheAffinity?: boolean;
  /** Opaque process-local credential and destination generation for an affinity pick. */
  cacheAffinityGeneration?: string;
  /** Request-local fallback pick (e.g. Mistral model-scope refusal); does not replace the saved active key. */
  requestLocal?: boolean;
}

export interface VercelGatewayRouting {
  /** Vercel AI Gateway provider slugs to try first, in priority order. */
  order?: string[];
  /** Restrict routing to these Vercel AI Gateway provider slugs. */
  only?: string[];
  /** Sort providers by "cost", "ttft", or "tps". */
  sort?: "cost" | "ttft" | "tps";
}

export interface ResponsesItemIdRepairConfig {
  /** Exact `message` item ids that the proxy should rewrite to request-local canonical ids. */
  message?: string[];
  /** Exact `reasoning` item ids that the proxy should rewrite to request-local canonical ids. */
  reasoning?: string[];
  /** Backfill missing `output_item.done` / terminal snapshot ids from the matching output_index. */
  repairMissingTerminalIds?: boolean;
  /**
   * Treat existing message/reasoning ids without the canonical `msg_`/`rs_` prefix (e.g. bare
   * UUIDs from DeepSeek's Responses route) as invalid and mint canonical replacements (#938).
   * function_call ids and call_id pairing are never rewritten.
   */
  repairInvalidIds?: boolean;
}

/**
 * Opt-in retry for pre-stream transient upstream statuses (500/502/503/504/520/521/522) on
 * `providers.<name>.transientRetryOn5xx`.
 */
export interface TransientRetryPolicy {
  /** Master switch for a qualifying policy (default true). */
  enabled?: boolean;
  /** Longer waits for explicit pre-output capacity refusals on the canonical ChatGPT route. */
  overloadBackoff?: "extended";
  /** Total upstream sends allowed for one request, including the first (1..10, key-auth default 3). */
  attempts?: number;
  /** Maximum time to hold empty Responses lifecycle frames while waiting for a replayable refusal. */
  holdMaxMs?: number;
}

/**
 * Opt-in replacement of a Responses send whose upstream connection closed while the caller had
 * observed nothing (`providers.<name>.retryOnReset`).
 */
export interface ResetReplayPolicy {
  /** Master switch. Presence of the object also enables the policy (default true). */
  enabled?: boolean;
  /** Replacement sends one LOGICAL request may make, across every leg and every combo child (1..2, default 1). */
  replacements?: number;
}

/** Same-target 429 wait-and-retry policy (`providers.<name>.retryOn429`). */
export interface RateLimitRetryPolicy {
  /** Master switch. The presence of the object also enables the policy (default true). */
  enabled?: boolean;
  /** Extra replay attempts after the first 429 (1..20, default 3). */
  attempts?: number;
  /** Fixed wait between attempts when the upstream sends no usable Retry-After (default 5000). */
  intervalMs?: number;
  /** Cap for any single wait, including an upstream Retry-After (default 60000). */
  maxIntervalMs?: number;
  /** Prefer the upstream Retry-After header when present and parseable (default true). */
  respectRetryAfter?: boolean;
}

/**
 * Backend ids admitted by `providers.<name>.webSearchBridge.backend`. `openai` / `anthropic` / `xai`
 * / `gemini` / `exa` reuse the matching sidecar executor and that executor's own credential; a
 * missing credential leaves the bridge disarmed.
 */
export const PROVIDER_WEB_SEARCH_BRIDGE_BACKENDS = [
  "ollama",
  "openai",
  "anthropic",
  "xai",
  "gemini",
  "exa",
] as const;

export type ProviderWebSearchBridgeBackend = typeof PROVIDER_WEB_SEARCH_BRIDGE_BACKENDS[number];

/**
 * Opt-in hosted-web-search bridge for a KEY-auth Responses passthrough provider
 * (`providers.<name>.webSearchBridge`), default OFF. A mixed `web_search` + client tool call still
 * fails closed.
 */
export interface ProviderWebSearchBridgeConfig {
  /** Master switch. Absent or false keeps today's relay-and-fail behavior exactly. */
  enabled?: boolean;
  /** Which executor runs the search. Absent disarms the bridge; there is no implicit default. */
  backend?: ProviderWebSearchBridgeBackend;
  /** Searches executed per turn before the bridge refuses further ones (1..10, default 3). */
  maxSearches?: number;
  /** Per-search deadline in milliseconds (1000..600000, default 60000). */
  timeoutMs?: number;
  /**
   * Absolute search-API URL. Required to use the `ollama` backend against anything other than the
   * canonical `https://ollama.com` origin, which is the only origin derived automatically.
   */
  endpoint?: string;
}

/** Optional user-owned prompt-length policy; rates are USD per 1M tokens. */
export type PromptLengthPricing =
  | { mode: "automatic" }
  | { mode: "flat" }
  | {
    mode: "custom";
    thresholdTokens: number;
    comparison: "gt" | "gte";
    rates: { input: number; output: number; cacheRead: number; cacheWrite: number };
  };

/** Complete base rates for one model, with automatic pricing when policy is absent. */
export interface ProviderModelPriceReference {
  provider: string;
  modelId: string;
}

export interface ProviderCostOverlay {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** Absent means automatic vendor prompt-length pricing. */
  promptLengthPricing?: PromptLengthPricing;
}

export interface RequestPacingRule {
  /** Evenly spread request starts to this many requests per minute. */
  requestsPerMinute?: number;
  /** Minimum delay between request starts. The slower configured value wins. */
  minIntervalMs?: number;
  /** Maximum number of requests concurrently in flight. */
  maxConcurrentRequests?: number;
}

export interface ProviderRequestPacingConfig extends RequestPacingRule {
  /** False preserves legacy behavior with no client-side waiting. */
  enabled: boolean;
  /** Exact upstream model-id overrides; other models inherit the provider rule. */
  models?: Record<string, RequestPacingRule>;
  /** Normal request allocation, separate from cooldown recovery ordering. */
  keySelection?: "active" | "round-robin";
  /** Additional uniform limits per pool credential, across all models. */
  keys?: RequestPacingRule;
}

export interface FastWire {
  /** How the provider expresses Fast on the wire. */
  kind: "service-tier" | "anthropic-speed" | "cursor-variant" | "model-variant";
  /** Canonical tier name to upstream wire spelling. */
  canonicalToWire: Readonly<Record<string, string>>;
  /** Policy for non-canonical caller-provided tier values. */
  foreignCallerTiers: "verbatim" | "drop";
  /** Anthropic speed headers/betas reserved for the later wire implementation. */
  betas?: readonly string[];
}

/** Durable per-attempt service-tier fact produced at the adapter serialization boundary. */
export interface AttemptTierOutcome {
  jevQuotaPacing?: import("../lib/jev-quota-pacing-report").JevQuotaPacingReport;
  canonical?: "priority";
  wireKind?: FastWire["kind"] | null;
  wireValue?: string | null;
  fastOutcome: "not-requested" | "applied" | "downgraded" | "unknown";
  fastDowngradeReason?: "route-unsupported" | "wire-unavailable" | "response-declined";
  callerTierDropped?: boolean;
  callerFastSuppressedByConfig?: boolean;
  confirmation: "confirmed" | "assumed" | "downgraded" | "unknown";
  responseServiceTier?: string;
  /** The Fast wire was serialized for the official Anthropic Messages endpoint. */
  firstPartyAnthropicFast?: true;
  /** Exact wire model when the official key-auth Responses endpoint received Flex. */
  firstPartyOpenAiFlexModel?: string;
  /** False retains the raw echo as evidence only, including during cost estimation. */
  responseTierAuthoritative?: boolean;
}

/** Request-local observation inputs captured before the final tier action mutates the parsed view. */
export interface TierObservationContext {
  /** Planning evidence only. The sent tier is added to the outcome at the physical send. */
  jevQuotaPacing?: Omit<import("../lib/jev-quota-pacing-report").JevQuotaPacingReport, "sentTier">;
  capability: boolean | undefined;
  eligibility:
    | "eligible"
    | "capability-unsupported"
    | "unclassified"
    | "wire-unavailable"
    | "pin-unavailable";
  fastWire: FastWire | null;
  demandDecision: "force-fast" | "force-default" | "inherit";
  callerTier?: string;
  /** Whether the destination's echoed `service_tier` is authoritative about Fast scheduling. */
  responseTierAuthoritative?: boolean;
  /**
   * Set when the upstream refused the fast wire earlier in this request and the proxy resent at
   * standard speed (Anthropic `speed: "fast"` without entitlement).
   */
  upstreamDeclinedFast?: boolean;
}

export type TierDecision =
  | { readonly kind: "forward-caller" }
  | { readonly kind: "drop" }
  | { readonly kind: "set"; readonly value: string };

/** Independent reasoning axes. Absence means unknown, not an explicit denial. */
export interface ReasoningCapabilities {
  supportsReasoning?: boolean;
  supportsThinkingToggle?: boolean;
  supportsReasoningEffort?: boolean;
  defaultThinkingEnabled?: boolean;
}

/** Which per-model declarations a capability probe wrote, and when. Only `true` flags are stored. */
export interface ModelCapabilityProbeRecord {
  probedAt: string;
  inputModalities?: true;
  reasoningEfforts?: true;
}

/** Explicit per-model operator declarations; absent axes keep legacy behavior. */
export interface ModelCapabilities extends ReasoningCapabilities {
  inputModalities?: Array<"text" | "image" | "audio" | "video">;
  /** Requested tier only; does not imply an upstream window or activate an unverified wire. */
  contextTier?: "default" | "long_context";
  video?: { processing?: "static" | "agentic" };
  /** Opt in exact first-party DeepSeek models to one-hour image file persistence. */
  deepseekImageFiles?: boolean;
  /** Images a first-party Mistral Chat request may carry for this model; older ones are pruned. */
  mistralMaxImages?: number;
  /** Images one Chat request may carry for this model at any destination; outranks `mistralMaxImages`. */
  maxImagesPerRequest?: number;
  /** False marks a Chat model served without a tool-call parser: no tools are sent upstream. */
  toolCalling?: boolean;
  /** Exact-model Responses custom-tool support; absent inherits the provider contract. */
  responsesCustomTools?: boolean;
  /** Whether this exact Responses model accepts output.encrypted_content in include. */
  responsesOutputEncryptedContent?: boolean;
  /** Whether this exact Responses model accepts search_content_types on hosted web_search. */
  responsesWebSearchContentTypes?: boolean;
}

export interface ProviderPersistentConfig {
  /** Explicit consent for this upstream. Never derive a fresh target from an inherited policy. */
  target: {
    /** Upstream protocol. Omitted means Anthropic Messages. */
    adapter?: "anthropic" | "openai-chat" | "openai-responses" | "google";
    baseUrl: string;
    /** The custom chatCompletionsPath or responsesPath, if the provider has one. */
    path?: string;
    /** "none" is a keyless local server. */
    auth: "oauth" | "x-api-key" | "x-goog-api-key" | "bearer" | "none";
    /** Non-secret configured headers only. Keep environment references literal. */
    headers?: Record<string, string>;
  };
  /** "default" sends no effort. It is the only choice for a model without selectable efforts. */
  effort: "low" | "medium" | "high" | "xhigh" | "max" | "default";
  budgetSeconds?: number;
  maxRequests?: number;
  maxInputBytes?: number;
  maxOutputTokens?: number;
  maxContinuations?: number;
  /** Separately authorize billed, same-model review of ordinary answers for this exact target. */
  completionReview?: "independent";
}

/** One configured provider entry. */
export interface OcxProviderConfig {
  /** Explicit builtin Pool 2 provenance; endpoints never imply ownership. */
  anthropicOAuthInstance?: "anthropic2";
  /** Independent Anthropic pool settings; valid only on providers.anthropic2. */
  anthropicAccountPool?: AnthropicAccountPoolConfig;
  /** Optional browser-compatible outbound TLS profile; disabled by default. */
  tlsProfile?: "antigravity-browser";
  /** Optional short provider namespace used only at request/catalog presentation time. */
  alias?: string;
  /** Native model id -> short, slash-free request alias. */
  modelAliases?: Record<string, string>;
  /**
   * Opt-in alias template for models without a manual or built-in alias, for example
   * `{providerAlias}-{modelBasename}`.
   */
  aliasTemplate?: string;
  /** Display-only labels for exact native model ids discovered under this provider. */
  modelDisplayNames?: Record<string, string>;
  /** Override the global built-in model-alias switch for this provider. */
  defaultAliases?: boolean;
  adapter: string;
  /** Codex tool calling mode for routed models. */
  codexToolMode?: "code_mode_only" | "shell";
  /** Optional outbound request-start pacing shared by this provider and its model overrides. */
  requestPacing?: ProviderRequestPacingConfig;
  /**
   * Per-provider override of the global `connectTimeoutMs` (response-header arrival deadline) for
   * routed HTTP adapter sends, including routed model sends in the image/video and web-search
   * bridges. A runTurn owns its transport and uses adapter-specific deadlines.
   * A positive value applies verbatim, `0` disables the header deadline on covered paths,
   * and an omitted value inherits the global setting.
   */
  connectTimeoutMs?: number;
  /**
   * Per-provider override of the global `stallTimeoutSec` for routed HTTP responses, streaming runTurn
   * delivery, and inactivity in the image/video bridge. A positive value sets the inactivity budget,
   * `0` disables it on covered paths, and an omitted value inherits the global setting.
   * The web-search plan also uses the setting to size its independent bridge watchdog.
   */
  stallTimeoutSec?: number;
  /** Wall-clock ceiling (ms) for one turn of a coding-agent CLI adapter (`claude-cli`, `codebuddy`, `qoder`). */
  turnTimeoutMs?: number;
  /** Cursor MCP compatibility bounds; positive integers when configured. */
  mcpMaxTools?: number;
  mcpMaxSchemaBytes?: number;
  mcpMaxResultBytes?: number;
  /** Per-model wire override, keyed by the upstream native model id (after namespace and combo resolution). */
  modelAdapters?: Record<string, string>;
  /**
   * Fast-wire declaration. `null` explicitly disables adapter-derived defaults;
   * absence derives from the final model adapter.
   */
  fastWire?: FastWire | null;
  /** Whether echoed service_tier can confirm or deny Fast. */
  responseTierAuthoritative?: boolean;
  baseUrl: string;
  /** Optional relative resource path for key-auth openai-responses requests. */
  responsesPath?: string;
  /** Optional relative send path for the `openai-chat` wire, mirroring `responsesPath`. */
  chatCompletionsPath?: string;
  /**
   * The internal endpoint's schema and version gate drift with the CLI version; operators can pin a
   * known-good version here instead of waiting for a code change.
   */
  commandCodeVersion?: string;
  /** Include bounded repository context in Command Code envelopes. Default omitted/off sends empty memory/taste/skills. */
  projectContext?: "off" | "on";
  /** Responses upstream that stores nothing server-side (DeepSeek documents "the API is stateless"). */
  statelessResponses?: boolean;
  /**
   * Responses upstream whose parser requires an unambiguous call batch and its matched result batch
   * to remain contiguous.
   */
  requiresAdjacentResponsesToolResults?: boolean;
  /**
   * Responses upstream whose parser also rejects a tool call that has no matching output anywhere in
   * the replayed input, not merely one whose result sits out of order.
   */
  requiresPairedResponsesToolResults?: boolean;
  /**
   * When enabled, a tool result that is present but empty (no usable text or content part) is
   * rewritten to an explicit annotation before it reaches the upstream wire, so models do not
   * silently accept an empty result or re-issue the same call.
   */
  annotateEmptyToolOutputs?: boolean;
  /** Provider fallback for canonical Fast capability over an OpenAI `service_tier` wire. */
  supportsServiceTier?: boolean;
  /** Operator switch for the provider's Fast lane. */
  fastEnabled?: boolean;
  /** Exact upstream model ids that override the provider-level service-tier capability. */
  modelSupportsServiceTier?: Record<string, boolean>;
  /**
   * Whether to promote Codex Desktop's `additional_tools` input items into top-level `tools` and
   * strip the wrapper from `input`.
   */
  promoteAdditionalTools?: boolean;
  /**
   * Responses upstream whose native contract accepts plaintext reasoning replay (DeepSeek documents
   * reasoning items with plaintext content).
   */
  preserveResponsesReasoningContent?: boolean;
  /** Whether to preserve Codex-private `input[].id` on `store: false` requests. */
  preserveResponsesInputItemIds?: boolean;
  /**
   * Whether to preserve ChatGPT-internal `internal_chat_message_metadata_passthrough` on outgoing
   * input messages for noncanonical destinations.
   */
  preserveResponsesMessageMetadata?: boolean;
  /**
   * Opt in to lossy hosted-search history notes on canonical Codex Lite ordinary turns and native v2
   * compaction triggers, even when search is declared.
   */
  projectResponsesLiteHostedSearchHistory?: boolean;
  /** Treat this provider's `modelReasoningEfforts` as authoritative at the wire, not only in the catalog. */
  modelReasoningEffortsAuthoritative?: boolean;
  /** Exact model IDs whose saved reasoning ladders were chosen by the user. */
  userReasoningEffortModels?: string[];
  /** Drop replayed Responses `reasoning` items from input history before forwarding. */
  dropResponsesReasoningItems?: boolean;
  /** Exact Ark Kimi endpoint IDs requiring the narrow stateless Responses replay projection. */
  arkKimiResponsesModels?: string[];
  /** Explicit opt-in for a relay that genuinely fronts OpenAI and can decode native compaction blobs. */
  decodesNativeCompactionBlobs?: boolean;
  /** Accept native Responses v2 `input` compaction_trigger items. Responses adapter only. */
  supportsNativeCompactionTrigger?: boolean;
  /** Serve native Responses v1 /responses/compact. Responses adapter only; no auth authority. */
  supportsNativeCompactEndpoint?: boolean;
  /**
   * Trust this direct key-auth Responses provider to consume or relay opaque encrypted V2 agent
   * tasks. Absent or false keeps the existing recovery/fail-closed behavior.
   */
  allowEncryptedV2AgentTasks?: boolean;
  /**
   * Explicit opt-in for non-registry private-network destinations such as localhost, RFC1918,
   * link-local, or unique-local upstreams. Metadata endpoints remain blocked.
   */
  allowPrivateNetwork?: boolean;
  /** Video job API this row speaks when it serves video (`images.videoProvider` or a public `/v1/videos` request). */
  videoApi?: OcxVideoApi;
  /** Outbound egress for THIS provider, overriding the process-wide `proxy` decision. */
  proxy?: string | null;
  /** Destinations this provider reaches without a proxy, in `NO_PROXY` syntax. */
  noProxy?: string | string[];
  /** Pin the HTTP version used for upstream provider requests. */
  upstreamHttpVersion?: UpstreamHttpVersion;
  /**
   * Opt-in upstream Responses WebSocket transport for `openai-responses` requests. Either way it is
   * independent of the client-facing `websockets` setting and changes neither the endpoint nor the
   * credential; with `false`, native mid-turn steering and injection are unavailable.
   */
  upstreamWebsocket?: boolean;
  /** Opt-in, default false. Applies only to canonical pooled Codex (`openai` forward provider in pool mode). */
  upstreamWebsocketCooldown?: boolean;
  /**
   * Google only. When `false`, the AI Studio (direct) path sends Gemini Flash ids unchanged to the
   * wire instead of applying the `-tiered` suffix (`gemini-3.7-flash` -> `gemini-3.7-flash-tiered`).
   */
  directGeminiWireRenames?: boolean;
  /** Keep provider settings on disk but exclude it from routing and model/catalog listings. */
  disabled?: boolean;
  /** Codex account-selection mode. */
  codexAccountMode?: CodexAccountMode;
  /** Preferred concrete Daybreak Blue model on Codex login. Omit to select the newest eligible model. */
  codexDaybreakModel?: string;
  apiKey?: string;
  /** Key-auth header style for Anthropic-compatible providers. */
  apiKeyTransport?: "x-api-key" | "bearer";
  /** Opt-in translated OAuth compatibility: move caller system instructions to user content,
   * losing system-role precedence. Default false; API-key and native passthrough are unchanged. */
  anthropicOAuthUserInstructions?: boolean;
  /** Multi-key pool (API-key twin of OAuth multiauth). */
  apiKeyPool?: Array<{ id: string; key: string; label?: string; addedAt?: number; disabled?: boolean; pauseDetails?: AccountPauseDetails; pauseRevision?: string }>;
  /** Permanent account refusal policy. */
  accountAutoPause?: AccountAutoPausePolicy;
  /** Optional proactive ordering for `apiKeyPool` when the committed key is already cooling. */
  apiKeyPoolStrategy?: "round-robin" | "fill-first" | "quota";
  /** Changes on manual selection (including re-selection) and committed automatic allocation. */
  apiKeySelectionRevision?: string;
  /** Runtime only. Never expose in management responses or persist a routed provider. */
  _apiKeyAttempt?: ProviderApiKeySelection;
  defaultModel?: string;
  models?: string[];
  /** Fetch the provider's live `/models` endpoint. */
  liveModels?: boolean;
  /** Per-provider live-discovery compatibility. */
  modelDiscovery?: { profile?: "codex-catalog"; skipInvalidRows?: boolean };
  /** Per-provider catalog allowlist. */
  selectedModels?: string[];
  /** Registration-owned state. Absent means legacy or OAuth-exempt, not uninitialized. */
  initialModelSelection?: {
    version: 1;
    registrationId: string;
    status: "pending" | "ready" | "all-off";
    modelCount?: number;
  };
  /** Per-provider retention allowlist for authoritative live discovery. */
  retainModels?: string[];
  /** Exact native model ids this provider may serve at POST /v1/embeddings. */
  embeddingModels?: string[];
  /** Override for newly discovered models. */
  newModelPolicy?: "on" | "off" | "admit" | "inherit";
  /** Model-preset marker for `selectedModels`. */
  modelPreset?: {
    mode: "preset" | "all" | "custom";
    /** MODEL_PRESETS version materialized into `selectedModels`. */
    appliedVersion?: number;
    appliedAt?: string;
    /** Set when materialization matched nothing and the provider fell back to "all". */
    fallback?: "preset-empty";
  };
  /** Provider-wide fallback when context metadata is absent; otherwise caps the reported window. */
  contextWindow?: number;
  /** Per-model fallback when context metadata is absent; otherwise caps the reported window. */
  modelContextWindows?: Record<string, number>;
  /**
   * Custom providers only, default off: fill a missing context window from bundled model-ID
   * metadata before the Context cap / 128k fallback. An estimate, not verified relay capacity.
   */
  inferContextWindow?: boolean;
  /** Per-model Copilot upstream tier; only the github-copilot route sends it. */
  modelContextTiers?: Record<string, "default" | "long_context">;
  /**
   * GitHub Copilot OAuth account host: github.com (default) or a GitHub Enterprise Cloud
   * data-residency tenant hostname such as `octocorp.ghe.com`. Applies to new logins only;
   * each stored credential keeps its own recorded host.
   */
  githubCopilotHost?: string;
  /** Model-specific Codex catalog input modalities, e.g. ["text"] or ["text", "image"]. */
  modelInputModalities?: Record<string, string[]>;
  /**
   * Provider-wide input modalities, applied to models `modelInputModalities` does not enumerate (a
   * live-discovered id, for example).
   */
  inputModalities?: string[];
  modelCapabilities?: Record<string, ModelCapabilities>;
  /** Provenance for per-model declarations written by `POST /api/providers/probe-capabilities`. */
  modelCapabilityProbes?: Record<string, ModelCapabilityProbeRecord>;
  /** Model-specific max input token limits. Values cap auto_compact_token_limit. */
  modelMaxInputTokens?: Record<string, number>;
  /** Per-model soft compaction budgets. */
  modelAutoCompactTokenLimits?: Record<string, number>;
  /** Provider-wide fallback for chat-completions `max_tokens` when the caller omits Responses `max_output_tokens`. */
  defaultMaxOutputTokens?: number;
  /** Opt-in Azure Responses floor for explicit positive output budgets; may raise the caller cap. */
  minMaxOutputTokens?: number;
  /** Model-specific fallback output token budgets. Exact/model-pattern entries beat the provider default. */
  modelMaxOutputTokens?: Record<string, number>;
  /**
   * Per-model display prices (USD per 1M tokens) keyed by exact model id — opencode-style per-model
   * pricing in ocx's flat `modelXxx` convention: `{ "deepseek-v4-flash": { "input": 0.14, "output":
   * 0.28, "cacheRead": 0.0028, "cacheWrite": 0 } }`.
   */
  modelCosts?: Record<string, ProviderCostOverlay>;
  /**
   * Per-model display pricing references keyed by exact model id: `{ "cursor/composer-2.5": {
   * "provider": "cursor", "modelId": "composer-2.5" } }`.
   */
  modelPriceReferences?: Record<string, ProviderModelPriceReference>;
  /**
   * Opt-in relay multiplier (finite, > 0, <= 1000) applied to every automatic price (official,
   * models.dev, OpenRouter) for this provider in the `~$` estimate, for a relay that charges a markup
   * or discount over the vendor's list price.
   */
  priceMultiplier?: number;
  /** USD per provider credit (for example Kiro credits). */
  creditPriceUsd?: number;
  /** Provider-wide auto-review (approval) model for routed models of this provider. */
  autoReviewModel?: string;
  /** Per-model auto-review (approval) overrides for routed models of this provider. */
  autoReviewModelOverrides?: Record<string, string>;
  headers?: Record<string, string>;
  /** Inbound client metadata headers to copy to this provider when the outbound field is otherwise unset. */
  forwardClientHeaders?: string[];
  /** Default provider-routing preferences for models sent through the canonical OpenRouter API. */
  openRouterRouting?: OpenRouterProviderRouting;
  /** Exact model-id overrides for `openRouterRouting`. Each matching entry replaces the default. */
  modelOpenRouterRouting?: Record<string, OpenRouterProviderRouting>;
  /** Default provider-routing preferences for models sent through Vercel AI Gateway. */
  vercelGatewayRouting?: VercelGatewayRouting;
  /** Exact model-id overrides for `vercelGatewayRouting`. Each matching entry replaces the default. */
  modelVercelGatewayRouting?: Record<string, VercelGatewayRouting>;
  /** "key" (default): authenticate upstream with `apiKey`. */
  authMode?: "key" | "forward" | "oauth" | "local";
  /** Per-provider override for the generic OAuth PROACTIVE account preference. */
  oauthAccountFailover?: {
    /** Kiro OAuth only: active serving requests per account, 1..100. */
    maxConcurrentPerAccount?: number;
    enabled?: boolean;
    /** Opt-in process-local conversation ownership; requires proactive enablement. */
    sessionAffinity?: "conversation" | "none";
    /** Generic OAuth pool selection strategy. */
    strategy?: "quota" | "round-robin" | "fill-first" | "reset-first" | "least-loaded" | "sticky-cache";
    /** 0-100 usage percent at which fill-first advances off the active account. */
    autoSwitchThreshold?: number;
    /** Successful dispatches retained on one round-robin selection. */
    stickyLimit?: number;
  };
  /** Allow an explicitly key/oauth provider to run without a credential (for keyless local proxies). */
  keyOptional?: boolean;
  /** Free-tier pricing flag for UI/catalog (Free badge, Free filter). */
  freeTier?: boolean;
  /** Optional human note shown in the providers UI (not used for routing). */
  note?: string;
  /** Strip one trailing bracketed suffix from model ids before sending them upstream. */
  modelSuffixBracketStrip?: boolean;
  /** Override the guardian's proactive-refresh policy for this provider. */
  refreshPolicy?: RefreshPolicy;
  /** Provider-wide Codex-visible reasoning tiers for routed models. */
  reasoningEfforts?: string[];
  /** Model-specific Codex-visible reasoning tiers. An empty array means “do not expose effort”. */
  modelReasoningEfforts?: Record<string, string[]>;
  /** Opt in to OpenCodex Persistent on an exact model id. No provider-wide default or alias inheritance. */
  modelPersistent?: Record<string, ProviderPersistentConfig>;
  /** Catalog-only: do not synthesize a missing max rung for matching routed models. */
  modelSuppressSyntheticMax?: Record<string, boolean>;
  /** Model-specific default Codex reasoning tier; must also be present in the visible tier list. */
  modelDefaultReasoningEfforts?: Record<string, string>;
  /** Operator-owned effort override; none omits effort and uses the provider default. */
  pinnedReasoningEffort?: string;
  /** Per-model operator override, ahead of provider-wide and global pins; caps still apply. */
  modelPinnedReasoningEfforts?: Record<string, string>;
  /** Model-specific Codex reasoning-summary capability. */
  modelSupportsReasoningSummaries?: Record<string, boolean>;
  /** Model-specific Codex Responses verbosity capability. */
  modelSupportsVerbosity?: Record<string, boolean>;
  /**
   * Provider-wide Codex Responses verbosity capability, applied to models the per-model map does not
   * enumerate (a live-discovered id, for example).
   */
  supportsVerbosity?: boolean;
  /** Per-model wire value for Responses `stream_options.reasoning_summary_delivery`. */
  modelReasoningSummaryDelivery?: Record<string, ReasoningSummaryDelivery>;
  /** Anthropic adaptive `thinking.display` policy for this provider. */
  thinkingDisplay?: ThinkingDisplayPolicy;
  /** Per-model override of `thinkingDisplay`, keyed by the exact upstream model id. */
  modelThinkingDisplay?: Record<string, ThinkingDisplayPolicy>;
  /** Exact-model hosted tools that win collisions with Codex client tool declarations. */
  modelPreferHostedTools?: Record<string, string[]>;
  /** Whether the Responses upstream accepts OpenAI's extended hosted web_search fields. */
  supportsOpenAiWebSearchToolFields?: boolean;
  /**
   * Opt xAI Responses destinations into the provider-hosted `x_search` declaration when a live
   * `web_search` tool survives final request normalization.
   */
  xaiResponsesXSearch?: boolean;
  /** One-time Grok subscription wire upgrade; later explicit Chat choices remain authoritative. */
  xaiResponsesDefaultVersion?: number;
  /** One-time Z.AI coding-plan wire upgrade. */
  zaiResponsesDefaultVersion?: number;
  /** Whether the Responses upstream accepts native custom tools and custom_tool_call items. */
  supportsResponsesCustomTools?: boolean;
  /**
   * Hosted tool declarations this Responses destination rejects, so they are stripped from the
   * request instead of being forwarded and 400'd.
   */
  unsupportedHostedTools?: string[];
  /**
   * Hosted tool declarations this Responses destination rejects only in combination with client
   * tools, so they are stripped when the same request also declares a `function` or `custom` tool, or
   * a namespace with members, in `tools`, a client-loaded `additional_tools` catalog, or a
   * `tool_search_output` result.
   */
  unsupportedHostedToolsWithClientTools?: string[];
  /** Provider-local repair for Responses gateways whose lifecycle snapshots omit canonical fields or closing events. */
  responsesSnapshotRepair?: boolean;
  /**
   * Infer the commentary/final_answer phase on assistant messages for Responses passthrough providers
   * whose upstream omits it (e.g. third-party gateways).
   */
  messagePhaseInference?: boolean;
  /**
   * Opt-in (#7427): on a native Responses route, add estimated `usage` to a completed response the
   * provider sent without one, marked by `x-opencodex-usage-estimated`. Never used for cost, spend or quota.
   */
  estimateMissingUsage?: boolean;
  /** Opt-in hosted-web-search bridge for this KEY-auth Responses passthrough provider. */
  webSearchBridge?: ProviderWebSearchBridgeConfig;
  /** Provider-wide mapping from Codex effort labels to upstream `reasoning_effort` values. */
  reasoningEffortMap?: Record<string, string>;
  /** Model-specific mapping from Codex effort labels to upstream `reasoning_effort` values. */
  modelReasoningEffortMap?: Record<string, Record<string, string>>;
  /** Chat gateway reasoning object; also opts custom Responses wires into `reasoning.enabled`. */
  reasoningWireFormat?: "gateway-object";
  /** Model ids that do NOT support a reasoning/thinking parameter. */
  noReasoningModels?: string[];
  /** Model ids that reject caller-specified temperature. */
  noTemperatureModels?: string[];
  /** Model ids that reject caller-specified top_p. */
  noTopPModels?: string[];
  /** Model ids that reject caller-specified stop sequences. */
  noStopModels?: string[];
  /** Model ids that reject caller-specified presence/frequency penalty values. */
  noPenaltyModels?: string[];
  /** Model ids whose Chat Completions endpoint rejects `response_format`. */
  noStructuredOutputModels?: string[];
  /** Model ids whose Chat Completions endpoint rejects `response_format` of type `json_schema` specifically. */
  noJsonSchemaModels?: string[];
  /** Model ids that accept a reasoning-effort field on an ordinary turn but reject it once function tools are present. */
  omitReasoningEffortWithToolsModels?: string[];
  /** Allow multiple tool calls per completion. */
  parallelToolCalls?: boolean;
  /**
   * Opt-in: when `parallelToolCalls` is `false`, actually send `parallel_tool_calls: false` on the
   * `/chat/completions` wire for this provider.
   */
  pinParallelToolCallsFalse?: boolean;
  /** No-tool-call terminal continuation guard: opt-in for `openai-chat` routed turns; `anthropic` turns have it unless this is `false`. */
  terminalContinuationGuard?: boolean;
  /**
   * Opt-in for OpenAI-compatible chat gateways that may close after emitting a complete tool-call
   * delta without `finish_reason` or `[DONE]`.
   */
  openaiChatEofTolerance?: boolean;
  /** Opt-in: fold a `developer` message into a `system` message instead of forwarding the role. */
  foldDeveloperRoleToSystem?: boolean;
  /** Merge text-only Chat instruction messages into one leading system message. LM Studio seeds true. */
  singleLeadingSystemMessage?: boolean;
  /** Drop `image_url.detail` from outbound Chat images for a destination whose schema refuses the field. */
  omitImageDetail?: boolean;
  /**
   * Opt-in: forward `prompt_cache_key` to the upstream `/chat/completions` body. OpenAI-specific
   * extension; strict backends (Groq, Cerebras, etc.) reject unknown fields.
   */
  promptCacheKey?: boolean;
  /**
   * Conversation affinity to the key-pool credential that served a conversation's last turn, so its
   * upstream prompt cache is read again on the next turn instead of rebuilt on another key. Default
   * `auto`.
   */
  cacheAffinity?: CacheAffinityMode;
  /**
   * Opt-in: forward caller `service_tier` values to the upstream `/chat/completions` body. Default
   * off; only enable for providers that document this parameter on the chat wire.
   */
  chatServiceTier?: boolean;
  /**
   * Provider-local passthrough SSE repair for broken openai-responses gateways that reuse exact
   * placeholder message/reasoning ids or omit the terminal id after a stable added event.
   */
  responsesItemIdRepair?: ResponsesItemIdRepairConfig;
  /** Model ids whose tool_choice only accepts `auto` or `none`; forced/named choices are downgraded. */
  autoToolChoiceOnlyModels?: string[];
  /** Model ids that expect prior assistant `reasoning_content` to be preserved in chat history. */
  preserveReasoningContentModels?: string[];
  /**
   * Model ids whose upstream hard-rejects a tool_call continuation missing `reasoning_content`
   * (DeepSeek thinking mode: HTTP 400).
   */
  requiresReasoningPlaceholderModels?: string[];
  /** Default to displaying provider-authored summaries when Responses summary is omitted. */
  showThinkingSummary?: boolean;
  /** Keep raw content-channel reasoning out of client frames for this provider. */
  hideRawReasoning?: boolean;
  /**
   * Default-off Chat-to-Responses display compatibility: expose raw reasoning on the summary channel,
   * verbatim (not a generated summary). hideRawReasoning and wire summary:"none" win.
   */
  rawReasoningAsSummary?: boolean;
  /** Opt-in same-target 429 retry policy. */
  retryOn429?: RateLimitRetryPolicy;
  /** Opt-in retry for pre-stream transient upstream statuses (`providers.<name>.transientRetryOn5xx`). */
  transientRetryOn5xx?: TransientRetryPolicy;
  /** Opt-in replacement of self-contained Responses sends (`providers.<name>.retryOnReset`). */
  retryOnReset?: ResetReplayPolicy;
  /**
   * Model ids whose OpenAI-compatible chat endpoint accepts `reasoning_split: true` and returns
   * thinking separately in `reasoning_content` / `reasoning_details` instead of visible content.
   */
  reasoningSplitModels?: string[];
  /**
   * Model ids served by a gateway that runs no server-side reasoning parser, so a thinking model
   * leaves its chain of thought inline in `content` as `<think>` / `<thinking>` / `<reasoning>`
   * blocks and never sends `reasoning_content` or `reasoning_details`.
   */
  inlineThinkTagModels?: string[];
  /**
   * Model ids whose chat endpoint carries thinking as a structured `reasoning_details` array
   * (MiniMax M-series with `reasoning_split`): stream deltas repeat each detail's `text` as a
   * cumulative snapshot, so the adapter prefix-diffs instead of appending, and preserved
   * reasoning replays as a `reasoning_details` array rather than a `reasoning_content` string
   * (upstream requires the array back verbatim to keep interleaved thinking intact).
   */
  reasoningDetailsModels?: string[];
  /**
   * Model ids whose reasoning is a vendor `thinking: {type}` toggle on the chat-completions wire
   * (MiMo v2.x, GLM 5/5.1 style), NOT an OpenAI `reasoning_effort` ladder.
   */
  thinkingToggleModels?: string[];
  /**
   * Model ids whose reasoning is a `thinking_budget` integer on the chat-completions wire (Qwen3.x
   * style), NOT an OpenAI `reasoning_effort` ladder.
   */
  thinkingBudgetModels?: string[];
  /** Anthropic-compatible gateways that need custom tool names escaped on the wire. */
  escapeBuiltinToolNames?: boolean;
  /** Anthropic-compatible gateways (e.g. AgentRouter) that may close the stream before `message_stop`. */
  anthropicEofTolerance?: boolean;
  /** Opt in to one owner-bound image-context recovery after an upstream 413. */
  anthropicImageContextRecovery?: boolean;
  /**
   * Opt in to prompt-cache-stable image history: over the 100-image cap or the image byte budget,
   * drop and demote older images in blocks so appending an image does not change earlier history.
   */
  anthropicStableImageHistory?: boolean;
  /** Claude Code's typed Advisor server tool (`advisor_20260301`) on the translated Messages lane. */
  forwardAdvisorTool?: boolean;
  /** Experimental, default off. */
  perMessageEffort?: boolean;
  /** Model ids that do NOT accept image inputs. */
  noVisionModels?: string[];
  /** Google adapter mode. "ai-studio" (default) = Generative Language API + x-goog-api-key. */
  googleMode?: "ai-studio" | "vertex" | "cloud-code-assist";
  /** Google tool-schema compatibility policy. Omitted preserves compatible report-only behavior. */
  googleToolSchemaPolicy?: "compatible" | "reject-lossy";
  /** Vertex AI GCP project id. API keys use it to select the project endpoint; "auto" resolves each API key's own project. ADC falls back to GOOGLE_CLOUD_PROJECT / GCLOUD_PROJECT env. */
  project?: string;
  /** Vertex AI location, e.g. "us-central1" or "global". API-key project endpoints default to "global"; ADC falls back to GOOGLE_CLOUD_LOCATION env. */
  location?: string;
  /** Cursor adapter only: MCP servers opencodex starts/connects and exposes to the Cursor agent as callable tools. */
  mcpServers?: Record<string, import("../adapters/cursor/mcp-config").CursorMcpServerConfig>;
  /**
   * Cursor adapter only: opt-in external executor for computer-use / record-screen. opencodex is
   * headless and cannot control a screen itself; provide commands here only when running on a host
   * that can. With no executor, these tools honestly report "not supported".
   */
  desktopExecutor?: import("../adapters/cursor/desktop-executor-contract").DesktopExecutorConfig;
  /**
   * Cursor adapter only: unsafe opt-in escape hatch for Cursor server-driven built-in local
   * read/write/delete/ls/grep/shell/fetch execution. Defaults to false so remote Cursor messages
   * cannot bypass Codex approval/sandbox semantics.
   */
  unsafeAllowNativeLocalExec?: boolean;
  /**
   * Cursor adapter only: native local exec policy mode (`exec-policy.ts`). `"codex-sandbox"` is
   * fail-closed like `"off"` (caller instructions are untrusted); `"on"` grants local fs/shell/fetch
   * to any client reaching the proxy, so keep it off on shared/non-loopback listeners.
   */
  nativeLocalExec?: "off" | "codex-sandbox" | "on";
  /**
   * Antigravity ACP adapter only: limit the provider to local, user-directed turns and refuse
   * subagent, memory, automatic compaction, combo, fallback and remote requests.
   */
  restrictToLocalInteractive?: boolean;
  /**
   * Antigravity ACP adapter only: read each account's quota from the CLI on its own while the
   * dashboard or account selection needs it. Default true. When false only a manual refresh reads it.
   */
  quotaPolling?: boolean;
  /** Antigravity ACP adapter only: which signed-in account serves a turn. */
  accountPoolStrategy?: import("../providers/account-pool/selector").AccountPoolStrategy;
}
