import type { CodexAccountMode, FastWire, OcxProviderConfig } from "../../types";
import type { ProviderBaseUrlChoice } from "../base-url-choices";

export type ProviderAuthKind = "forward" | "oauth" | "key" | "local";
export type MetadataModelIdNormalize = "case-insensitive";

/** Wire protocol a client spoke when it reached the proxy. */
export type InboundWire = "responses" | "chat" | "anthropic";

/**
 * A per-model wire default: a bare string applies to every inbound, while the object
 * form may scope the default to listed inbound protocols and authentication modes.
 */
export type ModelWireDefault = string | {
  wire: string;
  inbound: readonly InboundWire[];
  authModes?: readonly ProviderAuthKind[];
  /** Whether this registry-selected route may relay a caller-owned service_tier. */
  forwardCallerServiceTier?: boolean;
};

export interface ResponsesTerminalRepairPolicy {
  /** Quiet time after a structurally complete output graph before synthesizing completion. */
  graceMs: number;
}

export type ProviderModelDiscoveryScalar = string | number | boolean;

/** Path segment `*` projects at most 256 array elements; containsAny/All match projected scalars exactly. */
export type ProviderModelDiscoveryPredicate =
  | {
      path: readonly string[];
      equalsAny: readonly ProviderModelDiscoveryScalar[];
      caseInsensitive?: boolean;
    }
  | {
      path: readonly string[];
      /** A string-valued upstream target uses substring matching; an array-valued target uses exact element matching. */
      containsAny: readonly ProviderModelDiscoveryScalar[];
      caseInsensitive?: boolean;
    }
  | {
      path: readonly string[];
      /** Uses the same string-substring and array-element semantics as `containsAny`. */
      containsAll: readonly ProviderModelDiscoveryScalar[];
      caseInsensitive?: boolean;
    };

export interface ProviderModelDiscoveryFilter {
  /** Every predicate must match. */
  allOf?: readonly ProviderModelDiscoveryPredicate[];
  /** At least one predicate must match. */
  anyOf?: readonly ProviderModelDiscoveryPredicate[];
  /** No predicate may match. */
  noneOf?: readonly ProviderModelDiscoveryPredicate[];
}

interface ProviderModelDiscoverySharedSpec {
  /** Product-config envelope used by WorkBuddy AI instead of an OpenAI model list. */
  format?: "workbuddy";
  /** Query parameters applied to the resolved discovery URL. */
  query?: Readonly<Record<string, string>>;
  /** Top-level response key containing model rows; defaults to `data`. */
  envelopeKey?: string;
  /** Model-row field containing the provider-native identifier; defaults to `id`. */
  idField?: string;
  /** Declarative eligibility rules evaluated against each untrusted model row. */
  filter?: ProviderModelDiscoveryFilter;
  /** Stable partition: admitted original rows matching ANY predicate precede other rows. Registry-only. */
  preferFirst?: readonly ProviderModelDiscoveryPredicate[];
  /** Optional lower byte ceiling; the process-wide hard ceiling still wins. */
  maxResponseBytes?: number;
  /** Optional lower raw-row ceiling; the process-wide hard ceiling still wins. */
  maxModels?: number;
  /** If a valid extracted id starts with this prefix, strip it and re-validate the remainder. */
  stripIdPrefix?: string;
}

type ProviderModelDiscoveryLocation =
  | {
      /** Registry-owned absolute endpoint. Mutually exclusive with `path`. */
      url: string;
      path?: never;
    }
  | {
      /** Resource path relative to baseUrl; query strings and fragments are disallowed. */
      path: string;
      url?: never;
    }
  | {
      /** Keep the adapter-derived default discovery endpoint. */
      url?: never;
      path?: never;
    };

/** Trusted live-model discovery policy. */
export type ProviderModelDiscoverySpec = ProviderModelDiscoverySharedSpec & ProviderModelDiscoveryLocation;

export interface ProviderRegistryEntry {
  id: string;
  label: string;
  adapter: string;
  baseUrl: string;
  apiKeyTransport?: OcxProviderConfig["apiKeyTransport"];
  alias?: string;
  authKind: ProviderAuthKind;
  /**
   * Credential preset for an auxiliary service rather than a model transport. Its adapter is an
   * identity marker and is intentionally absent from the routable adapter registry.
   */
  credentialOnly?: boolean;
  codexAccountMode?: CodexAccountMode;
  /** OAuth preset may explicitly honor a persisted API-key billing mode. */
  allowKeyAuthOverride?: boolean;
  allowPrivateNetworkByDefault?: boolean;
  keyOptional?: boolean;
  /** Registry-only key-login policy for public model catalogs that cannot authenticate a key. */
  apiKeyValidation?: "unknown";
  /** Free-tier pricing (no paid subscription required). */
  freeTier?: boolean;
  allowBaseUrlOverride?: boolean;
  /** Do not claim an existing same-named key provider whose fixed destination differs from this preset. */
  preserveCustomDestination?: boolean;
  /**
   * Optional endpoint picker for providers with multiple official hosts (e.g. Qwen Cloud token plan
   * vs pay-as-you-go).
   */
  baseUrlChoices?: readonly ProviderBaseUrlChoice[];
  /** Static headers merged into every upstream request for this provider. */
  staticHeaders?: Record<string, string>;
  modelSuffixBracketStrip?: boolean;
  featured?: boolean;
  /** Paid provider sponsorship under SPONSORS.md. */
  sponsor?: { tier: "main" | "standard"; url: string };
  dashboardPreset?: boolean;
  /** The upstream route or service this entry depends on is gone. */
  deprecated?: string;
  note?: string;
  dashboardUrl?: string;
  defaultModel?: string;
  models?: string[];
  liveModels?: boolean;
  /** Registry-only per-model wire defaults for mixed OpenAI-compatible gateways. */
  modelWireDefaults?: Record<string, ModelWireDefault>;
  /** Explicit Fast wire declaration; absence derives from the final model adapter. */
  fastWire?: FastWire | null;
  /** Registry-only per-model override for the upstream request shape used behind a Codex Responses WebSocket turn. */
  modelResponsesUpstreamStreaming?: Record<string, boolean>;
  /** Registry-only repair for a model whose native Responses stream may omit its terminal. */
  modelResponsesTerminalRepair?: Record<string, ResponsesTerminalRepairPolicy>;
  /**
   * Registry-only client-facing item-id repair policy, filled onto the runtime provider only when the
   * user has no explicit policy (derive.ts); never seeded into saved config.
   */
  responsesItemIdRepair?: {
    message?: string[];
    reasoning?: string[];
    repairMissingTerminalIds?: boolean;
    repairInvalidIds?: boolean;
  };
  /** Responses-API resource path for providers whose route is not `/v1/responses`. */
  responsesPath?: string;
  /** Relative send path for the `openai-chat` wire, seeded into saved config exactly like `responsesPath`. */
  chatCompletionsPath?: string;
  /**
   * Canonical or historical endpoints, kept so a saved custom provider that still points at one keeps
   * receiving this row's metadata through `registryEntryForProviderDestination`.
   */
  destinationAliases?: readonly { readonly baseUrl: string; readonly adapter: string }[];
  /** Responses upstream that stores nothing server-side. */
  statelessResponses?: boolean;
  /** Responses parser requires an unambiguous call batch and its matched result batch to stay contiguous. */
  requiresAdjacentResponsesToolResults?: boolean;
  /** Responses upstream that also rejects a tool call with no matching output anywhere in the replayed input. */
  requiresPairedResponsesToolResults?: boolean;
  /** When enabled, tool results that are present but empty are annotated on the wire. */
  annotateEmptyToolOutputs?: boolean;
  /** Registry default for the provider's `service_tier` support; see `OcxProviderConfig.supportsServiceTier`. */
  supportsServiceTier?: boolean;
  /** Registry default for OpenAI extended hosted web_search field support. */
  supportsOpenAiWebSearchToolFields?: boolean;
  /** Registry-only smallest image edge, in pixels, that the upstream accepts on the `openai-chat` wire. */
  minImageEdge?: number;
  /** Registry-only: advertised max_output_tokens includes reasoning and shares the model's context window. */
  reserveReasoningOutputHeadroom?: boolean;
  /** Registry default for native Responses custom-tool support. */
  supportsResponsesCustomTools?: boolean;
  /** Registry default for exact model service-tier capability; explicit config keys win. */
  modelSupportsServiceTier?: Record<string, boolean>;
  /** Registry-only service-tier defaults for an OAuth preset's explicit API-key transport. */
  keyAuthServiceTier?: {
    supportsServiceTier?: boolean;
    modelSupportsServiceTier?: Record<string, boolean>;
    chatServiceTier?: boolean;
  };
  /** Provider-specific copy for the Codex catalog's Fast tier. */
  fastTierDescription?: string;
  /**
   * The Fast lane is billed beyond the plan, so it stays off until the operator sets
   * `providers.<name>.fastEnabled: true` (see `providerFastSwitchOff`).
   */
  fastOptIn?: boolean;
  /** Registry-only destination guard for `modelSupportsServiceTier`. */
  modelServiceTierCapabilityBaseUrlGuard?: (baseUrl: string) => boolean;
  /** Registry default for plaintext reasoning replay; see `OcxProviderConfig.preserveResponsesReasoningContent`. Registry-only like `supportsServiceTier`. */
  preserveResponsesReasoningContent?: boolean;
  /** Registry default for preserving input item IDs; see `OcxProviderConfig.preserveResponsesInputItemIds`. */
  preserveResponsesInputItemIds?: boolean;
  /** Registry default for preserving per-item chat metadata; see `OcxProviderConfig.preserveResponsesMessageMetadata`. */
  preserveResponsesMessageMetadata?: boolean;
  /** Registry default for dropping replayed reasoning items for Responses upstreams that reject them. */
  dropResponsesReasoningItems?: boolean;
  /** Registry defaults for per-model Codex reasoning propagation; explicit user keys win during enrichment. */
  modelSupportsReasoningSummaries?: Record<string, boolean>;
  /** Registry defaults for per-model Codex Responses verbosity support. */
  modelSupportsVerbosity?: Record<string, boolean>;
  /**
   * Registry default applied to EVERY model of this provider, including ids that arrive from live
   * discovery after this table was written.
   */
  supportsVerbosity?: boolean;
  modelDiscovery?: ProviderModelDiscoverySpec;
  contextWindow?: number;
  modelContextWindows?: Record<string, number>;
  /** Registry-supplied picker labels. */
  modelDisplayNames?: Record<string, string>;
  modelInputModalities?: Record<string, string[]>;
  /**
   * Provider-wide input modalities for every model `modelInputModalities` does not enumerate,
   * including ids that arrive from live discovery.
   */
  inputModalities?: string[];
  modelCapabilities?: OcxProviderConfig["modelCapabilities"];
  defaultMaxOutputTokens?: number;
  modelMaxOutputTokens?: Record<string, number>;
  reasoningEfforts?: string[];
  modelReasoningEfforts?: Record<string, string[]>;
  modelDefaultReasoningEfforts?: Record<string, string>;
  reasoningEffortMap?: Record<string, string>;
  modelReasoningEffortMap?: Record<string, Record<string, string>>;
  /** Registry-authoritative models that send OpenAI's direct `reasoning_effort` field. */
  directReasoningEffortModels?: string[];
  reasoningWireFormat?: OcxProviderConfig["reasoningWireFormat"];
  noVisionModels?: string[];
  noReasoningModels?: string[];
  noTemperatureModels?: string[];
  noTopPModels?: string[];
  noStopModels?: string[];
  noPenaltyModels?: string[];
  /** Registry-only seed for `OcxProviderConfig.noJsonSchemaModels`. */
  noJsonSchemaModels?: string[];
  /** Exact models with no established structured-output wire format. Registry-owned at routing. */
  noStructuredOutputModels?: string[];
  /** Opt this provider into parallel tool calls (see OcxProviderConfig.parallelToolCalls). */
  parallelToolCalls?: boolean;
  /** Opt this provider into forwarding prompt_cache_key (OpenAI-specific; strict backends reject it). */
  promptCacheKey?: boolean;
  /** Opt-in: forward `service_tier` on the `/chat/completions` wire. */
  chatServiceTier?: boolean;
  /** OpenAI Chat EOF policy for gateways that omit terminal frames after complete tool calls. */
  openaiChatEofTolerance?: boolean;
  /**
   * Record that this destination rejects the Chat `developer` role (`400 role 'developer' is not
   * allowed`), so both the translated route and the native `/v1/chat/completions` passthrough send
   * `system` instead. Seeds `foldDeveloperRoleToSystem` on the provider config; a user value wins.
   */
  foldDeveloperRoleToSystem?: boolean;
  /** Seed the text-only single-leading-system Chat compatibility policy. A user value wins. */
  singleLeadingSystemMessage?: boolean;
  /**
   * Seed Responses passthrough phase inference (see OcxProviderConfig.messagePhaseInference) for a
   * destination whose models never annotate commentary/final_answer. A user value wins.
   */
  messagePhaseInference?: boolean;
  autoToolChoiceOnlyModels?: string[];
  preserveReasoningContentModels?: string[];
  requiresReasoningPlaceholderModels?: string[];
  /** Opt this provider into visible thinking summaries (see OcxProviderConfig.showThinkingSummary). */
  showThinkingSummary?: boolean;
  reasoningSplitModels?: string[];
  /** See OcxProviderConfig.inlineThinkTagModels. */
  inlineThinkTagModels?: string[];
  reasoningDetailsModels?: string[];
  thinkingToggleModels?: string[];
  thinkingBudgetModels?: string[];
  escapeBuiltinToolNames?: boolean;
  oauthId?: string;
  /** OAuth implementation family; instance identity remains the exact id/oauthId. */
  oauthFamily?: "anthropic";
  virtualModels?: Record<string, { wireModelId: string; reasoningMode: "pro" }>;
  modelMaxInputTokens?: Record<string, number>;
  jawcodeBundle?: string;
  extraMetadataAliases?: string[];
  metadataModelIdNormalize?: MetadataModelIdNormalize;
  googleMode?: "ai-studio" | "vertex" | "cloud-code-assist";
  project?: string;
  location?: string;
}

export type ProviderConfigSeed = Pick<
  OcxProviderConfig,
  "anthropicOAuthInstance" |
  "adapter" | "baseUrl" | "apiKeyTransport" | "responsesPath" | "chatCompletionsPath" | "authMode" | "keyOptional" | "freeTier" | "modelSuffixBracketStrip" | "defaultModel" | "models"
  | "liveModels" | "contextWindow" | "modelContextWindows" | "modelInputModalities"
  | "modelDisplayNames" | "modelCapabilities"
  | "modelMaxInputTokens" | "defaultMaxOutputTokens" | "modelMaxOutputTokens"
  | "reasoningEfforts" | "modelReasoningEfforts" | "modelDefaultReasoningEfforts" | "reasoningEffortMap" | "modelReasoningEffortMap" | "reasoningWireFormat"
  | "noVisionModels" | "noReasoningModels" | "noTemperatureModels" | "noTopPModels" | "noStopModels" | "noPenaltyModels"
  | "autoToolChoiceOnlyModels" | "preserveReasoningContentModels" | "requiresReasoningPlaceholderModels" | "reasoningSplitModels" | "inlineThinkTagModels" | "reasoningDetailsModels" | "thinkingToggleModels" | "thinkingBudgetModels" | "escapeBuiltinToolNames" | "openaiChatEofTolerance" | "foldDeveloperRoleToSystem" | "singleLeadingSystemMessage" | "messagePhaseInference" | "showThinkingSummary"
  | "googleMode" | "project" | "location" | "headers"
>;
