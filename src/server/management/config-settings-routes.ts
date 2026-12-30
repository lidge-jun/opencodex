import { codexAccountPickerEnabled, initializeDefaultCodexAccountNamespaces } from "../../codex/account-namespaces";
import { catalogRefreshIsPending } from "../../codex/catalog-refresh-status";
import {
  applyCodexConfigInjection,
  describeCodexDesktopSwitches,
  observedCodexDesktopSwitchApply,
  type CodexDesktopSwitchApply,
} from "../../codex/desktop-switches";
import { getObservedMainQuotaIdentityKey } from "../../codex/main-account-cache";
import { getMainAccountExternalUsageWarning } from "../../codex/main-account-external-usage";
import {
  getMainAccountHardLockStatus,
  isMainAccountHardLockEnabled,
  resolveMainAccountHardLockThresholds,
} from "../../codex/main-account-hard-lock";
import { runCodexQuotaAutoRefresh } from "../../codex/quota-auto-refresh";
import { codexAutoStartEnabled, deleteConfigTopLevelKey, saveConfigPreservingClaudeCode } from "../../config";
import { readConfigFileSnapshot } from "../../config/diagnostics";
import { adoptPersistedCompactionRecovery } from "../../config/live-reconcile";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { assertPersistedConfigNotNewer } from "../../config/persisted-mutation";
import { captureConfigTopLevelRollback } from "../../config/rebase-provenance";
import { adoptReserveCapabilityMigration, isCodexReserveEnabled, RESERVE_CAPABILITY_MIGRATION_VERSION } from "../../config/reserve-capability";
import { autoSpeedSettings } from "../../config/schema/auto-speed";
import { localAcpProvidersUnattendedTargetIssues } from "../../config/schema/vibe-acp-references";
import { configureAppOwnedMemoryBudget, enforceAppOwnedMemoryBudget, resolveAppOwnedMemoryBudgetBytes } from "../../lib/app-owned-memory";
import { getReplayRefusalRetryable, setReplayRefusalRetryable } from "../../lib/upstream-retry";
import type { OcxConfig } from "../../types";
import { jsonResponse } from "../auth-cors";
import { getStartupHealthSnapshot, invalidateStartupHealthCache } from "../startup-health-cache";
import { readManagementJsonBodyOr } from "./body";
import { quotaAutoRefreshSettings, recoverySnapshot, syncEnabledClientIntegrations } from "./config-routes-support";
import { checkQuotaChange, parseSettings, settingsKeys, type SettingsPatch } from "./config-settings-validation";
import type { ManagementContext } from "./context";
import { checkEngineSetting, putEngineSetting } from "./engine-settings";
import { handleMainHardLockUnlockRequest, MAIN_HARD_LOCK_RESUME_KEY, MAIN_HARD_LOCK_UNLOCK_KEY } from "./main-hard-lock-unlock-route";
import { isPlainRecord } from "./request-input";

function checkLiveSettings(config: OcxConfig, patch: SettingsPatch) {
  const { expectedRevision, memoryModels, compactionRouting, quotaAutoRefreshChange } = patch;
  if (expectedRevision !== undefined && expectedRevision !== recoverySnapshot(config).compactionRecoveryRevision) {
    return jsonResponse({ error: "Compaction recovery settings have changed", code: "compaction_recovery_conflict" }, 409);
  }
  if (memoryModels || compactionRouting) {
    const issue = localAcpProvidersUnattendedTargetIssues({
      ...config,
      ...(memoryModels ? { memoryModels } : {}),
      ...(compactionRouting ? { compactionRouting } : {}),
    }).find(({ path }) => (path[0] === "memoryModels" && memoryModels)
      || (path[0] === "compactionRouting" && compactionRouting));
    if (issue) return jsonResponse({ error: `${issue.path.join(".")}: ${issue.message}` }, 400);
  }
  let { hardLockThresholds } = patch;
  if (hardLockThresholds) {
    hardLockThresholds = { ...config.codexMainAccountHardLockThresholds, ...hardLockThresholds };
    const defaults = resolveMainAccountHardLockThresholds(undefined);
    if ((hardLockThresholds.short ?? defaults.short) > (hardLockThresholds.long ?? defaults.long)) return jsonResponse({ error: "codexMainAccountHardLockThresholds short must not exceed long" }, 400);
  }
  if (quotaAutoRefreshChange) {
    const error = checkQuotaChange(config, quotaAutoRefreshChange, true);
    if (error) return error;
  }
  return hardLockThresholds;
}

function applyRuntimeSettings(config: OcxConfig, body: SettingsPatch): void {
  if (body.codexAutoStart !== undefined) config.codexAutoStart = body.codexAutoStart;
  if (body.replayRefusalRetryable !== undefined) config.replayRefusalRetryable = body.replayRefusalRetryable;
  if (body.streamMode === "auto") deleteConfigTopLevelKey(config, "streamMode");
  else if (body.streamMode !== undefined) config.streamMode = body.streamMode;
  if (body.appOwnedMemoryBudgetMb !== undefined) {
    config.appOwnedMemoryBudgetMb = body.appOwnedMemoryBudgetMb;
  }
  if (body.codexAccountPickerEnabled !== undefined) {
    config.codexAccountPickerEnabled = body.codexAccountPickerEnabled;
    if (body.codexAccountPickerEnabled) initializeDefaultCodexAccountNamespaces(config);
  }
  if (body.showCodexCredits !== undefined) config.showCodexCredits = body.showCodexCredits;
  if (body.oauthOpenBrowser !== undefined) {
    config.oauthOpenBrowser = body.oauthOpenBrowser;
  }
  if (body.autoSpeed) config.autoSpeed = { ...config.autoSpeed, ...body.autoSpeed };
  // Off deletes the key rather than persisting `false`: absent is the documented
  // default, and a written `false` would survive as a decision nobody made.
  if (body.ultraFastTier === true) config.ultraFastTier = true;
  else if (body.ultraFastTier === false) deleteConfigTopLevelKey(config, "ultraFastTier");
  if (body.ultraFastAccountIds === null) deleteConfigTopLevelKey(config, "ultraFastAccountIds");
  else if (body.ultraFastAccountIds !== undefined) config.ultraFastAccountIds = [...body.ultraFastAccountIds];
  if (body.fastRows === false) config.fastRows = false;
  else if (body.fastRows === true) deleteConfigTopLevelKey(config, "fastRows");
}

function applyAccountSettings(config: OcxConfig, body: SettingsPatch, hardLockThresholds: OcxConfig["codexMainAccountHardLockThresholds"]): void {
  const { hardLockFallback } = body;
  if (hardLockThresholds !== undefined) config.codexMainAccountHardLockThresholds = { ...hardLockThresholds };
  if (body.codexMainAccountHardLock === false) config.codexMainAccountHardLock = false;
  else if (body.codexMainAccountHardLock === true) deleteConfigTopLevelKey(config, "codexMainAccountHardLock");
  if (hardLockFallback === null) deleteConfigTopLevelKey(config, "codexMainAccountHardLockFallback");
  else if (hardLockFallback !== undefined) config.codexMainAccountHardLockFallback = hardLockFallback;
  // An explicit Reserve choice is the operator's decision; an explicit false is persisted.
  // An authless-only change is not seeded here: the writer seeds from the file under its lock,
  // so a stale live object cannot overwrite another process's Reserve decision.
  if (body.codexReserveEnabled !== undefined) {
    config.codexReserveEnabled = body.codexReserveEnabled;
    config.codexReserveMigration = RESERVE_CAPABILITY_MIGRATION_VERSION;
  }
  if (body.codexDesktopAuthless === true) config.codexDesktopAuthless = true;
  else if (body.codexDesktopAuthless === false) deleteConfigTopLevelKey(config, "codexDesktopAuthless");
  if (body.codexClientCompaction === true) config.codexClientCompaction = true;
  else if (body.codexClientCompaction === false) deleteConfigTopLevelKey(config, "codexClientCompaction");
}

function applyCompactionSettings(config: OcxConfig, body: SettingsPatch): void {
  const { compactionRouting, compactionAdditionalInstructions, compactionRecovery, reasoningRetention, memoryModels } = body;
  if (compactionRouting === null) deleteConfigTopLevelKey(config, "compactionRouting");
  else if (compactionRouting !== undefined) config.compactionRouting = compactionRouting;
  if (compactionAdditionalInstructions === null || (compactionAdditionalInstructions !== undefined && !compactionAdditionalInstructions.trim())) {
    deleteConfigTopLevelKey(config, "compactionAdditionalInstructions");
  } else if (compactionAdditionalInstructions !== undefined) {
    config.compactionAdditionalInstructions = compactionAdditionalInstructions;
  }
  if (compactionRecovery === null) deleteConfigTopLevelKey(config, "compactionRecovery");
  else if (compactionRecovery !== undefined) config.compactionRecovery = compactionRecovery;
  if (reasoningRetention === null) deleteConfigTopLevelKey(config, "reasoningRetention");
  else if (reasoningRetention !== undefined) config.reasoningRetention = reasoningRetention;
  // Null clears both phases; the GUI sends that when neither row names a model.
  if (memoryModels === null) deleteConfigTopLevelKey(config, "memoryModels");
  else if (memoryModels !== undefined) config.memoryModels = memoryModels;
}

function applyQuotaChange(config: OcxConfig, quotaAutoRefreshChange: NonNullable<SettingsPatch["quotaAutoRefreshChange"]>): void {
  const { id, window, enabled } = quotaAutoRefreshChange;
  const setting = { ...(config.codexQuotaAutoRefresh?.[id] ?? {}) };
  if (enabled) setting[window] = true;
  else delete setting[window];
  const all = { ...(config.codexQuotaAutoRefresh ?? {}) };
  if (Object.keys(setting).length > 0) all[id] = setting;
  else delete all[id];
  if (Object.keys(all).length > 0) config.codexQuotaAutoRefresh = all;
  else deleteConfigTopLevelKey(config, "codexQuotaAutoRefresh");
}

function reconcilePublishedSettings(config: OcxConfig, body: SettingsPatch): void {
  if (body.compactionRecovery !== undefined) recoverySnapshot(config, true);
  const reserveSnapshot = readConfigFileSnapshot();
  if (reserveSnapshot.diagnostics.source === "file") adoptReserveCapabilityMigration(config, reserveSnapshot.diagnostics.config);
  const published = readConfigFileSnapshot();
  if (published.diagnostics.source === "file") {
    const flag = published.diagnostics.config.replayRefusalRetryable;
    if (flag === undefined) deleteConfigTopLevelKey(config, "replayRefusalRetryable");
    else config.replayRefusalRetryable = flag;
  }
  if (body.replayRefusalRetryable !== undefined) setReplayRefusalRetryable(config.replayRefusalRetryable === true);
}

interface SavedSettings {
  pickerIsEnabled: boolean;
  authlessIsEnabled: boolean;
  reserveIsEnabled: boolean;
  clientCompactionIsEnabled: boolean;
  desktopSwitchesChanged: boolean;
  fastRowsChanged: boolean;
  refreshCatalog: boolean;
  recovery: ReturnType<typeof recoverySnapshot>;
}

function applySettings({ config, deps }: ManagementContext, body: SettingsPatch): SavedSettings | Response {
  const hardLockThresholds = checkLiveSettings(config, body);
  if (hardLockThresholds instanceof Response) return hardLockThresholds;
  const pickerWasEnabled = codexAccountPickerEnabled(config);
  const authlessWasEnabled = config.codexDesktopAuthless === true;
  const reserveWasEnabled = isCodexReserveEnabled(config);
  const clientCompactionWasEnabled = config.codexClientCompaction === true;
  const fastRowsWasEnabled = config.fastRows !== false;
  const restore = captureConfigTopLevelRollback(config, [...settingsKeys, "codexAccountNamespaces", "codexReserveMigration"]);
  let changes: Omit<SavedSettings, "recovery">;
  try {
    applyRuntimeSettings(config, body);
    applyAccountSettings(config, body, hardLockThresholds);
    applyCompactionSettings(config, body);
    if (body.quotaAutoRefreshChange) applyQuotaChange(config, body.quotaAutoRefreshChange);
    const pickerIsEnabled = codexAccountPickerEnabled(config);
    (deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode)(config);
    if (body.compactionRecovery !== undefined) recoverySnapshot(config, true);
    if (body.replayRefusalRetryable !== undefined) setReplayRefusalRetryable(config.replayRefusalRetryable === true);
    const authlessIsEnabled = config.codexDesktopAuthless === true;
    const reserveIsEnabled = isCodexReserveEnabled(config);
    const reserveChanged = reserveWasEnabled !== reserveIsEnabled;
    const clientCompactionIsEnabled = config.codexClientCompaction === true;
    const fastRowsIsEnabled = config.fastRows !== false;
    const fastRowsChanged = fastRowsWasEnabled !== fastRowsIsEnabled;
    const desktopSwitchesChanged = authlessWasEnabled !== authlessIsEnabled || clientCompactionWasEnabled !== clientCompactionIsEnabled;
    changes = {
      pickerIsEnabled, authlessIsEnabled, reserveIsEnabled, clientCompactionIsEnabled, desktopSwitchesChanged, fastRowsChanged,
      refreshCatalog: pickerWasEnabled !== pickerIsEnabled || desktopSwitchesChanged || fastRowsChanged || reserveChanged || !!body.autoSpeed,
    };
  } catch (error) {
    // Once the file was published it is the authority; rolling the live object back or recording
    // absent-field deletions would let the next save overwrite what disk already holds.
    if (error instanceof ConfigWritePublishedError) reconcilePublishedSettings(config, body);
    else restore();
    throw error;
  }
  return { ...changes, recovery: recoverySnapshot(config) };
}

function saveSettings(ctx: ManagementContext, body: SettingsPatch): SavedSettings | Response {
  const { config, deps } = ctx;
  if (body.expectedRevision === undefined || deps.saveConfigPreservingClaudeCode) return applySettings(ctx, body);
  // The CLI can commit after the last live reconcile. Keep the read,
  // revision check and reentrant synchronous save in one writer transaction.
  return withConfigMutationLockSync(() => {
    const { diagnostics } = readConfigFileSnapshot({ passive: true });
    if (diagnostics.source === "fallback") return jsonResponse({ error: "Could not read settings", code: "config_unavailable" }, 503);
    adoptPersistedCompactionRecovery(config, diagnostics.config.compactionRecovery);
    return applySettings(ctx, body);
  });
}

async function settingsResponse(ctx: ManagementContext, body: SettingsPatch, saved: SavedSettings): Promise<Response> {
  const { config, deps, convergeCodexCatalog } = ctx;
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
  const { pickerIsEnabled, authlessIsEnabled, reserveIsEnabled, clientCompactionIsEnabled, desktopSwitchesChanged, fastRowsChanged, recovery } = saved;
  if (body.appOwnedMemoryBudgetMb !== undefined) {
    configureAppOwnedMemoryBudget(resolveAppOwnedMemoryBudgetBytes(body.appOwnedMemoryBudgetMb));
    enforceAppOwnedMemoryBudget();
  }
  const catalogRefresh = saved.refreshCatalog ? await convergeCodexCatalog() : undefined;
  if (fastRowsChanged) {
    const { readRuntimePort } = await import("../../config/process-state");
    const runtime = (deps.readRuntimePort ?? readRuntimePort)(process.pid);
    await syncEnabledClientIntegrations(runtime?.port, config, deps);
  }
  // Injection second, matching `syncModelsToCodex`: the injected `model_catalog_json` should
  // point at a catalog that has already settled. And it runs here rather than inside the save
  // because coordinated Codex writes acquire the Codex write lock N before the config mutation
  // lock C — awaiting N while still holding C would invert that order.
  let desktopSwitchApply: CodexDesktopSwitchApply = desktopSwitchesChanged
    ? await applyCodexConfigInjection(config)
    : await observedCodexDesktopSwitchApply(config);
  // A previous save may have committed the preference but deferred the native write.
  // Only a deliberate switch PUT retries it. GET and unrelated saves stay passive.
  if (!desktopSwitchApply.applied && desktopSwitchApply.reason === "native_config_pending"
    && (body.codexDesktopAuthless !== undefined || body.codexClientCompaction !== undefined)
    && (body.codexDesktopAuthless === undefined || body.codexDesktopAuthless === (config.codexDesktopAuthless === true))
    && (body.codexClientCompaction === undefined || body.codexClientCompaction === (config.codexClientCompaction === true))) {
    desktopSwitchApply = await applyCodexConfigInjection(config);
  }
  const codexDesktopSwitches = describeCodexDesktopSwitches(config, desktopSwitchApply);
  const catalogRefreshPending = catalogRefresh
    ? catalogRefreshIsPending(catalogRefresh)
    : false;
  invalidateStartupHealthCache();
  if (body.quotaAutoRefreshChange) void runCodexQuotaAutoRefresh(config);
  return jsonResponse({
    ok: true,
    codexAutoStart: codexAutoStartEnabled(config),
    replayRefusalRetryable: getReplayRefusalRetryable(),
    streamMode: config.streamMode ?? "auto",
    appOwnedMemoryBudgetMb: config.appOwnedMemoryBudgetMb ?? 256,
    codexAccountPickerEnabled: pickerIsEnabled,
    codexQuotaAutoRefresh: quotaAutoRefreshSettings(config),
    oauthOpenBrowser: config.oauthOpenBrowser !== false,
    showCodexCredits: config.showCodexCredits === true,
    catalogRefreshPending,
    ultraFastAccountIds: config.ultraFastAccountIds ?? null,
    autoSpeed: autoSpeedSettings(config),
    fastRows: config.fastRows !== false,
    codexDesktopAuthless: authlessIsEnabled,
    codexReserveEnabled: reserveIsEnabled,
    codexClientCompaction: clientCompactionIsEnabled,
    codexDesktopSwitches,
    compactionRouting: config.compactionRouting ?? null,
    compactionAdditionalInstructions: typeof config.compactionAdditionalInstructions === "string" && config.compactionAdditionalInstructions.trim()
      ? config.compactionAdditionalInstructions.replace(/\r\n?/g, "\n")
      : null,
    ...recovery,
    reasoningRetention: config.reasoningRetention ?? null,
    // The panel re-reads its own save response, so a missing block would render both
    // phases as "Off" while the server kept them.
    memoryModels: config.memoryModels ?? null,
    codexMainAccountHardLock: isMainAccountHardLockEnabled(config),
    codexMainAccountHardLockFallback: config.codexMainAccountHardLockFallback ?? null,
    mainAccountHardLock: { ...getMainAccountHardLockStatus(config),
      externalUsage: getMainAccountExternalUsageWarning(getObservedMainQuotaIdentityKey()) },
    startupHealth: await readStartupHealthSnapshot(config),
  });
}

async function putSettings(ctx: ManagementContext): Promise<Response> {
  const { req, config } = ctx;
  const parsedBody = await readManagementJsonBodyOr(req, undefined);
  if (parsedBody === undefined) return jsonResponse({ error: "invalid JSON body" }, 400);
  if (!isPlainRecord(parsedBody)) return jsonResponse({ error: "settings body must be an object" }, 400);
  if (Object.hasOwn(parsedBody, "engine")) {
    // A hardening timeout must not mask a validation error or a structured engine refusal.
    const checked = checkEngineSetting(parsedBody);
    if (checked instanceof Response) return checked;
    return settleConfigRoot(configRoot(), () => putEngineSetting(config, parsedBody));
  }
  if (Object.hasOwn(parsedBody, MAIN_HARD_LOCK_UNLOCK_KEY) || Object.hasOwn(parsedBody, MAIN_HARD_LOCK_RESUME_KEY)) {
    return handleMainHardLockUnlockRequest(parsedBody, config, req.signal);
  }
  assertPersistedConfigNotNewer();
  const body = parseSettings(parsedBody, config);
  if (body instanceof Response) return body;
  const saved = await settleConfigRoot(configRoot(), () => saveSettings(ctx, body));
  if (saved instanceof Response) return saved;
  return settingsResponse(ctx, body, saved);
}

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  if (ctx.url.pathname === "/api/settings" && ctx.req.method === "PUT") return putSettings(ctx);
  return null;
}
