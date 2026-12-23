import { booleanRecordConfigError } from "../../config/provider-validation";
import { cachedCodexDaybreakModelOptions, ensureCodexEntitlementFreshness } from "../../codex/model-entitlements";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/main-account";
import { tryAcquireNativeMainProfileClaim } from "../../codex/native-main-admission";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-forward-destination";
import type { OcxConfig, OcxProviderConfig } from "../../types";

export function codexDaybreakProviderSummary(name: string, provider: OcxProviderConfig) {
  if (name === "openai" && isCanonicalOpenAiForwardProvider(provider)) {
    return { supportsCodexDaybreakModelSelection: true, codexDaybreakModel: provider.codexDaybreakModel };
  }
}

export async function codexDaybreakModelOptionsResponse(config: OcxConfig): Promise<{ models: string[] }> {
  const provider = config.providers.openai;
  if (!provider || provider.disabled || !isCanonicalOpenAiForwardProvider(provider)) return { models: [] };
  const direct = provider.codexAccountMode === "direct";
  const excluded = new Set(config.pausedCodexAccountIds);
  if (!direct && config.codexPool?.poolOnly) excluded.add(MAIN_CODEX_ACCOUNT_ID);
  const lease = excluded.has(MAIN_CODEX_ACCOUNT_ID) ? undefined : tryAcquireNativeMainProfileClaim();
  if (!lease) excluded.add(MAIN_CODEX_ACCOUNT_ID);
  let refresh: Promise<void>;
  try {
    // Only the synchronous credential identity check needs this claim; refresh takes its own.
    refresh = ensureCodexEntitlementFreshness(direct ? { codexAccounts: [] } : config, { excludeAccountIds: excluded });
  } finally {
    lease?.release();
  }
  await refresh;
  return { models: cachedCodexDaybreakModelOptions(config) };
}

/** Provider-management validation shared by provider editor write paths. */
export function providerServiceTierConfigError(name: unknown, provider: unknown): string | null {
  if (typeof name !== "string" || !provider || typeof provider !== "object" || Array.isArray(provider)) {
    return null;
  }
  const error = booleanRecordConfigError(
    (provider as { modelSupportsServiceTier?: unknown }).modelSupportsServiceTier,
    "modelSupportsServiceTier",
  );
  return error ? `provider ${name} ${error}` : null;
}

export function providerCatalogCapabilityConfigError(name: unknown, provider: unknown): string | null {
  const serviceTierError = providerServiceTierConfigError(name, provider);
  if (serviceTierError) return serviceTierError;
  if (typeof name !== "string" || !provider || typeof provider !== "object" || Array.isArray(provider)) {
    return null;
  }
  const error = booleanRecordConfigError(
    (provider as { modelSuppressSyntheticMax?: unknown }).modelSuppressSyntheticMax,
    "modelSuppressSyntheticMax",
  );
  return error ? `provider ${name} ${error}` : null;
}

function publicBooleanRecord(value: unknown): Record<string, boolean> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).filter(([model, supported]) =>
    model.trim().length > 0 && typeof supported === "boolean",
  );
  return Object.fromEntries(entries) as Record<string, boolean>;
}

/**
 * Add the provider editor's capability map to the already secret-free config
 * DTO. `safeConfigDTO` remains the owner of auth/cors redaction; this helper
 * only projects a boolean model capability used by the management UI.
 */
export function withProviderServiceTierDTO(dto: unknown, config: OcxConfig): unknown {
  if (!dto || typeof dto !== "object" || Array.isArray(dto)) return dto;
  const root = dto as { providers?: unknown };
  if (!root.providers || typeof root.providers !== "object" || Array.isArray(root.providers)) return dto;

  const providers = root.providers as Record<string, unknown>;
  const projectedProviders: Record<string, unknown> = { ...providers };
  for (const [name, provider] of Object.entries(config.providers)) {
    const dtoProvider = providers[name];
    if (!dtoProvider || typeof dtoProvider !== "object" || Array.isArray(dtoProvider)) continue;
    const capabilities = publicBooleanRecord(provider.modelSupportsServiceTier);
    if (capabilities === undefined) continue;
    projectedProviders[name] = { ...(dtoProvider as Record<string, unknown>), modelSupportsServiceTier: capabilities };
  }
  return { ...root, providers: projectedProviders };
}

/** Project all catalog-only model capability maps across the dashboard config boundary. */
export function withProviderCatalogCapabilityDTO(dto: unknown, config: OcxConfig): unknown {
  const projected = withProviderServiceTierDTO(dto, config);
  if (!projected || typeof projected !== "object" || Array.isArray(projected)) return projected;
  const root = projected as { providers?: unknown };
  if (!root.providers || typeof root.providers !== "object" || Array.isArray(root.providers)) return projected;

  const providers = root.providers as Record<string, unknown>;
  const projectedProviders: Record<string, unknown> = { ...providers };
  for (const [name, provider] of Object.entries(config.providers)) {
    const dtoProvider = providers[name];
    if (!dtoProvider || typeof dtoProvider !== "object" || Array.isArray(dtoProvider)) continue;
    const capabilities = publicBooleanRecord(provider.modelSuppressSyntheticMax);
    if (capabilities === undefined) continue;
    projectedProviders[name] = { ...(dtoProvider as Record<string, unknown>), modelSuppressSyntheticMax: capabilities };
  }
  return { ...root, providers: projectedProviders };
}
