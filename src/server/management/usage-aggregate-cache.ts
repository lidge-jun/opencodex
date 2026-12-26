import { getConfigDir } from "../../config/paths";
import { enforceAppOwnedMemoryBudget } from "../../lib/app-owned-memory";
import {
  currentUsageLogRevision,
  usageLogIdentityKey,
  usageLogRevisionKey,
  type UsageLogRevision,
} from "../../usage/log";
import {
  readUsageLedgerRowsAtOffsets,
  scanUsageLedgerCooperatively,
  validateUsageLedgerBoundary,
  UsageLedgerRebuildRequiredError,
} from "../../usage/ledger-scanner";
import {
  readUsageFilterCandidates,
  readUsageFilterCandidatesPassive,
  requestUsageFilterIndexRebuild,
  resetUsageFilterIndexForTests,
  UsageFilterIndexPageError,
  type UsageFilterCandidateRead,
  type UsageFilterIndexQuery,
  type UsageFilterIndexSnapshot,
  type UsageFilterQueryStats,
} from "../../usage/filter-index";
import { isPassiveRead, runPassiveRead } from "../../lib/passive-read";
import { trackBackgroundWork } from "../../lib/background-work";
import { awaitHomeUsageFilterIndexWork } from "../../usage/filter-index-home-work";
import { usagePriceAnswersHold, usagePriceConfigDigest } from "../../usage/price-answers";
import { providerPricingVersion } from "../../usage/provider-pricing";
import { readSavedUsageTotals, reclaimUsageTemps, saveUsageTotals, type SavedKeyUsage } from "../../usage/saved-totals";
import { scanUsageLedgerShared } from "../../usage/shared-ledger-scan";
import {
  createUsageSummaryAccumulator,
  USAGE_SUMMARY_SHAPE_VERSION,
  type UsageSummaryAccumulator,
  type UsageSummaryFilterInput,
} from "../../usage/summary";
import { userCostOverlayVersion } from "../../usage/user-cost-overlays";
import type { UsageTimeWindow } from "../../usage/time-range";
import { snapshotConfiguredKeyIds } from "../../usage/source-filter";
import {
  createJevStatsAccumulator,
  type JevStatsAccumulator,
} from "../../usage/jev-stats";

import {
  cacheApiKeyUsageFromRollup,
  createApiKeyUsageAccumulator,
  keyUsageConfig,
  restoreApiKeyUsage,
} from "./api-key-usage";

interface RetainedUsageAggregate {
  accumulator: UsageSummaryAccumulator;
  usageIncomplete: boolean;
  usageInvalidRows: boolean;
  revision: UsageLogRevision | null;
  identityKey: string;
  revisionKey: string;
  processedThroughBytes: number;
  processedThroughDigest: string;
  overlayVersion: number;
  timeZone: string;
  retainedAt: number;
  shapeVersion: number;
}

interface RetainedJevStatsAggregate {
  accumulator: JevStatsAccumulator;
  usageIncomplete: boolean;
  revision: UsageLogRevision | null;
  identityKey: string;
  revisionKey: string;
  processedThroughBytes: number;
  processedThroughDigest: string;
  retainedAt: number;
}

/** The unfiltered totals, which also survive a restart (`src/usage/saved-totals.ts`). */
interface RetainedBaseAggregate extends RetainedUsageAggregate {
  keyUsage?: SavedKeyUsage;
  priceConfig: string;
  /** False once a scan met an unfinished last row: its diagnostic is provisional, so it stays in memory. */
  savable: boolean;
  /** Ledger offset the saved file covers, null before the first save. */
  savedThroughBytes: number | null;
}

type RetainedAggregateState = RetainedUsageAggregate | RetainedJevStatsAggregate;

export interface UsageAggregateResult {
  accumulator: UsageSummaryAccumulator;
  usageIncomplete: boolean;
  usageInvalidRows: boolean;
  revision: UsageLogRevision | null;
  processedThroughBytes: number;
  overlayVersion: number;
  timeZone: string;
  update: "unchanged" | "append" | "rebuild";
  /**
   * Present on filtered results: how many ledger rows the derived candidate index read to
   * answer this filter, against the whole ledger. A full scan reports the same number twice.
   */
  filterIndex?: UsageFilterQueryStats;
}

export interface UsageAggregateOptions {
  now?: number;
  configuredApiKeyIds?: string[];
  managementUsageMaxReadBytes?: number;
}

export interface JevStatsAggregateResult {
  accumulator: JevStatsAccumulator;
  usageIncomplete: boolean;
  revision: UsageLogRevision | null;
  processedThroughBytes: number;
  update: "unchanged" | "append" | "rebuild";
}

export interface UsageAggregateRetainedStats {
  count: number;
  bytes: number;
  evictableBytes: number;
  pinnedBytes: number;
  oldestAt: number | null;
}

const MAX_REBUILD_ATTEMPTS = 2;
/** Folding this much again after a restart takes well under a second, so saving more often gains nothing. */
const SAVE_EVERY_BYTES = 4 * 1024 * 1024;
// A filtered read can lose a race with a concurrent index rebuild and a ledger replacement in
// the same call, so it gets one more attempt than a plain scan rebuild.
const MAX_FILTER_INDEX_ATTEMPTS = 3;
// Selected rows are folded in bounded batches, so a filter that matches most of a large ledger
// costs the same peak memory as the streaming scan it replaces.
export const MAX_RETAINED_FILTERED_AGGREGATES = 32;

let retainedAggregate: RetainedBaseAggregate | null = null;
/** The ledger home whose saved totals this process already tried; later cold reads scan. */
let restoreTriedFor: string | null = null;
let sweptHome: string | null = null;
let savingTotals = false;
const pinnedAggregates = new Set<RetainedAggregateState>();
let baseFlight: Promise<UsageAggregateResult> | null = null;
const filteredFlights = new Map<string, Promise<UsageAggregateResult>>();
const retainedFilteredAggregates = new Map<string, RetainedFilteredAggregate>();
const MAX_CONCURRENT_FILTERED_AGGREGATES = 4;
const MAX_WAITING_FILTERED_AGGREGATES = 32;
const FILTERED_SLOT_WAIT_MS = 2_000;
interface FilteredWaiter {
  key: string;
  deadline: number;
  start: () => Promise<UsageAggregateResult>;
  finish: (flight?: Promise<UsageAggregateResult>) => void;
}
const filteredWaiters = new Set<FilteredWaiter>();

// Timers may run after a scan's completion microtask. Equal timeouts keep the
// set in deadline order, including callers waiting for the same filter.
function expireFilteredWaiters(): void {
  const now = performance.now();
  for (const waiter of filteredWaiters) {
    if (waiter.deadline > now) break;
    waiter.finish();
  }
}

const retainedJevStatsAggregates = new Map<string, RetainedJevStatsAggregate>();
const jevStatsFlights = new Map<string, Promise<JevStatsAggregateResult>>();
export const MAX_RETAINED_JEV_STATS_AGGREGATES = 32;
const MAX_CONCURRENT_JEV_STATS_AGGREGATES = 4;

function currentTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

function resultFrom(
  state: RetainedUsageAggregate,
  update: UsageAggregateResult["update"],
): UsageAggregateResult {
  return {
    accumulator: state.accumulator,
    usageIncomplete: state.usageIncomplete,
    usageInvalidRows: state.usageInvalidRows,
    revision: state.revision,
    processedThroughBytes: state.processedThroughBytes,
    overlayVersion: state.overlayVersion,
    timeZone: state.timeZone,
    update,
  };
}

function publishRetainedAggregate(state: RetainedBaseAggregate, update: UsageAggregateResult["update"]): UsageAggregateResult {
  retainedAggregate = state;
  // The budget may evict the state immediately. The request that built it still
  // owns the returned accumulator and can finish this response safely.
  enforceAppOwnedMemoryBudget();
  saveTotalsWhenDue(state);
  return resultFrom(state, update);
}

/**
 * A passive read writes nothing; the next active read saves what it built. Totals priced by a
 * registered provider callback stay in memory, because the next process cannot compare code.
 */
function saveTotalsWhenDue(state: RetainedBaseAggregate): void {
  if (isPassiveRead()) return;
  const home = getConfigDir();
  if (sweptHome !== home) {
    sweptHome = home;
    void trackBackgroundWork("usage-totals-cleanup", reclaimUsageTemps(home).catch(() => { /* best effort */ }));
  }
  if (savingTotals || !state.savable || state.processedThroughBytes === 0 || providerPricingVersion() !== 0) return;
  if (state.savedThroughBytes !== null && state.processedThroughBytes - state.savedThroughBytes < SAVE_EVERY_BYTES) return;
  // Set before the write: a home that cannot be written is tried again only after as many new rows.
  state.savedThroughBytes = state.processedThroughBytes;
  savingTotals = true;
  const { accumulator, usageIncomplete, usageInvalidRows, revision, processedThroughBytes, processedThroughDigest, timeZone, priceConfig } = state;
  void trackBackgroundWork("usage-totals-save", saveUsageTotals({
    accumulator, usageIncomplete, usageInvalidRows, revision, processedThroughBytes, processedThroughDigest, timeZone, priceConfig,
    keyUsage: state.keyUsage,
  }).catch(() => { /* the next process scans the ledger */ }).finally(() => { savingTotals = false; }));
}

/** Totals an earlier process saved, for `requiresRebuild` to compare with the ledger, time zone and prices. */
function restoreSavedTotals(): RetainedBaseAggregate | null {
  const home = getConfigDir();
  if (restoreTriedFor === home) return null;
  restoreTriedFor = home;
  const saved = readSavedUsageTotals();
  return saved && {
    ...saved,
    identityKey: usageLogIdentityKey(saved.revision),
    revisionKey: usageLogRevisionKey(saved.revision),
    // The counter it was folded under means nothing here, so the prices themselves are compared.
    overlayVersion: -1,
    retainedAt: Date.now(),
    shapeVersion: USAGE_SUMMARY_SHAPE_VERSION,
    savable: true,
    savedThroughBytes: saved.processedThroughBytes,
  };
}

/** Whether every price these totals used is still the one a scan would find now. */
function pricesHold(totals: Pick<RetainedBaseAggregate, "accumulator" | "priceConfig">): boolean {
  return totals.priceConfig === usagePriceConfigDigest() && usagePriceAnswersHold(totals.accumulator.priceAnswers);
}

function makeRetainedAggregate(
  accumulator: UsageSummaryAccumulator,
  scan: Awaited<ReturnType<typeof scanUsageLedgerCooperatively>>,
  overlayVersion: number,
  timeZone: string,
  priceConfig: string,
): RetainedBaseAggregate {
  return {
    accumulator,
    usageIncomplete: scan.oversizedRows > 0,
    usageInvalidRows: scan.invalidRows > 0,
    revision: scan.revision,
    identityKey: usageLogIdentityKey(scan.revision),
    revisionKey: usageLogRevisionKey(scan.revision),
    processedThroughBytes: scan.processedThroughBytes,
    processedThroughDigest: scan.processedThroughDigest,
    overlayVersion,
    timeZone,
    retainedAt: Date.now(),
    shapeVersion: USAGE_SUMMARY_SHAPE_VERSION,
    priceConfig,
    savable: scan.tornSuffix === "none",
    savedThroughBytes: null,
  };
}

async function rebuildAggregate(options: UsageAggregateOptions): Promise<UsageAggregateResult> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_REBUILD_ATTEMPTS; attempt += 1) {
    const overlayVersion = userCostOverlayVersion();
    const priceConfig = usagePriceConfigDigest();
    const timeZone = currentTimeZone();
    const accumulator = createUsageSummaryAccumulator({ mode: "row-unique" });
    const countedAt = options.now ?? Date.now();
    const apiKeyAccumulator = options.configuredApiKeyIds
      ? createApiKeyUsageAccumulator(options.configuredApiKeyIds, countedAt)
      : null;
    try {
      const scan = await scanUsageLedgerCooperatively({
        onEntry(entry) {
          accumulator.add(entry);
          apiKeyAccumulator?.add(entry);
        },
      });
      if (currentTimeZone() !== timeZone
        || (userCostOverlayVersion() !== overlayVersion && !pricesHold({ accumulator, priceConfig }))) {
        lastError = new Error("usage aggregation inputs changed during rebuild");
        continue;
      }

      const state = makeRetainedAggregate(accumulator, scan, userCostOverlayVersion(), timeZone, priceConfig);
      if (apiKeyAccumulator && options.configuredApiKeyIds) {
        const snapshot = apiKeyAccumulator.snapshot();
        if (options.configuredApiKeyIds.length <= 1024) {
          state.keyUsage = {
            config: keyUsageConfig(options.configuredApiKeyIds, options.managementUsageMaxReadBytes),
            countedAt, oldestRecent: apiKeyAccumulator.oldestRecent,
            attributionSince: snapshot.attributionSince, counts: [...snapshot.rollup.values()],
          };
        }
        cacheApiKeyUsageFromRollup(
          {
            ...snapshot,
            ...(state.usageIncomplete ? { usageIncomplete: true as const, usageIncompleteReason: "oversized_rows" as const } : {}),
          },
          options.configuredApiKeyIds,
          state.identityKey,
          state.revision?.size ?? 0,
          options.managementUsageMaxReadBytes,
          options.now,
        );
      }
      return publishRetainedAggregate(state, "rebuild");
    } catch (error) {
      lastError = error;
      if (!(error instanceof UsageLedgerRebuildRequiredError) || attempt + 1 >= MAX_REBUILD_ATTEMPTS) {
        throw error;
      }
    }
  }
  throw lastError ?? new Error("usage aggregate rebuild did not settle");
}

function retainedStateRequiresRebuild(
  state: RetainedUsageAggregate,
  observed: UsageLogRevision | null,
): boolean {
  if (state.shapeVersion !== USAGE_SUMMARY_SHAPE_VERSION) return true;
  if (state.identityKey !== usageLogIdentityKey(observed)) return true;
  if (!state.revision || !observed) return state.revision !== observed;
  if (observed.size < state.revision.size) return true;
  // At the same size, metadata movement cannot be an append. Rebuild so a
  // detectable same-inode replacement/edit never extends stale counters.
  return observed.size === state.revision.size && usageLogRevisionKey(observed) !== state.revisionKey;
}

function requiresRebuild(
  state: RetainedBaseAggregate,
  observed: UsageLogRevision | null,
): boolean {
  if (state.timeZone !== currentTimeZone() || retainedStateRequiresRebuild(state, observed)) return true;
  if (state.overlayVersion === userCostOverlayVersion()) return false;
  if (!pricesHold(state)) return true;
  state.overlayVersion = userCostOverlayVersion();
  return false;
}

async function appendAggregate(
  state: RetainedBaseAggregate,
  options: UsageAggregateOptions,
): Promise<UsageAggregateResult> {
  pinnedAggregates.add(state);
  let rebuildAfterUnpin = false;
  try {
    // Clone first and publish only after the scanner verifies the captured
    // suffix. A callback error or mutation leaves retained state untouched.
    // Skipped oversized rows retain the normal rows with an explicit diagnostic.
    const candidate = state.accumulator.clone();
    const scan = await scanUsageLedgerCooperatively({
      startAtBytes: state.processedThroughBytes,
      expectedIdentityKey: state.identityKey,
      expectedProcessedThroughDigest: state.processedThroughDigest,
      onEntry: entry => candidate.add(entry),
    });
    if (currentTimeZone() !== state.timeZone
      || (userCostOverlayVersion() !== state.overlayVersion && !pricesHold({ accumulator: candidate, priceConfig: state.priceConfig }))) {
      if (retainedAggregate === state) retainedAggregate = null;
      rebuildAfterUnpin = true;
    } else {
      return publishRetainedAggregate({
        ...state,
        keyUsage: undefined,
        accumulator: candidate,
        // A partial unterminated row can be scanned again on the next append.
        // Preserve a boolean diagnostic rather than double-counting omissions.
        usageIncomplete: state.usageIncomplete || scan.oversizedRows > 0,
        usageInvalidRows: state.usageInvalidRows || scan.invalidRows > 0,
        revision: scan.revision,
        identityKey: usageLogIdentityKey(scan.revision),
        revisionKey: usageLogRevisionKey(scan.revision),
        processedThroughBytes: scan.processedThroughBytes,
        processedThroughDigest: scan.processedThroughDigest,
        overlayVersion: userCostOverlayVersion(),
        retainedAt: Date.now(),
        savable: state.savable && scan.tornSuffix === "none",
      }, "append");
    }
  } catch (error) {
    if (retainedAggregate === state) retainedAggregate = null;
    if (error instanceof UsageLedgerRebuildRequiredError) rebuildAfterUnpin = true;
    else throw error;
  } finally {
    pinnedAggregates.delete(state);
  }
  if (rebuildAfterUnpin) return rebuildAggregate(options);
  throw new Error("usage aggregate append did not settle");
}

async function refreshAggregate(options: UsageAggregateOptions): Promise<UsageAggregateResult> {
  const state = retainedAggregate ?? restoreSavedTotals();
  if (!state) return rebuildAggregate(options);

  const observed = currentUsageLogRevision();
  if (requiresRebuild(state, observed)) {
    retainedAggregate = null;
    return rebuildAggregate(options);
  }
  if (usageLogRevisionKey(observed) === state.revisionKey) {
    if (!retainedAggregate && state.keyUsage && options.configuredApiKeyIds) {
      restoreApiKeyUsage(state.keyUsage, options.configuredApiKeyIds, options.managementUsageMaxReadBytes,
        state.identityKey, state.revisionKey, state.usageIncomplete);
    }
    return publishRetainedAggregate(state, "unchanged");
  }
  return appendAggregate(state, options);
}

export async function getUsageAggregate(
  options: UsageAggregateOptions = {},
): Promise<UsageAggregateResult> {
  if (baseFlight) return baseFlight;
  const flight = refreshAggregate(options);
  baseFlight = flight;
  try {
    return await flight;
  } finally {
    if (baseFlight === flight) baseFlight = null;
  }
}

function normalizeFilterValue(value: string | null | undefined): string | null {
  const normalized = typeof value === "string" ? value.trim().toLowerCase() : "";
  return normalized || null;
}

function normalizeExactFilterValue(value: string | null | undefined): string | null {
  const normalized = typeof value === "string" ? value.trim() : "";
  return normalized || null;
}

export async function getFilteredUsageAggregate(
  filter: UsageSummaryFilterInput, window?: UsageTimeWindow, signal?: AbortSignal,
): Promise<UsageAggregateResult> {
  // A passive read cannot rebuild the projection, so it waits for Home work already in flight (a
  // dashboard refresh or the maintenance rebuild) rather than streaming the whole ledger past it.
  const waitedForHome = isPassiveRead() && await awaitHomeUsageFilterIndexWork();
  if (waitedForHome) signal?.throwIfAborted();
  const fixedWindow = window ? Object.freeze({ ...window }) : undefined;
  const normalizedFilter = {
    provider: normalizeFilterValue(filter.provider),
    model: normalizeFilterValue(filter.model),
    apiKeyId: normalizeExactFilterValue(filter.apiKeyId),
    ...(filter.classifierStage !== undefined ? { classifierStage: filter.classifierStage } : {}),
    ...(filter.sourceFilter ? { sourceFilter: { client: filter.sourceFilter.client, device: { ...filter.sourceFilter.device } } } : {}),
    ...(filter.configuredApiKeyIds ? { configuredApiKeyIds: snapshotConfiguredKeyIds(filter.configuredApiKeyIds) } : {}),
  };
  const key = JSON.stringify([
    normalizedFilter.provider,
    normalizedFilter.model,
    normalizedFilter.apiKeyId,
    normalizedFilter.classifierStage ?? null,
    normalizedFilter.sourceFilter ?? null,
    normalizedFilter.configuredApiKeyIds ?? null,
    fixedWindow?.since ?? null,
    fixedWindow?.until ?? null,
  ]);
  const existing = filteredFlights.get(key);
  if (existing) return existing;
  const start = () => runFilteredFlight(key, normalizedFilter, fixedWindow);
  if (filteredFlights.size < MAX_CONCURRENT_FILTERED_AGGREGATES) return start();

  // Bound callers, including duplicates. Only attach a caller to a flight once it starts.
  const busy = () => new Error("too many concurrent filtered usage aggregates");
  if (!waitedForHome) throw busy();
  if (filteredWaiters.size >= MAX_WAITING_FILTERED_AGGREGATES) expireFilteredWaiters();
  if (filteredWaiters.size >= MAX_WAITING_FILTERED_AGGREGATES) throw busy();
  return new Promise<UsageAggregateResult>((resolve, reject) => {
    const waiter: FilteredWaiter = { key, start, finish, deadline: performance.now() + FILTERED_SLOT_WAIT_MS };
    const abort = () => finish();
    const timer = setTimeout(abort, FILTERED_SLOT_WAIT_MS);
    function finish(flight?: Promise<UsageAggregateResult>): void {
      if (!filteredWaiters.delete(waiter)) return;
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (flight) resolve(flight);
      else reject(signal?.aborted ? signal.reason : busy());
    }
    filteredWaiters.add(waiter);
    signal?.addEventListener("abort", abort, { once: true });
  });
}

async function runFilteredFlight(
  key: string, filter: NormalizedUsageFilter, window?: UsageTimeWindow,
): Promise<UsageAggregateResult> {
  const flight = refreshFilteredAggregate(key, filter, window);
  filteredFlights.set(key, flight);
  try {
    return await flight;
  } finally {
    if (filteredFlights.get(key) === flight) {
      filteredFlights.delete(key);
      expireFilteredWaiters();
      const next = filteredWaiters.values().next().value;
      if (next) {
        // The slot may have been released by an active dashboard read.
        const shared = runPassiveRead(next.start);
        next.finish(shared);
        for (const waiter of filteredWaiters) {
          if (waiter.key === next.key) waiter.finish(waiter.deadline > performance.now() ? shared : undefined);
        }
      }
    }
  }
}

type NormalizedUsageFilter = {
  provider: string | null;
  model: string | null;
  apiKeyId: string | null;
  classifierStage?: UsageSummaryFilterInput["classifierStage"];
  sourceFilter?: UsageSummaryFilterInput["sourceFilter"];
  configuredApiKeyIds?: readonly string[];
};

/**
 * A retained filtered projection plus the index generation its candidates came from.
 * `null` means it was built by the streaming fallback and cannot be extended incrementally.
 */
type ProvisionalUsageDiagnostic = "none" | "invalid" | "oversized" | "unknown";
type RetainedFilteredAggregate = RetainedUsageAggregate & {
  indexGeneration: string | null;
  committedInvalidRows: number;
  committedOversizedRows: number;
  provisional: ProvisionalUsageDiagnostic;
};

/** The derived index and the ledger disagree about where a row starts. */
class UsageFilterIndexCorruptError extends Error {}

/** Pricing or time-zone inputs moved while a filtered projection was being built. */
class UsageAggregationInputsChangedError extends Error {}

function filterQuery(
  filter: NormalizedUsageFilter,
  window?: UsageTimeWindow,
): UsageFilterIndexQuery {
  return {
    provider: filter.provider,
    model: filter.model,
    apiKeyId: filter.apiKeyId,
    ...(filter.sourceFilter ? { sourceFilter: filter.sourceFilter } : {}),
    ...(filter.configuredApiKeyIds ? { configuredApiKeyIds: filter.configuredApiKeyIds } : {}),
    ...(window ? { window } : {}),
  };
}

function filterStats(
  read: UsageFilterCandidateRead,
  update: UsageAggregateResult["update"],
): UsageFilterQueryStats {
  return {
    totalRows: read.snapshot.indexedRows,
    candidateRows: read.candidateRows,
    scope: update,
    ingestedRows: read.snapshot.ingestedRows,
    ingestPasses: read.snapshot.ingestPasses,
  };
}

function filteredStateFrom(
  accumulator: UsageSummaryAccumulator,
  snapshot: UsageFilterIndexSnapshot,
  overlayVersion: number,
  timeZone: string,
): RetainedFilteredAggregate {
  const provisional = snapshot.tornSuffix ?? "unknown";
  return {
    accumulator,
    // Diagnostics describe the whole ledger, not the selected candidates: an invalid or
    // oversized row outside the filter still means the report is incomplete.
    usageIncomplete: snapshot.oversizedRows > (provisional === "oversized" ? 1 : 0)
      || provisional === "oversized",
    usageInvalidRows: snapshot.invalidRows > (provisional === "invalid" ? 1 : 0)
      || provisional === "invalid",
    revision: snapshot.revision,
    identityKey: snapshot.identityKey,
    revisionKey: usageLogRevisionKey(snapshot.revision),
    processedThroughBytes: snapshot.indexedOffset,
    processedThroughDigest: snapshot.processedThroughDigest,
    overlayVersion,
    timeZone,
    retainedAt: Date.now(),
    shapeVersion: USAGE_SUMMARY_SHAPE_VERSION,
    indexGeneration: snapshot.generation,
    committedInvalidRows: Math.max(0, snapshot.invalidRows - (provisional === "invalid" ? 1 : 0)),
    committedOversizedRows: Math.max(0, snapshot.oversizedRows - (provisional === "oversized" ? 1 : 0)),
    provisional,
  };
}

/** The pre-index streaming read, used when the projection is unavailable or passive. */
function streamingStateFrom(
  accumulator: UsageSummaryAccumulator,
  scan: Awaited<ReturnType<typeof scanUsageLedgerCooperatively>>,
  overlayVersion: number,
  timeZone: string,
): RetainedFilteredAggregate {
  const provisional = scan.tornSuffix;
  return {
    accumulator,
    usageIncomplete: scan.oversizedRows > 0,
    usageInvalidRows: scan.invalidRows > 0,
    revision: scan.revision,
    identityKey: usageLogIdentityKey(scan.revision),
    revisionKey: usageLogRevisionKey(scan.revision),
    processedThroughBytes: scan.processedThroughBytes,
    processedThroughDigest: scan.processedThroughDigest,
    overlayVersion,
    timeZone,
    retainedAt: Date.now(),
    shapeVersion: USAGE_SUMMARY_SHAPE_VERSION,
    indexGeneration: null,
    committedInvalidRows: Math.max(0, scan.invalidRows - (provisional === "invalid" ? 1 : 0)),
    committedOversizedRows: Math.max(0, scan.oversizedRows - (provisional === "oversized" ? 1 : 0)),
    provisional,
  };
}

function suffixStateFrom(
  prefixState: RetainedFilteredAggregate,
  scan: Awaited<ReturnType<typeof scanUsageLedgerCooperatively>>,
): RetainedFilteredAggregate {
  const provisional = scan.tornSuffix;
  const committedInvalidRows = prefixState.committedInvalidRows
    + scan.invalidRows - (provisional === "invalid" ? 1 : 0);
  const committedOversizedRows = prefixState.committedOversizedRows
    + scan.oversizedRows - (provisional === "oversized" ? 1 : 0);
  return {
    ...prefixState,
    usageIncomplete: committedOversizedRows > 0 || provisional === "oversized",
    usageInvalidRows: committedInvalidRows > 0 || provisional === "invalid",
    committedInvalidRows,
    committedOversizedRows,
    provisional,
    revision: scan.revision,
    identityKey: usageLogIdentityKey(scan.revision),
    revisionKey: usageLogRevisionKey(scan.revision),
    processedThroughBytes: scan.processedThroughBytes,
    processedThroughDigest: scan.processedThroughDigest,
    retainedAt: Date.now(),
  };
}

/**
 * Candidate selection for one filter.
 *
 * A passive management read must not create or write anything, so it only uses a projection
 * that is already current; otherwise the caller streams. Both paths return null when the
 * acceleration is unusable, never when the ledger itself failed.
 */
async function readCandidates(
  query: UsageFilterIndexQuery,
): Promise<UsageFilterCandidateRead | null> {
  return isPassiveRead()
    ? readUsageFilterCandidatesPassive(query)
    : readUsageFilterCandidates(query);
}

/**
 * Folds every candidate page into the accumulator, yielding between pages and re-reading rows
 * against the snapshot identity; closes the reader when done.
 */
async function accumulateCandidates(
  accumulator: UsageSummaryAccumulator,
  read: UsageFilterCandidateRead,
  filter: NormalizedUsageFilter,
): Promise<void> {
  try {
    let first = true;
    for (;;) {
      // Candidate selection is synchronous and bounded. Row decoding and accumulation also
      // yield within each page; keep the page-boundary yield for cheap rows and SQL work.
      if (!first) await new Promise<void>(resolve => setTimeout(resolve, 0));
      const offsets = read.nextPage();
      if (!first && offsets.length === 0) break;
      first = false;
      const rows = await readUsageLedgerRowsAtOffsets({
        offsets,
        // This accumulator is private to the rebuild/append attempt and is discarded if the
        // reader's final validation fails. Fold inside its time slice instead of retaining a
        // page of parsed rows and then aggregating all of them in one synchronous turn.
        onEntry: entry => accumulator.add(entry),
        expectedIdentityKey: read.snapshot.identityKey,
        // The offsets belong to this index snapshot. If the ledger moved since the snapshot,
        // the reader re-validates the boundary before trusting any of them, and a rewrite of
        // the indexed tail becomes a rebuild instead of a silently different row set.
        expectedRevisionKey: usageLogRevisionKey(read.snapshot.revision),
        expectedProcessedThroughBytes: read.snapshot.indexedOffset,
        expectedProcessedThroughDigest: read.snapshot.processedThroughDigest,
        // The physical size at publish time; a torn suffix makes it larger than the boundary.
        expectedFileSize: read.snapshot.revision?.size,
      });
      if (rows.unreadableOffsets.length > 0) {
        // Serving only the rows that happened to parse would silently under-report the filter.
        throw new UsageFilterIndexCorruptError();
      }
      if (offsets.length === 0) break;
    }
  } finally {
    read.close();
  }
  // Without a source filter the reported span covers the whole ledger, including rows this
  // filter never selected. A source filter derives its span from the rows that match it, so
  // only the unfiltered-source case needs the ledger-wide span restored.
  if (!filter.sourceFilter) {
    accumulator.noteLedgerSpan(read.snapshot.minTimestamp, read.snapshot.maxTimestamp);
  }
}

async function foldLedgerSuffix(
  accumulator: UsageSummaryAccumulator,
  from: { bytes: number; digest: string; identityKey: string; validateWhenEmpty?: boolean },
): Promise<Awaited<ReturnType<typeof scanUsageLedgerCooperatively>>> {
  const boundaryRevision = currentUsageLogRevision();
  if (from.bytes === (boundaryRevision?.size ?? 0)) {
    if (from.validateWhenEmpty) {
      await validateUsageLedgerBoundary({
        expectedIdentityKey: from.identityKey,
        expectedRevisionKey: usageLogRevisionKey(boundaryRevision),
        expectedProcessedThroughBytes: from.bytes,
        expectedProcessedThroughDigest: from.digest,
        expectedFileSize: boundaryRevision?.size,
      });
    }
    return {
      revision: boundaryRevision,
      parsedRows: 0,
      invalidRows: 0,
      oversizedRows: 0,
      tornSuffix: "none",
      bytesRead: 0,
      processedThroughBytes: from.bytes,
      processedThroughDigest: from.digest,
    };
  }
  // Every keyed read over one projection snapshot folds the same suffix; they share one pass.
  return scanUsageLedgerShared(entry => accumulator.add(entry), {
    startAtBytes: from.bytes,
    expectedIdentityKey: from.identityKey,
    expectedProcessedThroughDigest: from.digest,
  });
}

async function withFilterIndexRetry<T>(run: () => Promise<T>): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_FILTER_INDEX_ATTEMPTS; attempt += 1) {
    try {
      return await run();
    } catch (error) {
      lastError = error;
      if (error instanceof UsageFilterIndexCorruptError) {
        requestUsageFilterIndexRebuild();
        continue;
      }
      if (error instanceof UsageLedgerRebuildRequiredError) continue;
      if (error instanceof UsageAggregationInputsChangedError) continue;
      throw error;
    }
  }
  throw lastError ?? new Error("filtered usage aggregate did not settle");
}

function trimRetainedFilteredAggregates(): void {
  while (retainedFilteredAggregates.size > MAX_RETAINED_FILTERED_AGGREGATES) {
    const oldest = [...retainedFilteredAggregates]
      .filter(([, state]) => !pinnedAggregates.has(state))
      .sort(([, left], [, right]) => left.retainedAt - right.retainedAt)[0];
    if (!oldest) return;
    retainedFilteredAggregates.delete(oldest[0]);
  }
}

function publishFilteredAggregate(
  key: string,
  state: RetainedFilteredAggregate,
  update: UsageAggregateResult["update"],
  read: UsageFilterCandidateRead | null,
): UsageAggregateResult {
  retainedFilteredAggregates.set(key, state);
  trimRetainedFilteredAggregates();
  enforceAppOwnedMemoryBudget();
  return read
    ? { ...resultFrom(state, update), filterIndex: filterStats(read, update) }
    : resultFrom(state, update);
}

async function rebuildFilteredAggregate(
  key: string,
  filter: NormalizedUsageFilter,
  window?: UsageTimeWindow,
  overlayVersion: number = userCostOverlayVersion(),
  timeZone: string = currentTimeZone(),
): Promise<UsageAggregateResult> {
  const read = await readCandidates(filterQuery(filter, window));
  if (!read) {
    return rebuildFilteredAggregateStreaming(key, filter, window, overlayVersion, timeZone);
  }
  const accumulator = createUsageSummaryAccumulator({
    filter,
    mode: "row-unique",
    ...(window ? { window } : {}),
  });
  await accumulateCandidates(accumulator, read, filter);
  const scan = await foldLedgerSuffix(accumulator, {
    bytes: read.snapshot.indexedOffset,
    digest: read.snapshot.processedThroughDigest,
    identityKey: read.snapshot.identityKey,
    validateWhenEmpty: read.candidateRows === 0 || isPassiveRead(),
  });
  if (userCostOverlayVersion() !== overlayVersion || currentTimeZone() !== timeZone) {
    throw new UsageAggregationInputsChangedError();
  }
  const prefixState = filteredStateFrom(accumulator, read.snapshot, overlayVersion, timeZone);
  return publishFilteredAggregate(
    key,
    suffixStateFrom(prefixState, scan),
    "rebuild",
    read,
  );
}

async function rebuildFilteredAggregateStreaming(
  key: string,
  filter: NormalizedUsageFilter,
  window: UsageTimeWindow | undefined,
  overlayVersion: number,
  timeZone: string,
): Promise<UsageAggregateResult> {
  const accumulator = createUsageSummaryAccumulator({
    filter,
    mode: "row-unique",
    ...(window ? { window } : {}),
  });
  // Concurrent fallbacks (one per keyed Child while the projection is unusable) share one pass.
  const scan = await scanUsageLedgerShared(entry => accumulator.add(entry));
  if (userCostOverlayVersion() !== overlayVersion || currentTimeZone() !== timeZone) {
    throw new UsageAggregationInputsChangedError();
  }
  return publishFilteredAggregate(
    key,
    streamingStateFrom(accumulator, scan, overlayVersion, timeZone),
    "rebuild",
    null,
  );
}

async function appendFilteredAggregate(
  key: string,
  state: RetainedFilteredAggregate,
  filter: NormalizedUsageFilter,
  read: UsageFilterCandidateRead,
  overlayVersion: number,
  timeZone: string,
): Promise<UsageAggregateResult> {
  pinnedAggregates.add(state);
  try {
    if (retainedStateRequiresRebuild(state, currentUsageLogRevision())) {
      read.close();
      if (retainedFilteredAggregates.get(key) === state) retainedFilteredAggregates.delete(key);
      throw new UsageLedgerRebuildRequiredError("content_changed");
    }
    const candidate = state.accumulator.clone();
    await accumulateCandidates(candidate, read, filter);
    const scan = await foldLedgerSuffix(candidate, {
      bytes: read.snapshot.indexedOffset,
      digest: read.snapshot.processedThroughDigest,
      identityKey: read.snapshot.identityKey,
      validateWhenEmpty: read.candidateRows === 0 || isPassiveRead(),
    });
    if (userCostOverlayVersion() !== overlayVersion || currentTimeZone() !== timeZone) {
      throw new UsageAggregationInputsChangedError();
    }
    const prefixState = filteredStateFrom(candidate, read.snapshot, overlayVersion, timeZone);
    return publishFilteredAggregate(
      key,
      suffixStateFrom(prefixState, scan),
      "append",
      read,
    );
  } catch (error) {
    if (retainedFilteredAggregates.get(key) === state) retainedFilteredAggregates.delete(key);
    throw error;
  } finally {
    pinnedAggregates.delete(state);
    trimRetainedFilteredAggregates();
  }
}

async function appendFilteredAggregateStreaming(
  key: string,
  state: RetainedFilteredAggregate,
  filter: NormalizedUsageFilter,
  window: UsageTimeWindow | undefined,
  overlayVersion: number,
  timeZone: string,
): Promise<UsageAggregateResult> {
  pinnedAggregates.add(state);
  let rebuildAfterUnpin = false;
  try {
    const observed = currentUsageLogRevision();
    if (retainedStateRequiresRebuild(state, observed)) {
      if (retainedFilteredAggregates.get(key) === state) retainedFilteredAggregates.delete(key);
      rebuildAfterUnpin = true;
    } else if (usageLogRevisionKey(observed) === state.revisionKey) {
      state.retainedAt = Date.now();
      return resultFrom(state, "unchanged");
    } else {
      const candidate = state.accumulator.clone();
      const scan = await foldLedgerSuffix(candidate, {
        bytes: state.processedThroughBytes,
        digest: state.processedThroughDigest,
        identityKey: state.identityKey,
      });
      if (userCostOverlayVersion() !== overlayVersion || currentTimeZone() !== timeZone) {
        if (retainedFilteredAggregates.get(key) === state) retainedFilteredAggregates.delete(key);
        rebuildAfterUnpin = true;
      } else {
        return publishFilteredAggregate(
          key,
          suffixStateFrom({ ...state, accumulator: candidate }, scan),
          "append",
          null,
        );
      }
    }
  } catch (error) {
    if (retainedFilteredAggregates.get(key) === state) retainedFilteredAggregates.delete(key);
    if (error instanceof UsageLedgerRebuildRequiredError) rebuildAfterUnpin = true;
    else throw error;
  } finally {
    pinnedAggregates.delete(state);
    trimRetainedFilteredAggregates();
  }
  if (rebuildAfterUnpin) return rebuildFilteredAggregateStreaming(key, filter, window, userCostOverlayVersion(), currentTimeZone());
  throw new Error("filtered usage aggregate append did not settle");
}

/**
 * Serves the filtered report from the retained aggregate, appending new candidates or rebuilding
 * as needed; a candidate-page failure clears the retained state and retries the streaming scan.
 */
async function refreshFilteredAggregate(
  key: string,
  filter: NormalizedUsageFilter,
  window?: UsageTimeWindow,
): Promise<UsageAggregateResult> {
  try {
    return await withFilterIndexRetry(async () => {
      const overlayVersion = userCostOverlayVersion();
      const timeZone = currentTimeZone();
      const state = retainedFilteredAggregates.get(key);
      if (!state
        || state.shapeVersion !== USAGE_SUMMARY_SHAPE_VERSION
        || state.overlayVersion !== overlayVersion
        || state.timeZone !== timeZone
        || (state.indexGeneration === null && !isPassiveRead())) {
        return rebuildFilteredAggregate(key, filter, window, overlayVersion, timeZone);
      }
      const read = await readCandidates({
        ...filterQuery(filter, window),
        afterOffset: state.processedThroughBytes,
      });
      if (!read) {
        return appendFilteredAggregateStreaming(key, state, filter, window, overlayVersion, timeZone);
      }
      if (state.identityKey !== read.snapshot.identityKey) {
        read.close();
        retainedFilteredAggregates.delete(key);
        return rebuildFilteredAggregate(key, filter, window, overlayVersion, timeZone);
      }
      if (state.indexGeneration === read.snapshot.generation
        && state.processedThroughBytes === read.snapshot.indexedOffset
        && state.revisionKey === usageLogRevisionKey(read.snapshot.revision)
        && usageLogRevisionKey(currentUsageLogRevision()) === usageLogRevisionKey(read.snapshot.revision)) {
        try {
          await readUsageLedgerRowsAtOffsets({
            offsets: [],
            expectedIdentityKey: read.snapshot.identityKey,
            expectedRevisionKey: usageLogRevisionKey(read.snapshot.revision),
            expectedProcessedThroughBytes: read.snapshot.indexedOffset,
            expectedProcessedThroughDigest: read.snapshot.processedThroughDigest,
            expectedFileSize: read.snapshot.revision?.size,
          });
        } finally {
          read.close();
        }
        return publishFilteredAggregate(
          key,
          filteredStateFrom(state.accumulator, read.snapshot, overlayVersion, timeZone),
          "unchanged",
          read,
        );
      }
      if (read.snapshot.indexedOffset <= state.processedThroughBytes
        || state.indexGeneration !== read.snapshot.generation) {
        read.close();
        if (!isPassiveRead()) {
          retainedFilteredAggregates.delete(key);
          return rebuildFilteredAggregate(key, filter, window, overlayVersion, timeZone);
        }
        return appendFilteredAggregateStreaming(key, state, filter, window, overlayVersion, timeZone);
      }
      return appendFilteredAggregate(key, state, filter, read, overlayVersion, timeZone);
    });
  } catch (error) {
    if (error instanceof UsageFilterIndexPageError) {
      // A page failed after its reader was handed out: the index cannot serve this query,
      // so answer from the authoritative ledger scan instead of failing the request.
      retainedFilteredAggregates.delete(key);
      return withFilterIndexRetry(() =>
        rebuildFilteredAggregateStreaming(key, filter, window, userCostOverlayVersion(), currentTimeZone()),
      );
    }
    throw error;
  }
}

function jevStatsResultFrom(
  state: RetainedJevStatsAggregate,
  update: JevStatsAggregateResult["update"],
): JevStatsAggregateResult {
  return {
    accumulator: state.accumulator,
    usageIncomplete: state.usageIncomplete,
    revision: state.revision,
    processedThroughBytes: state.processedThroughBytes,
    update,
  };
}

function trimRetainedJevStatsAggregates(): void {
  while (retainedJevStatsAggregates.size > MAX_RETAINED_JEV_STATS_AGGREGATES) {
    const oldest = [...retainedJevStatsAggregates]
      .filter(([, state]) => !pinnedAggregates.has(state))
      .sort(([, left], [, right]) => left.retainedAt - right.retainedAt)[0];
    if (!oldest) return;
    retainedJevStatsAggregates.delete(oldest[0]);
  }
}

function publishJevStatsAggregate(
  key: string,
  state: RetainedJevStatsAggregate,
  update: JevStatsAggregateResult["update"],
): JevStatsAggregateResult {
  retainedJevStatsAggregates.set(key, state);
  trimRetainedJevStatsAggregates();
  enforceAppOwnedMemoryBudget();
  return jevStatsResultFrom(state, update);
}

function retainedJevStatsState(
  accumulator: JevStatsAccumulator,
  scan: Awaited<ReturnType<typeof scanUsageLedgerCooperatively>>,
  priorIncomplete = false,
): RetainedJevStatsAggregate {
  return {
    accumulator,
    usageIncomplete: priorIncomplete || scan.oversizedRows > 0,
    revision: scan.revision,
    identityKey: usageLogIdentityKey(scan.revision),
    revisionKey: usageLogRevisionKey(scan.revision),
    processedThroughBytes: scan.processedThroughBytes,
    processedThroughDigest: scan.processedThroughDigest,
    retainedAt: Date.now(),
  };
}

async function rebuildJevStatsAggregate(
  key: string,
  comboId: string | null,
  since: number | null,
): Promise<JevStatsAggregateResult> {
  let lastError: unknown;
  for (let attempt = 0; attempt < MAX_REBUILD_ATTEMPTS; attempt += 1) {
    // A rebuild-required result means the opened ledger changed underneath the
    // scan. Start from a fresh accumulator so no partially observed row can be
    // returned or retained.
    const accumulator = createJevStatsAccumulator({ comboId, since });
    try {
      const scan = await scanUsageLedgerCooperatively({ onEntry: entry => accumulator.add(entry) });
      return publishJevStatsAggregate(key, retainedJevStatsState(accumulator, scan), "rebuild");
    } catch (error) {
      lastError = error;
      if (!(error instanceof UsageLedgerRebuildRequiredError) || attempt + 1 >= MAX_REBUILD_ATTEMPTS) {
        throw error;
      }
    }
  }
  throw lastError ?? new Error("JEV stats aggregate rebuild did not settle");
}

function jevStatsRequiresRebuild(
  state: RetainedJevStatsAggregate,
  observed: UsageLogRevision | null,
): boolean {
  if (state.identityKey !== usageLogIdentityKey(observed)) return true;
  if (!state.revision || !observed) return state.revision !== observed;
  if (observed.size < state.revision.size) return true;
  return observed.size === state.revision.size && usageLogRevisionKey(observed) !== state.revisionKey;
}

async function appendJevStatsAggregate(
  key: string,
  state: RetainedJevStatsAggregate,
  comboId: string | null,
  since: number | null,
): Promise<JevStatsAggregateResult> {
  pinnedAggregates.add(state);
  let rebuildAfterUnpin = false;
  try {
    const candidate = state.accumulator.clone();
    const scan = await scanUsageLedgerCooperatively({
      startAtBytes: state.processedThroughBytes,
      expectedIdentityKey: state.identityKey,
      expectedProcessedThroughDigest: state.processedThroughDigest,
      onEntry: entry => candidate.add(entry),
    });
    const next = retainedJevStatsState(candidate, scan, state.usageIncomplete);
    return publishJevStatsAggregate(key, next, "append");
  } catch (error) {
    if (retainedJevStatsAggregates.get(key) === state) retainedJevStatsAggregates.delete(key);
    if (error instanceof UsageLedgerRebuildRequiredError) rebuildAfterUnpin = true;
    else throw error;
  } finally {
    pinnedAggregates.delete(state);
    trimRetainedJevStatsAggregates();
  }
  if (rebuildAfterUnpin) return rebuildJevStatsAggregate(key, comboId, since);
  throw new Error("JEV stats aggregate append did not settle");
}

async function refreshJevStatsAggregate(
  key: string,
  comboId: string | null,
  since: number | null,
): Promise<JevStatsAggregateResult> {
  const state = retainedJevStatsAggregates.get(key);
  if (!state) return rebuildJevStatsAggregate(key, comboId, since);
  const observed = currentUsageLogRevision();
  if (jevStatsRequiresRebuild(state, observed)) {
    retainedJevStatsAggregates.delete(key);
    return rebuildJevStatsAggregate(key, comboId, since);
  }
  if (state.revisionKey === usageLogRevisionKey(observed)) {
    state.retainedAt = Date.now();
    return jevStatsResultFrom(state, "unchanged");
  }
  return appendJevStatsAggregate(key, state, comboId, since);
}

/**
 * Return one checkpointed JEV projection for a combo and fixed calendar range.
 * Concurrent readers share a flight; later polls scan only a verified append
 * suffix, and unchanged ledgers perform no file read.
 */
export async function getJevStatsAggregate(options: {
  comboId?: string | null;
  since?: number | null;
} = {}): Promise<JevStatsAggregateResult> {
  const comboId = options.comboId ?? null;
  const since = options.since ?? null;
  const key = JSON.stringify([comboId, since]);
  const existing = jevStatsFlights.get(key);
  if (existing) return existing;
  if (jevStatsFlights.size >= MAX_CONCURRENT_JEV_STATS_AGGREGATES) {
    throw new Error("too many concurrent JEV stats aggregates");
  }
  const flight = refreshJevStatsAggregate(key, comboId, since);
  jevStatsFlights.set(key, flight);
  try {
    return await flight;
  } finally {
    if (jevStatsFlights.get(key) === flight) jevStatsFlights.delete(key);
  }
}

export function usageAggregateRetainedStats(): UsageAggregateRetainedStats {
  const states = [
    ...(retainedAggregate ? [retainedAggregate] : []),
    ...retainedFilteredAggregates.values(),
    ...retainedJevStatsAggregates.values(),
  ];
  if (states.length === 0) {
    return { count: 0, bytes: 0, evictableBytes: 0, pinnedBytes: 0, oldestAt: null };
  }
  let bytes = 0;
  let evictableBytes = 0;
  let pinnedBytes = 0;
  let oldestAt: number | null = null;
  for (const state of states) {
    const stateBytes = state.accumulator.estimatedBytes;
    bytes += stateBytes;
    if (pinnedAggregates.has(state)) pinnedBytes += stateBytes;
    else {
      evictableBytes += stateBytes;
      oldestAt = oldestAt === null ? state.retainedAt : Math.min(oldestAt, state.retainedAt);
    }
  }
  return {
    count: states.length,
    bytes,
    evictableBytes,
    pinnedBytes,
    oldestAt,
  };
}

export function discardRetainedUsageAggregate(): number {
  const candidates: Array<{
    kind: "base" | "filtered" | "jev";
    key: string | null;
    state: RetainedAggregateState;
  }> = [
    ...(retainedAggregate && !pinnedAggregates.has(retainedAggregate)
      ? [{ kind: "base" as const, key: null, state: retainedAggregate }]
      : []),
    ...[...retainedFilteredAggregates]
      .filter(([, state]) => !pinnedAggregates.has(state))
      .map(([key, state]) => ({ kind: "filtered" as const, key, state })),
    ...[...retainedJevStatsAggregates]
      .filter(([, state]) => !pinnedAggregates.has(state))
      .map(([key, state]) => ({ kind: "jev" as const, key, state })),
  ];
  const oldest = candidates.sort((left, right) => left.state.retainedAt - right.state.retainedAt)[0];
  if (!oldest) return 0;
  const released = oldest.state.accumulator.estimatedBytes;
  if (oldest.kind === "base") retainedAggregate = null;
  else if (oldest.kind === "filtered") retainedFilteredAggregates.delete(oldest.key!);
  else retainedJevStatsAggregates.delete(oldest.key!);
  return released;
}

/** `restart` also forgets that this home's saved totals were tried, as a new process would. */
export function resetUsageAggregateCacheForTests(options: { restart?: boolean } = {}): void {
  if (options.restart) restoreTriedFor = sweptHome = null;
  retainedAggregate = null;
  pinnedAggregates.clear();
  baseFlight = null;
  filteredFlights.clear();
  for (const waiter of filteredWaiters) waiter.finish();
  retainedFilteredAggregates.clear();
  jevStatsFlights.clear();
  retainedJevStatsAggregates.clear();
  resetUsageFilterIndexForTests();
}
