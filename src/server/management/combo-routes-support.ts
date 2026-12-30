



import type { CatalogDisposition } from "../../codex/convergence-types";




























import { readConfigFileSnapshot } from "../../config/diagnostics";

import { adoptPersistedCombos, adoptPublishedBaseline, adoptPublishedConfigSnapshot } from "../../config/live-reconcile";
import {
  customRowInputModalities,
  isVisionSidecarConsumer,
  modelAcceptsImageInput,
} from "../../vision/eligibility";
import type { OcxClaudeCodeConfig, OcxComboConfig, OcxConfig, OcxCustomModel, OcxProviderConfig, OcxComboCooldownWaitPolicy } from "../../types";

import { notifyLiveConfigObservers, reconcileLiveStateStores } from "../../lib/state-store-registrations";



import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";

import { isPlainRecord, parseDebugLogQuery, tokPerSecondResult, unavailableCostReason, costResult, requestLogDto, stripRegistryOnlyStaticHeaders, fetchAllModels } from "./shared";

import type { ManagementContext } from "./context";
import { adoptStoredCombos, adoptStoredRows, adoptStoredWorkspace, comboRevision, usableHere, usedAsStored } from "./combo-takeover";
import { comboWriteExpired, comboWriteExpiredResponse, comboWriteFence, replaceComboWriteFence } from "./combo-write-fence";




import { COMBO_DEFAULT_WAIT_FOR_COOLDOWN_MS } from "../../combos";
import { clearConfigObjectChildDeletionIntent, clearConfigTopLevelDeletionIntent, deleteConfigObjectChildKey } from "../../config/rebase-provenance";



export function sparseComboConfig<T extends {
  cooldownMs?: number;
  waitForCooldownMs?: number;
  cooldownWaitPolicy?: OcxComboCooldownWaitPolicy | null;
  imageInput?: "auto" | "disabled";
  reasoningEffortMode?: "strict" | "adaptive";
  defaultEffortMode?: "fallback" | "force";
  jevEffortMode?: "decide" | "client";
  capabilityPolicy?: "intersection" | "union";
  contextWindowPolicy?: "min" | "max";
  onUnservable?: "degrade" | "reject";
}>(combo: T): Omit<T, "cooldownMs" | "waitForCooldownMs" | "cooldownWaitPolicy" | "imageInput" | "reasoningEffortMode" | "defaultEffortMode" | "jevEffortMode" | "capabilityPolicy" | "contextWindowPolicy" | "onUnservable"> & {
  cooldownMs?: number;
  waitForCooldownMs?: number;
  cooldownWaitPolicy?: OcxComboCooldownWaitPolicy;
  imageInput?: "disabled";
  reasoningEffortMode?: "adaptive";
  defaultEffortMode?: "force";
  jevEffortMode?: "client";
  capabilityPolicy?: "union";
  contextWindowPolicy?: "max";
  onUnservable?: "reject";
} {
  const {
    cooldownMs,
    waitForCooldownMs,
    cooldownWaitPolicy,
    imageInput,
    reasoningEffortMode,
    defaultEffortMode,
    jevEffortMode,
    capabilityPolicy,
    contextWindowPolicy,
    onUnservable,
    ...rest
  } = combo;
  return {
    ...rest,
    ...(cooldownMs !== undefined ? { cooldownMs } : {}),
    ...(cooldownWaitPolicy ? { cooldownWaitPolicy } : {}),
    ...(waitForCooldownMs !== undefined && waitForCooldownMs !== COMBO_DEFAULT_WAIT_FOR_COOLDOWN_MS
      ? { waitForCooldownMs }
      : {}),
    ...(imageInput === "disabled" ? { imageInput: "disabled" as const } : {}),
    ...(reasoningEffortMode === "adaptive" ? { reasoningEffortMode: "adaptive" as const } : {}),
    ...(defaultEffortMode === "force" ? { defaultEffortMode: "force" as const } : {}),
    ...(jevEffortMode === "client" ? { jevEffortMode: "client" as const } : {}),
    ...(capabilityPolicy === "union" ? { capabilityPolicy: "union" as const } : {}),
    ...(contextWindowPolicy === "max" ? { contextWindowPolicy: "max" as const } : {}),
    ...(onUnservable === "reject" ? { onUnservable: "reject" as const } : {}),
  };
}

interface VisionSidecarTarget {
  provider: string;
  model: string;
}

export class ComboWriteExpired extends Error {}

export class ComboRevisionConflict extends Error {
  constructor(readonly stored?: Readonly<Record<string, OcxComboConfig>>) { super("combo revision conflict"); }
}

export const CONFIG_BOOKKEEPING_WARNING = "config_bookkeeping_failed" as const;

export function configSaveStateUnknownResponse(req: Request, config: OcxConfig): Response {
  return jsonResponse({
    error: "Combo save state is unknown; reload the Combos page before editing again",
    code: "config_save_state_unknown",
    published: true,
  }, 409, req, config);
}

export function publishedComboWarning(catalogRefresh: CatalogDisposition = {
  status: "skipped", reason: "not-requested", retryable: true,
}) {
  return {
    ok: true,
    success: true,
    published: true,
    warning: CONFIG_BOOKKEEPING_WARNING,
    bookkeepingError: { code: CONFIG_BOOKKEEPING_WARNING },
    catalogRefresh,
  };
}

export function adoptPublishedCombos(
  config: OcxConfig,
  persistedConfig: OcxConfig | undefined,
  persisted: Readonly<Record<string, OcxComboConfig>>,
  ids: readonly string[],
  clearSelection: (id: string) => void,
  clearCooldown: (id: string) => void,
): boolean {
  let adopted = true;
  try {
    if (persistedConfig) adoptPublishedConfigSnapshot(config, persistedConfig);
    adoptStoredCombos(config, persisted, ids);
    // Advance the live-save baseline even when the live row already equals disk. Otherwise
    // a later external reversal can be mistaken for pending live intent and overwritten.
    adoptPersistedCombos(config, persisted, ids);
  } catch {
    adopted = false;
  }
  notifyLiveConfigObservers(config);
  try { reconcileLiveStateStores(); } catch { /* publication remains authoritative */ }
  for (const id of ids) {
    try { clearSelection(id); } catch { /* cleanup is retryable bookkeeping */ }
    try { clearCooldown(id); } catch { /* cleanup is retryable bookkeeping */ }
  }
  return adopted;
}

export async function publishedPutResponse(
  req: Request,
  config: OcxConfig,
  persistedConfig: OcxConfig,
  persisted: Readonly<Record<string, OcxComboConfig>>,
  id: string,
  sourceId: string,
  stored: OcxComboConfig,
  publicModel: string,
  sidecarTargets: readonly VisionSidecarTarget[],
  sidecarWriteTargets: readonly VisionSidecarTarget[],
  persistedRaw: string | undefined,
  clearSelection: (id: string) => void,
  clearCooldown: (id: string) => void,
  convergeCodexCatalog: () => Promise<CatalogDisposition>,
  syncClaudeAgentDefs?: () => Promise<void>,
): Promise<Response> {
  const durable = persisted[id];
  const followUp = async (): Promise<CatalogDisposition> => {
    let catalogRefresh: CatalogDisposition;
    try {
      catalogRefresh = await convergeCodexCatalog();
    } catch {
      catalogRefresh = { status: "failed", reason: "internal", phase: "gather", retryable: true, partialWrite: false };
    }
    if (syncClaudeAgentDefs) {
      try { await syncClaudeAgentDefs(); } catch { /* retryable follow-up bookkeeping */ }
    }
    return catalogRefresh;
  };
  if (!durable || comboRevision(durable) !== comboRevision(stored)
    || (sourceId !== id && Object.hasOwn(persisted, sourceId))) {
    adoptPublishedCombos(config, persistedConfig, persisted, sourceId === id ? [id] : [sourceId, id], clearSelection, clearCooldown);
    await followUp();
    return configSaveStateUnknownResponse(req, config);
  }
  const adopted = adoptPublishedCombos(config, persistedConfig, persisted, sourceId === id ? [id] : [sourceId, id], clearSelection, clearCooldown);
  if (!adopted) {
    await followUp();
    return configSaveStateUnknownResponse(req, config);
  }
  const sidecarConfirmed = sidecarTargets.every(({ provider, model }) => {
    const capability = persistedConfig.providers?.[provider]?.modelCapabilities?.[model]?.inputModalities;
    let rawParseSuccess = false;
    let rawCapabilityPresent = false;
    let rawExact = false;
    if (persistedRaw) {
      try {
        const raw = JSON.parse(persistedRaw.replace(/^\uFEFF/, "")) as { providers?: Record<string, { modelCapabilities?: Record<string, { inputModalities?: unknown }> }> };
        rawParseSuccess = true;
        const input = raw.providers?.[provider]?.modelCapabilities?.[model]?.inputModalities;
        rawCapabilityPresent = input !== undefined;
        rawExact = Array.isArray(input) && input.length === 1 && input[0] === "text";
      } catch { /* malformed raw evidence cannot prove the declaration */ }
    }
    const requiresExactWrite = sidecarWriteTargets.some(target => target.provider === provider && target.model === model);
    return (rawExact && capability?.length === 1 && capability[0] === "text"
      && isVisionSidecarConsumer(config, provider, model))
      || (!requiresExactWrite && rawParseSuccess && !rawCapabilityPresent && capability === undefined
        && isVisionSidecarConsumer(config, provider, model));
  });
  if (!sidecarConfirmed) {
    await followUp();
    return configSaveStateUnknownResponse(req, config);
  }
  const catalogRefresh = await followUp();
  return jsonResponse({
    ...publishedComboWarning(catalogRefresh),
    id,
    model: publicModel,
    combo: { ...sparseComboConfig(durable), revision: comboRevision(durable) },
  }, 200, req, config);
}

export async function publishedDeleteResponse(
  req: Request,
  config: OcxConfig,
  persistedConfig: OcxConfig,
  persisted: Readonly<Record<string, OcxComboConfig>>,
  id: string,
  clearSelection: (id: string) => void,
  clearCooldown: (id: string) => void,
  convergeCodexCatalog: () => Promise<CatalogDisposition>,
): Promise<Response> {
  const followUp = async (): Promise<CatalogDisposition> => {
    try { return await convergeCodexCatalog(); }
    catch { return { status: "failed", reason: "internal", phase: "gather", retryable: true, partialWrite: false }; }
  };
  // The deletion is on disk. A combo with this ID that is there now was stored later.
  clearConfigObjectChildDeletionIntent(config, "combos", [id]);
  const finalDelete = config.combos === undefined || Object.keys(config.combos).length === 0;
  if (finalDelete && Object.keys(persisted).length > 0) {
    // Another writer created a combo before recovery read disk. Consume an older deletion
    // of the whole block first so authoritative adoption retains that newer combo map.
    clearConfigTopLevelDeletionIntent(config, ["combos"]);
    adoptPublishedCombos(config, persistedConfig, persisted, [id], clearSelection, clearCooldown);
    adoptPersistedCombos(config, persisted, Object.keys(persisted));
    clearConfigTopLevelDeletionIntent(config, ["combos"]);
    await followUp();
    return configSaveStateUnknownResponse(req, config);
  }
  if (Object.hasOwn(persisted, id)) {
    adoptPublishedCombos(config, persistedConfig, persisted, [id], clearSelection, clearCooldown);
    await followUp();
    return configSaveStateUnknownResponse(req, config);
  }
  const adopted = adoptPublishedCombos(config, persistedConfig, persisted, [id], clearSelection, clearCooldown);
  if (!adopted) {
    await followUp();
    return configSaveStateUnknownResponse(req, config);
  }
  // A later cooperating save must not apply an older deletion of the whole block to a new combo.
  clearConfigTopLevelDeletionIntent(config, ["combos"]);
  const catalogRefresh = await followUp();
  return jsonResponse({ id, ...publishedComboWarning(catalogRefresh) }, 200, req, config);
}

export function parseVisionSidecarTargets(
  raw: unknown,
  comboTargetKeys: ReadonlySet<string>,
): { targets?: VisionSidecarTarget[]; error?: string } {
  if (raw === undefined) return {};
  if (!Array.isArray(raw)) return { error: "visionSidecarTargets must be an array" };
  const seen = new Set<string>();
  const targets: VisionSidecarTarget[] = [];
  for (const entry of raw) {
    if (!isPlainRecord(entry)) return { error: "visionSidecarTargets entries must be objects" };
    const provider = typeof entry.provider === "string" ? entry.provider.trim() : "";
    const model = typeof entry.model === "string" ? entry.model.trim() : "";
    if (!provider || !model) {
      return { error: "visionSidecarTargets entries must have nonblank provider and model" };
    }
    const key = `${provider}/${model}`;
    if (!comboTargetKeys.has(key)) {
      return { error: `visionSidecarTargets entry "${key}" is not a target of this combo` };
    }
    if (seen.has(key)) continue;
    seen.add(key);
    targets.push({ provider, model });
  }
  return { targets };
}

export function assertStoredRevision(config: OcxConfig, id: string, revision: string): void {
  const persisted = readConfigFileSnapshot({ passive: true }).diagnostics;
  if (persisted.source !== "file") throw new Error("config unavailable");
  const stored = persisted.config.combos ?? {};
  const live = config.combos?.[id];
  if (!live || comboRevision(live) !== revision || !Object.hasOwn(stored, id) || comboRevision(stored[id]!) !== revision) {
    throw new ComboRevisionConflict(stored);
  }
}

export async function revisionConflictResponse(
  { config, convergeCodexCatalog }: Pick<ManagementContext, "config" | "convergeCodexCatalog">,
  conflict: ComboRevisionConflict,
  ids: readonly string[],
): Promise<Response> {
  let adopted: string[] = [];
  const { source, config: persisted } = readConfigFileSnapshot({ passive: true }).diagnostics;
  if (conflict.stored && source === "file") {
    try { adopted = adoptStoredRows(config, persisted, ids) ?? []; }
    catch { /* the refusal stands, and the page reads the combos again */ }
  }
  if (adopted.length > 0) {
    // Same follow-up as a save: runtime state and the catalog track the adopted rows.
    const { clearComboSelectionState, clearComboTargetCooldowns } = await import("../../combos");
    notifyLiveConfigObservers(config);
    reconcileLiveStateStores();
    for (const adoptedId of adopted) {
      clearComboSelectionState(adoptedId);
      clearComboTargetCooldowns(adoptedId);
    }
    await convergeCodexCatalog();
  }
  return jsonResponse({ error: "combo revision conflict", code: "combo_revision_conflict" }, 409);
}

export async function comboListResponse(config: OcxConfig, notAdopted: readonly string[] = []): Promise<Response> {
  const { comboPublicModelId, getCombo, listComboIds } = await import("../../combos");
  const { configuredComboProviderBilling } = await import("../../combos/billing");
  return jsonResponse({
    writeFence: comboWriteFence(),
    // Combos that differ between the file and the proxy. Their rows here, or the lack of one, prove nothing about the file.
    ...(notAdopted.length > 0 ? { notAdopted } : {}),
    combos: listComboIds(config).map(id => {
      const combo = getCombo(config, id)!;
      return {
        id,
        model: comboPublicModelId(id, combo),
        ...sparseComboConfig(combo),
        revision: comboRevision(config.combos![id]!),
      };
    }),
    // The dashboard labels targets with the billing class the quota-only dispatcher applies.
    providerBilling: Object.fromEntries(Object.entries(config.providers)
      .map(([name, provider]) => [name, configuredComboProviderBilling({ ...provider, name })])),
  });
}
