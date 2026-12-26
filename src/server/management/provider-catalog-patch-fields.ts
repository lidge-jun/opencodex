/**
 * Catalog and model-list fields on PATCH /api/providers.
 * Transport and header fields stay in provider-patch-fields.ts.
 */
import {
  canonicalAutoReviewModelKey,
  contextTierRecordConfigError,
  dropPatchedModelCapabilityProbes,
  mergeModelCapabilities,
  modelCapabilitiesConfigError,
} from "../../config/provider-validation";
import { DECLARABLE_HOSTED_TOOL_TYPES } from "../../responses/hosted-tool-policy";
import {
  nonBlankStringArrayConfigError,
  normalizeNonBlankStringArray,
} from "../../config";
import { modelAutoCompactTokenLimitsConfigError } from "../../providers/auto-compact-budget";
import type { OcxProviderConfig } from "../../types";
import { applyProviderPinFields } from "./provider-pin-fields";
import { applyOpenRouterRoutingPatchFields } from "./provider-openrouter-routing-patch";
import { applyThinkingDisplayPatchFields } from "./provider-thinking-display-patch";
import { isPlainRecord } from "./shared";

export function applyProviderCatalogPatchFields(
  name: string,
  provider: OcxProviderConfig,
  next: OcxProviderConfig,
  rawBody: Record<string, unknown>,
): { error: string } | { touched: boolean } {
  let touched = false;
  if (Object.hasOwn(rawBody, "contextWindow")) {
    const value = rawBody.contextWindow;
    if (value === null) {
      delete next.contextWindow;
    // `Number.isInteger(1e100)` is true, so an integer check alone admits a value that
    // serializes into the catalog as an enormous number and can make Codex reject the whole
    // file. Safe-integer is the real bound for something that ends up in a JSON int field.
    } else if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
      next.contextWindow = value;
    } else {
      return { error: "contextWindow must be a positive safe integer or null" };
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "modelCapabilities")) {
    const error = modelCapabilitiesConfigError(rawBody.modelCapabilities, true);
    if (error) return { error };
    const capabilities = mergeModelCapabilities(next.modelCapabilities, rawBody.modelCapabilities);
    if (capabilities === undefined) delete next.modelCapabilities;
    else next.modelCapabilities = capabilities;
    dropPatchedModelCapabilityProbes(next, rawBody.modelCapabilities);
    touched = true;
  }
  if (Object.hasOwn(rawBody, "modelContextTiers")) {
    const error = contextTierRecordConfigError(rawBody.modelContextTiers, true);
    if (error) return { error };
    if (rawBody.modelContextTiers === null) delete next.modelContextTiers;
    else next.modelContextTiers = Object.assign(Object.create(null), next.modelContextTiers ?? {}, rawBody.modelContextTiers);
    touched = true;
  }
  if (Object.hasOwn(rawBody, "modelContextWindows")) {
    const value = rawBody.modelContextWindows;
    if (value === null) {
      delete next.modelContextWindows;
    } else {
      if (!isPlainRecord(value)) return { error: "modelContextWindows must be a plain object or null" };
      // A prototype-named model id must survive the merge: assigning
      // "__proto__" on an ordinary object invokes the inherited setter instead
      // of creating an own property, so the PATCH would report success while
      // silently dropping that override.
      const windows: Record<string, number> = Object.assign(
        Object.create(null),
        next.modelContextWindows ?? {},
      );
      for (const [model, window] of Object.entries(value)) {
        if (!model.trim()) return { error: "modelContextWindows keys must be nonblank model ids" };
        if (window === null) {
          delete windows[model];
          continue;
        }
        if (typeof window !== "number" || !Number.isSafeInteger(window) || window <= 0) {
          return { error: "modelContextWindows values must be positive safe integers or null" };
        }
        windows[model] = window;
      }
      if (Object.keys(windows).length > 0) next.modelContextWindows = windows;
      else delete next.modelContextWindows;
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "pinnedReasoningEffort") || Object.hasOwn(rawBody, "modelPinnedReasoningEfforts")) {
    const error = applyProviderPinFields(next, rawBody, provider);
    if (error) return { error };
    touched = true;
  }
  if (Object.hasOwn(rawBody, "autoReviewModel")) {
    const value = rawBody.autoReviewModel;
    if (value === null || value === "") {
      delete next.autoReviewModel;
    } else if (typeof value === "string" && value.trim()) {
      next.autoReviewModel = value.trim();
    } else {
      return { error: "autoReviewModel must be a catalog selector string or null" };
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "autoReviewModelOverrides")) {
    const value = rawBody.autoReviewModelOverrides;
    if (value === null) {
      delete next.autoReviewModelOverrides;
    } else if (isPlainRecord(value)) {
      const merged: Record<string, string> = { ...(next.autoReviewModelOverrides ?? {}) };
      const existingByCanonical = new Map<string, string>();
      for (const existingKey of Object.keys(merged)) {
        existingByCanonical.set(canonicalAutoReviewModelKey(existingKey), existingKey);
      }
      const submittedCanonicalKeys = new Set<string>();
      for (const [model, target] of Object.entries(value)) {
        const key = model.trim();
        if (["__proto__", "prototype", "constructor"].includes(key)) {
          return { error: "autoReviewModelOverrides keys must be non-reserved model ids" };
        }
        const canonicalKey = canonicalAutoReviewModelKey(model);
        // Uniqueness is enforced before the tombstone branch: a clear and a set that normalize to
        // the same key would otherwise resolve in object order instead of being rejected.
        if (submittedCanonicalKeys.has(canonicalKey)) {
          return { error: "autoReviewModelOverrides keys must be unique after trimming and slash normalization" };
        }
        submittedCanonicalKeys.add(canonicalKey);
        if (target === null || target === "") {
          const previousKey = existingByCanonical.get(canonicalKey);
          if (previousKey !== undefined) delete merged[previousKey];
          if (Object.hasOwn(merged, key)) delete merged[key];
          continue;
        }
        if (typeof target !== "string" || !target.trim()) {
          return { error: "autoReviewModelOverrides values must be catalog selectors, null, or empty to remove" };
        }
        const previousKey = existingByCanonical.get(canonicalKey);
        if (previousKey !== undefined && previousKey !== key) delete merged[previousKey];
        merged[key] = target.trim();
        existingByCanonical.set(canonicalKey, key);
      }
      if (Object.keys(merged).length > 0) next.autoReviewModelOverrides = merged;
      else delete next.autoReviewModelOverrides;
    } else {
      return { error: "autoReviewModelOverrides must be a plain object or null" };
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "modelAutoCompactTokenLimits")) {
    const value = rawBody.modelAutoCompactTokenLimits;
    const error = modelAutoCompactTokenLimitsConfigError(value, {
      allowTombstones: true,
      requireNativeIds: name === "openai",
    });
    if (error) return { error };
    if (value === null) {
      delete next.modelAutoCompactTokenLimits;
    } else {
      const budgets: Record<string, number> = Object.assign(
        Object.create(null) as Record<string, number>,
        next.modelAutoCompactTokenLimits ?? {},
      );
      for (const [model, budget] of Object.entries(value as Record<string, number | null>)) {
        if (budget === null) delete budgets[model];
        else budgets[model] = budget;
      }
      if (Object.keys(budgets).length > 0) next.modelAutoCompactTokenLimits = budgets;
      else delete next.modelAutoCompactTokenLimits;
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "modelSupportsServiceTier")) {
    const value = rawBody.modelSupportsServiceTier;
    if (value === null) {
      delete next.modelSupportsServiceTier;
    } else {
      if (!isPlainRecord(value)) return { error: "modelSupportsServiceTier must be a plain object or null" };
      const capabilities: Record<string, boolean> = { ...(next.modelSupportsServiceTier ?? {}) };
      for (const [model, supported] of Object.entries(value)) {
        if (!model.trim()) return { error: "modelSupportsServiceTier keys must be nonblank model ids" };
        if (supported === null) {
          delete capabilities[model];
          continue;
        }
        if (typeof supported !== "boolean") {
          return { error: "modelSupportsServiceTier values must be booleans or null" };
        }
        capabilities[model] = supported;
      }
      if (Object.keys(capabilities).length > 0) next.modelSupportsServiceTier = capabilities;
      else delete next.modelSupportsServiceTier;
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "modelSuppressSyntheticMax")) {
    const value = rawBody.modelSuppressSyntheticMax;
    if (value === null) {
      delete next.modelSuppressSyntheticMax;
    } else {
      if (!isPlainRecord(value)) return { error: "modelSuppressSyntheticMax must be a plain object or null" };
      const capabilities: Record<string, boolean> = { ...(next.modelSuppressSyntheticMax ?? {}) };
      for (const [model, suppressed] of Object.entries(value)) {
        if (!model.trim()) return { error: "modelSuppressSyntheticMax keys must be nonblank model ids" };
        if (suppressed === null) {
          delete capabilities[model];
          continue;
        }
        if (typeof suppressed !== "boolean") {
          return { error: "modelSuppressSyntheticMax values must be booleans or null" };
        }
        capabilities[model] = suppressed;
      }
      if (Object.keys(capabilities).length > 0) next.modelSuppressSyntheticMax = capabilities;
      else delete next.modelSuppressSyntheticMax;
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "thinkingDisplay") || Object.hasOwn(rawBody, "modelThinkingDisplay")) {
    const displayError = applyThinkingDisplayPatchFields(next, rawBody);
    if (displayError) return displayError;
    touched = true;
  }
  if (Object.hasOwn(rawBody, "openRouterRouting") || Object.hasOwn(rawBody, "modelOpenRouterRouting")) {
    const routingError = applyOpenRouterRoutingPatchFields(next, rawBody);
    if (routingError) return routingError;
    touched = true;
  }
  if (Object.hasOwn(rawBody, "noStructuredOutputModels")) {
    const value = rawBody.noStructuredOutputModels;
    if (value === null) {
      delete next.noStructuredOutputModels;
    } else {
      const error = nonBlankStringArrayConfigError(value, "noStructuredOutputModels");
      if (error) return { error };
      const models = normalizeNonBlankStringArray(value as string[]);
      if (models.length > 0) next.noStructuredOutputModels = models;
      else delete next.noStructuredOutputModels;
    }
    touched = true;
  }
  if (Object.hasOwn(rawBody, "noJsonSchemaModels")) {
    const value = rawBody.noJsonSchemaModels;
    if (value === null) {
      delete next.noJsonSchemaModels;
    } else {
      const error = nonBlankStringArrayConfigError(value, "noJsonSchemaModels");
      if (error) return { error };
      const models = normalizeNonBlankStringArray(value as string[]);
      if (models.length > 0) next.noJsonSchemaModels = models;
      else delete next.noJsonSchemaModels;
    }
    touched = true;
  }
  // The conditional list (#8204) shares the unconditional list's vocabulary and clearing rules.
  for (const field of ["unsupportedHostedTools", "unsupportedHostedToolsWithClientTools"] as const) {
    if (!Object.hasOwn(rawBody, field)) continue;
    const value = rawBody[field];
    if (value === null) {
      delete next[field];
    } else {
      const error = nonBlankStringArrayConfigError(value, field);
      if (error) return { error };
      const tools = normalizeNonBlankStringArray(value as string[]);
      const unknownTool = tools.find(tool => !DECLARABLE_HOSTED_TOOL_TYPES.has(tool));
      if (unknownTool !== undefined) {
        return {
          error: `${field} must name only hosted tool types: `
            + `${[...DECLARABLE_HOSTED_TOOL_TYPES].join(", ")}`,
        };
      }
      if (tools.length > 0) next[field] = tools;
      else delete next[field];
    }
    touched = true;
  }
  for (const field of ["retainModels", "embeddingModels", "omitReasoningEffortWithToolsModels"] as const) {
    if (!Object.hasOwn(rawBody, field)) continue;
    const value = rawBody[field];
    if (value === null) delete next[field];
    else {
      const error = nonBlankStringArrayConfigError(value, field);
      if (error) return { error };
      const models = normalizeNonBlankStringArray(value as string[]);
      if (models.length > 0) next[field] = models;
      else delete next[field];
    }
    touched = true;
  }
  return { touched };
}
