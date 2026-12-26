/**
 * The row list behind GET /api/models.
 */
import { modelCapabilitySourceResolver } from "./model-capability-sources";
import type { CatalogModel } from "../../codex/catalog";
import { antigravityFamilyDisabled } from "../../providers/antigravity-effort-families";
import { isPassiveRead } from "../../lib/passive-read";
import { catalogModelSlug, accountBoundNativeOpenAiSlugsBySelector, nativeDefaultReasoningEffort, NATIVE_OPENAI_MODELS, nativeInputModalities, nativeModelRows, nativeReasoningEfforts, uniqueCatalogModelsForPublicList, shouldIncludeAccountBoundNativeOpenAi, catalogModelEfforts } from "../../codex/catalog";
import { knownReasoningSupport, knownToolsSupport } from "../../clients/config-export/contracts";
import { customRowExportMetadata } from "./model-row-export-metadata";
import { providerContextCap } from "../../providers/context-cap";
import { isVisionReasoningEffort, modelRecordValue } from "../../reasoning-effort";
import { routedSlug, slugEquals } from "../../providers/slug-codec";
import type { OcxConfig } from "../../types";
import { ensureCodexEntitlementFreshness } from "../../codex/model-entitlements";
import { fetchAllModels } from "./shared";
import { initialModelSelectionPending } from "../../providers/initial-model-selection";
import { catalogFastRowEligible, fastRowId } from "../fast-row";
import { knownEffortRowIds } from "../effort-row";
import { visionSidecarConsumerClassifier } from "../../vision/eligibility";
import { hasOwnProvider } from "../../config/provider-name";
import { preservesPhysicalComboProvider } from "../../combos/identifiers";
import { knownModelIdsForProvider, routeConcreteModel } from "../../router";
import { modelRowPrice } from "./model-row-price";
import { effectiveManagementDisplayName, declaredModelInputModalities, effectiveModelReasoningEfforts, effectiveModelDefaultReasoningEffort, reasoningOverrideFor } from "./model-rows";
import type { ManagementModelRow } from "./model-rows";

/**
 * The exact row list `/api/models` returns. Extracted so `/api/client-config` exports the
 * models the GUI's Models tab shows — including this function's `disabled` computation,
 * which the export core (src/clients/config-export.ts) deliberately does not perform.
 */
export async function listManagementModelRows(
  config: OcxConfig,
  options: {
    entitlementWaitMs?: number;
    models?: readonly CatalogModel[];
    allowSuperseded?: boolean;
    /** Filled with each provider's content revision as of the moment its rows were chosen. */
    providerContentRevisions?: Map<string, string>;
  } = {},
): Promise<ManagementModelRow[]> {
  /*
   * A supplied roster skips the gather, and that is the point rather than an optimization.
   * `fetchAllModels` reaches providers and can persist an initial model selection, which a
   * read-only caller must not do. Everything below this line is the projection — the disabled
   * computation, native and account-bound rows, custom rows and the public list — so a caller
   * that brings its own roster still sees exactly what a writer would, and the two cannot
   * disagree about the roster for any reason except the roster itself.
   */
  // A passive read (#6959) also skips the entitlement refresh, which reaches the Codex accounts.
  const models = options.models === undefined
    ? isPassiveRead() ? [] : (await Promise.all([
      fetchAllModels(config, {
        providerContentRevisions: options.providerContentRevisions,
        allowSuperseded: options.allowSuperseded,
        publishProjection: projection => { config = projection; },
      }),
      ensureCodexEntitlementFreshness(config, {
        waitMs: options.entitlementWaitMs ?? 3_000,
      }),
    ]))[0]
    : [...options.models];
  const disabled = new Set(config.disabledModels ?? []);
  // Native GPT passthrough rows lead (provider "openai", bare-slug namespaced ids): sourced
  // from the static supported set so a disabled model stays listed and re-enableable.
  const nativeRows = nativeModelRows(config).map(row => ({ ...row, metadataSlug: row.slug }));
  const accountNativeRows = shouldIncludeAccountBoundNativeOpenAi(config)
    ? [...accountBoundNativeOpenAiSlugsBySelector(config).entries()].flatMap(([selector, slugs]) =>
      slugs
        .filter(slug => !NATIVE_OPENAI_MODELS.includes(slug))
        .map(slug => ({
          slug: `${selector}/${slug}`,
          metadataSlug: slug,
          disabled: disabled.has(`${selector}/${slug}`) || disabled.has(slug),
          contextWindow: undefined,
          maxInputTokens: undefined,
          autoCompactTokenLimit: undefined,
        })))
    : [];
  // Price lookups match exact model ids, so an account-qualified native row prices as its model.
  const accountNativePriceIds = new Map(accountNativeRows.map(row => [row.slug, row.metadataSlug]));
  const native: ManagementModelRow[] = [...nativeRows, ...accountNativeRows].map(row => {
    const reasoningEfforts = nativeReasoningEfforts(row.metadataSlug).filter(isVisionReasoningEffort);
    const defaultReasoningEffort = nativeDefaultReasoningEffort(row.metadataSlug);
    const labels = config.providers.openai?.modelDisplayNames;
    const displayName = row.slug === row.metadataSlug && labels && Object.hasOwn(labels, row.slug)
      ? labels[row.slug]?.trim() : undefined;
    return {
      provider: "openai",
      id: row.slug,
      namespaced: row.slug,
      disabled: row.disabled,
      native: true,
      ...(displayName ? { displayName, displayNameOverride: displayName, displayNameSource: "operator" as const } : {}),
      reasoningEfforts,
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
      inputModalities: nativeInputModalities(row.slug),
      ...(row.contextWindow !== undefined ? { contextWindow: row.contextWindow } : {}),
      // The input ceiling is a separate number from the window for GPT-5.6 (922k under
      // 1.05M). Dropping it here made /api/models describe a native row as if the whole
      // window were usable as input, which is the claim the measurement disproved.
      ...(row.maxInputTokens !== undefined ? { maxInputTokens: row.maxInputTokens } : {}),
      ...(row.autoCompactTokenLimit !== undefined
        ? { autoCompactTokenLimit: row.autoCompactTokenLimit }
        : {}),
      // The pinned default above IS the declared default for a native row — no heuristic
      // touches it — so the authoritative projection carries it verbatim and exists even
      // when empty, which is what tells an export consumer "absence means no default"
      // rather than "fall back to the row".
      exportMetadata: {
        ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
      },
    };
  });
  const customModels: ManagementModelRow[] = (config.customModels ?? []).map(cm => {
    const namespaced = routedSlug(cm.provider, cm.modelId);
    return {
      provider: cm.provider,
      id: cm.modelId,
      namespaced,
      disabled: [...disabled].some(stored => slugEquals(stored, cm.provider, cm.modelId)),
      custom: true,
      customId: cm.id,
      displayName: cm.displayName,
      ...(cm.contextWindow ? { contextWindow: cm.contextWindow } : {}),
      ...(cm.inputModalities ? { inputModalities: cm.inputModalities } : {}),
      // Stored override, not the inherited ladder: the edit dialog must show what the user
      // set (including an explicit empty "no reasoning" ladder), not what the provider row
      // happens to advertise today.
      ...(Array.isArray(cm.reasoningEfforts) ? { reasoningEfforts: [...cm.reasoningEfforts] } : {}),
      // The stored default rides along so a client reloading /api/models can restore the
      // full edit state; the GUI has no default-effort control today, but dropping it here
      // would make any future PUT-based edit lose it silently.
      ...(cm.defaultReasoningEffort ? { defaultReasoningEffort: cm.defaultReasoningEffort } : {}),
    };
  });
  const publicModels = uniqueCatalogModelsForPublicList(models);
  // Custom rows below are REBUILT from config.customModels rather than spread from a
  // CatalogModel, so every field gather computed for the same slug has to be carried across by
  // hand. Without this a custom model whose provider is out of credit would be the one row on
  // the page that never shows as inactive (#1711), because the gather-derived row it replaces
  // is dropped by the slug dedup below.
  const quotaInactiveByNamespaced = new Map(
    publicModels
      .filter(model => model.quotaInactiveReason !== undefined)
      .map(model => [catalogModelSlug(model), model.quotaInactiveReason!] as const),
  );
  const comboNamespaced = new Set(
    publicModels.filter(model => model.provider === "combo").map(catalogModelSlug),
  );
  const visibleCustomModels = customModels
    .filter(model => !comboNamespaced.has(model.namespaced))
    .map(model => {
      const quotaInactiveReason = quotaInactiveByNamespaced.get(model.namespaced);
      return quotaInactiveReason ? { ...model, quotaInactiveReason } : model;
    });
  // Custom metadata wins when a physical live/static row resolves to the same Codex-facing
  // slug, while a combo keeps the same precedence it has in routing and /v1/models.
  const customNamespaced = new Set(visibleCustomModels.map(c => c.namespaced));
  // One catalog read for the whole roster. Every `catalogModelEfforts` call parses the catalog
  // file and scans it once per requested slug, so resolving these per row (and twice per row, as
  // the guard and the value) re-read the same file thousands of times on a large roster.
  const routedSlugs = publicModels.filter(m => m.provider !== "combo").map(m => routedSlug(m.provider, m.id));
  const catalogLadders = catalogModelEfforts([...new Set(routedSlugs)]);
  // The gathered roster, keyed once by Codex-facing slug. A custom row looks itself up here —
  // the gather materializes custom rows with the provider/native inheritance the catalog
  // publishes, so this is the canonical resolved metadata the export must preserve, and no
  // per-model fetch ever happens to obtain it.
  const rosterByNamespaced = new Map(publicModels.map(model => [catalogModelSlug(model), model] as const));
  const customRowsWithExportMetadata = visibleCustomModels.map(model => {
    const catalogRow = rosterByNamespaced.get(model.namespaced);
    // The gathered materialization's ladder is authoritative when it has one: it already
    // folded the explicit override in and then applied the canonical bounds (the native
    // clamp for a capability-backed id, learned refusals), so re-declaring the raw override
    // here would undo a bound. Two raw values still win: the explicit empty ladder — "no
    // rungs" is an operator statement no normalization may fill in, even against a stale
    // gathered row — and any override with no gathered ladder behind it.
    const declaredEfforts = Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.length === 0
      ? model.reasoningEfforts
      : catalogRow?.reasoningEfforts !== undefined
        ? catalogRow.reasoningEfforts
        : model.reasoningEfforts;
    return {
      ...model,
      exportMetadata: customRowExportMetadata(
        config,
        model,
        catalogRow,
        effectiveModelReasoningEfforts(config, model.provider, model.id, declaredEfforts, catalogLadders),
      ),
    };
  });
  const capabilitySources = modelCapabilitySourceResolver(config);
  const dedupedRouted = publicModels.map((m): ManagementModelRow | null => {
    // Codex-facing slug (one "/", slug-codec); disabledModels compares tolerate both forms.
    const namespaced = catalogModelSlug(m);
    if (m.provider !== "combo" && customNamespaced.has(namespaced)) return null;
    const contextCap = providerContextCap(config, m.provider);
    const nativeAlias = m.provider === "combo" && m.nativeAlias === true;
    const displayName = effectiveManagementDisplayName(config, m);
    const routed = m.provider !== "combo";
    // Resolved once each: the spread below used to evaluate the same helpers again for the guard.
    const reasoningEfforts = routed
      ? m.supportsReasoningEffort === false || m.supportsReasoning === false ? []
        : effectiveModelReasoningEfforts(config, m.provider, m.id, m.reasoningEfforts, catalogLadders)
      : undefined;
    const defaultReasoningEffort = routed
      && m.supportsReasoningEffort !== false && m.supportsReasoning !== false
      ? effectiveModelDefaultReasoningEffort(config, m.provider, m.id, m.defaultReasoningEffort, reasoningEfforts)
      : undefined;
    const inputModalitiesDeclared = routed ? declaredModelInputModalities(config, m.provider, m.id) : undefined;
    const savedProvider = routed ? config.providers[m.provider] : undefined;
    const savedInputModalities = savedProvider
      ? (savedProvider.modelCapabilities?.[m.id]?.inputModalities
        ?? modelRecordValue(savedProvider.modelInputModalities, m.id))
      : undefined;
    const inputModalitiesManual = Array.isArray(savedInputModalities) && savedInputModalities.length > 0
      ? savedInputModalities
      : undefined;
    const contextWindowDeclared = routed ? config.providers[m.provider]?.modelContextWindows?.[m.id] : undefined;
    const reasoningOverridden = routed ? reasoningOverrideFor(config, m.provider, m.id, catalogLadders) : undefined;
    return {
      ...m,
      ...displayName,
      namespaced,
      disabled: antigravityFamilyDisabled(config, m, models) || [...disabled].some(stored => (
        (!nativeAlias && stored === namespaced) || slugEquals(stored, m.provider, m.id)
      )),
      ...(contextCap !== undefined ? { contextCap, contextCapped: m.contextCapped === true } : {}),
      // A routed row inherits nothing about reasoning or modalities from the row spread above:
      // the catalog only carries what discovery reported, so the effective answers are resolved
      // here, where the config and the registry are both in hand.
      ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
      ...(defaultReasoningEffort !== undefined ? { defaultReasoningEffort } : {}),
      ...(routed ? { reasoningOverridden } : {}),
      ...(routed ? capabilitySources(m, { contextWindowDeclared, inputModalitiesDeclared: inputModalitiesManual, reasoningOverridden, reasoningEfforts }) : {}),
      ...(inputModalitiesDeclared !== undefined ? { inputModalitiesDeclared } : {}),
      ...(contextWindowDeclared !== undefined ? { contextWindowDeclared } : {}),
      // The authoritative export default is the GATHERED row's own declared default — never
      // the picker value above, whose medium → low → first fallback invents a default no
      // source declared. The object exists even when empty: its presence is what tells
      // `toExportModel` and the CLI that an absent default means "no default", not "fall
      // back to the row". A default outside the effective ladder is dropped for the same
      // reason the settings route rejects one: the proxy would never send it.
      exportMetadata: {
        ...(m.defaultReasoningEffort !== undefined
          && (reasoningEfforts === undefined || reasoningEfforts.includes(m.defaultReasoningEffort))
          ? { defaultReasoningEffort: m.defaultReasoningEffort }
          : {}),
      },
    };
  }).filter((row): row is ManagementModelRow => row !== null);
  // Manual OpenAI rows retain their routed selector but replace the bare dashboard row.
  // Account-qualified rows remain distinct, explicitly selected routes.
  const visibleNative = native.filter(model => model.id.includes("/")
    || !customNamespaced.has(routedSlug(model.provider, model.id)));
  const rows = [...visibleNative, ...dedupedRouted, ...customRowsWithExportMetadata];
  // Include disabled rows and configured aliases before the export visibility filter:
  // a hidden real `x--fast` must never become a synthetic selector for another model.
  const knownIds = config.fastRows === false ? new Set<string>() : knownEffortRowIds(config);
  for (const row of rows) knownIds.add(row.namespaced);
  const isVisionSidecarConsumer = visionSidecarConsumerClassifier(config);
  const redirectSources = new Set(Object.entries(config.blockedModelRedirects ?? {})
    .filter(([, target]) => target.includes("/")).map(([source]) => source));
  const knownRedirectModelIds = new Map<string, Set<string>>();
  const physicalComboProvider = preservesPhysicalComboProvider(config);
  const crossesProvider = (row: ManagementModelRow) => {
    if (redirectSources.size === 0 || row.native || row.disabled || (row.provider === "combo" && !physicalComboProvider)) return false;
    try {
      if (hasOwnProvider(config.providers, row.provider) && row.namespaced === routedSlug(row.provider, row.id)
        && !redirectSources.has(row.id) && !redirectSources.has(`${row.provider}/${row.id}`)
        && !redirectSources.has(row.namespaced) && !redirectSources.has(`${row.provider}/${row.namespaced}`)) {
        let known = knownRedirectModelIds.get(row.provider);
        if (!known) {
          known = new Set(knownModelIdsForProvider(row.provider, config.providers[row.provider], config));
          knownRedirectModelIds.set(row.provider, known);
        }
        // Known explicit ids resolve before aliases. A stale catalog row can still
        // resolve as an alias, so leave it to the full router.
        if (known.has(row.id) || known.has(row.namespaced)) return false;
      }
      return routeConcreteModel(config, row.namespaced).credentialDomainRewrite === true;
    } catch {
      return false;
    }
  };
  return rows.map(row => {
    const pending = initialModelSelectionPending(config.providers[row.provider]);
    const modelCosts = Object.hasOwn(config.providers, row.provider)
      ? config.providers[row.provider]?.modelCosts : undefined;
    // Derived once here so the wire row carries the same booleans the export projection
    // serializes; the CLI reads /api/models and cannot re-derive them without duplicating
    // this policy. Custom rows read their effective view from `exportMetadata`; routed and
    // native rows read their own evidence.
    const supportsTools = row.exportMetadata?.supportsTools
      ?? row.supportsTools
      ?? knownToolsSupport({
        capabilities: row.capabilities,
        parallelToolCalls: row.parallelToolCalls,
        native: row.native,
      });
    const supportsReasoning = row.exportMetadata?.supportsReasoning
      ?? row.supportsReasoning
      ?? knownReasoningSupport(row);
    const priceId = row.native ? accountNativePriceIds.get(row.id) ?? row.id : row.id;
    const price = row.provider !== "combo" ? modelRowPrice(row.provider, priceId) : undefined;
    return {
      ...row,
      ...(crossesProvider(row) ? { compactionRecoveryRedirected: true as const } : {}),
      // One shared definition with the request path: the GUI must not re-derive consumer
      // status from declared-vs-advertised modalities (see the field doc above).
      visionSidecarConsumer: isVisionSidecarConsumer(row.provider, row.id),
      ...(!row.native && modelCosts !== undefined && Object.hasOwn(modelCosts, row.id)
        ? { manualPricing: true } : {}),
      ...(row.provider !== "combo" && price ? { price } : {}),
      ...(pending ? { disabled: true, initialSelectionPending: true } : {}),
      fastRowAvailable: !row.disabled && !pending
        && !knownIds.has(fastRowId(row.namespaced)) && catalogFastRowEligible(config, row),
      // An explicit false survives; derivation itself is true-or-nothing.
      ...(typeof supportsTools === "boolean" ? { supportsTools } : {}),
      ...(typeof supportsReasoning === "boolean" ? { supportsReasoning } : {}),
    };
  });
}
