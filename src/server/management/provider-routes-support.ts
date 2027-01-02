import { observePersistedProviderGrant, rebaseAdoptedKeys } from "../../config/live-reconcile";



import { carryUserReasoningLadders, markChangedEditorReasoningLadders } from "../../providers/user-reasoning-ladders";






import { isDeepStrictEqual } from "node:util";



import {
  DEFAULT_SUBAGENT_MODELS,
  adoptPersistedProviderIntoLiveConfig,
  codexAutoStartEnabled,
  hasOwnProvider,
  isValidProviderName,
  modelDisplayNamesConfigError,
  multiAgentGuidanceEnabled,
  mutatePersistedConfig,
  nonBlankStringArrayConfigError,
  normalizeNonBlankStringArray,
  normalizeAutoReviewModelOverrides,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  requestPacingConfigError,
  readConfigAdmissionSnapshot,
  saveConfigPreservingClaudeCode,
  upstreamHttpVersionConfigError,
  validateConfigCandidate,
  withConfigMutationLockSync,
} from "../../config";



import { applyProviderPatchFields } from "./provider-patch-fields";











import {
  applyProviderCompatPatchFields,
  carryProviderCompatFields, dropStaleEditorProbeProvenance,
  providerCompatFieldConfigError,
  providerOverwriteKeepsDestination,
  sampleProviderOverwrite,
} from "./provider-overwrite-carry";

import { deriveProviderPresets, providerConfigSeed } from "../../providers/derive";














import { comboDependsOnProviderRoute } from "./decision-model-validation";


import { CODEX_FORWARD_BASE_URL, isCanonicalOpenAiForwardProvider, supportsNativeResponsesCompactEndpoint, supportsNativeResponsesCompactionTrigger } from "../../providers/openai-tiers";
import { codexAccountNamespaceProviderCollisionError } from "../../codex/account-namespace-match";




import { DEFAULT_PROVIDER_CONTEXT_CAP, globalContextCapValue, providerContextCap, providerContextCaps, selectedProviderContextCaps, forgetProviderContextCap, setAllProviderContextCaps, setGlobalContextCapValue, setProviderContextCap } from "../../providers/context-cap";






import { getProviderRegistryEntry, providerCapabilityError, unavailableProviders } from "../../providers/registry";




import type { OcxClaudeCodeConfig, OcxConfig, OcxCustomModel, OcxProviderConfig } from "../../types";




import {
  isAllowedRequestOrigin,
  jsonResponse,
  parseProviderEditorConfigDTO,
  providerEditorConfigDTO,
  providerManagementConfigError,
  publicProviderBaseUrl,
  safeConfigDTO,
  type ProviderEditorConfigDTO,
} from "../auth-cors";
import { codexDaybreakModelOptionsResponse, codexDaybreakProviderSummary, providerCatalogCapabilityConfigError } from "./provider-capability-config";
import { providerEmptyToolOutputConfigError } from "../../config/provider-validation";





import { redactSecretString } from "../../lib/redact";


import { dropProviderCustomModels } from "../../providers/provider-id-rewrite";
import { isPlainRecord } from "./request-input";



import { anthropicInstancePublicationError, mergeProviderEditorRow, preserveAnthropicInstanceMarker } from "./provider-instance-ownership";


export type ProviderPatchApplication =
  | { error: string }
  | {
      next: OcxProviderConfig;
      touched: boolean;
      editorTouched: boolean;
      enablingOpenAi: boolean;
      headersTouched: boolean;
    };

export const PROVIDER_ALIAS_OVERLAY_FIELDS = ["alias", "modelAliases", "defaultAliases", "aliasTemplate"] as const;

export type ProviderAliasOverlayField = typeof PROVIDER_ALIAS_OVERLAY_FIELDS[number];

export function providerAliasOverlayOwnershipError(
  submitted: Record<string, unknown>,
  existing: OcxProviderConfig | undefined,
): string | null {
  for (const field of PROVIDER_ALIAS_OVERLAY_FIELDS) {
    if (!Object.hasOwn(submitted, field)) continue;
    if (!existing || !Object.hasOwn(existing, field)) {
      return `${field} is managed by the dedicated alias API`;
    }
    const incoming = submitted[field];
    const persisted = existing[field];
    if (field === "modelAliases") {
      if (!isPlainRecord(incoming) || !isPlainRecord(persisted)) {
        return "modelAliases is managed by the dedicated alias API";
      }
      const incomingEntries = Object.entries(incoming);
      const persistedEntries = Object.entries(persisted);
      if (
        incomingEntries.length !== persistedEntries.length
        || incomingEntries.some(([model, alias]) => typeof alias !== "string" || persisted[model] !== alias)
      ) {
        return "modelAliases is managed by the dedicated alias API";
      }
      continue;
    }
    if (incoming !== persisted) return `${field} is managed by the dedicated alias API`;
  }
  return null;
}

export function providerTransportValidationCandidate(provider: Record<string, unknown>): Record<string, unknown> {
  const candidate = { ...provider };
  for (const field of PROVIDER_ALIAS_OVERLAY_FIELDS) delete candidate[field];
  return candidate;
}

export function restorePersistedAliasOverlays(target: OcxProviderConfig, existing: OcxProviderConfig | undefined): void {
  for (const field of PROVIDER_ALIAS_OVERLAY_FIELDS) {
    delete (target as Record<ProviderAliasOverlayField, unknown>)[field];
    if (!existing || !Object.hasOwn(existing, field)) continue;
    const value = existing[field];
    (target as Record<ProviderAliasOverlayField, unknown>)[field] = field === "modelAliases"
      ? structuredClone(value)
      : value;
  }
}

export type ProviderEditorCandidateResult =
  | { ok: true; config: OcxConfig; removedProviders: string[] }
  | { ok: false; status: 400 | 409; error: string; code: string };

export type ProviderEditorMutationValue = ProviderEditorCandidateResult;

export function providerEditorCandidate(
  persisted: OcxConfig,
  baseline: ProviderEditorConfigDTO,
  next: ProviderEditorConfigDTO,
): ProviderEditorCandidateResult {
  const candidate = structuredClone(persisted);
  const removedProviders = Object.keys(persisted.providers)
    .filter(name => !Object.hasOwn(next.providers, name));

  for (const name of removedProviders) {
    const dependentCombos = Object.entries(persisted.combos ?? {})
      .filter(([, combo]) => comboDependsOnProviderRoute(persisted, combo, name))
      .map(([id]) => id)
      .sort((a, b) => a.localeCompare(b));
    if (dependentCombos.length > 0) {
      return {
        ok: false,
        status: 409,
        error: `cannot delete provider ${JSON.stringify(redactSecretString(name))} while combos depend on it`,
        code: "provider_has_dependent_combos",
      };
    }
  }

  const providers: Record<string, OcxProviderConfig> = Object.create(null);
  for (const [name, publicProvider] of Object.entries(next.providers)) {
    if (!isValidProviderName(name)) {
      return {
        ok: false,
        status: 400,
        error: "provider name must use letters, numbers, dot, underscore, or hyphen and cannot be a reserved object key",
        code: "invalid_provider_name",
      };
    }
    const namespaceCollision = codexAccountNamespaceProviderCollisionError(candidate.codexAccountNamespaces, name);
    if (namespaceCollision) return { ok: false, status: 409, error: namespaceCollision, code: "provider_namespace_conflict" };
    // An exact editor round trip must preserve hidden credentials and
    // operator fields. Both preview and commit verify the full baseline.
    const existing = persisted.providers[name];
    const unavailable = existing && providerCapabilityError(name, existing);
    if (unavailable) {
      if (!isDeepStrictEqual(publicProvider, baseline.providers[name])) {
        return { ok: false, status: 400, error: unavailable.message, code: unavailable.code };
      }
      providers[name] = structuredClone(existing);
      continue;
    }
    const merged = mergeProviderEditorRow(persisted.providers[name], baseline.providers[name], publicProvider);
    markChangedEditorReasoningLadders(merged, persisted.providers[name]);
    dropStaleEditorProbeProvenance(merged, persisted.providers[name]);
    const markerCollision = anthropicInstancePublicationError(name, merged, persisted.providers[name]);
    if (markerCollision) return { ok: false, status: 409, error: markerCollision, code: "anthropic_instance_collision" };
    const transportCandidate = providerTransportValidationCandidate(merged as unknown as Record<string, unknown>);
    // The editor merges onto the persisted row, so stored operator overlays (selectedModels,
    // disabled, …) ride along in the candidate. They are owned by their own write boundaries;
    // the seed check must only pin the canonical transport/auth keys.
    const providerError = providerManagementConfigError(name, transportCandidate, { allowOperatorOverlays: true })
      ?? providerEmptyToolOutputConfigError(name, transportCandidate)
      ?? providerCatalogCapabilityConfigError(name, transportCandidate);
    if (providerError) return { ok: false, status: 400, error: providerError, code: "invalid_provider" };
    providers[name] = merged;
  }

  const defaultProvider = next.defaultProvider.trim();
  const selectedDefault = providers[defaultProvider];
  if (!selectedDefault) {
    return { ok: false, status: 400, error: "defaultProvider must name a configured provider", code: "invalid_default_provider" };
  }
  if (selectedDefault.disabled === true) {
    return { ok: false, status: 400, error: "defaultProvider cannot be disabled", code: "default_provider_disabled" };
  }

  if (defaultProvider !== persisted.defaultProvider) {
    const unavailable = providerCapabilityError(defaultProvider, selectedDefault);
    if (unavailable) return { ok: false, status: 400, error: unavailable.message, code: unavailable.code };
  }
  candidate.defaultProvider = defaultProvider;
  candidate.providers = providers;
  for (const name of removedProviders) {
    dropProviderCustomModels(candidate, name);
    forgetProviderContextCap(candidate, name);
  }
  const validated = validateConfigCandidate(candidate);
  if (!validated.ok) {
    return { ok: false, status: 400, error: validated.error, code: "invalid_provider_editor_config" };
  }
  for (const [name, provider] of Object.entries(candidate.providers)) {
    if (providerCapabilityError(name, provider)) continue;
    if (provider.modelPinnedReasoningEfforts !== undefined) {
      provider.modelPinnedReasoningEfforts = validated.config.providers[name]!.modelPinnedReasoningEfforts;
    }
    const normalized = validated.config.providers[name]!;
    if (normalized.autoReviewModel === undefined) delete provider.autoReviewModel;
    else provider.autoReviewModel = normalized.autoReviewModel;
    if (normalized.autoReviewModelOverrides === undefined) delete provider.autoReviewModelOverrides;
    else provider.autoReviewModelOverrides = normalized.autoReviewModelOverrides;
    if (normalized.modelCapabilities === undefined) delete provider.modelCapabilities;
    else provider.modelCapabilities = normalized.modelCapabilities;
    if (normalized.githubCopilotHost === undefined) delete provider.githubCopilotHost;
    else provider.githubCopilotHost = normalized.githubCopilotHost;
  }
  return { ok: true, config: candidate, removedProviders };
}

export function adoptProviderEditorCandidate(live: OcxConfig, persisted: OcxConfig): void {
  live.defaultProvider = persisted.defaultProvider;
  for (const name of Object.keys(live.providers)) {
    if (Object.hasOwn(persisted.providers, name)) continue;
    delete live.providers[name];
    observePersistedProviderGrant(live, name);
  }
  for (const [name, provider] of Object.entries(persisted.providers)) {
    live.providers[name] = structuredClone(provider);
    observePersistedProviderGrant(live, name, provider);
  }
  if (persisted.customModels === undefined) delete live.customModels;
  else live.customModels = structuredClone(persisted.customModels);
  if (persisted.providerContextCaps === undefined) delete live.providerContextCaps;
  else live.providerContextCaps = structuredClone(persisted.providerContextCaps);
  if (persisted.providerContextCapValues === undefined) delete live.providerContextCapValues;
  else live.providerContextCapValues = structuredClone(persisted.providerContextCapValues);
  if (persisted.disabledModels === undefined) delete live.disabledModels;
  else live.disabledModels = [...persisted.disabledModels];
  if (persisted.modelDiscovery === undefined) delete live.modelDiscovery;
  else live.modelDiscovery = structuredClone(persisted.modelDiscovery);
  rebaseAdoptedKeys(live, ["defaultProvider", "providers", "customModels", "providerContextCaps", "providerContextCapValues", "disabledModels", "modelDiscovery"]);
}

export function canonicalOpenAiBudgetPatchError(
  provider: OcxProviderConfig,
  rawBody: Record<string, unknown>,
  keys: string[],
  config: OcxConfig,
): string | null {
  if (!isCanonicalOpenAiForwardProvider(provider)) {
    return "provider openai must be the canonical built-in provider";
  }
  const entry = getProviderRegistryEntry("openai");
  if (!entry) return "provider openai registry seed is unavailable";
  const seed = providerConfigSeed(entry);
  if (provider.codexAccountMode !== undefined) seed.codexAccountMode = provider.codexAccountMode;
  if (provider.modelAutoCompactTokenLimits !== undefined) {
    seed.modelAutoCompactTokenLimits = { ...provider.modelAutoCompactTokenLimits };
  }
  const applied = applyProviderPatchFields("openai", seed, rawBody, keys, config);
  if ("error" in applied) return applied.error;
  return providerManagementConfigError("openai", applied.next)
    ?? providerEmptyToolOutputConfigError("openai", applied.next);
}
