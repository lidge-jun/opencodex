// ZCode personal provider store export.
import type { ExportContext, ManagedContribution, ManagedFragment } from "./contracts";
import { authoritativeContextWindow, inputModalitiesForClient, normalizeExportModels, zcodeSelectableEfforts } from "./model-metadata";
import { OPENCODE_PROVIDER_ID, LOOPBACK_API_KEY_PLACEHOLDER } from "./constants";
import { formatSelectorConjunction } from "../../integrations/merge";

/** The file ZCode 3.14 and later actually read their custom providers from. */
export const ZCODE_STORE_SCHEMA_VERSION = 1;

/**
 * `group` places the provider among the user's own personal providers rather than the builtin list
 * the client ships and rewrites.
 */
export const ZCODE_STORE_PROVIDER_GROUP = "standard-personal";
export const ZCODE_STORE_API_TYPE = "openai-responses";
export const ZCODE_STORE_PROVIDER_NAME = "OpenCodex";

/** Where the store keeps one rule per provider, and one per (provider, model). */
export const ZCODE_STORE_PROVIDER_RULES_PATH = ["config", "providerConfigRules", "providerRules"] as const;
export const ZCODE_STORE_MODEL_RULES_PATH = ["config", "modelConfigRules", "providerModelRules"] as const;

export interface ZcodeStoreProviderRule {
  providerId: string;
  enabled: true;
  providerName: string;
  config: {
    group: string;
    access: { type: "api-key"; apiKey: string };
    api: { type: string; baseUrl: string };
    personalModelIds: string[];
    modelOrder: string[];
  };
}

/** One model rule, as the client's own store loader accepts it. */
export interface ZcodeStoreModelRule {
  providerId: string;
  modelId: string;
  config: {
    properties: {
      contextWindow?: number;
      inputFormat?: { supportsImage: true };
    };
    optionSpecs?: {
      reasoningLevel: { values: string[] };
    };
  };
}

/** Is this document a store whose schema we can write? */
export function zcodeStoreSchemaEstablished(parsed: unknown): boolean {
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return false;
  return (parsed as Record<string, unknown>).schemaVersion === ZCODE_STORE_SCHEMA_VERSION;
}

/** The selector addressing one model rule, or null when the id cannot be spelled. */
function modelRuleSelector(modelId: string): string | null {
  return formatSelectorConjunction([
    { field: "providerId", value: OPENCODE_PROVIDER_ID },
    { field: "modelId", value: modelId },
  ]);
}

/** The rows this export publishes, filtered exactly as the legacy block filters them. */
function storeModels(ctx: ExportContext): string[] {
  const ids: string[] = [];
  for (const model of normalizeExportModels(ctx.models)) {
    if (inputModalitiesForClient("pi", model.inputModalities) === null) continue;
    ids.push(model.namespaced);
  }
  return ids;
}

/**
 * The provider rule the client reads, built from the same context the legacy block is built from. The
 * serialized credential is always the non-secret loopback placeholder.
 */
export function buildZcodeStoreProviderRule(ctx: ExportContext): ZcodeStoreProviderRule {
  const ids = storeModels(ctx);
  return {
    providerId: OPENCODE_PROVIDER_ID,
    enabled: true,
    providerName: ZCODE_STORE_PROVIDER_NAME,
    config: {
      group: ZCODE_STORE_PROVIDER_GROUP,
      access: { type: "api-key", apiKey: LOOPBACK_API_KEY_PLACEHOLDER },
      api: { type: ZCODE_STORE_API_TYPE, baseUrl: `${ctx.baseUrl.replace(/\/v1\/?$/, "")}/v1` },
      personalModelIds: ids,
      /** The client persists the picker order separately from membership. */
      modelOrder: [...ids],
    },
  };
}

/**
 * Everything this project owns inside the store: one provider rule, plus one model rule per row that
 * has anything authoritative to assert.
 */
export function buildZcodeStoreContribution(ctx: ExportContext): ManagedContribution {
  const fragments: ManagedFragment[] = [{
    path: [...ZCODE_STORE_PROVIDER_RULES_PATH, `[providerId=${OPENCODE_PROVIDER_ID}]`],
    value: buildZcodeStoreProviderRule(ctx),
  }];
  for (const model of normalizeExportModels(ctx.models)) {
    const input = inputModalitiesForClient("pi", model.inputModalities);
    if (input === null) continue;
    const contextWindow = authoritativeContextWindow(model.contextWindow);
    const supportsImage = input.includes("image");
    const efforts = zcodeSelectableEfforts(model.reasoningEfforts);
    if (contextWindow === undefined && !supportsImage && efforts === undefined) continue;
    const selector = modelRuleSelector(model.namespaced);
    if (selector === null) continue;
    const rule: ZcodeStoreModelRule = {
      providerId: OPENCODE_PROVIDER_ID,
      modelId: model.namespaced,
      config: {
        properties: {
          ...(contextWindow !== undefined ? { contextWindow } : {}),
          ...(supportsImage ? { inputFormat: { supportsImage: true } } : {}),
        },
        ...(efforts !== undefined ? { optionSpecs: { reasoningLevel: { values: efforts } } } : {}),
      },
    };
    fragments.push({ path: [...ZCODE_STORE_MODEL_RULES_PATH, selector], value: rule });
  }
  return { clientId: "zcode", fragments };
}
