import { codexSupportedReasoningEfforts } from "./catalog/effort";
import { CodexCliSelectionMutationBusyError } from "./cli-update-selection-gate";
import { compareCodexVersions, discoverCodexRuntimeCandidates, displayCodexRuntimePath,
  observeCodexRuntimeSelection, persistCodexRuntimeIfUnchanged, type ResolveCodexRuntimeDeps,
  type ResolvedCodexRuntime } from "./runtime";

export interface RuntimeRecoveryDeps extends ResolveCodexRuntimeDeps {
  supportedEfforts?: (runtime: ResolvedCodexRuntime) => ReadonlySet<string> | null;
}
export type RuntimeRecoveryResult =
  | { kind: "repinned"; from: ResolvedCodexRuntime; to: ResolvedCodexRuntime }
  | { kind: "environment-override" }
  | { kind: "none"; reason: string };

export function recoverCodexRuntimeForCatalog(accepts: (supported: ReadonlySet<string>) => boolean,
  deps: RuntimeRecoveryDeps = {}): RuntimeRecoveryResult {
  const stamp = observeCodexRuntimeSelection(deps);
  const { result, valid } = discoverCodexRuntimeCandidates(deps);
  if (result.runtime.source === "environment") return { kind: "environment-override" };
  const from = valid.find(candidate => candidate.source === "configured")
    ?? result.replacedConfigured?.from ?? result.runtime;
  const candidates = valid.filter(candidate => candidate.command !== from.command && candidate.version !== null
    && (from.version === null || compareCodexVersions(candidate.version, from.version) > 0))
    .sort((a, b) => compareCodexVersions(b.version, a.version));
  for (const candidate of candidates) {
    const supported = deps.supportedEfforts
      ? deps.supportedEfforts(candidate)
      : codexSupportedReasoningEfforts({ commandCandidates: () => [candidate.command], selectedRuntime: candidate });
    if (!supported || !accepts(supported)) continue;
    try {
      if (!persistCodexRuntimeIfUnchanged(candidate, stamp, deps, "discovered")) return { kind: "none", reason: "selection_changed" };
    } catch (error) {
      if (error instanceof CodexCliSelectionMutationBusyError) return { kind: "none", reason: "selection_busy" };
      throw error;
    }
    console.warn(`[opencodex] Changed incompatible Codex runtime ${displayCodexRuntimePath(from.command)} (${from.version ?? "unknown"}) to ${displayCodexRuntimePath(candidate.command)} (${candidate.version}).`);
    return { kind: "repinned", from, to: candidate };
  }
  return { kind: "none", reason: "no_compatible_newer_runtime" };
}
