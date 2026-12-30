
































import { readConfigFileSnapshot } from "../../config/diagnostics";





import { notifyLiveConfigObservers, reconcileLiveStateStores } from "../../lib/state-store-registrations";



import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";



import type { ManagementContext } from "./context";
import { adoptStoredCombos, adoptStoredRows, adoptStoredWorkspace, comboRevision, usableHere, usedAsStored } from "./combo-takeover";
import { comboWriteExpired, comboWriteExpiredResponse, comboWriteFence, replaceComboWriteFence } from "./combo-write-fence";









import { dispatchManagementRoute } from "./route-dispatcher";
import { sparseComboConfig, CONFIG_BOOKKEEPING_WARNING, configSaveStateUnknownResponse, publishedComboWarning, adoptPublishedCombos, publishedPutResponse, publishedDeleteResponse, parseVisionSidecarTargets, assertStoredRevision, revisionConflictResponse, comboListResponse, ComboWriteExpired, ComboRevisionConflict } from "./combo-routes-support";

async function handleComboroutesRoute0(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
if (url.pathname === "/api/combos/verify" && req.method === "POST") {
    // Before the file is read: an earlier write is either in the file already or refused from now on.
    if (url.searchParams.get("fence") === "replace") replaceComboWriteFence();
    let notAdopted: string[] = [];
    const { source, config: persistedConfig } = readConfigFileSnapshot().diagnostics;
    if (source !== "file") return jsonResponse({ error: "authoritative config unavailable" }, 503);
    try {
      // Without a takeover the live config stays as it is. Earlier writes are settled all the same, and the combo at
      // fault stays open to a repair.
      const adopted = adoptStoredWorkspace(config, persistedConfig);
      const changed = adopted ?? [];
      if (!adopted) {
        notAdopted = Object.keys({ ...persistedConfig.combos, ...config.combos })
          .filter(id => !usedAsStored(config, persistedConfig, id) || !usableHere(config, persistedConfig, id)).sort();
      }
      if (changed.length > 0) {
        const { clearComboSelectionState, clearComboTargetCooldowns } = await import("../../combos");
        for (const id of changed) {
          clearComboSelectionState(id);
          clearComboTargetCooldowns(id);
        }
      }
      notifyLiveConfigObservers(config);
      reconcileLiveStateStores();
      await convergeCodexCatalog();
    } catch {
      return jsonResponse({ error: "authoritative config could not be adopted" }, 503);
    }
    return comboListResponse(config, notAdopted);
  }
  return null;
}

const routes = [handleComboroutesRoute0] as const;

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "*", path: /^\/api\/combos\/verify$/, handle: (_ctx, _match) => routes[0](ctx) },
  ]);
}
