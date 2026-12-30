


import { readConfigForAdmittedMutation } from "../../config/persisted-mutation";


import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";
















import type { IntegrationClientId } from "../../integrations/registry";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";


import { catalogModelSlug, invalidateCodexModelsCache, nativeContextLimits, nativeModelRows, uniqueCatalogModelsForPublicList } from "../../codex/catalog";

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




import { isDefaultShadowSourceModels, shadowSourceModelOptions, shadowSourceModels } from "../../lib/shadow-call";

















import { siblingOfLivePort } from "../../codex/sibling-start";












import type { OcxClaudeCodeConfig, OcxConfig, OcxCustomModel, OcxProviderConfig } from "../../types";














import { isPlainRecord, parseDebugLogQuery, tokPerSecondResult, unavailableCostReason, costResult, requestLogDto, stripRegistryOnlyStaticHeaders, fetchAllModels } from "./shared";

import type { ManagementContext } from "./context";


export function quotaAutoRefreshSettings(config: OcxConfig) {
  return Object.fromEntries(Object.entries(config.codexQuotaAutoRefresh ?? {}).map(([id, setting]) => [
    id,
    { fiveHour: setting.fiveHour === true, weekly: setting.weekly === true },
  ]));
}

export function shadowCallSettingsResponse(config: OcxConfig): Record<string, unknown> {
  const sci = config.shadowCallIntercept ?? {};
  return {
    enabled: sci.enabled === true,
    model: sci.model ?? "",
    sourceModels: shadowSourceModels(sci.sourceModels),
    sourceModelOptions: shadowSourceModelOptions(sci.sourceModels),
    followConversation: { ...sci.followConversation },
  };
}

interface ClientIntegrationSyncOutcome {
  readonly client: "grok" | "claude-desktop" | IntegrationClientId;
  readonly ok: boolean;
  readonly changed?: boolean;
  readonly reason?: string;
  readonly profileId?: number;
}

export function clientProjectionConfig(config: OcxConfig): OcxConfig {
  const snapshot = structuredClone(config);
  const profile = snapshot.claudeCode?.desktopProfile;
  if (profile) {
    delete profile.appliedFingerprint;
    delete profile.appliedAt;
  }
  return snapshot;
}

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

type RecoverySnapshot = {
  compactionRecovery: NonNullable<OcxConfig["compactionRecovery"]> | null;
  compactionRecoveryRevision: string;
};

export const recoverySnapshots = new WeakMap<OcxConfig, RecoverySnapshot>();

export function recoverySnapshot(config: OcxConfig, written = false): RecoverySnapshot {
  const value = config.compactionRecovery ?? null;
  const previous = recoverySnapshots.get(config);
  if (!written && previous && isDeepStrictEqual(previous.compactionRecovery, value)) return previous;
  const snapshot = { compactionRecovery: structuredClone(value), compactionRecoveryRevision: randomUUID() };
  recoverySnapshots.set(config, snapshot);
  return snapshot;
}
