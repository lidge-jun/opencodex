import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { codexLaunchProjectAliasIsOwned } from "../cli/codex-launch-ownership";
import { macCodexAppBundleFor, macCodexAppBundles, macCodexAppCommands } from "./mac-app-bundle";
import {
  execCodexFileAsync, installedCodexCandidates, pathCandidates, probeVersion, probeVersionAsync, shimCandidates,
} from "./runtime-probe";
import { loadPersistedCodexRuntime, persistedCodexRuntimeIsPinned } from "./runtime-state";
import {
  codexVersionSupportsPersistent, compareCodexVersions, PATH_MISSING_REASON, sameRuntimeCommand,
  type CatalogDiscovery, type CodexRuntimePinOrigin, type RankedCandidate, type ResolveCodexRuntimeDeps,
  type ResolveCodexRuntimeResult, type ResolvedCodexRuntime, type RuntimeDiscovery, type RuntimeExecFileAsync,
  type RuntimeProbeFailure, type VersionProbeResult,
} from "./runtime-types";
import { discoverWindowsStoreCodexAsync, discoverWindowsStoreCodexSync } from "./windows-store-codex";

type ResolveStep = { kind: "probe"; candidate: RankedCandidate } | { kind: "discover-windows-store" };

interface PersistedSelectionView {
  readonly command: string;
  readonly selectedVersion?: string | null;
  readonly origin?: CodexRuntimePinOrigin;
}

interface DiscoveryState {
  readonly deps: ResolveCodexRuntimeDeps;
  readonly recovery?: CatalogDiscovery;
  readonly envPath?: string;
  readonly persisted: PersistedSelectionView | null;
  readonly pinned: boolean;
  readonly persistedIsUnpinned: boolean;
  readonly appCandidates: readonly string[];
  readonly beforeFallback: RankedCandidate[];
  readonly afterStore: RankedCandidate[];
  readonly seen: Set<string>;
  readonly valid: ResolvedCodexRuntime[];
  readonly failures: RuntimeProbeFailure[];
  readonly probeTimes: Map<ResolvedCodexRuntime, number>;
  readonly probedAppCommands: Set<string>;
  readonly persistentUpgrades: Set<string>;
}

function buildDiscoveryState(deps: ResolveCodexRuntimeDeps, recovery?: CatalogDiscovery): DiscoveryState {
  const env = deps.env ?? process.env;
  const beforeFallback: RankedCandidate[] = [];
  const envPath = env.CODEX_CLI_PATH?.trim();
  if (envPath) beforeFallback.push({ command: envPath, source: "environment" });
  const proposed = recovery?.proposed;
  const saved = proposed ? null : loadPersistedCodexRuntime(deps);
  const pinned = persistedCodexRuntimeIsPinned(saved);
  const persisted: PersistedSelectionView | null = proposed
    ? { command: proposed.command, selectedVersion: proposed.version, origin: "discovered" }
    : saved;
  if (persisted?.command) beforeFallback.push({ command: persisted.command, source: "configured" });
  if (!recovery) {
    for (const command of shimCandidates(deps)) beforeFallback.push({ command, source: "shim" });
    for (const command of pathCandidates(deps)) beforeFallback.push({ command, source: "path" });
  }
  const installed = installedCodexCandidates(deps, !recovery);
  const appCommands = new Set(macCodexAppCommands(deps));
  const appCandidates = installed.filter(command => appCommands.has(command));
  for (const command of installed) {
    if (!appCommands.has(command)) beforeFallback.push({ command, source: "installed" });
  }
  const afterStore: RankedCandidate[] = recovery ? [] : [{ command: "codex", source: "fallback" }];
  for (const command of appCandidates) afterStore.push({ command, source: "installed" });
  return {
    deps, recovery, envPath, persisted, pinned, persistedIsUnpinned: Boolean(persisted?.command) && !pinned,
    appCandidates, beforeFallback, afterStore, seen: new Set(), valid: recovery?.valid ?? [],
    failures: [], probeTimes: new Map(), probedAppCommands: new Set(), persistentUpgrades: new Set(),
  };
}

function recoveryAllowsCandidate(state: DiscoveryState, recovery: CatalogDiscovery, candidate: RankedCandidate): boolean {
  const explicitPin = candidate.source === "configured" && state.pinned;
  if (isAbsolute(candidate.command) && (explicitPin || recovery.trusted(candidate.command))) return true;
  const relevant = candidate.source === "configured" || (state.deps.discoverAlternatives === false && candidate.source === "installed");
  if (relevant && (!isAbsolute(candidate.command) || (state.deps.existsSync ?? existsSync)(candidate.command))) {
    recovery.unverifiedInstall = true;
  }
  return false;
}

function enqueueDarwinPersistentUpgrades(
  state: DiscoveryState,
  candidate: RankedCandidate,
  probed: Extract<VersionProbeResult, { ok: true }>,
): void {
  const { deps } = state;
  if ((deps.platform ?? process.platform) !== "darwin" || state.valid.length !== 1
    || candidate.source !== "configured" || state.persisted?.origin !== "discovered"
    || probed.macAppBundle || probed.version === null || codexVersionSupportsPersistent(probed.version)) {
    return;
  }
  for (const bundle of macCodexAppBundles(deps)) {
    const command = `${bundle}/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex`;
    if (!(deps.existsSync ?? existsSync)(command)) continue;
    state.persistentUpgrades.add(command.toLowerCase());
    state.afterStore.push({ command, source: "installed" });
  }
}

function* probeRankedCandidate(
  state: DiscoveryState,
  candidate: RankedCandidate,
  forceProbe = false,
): Generator<ResolveStep, void, VersionProbeResult | string | null> {
  const { deps, recovery } = state;
  if (candidate.source === "fallback" && deps.probeVersion === false && state.appCandidates.length > 0) return;
  const key = candidate.command.toLowerCase();
  if (state.seen.has(key)) return;
  if (!forceProbe && deps.discoverAlternatives === false && state.valid.length > 0
    && !(state.persistedIsUnpinned && candidate.source === "installed" && !macCodexAppBundleFor(candidate.command, deps))
    && !state.persistentUpgrades.has(key)) {
    return;
  }
  state.seen.add(key);
  if (recovery && !recoveryAllowsCandidate(state, recovery, candidate)) return;
  const probed = (yield { kind: "probe", candidate }) as VersionProbeResult;
  if (!probed.ok) {
    if (recovery && candidate.source === "configured" && !state.pinned && probed.reason !== PATH_MISSING_REASON) {
      recovery.unverifiedInstall = true;
    }
    state.failures.push({ command: candidate.command, source: candidate.source, reason: probed.reason });
    return;
  }
  const runtime = { command: candidate.command, version: probed.version, source: candidate.source };
  if (probed.version) state.probeTimes.set(runtime, Date.now());
  state.valid.push(runtime);
  if (probed.macAppBundle) state.probedAppCommands.add(candidate.command);
  enqueueDarwinPersistentUpgrades(state, candidate, probed);
}

function shouldRunWindowsStoreDiscovery(state: DiscoveryState): boolean {
  const { deps, envPath, valid, persistedIsUnpinned } = state;
  if ((deps.platform ?? process.platform) !== "win32" || deps.probeVersion === false) return false;
  if (deps.discoverAlternatives !== false) return true;
  const envOverrideValid = Boolean(envPath && valid.some(item => sameRuntimeCommand(item.command, envPath) && item.source === "environment"));
  return !envOverrideValid && (valid.length === 0 || persistedIsUnpinned || valid[0]?.source === "installed");
}

function strictlyNewerCandidate(
  state: DiscoveryState,
  current: ResolvedCodexRuntime,
  pool: readonly ResolvedCodexRuntime[],
): ResolvedCodexRuntime | undefined {
  return pool
    .filter(item =>
      !sameRuntimeCommand(item.command, current.command)
      && (!state.probedAppCommands.has(item.command)
        || (state.persistentUpgrades.has(item.command.toLowerCase()) && codexVersionSupportsPersistent(item.version)))
      && typeof item.version === "string"
      && typeof current.version === "string"
      && compareCodexVersions(item.version, current.version) > 0)
    .sort((a, b) => compareCodexVersions(b.version, a.version))[0];
}

function applyPersistedRuntimePreference(
  state: DiscoveryState,
  selected: ResolvedCodexRuntime,
  envValid: ResolvedCodexRuntime | undefined,
): {
  selected: ResolvedCodexRuntime;
  replacedConfigured?: ResolveCodexRuntimeResult["replacedConfigured"];
  supersededDiscovered?: ResolveCodexRuntimeResult["supersededDiscovered"];
} {
  const { deps, persisted, pinned, valid, failures } = state;
  if (!persisted?.command || envValid) return { selected };
  const configured = valid.find(item => sameRuntimeCommand(item.command, persisted.command));
  if (!configured) {
    const configuredRejected = failures.some(item => sameRuntimeCommand(item.command, persisted.command));
    if (!configuredRejected && deps.discoverAlternatives === false) return { selected };
    const replacedConfigured: ResolveCodexRuntimeResult["replacedConfigured"] = {
      from: { command: persisted.command, version: persisted.selectedVersion ?? null, source: "configured" },
      reason: failures.find(item => sameRuntimeCommand(item.command, persisted.command))?.reason ?? "configured runtime is no longer valid",
    };
    return { selected: strictlyNewerCandidate(state, selected, valid) ?? selected, replacedConfigured };
  }
  if (pinned) return { selected: configured };
  const newerDiscovered = strictlyNewerCandidate(state, configured, valid);
  if (!newerDiscovered) return { selected: configured };
  return {
    selected: newerDiscovered,
    supersededDiscovered: {
      from: configured,
      to: newerDiscovered,
      reason: `discovered runtime ${configured.version} superseded by newer runtime ${newerDiscovered.version}`,
    },
  };
}

function selectWinningRuntime(state: DiscoveryState): RuntimeDiscovery {
  const { deps, envPath, valid, failures, probeTimes } = state;
  if (valid.length === 0) {
    return { result: { runtime: { command: "codex", version: null, source: "fallback" }, failures }, selectedProbedAt: null };
  }
  const envValid = envPath ? valid.find(item => sameRuntimeCommand(item.command, envPath) && item.source === "environment") : undefined;
  const initial = envValid ?? valid[0]!;
  let { selected, replacedConfigured, supersededDiscovered } = applyPersistedRuntimePreference(state, initial, envValid);
  if (!envValid && selected.source === "installed" && (deps.platform ?? process.platform) === "win32") {
    selected = strictlyNewerCandidate(state, selected, valid.filter(item => item.source === "installed")) ?? selected;
  }
  const newerAvailable = valid
    .filter(item => !sameRuntimeCommand(item.command, selected.command))
    .sort((a, b) => compareCodexVersions(b.version, a.version))[0];
  const newer = newerAvailable && compareCodexVersions(newerAvailable.version, selected.version) > 0 ? newerAvailable : undefined;
  return {
    result: { runtime: selected, failures, replacedConfigured, supersededDiscovered, newerAvailable: newer },
    selectedProbedAt: probeTimes.get(selected) ?? null,
  };
}

function* resolveCodexRuntimeSteps(
  deps: ResolveCodexRuntimeDeps,
  recovery?: CatalogDiscovery,
): Generator<ResolveStep, RuntimeDiscovery, VersionProbeResult | string | null> {
  const state = buildDiscoveryState(deps, recovery);
  for (const candidate of state.beforeFallback) yield* probeRankedCandidate(state, candidate);
  if (shouldRunWindowsStoreDiscovery(state)) {
    const storeCommand = (yield { kind: "discover-windows-store" }) as string | null;
    if (storeCommand) yield* probeRankedCandidate(state, { command: storeCommand, source: "installed" }, true);
  }
  for (const candidate of state.afterStore) yield* probeRankedCandidate(state, candidate);
  return selectWinningRuntime(state);
}

export function resolveCodexRuntimeUncached(deps: ResolveCodexRuntimeDeps = {}, recovery?: CatalogDiscovery): RuntimeDiscovery {
  const steps = resolveCodexRuntimeSteps(deps, recovery);
  let step = steps.next();
  while (!step.done) {
    const answer = step.value.kind === "discover-windows-store"
      ? discoverWindowsStoreCodexSync(deps)
      : probeVersion(step.value.candidate.command, deps);
    step = steps.next(answer);
  }
  return step.value;
}

/** Catalog recovery and its final priority check share the same pre-probe boundary. */
export function discoverCodexRuntimeCandidates(
  deps: ResolveCodexRuntimeDeps = {},
  trusted = codexLaunchProjectAliasIsOwned,
  discoverAlternatives = true,
  proposed?: ResolvedCodexRuntime,
): { result: ResolveCodexRuntimeResult; valid: ResolvedCodexRuntime[]; unverifiedInstall: boolean } {
  const recovery: CatalogDiscovery = { valid: [], trusted, unverifiedInstall: false, proposed };
  const { result } = resolveCodexRuntimeUncached({ ...deps, discoverAlternatives, probeVersion: true }, recovery);
  return { result, valid: recovery.valid, unverifiedInstall: recovery.unverifiedInstall };
}

export async function resolveCodexRuntimeUncachedAsync(
  deps: ResolveCodexRuntimeDeps,
  execOverride: RuntimeExecFileAsync = execCodexFileAsync,
): Promise<RuntimeDiscovery> {
  const steps = resolveCodexRuntimeSteps(deps);
  let step = steps.next();
  while (!step.done) {
    if (deps.signal?.aborted) throw new Error("Codex runtime resolution aborted");
    const answer = step.value.kind === "discover-windows-store"
      ? await discoverWindowsStoreCodexAsync(deps, execOverride)
      : await probeVersionAsync(step.value.candidate.command, deps, execOverride);
    if (deps.signal?.aborted) throw new Error("Codex runtime resolution aborted");
    step = steps.next(answer);
  }
  return step.value;
}
