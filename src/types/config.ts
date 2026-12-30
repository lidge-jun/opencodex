import type { OcxProviderConfig } from "./provider";
import type { CodexAccount, CodexAccountLoginConfig } from "./accounts";
import type { AnthropicAccountPoolConfig, OcxAccountPoolRotationStrategy } from "./anthropic-account-pool";
import type { AnthropicInstanceId } from "../providers/anthropic-instance-id";
import type { OcxFallbackConfig } from "./fallback";
import type { MultiAgentMode, MultiAgentModelMode } from "./multi-agent";
import type { OcxTelemetryConfig } from "./telemetry";
import type { OcxLinkHomeConfig, OcxLinkTransportConfig } from "./link";
import type { OcxRoutingProfileConfig } from "./routing-profile";
import type { OcxComboSpeedTier } from "./combo-speed-tier";
import type { OcxWebSearchSidecarConfig } from "./web-search-sidecar";
import type { OcxApiKeyPolicy } from "./api-key-policy";
import type { OcxAgyDelegationConfig } from "../agy-delegation/types";
export type { AnthropicAccountPoolConfig, AnthropicModelRoute, OcxAccountPoolRotationStrategy, OcxAccountPoolQuotaWindow } from "./anthropic-account-pool";
export type { OcxFallbackConfig, OcxFallbackDeviceConfig, OcxFallbackKind, OcxFallbackSwitches } from "./fallback";
export type { OcxClaudeCodeToolLoadingConfig } from "./claude-tool-loading";
export type { OcxComboSpeedTier } from "./combo-speed-tier";
export type { OcxWebSearchSidecarConfig } from "./web-search-sidecar";
export type { OcxClaudeClassifierEffort, OcxClaudeRemoteHostConfig } from "./claude-code-options";
export type {
  OcxRoutingUnknownEvidenceMode, OcxRoutingProfileCandidate, OcxRoutingProfileRequirements, OcxRoutingProfileOptimize,
  OcxRoutingUnknownCostCapMode, OcxRoutingProfileLimits, OcxRoutingProfileUnknownEvidence,
  OcxRoutingProfileCompatibilitySuite, OcxRoutingProfileCompatibility, OcxRoutingProfileConfig,
} from "./routing-profile";

import type {
  OcxClaudeCodeConfig,
  OcxClaudeDesktopAssignment,
  OcxClaudeDesktopFamily,
  OcxClaudeDesktopModelVisibility,
  OcxClaudeDesktopProfile,
  OcxClientModelVisibility,
} from "./claude-code-config";
export type {
  OcxClaudeCodeConfig,
  OcxClaudeDesktopAssignment,
  OcxClaudeDesktopFamily,
  OcxClaudeDesktopModelVisibility,
  OcxClaudeDesktopProfile,
  OcxClientModelVisibility,
} from "./claude-code-config";

/** Public inference API exposure. Responses and Chat Completions are always served. */
export interface OcxApiSurfacesConfig {
  /** `/v1/messages` and `/v1/messages/count_tokens`. */
  messages?: { enabled?: boolean };
  /** Gemini-compatible routes. The surface is open by default. */
  gemini?: { enabled?: boolean };
}

/** Protocol delivery policy. */
export interface OcxProtocolsConfig {
  /** What happens when the final upstream wire cannot express a requested feature. */
  unrepresentable?: "legacy" | "reject";
  /** A forced `tool_choice` on a Claude model that rejects one. */
  forcedToolChoice?: "refuse" | "auto";
  /** Staged rollout switches. Every switch defaults off and changes no semantics while off. */
  rollout?: {
    /** Eligible Chat candidates inside combos and policy routes send natively. */
    nativeChatCombos?: boolean;
    /** Proxy-managed key-auth Anthropic targets receive `/v1/messages` natively. */
    managedMessagesNative?: boolean;
    /** Extends managed native Messages to Anthropic OAuth accounts. Requires the switch above. */
    managedMessagesNativeOAuth?: boolean;
    /** Chat and Messages clients are encoded directly from adapter events. */
    directEncoders?: boolean;
    /**
     * Chat requests to a concrete Google Antigravity route decode straight into the IR and are
     * answered through the direct encoders, with no internal Responses body in either direction.
     */
    antigravityDirect?: boolean;
    /** Preserve native Gemini payloads for concrete Antigravity OAuth routes on /v1beta. Default off. */
    geminiNativeAntigravity?: boolean;
    /** Compare the dispatch plan with the observed path; never sends a second request. */
    shadowPlan?: boolean;
  };
}

/** Opt-in archived-session auto-cleanup policy. */
export interface StorageCleanupPolicy {
  /** When false/unset, the engine never mutates. Default false. */
  enabled: boolean;
  /** Run when archived session bytes exceed this threshold. */
  trigger: { archivedBytesOver: number };
  /** Either shrink archives toward a byte floor, or remove the oldest N%. */
  target: { reduceToBytes?: number } | { removeOldestPercent?: number };
  schedule: "startup" | "daily" | "weekly" | "manual";
  /** Default quarantine. Permanent only when explicitly set. */
  mode: "quarantine" | "permanent";
  lastRun?: { at: number; freedBytes: number; removed: number };
  /** Epoch ms when the next scheduled evaluation is due. */
  nextRun?: number;
}

/** 사용자가 대시보드에서 직접 추가한 커스텀 모델 정의. */
export interface OcxCustomModel {
  /** 고유 ID (crypto.randomUUID()) */
  id: string;
  provider: string;
  /** Native provider model id; slashes are allowed and encoded for Codex as provider/<hyphenated-id>. */
  modelId: string;
  displayName?: string;
  /** 컨텍스트 윈도우 (토큰) */
  contextWindow?: number;
  /** 입력 모달리티 (선택, 기본 ["text"]) */
  inputModalities?: string[];
  /** Reasoning ladder (Codex labels) this custom row explicitly advertises. */
  reasoningEfforts?: string[];
  /** Default effort label when `reasoningEfforts` is non-empty. */
  defaultReasoningEffort?: string;
  /** Codex tool calling mode override for this custom model. */
  codexToolMode?: "code_mode_only" | "shell";
  addedAt?: string;
}

/**
 * A generated `ocx_` data-plane key. `key` is the secret itself and never leaves the server except in
 * the one-time POST /api/keys response; every other surface sees only the masked prefix.
 */
export interface OcxApiKeyEntry extends OcxApiKeyPolicy {
  id: string;
  name: string;
  key: string;
  createdAt: string;
  pendingRotation?: OcxPendingApiKeyRotation;
  /** Resolved provider names this key may reach. */
  allowedProviders?: string[];
  /** Resolved destinations this key may reach, as a bare model id or a `provider/model` pair. */
  allowedModels?: string[];
  /** Lets this key reach combo targets marked `metered`. */
  allowMeteredComboTargets?: boolean;
}

export interface OcxPendingApiKeyRotation {
  id: string;
  key: string;
  createdAt: string;
  expiresAt: string;
}

/** Durable per-client intent. */
export interface OcxClientIntegrationsConfig {
  /** Durable desired state for native Codex. MISSING MEANS ON. */
  codex?: boolean;
  /** Durable desired state for Grok Build. MISSING MEANS ON. */
  grok?: boolean;
  /** Durable desired state for Claude Desktop. MISSING MEANS ON. */
  "claude-desktop"?: boolean;
}

/**
 * Opt-in opencode-side request timeouts written into the generated opencode provider block (both the
 * V1 `options` and V2 `settings` connection objects).
 */
export interface OcxOpencodeClientExportConfig {
  /** opencode `settings.headerTimeout`: client wait for the proxy's first response header (ms), or false to disable. */
  headerTimeoutMs?: number | false;
  /** opencode `settings.chunkTimeout`: wait between streamed response chunks (ms), or false to disable. */
  chunkTimeoutMs?: number | false;
  /** opencode `settings.timeout`: whole-request bound (ms), or false. opencode applies no default. */
  timeoutMs?: number | false;
}

export interface OcxConfigRebaseProvenance {
  version: 1;
  deletedTopLevelKeys: string[];
}

export type SkillsCatalogRefresh = "per_session" | "per_turn";

export interface OcxSkillsConfig {
  /** Refresh policy for the runtime skills catalog. */
  catalog_refresh?: SkillsCatalogRefresh;
}

export type OcxRuntimeRole = "standalone" | "hub" | "client";

export interface OcxHubConfig {
  /** Canonical browser-reachable management origin advertised by a hub. */
  managementPublicOrigin?: string;
  /**
   * Canonical client-reachable DATA origin of this hub — what a remote machine passes as the
   * positional URL to `ocx connect`, and what `ocx hub invite` prints.
   */
  dataPublicOrigin?: string;
  /** Optional management-only listener for a local HTTPS frontend such as Tailscale Serve. */
  managementIngress?:
    | { enabled: false }
    | { enabled: true; port: number };
}

export interface OcxRemoteGuiConfig {
  /** Exact Tailscale login identities permitted to receive an automatic remote GUI session. */
  allowedTailscaleUsers?: string[];
  /** @deprecated has no effect; remove it from your config. */
  allowInsecureHttp?: boolean;
}

export type OcxConnectedClientId = import("../clients/client-ids").RouteClientId;

/** Redaction policy for management and CLI projections. */
export interface OcxPrivacyConfig {
  /** Mask stored account emails before they leave the proxy. */
  maskEmails?: boolean;
}

export interface OcxClientConnectionConfig {
  serverUrl: string;
  managementUrl: string;
  managementTransport: "direct" | "relay";
  transport?: "hub" | "link";
  link?: OcxLinkTransportConfig;
  selectedClients: OcxConnectedClientId[];
  tokenEnv: "OPENCODEX_API_AUTH_TOKEN";
  apiKeyId: string;
  tokenFingerprint: string;
  protocolVersion: 1;
  connectedAt: string;
  /**
   * sha256/base64url of the catalog bytes this connection wrote, used to tell "still ours" from
   * "edited or replaced" before removing the file on disconnect.
   */
  catalogFingerprint?: string;
  /**
   * The catalog that was on disk before connect overwrote it, base64-encoded, or the empty string
   * when there was none.
   */
  priorCatalog?: string;
  catalogSyncedAt?: string;
  pendingOperation?: {
    kind: "rotate";
    rotationId: string;
    newKeyIssuedAt: string;
    oldKeyBackupPath: string;
  };
}

export interface OcxConfig extends OcxLinkHomeConfig, CodexAccountLoginConfig {
  /** Exact whole-proxy preference, including engine names from newer builds. */
  engine?: string;
  /** Experimental macOS app-server stdout shim; absent or false disables it. */
  chatgptDesktop?: { appServerShim?: boolean; spendCredits?: boolean };
  port: number;
  /** Runtime topology role. Absence preserves the historical standalone behavior. */
  runtimeRole?: OcxRuntimeRole;
  /** Hub-only public management metadata. Presence is inert outside the hub role. */
  hub?: OcxHubConfig;
  /** Opt-in remote dashboard issuance policy. Presence is inert outside the hub role. */
  remoteGui?: OcxRemoteGuiConfig;
  /** Remote-hub client state. The admission secret is stored only in service-api-token. */
  client?: OcxClientConnectionConfig;
  /** Operator-facing redaction policy for management and CLI projections. */
  privacy?: OcxPrivacyConfig;
  /** Runtime skills catalog session snapshotting settings. */
  skills?: OcxSkillsConfig;
  /** Opt-in process-local aggregate request metrics on the authenticated management plane. */
  metricsExport?: { enabled?: boolean };
  /** Batch is off by default. Read-only access permits job and result queries without submission. */
  openaiBatch?: { enabled?: boolean };
  openaiBatchAccess?: "read-only";
  /** Opt-in explicit Antigravity CLI task delegation (`ocx agy-task`); off unless `enabled` is true. */
  agyDelegation?: OcxAgyDelegationConfig;
  telemetry?: OcxTelemetryConfig;
  /**
   * Opt-in recovery of a managed service proxy that stays alive but stops answering /healthz:
   * a separate sentinel process terminates it so its supervisor restarts it (#6671).
   */
  serviceHealthRecovery?: { enabled?: boolean };
  /** Opt in to one identical-turn retry when a Responses completion has no text or tool call. */
  emptyCompletionRetry?: boolean;
  /** Suppress allowlisted client-facing Codex transport hints; provider enforcement is unchanged. */
  dropCodexSafetyBuffering?: boolean;
  /** Opt in to completing truncated plain-text translated Responses turns; default off. */
  completeOnMaxOutputTokens?: boolean;
  /** Whether a login may open a browser on the machine running the proxy. */
  oauthOpenBrowser?: boolean;
  /** Display Codex credits on account cards; display only, default off. */
  showCodexCredits?: boolean;
  /** @deprecated Compatibility-only limit for bounded legacy usage readers. */
  managementUsageMaxReadBytes?: number;
  providers: Record<string, OcxProviderConfig>;
  defaultProvider: string;
  /** Persisted state for newly discovered provider models. Absent keeps legacy "on" behavior. */
  modelDiscovery?: {
    /** `admit` appends arrivals to custom provider selections; default `on`. */
    newModelPolicy?: "on" | "off" | "admit";
    knownModels?: Record<string, {
      ids: string[];
      removed: string[];
      updatedAt: string;
      /** Consecutive successful discoveries in which an active id was absent. */
      missing?: Record<string, number>;
      /** Saved under separate active and removed limits; absent on baselines older builds wrote. */
      separateLimits?: true;
      /** Evidence for the automatic suffix of each provider-local list. No duplicate model ids. */
      automaticChoices?: Partial<Record<"disabled" | "selected", {
        count: number; digest: string;
        /** Positions in the verified suffix that were observed as tiers of a complete effort family. */
        familyTiers?: number[];
      }>>;
    }>;
    recentArrivals?: Record<string, Array<{
      id: string;
      at: string;
      /** Appended to the provider's custom selection by the `admit` policy. */
      admitted?: boolean;
      /** Whether the `off` policy disabled it; absent on rows recorded before #8236. */
      disabledByPolicy?: boolean;
    }>>;
  };
  /** Enable the shipped model alias patterns for providers without an override. */
  defaultModelAliases?: boolean;
  /**
   * When `true`, the raw OpenAI-compatible `/v1/models` list publishes a safe alias (e.g.
   * `SEK-glm-4.7-flash`) as the row `id` instead of `provider/nativeId` (e.g. `Seek/glm-4.7-flash`).
   */
  preferModelAliasIds?: boolean;
  /** Opt-in Cursor Private Inference compatibility rows. */
  cursorEffortRows?: boolean;
  /** Default-on synthetic Fast selectors. */
  fastRows?: boolean;
  /** Opt-in Ultra Fast service tier, default off. */
  ultraFastTier?: boolean;
  /** Add a local quota-paced tier to speed-capable models. Explicit client choices win. */
  autoSpeed?: { enabled: boolean; defaultSpeed?: "inherit" | "auto"; quotaReservePercent?: number };
  /** Optional subset of roster-confirmed accounts for Ultra Fast Pool requests. */
  ultraFastAccountIds?: string[];
  /** Stop new identity-matched main-account requests at configured window usage. */
  codexMainAccountHardLock?: boolean;
  /** Per-window percentages: both default to 98; integers 80..100, short <= long. Either window blocks on its own. */
  codexMainAccountHardLockThresholds?: { short?: number; long?: number };
  /**
   * Extended hard-lock settings: while the lock blocks and no Codex account can serve a qualifying
   * request, the request reroutes to `model` (with `reasoningEffort` when set) instead of failing.
   */
  codexMainAccountHardLockFallback?: { enabled?: boolean; model?: string; reasoningEffort?: string };
  /** Who refreshes the native main ChatGPT login in CODEX_HOME. */
  nativeMainRefresh?: "codex" | "opencodex";
  /** Use included quota to 100% for these accounts; preserves thresholds and credit-spending policy. */
  codexUseRemainingQuotaAccountIds?: string[];
  /** Explicit top-level deletion intent used by stale whole-config rebases. */
  configRebaseProvenance?: OcxConfigRebaseProvenance | Record<string, unknown>;
  /** OpenAI provider-contract migration marker (v2 = single `openai` provider with account mode). */
  openaiProviderTierVersion?: 1 | 2;
  /** One-time migration marker for Antigravity's static-catalog defaults. */
  googleAntigravityStaticCatalogVersion?: 1 | 2;
  /** One-time marker for moving saved rows off a released preset's older default (stale-model-roster-migration). */
  providerDefaultModelsVersion?: number;
  /** One-time marker for moving stored Codex-login helper models to the current Luna (retired-model-migration). */
  helperModelDefaultsVersion?: number;
  /** Claude Code inbound + launcher settings. */
  claudeCode?: OcxClaudeCodeConfig;
  /** Opt-in weekly reserve for explicitly marked caller-forward Claude subscription turns. */
  subscriptionReserve?: {
    enabled?: boolean;
    soft?: number;
    hard?: number;
    targets?: string[];
  };
  /** Which public inference APIs this proxy serves. */
  apiSurfaces?: OcxApiSurfacesConfig;
  /** Protocol delivery policy and rollout switches; see `resolveProtocolSettings`. */
  protocols?: OcxProtocolsConfig;
  /** Per-client durable intent. */
  clientIntegrations?: OcxClientIntegrationsConfig;
  /** Opt-in opencode-side request timeouts emitted into the generated opencode provider block. */
  opencodeClientExport?: OcxOpencodeClientExportConfig;
  /** Opt-in dialect for the managed Pi-based omo block; omitted keeps `openai-completions`. */
  omoClientExport?: { api?: "openai-completions" | "openai-responses" };
  /** Aside account-backed profile synchronization; individual overrides survive bulk refresh. */
  asideProfileSync?: {
    allProfiles?: boolean;
    profiles?: Record<string, boolean>;
    /** Stable provenance for the one legacy root ownership record, or no root owner. */
    legacyProfileId?: number | null;
  };
  /** Up to 16 (MAX_SUBAGENT_MODELS) Codex-facing catalog ids to feature first. */
  subagentModels?: string[];
  /** One-time featured-roster upgrade marker; later user ordering is preserved. */
  subagentModelsVersion?: number;
  /** Display-only order for the Codex picker, independent of subagentModels. */
  modelPickerOrder?: string[];
  /** Saved routed picker preset; applied again when the visible model set changes. */
  modelPickerOrderMode?: "alphabetical" | "provider" | "most-used";
  /** Priority-ordered fallback models for spawned sub-agents. */
  subagentModelFallback?: string[];
  /**
   * Per-primary-model fallback chains for spawned sub-agents, keyed by the requested primary model id
   * (bare native or "provider/model").
   */
  subagentModelFallbackByModel?: Record<string, string[]>;
  /**
   * Capability tier of named models for Codex role auto-assign and delegation Suggest, overriding
   * score, family and price. A model none of the four can place is never proposed.
   */
  codexRoleTiers?: { fast?: string[]; standard?: string[]; frontier?: string[] };
  /**
   * Measured-capability source for Codex role auto-assign. With an Artificial Analysis API key
   * (a literal, ${ENV} or keychain reference) its indexes inform measured tiers.
   */
  codexRoleCapability?: { artificialAnalysis?: { apiKey?: string } };
  /** TTL (ms) for cached sub-agent model availability probes. */
  subagentModelFallbackPollMs?: number;
  injectionModel?: string;
  /** Opt in to synchronizing the selected injection model into Codex's native sub-agent defaults. */
  syncCodexSubagentDefaults?: boolean;
  /** Optional reasoning effort reported as advisory metadata in v2 sub-agent guidance. */
  injectionEffort?: string;
  /**
   * Explicit sideband websocket base for realtime/live joins, mirroring upstream's
   * `experimental_realtime_ws_base_url`.
   */
  experimentalRealtimeWsBaseUrl?: string;
  /** Model ids the user has EXCLUDED from the Grok Build managed block. */
  grokExcludedModels?: string[];
  /** Provider names the dashboard's suggested combos leave out (Combos page). */
  comboSuggestionExcludedProviders?: string[];
  /** When true, OpenAI-routed requests include `service_tier: "priority"` (fast inference). */
  fastMode?: boolean;
  /**
   * Windows/macOS SSE passthrough stream shape. On Windows, "auto" (default) selects eager relay only
   * on a runtime proven to carry the Bun#32111 fix. On macOS, "auto" always stays on legacy tee and
   * eager relay is explicit-only.
   */
  streamMode?: "auto" | "legacy-tee" | "eager-relay";
  /**
   * Custom override for the injected v2 multi-agent guidance body (the text inside the
   * <opencodex_subagent_guidance> tags).
   */
  injectionPrompt?: string;
  /** Proxy-authored multi-agent developer guidance. */
  multiAgentGuidanceEnabled?: boolean;
  /**
   * "Any model": send the parent agent the id of every visible catalog model with the rules for
   * matching a name the user gives, on v1 and v2. Independent of multiAgentGuidanceEnabled.
   */
  subagentAnyModel?: boolean;
  /** Global hard ceiling for the reasoning effort of EVERY proxied turn (main agent AND sub-agents). */
  effortCap?: string;
  /**
   * Hard ceiling applied ONLY to sub-agent turns — requests carrying codex-rs's spawned-child markers
   * (`x-openai-subagent` header, or `subagent_kind` inside `x-codex-turn-metadata`).
   */
  subagentEffortCap?: string;
  /** Global model effort overrides, after provider model/wide pins; none means omission. */
  modelPinnedEfforts?: Record<string, string>;
  /** Optional summary instructions for proxy-generated compaction only (manual and automatic). */
  compactionAdditionalInstructions?: string;
  compactionRouting?: {
    model: string;
    /** Incoming model allowlist: exact selectors or provider/*; omitted means all models. */
    sourceModels?: string[];
    reasoningEffort?: string;
    /** Compaction triggers this override covers; omission means `["manual"]`. */
    triggers?: ("manual" | "auto")[];
  };
  /** Opt-in failure-only recovery; never replaces the initial compaction model. */
  compactionRecovery?: { enabled: boolean; model: string; allowDevinInvalidArgument?: boolean };
  /**
   * Opt-in (default off). When a routed compaction fails with a classified context overflow, retry
   * it once on the same route with oversized tool outputs shortened and the oldest droppable items
   * left out, the remedy codex-rs applies to local compaction. Runs before `compactionRecovery`.
   */
  compactionOverflowShrink?: boolean;
  /** Opt-in outbound old-user-history budget and rapid-compaction circuit breaker for routed Responses. */
  compactionProtection?: { sourceModels: string[]; historyMaxTokens: number; maxRapidCompactions?: number };
  /** Explicit opt-in (enabled === true), default off, for routed v1/v2 readable reasoning retention.
   * Defaults: 20% of the compacting model's context window and 100,000 tokens (the smaller limit).
   * Unknown windows use maxTokens alone; overflow is archived locally with a path notice.
   * Native and opaque compaction output keep their existing protocols. */
  reasoningRetention?: { enabled?: boolean; maxContextPercent?: number; maxTokens?: number };
  nativeReasoningRetention?: { modelSwitch?: boolean; accountSwitch?: boolean }; // canonical ChatGPT reasoning replay allowances; both default off
  /** Per-root fan-out ceilings (src/lib/workflow-budget.ts); omitted fields keep 8 / 256 / 64. */
  workflowBudget?: { maxConcurrentChildren?: number; maxPhysicalSends?: number; maxDistinctChildren?: number };
  routedCatalogDefaults?: import("./routed-catalog-defaults").OcxRoutedCatalogDefaultsConfig; // #6872; provider/model declarations win
  /** Explicit opt-in; resumes Observe using an existing trusted certificate and endpoints. */
  desktopCompatibility?: { startOnProxyStart: boolean; routedProviderUnlock?: boolean };
  /** Destination model for Codex's own memory pipeline, per phase (src/server/responses/memory-models.ts). */
  memoryModels?: {
    extract?: { model: string; reasoningEffort?: string };
    consolidation?: { model: string; reasoningEffort?: string };
  };
  /** Models hidden from Codex discovery without blocking direct proxy calls. */
  disabledModels?: string[];
  /** Omit explicitly disabled native catalog rows, retaining their validated inheritance template. Default: false; direct routing is unchanged. */
  omitDisabledNativeModels?: boolean;
  /** 사용자가 대시보드에서 직접 추가한 커스텀 모델 목록. */
  customModels?: OcxCustomModel[];
  /** Internal, versioned evidence for reconciling custom-model deletions with pre-marker Codex catalog rows. */
  customModelCatalogMigration?: unknown;
  /**
   * Shadow call intercept: redirect Codex's hard-coded helper calls (title generation, commit
   * messages, skill orchestration) to a user-chosen model.
   */
 shadowCallIntercept?: {
   /** When true, requests for known shadow/helper source models are rewritten to the configured model. */
   enabled?: boolean;
   /** Replacement model id (e.g. "gpt-5.5"). */
   model?: string;
   /** Optional override of intercepted source-model prefixes (default: gpt-6-luna, gpt-5.6-luna). */
   sourceModels?: string[];
   /** Optional map from provider id to helper model. */
   followConversation?: Record<string, string>;
 };
  /** Global auto-review (approval reviewer) selector for every catalog row, written by the Models settings panel. */
  autoReviewOverride?: {
    /** When true, the configured model replaces the reviewer on every unowned row. */
    enabled?: boolean;
    /** Public catalog selector in `provider/model` form; blank or absent clears the override. */
    model?: string;
  };
  /** Optional map of blocked model IDs to their replacement model IDs. */
  blockedModelRedirects?: Record<string, string>;
  /** Hard denylist of resolved destinations this proxy refuses to route. */
  deniedModels?: string[];
  /** Multi-agent surface override; mode selection and consent follow MultiAgentMode. */
  multiAgentMode?: MultiAgentMode;
  /** Which revision of the sub-agent surface advisory this install has answered. */
  multiAgentSurfaceAdvisoryVersion?: number;
  /**
   * When `multiAgentMode` is `"v2"`, keep ChatGPT-native catalog rows on v1. Routed parents get v2
   * tools; Sol/Terra can still spawn Grok/Claude.
   */
  keepNativeChatGptOnV1?: boolean;
  /** Per-model surface, keyed by catalog slug (bare native or "provider/model"). */
  multiAgentModeByModel?: Record<string, MultiAgentModelMode>;
  /** Experimental plaintext delivery for native v2 collaboration messages; disabled unless true. */
  plaintextV2AgentMessages?: boolean;
  /** Experimental, default-off ChatGPT recovery for encrypted V2 routed tasks. */
  agentTaskRecovery?: {
    enabled?: boolean;
    /** ChatGPT model used by the recovery request. Default: gpt-5.6-sol. */
    model?: string;
    /** Recovery request timeout in milliseconds. Default: 45000. */
    timeoutMs?: number;
    /** Maximum in-memory ciphertext-to-assignment entries. Default: 200. */
    cacheEntries?: number;
    /**
     * Extra recovery sends when ChatGPT rejects with a transient 5xx or the transport fails, sharing
     * the same credential, deadline, and cache flight. Default: 0 (single attempt); maximum: 2.
     */
    retries?: number;
  };
  /** Quota-reset detection and notification. */
  quotaResetNotify?: OcxQuotaResetNotifyConfig;
  /** Periodic provider model-catalog refresh. */
  catalogAutoRefresh?: OcxCatalogAutoRefreshConfig;
  /** Active provider context limits; native long windows remain within their supported ceilings. */
  providerContextCaps?: Record<string, number>;
  /** Last selected provider caps; retained while a cap is switched off. Not an active limit. */
  providerContextCapValues?: Record<string, number>;
  /** Global Codex-visible context cap value (tokens). Falls back to DEFAULT_PROVIDER_CONTEXT_CAP. */
  contextCapValue?: number;
  /** Bind hostname. Default "127.0.0.1" (loopback only). Set "0.0.0.0" to expose on all interfaces. */
  hostname?: string;
  /**
   * Optional second listener bound to 127.0.0.1 that admits data-plane requests without a credential.
   * Exempting "loopback-looking peers" on the public listener would be unsound — `requestIP()` only
   * proves the last transport hop, and Docker Desktop port forwarding, host-network containers, WSL
   * mirrored networking and tunnels all terminate remote connections locally.
   */
  unauthenticatedLoopbackListener?:
    | { enabled: false }
    | { enabled: true; port?: number };
  /**
   * Outbound proxy URL for provider requests. The literal `"auto"` reads Windows WinINET or macOS
   * static HTTP/HTTPS proxy settings once at startup. Inherited scheme proxies win; on macOS,
   * inherited ALL_PROXY also skips discovery. A macOS `*.<domain>` exception maps to `.<domain>`
   * (including the apex), exact link-local CIDRs are omitted with a warning, and other unsafe
   * exceptions refuse discovery without environment writes.
   */
  proxy?: string;
  /** Hosts that bypass `proxy` for OpenCodex's own outbound provider calls, merged into NO_PROXY at startup. */
  noProxy?: string | string[];
  /** Upstream stall timeout (seconds). */
  stallTimeoutSec?: number;
  /**
   * Connect timeout (ms) for upstream fetch — the deadline from dispatch until the upstream returns
   * its first response header (covers DNS, TCP, TLS, and the header wait; NOT the body stream that
   * follows, which is governed by stallTimeoutSec).
   */
  connectTimeoutMs?: number;
  /** Opt-in (#7958): seconds (max 300) to wait for DNS after a pre-connect failure, then resend once. Unset or 0 is off. */ offlineResendWaitSec?: number;
  /** Graceful shutdown drain timeout (ms). Active turns are aborted after this deadline. Default 5000. */
  shutdownTimeoutMs?: number;
  /** Advertise supports_websockets so Codex opens the WS endpoint. Default false; set true to opt in. */ websockets?: boolean;
  /** Accept the Responses WebSocket from linked Children over the Remote Link. Default false; needs websockets too. */ linkResponsesWebsocket?: boolean;
  /** On a Remote Link Child: true keeps Codex on HTTP over the link even when the Home offers the link WebSocket. Default: follow the Home. */ linkResponsesWebsocketOptOut?: boolean;
  /** Experimental single-lane native OpenAI WebSocket steering; default off. */
  codexNativeSteering?: boolean;
  /** Experimental, default-off saved function-result injection on native multi-agent WebSockets. */
  codexNativeInjection?: boolean;
  /** Opt-in auto-cleanup policy for archived Codex sessions. */
  storageCleanupPolicy?: StorageCleanupPolicy;
  /** Opt-in ceiling in bytes for `usage.jsonl`. */
  usageLedgerMaxBytes?: number;
  /** Opt-in: compress the older part of the usage history in the background. Default off. */
  usageLedgerCompression?: boolean;
  /** Generated API keys for external access to the proxy's /v1/responses endpoint. */
  apiKeys?: OcxApiKeyEntry[];
  /** Auto-start/sync the proxy from the Codex shim before launching Codex. Default true. */
  codexAutoStart?: boolean;
  /** Restore an installed shim after a stable external Codex update replaces it. Default true. */
  codexShimAutoRestore?: boolean;
  /** Opt-in authless Codex Desktop routing. */
  codexDesktopAuthless?: boolean;
  /** Luna Reserve: seeded once from `codexDesktopAuthless`, then independent (absent = off). Grants no entitlement. */
  codexReserveEnabled?: boolean;
  /** Internal marker recording that one-time seed. */
  codexReserveMigration?: number;
  /** Opt into Codex-owned client compaction while keeping OpenCodex routing. */
  codexClientCompaction?: boolean;
  /** Label Codex shows for the injected `opencodex` provider. */
  codexProviderDisplayName?: string;
  /**
   * Compatibility mode: temporarily rewrite Codex resume-history metadata while the proxy is active
   * so Codex App can show old OpenAI chats and opencodex-created exec chats under its default
   * interactive-source/provider filters.
   */
  syncResumeHistory?: boolean;
  /** Freshness window (ms) for the per-provider live `/models` cache. Defaults to 5 min. */
  modelCacheTtlMs?: number;
  /** Evictable retained app-state budget in MiB. Default 256; valid 64..4096. */
  appOwnedMemoryBudgetMb?: number;
  /** Anthropic prompt-cache retention: "short" = 5-min ephemeral, "long" = 1-hour extended, "none" = disabled. */
  cacheRetention?: "none" | "short" | "long";
  /** Web-search sidecar: route web_search for non-OpenAI models through a gpt-mini via ChatGPT passthrough. */
  webSearchSidecar?: OcxWebSearchSidecarConfig;
  /** Advisor sidecar: an OpenCodex-owned expert consultation runtime. */
  advisor?: OcxAdvisorConfig;
  /** Vision sidecar: describe images via a gpt vision model so text-only models can "see" them. */
  visionSidecar?: OcxVisionSidecarConfig;
  /** /v1/images relay for codex's built-in image_gen tool. */
  images?: OcxImagesConfig;
  /** /v1/alpha/search relay for codex's built-in web search client. */
  search?: OcxSearchConfig;
  /** Codex multi-account pool. */
  codexAccounts?: CodexAccount[];
  /** Account ids administratively excluded from future pool selection until resumed. */
  pausedCodexAccountIds?: string[];
  /** Internal policy epochs; null marks malformed disk input and suppresses automatic pause. */
  accountAutoPausePolicyRevisions?: Record<string, string> | null;
  codexAccountPauseState?: Record<string, { revision: string; details?: import("./account-auto-pause").AccountPauseDetails }>;
  /**
   * Account ids, `__main__` included, allowed to keep serving from ChatGPT credits once one of their
   * usage windows is full.
   */
  creditCodexAccountIds?: string[];
  /** Codex pool selection policy. */
  codexPool?: OcxCodexPoolConfig;
  /** Durable token ceilings for the spend-reservation ledger. */
  spend?: OcxSpendConfig;
  /** Historical salted pool aliases; h(pool,P) cannot map to Q != P for any configured provider P. */
  spendPoolAliases?: Record<string, string>;
  /** Opt-in per-account activation of newly reset Codex quota windows. */
  codexQuotaAutoRefresh?: Record<string, {
    fiveHour?: boolean;
    weekly?: boolean;
    /** Upstream reset timestamps already activated, retained across restarts. */
    lastFiveHourResetAt?: number;
    lastWeeklyResetAt?: number;
    /** Observed boundaries retained until activation, even if an idle upstream clock moves. */
    nextFiveHourResetAt?: number;
    nextWeeklyResetAt?: number;
  }>;
  /** Internal, per-account no-replay deadlines in ms. Older readers require strict policy entries. */
  codexQuotaActivationHolds?: Record<string, { fiveHour?: number; weekly?: number }>;
  /**
   * Selection order per account id, higher used earlier; absent = 0. Keyed by id rather than stored
   * on `codexAccounts` rows so the Desktop login (`__main__`), which has no row, can be ordered too.
   */
  codexAccountPriorities?: Record<string, number>;
  /** Per-account proactive-switch threshold overrides. */
  codexAccountAutoSwitchThresholds?: Record<string, number>;
  /** Account id the operator last selected by hand. */
  activeCodexAccountPinned?: string;
  /** Public model-selector namespaces bound to one Codex account. */
  codexAccountNamespaces?: Record<string, string>;
  /** Picker visibility override for account-qualified native models. */
  codexAccountPickerEnabled?: boolean;
  /** Per-client routed model visibility for the Codex catalog and picker (`src/config/client-model-visibility.ts`). */
  codexModelVisibility?: OcxClientModelVisibility;
  /** Opt-in auto-redemption of a main-account Codex reset credit shortly before it expires. */
  resetCreditAutoRedeem?: { enabled?: boolean; leadTimeMinutes?: number };
  /** Shared account-pool kernel, opt-in and off by default. */
  pool?: {
    kernel?: boolean;
    /** Cache-affinity ordering for bound Codex threads. **On unless set to `false`.** */
    cacheAffinity?: boolean;
    /**
     * Operator-declared quota domains: groups of credential ids that demonstrably share one upstream
     * usage limit. Credential ids are provider-scoped elsewhere (the auth store keys an account by
     * provider and id), so each member is written `"<provider>:<credential-id>"` -- a bare `"acct-1"`
     * names one credential per provider and would merge unrelated domains.
     */
    credentialGroups?: Array<{
      /** Operator-chosen group identifier; only equality matters. */
      id: string;
      /** Provider-qualified credential ids (`"<provider>:<credential-id>"`), non-empty. */
      credentials: string[];
      /** Free-text provenance note for the operator's own records. */
      note?: string;
    }>;
  };
  /** Active pool account id for next session. undefined = main (passthrough as-is). */
  activeCodexAccountId?: string;
  /** Auto-switch threshold (0-100). Default 80. 0 = disabled. */
  autoSwitchThreshold?: number;
  /** Opt-in: return bound quota-strategy tasks to recovered higher-priority accounts. */
  codexAccountPriorityFailback?: boolean;
  /** Prefer other identities, reserving the current native sign-in as pool fallback. */
  codexPreserveSignedInAccount?: boolean;
  /** New-session account rotation strategy for the Codex pool. Default quota (today's behaviour). */
  accountPoolStrategy?: OcxAccountPoolRotationStrategy | "reset-first" | "preserve-long-quota";
  /** Successful new-session binds retained on one round-robin selection. Default 1; range 1..100. */
  accountPoolStickyLimit?: number;
  /** Consecutive non-2xx upstream responses before switching future new threads. Default 3. 0 = disabled. */
  upstreamFailoverThreshold?: number;
  /** Sliding 60s transient-failure ratio for Codex pool placement. */
  codexFailureWindow?: boolean;
  /** What a manual pin does while its failure window is degraded. */
  codexPinnedTransientPolicy?: "hold" | "detour-new-threads";
  /** Opt-in: retain one Codex WebSocket per account and thread across turns. Default off. */
  codexWsReuseAcrossTurns?: boolean;
  /** Opt-in native WS upload deltas; implies cross-turn reuse. Default off. */
  codexWsIncrementalUpload?: boolean;
  /** Opt-in provider-origin circuit threshold for proven pre-connection reachability failures. */
  upstreamHostCircuitThreshold?: number;
  /** Opt-in ceiling, in bytes, for a serialized native Responses **passthrough** body. */
  maxUpstreamBodyBytes?: number;
  /** Opt-in compression of native ChatGPT Responses HTTP request bodies: "gzip" or "zstd". */
  upstreamRequestCompression?: "off" | "gzip" | "zstd";
  /**
   * Answer an ambiguous reset this proxy refuses to replay with a retryable 502 instead of 429.
   * Codex retries 5xx but never 429; enabling this accepts a possible duplicate inference.
   */
  replayRefusalRetryable?: boolean;
  /** Optional lossy shortening of historical native Codex images/tool text. */
  upstreamHistorySlim?: "off" | "codex";
  /** Process-wide persistence policy for the Responses continuation cache. */
  responseStatePersistence?: "disk" | "memory-only";
  /** Opt-in ceiling, in bytes, on a decompressed INBOUND data-plane request body. */
  maxInboundBodyBytes?: number;
  /** Aggregate admission budget, in bytes, for concurrent encoded or raised-limit inbound HTTP bodies. */
  maxConcurrentInboundBodyBytes?: number;
  /**
   * Opt-in Anthropic OAuth PROACTIVE routing. It activates on account presence, like every other
   * multi-credential provider, and cannot be switched off: rotating away from an account upstream has
   * just rate-limited only ever runs after a refusal, so stranding it while a second logged-in
   * account sits idle is a defect rather than a configuration choice.
   */
  anthropicAccountPool?: AnthropicAccountPoolConfig;
  /** Generic OAuth multi-account PROACTIVE account preference. */
  oauthAccountFailover?: {
    enabled?: boolean;
  };
  /** Virtual `combo/<id>` models spanning concrete provider/model targets. */
  combos?: Record<string, OcxComboConfig>;
  /**
   * Routing policy profiles (Router Intelligence, RI-04+): explicitly requested `policy/<id>` (or
   * configured alias) models select among an explicit candidate allowlist using hard capability
   * requirements and deterministic scoring.
   */
  routingProfiles?: Record<string, OcxRoutingProfileConfig>;
  /** Background proactive token refresh ("Token Guardian"). Off by default; see OcxTokenGuardianConfig. */
  tokenGuardian?: OcxTokenGuardianConfig;
  /** Additional exact origins allowed for CORS (e.g. HTTPS or chrome-extension://<id>). Loopback origins are always allowed. */
  corsAllowOrigins?: string[];
  /** #8338, opt-in, standalone only: the one reverse proxy a dashboard may sit behind and still remember devices. */
  dashboardTrustedProxy?: {
    origin: string;
    proxyAddresses: string[];
    trustHeaders?: Array<"x-forwarded-host" | "x-forwarded-proto">;
  };
  /**
   * Opt-in, standalone with a non-loopback bind only: exact `http://<private IPv4>[:port]` origins
   * at which the dashboard may remember devices without TLS. Absent, Remember stays direct HTTPS,
   * loopback or `dashboardTrustedProxy`. Parsed by src/config/dashboard-remember-http.ts; enforced
   * in src/server/persistent-gui-session.ts.
   */
  dashboardRememberHttpOrigins?: string[];
  /**
   * OCX-11 fallback off: refuse model or provider fallback per scope, and record per-device local
   * fallback permission. Absent keeps every chain as it was. See src/routing/fallback-policy.ts.
   */
  fallback?: OcxFallbackConfig;
}

export type OcxComboStrategy = "failover" | "round-robin" | "random" | "least-used" | "reset-window" | "jev";
export type OcxComboDefaultEffort = "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
export type OcxComboDefaultEffortMode = "fallback" | "force";

/** How a combo derives the reasoning ladder it publishes to the picker. */
export type OcxComboReasoningEffortMode = "strict" | "adaptive";

/** Policy for how target cooldowns interact with `lastResort` targets. */
export type OcxComboCooldownWaitPolicy = "before-last-resort";

export interface OcxComboTarget {
  /** Configured provider key, or a configured `codexAccountNamespaces` selector. */
  provider: string;
  model: string;
  /** Relative target weight for round-robin batches and random selection. Default 1; valid range 1..10000. */
  weight?: number;
  /** Exact efforts JEV may choose for this target. */
  reasoningEfforts?: OcxComboDefaultEffort[];
  /** Additional speed modes this target may serve. Omitted targets in an explicit policy serve Normal only. */
  speedTiers?: OcxComboSpeedTier[];
  /** Operator-authored capability description sent only to the JEV decision service for this target. */
  modelProfile?: string;
  /** Optional JEV-only relative resource-cost tier. */
  costTier?: import("../combos/jev-decision-contract").JevCostTier | null;
  /** Marks an emergency-only target. */
  lastResort?: boolean;
  /** Pay-per-use target (for example an API-key row behind subscription targets). */
  metered?: boolean;
}

export interface OcxComboConfig {
  targets: OcxComboTarget[];
  /** Ordered failover advances only on confirmed target quota or billing exhaustion. */
  quotaOnlyFallback?: boolean;
  /** Require every failover destination to resolve to the original model ID. */
  preserveFallbackModel?: boolean;
  /** Operator consent for metered targets on a loopback-only proxy. Default false; public listeners still require key consent. */
  allowMeteredTargets?: boolean;
  /** Ordered failover (default), round-robin, weighted random, least-used, or quota reset-window selection. */
  strategy?: OcxComboStrategy;
  /** Successful requests retained on one RR selection batch. Default 1; range 1..100. */
  stickyLimit?: number;
  /** Optional per-target cooldown used only when the upstream response has no Retry-After or Codex reset signal. */
  cooldownMs?: number;
  /** Maximum wait for an eligible target cooldown to expire before failing closed. Default 0; range 0..600000, per selection attempt. */
  waitForCooldownMs?: number;
  /** Opt-in retry pass when all otherwise eligible targets are cooling. Disabled by default. */
  cooldownReprobe?: {
    enabled: boolean;
    /** Minimum interval between recovery passes, in milliseconds. Default 300000; range 1000..86400000. */
    intervalMs?: number;
  };
  /**
   * `before-last-resort` defers targets marked `lastResort` while a normal target is merely cooling
   * and that cooldown can be waited out inside `waitForCooldownMs`.
   */
  cooldownWaitPolicy?: OcxComboCooldownWaitPolicy;
  /** Used as a fallback when the client omits reasoning.effort, or as an override in `force` mode. null/omitted leaves the target default unchanged. */
  defaultEffort?: OcxComboDefaultEffort | null;
  /** `force` makes the combo default override a valid client effort. Omitted / `fallback` preserves client precedence. */
  defaultEffortMode?: OcxComboDefaultEffortMode;
  /** Picker-ladder derivation policy. */
  reasoningEffortMode?: OcxComboReasoningEffortMode;
  jevEffortMode?: import("./combo-jev-effort-mode").OcxComboJevEffortMode; // wire-effort owner on a `jev` combo; omitted = "decide"
  capabilityPolicy?: import("./combo-capability-policy").OcxComboCapabilityPolicy; // omitted = "intersection"
  contextWindowPolicy?: import("./combo-capability-policy").OcxComboContextWindowPolicy; // `union` only; omitted = "min"
  onUnservable?: import("./combo-capability-policy").OcxComboOnUnservable; // `union` only; omitted = "degrade"
  /** Disable image input even when every target supports it. */
  imageInput?: "auto" | "disabled";
  /** Optional public model name replacing the default `combo/<id>` slug. */
  alias?: string;
  /** Explicitly allow a bare OpenAI-native alias (for example `gpt-5.6-sol`) to be represented by this routed combo. */
  nativeAlias?: boolean;
  /** Display-only label for the public catalog row. Required for native aliases. */
  displayName?: string;
  /** Display-only description for the public catalog row; unset keeps the generated text. */
  description?: string;
  /** `strategy: "jev"` only: provider id of the decision service. */
  decisionProvider?: string | null;
  /** JEV only: an ordinary model route for decisions; null explicitly clears management input. */
  decisionModel?: string | null;
  /** `strategy: "jev"` only: decision deadline in milliseconds before failing open to the first eligible target. */
  decisionTimeoutMs?: number;
  /** JEV-only advisory loaded quota evidence; off/unset leaves request bytes unchanged. */
  decisionQuotaSignals?: boolean | null;
  /** JEV-only: offer paid API targets only after matching subscription exhaustion is confirmed. */
  jevSubscriptionFallback?: boolean | null;
  /** JEV-only: pick the fastest permitted speed forecast to last until every applicable reset. */
  jevQuotaPacing?: boolean | null;
  /** Partial 0..100 tier overrides; defaults limited 70/nearlyExhausted 90. null clears. */
  decisionQuotaTiers?: import("../combos/jev-quota-config").JevQuotaTiers | null;
  /**
   * JEV-only opt-in: on TypeSafe and System One, use each target's operator `modelProfile` as the
   * trusted `instructions.model_profiles` entry when no built-in profile exists.
   */
  decisionTrustModelProfiles?: boolean | null;
  /**
   * `strategy: "jev"` only, default off: keep an explicit client session on the target JEV chose for
   * it while the session stays active, so the provider prompt cache stays warm.
   */
  sessionPin?: import("../combos/jev-session-pin-config").JevSessionPinConfig | null;
}

export interface OcxTokenGuardianConfig {
  /** Global kill-switch. Default false — the guardian does nothing unless explicitly enabled. */
  enabled?: boolean;
  /** Seconds between refresh sweeps. Default 21600 (6h). Min 60. */
  tickSeconds?: number;
  /** Random 0..jitterSeconds added before each sweep to de-synchronize. Default 300. */
  jitterSeconds?: number;
  /** Max concurrent refreshes per sweep. Default 3. Min 1. */
  concurrency?: number;
  /** Extra lead (seconds) beyond one tick when deciding a token is "expiring soon". Default 900. */
  leadSeconds?: number;
  /** First backoff (seconds) after a permanent refresh failure. Default 300. */
  failureBackoffBaseSeconds?: number;
  /** Backoff ceiling (seconds). Default 3600. */
  failureBackoffMaxSeconds?: number;
  /** Optional Codex pool session warmup sweep. Default false to avoid background synthetic traffic. */
  codexWarmupEnabled?: boolean;
  /** Max age before a Codex pool account is revalidated via `/codex/responses`. Default 691200 (8d). */
  codexWarmupMaxAgeSeconds?: number;
  /** Model used for optional Codex pool warmup. Default gpt-6-luna. */
  codexWarmupModel?: string;
}

export interface OcxImagesConfig {
  /** Optional custom API-key provider for /v1/images relays. Built-in OpenAI tiers remain automatic. */
  provider?: string;
  /** Upstream timeout (ms) for one image generation/edit call (bridge xAI + /v1/images relay). Default 60000 for the bridge; relay may use a higher default (300000). */
  timeoutMs?: number;
  /** Master switch for the image bridge. Default false — set true to enable paid xAI Grok Imagine generation. */
  bridgeEnabled?: boolean;
  /** xAI image model id. Default "grok-imagine-image-2.0". */
  bridgeModel?: string;
  /** Max image-generation loop iterations before forced-final. Default 3; clamped to [0, 10]. */
  maxRounds?: number;
  /** Max files retained under artifacts/. Oldest deleted when exceeded. Default 200. */
  artifactsKeepCount?: number;
  /** Master switch for the video bridge. Default false — must be explicitly opted in. */
  videoBridgeEnabled?: boolean;
  /** Optional API-key provider that serves `video_gen` (its own baseUrl and key). Unset keeps xAI; an unusable value fails closed. */
  videoProvider?: string;
  /** Model for xAI video generation. Default "grok-imagine-video-1.5-lite" (see src/images/video-capabilities.ts). */
  /** Defaults to grok-imagine-video-1.5-lite. */
  videoBridgeModel?: string;
  /** Max video-gen rounds before forced-final. Default 2 (video is slower than image). */
  videoMaxRounds?: number;
  /** Per-video generation timeout (ms) including polling. Default 300000 (5 min). */
  videoTimeoutMs?: number;
}

export interface OcxSearchConfig {
  /** Total upstream deadline (ms) for one /v1/alpha/search relay. */
  timeoutMs?: number;
}

export interface OcxVisionSidecarConfig {
  /** Explicit Anthropic account pool; unset inherits the request's instance. */
  anthropicInstance?: AnthropicInstanceId;
  /** Master switch. Default: enabled when the selected backend has a usable credential. */
  enabled?: boolean;
  /**
   * Description backend. Unset prefers a usable stored Anthropic OAuth credential, else OpenAI —
   * the historical default order, deliberately unchanged by the union widening (#2188 roadmap
   * 170/180 revised): "routed" describes through the proxy's OWN routing (loopback
   * /v1/chat/completions) with a NAMESPACED "provider/model" describer, is explicit-only, and is
   * never auto-selected from credential availability.
   */
  backend?: "openai" | "anthropic" | "routed";
  /** Vision model that describes images. */
  model?: string;
  /** Max description cache misses admitted in one main-model turn. Zero disables description calls. */
  maxDescriptionsPerTurn?: number;
  /** Sidecar fetch timeout (ms). */
  timeoutMs?: number;
}

/** Advisor sidecar configuration. */
export interface OcxAdvisorConfig {
  /** Master switch. Default: false — the advisor stays off the request path entirely. */
  enabled?: boolean;
  /** The expert model consulted by the sidecar. */
  model?: string;
  /** Secondary Advisor model, in the same format as `model`. */
  fallbackModel?: string;
  /** Reasoning effort for the advisor call. Validated against the canonical effort ladder. */
  effort?: "low" | "medium" | "high" | "xhigh" | "max" | "ultra";
  /** When the advisor is consulted. */
  policy?: "manual" | "preflight" | "adaptive";
  /** question-only sends only the worker's explicit question and disables automatic consultations; full sends expanded, bounded task history (up to 128,000 characters per message and 512,000 characters total across the transcript). */
  contextMode?: "context" | "full" | "question-only";
  /** Adaptive task consultation attempts (manual + automatic). Integer 1–3, default 3. */
  maxConsultationsPerTask?: number;
  /** Advisor fetch timeout (ms). Default 600000 (10 minutes). Max 1800000 (30 minutes). */
  timeoutMs?: number;
  /** Operator consent to send task conversation and tool results to the configured Advisor provider. */
  contextSharingConsent?: "v1";
  /** Auto-mount `opencodex-advisor` MCP + hooks/skills for compatible active client routes. Default: false. */
  autoMountMcp?: boolean;
  /** Explicit client selection works independently of auto-mount; absent follows active routes only when auto-mount is enabled. */
  mcpClients?: string[];
}

/**
 * Codex account-pool selection policy. An excluded account keeps its credential, quota history, and
 * thread affinity, stays visible on the account surface, and remains reachable by explicit account
 * selection.
 */
export interface OcxCodexPoolConfig {
  /** Prefer accounts not at their included usage limit before spending credits. Defaults off. */
  creditsLast?: boolean;
  /** Start idle Codex windows when the pool is initialized. */
  startIdleWindows?: boolean;
  /** Enable process-local affinity for caller-owned credentials; defaults off. */
  requestOwnedAffinity?: boolean;
  /** Pool-only policy; defaults off. */
  poolOnly?: boolean;
  /** Plan keys ordinary rotation skips, matched case-insensitively against the plan stored on each account. */
  excludedPlans?: string[];
  /** Optional per-account response to fresh quota observations at or above a usage percentage. */
  lowQuotaProtection?: CodexLowQuotaProtectionConfig;
}

/** Optional policy for pausing accounts and notifying when selected quota windows are low. */
export interface CodexLowQuotaProtectionConfig {
  enabled: boolean;
  /** Inclusive usage percentage from 1 to 100. */
  threshold: number;
  actions: {
    pause: boolean;
    notify: boolean;
    /** Opt-in: also hand each notice to this host's OS notifier (macOS, Linux). Requires notify. */
    desktop?: boolean;
  };
  windows: {
    short: boolean;
    weekly: boolean;
  };
}

/** Quota-reset notification settings. */
export interface OcxQuotaResetNotifyConfig {
  /** Master switch. Default false — nothing detects, nothing polls, nothing fires. */
  enabled?: boolean;
  /** Which reset kinds to deliver. Default: both. */
  kinds?: Array<"scheduled" | "surprise">;
  /** Idle poll interval in seconds. */
  pollSeconds?: number;
  /**
   * POST the event as JSON here. Treated as a credential: for Slack and Discord the URL itself is the
   * authorization, so it is redacted by `ocx config show` and excluded from `config export`.
   */
  webhookUrl?: string;
  /**
   * Permit a loopback or private-network webhook target. An operator-supplied URL is an SSRF surface,
   * so the default refuses anything that resolves private.
   */
  allowPrivateNetwork?: boolean;
  /** Webhook timeout in milliseconds. Default 5000. */
  timeoutMs?: number;
  /** Run a local command (argv array, never a shell string to avoid shell injection) with the event JSON on stdin. */
  command?: string[];
}

/** Periodic model-catalog auto-refresh settings. */
export interface OcxCatalogAutoRefreshConfig {
  /** Master switch. Default true; false leaves the timer dormant with no upstream calls. */
  enabled?: boolean;
  /** Minutes between refresh ticks. */
  intervalMinutes?: number;
}

/** One scope's token ceiling. */
export interface OcxSpendScopeConfig {
  /** Tokens the scope may hold at once, counting settled spend, open reservations and unresolved spend. */
  maxTokens?: number;
}

/** Durable spend ceilings. */
export interface OcxSpendConfig {
  /** Ceiling for one root workflow -- the user-visible task, including its whole fan-out. */
  root?: OcxSpendScopeConfig;
  /** Ceiling for one authenticated identity, across every root it serves. */
  identity?: OcxSpendScopeConfig;
  /** Ceiling for one account pool, across every identity in it. */
  pool?: OcxSpendScopeConfig;
  /** Days a dormant scope's accounting is retained. */
  retentionDays?: number;
}
