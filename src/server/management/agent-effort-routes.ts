






import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";














import { mergeModelPinnedEfforts, modelPinnedEffortsConfigError } from "../../config/provider-validation";




import { captureConfigTopLevelRollback, parsedConfigRebaseDeletionKeys, projectConfigRebaseProvenance } from "../../config/rebase-provenance";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";



import {
  adoptPersistedClaudeCode,
  DEFAULT_SUBAGENT_MODELS,
  codexAutoStartEnabled,
  deleteConfigTopLevelKey,
  hasOwnProvider,
  isValidProviderName,
  loadConfig,
  multiAgentGuidanceEnabled,
  mutatePersistedConfig,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  saveConfigPreservingClaudeCode,
  subagentDefaultSyncEffective,
  validateConfigCandidate,
} from "../../config";























import type { OcxConfig, OcxCustomModel, OcxProviderConfig } from "../../types";







import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";



import { readManagementJsonBody, readOptionalManagementJsonBody, rethrowManagementBodyTooLarge, readManagementJsonObject, isJsonObject } from "./body";
import { managementInferencePort, type ManagementContext } from "./context";

import { dispatchManagementRoute } from "./route-dispatcher";
import { GROK_APPLY_JOIN_MS, grokApplyEncoder, grokApplyFlight, grokApplyHighWaterBytes, grokApplyTestHooks, runGrokApplyFlight, injectionModelOptions, applyDesktopBestEffort, GrokApplyBusyError, injectionModelView } from "./agent-settings-routes-support";

async function handleAgentsettingsroutesRoute0(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const autoApplyDesktopBestEffort = () => applyDesktopBestEffort(ctx);
if (url.pathname === "/api/effort-caps" && req.method === "GET") {
    const { CODEX_REASONING_LEVELS } = await import("../../reasoning-effort");
    return jsonResponse({
      effortCap: config.effortCap ?? null,
      subagentEffortCap: config.subagentEffortCap ?? null,
      modelPinnedEfforts: config.modelPinnedEfforts ?? {},
      efforts: CODEX_REASONING_LEVELS.map(l => l.effort),
    });
  }
  return null;
}

async function handleAgentsettingsroutesRoute1(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const autoApplyDesktopBestEffort = () => applyDesktopBestEffort(ctx);
if (url.pathname === "/api/effort-caps" && req.method === "PUT") {
    let body: unknown;
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonResponse({ error: "effort caps body must be a plain object" }, 400);
    }
    const patch = body as Record<string, unknown>;
    const { isCodexReasoningEffort } = await import("../../reasoning-effort");
    const prepare = () => {
      const draft = { ...projectConfigRebaseProvenance(config) };
      const touched: (keyof OcxConfig)[] = [];
      for (const key of ["effortCap", "subagentEffortCap"] as const) {
        if (!Object.hasOwn(patch, key)) continue;
        const value = patch[key];
        if (value === null || value === "") deleteConfigTopLevelKey(draft, key);
        else if (typeof value === "string" && isCodexReasoningEffort(value)) draft[key] = value;
        else return jsonResponse({ error: "caps must be valid reasoning efforts or null" }, 400);
        touched.push(key);
      }
      if (Object.hasOwn(patch, "modelPinnedEfforts")) {
        const error = modelPinnedEffortsConfigError(patch.modelPinnedEfforts, "modelPinnedEfforts", true);
        if (error) return jsonResponse({ error }, 400);
        const pins = mergeModelPinnedEfforts(config.modelPinnedEfforts, patch.modelPinnedEfforts);
        if (pins) draft.modelPinnedEfforts = pins;
        else deleteConfigTopLevelKey(draft, "modelPinnedEfforts");
        touched.push("modelPinnedEfforts");
      }
      const validation = validateConfigCandidate(draft);
      if (!validation.ok) return jsonResponse({ error: validation.error }, 400);
      if (touched.some(key => !Object.hasOwn(draft, key)) && config.configRebaseProvenance !== undefined
        && parsedConfigRebaseDeletionKeys(config) === null) {
        return jsonResponse({ error: "unsupported config deletion provenance" }, 409);
      }
      const projected = projectConfigRebaseProvenance(draft);
      touched.push("configRebaseProvenance");
      return { touched, projected };
    };
    const checked = prepare();
    if (checked instanceof Response) return checked;
    const { oweOfferRefresh, refreshOffers, watchPersistentOffers } = await import("../catalog-download");
    const offersChanged = watchPersistentOffers(config);
    const refusal = await settleConfigRoot(configRoot(), () => {
      const prepared = prepare();
      if (prepared instanceof Response) return prepared;
      const { touched, projected } = prepared;
      const rollback = captureConfigTopLevelRollback(config, touched);
      try {
        for (const key of touched) {
          if (Object.hasOwn(projected, key)) Object.defineProperty(config, key, {
            value: projected[key], writable: true, enumerable: true, configurable: true,
          });
          else deleteConfigTopLevelKey(config, key);
        }
        (deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode)(config);
      } catch (error) {
        if (!(error instanceof ConfigWritePublishedError)) rollback();
        else oweOfferRefresh(config, offersChanged());
        throw error;
      }
      return null;
    });
    if (refusal) return refusal;
    return jsonResponse({
      ok: true,
      ...await refreshOffers(config, offersChanged(), async () => await convergeCodexCatalog()),
      effortCap: config.effortCap ?? null,
      subagentEffortCap: config.subagentEffortCap ?? null,
      ...(config.modelPinnedEfforts ? { modelPinnedEfforts: config.modelPinnedEfforts } : {}),
    });
  }
  return null;
}

const routes = [handleAgentsettingsroutesRoute0, handleAgentsettingsroutesRoute1] as const;

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "*", path: /^\/api\/effort-caps$/, handle: (_ctx, _match) => routes[0](ctx) },
    { method: "*", path: /^\/api\/effort-caps$/, handle: (_ctx, _match) => routes[1](ctx) },
  ]);
}
