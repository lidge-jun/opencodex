import { effectiveOutputBudget } from "../../adapters/output-budget";
import { normalizeThinkingOptions } from "../../clients/reasoning-controls";
import { nativeEffortClamp, shouldApplyNativeEffortClamp } from "../../codex/catalog";
import { sanitizeLogMetadataString } from "../../lib/redact";
import { stripBracketedModelSuffix } from "../../lib/model-suffix";
import { isNewReasoningLevel } from "../../reasoning-effort";
import type { RouteResult } from "../../router";
import { hardLockRosterGuidance } from "./hard-lock-roster-guidance";
import type { InboundWire } from "../../providers/registry";
import { resolveWireProtocolOverride } from "../adapter-resolve";
import type { OcxConfig, OcxParsedRequest, OcxProviderConfig, TierDecision } from "../../types";
import {
  resolveCodexModelEntitlements,
  entitledCodexAccountIdsForModel,
} from "../../codex/model-entitlements";
import type { SubagentModelEligibleAccountIds } from "../../codex/subagent-model-fallback";
import { subagentFallbackNeedsModelEntitlements } from "../../codex/subagent-model-fallback";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/main-account";
import type { RequestLogContext } from "../request-log";
import type { HandleResponsesOptions } from "./core-options";
import { prepareEffortNormalization, stripEmptyLadderEffort, supportedLadderFor } from "../effort-policy";
import { resolveOpenCodeGoTransport } from "../../providers/opencode-go-transport";
import { getOrAllocateRequestSessionLane } from "../request-log-conversation";
import { shouldPreparePlaintextV2AgentMessages } from "../../responses/plaintext-v2-agent-messages";
import { isPlaintextV2AgentMessagesEnabledForModel } from "../../config/multi-agent-surface";
import { hasValidatedActiveReasoningEffort } from "../../responses/parser";
import { isOpenAiOperatedResponsesDestination, responseTierAuthorityForProvider } from "../../providers/openai-tiers-destination";
import { isCanonicalOpenAiForwardProvider, supportsPlaintextV2AgentMessages, OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import { applyOpenAiVirtualModel } from "../../providers/openai-virtual-models";
import { renameRoutedIdentityInContext } from "../../adapters/identity";
import {
  fastPolicyForModel,
  serviceTierSupportFromPolicy,
  SERVICE_TIER_ADAPTERS,
} from "../../providers/service-tier";
import {
  tierObservationContext,
  decideTier,
  tierValueAfterDecision,
  canonicalFastTierMarker,
} from "../../providers/fastwire";
import { multiAgentGuidanceText, injectDeveloperMessage, collabSurface } from "./collaboration";
import { agySubagentDelegationGuidance } from "../../agy-delegation/subagent-bridge";
import { multiAgentGuidanceEnabled } from "../../config";
import { isInjectionDebugEnabled } from "../../lib/debug-settings";
import { injectionDebugLog } from "../../lib/injection-debug-log";
import { recordAttemptRequestedEffort } from "../request-log";
import type { ResolvedFastPolicy } from "../../providers/fastwire";
import { applyDroidResponsesReasoningDefault } from "../droid-reasoning-default";
import { applyXaiOauthFastModel, xaiOauthFastModelForDecision } from "../../providers/xai-fast-model";
import { planJevQuotaPacing } from "./jev-quota-pacing-apply";
import { comboBlocksSpeedTier, routeComboSpeedTiers } from "../../combos/speed";
import { ultraFastTierEnabled } from "../../config/feature-flags";
import { NATIVE_ULTRAFAST_MODELS } from "../../codex/catalog/native-ultrafast";

/** Preview the billed xAI lane without mutating request state or resolving credentials. */
export function previewXaiOauthWireModel(
  parsed: { options: Pick<OcxParsedRequest["options"], "serviceTier"> },
  route: RouteResult,
  config: OcxConfig,
  inboundWire: InboundWire,
  allowedSpeedTiers?: HandleResponsesOptions["comboSpeedTiers"],
): string {
  if (route.providerName !== "xai" || route.provider.authMode !== "oauth") return route.modelId;
  const provider = resolveWireProtocolOverride(
    route.providerName, route.modelId, route.provider, inboundWire, route.staticPolicy,
  );
  const policy = fastPolicyForModel(
    provider, route.modelId, route.providerName, inboundWire, config.providers[route.providerName],
  );
  const callerTier = parsed.options.serviceTier;
  const allowed = allowedSpeedTiers ?? routeComboSpeedTiers(config, route.combo, route.credentialDomainRewrite);
  const decision = comboBlocksSpeedTier(allowed, config.fastMode, callerTier, policy)
    ? { kind: "drop" as const }
    : decideTier(policy, config.fastMode, callerTier);
  return xaiOauthFastModelForDecision(
    { ...route, provider }, decision,
  ) ?? route.modelId;
}

export const MAX_FAST_WIRE_CAPABILITY_WARNINGS = 256;

export const warnedFastWireCapabilityGaps = new Set<string>();


export function warnFastWireCapabilityGap(providerName: string, modelId: string): void {
  const safeProvider = sanitizeLogMetadataString(providerName) ?? "unknown";
  const safeModel = sanitizeLogMetadataString(modelId) ?? "unknown";
  const key = `${safeProvider}\0${safeModel}`;
  if (warnedFastWireCapabilityGaps.has(key)) return;
  if (warnedFastWireCapabilityGaps.size >= MAX_FAST_WIRE_CAPABILITY_WARNINGS) {
    const oldest = warnedFastWireCapabilityGaps.values().next().value;
    if (oldest !== undefined) warnedFastWireCapabilityGaps.delete(oldest);
  }
  warnedFastWireCapabilityGaps.add(key);
  console.warn(
    `[opencodex] Fast policy for ${safeProvider}/${safeModel} has service-tier capability but no Fast wire; preserving only caller-permitted tier behavior`,
  );
}


/**
 * Keep this trust boundary deliberately narrow: only a key-auth Responses route may consume
 * opaque child-task ciphertext, and the model's final wire override must still be Responses.
 * Callers keep combo attempts on their existing native-only recovery/fail-closed behavior.
 */
export function canPassThroughEncryptedV2AgentTask(
  route: RouteResult,
  inboundWire: InboundWire,
): boolean {
  if (route.combo !== undefined) return false;
  const provider = route.provider;
  if (
    inboundWire !== "responses"
    || provider.allowEncryptedV2AgentTasks !== true
    || (provider.authMode ?? "key") !== "key"
  ) return false;

  return resolveWireProtocolOverride(
    route.providerName,
    route.modelId,
    provider,
    inboundWire,
    route.staticPolicy,
  ).adapter === "openai-responses";
}


export async function resolveSubagentFallbackModelEligibility(args: {
  config: OcxConfig;
  fallbackChain: readonly string[] | null;
  nativeMainReadsForbidden: boolean;
  resolver: typeof resolveCodexModelEntitlements;
}): Promise<SubagentModelEligibleAccountIds | undefined> {
  if (!subagentFallbackNeedsModelEntitlements(args.fallbackChain, args.config)) return undefined;
  const excludeAccountIds = args.nativeMainReadsForbidden
    ? new Set([MAIN_CODEX_ACCOUNT_ID])
    : undefined;
  const snapshot = await args.resolver(args.config, { excludeAccountIds });
  return (modelId) => {
    const entitledAccountIds = entitledCodexAccountIdsForModel(snapshot, modelId);
    return entitledAccountIds
      ? new Set([...entitledAccountIds].filter(accountId => !excludeAccountIds?.has(accountId)))
      : undefined;
  };
}


/** Apply display preferences for the adapter that will produce the upstream reply. */
export function applyReasoningDisplayPolicy(
  parsed: OcxParsedRequest,
  provider: OcxProviderConfig,
  inboundWire: InboundWire,
): void {
  const summary = (parsed._rawBody as { reasoning?: { summary?: unknown } } | undefined)?.reasoning?.summary;
  parsed.options.rawReasoningAsSummary = inboundWire === "responses"
    && provider.adapter === "openai-chat" && provider.rawReasoningAsSummary === true
    && summary !== "none";
  if (inboundWire === "responses" && parsed._rawBody) {
    parsed.options.hideThinkingSummary = summary === "none"
      || (!summary && !hasValidatedActiveReasoningEffort(parsed.options)
        && provider.showThinkingSummary !== true && !parsed.options.rawReasoningAsSummary);
  }
  parsed.options.hideRawReasoning = provider.hideRawReasoning === true;
}

/**
 * Apply every route-dependent request mutation against the final selected route.
 * Must run only after subagent fallback has settled the model/provider.
 */
function applyFinalServiceTier(
  parsed: OcxParsedRequest, route: RouteResult, config: OcxConfig, logCtx: RequestLogContext, inboundWire: InboundWire,
  args: Pick<HandleResponsesOptions, "comboSpeedTiers" | "jevQuotaPacing">,
) {
  // Resolve Fast policy after the final route/wire settles. A1 records the decision on parsed
  // options; the Responses adapter owns the final outbound body write.
  const fastPolicy = fastPolicyForModel(
    route.provider,
    route.modelId,
    route.providerName,
    inboundWire,
    config.providers[route.providerName],
  );
  const modelServiceTierSupport = serviceTierSupportFromPolicy(fastPolicy);
  const callerTier = parsed.options.serviceTier;
  const allowed = args.comboSpeedTiers ?? routeComboSpeedTiers(config, route.combo, route.credentialDomainRewrite);
  const comboPacing = args.jevQuotaPacing === true;
  const globalAuto = config.autoSpeed?.enabled === true && callerTier?.trim().toLowerCase() === "auto";
  const nativeUltraFast = (allowed !== undefined || globalAuto || comboPacing) && route.providerName === OPENAI_CODEX_PROVIDER_ID
    && isCanonicalOpenAiForwardProvider(route.provider)
    ? ultraFastTierEnabled(config) && NATIVE_ULTRAFAST_MODELS.has(route.modelId)
      && tierValueAfterDecision(decideTier(fastPolicy, undefined, "ultrafast"), "ultrafast") === "ultrafast"
    : undefined;
  const blocked = comboBlocksSpeedTier(allowed, config.fastMode, callerTier, fastPolicy, nativeUltraFast)
    || (config.fastMode !== true && typeof callerTier === "string" && callerTier.trim().toLowerCase() === "default"
      && isOpenAiOperatedResponsesDestination(route.provider));
  // Preserve the caller's requested tier for observation even when the target runs at standard speed.
  parsed.options.tierObservation = tierObservationContext(
    fastPolicy,
    blocked ? false : config.fastMode,
    callerTier,
    responseTierAuthorityForProvider(route.provider),
  );
  parsed.options.tierDecision = blocked ? { kind: "drop" } : decideTier(fastPolicy, config.fastMode, callerTier);
  parsed.options.serviceTier = tierValueAfterDecision(parsed.options.tierDecision, callerTier);
  if (blocked && parsed._rawBody && typeof parsed._rawBody === "object") {
    delete (parsed._rawBody as Record<string, unknown>).service_tier;
  }
  if (globalAuto || comboPacing) {
    const inherit = !route.credentialDomainRewrite && modelServiceTierSupport === true;
    planJevQuotaPacing(parsed, {
      route, config, policy: fastPolicy, nativeUltraFast,
      permitted: allowed ?? (inherit ? ["fast", "ultrafast"] : []),
      responseTierAuthoritative: responseTierAuthorityForProvider(route.provider),
    });
  }
  if (fastPolicy.capability === true && fastPolicy.fastWire === null) {
    warnFastWireCapabilityGap(route.providerName, route.modelId);
  }
  applyServiceTierGate(
    route.provider,
    parsed._rawBody,
    parsed.options,
    route.modelId,
    route.providerName,
    inboundWire,
    fastPolicy,
  );
  // xAI OAuth Fast is a serving-lane switch: serialize the variant id, keep the logical id for policy.
  applyXaiOauthFastModel(parsed, route, logCtx);
  if (!logCtx.wireModel && route.provider.modelSuffixBracketStrip
    && (route.provider.adapter === "openai-chat" || route.provider.adapter === "openai-responses" || route.provider.adapter === "ollama-native")) {
    const wireModel = stripBracketedModelSuffix(route.modelId);
    if (wireModel !== route.modelId) logCtx.wireModel = wireModel;
  }
  if (modelServiceTierSupport === false) {
    logCtx.requestedServiceTier = undefined;
    logCtx.requestedSpeedLabel = undefined;
  }

  return modelServiceTierSupport;
}

async function clampFinalReasoningEffort(
  parsed: OcxParsedRequest, route: RouteResult, config: OcxConfig, req: Request, logCtx: RequestLogContext,
  finalSelectedModelId: string,
): Promise<void> {
  {
    // Native passthrough keeps its snapshot-owned effort contract, including saved exclusions.
    if (!shouldApplyNativeEffortClamp(route.providerName, route.provider, finalSelectedModelId)) {
      const previousEffort = parsed.options.reasoning;
      const previousThinkingEnabled = parsed.options.thinkingEnabled;
      normalizeThinkingOptions(route.provider, route.modelId, parsed.options);
      const raw = parsed._rawBody as { reasoning?: unknown } | undefined;
      if (previousEffort !== undefined && parsed.options.reasoning === undefined) {
        if (raw) raw.reasoning = stripEmptyLadderEffort(raw.reasoning, []);
      }
      if (previousThinkingEnabled !== undefined && parsed.options.thinkingEnabled === undefined
        && raw?.reasoning && typeof raw.reasoning === "object" && !Array.isArray(raw.reasoning)) {
        delete (raw.reasoning as { enabled?: boolean }).enabled;
        if (Object.keys(raw.reasoning).length === 0) delete raw.reasoning;
      }
    }
    const { applyEffortCap, effortCapAppliesTo, supportedLadderFor } = await import("../effort-policy");
    const surface = collabSurface(parsed);
    if (effortCapAppliesTo(surface, req.headers, config, parsed._compactionRequest === true)) {
      const capped = applyEffortCap(parsed, req.headers, config, supportedLadderFor(route));
      if (capped) {
        logCtx.requestedEffort = `${capped.from}->${capped.to}`;
        if (isInjectionDebugEnabled()) {
          injectionDebugLog(`[opencodex] ${route.modelId}: effort cap applied (${capped.from} -> ${capped.to}, ${capped.subagent ? "sub-agent" : "main"} turn)`);
        }
      }
    } else if (isInjectionDebugEnabled() && (config.effortCap || config.subagentEffortCap)) {
      injectionDebugLog(`[opencodex] ${route.modelId}: effort cap skipped (surface=${surface ?? "none"}, v2 feature only)`);
    }
  }

  {
    const raw = parsed._rawBody as { reasoning?: { effort?: string } } | undefined;
    // The parser folds `ultra` to `max` only in options.reasoning; the passthrough adapter
    // serializes the raw body, so a raw `ultra` must reach the clamp itself (#7590).
    const rawUltra = raw?.reasoning && typeof raw.reasoning === "object" && raw.reasoning.effort === "ultra";
    const clamped = shouldApplyNativeEffortClamp(route.providerName, route.provider, finalSelectedModelId)
      ? nativeEffortClamp(route.modelId, rawUltra ? "ultra" : parsed.options.reasoning)
      : null;
    if (clamped) {
      parsed.options.reasoning = clamped;
      if (raw?.reasoning && typeof raw.reasoning === "object") raw.reasoning.effort = clamped;
      logCtx.requestedEffort = `${logCtx.requestedEffort ?? (rawUltra ? "ultra" : "max")}->${clamped}`;
    }
  }
}

async function applyFinalReasoningEffort(
  parsed: OcxParsedRequest, route: RouteResult, config: OcxConfig, req: Request, logCtx: RequestLogContext,
  inboundWire: InboundWire, finalSelectedModelId: string, effortSelector: ReturnType<typeof prepareEffortNormalization>,
): Promise<void> {
  {
    const { applyPinnedEffort } = await import("../effort-policy");
    const pinned = applyPinnedEffort(parsed, route, config, effortSelector);
    if (pinned) {
      logCtx.requestedEffort = pinned.from ? `${pinned.from}->${pinned.to}` : pinned.to;
      if (isInjectionDebugEnabled()) {
        injectionDebugLog(`[opencodex] ${route.modelId}: pinned reasoning effort applied (${pinned.from ?? "none"} -> ${pinned.to})`);
      }
    }
  }

  {
    // Last word on a memory turn's effort: the phase setting is more specific than a provider-wide
    // pin, and Codex hard-codes the phase effort with no config key of its own.
    const phase = parsed._memoryModelPhase;
    if (phase) {
      const { applyMemoryModelEffort } = await import("./memory-models");
      const applied = applyMemoryModelEffort(parsed, config, phase);
      if (applied) {
        logCtx.requestedEffort = applied.from ? `${applied.from}->${applied.to}` : applied.to;
        if (isInjectionDebugEnabled()) {
          injectionDebugLog(`[opencodex] ${route.modelId}: memory ${phase} effort applied (${applied.from ?? "none"} -> ${applied.to})`);
        }
      }
    }
  }

  {
    // Before anything reads the model's levels: a new one is settled against this target.
    const { settleNewReasoningLevel } = await import("../new-reasoning-level");
    const raw = parsed._rawBody as { reasoning?: unknown } | undefined;
    const leftOut = settleNewReasoningLevel(route, config, finalSelectedModelId, parsed.options, raw?.reasoning);
    if (leftOut) {
      if (raw && Object.keys(raw.reasoning as object).length === 0) delete raw.reasoning;
      logCtx.requestedEffort = `${leftOut}->none`;
    } else {
      // The parser has no name for it, so nothing has recorded what was asked for.
      const kept = (raw?.reasoning as { effort?: unknown } | null | undefined)?.effort;
      if (typeof kept === "string" && isNewReasoningLevel(kept)) logCtx.requestedEffort ??= kept;
    }
  }

  await clampFinalReasoningEffort(parsed, route, config, req, logCtx, finalSelectedModelId);
  // Chat ingress cannot strip effort against a provisional policy pick. Apply the
  // concrete target's restriction to BOTH adapter options and the raw wire copy;
  // policy-fallback retains the original body before this attempt-local mutation.
  if (inboundWire === "chat" && supportedLadderFor(route)?.length === 0) {
    parsed.options.reasoning = undefined;
    const raw = parsed._rawBody as { reasoning?: unknown } | undefined;
    if (raw) {
      const reasoning = stripEmptyLadderEffort(raw.reasoning, []);
      if (reasoning === undefined) delete raw.reasoning;
      else raw.reasoning = reasoning;
    }
  }
}

async function applySubagentGuidance(parsed: OcxParsedRequest, route: RouteResult, config: OcxConfig, logCtx: RequestLogContext): Promise<void> {
  {
    const guidance = await multiAgentGuidanceText(parsed, {
      multiAgentGuidanceEnabled: config.multiAgentGuidanceEnabled,
      codexAccountNamespace: route.codexAccountNamespace,
      // While the hard lock blocks, a routed request's roster omits native rows.
      ...hardLockRosterGuidance(config, route),
      injectionEffort: config.injectionEffort,
      injectionPrompt: config.injectionPrompt,
    });
    if (guidance) {
      injectDeveloperMessage(parsed, guidance);
      if (isInjectionDebugEnabled()) {
        injectionDebugLog(`[opencodex] ${route.modelId}: multi-agent guidance injected (surface=${collabSurface(parsed)}, guidanceEnabled=${multiAgentGuidanceEnabled(config)}, ${guidance.length} chars)`);
      }
    } else if (isInjectionDebugEnabled() && collabSurface(parsed) !== null) {
      injectionDebugLog(`[opencodex] ${route.modelId}: collab surface=${collabSurface(parsed)}, guidance silent (effort=${parsed.options.reasoning ?? "unset"}, injectionModel=${config.injectionModel ?? "unset"})`);
    }
    const agyGuidance = await agySubagentDelegationGuidance(parsed, config);
    if (agyGuidance) injectDeveloperMessage(parsed, agyGuidance);
  }

  if (config.subagentAnyModel === true) {
    const { anyModelGuidance } = await import("./any-model-guidance");
    const guidance = await anyModelGuidance(parsed, logCtx.requestedModel ?? parsed.modelId);
    if (guidance) {
      injectDeveloperMessage(parsed, guidance);
      if (isInjectionDebugEnabled()) {
        injectionDebugLog(`[opencodex] ${route.modelId}: any-model guidance injected (surface=${collabSurface(parsed)}, ${guidance.length} chars)`);
      }
    }
  }

}

export async function applyFinalRouteRequestNormalization(args: {
  parsed: OcxParsedRequest;
  route: RouteResult;
  config: OcxConfig;
  req: Request;
  logCtx: RequestLogContext;
  inboundWire: InboundWire;
  inboundTransport?: "websocket";
  claudeGoAffinity?: HandleResponsesOptions["claudeGoAffinity"];
  droidDefaultEffort?: HandleResponsesOptions["droidDefaultEffort"];
  comboSpeedTiers?: HandleResponsesOptions["comboSpeedTiers"];
  jevQuotaPacing?: HandleResponsesOptions["jevQuotaPacing"];
}): Promise<void> {
  const { parsed, route, config, req, logCtx, inboundWire, inboundTransport } = args;
  parsed._chatCompletionsInput = inboundWire === "chat";
  const effortSelector = prepareEffortNormalization(parsed, route);
  if (applyDroidResponsesReasoningDefault(
    parsed._rawBody,
    args.droidDefaultEffort,
    { provider: route.provider, modelId: route.modelId },
  )) parsed.options.reasoning = args.droidDefaultEffort;

  // Only Anthropic message routes retain the Codex-facing selector. Other providers must keep
  // their existing response.model contract even when their public and wire model ids differ.
  // Request preparation assigns the original client label separately for synthetic turns.
  const responseModelId = parsed.modelId;
  const preserveAnthropicResponseModel = route.providerName === "anthropic"
    || route.provider.adapter === "anthropic";
  const finalSelectedModelId = route.modelId;
  const virtualModel = applyOpenAiVirtualModel(parsed, route, logCtx, inboundWire);

  // Apply the routed model id upstream: routing may strip a "<provider>/" namespace.
  if (route.modelId !== parsed.modelId) {
    if (parsed._rawBody && typeof parsed._rawBody === "object") {
      (parsed._rawBody as { model?: string }).model = route.modelId;
    }
    parsed.modelId = route.modelId;
  }
  // The parser used the client selector before routing. Set the final model identity
  // here so every dispatch path and each combo child uses its own routed target.
  parsed.context = renameRoutedIdentityInContext(parsed.context, route.modelId);
  // Transport-neutral reliability policy (#875): applies to any Responses
  // upstream whose final adapter is openai-responses, not only WS turns.
  const responsesUpstreamStreaming = route.staticPolicy.model.responsesUpstreamStreaming;

  // Preserve the routed destination for Go recognition, then settle the wire before
  // deriving protocol-scoped affinity. Recognition must not inspect the flipped adapter.
  const routedProvider = route.provider;
  const wireProvider = resolveWireProtocolOverride(
    route.providerName,
    route.modelId,
    routedProvider,
    inboundWire,
    route.staticPolicy,
  );
  route.provider = resolveOpenCodeGoTransport(wireProvider,
    args.claudeGoAffinity ? args.claudeGoAffinity.sessionLane : getOrAllocateRequestSessionLane(req),
    routedProvider);
  parsed._plaintextV2AgentMessages = shouldPreparePlaintextV2AgentMessages({
    enabled: parsed._plaintextV2Decision === true
      && isPlaintextV2AgentMessagesEnabledForModel(config, logCtx.requestedModel ?? responseModelId),
    inboundWire,
    supportedDestination: supportsPlaintextV2AgentMessages(route.provider),
    requestBody: parsed._rawBody,
  });
  if (parsed._plaintextV2AgentMessages) parsed._plaintextV2EverPrepared = true;
  applyReasoningDisplayPolicy(parsed, route.provider, inboundWire);
  if (preserveAnthropicResponseModel) parsed._responseModelId = responseModelId;
  logCtx.model = virtualModel?.selectedModelId ?? route.modelId;
  logCtx.provider = route.providerName;
  logCtx.spendPoolId = route.providerName;
  // Admission precedes adapter serialization. Reserve the same explicit output cap
  // the final destination will send, and recompute from the caller on every fallback.
  const rawBudget = parsed._rawBody && typeof parsed._rawBody === "object"
    ? (parsed._rawBody as { max_output_tokens?: unknown }).max_output_tokens : undefined;
  const outputBudget = effectiveOutputBudget(route.provider,
    route.provider.adapter === "azure" || route.provider.adapter === "azure-openai"
      ? rawBudget : parsed.options.maxOutputTokens, inboundWire === "anthropic" || inboundWire === "chat");
  if (typeof outputBudget === "number" && outputBudget > 0) {
    logCtx.spendOutputCeilingTokens = Math.trunc(outputBudget);
  }
  logCtx.providerAdapter = route.provider.adapter;
  logCtx.routeDecision = route.routeDecision;
  logCtx.policyEligibility = route.policyEligibility;
  const requestedAliasSource = logCtx.requestedModel ?? responseModelId;
  if (route.routeReason === "model-alias" || route.modelId !== requestedAliasSource && requestedAliasSource.includes("/")) logCtx.requestedAlias = requestedAliasSource;

  if (responsesUpstreamStreaming === false && route.provider.adapter === "openai-responses") {
    parsed.stream = false;
    if (parsed._rawBody && typeof parsed._rawBody === "object") {
      (parsed._rawBody as Record<string, unknown>).stream = false;
    }
  }

  // Canonical Codex forward requires store:false. Other upstreams retain their
  // server-side default for previous_response_id reuse, and explicit values win.
  if (
    isCanonicalOpenAiForwardProvider(route.provider)
    && parsed._rawBody && typeof parsed._rawBody === "object"
    && (parsed._rawBody as Record<string, unknown>).store === undefined
  ) {
    (parsed._rawBody as Record<string, unknown>).store = false;
  }

  if (parsed._responseModelId !== undefined && parsed._responseModelId !== parsed.modelId) {
    logCtx.resolvedModel = route.modelId;
    logCtx.wireModel = route.modelId;
    logCtx.responseModelEcho = parsed._responseModelId;
    logCtx.preserveResolvedModelFromRoute = true;
  }

  const modelServiceTierSupport = applyFinalServiceTier(parsed, route, config, logCtx, inboundWire, args);

  await applySubagentGuidance(parsed, route, config, logCtx);

  await applyFinalReasoningEffort(parsed, route, config, req, logCtx, inboundWire, finalSelectedModelId, effortSelector);
  recordAttemptRequestedEffort(logCtx);
  logCtx.modelSupportsServiceTier = SERVICE_TIER_ADAPTERS.has(route.provider.adapter)
    ? modelServiceTierSupport
    : undefined;
}


/**
 * Service-tier capability gate, applied after the final route/wire is settled. A
 * provider explicitly documented as NOT supporting `service_tier` must never
 * receive it: strip the field and clear the logging value even when the caller
 * supplied one (fail closed). A policy-produced canonical Fast decision has
 * already passed capability validation and cannot be vetoed by Chat's caller
 * forwarding permission. On unclassified routes every caller tier remains subject
 * to `forwardCallerTier`.
 */
export function applyServiceTierGate(
  provider: OcxProviderConfig,
  rawBody: unknown,
  options: { serviceTier?: string; tierDecision?: TierDecision },
  modelId?: string,
  providerName?: string,
  inbound: InboundWire = "responses",
  resolvedPolicy?: ResolvedFastPolicy,
): void {
  // A direct unit caller without a model id retains the historical tri-state behavior for
  // adapters outside the OpenAI service-tier family. Once a model is known, resolve the final
  // model adapter as well: an explicit override to Anthropic (or another non-OpenAI wire) must
  // not carry a caller-supplied `service_tier` through a route that cannot forward it.
  if (modelId === undefined && !SERVICE_TIER_ADAPTERS.has(provider.adapter)) return;
  const policy = modelId === undefined
    ? undefined
    : resolvedPolicy ?? fastPolicyForModel(provider, modelId, providerName, inbound);
  const forwardCallerTier = modelId === undefined
    ? provider.supportsServiceTier !== false
    : policy!.forwardCallerTier;
  const rawTier = rawBody && typeof rawBody === "object"
    ? (rawBody as Record<string, unknown>).service_tier
    : undefined;
  const canonicalDecision = options.tierDecision?.kind === "set";
  const callerTierIsForeign = rawTier !== undefined
    && (typeof rawTier !== "string" || canonicalFastTierMarker(rawTier) === undefined);
  const dropForeignCallerTier = policy?.capability === true
    && policy.fastWire?.kind === "service-tier"
    && policy.fastWire?.foreignCallerTiers === "drop"
    && callerTierIsForeign;
  if (policy && policy.capability !== false && canonicalDecision) return;
  if (forwardCallerTier && !dropForeignCallerTier) return;
  if (rawBody && typeof rawBody === "object") {
    delete (rawBody as Record<string, unknown>).service_tier;
  }
  options.serviceTier = undefined;
}
