import { saveConfigPreservingClaudeCode } from "../../config";
import { readConfigFileSnapshot } from "../../config/diagnostics";
import { adoptPublishedBaseline } from "../../config/live-reconcile";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { mergeModelCapabilities, modelCapabilitiesConfigError } from "../../config/provider-validation";
import { isConfigWriteRefusal } from "../../config/write-refusal";
import { notifyLiveConfigObservers, reconcileLiveStateStores } from "../../lib/state-store-registrations";
import type { OcxConfig } from "../../types";
import { jsonResponse } from "../auth-cors";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import {
  ComboRevisionConflict,
  ComboWriteExpired,
  configSaveStateUnknownResponse,
  publishedPutResponse,
  revisionConflictResponse,
  sparseComboConfig,
} from "./combo-routes-support";
import { comboRevision } from "./combo-takeover";
import { comboWriteExpired, comboWriteExpiredResponse } from "./combo-write-fence";
import { parseComboWrite, prepareComboWrite, type ComboWritePlan } from "./combo-write-validation";
import type { ManagementContext } from "./context";
import { commitProviderPatch } from "./provider-patch-transaction";
import { dispatchManagementRoute } from "./route-dispatcher";

type ComboState = Pick<typeof import("../../combos"), "clearComboSelectionState" | "clearComboTargetCooldowns">;

function assertWriteConditions({ config, url, deps }: ManagementContext, plan: ComboWritePlan): void {
  const { id, sourceId, renameFrom, ifRevision, ifAbsent } = plan;
  if (comboWriteExpired(url)) throw new ComboWriteExpired("combo write expired");
  const current = config.combos?.[sourceId];
  if (ifRevision !== undefined && (!current || comboRevision(current) !== ifRevision)) throw new ComboRevisionConflict();
  if (ifAbsent && current) throw new ComboRevisionConflict();
  if ((ifRevision !== undefined || ifAbsent) && !deps.saveConfigPreservingClaudeCode) {
    const persisted = readConfigFileSnapshot({ passive: true }).diagnostics;
    if (persisted.source !== "file") throw new Error("config unavailable");
    const storedCombos = persisted.config.combos ?? {};
    if (ifAbsent) {
      if (Object.hasOwn(storedCombos, id)) throw new ComboRevisionConflict(storedCombos);
    } else {
      const durable = storedCombos[sourceId];
      if (!durable || comboRevision(durable) !== ifRevision) throw new ComboRevisionConflict(storedCombos);
      // A conditional rename also needs the destination to be free in the stored config.
      if (renameFrom && Object.hasOwn(storedCombos, id)) throw new ComboRevisionConflict(storedCombos);
    }
  }
}

function migrateReferences(config: OcxConfig, migratedModels: Map<string, string>): boolean {
  if (!migratedModels.size) return false;
  let shouldSyncClaudeAgentDefs = false;
  const migrateReference = (model: string): string => migratedModels.get(model) ?? model;
  const migrateAgentReference = (model: string): string => {
    const migrated = migrateReference(model);
    if (migrated !== model) shouldSyncClaudeAgentDefs = true;
    return migrated;
  };
  if (config.subagentModels) {
    config.subagentModels = [...new Set(config.subagentModels.map(migrateAgentReference))];
  }
  if (config.injectionModel && migratedModels.has(config.injectionModel)) {
    config.injectionModel = migrateReference(config.injectionModel);
  }
  if (config.shadowCallIntercept?.model && migratedModels.has(config.shadowCallIntercept.model)) {
    config.shadowCallIntercept = {
      ...config.shadowCallIntercept,
      model: migrateReference(config.shadowCallIntercept.model),
    };
  }
  if (config.claudeCode) {
    const claudeCode = { ...config.claudeCode };
    for (const field of ["model", "smallFastModel"] as const) {
      if (claudeCode[field]) claudeCode[field] = migrateAgentReference(claudeCode[field]);
    }
    if (claudeCode.tierModels) {
      claudeCode.tierModels = Object.fromEntries(
        Object.entries(claudeCode.tierModels).map(([tier, model]) => [tier, migrateAgentReference(model)]),
      );
    }
    if (claudeCode.modelMap) {
      claudeCode.modelMap = Object.fromEntries(
        Object.entries(claudeCode.modelMap).map(([source, model]) => [source, migrateAgentReference(model)]),
      );
    }
    if (claudeCode.intercept?.modelMap) {
      claudeCode.intercept = {
        ...claudeCode.intercept,
        modelMap: Object.fromEntries(
          Object.entries(claudeCode.intercept.modelMap).map(([pickerId, route]) => [pickerId, migrateAgentReference(route)]),
        ),
      };
    }
    config.claudeCode = claudeCode;
  }
  return shouldSyncClaudeAgentDefs;
}

function applySidecarPatches(config: OcxConfig, patches: ComboWritePlan["sidecar"]["patches"]): void {
  for (const [providerName, patch] of patches) {
    const provider = config.providers?.[providerName];
    if (!provider) continue;
    const capabilities = mergeModelCapabilities(provider.modelCapabilities, patch);
    // Re-check under the config lock: a concurrent edit may have grown the map since
    // the pre-check, and an oversized map must never be published.
    if (capabilities && modelCapabilitiesConfigError(capabilities)) {
      throw new Error("modelCapabilities would exceed its limit");
    }
    if (capabilities === undefined) delete provider.modelCapabilities;
    else provider.modelCapabilities = capabilities;
  }
}

async function publishedWriteResponse(
  { req, config, convergeCodexCatalog, syncClaudeAgentDefsBestEffort }: ManagementContext,
  { id, sourceId, stored, newPublicModel, sidecar }: ComboWritePlan,
  { clearComboSelectionState, clearComboTargetCooldowns }: ComboState,
  shouldSyncClaudeAgentDefs: boolean,
): Promise<Response> {
  const sync = shouldSyncClaudeAgentDefs ? syncClaudeAgentDefsBestEffort : undefined;
  try {
    const snapshot = readConfigFileSnapshot();
    const persisted = snapshot.diagnostics;
    if (persisted.source === "file") {
      return await publishedPutResponse(
        req, config, persisted.config, persisted.config.combos ?? {}, id, sourceId, stored, newPublicModel,
        sidecar.targets,
        sidecar.targets.filter(({ provider, model }) => Object.hasOwn(sidecar.patches.get(provider) ?? {}, model)),
        snapshot.raw, clearComboSelectionState, clearComboTargetCooldowns, convergeCodexCatalog, sync,
      );
    }
  } catch { /* Publication is authoritative but the durable row could not be confirmed. */ }
  notifyLiveConfigObservers(config);
  try { await convergeCodexCatalog(); } catch { /* retryable follow-up */ }
  if (sync) try { await sync(); } catch { /* retryable follow-up */ }
  return configSaveStateUnknownResponse(req, config);
}

async function savedComboResponse(
  { config, convergeCodexCatalog, syncClaudeAgentDefsBestEffort }: ManagementContext,
  { id, renameFrom, newPublicModel }: ComboWritePlan,
  { clearComboSelectionState, clearComboTargetCooldowns }: ComboState,
  shouldSyncClaudeAgentDefs: boolean,
): Promise<Response> {
  const saved = structuredClone(config.combos![id]!);
  reconcileLiveStateStores();
  clearComboSelectionState(id);
  clearComboTargetCooldowns(id);
  if (renameFrom) {
    clearComboSelectionState(renameFrom);
    clearComboTargetCooldowns(renameFrom);
  }
  const catalogRefresh = await convergeCodexCatalog();
  if (shouldSyncClaudeAgentDefs) await syncClaudeAgentDefsBestEffort();
  return jsonResponse({
    success: true, id, model: newPublicModel,
    combo: { ...sparseComboConfig(saved), revision: comboRevision(saved) },
    catalogRefresh,
  });
}

function persistCombo(ctx: ManagementContext, plan: ComboWritePlan, state: ComboState): Promise<Response> | Response {
  const { config, deps } = ctx;
  const { id, sourceId, oldDisabledSelectors, newDisabledModel } = plan;
  let shouldSyncClaudeAgentDefs = false;
  try {
    commitProviderPatch(config, () => {
      assertWriteConditions(ctx, plan);
      config.combos = plan.nextCombos;
      shouldSyncClaudeAgentDefs = migrateReferences(config, plan.migratedModels);
      if (oldDisabledSelectors.size > 0 && config.disabledModels) {
        config.disabledModels = [...new Set(config.disabledModels.map(model => (
          oldDisabledSelectors.has(model) ? newDisabledModel : model
        )))];
      }
      applySidecarPatches(config, plan.sidecar.patches);
    }, deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode);
  } catch (error) {
    if (error instanceof ComboWriteExpired) return comboWriteExpiredResponse(ctx);
    if (error instanceof ComboRevisionConflict) {
      // The transaction has rolled back; adopt only after it, or the rollback would undo it.
      return revisionConflictResponse(ctx, error, [sourceId, id]);
    }
    if (isConfigWriteRefusal(error)) throw error;
    if (!(error instanceof ConfigWritePublishedError)) {
      return jsonResponse({ error: "combo could not be saved" }, 500);
    }
    adoptPublishedBaseline(config, error);
    return publishedWriteResponse(ctx, plan, state, shouldSyncClaudeAgentDefs);
  }
  return savedComboResponse(ctx, plan, state, shouldSyncClaudeAgentDefs);
}

async function putCombo(ctx: ManagementContext): Promise<Response> {
  let body: unknown;
  try {
    body = await readManagementJsonBody(ctx.req);
  } catch (error) {
    rethrowManagementBodyTooLarge(error);
    return jsonResponse({ error: "invalid JSON body" }, 400);
  }
  const input = parseComboWrite(ctx.config, body);
  if (input instanceof Response) return input;
  const state = await import("../../combos");
  const plan = prepareComboWrite(ctx.config, input);
  if (plan instanceof Response) return plan;
  return persistCombo(ctx, plan, state);
}

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "PUT", path: "/api/combos", handle: putCombo },
  ]);
}
