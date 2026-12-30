import { isPassiveRead } from "../lib/passive-read";
import { CodexCliSelectionMutationBusyError, withCodexCliSelectionParentWriteAsync } from "./cli-update-selection-gate";
import { discoverCodexRuntimeCandidates, resolveCodexRuntimeUncached, resolveCodexRuntimeUncachedAsync } from "./runtime-discovery";
import { execCodexFileAsync } from "./runtime-probe";
import {
  clearCodexRuntimeResolveCache, clearPersistedCodexRuntime, clearPersistedCodexRuntimeAsync,
  codexRuntimeSelectionIdentity, codexRuntimeStateEpoch, getAsyncResolveInflight, getDeferredResolveCache,
  getResolveCache, loadPersistedCodexRuntime, observeCodexRuntimeSelection, parsePersistedCodexRuntime,
  peekCodexRuntimeProcessCache, persistCodexRuntime, persistCodexRuntimeAsync, persistCodexRuntimeIfUnchanged,
  persistedCodexRuntimeIsPinned, persistResolvedCodexRuntime, publishResolveCache, resetCodexRuntimeResolveCacheForTests,
  resolveCacheKey, resolvedRuntimeMutation, RESOLVE_CACHE_MS, setAsyncResolveInflight,
  setCodexRuntimeResolveCacheForTests, setDeferredResolveCache, SETTINGS_VERSION_REFRESH_MS,
  type AsyncRuntimeObservation,
} from "./runtime-state";
import {
  cloneAndDeepFreeze, CODEX_PROGRAM_NOT_FOUND_REASON, codexRuntimeClampStatePath, codexRuntimeIsUnresolved,
  codexRuntimeStatePath, codexVersionSupportsCustomEfforts, codexVersionSupportsPersistent, compareCodexVersions,
  displayCodexRuntimePath, effortClampAppliesToRuntime, formatClampLogLines, formatRuntimeLogLine,
  liveRemovedEfforts, loadLastEffortClamp, parseCodexVersionOutput, persistEffortClamp,
  UNCLAMPABLE_REASONING_EFFORTS, type CodexRuntimePinOrigin, type CodexRuntimeProcessCachePeek,
  type CodexRuntimeSelectionStamp, type CodexRuntimeSource, type DeepReadonly, type EffortClampDiagnostic,
  type PersistedCodexRuntimeState, type ResolveCodexRuntimeDeps, type ResolveCodexRuntimeResult,
  type ResolvedCodexRuntime, type RestoreRuntimeSelection, type RuntimeDiscovery, type RuntimeExecFile,
  type RuntimeExecFileAsync, type RuntimeProbeFailure,
} from "./runtime-types";

export {
  clearCodexRuntimeResolveCache, clearPersistedCodexRuntime, clearPersistedCodexRuntimeAsync,
  CODEX_PROGRAM_NOT_FOUND_REASON, codexRuntimeClampStatePath, codexRuntimeIsUnresolved,
  codexRuntimeSelectionIdentity, codexRuntimeStateEpoch, codexRuntimeStatePath,
  codexVersionSupportsCustomEfforts, codexVersionSupportsPersistent, compareCodexVersions,
  discoverCodexRuntimeCandidates, displayCodexRuntimePath, effortClampAppliesToRuntime, execCodexFileAsync,
  formatClampLogLines, formatRuntimeLogLine, liveRemovedEfforts, loadLastEffortClamp,
  loadPersistedCodexRuntime, observeCodexRuntimeSelection, parseCodexVersionOutput, parsePersistedCodexRuntime,
  peekCodexRuntimeProcessCache, persistCodexRuntime, persistCodexRuntimeAsync, persistCodexRuntimeIfUnchanged,
  persistedCodexRuntimeIsPinned, persistEffortClamp, resetCodexRuntimeResolveCacheForTests,
  setCodexRuntimeResolveCacheForTests, UNCLAMPABLE_REASONING_EFFORTS,
};
export type {
  CodexRuntimePinOrigin, CodexRuntimeProcessCachePeek, CodexRuntimeSelectionStamp, CodexRuntimeSource,
  DeepReadonly, EffortClampDiagnostic, PersistedCodexRuntimeState, ResolveCodexRuntimeDeps,
  ResolveCodexRuntimeResult, ResolvedCodexRuntime, RestoreRuntimeSelection, RuntimeExecFile,
  RuntimeExecFileAsync, RuntimeProbeFailure,
};

export function resolveCodexRuntime(deps: ResolveCodexRuntimeDeps = {}): ResolveCodexRuntimeResult {
  const cacheKey = resolveCacheKey(deps);
  if (deps.probeVersion === false) {
    const deferredMemo = getDeferredResolveCache();
    if (cacheKey && deferredMemo && deferredMemo.key === cacheKey && Date.now() - deferredMemo.at < RESOLVE_CACHE_MS) {
      return cloneAndDeepFreeze(deferredMemo.value);
    }
    const deferred = resolveCodexRuntimeUncached(deps).result;
    if (!cacheKey) return cloneAndDeepFreeze(deferred);
    const memo = { key: cacheKey, at: Date.now(), value: cloneAndDeepFreeze(deferred) };
    setDeferredResolveCache(memo);
    return cloneAndDeepFreeze(memo.value);
  }
  const memo = getResolveCache();
  if (cacheKey && memo && memo.key === cacheKey && Date.now() - memo.at < RESOLVE_CACHE_MS) {
    return cloneAndDeepFreeze(memo.value);
  }
  const discovery = resolveCodexRuntimeUncached(deps);
  if (cacheKey) publishResolveCache(cacheKey, discovery);
  return cloneAndDeepFreeze(discovery.result);
}

export async function resolveCodexRuntimeAsync(deps: ResolveCodexRuntimeDeps = {}): Promise<ResolveCodexRuntimeResult> {
  return cloneAndDeepFreeze((await resolveCodexRuntimeObservationAsync(deps)).result);
}

async function resolveCodexRuntimeObservationAsync(deps: ResolveCodexRuntimeDeps): Promise<AsyncRuntimeObservation> {
  const inputs = codexRuntimeSelectionIdentity(deps);
  const observed = (discovery: RuntimeDiscovery, epoch: number | null): AsyncRuntimeObservation => ({ ...discovery, inputs, epoch });
  if (deps.probeVersion === false) {
    return observed({ result: resolveCodexRuntime(deps), selectedProbedAt: null }, codexRuntimeStateEpoch());
  }
  const cacheKey = resolveCacheKey({ ...deps, signal: undefined });
  const memo = getResolveCache();
  if (cacheKey && memo && memo.key === cacheKey && Date.now() - memo.at < RESOLVE_CACHE_MS) {
    return observed({ result: cloneAndDeepFreeze(memo.value), selectedProbedAt: memo.selectedProbedAt }, codexRuntimeStateEpoch());
  }
  const startedEpoch = codexRuntimeStateEpoch();
  if (!cacheKey || deps.signal) {
    const discovery = await resolveCodexRuntimeUncachedAsync(deps, execCodexFileAsync);
    const current = !deps.signal?.aborted && codexRuntimeStateEpoch() === startedEpoch && codexRuntimeSelectionIdentity(deps) === inputs;
    if (current && cacheKey) publishResolveCache(cacheKey, discovery);
    return observed(discovery, current ? codexRuntimeStateEpoch() : null);
  }
  const inflight = getAsyncResolveInflight();
  if (inflight?.key === cacheKey && inflight.epoch === startedEpoch) return inflight.promise;
  const promise = resolveCodexRuntimeUncachedAsync(deps, execCodexFileAsync).then(discovery => {
    if (codexRuntimeStateEpoch() === startedEpoch && resolveCacheKey(deps) === cacheKey) {
      publishResolveCache(cacheKey, discovery);
      return observed(discovery, codexRuntimeStateEpoch());
    }
    return observed(discovery, null);
  }).finally(() => {
    if (getAsyncResolveInflight()?.promise === promise) setAsyncResolveInflight(null);
  });
  setAsyncResolveInflight({ key: cacheKey, epoch: startedEpoch, promise });
  return promise;
}

/** A routing change needs a current selection, even when settings can still display an old one. */
export async function observeCodexRuntimeForHistory() {
  if (isPassiveRead()) return null;
  const { result, epoch, inputs, selectedProbedAt } = await resolveCodexRuntimeObservationAsync({});
  const version = result.runtime.version;
  if (!version || epoch === null || selectedProbedAt === null) return null;
  const isCurrent = () => {
    const age = Date.now() - selectedProbedAt;
    return getResolveCache()?.epoch === epoch && age >= 0 && age < RESOLVE_CACHE_MS && codexRuntimeSelectionIdentity() === inputs;
  };
  return isCurrent() ? { version, command: result.runtime.command, isCurrent } : null;
}

/** Stale-while-revalidate runtime read for hot UI paths; never waits on a probe. */
export function getCodexRuntimeSnapshot(consumer: "catalog" | "settings" = "catalog"): ResolveCodexRuntimeResult {
  const cacheKey = resolveCacheKey({});
  const memo = getResolveCache()?.key === cacheKey ? getResolveCache() : null;
  const refreshMs = consumer === "settings" && memo?.value.runtime.version ? SETTINGS_VERSION_REFRESH_MS : RESOLVE_CACHE_MS;
  if (memo && Date.now() - memo.at < refreshMs) return cloneAndDeepFreeze(memo.value);
  if (!isPassiveRead()) resolveCodexRuntimeAsync().catch(() => { /* the next read retries */ });
  if (memo) return cloneAndDeepFreeze(memo.value);
  return resolveCodexRuntime({ discoverAlternatives: false, probeVersion: false });
}

export function resolveAndPersistCodexRuntime(deps: ResolveCodexRuntimeDeps = {}): ResolveCodexRuntimeResult {
  return persistResolvedCodexRuntime(resolveCodexRuntime(deps), deps);
}

/** Same selection/persistence as the CLI driver, with stale async results rejected. */
export async function resolveAndPersistCodexRuntimeAsync(
  deps: ResolveCodexRuntimeDeps = {},
  isCurrent: () => boolean = () => true,
): Promise<ResolveCodexRuntimeResult | null> {
  if (deps.signal?.aborted) return null;
  let observation: AsyncRuntimeObservation;
  try {
    observation = await resolveCodexRuntimeObservationAsync(deps);
  } catch (error) {
    if (deps.signal?.aborted) return null;
    throw error;
  }
  const isObservationFresh = () => isCurrent() && observation.epoch !== null
    && observation.epoch === codexRuntimeStateEpoch() && observation.inputs === codexRuntimeSelectionIdentity(deps);
  if (deps.signal?.aborted || !isObservationFresh()) return null;
  if (resolvedRuntimeMutation(observation.result, deps) === null) return cloneAndDeepFreeze(observation.result);
  try {
    return await withCodexCliSelectionParentWriteAsync(() => {
      if (deps.signal?.aborted || !isObservationFresh()) return null;
      return cloneAndDeepFreeze(persistResolvedCodexRuntime(observation.result, deps));
    }, deps);
  } catch (error) {
    if (deps.signal?.aborted) return null;
    if (error instanceof CodexCliSelectionMutationBusyError) {
      if (!isObservationFresh()) return null;
      if (observation.result.runtime.source !== "fallback") {
        return cloneAndDeepFreeze({ ...observation.result, persistError: error.message });
      }
    }
    throw error;
  }
}
