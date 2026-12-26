import { codexSupportedReasoningEfforts } from "./catalog/effort";
import { CodexCliSelectionMutationBusyError } from "./cli-update-selection-gate";
import { compareCodexVersions, discoverCodexRuntimeCandidates, displayCodexRuntimePath,
  observeCodexRuntimeSelection, persistCodexRuntimeIfUnchanged, type ResolveCodexRuntimeDeps,
  type ResolvedCodexRuntime, type RestoreRuntimeSelection } from "./runtime";

export interface RuntimeRecoveryDeps extends ResolveCodexRuntimeDeps {
  onConfirmed?: (restore: RestoreRuntimeSelection) => void;
  /** Version observed by the catalog gate, including an incumbent excluded from recovery probes. */
  incumbentVersion?: string | null;
  trustedInstall?: (command: string) => boolean;
  supportedEfforts?: (runtime: ResolvedCodexRuntime) => ReadonlySet<string> | null;
}
export type RuntimeRecoveryResult =
  | { kind: "repinned"; from: ResolvedCodexRuntime; to: ResolvedCodexRuntime }
  /** The selection current at the stamp already accepts the catalog (it changed since the verdict). */
  | { kind: "already-compatible"; runtime: ResolvedCodexRuntime }
  | { kind: "environment-override" }
  | { kind: "none"; reason: string };

/** Whether the catalog may be written: a repin happened, or the current selection already accepts it. */
export function runtimeRecoveryResolved(result: RuntimeRecoveryResult): boolean {
  return result.kind === "repinned" || result.kind === "already-compatible";
}

export function recoverCodexRuntimeForCatalog(accepts: (supported: ReadonlySet<string>, version: string | null) => boolean,
  deps: RuntimeRecoveryDeps = {}): RuntimeRecoveryResult {
  const stamp = observeCodexRuntimeSelection(deps);
  if (stamp.envPath?.trim()) return { kind: "environment-override" };
  const { result, valid, unverifiedInstall } = discoverCodexRuntimeCandidates(deps, deps.trustedInstall);
  if (unverifiedInstall || !valid.length) return { kind: "none", reason: "selection_unverified" };
  const ladder = (runtime: ResolvedCodexRuntime) => deps.supportedEfforts
    ? deps.supportedEfforts(runtime)
    : codexSupportedReasoningEfforts({ commandCandidates: () => [runtime.command], selectedRuntime: runtime });
  // A verified install found by limited discovery need not be the CLI that rejected the
  // catalog. Without a runnable record or an observed version we cannot prove an upgrade.
  const configured = valid.find(candidate => candidate.source === "configured");
  if (!configured && !deps.incumbentVersion) return { kind: "none", reason: "selection_unverified" };
  const upgradesIncumbent = (candidate: ResolvedCodexRuntime) =>
    !deps.incumbentVersion || compareCodexVersions(candidate.version, deps.incumbentVersion) > 0;
  const judged = configured ?? result.runtime;
  const from = configured ?? result.replacedConfigured?.from ?? result.runtime;
  const judgedLadder = ladder(judged);
  // Success must leave the runtime the priority-only resolver (catalog gate, readiness, Codex sync) will
  // actually use accepting the catalog: an unpinned "discovered" record can still be superseded there by a
  // strictly newer installed CLI, which may be the incompatible one.
  const effectiveAccepts = (chosen: ResolvedCodexRuntime, proposed: boolean): boolean => {
    const observation = discoverCodexRuntimeCandidates(deps, deps.trustedInstall, false, proposed ? chosen : undefined);
    if (observation.unverifiedInstall || !observation.valid.some(item => item.source === "configured"
      && item.command === chosen.command && item.version === chosen.version)) {
      return false;
    }
    const effective = observation.result.runtime;
    if (proposed && effective.command === chosen.command) return true;
    const supported = ladder(effective);
    return Boolean(supported && accepts(supported, effective.version));
  };
  const confirmAndPersist = (chosen: ResolvedCodexRuntime): Extract<RuntimeRecoveryResult, { kind: "none" }> | null => {
    const proposed = chosen.source !== "configured";
    if (!effectiveAccepts(chosen, proposed)) return { kind: "none", reason: "unstable_selection" };
    if (!proposed) {
      const after = observeCodexRuntimeSelection(deps);
      return after.bytes === stamp.bytes && after.envPath === stamp.envPath ? null : { kind: "none", reason: "selection_changed" };
    }
    // The installation can change between preflight and persistence. Re-read the actual
    // selection and its effective ladder before authorizing the caller's catalog write.
    let reason = "selection_changed";
    try {
      const saved = persistCodexRuntimeIfUnchanged(chosen, stamp, deps, "discovered", () => {
        if (effectiveAccepts(chosen, false)) return true;
        reason = "unstable_selection";
        return false;
      }, deps.onConfirmed);
      if (!saved) return { kind: "none", reason };
    } catch (error) {
      if (error instanceof CodexCliSelectionMutationBusyError) return { kind: "none", reason: "selection_busy" };
      throw error;
    }
    return null;
  };
  if (!judgedLadder) return { kind: "none", reason: "selection_unverified" };
  if (accepts(judgedLadder, judged.version) && (configured || upgradesIncumbent(judged))) {
    // Full discovery may have chosen a different runtime than the priority-only resolver the catalog
    // gate and readiness use (a broken pin with an older PATH CLI in front of a newer install). Record
    // it, under the same compare-and-swap, so the next priority-only resolve selects it too.
    return confirmAndPersist(judged) ?? { kind: "already-compatible", runtime: judged };
  }
  const candidates = valid.filter(candidate => candidate.command !== judged.command && candidate.version !== null
    && upgradesIncumbent(candidate)
    && (judged.version === null || compareCodexVersions(candidate.version, judged.version) > 0))
    .sort((a, b) => compareCodexVersions(b.version, a.version));
  for (const candidate of candidates) {
    const supported = ladder(candidate);
    if (!supported || !accepts(supported, candidate.version)) continue;
    const failure = confirmAndPersist(candidate);
    if (failure) return failure;
    console.warn(`[opencodex] Changed incompatible Codex runtime ${displayCodexRuntimePath(from.command)} (${from.version ?? "unknown"}) to ${displayCodexRuntimePath(candidate.command)} (${candidate.version}).`);
    return { kind: "repinned", from, to: candidate };
  }
  return { kind: "none", reason: "no_compatible_newer_runtime" };
}
