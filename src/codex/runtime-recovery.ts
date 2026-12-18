import { codexSupportedReasoningEfforts } from "./catalog/effort";
import { CodexCliSelectionMutationBusyError } from "./cli-update-selection-gate";
import { compareCodexVersions, discoverCodexRuntimeCandidates, displayCodexRuntimePath, loadPersistedCodexRuntime,
  observeCodexRuntimeSelection, persistCodexRuntimeIfUnchanged, resolveCodexRuntime, type ResolveCodexRuntimeDeps,
  type ResolvedCodexRuntime } from "./runtime";

export interface RuntimeRecoveryDeps extends ResolveCodexRuntimeDeps {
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

export function recoverCodexRuntimeForCatalog(accepts: (supported: ReadonlySet<string>) => boolean,
  deps: RuntimeRecoveryDeps = {}): RuntimeRecoveryResult {
  const stamp = observeCodexRuntimeSelection(deps);
  const { result, valid } = discoverCodexRuntimeCandidates(deps);
  if (result.runtime.source === "environment") return { kind: "environment-override" };
  const ladder = (runtime: ResolvedCodexRuntime) => deps.supportedEfforts
    ? deps.supportedEfforts(runtime)
    : codexSupportedReasoningEfforts({ commandCandidates: () => [runtime.command], selectedRuntime: runtime });
  // The runtime this selection actually resolves to: a still-valid configured record, otherwise what the
  // resolver picked instead of a broken one. Its incompatibility is re-proven AFTER the stamp, so a
  // selection that changed before the stamp is never replaced on another selection's verdict.
  const judged = valid.find(candidate => candidate.source === "configured") ?? result.runtime;
  const from = valid.find(candidate => candidate.source === "configured") ?? result.replacedConfigured?.from ?? result.runtime;
  const judgedLadder = ladder(judged);
  // Success must leave the runtime the priority-only resolver (catalog gate, readiness, Codex sync) will
  // actually use accepting the catalog: an unpinned "discovered" record can still be superseded there by a
  // strictly newer installed CLI, which may be the incompatible one.
  const effectiveAccepts = (chosen: ResolvedCodexRuntime): boolean => {
    const { supportedEfforts: _ladder, ...resolveDeps } = deps;
    const effective = resolveCodexRuntime({ ...resolveDeps, discoverAlternatives: false }).runtime;
    if (effective.command === chosen.command) return true;
    const supported = ladder(effective);
    return Boolean(supported && accepts(supported));
  };
  if (!judgedLadder) return { kind: "none", reason: "selection_unverified" };
  if (accepts(judgedLadder)) {
    // Full discovery may have chosen a different runtime than the priority-only resolver the catalog
    // gate and readiness use (a broken pin with an older PATH CLI in front of a newer install). Record
    // it, under the same compare-and-swap, so the next priority-only resolve selects it too.
    if (loadPersistedCodexRuntime(deps)?.command !== judged.command) {
      try {
        if (!persistCodexRuntimeIfUnchanged(judged, stamp, deps, "discovered")) return { kind: "none", reason: "selection_changed" };
      } catch (error) {
        if (error instanceof CodexCliSelectionMutationBusyError) return { kind: "none", reason: "selection_busy" };
        throw error;
      }
    }
    if (!effectiveAccepts(judged)) return { kind: "none", reason: "unstable_selection" };
    return { kind: "already-compatible", runtime: judged };
  }
  const candidates = valid.filter(candidate => candidate.command !== judged.command && candidate.version !== null
    && (judged.version === null || compareCodexVersions(candidate.version, judged.version) > 0))
    .sort((a, b) => compareCodexVersions(b.version, a.version));
  for (const candidate of candidates) {
    const supported = ladder(candidate);
    if (!supported || !accepts(supported)) continue;
    try {
      if (!persistCodexRuntimeIfUnchanged(candidate, stamp, deps, "discovered")) return { kind: "none", reason: "selection_changed" };
    } catch (error) {
      if (error instanceof CodexCliSelectionMutationBusyError) return { kind: "none", reason: "selection_busy" };
      throw error;
    }
    if (!effectiveAccepts(candidate)) return { kind: "none", reason: "unstable_selection" };
    console.warn(`[opencodex] Changed incompatible Codex runtime ${displayCodexRuntimePath(from.command)} (${from.version ?? "unknown"}) to ${displayCodexRuntimePath(candidate.command)} (${candidate.version}).`);
    return { kind: "repinned", from, to: candidate };
  }
  return { kind: "none", reason: "no_compatible_newer_runtime" };
}
