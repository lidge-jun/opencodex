import { automaticCodexWriteSkip } from "../change-record";
import { withDerivedCatalogInstructions } from "./native-instructions";
import { rankPickerUsage } from "./picker-order-policy";
import {
  persistMostUsedPickerSnapshot,
  refreshMostUsedPickerSnapshot,
  type RefreshedPickerSnapshot,
} from "./picker-order-policy-runtime";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { initializeConfigOwnership } from "../../lib/config-ownership";
import { getConfigDir, loadConfig, withConfigMutationLockSync } from "../../config";
import { shouldSyncCodexOnStart } from "../desired-state";
import { getCodexHome } from "../paths";
import type { OcxConfig } from "../../types";
import { pendingModelSelectionProviders } from "../../providers/initial-model-selection";
import { captureModelDiscoveryBaseline, finalizeModelDiscovery } from "../../providers/new-model-policy-runtime";
import { codexAccountNamespaceEntries, isMainCodexAccountTarget } from "../account-namespaces";
import { isCodexModelEntitlementSnapshotCurrent, type CodexModelEntitlementSnapshot } from "../model-entitlements";
import { resolveAdmittedCodexModelEntitlements } from "../model-entitlement-admission";
import { isAccountNeedsReauth } from "../account-runtime-state";
import { codexRuntimeStatePath } from "../runtime";
import {
  activeCodexModelsCachePath,
  catalogBackupPathFor,
  catalogHasRoutedEntries,
  catalogModelSlug,
  findNativeTemplate,
  isDefaultCatalogPath,
  legacyCatalogBackupPath,
  readCatalog,
  readCatalogBackup,
  readCodexCatalogPath,
  readCodexCatalogPathForHome,
} from "./parsing";
import type { CatalogModel, RawCatalog, RawEntry } from "./parsing";
import { readNativeBaseline } from "./native-priority";
import { ocxRoutedNamespaceCounts, routedRemovalBackedByConfigFile, unconfiguredRoutedRemoval } from "./routed-removal";
import { ConfigMutationLockError } from "../../config/mutation-lock";
import { observedAccountBoundNativeEntries, observedReserveCatalogSource, upstreamNativeEntry } from "./metadata";
import { trustedAccountBoundNativeCatalogSlug } from "./account-models";
import {
  bundledCatalogCacheState,
  bundledCatalogObservationSnapshot,
  bundledCodexCatalogSnapshot,
  loadBundledCodexCatalogAsync,
} from "./bundled";
import { isMultiAgentV2Enabled } from "../features";
import { clampCatalogModelsToCodexSupport } from "./effort";
import { gatherRoutedModels, type CatalogGatherProviderModelOutcome } from "./provider-fetch";
import { filterCodexCatalogVisibleModels } from "./model-visibility";
import { dedupeCatalogEntriesBySlug, type ComboCatalogOmission } from "./aggregation";
import { withCatalogWriteSerialization, type CatalogWritePermit } from "../catalog-write-serialization";
import {
  preparedBytesDifferFromDisk,
  auditRefusedCatalogReplacement,
  publishHashedCodexCatalogBackup,
  publishLegacyCodexCatalogBackup,
  replaceActiveCodexCatalog,
  replaceCodexModelsCache,
  type PreparedCatalogFileWrite,
  type CatalogFileReplacement,
} from "../internal/catalog-writer";
import { visibleCodexAccountSelectors } from "./account-models";
import { NATIVE_RESERVE_MODEL } from "./native-models";
import { createReserveCatalogProjection, RESERVE_LUNA_METADATA_SOURCE, RESERVE_SOURCE_CATALOG_FIELD } from "./reserve";
import { mergeCatalogModelsWithNativeRecovery } from "./build-entries";
import { finishUpstreamNativeEntry } from "./derive-entry";
import {
  gatedNativeAccountLabel,
  gatedNativeReauthSuppressionReason,
  warnGatedNativeSuppressedOnce,
} from "./gated-native-warn";
import { reserveCatalogSuppressionReason, warnReserveSuppressedOnce } from "./reserve-warn";
import { clientWriteRefusal } from "../../features/kill-switches";
import { nativeCatalogSelection, projectObservedCatalog } from "./observed-projection";

interface RetainedCatalogSyncRead {
  readonly catalogPath: string;
  readonly catalog: RawCatalog;
  readonly onDiskCatalog: RawCatalog | null;
  readonly modelsCache: RawCatalog | null;
  readonly evidence: string;
  /**
   * Process-local epochs, baselined AFTER our own gather rather than with the
   * filesystem bytes above. See `retainedCatalogProcessEvidence`.
   */
  readonly processEvidence: string;
}

interface RetainedCatalogSyncResult {
  added: number;
  path: string;
  catalogWritten: boolean;
  comboOmissions: ComboCatalogOmission[];
  refreshOutcome?: "committed" | "refused";
  skippedReason?: "desired_disabled" | "recovery_pending" | "unbacked_routed_removal" | "foreign_owner" | "owner_unknown";
  /** With `unbacked_routed_removal`: how many routed namespaces the refused write would have emptied. */
  protectedRoutedNamespaces?: number;
}

/** Catalog/cache commit overrides. */
export interface CodexCatalogSyncOptions {
  allowWhenDesiredDisabled?: boolean;
  /** Nobody asked for it, so it writes nothing while an interrupted Codex change waits for a person. */
  automatic?: boolean;
}

interface RetainedCatalogSyncWrite {
  readonly config: OcxConfig;
  readonly modelPickerOrderOverride?: readonly string[];
  readonly goModels: CatalogModel[];
  readonly providerModelOutcomes: readonly CatalogGatherProviderModelOutcome[];
  readonly comboOmissions: ComboCatalogOmission[];
  readonly read: RetainedCatalogSyncRead;
  readonly permit: CatalogWritePermit;
  readonly owningCodexHome: string;
  readonly modelEntitlements: CodexModelEntitlementSnapshot;
}

function optionalFileBytes(path: string): string | null {
  try {
    return readFileSync(path).toString("base64");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return null;
    throw error;
  }
}

function loadCatalogForRetainedSync(path: string): RawCatalog | null {
  const bundled = isDefaultCatalogPath(path) ? bundledCodexCatalogSnapshot() : null;
  if (bundled) return JSON.parse(JSON.stringify(bundled)) as RawCatalog;
  const active = readCatalog(path);
  // A valid configured custom file remains the content authority even when it has no bare native
  // template. The null-template builder is deliberate; a stale backup must not replace active
  // custom root metadata merely because the current file contains only routed rows.
  if (active && (!isDefaultCatalogPath(path) || findNativeTemplate(active))) return active;
  return readCatalog(catalogBackupPathFor(path))
    ?? (isDefaultCatalogPath(path) ? readCatalog(legacyCatalogBackupPath()) : null)
    ?? withDerivedCatalogInstructions(readCatalog(activeCodexModelsCachePath()))
    ?? active;
}

function retainedCatalogSyncEvidence(
  config: OcxConfig,
  catalogPath: string,
  catalog: RawCatalog,
): string {
  return JSON.stringify({
    config,
    catalogPath,
    catalog,
    catalogBytes: optionalFileBytes(catalogPath),
    hashedBackupBytes: optionalFileBytes(catalogBackupPathFor(catalogPath)),
    legacyBackupBytes: isDefaultCatalogPath(catalogPath)
      ? optionalFileBytes(legacyCatalogBackupPath()) : null,
    modelsCacheBytes: optionalFileBytes(activeCodexModelsCachePath()),
    // The persisted runtime selection is a pre-await filesystem input, not a
    // process epoch: another PROCESS can move runtime authority by rewriting this
    // file, and that move is invisible to our in-process memo. Recorded PRESENT or
    // ABSENT, because its absence is what makes the resolver fall back.
    runtimeStateBytes: optionalFileBytes(codexRuntimeStatePath()),
  });
}

/** The bundled-template half of the same evidence, observed separately. */
function retainedCatalogProcessEvidence(): string {
  return JSON.stringify({
    bundledCatalogCache: bundledCatalogCacheState(),
  });
}

function readRetainedCatalogSync(config: OcxConfig): RetainedCatalogSyncRead | null {
  const catalogPath = readCodexCatalogPath();
  const catalog = loadCatalogForRetainedSync(catalogPath);
  if (!catalog) return null;

  // The bundled catalog is a reliable native template on the default path, but it is not the
  // merge source. Preservation must inspect the file that this sync is about to overwrite;
  // otherwise an empty/partial provider gather cannot see routed or user-native rows on disk.
  const onDiskCatalog = readCatalog(catalogPath);
  const modelsCache = readCatalog(activeCodexModelsCachePath());
  const evidence = retainedCatalogSyncEvidence(config, catalogPath, catalog);
  // `processEvidence` is filled in after the provider await, not here.
  return { catalogPath, catalog, onDiskCatalog, modelsCache, evidence, processEvidence: "" };
}

function revalidateRetainedCatalogSync(
  config: OcxConfig,
  prepared: RetainedCatalogSyncRead,
): RetainedCatalogSyncRead | null {
  const catalogPath = readCodexCatalogPath();
  if (catalogPath !== prepared.catalogPath) return null;
  const evidence = retainedCatalogSyncEvidence(config, catalogPath, prepared.catalog);
  if (evidence !== prepared.evidence) return null;
  if (retainedCatalogProcessEvidence() !== prepared.processEvidence) return null;
  return {
    catalogPath,
    catalog: JSON.parse(JSON.stringify(prepared.catalog)) as RawCatalog,
    onDiskCatalog: readCatalog(catalogPath),
    modelsCache: readCatalog(activeCodexModelsCachePath()),
    evidence,
    processEvidence: prepared.processEvidence,
  };
}

function pristineCatalogBytes(read: RetainedCatalogSyncRead): string | null {
  if (read.onDiskCatalog && !catalogHasRoutedEntries(read.onDiskCatalog)) {
    try {
      return readFileSync(read.catalogPath, "utf8");
    } catch {
      return null;
    }
  }
  return catalogHasRoutedEntries(read.catalog)
    ? null
    : `${JSON.stringify(read.catalog, null, 2)}\n`;
}

function catalogModelsForMergeWithNativeRecovery(
  catalogPath: string,
  catalog: RawCatalog,
  onDiskCatalog: RawCatalog | null,
): RawEntry[] {
  const primaryCatalogModels = onDiskCatalog?.models ?? catalog.models ?? [];
  // Native-alias compatibility can omit disabled native rows from the effective catalog because
  // Desktop's remote allowlist ignores `visibility: "hide"`. Keep current/pristine native recovery
  // sources beside the on-disk rows so re-enabling a model restores its real metadata. Routed and
  // user-authored rows still come only from the on-disk catalog.
  return mergeCatalogModelsWithNativeRecovery(primaryCatalogModels, [
    catalog.models ?? [],
    readCatalogBackup(catalogPath)?.models ?? [],
  ]);
}

function writeRetainedCatalogSync({
  config, modelPickerOrderOverride, goModels, providerModelOutcomes, comboOmissions,
  read, permit, owningCodexHome, modelEntitlements,
}: RetainedCatalogSyncWrite): RetainedCatalogSyncResult {
  const { catalogPath, catalog, onDiskCatalog } = read;
  const catalogModelsForMerge = catalogModelsForMergeWithNativeRecovery(catalogPath, catalog, onDiskCatalog);
  try {
    // Once-only: preserve the PRISTINE pre-opencodex catalog as the native-priority baseline
    // (later syncs would otherwise overwrite it with featured-modified priorities).
    const pristine = pristineCatalogBytes(read);
    if (pristine !== null) {
      // Initialize metadata while the root is empty; never pre-claim the hashed path.
      initializeConfigOwnership(getConfigDir());
      publishHashedCodexCatalogBackup(permit, owningCodexHome, {
        path: catalogBackupPathFor(catalogPath),
        content: pristine,
      });
      if (isDefaultCatalogPath(catalogPath)) {
        publishLegacyCodexCatalogBackup(permit, owningCodexHome, {
          path: legacyCatalogBackupPath(),
          content: pristine,
        });
      }
    }
  } catch { /* backup best-effort */ }

  const selection = nativeCatalogSelection(config, modelEntitlements, catalog);
  const {
    bareEligibleAccountIds, unavailableGatedNativeSlugs, accountTargets,
    accountSelectors, includeAccountBoundNativeOpenAi, openaiContextCap,
  } = selection;
  for (const slug of unavailableGatedNativeSlugs) {
    const reason = gatedNativeReauthSuppressionReason({
      snapshot: modelEntitlements,
      slug,
      eligibleAccountIds: bareEligibleAccountIds,
      needsReauth: isAccountNeedsReauth,
      label: accountId => gatedNativeAccountLabel(config, accountId),
    });
    if (reason) warnGatedNativeSuppressedOnce(slug, reason);
  }
  const observedAccountNativeEntries = [
    ...(read.modelsCache?.models ?? []),
    ...(onDiskCatalog?.models ?? []).filter(entry =>
      trustedAccountBoundNativeCatalogSlug(entry) !== undefined),
  ];
  const reserveMainSelectors = accountSelectors.filter(selector =>
    isMainCodexAccountTarget(accountTargets.get(selector) ?? ""));
  // #4811: an omitted Reserve row carries no reason, so the explanation has to be emitted here,
  // where the selector inputs that produced the omission are still in scope. Silent for every
  // install that did not opt into authless Codex Desktop routing.
  const reserveSuppression = reserveCatalogSuppressionReason(config, {
    includeAccountBoundNativeOpenAi,
    mainSelectors: reserveMainSelectors,
  });
  if (reserveSuppression) warnReserveSuppressedOnce(reserveSuppression);
  // The active file can own a bare source even when the bundled catalog is the build base.
  // A previously clamped qualified projection must not shorten a retained genuine ladder.
  const reserveObservations = [
    ...(onDiskCatalog?.models ?? []),
    ...(read.modelsCache?.models ?? []),
    ...(catalog.models ?? []),
  ];
  const retainedReserve = onDiskCatalog?.[RESERVE_SOURCE_CATALOG_FIELD];
  const retainedReserveSource = retainedReserve && typeof retainedReserve === "object" && !Array.isArray(retainedReserve)
    ? observedReserveCatalogSource([retainedReserve as RawEntry], [])
    : null;
  const observedReserveSource = observedReserveCatalogSource(
    // Cache invalidation carries historical bare observations alongside emitted models.
    // Only unmarked observations are fresh enough to supersede the retained source.
    reserveObservations.filter(entry => entry.slug === NATIVE_RESERVE_MODEL
      && entry.opencodex_account_observed_native === undefined), reserveMainSelectors,
  ) ?? retainedReserveSource ?? observedReserveCatalogSource(reserveObservations, reserveMainSelectors);
  // This root is read only by OCX. Upstream ModelsResponse ignores unknown root fields.
  // Retain before final runtime clamping: an omitted row must not turn into Luna next sync.
  if (observedReserveSource) catalog[RESERVE_SOURCE_CATALOG_FIELD] = structuredClone(observedReserveSource);
  else delete catalog[RESERVE_SOURCE_CATALOG_FIELD];
  const lunaSource = upstreamNativeEntry(RESERVE_LUNA_METADATA_SOURCE);
  const reserve = createReserveCatalogProjection(
    config,
    reserveMainSelectors,
    observedReserveSource,
    lunaSource ? finishUpstreamNativeEntry(lunaSource, 9, openaiContextCap) : null,
  );
  const degradedProviderNames = new Set(providerModelOutcomes
    .filter(outcome => outcome.state === "degraded")
    .map(outcome => outcome.provider));
  const added = projectObservedCatalog({
    config, catalog, catalogModels: catalogModelsForMerge, routedModels: goModels, modelEntitlements, selection,
    observedAccountNativeEntries, reserve, modelPickerOrderOverride, degradedProviderNames,
    multiAgentV2Enabled: isMultiAgentV2Enabled(),
    warningPolicy: "emit",
    readBaseline() {
      const baselineCatalog = readCatalogBackup(catalogPath);
      return { baseline: readNativeBaseline(catalogPath), baselineCatalogModels: baselineCatalog?.models ?? [] };
    },
    clampSupport(models) {
      clampCatalogModelsToCodexSupport(models, bundledCatalogObservationSnapshot());
    },
  });
  const content = `${JSON.stringify(catalog, null, 2)}\n`;
  // A byte-identical rewrite is not a catalog change, but every mtime-keyed reader has to treat it
  // as one.
  const preparedCatalog: PreparedCatalogFileWrite = { path: catalogPath, content };
  if (!preparedBytesDifferFromDisk(preparedCatalog)) {
    return { added, path: catalogPath, catalogWritten: false, comboOmissions };
  }
  // A refresh may drop a provider's rows only when config.json on disk agrees the provider is gone.
  // Without that, a config that is not the user's (missing or unreadable file read as defaults,
  // another OPENCODEX_HOME) would publish a native-only catalog and exit cleanly (#6529).
  const refused = (protectedRoutedNamespaces: number): RetainedCatalogSyncResult => ({
    added: 0,
    path: catalogPath,
    catalogWritten: false,
    comboOmissions,
    skippedReason: "unbacked_routed_removal",
    protectedRoutedNamespaces,
  });
  let replacement: CatalogFileReplacement | undefined;
  const removal = unconfiguredRoutedRemoval(onDiskCatalog, catalog, config);
  if (removal !== null) {
    // Hold C (K -> C) from the config read through the replacement, so a save that enables one of
    // these providers cannot land between the check and the write. A held C is a refusal too.
    let backed = false;
    try {
      backed = withConfigMutationLockSync(() => {
        if (!routedRemovalBackedByConfigFile(removal)) return false;
        replacement = replaceActiveCodexCatalog(permit, owningCodexHome, preparedCatalog);
        return replacement.kind !== "refused";
      });
    } catch (error) {
      if (!(error instanceof ConfigMutationLockError)) throw error;
    }
    if (!backed) {
      if (replacement?.kind !== "refused") {
        auditRefusedCatalogReplacement(permit, owningCodexHome, preparedCatalog, "unbacked-routed-removal");
      }
      return refused(removal.namespaces.length);
    }
  } else {
    replacement = replaceActiveCodexCatalog(permit, owningCodexHome, preparedCatalog);
    if (replacement.kind === "refused") return refused(ocxRoutedNamespaceCounts(onDiskCatalog).size);
  }
  return {
    added,
    path: catalogPath,
    catalogWritten: replacement?.kind === "written",
    comboOmissions,
  };
}

// Re-exported so the #4730 unit regression keeps importing the guard from the sync module it
// guards; the implementation lives in ./aggregation because the management convergence commit
// is the second writer that has to apply the identical rule.
export { dedupeCatalogEntriesBySlug };

export async function syncCatalogModels(
  config: OcxConfig,
  options?: CodexCatalogSyncOptions,
): Promise<RetainedCatalogSyncResult> {
  if (pendingModelSelectionProviders(config).size) {
    const { resolvePendingInitialModelSelection } = await import("../../providers/initial-model-selection-runtime");
    await resolvePendingInitialModelSelection(config);
  }
  const owningCodexHome = getCodexHome();
  await loadBundledCodexCatalogAsync();
  const preflightRead = readRetainedCatalogSync(config);
  if (preflightRead === null) {
    return {
      added: 0,
      path: readCodexCatalogPath(),
      catalogWritten: false,
      comboOmissions: [],
      refreshOutcome: "refused",
    };
  }

  const comboOmissions: ComboCatalogOmission[] = [];
  const providerModelOutcomes: CatalogGatherProviderModelOutcome[] = [];
  // Settle the bundled template, then baseline, and only then await. Reading it
  // here makes the memo ours before anyone else can move it, so a bundled swap
  // during the await is an outside change rather than our own side effect.
  //
  // The persisted runtime selection is covered by the filesystem evidence above
  // rather than by a process epoch; see `retainedCatalogProcessEvidence` for why
  // the in-memory runtime memo cannot be baselined honestly from this path.
  const prepared: RetainedCatalogSyncRead = {
    ...preflightRead,
    evidence: retainedCatalogSyncEvidence(config, preflightRead.catalogPath, preflightRead.catalog),
    processEvidence: retainedCatalogProcessEvidence(),
  };
  const discoveryBaseline = captureModelDiscoveryBaseline(config);
  const providerContentRevisions = new Map<string, string>();
  const [goModels, modelEntitlements] = await Promise.all([
    gatherRoutedModels(config, {
      comboOmissions,
      providerModelOutcomes,
      providerContentRevisions,
    }),
    resolveAdmittedCodexModelEntitlements(config),
  ]);
  const pickerSnapshot = providerModelOutcomes.some(outcome => outcome.state === "degraded")
    ? null : await refreshMostUsedPickerSnapshot(config, filterCodexCatalogVisibleModels(goModels, config));
  let snapshotToPersist: RefreshedPickerSnapshot | null = null;
  const committed = withCatalogWriteSerialization(owningCodexHome, permit => {
    // Desired state can flip OFF during the provider await above. The catalog
    // evidence revalidation below cannot see that — intent lives in our config,
    // not in the catalog files — so the policy is re-read here, under K, right
    // before the only write. A lost race becomes the discriminated skip instead
    // of a routed catalog/cache surviving a completed disable. An explicit
    // catalog-only sync opts out of that gate: the user asked for a refresh even
    // when injection is OFF, and the toggle only protects config/history writes.
    if (!shouldSyncCodexOnStart(loadConfig()) && (options?.allowWhenDesiredDisabled !== true || clientWriteRefusal() !== null)) {
      return {
        added: 0,
        path: prepared.catalogPath,
        catalogWritten: false,
        comboOmissions,
        skippedReason: "desired_disabled" as const,
      };
    }
    // The same for a change of Codex that was interrupted during the await.
    if (options?.automatic && automaticCodexWriteSkip()) {
      return { added: 0, path: prepared.catalogPath, catalogWritten: false, comboOmissions, skippedReason: "recovery_pending" as const };
    }
    const current = revalidateRetainedCatalogSync(config, prepared);
    if (current === null) return null;
    if (!isCodexModelEntitlementSnapshotCurrent(modelEntitlements)) return null;
    // Revalidate before adopting discovery: its scoped config mutation would otherwise
    // invalidate our own evidence. K -> C is the catalog/config lock order.
    if (!finalizeModelDiscovery(config, discoveryBaseline, goModels,
      providerModelOutcomes.filter(outcome => outcome.state === "authoritative").map(outcome => outcome.provider),
      providerContentRevisions)) return null;
    if (pickerSnapshot && config.modelPickerOrderMode === "most-used"
      && JSON.stringify(config.modelPickerOrder ?? []) === JSON.stringify(pickerSnapshot.baseline)) {
      const identities = filterCodexCatalogVisibleModels(goModels, config).map(model => ({
        provider: model.provider, id: model.id, namespaced: catalogModelSlug(model),
      })).filter(row => row.namespaced.includes("/"));
      snapshotToPersist = { ...pickerSnapshot, order: rankPickerUsage(identities.map(row => row.namespaced), pickerSnapshot.usage, identities) };
    }
    return writeRetainedCatalogSync({
      config,
      ...(snapshotToPersist ? { modelPickerOrderOverride: snapshotToPersist.order } : {}),
      goModels,
      providerModelOutcomes,
      comboOmissions,
      read: current,
      permit,
      owningCodexHome,
      modelEntitlements,
    });
  }, { intent: "refresh", writer: "retained-sync" });
  if (committed.kind === "completed" && committed.value !== null) {
    if (!committed.value.skippedReason && snapshotToPersist) persistMostUsedPickerSnapshot(config, snapshotToPersist);
    return {
      ...committed.value,
      refreshOutcome: committed.value.skippedReason ? "refused" : "committed",
    };
  }
  return {
    added: 0,
    path: prepared.catalogPath,
    catalogWritten: false,
    comboOmissions,
    refreshOutcome: "refused",
    ...(committed.kind === "unavailable" && committed.reason === "foreign-owner"
      ? { skippedReason: "foreign_owner" as const } : {}),
    ...(committed.kind === "unavailable" && committed.reason === "owner-unknown"
      ? { skippedReason: "owner_unknown" as const } : {}),
  };
}

export type CodexCacheInvalidationOutcome = "written" | "unchanged" | "missing_catalog" | "desired_disabled" | "recovery_pending" | "failed";

export function invalidateCodexModelsCacheWithPermitOutcome(
  permit: CatalogWritePermit,
  owningCodexHome: string,
  options?: CodexCatalogSyncOptions,
): CodexCacheInvalidationOutcome {
  try {
    // This permit is a REACQUISITION: refreshCodexModelCatalog's commit released
    // K before this rewrite runs, so the commit-path desired-state check cannot
    // cover it. A disable landing in that gap must not be overwritten by a
    // routed cache write — re-read intent under this permit, same as the commit.
    // The catalog-only sync override applies here too so an explicit refresh
    // keeps the cache consistent with the catalog it just wrote.
    if (!shouldSyncCodexOnStart(loadConfig()) && (options?.allowWhenDesiredDisabled !== true || clientWriteRefusal() !== null)) return "desired_disabled";
    if (options?.automatic && automaticCodexWriteSkip()) return "recovery_pending";
    const catalogPath = readCodexCatalogPathForHome(owningCodexHome);
    if (!existsSync(catalogPath)) return "missing_catalog";
    const catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
    const models = catalog.models ?? catalog;
    const cachePath = join(owningCodexHome, "models_cache.json");
    const currentCache = readCatalog(cachePath);
    const existingSlugs = new Set(models.flatMap((entry: RawEntry) =>
      typeof entry.slug === "string" ? [entry.slug] : []));
    const currentConfig = loadConfig();
    const mainSelectors = visibleCodexAccountSelectors(currentConfig).filter(selector => {
      const target = new Map(codexAccountNamespaceEntries(currentConfig)).get(selector);
      return isMainCodexAccountTarget(target ?? "");
    });
    const observedAccountModels = observedAccountBoundNativeEntries(currentCache?.models ?? [])
      .filter(entry => {
        const slug = typeof entry.slug === "string" ? entry.slug : "";
        return !existingSlugs.has(slug);
      })
      .map(entry => ({
        ...entry,
        // Keep the observation in Codex's cache without advertising a new bare picker row. The
        // next OpenCodex catalog sync consumes this marker and creates only selector-qualified
        // rows for the currently configured public account selectors.
        visibility: "hide",
        opencodex_account_observed_native: true,
        opencodex_account_observed_selectors: mainSelectors,
      }));
    const wrapper = {
      fetched_at: "2000-01-01T00:00:00Z",
      client_version: "0.0.0",
      models: [...models, ...observedAccountModels],
    };
    const preparedCache: PreparedCatalogFileWrite = {
      path: cachePath,
      content: `${JSON.stringify(wrapper, null, 2)}\n`,
    };
    // The same no-op rule the active catalog already applies, for the same reason and at the second
    // writer that has to obey it.
    return replaceCodexModelsCache(permit, owningCodexHome, preparedCache).kind;
  } catch {
    return "failed";
  }
}

export function invalidateCodexModelsCacheWithPermit(
  permit: CatalogWritePermit,
  owningCodexHome: string,
  options?: CodexCatalogSyncOptions,
): boolean {
  return invalidateCodexModelsCacheWithPermitOutcome(permit, owningCodexHome, options) === "written";
}

export function invalidateCodexModelsCache(options?: CodexCatalogSyncOptions): boolean {
  const owningCodexHome = getCodexHome();
  const outcome = withCatalogWriteSerialization(
    owningCodexHome,
    permit => invalidateCodexModelsCacheWithPermit(permit, owningCodexHome, options),
    { intent: "cache", writer: "cache-invalidate" },
  );
  return outcome.kind === "completed" && outcome.value;
}
