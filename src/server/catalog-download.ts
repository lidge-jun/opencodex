import { comboDisabledModelSelectors, comboPublicModelId, preservesPhysicalComboProvider } from "../combos/identifiers";
import { hasComboRoutedOriginMarker, hasOcxComboAuthorship } from "../codex/catalog/ownership";
import { visibleAccountReplacementNatives, restoreAccountHiddenBareNatives } from "../codex/catalog/account-replacement-visibility";
import { omitDisabledNativeCatalogEntries } from "../codex/catalog/native-omission";
import { initialModelSelectionPending } from "../providers/initial-model-selection";
import { projectAntigravitySelectedModels } from "../providers/antigravity-effort-families";
import { discoveredAntigravityFamilyRows } from "../providers/antigravity-models";
import { effectiveGoogleMode, getProviderRegistryEntry, registryEntryForProviderDestination } from "../providers/registry";
import { OPENAI_API_PROVIDER_ID } from "../providers/openai-tiers";
import { isEffectiveCodexReserve } from "../codex/loopback-target";
import { codexAccountNamespaceEntries, isMainCodexAccountTarget } from "../codex/account-namespaces";
import { isReserveCatalogProjection } from "../codex/catalog/reserve";
import { statSync } from "node:fs";
import { CODEX_CUSTOM_MODEL_CATALOG_KIND, catalogBackupPathFor, filterSupportedNativeSlugs, isDefaultCatalogPath, isRoutedModelCompatibilityExcluded, legacyCatalogBackupPath, readCatalogBackup, readCodexCatalogPath } from "../codex/catalog/parsing";
import { BUILT_IN_NATIVE_OPENAI_MODELS } from "../codex/catalog/native-models";
import { configuredProviderModelIds } from "../codex/catalog/provider-models";
import { routedSlug, slugEquivalenceKey } from "../providers/slug-codec";
import { finalizeAutoReviewModelOverride, isRoutedCatalogEntry } from "../codex/catalog/auto-review";
import { readConfiguredAutoReviewModel } from "../codex/catalog/parsing";
/**
 * Shared serialization for the model catalog, used by both the management route
 * (`GET /api/catalog`) and the least-privilege data-plane route
 * (`GET|HEAD /v1/catalog`, issue #809).
 *
 * The point of the shared module is that the two routes must emit the *same
 * bytes*. A remote Codex client previously had to be handed an admin token just
 * to read the catalog, which is the least-privilege violation #809 is about; the
 * fix is a second route on the data plane, never a widened management boundary.
 * If each route serialized independently they would drift, and the data-plane
 * copy is the one nobody looks at in the dashboard.
 */
import { catalogEtag } from "../lib/catalog-etag";
import type { OcxConfig } from "../types";
import type { RawCatalog, RawEntry } from "../codex/catalog/parsing";

import { enrichProviderFromRegistry } from "../providers/derive";
import { ACCOUNT_GATED_NATIVE_OPENAI_MODELS, discoveredNativeOpenAiModels, RETIRED_NATIVE_OPENAI_MODELS } from "../codex/catalog/native-models";
import { isOcxAuthoredRoutedEntry, applyFullModelPickerOrder, buildCatalogEntriesFromObservedState } from "../codex/catalog/build-entries";
import { isNativeAliasCatalogEntry, applyNativeVisibility, desktopAllowlistSuppressedNativeSlugs, nativeContextLimits,
    shouldIncludeNativeOpenAi, shouldIncludeAccountBoundNativeOpenAi, upstreamNativeEntry } from "../codex/catalog/metadata";
import { websocketsEnabled } from "../config/feature-flags";
import { resolveMultiAgentMode } from "../config/multi-agent-surface";

import { trustedAccountBoundNativeCatalogSlug, visibleCodexAccountSelectors } from "../codex/catalog/account-models";
import { discoveredNativeModelsGeneration } from "../codex/catalog/discovered-natives";

function selectedProviderModels(name: string, provider: OcxConfig["providers"][string]): string[] {
  const selected = provider.selectedModels ?? [];
  if (!selected.length || effectiveGoogleMode(name, provider) !== "cloud-code-assist") return selected;
  return projectAntigravitySelectedModels(name, selected, discoveredAntigravityFamilyRows(name, provider.baseUrl));
}

function disabledProviderNames(config: OcxConfig): string[] {
  return Object.keys(config.providers).filter(name => config.providers[name]?.disabled === true).sort();
}

function customModelKeys(config: OcxConfig): string[] {
  return (config.customModels ?? []).map(model => slugEquivalenceKey(routedSlug(model.provider, model.modelId))).sort();
}

function reserveSelectors(config: OcxConfig): string[] {
  return isEffectiveCodexReserve(config)
    ? codexAccountNamespaceEntries(config).filter(([, target]) => isMainCodexAccountTarget(target)).map(([selector]) => selector).sort()
    : [];
}

let nativeBackup: { key: string; slugs: string[] } | undefined;

/** Only rebuild built-ins that the host's pristine catalog listed. */
function backedUpNativeSlugs(config: OcxConfig): string[] {
  if (!shouldIncludeNativeOpenAi(config)) return [];
  const path = readCodexCatalogPath();
  const paths = [catalogBackupPathFor(path)];
  if (isDefaultCatalogPath(path)) paths.push(legacyCatalogBackupPath());
  const key = JSON.stringify(paths.map(file => {
    try {
      const stat = statSync(file, { bigint: true });
      return [file, String(stat.ino), String(stat.ctimeNs), String(stat.size)];
    } catch { return [file]; }
  }));
  if (nativeBackup?.key !== key) {
    const listed = filterSupportedNativeSlugs(readCatalogBackup(path)?.models ?? []);
    nativeBackup = { key, slugs: listed.filter(id => BUILT_IN_NATIVE_OPENAI_MODELS.includes(id)) };
  }
  return nativeBackup.slugs;
}

/** Only a static roster can prove an unmarked legacy row no longer belongs to the provider. */
function staticProviderSlugs(config: OcxConfig, name: string): string[] | undefined {
  const provider = config.providers[name];
  // Kiro's static roster also includes per-account observations unavailable on this read.
  if (!provider || name === "kiro") return undefined;
  const enriched = structuredClone({ ...provider, fetch: undefined });
  enrichProviderFromRegistry(name, enriched);
  if (enriched.liveModels !== false && enriched.adapter !== "vibe-acp") return undefined;
  const ids = new Set(configuredProviderModelIds(enriched));
  if (name === OPENAI_API_PROVIDER_ID && registryEntryForProviderDestination(enriched)?.id === name) {
    for (const id of getProviderRegistryEntry(name)?.models ?? []) ids.add(id);
  }
  for (const model of config.customModels ?? []) {
    if (model.provider === name) ids.add(model.modelId);
  }
  return [...ids].map(id => slugEquivalenceKey(routedSlug(name, id))).sort();
}

function enabledComboSlugs(config: OcxConfig): string[] {
  const disabled = new Set((config.disabledModels ?? []).map(slugEquivalenceKey));
  return Object.entries(config.combos ?? {})
    .filter(([, combo]) => combo.targets.some(target => {
      const provider = target.provider.trim();
      return Object.hasOwn(config.providers, provider) && !config.providers[provider]!.disabled;
    }))
    .filter(([id, combo]) => !comboDisabledModelSelectors(id, combo).some(key => disabled.has(slugEquivalenceKey(key))))
    .map(([id, combo]) => comboPublicModelId(id, combo)).sort();
}

/** In-memory cache identity: only public projection policy, never credentials or full model rows. */
export function catalogProjectionKey(config: OcxConfig): string {
  if (config.runtimeRole !== "hub") return "persisted";
  return JSON.stringify(["hub", discoveredNativeModelsGeneration(), nativeContextLimits(config),
    config.disabledModels, config.omitDisabledNativeModels === true, disabledProviderNames(config), Object.keys(config.providers).sort().map(name => [name, selectedProviderModels(name, config.providers[name]!), initialModelSelectionPending(config.providers[name]), staticProviderSlugs(config, name)]), enabledComboSlugs(config), preservesPhysicalComboProvider(config),
    [...desktopAllowlistSuppressedNativeSlugs(config)], shouldIncludeNativeOpenAi(config),
    shouldIncludeAccountBoundNativeOpenAi(config), visibleCodexAccountSelectors(config), config.subagentModels,
    customModelKeys(config), reserveSelectors(config), backedUpNativeSlugs(config), config.modelPickerOrder, websocketsEnabled(config), resolveMultiAgentMode(config), config.keepNativeChatGptOnV1,
    config.autoReviewOverride, readConfiguredAutoReviewModel(), Object.entries(config.providers).map(([name, provider]) => [name, provider.autoReviewModel, provider.autoReviewModelOverrides, provider.modelAliases])]);
}

export { catalogEtag };

/**
 * Upper bound for the REMOTE route only.
 *
 * The first version of this used 32 MiB and applied it to both routes, which was
 * wrong twice over. The repository supports up to 2,000 discovered models, and a
 * 2,000-row catalog serializes to roughly 92 MB — so 32 MiB rejected a valid
 * supported catalog, and applying it to `/api/catalog` turned a working
 * management response into a 507 for those operators.
 *
 * 256 MiB clears the supported bound with room to spare while still refusing a
 * file that could only be corrupt or hostile. The management route is not
 * subject to it at all: it is a local dashboard read whose behavior predates
 * this module and must not change.
 */
export const MAX_REMOTE_CATALOG_BYTES = 256 * 1024 * 1024;

export interface SerializedCatalog {
  /** Serialized catalog JSON, or null when no catalog could be materialized. */
  body: string | null;
  /** Strong ETag over `body`, present only when `body` is. */
  etag?: string;
  /** Byte length of `body`, present only when `body` is. */
  bytes?: number;
}

/**
 * Read the persisted catalog and overlay server-owned hub discoveries.
 *
 * Returns `{ body: null }` for every unreadable case — absent file, unreadable
 * file, malformed JSON — because `readCatalog` already collapses those into
 * `null` and the routes render them identically as a 404. Distinguishing them
 * here would invite one route to leak a filesystem path in an error message.
 *
 * Deliberately does NOT apply a size ceiling: a size policy belongs to the route
 * that serves the bytes, not to the shared serializer both planes depend on.
 */
export async function serializePersistedCatalog(config?: OcxConfig): Promise<SerializedCatalog> {
  const { readCatalog, readCodexCatalogPath } = await import("../codex/catalog");
  const persisted = readCatalog(readCodexCatalogPath());
  const catalog = config?.runtimeRole === "hub" ? projectHubDiscoveries(persisted, config) : persisted;
  if (!catalog) return { body: null };
  const body = JSON.stringify(catalog);
  const bytes = Buffer.byteLength(body, "utf8");
  return { body, etag: catalogEtag(body), bytes };
}

/** Project server-owned discovery without materializing or rewriting the host's Codex files. */
export function projectHubDiscoveries(catalog: RawCatalog | null, config: OcxConfig): RawCatalog | null {
  if (!catalog) return null;
  const disabled = new Set((config.disabledModels ?? []).map(slugEquivalenceKey));
  const selectors = shouldIncludeAccountBoundNativeOpenAi(config) ? visibleCodexAccountSelectors(config) : [];
  const eligibleSelectors = new Set(selectors);
  const reserve = new Set(reserveSelectors(config));
  const disabledProviders = new Set(disabledProviderNames(config));
  const custom = new Set(customModelKeys(config));
  const selectedByProvider = new Map(Object.entries(config.providers).flatMap(([name, provider]) =>
    provider.selectedModels?.length
      ? [[name, new Set(selectedProviderModels(name, provider).map(id => slugEquivalenceKey(routedSlug(name, id))))] as const] : []));
  const physicalCombo = preservesPhysicalComboProvider(config);
  const staticRosters = new Map(Object.keys(config.providers).flatMap(name => {
    const slugs = staticProviderSlugs(config, name);
    return slugs ? [[name, new Set(slugs)] as const] : [];
  }));
  const physicalRoster = staticRosters.get("combo");
  const combos = new Set(enabledComboSlugs(config));
  const suppressed = desktopAllowlistSuppressedNativeSlugs(config);
  const retiredNativeAliases = new Set<string>();
  const baselineNatives = backedUpNativeSlugs(config);
  const retained = (catalog.models ?? []).flatMap(entry => {
    const slug = String(entry.slug);
    if (isRoutedModelCompatibilityExcluded(slug)) return [];
    if (entry.opencodex_catalog_kind === CODEX_CUSTOM_MODEL_CATALOG_KIND && !custom.has(slugEquivalenceKey(slug))) return [];
    const physicalComboRow = physicalCombo && slug.startsWith("combo/") && !hasComboRoutedOriginMarker(entry)
      && (!physicalRoster || physicalRoster.has(slugEquivalenceKey(slug)));
    if (isNativeAliasCatalogEntry(entry) || (!physicalComboRow && hasOcxComboAuthorship(entry))) {
      if (combos.has(slug)) return [entry];
      if (isNativeAliasCatalogEntry(entry) && !suppressed.has(slug)) retiredNativeAliases.add(slug);
      return [];
    }
    const native = trustedAccountBoundNativeCatalogSlug(entry);
    const owner = slug.split("/", 1)[0]!;
    if (isReserveCatalogProjection(entry) && (!eligibleSelectors.has(owner) || !reserve.has(owner))) return [];
    if (RETIRED_NATIVE_OPENAI_MODELS.has(native ?? slug)) return [];
    if (native !== undefined && !eligibleSelectors.has(owner)) return [];
    if (native !== undefined) {
      const hidden = disabled.has(slugEquivalenceKey(native)) || disabled.has(slugEquivalenceKey(slug));
      return [{ ...entry, visibility: hidden ? "hide" : "list" }];
    }
    if (isOcxAuthoredRoutedEntry(entry)) {
      const roster = staticRosters.get(owner);
      if (!Object.hasOwn(config.providers, owner) || (roster && !roster.has(slugEquivalenceKey(slug)))) return [];
    }
    if (slug.includes("/")) {
      const allowed = selectedByProvider.get(owner);
      if (initialModelSelectionPending(config.providers[owner]) || (allowed && !allowed.has(slugEquivalenceKey(slug)))) return [];
    }
    return native === undefined && isRoutedCatalogEntry(entry) && (disabled.has(slugEquivalenceKey(slug))
      || (slug.includes("/") && disabledProviders.has(owner))) ? [] : [entry];
  });
  // Converged rows already carry runtime clamps, account policy and user presentation.
  // Fill gaps only: discovery must never replace those finalized rows.
  const occupied = new Set(retained.map(entry => String(entry.slug)));
  function finalize(rows: RawEntry[]): RawCatalog {
    let visibleRows = rows;
    if (shouldIncludeNativeOpenAi(config)) {
      const exclusions = new Set([...(config.disabledModels ?? []), ...suppressed]);
      const replacements = visibleAccountReplacementNatives(catalog?.models ?? [], exclusions);
      for (const row of rows) {
        const native = trustedAccountBoundNativeCatalogSlug(row);
        if (native !== undefined) replacements.delete(native);
      }
      if (selectors.length === 0) {
        for (const slug of baselineNatives) {
          if (!replacements.has(slug) && !ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(slug)) replacements.set(slug, true);
        }
      }
      visibleRows = restoreAccountHiddenBareNatives(rows, replacements, exclusions);
    }
    const projected = omitDisabledNativeCatalogEntries(visibleRows, config);
    const models = projected.map(row => ({ ...row }));
    finalizeAutoReviewModelOverride(models, catalog?.models, config);
    for (const [index, row] of models.entries()) {
      if (row.auto_review_model_override === null && !Object.hasOwn(projected[index]!, "auto_review_model_override")) {
        delete row.auto_review_model_override;
      }
    }
    return { ...catalog, models };
  }
  // A download has no fresh per-account entitlement snapshot. Keep existing gated rows,
  // but leave materialization of missing gated rows to normal catalog sync.
  const slugs = shouldIncludeNativeOpenAi(config)
    ? [...new Set([...baselineNatives, ...discoveredNativeOpenAiModels(), ...retiredNativeAliases])].filter(slug => !RETIRED_NATIVE_OPENAI_MODELS.has(slug) && !ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(slug) && upstreamNativeEntry(slug) !== null).sort() : [];
  if (slugs.length === 0) return finalize(retained);
  const entries = buildCatalogEntriesFromObservedState({
    template: null, gptSlugs: slugs, goModels: [], featured: config.subagentModels,
    wsEnabled: websocketsEnabled(config), multiAgentMode: resolveMultiAgentMode(config),
    keepNativeChatGptOnV1: config.keepNativeChatGptOnV1 === true,
    exactComboSlugs: new Set(), accountSelectors: selectors, suppressedBareNativeSlugs: suppressed,
    disabledNativeAccountSlugs: new Set((config.disabledModels ?? []).filter(slug => suppressed.has(slug))), multiAgentV2Enabled: false,
    openaiContextCap: nativeContextLimits(config),
  }).filter(entry => typeof entry.slug === "string" && !occupied.has(entry.slug)
    && slugs.includes(trustedAccountBoundNativeCatalogSlug(entry) ?? entry.slug));
  applyNativeVisibility(entries, new Set(config.disabledModels ?? []), selectors.length > 0);
  applyFullModelPickerOrder(entries, config.modelPickerOrder ?? []);
  return finalize([...retained, ...entries]);
}

/**
 * The authoritative Codex version for a catalog response, or undefined.
 *
 * Never fabricated: when no runtime is persisted the header is omitted rather
 * than guessed, so a client cannot mistake "unknown" for a specific version.
 */
export async function persistedCodexVersion(): Promise<string | undefined> {
  const { loadPersistedCodexRuntime } = await import("../codex/runtime");
  return loadPersistedCodexRuntime()?.selectedVersion ?? undefined;
}
