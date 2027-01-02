

import { sanitizeModelPriceReferencesForDisplay } from "../../config/schema/leaf-validators";





import { INFERENCE_HEADER } from "../../clients/config-export/inference";
import { localInferenceDestination } from "../../lib/local-destinations";
import { managementInferencePort } from "./context";
import { configuredProviderRoster } from "../../codex/catalog/provider-models";
import { isPassiveRead } from "../../lib/passive-read";


import { clearModelCache, getProviderLiveModelCount, getStaleCached } from "../../codex/model-cache";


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



import { redactSecretString } from "../../lib/redact";
import { withModelCostRowReplacement, withPriceMultiplierReplacement } from "../../config/live-reconcile";



import { encodedModelIdCollides, routedSlug, slugEquals, slugEquivalenceKey } from "../../providers/slug-codec";



import { isValidModelDiscoveryModelId } from "../../providers/model-discovery-limits";


import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { priceMultiplierConfigError } from "../../config/schema/leaf-validators";
import { refreshPriceCatalogs, triggerPriceCatalogRefresh } from "../../usage/price-catalog";



















import type { ModelCapabilities, OcxClaudeCodeConfig, OcxConfig, OcxCustomModel, OcxProviderConfig, ProviderCostOverlay } from "../../types";




import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO, corsHeaders } from "../auth-cors";




import { isPlainRecord } from "./request-input";


import { effectiveModelReasoningEfforts, inheritedModelReasoningEfforts, listManagementModelRows, loadExportModels, previewExportSnapshot, refreshProviderDiscovery } from "./model-rows";

import { readManagementJsonBody, rethrowManagementBodyTooLarge, readManagementJsonObject } from "./body";


import { dispatchManagementRoute } from "./route-dispatcher";
import type { ModelRouteShared } from "./model-route-support";


async function handleModelRoute0(shared: ModelRouteShared): Promise<Response | null> {
  const ctx = shared.ctx;
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const { persistConfig, convergeVisibleCatalogs } = shared;
if (url.pathname === "/api/catalog" && req.method === "GET") {
    // Shared with GET|HEAD /v1/catalog (#809) so both planes emit identical bytes.
    const { serializePersistedCatalog, persistedCodexVersion } = await import("../catalog-download");
    const serialized = await serializePersistedCatalog(config);
    // No size ceiling here on purpose: this route's behavior predates the shared serializer
    // and a 2,000-model catalog (~92 MB, within the supported bound) must keep working.
    if (serialized.body === null) return jsonResponse({ error: "catalog not found" }, 404, req, config);
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      ...corsHeaders(req, config),
    };
    if (serialized.etag) headers.ETag = serialized.etag;
    const version = await persistedCodexVersion();
    if (version) headers["x-opencodex-codex-version"] = version;
    return new Response(serialized.body, { status: 200, headers });
  }
  return null;
}

async function handleModelRoute1(shared: ModelRouteShared): Promise<Response | null> {
  const ctx = shared.ctx;
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const { persistConfig, convergeVisibleCatalogs } = shared;
if (url.pathname === "/api/models" && req.method === "GET") {
    triggerPriceCatalogRefresh();
    // A passive read (a Remote Link Child, #9865) projects the configured roster without discovery.
    const roster = isPassiveRead() ? { models: configuredProviderRoster(config) } : {};
    const response = jsonResponse(await listManagementModelRows(config, { allowSuperseded: true, ...roster }));
    const destination = localInferenceDestination(config, managementInferencePort(ctx));
    response.headers.set(INFERENCE_HEADER, destination.requiresAdmissionToken ? "admission" : `${new URL(destination.origin).hostname}:${destination.port}`);
    return response;
  }
  return null;
}

async function handleModelRoute2(shared: ModelRouteShared): Promise<Response | null> {
  const ctx = shared.ctx;
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const { persistConfig, convergeVisibleCatalogs } = shared;
const modelCostsMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/model-costs$/);
if (modelCostsMatch && (req.method === "GET" || req.method === "PUT")) {
    let name: string;
    try { name = decodeURIComponent(modelCostsMatch[1]!); } catch { return jsonResponse({ error: "invalid provider encoding" }, 400); }
    if (!hasOwnProvider(config.providers, name)) {
      return jsonResponse({ error: "provider not found" }, 404, req, config);
    }
    if (req.method === "GET") {
      const provider = config.providers[name]!;
      const modelPriceReferences = sanitizeModelPriceReferencesForDisplay(provider.modelPriceReferences);
      return jsonResponse({
        provider: name,
        modelCosts: sanitizeModelCostsForDisplay(provider.modelCosts) ?? {},
        ...(modelPriceReferences ? { modelPriceReferences } : {}),
        ...(provider.priceMultiplier !== undefined ? { priceMultiplier: provider.priceMultiplier } : {}),
      }, 200, req, config);
    }
    let body: unknown;
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(body) || !isValidModelDiscoveryModelId(body.modelId)
      || !Object.hasOwn(body, "cost")
      || Object.keys(body).some(key => key !== "modelId" && key !== "cost")) {
      return jsonResponse({ error: "only a valid modelId and cost object or null are allowed" }, 400, req, config);
    }
    const modelId = body.modelId;
    if (redactSecretString(modelId) !== modelId) {
      return jsonResponse({ error: "modelId cannot be displayed safely" }, 400, req, config);
    }
    const submitted = { [modelId]: body.cost };
    const validationError = body.cost === null ? null : providerModelCostsConfigError(submitted);
    if (validationError) return jsonResponse({ error: validationError }, 400, req, config);
    // Copy validated rates and policy; never echo a secret-shaped model key that the
    // shared display boundary suppresses. Model IDs remain exact, including slashes.
    const cost = body.cost === null ? null : sanitizeModelCostsForDisplay(submitted)?.[modelId];
    if (cost === undefined) return jsonResponse({ error: "modelId cannot be displayed safely" }, 400, req, config);

    // Body parsing yields: a concurrent provider PATCH can replace the row or remove it.
    // Resolve ownership again and keep the merge/save synchronous on the current row.
    if (!hasOwnProvider(config.providers, name)) {
      return jsonResponse({ error: "provider not found" }, 404, req, config);
    }
    const provider = config.providers[name]!;
    const hadModelCosts = Object.hasOwn(provider, "modelCosts");
    const previousModelCosts = provider.modelCosts;
    const nextModelCosts = Object.assign(
      Object.create(null) as Record<string, ProviderCostOverlay>,
      structuredClone(previousModelCosts ?? {}),
    );
    if (cost === null) delete nextModelCosts[modelId];
    else nextModelCosts[modelId] = structuredClone(cost);
    const mergedError = providerModelCostsConfigError(nextModelCosts);
    if (mergedError) return jsonResponse({ error: mergedError }, 400, req, config);
    // Keep even an empty map until persistence reconciles individual model keys.
    // Deleting the property would also delete prices another writer added on disk.
    provider.modelCosts = nextModelCosts;
    try {
      // The persistence owner refreshes usage overlays after its atomic write.
      // Price-only edits do not change routing or require catalog convergence.
      withModelCostRowReplacement(config, name, modelId, cost, () => persistConfig(config));
    } catch (error) {
      // A published write is durable even if bookkeeping failed: recovery GET
      // must not serve old prices or let a later save undo the committed policy.
      if (!(error instanceof ConfigWritePublishedError)) {
        if (hadModelCosts) provider.modelCosts = previousModelCosts;
        else delete provider.modelCosts;
      }
      throw error;
    }
    return jsonResponse({ ok: true, provider: name, modelId, cost }, 200, req, config);
  }
  return null;
}

async function handleModelRoute3(shared: ModelRouteShared): Promise<Response | null> {
  const ctx = shared.ctx;
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const { persistConfig, convergeVisibleCatalogs } = shared;
const priceMultiplierMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/price-multiplier$/);
if (priceMultiplierMatch && req.method === "PUT") {
    let name: string;
    try { name = decodeURIComponent(priceMultiplierMatch[1]!); } catch { return jsonResponse({ error: "invalid provider encoding" }, 400); }
    if (!hasOwnProvider(config.providers, name)) return jsonResponse({ error: "provider not found" }, 404, req, config);
    let body: unknown;
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(body) || !Object.hasOwn(body, "multiplier") || Object.keys(body).some(key => key !== "multiplier")) {
      return jsonResponse({ error: "only multiplier (number or null) is allowed" }, 400, req, config);
    }
    const multiplier = body.multiplier;
    const validationError = multiplier === null ? null : priceMultiplierConfigError(multiplier ?? "invalid", "multiplier");
    if (validationError) return jsonResponse({ error: validationError }, 400, req, config);
    if (!hasOwnProvider(config.providers, name)) return jsonResponse({ error: "provider not found" }, 404, req, config);
    const provider = config.providers[name]!;
    const hadMultiplier = Object.hasOwn(provider, "priceMultiplier");
    const previous = provider.priceMultiplier;
    // Sparse: null deletes the key, so an unset multiplier never appears in config.json.
    if (multiplier === null) delete provider.priceMultiplier;
    else provider.priceMultiplier = multiplier as number;
    try {
      // Applied again after reconciliation, so a disk edit of the same field cannot override it.
      withPriceMultiplierReplacement(config, name, multiplier as number | null, () => persistConfig(config));
    } catch (error) {
      if (!(error instanceof ConfigWritePublishedError)) {
        if (hadMultiplier) provider.priceMultiplier = previous;
        else delete provider.priceMultiplier;
      }
      throw error;
    }
    return jsonResponse({ ok: true, provider: name, multiplier: multiplier as number | null }, 200, req, config);
  }
  return null;
}

async function handleModelRoute4(shared: ModelRouteShared): Promise<Response | null> {
  const ctx = shared.ctx;
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const { persistConfig, convergeVisibleCatalogs } = shared;
if (url.pathname === "/api/pricing/refresh" && req.method === "POST") {
    // Forced full refresh of both public price lists; clears miss cooldowns. Per-source status
    // carries a short error code and never a response body.
    return jsonResponse({ ok: true, sources: await refreshPriceCatalogs({ force: true }) }, 200, req, config);
  }
  return null;
}

async function handleModelRoute5(shared: ModelRouteShared): Promise<Response | null> {
  const ctx = shared.ctx;
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const { persistConfig, convergeVisibleCatalogs } = shared;
const displayNameMatch = url.pathname.match(/^\/api\/providers\/([^/]+)\/model-display-names$/);
if (displayNameMatch && req.method === "PUT") {
    let name: string;
    try { name = decodeURIComponent(displayNameMatch[1]!); } catch { return jsonResponse({ error: "invalid provider encoding" }, 400); }
    if (name === "keys") return null;
    if (!hasOwnProvider(config.providers, name)) {
      return jsonResponse({ error: `provider '${name}' not found` }, 404, req, config);
    }
    let body: unknown;
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(body) || typeof body.modelId !== "string"
      || (body.displayName !== null && typeof body.displayName !== "string")) {
      return jsonResponse({ error: "modelId and displayName string or null are required" }, 400, req, config);
    }
    const modelId = body.modelId.trim();
    const displayName = typeof body.displayName === "string" ? body.displayName.trim() : null;
    if (!isValidModelDiscoveryModelId(modelId)) {
      return jsonResponse({ error: "modelId must be a valid model id" }, 400, req, config);
    }
    const validationError = displayName === null
      ? null
      : modelDisplayNamesConfigError({ [modelId]: displayName });
    if (validationError) return jsonResponse({ error: validationError }, 400, req, config);

    const provider = config.providers[name]!;
    const hadDisplayNames = Object.hasOwn(provider, "modelDisplayNames");
    const previousDisplayNames = provider.modelDisplayNames;
    const nextDisplayNames = Object.assign(
      Object.create(null) as Record<string, string>,
      previousDisplayNames ?? {},
    );
    if (displayName === null) delete nextDisplayNames[modelId];
    else nextDisplayNames[modelId] = displayName;
    const mergedValidationError = modelDisplayNamesConfigError(nextDisplayNames);
    if (mergedValidationError) return jsonResponse({ error: mergedValidationError }, 400, req, config);
    if (Object.keys(nextDisplayNames).length > 0) provider.modelDisplayNames = nextDisplayNames;
    else delete provider.modelDisplayNames;

    try {
      persistConfig(config);
    } catch (error) {
      if (hadDisplayNames) provider.modelDisplayNames = previousDisplayNames;
      else delete provider.modelDisplayNames;
      throw error;
    }
    clearModelCache(name);
    const catalogRefresh = await convergeCodexCatalog();
    const storedDisplayName = provider.modelDisplayNames?.[modelId] ?? null;
    if (catalogRefresh.status === "failed") {
      return jsonResponse({
        error: "model display name saved but catalog refresh failed",
        saved: true,
        provider: name,
        modelId,
        displayNameOverride: storedDisplayName,
        catalogRefresh,
      }, 503, req, config);
    }
    const row = (await listManagementModelRows(config)).find(candidate => (
      candidate.native !== true
      && candidate.custom !== true
      && candidate.provider === name
      && candidate.id === modelId
    ));
    return jsonResponse({
      ok: true,
      provider: name,
      modelId,
      displayName: row?.displayName ?? storedDisplayName ?? routedSlug(name, modelId),
      displayNameOverride: storedDisplayName,
      displayNameSource: row?.displayNameSource ?? (storedDisplayName ? "operator" : "fallback"),
      catalogRefresh,
    });
  }
  return null;
}

const routes = [handleModelRoute0, handleModelRoute1, handleModelRoute2, handleModelRoute3, handleModelRoute4, handleModelRoute5] as const;

export async function handleRouteFamily(shared: ModelRouteShared, _match?: RegExpMatchArray): Promise<Response | null> {
  return dispatchManagementRoute(shared.ctx, [
  { method: "*", path: /^(?:\/api\/catalog|\/api\/models|\/api\/providers\/[^/]+\/(?:model-costs|price-multiplier|model-display-names)|\/api\/pricing\/refresh)$/, handle: (_ctx, _match) => routes[0](shared) },
  { method: "*", path: /^(?:\/api\/catalog|\/api\/models|\/api\/providers\/[^/]+\/(?:model-costs|price-multiplier|model-display-names)|\/api\/pricing\/refresh)$/, handle: (_ctx, _match) => routes[1](shared) },
  { method: "*", path: /^(?:\/api\/catalog|\/api\/models|\/api\/providers\/[^/]+\/(?:model-costs|price-multiplier|model-display-names)|\/api\/pricing\/refresh)$/, handle: (_ctx, _match) => routes[2](shared) },
  { method: "*", path: /^(?:\/api\/catalog|\/api\/models|\/api\/providers\/[^/]+\/(?:model-costs|price-multiplier|model-display-names)|\/api\/pricing\/refresh)$/, handle: (_ctx, _match) => routes[3](shared) },
  { method: "*", path: /^(?:\/api\/catalog|\/api\/models|\/api\/providers\/[^/]+\/(?:model-costs|price-multiplier|model-display-names)|\/api\/pricing\/refresh)$/, handle: (_ctx, _match) => routes[4](shared) },
  { method: "*", path: /^(?:\/api\/catalog|\/api\/models|\/api\/providers\/[^/]+\/(?:model-costs|price-multiplier|model-display-names)|\/api\/pricing\/refresh)$/, handle: (_ctx, _match) => routes[5](shared) },
  ]);
}
