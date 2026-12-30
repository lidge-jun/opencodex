

import { transientRetryOn5xxPolicyConfigError } from "../config/load-degrade";
import { providerRelativeSendPathConfigError } from "../config/provider-relative-send-path";
import { isLoginOnlyProviderId } from "../providers/login-only";
import { isConcreteCodexDaybreakModelId } from "../providers/model-discovery-limits";
import { contextTierRecordConfigError, modelCapabilitiesConfigError, providerInputModalitiesConfigError } from "../config/provider-validation";
import { githubCopilotHostConfigError } from "../oauth/github-copilot-host";

import { modelPreferHostedToolsConfigError, providerModelCostsConfigError, providerWebSearchBridgeConfigError, requestPacingConfigError, providerTimeoutOverrideConfigError, retryOn429PolicyConfigError, retryOnResetPolicyConfigError } from "../config";
import { providerModelPriceReferencesConfigError } from "../config/schema/leaf-validators";
import { priceMultiplierConfigError } from "../config/schema/leaf-validators";

import { apiKeyTransportConfigError, projectContextConfigError, autoReviewModelOverridesConfigError, autoReviewModelTargetConfigError, booleanRecordConfigError, providerReasoningPinsConfigError, modelAdapterRecordConfigError, nonBlankStringArrayConfigError, positiveIntegerConfigError, positiveIntegerRecordConfigError, providerBaseUrlConfigError, providerHeadersConfigError, providerForwardClientHeadersConfigError, reasoningSummaryDeliveryRecordConfigError, thinkingDisplayConfigError, modelThinkingDisplayConfigError, upstreamHttpVersionConfigError, credentialPinnedProviderConfigError } from "../config/provider-validation";
import { providerDestinationConfigError } from "../lib/destination-policy";

import { providerEgressConfigError } from "../lib/provider-egress";
import { providerTlsProfileConfigError } from "../lib/provider-tls-profile";
import { redactSecretString } from "../lib/redact";
import { DECLARABLE_HOSTED_TOOL_TYPES } from "../responses/hosted-tool-policy";
import { providerCapabilityError, effectiveGoogleMode, getProviderRegistryEntry } from "../providers/registry";
import { providerConfigSeed } from "../providers/derive";
import { anthropicOAuthInstanceConfigError } from "../config/schema/anthropic-account-pool";
import { accountAutoPausePolicySchema } from "../config/schema/account-auto-pause";

import type { OcxProviderConfig } from "../types";
import { openRouterRoutingConfigError } from "../providers/openrouter-routing";
import { modelAutoCompactTokenLimitsConfigError } from "../providers/auto-compact-budget";
import { vercelGatewayRoutingConfigError } from "../providers/vercel-gateway-routing";
import { googleVertexLocationConfigError } from "../providers/google-vertex-location";

import { providerModelDiscoveryConfigError } from "../providers/model-discovery-config";

export const FORBIDDEN_PROVIDER_RUNTIME_FIELDS = [
  "virtualModels", "codexAuthContext", "selectedForwardHeaders",
  "sidecarOutcomeRecorder", "_codexAccountOverride", "_codexAccountRequired",
  "_apiKeyAttempt", "supportsCodexDaybreakModelSelection",
] as const;

function sameCanonicalProviderSeed(actual: Record<string, unknown>, expected: OcxProviderConfig): boolean {
  const actualKeys = Object.keys(actual).sort();
  const expectedKeys = Object.keys(expected).sort();
  if (actualKeys.length !== expectedKeys.length || actualKeys.some((key, i) => key !== expectedKeys[i])) return false;
  return actualKeys.every(key => JSON.stringify(actual[key]) === JSON.stringify((expected as unknown as Record<string, unknown>)[key]));
}

function matchesCanonicalProviderSeed(actual: Record<string, unknown>, expected: OcxProviderConfig): boolean {
  return Object.keys(expected).every(
    key => Object.hasOwn(actual, key)
      && JSON.stringify(actual[key]) === JSON.stringify((expected as unknown as Record<string, unknown>)[key]),
  );
}

function positiveWindowValue(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function nativeContextOverlayError(raw: Record<string, unknown>): string | null {
  if (Object.hasOwn(raw, "contextWindow") && !positiveWindowValue(raw.contextWindow)) {
    return "provider openai contextWindow must be a positive safe integer";
  }
  if (Object.hasOwn(raw, "modelContextWindows")) {
    const windows = raw.modelContextWindows;
    if (typeof windows !== "object" || windows === null || Array.isArray(windows)) {
      return "provider openai modelContextWindows must be a plain object";
    }
    for (const [model, value] of Object.entries(windows as Record<string, unknown>)) {
      if (model.trim() === "") return "provider openai modelContextWindows keys must be nonblank model ids";
      if (!positiveWindowValue(value)) {
        return "provider openai modelContextWindows values must be positive safe integers";
      }
    }
  }
  return null;
}

function validateProviderPolicyInput(name: string, raw: Record<string, unknown>): string | null {
  if (Object.hasOwn(raw, "codexDaybreakModel") && (name !== "openai" || !isConcreteCodexDaybreakModelId(raw.codexDaybreakModel))) {
    return "codexDaybreakModel requires a concrete GPT model ID on the canonical openai provider";
  }
  if (raw.accountAutoPause !== undefined && !accountAutoPausePolicySchema.safeParse(raw.accountAutoPause).success) {
    return "accountAutoPause must be an object with optional boolean enabled and integer consecutiveFailures (1-100)";
  }
  const contextTiersError = contextTierRecordConfigError(raw.modelContextTiers);
  if (contextTiersError) return contextTiersError;
  const githubCopilotHostError = githubCopilotHostConfigError(raw.githubCopilotHost);
  if (githubCopilotHostError) return `provider ${JSON.stringify(redactSecretString(name))} ${githubCopilotHostError}`;
  if (raw.githubCopilotHost !== undefined && name !== "github-copilot") {
    return `provider ${JSON.stringify(redactSecretString(name))} githubCopilotHost is valid only for provider github-copilot`;
  }
  const capabilitiesError = providerInputModalitiesConfigError(raw.inputModalities) ?? modelCapabilitiesConfigError(raw.modelCapabilities);
  if (capabilitiesError) return capabilitiesError;
  const pinsError = providerReasoningPinsConfigError(raw);
  if (pinsError) return pinsError;
  if (name === "openai" && (Object.hasOwn(raw, "autoReviewModel") || Object.hasOwn(raw, "autoReviewModelOverrides"))) {
    return "provider openai must not include autoReviewModel or autoReviewModelOverrides";
  }

  if (name === "openai" && Object.hasOwn(raw, "allowPrivateNetwork")) {
    return "provider openai must not include allowPrivateNetwork";
  }

  if (name === "openai" && Object.hasOwn(raw, "headers")) {
    return "provider openai must not include headers";
  }
  const autoReviewTargetError = autoReviewModelTargetConfigError(raw.autoReviewModel, "autoReviewModel", true);
  if (autoReviewTargetError) return autoReviewTargetError;
  const autoReviewMapError = autoReviewModelOverridesConfigError(raw.autoReviewModelOverrides, "autoReviewModelOverrides", true);
  if (autoReviewMapError) return autoReviewMapError;
  for (const field of FORBIDDEN_PROVIDER_RUNTIME_FIELDS) {
    if (Object.hasOwn(raw, field)) return `provider ${name} must not include runtime field "${field}"`;
  }
  if (name === "chatgpt") return "provider chatgpt is reserved for internal credential compatibility";
  if (name === "openai-multi") return "provider openai-multi is reserved for legacy config migration";
  if (isLoginOnlyProviderId(name)) return `provider ${name} is reserved for its sign-in and serves no models`;
  const timeoutOverrideError = providerTimeoutOverrideConfigError(raw);
  if (timeoutOverrideError) {
    return `provider ${JSON.stringify(redactSecretString(name))} ${timeoutOverrideError}`;
  }
  return null;
}

function validateCanonicalOpenAi(name: string, raw: Record<string, unknown>, options?: { allowOperatorOverlays?: boolean }): string | null {
  if (name === "openai") {
    const entry = getProviderRegistryEntry(name);
    const seed = entry ? providerConfigSeed(entry) : undefined;
    if (!Object.hasOwn(raw, "codexAccountMode") || (raw.codexAccountMode !== "pool" && raw.codexAccountMode !== "direct")) {
      return "provider openai codexAccountMode must be pool or direct";
    }
    if (seed) seed.codexAccountMode = raw.codexAccountMode;
    const canonicalCandidate = { ...raw };

    delete canonicalCandidate.pinnedReasoningEffort;
    delete canonicalCandidate.modelPinnedReasoningEfforts;
    delete canonicalCandidate.responsesSnapshotRepair;

    delete canonicalCandidate.projectResponsesLiteHostedSearchHistory;
    delete canonicalCandidate.upstreamWebsocketCooldown;

    delete canonicalCandidate.modelCosts;
    delete canonicalCandidate.modelPriceReferences;
    delete canonicalCandidate.priceMultiplier;

    delete canonicalCandidate.requestPacing;

    delete canonicalCandidate.retryOnReset;
    delete canonicalCandidate.transientRetryOn5xx;
    delete canonicalCandidate.codexDaybreakModel;
    delete canonicalCandidate.accountAutoPause;

    const contextOverlayError = nativeContextOverlayError(raw);
    if (contextOverlayError) return contextOverlayError;
    delete canonicalCandidate.contextWindow;
    delete canonicalCandidate.modelContextWindows;

    delete canonicalCandidate.modelAutoCompactTokenLimits;

    delete canonicalCandidate.annotateEmptyToolOutputs;

    delete canonicalCandidate.forwardClientHeaders;

    delete canonicalCandidate.connectTimeoutMs;
    delete canonicalCandidate.stallTimeoutSec;

    if (raw.upstreamWebsocket !== undefined) {
      if (raw.upstreamWebsocket !== false) return "provider openai upstreamWebsocket must be false or omitted";
      delete canonicalCandidate.upstreamWebsocket;
    }
    const canonical = seed && (options?.allowOperatorOverlays
      ? matchesCanonicalProviderSeed(canonicalCandidate, seed)
      : sameCanonicalProviderSeed(canonicalCandidate, seed));
    if (!canonical) {
      return `provider ${name} must equal the canonical built-in provider seed`;
    }
  } else if (Object.hasOwn(raw, "codexAccountMode")) {
    return `provider ${name} must not include codexAccountMode`;
  }
  return null;
}

function validateProviderTransport(name: string, raw: Record<string, unknown>, typed: OcxProviderConfig): string | null {
  const markerError = anthropicOAuthInstanceConfigError({ providers: { [name]: raw } });
  if (markerError) return markerError;
  const tlsProfileError = providerTlsProfileConfigError(name, typed);
  if (tlsProfileError) return `provider ${JSON.stringify(redactSecretString(name))} ${tlsProfileError}`;
  const baseUrlError = providerBaseUrlConfigError(typed.baseUrl);
  if (baseUrlError) return `provider ${name} ${baseUrlError}`;
  if (effectiveGoogleMode(name, typed) === "vertex" && typed.location !== undefined) {
    const locationError = googleVertexLocationConfigError(typed.location);
    if (locationError) return `provider ${name} ${locationError}`;
  }
  const destinationError = providerDestinationConfigError(name, typed);
  if (destinationError) return `provider ${name} ${destinationError}`;
  for (const field of ["responsesPath", "chatCompletionsPath"] as const) {
    const sendPathError = providerRelativeSendPathConfigError(field, raw[field]);
    if (sendPathError) return `provider ${JSON.stringify(redactSecretString(name))} ${sendPathError}`;
  }
  const headersError = providerHeadersConfigError(typed.headers);
  if (headersError) return `provider ${name} ${headersError}`;
  const forwardClientHeadersError = providerForwardClientHeadersConfigError(raw.forwardClientHeaders);
  if (forwardClientHeadersError) return `provider ${name} ${forwardClientHeadersError}`;
  const retryOn429Error = retryOn429PolicyConfigError(raw.retryOn429);
  if (retryOn429Error) {

    return `provider ${JSON.stringify(redactSecretString(name))} ${retryOn429Error}`;
  }
  const transientRetryError = transientRetryOn5xxPolicyConfigError(raw.transientRetryOn5xx);
  if (transientRetryError) {
    return `provider ${JSON.stringify(redactSecretString(name))} ${transientRetryError}`;
  }
  const retryOnResetError = retryOnResetPolicyConfigError(raw.retryOnReset);
  if (retryOnResetError) {
    return `provider ${JSON.stringify(redactSecretString(name))} ${retryOnResetError}`;
  }
  const requestPacingError = requestPacingConfigError(raw.requestPacing);
  if (requestPacingError) {
    return `provider ${JSON.stringify(redactSecretString(name))} ${requestPacingError}`;
  }
  const webSearchBridgeError = providerWebSearchBridgeConfigError(raw.webSearchBridge, name, typed);
  if (webSearchBridgeError) {
    return `provider ${JSON.stringify(redactSecretString(name))} ${webSearchBridgeError}`;
  }
  const upstreamHttpVersionError = upstreamHttpVersionConfigError(raw.upstreamHttpVersion);
  if (upstreamHttpVersionError) {
    return `provider ${JSON.stringify(redactSecretString(name))} ${upstreamHttpVersionError}`;
  }

  const egressError = providerEgressConfigError(typed);
  if (egressError) {
    return `provider ${JSON.stringify(redactSecretString(name))} ${egressError}`;
  }
  const modelCostsError = providerModelCostsConfigError(raw.modelCosts);
  if (modelCostsError) {

    return `provider ${JSON.stringify(redactSecretString(name))} ${modelCostsError}`;
  }
  const modelPriceReferencesError = providerModelPriceReferencesConfigError(raw.modelPriceReferences);
  if (modelPriceReferencesError) {
    return `provider ${JSON.stringify(redactSecretString(name))} ${modelPriceReferencesError}`;
  }
  const priceMultiplierError = priceMultiplierConfigError(raw.priceMultiplier);
  if (priceMultiplierError) return `provider ${JSON.stringify(redactSecretString(name))} ${priceMultiplierError}`;
  const apiKeyTransportError = apiKeyTransportConfigError(typed);
  if (apiKeyTransportError) return `provider ${name} ${apiKeyTransportError}`;
  const projectContextError = projectContextConfigError(typed);
  if (projectContextError) return `provider ${JSON.stringify(redactSecretString(name))} ${projectContextError}`;
  const maxInputError = positiveIntegerRecordConfigError(raw.modelMaxInputTokens, "modelMaxInputTokens");
  if (maxInputError) return `provider ${name} ${maxInputError}`;
  return null;
}

function validateProviderModelSettings(name: string, raw: Record<string, unknown>, typed: OcxProviderConfig): string | null {
  const autoCompactError = modelAutoCompactTokenLimitsConfigError(
    raw.modelAutoCompactTokenLimits,
    { requireNativeIds: name === "openai" },
  );
  if (autoCompactError) {
    return `provider ${JSON.stringify(redactSecretString(name))} ${autoCompactError}`;
  }
  const reasoningSummariesError = booleanRecordConfigError(raw.modelSupportsReasoningSummaries, "modelSupportsReasoningSummaries");
  if (reasoningSummariesError) return `provider ${name} ${reasoningSummariesError}`;
  const suppressSyntheticMaxError = booleanRecordConfigError(raw.modelSuppressSyntheticMax, "modelSuppressSyntheticMax");
  if (suppressSyntheticMaxError) return `provider ${name} ${suppressSyntheticMaxError}`;
  const verbositySupportError = booleanRecordConfigError(raw.modelSupportsVerbosity, "modelSupportsVerbosity");
  if (verbositySupportError) return `provider ${name} ${verbositySupportError}`;
  const reasoningSummaryDeliveryError = reasoningSummaryDeliveryRecordConfigError(
    raw.modelReasoningSummaryDelivery,
    raw.modelSupportsReasoningSummaries,
  );
  if (reasoningSummaryDeliveryError) return `provider ${name} ${reasoningSummaryDeliveryError}`;
  const thinkingDisplayError = thinkingDisplayConfigError(raw.thinkingDisplay);
  if (thinkingDisplayError) return `provider ${name} ${thinkingDisplayError}`;
  const modelThinkingDisplayError = modelThinkingDisplayConfigError(raw.modelThinkingDisplay);
  if (modelThinkingDisplayError) return `provider ${name} ${modelThinkingDisplayError}`;
  const modelAdaptersError = modelAdapterRecordConfigError(raw.modelAdapters, "modelAdapters", name, typed);
  if (modelAdaptersError) return `provider ${name} ${modelAdaptersError}`;
  const credentialPinError = credentialPinnedProviderConfigError(name, typed);
  if (credentialPinError) return `provider ${name} ${credentialPinError}`;
  const preferHostedToolsError = modelPreferHostedToolsConfigError(
    raw.modelPreferHostedTools,
    "modelPreferHostedTools",
    name,
    typed,
  );
  if (preferHostedToolsError) return `provider ${name} ${preferHostedToolsError}`;
  if (raw.projectResponsesLiteHostedSearchHistory !== undefined && typeof raw.projectResponsesLiteHostedSearchHistory !== "boolean") {
    return `provider ${name} projectResponsesLiteHostedSearchHistory must be a boolean`;
  }
  if (raw.upstreamWebsocketCooldown !== undefined && typeof raw.upstreamWebsocketCooldown !== "boolean") {
    return `provider ${name} upstreamWebsocketCooldown must be a boolean`;
  }
  if (raw.responsesSnapshotRepair !== undefined && typeof raw.responsesSnapshotRepair !== "boolean") {
    return `provider ${name} responsesSnapshotRepair must be a boolean`;
  }
  if (raw.xaiResponsesXSearch !== undefined && typeof raw.xaiResponsesXSearch !== "boolean") {
    return `provider ${name} xaiResponsesXSearch must be a boolean`;
  }
  const minMaxOutputError = positiveIntegerConfigError(raw.minMaxOutputTokens, "minMaxOutputTokens");
  if (minMaxOutputError) return `provider ${name} ${minMaxOutputError}`;
  const defaultMaxOutputError = positiveIntegerConfigError(raw.defaultMaxOutputTokens, "defaultMaxOutputTokens");
  if (defaultMaxOutputError) return `provider ${name} ${defaultMaxOutputError}`;
  const maxOutputError = positiveIntegerRecordConfigError(raw.modelMaxOutputTokens, "modelMaxOutputTokens");
  if (maxOutputError) return `provider ${name} ${maxOutputError}`;
  const structuredOutputOptOutError = nonBlankStringArrayConfigError(
    raw.noStructuredOutputModels,
    "noStructuredOutputModels",
  );
  if (structuredOutputOptOutError) return `provider ${name} ${structuredOutputOptOutError}`;
  const jsonSchemaOptOutError = nonBlankStringArrayConfigError(
    raw.noJsonSchemaModels,
    "noJsonSchemaModels",
  );
  if (jsonSchemaOptOutError) return `provider ${name} ${jsonSchemaOptOutError}`;
  const retainModelsError = nonBlankStringArrayConfigError(raw.retainModels, "retainModels");
  if (retainModelsError) return `provider ${name} ${retainModelsError}`;
  const embeddingModelsError = nonBlankStringArrayConfigError(raw.embeddingModels, "embeddingModels");
  if (embeddingModelsError) return `provider ${name} ${embeddingModelsError}`;
  const modelDiscoveryError = providerModelDiscoveryConfigError(raw.modelDiscovery);
  if (modelDiscoveryError) return `provider ${JSON.stringify(redactSecretString(name))} ${modelDiscoveryError}`;
  const toolReasoningOptOutError = nonBlankStringArrayConfigError(
    raw.omitReasoningEffortWithToolsModels,
    "omitReasoningEffortWithToolsModels",
  );
  if (toolReasoningOptOutError) return `provider ${name} ${toolReasoningOptOutError}`;
  for (const field of ["unsupportedHostedTools", "unsupportedHostedToolsWithClientTools"] as const) {
    const hostedToolsError = nonBlankStringArrayConfigError(raw[field], field);
    if (hostedToolsError) return `provider ${name} ${hostedToolsError}`;
    if (!Array.isArray(raw[field])) continue;

    const unknownTool = (raw[field] as unknown[])
      .find(tool => typeof tool === "string" && !DECLARABLE_HOSTED_TOOL_TYPES.has(tool.trim()));
    if (unknownTool !== undefined) {
      return `provider ${name} ${field} must name only hosted tool types: `
        + `${[...DECLARABLE_HOSTED_TOOL_TYPES].join(", ")}`;
    }
  }
  return null;
}

function validateProviderAuthMode(name: string, typed: OcxProviderConfig): string | null {
  const openRouterError = openRouterRoutingConfigError(typed);
  if (openRouterError) return `provider ${name} ${openRouterError}`;
  const vercelError = vercelGatewayRoutingConfigError(typed);
  if (vercelError) return `provider ${name} ${vercelError}`;
  if (typed.authMode === "local") {

    const entry = getProviderRegistryEntry(name);
    if (entry && entry.authKind !== "local") {
      return `provider ${name} cannot use authMode "local" — its registry entry requires ${entry.authKind} auth`;
    }
  }
  if (typed.authMode === "forward") {
    const normalizedName = name.trim().toLowerCase();
    const base = typed.baseUrl.replace(/\/+$/, "");
    const isBuiltInChatGptForward = normalizedName === "openai"
      && typed.adapter === "openai-responses"
      && base === "https://chatgpt.com/backend-api/codex";
    if (isBuiltInChatGptForward) return null;
    return `provider ${name} uses reserved authMode "forward"; configure ChatGPT passthrough via the built-in provider`;
  }
  return null;
}

export function providerManagementConfigError(
  name: unknown,
  provider: unknown,
  options?: { allowOperatorOverlays?: boolean },
): string | null {
  if (typeof name !== "string" || !provider || typeof provider !== "object" || Array.isArray(provider)) return "provider must be a plain object";
  const unsupported = providerCapabilityError(name, provider as OcxProviderConfig);
  if (unsupported) return unsupported.message;
  const raw = provider as Record<string, unknown>;
  const policyError = validateProviderPolicyInput(name, raw);
  if (policyError) return policyError;
  const canonicalError = validateCanonicalOpenAi(name, raw, options);
  if (canonicalError) return canonicalError;
  const typed = provider as unknown as OcxProviderConfig;
  return validateProviderTransport(name, raw, typed)
    ?? validateProviderModelSettings(name, raw, typed)
    ?? validateProviderAuthMode(name, typed);
}
