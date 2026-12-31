import { isAnthropicOAuthInstance } from "../../providers/anthropic-instance";
import { isDeclaredEmbeddingModel } from "../../providers/embedding-models";
import { getConfigDir } from "../../config/paths";
import { oauthCredentialSlot } from "../../oauth/credential-siblings";
import { captureOAuthAccountSelection, peekAuthStore } from "../../oauth/store";
import {
  canPublishModelDiscovery,
  callerLocalModelDiscoveryRevision,
  claimModelDiscoveryPublication,
  captureModelDiscoveryGeneration,
  captureModelCacheGeneration,
  observeModelCacheRevision,
  isModelCacheGenerationCurrent,
  setCached,
} from "../model-cache";
import { liveRosterDestination, rememberLiveModelIds } from "../live-model-ids";
import { mayResolveModelsOAuth } from "../../oauth/model-discovery-auth";
import type { OcxProviderConfig } from "../../types";
import { OPENAI_API_PROVIDER_ID } from "../../providers/openai-tiers";
import type { CatalogModel } from "./parsing";
import type { CapturedProviderGather, CatalogGatherProviderModelOutcome } from "./gather-capture";
import {
  QUIET_AUTHORITATIVE_CATALOG_PROVIDERS,
  applyConfigHintsToCachedModels,
  applyProviderConfigHints,
  catalogHintsFromProviderConfig,
} from "./model-hints";
import { mergeConfiguredModelsIntoLiveCatalog, warnDroppedConfiguredIdsOnce } from "./model-visibility";

export interface ProviderModelsResult {
  readonly models: CatalogModel[];
  readonly outcome: CatalogGatherProviderModelOutcome;
  // Sample the revision synchronously with row selection. Another flight may publish before the caller resumes.
  readonly contentRevision: string;
}

// Retain-only ids must enter the seed before any live merge.
export function configuredProviderModelIds(prov: OcxProviderConfig): string[] {
  const unseeded = (prov.models?.length ?? 0) === 0 && Boolean(prov.defaultModel);
  const seedVertexDefault = prov.adapter === "google" && prov.googleMode === "vertex" && unseeded;
  const seedStaticDefault = prov.liveModels === false && unseeded;
  return [...new Set([
    ...((seedVertexDefault || seedStaticDefault) && prov.defaultModel ? [prov.defaultModel] : []),
    ...(prov.models ?? []),
    ...(prov.retainModels ?? []),
  ])].filter(id => !isDeclaredEmbeddingModel(prov, id));
}

export function captureDiscoveryPublication(captured: CapturedProviderGather) {
  const { name, provider: prov, metadataConfigDir } = captured;
  // Capture before credential refresh. Newer accepted discoveries fence both result kinds.
  const cacheGeneration = captureModelCacheGeneration(name, captured.discovery);
  const discoveryGeneration = captureModelDiscoveryGeneration();
  const anthropicSelection = isAnthropicOAuthInstance(name) && prov.authMode === "oauth" && mayResolveModelsOAuth(name, prov)
    ? captureOAuthAccountSelection(name) : null;
  const isCurrentCacheGeneration = () => isModelCacheGenerationCurrent(name, cacheGeneration);
  const canPublish = () => isCurrentCacheGeneration() && canPublishModelDiscovery(name, discoveryGeneration);
  const claimPublication = () => isCurrentCacheGeneration() && claimModelDiscoveryPublication(name, discoveryGeneration);
  const observed = (
    models: CatalogModel[],
    state: CatalogGatherProviderModelOutcome["state"],
    current = canPublish(),
  ): ProviderModelsResult => ({
    models,
    outcome: { provider: name, state: current ? state : "degraded" },
    contentRevision: current ? observeModelCacheRevision(name) : "superseded",
  });
  const rosterDestination = liveRosterDestination(name, prov);
  const currentRowsDestination = (accountId: string | undefined) => {
    if (!rosterDestination || metadataConfigDir !== getConfigDir()) return undefined;
    if (prov.authMode === "oauth") {
      try {
        if (!accountId || peekAuthStore()[oauthCredentialSlot(name)]?.activeAccountId !== accountId) return undefined;
      } catch { return undefined; }
    }
    return rosterDestination === liveRosterDestination(name, prov) ? rosterDestination : undefined;
  };
  const publishCache = (models: CatalogModel[], authority?: string) => {
    if (!setCached(name, models, Date.now(), cacheGeneration, authority, discoveryGeneration)) return false;
    // A list fetched while the active account changed belongs to neither account for certain.
    if (rosterDestination === liveRosterDestination(name, prov)) {
      rememberLiveModelIds(name, rosterDestination, models.map(model => model.id), metadataConfigDir);
    }
    return true;
  };
  const supersededSuccess = (models: CatalogModel[]): ProviderModelsResult => ({
    ...observed(models, "degraded", false),
    contentRevision: callerLocalModelDiscoveryRevision(cacheGeneration),
  });
  return {
    cacheGeneration, anthropicSelection, isCurrentCacheGeneration, canPublish, claimPublication,
    observed, publishCache, supersededSuccess, currentRowsDestination,
  };
}

export function providerDiscoverySession(
  captured: CapturedProviderGather,
  ttlMs: number,
  contextCap: number | undefined,
  publication: ReturnType<typeof captureDiscoveryPublication>,
) {
  const { name, provider: prov, metadataModelIdCaseFold, metadataConfigDir } = captured;
  const seedVertexDefault = prov.adapter === "google"
    && prov.googleMode === "vertex"
    && (prov.models?.length ?? 0) === 0
    && Boolean(prov.defaultModel);
  const configuredIds = configuredProviderModelIds(prov);
  const configured: CatalogModel[] = configuredIds.map(id => applyProviderConfigHints(
    name, prov, { id, provider: name }, contextCap, metadataModelIdCaseFold,
    captured.effectiveAlias, metadataConfigDir, false,
  ));
  const withConfiguredRetention = (
    models: CatalogModel[],
    options?: { retainComboTargets?: boolean; warnDrops?: boolean },
  ): CatalogModel[] => {
    const { models: merged, droppedConfiguredIds } = mergeConfiguredModelsIntoLiveCatalog({
      name,
      provider: prov,
      models,
      configured,
      retainConfiguredModelIds: captured.retainConfiguredModelIds,
      contextCap,
      seedVertexDefault,
      retainComboTargets: options?.retainComboTargets,
      metadataModelIdCaseFold,
      metadataConfigDir,
      includeVisionSidecar: false,
    });
    if (
      options?.warnDrops === true
      && droppedConfiguredIds.length > 0
      && name !== OPENAI_API_PROVIDER_ID
      && !QUIET_AUTHORITATIVE_CATALOG_PROVIDERS.has(name)
    ) {
      warnDroppedConfiguredIdsOnce(name, droppedConfiguredIds);
    }
    return merged;
  };
  const hints = (id: string) => catalogHintsFromProviderConfig(
    name, prov, id, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false,
  );
  const applyHints = (rows: CatalogModel[]) => applyConfigHintsToCachedModels(
    name, prov, rows, contextCap, metadataModelIdCaseFold, captured.effectiveAlias, metadataConfigDir, false,
  );
  return {
    ...publication, name, prov, captured, ttlMs, contextCap, configuredIds, configured,
    seedVertexDefault, withConfiguredRetention, hints, applyHints,
  };
}

export type DiscoverySession = ReturnType<typeof providerDiscoverySession>;
