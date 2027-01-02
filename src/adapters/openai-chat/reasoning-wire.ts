import { resolveThinkingEnabled } from "../../clients/reasoning-controls";
import { declaredModelCapabilities, resolveReasoningCapabilities } from "../../providers/reasoning-capabilities";
import { registryEntryForProviderDestination } from "../../providers/registry";
import { configuredReasoningEfforts, isListableReasoningLevel, isNewReasoningLevel, isReasoningEffortOmitted, mapReasoningEffort, reasoningEffortMapFor, resolveEffortAtOrBelow } from "../../reasoning-effort";
import { modelInList, type OcxParsedRequest, type OcxProviderConfig } from "../../types";
import type { AdapterRequest } from "../base";
import { declaresThinkingToggleWire, defaultReasoningLogForNewLevel, reasoningControlsAreUnsupported } from "../reasoning-controls";
import { protectGlmSummaryBudget } from "./summary-budget";
import { isNativeOpenAIChatTarget } from "./wire";

type ExplicitChatReasoningWireResult =
  | { handled: false }
  | { handled: true; reasoningLog?: AdapterRequest["reasoningLog"] };

function isThinkingToggleType(value: string | undefined): value is "enabled" | "disabled" | "adaptive" {
  return value === "enabled" || value === "disabled" || value === "adaptive";
}

export function chatOmittedReasoningFields(requested: unknown, wireBody: unknown): Pick<AdapterRequest, "reasoningOmitted"> {
  const body = (wireBody ?? {}) as Record<string, unknown>;
  return requested !== undefined
    && [body.reasoning_effort, body.reasoning, body.thinking, body.thinking_budget].every(v => v === undefined)
    ? { reasoningOmitted: true } : {};
}

/** A destination policy can drop or rewrite the logged field after the log was built, so the serialized body decides. */
export function chatReasoningReachedWire(
  reasoningLog: AdapterRequest["reasoningLog"],
  wireBody: unknown,
): reasoningLog is NonNullable<AdapterRequest["reasoningLog"]> {
  if (reasoningLog?.wireField === undefined) return reasoningLog !== undefined;
  let value: unknown = wireBody;
  for (const key of reasoningLog.wireField.split(".")) value = (value as Record<string, unknown> | undefined)?.[key];
  return value === reasoningLog.wireValue;
}

/** A legacy ladder alone must not opt a translated toggle wire into a second control. */
function declaresIndependentChatReasoningEffort(provider: OcxProviderConfig, modelId: string): boolean {
  const explicit = declaredModelCapabilities(provider.modelCapabilities, modelId)?.supportsReasoningEffort;
  const registry = declaredModelCapabilities(registryEntryForProviderDestination(provider)?.modelCapabilities, modelId)?.supportsReasoningEffort;
  return (explicit ?? registry) === true;
}

/** Only explicit control axes opt legacy Chat destinations into independent projection. */
export function declaresIndependentChatReasoningControls(provider: OcxProviderConfig, modelId: string): boolean {
  const explicit = declaredModelCapabilities(provider.modelCapabilities, modelId);
  const registry = declaredModelCapabilities(registryEntryForProviderDestination(provider)?.modelCapabilities, modelId);
  return (["supportsThinkingToggle", "supportsReasoningEffort"] as const)
    .some(axis => typeof (explicit?.[axis] ?? registry?.[axis]) === "boolean");
}

/** Wire value for a native Chat caller's `ultra`. */
export function nativeChatUltraWireEffort(provider: OcxProviderConfig, modelId: string): string | undefined {
  const ladder = configuredReasoningEfforts(provider, modelId);
  if (ladder?.includes("ultra")) return "ultra";
  if (declaresThinkingToggleWire(provider, modelId)) {
    // Keep the original alias for the independent policy to omit effort and select thinking.
    if (declaresIndependentChatReasoningEffort(provider, modelId)
      && isReasoningEffortOmitted(reasoningEffortMapFor(provider, modelId)?.max)) return "max";
    return ladder ? resolveEffortAtOrBelow("max", ladder) ?? "max" : "max";
  }
  return mapReasoningEffort(provider, modelId, "ultra");
}

function applyGatewayObjectReasoning(
  nativeOpenAI: boolean,
  wireEffort: string,
  resolvedThinkingEnabled: boolean | undefined,
  body: Record<string, unknown>,
): ExplicitChatReasoningWireResult {
  if (nativeOpenAI) {
    delete body.reasoning;
    body.reasoning_effort = wireEffort;
    return { handled: true, reasoningLog: { effectiveEffort: wireEffort, wireField: "reasoning_effort", wireValue: wireEffort } };
  }
  delete body.reasoning_effort;
  body.reasoning = { enabled: resolvedThinkingEnabled ?? true, effort: wireEffort };
  return { handled: true, reasoningLog: { effectiveEffort: wireEffort, wireField: "reasoning.effort", wireValue: wireEffort } };
}

function droppedExplicitChatReasoning(
  requestedEffort: string | undefined,
  resolvedThinkingEnabled?: boolean,
): ExplicitChatReasoningWireResult {
  if (resolvedThinkingEnabled !== undefined) {
    const thinkingType = resolvedThinkingEnabled ? "enabled" : "disabled";
    return { handled: true, reasoningLog: { effectiveEffort: thinkingType, wireField: "thinking.type", wireValue: thinkingType } };
  }
  return { handled: true, reasoningLog: defaultReasoningLogForNewLevel(requestedEffort) };
}

/** Apply provider-declared reasoning wire policy after the effective provider is resolved. */
export function applyExplicitChatReasoningWirePolicy(options: {
  provider: OcxProviderConfig;
  modelId: string;
  hasTools: boolean;
  thinkingEnabled: boolean | undefined;
  requestedEffort: string | undefined;
  wireEffort: string | undefined;
  reasoningDisabled: boolean;
  body: Record<string, unknown>;
}): ExplicitChatReasoningWireResult {
  const {
    provider,
    modelId,
    hasTools,
    thinkingEnabled,
    requestedEffort,
    wireEffort: mappedWireEffort,
    reasoningDisabled,
    body,
  } = options;

  const capabilities = resolveReasoningCapabilities(provider, modelId);
  if (reasoningDisabled || reasoningControlsAreUnsupported(provider, modelId)) {
    delete body.reasoning_effort; delete body.reasoning; delete body.thinking;
    return droppedExplicitChatReasoning(requestedEffort);
  }
  const toggleWire = declaresThinkingToggleWire(provider, modelId);
  const toggleDisabled = toggleWire && capabilities.supportsThinkingToggle === false;
  if (hasTools && modelInList(provider.omitReasoningEffortWithToolsModels, modelId)
    && !declaresIndependentChatReasoningControls(provider, modelId)) {
    delete body.reasoning_effort; delete body.reasoning;
    return droppedExplicitChatReasoning(requestedEffort);
  }
  const requestedStrength = requestedEffort === "ultra" ? "max" : requestedEffort;
  const wireEffort = toggleDisabled && isThinkingToggleType(mappedWireEffort) ? requestedStrength : mappedWireEffort;
  if (capabilities.supportsReasoningEffort === false && !toggleWire) {
    delete body.reasoning_effort; delete body.reasoning;
    if (capabilities.supportsThinkingToggle === false) delete body.thinking;
    return droppedExplicitChatReasoning(requestedEffort);
  }
  const omitIndependentEffort = toggleWire && declaresIndependentChatReasoningEffort(provider, modelId)
    && requestedStrength !== undefined
    && isReasoningEffortOmitted(reasoningEffortMapFor(provider, modelId)?.[requestedStrength]);
  // A native caller's ultra stays on the wire when the provider explicitly advertises it.
  // In that case the max alias belongs to a different value, even though the shared mapper folds ultra.
  if (omitIndependentEffort && !(requestedEffort === "ultra" && body.reasoning_effort === "ultra")) {
    delete body.reasoning_effort;
  }
  const resolvedThinkingEnabled = toggleWire && !toggleDisabled
    ? resolveThinkingEnabled(provider, modelId, {
      thinkingEnabled: thinkingEnabled ?? (omitIndependentEffort && requestedStrength !== undefined && isListableReasoningLevel(requestedStrength)
        && !isThinkingToggleType(requestedStrength)
        ? requestedStrength !== "none" : undefined),
      reasoning: requestedEffort,
    })
    : undefined;
  if (toggleDisabled) {
    delete body.thinking;
    delete body.reasoning;
    delete body.reasoning_effort;
  } else if (toggleWire) {
    // These values are the provider's declared thinking discriminator, never strengths. This
    // remains true when the catalog also advertises a separate, real effort axis.
    if (isThinkingToggleType(wireEffort)) {
      const thinkingType = resolvedThinkingEnabled === undefined
        ? wireEffort
        : resolvedThinkingEnabled ? "enabled" : "disabled";
      body.thinking = { type: thinkingType };
      delete body.reasoning_effort;
      delete body.reasoning;
      return {
        handled: true,
        reasoningLog: {
          effectiveEffort: thinkingType,
          wireField: "thinking.type",
          wireValue: thinkingType,
        },
      };
    }
    if (resolvedThinkingEnabled !== undefined) {
      const thinkingType = resolvedThinkingEnabled ? "enabled" : "disabled";
      body.thinking = { type: thinkingType };
      // A second control still goes through tool omission and gateway projection below.
      if (capabilities.supportsReasoningEffort === false) {
        delete body.reasoning_effort;
        delete body.reasoning;
        return {
          handled: true,
          reasoningLog: {
            effectiveEffort: thinkingType,
            wireField: "thinking.type",
            wireValue: thinkingType,
          },
        };
      }
    }
    if (capabilities.supportsReasoningEffort === false) {
      delete body.reasoning_effort; delete body.reasoning;
      return droppedExplicitChatReasoning(requestedEffort);
    }
  }
  if (hasTools && modelInList(provider.omitReasoningEffortWithToolsModels, modelId)) {
    delete body.reasoning_effort; delete body.reasoning;
    return droppedExplicitChatReasoning(requestedEffort, resolvedThinkingEnabled);
  }
  if (provider.reasoningWireFormat !== "gateway-object") {
    if (!toggleDisabled) return { handled: false };
    if (wireEffort === undefined) return droppedExplicitChatReasoning(requestedEffort);
    body.reasoning_effort = wireEffort;
    return { handled: true, reasoningLog: { effectiveEffort: wireEffort, wireField: "reasoning_effort", wireValue: wireEffort } };
  }

  const nativeOpenAI = isNativeOpenAIChatTarget(provider);
  if (requestedEffort === "none") {
    if (omitIndependentEffort) {
      delete body.reasoning_effort;
      delete body.reasoning;
      return { handled: true };
    }
    if (nativeOpenAI) {
      delete body.reasoning;
      body.reasoning_effort = "none";
      return {
        handled: true,
        reasoningLog: {
          effectiveEffort: "none",
          wireField: "reasoning_effort",
          wireValue: "none",
        },
      };
    }
    delete body.reasoning_effort;
    const enabled = resolvedThinkingEnabled ?? false;
    body.reasoning = { enabled };
    return {
      handled: true,
      reasoningLog: {
        effectiveEffort: enabled ? "enabled" : "none",
        wireField: "reasoning.enabled",
        wireValue: enabled,
      },
    };
  }
  if (wireEffort === undefined) return toggleDisabled ? droppedExplicitChatReasoning(requestedEffort) : { handled: false };
  return applyGatewayObjectReasoning(nativeOpenAI, wireEffort, resolvedThinkingEnabled, body);
}

function thinkingBudgetForEffort(parsed: OcxParsedRequest, reasoningEffort: string, maxOutputTokens?: number): number | undefined {
  if (parsed.options.reasoning === "minimal") return 0;
  const maxBudget = maxOutputTokens ?? 32768;
  const fractions: Record<string, number> = { low: 0.20, medium: 0.50, high: 0.75, xhigh: 0.90, max: 1.0 };
  const fraction = Object.hasOwn(fractions, reasoningEffort)
    ? fractions[reasoningEffort]
    : isNewReasoningLevel(reasoningEffort) ? 0.50 : undefined;
  return fraction === undefined ? undefined : Math.max(1, Math.floor(maxBudget * fraction));
}

function fallbackReasoningLogForNewLevel(
  requestedEffort: string | undefined,
  body: Record<string, unknown>,
): AdapterRequest["reasoningLog"] {
  const thinkingType = (body.thinking as { type?: string } | undefined)?.type;
  if (isNewReasoningLevel(requestedEffort) && isThinkingToggleType(thinkingType)) {
    return { effectiveEffort: thinkingType, wireField: "thinking.type", wireValue: thinkingType };
  }
  return defaultReasoningLogForNewLevel(requestedEffort);
}

export function applyChatReasoningToBody(options: {
  provider: OcxProviderConfig;
  parsed: OcxParsedRequest;
  hasTools: boolean;
  maxTokens: number | undefined;
  body: Record<string, unknown>;
}): AdapterRequest["reasoningLog"] {
  const { provider, parsed, hasTools, maxTokens, body } = options;
  const reasoningDisabled = modelInList(provider.noReasoningModels, parsed.modelId);
  const requestedEffort = protectGlmSummaryBudget(body, provider.baseUrl, parsed.options.reasoning)
    ? "low" : parsed.options.reasoning;
  const reasoningEffort = mapReasoningEffort(provider, parsed.modelId, requestedEffort);
  const explicitReasoning = applyExplicitChatReasoningWirePolicy({
    provider, modelId: parsed.modelId, hasTools, thinkingEnabled: parsed.options.thinkingEnabled,
    requestedEffort, wireEffort: reasoningEffort, reasoningDisabled, body,
  });
  if (explicitReasoning.handled) return explicitReasoning.reasoningLog;
  if (reasoningEffort === undefined) return fallbackReasoningLogForNewLevel(requestedEffort, body);
  if (modelInList(provider.thinkingBudgetModels, parsed.modelId)) {
    const budget = thinkingBudgetForEffort(parsed, reasoningEffort, maxTokens);
    if (budget === undefined) return fallbackReasoningLogForNewLevel(requestedEffort, body);
    body.thinking_budget = budget;
    return {
      effectiveEffort: parsed.options.reasoning === "minimal" ? "minimal"
        : isNewReasoningLevel(reasoningEffort) ? "medium" : reasoningEffort,
      wireField: "thinking_budget",
      wireValue: budget,
    };
  }
  if (modelInList(provider.thinkingToggleModels, parsed.modelId) && !declaresIndependentChatReasoningEffort(provider, parsed.modelId)) {
    if (isThinkingToggleType(reasoningEffort)) {
      body.thinking = { type: reasoningEffort };
      return { effectiveEffort: reasoningEffort, wireField: "thinking.type", wireValue: reasoningEffort };
    }
    return fallbackReasoningLogForNewLevel(requestedEffort, body);
  }
  body.reasoning_effort = reasoningEffort;
  return { effectiveEffort: reasoningEffort, wireField: "reasoning_effort", wireValue: reasoningEffort };
}
