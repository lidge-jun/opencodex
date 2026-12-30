import { configuredUltraFastSlugs, retainedFlexPolicyBySlug } from "./configured-tiers";
import { ultraFastTierEnabled, websocketsEnabled } from "../../config";
import { resolveMultiAgentMode, resolveMultiAgentModeByModel } from "../../config/multi-agent-surface";
import { resolveRoutedCatalogDefaults } from "../../config/schema/routed-catalog-defaults";
import { legacyCustomModelCatalogSlugs } from "../custom-model-catalog-migration";
import type { OcxConfig } from "../../types";
import { pendingModelSelectionProviders } from "../../providers/initial-model-selection";
import { OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import { providerCodexAccountMode } from "../../providers/registry";
import { COMBO_NAMESPACE } from "../../combos";
import { codexAccountNamespaceEntries, isMainCodexAccountTarget } from "../account-namespaces";
import { MAIN_CODEX_ACCOUNT_ID } from "../main-account";
import { applyNativeRosterMetadata } from "./access-programs";
import { advanceNativeInheritanceTemplate, captureNativeInheritanceTemplate } from "./native-template";
import { applyAutoSpeed } from "./auto-speed";
import { omitDisabledNativeCatalogEntries } from "./native-omission";
import {
  availableAccountGatedNativeModels,
  codexModelEntitlementStateForAccount,
  type CodexModelEntitlementSnapshot,
} from "../model-entitlements";
import { nativeMultiAgentDefaults } from "./parsing";
import type { CatalogModel, MultiAgentMode, RawCatalog, RawEntry } from "./parsing";
import {
  accountBoundNativeOpenAiSlugsBySelector,
  desktopAllowlistSuppressedNativeSlugs,
  disabledNativeSlugs,
  nativeContextLimits,
  shouldIncludeAccountBoundNativeOpenAi,
  shouldIncludeNativeOpenAi,
  shouldUpgradeToUpstreamEntry,
} from "./metadata";
import { trustedAccountBoundNativeCatalogSlug } from "./account-models";
import { suppressedSyntheticMaxCatalogSlugs } from "./model-hints";
import { filterCodexCatalogVisibleModels, projectedSelections } from "./model-visibility";
import { comboCatalogDescriptions, enforceCatalogSlugUniqueness, exactComboCatalogSlugs } from "./aggregation";
import { visibleCodexAccountSelectors } from "./account-models";
import { ACCOUNT_GATED_NATIVE_OPENAI_MODELS, NATIVE_OPENAI_MODELS } from "./native-models";
import {
  CANONICAL_NATIVE_CATALOG_CONTENT_POLICY,
  buildCatalogEntriesFromObservedState,
  mergeCatalogEntriesFromObservedState,
  orderForSubagents,
} from "./build-entries";
import { finalizeAutoReviewModelOverride } from "./auto-review";
import { observedUltraFastModelsBySelector } from "./native-ultrafast";
import type { ReserveCatalogProjection } from "./reserve";

export function nativeCatalogSelection(
  config: Readonly<OcxConfig>,
  modelEntitlements: CodexModelEntitlementSnapshot,
  catalog: RawCatalog,
) {
  const template = captureNativeInheritanceTemplate(catalog, config.omitDisabledNativeModels === true);
  const bareEligibleAccountIds = providerCodexAccountMode(
    OPENAI_CODEX_PROVIDER_ID,
    config.providers[OPENAI_CODEX_PROVIDER_ID],
  ) === "direct" ? new Set([MAIN_CODEX_ACCOUNT_ID]) : undefined;
  const availableBareGatedNativeSlugs = availableAccountGatedNativeModels(
    modelEntitlements,
    bareEligibleAccountIds,
  );
  const availableAccountGatedNativeSlugs = availableAccountGatedNativeModels(modelEntitlements);
  const availableBareNativeSlugs = NATIVE_OPENAI_MODELS.filter(slug => (
    !ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(slug) || availableBareGatedNativeSlugs.has(slug)
  ));
  const availableAccountNativeSlugs = NATIVE_OPENAI_MODELS.filter(slug => (
    !ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(slug) || availableAccountGatedNativeSlugs.has(slug)
  ));
  const unavailableGatedNativeSlugs = new Set([...ACCOUNT_GATED_NATIVE_OPENAI_MODELS].filter(slug => (
    !availableBareGatedNativeSlugs.has(slug)
  )));
  const includeNativeOpenAi = shouldIncludeNativeOpenAi(config);
  const includeAccountBoundNativeOpenAi = shouldIncludeAccountBoundNativeOpenAi(config);
  const openaiContextCap = nativeContextLimits(config);
  const accountSelectors = includeAccountBoundNativeOpenAi
    ? visibleCodexAccountSelectors(config)
    : [];
  const accountTargets = new Map(codexAccountNamespaceEntries(config));
  return {
    template, bareEligibleAccountIds, availableBareGatedNativeSlugs, availableBareNativeSlugs, availableAccountNativeSlugs,
    unavailableGatedNativeSlugs, includeNativeOpenAi, includeAccountBoundNativeOpenAi,
    openaiContextCap, accountSelectors, accountTargets,
  };
}

function nativeAccountRows(
  config: Readonly<OcxConfig>,
  modelEntitlements: CodexModelEntitlementSnapshot,
  { accountSelectors, accountTargets }: ReturnType<typeof nativeCatalogSelection>,
  observedAccountNativeEntries: readonly RawEntry[],
) {
  const accountNativeSlugsBySelector = accountSelectors.length > 0
    ? new Map([...accountBoundNativeOpenAiSlugsBySelector(config, observedAccountNativeEntries)].map(([selector, slugs]) => {
      const target = accountTargets.get(selector);
      const accountId = target && isMainCodexAccountTarget(target) ? MAIN_CODEX_ACCOUNT_ID : target;
      return [selector, slugs.filter(slug => (
        !ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(slug)
        || (accountId !== undefined
          && codexModelEntitlementStateForAccount(modelEntitlements, accountId, slug) === "granted")
      ))] as const;
    }))
    : new Map<string, readonly string[]>();
  const accountNativeSlugs = accountSelectors.length > 0
    ? [...new Set([...accountNativeSlugsBySelector.values()].flatMap(slugs => [...slugs]))]
    : [];
  return { accountNativeSlugs, accountNativeSlugsBySelector };
}

interface CatalogProjection {
  config: Readonly<OcxConfig>;
  catalog: RawCatalog;
  catalogModels: RawEntry[];
  routedModels: CatalogModel[];
  modelEntitlements: CodexModelEntitlementSnapshot;
  selection: ReturnType<typeof nativeCatalogSelection>;
  observedAccountNativeEntries: readonly RawEntry[];
  reserve?: ReserveCatalogProjection;
  modelPickerOrderOverride?: readonly string[];
  multiAgentV2Enabled: boolean;
  degradedProviderNames: ReadonlySet<string>;
  warningPolicy: "emit" | "suppress";
  readBaseline(): { baseline: ReadonlyMap<string, number>; baselineCatalogModels: readonly RawEntry[] };
  clampSupport(models: RawEntry[]): void;
  buildEntries?: typeof buildCatalogEntriesFromObservedState;
}

export function projectObservedCatalog({
  config, catalog, catalogModels, routedModels, modelEntitlements, selection, observedAccountNativeEntries,
  reserve, modelPickerOrderOverride, multiAgentV2Enabled, degradedProviderNames, warningPolicy, readBaseline, clampSupport,
  buildEntries = buildCatalogEntriesFromObservedState,
}: CatalogProjection): number {
  const {
    template, availableBareGatedNativeSlugs, availableBareNativeSlugs, availableAccountNativeSlugs,
    unavailableGatedNativeSlugs, includeNativeOpenAi, openaiContextCap, accountSelectors, accountTargets,
  } = selection;
  const enabled = filterCodexCatalogVisibleModels(routedModels, config);
  const featured = config.subagentModels ?? [];
  const ordered = orderForSubagents(enabled, featured);
  const modelPickerOrder = modelPickerOrderOverride ?? config.modelPickerOrder ?? [];
  const multiAgentMode: MultiAgentMode = resolveMultiAgentMode(config);
  const exactComboSlugs = exactComboCatalogSlugs(config);
  const suppressedBareNativeSlugs = new Set([
    ...desktopAllowlistSuppressedNativeSlugs(config),
    ...unavailableGatedNativeSlugs,
  ]);
  // An omitted source still needs the same upgrade/normalization as a visible native.
  // Keep independent combo-alias and entitlement suppression authoritative.
  if (template && shouldUpgradeToUpstreamEntry(template)
    && (!ACCOUNT_GATED_NATIVE_OPENAI_MODELS.has(String(template.slug)) || availableBareGatedNativeSlugs.has(String(template.slug)))
    && !desktopAllowlistSuppressedNativeSlugs({ ...config, omitDisabledNativeModels: false }).has(String(template.slug))) {
    suppressedBareNativeSlugs.delete(String(template.slug));
  }
  const hasPhysicalComboProvider = Object.hasOwn(config.providers, COMBO_NAMESPACE);
  const wsEnabled = websocketsEnabled(config);
  const suppressedSyntheticMaxSlugs = suppressedSyntheticMaxCatalogSlugs(config, ordered, catalogModels);
  const { accountNativeSlugs, accountNativeSlugsBySelector } =
    nativeAccountRows(config, modelEntitlements, selection, observedAccountNativeEntries);
  const common = {
    featured, wsEnabled, multiAgentMode, exactComboSlugs, accountSelectors, suppressedBareNativeSlugs,
    multiAgentV2Enabled, openaiContextCap,
  };
  const routedEntries = buildEntries({
    ...common,
    template: template ? JSON.parse(JSON.stringify(template)) : null,
    gptSlugs: [],
    goModels: ordered,
    modelPickerOrder,
    disabledNativeAccountSlugs: new Set(),
    routedCatalogDefaults: resolveRoutedCatalogDefaults(config),
  });
  const { baseline, baselineCatalogModels } = readBaseline();
  const accountBoundEntries = accountSelectors.length === 0
    ? []
    : buildEntries({
      ...common,
      template: template ? JSON.parse(JSON.stringify(template)) : null,
      gptSlugs: availableAccountNativeSlugs,
      goModels: [],
      disabledNativeAccountSlugs: new Set([...disabledNativeSlugs(config)].filter(slug => suppressedBareNativeSlugs.has(slug))),
      keepNativeChatGptOnV1: config.keepNativeChatGptOnV1 === true,
      multiAgentModeByModel: resolveMultiAgentModeByModel(config),
      accountNativeSlugs,
      accountNativeSlugsBySelector,
      reserve,
    }).filter(entry => trustedAccountBoundNativeCatalogSlug(entry) !== undefined);
  const enabledProviders = Object.entries(config.providers).filter(([, provider]) => provider.disabled !== true);
  const gatheredProviderNames = new Set(enabledProviders.map(([name]) => name));
  const selectedModelsByProvider = projectedSelections(enabledProviders, routedModels);
  const mergedModels = mergeCatalogEntriesFromObservedState({
    ...common,
    ultraFastTier: ultraFastTierEnabled(config),
    observedUltraFastModelsBySelector: observedUltraFastModelsBySelector(config),
    configuredUltraFastSlugs: configuredUltraFastSlugs(ordered),
    retainedFlexPolicyBySlug: retainedFlexPolicyBySlug(config.providers ?? {}, catalogModels, ordered),
    modelPickerOrder,
    modelPickerOrderMode: config.modelPickerOrderMode,
    catalogModels,
    baselineCatalogModels,
    routedEntries,
    baseline,
    template,
    disabledModels: new Set(config.disabledModels ?? []),
    selectedModelsByProvider,
    gatheredProviderNames,
    pendingProviderNames: pendingModelSelectionProviders(config),
    degradedProviderNames,
    legacyCustomModelSlugs: legacyCustomModelCatalogSlugs(config),
    keepNativeChatGptOnV1: config.keepNativeChatGptOnV1 === true,
    multiAgentModeByModel: resolveMultiAgentModeByModel(config),
    comboDescriptions: comboCatalogDescriptions(config),
    hasPhysicalComboProvider,
    includeNativeOpenAi,
    accountBoundEntries,
    suppressedSyntheticMaxSlugs,
    nativeDisplayNames: config.providers[OPENAI_CODEX_PROVIDER_ID]?.modelDisplayNames,
    nativeMultiAgentDefaults: nativeMultiAgentDefaults(baselineCatalogModels),
    policy: {
      ...CANONICAL_NATIVE_CATALOG_CONTENT_POLICY,
      nativeBackfillSlugs: availableBareNativeSlugs,
      warningPolicy,
    },
  });
  applyNativeRosterMetadata(mergedModels, modelEntitlements, accountTargets, openaiContextCap, catalogModels);
  clampSupport(mergedModels);
  finalizeAutoReviewModelOverride(mergedModels, catalogModels, config);
  advanceNativeInheritanceTemplate(catalog, mergedModels, shouldUpgradeToUpstreamEntry);
  applyAutoSpeed(mergedModels, config);
  catalog.models = enforceCatalogSlugUniqueness(omitDisabledNativeCatalogEntries(mergedModels, config), warningPolicy === "emit");
  return routedEntries.length + accountBoundEntries.length;
}
