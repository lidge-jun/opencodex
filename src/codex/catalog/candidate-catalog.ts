import type { OcxConfig } from "../../types";
import { type CatalogGatherPathKind, type CatalogSourceForGather } from "./bundled";
import type { CatalogGatherProviderAuthOutcome, CatalogGatherProviderModelOutcome } from "./gather-capture";
import { catalogHasRoutedEntries, parseCatalogJson, type CatalogModel, type RawCatalog, type RawEntry } from "./parsing";
import {
  buildCatalogEntriesFromObservedState,
  mergeCatalogModelsWithNativeRecovery,
} from "./build-entries";
import { isNativeAliasCatalogEntry } from "./metadata";
import { trustedAccountBoundNativeCatalogSlug } from "./account-models";
import { clampCatalogModelsToObservedCodexSupport, supportedCodexReasoningEffortsFromObservedCatalog } from "./effort";
import { localCatalogEfforts } from "./desktop-efforts";
import type { CatalogFilesystemEvidenceSession } from "./filesystem-evidence";
import { type CodexModelEntitlementSnapshot } from "../model-entitlements";
import type { CatalogNotice } from "../convergence-types";
import { nativeCatalogSelection, projectObservedCatalog } from "./observed-projection";

function catalogFrom(bytes: Uint8Array | null): RawCatalog | null {
  return bytes === null ? null : parseCatalogJson(Buffer.from(bytes).toString("utf8"));
}

function catalogBytes(catalog: RawCatalog): string {
  return `${JSON.stringify(catalog, null, 2)}\n`;
}

function nativePriorityBaseline(catalog: ReadonlyRawCatalogLike | null): Map<string, number> {
  return new Map((catalog?.models ?? []).flatMap(entry => (
    typeof entry.slug === "string"
      && !entry.slug.includes("/")
      && typeof entry.priority === "number"
      ? [[entry.slug, entry.priority] as const]
      : []
  )));
}

interface ReadonlyRawCatalogLike {
  readonly models?: readonly Readonly<Record<string, unknown>>[];
}

function hasRoutedEntries(catalog: ReadonlyRawCatalogLike): boolean {
  return (catalog.models ?? []).some(entry => typeof entry.slug === "string"
    && (entry.slug.includes("/") || isNativeAliasCatalogEntry(entry as RawEntry)));
}

interface CandidateSources {
  activeBytes: Uint8Array | null;
  cacheBytes: Uint8Array | null;
  keyedBackupBytes: Uint8Array | null;
  legacyBackupBytes: Uint8Array | null;
  hasLegacyBackup: boolean;
  source: Extract<CatalogSourceForGather, { kind: "available" }>;
}

export function candidateCatalogSources({
  activeBytes, cacheBytes, keyedBackupBytes, legacyBackupBytes, hasLegacyBackup, source,
}: CandidateSources, session: CatalogFilesystemEvidenceSession) {
  const runtime = source.runtimeSupport;
  const supported = runtime.kind === "available" ? localCatalogEfforts(
    supportedCodexReasoningEffortsFromObservedCatalog(runtime.catalog, runtime.version), runtime.version, {}, session,
  ) : null;
  const active = catalogFrom(activeBytes);
  // Retained sync restores native priorities from the once-only pristine backup. Convergence
  // must use the same admitted evidence instead of treating its already-featured active catalog
  // as the baseline, or feature A -> feature B -> none would retain stale priorities.
  const backupCanAcceptPristineCatalog = keyedBackupBytes === null
    || (hasLegacyBackup && legacyBackupBytes === null);
  const baselineCatalog = catalogFrom(keyedBackupBytes)
    ?? catalogFrom(legacyBackupBytes)
    ?? (backupCanAcceptPristineCatalog
      ? (active && !catalogHasRoutedEntries(active)
        ? active
        : !hasRoutedEntries(source.catalog) ? source.catalog : null)
      : null);
  return { active, activeBytes, cacheBytes, keyedBackupBytes, legacyBackupBytes, baselineCatalog, source, supported };
}

export function prepareCandidateCatalog(
  config: Readonly<OcxConfig>,
  sources: ReturnType<typeof candidateCatalogSources>,
  routedModels: CatalogModel[],
  multiAgentV2Enabled: boolean,
  degradedProviderNames: ReadonlySet<string>,
  modelEntitlements: CodexModelEntitlementSnapshot,
) {
  const { active, activeBytes, cacheBytes, keyedBackupBytes, legacyBackupBytes, baselineCatalog, source } = sources;
  const baseline = nativePriorityBaseline(baselineCatalog);
  const baselineCatalogModels = baselineCatalog?.models ?? [];
  const nativeRecoverySources = [catalogFrom(keyedBackupBytes)?.models ?? [], catalogFrom(legacyBackupBytes)?.models ?? []];
  const observedAccountNativeEntries = [
    ...(catalogFrom(cacheBytes)?.models ?? []),
    ...(catalogFrom(activeBytes)?.models ?? []).filter(entry => trustedAccountBoundNativeCatalogSlug(entry) !== undefined),
  ];
  const catalog = JSON.parse(JSON.stringify(source.catalog)) as RawCatalog;
  const catalogModels = mergeCatalogModelsWithNativeRecovery(
    active?.models ?? catalog.models ?? [],
    [catalog.models ?? [], ...nativeRecoverySources],
  );
  projectObservedCatalog({
    config, catalog, catalogModels, routedModels, modelEntitlements, observedAccountNativeEntries,
    selection: nativeCatalogSelection(config, modelEntitlements, catalog),
    multiAgentV2Enabled, degradedProviderNames,
    warningPolicy: "suppress",
    buildEntries: buildCatalogEntriesFromObservedState,
    readBaseline: () => ({ baseline, baselineCatalogModels }),
    clampSupport(mergedModels) {
      clampCatalogModelsToObservedCodexSupport(
        mergedModels,
        sources.supported,
        source.runtimeSupport.kind === "available" ? source.runtimeSupport.version : null,
      );
    },
  });
  const preparedCatalogBytes = catalogBytes(catalog);
  const preparedCacheBytes = `${JSON.stringify({
    fetched_at: "2000-01-01T00:00:00Z",
    client_version: "0.0.0",
    models: catalog.models ?? [],
  }, null, 2)}\n`;
  const pristineBytes = active && !catalogHasRoutedEntries(active)
    ? Buffer.from(activeBytes!).toString("utf8")
    : !hasRoutedEntries(source.catalog) ? `${JSON.stringify(source.catalog, null, 2)}\n` : null;
  return { preparedCatalog: catalog, preparedCatalogBytes, preparedCacheBytes, pristineBytes };
}

export function gatherNotices(
  catalogKind: CatalogGatherPathKind,
  source: Extract<CatalogSourceForGather, { kind: "available" }>,
  authOutcomes: CatalogGatherProviderAuthOutcome[],
  providerModelOutcomes: CatalogGatherProviderModelOutcome[],
) {
  const notices = new Set<CatalogNotice>();
  const sourceIsAuthoritative = catalogKind === "default"
    ? source.source === "bundled-catalog-template"
    : source.source === "active-catalog-merge";
  if (!sourceIsAuthoritative) notices.add("fallback");
  const authDegradedProviders = new Set(authOutcomes
    .filter(outcome => outcome.state !== "available")
    .map(outcome => outcome.provider));
  if (authDegradedProviders.size > 0) notices.add("provider-auth");
  if (providerModelOutcomes.some(outcome => (
    outcome.state === "degraded" && !authDegradedProviders.has(outcome.provider)
  ))) notices.add("provider-network");
  return Object.freeze([...notices]);
}
