import { isSelectableCodexPoolAccount } from "../../codex/account-id";
import { isCodexAccountPriorityKey } from "../../codex/account-priority";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/main-account";
import { getAccountQuota } from "../../codex/quota";
import { codexQuotaAutoRefreshStatus } from "../../codex/quota-auto-refresh";
import { MAIN_ACCOUNT_HARD_LOCK_MIN_PERCENT } from "../../codex/quota-types";
import { autoSpeedSchema } from "../../config/schema/auto-speed";
import { compactionRecoverySchema } from "../../config/schema/compaction-recovery";
import { ultraFastAccountIdsSchema } from "../../config/schema/config-schema";
import {
  compactionAdditionalInstructionsSchema,
  compactionRoutingSchema,
  MAX_COMPACTION_ADDITIONAL_INSTRUCTIONS,
  memoryModelsSchema,
  reasoningRetentionSchema,
} from "../../config/schema/leaf-validators";
import { mainAccountHardLockFallbackSchema } from "../../config/schema/main-account-hard-lock-fallback";
import { MAX_APP_OWNED_MEMORY_BUDGET_MB, MIN_APP_OWNED_MEMORY_BUDGET_MB } from "../../lib/app-owned-memory";
import { isStreamMode } from "../../lib/bun-stream-caps";
import type { OcxConfig } from "../../types";
import { jsonResponse } from "../auth-cors";
import { MAIN_HARD_LOCK_RESUME_KEY, MAIN_HARD_LOCK_UNLOCK_KEY } from "./main-hard-lock-unlock-route";
import { isPlainRecord } from "./request-input";

export const settingsKeys = [
  "codexAutoStart", "replayRefusalRetryable", "streamMode", "appOwnedMemoryBudgetMb",
  "codexAccountPickerEnabled", "codexQuotaAutoRefresh", "oauthOpenBrowser", "showCodexCredits",
  "ultraFastTier", "ultraFastAccountIds", "autoSpeed", "fastRows", "codexMainAccountHardLock",
  "codexMainAccountHardLockThresholds", "codexMainAccountHardLockFallback", "codexDesktopAuthless",
  "codexReserveEnabled", "codexClientCompaction", "compactionRouting", "compactionAdditionalInstructions",
  "compactionRecovery", "reasoningRetention", "memoryModels",
] as const satisfies readonly (keyof OcxConfig)[];

type SettingsFields = Record<string, unknown>;

function parseRuntimeSettings(body: SettingsFields, config: OcxConfig) {
  if (body.codexAutoStart !== undefined && typeof body.codexAutoStart !== "boolean") {
    return jsonResponse({ error: "codexAutoStart boolean is required" }, 400);
  }
  if (body.replayRefusalRetryable !== undefined && typeof body.replayRefusalRetryable !== "boolean") {
    return jsonResponse({ error: "replayRefusalRetryable boolean is required" }, 400);
  }
  if (body.showCodexCredits !== undefined && typeof body.showCodexCredits !== "boolean") {
    return jsonResponse({ error: "showCodexCredits boolean is required" }, 400);
  }
  if (body.oauthOpenBrowser !== undefined && typeof body.oauthOpenBrowser !== "boolean") {
    return jsonResponse({ error: "oauthOpenBrowser boolean is required" }, 400);
  }
  if (body.streamMode !== undefined && !isStreamMode(body.streamMode)) {
    return jsonResponse({ error: "streamMode must be auto, legacy-tee, or eager-relay" }, 400);
  }
  if (body.codexAccountPickerEnabled !== undefined
    && typeof body.codexAccountPickerEnabled !== "boolean") {
    return jsonResponse({ error: "codexAccountPickerEnabled boolean is required" }, 400);
  }
  const autoSpeed = body.autoSpeed === undefined ? undefined : autoSpeedSchema.safeParse(body.autoSpeed);
  if (autoSpeed && !autoSpeed.success) {
    return jsonResponse({ error: "autoSpeed requires enabled, optional defaultSpeed (inherit or auto) and optional quotaReservePercent (integer 0–99)" }, 400);
  }
  if (body.ultraFastTier !== undefined && typeof body.ultraFastTier !== "boolean") {
    return jsonResponse({ error: "ultraFastTier boolean is required" }, 400);
  }
  let ultraFastAccountIds: string[] | null | undefined = body.ultraFastAccountIds === null ? null : undefined;
  if (body.ultraFastAccountIds !== undefined && body.ultraFastAccountIds !== null) {
    const parsed = ultraFastAccountIdsSchema.safeParse(body.ultraFastAccountIds);
    if (!parsed.success || !parsed.data || parsed.data.some(id => id !== MAIN_CODEX_ACCOUNT_ID
      && !(config.codexAccounts ?? []).some(account => account.id === id))) {
      return jsonResponse({ error: "ultraFastAccountIds must be null or an array of configured account IDs" }, 400);
    }
    ultraFastAccountIds = parsed.data;
  }
  if (body.fastRows !== undefined && typeof body.fastRows !== "boolean") {
    return jsonResponse({ error: "fastRows boolean is required" }, 400);
  }
  return {
    codexAutoStart: body.codexAutoStart,
    replayRefusalRetryable: body.replayRefusalRetryable,
    showCodexCredits: body.showCodexCredits,
    oauthOpenBrowser: body.oauthOpenBrowser,
    streamMode: body.streamMode,
    codexAccountPickerEnabled: body.codexAccountPickerEnabled,
    autoSpeed: autoSpeed?.data,
    ultraFastTier: body.ultraFastTier,
    ultraFastAccountIds,
    fastRows: body.fastRows,
  };
}

function parseAccountSettings(body: SettingsFields) {
  if (body.codexMainAccountHardLock !== undefined && typeof body.codexMainAccountHardLock !== "boolean") {
    return jsonResponse({ error: "codexMainAccountHardLock boolean is required" }, 400);
  }
  let hardLockThresholds: OcxConfig["codexMainAccountHardLockThresholds"];
  if (body.codexMainAccountHardLockThresholds !== undefined) {
    const value = body.codexMainAccountHardLockThresholds;
    if (!value || typeof value !== "object" || Array.isArray(value)
      || Object.keys(value).length === 0
      || Object.keys(value).some(key => key !== "short" && key !== "long")
      || Object.values(value).some(percent => typeof percent !== "number" || !Number.isInteger(percent)
        || percent < MAIN_ACCOUNT_HARD_LOCK_MIN_PERCENT || percent > 100)) {
      return jsonResponse({ error: "codexMainAccountHardLockThresholds requires integer short/long percentages from 80 to 100" }, 400);
    }
    hardLockThresholds = { ...(value as NonNullable<OcxConfig["codexMainAccountHardLockThresholds"]>) };
  }
  // null clears the section, like compactionRouting; a present section must fully parse.
  const hardLockFallback = body.codexMainAccountHardLockFallback == null
    ? body.codexMainAccountHardLockFallback
    : mainAccountHardLockFallbackSchema.safeParse(body.codexMainAccountHardLockFallback);
  if (hardLockFallback != null && !hardLockFallback.success) {
    return jsonResponse({ error: "codexMainAccountHardLockFallback requires a nonblank model selector and an optional declared reasoningEffort" }, 400);
  }
  if (body.codexDesktopAuthless !== undefined && typeof body.codexDesktopAuthless !== "boolean") {
    return jsonResponse({ error: "codexDesktopAuthless boolean is required" }, 400);
  }
  if (body.codexReserveEnabled !== undefined && typeof body.codexReserveEnabled !== "boolean") {
    return jsonResponse({ error: "codexReserveEnabled boolean is required" }, 400);
  }
  if (body.codexClientCompaction !== undefined && typeof body.codexClientCompaction !== "boolean") {
    return jsonResponse({ error: "codexClientCompaction boolean is required" }, 400);
  }
  return {
    codexMainAccountHardLock: body.codexMainAccountHardLock,
    hardLockThresholds,
    hardLockFallback: hardLockFallback == null ? hardLockFallback : hardLockFallback.data,
    codexDesktopAuthless: body.codexDesktopAuthless,
    codexReserveEnabled: body.codexReserveEnabled,
    codexClientCompaction: body.codexClientCompaction,
  };
}

function parseCompactionSettings(body: SettingsFields) {
  const compactionAdditionalInstructions = body.compactionAdditionalInstructions == null
    ? body.compactionAdditionalInstructions
    : compactionAdditionalInstructionsSchema.safeParse(body.compactionAdditionalInstructions);
  if (compactionAdditionalInstructions != null && !compactionAdditionalInstructions.success) {
    return jsonResponse({ error: `compactionAdditionalInstructions requires a string of at most ${MAX_COMPACTION_ADDITIONAL_INSTRUCTIONS} characters` }, 400);
  }
  const compactionRouting = body.compactionRouting == null
    ? body.compactionRouting
    : compactionRoutingSchema.safeParse(body.compactionRouting);
  const expectedRevision = body.expectedCompactionRecoveryRevision;
  if (expectedRevision !== undefined && (body.compactionRecovery === undefined || typeof expectedRevision !== "string" || expectedRevision.length === 0)) {
    return jsonResponse({ error: "expectedCompactionRecoveryRevision requires a nonempty string and compactionRecovery" }, 400);
  }
  const compactionRecovery = body.compactionRecovery == null ? body.compactionRecovery : compactionRecoverySchema.safeParse(body.compactionRecovery);
  if (compactionRecovery != null && !compactionRecovery.success) return jsonResponse({ error: "compactionRecovery requires enabled, a model, and optional boolean allowDevinInvalidArgument" }, 400);
  if (compactionRouting != null && !compactionRouting.success) {
    return jsonResponse({ error: "compactionRouting requires a model, an optional valid reasoningEffort, and optional non-repeating triggers drawn from \"manual\" and \"auto\"" }, 400);
  }
  const memoryModels = body.memoryModels == null
    ? body.memoryModels
    : memoryModelsSchema.safeParse(body.memoryModels);
  const reasoningRetention = body.reasoningRetention == null ? body.reasoningRetention : reasoningRetentionSchema.safeParse(body.reasoningRetention);
  if (reasoningRetention != null && !reasoningRetention.success) return jsonResponse({ error: "reasoningRetention requires optional boolean enabled, maxContextPercent greater than 0 and at most 100 and/or positive integer maxTokens; no other fields are allowed" }, 400);
  if (memoryModels != null && !memoryModels.success) {
    return jsonResponse({ error: "memoryModels requires a nonblank model and an optional declared reasoningEffort per configured phase, and no other fields" }, 400);
  }
  return {
    expectedRevision,
    compactionAdditionalInstructions: compactionAdditionalInstructions == null
      ? compactionAdditionalInstructions : compactionAdditionalInstructions.data,
    compactionRouting: compactionRouting == null ? compactionRouting : compactionRouting.data,
    compactionRecovery: compactionRecovery == null ? compactionRecovery : compactionRecovery.data,
    memoryModels: memoryModels == null ? memoryModels : memoryModels.data,
    reasoningRetention: reasoningRetention == null ? reasoningRetention : reasoningRetention.data,
  };
}

type QuotaChange = { id: string; window: "fiveHour" | "weekly"; enabled: boolean };

function parseQuotaChange(change: unknown): QuotaChange | Response | undefined {
  if (change === undefined) return undefined;
  if (!isPlainRecord(change)) {
    return jsonResponse({ error: "codexQuotaAutoRefresh must be an object" }, 400);
  }
  const id = typeof change.id === "string" ? change.id.trim() : "";
  if (!isCodexAccountPriorityKey(id)) return jsonResponse({ error: "Invalid account id format" }, 400);
  if (change.window !== "fiveHour" && change.window !== "weekly") {
    return jsonResponse({ error: "window must be fiveHour or weekly" }, 400);
  }
  if (typeof change.enabled !== "boolean") return jsonResponse({ error: "enabled must be a boolean" }, 400);
  return { id, window: change.window, enabled: change.enabled };
}

export function checkQuotaChange(config: OcxConfig, change: QuotaChange, recheck = false): Response | undefined {
  const { id } = change;
  const exists = id === MAIN_CODEX_ACCOUNT_ID
    || (config.codexAccounts ?? []).some(account => isSelectableCodexPoolAccount(account) && account.id === id);
  if (!exists) return jsonResponse({ error: "Account not found" }, 404);
  if (recheck && !change.enabled) return;
  const status = codexQuotaAutoRefreshStatus(config, id, getAccountQuota(id));
  if (change.enabled && !status[change.window === "fiveHour" ? "fiveHourAvailable" : "weeklyAvailable"]) {
    return jsonResponse({ error: "Quota window is not available for this account" }, 409);
  }
}

export function parseSettings(body: SettingsFields, config: OcxConfig) {
  if (!settingsKeys.some(key => body[key] !== undefined)) {
    return jsonResponse({ error: `provide ${settingsKeys.join(", ")}, ${MAIN_HARD_LOCK_UNLOCK_KEY}, or ${MAIN_HARD_LOCK_RESUME_KEY}` }, 400);
  }
  const runtime = parseRuntimeSettings(body, config);
  if (runtime instanceof Response) return runtime;
  const account = parseAccountSettings(body);
  if (account instanceof Response) return account;
  const compaction = parseCompactionSettings(body);
  if (compaction instanceof Response) return compaction;
  const quotaAutoRefreshChange = parseQuotaChange(body.codexQuotaAutoRefresh);
  if (quotaAutoRefreshChange instanceof Response) return quotaAutoRefreshChange;
  if (quotaAutoRefreshChange) {
    const error = checkQuotaChange(config, quotaAutoRefreshChange);
    if (error) return error;
  }
  if (body.appOwnedMemoryBudgetMb !== undefined && (
    typeof body.appOwnedMemoryBudgetMb !== "number"
    || !Number.isInteger(body.appOwnedMemoryBudgetMb)
    || body.appOwnedMemoryBudgetMb < MIN_APP_OWNED_MEMORY_BUDGET_MB
    || body.appOwnedMemoryBudgetMb > MAX_APP_OWNED_MEMORY_BUDGET_MB
  )) {
    return jsonResponse({ error: `appOwnedMemoryBudgetMb must be an integer from ${MIN_APP_OWNED_MEMORY_BUDGET_MB} to ${MAX_APP_OWNED_MEMORY_BUDGET_MB}` }, 400);
  }
  return { ...runtime, ...account, ...compaction, quotaAutoRefreshChange, appOwnedMemoryBudgetMb: body.appOwnedMemoryBudgetMb };
}

export type SettingsPatch = Exclude<ReturnType<typeof parseSettings>, Response>;
