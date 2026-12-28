import { runCatalogAction } from "./catalog-command-result";
import { serializeManagementJson } from "./json-input";
import { printSettingsResult, projectSettingsApply } from "./settings-result";
import { CliUsageError, printData, runtimeBaseUrl, runtimeRequest, takeFlag, takeOptionWithSyntax, type RuntimeApiDeps } from "./runtime-api";
import { isLiveSettingsField, LIVE_SETTINGS_ERRORS, LIVE_SETTINGS_OPTIONS, observeLiveSettings, settingBoolean, takeLiveSettings } from "./settings-live-fields";
import { MAIN_HARD_LOCK_OPTIONS, takeMainHardLockSettings } from "./system-settings-main-hard-lock";

export const SYSTEM_PARITY_OPTIONS = ["--show-codex-credits", "--account-picker", "--main-account-hard-lock", "--ultra-fast-tier", "--ultra-fast-accounts", "--fast-rows", "--reserve", ...MAIN_HARD_LOCK_OPTIONS, ...LIVE_SETTINGS_OPTIONS] as const;
const BOOLEAN_FIELDS: Readonly<Record<string, string>> = {
  "--show-codex-credits": "showCodexCredits", "--account-picker": "codexAccountPickerEnabled",
  "--main-account-hard-lock": "codexMainAccountHardLock", "--ultra-fast-tier": "ultraFastTier", "--fast-rows": "fastRows",
  "--reserve": "codexReserveEnabled",
  "--auto-start": "codexAutoStart", "--desktop-authless": "codexDesktopAuthless", "--client-compaction": "codexClientCompaction",
};
function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function desktopState(value: unknown): Record<string, unknown> | null {
  if (!record(value) || typeof value.stored !== "boolean" || (value.effective !== null && typeof value.effective !== "boolean")
    || (value.inertReason !== undefined && value.inertReason !== "client_role" && value.inertReason !== "non_loopback_bind_requires_admission_token")) return null;
  return { stored: value.stored, effective: value.effective, ...(value.inertReason ? { inertReason: value.inertReason } : {}) };
}

/** New-option writes; the original no-new-option settings output remains compatible. */
export async function handleSystemSettingsParity(argsInput: string[], deps: RuntimeApiDeps = {}): Promise<number> {
  return runCatalogAction(async () => {
    const args = [...argsInput], wantsJson = takeFlag(args, "--json");
    const body: Record<string, unknown> = {};
    for (const [option, field] of Object.entries(BOOLEAN_FIELDS)) {
      const value = takeOptionWithSyntax(args, option)?.value;
      if (value !== undefined) body[field] = settingBoolean(value, option);
    }
    const accounts = takeOptionWithSyntax(args, "--ultra-fast-accounts")?.value;
    if (accounts !== undefined) {
      const ids = accounts.split(",").map(id => id.trim());
      if (ids.some(id => !id)) throw new CliUsageError("--ultra-fast-accounts requires all, none, or account IDs");
      body.ultraFastAccountIds = accounts === "all" ? null : accounts === "none" ? [] : ids;
    }
    const mode = takeOptionWithSyntax(args, "--stream-mode")?.value;
    if (mode !== undefined) {
      if (!["auto", "legacy-tee", "eager-relay"].includes(mode)) throw new CliUsageError("Invalid --stream-mode");
      body.streamMode = mode;
    }
    takeMainHardLockSettings(args, body);
    const lockAction = body.codexMainAccountHardLockUnlock ?? body.codexMainAccountHardLockResume;
    const live = takeLiveSettings(args);
    if (lockAction !== undefined && live) throw new CliUsageError("Unlock or resume must be sent alone");
    if (args.length || (!Object.keys(body).length && !live)) throw new CliUsageError("Provide supported system setting options and optional --json");
    const pinned = { ...deps, baseUrl: await runtimeBaseUrl(deps) };
    if (live) {
      const current = live.needsCurrent ? await runtimeRequest("/api/settings", { redirect: "error" }, pinned) : {};
      if (!record(current)) throw new Error("Invalid settings response");
      Object.assign(body, live.body(current));
    }
    const response = await runtimeRequest("/api/settings", { method: "PUT", redirect: "error", body: serializeManagementJson(body) }, pinned);
    if (!record(response) || response.ok !== true) throw new Error("Invalid settings receipt");
    const observed: Record<string, unknown> = {};
    const unverified: string[] = [];
    if (lockAction !== undefined || body.codexMainAccountHardLockThresholds !== undefined) {
      try {
        const readBack = await runtimeRequest("/api/settings", { redirect: "error" }, pinned);
        const lock = record(readBack) && record(readBack.mainAccountHardLock) ? readBack.mainAccountHardLock : {};
        if (record(body.codexMainAccountHardLockThresholds)) {
          const actual = record(lock.thresholds) ? lock.thresholds : {};
          const selected: Record<string, number> = {};
          for (const [kind, value] of Object.entries(body.codexMainAccountHardLockThresholds)) {
            if (actual[kind] === value) selected[kind] = value as number;
            else unverified.push(`codexMainAccountHardLockThresholds.${kind}`);
          }
          observed.codexMainAccountHardLockThresholds = selected;
        }
        if (lockAction !== undefined) {
          const overrides = Array.isArray(lock.overrides) ? lock.overrides : undefined;
          if (!overrides || overrides.some(row => !record(row) || !["short", "long"].includes(String(row.window)) || typeof row.expiresAt !== "number")) {
            unverified.push("mainAccountHardLockOverrides");
          } else {
            observed.mainAccountHardLockOverrides = overrides.map(row => ({ window: row.window, expiresAt: row.expiresAt,
              ...(typeof row.resetAt === "number" ? { resetAt: row.resetAt } : {}), ...(row.suspended === true ? { suspended: true } : {}) }));
            for (const kind of lockAction === "both" ? ["short", "long"] : [lockAction]) {
              const present = overrides.some(row => row.window === kind);
              if (present !== (body.codexMainAccountHardLockUnlock !== undefined)) unverified.push(`mainAccountHardLockOverrides.${kind}`);
            }
          }
        }
      } catch { unverified.push("mainAccountHardLock"); }
    }
    for (const [key, requested] of Object.entries(body)) {
      if (key === "ultraFastTier" || key === "ultraFastAccountIds" || key === "codexMainAccountHardLockThresholds" || key === "codexMainAccountHardLockUnlock" || key === "codexMainAccountHardLockResume" || isLiveSettingsField(key)) continue;
      const actual = response[key];
      if (typeof actual === typeof requested && (key !== "streamMode" || ["auto", "legacy-tee", "eager-relay"].includes(actual as string))) observed[key] = actual;
      if (actual !== requested) unverified.push(key);
    }
    observeLiveSettings(body, response, observed, unverified);
    if (Object.hasOwn(body, "ultraFastTier") || Object.hasOwn(body, "ultraFastAccountIds")) {
      try {
        const readBack = await runtimeRequest("/api/settings", { redirect: "error" }, pinned);
        if (record(readBack) && typeof readBack.ultraFastTier === "boolean" && Object.hasOwn(body, "ultraFastTier")) observed.ultraFastTier = readBack.ultraFastTier;
        if (record(readBack) && Object.hasOwn(body, "ultraFastAccountIds") && (readBack.ultraFastAccountIds === null ||
          (Array.isArray(readBack.ultraFastAccountIds) && readBack.ultraFastAccountIds.every(id => typeof id === "string")))) observed.ultraFastAccountIds = readBack.ultraFastAccountIds;
      } catch { /* Acceptance already happened; retain safe unknown verification, not raw error. */ }
      if (Object.hasOwn(body, "ultraFastTier") && observed.ultraFastTier !== body.ultraFastTier) unverified.push("ultraFastTier");
      if (Object.hasOwn(body, "ultraFastAccountIds") && (!Object.hasOwn(observed, "ultraFastAccountIds") ||
        JSON.stringify(observed.ultraFastAccountIds) !== JSON.stringify(body.ultraFastAccountIds))) unverified.push("ultraFastAccountIds");
    }
    const data: Record<string, unknown> = { ok: true, settings: observed };
    let nativePending = false;
    if (Object.hasOwn(body, "codexDesktopAuthless") || Object.hasOwn(body, "codexClientCompaction")) {
      const switches = record(response.codexDesktopSwitches) ? response.codexDesktopSwitches : {};
      const report: Record<string, unknown> = {};
      for (const key of ["codexDesktopAuthless", "codexClientCompaction"]) {
        if (!Object.hasOwn(body, key)) continue;
        const state = desktopState(switches[key]);
        if (state) report[key] = state; else unverified.push(`${key}.effective`);
      }
      const apply = projectSettingsApply(switches.apply);
      if (apply) {
        report.apply = apply;
        nativePending = !apply.applied && apply.reason !== "not_requested";
      } else unverified.push("desktopApply");
      data.desktop = report;
    }
    if (unverified.length) { data.verification = "unverified"; data.unverifiedFields = unverified; }
    const lines = ["System settings accepted.", ...Object.entries(observed).map(([key, value]) => `${key}: ${typeof value === "object" || key === "compactionAdditionalInstructions" ? JSON.stringify(value) : value}`)];
    if (unverified.length) lines.push(`Read-back is unverified for: ${unverified.join(", ")}.`);
    if (nativePending) lines.push("Native client application is deferred or refused; the settings remain saved.");
    if (lockAction !== undefined) { printData(data, wantsJson, lines); return unverified.length ? 1 : 0; }
    const pendingCode = printSettingsResult(data, response.catalogRefreshPending, wantsJson, lines);
    return unverified.length || nativePending ? 1 : pendingCode;
  }, LIVE_SETTINGS_ERRORS);
}
