

import { autoSpeedSchema, autoSpeedSettings } from "../../config/schema/auto-speed";







import { getMainAccountExternalUsageWarning } from "../../codex/main-account-external-usage";
import { getObservedMainQuotaIdentityKey } from "../../codex/main-account-cache";
import { handleMainHardLockUnlockRequest, mainHardLockOverridesSnapshot, MAIN_HARD_LOCK_RESUME_KEY, MAIN_HARD_LOCK_UNLOCK_KEY } from "./main-hard-lock-unlock-route";
import { compactionAdditionalInstructionsSchema, compactionRoutingSchema, MAX_COMPACTION_ADDITIONAL_INSTRUCTIONS, memoryModelsSchema, reasoningRetentionSchema } from "../../config/schema/leaf-validators";
import { routedCompactionPrompt } from "../../responses/compaction";




import { getReplayRefusalRetryable, setReplayRefusalRetryable } from "../../lib/upstream-retry";
import { adoptReserveCapabilityMigration, isCodexReserveEnabled, RESERVE_CAPABILITY_MIGRATION_VERSION } from "../../config/reserve-capability";
import { readConfigDiagnostics, readConfigFileSnapshot } from "../../config/diagnostics";







import {
  applyCodexConfigInjection,
  describeCodexDesktopSwitches,
  observedCodexDesktopSwitchApply,
  type CodexDesktopSwitchApply,
} from "../../codex/desktop-switches";
import {
  DEFAULT_SUBAGENT_MODELS,
  codexAutoStartEnabled,
  deleteConfigTopLevelKey,
  hasOwnProvider,
  isValidProviderName,
  loadConfig,
  multiAgentGuidanceEnabled,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  saveConfigPreservingClaudeCode,
} from "../../config";




















import {
  getMainAccountHardLockStatus,
  isMainAccountHardLockEnabled,
} from "../../codex/main-account-hard-lock";
import {
  codexAccountPickerEnabled,
  initializeDefaultCodexAccountNamespaces,
} from "../../codex/account-namespaces";










import { providerHasStoredApiKey } from "../../providers/api-keys";











import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";
import { withProviderCatalogCapabilityDTO } from "./provider-capability-config";

import { getCachedStartupHealth, getStartupHealthSnapshot, invalidateStartupHealthCache } from "../startup-health-cache";
import { runWindowsTrayAction } from "../windows-tray-control";

import { displayCodexRuntimePath, effortClampAppliesToRuntime, getCodexRuntimeSnapshot, liveRemovedEfforts, loadLastEffortClamp } from "../../codex/runtime";


import type { ManagementContext } from "./context";


import { dispatchManagementRoute } from "./route-dispatcher";
import { quotaAutoRefreshSettings, shadowCallSettingsResponse, clientProjectionConfig, recoverySnapshots, recoverySnapshot, syncEnabledClientIntegrations } from "./config-routes-support";

async function handleConfigroutesRoute0(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
if (url.pathname === "/api/config" && req.method === "GET") {
    const dto = safeConfigDTO(config) as { providers: Record<string, Record<string, unknown>> };
    for (const [name, provider] of Object.entries(config.providers)) {
      const publicProvider = dto.providers[name];
      if (publicProvider) publicProvider.hasApiKey = providerHasStoredApiKey(provider);
    }
    return jsonResponse(withProviderCatalogCapabilityDTO(dto, config));
  }
  return null;
}

async function handleConfigroutesRoute1(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
if (url.pathname === "/api/config" && req.method === "PUT") {
    return jsonResponse({ error: "Full config PUT is disabled. Use /api/providers POST for provider changes." }, 405);
  }
  return null;
}

async function handleConfigroutesRoute2(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
if (url.pathname === "/api/settings" && req.method === "GET") {
    let resolved: ReturnType<typeof getCodexRuntimeSnapshot>;
    try {
      // Full alternative discovery so newerAvailable warnings work, served stale-while-
      // revalidate: the sync resolver ran `codex --version` per candidate on this request and
      // froze the whole proxy for ~0.6s every memo expiry while the dashboard polled here.
      resolved = getCodexRuntimeSnapshot("settings");
    } catch {
      resolved = {
        runtime: { command: "codex", version: null, source: "fallback" },
        failures: [],
      };
    }
    const lastClamp = loadLastEffortClamp();
    const clampActive = effortClampAppliesToRuntime(lastClamp, resolved.runtime);
    const warningParts: string[] = [];
    if (resolved.replacedConfigured) {
      warningParts.push(
        `Preferred Codex runtime is unavailable; using ${displayCodexRuntimePath(resolved.runtime.command)} instead.`,
      );
    } else if (
      resolved.runtime.source === "fallback"
      && resolved.failures.length > 0
      && !resolved.runtime.version
    ) {
      warningParts.push("No validated Codex runtime found; falling back to `codex`.");
    }
    if (clampActive) {
      const clampVersion = lastClamp?.runtimeVersion ?? resolved.runtime.version ?? "an older binary";
      warningParts.push(
        `Some reasoning effort options were hidden because OpenCodex used Codex ${clampVersion}.${resolved.newerAvailable ? " A newer Codex installation is available." : ""}`,
      );
    } else if (resolved.newerAvailable) {
      warningParts.push(
        `OpenCodex is using an older Codex binary (${resolved.runtime.version ?? "unknown"}). A newer Codex installation is available.`,
      );
    }
    return jsonResponse({
      // The dashboard renders request-log timestamps. Without this it formats them in the
      // BROWSER's zone, so a KST proxy viewed from a UTC browser reports every request nine
      // hours off (#725). Carried on settings rather than /api/logs because that route's
      // array response has four consumers that would have to change with it.
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      codexAutoStart: codexAutoStartEnabled(config),
      replayRefusalRetryable: getReplayRefusalRetryable(),
      port: config.port,
      hostname: config.hostname ?? "127.0.0.1",
      streamMode: config.streamMode ?? "auto",
      appOwnedMemoryBudgetMb: config.appOwnedMemoryBudgetMb ?? 256,
      codexAccountPickerEnabled: codexAccountPickerEnabled(config),
      codexQuotaAutoRefresh: quotaAutoRefreshSettings(config),
      // Absent means off, same convention: the GUI renders a plain switch without
      // needing to know that `undefined` and `false` mean the same thing here.
      ultraFastTier: config.ultraFastTier === true,
      ultraFastAccountIds: config.ultraFastAccountIds ?? null,
      ultraFastAccountIdsInvalid: (readConfigDiagnostics({ passive: true }).warnings ?? []).some(w => w.startsWith("ultraFastAccountIds")),
      autoSpeed: autoSpeedSettings(config),
      // Absent means on by default: the GUI renders a switch enabled unless explicit false.
      fastRows: config.fastRows !== false,
      codexMainAccountHardLock: isMainAccountHardLockEnabled(config),
      // Absent means off: the fallback is an extension of the lock, so the GUI renders
      // the extended fields empty unless an explicit section exists.
      codexMainAccountHardLockFallback: config.codexMainAccountHardLockFallback ?? null,
      mainAccountHardLock: { ...getMainAccountHardLockStatus(config),
        configIssues: (readConfigDiagnostics({ passive: true }).warnings ?? []).filter(w => w.startsWith("codexMainAccountHardLock")),
        overrides: mainHardLockOverridesSnapshot(config),
        externalUsage: getMainAccountExternalUsageWarning(getObservedMainQuotaIdentityKey()) },
      // Absent means the historical auto-open, so the GUI can render the toggle
      // without having to know that `undefined` and `true` mean the same thing.
      oauthOpenBrowser: config.oauthOpenBrowser !== false,
      showCodexCredits: config.showCodexCredits === true,
      // Absent means off (today's Design B injection), so the GUI/CLI render a plain switch.
      codexDesktopAuthless: config.codexDesktopAuthless === true,
      // Luna Reserve's own switch (#4961); before its one-time seed it still reads the legacy flag.
      codexReserveEnabled: isCodexReserveEnabled(config),
      // Absent keeps Design B remote compaction; true selects the dedicated provider identity.
      codexClientCompaction: config.codexClientCompaction === true,
      codexDesktopSwitches: describeCodexDesktopSwitches(config, await observedCodexDesktopSwitchApply(config)),
      compactionRouting: config.compactionRouting ?? null,
      compactionAdditionalInstructions: typeof config.compactionAdditionalInstructions === "string" && config.compactionAdditionalInstructions.trim()
        ? config.compactionAdditionalInstructions.replace(/\r\n?/g, "\n")
        : null,
      routedCompactionPromptDefaults: {
        standard: routedCompactionPrompt(false),
        preservePrefix: routedCompactionPrompt(true),
        maxAdditionalInstructionsLength: MAX_COMPACTION_ADDITIONAL_INSTRUCTIONS,
      },
      ...recoverySnapshot(config),
      reasoningRetention: config.reasoningRetention ?? null,
      // Absent means both phases keep their existing routes; the GUI renders that as "Off".
      memoryModels: config.memoryModels ?? null,
      startupHealth: await readStartupHealthSnapshot(config),
      codexRuntime: {
        path: displayCodexRuntimePath(resolved.runtime.command),
        version: resolved.runtime.version,
        source: resolved.runtime.source,
        newerAvailable: resolved.newerAvailable
          ? {
            path: displayCodexRuntimePath(resolved.newerAvailable.command),
            version: resolved.newerAvailable.version,
          }
          : null,
        catalogClamp: {
          active: clampActive,
          removedEfforts: clampActive ? [...liveRemovedEfforts(lastClamp)] : [],
          runtimeVersion: clampActive ? (lastClamp?.runtimeVersion ?? null) : null,
        },
        warning: warningParts.length > 0 ? warningParts.join(" ") : null,
      },
    });
  }
  return null;
}

async function handleConfigroutesRoute3(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
if (url.pathname === "/api/startup-health" && req.method === "GET") {
    return jsonResponse(await readStartupHealth(config));
  }
  return null;
}

async function handleConfigroutesRoute4(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
if (url.pathname === "/api/windows-tray" && req.method === "GET") {
    if (process.platform !== "win32") return jsonResponse({ supported: false, installed: false, running: false, stale: false, summary: `unsupported on ${process.platform}` });
    try {
      return jsonResponse(await runWindowsTrayAction("status"));
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }
  return null;
}

async function handleConfigroutesRoute5(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
if (url.pathname === "/api/diagnostics/project-config" && req.method === "GET") {
    const { getCachedProjectConfigDiagnostics } = await import("../../codex/project-config-warnings");
    const { warnings, grouped } = getCachedProjectConfigDiagnostics();
    return jsonResponse({ warnings, grouped });
  }
  return null;
}

async function handleConfigroutesRoute6(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
if (url.pathname === "/api/update/check" && req.method === "GET") {
    const { normalizeUpdateChannel } = await import("../../update/job");
    const { packageRefresh } = await import("../../update/refresh-scheduler");
    const rawTag = url.searchParams.get("tag");
    if (rawTag && rawTag !== "latest" && rawTag !== "preview") {
      return jsonResponse({ error: "tag must be latest or preview" }, 400);
    }
    return jsonResponse(await (deps.checkPackageUpdate ?? packageRefresh.check)(normalizeUpdateChannel(rawTag)));
  }
  return null;
}

async function handleConfigroutesRoute7(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
if (url.pathname === "/api/update/status" && req.method === "GET") {
    const { readUpdateJobForStatus } = await import("../../update/job");
    const job = readUpdateJobForStatus(url.searchParams.get("jobId"));
    if (!job) return jsonResponse({ error: "update job not found" }, 404);
    return jsonResponse({ ok: true, job });
  }
  return null;
}

async function handleConfigroutesRoute8(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
if (url.pathname === "/api/shadow-call-settings" && req.method === "GET") {
    return jsonResponse(shadowCallSettingsResponse(config));
  }
  return null;
}

async function handleConfigroutesRoute9(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
if (url.pathname === "/api/auto-review-settings" && req.method === "GET") {
    const override = config.autoReviewOverride ?? {};
    return jsonResponse({ enabled: override.enabled === true, model: override.model?.trim() ?? "" });
  }
  return null;
}

async function handleConfigroutesRoute10(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, principal, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
if (url.pathname === "/api/auto-review-settings/effective" && req.method === "GET") {
    const [{ readCurrentCodexCatalog }, { describeAutoReviewModels }] = await Promise.all([
      import("../../codex/catalog/bundled"),
      import("../../codex/catalog/auto-review"),
    ]);
    const rows = describeAutoReviewModels(readCurrentCodexCatalog()?.models, config);
    return jsonResponse({ rows, selectors: rows.map(row => row.slug) });
  }
  return null;
}

const routes = [handleConfigroutesRoute0, handleConfigroutesRoute1, handleConfigroutesRoute2, handleConfigroutesRoute3, handleConfigroutesRoute4, handleConfigroutesRoute5, handleConfigroutesRoute6, handleConfigroutesRoute7, handleConfigroutesRoute8, handleConfigroutesRoute9, handleConfigroutesRoute10] as const;

export async function handleRouteFamily(ctx: ManagementContext): Promise<Response | null> {
  return dispatchManagementRoute(ctx, [
    { method: "*", path: /^(?:\/api\/config|\/api\/settings|\/api\/startup-health|\/api\/windows-tray|\/api\/diagnostics\/project-config|\/api\/update\/(?:check|status)|\/api\/shadow-call-settings|\/api\/auto-review-settings(?:\/effective)?)$/, handle: (_ctx, _match) => routes[0](ctx) },
    { method: "*", path: /^(?:\/api\/config|\/api\/settings|\/api\/startup-health|\/api\/windows-tray|\/api\/diagnostics\/project-config|\/api\/update\/(?:check|status)|\/api\/shadow-call-settings|\/api\/auto-review-settings(?:\/effective)?)$/, handle: (_ctx, _match) => routes[1](ctx) },
    { method: "*", path: /^(?:\/api\/config|\/api\/settings|\/api\/startup-health|\/api\/windows-tray|\/api\/diagnostics\/project-config|\/api\/update\/(?:check|status)|\/api\/shadow-call-settings|\/api\/auto-review-settings(?:\/effective)?)$/, handle: (_ctx, _match) => routes[2](ctx) },
    { method: "*", path: /^(?:\/api\/config|\/api\/settings|\/api\/startup-health|\/api\/windows-tray|\/api\/diagnostics\/project-config|\/api\/update\/(?:check|status)|\/api\/shadow-call-settings|\/api\/auto-review-settings(?:\/effective)?)$/, handle: (_ctx, _match) => routes[3](ctx) },
    { method: "*", path: /^(?:\/api\/config|\/api\/settings|\/api\/startup-health|\/api\/windows-tray|\/api\/diagnostics\/project-config|\/api\/update\/(?:check|status)|\/api\/shadow-call-settings|\/api\/auto-review-settings(?:\/effective)?)$/, handle: (_ctx, _match) => routes[4](ctx) },
    { method: "*", path: /^(?:\/api\/config|\/api\/settings|\/api\/startup-health|\/api\/windows-tray|\/api\/diagnostics\/project-config|\/api\/update\/(?:check|status)|\/api\/shadow-call-settings|\/api\/auto-review-settings(?:\/effective)?)$/, handle: (_ctx, _match) => routes[5](ctx) },
    { method: "*", path: /^(?:\/api\/config|\/api\/settings|\/api\/startup-health|\/api\/windows-tray|\/api\/diagnostics\/project-config|\/api\/update\/(?:check|status)|\/api\/shadow-call-settings|\/api\/auto-review-settings(?:\/effective)?)$/, handle: (_ctx, _match) => routes[6](ctx) },
    { method: "*", path: /^(?:\/api\/config|\/api\/settings|\/api\/startup-health|\/api\/windows-tray|\/api\/diagnostics\/project-config|\/api\/update\/(?:check|status)|\/api\/shadow-call-settings|\/api\/auto-review-settings(?:\/effective)?)$/, handle: (_ctx, _match) => routes[7](ctx) },
    { method: "*", path: /^(?:\/api\/config|\/api\/settings|\/api\/startup-health|\/api\/windows-tray|\/api\/diagnostics\/project-config|\/api\/update\/(?:check|status)|\/api\/shadow-call-settings|\/api\/auto-review-settings(?:\/effective)?)$/, handle: (_ctx, _match) => routes[8](ctx) },
    { method: "*", path: /^(?:\/api\/config|\/api\/settings|\/api\/startup-health|\/api\/windows-tray|\/api\/diagnostics\/project-config|\/api\/update\/(?:check|status)|\/api\/shadow-call-settings|\/api\/auto-review-settings(?:\/effective)?)$/, handle: (_ctx, _match) => routes[9](ctx) },
    { method: "*", path: /^(?:\/api\/config|\/api\/settings|\/api\/startup-health|\/api\/windows-tray|\/api\/diagnostics\/project-config|\/api\/update\/(?:check|status)|\/api\/shadow-call-settings|\/api\/auto-review-settings(?:\/effective)?)$/, handle: (_ctx, _match) => routes[10](ctx) },
  ]);
}
