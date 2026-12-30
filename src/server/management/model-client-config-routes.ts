




import { shouldInjectApiAuthHeader } from "../../codex/loopback-target";
import { isExportModelNames, supportsAliasModelNames } from "../../clients/config-export/model-names";



import { accountBoundNativeOpenAiSlugsBySelector, catalogModelSlug, configuredNativeAliasSlugs, disabledNativeSlugs, invalidateCodexModelsCache, nativeModelRows, shouldIncludeAccountBoundNativeOpenAi, uniqueCatalogModelsForPublicList } from "../../codex/catalog";
import { CatalogGatherBusyError } from "../../codex/catalog/provider-fetch";


import { NATIVE_OPENAI_MODELS } from "../../codex/catalog/native-models";
import {
  DEFAULT_SUBAGENT_MODELS,
  codexAutoStartEnabled,
  hasOwnProvider,
  isValidProviderName,
  modelDisplayNamesConfigError,
  multiAgentGuidanceEnabled,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  providerModelCostsConfigError,
  sanitizeModelCostsForDisplay,
  saveConfigPreservingClaudeCode,
} from "../../config";








import { encodedModelIdCollides, routedSlug, slugEquals, slugEquivalenceKey } from "../../providers/slug-codec";











import { COMBO_NAMESPACE, comboDisabledModelSelectors, comboModelId, preservesPhysicalComboProvider } from "../../combos";
















import type { ModelCapabilities, OcxClaudeCodeConfig, OcxConfig, OcxCustomModel, OcxProviderConfig, ProviderCostOverlay } from "../../types";




import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO, corsHeaders } from "../auth-cors";

import { ClientPathError } from "../../clients/client-path";
import {
  EXPORT_CLIENTS,
  EXPORT_CLIENT_IDS,
  OPENCODE_PROVIDER_ID,
  buildClientConfigText,
  isExportClientId,
  opencodeProxyBaseUrl,
} from "../../clients/config-export";
import type {
  ExportClientId,
  ExportModel,
  OpencodeGeneratedConfig,
  PiGeneratedConfig,
} from "../../clients/config-export";
import { isPlainRecord, parseDebugLogQuery, tokPerSecondResult, unavailableCostReason, costResult, requestLogDto, stripRegistryOnlyStaticHeaders, fetchAllModels } from "./shared";

import { managementInferencePort, type ManagementContext } from "./context";
import { effectiveModelReasoningEfforts, inheritedModelReasoningEfforts, listManagementModelRows, loadExportModels, previewExportSnapshot, refreshProviderDiscovery } from "./model-rows";
import { initialModelSelectionPending } from "../../providers/initial-model-selection";
import { readManagementJsonBody, rethrowManagementBodyTooLarge, readManagementJsonObject } from "./body";


import { dispatchManagementRoute } from "./route-dispatcher";
import type { ModelRouteShared } from "./model-route-support";
import { arrivalState, modelIdList, readDefaultReasoningEffort, readInputModalities, readReasoningEfforts, summarizeExportedModels, MODEL_ID_LIST_ERROR, DeclaredInputModality } from "./model-route-support";

async function handleModelRoute0(shared: ModelRouteShared): Promise<Response | null> {
  const ctx = shared.ctx;
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const { persistConfig, convergeVisibleCatalogs } = shared;
if (url.pathname === "/api/client-config" && req.method === "GET") {
    const requested = url.searchParams.get("client")?.trim() ?? "";
    if (!isExportClientId(requested)) {
      return jsonResponse(
        { error: `client must be one of: ${EXPORT_CLIENT_IDS.join(", ")}` },
        400,
        req,
        config,
      );
    }
    const namingOptions = url.searchParams.getAll("modelNames");
    const modelNames = namingOptions[0];
    if (namingOptions.length > 1 || (modelNames !== undefined
      && (!isExportModelNames(modelNames) || !supportsAliasModelNames(requested)))) {
      return jsonResponse({ error: "modelNames must be alias or routed and requires Hermes or Command Code", code: "invalid_model_names" }, 400, req, config);
    }
    const passive = url.searchParams.get("preview") === "1";
    if (passive && !supportsAliasModelNames(requested)) {
      return jsonResponse({ error: "passive export preview requires Hermes or Command Code", code: "invalid_export_preview" }, 400, req, config);
    }
    const spec = EXPORT_CLIENTS[requested];
    let destination: string;
    try {
      destination = spec.destination(process.env);
    } catch (error) {
      // A client's own environment override can name a path the resolver refuses — a relative value,
      // which this process and the client would resolve against different working directories.
      if (!(error instanceof ClientPathError)) throw error;
      return jsonResponse({ error: error.message }, 400, req, config);
    }
    if ((requested === "t3code" || requested === "github-copilot-app" || requested === "github-copilot" || requested === "gemini-cli" || requested === "raycast" || requested === "droid" || requested === "qoder" || requested === "qoder-cn" || requested === "workbuddy" || requested === "workbuddy-ai") && shouldInjectApiAuthHeader(config)) {
      return jsonResponse({
        error: `${requested === "github-copilot-app" ? "GitHub Copilot Desktop App" : requested === "github-copilot" ? "GitHub Copilot CLI" : requested === "gemini-cli" ? "Gemini CLI" : requested === "t3code" ? "T3 Code" : requested === "droid" ? "Factory Droid" : requested.startsWith("qoder") ? "Qoder" : requested.startsWith("workbuddy") ? "WorkBuddy" : "Raycast"} export requires an unauthenticated loopback destination; this listener requires an admission header the client cannot supply.`,
        reason: "non_loopback",
      }, 400, req, config);
    }
    const baseUrl = opencodeProxyBaseUrl(managementInferencePort(ctx), config.hostname, config);
    let models: readonly ExportModel[];
    try {
      // The ONE loader every export surface uses. It carries the visibility
      // filter with it, so this route and the integration routes cannot end up
      // telling a client about different models.
      if (passive) {
        const snapshot = previewExportSnapshot(config);
        if (snapshot === null) return jsonResponse({ error: "no current model roster is cached", code: "integration_preview_unavailable" }, 409, req, config);
        models = snapshot.models;
      } else models = await loadExportModels(config);
    } catch (error) {
      // A partial or empty `models` block reads as a valid config while offering nothing,
      // so a catalog failure is surfaced as unavailable rather than serialized. The
      // catalog-busy error keeps its own 503 from handleManagementAPI.
      if (error instanceof CatalogGatherBusyError) throw error;
      return jsonResponse(
        { error: `model catalog unavailable: ${error instanceof Error ? error.message : String(error)}` },
        503,
        req,
        config,
      );
    }
    const built = buildClientConfigText(requested, {
      baseUrl,
      models,
      config,
      // `baseUrl` is this server's own keyless listener when it is enabled (#9069), or its
      // loopback bind, which checks no admission key either (#9293).
      ...(!shouldInjectApiAuthHeader(config) ? { keylessInference: true } : {}),
      ...(modelNames === undefined ? {} : { modelNames }),
    });
    const document = built.document;
    return jsonResponse({
      client: spec.id,
      filename: spec.filename,
      destination,
      apiKeyEnv: spec.apiKeyEnv,
      exportHint: spec.exportHint,
      format: built.format,
      mediaType: built.mediaType,
      text: built.text,
      ...summarizeExportedModels(requested, document),
      config: document,
    }, 200, req, config);
  }
  return null;
}

async function handleModelRoute1(shared: ModelRouteShared): Promise<Response | null> {
  const ctx = shared.ctx;
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const { persistConfig, convergeVisibleCatalogs } = shared;
if (url.pathname === "/api/disabled-models" && req.method === "PUT") {
    let body: { models?: unknown };
    try { body = await readManagementJsonObject(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    const disabled = modelIdList(body.models);
    if (!disabled) return jsonResponse({ error: MODEL_ID_LIST_ERROR }, 400);
    config.disabledModels = disabled;
    persistConfig(config);
    return jsonResponse({ ok: true, disabled, ...await convergeVisibleCatalogs() });
  }
  return null;
}

type VisibilityTarget = { id: string; native: boolean };
type VisibilityRequest = {
  body: { enabled: boolean };
  scope: "models" | "provider";
  provider: string;
  providerConfig: OcxConfig["providers"][string] | undefined;
  isVirtualComboNamespace: boolean;
  accountNativeQualified: string[];
  targets: VisibilityTarget[];
};

async function readVisibilityRequest(shared: ModelRouteShared): Promise<Response | VisibilityRequest> {
  const { req, config } = shared.ctx;
  let parsedBody: unknown;
  try { parsedBody = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
  if (!isPlainRecord(parsedBody)) return jsonResponse({ error: "invalid model visibility request" }, 400);
  const body = parsedBody;
  const scope = body.scope === "models" || body.scope === "provider" ? body.scope : null;
  const provider = typeof body.provider === "string" ? body.provider.trim() : "";
  if (!scope || !provider || !isValidProviderName(provider) || typeof body.enabled !== "boolean" || !Array.isArray(body.targets)) {
    return jsonResponse({ error: "invalid model visibility request" }, 400);
  }
  const providerConfig = hasOwnProvider(config.providers, provider) ? config.providers[provider] : undefined;
  if (initialModelSelectionPending(providerConfig)) {
    return jsonResponse({ error: "Initial model discovery is pending. Refresh the model list and retry.", code: "initial_model_selection_pending" }, 409);
  }
  const isVirtualComboNamespace = provider === COMBO_NAMESPACE && !preservesPhysicalComboProvider(config);
  if (!providerConfig && provider !== "openai" && !isVirtualComboNamespace) {
    return jsonResponse({ error: "unknown model visibility provider" }, 400);
  }
  const accountNativeQualified = shouldIncludeAccountBoundNativeOpenAi(config)
    ? [...accountBoundNativeOpenAiSlugsBySelector(config).entries()].flatMap(([selector, slugs]) =>
      slugs.filter(slug => !nativeModelRows(config).some(row => row.slug === slug)).map(slug => `${selector}/${slug}`))
    : [];
  const supportedNative = new Set([
    ...nativeModelRows(config).map(row => row.slug),
    ...accountNativeQualified,
    ...NATIVE_OPENAI_MODELS,
  ]);
  const targets: VisibilityTarget[] = [];
  const seen = new Set<string>();
  for (const value of body.targets) {
    if (!isPlainRecord(value) || typeof value.id !== "string" || (value.native !== undefined && typeof value.native !== "boolean")) {
      return jsonResponse({ error: "invalid model visibility target" }, 400);
    }
    const id = value.id.trim();
    const native = value.native === true;
    const configuredOpenAiCustom = provider === "openai" && !native && providerConfig
      && (config.customModels ?? []).some(model => model.provider === provider && model.modelId === id);
    if (!id || (native && (provider !== "openai" || !supportedNative.has(id)))
      || (provider === "openai" && !native && !configuredOpenAiCustom)) {
      return jsonResponse({ error: "invalid model visibility target" }, 400);
    }
    const key = `${native ? "native" : "routed"}:${id}`;
    if (!seen.has(key)) {
      seen.add(key);
      targets.push({ id, native });
    }
  }
  if (targets.length === 0) return jsonResponse({ error: "model visibility targets required" }, 400);
  return { body: { enabled: body.enabled }, scope, provider, providerConfig, isVirtualComboNamespace, accountNativeQualified, targets };
}

function applyVisibilitySelection(config: OcxConfig, request: VisibilityRequest): string[] {
  const { provider, providerConfig, isVirtualComboNamespace, accountNativeQualified, targets, scope, body } = request;
  const knownComboSelectors = new Set(Object.entries(config.combos ?? {}).flatMap(([id, combo]) => comboDisabledModelSelectors(id, combo)));
  const targetComboSelectors = new Map<string, Set<string>>();
  if (isVirtualComboNamespace) {
    for (const target of targets) {
      const combo = config.combos && Object.hasOwn(config.combos, target.id) ? config.combos[target.id] : undefined;
      if (!combo) throw new Error("invalid model visibility target");
      targetComboSelectors.set(target.id, new Set(comboDisabledModelSelectors(target.id, combo)));
    }
  }
  const matchesTarget = (stored: string, target: VisibilityTarget) => target.native
    ? stored === target.id
    : isVirtualComboNamespace
      ? targetComboSelectors.get(target.id)!.has(stored)
      : slugEquals(stored, provider, target.id);
  let disabled = [...new Set(config.disabledModels ?? [])];
  if (body.enabled && scope === "provider") {
    if (providerConfig && !isVirtualComboNamespace) delete providerConfig.selectedModels;
    if (isVirtualComboNamespace) return disabled.filter(stored => !knownComboSelectors.has(stored));
    const nativeIds = provider === "openai" ? disabledNativeSlugs({ disabledModels: disabled }) : new Set<string>();
    const accountNativeIds = provider === "openai" ? new Set(accountNativeQualified) : new Set<string>();
    const nativeAliasSlugs = provider === "openai" ? configuredNativeAliasSlugs(config) : new Set<string>();
    return disabled.filter(stored => knownComboSelectors.has(stored) || nativeAliasSlugs.has(stored)
      || (!stored.startsWith(`${provider}/`) && !nativeIds.has(stored) && !accountNativeIds.has(stored)));
  }
  if (body.enabled) {
    if (!isVirtualComboNamespace && providerConfig?.selectedModels && providerConfig.selectedModels.length > 0) {
      const additions = targets.filter(target => !target.native).map(target => target.id);
      providerConfig.selectedModels = [...new Set([...providerConfig.selectedModels, ...additions])];
    }
    disabled = disabled.filter(stored => !targets.some(target => matchesTarget(stored, target)));
    const arrivals = config.modelDiscovery?.recentArrivals?.[provider];
    if (arrivals) config.modelDiscovery!.recentArrivals![provider] = arrivals.filter(row => !targets.some(target => !target.native && target.id === row.id));
    return disabled;
  }
  for (const target of targets) {
    const canonical = target.native ? target.id : isVirtualComboNamespace ? comboModelId(target.id) : routedSlug(provider, target.id);
    if (!disabled.some(stored => matchesTarget(stored, target))) disabled.push(canonical);
  }
  return disabled;
}

async function handleModelVisibility(shared: ModelRouteShared): Promise<Response> {
  const request = await readVisibilityRequest(shared);
  if (request instanceof Response) return request;
  const { config } = shared.ctx;
  let disabled: string[];
  try { disabled = applyVisibilitySelection(config, request); }
  catch (error) { if (error instanceof Error && error.message === "invalid model visibility target") return jsonResponse({ error: error.message }, 400); throw error; }
  config.disabledModels = disabled;
  shared.persistConfig(config);
  return jsonResponse({ ok: true, scope: request.scope, provider: request.provider, enabled: request.body.enabled, disabled, ...await shared.convergeVisibleCatalogs() });
}

async function handleModelRoute2(shared: ModelRouteShared): Promise<Response | null> {
  const { req, url } = shared.ctx;
  if (url.pathname === "/api/model-visibility" && req.method === "PUT") return handleModelVisibility(shared);
  return null;
}

async function handleModelRoute3(shared: ModelRouteShared): Promise<Response | null> {
  const ctx = shared.ctx;
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const { persistConfig, convergeVisibleCatalogs } = shared;
if (url.pathname === "/api/custom-models" && req.method === "GET") {
    return jsonResponse(config.customModels ?? []);
  }
  return null;
}

const routes = [handleModelRoute0, handleModelRoute1, handleModelRoute2, handleModelRoute3] as const;

export async function handleRouteFamily(shared: ModelRouteShared, _match?: RegExpMatchArray): Promise<Response | null> {
  return dispatchManagementRoute(shared.ctx, [
  { method: "*", path: /^(?:\/api\/client-config|\/api\/disabled-models|\/api\/model-visibility|\/api\/custom-models)$/, handle: (_ctx, _match) => routes[0](shared) },
  { method: "*", path: /^(?:\/api\/client-config|\/api\/disabled-models|\/api\/model-visibility|\/api\/custom-models)$/, handle: (_ctx, _match) => routes[1](shared) },
  { method: "*", path: /^(?:\/api\/client-config|\/api\/disabled-models|\/api\/model-visibility|\/api\/custom-models)$/, handle: (_ctx, _match) => routes[2](shared) },
  { method: "*", path: /^(?:\/api\/client-config|\/api\/disabled-models|\/api\/model-visibility|\/api\/custom-models)$/, handle: (_ctx, _match) => routes[3](shared) },
  ]);
}
