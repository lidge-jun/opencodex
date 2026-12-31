import type { OcxProviderConfig } from "../../types";
import { modelRecordValue } from "../../reasoning-effort";
import { getModelMetadata, getModelMetadataCaseInsensitive, resolveMetadataProvider } from "../../generated/model-metadata";
import { azureVendorModelMetadata, shouldCaseFoldMetadataModelId } from "../../providers/derive";
import { clampAutoCompactTokenLimit } from "../../providers/auto-compact-budget";
import { OPENAI_API_PROVIDER_ID, OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import type { CatalogModel } from "./parsing";
import { positiveSafeInteger } from "./discovery-metadata";

function generatedMaxOutputTokens(
  providerName: string,
  id: string,
  metadataId = id,
  metadataModelIdCaseFold?: boolean,
): number | undefined {
  const metadataProvider = providerName === OPENAI_API_PROVIDER_ID || providerName === OPENAI_CODEX_PROVIDER_ID
    ? "openai"
    : resolveMetadataProvider(providerName);
  if (!metadataProvider) return undefined;
  const metadata = getModelMetadata(metadataProvider, metadataId)
    ?? ((metadataModelIdCaseFold ?? (providerName === OPENAI_API_PROVIDER_ID || providerName === OPENAI_CODEX_PROVIDER_ID
      ? false
      : shouldCaseFoldMetadataModelId(providerName)))
      ? getModelMetadataCaseInsensitive(metadataProvider, metadataId)
      : undefined);
  return positiveSafeInteger(metadata?.maxTokens);
}

export function routedMaxOutputTokens(
  providerName: string,
  provider: OcxProviderConfig,
  model: CatalogModel,
  metadataId = model.id,
  metadataModelIdCaseFold?: boolean,
  metadataConfigDir?: string,
): number | undefined {
  const discovered = positiveSafeInteger(model.maxOutputTokens);
  const generated = positiveSafeInteger(azureVendorModelMetadata(provider.baseUrl, metadataId, metadataConfigDir)?.maxTokens)
    ?? generatedMaxOutputTokens(providerName, model.id, metadataId, metadataModelIdCaseFold);
  const configured = positiveSafeInteger(
    modelRecordValue(provider.modelMaxOutputTokens, model.id),
  );
  const authoritative = discovered ?? generated;
  if (configured === undefined) return authoritative;
  return authoritative === undefined
    ? configured
    : Math.min(authoritative, configured);
}

export function configuredAutoCompactTokenLimit(
  prov: OcxProviderConfig | undefined,
  id: string,
): number | undefined {
  if (!prov) return undefined;
  const configured = modelRecordValue(prov.modelAutoCompactTokenLimits, id);
  return typeof configured === "number" && Number.isSafeInteger(configured) && configured > 0
    ? configured
    : undefined;
}

export function boundModelInput(withCap: CatalogModel, configuredAutoCompact?: number): CatalogModel {
  const contextWindow = typeof withCap.contextWindow === "number" && withCap.contextWindow > 0
    ? withCap.contextWindow
    : undefined;
  const boundedMaxInput = typeof withCap.maxInputTokens === "number" && withCap.maxInputTokens > 0
    ? (contextWindow !== undefined ? Math.min(withCap.maxInputTokens, contextWindow) : withCap.maxInputTokens)
    : undefined;
  const withHardBounds = boundedMaxInput !== undefined && boundedMaxInput !== withCap.maxInputTokens
    ? { ...withCap, maxInputTokens: boundedMaxInput }
    : withCap;
  const softCandidates = [withCap.autoCompactTokenLimit, configuredAutoCompact]
    .filter((value): value is number => typeof value === "number" && value > 0);
  return contextWindow === undefined || softCandidates.length === 0 ? withHardBounds : {
    ...withHardBounds,
    autoCompactTokenLimit: clampAutoCompactTokenLimit(
      contextWindow,
      boundedMaxInput,
      Math.min(...softCandidates),
    ),
  };
}
