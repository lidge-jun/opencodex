import { autoSpeedSchema, autoSpeedSettings } from "../../config/schema/auto-speed";
import { readConfigForAdmittedMutation } from "../../config/persisted-mutation";
import { adoptPersistedCompactionRecovery } from "../../config/live-reconcile";
import { withConfigMutationLockSync } from "../../config/mutation-lock";
import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
import { WindowsSecretAclSettleTimeoutError } from "../../lib/windows-secret-acl";
import { MAIN_ACCOUNT_HARD_LOCK_MIN_PERCENT } from "../../codex/quota-types";
import { resolveMainAccountHardLockThresholds } from "../../codex/main-account-hard-lock";
import { getMainAccountExternalUsageWarning } from "../../codex/main-account-external-usage";
import { getObservedMainQuotaIdentityKey } from "../../codex/main-account-cache";
import { handleMainHardLockUnlockRequest, mainHardLockOverridesSnapshot, MAIN_HARD_LOCK_RESUME_KEY, MAIN_HARD_LOCK_UNLOCK_KEY } from "./main-hard-lock-unlock-route";
import { compactionAdditionalInstructionsSchema, compactionRoutingSchema, MAX_COMPACTION_ADDITIONAL_INSTRUCTIONS, memoryModelsSchema, reasoningRetentionSchema } from "../../config/schema/leaf-validators";
import { routedCompactionPrompt } from "../../responses/compaction";
import { agyAcpUnattendedTargetIssues } from "../../config/schema/agy-acp-references";
import { compactionRecoverySchema } from "../../config/schema/compaction-recovery";
import { mainAccountHardLockFallbackSchema } from "../../config/schema/main-account-hard-lock-fallback";
import { anthropicSidecarPatchError } from "../../config/schema/anthropic-account-pool";
import { isAnthropicInstanceId } from "../../providers/anthropic-instance-id";
import { captureConfigTopLevelRollback } from "../../config/rebase-provenance";
import { getReplayRefusalRetryable, setReplayRefusalRetryable } from "../../lib/upstream-retry";
import { adoptReserveCapabilityMigration, isCodexReserveEnabled, RESERVE_CAPABILITY_MIGRATION_VERSION } from "../../config/reserve-capability";
import { readConfigDiagnostics, readConfigFileSnapshot } from "../../config/diagnostics";
import { ultraFastAccountIdsSchema } from "../../config/schema/config-schema";
import type { IntegrationClientId } from "../../integrations/registry";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readFileSync } from "node:fs";
import type { CatalogModel } from "../../codex/catalog";
import { catalogModelSlug, invalidateCodexModelsCache, nativeContextLimits, nativeModelRows, uniqueCatalogModelsForPublicList } from "../../codex/catalog";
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
import { captureDesktopAppliedMarker, commitDesktopAppliedMarker } from "../../claude/desktop-applied-marker";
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
import { isStreamMode } from "../../lib/bun-stream-caps";
import { isDefaultShadowSourceModels, shadowSourceModelOptions, shadowSourceModels } from "../../lib/shadow-call";
import {
  configureAppOwnedMemoryBudget,
  enforceAppOwnedMemoryBudget,
  MAX_APP_OWNED_MEMORY_BUDGET_MB,
  MIN_APP_OWNED_MEMORY_BUDGET_MB,
  resolveAppOwnedMemoryBudgetBytes,
} from "../../lib/app-owned-memory";
import { enrichProviderFromCatalog, listKeyLoginProviders } from "../../oauth/key-providers";
import { deriveProviderPresets } from "../../providers/derive";
import { providerCodexAccountMode } from "../../providers/registry";
import { routedSlug, slugEquals } from "../../providers/slug-codec";
import { clearProviderQuotaCache, fetchProviderQuotaReports } from "../../providers/quota";
import { isCanonicalOpenAiForwardProvider } from "../../providers/openai-tiers";
import { clearThreadAccountMap } from "../../codex/routing";
import { primeCodexPoolQuotas } from "../../codex/auth-api";
import { isSelectableCodexPoolAccount } from "../../codex/account-id";
import { isCodexAccountPriorityKey } from "../../codex/account-priority";
import { MAIN_CODEX_ACCOUNT_ID } from "../../codex/main-account";
import { getAccountQuota } from "../../codex/quota";
import {
  codexQuotaAutoRefreshStatus,
  runCodexQuotaAutoRefresh,
} from "../../codex/quota-auto-refresh";
import {
  getMainAccountHardLockStatus,
  isMainAccountHardLockEnabled,
} from "../../codex/main-account-hard-lock";
import {
  codexAccountPickerEnabled,
  initializeDefaultCodexAccountNamespaces,
} from "../../codex/account-namespaces";
import { catalogRefreshIsPending } from "../../codex/catalog-refresh-status";
import { siblingOfLivePort } from "../../codex/sibling-start";
import { DEFAULT_PROVIDER_CONTEXT_CAP, globalContextCapValue, providerContextCap, providerContextCaps, setAllProviderContextCaps, setGlobalContextCapValue, setProviderContextCap } from "../../providers/context-cap";
import { resolveCodexHomeDir } from "../../codex/home";
import { readUsageEntries } from "../../usage/log";
import { getUsageDebugLogEntries } from "../../usage/debug";
import { parseRange, parseUsageSurface, summarizeUsage } from "../../usage/summary";
import { stripCodexRuntimeProviderFields } from "../../codex/auth-context";
import { getProviderRegistryEntry } from "../../providers/registry";
import { providerHasStoredApiKey } from "../../providers/api-keys";
import { VISION_REASONING_EFFORTS, isVisionReasoningEffort } from "../../reasoning-effort";
import { normalizeVisionReasoningForModel } from "../../vision/reasoning";
import {
  isValidVisionTimeoutMs,
  MAX_VISION_TIMEOUT_MS,
  MIN_VISION_TIMEOUT_MS,
  resolveEffectiveVisionModel,
  resolveMaxDescriptionsPerTurn,
  resolveVisionBackend,
  resolveVisionTimeoutMs,
} from "../../vision";
import {
  visionCandidateRows,
  visionDescriberIsProvablyBlind,
  visionDescriberRejection,
  visionModelOptionsFor,
} from "./vision-sidecar-options";
import {
  webSearchCandidateRows,
  webSearchModelIsRejected,
  webSearchModelOptionsFrom,
  webSearchModelRejection,
  sidecarAnthropicPoolOptions, sidecarOptionsAuth, sidecarSettingsAfterPatch,
} from "./web-search-sidecar-options";
import { validateXaiSearchOptions } from "../../web-search/xai-executor";
import { getDebugLogEntries } from "../../lib/debug-log-buffer";
import { getInjectionDebugLogEntries } from "../../lib/injection-debug-log";
import {
  clearDebugSettings,
  clearDebugSetting,
  getDebugSettings,
  setDebugSettings,
  type DebugFlag,
} from "../../lib/debug-settings";
import type { OcxClaudeCodeConfig, OcxConfig, OcxCustomModel, OcxProviderConfig } from "../../types";
import {
  normalizeShadowCallSourceModels,
  shadowCallFollowConversationError,
  shadowCallSourceModelsError,
  shadowCallTargetError,
} from "./shadow-call-validation";
import { autoReviewOverrideConfigError } from "../../config/provider-validation";
import { ConfigWritePublishedError } from "../../config/persist-unlocked";
import { drainAndShutdown } from "../lifecycle";
import { filterRequestLogs, getRequestLogEntries, type RequestLogEntry } from "../request-log";
import { estimateComboCost, estimateRequestCost, normalizeCostTokens, tokensPerSecond } from "../../usage/cost";
import type { PersistedUsageAttempt } from "../../usage/log";
import { isAllowedRequestOrigin, jsonResponse, providerManagementConfigError, publicProviderBaseUrl, safeConfigDTO } from "../auth-cors";
import { withProviderCatalogCapabilityDTO } from "./provider-capability-config";
import { applySystemEnvToggle } from "../system-env";
import { getCachedStartupHealth, getStartupHealthSnapshot, invalidateStartupHealthCache } from "../startup-health-cache";
import { runWindowsTrayAction } from "../windows-tray-control";
import { runStartupInstallAction, type StartupInstallAction } from "../startup-action-control";
import { displayCodexRuntimePath, effortClampAppliesToRuntime, getCodexRuntimeSnapshot, liveRemovedEfforts, loadLastEffortClamp } from "../../codex/runtime";

import { isPlainRecord, parseDebugLogQuery, tokPerSecondResult, unavailableCostReason, costResult, requestLogDto, stripRegistryOnlyStaticHeaders, fetchAllModels } from "./shared";
import type { MetricUnavailableReason, TokPerSecondResult, CostEstimateReason, CostResult, MetricSource } from "./shared";
import type { ManagementContext } from "./context";
import { readManagementJsonBody, rethrowManagementBodyTooLarge } from "./body";

function quotaAutoRefreshSettings(config: OcxConfig) {
  return Object.fromEntries(Object.entries(config.codexQuotaAutoRefresh ?? {}).map(([id, setting]) => [
    id,
    { fiveHour: setting.fiveHour === true, weekly: setting.weekly === true },
  ]));
}

/** The complete shadow-call settings body shared by GET and a successful PUT. */
function shadowCallSettingsResponse(config: OcxConfig) {
  const sci = config.shadowCallIntercept ?? {};
  return {
    enabled: sci.enabled === true,
    model: sci.model ?? "",
    sourceModels: shadowSourceModels(sci.sourceModels),
    sourceModelOptions: shadowSourceModelOptions(sci.sourceModels),
    followConversation: { ...sci.followConversation },
  };
}

async function sidecarVisionResponseSettings(config: OcxConfig): Promise<{
  model: string;
  reasoning: string;
  models: Awaited<ReturnType<typeof visionModelOptionsFor>>;
}> {
  const vs = config.visionSidecar ?? {};
  // Match the runtime's one selected Anthropic executor for both backend fallback
  // and catalog reachability; resolving it once prevents the two projections drifting.
  const auth = sidecarOptionsAuth(config, vs.anthropicInstance);
  const anthropicSidecar = auth.isAnthropicAuth && auth.anthropicProviderName && auth.anthropicProvider
    ? { providerName: auth.anthropicProviderName, provider: auth.anthropicProvider, config } : undefined;
  // The routed backend reports its own namespaced model verbatim: it is the
  // dispatched value, and collapsing it through the legacy resolver would
  // display a describer the runtime is not using (roadmap 190).
  const routedActive = vs.backend === "routed" && !!vs.model && vs.model.includes("/");
  const backend = routedActive ? "routed" as const : resolveVisionBackend(vs.backend, anthropicSidecar);
  const model = routedActive && vs.model
    ? vs.model
    : resolveEffectiveVisionModel(config, backend === "routed" ? resolveVisionBackend(undefined, anthropicSidecar) : backend);
  const reasoning = normalizeVisionReasoningForModel(model, vs.reasoning) ?? "low";
  const models = await visionModelOptionsFor(config, anthropicSidecar);
  // Display-only grandfather: a persisted id stays selectable, but the write gate
  // remains stricter and rejects a model that is positively proven blind.
  if (!models.some(option => option.value === model)) {
    models.unshift({ value: model, label: model, backend });
  }
  return { model, reasoning, models };
}

/** One client's outcome from a fan-out sync. Absent from the list means "left alone". */
interface ClientIntegrationSyncOutcome {
  readonly client: "grok" | "claude-desktop" | IntegrationClientId;
  readonly ok: boolean;
  readonly changed?: boolean;
  readonly reason?: string;
  readonly profileId?: number;
}

/** Only the Desktop write's own applied markers may change during a background projection. */
function clientProjectionConfig(config: OcxConfig): OcxConfig {
  const snapshot = structuredClone(config);
  const profile = snapshot.claudeCode?.desktopProfile;
  if (profile) {
    delete profile.appliedFingerprint;
    delete profile.appliedAt;
  }
  return snapshot;
}

/**
 * Re-inject native clients that are switched ON and every file integration whose
 * OpenCodex ownership record is the operator's durable opt-in.
 *
 * Only Codex used to run here, so a catalog change reached Codex and nothing else: a Grok
 * fence or a written Desktop profile kept the context windows it was created with until the
 * next `ocx start`. The startup path already gates each client on its own toggle
 * (`src/cli/index.ts`), and this is that same fan-out for the on-demand command.
 *
 * File integrations use the catalog-refresh coordinator so owned blocks are
 * updated without claiming unowned files. Aside remains on its multi-profile
 * server-owned path inside that coordinator.
 *
 * A client that is OFF or never connected is omitted from the result rather than reported as skipped — the
 * caller has to be able to tell "not touched" from "tried and failed". A client that fails
 * does not fail the sync: Codex is the one that matters for routing, and a broken Grok file
 * should surface as a warning, not as a 500 on a command that did its main job.
 */
export async function syncEnabledClientIntegrations(
  port: number | undefined,
  config: OcxConfig,
  deps: Pick<ManagementContext["deps"],
    "fetchAllModels" | "refreshOwnedCatalogIntegrations" | "writeDesktop3pConfig"> = {},
  options: { unattended?: { isCurrent: () => boolean } } = {},
): Promise<ClientIntegrationSyncOutcome[]> {
  // A sibling instance passes its OWN port here; the Grok fence and the Desktop gateway profile
  // stay on the live owner's (`src/codex/sibling-start.ts`).
  if (port === undefined || siblingOfLivePort() !== null) return [];
  const projectionConfig = options.unattended ? clientProjectionConfig(config) : undefined;
  const { claudeDesktopIntegrationEnabled, grokIntegrationEnabled, localClientSyncAllowed } = await import("../../codex/desired-state");
  const out: ClientIntegrationSyncOutcome[] = [];
  const unattended = options.unattended;
  const admit = () => {
    if (!unattended!.isCurrent()) return false;
    const fresh = loadConfig();
    return localClientSyncAllowed(fresh) && isDeepStrictEqual(clientProjectionConfig(fresh), projectionConfig);
  };
  const stale = () => unattended !== undefined && !admit();
  if (stale()) return out;
  const grok = unattended ? await import("../../grok/inject") : undefined;

  if (grokIntegrationEnabled(config) && (!grok || grok.grokManagedBlockPresent())) {
    try {
      const { syncGrokConfig } = await import("../../grok/sync");
      if (stale()) return out;
      const grokDeps = grok ? {
        fetchAllModels: deps.fetchAllModels ?? (await import("../management-api")).fetchAllModels,
        injectGrokConfig: ((...args: Parameters<typeof grok.injectGrokConfig>) =>
          admit() && grokIntegrationEnabled(loadConfig()) && grok.grokManagedBlockPresent()
            ? grok.injectGrokConfig(...args)
            : { ok: true, changed: false, message: "Grok refresh skipped" }),
      } : undefined;
      const r = unattended
        ? await syncGrokConfig(port, config, {
          ...config.hostname ? { hostname: config.hostname } : {},
          refreshOnly: { admit },
        }, grokDeps)
        : await syncGrokConfig(port, config, config.hostname ? { hostname: config.hostname } : {}, grokDeps);
      out.push(r.ok
        ? { client: "grok", ok: true, changed: r.changed === true }
        : { client: "grok", ok: false, reason: r.message });
    } catch (error) {
      out.push({ client: "grok", ok: false, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  if (stale()) return out;
  const { observeClaudeDesktopMode, resolveClaudeDesktopMode } = await import("../../claude/desktop-first-party");
  // A first-party Desktop must never get a gateway profile written and selected by a sync.
  if (claudeDesktopIntegrationEnabled(config) && resolveClaudeDesktopMode(config, observeClaudeDesktopMode(config)) !== "first-party"
    && (!unattended || !!config.claudeCode?.desktopProfile?.appliedFingerprint)) {
    try {
      const { writeDesktop3pConfig } = await import("../../claude/desktop-3p");
      const { desktopVisibleNativeSlugs, filterCatalogVisibleModels } = await import("../../codex/catalog");
      const models = await (deps.fetchAllModels ?? fetchAllModels)(config);
      // Serialized with Desktop mode transitions (picker lock): a first-party switch cannot interleave.
      const { runPickerTransition } = await import("./claude-desktop-picker-routes");
      await runPickerTransition(config, () => settleConfigRoot(configRoot(), () => {
        // Discovery admits a concurrent OFF or settings edit. Re-read outside C:
        // the writer facade owns L and its final desired-state check under L→C.
        const latest = readConfigForAdmittedMutation();
        // Discovery awaited: the mode may have changed meanwhile. Re-resolve on the fresh read,
        // immediately before the writer, so a first-party switch during fetchAllModels still wins.
        if (stale()) return;
        if (claudeDesktopIntegrationEnabled(latest) && resolveClaudeDesktopMode(latest, observeClaudeDesktopMode(latest)) !== "first-party"
          && (!unattended || !!latest.claudeCode?.desktopProfile?.appliedFingerprint)) {
          const routed = filterCatalogVisibleModels(models, latest)
            .map(model => ({ provider: model.provider, id: model.id, contextWindow: model.contextWindow }));
          const writtenProfile = latest.claudeCode?.desktopProfile;
          const markerBaseline = captureDesktopAppliedMarker(writtenProfile);
          // Keep the attended writer's argument count unchanged, including its lock test seam.
          const writeArgs: Parameters<typeof writeDesktop3pConfig> = [
            port,
            [...desktopVisibleNativeSlugs(latest)],
            routed,
            latest.apiKeys?.[0]?.key,
            "static",
            writtenProfile,
            nativeContextLimits(latest),
          ];
          if (unattended) {
            writeArgs[7] = undefined;
            writeArgs[8] = { appliedFingerprint: writtenProfile!.appliedFingerprint!, admit };
          }
          const r = (deps.writeDesktop3pConfig ?? writeDesktop3pConfig)(...writeArgs);
          if (unattended && r.reason === "desktop_refresh_only_skipped") return;
          if (!r.written || !r.fingerprint) {
            out.push({ client: "claude-desktop", ok: false, reason: r.reason ?? "Claude Desktop write failed" });
          } else {
            const marked = commitDesktopAppliedMarker(markerBaseline, r.fingerprint);
            out.push(marked.status === "unavailable"
              ? { client: "claude-desktop", ok: false, reason: "Claude Desktop applied marker was not saved (" + marked.reason + ")" }
              : marked.value === false
              ? { client: "claude-desktop", ok: false, reason: "Claude Desktop desired profile changed during sync; applied marker skipped" }
              : { client: "claude-desktop", ok: true, changed: true });
          }
        }
      }));
    } catch (error) {
      out.push({ client: "claude-desktop", ok: false, reason: error instanceof Error ? error.message : String(error) });
    }
  }

  if (stale()) return out;
  const { catalogRefreshClientIds, refreshOwnedCatalogIntegrations } = await import("../../integrations/catalog-refresh");
  const refreshOwned = deps.refreshOwnedCatalogIntegrations ?? refreshOwnedCatalogIntegrations;
  out.push(...await refreshOwned({
    models: async () => {
      const { loadExportModels } = await import("./model-rows");
      return loadExportModels(config);
    },
    config,
    port,
  }, catalogRefreshClientIds(unattended ? "unattended" : "serverSync"),
  ...unattended ? [{ refreshOnly: true, admit }] as const : []));

  return out;
}

function publicVisionSidecarSettings(
  config: OcxConfig,
  vision: Awaited<ReturnType<typeof sidecarVisionResponseSettings>>,
) {
  const vs = config.visionSidecar ?? {};
  return {
    enabled: vs.enabled !== false,
    model: vision.model,
    backend: vs.backend,
    ...(vs.anthropicInstance ? { anthropicInstance: vs.anthropicInstance } : {}),
    anthropicPool: sidecarAnthropicPoolOptions(config, { ...vs, backend: vs.backend ?? (vision.models.find(row => row.value === vision.model)?.backend) }),
    reasoning: vision.reasoning,
    maxDescriptionsPerTurn: resolveMaxDescriptionsPerTurn(vs.maxDescriptionsPerTurn),
    timeoutMs: resolveVisionTimeoutMs(vs.timeoutMs),
  };
}

// Each server passes its live config object to every management request. A new
// instance starts with a fresh revision, even if its recovery setting is identical.
type RecoverySnapshot = {
  compactionRecovery: NonNullable<OcxConfig["compactionRecovery"]> | null;
  compactionRecoveryRevision: string;
};
const recoverySnapshots = new WeakMap<OcxConfig, RecoverySnapshot>();

function recoverySnapshot(config: OcxConfig, written = false): RecoverySnapshot {
  const value = config.compactionRecovery ?? null;
  const previous = recoverySnapshots.get(config);
  if (!written && previous && isDeepStrictEqual(previous.compactionRecovery, value)) return previous;
  const snapshot = { compactionRecovery: structuredClone(value), compactionRecoveryRevision: randomUUID() };
  recoverySnapshots.set(config, snapshot);
  return snapshot;
}

/** Serve validated settings and publish catalog-affecting changes after persistence. */
export async function handleConfigRoutes(ctx: ManagementContext): Promise<Response | null> {
  try { return await handleConfigRoutesImpl(ctx); }
  catch (error) {
    if (!(error instanceof WindowsSecretAclSettleTimeoutError)) throw error;
    return jsonResponse({ error: "Could not save settings", code: "write_failed", diagnostic: { stage: "ca", cause: "ETIMEDOUT" } }, 500);
  }
}

async function handleConfigRoutesImpl(ctx: ManagementContext): Promise<Response | null> {
  const { req, url, config, deps, convergeCodexCatalog, syncClaudeAgentDefsBestEffort } = ctx;
  const readStartupHealth = deps.getCachedStartupHealth ?? getCachedStartupHealth;
  // Settings only seed the dashboard chip; /api/startup-health owns the bounded fresh read.
  // Waiting on the Windows service-manager probe here held settings reads and saves open
  // for up to 15s, including the admin-token check. An injected reader stays authoritative.
  const readStartupHealthSnapshot = deps.getCachedStartupHealth ?? getStartupHealthSnapshot;
  if (url.pathname === "/api/config" && req.method === "GET") {
    const dto = safeConfigDTO(config) as { providers: Record<string, Record<string, unknown>> };
    for (const [name, provider] of Object.entries(config.providers)) {
      const publicProvider = dto.providers[name];
      if (publicProvider) publicProvider.hasApiKey = providerHasStoredApiKey(provider);
    }
    return jsonResponse(withProviderCatalogCapabilityDTO(dto, config));
  }

  if (url.pathname === "/api/config" && req.method === "PUT") {
    return jsonResponse({ error: "Full config PUT is disabled. Use /api/providers POST for provider changes." }, 405);
  }

  if (url.pathname === "/api/settings" && req.method === "GET") {
    let resolved: ReturnType<typeof getCodexRuntimeSnapshot>;
    try {
      // Full alternative discovery so newerAvailable warnings work, served stale-while-
      // revalidate: the sync resolver ran `codex --version` per candidate on this request and
      // froze the whole proxy for ~0.6s every memo expiry while the dashboard polled here.
      resolved = getCodexRuntimeSnapshot();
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
      codexDesktopSwitches: describeCodexDesktopSwitches(config, await observedCodexDesktopSwitchApply()),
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

  if (url.pathname === "/api/startup-health" && req.method === "GET") {
    return jsonResponse(await readStartupHealth(config));
  }

  if (url.pathname === "/api/startup-action" && req.method === "POST") {
    let body: { action?: unknown; repair?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!body || !["install-service", "install-shim"].includes(String(body.action))) {
      return jsonResponse({ error: "action must be install-service or install-shim" }, 400);
    }
    if (body.repair !== undefined && typeof body.repair !== "boolean") {
      return jsonResponse({ error: "repair must be a boolean when provided" }, 400);
    }
    try {
      const action = body.action as StartupInstallAction;
      const repair = body.repair === true;
      const result = await (deps.runStartupInstallAction ?? runStartupInstallAction)(action, { repair });
      invalidateStartupHealthCache();
      return jsonResponse({ ok: true, action, repair, message: result.message });
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }

  if (url.pathname === "/api/windows-tray" && req.method === "GET") {
    if (process.platform !== "win32") return jsonResponse({ supported: false, installed: false, running: false, stale: false, summary: `unsupported on ${process.platform}` });
    try {
      return jsonResponse(await runWindowsTrayAction("status"));
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }

  if (url.pathname === "/api/windows-tray" && req.method === "POST") {
    let body: { action?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!body || !["install", "start", "stop", "uninstall"].includes(String(body.action))) {
      return jsonResponse({ error: "action must be install, start, stop, or uninstall" }, 400);
    }
    if (process.platform !== "win32") return jsonResponse({ error: "Windows tray is only supported on Windows" }, 400);
    try {
      const status = await runWindowsTrayAction(body.action as "install" | "start" | "stop" | "uninstall");
      return jsonResponse({ ok: true, status });
    } catch (error) {
      return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, 500);
    }
  }

  if (url.pathname === "/api/settings" && req.method === "PUT") {
    // Each field is optional but at least one must be present; fields are
    // validated when present. streamMode-only PUTs must work: Windows/macOS
    // memory troubleshooting can use this persisted stream-shape escape hatch
    // (a Windows service does not inherit shell env). A stream-shape
    // change applies to NEW turns only — the config object is shared by
    // reference with the request handlers, no restart needed.
    let parsedBody: unknown;
    try { parsedBody = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(parsedBody)) return jsonResponse({ error: "settings body must be an object" }, 400);
    if (Object.hasOwn(parsedBody, MAIN_HARD_LOCK_UNLOCK_KEY) || Object.hasOwn(parsedBody, MAIN_HARD_LOCK_RESUME_KEY)) {
      return handleMainHardLockUnlockRequest(parsedBody, config, req.signal);
    }
    const body = parsedBody as {
      codexAutoStart?: unknown;
      replayRefusalRetryable?: unknown;
      streamMode?: unknown;
      appOwnedMemoryBudgetMb?: unknown;
      codexAccountPickerEnabled?: unknown;
      codexQuotaAutoRefresh?: unknown;
      oauthOpenBrowser?: unknown;
      showCodexCredits?: unknown;
      ultraFastTier?: unknown;
      ultraFastAccountIds?: unknown;
      autoSpeed?: unknown;
      fastRows?: unknown;
      codexMainAccountHardLock?: unknown;
      codexMainAccountHardLockThresholds?: unknown;
      codexMainAccountHardLockFallback?: unknown;
      codexDesktopAuthless?: unknown;
      codexReserveEnabled?: unknown;
      codexClientCompaction?: unknown;
      compactionRouting?: unknown;
      compactionAdditionalInstructions?: unknown;
      compactionRecovery?: unknown;
      expectedCompactionRecoveryRevision?: unknown;
      memoryModels?: unknown;
      reasoningRetention?: unknown;
    };
    if (body.codexAutoStart === undefined
      && body.replayRefusalRetryable === undefined
      && body.streamMode === undefined
      && body.appOwnedMemoryBudgetMb === undefined
      && body.codexAccountPickerEnabled === undefined
      && body.codexQuotaAutoRefresh === undefined
      && body.oauthOpenBrowser === undefined
      && body.showCodexCredits === undefined
      && body.ultraFastTier === undefined
      && body.ultraFastAccountIds === undefined
      && body.autoSpeed === undefined
      && body.fastRows === undefined
      && body.codexMainAccountHardLock === undefined
      && body.codexMainAccountHardLockThresholds === undefined
      && body.codexMainAccountHardLockFallback === undefined
      && body.codexDesktopAuthless === undefined
      && body.codexReserveEnabled === undefined
      && body.codexClientCompaction === undefined
      && body.compactionRouting === undefined
      && body.compactionAdditionalInstructions === undefined
      && body.compactionRecovery === undefined
      && body.reasoningRetention === undefined
      && body.memoryModels === undefined) {
      return jsonResponse({ error: "provide codexAutoStart, replayRefusalRetryable, streamMode, appOwnedMemoryBudgetMb, codexAccountPickerEnabled, codexQuotaAutoRefresh, oauthOpenBrowser, showCodexCredits, ultraFastTier, ultraFastAccountIds, autoSpeed, fastRows, codexMainAccountHardLock, codexMainAccountHardLockThresholds, codexMainAccountHardLockFallback, codexDesktopAuthless, codexReserveEnabled, codexClientCompaction, compactionRouting, compactionAdditionalInstructions, compactionRecovery, reasoningRetention, memoryModels, codexMainAccountHardLockUnlock, or codexMainAccountHardLockResume" }, 400);
    }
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
    if (body.ultraFastAccountIds !== undefined && body.ultraFastAccountIds !== null) {
      const parsed = ultraFastAccountIdsSchema.safeParse(body.ultraFastAccountIds);
      if (!parsed.success || !parsed.data || parsed.data.some(id => id !== MAIN_CODEX_ACCOUNT_ID
        && !(config.codexAccounts ?? []).some(account => account.id === id))) {
        return jsonResponse({ error: "ultraFastAccountIds must be null or an array of configured account IDs" }, 400);
      }
    }
    if (body.fastRows !== undefined && typeof body.fastRows !== "boolean") {
      return jsonResponse({ error: "fastRows boolean is required" }, 400);
    }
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
    let quotaAutoRefreshChange: { id: string; window: "fiveHour" | "weekly"; enabled: boolean } | undefined;
    if (body.codexQuotaAutoRefresh !== undefined) {
      if (!isPlainRecord(body.codexQuotaAutoRefresh)) {
        return jsonResponse({ error: "codexQuotaAutoRefresh must be an object" }, 400);
      }
      const change = body.codexQuotaAutoRefresh;
      const id = typeof change.id === "string" ? change.id.trim() : "";
      if (!isCodexAccountPriorityKey(id)) return jsonResponse({ error: "Invalid account id format" }, 400);
      if (change.window !== "fiveHour" && change.window !== "weekly") {
        return jsonResponse({ error: "window must be fiveHour or weekly" }, 400);
      }
      if (typeof change.enabled !== "boolean") return jsonResponse({ error: "enabled must be a boolean" }, 400);
      const exists = id === MAIN_CODEX_ACCOUNT_ID
        || (config.codexAccounts ?? []).some(account => isSelectableCodexPoolAccount(account) && account.id === id);
      if (!exists) return jsonResponse({ error: "Account not found" }, 404);
      const status = codexQuotaAutoRefreshStatus(config, id, getAccountQuota(id));
      if (change.enabled && !status[change.window === "fiveHour" ? "fiveHourAvailable" : "weeklyAvailable"]) {
        return jsonResponse({ error: "Quota window is not available for this account" }, 409);
      }
      quotaAutoRefreshChange = { id, window: change.window, enabled: change.enabled };
    }
    if (body.appOwnedMemoryBudgetMb !== undefined && (
      typeof body.appOwnedMemoryBudgetMb !== "number"
      || !Number.isInteger(body.appOwnedMemoryBudgetMb)
      || body.appOwnedMemoryBudgetMb < MIN_APP_OWNED_MEMORY_BUDGET_MB
      || body.appOwnedMemoryBudgetMb > MAX_APP_OWNED_MEMORY_BUDGET_MB
    )) {
      return jsonResponse({ error: `appOwnedMemoryBudgetMb must be an integer from ${MIN_APP_OWNED_MEMORY_BUDGET_MB} to ${MAX_APP_OWNED_MEMORY_BUDGET_MB}` }, 400);
    }
    let pickerWasEnabled = false, pickerIsEnabled = false;
    let authlessIsEnabled = false, clientCompactionIsEnabled = false, fastRowsIsEnabled = false;
    let desktopSwitchesChanged = false, fastRowsChanged = false, reserveIsEnabled = false, reserveChanged = false;
    const applySettings = () => {
      if (expectedRevision !== undefined && expectedRevision !== recoverySnapshot(config).compactionRecoveryRevision) {
        return jsonResponse({ error: "Compaction recovery settings have changed", code: "compaction_recovery_conflict" }, 409);
      }
      if (memoryModels?.success || compactionRouting?.success) {
        const issue = agyAcpUnattendedTargetIssues({
          ...config,
          ...(memoryModels?.success ? { memoryModels: memoryModels.data } : {}),
          ...(compactionRouting?.success ? { compactionRouting: compactionRouting.data } : {}),
        }).find(({ path }) => (path[0] === "memoryModels" && memoryModels?.success)
          || (path[0] === "compactionRouting" && compactionRouting?.success));
        if (issue) return jsonResponse({ error: `${issue.path.join(".")}: ${issue.message}` }, 400);
      }
      if (hardLockThresholds) {
        hardLockThresholds = { ...config.codexMainAccountHardLockThresholds, ...hardLockThresholds };
        const defaults = resolveMainAccountHardLockThresholds(undefined);
        if ((hardLockThresholds.short ?? defaults.short) > (hardLockThresholds.long ?? defaults.long)) return jsonResponse({ error: "codexMainAccountHardLockThresholds short must not exceed long" }, 400);
      }
      if (quotaAutoRefreshChange) {
        const { id, window, enabled } = quotaAutoRefreshChange;
        if (id !== MAIN_CODEX_ACCOUNT_ID && !(config.codexAccounts ?? []).some(account => isSelectableCodexPoolAccount(account) && account.id === id)) return jsonResponse({ error: "Account not found" }, 404);
        if (enabled && !codexQuotaAutoRefreshStatus(config, id, getAccountQuota(id))[window === "fiveHour" ? "fiveHourAvailable" : "weeklyAvailable"]) return jsonResponse({ error: "Quota window is not available for this account" }, 409);
      }
      pickerWasEnabled = codexAccountPickerEnabled(config);
      const authlessWasEnabled = config.codexDesktopAuthless === true;
      const reserveWasEnabled = isCodexReserveEnabled(config);
      const clientCompactionWasEnabled = config.codexClientCompaction === true;
      const fastRowsWasEnabled = config.fastRows !== false;
      const restoreCompactionRouting = captureConfigTopLevelRollback(config, ["compactionRouting", "compactionAdditionalInstructions", "compactionRecovery", "memoryModels", "reasoningRetention"]);
      const restoreReplayRefusalRetryable = captureConfigTopLevelRollback(config, ["replayRefusalRetryable"]);
      const previousSettings = {
        codexAutoStart: config.codexAutoStart,
        hasCodexAutoStart: Object.hasOwn(config, "codexAutoStart"),
        streamMode: config.streamMode,
        hasStreamMode: Object.hasOwn(config, "streamMode"),
        appOwnedMemoryBudgetMb: config.appOwnedMemoryBudgetMb,
        hasAppOwnedMemoryBudgetMb: Object.hasOwn(config, "appOwnedMemoryBudgetMb"),
        codexAccountNamespaces: config.codexAccountNamespaces,
        hasCodexAccountNamespaces: Object.hasOwn(config, "codexAccountNamespaces"),
        codexAccountPickerEnabled: config.codexAccountPickerEnabled,
        hasCodexAccountPickerEnabled: Object.hasOwn(config, "codexAccountPickerEnabled"),
        codexQuotaAutoRefresh: config.codexQuotaAutoRefresh,
        hasCodexQuotaAutoRefresh: Object.hasOwn(config, "codexQuotaAutoRefresh"),
        oauthOpenBrowser: config.oauthOpenBrowser,
        hasOauthOpenBrowser: Object.hasOwn(config, "oauthOpenBrowser"),
        showCodexCredits: config.showCodexCredits,
        hasShowCodexCredits: Object.hasOwn(config, "showCodexCredits"),
        ultraFastTier: config.ultraFastTier,
        autoSpeed: config.autoSpeed,
        hasAutoSpeed: Object.hasOwn(config, "autoSpeed"),
        hasUltraFastTier: Object.hasOwn(config, "ultraFastTier"),
        ultraFastAccountIds: config.ultraFastAccountIds,
        hasUltraFastAccountIds: Object.hasOwn(config, "ultraFastAccountIds"),
        fastRows: config.fastRows,
        hasFastRows: Object.hasOwn(config, "fastRows"),
        codexMainAccountHardLockThresholds: config.codexMainAccountHardLockThresholds,
        hasCodexMainAccountHardLockThresholds: Object.hasOwn(config, "codexMainAccountHardLockThresholds"),
        codexMainAccountHardLock: config.codexMainAccountHardLock,
        hasCodexMainAccountHardLock: Object.hasOwn(config, "codexMainAccountHardLock"),
        codexMainAccountHardLockFallback: config.codexMainAccountHardLockFallback,
        hasCodexMainAccountHardLockFallback: Object.hasOwn(config, "codexMainAccountHardLockFallback"),
        codexDesktopAuthless: config.codexDesktopAuthless,
        hasCodexDesktopAuthless: Object.hasOwn(config, "codexDesktopAuthless"),
        codexReserveEnabled: config.codexReserveEnabled,
        hasCodexReserveEnabled: Object.hasOwn(config, "codexReserveEnabled"),
        codexReserveMigration: config.codexReserveMigration,
        hasCodexReserveMigration: Object.hasOwn(config, "codexReserveMigration"),
        codexClientCompaction: config.codexClientCompaction,
        hasCodexClientCompaction: Object.hasOwn(config, "codexClientCompaction"),
      };
      const writesRecovery = body.compactionRecovery !== undefined;
      try {
        if (typeof body.codexAutoStart === "boolean") {
          config.codexAutoStart = body.codexAutoStart;
        }
        if (typeof body.replayRefusalRetryable === "boolean") config.replayRefusalRetryable = body.replayRefusalRetryable;
        if (body.streamMode !== undefined) {
          if (body.streamMode === "auto") {
            deleteConfigTopLevelKey(config, "streamMode");
          } else {
            config.streamMode = body.streamMode as "legacy-tee" | "eager-relay";
          }
        }
        if (typeof body.appOwnedMemoryBudgetMb === "number") {
          config.appOwnedMemoryBudgetMb = body.appOwnedMemoryBudgetMb;
        }
        if (body.codexAccountPickerEnabled === true) {
          config.codexAccountPickerEnabled = true;
          initializeDefaultCodexAccountNamespaces(config);
        } else if (body.codexAccountPickerEnabled === false) {
          config.codexAccountPickerEnabled = false;
        }
        if (typeof body.showCodexCredits === "boolean") config.showCodexCredits = body.showCodexCredits;
        if (typeof body.oauthOpenBrowser === "boolean") {
          config.oauthOpenBrowser = body.oauthOpenBrowser;
        }
        if (autoSpeed?.success) config.autoSpeed = { ...config.autoSpeed, ...autoSpeed.data };
        // Off deletes the key rather than persisting `false`: absent is the documented
        // default, and a written `false` would survive as a decision nobody made.
        if (body.ultraFastTier === true) config.ultraFastTier = true;
        else if (body.ultraFastTier === false) deleteConfigTopLevelKey(config, "ultraFastTier");
        if (body.ultraFastAccountIds === null) deleteConfigTopLevelKey(config, "ultraFastAccountIds");
        else if (Array.isArray(body.ultraFastAccountIds)) config.ultraFastAccountIds = [...body.ultraFastAccountIds] as string[];
        if (body.fastRows === false) config.fastRows = false;
        else if (body.fastRows === true) deleteConfigTopLevelKey(config, "fastRows");
        // Inverted from the pair above because the default is on (#5694): off is the persisted
        // decision, so it writes `false`, while on deletes the key and returns to the default.
        if (hardLockThresholds !== undefined) config.codexMainAccountHardLockThresholds = { ...hardLockThresholds };
        if (body.codexMainAccountHardLock === false) config.codexMainAccountHardLock = false;
        else if (body.codexMainAccountHardLock === true) deleteConfigTopLevelKey(config, "codexMainAccountHardLock");
        if (hardLockFallback === null) deleteConfigTopLevelKey(config, "codexMainAccountHardLockFallback");
        else if (hardLockFallback?.success) config.codexMainAccountHardLockFallback = hardLockFallback.data;
        // An explicit Reserve choice is the operator's decision (#4961); an explicit false is persisted.
        // An authless-only change is not seeded here: the writer seeds from the file under its lock,
        // so a stale live object cannot overwrite another process's Reserve decision.
        if (typeof body.codexReserveEnabled === "boolean") {
          config.codexReserveEnabled = body.codexReserveEnabled;
          config.codexReserveMigration = RESERVE_CAPABILITY_MIGRATION_VERSION;
        }
        if (body.codexDesktopAuthless === true) config.codexDesktopAuthless = true;
        else if (body.codexDesktopAuthless === false) deleteConfigTopLevelKey(config, "codexDesktopAuthless");
        if (body.codexClientCompaction === true) config.codexClientCompaction = true;
        else if (body.codexClientCompaction === false) deleteConfigTopLevelKey(config, "codexClientCompaction");
        if (compactionRouting === null) deleteConfigTopLevelKey(config, "compactionRouting");
        else if (compactionRouting?.success) config.compactionRouting = compactionRouting.data;
        if (compactionAdditionalInstructions === null || (compactionAdditionalInstructions?.success && !compactionAdditionalInstructions.data.trim())) {
          deleteConfigTopLevelKey(config, "compactionAdditionalInstructions");
        } else if (compactionAdditionalInstructions?.success) {
          config.compactionAdditionalInstructions = compactionAdditionalInstructions.data;
        }
        if (compactionRecovery === null) deleteConfigTopLevelKey(config, "compactionRecovery");
        else if (compactionRecovery?.success) config.compactionRecovery = compactionRecovery.data;
        if (reasoningRetention === null) deleteConfigTopLevelKey(config, "reasoningRetention");
        else if (reasoningRetention?.success) config.reasoningRetention = reasoningRetention.data;
        // Null clears both phases; the GUI sends that when neither row names a model.
        if (memoryModels === null) deleteConfigTopLevelKey(config, "memoryModels");
        else if (memoryModels?.success) config.memoryModels = memoryModels.data;
        if (quotaAutoRefreshChange) {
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
        pickerIsEnabled = codexAccountPickerEnabled(config);
        (deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode)(config);
        if (writesRecovery) recoverySnapshot(config, true);
        if (typeof body.replayRefusalRetryable === "boolean") setReplayRefusalRetryable(config.replayRefusalRetryable === true);
        authlessIsEnabled = config.codexDesktopAuthless === true;
        reserveIsEnabled = isCodexReserveEnabled(config);
        reserveChanged = reserveWasEnabled !== reserveIsEnabled;
        clientCompactionIsEnabled = config.codexClientCompaction === true;
        fastRowsIsEnabled = config.fastRows !== false;
        fastRowsChanged = fastRowsWasEnabled !== fastRowsIsEnabled;
        desktopSwitchesChanged = authlessWasEnabled !== authlessIsEnabled || clientCompactionWasEnabled !== clientCompactionIsEnabled;
      } catch (error) {
        // Once the file was published it is the authority; rolling the live object back or recording
        // absent-field deletions would let the next save overwrite what disk already holds.
        if (error instanceof ConfigWritePublishedError) {
          if (writesRecovery) recoverySnapshot(config, true);
          const published = readConfigFileSnapshot();
          if (published.diagnostics.source === "file") adoptReserveCapabilityMigration(config, published.diagnostics.config);
        } else {
          if (previousSettings.hasCodexAutoStart) config.codexAutoStart = previousSettings.codexAutoStart;
          else deleteConfigTopLevelKey(config, "codexAutoStart");
          if (previousSettings.hasStreamMode) config.streamMode = previousSettings.streamMode;
          else deleteConfigTopLevelKey(config, "streamMode");
          if (previousSettings.hasAppOwnedMemoryBudgetMb) {
            config.appOwnedMemoryBudgetMb = previousSettings.appOwnedMemoryBudgetMb;
          } else deleteConfigTopLevelKey(config, "appOwnedMemoryBudgetMb");
          if (previousSettings.hasCodexAccountNamespaces) {
            config.codexAccountNamespaces = previousSettings.codexAccountNamespaces;
          } else deleteConfigTopLevelKey(config, "codexAccountNamespaces");
          if (previousSettings.hasCodexAccountPickerEnabled) {
            config.codexAccountPickerEnabled = previousSettings.codexAccountPickerEnabled;
          } else deleteConfigTopLevelKey(config, "codexAccountPickerEnabled");
          if (previousSettings.hasCodexQuotaAutoRefresh) {
            config.codexQuotaAutoRefresh = previousSettings.codexQuotaAutoRefresh;
          } else deleteConfigTopLevelKey(config, "codexQuotaAutoRefresh");
          if (previousSettings.hasShowCodexCredits) config.showCodexCredits = previousSettings.showCodexCredits;
          else deleteConfigTopLevelKey(config, "showCodexCredits");
          if (previousSettings.hasOauthOpenBrowser) {
            config.oauthOpenBrowser = previousSettings.oauthOpenBrowser;
          } else deleteConfigTopLevelKey(config, "oauthOpenBrowser");
          if (previousSettings.hasAutoSpeed) config.autoSpeed = previousSettings.autoSpeed;
          else deleteConfigTopLevelKey(config, "autoSpeed");
          if (previousSettings.hasUltraFastTier) {
            config.ultraFastTier = previousSettings.ultraFastTier;
          } else deleteConfigTopLevelKey(config, "ultraFastTier");
          if (previousSettings.hasUltraFastAccountIds) config.ultraFastAccountIds = previousSettings.ultraFastAccountIds;
          else deleteConfigTopLevelKey(config, "ultraFastAccountIds");
          if (previousSettings.hasFastRows) {
            config.fastRows = previousSettings.fastRows;
          } else deleteConfigTopLevelKey(config, "fastRows");
          if (previousSettings.hasCodexMainAccountHardLockThresholds) {
            config.codexMainAccountHardLockThresholds = previousSettings.codexMainAccountHardLockThresholds;
          } else deleteConfigTopLevelKey(config, "codexMainAccountHardLockThresholds");
          if (previousSettings.hasCodexMainAccountHardLock) {
            config.codexMainAccountHardLock = previousSettings.codexMainAccountHardLock;
          } else deleteConfigTopLevelKey(config, "codexMainAccountHardLock");
          if (previousSettings.hasCodexMainAccountHardLockFallback) {
            config.codexMainAccountHardLockFallback = previousSettings.codexMainAccountHardLockFallback;
          } else deleteConfigTopLevelKey(config, "codexMainAccountHardLockFallback");
          if (previousSettings.hasCodexDesktopAuthless) {
            config.codexDesktopAuthless = previousSettings.codexDesktopAuthless;
          } else deleteConfigTopLevelKey(config, "codexDesktopAuthless");
          if (previousSettings.hasCodexReserveEnabled) config.codexReserveEnabled = previousSettings.codexReserveEnabled;
          else deleteConfigTopLevelKey(config, "codexReserveEnabled");
          if (previousSettings.hasCodexReserveMigration) config.codexReserveMigration = previousSettings.codexReserveMigration;
          else deleteConfigTopLevelKey(config, "codexReserveMigration");
          if (previousSettings.hasCodexClientCompaction) {
            config.codexClientCompaction = previousSettings.codexClientCompaction;
          } else deleteConfigTopLevelKey(config, "codexClientCompaction");
          restoreCompactionRouting();
        }
        if (error instanceof ConfigWritePublishedError) {
          const published = readConfigFileSnapshot();
          if (published.diagnostics.source === "file") {
            const flag = published.diagnostics.config.replayRefusalRetryable;
            if (flag === undefined) deleteConfigTopLevelKey(config, "replayRefusalRetryable");
            else config.replayRefusalRetryable = flag;
          }
        } else restoreReplayRefusalRetryable();
        if (error instanceof ConfigWritePublishedError && typeof body.replayRefusalRetryable === "boolean") {
          setReplayRefusalRetryable(config.replayRefusalRetryable === true);
        }
        throw error;
      }
      return recoverySnapshot(config);
    };
    const recovery = await settleConfigRoot(configRoot(), () => {
      if (expectedRevision === undefined || deps.saveConfigPreservingClaudeCode) return applySettings();
      // The CLI can commit after the last live reconcile. Keep the read,
      // revision check and reentrant synchronous save in one writer transaction.
      return withConfigMutationLockSync(() => {
        const { diagnostics } = readConfigFileSnapshot({ passive: true });
        if (diagnostics.source === "fallback") return jsonResponse({ error: "Could not read settings", code: "config_unavailable" }, 503);
        adoptPersistedCompactionRecovery(config, diagnostics.config.compactionRecovery);
        return applySettings();
      });
    });
    if (recovery instanceof Response) return recovery;
    if (typeof body.appOwnedMemoryBudgetMb === "number") {
      configureAppOwnedMemoryBudget(resolveAppOwnedMemoryBudgetBytes(body.appOwnedMemoryBudgetMb));
      enforceAppOwnedMemoryBudget();
    }
    // Catalog convergence is not config injection, and the comment that used to sit here said
    // it was. `convergeCodexCatalog` rejects any scope but `catalog` and never reaches the
    // injector, which is why flipping either switch left `config.toml` in its old shape until
    // a separate `ocx sync` (#4809). Both halves are needed when a Desktop switch changes; a
    // picker-only update still refreshes just the catalog.
    // A Reserve change adds or removes the account-qualified Reserve row; config.toml is unaffected.
    const catalogRefresh = pickerWasEnabled !== pickerIsEnabled || desktopSwitchesChanged || fastRowsChanged || reserveChanged || autoSpeed?.success
      ? await convergeCodexCatalog()
      : undefined;
    if (fastRowsChanged) {
      const { readRuntimePort } = await import("../../config/process-state");
      const runtime = (deps.readRuntimePort ?? readRuntimePort)(process.pid);
      await syncEnabledClientIntegrations(runtime?.port, config, deps);
    }
    // Injection second, matching `syncModelsToCodex`: the injected `model_catalog_json` should
    // point at a catalog that has already settled. And it runs here rather than inside the save
    // because coordinated Codex writes acquire the Codex write lock N before the config mutation
    // lock C — awaiting N while still holding C would invert that order.
    const desktopSwitchApply: CodexDesktopSwitchApply = desktopSwitchesChanged
      ? await applyCodexConfigInjection(config)
      : await observedCodexDesktopSwitchApply();
    const codexDesktopSwitches = describeCodexDesktopSwitches(config, desktopSwitchApply);
    const catalogRefreshPending = catalogRefresh
      ? catalogRefreshIsPending(catalogRefresh)
      : false;
    invalidateStartupHealthCache();
    if (quotaAutoRefreshChange) void runCodexQuotaAutoRefresh(config);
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

  if (url.pathname === "/api/diagnostics/project-config" && req.method === "GET") {
    const { getCachedProjectConfigDiagnostics } = await import("../../codex/project-config-warnings");
    const { warnings, grouped } = getCachedProjectConfigDiagnostics();
    return jsonResponse({ warnings, grouped });
  }

  if (url.pathname === "/api/sync" && req.method === "POST") {
    const { syncModelsToCodex } = await import("../../codex/sync");
    const { attachStaleAppServerHint } = await import("../../codex/app-server-processes");
    const [{ readRuntimePort }, { loadConfig }] = await Promise.all([
      import("../../config/process-state"),
      import("../../config"),
    ]);
    // Never use the server-captured startup object for a durable integration
    // decision. A toggle may have persisted while this process was gathering.
    const runtime = readRuntimePort(process.pid);
    const config = loadConfig();
    const result = await syncModelsToCodex(runtime?.port, config, null);
    // A sync used to stop here, so a Grok fence or a Desktop profile kept whatever
    // context windows it was written with while the Codex catalog moved on. The
    // startup path already fans out to every enabled client; this is the same fan-out
    // for the on-demand command. Codex goes first because the others read its catalog.
    const integrations = result.status === "refused"
      ? []
      : await syncEnabledClientIntegrations(runtime?.port, config, deps);
    const status = result.status === "refused" ? 409 : (result.status === "skipped" || result.ok ? 200 : 500);
    return jsonResponse({
      ...attachStaleAppServerHint(result),
      ...(integrations.length > 0 ? { integrations } : {}),
      ...(result.ok ? {} : { error: result.message }),
    }, status);
  }

  if (url.pathname === "/api/update/check" && req.method === "GET") {
    const { normalizeUpdateChannel } = await import("../../update/job");
    const { packageRefresh } = await import("../../update/refresh-scheduler");
    const rawTag = url.searchParams.get("tag");
    if (rawTag && rawTag !== "latest" && rawTag !== "preview") {
      return jsonResponse({ error: "tag must be latest or preview" }, 400);
    }
    return jsonResponse(await (deps.checkPackageUpdate ?? packageRefresh.check)(normalizeUpdateChannel(rawTag)));
  }

  if (url.pathname === "/api/update/run" && req.method === "POST") {
    const { normalizeUpdateChannel, startUpdateJob, UpdateJobError, spawnGuiUpdateWorker } = await import("../../update/job");
    let body: { tag?: unknown; restart?: unknown };
    try { body = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (body.tag !== undefined && body.tag !== "latest" && body.tag !== "preview") {
      return jsonResponse({ error: "tag must be latest or preview" }, 400);
    }
    if (body.restart !== undefined && typeof body.restart !== "boolean") {
      return jsonResponse({ error: "restart boolean is required" }, 400);
    }
    try {
      const channel = normalizeUpdateChannel(body.tag as string | undefined);
      const { packageRefresh } = await import("../../update/refresh-scheduler");
      const checked = await (deps.checkPackageUpdate ?? packageRefresh.check)(channel);
      // Resolve the systemd-scope launcher before spawning: the first request
      // would otherwise run up to four sequential five-second probes inside
      // spawnSync on the shared event loop.
      const { resolveSystemdRunAsync, dashboardRestartRefusal } = await import("../../update/worker-launch");
      const systemdRun = process.platform === "linux" && process.env.INVOCATION_ID
        ? await resolveSystemdRunAsync()
        : undefined;
      const restart = body.restart !== false;
      // Refuse before any package mutation, with or without restart: the update stops the proxy
      // first, so a worker that dies with the service cgroup, or a restart aimed at a unit that
      // does not own this proxy, leaves the dashboard down (#7967).
      // Only an update that would actually run is refused; an unavailable update or a source
      // checkout keeps its own refusal from startUpdateJob.
      if (checked.canUpdate) {
        const { TASK } = await import("../../service/state");
        const refusal = (deps.dashboardRestartRefusal ?? dashboardRestartRefusal)({ systemdRun, unitName: TASK });
        if (refusal) return jsonResponse({ error: refusal, code: "update_restart_unsupervised" }, 409);
      }
      return jsonResponse({ ok: true, job: startUpdateJob(channel, restart, {
        checkForUpdateFn: () => checked,
        spawnWorkerFn: (jobId, runChannel, runRestart) =>
          spawnGuiUpdateWorker(jobId, runChannel, runRestart, { resolveSystemdRun: () => systemdRun }),
      }) });
    } catch (err) {
      if (err instanceof UpdateJobError) {
        return jsonResponse({ error: err.message, code: err.code }, err.status);
      }
      return jsonResponse({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  }

  if (url.pathname === "/api/update/status" && req.method === "GET") {
    const { readUpdateJobForStatus } = await import("../../update/job");
    const job = readUpdateJobForStatus(url.searchParams.get("jobId"));
    if (!job) return jsonResponse({ error: "update job not found" }, 404);
    return jsonResponse({ ok: true, job });
  }

  if (url.pathname === "/api/sidecar-settings" && req.method === "GET") {
    const ws = config.webSearchSidecar ?? {};
    const vision = await sidecarVisionResponseSettings(config);
    const webSearchCandidates = await webSearchCandidateRows(config);
    return jsonResponse({
      webSearch: {
        enabled: ws.enabled !== false,
        model: ws.model ?? "gpt-5.6-luna",
        backend: ws.backend,
        ...(ws.anthropicInstance ? { anthropicInstance: ws.anthropicInstance } : {}),
        anthropicPool: sidecarAnthropicPoolOptions(config, ws),
        streamRoutedModelOutput: ws.streamRoutedModelOutput === true,
        ...(ws.xSearch ? { xSearch: ws.xSearch } : {}),
      },
      vision: publicVisionSidecarSettings(config, vision),
      visionModels: vision.models,
      // ALWAYS present: the dashboard treats an omitted list as "no filter" and
      // falls back to the full model union, so empty must be [] (review B3).
      webSearchModels: webSearchModelOptionsFrom(config, webSearchCandidates),
    });
  }

  if (url.pathname === "/api/sidecar-settings" && req.method === "PUT") {
    let raw: unknown;
    try { raw = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    // Strict shape (review F2): reject non-object bodies and non-object sections instead of throwing
    // on `null` or silently accepting arrays/strings as no-op updates.
    if (!isPlainRecord(raw)) return jsonResponse({ error: "body must be a JSON object" }, 400);
    if (raw.webSearch !== undefined && !isPlainRecord(raw.webSearch)) return jsonResponse({ error: "webSearch must be an object" }, 400);
    if (raw.vision !== undefined && !isPlainRecord(raw.vision)) return jsonResponse({ error: "vision must be an object" }, 400);
    const body = raw as {
      webSearch?: { enabled?: unknown; model?: unknown; backend?: unknown; anthropicInstance?: unknown; reasoning?: unknown; streamRoutedModelOutput?: unknown; exaApiKey?: unknown; xSearch?: unknown };
      vision?: {
        model?: unknown;
        backend?: unknown;
        anthropicInstance?: unknown;
        reasoning?: unknown;
        maxDescriptionsPerTurn?: unknown;
        enabled?: unknown;
        timeoutMs?: unknown;
      };
    };
    const WEB_SEARCH_BACKENDS_UNION = ["openai", "anthropic", "xai", "gemini", "exa"] as const;
    if (body.webSearch && body.webSearch.backend !== undefined && body.webSearch.backend !== null
      && !WEB_SEARCH_BACKENDS_UNION.includes(body.webSearch.backend as never)) {
      return jsonResponse({ error: "webSearch.backend must be openai, anthropic, xai, gemini, exa, or null" }, 400);
    }
    if (body.webSearch?.model !== undefined && typeof body.webSearch.model !== "string") {
      return jsonResponse({ error: "webSearch.model must be a string" }, 400);
    }
    if (body.webSearch && body.webSearch.streamRoutedModelOutput !== undefined
      && typeof body.webSearch.streamRoutedModelOutput !== "boolean") {
      return jsonResponse({ error: "webSearch.streamRoutedModelOutput must be a boolean" }, 400);
    }
    if (body.webSearch && body.webSearch.enabled !== undefined && typeof body.webSearch.enabled !== "boolean") {
      return jsonResponse({ error: "webSearch.enabled must be a boolean" }, 400);
    }
    if (body.vision && body.vision.backend !== undefined
      && body.vision.backend !== null && body.vision.backend !== "openai" && body.vision.backend !== "anthropic"
      && body.vision.backend !== "routed") {
      return jsonResponse({ error: "vision.backend must be openai, anthropic, routed, or null" }, 400);
    }
    if (body.vision && body.vision.maxDescriptionsPerTurn !== undefined
      && (typeof body.vision.maxDescriptionsPerTurn !== "number"
        || !Number.isInteger(body.vision.maxDescriptionsPerTurn)
        || body.vision.maxDescriptionsPerTurn <= 0)) {
      return jsonResponse({ error: "vision.maxDescriptionsPerTurn must be a positive integer" }, 400);
    }
    if (body.vision && body.vision.enabled !== undefined && typeof body.vision.enabled !== "boolean") {
      return jsonResponse({ error: "vision.enabled must be a boolean" }, 400);
    }
    if (body.vision && body.vision.timeoutMs !== undefined && !isValidVisionTimeoutMs(body.vision.timeoutMs)) {
      return jsonResponse({
        error: `vision.timeoutMs must be an integer from ${MIN_VISION_TIMEOUT_MS} to ${MAX_VISION_TIMEOUT_MS}`,
      }, 400);
    }
    if (body.vision?.reasoning !== undefined && !isVisionReasoningEffort(body.vision.reasoning)) {
      return jsonResponse({ error: `vision.reasoning must be ${VISION_REASONING_EFFORTS.join(", ")}` }, 400);
    }
    const evidenceState = JSON.stringify(config);
    const visionEvidence = typeof body.vision?.model === "string" && body.vision.model !== ""
      ? await visionCandidateRows({ ...config, visionSidecar: sidecarSettingsAfterPatch(config.visionSidecar, body.vision) }) : undefined;
    const webEvidence = body.webSearch && (body.webSearch.model !== undefined || body.webSearch.backend !== undefined || body.webSearch.anthropicInstance !== undefined)
      ? await webSearchCandidateRows({ ...config, webSearchSidecar: sidecarSettingsAfterPatch(config.webSearchSidecar, body.webSearch) }) : undefined;
    const committed = await settleConfigRoot(configRoot(), () => {
      if ((visionEvidence || webEvidence) && JSON.stringify(config) !== evidenceState) return jsonResponse({ error: "Sidecar validation state changed during discovery", code: "config_changed" }, 409);
      const instanceError = anthropicSidecarPatchError(config, {
        ...(body.webSearch ? { webSearchSidecar: body.webSearch } : {}),
        ...(body.vision ? { visionSidecar: body.vision } : {}),
      });
      if (instanceError) return jsonResponse({ error: instanceError }, 400);
      // Reject ONLY a model we can prove is blind. An id nothing knows about stays
      // allowed: the operator may be ahead of our catalog, and the runtime never
      // required catalog membership (`tests/vision/vision-reasoning-contract.test.ts`
      // pins `custom-vision` → 200). The catalog is read ONCE and reused for the
      // rejection body, so a 400 cannot cost two provider fetches.
      if (body.vision && typeof body.vision.model === "string" && body.vision.model !== "") {
        const requested = body.vision.model;
        const candidates = visionEvidence!;
        const hint = body.vision.backend === "anthropic" || body.vision.backend === "openai"
          || body.vision.backend === "routed"
          ? body.vision.backend
          : config.visionSidecar?.backend;
        // Coherence (roadmap 170 r2): the forward/OAuth executors POST the model
        // string VERBATIM, so a namespaced id on those backends persists a wire
        // id they cannot run; and "routed" without a namespace cannot route.
        const effectiveBackend = hint ?? "openai";
        const namespaced = requested.includes("/");
        if (namespaced && effectiveBackend !== "routed") {
          return jsonResponse({ error: `vision.model "${requested}" is provider-namespaced; it requires vision.backend "routed"` }, 400);
        }
        if (!namespaced && effectiveBackend === "routed") {
          return jsonResponse({ error: `vision.backend "routed" requires a provider-namespaced vision.model ("provider/model"); got "${requested}"` }, 400);
        }
        if (visionDescriberIsProvablyBlind(config, requested, candidates, hint)) {
          return jsonResponse(visionDescriberRejection("vision.model", requested, config, candidates), 400);
        }
      }

      let normalizedVisionReasoning: ReturnType<typeof normalizeVisionReasoningForModel>;
      let visionReasoningTouched = false;
      if (body.vision && (body.vision.model !== undefined || body.vision.reasoning !== undefined)) {
        visionReasoningTouched = true;
        const model = typeof body.vision.model === "string"
          ? (body.vision.model === "" ? "gpt-5.6-luna" : body.vision.model)
          : (config.visionSidecar?.model || "gpt-5.6-luna");
        const sourceReasoning = body.vision.reasoning ?? config.visionSidecar?.reasoning;
        normalizedVisionReasoning = sourceReasoning === undefined
          ? undefined
          : normalizeVisionReasoningForModel(model, sourceReasoning);
      }

      // Read BEFORE the mutation below: the Codex-side key follows the switch, and a flip is the
      // only case that owes a config.toml rewrite.
      const webSearchEnabledBefore = config.webSearchSidecar?.enabled !== false;
      const visionEnabledBefore = config.visionSidecar?.enabled !== false;
      let webSearchCandidate: OcxConfig["webSearchSidecar"];
      if (body.webSearch) {
        const pairTouched = body.webSearch.model !== undefined || body.webSearch.backend !== undefined || body.webSearch.anthropicInstance !== undefined;
        // Validate against the backend the caller SUBMITTED, across the whole
        // union — not just openai/anthropic (#2457). The union check above has
        // already refused unknown literals, so a surviving string is a member;
        // Array.includes does not narrow, hence the cast. Falling back to the
        // stored backend for xai/gemini/exa both rejected legal pairs and
        // accepted illegal ones: a submitted gemini was checked against a stored
        // openai. null means "unset the backend", and unset resolves to openai.
        const submittedBackend = body.webSearch.backend;
        const effectiveBackend = typeof submittedBackend === "string"
          && WEB_SEARCH_BACKENDS_UNION.includes(submittedBackend as never)
          ? submittedBackend as typeof WEB_SEARCH_BACKENDS_UNION[number]
          : submittedBackend === null
            ? "openai"
            : config.webSearchSidecar?.backend ?? "openai";
        const effectiveModel = typeof body.webSearch.model === "string"
          ? body.webSearch.model || undefined
          : config.webSearchSidecar?.model;
        if (pairTouched && effectiveModel) {
          const candidates = webEvidence!;
          if (webSearchModelIsRejected(effectiveBackend, effectiveModel, candidates)) {
            return jsonResponse(webSearchModelRejection("webSearch.model", effectiveBackend, effectiveModel, candidates), 400);
          }
        }
        webSearchCandidate = { ...config.webSearchSidecar };
        if (body.webSearch.anthropicInstance === null) delete webSearchCandidate.anthropicInstance;
        else if (isAnthropicInstanceId(body.webSearch.anthropicInstance)) webSearchCandidate.anthropicInstance = body.webSearch.anthropicInstance;
        if (typeof body.webSearch.model === "string") {
          if (body.webSearch.model === "") delete webSearchCandidate.model;
          else webSearchCandidate.model = body.webSearch.model;
        }
        if (body.webSearch.backend === null) delete webSearchCandidate.backend;
        else if (WEB_SEARCH_BACKENDS_UNION.includes(body.webSearch.backend as never)) {
          webSearchCandidate.backend = body.webSearch.backend as typeof WEB_SEARCH_BACKENDS_UNION[number];
        }
        if (typeof body.webSearch.reasoning === "string") webSearchCandidate.reasoning = body.webSearch.reasoning;
        // Operator secret for the exa backend: string sets, empty string clears. The GET
        // payload deliberately never carries it and redact.ts strips the key from logs.
        if (typeof body.webSearch.exaApiKey === "string") {
          if (body.webSearch.exaApiKey === "") delete webSearchCandidate.exaApiKey;
          else webSearchCandidate.exaApiKey = body.webSearch.exaApiKey;
        }
        // Opt-in x_search block (L7): null clears; an object is doc-validated before persisting.
        if (body.webSearch.xSearch === null) delete webSearchCandidate.xSearch;
        else if (body.webSearch.xSearch !== undefined) {
          if (!isPlainRecord(body.webSearch.xSearch)) {
            return jsonResponse({ error: "webSearch.xSearch must be an object or null" }, 400);
          }
          const x = body.webSearch.xSearch as Record<string, unknown>;
          const allowedXSearchKeys = new Set([
            "enabled",
            "allowedXHandles",
            "excludedXHandles",
            "fromDate",
            "toDate",
          ]);
          const unknownKey = Object.keys(x).find(key => !allowedXSearchKeys.has(key));
          if (unknownKey !== undefined) {
            return jsonResponse({ error: `webSearch.xSearch.${unknownKey} is not a supported field` }, 400);
          }
          if (x.enabled !== undefined && typeof x.enabled !== "boolean") {
            return jsonResponse({ error: "webSearch.xSearch.enabled must be a boolean" }, 400);
          }
          for (const field of ["allowedXHandles", "excludedXHandles"] as const) {
            const value = x[field];
            if (value !== undefined && (!Array.isArray(value) || !value.every(handle => typeof handle === "string"))) {
              return jsonResponse({ error: `webSearch.xSearch.${field} must be an array of strings` }, 400);
            }
          }
          for (const field of ["fromDate", "toDate"] as const) {
            if (x[field] !== undefined && typeof x[field] !== "string") {
              return jsonResponse({ error: `webSearch.xSearch.${field} must be an ISO-8601 date (YYYY-MM-DD)` }, 400);
            }
          }
          const candidate = {
            ...(x.enabled === true ? { enabled: true } : {}),
            ...(x.allowedXHandles !== undefined ? { allowedXHandles: x.allowedXHandles as string[] } : {}),
            ...(x.excludedXHandles !== undefined ? { excludedXHandles: x.excludedXHandles as string[] } : {}),
            ...(x.fromDate !== undefined ? { fromDate: x.fromDate as string } : {}),
            ...(x.toDate !== undefined ? { toDate: x.toDate as string } : {}),
          };
          const invalid = validateXaiSearchOptions({
            xSearch: candidate.enabled,
            allowedXHandles: candidate.allowedXHandles,
            excludedXHandles: candidate.excludedXHandles,
            fromDate: candidate.fromDate,
            toDate: candidate.toDate,
          });
          if (invalid) return jsonResponse({ error: `webSearch.xSearch invalid: ${invalid}` }, 400);
          webSearchCandidate.xSearch = candidate;
        }
        if (typeof body.webSearch.streamRoutedModelOutput === "boolean") {
          // `false` is the default — drop the key so config files stay minimal.
          if (body.webSearch.streamRoutedModelOutput) webSearchCandidate.streamRoutedModelOutput = true;
          else delete webSearchCandidate.streamRoutedModelOutput;
        }
        if (typeof body.webSearch.enabled === "boolean") {
          // `true` is the default — drop the key so a disable/re-enable cycle does not rewrite the
          // file, exactly like the Vision master switch.
          if (body.webSearch.enabled) delete webSearchCandidate.enabled;
          else webSearchCandidate.enabled = false;
        }
      }
      const visionCandidate = { ...config.visionSidecar };
      if (body.vision) {
        if (body.vision.anthropicInstance === null) delete visionCandidate.anthropicInstance;
        else if (isAnthropicInstanceId(body.vision.anthropicInstance)) visionCandidate.anthropicInstance = body.vision.anthropicInstance;
        if (typeof body.vision.model === "string") {
          if (body.vision.model === "") delete visionCandidate.model;
          else visionCandidate.model = body.vision.model;
        }
        if (body.vision.backend === null) delete visionCandidate.backend;
        else if (body.vision.backend === "openai" || body.vision.backend === "anthropic"
          || body.vision.backend === "routed") {
          visionCandidate.backend = body.vision.backend;
        }
        if (typeof body.vision.maxDescriptionsPerTurn === "number") {
          visionCandidate.maxDescriptionsPerTurn = body.vision.maxDescriptionsPerTurn;
        }
        if (typeof body.vision.enabled === "boolean") {
          // `true` is the default — drop the key so disable/re-enable does not rewrite the file.
          if (body.vision.enabled) delete visionCandidate.enabled;
          else visionCandidate.enabled = false;
        }
        if (typeof body.vision.timeoutMs === "number") {
          visionCandidate.timeoutMs = body.vision.timeoutMs;
        }
        if (visionReasoningTouched) {
          if (normalizedVisionReasoning === undefined) delete visionCandidate.reasoning;
          else visionCandidate.reasoning = normalizedVisionReasoning;
        }
      }

      if (webSearchCandidate) config.webSearchSidecar = webSearchCandidate;
      if (body.vision) config.visionSidecar = visionCandidate;
      saveConfigPreservingClaudeCode(config);
      return { visionEnabledChanged: visionEnabledBefore !== (config.visionSidecar?.enabled !== false),
        webSearchEnabledChanged: typeof body.webSearch?.enabled === "boolean" && webSearchEnabledBefore !== (config.webSearchSidecar?.enabled !== false) };
    });
    if (committed instanceof Response) return committed;
    // Publish the changed attachment affordance to both the managed catalog and Codex cache.
    // Use the existing bounded catalog-only path after persistence, outside the config lock.
    const catalogRefresh = committed.visionEnabledChanged
      ? await convergeCodexCatalog()
      : undefined;
    // The sidecar's own switch is only half of what "off" means: Codex keeps declaring its native
    // hosted `web_search` tool until its own mode says otherwise, and the tool a client advertises
    // is the one the model reaches for — which is why an MCP search server needs the client-side
    // key off too. The injection owns that root key, and a write that cannot happen is reported
    // (the Desktop switches' contract) instead of being stored as if it had.
    const webSearchEnabledChanged = committed.webSearchEnabledChanged;
    const codexWebSearch: CodexDesktopSwitchApply = webSearchEnabledChanged
      ? await applyCodexConfigInjection(config)
      : { applied: false, reason: "not_requested", retryable: false };
    const ws = config.webSearchSidecar ?? {};
    const vision = await sidecarVisionResponseSettings(config);
    const savedWebSearchCandidates = await webSearchCandidateRows(config);
    return jsonResponse({
      ok: true,
      webSearch: {
        enabled: ws.enabled !== false,
        model: ws.model ?? "gpt-5.6-luna",
        backend: ws.backend,
        ...(ws.anthropicInstance ? { anthropicInstance: ws.anthropicInstance } : {}),
        anthropicPool: sidecarAnthropicPoolOptions(config, ws),
        streamRoutedModelOutput: ws.streamRoutedModelOutput === true,
        ...(ws.xSearch ? { xSearch: ws.xSearch } : {}),
      },
      codexWebSearch,
      catalogRefreshPending: catalogRefresh ? catalogRefreshIsPending(catalogRefresh) : false,
      vision: publicVisionSidecarSettings(config, vision),
      visionModels: vision.models,
      // Echoed for the same reason GET always carries it: the dashboard rebuilds
      // its sidecar state from this body, and an omitted key reads as "old
      // server" and falls back to the full union (review F1).
      webSearchModels: webSearchModelOptionsFrom(config, savedWebSearchCandidates),
    });
  }

  if (url.pathname === "/api/shadow-call-settings" && req.method === "GET") {
    return jsonResponse(shadowCallSettingsResponse(config));
  }

  if (url.pathname === "/api/shadow-call-settings" && req.method === "PUT") {
    let raw: unknown;
    try { raw = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(raw)) return jsonResponse({ error: "body must be a JSON object" }, 400);
    const body = raw as { enabled?: unknown; model?: unknown; sourceModels?: unknown; followConversation?: unknown };
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") {
      return jsonResponse({ error: "enabled must be a boolean" }, 400);
    }
    if (body.model !== undefined && typeof body.model !== "string") {
      return jsonResponse({ error: "model must be a string" }, 400);
    }
    const refusal = await settleConfigRoot(configRoot(), () => {
      const sourceModelsError = body.sourceModels === undefined ? null : shadowCallSourceModelsError(body.sourceModels);
      if (sourceModelsError) {
        return jsonResponse({ error: sourceModelsError, code: "shadow_call_source_invalid" }, 400);
      }
      // null clears the map; an object replaces it whole (#9096).
      const followConversationError = body.followConversation === undefined || body.followConversation === null
        ? null : shadowCallFollowConversationError(config, body.followConversation);
      if (followConversationError) {
        return jsonResponse({ error: followConversationError, code: "shadow_call_follow_invalid" }, 400);
      }
      const nextSourceModels = body.sourceModels === undefined
        ? undefined
        : normalizeShadowCallSourceModels(body.sourceModels as string[]);
      const candidateModel = typeof body.model === "string"
        ? body.model
        : body.enabled === true || body.sourceModels !== undefined
          ? config.shadowCallIntercept?.model
          : undefined;
      const targetError = shadowCallTargetError(config, candidateModel, nextSourceModels ?? config.shadowCallIntercept?.sourceModels);
      if (targetError) {
        return jsonResponse({ error: targetError, code: "shadow_call_target_invalid" }, 400);
      }
      const rollback = captureConfigTopLevelRollback(config, ["shadowCallIntercept"]);
      try {
        config.shadowCallIntercept = { ...config.shadowCallIntercept };
        if (typeof body.enabled === "boolean") config.shadowCallIntercept.enabled = body.enabled;
        if (typeof body.model === "string") {
          if (body.model === "") delete config.shadowCallIntercept.model;
          else config.shadowCallIntercept.model = body.model;
        }
        if (nextSourceModels) {
          // Drop a list that merely restates the built-in set, so future client
          // versions can move the defaults without pinning them here.
          if (isDefaultShadowSourceModels(nextSourceModels)) delete config.shadowCallIntercept.sourceModels;
          else config.shadowCallIntercept.sourceModels = nextSourceModels;
        }
        if (body.followConversation !== undefined) {
          const followConversation = (body.followConversation ?? {}) as Record<string, string>;
          if (Object.keys(followConversation).length === 0) delete config.shadowCallIntercept.followConversation;
          else config.shadowCallIntercept.followConversation = { ...followConversation };
        }
        (deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode)(config);
      } catch (error) {
        if (!(error instanceof ConfigWritePublishedError)) rollback();
        throw error;
      }
      return null;
    });
    if (refusal) return refusal;
    return jsonResponse({ ok: true, ...shadowCallSettingsResponse(config) });
  }

  if (url.pathname === "/api/auto-review-settings" && req.method === "GET") {
    const override = config.autoReviewOverride ?? {};
    return jsonResponse({ enabled: override.enabled === true, model: override.model?.trim() ?? "" });
  }

  // #9489: the reviewer each synced catalog row resolves to and the setting that supplies it,
  // computed by the catalog writer's own resolution. Read-only; the selectors are catalog slugs.
  if (url.pathname === "/api/auto-review-settings/effective" && req.method === "GET") {
    const [{ readCurrentCodexCatalog }, { describeAutoReviewModels }] = await Promise.all([
      import("../../codex/catalog/bundled"),
      import("../../codex/catalog/auto-review"),
    ]);
    const rows = describeAutoReviewModels(readCurrentCodexCatalog()?.models, config);
    return jsonResponse({ rows, selectors: rows.map(row => row.slug) });
  }

  if (url.pathname === "/api/auto-review-settings" && req.method === "PUT") {
    let raw: unknown;
    try { raw = await readManagementJsonBody(req); } catch (error) { rethrowManagementBodyTooLarge(error); return jsonResponse({ error: "invalid JSON body" }, 400); }
    if (!isPlainRecord(raw)) return jsonResponse({ error: "body must be a JSON object" }, 400);
    const body = raw as { enabled?: unknown; model?: unknown };
    const shapeError = autoReviewOverrideConfigError(body, "body");
    if (shapeError) return jsonResponse({ error: shapeError }, 400);
    await settleConfigRoot(configRoot(), () => {
      const rollback = captureConfigTopLevelRollback(config, ["autoReviewOverride"]);
      try {
        config.autoReviewOverride = { ...config.autoReviewOverride };
        if (typeof body.enabled === "boolean") config.autoReviewOverride.enabled = body.enabled;
        if (typeof body.model === "string") {
          const trimmed = body.model.trim();
          if (trimmed === "") delete config.autoReviewOverride.model;
          else config.autoReviewOverride.model = trimmed;
        }
        (deps.saveConfigPreservingClaudeCode ?? saveConfigPreservingClaudeCode)(config);
      } catch (error) {
        if (!(error instanceof ConfigWritePublishedError)) rollback();
        throw error;
      }
    });
    // The catalog carries the reviewer stamps, so the new selector has to reach it now; the
    // disposition travels in the body like every other catalog-affecting route.
    const catalogRefresh = await convergeCodexCatalog();
    const override = config.autoReviewOverride ?? {};
    return jsonResponse({ ok: true, enabled: override.enabled === true, model: override.model ?? "", catalogRefresh });
  }
  return null;
}
