import type { OcxConfig, OcxContentPart, OcxParsedRequest, OcxProviderConfig } from "../types";
import { modelRecordValue, type VisionReasoningEffort } from "../reasoning-effort";
import type { VisionSettings } from "./describe";
import type { ResolvedOpenAiForwardSidecar } from "../providers/openai-sidecar";
import { OPENAI_CODEX_PROVIDER_ID } from "../providers/openai-tiers";
import type { CodexAuthPolicyConfig } from "../codex/auth-context";
import { isCodexReserveRequestEligible } from "../codex/loopback-target";
import { resolveDataPlaneAdmissionSecret, type DataPlaneAdmission } from "../server/auth-cors";
import type { CapturedAdmissionPolicy } from "../types/admission-policy";
import { previewRouteModel } from "../router";
import { intersectAdmissionModelScopes, resolveAdmissionModelScope, routeAllowedByScope, type AdmissionModelScope, type ScopedRoute } from "../server/admission-model-scope";
import { localChatCompletionDestination } from "../lib/local-chat-completion";
import { selfFetchAdmissionToken } from "../lib/local-destinations";
import { resolveWireProtocolOverride } from "../server/adapter-resolve";
import {
  customRowInputModalities,
  isModelVisionSidecarConsumer as isModelTextOnly,
  modelAcceptsImageInput,
} from "./eligibility";
import { normalizeVisionReasoningForModel } from "./reasoning";
import { inheritedAnthropicInstance, resolveSidecarAuth, resolveAnthropicHelperInstance, resolveAnthropicSidecarAuth, withAnthropicHelperRefusal } from "../sidecar/auth";
import { DEFAULT_VISION_TIMEOUT_MS, MAX_VISION_TIMEOUT_MS, MIN_VISION_TIMEOUT_MS } from "./timeout-bounds";
import { carriesImages } from "./image-rewrite";

const DEFAULT_VISION_MODEL = "gpt-6-luna";
/** The default before 261222. A scoped API key may allow it and not the new one. */
const PREVIOUS_DEFAULT_VISION_MODEL = "gpt-5.6-luna";
const DEFAULT_ANTHROPIC_VISION_MODEL = "claude-sonnet-5";
const DEFAULT_REASONING: VisionReasoningEffort = "low";
export const DEFAULT_MAX_DESCRIPTIONS_PER_TURN = 8;

/** Runtime config is permissive: zero is intentional; malformed values fall back to the bounded default. */
export function resolveMaxDescriptionsPerTurn(value: unknown): number {
  if (value === 0) return 0;
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : DEFAULT_MAX_DESCRIPTIONS_PER_TURN;
}

export function isValidVisionTimeoutMs(value: unknown): value is number {
  return typeof value === "number"
    && Number.isInteger(value)
    && value >= MIN_VISION_TIMEOUT_MS
    && value <= MAX_VISION_TIMEOUT_MS;
}

/** Runtime config is permissive: malformed or out-of-range values fall back to the default. */
export function resolveVisionTimeoutMs(value: unknown): number {
  return isValidVisionTimeoutMs(value) ? value : DEFAULT_VISION_TIMEOUT_MS;
}

export interface AnthropicVisionProvider {
  providerName: string;
  provider: OcxProviderConfig;
  config: OcxConfig;
}

/**
 * First enabled Anthropic OAuth provider whose active stored account is not marked for reauth.
 * Delegates to the shared sidecar auth module (#2188) — same predicate as web-search.
 */
export function findAnthropicVisionProvider(config: OcxConfig, parentProviderName?: string): AnthropicVisionProvider | undefined {
  const instance = resolveAnthropicHelperInstance(config, { backendFamily: "anthropic", anthropicInstance: config.visionSidecar?.anthropicInstance, parentProviderName });
  const auth = resolveSidecarAuth(config, instance);
  if (!auth.isAnthropicAuth || !auth.anthropicProviderName || !auth.anthropicProvider) return undefined;
  return { providerName: auth.anthropicProviderName, provider: auth.anthropicProvider, config };
}

export function resolveVisionBackend(
  explicit: "openai" | "anthropic" | "routed" | undefined,
  anthropicSidecar: AnthropicVisionProvider | undefined,
): "openai" | "anthropic" {
  if (explicit === "openai" || explicit === "anthropic") return explicit;
  // "routed" collapses to the legacy default order until its describe executor
  // lands (roadmap 170 → 180 revised): a persisted routed backend without a
  // dispatchable arm degrades exactly like unset rather than crashing. wp3
  // replaces this collapse with the real routed arm in planVisionSidecar.
  return anthropicSidecar ? "anthropic" : "openai";
}

/** Existing family preference, with a builtin parent contributing its own auth availability. */
function preferredVisionBackend(config: OcxConfig, parentProviderName?: string): "openai" | "anthropic" {
  const cfg = config.visionSidecar ?? {};
  const requested = cfg.anthropicInstance ?? inheritedAnthropicInstance(config, parentProviderName);
  const exact = requested ? resolveAnthropicSidecarAuth(config, requested) : undefined;
  const legacy = findAnthropicVisionProvider({ ...config, visionSidecar: { ...cfg, anthropicInstance: undefined } });
  return resolveVisionBackend(cfg.backend, exact
    ? { providerName: exact.anthropicProviderName, provider: exact.anthropicProvider, config } : legacy);
}

/** Native model used by the OpenAI vision helper, including its bounded default. */
export function resolveOpenAiVisionModel(config: Pick<OcxConfig, "visionSidecar">): string {
  return resolveEffectiveVisionModel(config, "openai");
}

/** The default describer, or the previous default when the caller's key scope allows only that one. */
function scopedOpenAiVisionModel(config: OcxConfig, providerName: string, scope: AdmissionModelScope | undefined): string {
  const model = resolveOpenAiVisionModel(config);
  return model === DEFAULT_VISION_MODEL && !routeAllowedByScope(scope, { providerName, modelId: model })
    && routeAllowedByScope(scope, { providerName, modelId: PREVIOUS_DEFAULT_VISION_MODEL }) ? PREVIOUS_DEFAULT_VISION_MODEL : model;
}

/** Effective describer model for the backend `planVisionSidecar` selected. */
export function resolveEffectiveVisionModel(
  config: Pick<OcxConfig, "visionSidecar">,
  backend: "openai" | "anthropic",
): string {
  const configured = config.visionSidecar?.model;
  // A namespaced "provider/model" id belongs to the routed backend only; the
  // forward/OAuth executors POST the model string verbatim, so it falls back
  // to the side's default here (PUT coherence rejects new writes of this
  // shape, but a legacy or hand-edited config must not break the executor).
  const usable = configured && !configured.includes("/") ? configured : undefined;
  return backend === "anthropic"
    ? usable || DEFAULT_ANTHROPIC_VISION_MODEL
    : usable || DEFAULT_VISION_MODEL;
}

function messagesHaveImage(parsed: OcxParsedRequest): boolean {
  return parsed.context.messages.some(m =>
    carriesImages(m.role) && Array.isArray(m.content) && (m.content as OcxContentPart[]).some(p => p.type === "image"));
}

/**
 * Direct-image admission for a routed target. Returns true when capability evidence proves the
 * target cannot accept image input, so the caller must describe or strip the image first.
 * Evidence is consulted highest-first: `modelCapabilities` (the dedicated per-model capability
 * axis), an explicit custom row for the same routed identity, `noVisionModels`, an explicit
 * per-model modality list without `image`, and finally proven-negative registry/vendor metadata.
 * Any of them can require the vision preprocessor. A genuinely unknown custom model is NOT
 * guessed blind: it keeps the established pass-through behaviour. The provider-only fallback
 * keeps legacy unit callers stable; production dispatch always supplies providerName so the
 * complete capability chain is consulted.
 */
export function requiresVisionPreprocessing(
  config: Pick<OcxConfig, "providers"> & { customModels?: OcxConfig["customModels"] },
  provider: Pick<OcxProviderConfig, "noVisionModels" | "modelInputModalities" | "inputModalities" | "modelCapabilities">,
  modelId: string,
  providerName?: string,
): boolean {
  const runtimeDeclared = Object.hasOwn(provider.modelCapabilities ?? {}, modelId)
    ? provider.modelCapabilities?.[modelId]?.inputModalities
    : undefined;
  // `modelCapabilities` is the dedicated per-model capability axis, so it outranks everything
  // below — including an explicit custom row that disagrees. The CLI `--text-only` flag writes it.
  if (runtimeDeclared !== undefined) return !runtimeDeclared.includes("image");
  // An explicit custom row outranks the provider-level hints below, mirroring the catalog overlay
  // in `src/codex/catalog/routed-gather.ts` that already copies this same declaration onto the
  // advertised row. Without it the dashboard advertised "text, image" from the operator's own row
  // while this predicate stripped the image before dispatch.
  const customDeclared = providerName === undefined
    ? undefined
    : customRowInputModalities(config, providerName, modelId);
  // Same rule as the `modelCapabilities` branch above: the declaration answers "can this model
  // take an image", not "is it a text model". A row that lists only `audio` or `video` excludes
  // image input just as `["text"]` does, and `modelAcceptsImageInput` already answers "no image"
  // for it; the narrower `includes("text")` test here made the two predicates disagree and sent
  // the attachment to a model that cannot read it.
  if (customDeclared !== undefined) return !customDeclared.includes("image");
  if (isModelTextOnly(provider, modelId)) return true;
  const runtimeModalities = modelRecordValue(provider.modelInputModalities, modelId) ?? provider.inputModalities;
  if (Array.isArray(runtimeModalities) && runtimeModalities.length > 0) {
    return !runtimeModalities.includes("image");
  }
  if (!providerName) return false;
  return modelAcceptsImageInput(config, { provider: providerName, id: modelId }) === false;
}

type RoutedVisionTarget = { kind: "usable"; model: string } | { kind: "denied" };

function routedVisionAuthorized(config: OcxConfig, route: ScopedRoute, callerScope?: AdmissionModelScope): boolean {
  try {
    if (!routeAllowedByScope(callerScope, route)) return false;
    const destination = localChatCompletionDestination(config);
    const token = selfFetchAdmissionToken(config, destination);
    if (!token) return !destination.requiresAdmissionToken;
    const host = resolveDataPlaneAdmissionSecret(token, config);
    // The proxy chose this credential: its scope binds the helper, its budgets do not (the
    // caller's own budget exclusions are already in callerScope).
    return host !== null && routeAllowedByScope(resolveAdmissionModelScope(config, host, { budgets: false }), route);
  } catch {
    return false;
  }
}

/** An unavailable target can fall back. An admission refusal ends helper selection. */
function resolveRoutedVisionTarget(config: OcxConfig, callerScope?: AdmissionModelScope): RoutedVisionTarget | undefined {
  const cfg = config.visionSidecar;
  if (cfg?.backend !== "routed") return undefined;
  const routedModel = cfg.model;
  const sep = routedModel ? routedModel.indexOf("/") : -1;
  if (!routedModel || sep <= 0 || !routedModel.slice(sep + 1).trim()) return undefined;
  try {
    const route = previewRouteModel(config, routedModel);
    if (route.routeKind !== "explicit-provider" && route.routeKind !== "explicit-account") return undefined;
    if (!routedVisionAuthorized(config, route, callerScope)) return { kind: "denied" };
    const provider = resolveWireProtocolOverride(route.providerName, route.modelId, route.provider, "chat");
    if (requiresVisionPreprocessing(config, provider, route.modelId, route.providerName)) return undefined;
    return { kind: "usable", model: routedModel };
  } catch {
    return undefined;
  }
}

export function shouldResolveOpenAiVisionSidecar(
  config: OcxConfig,
  provider: OcxProviderConfig,
  modelId: string,
  parsed: OcxParsedRequest,
  providerName?: string,
  admissionScope?: AdmissionModelScope,
): boolean {
  if (!requiresVisionPreprocessing(config, provider, modelId, providerName) || !messagesHaveImage(parsed)) return false;
  const cfg = config.visionSidecar ?? {};
  if (cfg.enabled === false) return false;
  if (resolveRoutedVisionTarget(config, admissionScope)) return false;
  return routeAllowedByScope(admissionScope, { providerName: OPENAI_CODEX_PROVIDER_ID, modelId: scopedOpenAiVisionModel(config, OPENAI_CODEX_PROVIDER_ID, admissionScope) })
    && preferredVisionBackend(config, providerName) === "openai";
}

export interface VisionPlan {
  backend: "openai" | "anthropic" | "routed";
  forwardSidecar?: ResolvedOpenAiForwardSidecar;
  anthropicSidecar?: AnthropicVisionProvider;
  /** Namespaced "provider/model" describer for the routed backend (roadmap 180). */
  routedModel?: string;
  /** Loopback dispatch inputs for the routed backend (the listener decides WHICH local port). */
  routedConfig?: Pick<OcxConfig, "port" | "hostname" | "apiKeys" | "unauthenticatedLoopbackListener">;
  advisorAdmissionPolicy?: CapturedAdmissionPolicy;
  settings: VisionSettings;
  maxDescriptionsPerTurn: number;
}

/**
 * Decide whether the vision sidecar should pre-describe images for this request. Raw image
 * delivery is capability-driven: targets proven text-only are preprocessed, targets proven
 * image-capable bypass this planner, and genuinely unknown custom targets retain legacy behavior.
 * The request must
 * carry an image, the sidecar must be enabled, and the selected backend must be dispatchable.
 * Returns undefined otherwise; the caller strips images before any unverified upstream send.
 */
export function planVisionSidecar(
  config: OcxConfig,
  provider: OcxProviderConfig,
  modelId: string,
  parsed: OcxParsedRequest,
  openAiSidecar?: ResolvedOpenAiForwardSidecar,
  options: {
    admission?: Pick<DataPlaneAdmission, "source">;
    codexAuthPolicy?: CodexAuthPolicyConfig;
    providerName?: string;
    advisorAdmissionPolicy?: CapturedAdmissionPolicy;
    admissionScope?: AdmissionModelScope;
  } = {},
): VisionPlan | undefined {
  if (!requiresVisionPreprocessing(config, provider, modelId, options.providerName)) return undefined;
  if (!messagesHaveImage(parsed)) return undefined;
  const cfg = config.visionSidecar ?? {};
  if (cfg.enabled === false) return undefined;

  // Routed arm (roadmap 180 revised): explicit backend + NAMESPACED explicit
  // model only — never inferred from credential availability. Plan-time
  // fence: the target must not be provably blind, and must not itself be a
  // model this planner would re-enter for (belt; the terminal marker on the
  // loopback request is the braces).
  const scope = intersectAdmissionModelScopes(options.admissionScope, options.advisorAdmissionPolicy?.modelScope);
  const routed = resolveRoutedVisionTarget(config, scope);
  if (routed?.kind === "denied") return undefined;
  if (routed) {
    const routedModel = routed.model;
    return {
      backend: "routed",
      routedModel,
      advisorAdmissionPolicy: options.advisorAdmissionPolicy && scope
        ? { ...options.advisorAdmissionPolicy, modelScope: scope } : options.advisorAdmissionPolicy,
      routedConfig: {
        port: config.port,
        ...(config.apiKeys ? { apiKeys: config.apiKeys } : {}),
        // The self-fetch has to honor the unauthenticated loopback listener AND, with no
        // listener, the bind address — so BOTH fields the destination resolver reads have to
        // survive the narrowing or it silently resolves to the wrong local socket (#4236).
        ...(config.hostname ? { hostname: config.hostname } : {}),
        ...(config.unauthenticatedLoopbackListener
          ? { unauthenticatedLoopbackListener: config.unauthenticatedLoopbackListener }
          : {}),
      },
      settings: {
        model: routedModel,
        reasoning: DEFAULT_REASONING,
        timeoutMs: resolveVisionTimeoutMs(cfg.timeoutMs),
      },
      maxDescriptionsPerTurn: resolveMaxDescriptionsPerTurn(cfg.maxDescriptionsPerTurn),
    };
  }
  // A non-dispatchable routed configuration keeps the legacy backend fallback below.

  const backend = preferredVisionBackend(config, options.providerName);
  // An unavailable selected pool degrades to "no plan" (images stripped); it never fails the request.
  const anthropicSidecar = backend === "anthropic"
    ? withAnthropicHelperRefusal("vision", () => findAnthropicVisionProvider(config, options.providerName)) : undefined;
  // A namespaced routed model must never reach the forward/OAuth executors
  // (they POST the string verbatim); the effective-model resolver falls back
  // to each side's default in that case.
  const model = backend === "openai" && openAiSidecar
    ? scopedOpenAiVisionModel(config, openAiSidecar.providerName, scope) : resolveEffectiveVisionModel(config, backend);
  const maxDescriptionsPerTurn = resolveMaxDescriptionsPerTurn(cfg.maxDescriptionsPerTurn);

  if (backend === "anthropic") {
    if (!anthropicSidecar || !routeAllowedByScope(scope, { providerName: anthropicSidecar.providerName, modelId: model })) return undefined;
    return {
      backend,
      anthropicSidecar,
      settings: {
        model,
        reasoning: normalizeVisionReasoningForModel(model, cfg.reasoning) ?? DEFAULT_REASONING,
        timeoutMs: resolveVisionTimeoutMs(cfg.timeoutMs),
      },
      maxDescriptionsPerTurn,
    };
  }

  if (!openAiSidecar || !routeAllowedByScope(scope, { providerName: openAiSidecar.providerName, modelId: model })) return undefined;
  return {
    backend,
    forwardSidecar: openAiSidecar,
    settings: {
      ...(isCodexReserveRequestEligible(options.codexAuthPolicy ?? config, options.admission) ? { reserveCompatibility: true } : {}),
      model,
      reasoning: normalizeVisionReasoningForModel(model, cfg.reasoning) ?? DEFAULT_REASONING,
        timeoutMs: resolveVisionTimeoutMs(cfg.timeoutMs),
    },
    maxDescriptionsPerTurn,
  };
}
