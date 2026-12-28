import { isConfigWriteRefusal } from "../../config/write-refusal";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { CatalogModel } from "../../codex/catalog";
import type { CatalogDisposition } from "../../codex/convergence-types";
import { catalogModelSlug, invalidateCodexModelsCache, nativeModelRows, uniqueCatalogModelsForPublicList } from "../../codex/catalog";
import {
  DEFAULT_SUBAGENT_MODELS,
  codexAutoStartEnabled,
  deleteConfigTopLevelKey,
  hasOwnProvider,
  isValidProviderName,
  multiAgentGuidanceEnabled,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  saveConfigPreservingClaudeCode,
} from "../../config";
import {
  clearLoginState,
  getLoginStatus,
  isPublicOAuthProvider,
  listOAuthProviders,
  startLoginFlow,
  submitManualLoginCode,
  upsertOAuthProvider,
} from "../../oauth";
import { removeCredential } from "../../oauth/store";
import { providerDestinationResolvedError } from "../../lib/destination-policy";
import { enrichProviderFromCatalog, listKeyLoginProviders } from "../../oauth/key-providers";
import { deriveProviderPresets } from "../../providers/derive";
import { providerCodexAccountMode } from "../../providers/registry";
import { routedSlug, slugEquals } from "../../providers/slug-codec";
import { clearProviderQuotaCache, fetchProviderQuotaReports } from "../../providers/quota";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import {
  CODEX_ACCOUNT_NAMESPACE_COMBO_ALIAS_COLLISION_ERROR,
  codexAccountNamespaceAccountId,
  codexAccountNamespaceForModel,
} from "../../codex/account-namespace-match";
import { clearThreadAccountMap } from "../../codex/routing";
import { primeCodexPoolQuotas } from "../../codex/auth-api";
import { DEFAULT_PROVIDER_CONTEXT_CAP, globalContextCapValue, providerContextCap, providerContextCaps, setAllProviderContextCaps, setGlobalContextCapValue, setProviderContextCap } from "../../providers/context-cap";
import { resolveCodexHomeDir } from "../../codex/home";
import { readUsageEntries } from "../../usage/log";
import { getUsageDebugLogEntries } from "../../usage/debug";
import { parseRange, parseUsageSurface, summarizeUsage } from "../../usage/summary";
import { stripCodexRuntimeProviderFields } from "../../codex/auth-context";
import { getProviderRegistryEntry } from "../../providers/registry";
import { getDebugLogEntries } from "../../lib/debug-log-buffer";
import { getInjectionDebugLogEntries } from "../../lib/injection-debug-log";
import {
  clearDebugSettings,
  clearDebugSetting,
  getDebugSettings,
  setDebugSettings,
  type DebugFlag,
} from "../../lib/debug-settings";
import { mergeModelCapabilities, modelCapabilitiesConfigError } from "../../config/provider-validation";
import { modelRecordValue } from "../../reasoning-effort";
import { commitProviderPatch } from "./provider-patch-transaction";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { readConfigFileSnapshot } from "../../config/diagnostics";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { adoptPersistedCombos, adoptPersistedConfigField, adoptPublishedConfigSnapshot, projectPublishedConfigForManagement } from "../../config/live-reconcile";
import {
  customRowInputModalities,
  isVisionSidecarConsumer,
  modelAcceptsImageInput,
} from "../../vision/eligibility";
import type { OcxClaudeCodeConfig, OcxComboConfig, OcxConfig, OcxCustomModel, OcxProviderConfig, OcxComboCooldownWaitPolicy } from "../../types";
import { drainAndShutdown } from "../lifecycle";
import { notifyLiveConfigObservers, reconcileLiveStateStores } from "../../lib/state-store-registrations";
import { filterRequestLogs, getRequestLogEntries, type RequestLogEntry } from "../request-log";
import { estimateComboCost, estimateRequestCost, normalizeCostTokens, tokensPerSecond } from "../../usage/cost";
import type { PersistedUsageAttempt } from "../../usage/log";
import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";
import { applySystemEnvToggle } from "../system-env";

import { isPlainRecord, parseDebugLogQuery, tokPerSecondResult, unavailableCostReason, costResult, requestLogDto, stripRegistryOnlyStaticHeaders, fetchAllModels } from "./shared";
import type { MetricUnavailableReason, TokPerSecondResult, CostEstimateReason, CostResult, MetricSource } from "./shared";
import type { ManagementContext } from "./context";
import { comboWriteExpired, comboWriteExpiredResponse, comboWriteFence, replaceComboWriteFence } from "./combo-write-fence";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";
import { shadowCallTargetError } from "./shadow-call-validation";
import { decisionModelRouteError, normalizeDecisionModelSelector } from "./decision-model-validation";
import { comboConfigIssues, resolveComboId } from "../../combos/types";
import { COMBO_DEFAULT_WAIT_FOR_COOLDOWN_MS } from "../../combos";
import { clearConfigTopLevelDeletionIntent } from "../../config/rebase-provenance";
import { preservedProviderOwnerConfigs, refreshPreservedProviderOwner } from "../../usage/user-cost-overlays";
import { resolveComboTargetProvider } from "../../combos/target-provider";


/**
 * Management wire shape: omit fields whose value is the default, so GET responses and
 * persisted config stay sparse. A default echoed here would be written straight back by
 * any client that round-trips GET into PUT, which is how an unset option ends up
 * materialized in every user's config.json.
 */
function sparseComboConfig<T extends {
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
    // #5691: the normalizer yields null for "unset"; persisting that would put a
    // meaningless key in every stored combo. Only the opt-in value is written.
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

function comboRevision(combo: OcxComboConfig): string {
  const canonical = (value: unknown): unknown => Array.isArray(value) ? value.map(canonical)
    : isPlainRecord(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  return createHash("sha256").update(JSON.stringify(canonical(combo))).digest("hex");
}

/** `stored` carries the persisted combos when the durable check refused the save. */
class ComboWriteExpired extends Error {}

class ComboRevisionConflict extends Error {
  constructor(readonly stored?: Readonly<Record<string, OcxComboConfig>>) { super("combo revision conflict"); }
}

const CONFIG_BOOKKEEPING_WARNING = "config_bookkeeping_failed" as const;

function configSaveStateUnknownResponse(req: Request, config: OcxConfig): Response {
  return jsonResponse({
    error: "Combo save state is unknown; reload the Combos page before editing again",
    code: "config_save_state_unknown",
    published: true,
  }, 409, req, config);
}

function publishedComboWarning(catalogRefresh: CatalogDisposition = {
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

function adoptPublishedCombos(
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

async function publishedPutResponse(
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

async function publishedDeleteResponse(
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
  const finalDelete = config.combos === undefined || Object.keys(config.combos).length === 0;
  if (finalDelete && Object.keys(persisted).length > 0) {
    // The deleted row was published, but a newer cooperating writer created a
    // combo before recovery read disk. Consume the deletion tombstone first so
    // authoritative adoption retains that newer combo map.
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
  // The final-combo deletion was confirmed on disk. Consume only this field's tombstone so a
  // later cooperating save cannot reapply the already-committed top-level deletion to a new combo.
  clearConfigTopLevelDeletionIntent(config, ["combos"]);
  const catalogRefresh = await followUp();
  return jsonResponse({ id, ...publishedComboWarning(catalogRefresh) }, 200, req, config);
}

/**
 * Nothing reloads the live config when another process edits the file, so the
 * dashboard's refresh after a durable conflict would read the same stale combo and
 * every retry would conflict again. Adopt the stored source and destination combos;
 * the next rebasing save would have adopted these unedited disk values anyway.
 * One disk edit can move a public model id (alias) between combos, so a live row that
 * would share an adopted row's public id is adopted too when its stored value differs;
 * otherwise two combos would advertise the same model and routing would pick the first.
 * Returns the ids whose live combo changed.
 */
function adoptStoredCombos(config: OcxConfig, stored: Readonly<Record<string, OcxComboConfig>>, ids: readonly string[]): string[] {
  const differs = (comboId: string): boolean => {
    const durable = Object.hasOwn(stored, comboId) ? stored[comboId] : undefined;
    const live = config.combos?.[comboId];
    if (durable === undefined) return live !== undefined;
    return live === undefined || comboRevision(live) !== comboRevision(durable);
  };
  const publicId = (comboId: string, combo: OcxComboConfig): string =>
    (typeof combo.alias === "string" ? combo.alias.trim() : "") || `combo/${comboId}`;
  const adopt = new Set([...new Set(ids)].filter(differs));
  for (let grew = adopt.size > 0; grew;) {
    grew = false;
    const prospective: Record<string, OcxComboConfig> = { ...config.combos };
    for (const comboId of adopt) {
      if (Object.hasOwn(stored, comboId)) prospective[comboId] = stored[comboId]!;
      else delete prospective[comboId];
    }
    const owners = new Map<string, string[]>();
    for (const [comboId, combo] of Object.entries(prospective)) {
      const key = publicId(comboId, combo);
      owners.set(key, [...(owners.get(key) ?? []), comboId]);
    }
    for (const sharing of owners.values()) {
      if (sharing.length < 2 || !sharing.some(comboId => adopt.has(comboId))) continue;
      for (const comboId of sharing) {
        if (adopt.has(comboId) || !differs(comboId)) continue;
        adopt.add(comboId);
        grew = true;
      }
    }
  }
  const changed = [...adopt];
  if (changed.length > 0) adoptPersistedCombos(config, stored, changed);
  return changed;
}

/**
 * Request-only PUT field: combo members to declare text-only so the Vision Sidecar
 * covers them when the combo accepts images. Every entry must be an exact target of
 * the submitted combo, and the whole field is validated before any config mutation.
 * Nothing from here is persisted under config.combos.
 */
function parseVisionSidecarTargets(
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

function firstComboDependencyIssue(config: Pick<OcxConfig, "providers" | "combos" | "codexAccountNamespaces">) {
  return Object.entries(config.combos ?? {}).flatMap(([id, combo]) =>
    comboConfigIssues(id, combo, config.providers, {
      combos: config.combos,
      codexAccountNamespaces: config.codexAccountNamespaces,
    }),
  )[0];
}

function comboNamespaceBindingMismatch(
  combos: OcxConfig["combos"],
  expectedNamespaces: OcxConfig["codexAccountNamespaces"],
  actualNamespaces: OcxConfig["codexAccountNamespaces"],
): boolean {
  for (const combo of Object.values(combos ?? {})) {
    for (const target of combo.targets) {
      const expectedAccount = codexAccountNamespaceAccountId(expectedNamespaces, target.provider);
      if (expectedAccount !== codexAccountNamespaceAccountId(actualNamespaces, target.provider)) return true;
    }
    if (typeof combo.decisionModel === "string") {
      const expectedNamespace = codexAccountNamespaceForModel(expectedNamespaces, combo.decisionModel);
      const actualNamespace = codexAccountNamespaceForModel(actualNamespaces, combo.decisionModel);
      if (expectedNamespace !== actualNamespace) return true;
      if (expectedNamespace !== undefined
        && codexAccountNamespaceAccountId(expectedNamespaces, expectedNamespace)
          !== codexAccountNamespaceAccountId(actualNamespaces, expectedNamespace)) return true;
    }
  }
  return false;
}

function comboPhysicalBindingMismatch(
  combos: OcxConfig["combos"],
  expected: Pick<OcxConfig, "providers" | "codexAccountNamespaces">,
  actual: Pick<OcxConfig, "providers" | "codexAccountNamespaces">,
): boolean {
  const compareSelector = (selector: string): boolean => {
    const slash = selector.indexOf("/");
    if (slash <= 0 || selector.slice(0, slash) === "combo") return false;
    const provider = selector.slice(0, slash);
    const expectedResolved = resolveComboTargetProvider(expected, { provider });
    const actualResolved = resolveComboTargetProvider(actual, { provider });
    return expectedResolved.providerName !== actualResolved.providerName
      || expectedResolved.codexAccountId !== actualResolved.codexAccountId;
  };
  for (const combo of Object.values(combos ?? {})) {
    for (const target of combo.targets) {
      const expectedResolved = resolveComboTargetProvider(expected, target);
      const actualResolved = resolveComboTargetProvider(actual, target);
      if (expectedResolved.providerName !== actualResolved.providerName
        || expectedResolved.codexAccountId !== actualResolved.codexAccountId) return true;
    }
    if (typeof combo.decisionModel === "string" && compareSelector(combo.decisionModel)) return true;
  }
  return false;
}

/** Call this under the config lock. The live row and the row in the file both have to be the one the user saw. */
function assertStoredRevision(config: OcxConfig, id: string, revision: string): void {
  const persisted = readConfigFileSnapshot({ passive: true }).diagnostics;
  if (persisted.source !== "file") throw new Error("config unavailable");
  const stored = persisted.config.combos ?? {};
  const live = config.combos?.[id];
  if (!live || comboRevision(live) !== revision || !Object.hasOwn(stored, id) || comboRevision(stored[id]!) !== revision) {
    throw new ComboRevisionConflict(stored);
  }
}

async function revisionConflictResponse(
  { config, convergeCodexCatalog }: Pick<ManagementContext, "config" | "convergeCodexCatalog">,
  conflict: ComboRevisionConflict,
  ids: readonly string[],
): Promise<Response> {
  const adopted = conflict.stored ? adoptStoredCombos(config, conflict.stored, ids) : [];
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

/** Handle the `/api/combos` management routes (list, save, delete and related combo endpoints), validating and preserving the opt-in quota signal fields; null when no route matches. */
export async function handleComboRoutes(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;

  // Only the Combos page reads the suggested combos' excluded-provider list; load it on demand.
  if (url.pathname === "/api/combo-suggestions" || url.pathname === "/api/combo-suggestions/save") {
    const { handleComboSuggestionRoutes } = await import("./combo-suggestion-routes");
    return handleComboSuggestionRoutes(ctx);
  }

  if (url.pathname === "/api/combos" && req.method === "GET") {
    const authoritative = url.searchParams.get("authoritative") === "disk";
    // Before the file is read: an earlier write is either in the file already or refused from now on.
    if (authoritative && url.searchParams.get("fence") === "replace") replaceComboWriteFence();
    const authoritativeSnapshot = authoritative ? readConfigFileSnapshot().diagnostics : undefined;
    const responseConfig = authoritative
      ? authoritativeSnapshot?.source === "file" ? authoritativeSnapshot.config : undefined
      : config;
    if (!responseConfig) return jsonResponse({ error: "authoritative config unavailable" }, 503);
    if (authoritative) {
      const dependencyIssue = firstComboDependencyIssue(responseConfig);
      if (dependencyIssue) {
        return jsonResponse({ error: "authoritative combo dependencies unavailable" }, 503);
      }
      const projected = projectPublishedConfigForManagement(config, responseConfig);
      // Every write changes the live config and the file in one synchronous turn. A combo that only the live
      // config still has was left behind by a failed recovery, so the file decides.
      const storedCombos = responseConfig.combos ?? {};
      const liveOnly = Object.keys(projected.combos ?? {}).filter(id => !Object.hasOwn(storedCombos, id));
      adoptPersistedCombos(projected, storedCombos, liveOnly);
      const liveDependencyIssue = firstComboDependencyIssue(projected);
      if (liveDependencyIssue || comboNamespaceBindingMismatch(
        responseConfig.combos,
        responseConfig.codexAccountNamespaces,
        projected.codexAccountNamespaces,
      ) || comboPhysicalBindingMismatch(
        responseConfig.combos,
        responseConfig,
        projected,
      )) {
        return jsonResponse({ error: "authoritative combo dependencies unavailable" }, 503);
      }
      try {
        clearConfigTopLevelDeletionIntent(config, ["combos"]);
        adoptPublishedConfigSnapshot(config, responseConfig);
        adoptPersistedCombos(config, storedCombos, [...Object.keys(storedCombos), ...liveOnly]);
        if (responseConfig.combos === undefined) adoptPersistedConfigField(config, "combos", undefined);
        clearConfigTopLevelDeletionIntent(config, ["combos"]);
        if (liveOnly.length > 0) {
          const { clearComboSelectionState, clearComboTargetCooldowns } = await import("../../combos");
          for (const id of liveOnly) {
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
    }
    const selectors = url.searchParams.getAll("fallbackTarget");
    if (selectors.length) {
      if (selectors.length > 64 || selectors.some(selector => selector.length > 512)) {
        return jsonResponse({ error: "Too many or oversized fallback targets" }, 400);
      }
      const { routeComboTargetModel } = await import("../../router");
      const { resolveComboTargetProvider } = await import("../../combos/target-provider");
      const { comboTargetRequiresConsent } = await import("../responses/combo-admission-snapshot");
      const routes = Object.fromEntries([...new Set(selectors)].map(selector => {
        const slash = selector.indexOf("/");
        const provider = selector.slice(0, slash);
        const model = selector.slice(slash + 1);
        const resolved = resolveComboTargetProvider(config, { provider });
        if (slash < 1 || !model || !resolved.provider || resolved.provider.disabled) return [selector, null];
        try {
          const route = routeComboTargetModel(config, { provider, model });
          return [selector, {
            provider: route.providerName, model: route.modelId,
            requiresConsent: comboTargetRequiresConsent(config, { provider, model }, true, route),
          }];
        } catch {
          return [selector, null];
        }
      }));
      return jsonResponse({ routes });
    }
    const { comboPublicModelId, getCombo, listComboIds } = await import("../../combos");
    const { configuredComboProviderBilling } = await import("../../combos/billing");
    // After adoption the live combos are the persisted ones.
    const outputConfig = authoritative ? config : responseConfig;
    return jsonResponse({
      writeFence: comboWriteFence(),
      combos: listComboIds(outputConfig).map(id => {
        const combo = getCombo(outputConfig, id)!;
        return {
          id,
          model: comboPublicModelId(id, combo),
          ...sparseComboConfig(combo),
          revision: comboRevision(outputConfig.combos![id]!),
        };
      }),
      // The dashboard labels targets with the billing class the quota-only dispatcher applies.
      providerBilling: Object.fromEntries(Object.entries(outputConfig.providers)
        .map(([name, provider]) => [name, configuredComboProviderBilling({ ...provider, name })])),
    });
  }

  if (url.pathname === "/api/combos" && req.method === "PUT") {
    let rawBody: unknown;
    try { rawBody = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(rawBody)) {
      return jsonResponse({ error: "request body must be an object" }, 400);
    }
    const body = rawBody;
    if (typeof body.id !== "string" || !body.id.trim()) {
      return jsonResponse({ error: "id is required and must be a string" }, 400);
    }
    const id = body.id.trim();
    if (body.ifRevision !== undefined && typeof body.ifRevision !== "string") {
      return jsonResponse({ error: "ifRevision must be a string" }, 400);
    }
    if (body.ifAbsent !== undefined && body.ifAbsent !== true) {
      return jsonResponse({ error: "ifAbsent must be true when present" }, 400);
    }
    // Create-only: refuse instead of replacing a combo another writer created under this id.
    const ifAbsent = body.ifAbsent === true;
    if (ifAbsent && (body.ifRevision !== undefined || body.renameFrom !== undefined)) {
      return jsonResponse({ error: "ifAbsent cannot be combined with ifRevision or renameFrom" }, 400);
    }
    let renameFrom: string | undefined;
    if (body.renameFrom !== undefined) {
      if (typeof body.renameFrom !== "string" || !body.renameFrom.trim()) {
        return jsonResponse({ error: "renameFrom must be a non-empty string" }, 400);
      }
      renameFrom = body.renameFrom.trim();
      if (renameFrom === id) {
        return jsonResponse({ error: "renameFrom must differ from id" }, 400);
      }
      if (!Object.hasOwn(config.combos ?? {}, renameFrom) && body.ifRevision === undefined) {
        return jsonResponse({ error: `combo "${renameFrom}" does not exist` }, 400);
      }
    }
    const {
      clearComboSelectionState,
      clearComboTargetCooldowns,
      comboDisabledModelId,
      comboDisabledModelSelectors,
      comboModelId,
      comboPublicModelId,
      normalizeComboConfig,
    } = await import("../../combos");
    const sourceId = renameFrom ?? id;
    const previous = config.combos?.[sourceId];
    if (body.ifRevision !== undefined && (!previous || comboRevision(previous) !== body.ifRevision)) {
      return jsonResponse({ error: "combo revision conflict", code: "combo_revision_conflict" }, 409);
    }
    if (ifAbsent && previous) {
      return jsonResponse({ error: "combo revision conflict", code: "combo_revision_conflict" }, 409);
    }
    if (renameFrom && Object.hasOwn(config.combos ?? {}, id)) {
      // A conditional rename reports an occupied destination as a conflict wherever it was seen.
      if (body.ifRevision !== undefined) {
        return jsonResponse({ error: "combo revision conflict", code: "combo_revision_conflict" }, 409);
      }
      return jsonResponse({ error: `combo "${id}" already exists` }, 400);
    }
    if (!isPlainRecord(body.combo)) {
      return jsonResponse({ error: "combo must be an object" }, 400);
    }
    const requestedCombo: Record<string, unknown> = body.combo;
    const savedFailoverOptions: Record<string, true> = {};
    if (requestedCombo.strategy === undefined || requestedCombo.strategy === "failover") {
      for (const key of ["quotaOnlyFallback", "preserveFallbackModel"] as const) {
        if (!Object.hasOwn(requestedCombo, key) && previous?.[key] === true) savedFailoverOptions[key] = true;
      }
    }
    const effectiveCombo = {
      ...requestedCombo,
      ...savedFailoverOptions,
      // Clients that do not expose this opt-in must preserve it on unrelated edits.
      ...(!Object.hasOwn(requestedCombo, "cooldownReprobe") && previous?.cooldownReprobe !== undefined
        ? { cooldownReprobe: previous.cooldownReprobe }
        : {}),
      ...(!Object.hasOwn(requestedCombo, "decisionQuotaSignals") && requestedCombo.strategy === "jev" && previous?.decisionQuotaSignals !== undefined ? { decisionQuotaSignals: previous.decisionQuotaSignals } : {}),
      ...(!Object.hasOwn(requestedCombo, "jevSubscriptionFallback") && requestedCombo.strategy === "jev" && previous?.jevSubscriptionFallback !== undefined ? { jevSubscriptionFallback: previous.jevSubscriptionFallback } : {}),
      ...(!Object.hasOwn(requestedCombo, "jevQuotaPacing") && requestedCombo.strategy === "jev" && previous?.jevQuotaPacing !== undefined ? { jevQuotaPacing: previous.jevQuotaPacing } : {}),
      ...(!Object.hasOwn(requestedCombo, "decisionTrustModelProfiles") && requestedCombo.strategy === "jev" && previous?.decisionTrustModelProfiles !== undefined ? { decisionTrustModelProfiles: previous.decisionTrustModelProfiles } : {}),
      ...(!Object.hasOwn(requestedCombo, "jevEffortMode") && requestedCombo.strategy === "jev" && previous?.jevEffortMode !== undefined ? { jevEffortMode: previous.jevEffortMode } : {}),
      ...(!Object.hasOwn(requestedCombo, "decisionQuotaTiers") && requestedCombo.strategy === "jev" && previous?.decisionQuotaTiers !== undefined ? { decisionQuotaTiers: previous.decisionQuotaTiers } : {}),
      // The dashboard does not edit the session pin (#7525): an omitted field keeps it on a JEV save.
      ...(!Object.hasOwn(requestedCombo, "sessionPin") && requestedCombo.strategy === "jev" && previous?.sessionPin != null ? { sessionPin: previous.sessionPin } : {}),
      ...(!Object.hasOwn(requestedCombo, "allowMeteredTargets") && previous?.allowMeteredTargets === true
        ? { allowMeteredTargets: true }
        : {}),
      ...(!Object.hasOwn(requestedCombo, "cooldownMs") && previous?.cooldownMs !== undefined
        ? { cooldownMs: previous.cooldownMs }
        : {}),
      ...(!Object.hasOwn(requestedCombo, "waitForCooldownMs") && previous?.waitForCooldownMs !== undefined
        ? { waitForCooldownMs: previous.waitForCooldownMs }
        : {}),
      // Same reason as defaultEffortMode below: the dashboard does not expose the
      // last-resort policy, so a GUI round-trip that omits it must not delete it (#5736).
      ...(!Object.hasOwn(requestedCombo, "cooldownWaitPolicy") && previous?.cooldownWaitPolicy !== undefined
        ? { cooldownWaitPolicy: previous.cooldownWaitPolicy }
        : {}),
      // #5687: an API or CLI client that omits these must not reset them. The dashboard
      // sends both explicitly, so switching back to auto/strict there still replaces them.
      ...(!Object.hasOwn(requestedCombo, "reasoningEffortMode") && previous?.reasoningEffortMode !== undefined
        ? { reasoningEffortMode: previous.reasoningEffortMode }
        : {}),
      ...(!Object.hasOwn(requestedCombo, "imageInput") && previous?.imageInput !== undefined
        ? { imageInput: previous.imageInput }
        : {}),
      ...(!Object.hasOwn(requestedCombo, "capabilityPolicy") && previous?.capabilityPolicy !== undefined
        ? { capabilityPolicy: previous.capabilityPolicy }
        : {}),
      ...(!Object.hasOwn(requestedCombo, "contextWindowPolicy") && previous?.contextWindowPolicy !== undefined
        ? { contextWindowPolicy: previous.contextWindowPolicy }
        : {}),
      ...(!Object.hasOwn(requestedCombo, "onUnservable") && previous?.onUnservable !== undefined
        ? { onUnservable: previous.onUnservable }
        : {}),
      // #7229: the dashboard does not edit the row description, so a round trip that omits it
      // (including a rename) keeps it. An explicit empty string still clears it.
      ...(!Object.hasOwn(requestedCombo, "description") && previous?.description !== undefined
        ? { description: previous.description }
        : {}),
      // `lastResort`, `metered` and `costTier` ride on each target, so a GUI that re-sends the
      // target list without them would strip them. Carry them over per target, matched on provider+model.
      ...(Array.isArray(requestedCombo.targets) && Array.isArray(previous?.targets)
        ? {
            targets: requestedCombo.targets.map(target => {
              // A non-record entry stays as the client sent it so comboConfigIssues reports it.
              // Reading `lastResort` off it here would throw in place of that structured 400.
              if (!isPlainRecord(target)) return target;
              if (["lastResort", "metered", "costTier"].every(key => Object.hasOwn(target, key))) return target;
              const rawProvider = target.provider;
              const rawModel = target.model;
              if (typeof rawProvider !== "string" || typeof rawModel !== "string") return target;
              // Identity is trimmed on both sides: the normalizer trims too, so a re-sent
              // " b " must still match the stored "b" instead of losing the flag.
              const provider = rawProvider.trim();
              const model = rawModel.trim();
              const before = previous.targets.find(
                candidate => typeof candidate?.provider === "string" && typeof candidate?.model === "string"
                  && candidate.provider.trim() === provider && candidate.model.trim() === model,
              );
              // `metered` is carried the same way: dropping it on a GUI round-trip would open a
              // pay-per-use target to every issued key. `costTier` is sparse JEV metadata and
              // stays with the same target across dashboard round-trips.
              return {
                ...target,
                ...(!Object.hasOwn(target, "lastResort") && before?.lastResort ? { lastResort: true } : {}),
                ...(!Object.hasOwn(target, "metered") && before?.metered ? { metered: true } : {}),
                ...(!Object.hasOwn(target, "costTier") && before?.costTier ? { costTier: before.costTier } : {}),
              };
            }),
          }
        : {}),
      // The dashboard does not expose this advanced CLI/API policy. Preserve it when
      // a GUI round-trip omits the field instead of silently downgrading to fallback.
      ...(!Object.hasOwn(requestedCombo, "defaultEffortMode") && previous?.defaultEffortMode !== undefined
        ? { defaultEffortMode: previous.defaultEffortMode }
        : {}),
      // An API or CLI round-trip of a JEV combo that omits these keeps them; the dashboard sends
      // both explicitly (null = default). Switching to another strategy drops them rather than
      // failing validation.
      ...(!Object.hasOwn(requestedCombo, "decisionProvider")
        && !Object.hasOwn(requestedCombo, "decisionModel")
        && previous?.decisionProvider !== undefined
        && requestedCombo.strategy === "jev"
        ? { decisionProvider: previous.decisionProvider }
        : {}),
      ...(!Object.hasOwn(requestedCombo, "decisionModel")
        && !Object.hasOwn(requestedCombo, "decisionProvider")
        && previous?.decisionModel !== undefined
        && requestedCombo.strategy === "jev"
        ? { decisionModel: previous.decisionModel }
        : {}),
      ...(!Object.hasOwn(requestedCombo, "decisionTimeoutMs")
        && previous?.decisionTimeoutMs !== undefined
        && requestedCombo.strategy === "jev"
        ? { decisionTimeoutMs: previous.decisionTimeoutMs }
        : {}),
    };
    const nextCombos = { ...(config.combos ?? {}) };
    if (renameFrom) delete nextCombos[renameFrom];
    nextCombos[id] = effectiveCombo as unknown as OcxComboConfig;
    const prospectiveConfig = { ...config, combos: nextCombos };
    // Decision routes follow the same combo identity migration as agent/shadow references,
    // retaining any synthetic suffix while resolving the old identity against the old map.
    if (previous) {
      const nextPublicModel = comboPublicModelId(id, nextCombos[id]!);
      for (const [otherId, combo] of Object.entries(nextCombos)) {
        if (otherId === id || typeof combo.decisionModel !== "string") continue;
        const model = combo.decisionModel.trim();
        const selector = normalizeDecisionModelSelector(config, model);
        if (resolveComboId(config, selector) !== sourceId) continue;
        const nextSelector = selector === comboModelId(sourceId) ? comboModelId(id) : nextPublicModel;
        nextCombos[otherId] = { ...combo, decisionModel: nextSelector + model.slice(selector.length) };
      }
    }
    const validationOptions = {
      requireEnabledTarget: true,
      requireUsableDecisionService: true,
      combos: nextCombos,
      codexAccountNamespaces: config.codexAccountNamespaces,
      excludeComboId: sourceId,
      normalizeDecisionModel: (model: string) => normalizeDecisionModelSelector(prospectiveConfig, model),
    };
    // `field` names the top-level combo field of the first issue, so a client can tell a target or
    // JEV-setting refusal from an alias or rename one without parsing the message (#7579).
    const invalid = comboConfigIssues(id, effectiveCombo, config.providers, validationOptions)[0];
    if (invalid) {
      const field = invalid.path[0];
      return jsonResponse({ error: invalid.message, ...(typeof field === "string" ? { field } : {}) }, 400);
    }
    for (const [otherId, combo] of Object.entries(nextCombos)) {
      if (typeof combo.decisionModel !== "string") continue;
      const issue = otherId === id ? undefined : comboConfigIssues(otherId, combo, config.providers, {
        combos: nextCombos,
        codexAccountNamespaces: config.codexAccountNamespaces,
        normalizeDecisionModel: validationOptions.normalizeDecisionModel,
      }).find(issue => issue.path[0] === "decisionModel");
      const routeError = issue?.message ?? decisionModelRouteError(prospectiveConfig, otherId, combo.decisionModel);
      if (routeError) return jsonResponse({ error: issue ? `combo "${otherId}": ${routeError}` : routeError }, 400);
    }
    const normalized = normalizeComboConfig(effectiveCombo as unknown as OcxComboConfig);
    const sidecarParsed = parseVisionSidecarTargets(
      body.visionSidecarTargets,
      new Set(normalized.targets.map((target) => `${target.provider}/${target.model}`)),
    );
    if (sidecarParsed.error) return jsonResponse({ error: sidecarParsed.error }, 400);
    const sidecarPatches = new Map<string, Record<string, { inputModalities: string[] }>>();
    if (sidecarParsed.targets?.length) {
      if (normalized.imageInput === "disabled") {
        return jsonResponse({ error: "visionSidecarTargets requires imageInput not disabled" }, 400);
      }
      for (const { provider, model } of sidecarParsed.targets) {
        const providerRow = config.providers?.[provider];
        if (!providerRow) {
          return jsonResponse({ error: `visionSidecarTargets entry "${provider}/${model}" has no configured provider` }, 400);
        }
        // A text-only declaration would HIDE a real capability; never overwrite one.
        if (modelAcceptsImageInput(config, { provider, id: model }) === true) {
          return jsonResponse({ error: `visionSidecarTargets entry "${provider}/${model}" already accepts image input` }, 400);
        }
        // Already a consumer through any runtime source (exact declaration, custom row,
        // noVisionModels, legacy record, registry enrichment): the catalog already
        // advertises image for it. Writing the declaration again would be a no-op write.
        if (isVisionSidecarConsumer(config, provider, model)) continue;
        // Read the declaration the way the runtime does: exact capability axis, then the
        // operator's custom row, then the provider's per-model modality hint. A row without
        // text (audio-only) cannot be widened by the sidecar, and writing ["text"] on the
        // capability axis would silently override that declaration.
        const capabilityRow = Object.hasOwn(providerRow.modelCapabilities ?? {}, model)
          ? providerRow.modelCapabilities?.[model] : undefined;
        const declared = capabilityRow?.inputModalities
          ?? customRowInputModalities(config, provider, model)
          ?? modelRecordValue(providerRow.modelInputModalities, model);
        if (declared !== undefined && !declared.includes("text")) {
          return jsonResponse({ error: `visionSidecarTargets entry "${provider}/${model}" is declared without text input; the Vision Sidecar cannot cover it` }, 400);
        }
        const patch = sidecarPatches.get(provider) ?? {};
        patch[model] = { inputModalities: ["text"] };
        sidecarPatches.set(provider, patch);
      }
      for (const [providerName, patch] of sidecarPatches) {
        // Validate the map that will be persisted, not just the patch: a provider already at
        // the modelCapabilities cap would otherwise save an oversized map that load-time
        // sanitization truncates, silently dropping the new text-only declaration.
        const merged = mergeModelCapabilities(config.providers?.[providerName]?.modelCapabilities, patch);
        const error = modelCapabilitiesConfigError(patch) ?? (merged ? modelCapabilitiesConfigError(merged) : null);
        if (error) return jsonResponse({ error: `visionSidecarTargets for provider "${providerName}": ${error}` }, 400);
      }
    }
    // Persist only non-default identity/capability fields so config stays sparse.
    // Capability defaults (`imageInput`, `reasoningEffortMode`) go through the same
    // helper the GET/PUT responses use, so the wire shape and the stored shape cannot drift.
    const {
      alias: normalizedAlias,
      nativeAlias: normalizedNativeAlias,
      displayName: normalizedDisplayName,
      ...normalizedBase
    } = sparseComboConfig(normalized);
    const stored: OcxComboConfig = {
      ...normalizedBase,
      // The normalizer gives every target an explicit `lastResort: false`; persisting that
      // would add a noise key to every target of every combo, including ones that never use
      // the policy (#5736). Only the opt-in value is stored, matching how the combo-level
      // policy is handled in sparseComboConfig.
      targets: normalizedBase.targets.map(({ lastResort, metered, modelProfile, costTier, ...target }) => ({
        ...target,
        ...(lastResort ? { lastResort: true } : {}),
        ...(metered ? { metered: true } : {}),
        ...(modelProfile ? { modelProfile } : {}),
        ...(costTier ? { costTier } : {}),
      })),
      ...(normalizedAlias ? { alias: normalizedAlias } : {}),
      ...(normalizedNativeAlias ? { nativeAlias: true } : {}),
      ...(normalizedDisplayName ? { displayName: normalizedDisplayName } : {}),
    };
    const oldPublicModel = previous ? comboPublicModelId(sourceId, previous) : null;
    const newPublicModel = comboPublicModelId(id, normalized);
    const disabledIdentityChanged = previous !== undefined && (
      renameFrom !== undefined
      || oldPublicModel !== newPublicModel
      || (previous.nativeAlias === true) !== normalized.nativeAlias
    );
    const oldDisabledSelectors = disabledIdentityChanged
      ? new Set(comboDisabledModelSelectors(sourceId, previous))
      : new Set<string>();
    const newDisabledModel = comboDisabledModelId(id, normalized);
    if (codexAccountNamespaceForModel(config.codexAccountNamespaces, newPublicModel)) {
      return jsonResponse({ error: CODEX_ACCOUNT_NAMESPACE_COMBO_ALIAS_COLLISION_ERROR }, 409);
    }
    nextCombos[id] = stored;
    let shouldSyncClaudeAgentDefs = false;
    const migratedModels = new Map<string, string>();
    if (oldPublicModel && oldPublicModel !== newPublicModel && previous?.nativeAlias !== true) {
      migratedModels.set(oldPublicModel, newPublicModel);
    }
    if (renameFrom) {
      // A bare native id is ambiguous after the alias changes. Preserve it as a native route,
      // while the unambiguous canonical combo reference follows the renamed combo.
      migratedModels.set(
        comboModelId(renameFrom),
        previous?.nativeAlias === true ? comboModelId(id) : newPublicModel,
      );
    }
    const currentShadowTarget = config.shadowCallIntercept?.model;
    const migratedShadowTarget = currentShadowTarget
      ? migratedModels.get(currentShadowTarget)
      : undefined;
    if (migratedShadowTarget) {
      const targetError = shadowCallTargetError({ ...config, combos: nextCombos }, migratedShadowTarget);
      if (targetError) return jsonResponse({ error: targetError }, 400);
    }
    // One atomic transaction: a failed save must restore the combo, the capability
    // declarations, and every migrated reference together, never partially.
    try {
      commitProviderPatch(config, () => {
        if (comboWriteExpired(url)) throw new ComboWriteExpired("combo write expired");
        const current = config.combos?.[sourceId];
        if (body.ifRevision !== undefined && (!current || comboRevision(current) !== body.ifRevision)) throw new ComboRevisionConflict();
        if (ifAbsent && current) throw new ComboRevisionConflict();
        if ((body.ifRevision !== undefined || ifAbsent) && !deps.saveConfigPreservingClaudeCode) {
          const persisted = readConfigFileSnapshot({ passive: true }).diagnostics;
          if (persisted.source !== "file") throw new Error("config unavailable");
          const storedCombos = persisted.config.combos ?? {};
          if (ifAbsent) {
            if (Object.hasOwn(storedCombos, id)) throw new ComboRevisionConflict(storedCombos);
          } else {
            const durable = storedCombos[sourceId];
            if (!durable || comboRevision(durable) !== body.ifRevision) throw new ComboRevisionConflict(storedCombos);
            // A conditional rename also needs the destination to be free in the stored config.
            if (renameFrom && Object.hasOwn(storedCombos, id)) throw new ComboRevisionConflict(storedCombos);
          }
        }
        config.combos = nextCombos;
        if (migratedModels.size > 0) {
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
        }
        if (oldDisabledSelectors.size > 0 && config.disabledModels) {
          config.disabledModels = [...new Set(config.disabledModels.map(model => (
            oldDisabledSelectors.has(model) ? newDisabledModel : model
          )))];
        }
        for (const [providerName, patch] of sidecarPatches) {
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
      // Publication is authoritative. Confirm the exact durable combo before returning a
      // success receipt, and never serialize the bookkeeping cause to the client.
      try {
        const persistedSnapshot = readConfigFileSnapshot();
        const persisted = persistedSnapshot.diagnostics;
        if (persisted.source !== "file") {
          notifyLiveConfigObservers(config);
          try { await convergeCodexCatalog(); } catch { /* retryable follow-up */ }
          if (shouldSyncClaudeAgentDefs) try { await syncClaudeAgentDefsBestEffort(); } catch { /* retryable follow-up */ }
          return configSaveStateUnknownResponse(req, config);
        }
        return await publishedPutResponse(req, config, persisted.config, persisted.config.combos ?? {}, id, sourceId, stored, newPublicModel,
          sidecarParsed.targets ?? [],
          sidecarParsed.targets?.filter(({ provider, model }) => Object.hasOwn(sidecarPatches.get(provider) ?? {}, model)) ?? [],
          persistedSnapshot.raw,
          clearComboSelectionState, clearComboTargetCooldowns, convergeCodexCatalog,
          shouldSyncClaudeAgentDefs ? syncClaudeAgentDefsBestEffort : undefined);
      } catch {
        notifyLiveConfigObservers(config);
        try { await convergeCodexCatalog(); } catch { /* retryable follow-up */ }
        if (shouldSyncClaudeAgentDefs) try { await syncClaudeAgentDefsBestEffort(); } catch { /* retryable follow-up */ }
        return configSaveStateUnknownResponse(req, config);
      }
    }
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
    // Wire shape matches persistence: omit default imageInput "auto".
    return jsonResponse({ success: true, id, model: newPublicModel, combo: { ...sparseComboConfig(saved), revision: comboRevision(saved) }, catalogRefresh });
  }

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
        delete config.combos![id];
        if (Object.keys(config.combos!).length === 0) deleteConfigTopLevelKey(config, "combos");
        saveConfigPreservingClaudeCode(config);
        saved = true;
      });
    } catch (cause) {
      if (cause instanceof ComboRevisionConflict) return revisionConflictResponse(ctx, cause, [id]);
      // The lock commits after the file was replaced, and that failure does not take the deletion back.
      const error = saved && !(cause instanceof ConfigWritePublishedError) ? new ConfigWritePublishedError(cause) : cause;
      // The refusal boundary takes the deletion back and answers with the reason.
      if (isConfigWriteRefusal(error)) throw error;
      if (!(error instanceof ConfigWritePublishedError)) {
        (config.combos ??= {})[id] = deletedCombo;
        clearConfigTopLevelDeletionIntent(config, ["combos"]);
        return jsonResponse({ error: "combo could not be deleted" }, 500);
      }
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
