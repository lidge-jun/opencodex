import { MODEL_DISCOVERY_MAX_MODELS } from "../../providers/model-discovery-limits";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { commitProviderPatch } from "./provider-patch-transaction";
import { pruneModelCapabilityProbes } from "../../config/provider-validation";
import { clearModelCache } from "../../codex/model-cache";

import { newReasoningLevelNotices } from "../new-reasoning-level";
import { effectiveModelReasoningEfforts, inheritedModelReasoningEfforts } from "./model-rows";
import { isConfigWriteRefusal } from "../../config/write-refusal";
import { hasOwnProvider, isValidProviderName } from "../../config";
import { isValidModelDiscoveryModelId } from "../../providers/model-discovery-limits";
import { isPlainRecord } from "./request-input";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import type { CatalogDisposition } from "../../codex/convergence-types";
import type { OcxConfig, OcxProviderConfig } from "../../types";
import type { DeclaredInputModality, ModelRouteShared } from "./model-route-support";
import { readDefaultReasoningEffort, readInputModalities, readReasoningEfforts } from "./model-route-support";
import { jsonResponse as managementJsonResponse } from "../auth-cors";

type ModelSettingsRequest = {
  provider: string;
  modelId: string;
  providerConfig: OcxProviderConfig;
  contextWindow?: number | null;
  modalities?: DeclaredInputModality[] | null;
  responsesCustomTools?: boolean | null;
  ladder?: string[] | null;
  defaultEffortProvided: boolean;
  defaultEffort: { value?: string; error?: string };
};

type ModelSettingsChanges = {
  provider: string;
  modelId: string;
  providerConfig: OcxProviderConfig;
  ladder?: string[] | null;
  changed: boolean;
};

function invalidModelSettings(error: string): Response {
  return managementJsonResponse({ error }, 400);
}

async function readModelSettingsRequest(shared: ModelRouteShared): Promise<Response | ModelSettingsRequest> {
  const { req, config } = shared.ctx;
  let parsedBody: unknown;
  try { parsedBody = await readManagementJsonBody(req); }
  catch (error) { rethrowManagementBodyTooLarge(error); return invalidModelSettings("invalid JSON body"); }
  if (!isPlainRecord(parsedBody)) return invalidModelSettings("invalid model settings request");
  const body = parsedBody;
  for (const key of Object.keys(body)) {
    if (!["provider", "modelId", "contextWindow", "inputModalities", "responsesCustomTools", "reasoningEfforts", "defaultReasoningEffort"].includes(key)) {
      return invalidModelSettings(`unknown model settings field: ${key}`);
    }
  }
  const provider = typeof body.provider === "string" ? body.provider.trim() : "";
  const modelId = typeof body.modelId === "string" ? body.modelId : "";
  if (!provider || !modelId) return invalidModelSettings("provider and modelId are required");
  if (!isValidModelDiscoveryModelId(modelId) || ["__proto__", "constructor", "prototype"].includes(modelId)) {
    return invalidModelSettings("modelId must be an exact non-reserved model id");
  }
  if (!isValidProviderName(provider) || !hasOwnProvider(config.providers, provider)) {
    return invalidModelSettings("unknown model settings provider");
  }
  if (provider === "openai" || provider === "combo") return invalidModelSettings("model settings are only available for routed providers");
  const providerConfig = { ...config.providers[provider] };
  const storedLadder = providerConfig.modelReasoningEfforts?.[modelId];
  let contextWindow: number | null | undefined;
  if (body.contextWindow !== undefined) {
    if (body.contextWindow === null) contextWindow = null;
    else if (typeof body.contextWindow === "number" && Number.isSafeInteger(body.contextWindow) && body.contextWindow > 0) contextWindow = body.contextWindow;
    else return invalidModelSettings("contextWindow must be a positive safe integer or null");
  }
  let modalities: DeclaredInputModality[] | null | undefined;
  if (body.inputModalities !== undefined) {
    if (body.inputModalities === null) modalities = null;
    else {
      const parsed = readInputModalities(body.inputModalities);
      if (parsed.error) return invalidModelSettings(parsed.error);
      const unique = parsed.values ? [...new Set(parsed.values)] : [];
      modalities = unique.length > 0 ? unique : null;
    }
  }
  let responsesCustomTools: boolean | null | undefined;
  if (body.responsesCustomTools !== undefined) {
    if (body.responsesCustomTools === null || typeof body.responsesCustomTools === "boolean") responsesCustomTools = body.responsesCustomTools;
    else return invalidModelSettings("responsesCustomTools must be a boolean or null");
  }
  let ladder: string[] | null | undefined;
  if (body.reasoningEfforts !== undefined) {
    if (body.reasoningEfforts === null) ladder = null;
    else {
      const parsed = readReasoningEfforts(body.reasoningEfforts, true);
      if (parsed.error) return invalidModelSettings(parsed.error);
      ladder = parsed.values ?? [];
    }
  }
  const resultingLadder = ladder === undefined
    ? (Array.isArray(storedLadder) ? storedLadder : effectiveModelReasoningEfforts(config, provider, modelId))
    : (ladder ?? inheritedModelReasoningEfforts(config, provider, modelId));
  const defaultEffort = readDefaultReasoningEffort(body.defaultReasoningEffort, resultingLadder);
  if (defaultEffort.error) return invalidModelSettings(defaultEffort.error);
  const chosen = new Set(providerConfig.userReasoningEffortModels ?? []);
  if (ladder && chosen.size >= MODEL_DISCOVERY_MAX_MODELS && !chosen.has(modelId)) {
    return invalidModelSettings(`this provider already has ${MODEL_DISCOVERY_MAX_MODELS} models with a reasoning list of your own; restore one of them first`);
  }
  return { provider, modelId, providerConfig, contextWindow, modalities, responsesCustomTools, ladder,
    defaultEffortProvided: body.defaultReasoningEffort !== undefined, defaultEffort };
}

type PerModelKey = "modelContextWindows" | "modelReasoningEfforts" | "modelDefaultReasoningEfforts";
function writePerModelValues(providerConfig: OcxProviderConfig, modelId: string, values: Partial<Record<PerModelKey, unknown>>): boolean {
  let changed = false;
  for (const [key, value] of Object.entries(values) as Array<[PerModelKey, unknown]>) {
    if (value === undefined) continue;
    const bag = providerConfig as unknown as Record<string, unknown>;
    const record: Record<string, unknown> = Object.assign(Object.create(null), (bag[key] as Record<string, unknown> | undefined) ?? {});
    const present = Object.prototype.hasOwnProperty.call(record, modelId);
    if (value === null) {
      if (!present) continue;
      delete record[modelId];
      changed = true;
    } else {
      if (present && JSON.stringify(record[modelId]) === JSON.stringify(value)) continue;
      record[modelId] = value;
      changed = true;
    }
    if (Object.keys(record).length === 0) delete bag[key];
    else bag[key] = record;
  }
  return changed;
}

function updateCapabilities(
  providerConfig: OcxProviderConfig,
  modelId: string,
  modalities: DeclaredInputModality[] | null | undefined,
  responsesCustomTools: boolean | null | undefined,
): boolean {
  if (modalities === undefined && responsesCustomTools === undefined) return false;
  const capabilities = Object.assign(Object.create(null), providerConfig.modelCapabilities ?? {}) as NonNullable<typeof providerConfig.modelCapabilities>;
  const row = { ...(capabilities[modelId] ?? {}) };
  let changed = false;
  if (modalities !== undefined) {
    const declared = Array.isArray(row.inputModalities) ? [...row.inputModalities] : undefined;
    const unchanged = modalities === null ? declared === undefined
      : declared !== undefined && declared.length === modalities.length && modalities.every(modality => declared.includes(modality));
    if (!unchanged) {
      changed = true;
      if (modalities === null) delete row.inputModalities;
      else row.inputModalities = modalities;
    }
  }
  if (responsesCustomTools !== undefined) {
    const next = responsesCustomTools === null ? undefined : responsesCustomTools;
    if (row.responsesCustomTools !== next) {
      changed = true;
      if (next === undefined) delete row.responsesCustomTools;
      else row.responsesCustomTools = next;
    }
  }
  if (changed) {
    if (Object.keys(row).length === 0) delete capabilities[modelId];
    else capabilities[modelId] = row;
    if (Object.keys(capabilities).length === 0) delete providerConfig.modelCapabilities;
    else providerConfig.modelCapabilities = capabilities;
  }
  if (modalities === null && providerConfig.modelInputModalities && Object.hasOwn(providerConfig.modelInputModalities, modelId)) {
    const next: Record<string, string[]> = Object.assign(Object.create(null), providerConfig.modelInputModalities);
    delete next[modelId];
    changed = true;
    if (Object.keys(next).length === 0) delete providerConfig.modelInputModalities;
    else providerConfig.modelInputModalities = next;
  }
  return changed;
}

function applyModelSettingsChanges(config: OcxConfig, request: ModelSettingsRequest): ModelSettingsChanges {
  const { provider, modelId, providerConfig, contextWindow, modalities, responsesCustomTools, ladder, defaultEffort } = request;
  let changed = writePerModelValues(providerConfig, modelId, {
    modelContextWindows: contextWindow,
    modelReasoningEfforts: ladder,
    modelDefaultReasoningEfforts: request.defaultEffortProvided ? (defaultEffort.value ?? null) : undefined,
  });
  if (ladder !== undefined) {
    const marks = new Set(providerConfig.userReasoningEffortModels ?? []);
    const had = marks.has(modelId);
    if (ladder === null) marks.delete(modelId); else marks.add(modelId);
    if (had !== marks.has(modelId)) {
      changed = true;
      if (marks.size) providerConfig.userReasoningEffortModels = [...marks];
      else delete providerConfig.userReasoningEffortModels;
    }
  }
  if (!request.defaultEffortProvided && ladder !== undefined && request.defaultEffort.error === undefined) {
    const storedDefault = providerConfig.modelDefaultReasoningEfforts?.[modelId];
    const nextConfig = { ...config, providers: { ...config.providers, [provider]: providerConfig } };
    const effectiveLadder = ladder ?? effectiveModelReasoningEfforts(nextConfig, provider, modelId);
    if (typeof storedDefault === "string" && !(effectiveLadder ?? []).includes(storedDefault)) changed = writePerModelValues(providerConfig, modelId, { modelDefaultReasoningEfforts: null }) || changed;
  }
  changed = updateCapabilities(providerConfig, modelId, modalities, responsesCustomTools) || changed;
  if (pruneModelCapabilityProbes(providerConfig, [
    ...(modalities !== undefined ? [[modelId, "inputModalities"] as const] : []),
    ...(ladder !== undefined ? [[modelId, "reasoningEfforts"] as const] : []),
  ])) changed = true;
  return { provider, modelId, providerConfig, ladder, changed };
}

async function publishModelSettings(shared: ModelRouteShared, changes: ModelSettingsChanges): Promise<Response> {
  const { config } = shared.ctx;
  const { provider, modelId, providerConfig, ladder, changed } = changes;
  const state = {
    ok: true as const,
    provider,
    modelId,
    hasOverrides: [providerConfig.modelContextWindows, providerConfig.modelReasoningEfforts,
      providerConfig.modelDefaultReasoningEfforts, providerConfig.modelInputModalities]
      .some(map => map !== undefined && Object.hasOwn(map, modelId))
      || providerConfig.modelCapabilities?.[modelId]?.inputModalities !== undefined
      || providerConfig.modelCapabilities?.[modelId]?.responsesCustomTools !== undefined,
    contextWindow: providerConfig.modelContextWindows?.[modelId] ?? null,
    inputModalities: providerConfig.modelCapabilities?.[modelId]?.inputModalities ?? null,
    responsesCustomTools: providerConfig.modelCapabilities?.[modelId]?.responsesCustomTools ?? null,
    reasoningEfforts: providerConfig.modelReasoningEfforts?.[modelId] ?? null,
    defaultReasoningEffort: providerConfig.modelDefaultReasoningEfforts?.[modelId] ?? null,
  };
  if (!changed) return managementJsonResponse({ ...state, changed: false, saved: false, catalogRefresh: { status: "skipped", reason: "not-requested", retryable: false } });
  let publicationError = false;
  try {
    commitProviderPatch(config, () => { config.providers[provider] = providerConfig; }, shared.persistConfig);
  } catch (error) {
    if (isConfigWriteRefusal(error)) throw error;
    if (!(error instanceof ConfigWritePublishedError)) return managementJsonResponse({ error: "model settings could not be saved" }, 500);
    publicationError = true;
  }
  clearModelCache(provider);
  let catalogRefresh: CatalogDisposition;
  if (publicationError) catalogRefresh = { status: "skipped", reason: "not-requested", retryable: true };
  else {
    try { catalogRefresh = await shared.ctx.convergeCodexCatalog(); }
    catch { catalogRefresh = { status: "failed", reason: "internal", phase: "gather", retryable: true, partialWrite: false }; }
  }
  const notices = newReasoningLevelNotices(config, provider, modelId, ladder);
  return managementJsonResponse({ ...state, changed: true, saved: true, ...(notices.length ? { notices } : {}), catalogRefresh });
}

export async function handleModelSettings(shared: ModelRouteShared): Promise<Response> {
  const request = await readModelSettingsRequest(shared);
  if (request instanceof Response) return request;
  return publishModelSettings(shared, applyModelSettingsChanges(shared.ctx.config, request));
}
