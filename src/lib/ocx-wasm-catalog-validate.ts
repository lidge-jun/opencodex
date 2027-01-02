import { isPlainObject } from "./ocx-wasm-contract";

const MULTI_AGENT_MODES = new Set(["default", "v1", "v2", "v2-plaintext"]);
const MULTI_AGENT_MODEL_MODES = new Set(["v1", "v2", "v2-plaintext"]);
const PICKER_PRESETS = new Set(["alphabetical", "provider", "most-used"]);
const SPAWN_SURFACES = new Set(["v1", "v2"]);
const VISIBILITY_MODES = new Set(["include", "exclude"]);
const UNSUPPORTED_NATIVE_POLICIES = new Set(["preserve", "drop"]);

function fail(msg: string): never {
  throw new Error(msg);
}

function checkAllowedKeys(obj: Record<string, unknown>, allowed: readonly string[], label: string): void {
  const set = new Set(allowed);
  for (const key of Object.keys(obj)) {
    if (!set.has(key)) fail(`${label}: unknown field "${key}"`);
  }
}

function isSafeNonNegInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
}

function isSafeInt(v: unknown): v is number {
  return typeof v === "number" && Number.isSafeInteger(v);
}

function checkString(v: unknown, label: string): void {
  if (typeof v !== "string") fail(`${label} must be a string`);
}

function checkOptString(v: unknown, label: string): void {
  if (v !== undefined && v !== null && typeof v !== "string") fail(`${label} must be a string`);
}

function checkOptBool(v: unknown, label: string): void {
  if (v !== undefined && typeof v !== "boolean") fail(`${label} must be a boolean`);
}

function checkNullableBool(v: unknown, label: string): void {
  if (v !== undefined && v !== null && typeof v !== "boolean") fail(`${label} must be a boolean`);
}

function checkOptU64(v: unknown, label: string): void {
  if (v !== undefined && v !== null && !isSafeNonNegInt(v)) fail(`${label} must be a non-negative integer`);
}

function checkStringArray(v: unknown, label: string): void {
  if (!Array.isArray(v) || !v.every(item => typeof item === "string")) fail(`${label} must be string[]`);
}

function checkOptStringArray(v: unknown, label: string): void {
  if (v !== undefined) checkStringArray(v, label);
}

function checkNullableStringArray(v: unknown, label: string): void {
  if (v !== undefined && v !== null) checkStringArray(v, label);
}

function checkEntryArray(v: unknown, label: string): void {
  if (!Array.isArray(v) || !v.every(isPlainObject)) fail(`${label} must be object[]`);
}

function checkOptEntryArray(v: unknown, label: string): void {
  if (v !== undefined) checkEntryArray(v, label);
}

function checkNullableEntryArray(v: unknown, label: string): void {
  if (v !== undefined && v !== null) checkEntryArray(v, label);
}

function checkOptEnum(v: unknown, allowed: ReadonlySet<string>, label: string, nullable = false): void {
  if (v === undefined || (nullable && v === null)) return;
  if (typeof v !== "string" || !allowed.has(v)) fail(`${label} has invalid enum value`);
}

function checkOptStringRecord(v: unknown, label: string, nullable = false): void {
  if (v === undefined || (nullable && v === null)) return;
  if (!isPlainObject(v)) fail(`${label} must be an object`);
  for (const val of Object.values(v)) checkString(val, label);
}

function checkOptStringArrayRecord(v: unknown, label: string): void {
  if (v === undefined) return;
  if (!isPlainObject(v)) fail(`${label} must be an object`);
  for (const val of Object.values(v)) checkStringArray(val, label);
}

function checkOptBoolRecord(v: unknown, label: string): void {
  if (v === undefined) return;
  if (!isPlainObject(v)) fail(`${label} must be an object`);
  for (const val of Object.values(v)) {
    if (typeof val !== "boolean") fail(`${label} values must be booleans`);
  }
}

function checkOptU64Record(v: unknown, label: string): void {
  if (v === undefined) return;
  if (!isPlainObject(v)) fail(`${label} must be an object`);
  for (const val of Object.values(v)) {
    if (!isSafeNonNegInt(val)) fail(`${label} values must be non-negative integers`);
  }
}

function checkOptEnumRecord(v: unknown, allowed: ReadonlySet<string>, label: string): void {
  if (v === undefined) return;
  if (!isPlainObject(v)) fail(`${label} must be an object`);
  for (const val of Object.values(v)) {
    if (typeof val !== "string" || !allowed.has(val)) fail(`${label} values must be valid enum strings`);
  }
}

function validateCatalogEnv(v: unknown): void {
  if (v === undefined) return;
  if (!isPlainObject(v)) fail("env must be an object");
  checkAllowedKeys(v, ["configuredNativeModels", "discoveredNativeRows"], "env");
  checkOptStringArray(v.configuredNativeModels, "env.configuredNativeModels");
  checkOptEntryArray(v.discoveredNativeRows, "env.discoveredNativeRows");
}

function validateNativeContextLimits(v: unknown, label = "limits"): void {
  if (v === undefined || v === null) return;
  if (!isPlainObject(v)) fail(`${label} must be an object`);
  checkAllowedKeys(v, ["cap", "providerWindow", "modelWindows", "modelAutoCompactTokenLimits"], label);
  checkOptU64(v.cap, `${label}.cap`);
  checkOptU64(v.providerWindow, `${label}.providerWindow`);
  checkOptU64Record(v.modelWindows, `${label}.modelWindows`);
  checkOptU64Record(v.modelAutoCompactTokenLimits, `${label}.modelAutoCompactTokenLimits`);
}

function validateRoutedDefaults(v: unknown, label: string): void {
  if (v === undefined || v === null) return;
  if (!isPlainObject(v)) fail(`${label} must be an object`);
  checkAllowedKeys(
    v,
    ["includeSkillsUsageInstructions", "includeAppsUsageInstructions", "includePluginUsageInstructions", "defaultVerbosity"],
    label,
  );
  checkNullableBool(v.includeSkillsUsageInstructions, `${label}.includeSkillsUsageInstructions`);
  checkNullableBool(v.includeAppsUsageInstructions, `${label}.includeAppsUsageInstructions`);
  checkNullableBool(v.includePluginUsageInstructions, `${label}.includePluginUsageInstructions`);
  checkOptString(v.defaultVerbosity, `${label}.defaultVerbosity`);
}

function validateNativePrioritySource(v: unknown, label = "source"): void {
  if (v === undefined || v === null) return;
  if (!isPlainObject(v)) fail(`${label} must be an object`);
  checkAllowedKeys(v, ["baseline", "retainedBySlug"], label);
  if (v.baseline !== undefined && !isPlainObject(v.baseline)) fail(`${label}.baseline must be an object`);
  if (v.retainedBySlug !== undefined && !isPlainObject(v.retainedBySlug)) fail(`${label}.retainedBySlug must be an object`);
}

function validateCatalogModel(v: unknown, label = "model"): void {
  if (!isPlainObject(v)) fail(`${label} must be an object`);
  checkString(v.id, `${label}.id`);
  checkString(v.provider, `${label}.provider`);
  checkOptString(v.providerAlias, `${label}.providerAlias`);
  checkOptString(v.alias, `${label}.alias`);
  checkNullableBool(v.nativeAlias, `${label}.nativeAlias`);
  checkOptString(v.displayName, `${label}.displayName`);
  checkOptString(v.description, `${label}.description`);
  checkOptString(v.owned_by, `${label}.owned_by`);
  checkNullableStringArray(v.reasoningEfforts, `${label}.reasoningEfforts`);
  checkNullableBool(v.configuredPersistentReasoning, `${label}.configuredPersistentReasoning`);
  checkNullableBool(v.supportsReasoning, `${label}.supportsReasoning`);
  checkNullableBool(v.supportsThinkingToggle, `${label}.supportsThinkingToggle`);
  checkNullableBool(v.supportsReasoningEffort, `${label}.supportsReasoningEffort`);
  checkNullableBool(v.defaultThinkingEnabled, `${label}.defaultThinkingEnabled`);
  checkNullableBool(v.suppressSyntheticMax, `${label}.suppressSyntheticMax`);
  checkOptString(v.defaultReasoningEffort, `${label}.defaultReasoningEffort`);
  checkOptU64(v.contextWindow, `${label}.contextWindow`);
  checkOptU64(v.maxInputTokens, `${label}.maxInputTokens`);
  checkOptU64(v.maxOutputTokens, `${label}.maxOutputTokens`);
  checkOptU64(v.autoCompactTokenLimit, `${label}.autoCompactTokenLimit`);
  checkOptU64(v.contextCap, `${label}.contextCap`);
  checkNullableBool(v.contextCapped, `${label}.contextCapped`);
  checkNullableStringArray(v.inputModalities, `${label}.inputModalities`);
  checkNullableBool(v.parallelToolCalls, `${label}.parallelToolCalls`);
  checkOptString(v.webSearchToolType, `${label}.webSearchToolType`);
  checkNullableBool(v.codexForwardNativeCapabilityAlias, `${label}.codexForwardNativeCapabilityAlias`);
  checkNullableBool(v.supportsVerbosity, `${label}.supportsVerbosity`);
  checkNullableBool(v.supportsServiceTier, `${label}.supportsServiceTier`);
  checkNullableBool(v.supportsUltraFastTier, `${label}.supportsUltraFastTier`);
  checkNullableBool(v.supportsFlexTier, `${label}.supportsFlexTier`);
  checkOptString(v.fastTierDescription, `${label}.fastTierDescription`);
  checkNullableBool(v.supportsReasoningSummaries, `${label}.supportsReasoningSummaries`);
  checkOptString(v.codexToolMode, `${label}.codexToolMode`);
  checkNullableStringArray(v.capabilities, `${label}.capabilities`);
  checkOptString(v.quotaInactiveReason, `${label}.quotaInactiveReason`);
  checkOptString(v.pricingStatus, `${label}.pricingStatus`);
  checkOptString(v.catalogKind, `${label}.catalogKind`);
  checkNullableBool(v.custom, `${label}.custom`);
  if (v.contextWindowInference !== undefined && v.contextWindowInference !== null) {
    if (!isPlainObject(v.contextWindowInference)) fail(`${label}.contextWindowInference must be an object`);
    checkAllowedKeys(v.contextWindowInference, ["source", "contextWindow", "matchedId"], `${label}.contextWindowInference`);
    checkString(v.contextWindowInference.source, `${label}.contextWindowInference.source`);
    if (!isSafeNonNegInt(v.contextWindowInference.contextWindow)) {
      fail(`${label}.contextWindowInference.contextWindow must be a non-negative integer`);
    }
    checkOptString(v.contextWindowInference.matchedId, `${label}.contextWindowInference.matchedId`);
  }
  if (v.antigravityEffortWireModelIds !== undefined && v.antigravityEffortWireModelIds !== null) {
    if (!isPlainObject(v.antigravityEffortWireModelIds)) fail(`${label}.antigravityEffortWireModelIds must be an object`);
    checkAllowedKeys(v.antigravityEffortWireModelIds, ["low", "medium", "high", "xhigh"], `${label}.antigravityEffortWireModelIds`);
    checkOptString(v.antigravityEffortWireModelIds.low, `${label}.antigravityEffortWireModelIds.low`);
    checkOptString(v.antigravityEffortWireModelIds.medium, `${label}.antigravityEffortWireModelIds.medium`);
    checkOptString(v.antigravityEffortWireModelIds.high, `${label}.antigravityEffortWireModelIds.high`);
    checkOptString(v.antigravityEffortWireModelIds.xhigh, `${label}.antigravityEffortWireModelIds.xhigh`);
  }
}

function validateCatalogModelArray(v: unknown, label: string): void {
  if (!Array.isArray(v)) fail(`${label} must be an array`);
  for (const item of v) validateCatalogModel(item, label);
}

function validateVisibilityConfig(v: unknown): void {
  if (!isPlainObject(v)) fail("config must be an object");
  checkAllowedKeys(v, ["disabledModels", "providers", "modelDiscovery", "codexModelVisibility"], "config");
  checkOptStringArray(v.disabledModels, "config.disabledModels");
  if (v.providers !== undefined) {
    if (!isPlainObject(v.providers)) fail("config.providers must be an object");
    for (const [name, p] of Object.entries(v.providers)) {
      if (!isPlainObject(p)) fail(`config.providers.${name} must be an object`);
      checkAllowedKeys(
        p,
        ["disabled", "selectedModels", "initialModelSelection", "retainModels", "embeddingModels"],
        `config.providers.${name}`,
      );
      checkNullableBool(p.disabled, `config.providers.${name}.disabled`);
      checkNullableStringArray(p.selectedModels, `config.providers.${name}.selectedModels`);
      checkNullableStringArray(p.retainModels, `config.providers.${name}.retainModels`);
      checkNullableStringArray(p.embeddingModels, `config.providers.${name}.embeddingModels`);
      if (p.initialModelSelection !== undefined && p.initialModelSelection !== null) {
        if (!isPlainObject(p.initialModelSelection)) fail(`config.providers.${name}.initialModelSelection must be an object`);
        checkAllowedKeys(
          p.initialModelSelection,
          ["version", "registrationId", "status", "modelCount"],
          `config.providers.${name}.initialModelSelection`,
        );
        if (!isSafeNonNegInt(p.initialModelSelection.version)) {
          fail(`config.providers.${name}.initialModelSelection.version must be a non-negative integer`);
        }
        checkString(p.initialModelSelection.registrationId, `config.providers.${name}.initialModelSelection.registrationId`);
        checkString(p.initialModelSelection.status, `config.providers.${name}.initialModelSelection.status`);
        checkOptU64(p.initialModelSelection.modelCount, `config.providers.${name}.initialModelSelection.modelCount`);
      }
    }
  }
  if (v.modelDiscovery !== undefined && v.modelDiscovery !== null) {
    if (!isPlainObject(v.modelDiscovery)) fail("config.modelDiscovery must be an object");
    checkAllowedKeys(v.modelDiscovery, ["knownModels"], "config.modelDiscovery");
    if (v.modelDiscovery.knownModels !== undefined) {
      if (!isPlainObject(v.modelDiscovery.knownModels)) fail("config.modelDiscovery.knownModels must be an object");
      for (const [name, km] of Object.entries(v.modelDiscovery.knownModels)) {
        if (!isPlainObject(km)) fail(`config.modelDiscovery.knownModels.${name} must be an object`);
        checkAllowedKeys(km, ["ids", "removed"], `config.modelDiscovery.knownModels.${name}`);
        checkOptStringArray(km.ids, `config.modelDiscovery.knownModels.${name}.ids`);
        checkOptStringArray(km.removed, `config.modelDiscovery.knownModels.${name}.removed`);
      }
    }
  }
  if (v.codexModelVisibility !== undefined && v.codexModelVisibility !== null) {
    if (!isPlainObject(v.codexModelVisibility)) fail("config.codexModelVisibility must be an object");
    checkAllowedKeys(v.codexModelVisibility, ["mode", "routes"], "config.codexModelVisibility");
    if (typeof v.codexModelVisibility.mode !== "string" || !VISIBILITY_MODES.has(v.codexModelVisibility.mode)) {
      fail("config.codexModelVisibility.mode must be include or exclude");
    }
    checkStringArray(v.codexModelVisibility.routes, "config.codexModelVisibility.routes");
  }
}

export function validateDeriveEntryRequest(raw: Record<string, unknown>): void {
  checkAllowedKeys(
    raw,
    ["template", "slug", "desc", "priority", "model", "exactComboSlugs", "contextCap", "routedDefaults", "ultraFastTierOptIn", "env"],
    "catalog_derive_entry",
  );
  if (raw.template !== undefined && raw.template !== null && !isPlainObject(raw.template)) fail("template must be an object");
  checkString(raw.slug, "slug");
  checkString(raw.desc, "desc");
  if (!isSafeInt(raw.priority)) fail("priority must be an integer");
  if (raw.model !== undefined && raw.model !== null) validateCatalogModel(raw.model, "model");
  checkOptStringArray(raw.exactComboSlugs, "exactComboSlugs");
  validateNativeContextLimits(raw.contextCap, "contextCap");
  validateRoutedDefaults(raw.routedDefaults, "routedDefaults");
  checkOptBool(raw.ultraFastTierOptIn, "ultraFastTierOptIn");
  validateCatalogEnv(raw.env);
}

export function validateBuildEntriesRequest(raw: Record<string, unknown>): void {
  checkAllowedKeys(
    raw,
    [
      "template", "gptSlugs", "goModels", "featured", "modelPickerOrder", "modelPickerOrderMode",
      "wsEnabled", "multiAgentMode", "exactComboSlugs", "accountSelectors", "suppressedBareNativeSlugs",
      "disabledNativeAccountSlugs", "multiAgentV2Enabled", "keepNativeChatGptOnV1", "multiAgentModeByModel",
      "openaiContextCap", "accountNativeSlugs", "accountNativeSlugsBySelector", "reserve", "nativeSource",
      "routedCatalogDefaults", "ultraFastTierOptIn", "applyLivePostPasses", "env",
    ],
    "catalog_build_entries",
  );
  if (raw.template !== undefined && raw.template !== null && !isPlainObject(raw.template)) fail("template must be an object");
  checkOptStringArray(raw.gptSlugs, "gptSlugs");
  if (raw.goModels !== undefined) validateCatalogModelArray(raw.goModels, "goModels");
  checkOptStringArray(raw.featured, "featured");
  checkOptStringArray(raw.modelPickerOrder, "modelPickerOrder");
  checkOptEnum(raw.modelPickerOrderMode, PICKER_PRESETS, "modelPickerOrderMode", true);
  checkOptBool(raw.wsEnabled, "wsEnabled");
  checkOptEnum(raw.multiAgentMode, MULTI_AGENT_MODES, "multiAgentMode");
  checkOptStringArray(raw.exactComboSlugs, "exactComboSlugs");
  checkOptStringArray(raw.accountSelectors, "accountSelectors");
  checkOptStringArray(raw.suppressedBareNativeSlugs, "suppressedBareNativeSlugs");
  checkOptStringArray(raw.disabledNativeAccountSlugs, "disabledNativeAccountSlugs");
  checkOptBool(raw.multiAgentV2Enabled, "multiAgentV2Enabled");
  checkOptBool(raw.keepNativeChatGptOnV1, "keepNativeChatGptOnV1");
  checkOptEnumRecord(raw.multiAgentModeByModel, MULTI_AGENT_MODEL_MODES, "multiAgentModeByModel");
  validateNativeContextLimits(raw.openaiContextCap, "openaiContextCap");
  checkNullableStringArray(raw.accountNativeSlugs, "accountNativeSlugs");
  checkOptStringArrayRecord(raw.accountNativeSlugsBySelector, "accountNativeSlugsBySelector");
  if (raw.reserve !== undefined && raw.reserve !== null) {
    if (!isPlainObject(raw.reserve)) fail("reserve must be an object");
    checkAllowedKeys(raw.reserve, ["source", "mainSelectors"], "reserve");
    if (!isPlainObject(raw.reserve.source)) fail("reserve.source must be an object");
    checkStringArray(raw.reserve.mainSelectors, "reserve.mainSelectors");
  }
  validateNativePrioritySource(raw.nativeSource, "nativeSource");
  validateRoutedDefaults(raw.routedCatalogDefaults, "routedCatalogDefaults");
  checkOptBool(raw.ultraFastTierOptIn, "ultraFastTierOptIn");
  checkOptBool(raw.applyLivePostPasses, "applyLivePostPasses");
  validateCatalogEnv(raw.env);
}

export function validateMergeEntriesRequest(raw: Record<string, unknown>): void {
  checkAllowedKeys(
    raw,
    [
      "ultraFastTier", "observedUltraFastModelsBySelector", "configuredUltraFastSlugs", "retainedFlexPolicyBySlug",
      "catalogModels", "baselineCatalogModels", "routedEntries", "baseline", "featured", "modelPickerOrder",
      "modelPickerOrderMode", "accountSelectors", "wsEnabled", "template", "disabledModels",
      "selectedModelsByProvider", "gatheredProviderNames", "pendingProviderNames", "degradedProviderNames",
      "legacyCustomModelSlugs", "multiAgentMode", "multiAgentV2Enabled", "keepNativeChatGptOnV1",
      "multiAgentModeByModel", "exactComboSlugs", "comboDescriptions", "hasPhysicalComboProvider",
      "includeNativeOpenai", "accountBoundEntries", "suppressedBareNativeSlugs", "suppressedSyntheticMaxSlugs",
      "policy", "openaiContextCap", "nativeDisplayNames", "nativeMultiAgentDefaults", "env",
    ],
    "catalog_merge_entries",
  );
  checkOptBool(raw.ultraFastTier, "ultraFastTier");
  checkOptStringArrayRecord(raw.observedUltraFastModelsBySelector, "observedUltraFastModelsBySelector");
  checkOptStringArray(raw.configuredUltraFastSlugs, "configuredUltraFastSlugs");
  checkOptBoolRecord(raw.retainedFlexPolicyBySlug, "retainedFlexPolicyBySlug");
  checkOptEntryArray(raw.catalogModels, "catalogModels");
  checkOptEntryArray(raw.baselineCatalogModels, "baselineCatalogModels");
  checkOptEntryArray(raw.routedEntries, "routedEntries");
  if (raw.baseline !== undefined && !isPlainObject(raw.baseline)) fail("baseline must be an object");
  checkOptStringArray(raw.featured, "featured");
  checkOptStringArray(raw.modelPickerOrder, "modelPickerOrder");
  checkOptEnum(raw.modelPickerOrderMode, PICKER_PRESETS, "modelPickerOrderMode", true);
  checkOptStringArray(raw.accountSelectors, "accountSelectors");
  checkOptBool(raw.wsEnabled, "wsEnabled");
  if (raw.template !== undefined && raw.template !== null && !isPlainObject(raw.template)) fail("template must be an object");
  checkOptStringArray(raw.disabledModels, "disabledModels");
  checkOptStringArrayRecord(raw.selectedModelsByProvider, "selectedModelsByProvider");
  checkOptStringArray(raw.gatheredProviderNames, "gatheredProviderNames");
  checkOptStringArray(raw.pendingProviderNames, "pendingProviderNames");
  checkOptStringArray(raw.degradedProviderNames, "degradedProviderNames");
  checkOptStringArray(raw.legacyCustomModelSlugs, "legacyCustomModelSlugs");
  checkOptEnum(raw.multiAgentMode, MULTI_AGENT_MODES, "multiAgentMode");
  checkOptBool(raw.multiAgentV2Enabled, "multiAgentV2Enabled");
  checkOptBool(raw.keepNativeChatGptOnV1, "keepNativeChatGptOnV1");
  checkOptEnumRecord(raw.multiAgentModeByModel, MULTI_AGENT_MODEL_MODES, "multiAgentModeByModel");
  checkOptStringArray(raw.exactComboSlugs, "exactComboSlugs");
  checkOptStringRecord(raw.comboDescriptions, "comboDescriptions", true);
  checkOptBool(raw.hasPhysicalComboProvider, "hasPhysicalComboProvider");
  checkOptBool(raw.includeNativeOpenai, "includeNativeOpenai");
  checkOptEntryArray(raw.accountBoundEntries, "accountBoundEntries");
  checkOptStringArray(raw.suppressedBareNativeSlugs, "suppressedBareNativeSlugs");
  checkOptStringArray(raw.suppressedSyntheticMaxSlugs, "suppressedSyntheticMaxSlugs");
  if (raw.policy !== undefined) {
    if (!isPlainObject(raw.policy)) fail("policy must be an object");
    checkAllowedKeys(raw.policy, ["nativeBackfillSlugs", "unsupportedNativeEntries"], "policy");
    checkOptStringArray(raw.policy.nativeBackfillSlugs, "policy.nativeBackfillSlugs");
    checkOptEnum(raw.policy.unsupportedNativeEntries, UNSUPPORTED_NATIVE_POLICIES, "policy.unsupportedNativeEntries");
  }
  validateNativeContextLimits(raw.openaiContextCap, "openaiContextCap");
  checkOptStringRecord(raw.nativeDisplayNames, "nativeDisplayNames");
  if (raw.nativeMultiAgentDefaults !== undefined && raw.nativeMultiAgentDefaults !== null) {
    if (!isPlainObject(raw.nativeMultiAgentDefaults)) fail("nativeMultiAgentDefaults must be an object");
    for (const val of Object.values(raw.nativeMultiAgentDefaults)) checkOptString(val, "nativeMultiAgentDefaults");
  }
  validateCatalogEnv(raw.env);
}

export function validateEffortRequest(raw: Record<string, unknown>): void {
  if (raw.action === "native_effort_clamp") {
    checkAllowedKeys(raw, ["action", "slug", "effort", "env"], "native_effort_clamp");
    checkString(raw.slug, "slug");
    checkOptString(raw.effort, "effort");
    validateCatalogEnv(raw.env);
    return;
  }
  if (raw.action === "clamp_catalog") {
    checkAllowedKeys(raw, ["action", "models", "observedCatalogModels", "supportedEfforts", "version", "env"], "clamp_catalog");
    checkEntryArray(raw.models, "models");
    checkNullableEntryArray(raw.observedCatalogModels, "observedCatalogModels");
    checkNullableStringArray(raw.supportedEfforts, "supportedEfforts");
    checkOptString(raw.version, "version");
    validateCatalogEnv(raw.env);
    return;
  }
  if (raw.action === "check_compatibility") {
    checkAllowedKeys(raw, ["action", "models", "observedCatalogModels", "supportedEfforts", "version"], "check_compatibility");
    checkEntryArray(raw.models, "models");
    checkNullableEntryArray(raw.observedCatalogModels, "observedCatalogModels");
    checkNullableStringArray(raw.supportedEfforts, "supportedEfforts");
    checkOptString(raw.version, "version");
    return;
  }
  fail("unsupported catalog_resolve_effort action");
}

export function validateVisibilityRequest(raw: Record<string, unknown>): void {
  if (raw.action === "filter_catalog_visible") {
    checkAllowedKeys(raw, ["action", "models", "config", "codexClient"], "filter_catalog_visible");
    validateCatalogModelArray(raw.models, "models");
    validateVisibilityConfig(raw.config);
    checkOptBool(raw.codexClient, "codexClient");
    return;
  }
  if (raw.action === "apply_native_visibility") {
    checkAllowedKeys(raw, ["action", "entries", "disabledModels", "hideBareNative", "observedNativeSlugs", "env"], "apply_native_visibility");
    checkEntryArray(raw.entries, "entries");
    checkOptStringArray(raw.disabledModels, "disabledModels");
    checkOptBool(raw.hideBareNative, "hideBareNative");
    checkOptStringArray(raw.observedNativeSlugs, "observedNativeSlugs");
    validateCatalogEnv(raw.env);
    return;
  }
  if (raw.action === "is_dated_variant") {
    checkAllowedKeys(raw, ["action", "liveId", "configuredId"], "is_dated_variant");
    checkString(raw.liveId, "liveId");
    checkString(raw.configuredId, "configuredId");
    return;
  }
  if (raw.action === "should_expose_provider_model") {
    checkAllowedKeys(raw, ["action", "providerName", "modelId"], "should_expose_provider_model");
    checkString(raw.providerName, "providerName");
    checkString(raw.modelId, "modelId");
    return;
  }
  fail("unsupported catalog_filter_visibility action");
}

export function validatePriorityRequest(raw: Record<string, unknown>): void {
  if (raw.action === "apply_native_priority") {
    checkAllowedKeys(raw, ["action", "entry", "slug", "featured", "source", "env"], "apply_native_priority");
    if (!isPlainObject(raw.entry)) fail("entry must be an object");
    checkString(raw.slug, "slug");
    checkOptStringArray(raw.featured, "featured");
    validateNativePrioritySource(raw.source, "source");
    validateCatalogEnv(raw.env);
    return;
  }
  if (raw.action === "order_for_subagents") {
    checkAllowedKeys(raw, ["action", "models", "featured"], "order_for_subagents");
    validateCatalogModelArray(raw.models, "models");
    checkOptStringArray(raw.featured, "featured");
    return;
  }
  if (raw.action === "order_for_model_picker") {
    checkAllowedKeys(raw, ["action", "models", "order", "featured", "mode"], "order_for_model_picker");
    validateCatalogModelArray(raw.models, "models");
    checkOptStringArray(raw.order, "order");
    checkOptStringArray(raw.featured, "featured");
    checkOptEnum(raw.mode, PICKER_PRESETS, "mode", true);
    return;
  }
  if (raw.action === "effective_subagent_roster") {
    checkAllowedKeys(raw, ["action", "configuredModels", "surface", "entries", "env"], "effective_subagent_roster");
    checkStringArray(raw.configuredModels, "configuredModels");
    if (typeof raw.surface !== "string" || !SPAWN_SURFACES.has(raw.surface)) fail("surface must be v1 or v2");
    checkEntryArray(raw.entries, "entries");
    validateCatalogEnv(raw.env);
    return;
  }
  fail("unsupported catalog_order_priority action");
}

export function validateNativeMetadataRequest(raw: Record<string, unknown>): void {
  if (raw.action === "pinned_slugs") {
    checkAllowedKeys(raw, ["action"], "pinned_slugs");
    return;
  }
  if (raw.action === "upstream_entry") {
    checkAllowedKeys(raw, ["action", "slug", "env"], "upstream_entry");
    checkString(raw.slug, "slug");
    validateCatalogEnv(raw.env);
    return;
  }
  if (raw.action === "native_model_rows") {
    checkAllowedKeys(raw, ["action", "disabledModels", "shadowedNativeAliases", "availableGated", "limits", "env"], "native_model_rows");
    checkOptStringArray(raw.disabledModels, "disabledModels");
    checkOptStringArray(raw.shadowedNativeAliases, "shadowedNativeAliases");
    checkOptStringArray(raw.availableGated, "availableGated");
    validateNativeContextLimits(raw.limits, "limits");
    validateCatalogEnv(raw.env);
    return;
  }
  if (raw.action === "native_capabilities") {
    checkAllowedKeys(raw, ["action", "slug", "limits", "env"], "native_capabilities");
    checkString(raw.slug, "slug");
    validateNativeContextLimits(raw.limits, "limits");
    validateCatalogEnv(raw.env);
    return;
  }
  if (raw.action === "pricing_status") {
    checkAllowedKeys(raw, ["action", "item", "providerName"], "pricing_status");
    if (!isPlainObject(raw.item)) fail("pricing_status requires object item");
    checkOptString(raw.providerName, "providerName");
    return;
  }
  fail("unsupported catalog_native_metadata action");
}
