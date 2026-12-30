import type { OcxConfig } from "../../types";
import type { RoutedModelProjection } from "./custom-projection";
import { providerContextCap } from "../../providers/context-cap";
import { OPENAI_CODEX_PROVIDER_ID } from "../../providers/openai-tiers";
import { targetKey } from "../../combos";
import type { NormalizedComboConfig } from "../../combos/types";
import { CODEX_CUSTOM_MODEL_CATALOG_KIND } from "./parsing";
import type { CatalogModel } from "./parsing";
import {
  disabledNativeSlugs,
  hasComboTargets,
  NATIVE_GPT56_MAX_INPUT_TOKENS,
  nativeContextLimits,
  nativeDefaultReasoningEffort,
  nativeInputModalities,
  nativeOpenAiAutoCompactTokenLimit,
  nativeOpenAiContextWindow,
  nativeOpenAiMaxInputTokens,
  nativeOpenAiMaxOutputTokens,
  nativeOpenAiSlugs,
  nativeParallelToolCalls,
  nativeReasoningEfforts,
} from "./metadata";
import { deriveComboCatalogModel, warnUncataloguedComboOnce } from "./aggregation";
import type { ComboCatalogOmission } from "./aggregation";
import { comboMemberSpeed, resolveComboCatalogMember } from "./combo-member";
import { resolveComboTargetProvider } from "../../combos/target-provider";
import { comboHasSpeedPolicy } from "../../combos/speed";

type Combo = { id: string; combo: NormalizedComboConfig };

function comboMembers(
  config: OcxConfig,
  all: CatalogModel[],
  combos: Combo[],
  skipCodexRuntimeProbe?: boolean,
) {
  const memberByKey = new Map(all.map(model => [`${model.provider}/${model.id}`, model]));
  if (hasComboTargets(config)) {
    const disabled = disabledNativeSlugs(config);
    const openaiContextCap = nativeContextLimits(config);
    const requiredNativeComboTargets = new Set(combos.flatMap(({ combo }) =>
      combo.targets.flatMap(target => (
        resolveComboTargetProvider(config, target).providerName === OPENAI_CODEX_PROVIDER_ID ? [target.model] : []
      ))
    ));
    for (const slug of nativeOpenAiSlugs({ allowCodexRuntimeProbe: skipCodexRuntimeProbe !== true })) {
      // A bare native disable key hides the native row, not a combo that targets it.
      // Keep synthetic native metadata available to those combos.
      if (disabled.has(slug) && !requiredNativeComboTargets.has(slug)) continue;
      const contextWindow = nativeOpenAiContextWindow(slug, openaiContextCap);
      if (contextWindow === undefined) continue;
      const synthetic: CatalogModel = {
        provider: "openai",
        id: slug,
        owned_by: "openai",
        contextWindow,
        // Input limit, not the total window. These coincide for native GPT-5.6 today (the
        // advertised 922,000 window is already capped at its measured ceiling), but the two
        // stay separate fields because routed/API rows of the same family run a wider window.
        // Falls back to the window for slugs with no separate ceiling.
        maxInputTokens: Math.min(nativeOpenAiMaxInputTokens(slug, openaiContextCap) ?? contextWindow, contextWindow),
        ...(nativeOpenAiMaxOutputTokens(slug) !== undefined
          ? { maxOutputTokens: nativeOpenAiMaxOutputTokens(slug) }
          : {}),
        autoCompactTokenLimit: nativeOpenAiAutoCompactTokenLimit(slug, openaiContextCap),
        inputModalities: nativeInputModalities(slug),
        reasoningEfforts: nativeReasoningEfforts(slug),
        ...(nativeParallelToolCalls(slug) ? { parallelToolCalls: true } : {}),
      };
      const key = `openai/${slug}`;
      // Only inject when not already present from a routed provider (an API-key
      // "openai" provider could shadow the native one).
      if (!memberByKey.has(key)) memberByKey.set(key, synthetic);
    }
  }
  for (const custom of config.customModels ?? []) {
    const key = `${custom.provider}/${custom.modelId}`;
    const inherited = memberByKey.get(key) ?? {
      provider: custom.provider,
      id: custom.modelId,
      owned_by: custom.provider,
    };
    memberByKey.set(key, {
      ...inherited,
      catalogKind: CODEX_CUSTOM_MODEL_CATALOG_KIND,
      ...(typeof custom.contextWindow === "number" && custom.contextWindow > 0
        ? { contextWindow: custom.contextWindow, contextWindowInference: undefined }
        : {}),
      ...(Array.isArray(custom.inputModalities)
        ? { inputModalities: [...custom.inputModalities] }
        : {}),
      ...(Array.isArray(custom.reasoningEfforts)
        ? { reasoningEfforts: [...custom.reasoningEfforts] }
        : {}),
      ...(custom.codexToolMode !== undefined ? { codexToolMode: custom.codexToolMode } : {}),
    });
  }
  return memberByKey;
}

function nativeFallback(config: OcxConfig, combo: NormalizedComboConfig) {
  const comboNativeLimits = nativeContextLimits(config);
  const nativeContextWindow = combo.nativeAlias && combo.alias
    ? nativeOpenAiContextWindow(combo.alias, comboNativeLimits)
    : undefined;
  const nativeAliasMaxInput = combo.nativeAlias && combo.alias
    ? (combo.alias.startsWith("gpt-5.6-") || combo.alias.includes("daybreak")
      ? NATIVE_GPT56_MAX_INPUT_TOKENS
      : nativeOpenAiMaxInputTokens(combo.alias, comboNativeLimits) ?? nativeOpenAiContextWindow(combo.alias, comboNativeLimits))
    : undefined;
  const nativeAliasAutoCompact = combo.nativeAlias && combo.alias
    ? nativeOpenAiAutoCompactTokenLimit(combo.alias, comboNativeLimits)
    : undefined;
  return combo.nativeAlias && combo.alias && nativeContextWindow !== undefined
    ? {
      contextWindow: nativeContextWindow,
      ...(nativeAliasMaxInput !== undefined ? { maxInputTokens: nativeAliasMaxInput } : {}),
      ...(nativeOpenAiMaxOutputTokens(combo.alias) !== undefined
        ? { maxOutputTokens: nativeOpenAiMaxOutputTokens(combo.alias) }
        : {}),
      ...(nativeAliasAutoCompact !== undefined ? { autoCompactTokenLimit: nativeAliasAutoCompact } : {}),
      inputModalities: nativeInputModalities(combo.alias),
      reasoningEfforts: nativeReasoningEfforts(combo.alias),
    }
    : undefined;
}

export function appendComboModels(
  all: CatalogModel[],
  combos: Combo[],
  comboSpeeds: ReadonlyMap<string, ReturnType<typeof comboMemberSpeed>>,
  localOmissions: ComboCatalogOmission[],
  { config, enrichedByName, metadataModelIdCaseFoldByProvider, metadataConfigDirByProvider, visionSidecarEnabled }: RoutedModelProjection,
  skipCodexRuntimeProbe?: boolean,
) {
  const memberByKey = comboMembers(config, all, combos, skipCodexRuntimeProbe);
  for (const { id, combo } of combos) {
    const nativeAliasFallback = nativeFallback(config, combo);
    const hasSpeedPolicy = comboHasSpeedPolicy(combo.targets);
    const members = combo.targets
      .map(target => {
        const resolved = resolveComboTargetProvider(config, target);
        const lookup = resolved.namespaced ? { ...target, provider: resolved.providerName } : target;
        const member = resolveComboCatalogMember(
          lookup,
          memberByKey,
          enrichedByName,
          providerContextCap(config, lookup.provider),
          nativeAliasFallback,
          metadataModelIdCaseFoldByProvider.get(lookup.provider),
          metadataConfigDirByProvider.get(lookup.provider),
          visionSidecarEnabled,
        );
        return member && resolved.namespaced ? { ...member, provider: target.provider } : member;
      })
      .filter((member): member is CatalogModel => member !== undefined)
      .map(member => {
        const speed = comboSpeeds.get(targetKey({ provider: member.provider, model: member.id }));
        const allowed = speed && !(hasSpeedPolicy && speed.changedProvider);
        return {
          ...member,
          supportsServiceTier: allowed ? speed.supportsServiceTier : false,
          supportsUltraFastTier: allowed ? speed.supportsUltraFastTier : false,
        };
      });
    const derived = deriveComboCatalogModel(id, combo, members);
    if (derived) {
      const nativeDefault = combo.nativeAlias && combo.alias
        ? nativeDefaultReasoningEffort(combo.alias)
        : undefined;
      if (combo.defaultEffort === null
        && nativeDefault
        && derived.reasoningEfforts?.includes(nativeDefault)) {
        derived.defaultReasoningEffort = nativeDefault;
      }
      all.push(derived);
    }
    else warnUncataloguedComboOnce(id, combo, members, localOmissions);
  }
}
