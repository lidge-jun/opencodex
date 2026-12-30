




import { assertPersistedConfigNotNewer, readConfigForAdmittedMutation, throwNewerVersionRefusal } from "../../config/persisted-mutation";

import { getConfigDir as configRoot, withConfigDirHardeningSettled as settleConfigRoot } from "../../config/paths";




import { captureDesktopAppliedMarker, commitDesktopAppliedMarker } from "../../claude/desktop-applied-marker";







import type { CatalogModel } from "../../codex/catalog";
import { catalogModelSlug, filterCatalogVisibleModels, invalidateCodexModelsCache, nativeContextLimits, nativeModelRows, uniqueCatalogModelsForPublicList } from "../../codex/catalog";










import {
  adoptPersistedClaudeCode,
  DEFAULT_SUBAGENT_MODELS,
  codexAutoStartEnabled,
  deleteConfigTopLevelKey,
  hasOwnProvider,
  isValidProviderName,
  loadConfig,
  multiAgentGuidanceEnabled,
  mutatePersistedConfig,
  providerBaseUrlConfigError,
  providerHeadersConfigError,
  saveConfigPreservingClaudeCode,
  subagentDefaultSyncEffective,
  validateConfigCandidate,
} from "../../config";






import { hasRoutedSlug, routedSlug, slugEquals } from "../../providers/slug-codec";






import { siblingOfLivePort } from "../../codex/sibling-start";









import type { OcxConfig, OcxCustomModel, OcxProviderConfig } from "../../types";









import { isPlainRecord, parseDebugLogQuery, tokPerSecondResult, unavailableCostReason, costResult, requestLogDto, stripRegistryOnlyStaticHeaders, fetchInitializedModels as fetchAllModels, fetchGrokCandidateModels, buildClaudeDesktopState } from "./shared";


import { managementInferencePort, type ManagementContext } from "./context";

export const GROK_APPLY_JOIN_MS = 120_000;

const GROK_APPLY_TERMINAL_MS = 10 * 60_000;

export const grokApplyEncoder = new TextEncoder();

export let grokApplyFlight: { startedAt: number; promise: Promise<unknown>; bytes: number } | null = null;

export let grokApplyHighWaterBytes = 0;

export let grokApplyTestHooks: { now?: () => number; run?: () => Promise<unknown> } | null = null;

export class GrokApplyBusyError extends Error {}

export function grokApplyFlightSnapshot(): { currentBytes: number; highWaterBytes: number; active: number } {
  return {
    currentBytes: grokApplyFlight?.bytes ?? 0,
    highWaterBytes: grokApplyHighWaterBytes,
    active: grokApplyFlight ? 1 : 0,
  };
}

export function runGrokApplyFlight(): Promise<unknown> {
  const at = grokApplyTestHooks?.now?.() ?? Date.now();
  const current = grokApplyFlight;
  if (current) {
    const age = at - current.startedAt;
    if (age < GROK_APPLY_JOIN_MS) return current.promise;
    if (age <= GROK_APPLY_TERMINAL_MS) return Promise.reject(new GrokApplyBusyError("grok_apply_busy"));
    // A permanently hung operation must not monopolize the singleton forever. Its
    // eventual finally is identity-checked, so it cannot clear a replacement flight.
    if (grokApplyFlight === current) grokApplyFlight = null;
  }

  const flight = { startedAt: at, promise: Promise.resolve() as Promise<unknown>, bytes: 0 };
  flight.promise = (grokApplyTestHooks?.run ?? (async () => {
    const [{ syncGrokConfig }, { readRuntimePort }] = await Promise.all([
      import("../../grok/sync"),
      import("../../config/process-state"),
    ]);
    const currentConfig = loadConfig();
    const runtime = readRuntimePort(process.pid);
    const port = runtime?.port ?? currentConfig.port;
    const hostname = runtime?.hostname ?? currentConfig.hostname;
    flight.bytes = grokApplyEncoder.encode(JSON.stringify(currentConfig)).byteLength
      + grokApplyEncoder.encode(hostname ?? "").byteLength;
    grokApplyHighWaterBytes = Math.max(grokApplyHighWaterBytes, flight.bytes);
    return syncGrokConfig(port, currentConfig, hostname !== undefined ? { hostname } : {});
  }))().finally(() => {
    if (grokApplyFlight === flight) grokApplyFlight = null;
  });
  grokApplyFlight = flight;
  return flight.promise;
}

function runGrokApplyFlightForTests(): Promise<unknown> {
  return runGrokApplyFlight();
}

function setGrokApplyFlightTestHooks(
  hooks: { now?: () => number; run?: () => Promise<unknown> } | null,
): void {
  grokApplyTestHooks = hooks;
  grokApplyFlight = null;
  grokApplyHighWaterBytes = 0;
}

export const grokApplyTestApi = {
  terminalMs: GROK_APPLY_TERMINAL_MS,
  run: runGrokApplyFlightForTests,
  set: setGrokApplyFlightTestHooks,
};

export async function injectionModelOptions(config: OcxConfig, models: readonly CatalogModel[]) {
  const disabled = new Set(config.disabledModels ?? []);
  const { listCatalogNativeSlugs } = await import("../../codex/catalog");
  const nativeModels = listCatalogNativeSlugs()
    .filter(slug => !disabled.has(slug))
    .map(slug => ({ provider: "openai", model: slug, namespaced: slug }));
  const routedModels = uniqueCatalogModelsForPublicList([...models])
    .map(m => ({ provider: m.provider, model: m.id, namespaced: catalogModelSlug(m) }))
    .filter(m => ![...disabled].some(stored => (
      stored === m.namespaced || slugEquals(stored, m.provider, m.model)
    )));
  return [...nativeModels, ...routedModels];
}

export async function injectionModelView(config: OcxConfig, routed: readonly CatalogModel[] | null) {
  const { CODEX_REASONING_LEVELS } = await import("../../reasoning-effort");
  const available = await injectionModelOptions(config, routed ?? []);
  const picked = config.injectionModel;
  if (routed === null && picked && !available.some(option => option.namespaced === picked)) {
    const slash = picked.indexOf("/");
    available.push(slash > 0
      ? { provider: picked.slice(0, slash), model: picked.slice(slash + 1), namespaced: picked }
      : { provider: "openai", model: picked, namespaced: picked });
  }
  return {
    multiAgentGuidanceEnabled: multiAgentGuidanceEnabled(config),
    syncCodexSubagentDefaults: subagentDefaultSyncEffective(config),
    subagentAnyModel: config.subagentAnyModel === true,
    model: config.injectionModel ?? null,
    effort: config.injectionEffort ?? null,
    prompt: config.injectionPrompt ?? null,
    efforts: CODEX_REASONING_LEVELS.map(l => l.effort),
    available,
  };
}


  export async function applyDesktopBestEffort(ctx: ManagementContext): Promise<void> {
    const { config, deps } = ctx;
    if (siblingOfLivePort() !== null) return;
    try {
      const { claudeDesktopIntegrationEnabled } = await import("../../codex/desired-state");
      const admitted = loadConfig();
      if (!claudeDesktopIntegrationEnabled(admitted)) return;
      // A first-party Desktop must never get a gateway profile written and selected behind it.
      const { observeClaudeDesktopMode, resolveClaudeDesktopMode } = await import("../../claude/desktop-first-party");
      if (resolveClaudeDesktopMode(admitted, observeClaudeDesktopMode(admitted)) === "first-party") return;
      if (admitted.claudeCode?.desktopAutoApply === false) return;
      if (!admitted.claudeCode?.desktopProfile) return;
      const { inspectDesktop3pConfigLibrary, writeDesktop3pConfig } = await import("../../claude/desktop-3p");
      const beforeKind = inspectDesktop3pConfigLibrary({
        appliedFingerprint: admitted.claudeCode.desktopProfile.appliedFingerprint ?? null,
      }).kind;
      if (["not_installed", "no_owned_state", "foreign", "unsafe", "broken"].includes(beforeKind)) return;
      const { filterCatalogVisibleModels, desktopVisibleNativeSlugs } = await import("../../codex/catalog");
      const allModels = await (deps.fetchAllModels ?? fetchAllModels)(admitted);
      if (siblingOfLivePort() !== null) return;
      // Serialized with Desktop mode transitions: a first-party switch cannot interleave with this write.
      const { runPickerTransition } = await import("./claude-desktop-picker-routes");
      await runPickerTransition(admitted, () => settleConfigRoot(configRoot(), () => {
        if (siblingOfLivePort() !== null) return undefined;
        const current = readConfigForAdmittedMutation();
        // This is the real guard: the catalog await admits a concurrent explicit OFF.
        if (!claudeDesktopIntegrationEnabled(current)) return undefined;
        // …and a concurrent switch to first-party.
        if (resolveClaudeDesktopMode(current, observeClaudeDesktopMode(current)) === "first-party") return undefined;
        if (current.claudeCode?.desktopAutoApply === false || !current.claudeCode?.desktopProfile) return undefined;
        const afterKind = inspectDesktop3pConfigLibrary({
          appliedFingerprint: current.claudeCode.desktopProfile.appliedFingerprint ?? null,
        }).kind;
        if (["not_installed", "no_owned_state", "foreign", "unsafe", "broken"].includes(afterKind)) return undefined;
        const routed = filterCatalogVisibleModels(allModels, current).map(m => ({ provider: m.provider, id: m.id, contextWindow: m.contextWindow }));
        const writtenProfile = current.claudeCode.desktopProfile;
        const markerBaseline = captureDesktopAppliedMarker(writtenProfile);
        const result = (deps.writeDesktop3pConfig ?? writeDesktop3pConfig)(
          // Live bound port, not config: a CLI override or ephemeral bind must not strand Desktop (#6598).
          managementInferencePort({ config: current, deps }) ?? 10100,
          [...desktopVisibleNativeSlugs(current)],
          routed,
          current.apiKeys?.[0]?.key,
          "static",
          writtenProfile,
          nativeContextLimits(current),
        );
        if (result.written && result.fingerprint) {
          const marked = commitDesktopAppliedMarker(markerBaseline, result.fingerprint);
          if (marked.status === "unavailable" || marked.value === false) {
            console.warn("[claude-desktop] provider-change applied marker skipped");
          }
        }
      }));
    } catch { /* best-effort */ }
  }
