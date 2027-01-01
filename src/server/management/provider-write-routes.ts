import { isDeepStrictEqual } from "node:util";
import { primeCodexPoolQuotas } from "../../codex/auth-api";
import { clearGatherRoutedModelsInflight } from "../../codex/catalog/routed-gather";
import { clearModelCache } from "../../codex/model-cache";
import { clearThreadAccountMap } from "../../codex/routing";
import {
  hasOwnProvider,
  isValidProviderName,
  mutatePersistedConfig,
  readConfigAdmissionSnapshot,
  saveConfigPreservingClaudeCode,
  validateConfigCandidate,
  withConfigMutationLockSync,
} from "../../config";
import { refreshConfigDerivedRegistries } from "../../config/derived-registries";
import { throwNewerVersionRefusal } from "../../config/persisted-mutation";
import { providerEmptyToolOutputConfigError } from "../../config/provider-validation";
import { providerDestinationResolvedError } from "../../lib/destination-policy";
import { reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { providerHasStoredApiKey } from "../../providers/api-keys";
import { forgetProviderContextCap } from "../../providers/context-cap";
import { cleanupRemovedGcpCredentials, providerGcpCredentialMarkers } from "../../providers/gcp-credential-cleanup";
import { initializeProviderModelSelection } from "../../providers/initial-model-selection";
import { clearKeyCooldowns, forgetApiKeyRotationCursor } from "../../providers/key-failover";
import { CODEX_FORWARD_BASE_URL, isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { clearPassiveKeyLimits, passiveProviderOwnership } from "../../providers/passive-key-observation";
import { dropProviderCustomModels } from "../../providers/provider-id-rewrite";
import { clearAccountQuotaCache, clearProviderQuotaCache } from "../../providers/quota";
import { providerCapabilityError } from "../../providers/registry";
import { xaiResponsesOptInState } from "../../providers/xai-responses-opt-in";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { jsonResponse, parseProviderEditorConfigDTO, providerEditorConfigDTO, providerManagementConfigError } from "../auth-cors";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import type { ManagementContext } from "./context";
import { providerCatalogCapabilityConfigError } from "./provider-capability-config";
import { applyProviderPatchFields } from "./provider-patch-fields";
import { commitProviderPatch } from "./provider-patch-transaction";
import {
  PROVIDER_ALIAS_OVERLAY_FIELDS,
  adoptProviderEditorCandidate,
  canonicalOpenAiBudgetPatchError,
  providerEditorCandidate,
  providerTransportValidationCandidate,
  type ProviderEditorMutationValue,
} from "./provider-routes-support";
import { upsertProvider } from "./provider-upsert";
import { dispatchManagementRoute } from "./route-dispatcher";
import { shadowInterceptProviderDependency } from "./shadow-call-validation";
import { isPlainRecord, stripRegistryOnlyStaticHeaders } from "./request-input";

async function replaceProviders({ req, config, deps, convergeCodexCatalog }: ManagementContext): Promise<Response> {
  let rawBody: unknown;
  try {
    rawBody = await readManagementJsonBody(req);
  } catch (error) {
    rethrowManagementBodyTooLarge(error);
    return jsonResponse({ error: "invalid JSON body" }, 400);
  }
  if (!isPlainRecord(rawBody)) {
    return jsonResponse({ error: "provider batch body must be a plain object", code: "invalid_provider_editor_body" }, 400);
  }
  const bodyKeys = Object.keys(rawBody);
  if (bodyKeys.length !== 2 || !Object.hasOwn(rawBody, "baseline") || !Object.hasOwn(rawBody, "next")) {
    return jsonResponse({ error: "provider batch body must contain only baseline and next", code: "invalid_provider_editor_body" }, 400);
  }
  const baselineResult = parseProviderEditorConfigDTO(rawBody.baseline);
  if (!baselineResult.ok) return jsonResponse({ error: baselineResult.error, code: baselineResult.code }, 400);
  const nextResult = parseProviderEditorConfigDTO(rawBody.next);
  if (!nextResult.ok) return jsonResponse({ error: nextResult.error, code: nextResult.code }, 400);

  const observed = readConfigAdmissionSnapshot();
  if (observed.kind !== "read" || observed.diagnostics.source !== "file" || observed.diagnostics.error !== null) {
    return jsonResponse({ error: "provider config is unavailable", code: "provider_config_unavailable" }, 409);
  }
  if (!isDeepStrictEqual(providerEditorConfigDTO(observed.diagnostics.config), baselineResult.value)) {
    return jsonResponse({ error: "provider editor baseline is stale", code: "stale_provider_editor_baseline" }, 409);
  }
  const preview = providerEditorCandidate(observed.diagnostics.config, baselineResult.value, nextResult.value);
  if (!preview.ok) return jsonResponse({ error: preview.error, code: preview.code }, preview.status);

  // DNS/SSRF validation happens before the persistence callback. The callback repeats every
  // synchronous check against a fresh snapshot and rejects a changed baseline, so this awaited
  // phase can never authorize a stale provider set.
  for (const [name, provider] of Object.entries(preview.config.providers)) {
    if (providerCapabilityError(name, provider)) continue; // unchanged saved row only
    const allowBenchmarkAddresses = name === "openai" && isCanonicalOpenAiForwardProvider(provider);
    const resolvedError = await providerDestinationResolvedError(name, provider, { allowBenchmarkAddresses });
    if (resolvedError) return jsonResponse({ error: resolvedError, code: "invalid_provider_destination" }, 400);
  }

  let removedCredentials: string[] = [];
  const outcome = mutatePersistedConfig<ProviderEditorMutationValue>(persisted => {
    if (!isDeepStrictEqual(providerEditorConfigDTO(persisted), baselineResult.value)) {
      return {
        changed: false,
        value: {
          ok: false,
          status: 409,
          error: "provider editor baseline is stale",
          code: "stale_provider_editor_baseline",
        },
      };
    }
    const candidate = providerEditorCandidate(persisted, baselineResult.value, nextResult.value);
    if (!candidate.ok) return { changed: false, value: candidate };
    const changed = !isDeepStrictEqual(providerEditorConfigDTO(persisted), nextResult.value);
    if (!changed) return { changed: false, value: candidate };

    for (const [name, provider] of Object.entries(candidate.config.providers)) {
      if (!Object.hasOwn(persisted.providers, name)) {
        initializeProviderModelSelection(name, provider, undefined, candidate.config);
      }
    }
    removedCredentials = Object.values(persisted.providers).flatMap(providerGcpCredentialMarkers);
    persisted.defaultProvider = candidate.config.defaultProvider;
    persisted.providers = structuredClone(candidate.config.providers);
    persisted.disabledModels = candidate.config.disabledModels;
    persisted.modelDiscovery = candidate.config.modelDiscovery;
    for (const name of candidate.removedProviders) {
      dropProviderCustomModels(persisted, name);
      forgetProviderContextCap(persisted, name);
    }
    return {
      changed: true,
      value: {
        ok: true,
        config: structuredClone(persisted),
        removedProviders: candidate.removedProviders,
      },
    };
  });
  throwNewerVersionRefusal(outcome);
  if (outcome.status === "unavailable") {
    const code = outcome.reason === "conflict" ? "provider_config_conflict" : "provider_config_unavailable";
    return jsonResponse({ error: "provider config changed before it could be saved", code }, 409);
  }
  if (!outcome.value.ok) {
    return jsonResponse({ error: outcome.value.error, code: outcome.value.code }, outcome.value.status);
  }

  cleanupRemovedGcpCredentials(removedCredentials);
  adoptProviderEditorCandidate(config, outcome.value.config);
  clearPassiveKeyLimits();
  reconcileLiveStateStores();
  refreshConfigDerivedRegistries(outcome.value.config);
  clearGatherRoutedModelsInflight();
  (deps.clearProviderQuotaCache ?? clearProviderQuotaCache)();
  clearAccountQuotaCache();
  clearKeyCooldowns();
  // Cursors too, for the same reason the cooldown clear above takes no name: this PUT
  // replaces the whole roster, and a cursor that outlives it still names a real id, so
  // round-robin would resume after the pre-edit position instead of the new roster head.
  forgetApiKeyRotationCursor();
  clearModelCache();
  (deps.clearThreadAccountMap ?? clearThreadAccountMap)();
  const catalogRefresh = await convergeCodexCatalog();
  return jsonResponse({ success: true, catalogRefresh });
}

function changeAccountMode(
  { config, deps }: ManagementContext,
  name: string,
  mode: unknown,
  keys: string[],
): Response {
  if (keys.length !== 1) {
    return jsonResponse({ error: "codexAccountMode cannot be combined with other patch fields" }, 400);
  }
  if (name !== "openai") return jsonResponse({ error: "codexAccountMode is valid only for provider openai" }, 400);
  if (mode !== "pool" && mode !== "direct") {
    return jsonResponse({ error: "codexAccountMode must be pool or direct" }, 400);
  }
  const provider = config.providers.openai;
  if (!provider || !isCanonicalOpenAiForwardProvider(provider)) {
    return jsonResponse({ error: "provider openai must be the canonical built-in provider" }, 400);
  }
  commitProviderPatch(config, () => {
    config.providers.openai = { ...provider, codexAccountMode: mode };
  }, deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode);
  reconcileLiveStateStores();
  (deps.clearProviderQuotaCache ?? clearProviderQuotaCache)();
  (deps.clearThreadAccountMap ?? clearThreadAccountMap)();
  if (mode === "pool") {
    try {
      const prime = deps.primeCodexPoolQuotas ?? primeCodexPoolQuotas;
      void Promise.resolve(prime(config, "mode-change")).catch(() => undefined);
    } catch {
      // Quota priming is best-effort; the persisted live mode is already authoritative.
    }
  }
  return jsonResponse({ success: true, name: "openai", codexAccountMode: mode });
}

function changeDefaultProvider(
  { config, deps }: ManagementContext,
  name: string,
  setDefault: unknown,
  keys: string[],
): Response {
  if (keys.length !== 1 || setDefault !== true) {
    return jsonResponse({ error: "setDefault must be true and cannot be combined with other patch fields" }, 400);
  }
  const unavailable = providerCapabilityError(name, config.providers[name]);
  if (unavailable) return jsonResponse({ error: unavailable.message, code: unavailable.code }, 400);
  if (config.providers[name]!.disabled) {
    return jsonResponse({ error: "cannot set a disabled provider as default", code: "default_provider_disabled" }, 400);
  }
  commitProviderPatch(config, () => {
    config.defaultProvider = name;
  }, deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode);
  reconcileLiveStateStores();
  return jsonResponse({ success: true, name, defaultProvider: name });
}

interface ProviderPatch {
  name: string;
  rawBody: Record<string, unknown>;
  keys: string[];
  pacingOnly: boolean;
  canonicalBudgetOnly: boolean;
}

function providerPatchError(config: OcxConfig, patch: ProviderPatch, next: OcxProviderConfig) {
  const { name, rawBody, keys, canonicalBudgetOnly } = patch;
  if (canonicalBudgetOnly) return canonicalOpenAiBudgetPatchError(next, rawBody, keys, config);
  const transport = providerTransportValidationCandidate(next as unknown as Record<string, unknown>);
  const error = providerManagementConfigError(name, transport, { allowOperatorOverlays: true })
    ?? providerEmptyToolOutputConfigError(name, next);
  return error || providerCatalogCapabilityConfigError(name, next);
}

function decisionDependsOnProvider(config: OcxConfig, name: string) {
  return Object.values(config.combos ?? {})
    .some(combo => (typeof combo.decisionProvider === "string" && combo.decisionProvider.trim() === name)
      || (typeof combo.decisionModel === "string" && combo.decisionModel.trim().startsWith(`${name}/`)));
}

function persistProviderPatch(
  { config, deps }: ManagementContext,
  patch: ProviderPatch,
  decisionModelProviderPatchError: typeof import("./decision-model-validation").decisionModelProviderPatchError,
): string | undefined {
  const { name, rawBody, keys, pacingOnly } = patch;
  // Replay on the latest row under the lock so concurrent field edits survive the DNS await.
  return withConfigMutationLockSync(() => {
    const replay = applyProviderPatchFields(name, config.providers[name]!, rawBody, keys, config);
    if ("error" in replay) return replay.error;
    if (replay.editorTouched && !pacingOnly) {
      const error = providerPatchError(config, patch, replay.next);
      if (error) return error;
    } else if (replay.enablingOpenAi && !isCanonicalOpenAiForwardProvider(replay.next)) {
      return "provider openai must be the canonical built-in provider";
    }
    // A PATCH that managed headers owns the resulting block: the clear path restores
    // registry static headers, so exact-match stripping must not erase them again.
    const candidate = replay.headersTouched ? replay.next : stripRegistryOnlyStaticHeaders(name, replay.next);
    const decisionModelError = replay.editorTouched ? decisionModelProviderPatchError(config, name, candidate) : null;
    if (decisionModelError) return decisionModelError;
    const pinsTouched = Object.hasOwn(rawBody, "pinnedReasoningEffort") || Object.hasOwn(rawBody, "modelPinnedReasoningEfforts");
    if (pinsTouched || (replay.editorTouched && !pacingOnly && decisionDependsOnProvider(config, name))) {
      const validation = validateConfigCandidate({ ...config, providers: { ...config.providers, [name]: candidate } });
      if (!validation.ok) return validation.error;
    }
    const previousOwnership = passiveProviderOwnership(config.providers[name]);
    try {
      commitProviderPatch(config, () => {
        config.providers[name] = candidate;
      }, deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode);
    } finally {
      // Persistence may rebase the row or publish before throwing. Compare the resulting
      // live owner under the lock, after rollback when the save did not publish.
      if (!isDeepStrictEqual(previousOwnership, passiveProviderOwnership(config.providers[name]))) {
        clearPassiveKeyLimits(name);
      }
    }
  });
}

function providerPatchResponse(
  config: OcxConfig,
  name: string,
  shadowDependency: ReturnType<typeof shadowInterceptProviderDependency>,
  catalogRefresh: Awaited<ReturnType<ManagementContext["convergeCodexCatalog"]>> | null,
): Response {
  return jsonResponse({
    success: true,
    name,
    disabled: config.providers[name]!.disabled === true,
    hasApiKey: providerHasStoredApiKey(config.providers[name]!),
    ...(shadowDependency ? { dependentShadowIntercept: shadowDependency } : {}),
    ...(name === "xai"
      ? { xaiResponsesOptInState: xaiResponsesOptInState(config.providers[name]!) }
      : {}),
    catalogRefresh,
  });
}

async function patchProvider(ctx: ManagementContext): Promise<Response> {
  const { req, url, config, convergeCodexCatalog } = ctx;
  const name = url.searchParams.get("name")?.trim();
  if (!name || !isValidProviderName(name) || !hasOwnProvider(config.providers, name)) return jsonResponse({ error: "unknown provider" }, 404);
  let rawBody: unknown;
  try {
    rawBody = await readManagementJsonBody(req);
  } catch (error) {
    rethrowManagementBodyTooLarge(error);
    return jsonResponse({ error: "invalid JSON body" }, 400);
  }
  if (!isPlainRecord(rawBody)) return jsonResponse({ error: "provider patch body must be a plain object" }, 400);
  const keys = Object.keys(rawBody);
  const aliasField = PROVIDER_ALIAS_OVERLAY_FIELDS.find(field => Object.hasOwn(rawBody, field));
  if (aliasField) return jsonResponse({ error: `${aliasField} is managed by the dedicated alias API` }, 400);
  if (Object.hasOwn(rawBody, "codexAccountMode")) return changeAccountMode(ctx, name, rawBody.codexAccountMode, keys);
  if (Object.hasOwn(rawBody, "setDefault")) return changeDefaultProvider(ctx, name, rawBody.setDefault, keys);

  if (Object.hasOwn(rawBody, "apiKey")) {
    return jsonResponse({ error: "apiKey cannot be patched here; use the provider API-key endpoints" }, 400);
  }
  if (name === "openai" && (Object.hasOwn(rawBody, "autoReviewModel") || Object.hasOwn(rawBody, "autoReviewModelOverrides"))) {
    return jsonResponse({ error: "provider openai must not include autoReviewModel or autoReviewModelOverrides" }, 400);
  }
  const applied = applyProviderPatchFields(name, config.providers[name]!, rawBody, keys, config);
  if ("error" in applied) return jsonResponse({ error: applied.error }, 400);
  const next = applied.next;

  const pacingOnly = keys.every(key => key === "requestPacing");
  const canonicalBudgetOnly = name === "openai"
    && keys.length === 1
    && keys[0] === "modelAutoCompactTokenLimits";
  const patch = { name, rawBody, keys, pacingOnly, canonicalBudgetOnly };
  const { decisionModelProviderPatchError } = await import("./decision-model-validation");
  const decisionModelError = applied.editorTouched ? decisionModelProviderPatchError(config, name, next) : null;
  if (decisionModelError) return jsonResponse({ error: decisionModelError }, 400);
  if (applied.editorTouched && !pacingOnly) {
    const providerError = providerPatchError(config, patch, next);
    if (providerError) return jsonResponse({ error: providerError }, 400);
    if (!canonicalBudgetOnly) {
      const allowBenchmarkAddresses = name === "openai" && isCanonicalOpenAiForwardProvider(next);
      const resolvedError = await providerDestinationResolvedError(name, next, { allowBenchmarkAddresses });
      if (resolvedError) return jsonResponse({ error: resolvedError }, 400);
    }
    if (decisionDependsOnProvider(config, name)) {
      const validation = validateConfigCandidate({ ...config, providers: { ...config.providers, [name]: next } });
      if (!validation.ok) return jsonResponse({ error: validation.error }, 400);
    }
  } else if (applied.enablingOpenAi) {
    // Same DNS gate as POST: Clash fake-IP only. Never honor a persisted
    // allowPrivateNetwork on this path — it must not bypass the built-in guard.
    const resolvedError = await providerDestinationResolvedError(
      "openai",
      { baseUrl: CODEX_FORWARD_BASE_URL },
      { allowBenchmarkAddresses: true },
    );
    if (resolvedError) return jsonResponse({ error: resolvedError }, 400);
  }

  // Disabling a provider makes its shadow target unresolvable.
  const shadowDependency = rawBody.disabled === true && config.providers[name]!.disabled !== true
    ? shadowInterceptProviderDependency(config, name)
    : null;
  const replayError = persistProviderPatch(ctx, patch, decisionModelProviderPatchError);
  if (replayError !== undefined) return jsonResponse({ error: replayError }, 409);
  reconcileLiveStateStores();
  if (applied.editorTouched && !pacingOnly) {
    const { clearModelCache } = await import("../../codex/model-cache");
    clearModelCache(name);
  }
  const catalogRefresh = pacingOnly ? null : await convergeCodexCatalog();
  return providerPatchResponse(config, name, shadowDependency, catalogRefresh);
}

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "PUT", path: "/api/providers", handle: replaceProviders },
    { method: "POST", path: "/api/providers", handle: upsertProvider },
    { method: "PATCH", path: "/api/providers", handle: patchProvider },
  ]);
}
