/**
 * Fold helpers for the usage summary accumulator.
 *
 * The streaming class stays in summary-accumulator.ts and re-exports the public pieces.
 */
import { baseProviderLabel } from "../providers/label";
import { canonicalAntigravityUsageModel } from "../providers/antigravity-models";
import { usageDisplayTotalTokens } from "./totals";
import { foldUsageAppRows, MAX_PARTITION_APP_KEYS, usageAppIdentity, usageAppKey } from "./app-breakdown";
import { isLegacyCodexUsage, matchesUsageSource, type UsageSourceFilter } from "./source-filter";
import { UsageTimeWindow } from "./time-range";
import { isUnresolvedRequestedModel } from "./model-identity";
import { cacheObservationFromUsage, cacheTokensFromUsage } from "./cache-provenance";
import { isCodexUsageAccountLogLabel, type CacheTelemetryProvenance, type PersistedUsageEntry, type UsageStatus } from "./log";
import { addEstimatedCost, calculateCacheHitRate, computeEntryCost, spentNothing } from "./entry-cost";
import { type AttemptCostEstimate, type CostEstimate, isMeasuredStatus, tokensPerSecond } from "./cost";
import type { UsageRange, UsageSurface, UsageSummaryTotals, UsageDay, UsageDayModel, UsageModel, UsageProvider, UsageAccount, UsageSummary, UsageFilterEcho } from "./summary";
import { customWindowDates, dayCountForAllRange, localDateKey, rangeWindow, startOfLocalDay } from "./summary-window";
export const MAX_USAGE_MODEL_BREAKDOWN_ROWS = 256;

export function blankTotals(): UsageSummaryTotals {
  return {
    requests: 0,
    attemptCount: 0,
    measuredRequests: 0,
    reportedRequests: 0,
    unreportedRequests: 0,
    unsupportedRequests: 0,
    estimatedRequests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0,
    coverageRatio: 0,
    estimatedCostUsd: 0,
    pricedRequests: 0,
    unpricedRequests: 0,
    unmeteredRequests: 0,
    sends: 0,
    settledSends: 0,
    unresolvedSends: 0,
    spendRequests: 0,
    cacheObservedInputTokens: 0,
    cacheObservedRequests: 0,
    cacheSynthesizedRequests: 0,
    cacheUnknownRequests: 0,
  };
}

export interface UsageAttribution {
  requestId: string;
  provider: string;
  model: string;
  resolvedModel?: string;
  hasUnresolvedRequestedModel?: true;
  accountLogLabel?: string;
  usageStatus: UsageStatus;
  usage?: PersistedUsageEntry["usage"];
  totalTokens?: number;
  /** Wall-clock duration of the attempt, or of the row when it has no attempts. */
  durationMs?: number;
  /** Attempt provenance when the row has one, else the entry's; never assumed observed. */
  cacheProvenance?: CacheTelemetryProvenance;
}


/**
 * Usage row identity for model breakdowns.
 * Google Antigravity collapses wire/compat/suffix ids to picker/call base models so
 * historical effort-variant logs merge with current base-model invocations.
 */
export function usageModelIdentity(
  provider: string,
  model: string,
  resolvedModel?: string,
): { model: string; resolvedModel?: string } {
  if (baseProviderLabel(provider) !== "google-antigravity") {
    return resolvedModel ? { model, resolvedModel } : { model };
  }
  const fromModel = canonicalAntigravityUsageModel(model);
  const fromResolved = resolvedModel
    ? canonicalAntigravityUsageModel(resolvedModel)
    : undefined;
  // Prefer an explicit base mapping from model; if model is unknown but resolved maps
  // to a known base, use that (covers base call + upstream wire resolvedModel pairs).
  const canonical = fromModel !== model
    ? fromModel
    : (fromResolved && fromResolved !== resolvedModel ? fromResolved : fromModel);
  return { model: canonical };
}

export function usageModelKey(providerKey: string, model: string): string {
  return `${providerKey}\0${model}`;
}

export function usageAttributions(entry: PersistedUsageEntry): UsageAttribution[] {
  if (!entry.attempts?.length) {
    return [{
      requestId: entry.requestId,
      provider: entry.provider,
      ...usageModelIdentity(entry.provider, entry.model, entry.resolvedModel),
      ...(isUnresolvedRequestedModel(entry, entry) ? { hasUnresolvedRequestedModel: true as const } : {}),
      ...(entry.accountLogLabel ? { accountLogLabel: entry.accountLogLabel } : {}),
      usageStatus: entry.usageStatus,
      ...(entry.usage ? { usage: entry.usage } : {}),
      ...(entry.totalTokens !== undefined ? { totalTokens: entry.totalTokens } : {}),
      durationMs: entry.durationMs,
      ...(entry.cacheProvenance ? { cacheProvenance: entry.cacheProvenance } : {}),
    }];
  }
  return entry.attempts.map(attempt => {
    // An attempt's own provenance wins; the row's is the fallback for a child written before
    // attempt-level provenance existed. A child carrying no cache fields still resolves to
    // unknown in cacheObservationFromUsage, so it cannot inherit a sibling's observation.
    const cacheProvenance = attempt.cacheProvenance ?? entry.cacheProvenance;
    return {
      requestId: entry.requestId,
      provider: attempt.provider,
      ...usageModelIdentity(attempt.provider, attempt.model),
      ...(isUnresolvedRequestedModel(entry, attempt) ? { hasUnresolvedRequestedModel: true as const } : {}),
      ...(attempt.accountLogLabel ? { accountLogLabel: attempt.accountLogLabel } : {}),
      usageStatus: attempt.usageStatus,
      ...(attempt.usage ? { usage: attempt.usage } : {}),
      ...(attempt.totalTokens !== undefined ? { totalTokens: attempt.totalTokens } : {}),
      durationMs: attempt.durationMs,
      ...(cacheProvenance ? { cacheProvenance } : {}),
    };
  });
}

export function projectedComboUsage(
  attempts: readonly NonNullable<PersistedUsageEntry["attempts"]>[number][],
): { usage?: PersistedUsageEntry["usage"]; totalTokens?: number } {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheReadInputTokens = 0;
  let cacheCreationInputTokens = 0;
  let cacheCreation1hInputTokens = 0;
  let hasCacheWrite1h = false;
  let reasoningOutputTokens = 0;
  let hasUsage = false;
  let hasCacheTelemetry = false;
  let hasReasoningTelemetry = false;
  let totalTokens = 0;
  let hasTotalTokens = false;
  let estimated = false;

  for (const attempt of attempts) {
    if (attempt.usage) {
      hasUsage = true;
      inputTokens += attempt.usage.inputTokens;
      outputTokens += attempt.usage.outputTokens;
      const cache = cacheTokensFromUsage(attempt.usage);
      if (cache.hasCacheTelemetry) hasCacheTelemetry = true;
      if (typeof cache.read === "number") {
        cachedInputTokens += cache.read;
        cacheReadInputTokens += cache.read;
      }
      if (typeof cache.creation === "number") cacheCreationInputTokens += cache.creation;
      if (typeof attempt.usage.cacheCreation1hInputTokens === "number") {
        hasCacheWrite1h = true;
        cacheCreation1hInputTokens += attempt.usage.cacheCreation1hInputTokens;
      }
      if (typeof attempt.usage.reasoningOutputTokens === "number") {
        hasReasoningTelemetry = true;
        reasoningOutputTokens += attempt.usage.reasoningOutputTokens;
      }
      if (attempt.usage.estimated === true) estimated = true;
    }
    const attemptTotal = usageDisplayTotalTokens(attempt.usage, attempt.totalTokens);
    if (attemptTotal !== undefined) {
      hasTotalTokens = true;
      totalTokens += attemptTotal;
    }
  }

  if (!hasUsage && !hasTotalTokens) return {};
  const usage = hasUsage
    ? {
      inputTokens,
      outputTokens,
      ...(hasCacheTelemetry ? { cachedInputTokens, cacheReadInputTokens, cacheCreationInputTokens } : {}),
      ...(hasCacheWrite1h ? { cacheCreation1hInputTokens } : {}),
      ...(hasReasoningTelemetry ? { reasoningOutputTokens } : {}),
      ...(estimated ? { estimated: true } : {}),
    }
    : undefined;
  return {
    ...(usage ? { usage } : {}),
    ...(hasTotalTokens ? { totalTokens } : {}),
  };
}

export function bumpStatus(totals: UsageSummaryTotals, status: UsageStatus): void {
  totals.requests += 1;
  if (isMeasuredStatus(status)) totals.measuredRequests += 1;
  if (status === "reported") totals.reportedRequests += 1;
  else if (status === "unreported") totals.unreportedRequests += 1;
  else if (status === "unsupported") totals.unsupportedRequests += 1;
  else if (status === "estimated") totals.estimatedRequests += 1;
}

export function addTokens(
  totals: UsageSummaryTotals,
  entry: Pick<PersistedUsageEntry, "usage" | "totalTokens">,
  displayTotal: number | undefined,
): void {
  if (displayTotal !== undefined) totals.totalTokens += displayTotal;
  if (!entry.usage) return;
  totals.inputTokens += entry.usage.inputTokens;
  totals.outputTokens += entry.usage.outputTokens;
  const { read, creation } = cacheTokensFromUsage(entry.usage);
  if (typeof read === "number") {
    totals.cachedInputTokens += read;
    totals.cacheReadInputTokens += read;
  }
  if (typeof creation === "number") totals.cacheCreationInputTokens += creation;
  if (typeof entry.usage.reasoningOutputTokens === "number") totals.reasoningOutputTokens += entry.usage.reasoningOutputTokens;
}

/**
 * Fold one row's send accounting into the window totals.
 *
 * The row already aggregated its attempts and combo children, so this is a sum over logical
 * requests. Rows written before the spend record existed contribute nothing rather than a zero:
 * a request whose sends were never counted is not a request that sent nothing.
 */
export function addSpendTotals(
  totals: UsageSummaryTotals,
  entry: Pick<PersistedUsageEntry, "spend">,
): void {
  const spend = entry.spend;
  if (!spend) return;
  totals.sends = (totals.sends ?? 0) + spend.sends;
  totals.settledSends = (totals.settledSends ?? 0) + spend.settled;
  totals.unresolvedSends = (totals.unresolvedSends ?? 0) + spend.unresolved;
  totals.spendRequests = (totals.spendRequests ?? 0) + 1;
}

/** Keep the three cache provenances countable, and let only observed input tokens be averaged. */
export function addCacheProvenanceTotals(
  totals: UsageSummaryTotals,
  entry: Pick<PersistedUsageEntry, "usage" | "cacheProvenance">,
): void {
  const { provenance } = cacheObservationFromUsage(entry.usage, entry.cacheProvenance);
  if (provenance === "observed") {
    totals.cacheObservedRequests = (totals.cacheObservedRequests ?? 0) + 1;
    totals.cacheObservedInputTokens = (totals.cacheObservedInputTokens ?? 0) + (entry.usage?.inputTokens ?? 0);
    return;
  }
  if (provenance === "synthesized") {
    totals.cacheSynthesizedRequests = (totals.cacheSynthesizedRequests ?? 0) + 1;
    return;
  }
  totals.cacheUnknownRequests = (totals.cacheUnknownRequests ?? 0) + 1;
}

export function finalizeCoverage(totals: UsageSummaryTotals): void {
  totals.coverageRatio = totals.requests === 0 ? 0 : totals.measuredRequests / totals.requests;
}

/**
 * Aggregate output throughput inputs (#6309) into the window totals. A measured attempt
 * contributes its output tokens and duration only when both are positive, so a zero-token
 * or zero-duration row cannot deflate or inflate the rate. Without attempts, the row-level
 * usage and duration describe the request directly.
 */
export function addThroughputTotals(totals: UsageSummaryTotals, entry: PersistedUsageEntry): void {
  const samples = entry.attempts?.length
    ? entry.attempts
    : [{ usage: entry.usage, durationMs: entry.durationMs }];
  for (const sample of samples) {
    if (!sample.usage || tokensPerSecond(sample.usage.outputTokens, sample.durationMs) === null) continue;
    totals.throughputOutputTokens = (totals.throughputOutputTokens ?? 0) + sample.usage.outputTokens;
    totals.throughputDurationMs = (totals.throughputDurationMs ?? 0) + sample.durationMs;
    totals.throughputSamples = (totals.throughputSamples ?? 0) + 1;
  }
}

/** Fold the raw throughput sums into the rate the dashboard and API expose. */
export function finalizeThroughput(totals: UsageSummaryTotals): void {
  if ((totals.throughputDurationMs ?? 0) <= 0) return;
  totals.throughputTokensPerSec = tokensPerSecond(totals.throughputOutputTokens ?? 0, totals.throughputDurationMs!) ?? undefined;
}

export const REQUEST_REPORTED = 1 << 0;
export const REQUEST_ESTIMATED = 1 << 1;
export const REQUEST_UNREPORTED = 1 << 2;
export const REQUEST_UNSUPPORTED = 1 << 3;
export const REQUEST_PRICED = 1 << 4;
export const REQUEST_UNPRICED = 1 << 5;
export const REQUEST_MEASURED = 1 << 6;
export const REQUEST_STATUS_MASK = REQUEST_REPORTED | REQUEST_ESTIMATED | REQUEST_UNREPORTED | REQUEST_UNSUPPORTED;

export type UsagePartitionSurface = Exclude<UsageSurface, "all"> | "other";
export type UsageAccumulatorMode = "exact" | "row-unique";

export interface UsageRequestCounts {
  requests: number;
  measuredRequests: number;
  reportedRequests: number;
  estimatedRequests: number;
  pricedRequests: number;
  unpricedRequests: number;
}

export interface UsageModelOverlap {
  models: ReadonlyArray<readonly [modelKey: string, requestFacts: number]>;
  count: number;
}

export interface UsageModelAccumulator {
  provider: string;
  model: string;
  resolvedModel?: string;
  hasUnresolvedRequestedModel?: true;
  firstSeen: number;
  attemptCount: number;
  dayTotalTokens: number;
  dayMeasuredAttempts: number;
  dayMeasuredTotalTokens: number;
  summaryTotalTokens: number;
  summaryMeasuredAttempts: number;
  summaryMeasuredTotalTokens: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  cacheObserved: boolean;
  /** Input tokens from attributions with OBSERVED cache detail; the hit-rate denominator. */
  cacheObservedInputTokens: number;
  throughputOutputTokens: number;
  throughputDurationMs: number;
  throughputSamples: number;
  estimatedCostUsd?: number;
  requestCounts: UsageRequestCounts;
  requestFacts?: Map<number, number>;
}

export interface UsageAccountAccumulator {
  accountLogLabel: string;
  ambiguous: boolean;
  firstSeen: number;
  requests: number;
  requestIds?: Set<number>;
  attemptCount: number;
  measuredAttempts: number;
  reportedAttempts: number;
  estimatedAttempts: number;
  unmeteredAttempts: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  estimatedCostUsd?: number;
  pricedAttempts: number;
  unpricedAttempts: number;
}

export interface UsagePartition {
  date: string;
  dayStart: number;
  surface: UsagePartitionSurface;
  oldestTimestamp: number | null;
  legacyUnclassifiedRequests: number;
  totals: UsageSummaryTotals;
  /** Keyed by `usageAppKey`: the closed category plus its name or legacy wire. */
  apps: Map<string, UsageSummaryTotals>;
  models: Map<string, UsageModelAccumulator>;
  providers?: Map<string, UsageModelAccumulator>;
  accounts: Map<string, UsageAccountAccumulator>;
  modelOverlaps: Map<string, UsageModelOverlap>;
}

export interface UsageDayAccumulator {
  totals: UsageSummaryTotals;
  models: Map<string, UsageModelAccumulator>;
  modelOverlaps: UsageModelOverlap[];
}

export interface NormalizedUsageFilter {
  provider: string | null;
  model: string | null;
  apiKeyId: string | null;
  sourceFilter?: UsageSourceFilter;
  configuredApiKeyIds?: readonly string[];
  configuredApiKeyIdSet?: ReadonlySet<string>;
}

export interface UsageSummaryAccumulator {
  add(entry: PersistedUsageEntry): void;
  /** Return a mutation-independent snapshot that may continue accepting rows. */
  clone(): UsageSummaryAccumulator;
  /**
   * Widen the reported ledger span with rows this accumulator was never fed.
   *
   * A filtered query backed by a candidate index only reads the rows that match, so the span
   * it would derive from those rows is narrower than the ledger it describes.
   */
  noteLedgerSpan(start: number | null, end: number | null): void;
  summarize(
    range: UsageRange,
    now: number,
    surface?: UsageSurface,
  ): UsageSummary & { filter?: UsageFilterEcho };
  readonly snapshotWindow: { start: number | null; end: number | null };
  /** Conservative O(1) retained-state estimate; excludes scan and summarize temporaries. */
  readonly estimatedBytes: number;
}

export function requestStatusFact(status: UsageStatus): number {
  if (status === "reported") return REQUEST_REPORTED;
  if (status === "estimated") return REQUEST_ESTIMATED;
  if (status === "unsupported") return REQUEST_UNSUPPORTED;
  return REQUEST_UNREPORTED;
}

export function statusFromRequestFacts(facts: number): UsageStatus {
  const statuses = facts & REQUEST_STATUS_MASK;
  if (statuses === REQUEST_UNSUPPORTED) return "unsupported";
  if ((statuses & (REQUEST_UNREPORTED | REQUEST_UNSUPPORTED)) !== 0) return "unreported";
  if ((statuses & REQUEST_ESTIMATED) !== 0) return "estimated";
  return (statuses & REQUEST_REPORTED) !== 0 ? "reported" : "unreported";
}

/** A usage-less local or unsent attempt cannot make a request's usage unknown. */
export function attemptStatusFact(attempt: NonNullable<PersistedUsageEntry["attempts"]>[number]): number {
  return attempt.usage || (attempt.sendCount !== 0 && attempt.locallyAnswered !== true)
    ? requestStatusFact(attempt.usageStatus) : 0;
}

export function blankRequestCounts(): UsageRequestCounts {
  return {
    requests: 0,
    measuredRequests: 0,
    reportedRequests: 0,
    estimatedRequests: 0,
    pricedRequests: 0,
    unpricedRequests: 0,
  };
}

export function bumpRequestCounts(counts: UsageRequestCounts, facts: number, amount = 1): void {
  counts.requests += amount;
  const status = statusFromRequestFacts(facts);
  if ((facts & REQUEST_MEASURED) !== 0) counts.measuredRequests += amount;
  if (status === "reported") counts.reportedRequests += amount;
  else if (status === "estimated") counts.estimatedRequests += amount;
  // Unpriced dominates: one unpriceable part makes the request's cost unknown, and counting it
  // on both sides overstated price coverage.
  if ((facts & REQUEST_PRICED) !== 0 && (facts & REQUEST_UNPRICED) === 0) counts.pricedRequests += amount;
  else counts.unpricedRequests += amount;
}

export function mergeRequestCounts(target: UsageRequestCounts, source: UsageRequestCounts): void {
  target.requests += source.requests;
  target.measuredRequests += source.measuredRequests;
  target.reportedRequests += source.reportedRequests;
  target.estimatedRequests += source.estimatedRequests;
  target.pricedRequests += source.pricedRequests;
  target.unpricedRequests += source.unpricedRequests;
}

export function mergeRequestFacts(target: Map<number, number>, source: Map<number, number>): void {
  for (const [requestId, facts] of source) {
    target.set(requestId, (target.get(requestId) ?? 0) | facts);
  }
}

export function requestCountsFor(model: UsageModelAccumulator): UsageRequestCounts {
  if (!model.requestFacts) return model.requestCounts;
  const counts = blankRequestCounts();
  for (const facts of model.requestFacts.values()) bumpRequestCounts(counts, facts);
  return counts;
}

export function mergeTotals(target: UsageSummaryTotals, source: UsageSummaryTotals): void {
  target.requests += source.requests;
  target.attemptCount += source.attemptCount;
  target.measuredRequests += source.measuredRequests;
  target.reportedRequests += source.reportedRequests;
  target.unreportedRequests += source.unreportedRequests;
  target.unsupportedRequests += source.unsupportedRequests;
  target.estimatedRequests += source.estimatedRequests;
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.cachedInputTokens += source.cachedInputTokens;
  target.cacheReadInputTokens += source.cacheReadInputTokens;
  target.cacheCreationInputTokens += source.cacheCreationInputTokens;
  target.reasoningOutputTokens += source.reasoningOutputTokens;
  target.totalTokens += source.totalTokens;
  target.estimatedCostUsd += source.estimatedCostUsd;
  target.pricedRequests += source.pricedRequests;
  target.unpricedRequests += source.unpricedRequests;
  target.unmeteredRequests += source.unmeteredRequests;
  target.sends = mergeOptionalTotal(target.sends, source.sends);
  target.settledSends = mergeOptionalTotal(target.settledSends, source.settledSends);
  target.unresolvedSends = mergeOptionalTotal(target.unresolvedSends, source.unresolvedSends);
  target.spendRequests = mergeOptionalTotal(target.spendRequests, source.spendRequests);
  target.cacheObservedInputTokens = mergeOptionalTotal(target.cacheObservedInputTokens, source.cacheObservedInputTokens);
  target.cacheObservedRequests = mergeOptionalTotal(target.cacheObservedRequests, source.cacheObservedRequests);
  target.cacheSynthesizedRequests = mergeOptionalTotal(target.cacheSynthesizedRequests, source.cacheSynthesizedRequests);
  target.cacheUnknownRequests = mergeOptionalTotal(target.cacheUnknownRequests, source.cacheUnknownRequests);
  target.throughputOutputTokens = mergeOptionalTotal(target.throughputOutputTokens, source.throughputOutputTokens);
  target.throughputDurationMs = mergeOptionalTotal(target.throughputDurationMs, source.throughputDurationMs);
  target.throughputSamples = mergeOptionalTotal(target.throughputSamples, source.throughputSamples);
}

/** Sum an optional total. Absent on one side means "not computed there", so it contributes nothing. */
export function mergeOptionalTotal(target: number | undefined, source: number | undefined): number | undefined {
  if (target === undefined && source === undefined) return undefined;
  return (target ?? 0) + (source ?? 0);
}

export function blankModelAccumulator(
  provider: string,
  model: string,
  resolvedModel: string | undefined,
  firstSeen: number,
  mode: UsageAccumulatorMode,
): UsageModelAccumulator {
  return {
    provider,
    model,
    ...(resolvedModel ? { resolvedModel } : {}),
    firstSeen,
    attemptCount: 0,
    dayTotalTokens: 0,
    dayMeasuredAttempts: 0,
    dayMeasuredTotalTokens: 0,
    summaryTotalTokens: 0,
    summaryMeasuredAttempts: 0,
    summaryMeasuredTotalTokens: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadInputTokens: 0,
    cacheCreationInputTokens: 0,
    cacheObserved: false,
    cacheObservedInputTokens: 0,
    throughputOutputTokens: 0,
    throughputDurationMs: 0,
    throughputSamples: 0,
    requestCounts: blankRequestCounts(),
    ...(mode === "exact" ? { requestFacts: new Map() } : {}),
  };
}

export function cloneModelAccumulator(source: UsageModelAccumulator): UsageModelAccumulator {
  return {
    ...source,
    requestCounts: { ...source.requestCounts },
    ...(source.requestFacts ? { requestFacts: new Map(source.requestFacts) } : {}),
  };
}

export function mergeModelAccumulator(target: UsageModelAccumulator, source: UsageModelAccumulator): void {
  if (source.hasUnresolvedRequestedModel) target.hasUnresolvedRequestedModel = true;
  if (source.firstSeen < target.firstSeen) {
    target.firstSeen = source.firstSeen;
    target.resolvedModel = source.resolvedModel;
  }
  target.attemptCount += source.attemptCount;
  target.dayTotalTokens += source.dayTotalTokens;
  target.dayMeasuredAttempts += source.dayMeasuredAttempts;
  target.dayMeasuredTotalTokens += source.dayMeasuredTotalTokens;
  target.summaryTotalTokens += source.summaryTotalTokens;
  target.summaryMeasuredAttempts += source.summaryMeasuredAttempts;
  target.summaryMeasuredTotalTokens += source.summaryMeasuredTotalTokens;
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.cacheReadInputTokens += source.cacheReadInputTokens;
  target.cacheCreationInputTokens += source.cacheCreationInputTokens;
  target.cacheObserved ||= source.cacheObserved;
  target.cacheObservedInputTokens += source.cacheObservedInputTokens;
  target.throughputOutputTokens += source.throughputOutputTokens;
  target.throughputDurationMs += source.throughputDurationMs;
  target.throughputSamples += source.throughputSamples;
  if (source.estimatedCostUsd !== undefined) {
    target.estimatedCostUsd = (target.estimatedCostUsd ?? 0) + source.estimatedCostUsd;
  }
  if (target.requestFacts && source.requestFacts) mergeRequestFacts(target.requestFacts, source.requestFacts);
  else mergeRequestCounts(target.requestCounts, source.requestCounts);
}

export function mergeModelMaps(
  target: Map<string, UsageModelAccumulator>,
  source: Map<string, UsageModelAccumulator>,
): void {
  for (const [key, model] of source) {
    const current = target.get(key);
    if (current) mergeModelAccumulator(current, model);
    else target.set(key, cloneModelAccumulator(model));
  }
}

export function cloneAccountAccumulator(source: UsageAccountAccumulator): UsageAccountAccumulator {
  return {
    ...source,
    ...(source.requestIds ? { requestIds: new Set(source.requestIds) } : {}),
  };
}

export function mergeAccountAccumulator(target: UsageAccountAccumulator, source: UsageAccountAccumulator): void {
  target.firstSeen = Math.min(target.firstSeen, source.firstSeen);
  if (target.requestIds && source.requestIds) {
    for (const requestId of source.requestIds) target.requestIds.add(requestId);
  } else {
    target.requests += source.requests;
  }
  target.attemptCount += source.attemptCount;
  target.measuredAttempts += source.measuredAttempts;
  target.reportedAttempts += source.reportedAttempts;
  target.estimatedAttempts += source.estimatedAttempts;
  target.unmeteredAttempts += source.unmeteredAttempts;
  target.inputTokens += source.inputTokens;
  target.outputTokens += source.outputTokens;
  target.cacheReadInputTokens += source.cacheReadInputTokens;
  target.cacheCreationInputTokens += source.cacheCreationInputTokens;
  target.reasoningOutputTokens += source.reasoningOutputTokens;
  target.totalTokens += source.totalTokens;
  if (source.estimatedCostUsd !== undefined) {
    target.estimatedCostUsd = (target.estimatedCostUsd ?? 0) + source.estimatedCostUsd;
  }
  target.pricedAttempts += source.pricedAttempts;
  target.unpricedAttempts += source.unpricedAttempts;
}

export function usagePartitionSurface(entry: PersistedUsageEntry): UsagePartitionSurface {
  if (entry.surface === undefined) return "codex";
  if (entry.surface === "claude" || entry.surface === "claude-desktop") return "claude";
  if (entry.surface === "grok") return "grok";
  return "other";
}

export function usageSurfaceMatches(partition: UsagePartitionSurface, surface: UsageSurface): boolean {
  return surface === "all" || partition === surface;
}

export const LEGACY_AMBIGUOUS_ACCOUNT_LABEL = "legacy-ambiguous";

export function legacyCodexAccountLabel(provider: string): string | null {
  if (baseProviderLabel(provider) !== "openai") return null;
  const suffix = provider.match(/-(main|p[a-f0-9]{6})$/)?.[1];
  return suffix ?? LEGACY_AMBIGUOUS_ACCOUNT_LABEL;
}

/**
 * An explicitly stamped label of EITHER family is authoritative for any provider (#2699).
 * The legacy fallback stays openai-only so unrelated unlabeled providers are not guessed.
 */
export function accountLabelForAttribution(provider: string, explicit: unknown): string | null {
  if (isCodexUsageAccountLogLabel(explicit)) return explicit;
  return legacyCodexAccountLabel(provider);
}

export function filterMatchesAttribution(
  filter: NormalizedUsageFilter,
  provider: string,
  model: string,
): boolean {
  if (filter.provider !== null && baseProviderLabel(provider).toLowerCase() !== filter.provider) return false;
  if (filter.model !== null && model.toLowerCase() !== filter.model) return false;
  return true;
}

export function projectedEntryForFilter(
  entry: PersistedUsageEntry,
  filter: NormalizedUsageFilter,
): { entry: PersistedUsageEntry; comboOverlap: boolean } | null {
  if (filter.apiKeyId !== null && entry.apiKeyId !== filter.apiKeyId) return null;
  if (filter.sourceFilter && !matchesUsageSource(entry, filter.sourceFilter, filter.configuredApiKeyIdSet)) return null;
  if (!entry.attempts?.length) {
    const identity = usageModelIdentity(entry.provider, entry.model, entry.resolvedModel);
    return filterMatchesAttribution(filter, entry.provider, identity.model)
      ? { entry, comboOverlap: false }
      : null;
  }
  const attempts = entry.attempts.filter(attempt => {
    const identity = usageModelIdentity(attempt.provider, attempt.model);
    return filterMatchesAttribution(filter, attempt.provider, identity.model);
  });
  if (attempts.length === 0) return null;
  const projectedStatus = attempts.length !== entry.attempts.length;
  const { usage: _parentUsage, totalTokens: _parentTotalTokens, spend: parentSpend, ...withoutParentUsage } = entry;
  return {
    entry: {
      ...withoutParentUsage,
      // The spend record counts the whole logical request. A projection that dropped a combo
      // child no longer describes it, so the record is dropped with the child rather than
      // reporting a full-request send count against a partial row.
      ...(parentSpend && attempts.length === entry.attempts.length ? { spend: parentSpend } : {}),
      attempts,
      ...(projectedStatus ? { usageStatus: statusFromRequestFacts(attempts.reduce((facts, attempt) => facts | attemptStatusFact(attempt), 0)) } : {}),
      ...projectedComboUsage(attempts),
    },
    comboOverlap: entry.attempts.length > 1,
  };
}

export function overflowModelAccumulator(
  models: UsageModelAccumulator[],
  overlaps: readonly UsageModelOverlap[],
): UsageModelAccumulator {
  const mode: UsageAccumulatorMode = models[0]?.requestFacts ? "exact" : "row-unique";
  const other = blankModelAccumulator("other", "other", undefined, models[0]?.firstSeen ?? 0, mode);
  for (const model of models) mergeModelAccumulator(other, model);
  if (mode === "row-unique" && overlaps.length > 0) {
    const overflowKeys = new Set(models.map(model => usageModelKey(model.provider, model.model)));
    for (const overlap of overlaps) {
      const retained = overlap.models.filter(([modelKey]) => overflowKeys.has(modelKey));
      if (retained.length < 2) continue;
      let combinedFacts = 0;
      for (const [, facts] of retained) {
        bumpRequestCounts(other.requestCounts, facts, -overlap.count);
        combinedFacts |= facts;
      }
      bumpRequestCounts(other.requestCounts, combinedFacts, overlap.count);
    }
  }
  other.provider = "other";
  other.model = "other";
  delete other.resolvedModel;
  return other;
}

export function retainedModelAccumulators(
  models: UsageModelAccumulator[],
  overlaps: readonly UsageModelOverlap[],
): UsageModelAccumulator[] {
  if (models.length <= MAX_USAGE_MODEL_BREAKDOWN_ROWS) return models;
  return [
    ...models.slice(0, MAX_USAGE_MODEL_BREAKDOWN_ROWS - 1),
    overflowModelAccumulator(models.slice(MAX_USAGE_MODEL_BREAKDOWN_ROWS - 1), overlaps),
  ];
}

export function buildDayModels(
  models: Map<string, UsageModelAccumulator>,
  overlaps: readonly UsageModelOverlap[],
): UsageDayModel[] {
  const sorted = [...models.values()].sort((a, b) =>
    requestCountsFor(b).requests - requestCountsFor(a).requests || a.firstSeen - b.firstSeen
  );
  return retainedModelAccumulators(sorted, overlaps).map(model => ({
    model: model.model,
    provider: model.provider,
    ...(model.hasUnresolvedRequestedModel ? { hasUnresolvedRequestedModel: true as const } : {}),
    requests: requestCountsFor(model).requests,
    attemptCount: model.attemptCount,
    measuredAttempts: model.dayMeasuredAttempts,
    measuredTotalTokens: model.dayMeasuredTotalTokens,
    totalTokens: model.dayTotalTokens,
    inputTokens: model.inputTokens,
    outputTokens: model.outputTokens,
    cacheReadInputTokens: model.cacheReadInputTokens,
    cacheCreationInputTokens: model.cacheCreationInputTokens,
    cacheHitRate: calculateCacheHitRate(model.cacheObserved, model.cacheObservedInputTokens, model.cacheReadInputTokens),
    cacheObservedInputTokens: model.cacheObservedInputTokens,
    ...(model.estimatedCostUsd !== undefined ? { estimatedCostUsd: model.estimatedCostUsd } : {}),
  }));
}

export function buildUsageModels(
  models: Map<string, UsageModelAccumulator>,
  totalTokens: number,
  overlaps: readonly UsageModelOverlap[],
): UsageModel[] {
  const sorted = [...models.values()].sort((a, b) =>
    requestCountsFor(b).requests - requestCountsFor(a).requests || a.firstSeen - b.firstSeen
  );
  return retainedModelAccumulators(sorted, overlaps).map(model => {
    const counts = requestCountsFor(model);
    const requests = counts.requests;
    return {
      provider: model.provider,
      model: model.model,
      ...(model.hasUnresolvedRequestedModel ? { hasUnresolvedRequestedModel: true as const } : {}),
      ...(model.resolvedModel ? { resolvedModel: model.resolvedModel } : {}),
      requests,
      attemptCount: model.attemptCount,
      measuredAttempts: model.summaryMeasuredAttempts,
      measuredTotalTokens: model.summaryMeasuredTotalTokens,
      measuredRequests: counts.measuredRequests,
      reportedRequests: counts.reportedRequests,
      estimatedRequests: counts.estimatedRequests,
      totalTokens: model.summaryTotalTokens,
      inputTokens: model.inputTokens,
      outputTokens: model.outputTokens,
      ...(model.throughputDurationMs > 0
        ? {
            throughputTokensPerSec: tokensPerSecond(model.throughputOutputTokens, model.throughputDurationMs) ?? undefined,
            throughputSamples: model.throughputSamples,
          }
        : {}),
      cachedInputTokens: model.cacheReadInputTokens,
      cacheReadInputTokens: model.cacheReadInputTokens,
      cacheCreationInputTokens: model.cacheCreationInputTokens,
      cacheHitRate: calculateCacheHitRate(model.cacheObserved, model.cacheObservedInputTokens, model.cacheReadInputTokens),
      cacheObservedInputTokens: model.cacheObservedInputTokens,
      priceCoverageRatio: requests > 0 ? counts.pricedRequests / requests : 0,
      pricedRequests: counts.pricedRequests,
      unpricedRequests: counts.unpricedRequests,
      shareRatio: totalTokens === 0 ? 0 : model.summaryTotalTokens / totalTokens,
      ...(model.estimatedCostUsd !== undefined ? { estimatedCostUsd: model.estimatedCostUsd } : {}),
    };
  });
}

export function buildUsageProviders(
  models: Map<string, UsageModelAccumulator>,
  totalTokens: number,
): UsageProvider[] {
  const providers = new Map<string, UsageModelAccumulator>();
  for (const model of models.values()) {
    const current = providers.get(model.provider);
    if (current) mergeModelAccumulator(current, model);
    else providers.set(model.provider, cloneModelAccumulator(model));
  }
  return [...providers.values()]
    .sort((a, b) => requestCountsFor(b).requests - requestCountsFor(a).requests || a.firstSeen - b.firstSeen)
    .map(provider => {
      const counts = requestCountsFor(provider);
      const requests = counts.requests;
      return {
        provider: provider.provider,
        requests,
        attemptCount: provider.attemptCount,
        measuredAttempts: provider.summaryMeasuredAttempts,
        measuredTotalTokens: provider.summaryMeasuredTotalTokens,
        measuredRequests: counts.measuredRequests,
        reportedRequests: counts.reportedRequests,
        estimatedRequests: counts.estimatedRequests,
        totalTokens: provider.summaryTotalTokens,
        inputTokens: provider.inputTokens,
        outputTokens: provider.outputTokens,
        ...(provider.throughputDurationMs > 0
          ? {
              throughputTokensPerSec: tokensPerSecond(provider.throughputOutputTokens, provider.throughputDurationMs) ?? undefined,
              throughputSamples: provider.throughputSamples,
            }
          : {}),
        cachedInputTokens: provider.cacheReadInputTokens,
        cacheReadInputTokens: provider.cacheReadInputTokens,
        cacheCreationInputTokens: provider.cacheCreationInputTokens,
        cacheHitRate: calculateCacheHitRate(provider.cacheObserved, provider.cacheObservedInputTokens, provider.cacheReadInputTokens),
        cacheObservedInputTokens: provider.cacheObservedInputTokens,
        priceCoverageRatio: requests > 0 ? counts.pricedRequests / requests : 0,
        pricedRequests: counts.pricedRequests,
        unpricedRequests: counts.unpricedRequests,
        shareRatio: totalTokens === 0 ? 0 : provider.summaryTotalTokens / totalTokens,
        ...(provider.estimatedCostUsd !== undefined ? { estimatedCostUsd: provider.estimatedCostUsd } : {}),
      };
    });
}

export function buildUsageAccounts(accounts: Map<string, UsageAccountAccumulator>): UsageAccount[] {
  return [...accounts.values()]
    .sort((a, b) => b.totalTokens - a.totalTokens || a.firstSeen - b.firstSeen)
    .map(account => ({
      accountLogLabel: account.accountLogLabel,
      ambiguous: account.ambiguous,
      requests: account.requestIds?.size ?? account.requests,
      attemptCount: account.attemptCount,
      measuredAttempts: account.measuredAttempts,
      reportedAttempts: account.reportedAttempts,
      estimatedAttempts: account.estimatedAttempts,
      unmeteredAttempts: account.unmeteredAttempts,
      inputTokens: account.inputTokens,
      outputTokens: account.outputTokens,
      cacheReadInputTokens: account.cacheReadInputTokens,
      cacheCreationInputTokens: account.cacheCreationInputTokens,
      reasoningOutputTokens: account.reasoningOutputTokens,
      totalTokens: account.totalTokens,
      usageCoverageRatio: account.attemptCount === 0 ? 0 : account.measuredAttempts / account.attemptCount,
      ...(account.estimatedCostUsd !== undefined ? { estimatedCostUsd: account.estimatedCostUsd } : {}),
      pricedAttempts: account.pricedAttempts,
      unpricedAttempts: account.unpricedAttempts,
      priceCoverageRatio: account.measuredAttempts === 0 ? 0 : account.pricedAttempts / account.measuredAttempts,
    }));
}

// Retained-size estimates intentionally favor over-counting. They are updated only when
// retained structures grow, so memory-budget checks stay O(1) even on very large ledgers.
export const ESTIMATED_ACCUMULATOR_BASE_BYTES = 2_048;
export const ESTIMATED_PARTITION_BYTES = 1_024;
export const ESTIMATED_BREAKDOWN_BYTES = 1_024;
export const ESTIMATED_EXACT_REQUEST_ID_BYTES = 1_024;
export const ESTIMATED_REQUEST_FACT_BYTES = 512;
export const ESTIMATED_ACCOUNT_REQUEST_BYTES = 256;
export const ESTIMATED_OVERLAP_BYTES = 128;
export const ESTIMATED_OVERLAP_MODEL_BYTES = 256;

