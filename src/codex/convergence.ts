import { automaticCodexWriteSkip } from "./change-record";
import { compareCatalogHealPaths } from "./catalog/heal-observation";
import { getConfigDir, withExpectedConfigGenerationSync } from "../config";
import { reconcileSuccessfulModelDiscoveries } from "../providers/new-model-policy";
import { persistCatalogDiscovery } from "../providers/new-model-policy-runtime";
import { capturePolicySelections } from "../providers/model-policy-choices";
import { getAuthStorePath } from "../oauth/store";
import type { OcxConfig } from "../types";
import { captureCatalogAdmissionSnapshot } from "./catalog-admission";
import {
  type CatalogGatherPathKind,
  type CatalogSourceForGather,
  bundledCatalogCacheState,
  resolveCatalogSourceForGather,
} from "./catalog/bundled";
import {
  acceptCatalogGatherSourcePath,
  captureAndSealCatalogHomeSelection,
  captureCatalogGatherTargetIdentity,
  createCatalogGatherEvidenceSession,
  readCatalogGatherSource,
  sealCatalogGatherEvidenceSession,
  type CatalogFilesystemEvidenceSession,
} from "./catalog/filesystem-evidence";
import { CatalogGatherBusyError, gatherRoutedModelsForCatalogGather } from "./catalog/routed-gather";
import {
  createCatalogGatherAuthorityIdentity,
  type CatalogGatherProviderAuthOutcome,
  type CatalogGatherProviderModelOutcome,
} from "./catalog/gather-capture";
import { filterCodexCatalogVisibleModels } from "./catalog/model-visibility";
import { legacyCatalogBackupPath } from "./catalog/parsing";
import { multiAgentV2EnabledFromConfigText } from "./features";
import { codexRuntimeStatePath, peekCodexRuntimeProcessCache } from "./runtime";
import { getResolveCache } from "./runtime-state";
import { localDesktopCliManifests } from "./mac-app-bundle";
import { isCodexModelEntitlementSnapshotCurrent, type CodexModelEntitlementSnapshot } from "./model-entitlements";
import { resolveAdmittedCodexModelEntitlements } from "./model-entitlement-admission";
import {
  FOREIGN_CODEX_HOME_OWNER_MESSAGE,
  UNKNOWN_CODEX_HOME_OWNER_MESSAGE,
  routedRemovalBackedByConfigFile,
  unbackedRoutedRemovalMessage,
  unconfiguredRoutedRemoval,
  type UnconfiguredRoutedRemoval,
} from "./catalog/routed-removal";
import { observeModelCacheRevision } from "./model-cache";
import {
  persistMostUsedPickerSnapshot,
  refreshMostUsedPickerSnapshot,
  type RefreshedPickerSnapshot,
} from "./catalog/picker-order-policy-runtime";
import { withCatalogWriteSerialization } from "./catalog-write-serialization";
import {
  auditRefusedCatalogReplacement,
  publishHashedCodexCatalogBackup,
  publishLegacyCodexCatalogBackup,
  replaceActiveCodexCatalog,
  replaceCodexModelsCache,
  type PreparedCatalogFileWrite,
} from "./internal/catalog-writer";
import type {
  CatalogAdmissionSnapshot,
  CatalogDisposition,
  CatalogGatherAuthorityIdentity,
  CatalogNotice,
  CatalogProviderDiscoveryPolicySnapshot,
  CatalogProcessLocalEvidence,
  CatalogSourceEvidence,
  CatalogSourceRole,
  ConvergeRequest,
} from "./convergence-types";
import { clientWriteRefusal } from "../features/kill-switches";
import { candidateCatalogSources, gatherNotices, prepareCandidateCatalog } from "./catalog/candidate-catalog";

interface CatalogWriteReceipt {
  readonly keyedBackup: "written" | "preserved" | "not-requested";
  readonly legacyBackup: "written" | "preserved" | "not-requested";
  /** `unchanged`: the bytes on disk already matched, so nothing was rewritten. */
  readonly catalog: "written" | "unchanged" | "not-written";
  readonly cache: "written" | "unchanged" | "not-written";
}

type CodexCatalogCommitResult =
  | { readonly kind: "committed"; readonly changed: boolean; readonly writes: CatalogWriteReceipt }
  | { readonly kind: "stale"; readonly reason: "generation" | "home-selection" | "source-observation" | "process-local" | "target-identity" | "candidate-consumed" | "account-entitlement" }
  /**
   * `unbacked-routed-removal`: the candidate drops routed namespaces config.json does not back, or
   * clears every routed row while config.json is unreadable. `foreign-owner`: this Codex home is
   * bound to another OPENCODEX_HOME (#6529). `client-writers`: the kill switch was turned on meanwhile.
   * `recovery-pending`: an interrupted write left something that only a person can decide.
   */
  | { readonly kind: "refused"; readonly reason: "source-unreadable" | "source-ambiguous" | "target-unsafe" | "unbacked-routed-removal" | "foreign-owner" | "owner-unknown" | "client-writers" | "recovery-pending" }
  | { readonly kind: "failed"; readonly surface: "disk"; readonly writes: CatalogWriteReceipt };

declare const catalogCandidateBrand: unique symbol;
export interface CodexCatalogCandidate { readonly [catalogCandidateBrand]: true }

type CodexCatalogGatherResult =
  | { readonly kind: "candidate"; readonly candidate: CodexCatalogCandidate }
  | { readonly kind: "disposition"; readonly disposition: CatalogDisposition };

type CommitAttempt = CodexCatalogCommitResult | { readonly kind: "busy" };

interface CandidateState {
  consumed: boolean;
  readonly generation: CatalogAdmissionSnapshot["generation"];
  readonly authority: CatalogGatherAuthorityIdentity;
  readonly sourceEvidence: CatalogSourceEvidence;
  readonly processLocal: CatalogProcessLocalEvidence;
  readonly home: string;
  readonly targets: CatalogAdmissionSnapshot["targets"];
  readonly catalog: PreparedCatalogFileWrite;
  readonly cache: PreparedCatalogFileWrite;
  readonly keyedBackup?: PreparedCatalogFileWrite;
  readonly legacyBackup?: PreparedCatalogFileWrite;
  readonly notices: readonly CatalogNotice[];
  readonly modelEntitlements: CodexModelEntitlementSnapshot;
  readonly discovery?: Pick<OcxConfig, "disabledModels" | "modelDiscovery"> & {
    selectedModels: Record<string, string[] | undefined>;
  };
  readonly pickerSnapshot?: RefreshedPickerSnapshot;
  readonly providerContentRevisions: ReadonlyMap<string, string>;
  /** Routed namespaces this candidate empties only because the driving config lacks them. */
  readonly routedRemoval: UnconfiguredRoutedRemoval | null;
}

const candidateStates = new WeakMap<object, CandidateState>();
function same(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

function targetPath(identity: string): string {
  const parsed = JSON.parse(identity) as { path?: unknown };
  if (typeof parsed.path !== "string") throw new TypeError("Catalog target identity has no path.");
  return parsed.path;
}

function processEvidence(source: CatalogSourceForGather): CatalogProcessLocalEvidence {
  return Object.freeze({
    runtime: Object.freeze({ ...source.processLocal.runtime }),
    bundledCatalog: Object.freeze({ ...source.processLocal.bundledCatalog }),
  });
}

function bindGatherPaths(
  session: CatalogFilesystemEvidenceSession,
  snapshot: CatalogAdmissionSnapshot,
): Readonly<{
  catalog: string;
  cache: string;
  keyedBackup: string;
  legacyBackup?: string;
  catalogKind: CatalogGatherPathKind;
  multiAgentV2Enabled: boolean;
}> {
  const catalog = targetPath(snapshot.targets.catalog);
  const cache = targetPath(snapshot.targets.cache);
  const keyedBackup = targetPath(snapshot.targets.catalogBackups[0]!);
  const legacyBackup = snapshot.targets.catalogBackups[1]
    ? targetPath(snapshot.targets.catalogBackups[1]) : undefined;
  const configPath = snapshot.sourceEvidence.required["catalog-target-selection"].logicalPath;

  acceptCatalogGatherSourcePath(session, "catalog-target-selection", configPath);
  const configBytes = readCatalogGatherSource(session, "catalog-target-selection");
  acceptCatalogGatherSourcePath(session, "active-catalog-merge", catalog);
  acceptCatalogGatherSourcePath(session, "hashed-backup-fallback", keyedBackup);
  acceptCatalogGatherSourcePath(session, "legacy-backup-fallback", legacyBackup ?? legacyCatalogBackupPath());
  acceptCatalogGatherSourcePath(session, "models-cache-fallback", cache);
  acceptCatalogGatherSourcePath(session, "runtime-selection", codexRuntimeStatePath(getConfigDir()));
  acceptCatalogGatherSourcePath(session, "provider-auth-selection", getAuthStorePath());
  acceptCatalogGatherSourcePath(session, "native-catalog-selection", catalog);
  return {
    catalog,
    cache,
    keyedBackup,
    ...(legacyBackup ? { legacyBackup } : {}),
    catalogKind: legacyBackup ? "default" : "custom",
    multiAgentV2Enabled: multiAgentV2EnabledFromConfigText(
      configBytes === null ? null : Buffer.from(configBytes).toString("utf8"),
    ),
  };
}

function admissionStillCurrent(snapshot: CatalogAdmissionSnapshot): boolean {
  const current = captureCatalogAdmissionSnapshot(snapshot.config);
  return same(current.configIdentity, snapshot.configIdentity)
    && same(current.targets, snapshot.targets)
    && same(current.sourceEvidence.homeSelection, snapshot.sourceEvidence.homeSelection)
    && same(current.sourceEvidence.required, snapshot.sourceEvidence.required);
}

export async function gatherCodexCatalogCandidate(
  snapshot: CatalogAdmissionSnapshot,
): Promise<CodexCatalogGatherResult> {
  let providerGatherStarted = false;
  try {
    const session = createCatalogGatherEvidenceSession();
    const home = captureAndSealCatalogHomeSelection(session);
    if (!same(home, snapshot.sourceEvidence.homeSelection)) {
      return { kind: "disposition", disposition: { status: "skipped", reason: "stale", retryable: true } };
    }
    const paths = bindGatherPaths(session, snapshot);
    const source = resolveCatalogSourceForGather(session, paths.catalogKind);
    if (source.kind === "catalog-unavailable") {
      return { kind: "disposition", disposition: { status: "skipped", reason: "catalog-unavailable", retryable: false } };
    }

    const activeBytes = readCatalogGatherSource(session, "active-catalog-merge");
    const cacheBytes = readCatalogGatherSource(session, "models-cache-fallback");
    const keyedBackupBytes = readCatalogGatherSource(session, "hashed-backup-fallback");
    const legacyBackupBytes = paths.legacyBackup
      ? readCatalogGatherSource(session, "legacy-backup-fallback") : null;
    if (Object.keys(snapshot.config.combos ?? {}).length > 0) {
      readCatalogGatherSource(session, "native-catalog-selection");
    }
    const sources = candidateCatalogSources({
      activeBytes, cacheBytes, keyedBackupBytes, legacyBackupBytes, hasLegacyBackup: paths.legacyBackup !== undefined, source,
    }, session);
    const authOutcomes: CatalogGatherProviderAuthOutcome[] = [];
    const providerModelOutcomes: CatalogGatherProviderModelOutcome[] = [];
    const discoveryPolicies: CatalogProviderDiscoveryPolicySnapshot[] = [];
    const providerContentRevisions = new Map<string, string>();
    providerGatherStarted = true;
    const [routedModels, modelEntitlements] = await Promise.all([
      gatherRoutedModelsForCatalogGather(snapshot.config, session, {
        providerAuthOutcomes: authOutcomes,
        providerModelOutcomes,
        providerContentRevisions,
        discoveryPolicySnapshots: discoveryPolicies,
      }),
      resolveAdmittedCodexModelEntitlements(snapshot.config),
    ]);
    const processLocal = processEvidence(source);
    const sourceEvidence = sealCatalogGatherEvidenceSession(session);
    if (!same(sourceEvidence.required, snapshot.sourceEvidence.required)) {
      return { kind: "disposition", disposition: { status: "skipped", reason: "stale", retryable: true } };
    }

    if (!admissionStillCurrent(snapshot)) {
      return { kind: "disposition", disposition: { status: "skipped", reason: "stale", retryable: true } };
    }

    const discoveryConfig = structuredClone(snapshot.config) as OcxConfig;
    const { changed: discoveryChanged, selectedModels } = capturePolicySelections(discoveryConfig, () =>
      reconcileSuccessfulModelDiscoveries({
        config: discoveryConfig,
        models: routedModels,
        authoritativeProviders: providerModelOutcomes
          .filter(outcome => outcome.state === "authoritative")
          .map(outcome => outcome.provider),
        now: new Date().toISOString(),
      }));
    // Do not replace a usage snapshot from a partial provider inventory.
    const pickerSnapshot = providerModelOutcomes.some(outcome => outcome.state === "degraded")
      ? null
      : await refreshMostUsedPickerSnapshot(discoveryConfig, filterCodexCatalogVisibleModels(routedModels, discoveryConfig));
    if (pickerSnapshot) discoveryConfig.modelPickerOrder = pickerSnapshot.order;
    if (!admissionStillCurrent(snapshot)) {
      return { kind: "disposition", disposition: { status: "skipped", reason: "stale", retryable: true } };
    }
    const { preparedCatalog, preparedCatalogBytes, preparedCacheBytes, pristineBytes } = prepareCandidateCatalog(
      discoveryConfig, sources, routedModels, paths.multiAgentV2Enabled,
      new Set(providerModelOutcomes.filter(outcome => outcome.state === "degraded").map(outcome => outcome.provider)),
      modelEntitlements,
    );
    const notices = gatherNotices(paths.catalogKind, source, authOutcomes, providerModelOutcomes);
    const candidate = {} as CodexCatalogCandidate;
    candidateStates.set(candidate, {
      consumed: false,
      generation: snapshot.generation,
      authority: createCatalogGatherAuthorityIdentity(
        snapshot,
        sourceEvidence,
        processLocal,
        discoveryPolicies,
      ),
      sourceEvidence,
      processLocal,
      home: home.canonicalCodexHome,
      targets: snapshot.targets,
      catalog: { path: paths.catalog, content: preparedCatalogBytes },
      cache: { path: paths.cache, content: preparedCacheBytes },
      ...(pristineBytes ? { keyedBackup: { path: paths.keyedBackup, content: pristineBytes } } : {}),
      ...(pristineBytes && paths.legacyBackup
        ? { legacyBackup: { path: paths.legacyBackup, content: pristineBytes } } : {}),
      notices,
      modelEntitlements,
      providerContentRevisions,
      ...(discoveryChanged ? { discovery: {
        modelDiscovery: discoveryConfig.modelDiscovery, disabledModels: discoveryConfig.disabledModels, selectedModels,
      } } : {}),
      ...(pickerSnapshot ? { pickerSnapshot } : {}),
      routedRemoval: unconfiguredRoutedRemoval(sources.active, preparedCatalog, snapshot.config),
    });
    return { kind: "candidate", candidate };
  } catch (error) {
    if (error instanceof CatalogGatherBusyError) {
      return { kind: "disposition", disposition: { status: "skipped", reason: "busy", retryable: true } };
    }
    if (!providerGatherStarted) {
      return { kind: "disposition", disposition: { status: "skipped", reason: "refused", retryable: false } };
    }
    return {
      kind: "disposition",
      disposition: { status: "failed", reason: "provider-network", phase: "gather", retryable: true, partialWrite: false },
    };
  }
}

function runtimeStillSelected(runtime: CatalogProcessLocalEvidence["runtime"]): boolean {
  if (runtime.state === "unused") return true;
  if (runtime.state === "lent") {
    // Expiry ends reuse for discovery, but the last published selection still fences this commit.
    const selected = getResolveCache()?.value.runtime;
    return selected?.command === runtime.command && (selected.version ?? null) === runtime.version;
  }
  const current = peekCodexRuntimeProcessCache();
  return current.kind === "available" && current.epoch === runtime.epoch && current.valueIdentity === runtime.valueIdentity;
}

function revalidateCandidate(state: CandidateState): CodexCatalogCommitResult | null {
  if (!isCodexModelEntitlementSnapshotCurrent(state.modelEntitlements)) {
    return { kind: "stale", reason: "account-entitlement" };
  }
  let session: CatalogFilesystemEvidenceSession;
  let validatingTargets = false;
  try {
    session = createCatalogGatherEvidenceSession();
    const home = captureAndSealCatalogHomeSelection(session);
    if (!same(home, state.sourceEvidence.homeSelection)) return { kind: "stale", reason: "home-selection" };
    validatingTargets = true;
    const currentTargets = {
      catalog: captureCatalogGatherTargetIdentity(session, state.catalog.path),
      cache: captureCatalogGatherTargetIdentity(session, state.cache.path),
      catalogBackups: state.targets.catalogBackups.map(identity => (
        captureCatalogGatherTargetIdentity(session, targetPath(identity))
      )),
    };
    if (!same(currentTargets, state.targets)) return { kind: "stale", reason: "target-identity" };
    validatingTargets = false;
    for (const observation of [state.sourceEvidence.required["catalog-target-selection"]]) {
      acceptCatalogGatherSourcePath(session, observation.role, observation.logicalPath);
      readCatalogGatherSource(session, observation.role);
    }
    for (const [role, observations] of Object.entries(state.sourceEvidence.conditional)) {
      if (role === "desktop-cli-manifest" && observations.length) {
        const paths = localDesktopCliManifests({});
        if (observations.some((entry, index) => entry.logicalPath !== paths[index])) {
          return { kind: "stale", reason: "source-observation" };
        }
      }
      for (const observation of observations) {
        acceptCatalogGatherSourcePath(session, role as CatalogSourceRole, observation.logicalPath);
        readCatalogGatherSource(session, role as CatalogSourceRole);
      }
    }
    if (!same(sealCatalogGatherEvidenceSession(session), state.sourceEvidence)) {
      return { kind: "stale", reason: "source-observation" };
    }
  } catch {
    return { kind: "refused", reason: validatingTargets ? "target-unsafe" : "source-unreadable" };
  }

  if (!runtimeStillSelected(state.processLocal.runtime)) return { kind: "stale", reason: "process-local" };
  if (state.processLocal.bundledCatalog.state === "used") {
    const current = bundledCatalogCacheState();
    if (current.epoch !== state.processLocal.bundledCatalog.epoch
      || current.valueIdentity !== state.processLocal.bundledCatalog.valueIdentity) {
      return { kind: "stale", reason: "process-local" };
    }
  }
  return null;
}

function fixedCommit(state: CandidateState, permit: Parameters<typeof replaceActiveCodexCatalog>[0]): CodexCatalogCommitResult {
  let writes: CatalogWriteReceipt = {
    keyedBackup: "not-requested",
    legacyBackup: "not-requested",
    catalog: "not-written",
    cache: "not-written",
  };
  try {
    if (state.keyedBackup) {
      writes = { ...writes, keyedBackup: publishHashedCodexCatalogBackup(permit, state.home, state.keyedBackup) };
    }
    if (state.legacyBackup) {
      writes = { ...writes, legacyBackup: publishLegacyCodexCatalogBackup(permit, state.home, state.legacyBackup) };
    }
    const catalog = replaceActiveCodexCatalog(permit, state.home, state.catalog);
    // The funnel's backstop: every routed row would go while config.json is not a readable file.
    // Nothing past the pristine backups was written, and the cache must not describe a catalog
    // that was never published.
    if (catalog.kind === "refused") return { kind: "refused", reason: "unbacked-routed-removal" };
    writes = { ...writes, catalog: catalog.kind };
    writes = { ...writes, cache: replaceCodexModelsCache(permit, state.home, state.cache).kind };
    return { kind: "committed", changed: writes.catalog === "written" || writes.cache === "written", writes };
  } catch {
    return { kind: "failed", surface: "disk", writes };
  }
}

export async function commitCodexCatalogCandidate(
  candidate: CodexCatalogCandidate,
  deadlineMs: number,
  lifecycle: Readonly<{ beforeCommit?: () => boolean; expectedCatalogPath?: string }> = {},
): Promise<CommitAttempt> {
  const state = candidateStates.get(candidate as object);
  if (!state) return { kind: "refused", reason: "source-ambiguous" };
  if (state.consumed) return { kind: "stale", reason: "candidate-consumed" };
  const deadline = Date.now() + Math.max(0, deadlineMs);
  while (true) {
    const acquired = withCatalogWriteSerialization(state.home, permit => {
      state.consumed = true;
      const guarded = withExpectedConfigGenerationSync(state.generation, () => {
        if (clientWriteRefusal() !== null) return { kind: "refused", reason: "client-writers" } as const;
        if (automaticCodexWriteSkip() !== null) return { kind: "refused", reason: "recovery-pending" } as const;
        const invalid = revalidateCandidate(state);
        if (invalid) return invalid;
        if (lifecycle.expectedCatalogPath !== undefined && compareCatalogHealPaths(state.catalog.path, lifecycle.expectedCatalogPath) !== "same") {
          return { kind: "stale", reason: "target-identity" } as const;
        }
        if (lifecycle.beforeCommit && lifecycle.beforeCommit() !== true) return { kind: "stale", reason: "process-local" } as const;
        // A refresh may empty a routed namespace only when config.json on disk agrees it is gone.
        // Read under K, so a config that fell back to defaults during a transient read failure,
        // or that belongs to another OPENCODEX_HOME, cannot publish a native-only catalog (#6529).
        if (state.routedRemoval !== null && !routedRemovalBackedByConfigFile(state.routedRemoval)) {
          auditRefusedCatalogReplacement(permit, state.home, state.catalog, "unbacked-routed-removal");
          console.warn(`[opencodex] ${unbackedRoutedRemovalMessage(state.routedRemoval.namespaces.length)}`);
          return { kind: "refused", reason: "unbacked-routed-removal" } as const;
        }
        for (const [provider, revision] of state.providerContentRevisions) {
          if (observeModelCacheRevision(provider) !== revision) {
            return { kind: "stale", reason: "process-local" } as const;
          }
        }
        return fixedCommit(state, permit);
      });
      if (guarded.kind === "conflict") return { kind: "stale", reason: "generation" } as const;
      if (guarded.kind === "unavailable") return { kind: "busy" } as const;
      return guarded.value;
    }, { intent: "refresh", writer: "convergence" });
    if (acquired.kind === "completed") return acquired.value;
    if (acquired.reason === "foreign-owner" || acquired.reason === "owner-unknown") {
      // Not retryable: another OPENCODEX_HOME owns this Codex home until it restores (#6529).
      state.consumed = true;
      console.warn(`[opencodex] ${acquired.reason === "foreign-owner"
        ? FOREIGN_CODEX_HOME_OWNER_MESSAGE : UNKNOWN_CODEX_HOME_OWNER_MESSAGE}`);
      return { kind: "refused", reason: acquired.reason };
    }
    if (acquired.reason !== "busy" || Date.now() >= deadline) return { kind: "busy" };
    await Bun.sleep(Math.min(10, Math.max(1, deadline - Date.now())));
  }
}

function projectCommit(result: CommitAttempt, notices: readonly CatalogNotice[]): CatalogDisposition {
  if (result.kind === "busy") return { status: "skipped", reason: "busy", retryable: true };
  if (result.kind === "committed") {
    return { status: "committed", changed: result.changed, degraded: notices.length > 0, notices };
  }
  if (result.kind === "stale") return { status: "skipped", reason: "stale", retryable: true };
  if (result.kind === "refused") return { status: "skipped", reason: "refused", retryable: false };
  const partialWrite = result.writes.keyedBackup === "written"
    || result.writes.legacyBackup === "written" || result.writes.catalog === "written";
  return { status: "failed", reason: "disk", phase: "commit", retryable: false, partialWrite };
}

export async function convergeCodexCatalog(
  snapshot: CatalogAdmissionSnapshot,
  request: ConvergeRequest,
  lifecycle: Readonly<{ onCommitBegin?: () => void; beforeCommit?: () => boolean; expectedCatalogPath?: string }> = {},
): Promise<Readonly<{ changed: boolean; catalogRefresh: CatalogDisposition }>> {
  if (request.scope !== "catalog" || request.action !== "converge") {
    return {
      changed: false,
      catalogRefresh: { status: "failed", reason: "disk", phase: "gather", retryable: false, partialWrite: false },
    };
  }
  const gathered = await gatherCodexCatalogCandidate(snapshot);
  if (gathered.kind === "disposition") return { changed: false, catalogRefresh: gathered.disposition };
  const state = candidateStates.get(gathered.candidate as object)!;
  lifecycle.onCommitBegin?.();
  const committed = await commitCodexCatalogCandidate(gathered.candidate, request.deadlineMs, lifecycle);
  if (committed.kind === "committed" && state.discovery) {
    // The catalog write has finished. Only publish choices to the running
    // process after the config transaction revalidates the candidate.
    const saved = persistCatalogDiscovery(snapshot.config as OcxConfig, state.discovery, state.generation);
    if (saved !== "committed") {
      const stale = saved === "stale";
      return {
        changed: committed.changed,
        catalogRefresh: { status: "failed", reason: stale ? "admission" : "disk", phase: "commit", retryable: stale,
          partialWrite: saved === "published" || committed.changed || committed.writes.keyedBackup === "written"
            || committed.writes.legacyBackup === "written" },
      };
    }
  }
  if (committed.kind === "committed" && state.pickerSnapshot) {
    persistMostUsedPickerSnapshot(snapshot.config as OcxConfig, state.pickerSnapshot);
  }
  return {
    changed: committed.kind === "committed" ? committed.changed : false,
    catalogRefresh: projectCommit(committed, state.notices),
  };
}
