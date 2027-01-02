import { COMBO_NAMESPACE } from "../../combos";
import {
  PERSISTENT_DEFAULT_EFFORT, resolveProviderPersistent, samePersistentDestination, type ProviderPersistentPolicy,
} from "../../config/provider-persistent";
import { providerUsesKeyAuthOverride } from "../../providers/key-store";
import { isReasoningEffortLearnedUnsupported } from "../../providers/reasoning-metadata";
import { getProviderRegistryEntry } from "../../providers/registry";
import { routedSlug } from "../../providers/slug-codec";
import { providerMatchesRegistryTransportWithStaticGuards } from "../../providers/static-model-discovery";
import { effortCapAllows, resolvePinnedEffort } from "../../server/effort-policy";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import { capturedModelPolicy } from "./captured-model-policy";
import type { CatalogModel } from "./parsing";

/** Direct writers reject a pinned endpoint or auth rewrite here, without resolving keys or reading an account. */
function registryMovesDestination(name: string, provider: OcxProviderConfig): boolean {
  if (!providerMatchesRegistryTransportWithStaticGuards(name, provider)) return false;
  const entry = getProviderRegistryEntry(name);
  return !entry || !samePersistentDestination({
    ...provider,
    adapter: entry.adapter,
    baseUrl: entry.allowBaseUrlOverride || /\{[^}]*\}/.test(entry.baseUrl) ? provider.baseUrl : entry.baseUrl,
    authMode: providerUsesKeyAuthOverride(entry, provider) ? "key" : entry.authKind,
    googleMode: provider.googleMode ?? entry.googleMode,
  }, provider);
}

function catalogPersistentPolicy(name: string, provider: OcxProviderConfig, id: string, config?: OcxConfig) {
  const policy = resolveProviderPersistent(provider, id, name);
  if (!policy || name === COMBO_NAMESPACE || !effortCapAllows(config, policy.effort)) return undefined;
  if (!capturedModelPolicy(provider) && registryMovesDestination(name, provider)) return undefined;
  const pin = resolvePinnedEffort({ providerName: name, provider, modelId: id }, routedSlug(name, id), config);
  return pin === undefined || pin === policy.effort ? policy : undefined;
}

/** Discovery can neither authorize an absent model nor override a conflicting operator pin. */
export function catalogPersistentGrants(name: string, provider: OcxProviderConfig, config?: OcxConfig) {
  if (!provider.modelPersistent) return undefined;
  const grants: Record<string, ProviderPersistentPolicy> = {};
  for (const id of Object.keys(provider.modelPersistent)) {
    const policy = catalogPersistentPolicy(name, provider, id, config);
    if (policy) grants[id] = policy;
  }
  return grants;
}

/** Several steps rebuild rows from the configured provider, without the global cap and pins. The finished list is checked once more. */
export function offerCheck(config: OcxConfig): (model: CatalogModel) => boolean {
  const byProvider = new Map<string, ReturnType<typeof catalogPersistentGrants>>();
  return ({ provider: name, id }) => {
    const provider = Object.hasOwn(config.providers, name) ? config.providers[name] : undefined;
    if (!byProvider.has(name)) byProvider.set(name, provider && catalogPersistentGrants(name, provider, config));
    return Object.hasOwn(byProvider.get(name) ?? {}, id);
  };
}

/** Never reconstructs consent from enrichment. */
export function dropUnusableGrants(enriched: OcxProviderConfig, name: string, configured: OcxProviderConfig, config?: OcxConfig): void {
  if (!enriched.modelPersistent) return;
  const grants = catalogPersistentGrants(name, configured, config);
  for (const id of Object.keys(enriched.modelPersistent)) {
    if (!grants || !Object.hasOwn(grants, id)) delete enriched.modelPersistent[id];
  }
}

/** Unlike an ordinary level, a grant respects narrower live levels and learned refusals. */
function effortIsOffered(
  provider: OcxProviderConfig, id: string, effort: string, observed: Partial<CatalogModel>, efforts: readonly string[] | undefined,
): boolean {
  return observed.supportsReasoning !== false
    && observed.supportsReasoningEffort !== false
    && (observed.reasoningEfforts === undefined || observed.reasoningEfforts.includes(effort))
    && (efforts === undefined || efforts.includes(effort))
    && !isReasoningEffortLearnedUnsupported(provider, id, effort);
}

export function catalogPersistentOffer(
  name: string, provider: OcxProviderConfig, model: CatalogModel, observed: Partial<CatalogModel>, efforts: readonly string[] | undefined, config?: OcxConfig,
): CatalogModel["providerPersistent"] {
  const policy = name === model.provider ? catalogPersistentPolicy(name, provider, model.id, config) : undefined;
  if (!policy) return undefined;
  if (policy.effort !== PERSISTENT_DEFAULT_EFFORT && !effortIsOffered(provider, model.id, policy.effort, observed, efforts)) return undefined;
  return { slug: routedSlug(name, model.id), policy };
}
