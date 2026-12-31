import { isConfigWriteRefusal } from "../../config/write-refusal";





import {
  DEFAULT_SUBAGENT_MODELS,
  codexAutoStartEnabled,
  hasOwnProvider,
  isValidProviderName,
  multiAgentGuidanceEnabled,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  saveConfigPreservingClaudeCode,
} from "../../config";

























import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { readConfigFileSnapshot } from "../../config/diagnostics";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { adoptPersistedCombos, adoptPublishedBaseline, adoptPublishedConfigSnapshot } from "../../config/live-reconcile";



import { notifyLiveConfigObservers, reconcileLiveStateStores } from "../../lib/state-store-registrations";



import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";



import type { ManagementContext } from "./context";

import { comboWriteExpired, comboWriteExpiredResponse, comboWriteFence, replaceComboWriteFence } from "./combo-write-fence";


import { decisionModelRouteError, normalizeDecisionModelSelector } from "./decision-model-validation";
import { comboConfigIssues, resolveComboId } from "../../combos/types";

import { clearConfigObjectChildDeletionIntent, clearConfigTopLevelDeletionIntent, deleteConfigObjectChildKey } from "../../config/rebase-provenance";



import { dispatchManagementRoute } from "./route-dispatcher";
import { sparseComboConfig, CONFIG_BOOKKEEPING_WARNING, configSaveStateUnknownResponse, publishedComboWarning, adoptPublishedCombos, publishedPutResponse, publishedDeleteResponse, parseVisionSidecarTargets, assertStoredRevision, revisionConflictResponse, comboListResponse, ComboWriteExpired, ComboRevisionConflict } from "./combo-routes-support";

async function handleComboroutesRoute0(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/combos" && req.method === "DELETE") {
    const id = url.searchParams.get("id")?.trim();
    if (!id) return jsonResponse({ error: "id query param is required" }, 400);
    const unknown = () => Object.hasOwn(config.combos ?? {}, id) ? null : jsonResponse({ error: "unknown combo" }, 404);
    const missing = unknown();
    if (missing) return missing;
    const ifRevision = url.searchParams.get("ifRevision");
    const dependents = Object.entries(config.combos ?? {}).filter(([otherId, combo]) =>
      otherId !== id && typeof combo.decisionModel === "string"
      && resolveComboId(config, normalizeDecisionModelSelector(config, combo.decisionModel.trim())) === id,
    ).map(([otherId]) => otherId);
    if (dependents.length) {
      return jsonResponse({ error: `combo "${id}" is referenced by decisionModel in combos: ${dependents.join(", ")}`,
        code: "combo_has_dependent_combos", combos: dependents }, 409);
    }
    const { clearComboSelectionState, clearComboTargetCooldowns } = await import("../../combos");
    if (comboWriteExpired(url)) return comboWriteExpiredResponse(ctx);
    const removed = unknown();
    if (removed) return removed;
    const deletedCombo = structuredClone(config.combos![id]!);
    let saved = false;
    try {
      withConfigMutationLockSync(() => {
        if (ifRevision !== null) assertStoredRevision(config, id, ifRevision);
        // Not the whole block, even for the last one: another process may have stored a combo this one has not seen.
        deleteConfigObjectChildKey(config, "combos", id);
        saveConfigPreservingClaudeCode(config);
        saved = true;
      });
    } catch (cause) {
      if (cause instanceof ComboRevisionConflict) return revisionConflictResponse(ctx, cause, [id]);
      const error = saved && !(cause instanceof ConfigWritePublishedError) ? new ConfigWritePublishedError(cause) : cause;
      // The refusal boundary takes the deletion back and answers with the reason.
      if (isConfigWriteRefusal(error)) throw error;
      if (!(error instanceof ConfigWritePublishedError)) {
        (config.combos ??= {})[id] = deletedCombo;
        clearConfigObjectChildDeletionIntent(config, "combos", [id]);
        return jsonResponse({ error: "combo could not be deleted" }, 500);
      }
      adoptPublishedBaseline(config, error);
      try {
        const persisted = readConfigFileSnapshot().diagnostics;
        if (persisted.source !== "file") {
          notifyLiveConfigObservers(config);
          try { await convergeCodexCatalog(); } catch { /* retryable follow-up */ }
          return configSaveStateUnknownResponse(req, config);
        }
        return await publishedDeleteResponse(req, config, persisted.config, persisted.config.combos ?? {}, id,
          clearComboSelectionState, clearComboTargetCooldowns, convergeCodexCatalog);
      } catch {
        notifyLiveConfigObservers(config);
        try { await convergeCodexCatalog(); } catch { /* retryable follow-up */ }
        return configSaveStateUnknownResponse(req, config);
      }
    }
    reconcileLiveStateStores();
    clearComboSelectionState(id);
    clearComboTargetCooldowns(id);
    const catalogRefresh = await convergeCodexCatalog();
    return jsonResponse({ success: true, id, catalogRefresh });
  }
  return null;
}

const routes = [handleComboroutesRoute0] as const;

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "*", path: /^\/api\/combos$/, handle: (_ctx, _match) => routes[0](ctx) },
  ]);
}
