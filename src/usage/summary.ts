import { baseProviderLabel } from "../providers/label";
import { canonicalAntigravityUsageModel } from "../providers/antigravity-models";
import { usageDisplayTotalTokens } from "./totals";
import { matchesClassifierStage, type ClassifierStageFilter } from "./classifier-stage";
import { foldUsageAppRows, MAX_PARTITION_APP_KEYS, usageAppIdentity, usageAppKey, type UsageAppSummary } from "./app-breakdown";
import { isLegacyCodexUsage, matchesUsageSource, snapshotConfiguredKeyIds, type UsageSourceFilter } from "./source-filter";
import type { UsageTimeWindow } from "./time-range";
import { isUnresolvedRequestedModel } from "./model-identity";
import { noteUsagePriceAnswers } from "./price-answers";
import { cacheObservationFromUsage, cacheTokensFromUsage } from "./cache-provenance";
import {
  isCodexUsageAccountLogLabel,
  type CacheTelemetryProvenance,
  type PersistedUsageEntry,
  type UsageStatus,
  usageAttemptCount,
} from "./log";
import {
  addEstimatedCost,
  calculateCacheHitRate,
  computeEntryCost,
  spentNothing,
  type EntryCostInfo,
} from "./entry-cost";
export {
  calculateCacheHitRate,
  computeEntryCost,
  type EntryCostInfo,
};
import { type AttemptCostEstimate, type CostEstimate, isMeasuredStatus, tokensPerSecond } from "./cost";

export { cacheObservationFromUsage, cacheTokensFromUsage } from "./cache-provenance";

/**
 * Canonical range members. The warm-up loop in the management usage route
 * iterates this constant rather than its own literal: the two used to be
 * written separately, and a subset literal type-checks perfectly happily, so a
 * range added to the union but forgotten in the loop was never warmed and
 * never invalidated alongside its siblings.
 */
export const USAGE_RANGES = ["today", "7d", "30d", "all"] as const;
export type UsageRange = typeof USAGE_RANGES[number];
export const USAGE_SURFACES = ["all", "codex", "claude", "grok"] as const;
export type UsageSurface = typeof USAGE_SURFACES[number];
/** Maximum number of calendar buckets returned by the all-history chart. */
export const MAX_USAGE_DAY_BUCKETS = 366;

export interface UsageSummaryTotals {
  requests: number;
  attemptCount: number;
  measuredRequests: number;
  reportedRequests: number;
  unreportedRequests: number;
  unsupportedRequests: number;
  estimatedRequests: number;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
  coverageRatio: number;
  /** Display-time estimated cost in USD for the filtered window (WP6, devlog 004).
   *  Sums per-request estimateRequestCost / per-attempt combo costs; requests whose
   *  price is unmatched are excluded from the sum and counted separately. */
  estimatedCostUsd: number;
  pricedRequests: number;
  /** Requests with usage but no matched price anywhere (excluded from the sum). */
  unpricedRequests: number;
  /** Requests whose usage itself is missing/unsupported, so no cost can be computed. */
  unmeteredRequests: number;
  /**
   * Physical upstream sends aggregated per logical request (#4546, devlog 040 slice D): attempts
   * and combo children summed on the row, then summed over rows. `attemptCount` answers how many
   * attempts were recorded, which is a smaller number — retry layers re-send inside one attempt.
   *
   * These are optional because the management read-failure fallback emits a zeroed summary of its
   * own; absence means "not computed", never zero.
   */
  sends?: number;
  /** Sends whose attempt reached a terminal status. */
  settledSends?: number;
  /** Sends charged with no terminal outcome behind them. Never folded into `settledSends`. */
  unresolvedSends?: number;
  /** Rows that carried a spend record, i.e. logical requests with send accounting. */
  spendRequests?: number;
  /** Input tokens whose row carried OBSERVED cache detail; the only honest hit-rate denominator. */
  cacheObservedInputTokens?: number;
  cacheObservedRequests?: number;
  /** Rows whose cache detail is a wire-compatibility zero: present, and proof of nothing. */
  cacheSynthesizedRequests?: number;
  /** Rows with no cache detail at all. Not a miss, and not a zero. */
  cacheUnknownRequests?: number;
  /** Input minus cache reads, only where cache reads were observed; includes cache writes. */
  nonReadInputTokens?: number;
  /** Logical requests with an observed cache-read/input breakdown behind nonReadInputTokens. */
  nonReadInputRequests?: number;
  /** Logical requests whose retained measured attempts all carry valid input/output counts. */
  breakdownRequests?: number;
  /** Sum of finite nonnegative logical request durations, not attempt durations. */
  durationMs?: number;
  /** Zero means no latency was observed, not a measured zero latency. */
  durationSamples?: number;
  /**
   * Aggregated output throughput (#6309): output tokens and wall-clock milliseconds summed over
   * the attempts whose usage was measured, plus how many attempts qualified. The rate is the
   * token sum over the duration sum — a time-weighted average, not a mean of per-request rates —
   * so one fast tiny request cannot outweigh many slow large ones. Attempts without both a
   * positive token count and a positive duration contribute nothing.
   */
  throughputOutputTokens?: number;
  throughputDurationMs?: number;
  throughputSamples?: number;
  /** Derived at finalize time: throughputOutputTokens / throughputDurationMs * 1000. */
  throughputTokensPerSec?: number;
}

export interface UsageDay {
  date: string;
  requests: number;
  measuredRequests: number;
  reportedRequests: number;
  totalTokens: number;
  /** Display-time estimated cost for this local day, summed from its model rows. */
  estimatedCostUsd: number;
  models: UsageDayModel[];
}

export interface UsageDayModel {
  model: string;
  provider: string;
  /** Includes trace-proven unresolved requested selectors; absence is not confirmation. */
  hasUnresolvedRequestedModel?: true;
  requests: number;
  attemptCount: number;
  /**
   * Attributions among `attemptCount` whose display token total is known, measured zero
   * included. Absent from older servers; absence is not zero known requests.
   */
  measuredAttempts?: number;
  /** Token total from `measuredAttempts` only; recorded `totalTokens` includes unreported counts. */
  measuredTotalTokens?: number;
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheHitRate?: number | null;
  /** Denominator behind `cacheHitRate`: input tokens whose cache detail was observed. */
  cacheObservedInputTokens?: number;
  estimatedCostUsd?: number;
}

export interface UsageModel {
  provider: string;
  model: string;
  /** Includes trace-proven unresolved requested selectors; absence is not confirmation. */
  hasUnresolvedRequestedModel?: true;
  resolvedModel?: string;
  requests: number;
  attemptCount: number;
  /** Attributions whose display token total is known (measured zero included). */
  measuredAttempts?: number;
  /** Token total from `measuredAttempts` only; recorded `totalTokens` includes unreported counts. */
  measuredTotalTokens?: number;
  measuredRequests: number;
  reportedRequests: number;
  estimatedRequests: number;
  totalTokens: number;
  inputTokens: number;
  outputTokens: number;
  /** Aggregate output throughput for this row (#6309): summed measured tokens over summed duration. */
  throughputTokensPerSec?: number;
  /** Attempts behind the throughput aggregate; absent when nothing was measured. */
  throughputSamples?: number;
  cachedInputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheHitRate?: number | null;
  /** Denominator behind `cacheHitRate`; below `inputTokens` whenever some rows never measured cache. */
  cacheObservedInputTokens?: number;
  priceCoverageRatio?: number;
  pricedRequests?: number;
  unpricedRequests?: number;
  shareRatio: number;
  estimatedCostUsd?: number;
}

export interface UsageProvider {
  provider: string;
  requests: number;
  attemptCount: number;
  /** Attributions whose display token total is known (measured zero included). */
  measuredAttempts?: number;
  /** Token total from `measuredAttempts` only; recorded `totalTokens` includes unreported counts. */
  measuredTotalTokens?: number;
  measuredRequests: number;
  reportedRequests: number;
  estimatedRequests: number;
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  /**
   * Aggregate output throughput for this row (#6309): summed measured output tokens over summed
   * wall-clock duration. Undefined when no attempt in the row reported both.
   */
  throughputTokensPerSec?: number;
  throughputSamples?: number;
  cachedInputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheHitRate?: number | null;
  /** Denominator behind `cacheHitRate`; below `inputTokens` whenever some rows never measured cache. */
  cacheObservedInputTokens?: number;
  priceCoverageRatio?: number;
  pricedRequests?: number;
  unpricedRequests?: number;
  shareRatio: number;
  estimatedCostUsd?: number;
}

export interface UsageAccount {
  accountLogLabel: string;
  ambiguous: boolean;
  requests: number;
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
  usageCoverageRatio: number;
  estimatedCostUsd?: number;
  pricedAttempts: number;
  unpricedAttempts: number;
  priceCoverageRatio: number;
}

export interface UsageSummary {
  range: UsageRange;
  surface: UsageSurface;
  since: number | null;
  customWindow?: true;
  until?: number;
  generatedAt: number;
  summary: UsageSummaryTotals;
  days: UsageDay[];
  models: UsageModel[];
  providers: UsageProvider[];
  apps: UsageAppSummary[];
  accounts: UsageAccount[];
  sourceFilter?: UsageSourceFilter;
  legacyUnclassifiedRequests?: number;
}

export interface UsageSummaryFilterInput {
  provider?: string | null;
  model?: string | null;
  apiKeyId?: string | null;
  classifierStage?: ClassifierStageFilter;
  sourceFilter?: UsageSourceFilter;
  /** Internal snapshot, never a client-supplied list or part of the response echo. */
  configuredApiKeyIds?: readonly string[];
}

/**
 * Echo of an applied API-key/provider/model projection.
 *
 * Present only on a filtered response so a consumer can distinguish "no rows
 * matched" from "no traffic in this window", and can tell that the totals it
 * is reading are a projection rather than the whole window.
 */
export interface UsageFilterEcho {
  provider: string | null;
  model: string | null;
  apiKeyId: string | null;
  classifierStage?: ClassifierStageFilter;
  matched: boolean;
  /**
   * True when a retained row came from a combo attribution. Cost partitions
   * cleanly across attempts, but a combo request is counted once per
   * participating model, so a filtered REQUEST count can exceed the number of
   * distinct requests. Cost is unaffected.
   */
  comboOverlap: boolean;
}

const DAY_MS = 86_400_000;
export const MAX_USAGE_MODEL_BREAKDOWN_ROWS = 256;
/**
 * Bumped when accumulator output adds fields cached aggregates cannot reconstruct, or when code outside
 * this directory changes how a row is folded: saved totals (`saved-totals.ts`) outlive the process.
 */
export const USAGE_SUMMARY_SHAPE_VERSION = 3;

export function parseRange(input: string | null | undefined): UsageRange {
  // `1d` normalises here rather than becoming a second union member: a second
  // member would need its own cache slot, its own grid arm and its own test
  // matrix for no user-visible gain.
  if (input === "today" || input === "1d") return "today";
  if (input === "7d" || input === "30d" || input === "all") return input;
  return "30d";
}

export function parseUsageSurface(input: string | null | undefined): UsageSurface {
  if (input === "codex" || input === "claude" || input === "grok") return input;
  return "all";
}

function startOfLocalDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function rangeWindow(range: UsageRange, now: number): { since: number | null; days: number } {
  // Handled before the others because the fallthrough below is the `all`
  // window: a range that reaches it is silently reported as all-time history,
  // which for a cost surface is a plausible-looking wrong answer rather than a
  // visible failure.
  if (range === "today") return { since: startOfLocalDay(now), days: 1 };
  if (range === "7d") {
    const start = new Date(startOfLocalDay(now));
    start.setDate(start.getDate() - 6);
    return { since: start.getTime(), days: 7 };
  }
  if (range === "30d") {
    const start = new Date(startOfLocalDay(now));
    start.setDate(start.getDate() - 29);
    return { since: start.getTime(), days: 30 };
  }
  return { since: null, days: 0 };
}

function localDateKey(ts: number): string {
  const d = new Date(ts);
  const y = String(d.getFullYear()).padStart(4, "0");
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function dayCountForAllRange(oldest: number | null, now: number): number {
  if (oldest === null) return 1;
  const days = Math.ceil((now - oldest) / DAY_MS) + 1;
  return Math.min(MAX_USAGE_DAY_BUCKETS, Math.max(1, days));
}

function customWindowDates(window: UsageTimeWindow): string[] {
  const start = startOfLocalDay(window.since);
  const date = new Date(startOfLocalDay(window.until));
  const dates: string[] = [];
  while (date.getTime() >= start && dates.length < MAX_USAGE_DAY_BUCKETS) {
    dates.push(localDateKey(date.getTime()));
    const previous = date.getTime();
    date.setDate(date.getDate() - 1);
    date.setHours(0, 0, 0, 0);
    // A skipped civil day can normalize back to this same midnight (Apia, 2011).
    // Move through the preceding instant to find the prior existing local day.
    if (date.getTime() >= previous) {
      date.setTime(previous - 1);
      date.setHours(0, 0, 0, 0);
    }
  }
  return dates.reverse();
}

function blankTotals(): UsageSummaryTotals {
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
    nonReadInputTokens: 0,
    nonReadInputRequests: 0,
    breakdownRequests: 0,
    durationMs: 0,
    durationSamples: 0,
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
  /** How many attempts this stands for, if more than one. */
  attempts?: number;
}


/**
 * Usage row identity for model breakdowns.
 * Google Antigravity collapses wire/compat/suffix ids to picker/call base models so
 * historical effort-variant logs merge with current base-model invocations.
 */
function usageModelIdentity(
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

function usageModelKey(providerKey: string, model: string): string {
  return `${providerKey}\0${model}`;
}

/** Attempts known to have happened, but not what they used. */
function missingAttributions(entry: PersistedUsageEntry): UsageAttribution[] {
  return (entry.droppedAttempts ?? []).flatMap(group => group.missing ? [{
    requestId: entry.requestId, provider: group.provider, ...usageModelIdentity(group.provider, group.model),
    usageStatus: "unreported" as const, attempts: group.missing,
  }] : []);
}

export function usageAttributions(entry: PersistedUsageEntry): UsageAttribution[] {
  if (!entry.attempts?.length) {
    // Only a filtered row names nothing but missing attempts, and it has no tokens of its own.
    const missing = entry.usage || entry.totalTokens !== undefined ? [] : missingAttributions(entry);
    if (missing.length > 0) return missing;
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
    const attribution: UsageAttribution = {
      requestId: entry.requestId,
      provider: attempt.provider,
      ...usageModelIdentity(attempt.provider, attempt.model),
      ...(isUnresolvedRequestedModel(entry, attempt) ? { hasUnresolvedRequestedModel: true as const } : {}),
      ...(attempt.accountLogLabel ? { accountLogLabel: attempt.accountLogLabel } : {}),
      usageStatus: attempt.usageStatus,
      ...(attempt.usage ? { usage: attempt.usage } : {}),
      ...(attempt.totalTokens !== undefined ? { totalTokens: attempt.totalTokens } : {}),
      durationMs: attempt.durationMs + (attempt.merged?.durationMs ?? 0),
      ...(cacheProvenance ? { cacheProvenance } : {}),
      ...(attempt.merged ? { attempts: 1 + attempt.merged.attempts } : {}),
    };
    return attribution;
  }).concat(missingAttributions(entry));
}

function projectedComboUsage(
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

function bumpStatus(totals: UsageSummaryTotals, status: UsageStatus): void {
  totals.requests += 1;
  if (isMeasuredStatus(status)) totals.measuredRequests += 1;
  if (status === "reported") totals.reportedRequests += 1;
  else if (status === "unreported") totals.unreportedRequests += 1;
  else if (status === "unsupported") totals.unsupportedRequests += 1;
  else if (status === "estimated") totals.estimatedRequests += 1;
}

function addTokens(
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
function addSpendTotals(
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
function addCacheProvenanceTotals(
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

function addRequestMetrics(totals: UsageSummaryTotals, entry: PersistedUsageEntry): void {
  if (Number.isFinite(entry.durationMs) && entry.durationMs >= 0) {
    totals.durationMs = (totals.durationMs ?? 0) + entry.durationMs;
    totals.durationSamples = (totals.durationSamples ?? 0) + 1;
  }
  // The loss marker also covers ledger folding; it cannot prove the original breakdown was complete.
  if (entry.attemptNormalizationDropped === true || entry.droppedAttempts?.some(group => group.missing)) return;
  const samples = entry.attempts?.length ? entry.attempts : [entry];
  const validTokens = (value: unknown): boolean => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (samples.every(sample => isMeasuredStatus(sample.usageStatus)
    && validTokens(sample.usage?.inputTokens) && validTokens(sample.usage?.outputTokens))) {
    totals.breakdownRequests = (totals.breakdownRequests ?? 0) + 1;
  }
  let nonRead = 0;
  for (const sample of samples) {
    const { read, provenance } = cacheObservationFromUsage(sample.usage, sample.cacheProvenance ?? entry.cacheProvenance);
    const input = sample.usage?.inputTokens;
    if (provenance !== "observed" || typeof input !== "number" || !Number.isFinite(input)
      || typeof read !== "number" || !Number.isFinite(read) || read < 0 || input < read) return;
    nonRead += input - read;
  }
  totals.nonReadInputTokens = (totals.nonReadInputTokens ?? 0) + nonRead;
  totals.nonReadInputRequests = (totals.nonReadInputRequests ?? 0) + 1;
}

function finalizeCoverage(totals: UsageSummaryTotals): void {
  totals.coverageRatio = totals.requests === 0 ? 0 : totals.measuredRequests / totals.requests;
}

/**
 * Aggregate output throughput inputs (#6309) into the window totals. A measured attempt
 * contributes its output tokens and duration only when both are positive, so a zero-token
 * or zero-duration row cannot deflate or inflate the rate. Without attempts, the row-level
 * usage and duration describe the request directly.
 */
function addThroughputTotals(totals: UsageSummaryTotals, entry: PersistedUsageEntry): void {
  const samples = entry.attempts?.length
    ? entry.attempts
    : [{ usage: entry.usage, durationMs: entry.durationMs, merged: undefined }];
  for (const sample of samples) {
    if (!sample.usage || tokensPerSecond(sample.usage.outputTokens, sample.durationMs) === null) continue;
    totals.throughputOutputTokens = (totals.throughputOutputTokens ?? 0) + sample.usage.outputTokens;
    totals.throughputDurationMs = (totals.throughputDurationMs ?? 0) + sample.durationMs + (sample.merged?.durationMs ?? 0);
    totals.throughputSamples = (totals.throughputSamples ?? 0) + 1 + (sample.merged?.attempts ?? 0);
  }
}

/** Fold the raw throughput sums into the rate the dashboard and API expose. */
function finalizeThroughput(totals: UsageSummaryTotals): void {
  if ((totals.throughputDurationMs ?? 0) <= 0) return;
  totals.throughputTokensPerSec = tokensPerSecond(totals.throughputOutputTokens ?? 0, totals.throughputDurationMs!) ?? undefined;
}

const REQUEST_REPORTED = 1 << 0;
const REQUEST_ESTIMATED = 1 << 1;
const REQUEST_UNREPORTED = 1 << 2;
const REQUEST_UNSUPPORTED = 1 << 3;
const REQUEST_PRICED = 1 << 4;
const REQUEST_UNPRICED = 1 << 5;
const REQUEST_MEASURED = 1 << 6;
const REQUEST_STATUS_MASK = REQUEST_REPORTED | REQUEST_ESTIMATED | REQUEST_UNREPORTED | REQUEST_UNSUPPORTED;

type UsagePartitionSurface = Exclude<UsageSurface, "all"> | "other";
export type UsageAccumulatorMode = "exact" | "row-unique";

interface UsageRequestCounts {
  requests: number;
  measuredRequests: number;
  reportedRequests: number;
  estimatedRequests: number;
  pricedRequests: number;
  unpricedRequests: number;
}

interface UsageModelOverlap {
  models: ReadonlyArray<readonly [modelKey: string, requestFacts: number]>;
  count: number;
}

interface UsageModelAccumulator {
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

interface UsageAccountAccumulator {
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

interface UsagePartition {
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

interface UsageDayAccumulator {
  totals: UsageSummaryTotals;
  models: Map<string, UsageModelAccumulator>;
  modelOverlaps: UsageModelOverlap[];
}

interface NormalizedUsageFilter {
  provider: string | null;
  model: string | null;
  apiKeyId: string | null;
  classifierStage?: ClassifierStageFilter;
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
  /** What each price lookup answered when the first row that needed it was folded. */
  readonly priceAnswers: ReadonlyMap<string, string>;
  /** JSON lines `restoreUsageSummaryAccumulator` reads back. Throws when JSON cannot hold the totals exactly. */
  saveLines(): Iterable<string>;
  /** Conservative O(1) retained-state estimate; excludes scan and summarize temporaries. */
  readonly estimatedBytes: number;
}

function requestStatusFact(status: UsageStatus): number {
  if (status === "reported") return REQUEST_REPORTED;
  if (status === "estimated") return REQUEST_ESTIMATED;
  if (status === "unsupported") return REQUEST_UNSUPPORTED;
  return REQUEST_UNREPORTED;
}

function statusFromRequestFacts(facts: number): UsageStatus {
  const statuses = facts & REQUEST_STATUS_MASK;
  if (statuses === REQUEST_UNSUPPORTED) return "unsupported";
  if ((statuses & (REQUEST_UNREPORTED | REQUEST_UNSUPPORTED)) !== 0) return "unreported";
  if ((statuses & REQUEST_ESTIMATED) !== 0) return "estimated";
  return (statuses & REQUEST_REPORTED) !== 0 ? "reported" : "unreported";
}

/** A usage-less local or unsent attempt cannot make a request's usage unknown. */
function attemptStatusFact(attempt: NonNullable<PersistedUsageEntry["attempts"]>[number]): number {
  return attempt.usage || (attempt.sendCount !== 0 && attempt.locallyAnswered !== true)
    ? requestStatusFact(attempt.usageStatus) : 0;
}

function blankRequestCounts(): UsageRequestCounts {
  return {
    requests: 0,
    measuredRequests: 0,
    reportedRequests: 0,
    estimatedRequests: 0,
    pricedRequests: 0,
    unpricedRequests: 0,
  };
}

function bumpRequestCounts(counts: UsageRequestCounts, facts: number, amount = 1): void {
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

function mergeRequestCounts(target: UsageRequestCounts, source: UsageRequestCounts): void {
  target.requests += source.requests;
  target.measuredRequests += source.measuredRequests;
  target.reportedRequests += source.reportedRequests;
  target.estimatedRequests += source.estimatedRequests;
  target.pricedRequests += source.pricedRequests;
  target.unpricedRequests += source.unpricedRequests;
}

function mergeRequestFacts(target: Map<number, number>, source: Map<number, number>): void {
  for (const [requestId, facts] of source) {
    target.set(requestId, (target.get(requestId) ?? 0) | facts);
  }
}

function requestCountsFor(model: UsageModelAccumulator): UsageRequestCounts {
  if (!model.requestFacts) return model.requestCounts;
  const counts = blankRequestCounts();
  for (const facts of model.requestFacts.values()) bumpRequestCounts(counts, facts);
  return counts;
}

function mergeTotals(target: UsageSummaryTotals, source: UsageSummaryTotals): void {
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
  target.nonReadInputTokens = mergeOptionalTotal(target.nonReadInputTokens, source.nonReadInputTokens);
  target.nonReadInputRequests = mergeOptionalTotal(target.nonReadInputRequests, source.nonReadInputRequests);
  target.breakdownRequests = mergeOptionalTotal(target.breakdownRequests, source.breakdownRequests);
  target.durationMs = mergeOptionalTotal(target.durationMs, source.durationMs);
  target.durationSamples = mergeOptionalTotal(target.durationSamples, source.durationSamples);
  target.throughputOutputTokens = mergeOptionalTotal(target.throughputOutputTokens, source.throughputOutputTokens);
  target.throughputDurationMs = mergeOptionalTotal(target.throughputDurationMs, source.throughputDurationMs);
  target.throughputSamples = mergeOptionalTotal(target.throughputSamples, source.throughputSamples);
}

/** Sum an optional total. Absent on one side means "not computed there", so it contributes nothing. */
function mergeOptionalTotal(target: number | undefined, source: number | undefined): number | undefined {
  if (target === undefined && source === undefined) return undefined;
  return (target ?? 0) + (source ?? 0);
}

function blankModelAccumulator(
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

function cloneModelAccumulator(source: UsageModelAccumulator): UsageModelAccumulator {
  return {
    ...source,
    requestCounts: { ...source.requestCounts },
    ...(source.requestFacts ? { requestFacts: new Map(source.requestFacts) } : {}),
  };
}

function mergeModelAccumulator(target: UsageModelAccumulator, source: UsageModelAccumulator): void {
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

function mergeModelMaps(
  target: Map<string, UsageModelAccumulator>,
  source: Map<string, UsageModelAccumulator>,
): void {
  for (const [key, model] of source) {
    const current = target.get(key);
    if (current) mergeModelAccumulator(current, model);
    else target.set(key, cloneModelAccumulator(model));
  }
}

function cloneAccountAccumulator(source: UsageAccountAccumulator): UsageAccountAccumulator {
  return {
    ...source,
    ...(source.requestIds ? { requestIds: new Set(source.requestIds) } : {}),
  };
}

function mergeAccountAccumulator(target: UsageAccountAccumulator, source: UsageAccountAccumulator): void {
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

function usagePartitionSurface(entry: PersistedUsageEntry): UsagePartitionSurface {
  if (entry.surface === undefined) return "codex";
  if (entry.surface === "claude" || entry.surface === "claude-desktop") return "claude";
  if (entry.surface === "grok") return "grok";
  return "other";
}

function usageSurfaceMatches(partition: UsagePartitionSurface, surface: UsageSurface): boolean {
  return surface === "all" || partition === surface;
}

const LEGACY_AMBIGUOUS_ACCOUNT_LABEL = "legacy-ambiguous";

function legacyCodexAccountLabel(provider: string): string | null {
  if (baseProviderLabel(provider) !== "openai") return null;
  const suffix = provider.match(/-(main|p[a-f0-9]{6})$/)?.[1];
  return suffix ?? LEGACY_AMBIGUOUS_ACCOUNT_LABEL;
}

/**
 * An explicitly stamped label of EITHER family is authoritative for any provider (#2699).
 * The legacy fallback stays openai-only so unrelated unlabeled providers are not guessed.
 */
function accountLabelForAttribution(provider: string, explicit: unknown): string | null {
  if (isCodexUsageAccountLogLabel(explicit)) return explicit;
  return legacyCodexAccountLabel(provider);
}

function filterMatchesAttribution(
  filter: NormalizedUsageFilter,
  provider: string,
  model: string,
): boolean {
  if (filter.provider !== null && baseProviderLabel(provider).toLowerCase() !== filter.provider) return false;
  if (filter.model !== null && model.toLowerCase() !== filter.model) return false;
  return true;
}

function projectedEntryForFilter(
  entry: PersistedUsageEntry,
  filter: NormalizedUsageFilter,
): { entry: PersistedUsageEntry; comboOverlap: boolean } | null {
  if (!matchesClassifierStage(entry.classifierStage, filter.classifierStage)) return null;
  if (filter.apiKeyId !== null && entry.apiKeyId !== filter.apiKeyId) return null;
  if (filter.sourceFilter && !matchesUsageSource(entry, filter.sourceFilter, filter.configuredApiKeyIdSet)) return null;
  if (!entry.attempts?.length) {
    const identity = usageModelIdentity(entry.provider, entry.model, entry.resolvedModel);
    return filterMatchesAttribution(filter, entry.provider, identity.model)
      ? { entry, comboOverlap: false }
      : null;
  }
  // Stage/source/key admission selects whole rows; without attribution filters keep parent estimates.
  if (filter.classifierStage !== undefined && filter.provider === null && filter.model === null) {
    return { entry, comboOverlap: entry.attempts.length > 1 };
  }
  const attempts = entry.attempts.filter(attempt => {
    const identity = usageModelIdentity(attempt.provider, attempt.model);
    return filterMatchesAttribution(filter, attempt.provider, identity.model);
  });
  const droppedAttempts = entry.droppedAttempts?.filter(group => filterMatchesAttribution(filter, group.provider, usageModelIdentity(group.provider, group.model).model));
  const missing = droppedAttempts?.find(group => group.missing);
  if (attempts.length === 0 && !missing) return null;
  const projectedStatus = attempts.length !== entry.attempts.length;
  const { usage: _parentUsage, droppedAttempts: _parentDropped, totalTokens: _parentTotalTokens, spend: parentSpend, ...withoutParentUsage } = entry;
  return {
    entry: {
      ...withoutParentUsage,
      // Normalization loss can be non-enumerable and must survive the projection's spread.
      ...(entry.attemptNormalizationDropped === true ? { attemptNormalizationDropped: true } : {}),
      // The spend record counts the whole logical request. A projection that dropped a combo
      // child no longer describes it, so the record is dropped with the child rather than
      // reporting a full-request send count against a partial row.
      ...(parentSpend && attempts.length === entry.attempts.length && droppedAttempts?.length === entry.droppedAttempts?.length ? { spend: parentSpend } : {}),
      // Without an attempt of its own, the row itself has to name the target.
      ...(attempts.length > 0 ? { attempts } : { attempts: undefined, provider: missing!.provider, model: missing!.model, resolvedModel: undefined }),
      ...(droppedAttempts?.length ? { droppedAttempts } : {}),
      ...(projectedStatus ? { usageStatus: statusFromRequestFacts(attempts.reduce((facts, attempt) => facts | attemptStatusFact(attempt), 0)) } : {}),
      ...projectedComboUsage(attempts),
      // The sum above lacks their tokens, so the request must not count as measured.
      ...(missing ? { usageStatus: "unreported" as const } : {}),
    },
    comboOverlap: entry.attempts.length > 1,
  };
}

function overflowModelAccumulator(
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

function retainedModelAccumulators(
  models: UsageModelAccumulator[],
  overlaps: readonly UsageModelOverlap[],
): UsageModelAccumulator[] {
  if (models.length <= MAX_USAGE_MODEL_BREAKDOWN_ROWS) return models;
  return [
    ...models.slice(0, MAX_USAGE_MODEL_BREAKDOWN_ROWS - 1),
    overflowModelAccumulator(models.slice(MAX_USAGE_MODEL_BREAKDOWN_ROWS - 1), overlaps),
  ];
}

function buildDayModels(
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

function buildUsageModels(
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

function buildUsageProviders(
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

function buildUsageAccounts(accounts: Map<string, UsageAccountAccumulator>): UsageAccount[] {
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
const ESTIMATED_ACCUMULATOR_BASE_BYTES = 2_048;
const ESTIMATED_PARTITION_BYTES = 1_024;
const ESTIMATED_BREAKDOWN_BYTES = 1_024;
const ESTIMATED_EXACT_REQUEST_ID_BYTES = 1_024;
const ESTIMATED_REQUEST_FACT_BYTES = 512;
const ESTIMATED_ACCOUNT_REQUEST_BYTES = 256;
const ESTIMATED_OVERLAP_BYTES = 128;
const ESTIMATED_OVERLAP_MODEL_BYTES = 256;

class StreamingUsageSummaryAccumulator implements UsageSummaryAccumulator {
  private readonly partitions = new Map<string, UsagePartition>();
  readonly priceAnswers = new Map<string, string>();
  private readonly requestIds: Map<string, number> | null;
  private readonly filter: NormalizedUsageFilter | null;
  private readonly mode: UsageAccumulatorMode;
  private readonly window: UsageTimeWindow | undefined;
  private nextRequestId = 0;
  private nextOrdinal = 0;
  private snapshotStart: number | null = null;
  private snapshotEnd: number | null = null;
  private comboOverlap = false;
  private estimatedRetainedBytes = ESTIMATED_ACCUMULATOR_BASE_BYTES;

  constructor(options?: {
    filter?: UsageSummaryFilterInput;
    mode?: UsageAccumulatorMode;
    window?: UsageTimeWindow;
  }) {
    const provider = normalizeFilterValue(options?.filter?.provider);
    const model = normalizeFilterValue(options?.filter?.model);
    const apiKeyId = normalizeExactFilterValue(options?.filter?.apiKeyId);
    const inputSource = options?.filter?.sourceFilter;
    const sourceFilter = inputSource ? { client: inputSource.client, device: { ...inputSource.device } } : undefined;
    const configuredApiKeyIds = options?.filter?.configuredApiKeyIds
      ? snapshotConfiguredKeyIds(options.filter.configuredApiKeyIds) : undefined;
    if (sourceFilter?.device.kind === "unconfigured" && !configuredApiKeyIds) {
      throw new Error("configured key snapshot required");
    }
    const classifierStage = options?.filter?.classifierStage;
    this.filter = provider === null && model === null && apiKeyId === null && !sourceFilter && classifierStage === undefined
      ? null
      : { provider, model, apiKeyId, ...(classifierStage !== undefined ? { classifierStage } : {}), ...(sourceFilter ? { sourceFilter } : {}),
        ...(configuredApiKeyIds ? { configuredApiKeyIds, configuredApiKeyIdSet: new Set(configuredApiKeyIds) } : {}) };
    this.mode = options?.mode ?? "exact";
    this.window = options?.window ? Object.freeze({ ...options.window }) : undefined;
    this.requestIds = this.mode === "exact" ? new Map() : null;
    if (configuredApiKeyIds) {
      // Account conservatively for the array, set, and serialized retained cache identity.
      this.estimatedRetainedBytes += configuredApiKeyIds.reduce((bytes, id) => bytes + 128 + id.length * 8, 0);
    }
  }

  get snapshotWindow(): { start: number | null; end: number | null } {
    return { start: this.snapshotStart, end: this.snapshotEnd };
  }

  noteLedgerSpan(start: number | null, end: number | null): void {
    if (start !== null && Number.isFinite(start)) {
      this.snapshotStart = this.snapshotStart === null ? start : Math.min(this.snapshotStart, start);
    }
    if (end !== null && Number.isFinite(end)) {
      this.snapshotEnd = this.snapshotEnd === null ? end : Math.max(this.snapshotEnd, end);
    }
  }

  get estimatedBytes(): number {
    return this.estimatedRetainedBytes;
  }

  clone(): UsageSummaryAccumulator {
    const cloned = new StreamingUsageSummaryAccumulator({
      ...(this.filter ? { filter: this.filter } : {}),
      mode: this.mode,
      window: this.window,
    });
    cloned.nextRequestId = this.nextRequestId;
    cloned.nextOrdinal = this.nextOrdinal;
    cloned.snapshotStart = this.snapshotStart;
    cloned.snapshotEnd = this.snapshotEnd;
    cloned.comboOverlap = this.comboOverlap;
    cloned.estimatedRetainedBytes = this.estimatedRetainedBytes;
    for (const [key, answer] of this.priceAnswers) cloned.priceAnswers.set(key, answer);
    if (this.requestIds && cloned.requestIds) {
      for (const [requestId, key] of this.requestIds) cloned.requestIds.set(requestId, key);
    }
    for (const [key, partition] of this.partitions) {
      const models = new Map<string, UsageModelAccumulator>();
      for (const [modelKey, model] of partition.models) {
        models.set(modelKey, cloneModelAccumulator(model));
      }
      const providers = partition.providers
        ? new Map([...partition.providers].map(([providerKey, provider]) => [providerKey, cloneModelAccumulator(provider)]))
        : undefined;
      const accounts = new Map<string, UsageAccountAccumulator>();
      for (const [label, account] of partition.accounts) {
        accounts.set(label, cloneAccountAccumulator(account));
      }
      cloned.partitions.set(key, {
        ...partition,
        totals: { ...partition.totals },
        apps: new Map([...partition.apps].map(([client, totals]) => [client, { ...totals }])),
        models,
        ...(providers ? { providers } : {}),
        accounts,
        modelOverlaps: new Map(
          [...partition.modelOverlaps].map(([signature, overlap]) => [signature, { ...overlap }]),
        ),
      });
    }
    return cloned;
  }

  *saveLines(): Generator<string> {
    if (this.filter || this.window || this.mode !== "row-unique") throw new Error("only whole-ledger totals are saved");
    // JSON would turn a sum that overflowed, or the day of a row without a valid time, into null.
    const exact = (_key: string, value: unknown): unknown => {
      if (typeof value === "number" && !Number.isFinite(value)) throw new RangeError("usage totals are not finite");
      return value;
    };
    yield JSON.stringify([this.nextOrdinal, this.snapshotStart, this.snapshotEnd, this.estimatedRetainedBytes, [...this.priceAnswers]], exact);
    for (const partition of this.partitions.values()) {
      const { apps, models, providers, accounts, modelOverlaps } = partition;
      yield JSON.stringify({ ...partition, apps: [...apps], models: [...models], providers: [...providers ?? []],
        accounts: [...accounts], modelOverlaps: [...modelOverlaps] }, exact);
    }
  }

  restoreLines([head, ...partitions]: readonly string[]): this {
    let answers: Array<[string, string]>;
    [this.nextOrdinal, this.snapshotStart, this.snapshotEnd, this.estimatedRetainedBytes, answers] = JSON.parse(head!);
    for (const [key, answer] of answers) this.priceAnswers.set(key, answer);
    for (const line of partitions) {
      const saved = JSON.parse(line);
      this.partitions.set(`${saved.date}\0${saved.surface}`, { ...saved, apps: new Map(saved.apps), models: new Map(saved.models),
        providers: new Map(saved.providers), accounts: new Map(saved.accounts), modelOverlaps: new Map(saved.modelOverlaps) });
    }
    return this;
  }

  private requestKey(requestId: string): number {
    if (!this.requestIds) throw new Error("row-unique accumulators do not retain request ids");
    const existing = this.requestIds.get(requestId);
    if (existing !== undefined) return existing;
    const key = this.nextRequestId++;
    this.requestIds.set(requestId, key);
    this.estimatedRetainedBytes += ESTIMATED_EXACT_REQUEST_ID_BYTES + requestId.length * 2;
    return key;
  }

  private partitionFor(entry: PersistedUsageEntry): UsagePartition {
    const date = localDateKey(entry.timestamp);
    const dayStart = startOfLocalDay(entry.timestamp);
    const surface = usagePartitionSurface(entry);
    const key = `${date}\0${surface}`;
    let partition = this.partitions.get(key);
    if (!partition) {
      partition = {
        date,
        dayStart,
        surface,
        oldestTimestamp: null,
        legacyUnclassifiedRequests: 0,
        totals: blankTotals(),
        apps: new Map(),
        models: new Map(),
        ...(this.mode === "row-unique" ? { providers: new Map() } : {}),
        accounts: new Map(),
        modelOverlaps: new Map(),
      };
      this.partitions.set(key, partition);
      this.estimatedRetainedBytes += ESTIMATED_PARTITION_BYTES;
    }
    if (Number.isFinite(entry.timestamp)) {
      partition.oldestTimestamp = partition.oldestTimestamp === null
        ? entry.timestamp
        : Math.min(partition.oldestTimestamp, entry.timestamp);
    }
    return partition;
  }

  private addAttributionMetrics(
    breakdown: UsageModelAccumulator,
    attribution: UsageAttribution,
    estimate: AttemptCostEstimate | CostEstimate | null,
  ): void {
    if (attribution.hasUnresolvedRequestedModel) breakdown.hasUnresolvedRequestedModel = true;
    const attempts = attribution.attempts ?? 1;
    breakdown.attemptCount += attempts;
    const displayTotal = usageDisplayTotalTokens(attribution.usage, attribution.totalTokens);
    // Coverage uses the attribution unit and trusts the request log's status: a measured
    // status with a defined display total counts even when that total is an explicit zero.
    // Unreported/unsupported observations keep their numeric contribution where the legacy
    // sums already included it, but never count as known coverage.
    const measured = isMeasuredStatus(attribution.usageStatus) && displayTotal !== undefined;
    if (attribution.usage) {
      breakdown.inputTokens += attribution.usage.inputTokens;
      breakdown.outputTokens += attribution.usage.outputTokens;
      if (tokensPerSecond(attribution.usage.outputTokens, attribution.durationMs ?? 0) !== null) {
        breakdown.throughputOutputTokens += attribution.usage.outputTokens;
        breakdown.throughputDurationMs += attribution.durationMs!;
        breakdown.throughputSamples += attempts;
      }
      const { read, creation, provenance } = cacheObservationFromUsage(
        attribution.usage,
        attribution.cacheProvenance,
      );
      // Only an observation opens the denominator. A synthesized zero and an unreported detail
      // both contribute their tokens to inputTokens and nothing to the cache average, which is
      // the difference between "no cache reads measured" and "no cache reads happened".
      if (provenance === "observed") {
        breakdown.cacheObserved = true;
        breakdown.cacheObservedInputTokens += attribution.usage.inputTokens;
      }
      if (typeof read === "number") breakdown.cacheReadInputTokens += read;
      if (typeof creation === "number") breakdown.cacheCreationInputTokens += creation;
    }
    breakdown.summaryTotalTokens += displayTotal ?? 0;
    if (measured) {
      breakdown.summaryMeasuredAttempts += attempts;
      breakdown.summaryMeasuredTotalTokens += displayTotal!;
    }
    breakdown.dayTotalTokens += displayTotal ?? 0;
    if (measured) {
      breakdown.dayMeasuredAttempts += attempts;
      breakdown.dayMeasuredTotalTokens += displayTotal!;
    }
    if (estimate) breakdown.estimatedCostUsd = (breakdown.estimatedCostUsd ?? 0) + estimate.cost.total;
  }

  private addModelAttribution(
    partition: UsagePartition,
    attribution: UsageAttribution,
    estimate: AttemptCostEstimate | CostEstimate | null,
    ordinal: number,
  ): string {
    const provider = baseProviderLabel(attribution.provider);
    const key = usageModelKey(provider, attribution.model);
    let model = partition.models.get(key);
    if (!model) {
      model = blankModelAccumulator(provider, attribution.model, attribution.resolvedModel, ordinal, this.mode);
      partition.models.set(key, model);
      this.estimatedRetainedBytes += ESTIMATED_BREAKDOWN_BYTES + key.length * 2;
    }
    this.addAttributionMetrics(model, attribution, estimate);
    return key;
  }

  private addProviderAttribution(
    partition: UsagePartition,
    attribution: UsageAttribution,
    estimate: AttemptCostEstimate | CostEstimate | null,
    ordinal: number,
  ): string {
    const providerKey = baseProviderLabel(attribution.provider);
    const providers = partition.providers;
    if (!providers) return providerKey;
    let provider = providers.get(providerKey);
    if (!provider) {
      provider = blankModelAccumulator(providerKey, "", undefined, ordinal, "row-unique");
      providers.set(providerKey, provider);
      this.estimatedRetainedBytes += ESTIMATED_BREAKDOWN_BYTES + providerKey.length * 2;
    }
    this.addAttributionMetrics(provider, attribution, estimate);
    return providerKey;
  }

  private addBreakdownRequest(
    breakdown: UsageModelAccumulator,
    facts: number,
    requestKey: number | null,
  ): void {
    if (breakdown.requestFacts) {
      if (requestKey === null) throw new Error("exact accumulators require request identity");
      const previous = breakdown.requestFacts.get(requestKey);
      breakdown.requestFacts.set(requestKey, (previous ?? 0) | facts);
      if (previous === undefined) this.estimatedRetainedBytes += ESTIMATED_REQUEST_FACT_BYTES;
      return;
    }
    bumpRequestCounts(breakdown.requestCounts, facts);
  }

  private addAccountRequest(account: UsageAccountAccumulator, requestKey: number | null): void {
    if (account.requestIds) {
      if (requestKey === null) throw new Error("exact accumulators require request identity");
      const previousSize = account.requestIds.size;
      account.requestIds.add(requestKey);
      if (account.requestIds.size !== previousSize) {
        this.estimatedRetainedBytes += ESTIMATED_ACCOUNT_REQUEST_BYTES;
      }
      return;
    }
    account.requests += 1;
  }

  private addAccountAttribution(
    partition: UsagePartition,
    attribution: UsageAttribution,
    estimate: AttemptCostEstimate | CostEstimate | null,
    ordinal: number,
  ): string | null {
    const label = accountLabelForAttribution(attribution.provider, attribution.accountLogLabel);
    if (!label) return null;
    let account = partition.accounts.get(label);
    if (!account) {
      account = {
        accountLogLabel: label,
        ambiguous: label === LEGACY_AMBIGUOUS_ACCOUNT_LABEL,
        firstSeen: ordinal,
        requests: 0,
        ...(this.mode === "exact" ? { requestIds: new Set() } : {}),
        attemptCount: 0,
        measuredAttempts: 0,
        reportedAttempts: 0,
        estimatedAttempts: 0,
        unmeteredAttempts: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        reasoningOutputTokens: 0,
        totalTokens: 0,
        pricedAttempts: 0,
        unpricedAttempts: 0,
      };
      partition.accounts.set(label, account);
      this.estimatedRetainedBytes += ESTIMATED_BREAKDOWN_BYTES + label.length * 2;
    }
    const attempts = attribution.attempts ?? 1;
    account.attemptCount += attempts;
    const displayTotal = usageDisplayTotalTokens(attribution.usage, attribution.totalTokens);
    if (displayTotal !== undefined) account.totalTokens += displayTotal;
    if (!isMeasuredStatus(attribution.usageStatus) || displayTotal === undefined) {
      account.unmeteredAttempts += attempts;
      return label;
    }
    account.measuredAttempts += attempts;
    if (attribution.usageStatus === "reported") account.reportedAttempts += attempts;
    else if (attribution.usageStatus === "estimated") account.estimatedAttempts += attempts;
    if (attribution.usage) {
      account.inputTokens += attribution.usage.inputTokens;
      account.outputTokens += attribution.usage.outputTokens;
      const { read, creation } = cacheTokensFromUsage(attribution.usage);
      if (typeof read === "number") account.cacheReadInputTokens += read;
      if (typeof creation === "number") account.cacheCreationInputTokens += creation;
      if (typeof attribution.usage.reasoningOutputTokens === "number") {
        account.reasoningOutputTokens += attribution.usage.reasoningOutputTokens;
      }
    }
    if (estimate) {
      account.pricedAttempts += 1;
      account.estimatedCostUsd = (account.estimatedCostUsd ?? 0) + estimate.cost.total;
    } else {
      account.unpricedAttempts += attempts;
    }
    return label;
  }

  private noteSnapshot(sourceEntry: PersistedUsageEntry): void {
    if (Number.isFinite(sourceEntry.timestamp)) {
      this.snapshotStart = this.snapshotStart === null
        ? sourceEntry.timestamp
        : Math.min(this.snapshotStart, sourceEntry.timestamp);
      this.snapshotEnd = this.snapshotEnd === null
        ? sourceEntry.timestamp
        : Math.max(this.snapshotEnd, sourceEntry.timestamp);
    }
  }

  add(sourceEntry: PersistedUsageEntry): void {
    if (!this.filter?.sourceFilter) this.noteSnapshot(sourceEntry);
    if (this.window && (!Number.isFinite(sourceEntry.timestamp)
      || sourceEntry.timestamp < this.window.since || sourceEntry.timestamp > this.window.until)) return;
    const projected = this.filter ? projectedEntryForFilter(sourceEntry, this.filter) : { entry: sourceEntry, comboOverlap: false };
    if (!projected) return;
    if (this.filter?.sourceFilter) this.noteSnapshot(sourceEntry);
    this.comboOverlap ||= projected.comboOverlap;
    const entry = projected.entry;
    const partition = this.partitionFor(entry);
    if ((!this.filter || this.filter.sourceFilter) && isLegacyCodexUsage(entry)) partition.legacyUnclassifiedRequests += 1;
    const costInfo = computeEntryCost(entry);
    if (!this.filter) this.estimatedRetainedBytes += noteUsagePriceAnswers(entry, this.priceAnswers);
    const displayTotal = usageDisplayTotalTokens(entry.usage, entry.totalTokens);
    bumpStatus(partition.totals, entry.usageStatus);
    if (isMeasuredStatus(entry.usageStatus) && displayTotal === undefined) partition.totals.measuredRequests -= 1;
    partition.totals.attemptCount += usageAttemptCount(entry) ?? 1;
    addTokens(partition.totals, entry, displayTotal);
    addSpendTotals(partition.totals, entry);
    addCacheProvenanceTotals(partition.totals, entry);
    addRequestMetrics(partition.totals, entry);
    addThroughputTotals(partition.totals, entry);
    addEstimatedCost(partition.totals, entry, costInfo);
    const identity = usageAppIdentity(entry);
    // Names come from a request header, so a partition folds any new name past its share into plain unknown.
    const namedKey = usageAppKey(identity);
    const client = identity.name && !partition.apps.has(namedKey) && partition.apps.size >= MAX_PARTITION_APP_KEYS
      ? usageAppKey({ client: identity.client }) : namedKey;
    let app = partition.apps.get(client);
    if (!app) {
      app = blankTotals();
      partition.apps.set(client, app);
      this.estimatedRetainedBytes += ESTIMATED_BREAKDOWN_BYTES;
    }
    bumpStatus(app, entry.usageStatus);
    if (isMeasuredStatus(entry.usageStatus) && displayTotal === undefined) app.measuredRequests -= 1;
    addTokens(app, entry, displayTotal);
    addEstimatedCost(app, entry, costInfo);

    const requestKey = this.mode === "exact" ? this.requestKey(entry.requestId) : null;
    const attributions = usageAttributions(entry);
    const modelFacts = new Map<string, number>();
    const providerFacts = new Map<string, number>();
    const accountLabels = new Set<string>();
    for (let index = 0; index < attributions.length; index++) {
      const attribution = attributions[index]!;
      const estimate = entry.attempts?.length
        ? costInfo.attemptEstimates?.[index] ?? null
        : costInfo.estimate;
      const ordinal = this.nextOrdinal++;
      const displayTotal = usageDisplayTotalTokens(attribution.usage, attribution.totalTokens);
      // Request facts OR repeated rows and rewrite them for combo overlap, so they need an
      // explicit validated-measurement bit rather than deriving it from the raw status.
      const measured = isMeasuredStatus(attribution.usageStatus) && displayTotal !== undefined;
      const attempt = entry.attempts?.[index];
      const facts = (attempt
        ? attemptStatusFact(attempt)
        : requestStatusFact(attribution.usageStatus))
        | (measured ? REQUEST_MEASURED : 0)
        | (estimate ? REQUEST_PRICED : spentNothing(attempt) ? 0 : REQUEST_UNPRICED);
      const modelKey = this.addModelAttribution(partition, attribution, estimate, ordinal);
      modelFacts.set(modelKey, (modelFacts.get(modelKey) ?? 0) | facts);
      if (this.mode === "row-unique") {
        const providerKey = this.addProviderAttribution(partition, attribution, estimate, ordinal);
        providerFacts.set(providerKey, (providerFacts.get(providerKey) ?? 0) | facts);
      }
      const accountLabel = this.addAccountAttribution(partition, attribution, estimate, ordinal);
      if (accountLabel) accountLabels.add(accountLabel);
    }
    for (const [modelKey, facts] of modelFacts) {
      this.addBreakdownRequest(partition.models.get(modelKey)!, facts, requestKey);
    }
    if (partition.providers) {
      for (const [providerKey, facts] of providerFacts) {
        this.addBreakdownRequest(partition.providers.get(providerKey)!, facts, null);
      }
    }
    for (const label of accountLabels) {
      this.addAccountRequest(partition.accounts.get(label)!, requestKey);
    }
    if (this.mode === "row-unique" && modelFacts.size > 1) {
      const models = [...modelFacts].sort(([a], [b]) => a.localeCompare(b));
      const signature = JSON.stringify(models);
      const overlap = partition.modelOverlaps.get(signature);
      if (overlap) {
        overlap.count += 1;
      } else {
        partition.modelOverlaps.set(signature, { models, count: 1 });
        this.estimatedRetainedBytes += ESTIMATED_OVERLAP_BYTES
          + models.length * ESTIMATED_OVERLAP_MODEL_BYTES
          + signature.length * 2;
      }
    }
  }

  summarize(
    range: UsageRange,
    now: number,
    surface: UsageSurface = "all",
  ): UsageSummary & { filter?: UsageFilterEcho } {
    const preset = rangeWindow(range, now);
    const since = this.window?.since ?? preset.since;
    const fixedDays = preset.days;
    const totals = blankTotals();
    const models = new Map<string, UsageModelAccumulator>();
    const providers = new Map<string, UsageModelAccumulator>();
    const apps = new Map<string, UsageSummaryTotals>();
    const accounts = new Map<string, UsageAccountAccumulator>();
    const dayAccumulators = new Map<string, UsageDayAccumulator>();
    const modelOverlaps: UsageModelOverlap[] = [];
    let oldestTimestamp: number | null = null;
    let legacyUnclassifiedRequests = 0;

    for (const partition of this.partitions.values()) {
      if (!usageSurfaceMatches(partition.surface, surface)) continue;
      if (!this.window && since !== null && partition.dayStart < since) continue;
      legacyUnclassifiedRequests += partition.legacyUnclassifiedRequests;
      mergeTotals(totals, partition.totals);
      for (const [client, app] of partition.apps) {
        const combined = apps.get(client) ?? blankTotals();
        mergeTotals(combined, app);
        apps.set(client, combined);
      }
      mergeModelMaps(models, partition.models);
      if (partition.providers) mergeModelMaps(providers, partition.providers);
      modelOverlaps.push(...partition.modelOverlaps.values());
      for (const [label, account] of partition.accounts) {
        const current = accounts.get(label);
        if (current) mergeAccountAccumulator(current, account);
        else accounts.set(label, cloneAccountAccumulator(account));
      }
      if (partition.oldestTimestamp !== null) {
        oldestTimestamp = oldestTimestamp === null
          ? partition.oldestTimestamp
          : Math.min(oldestTimestamp, partition.oldestTimestamp);
      }
      let day = dayAccumulators.get(partition.date);
      if (!day) {
        day = { totals: blankTotals(), models: new Map(), modelOverlaps: [] };
        dayAccumulators.set(partition.date, day);
      }
      mergeTotals(day.totals, partition.totals);
      mergeModelMaps(day.models, partition.models);
      day.modelOverlaps.push(...partition.modelOverlaps.values());
    }
    finalizeCoverage(totals);
    finalizeThroughput(totals);

    const customDates = this.window ? new Set(customWindowDates(this.window)) : null;
    const dayCount = customDates?.size ?? (range === "all" ? dayCountForAllRange(oldestTimestamp, now) : fixedDays);
    const startOfToday = startOfLocalDay(this.window?.until ?? now);
    const firstVisibleDay = new Date(startOfToday);
    firstVisibleDay.setDate(firstVisibleDay.getDate() - dayCount + 1);
    const firstVisibleDate = localDateKey(firstVisibleDay.getTime());
    const lastVisibleDate = localDateKey(startOfToday);
    const visibleDates = customDates ?? new Set<string>();
    for (let offset = dayCount - 1; !customDates && offset >= 0; offset--) {
      const date = new Date(startOfToday);
      date.setDate(date.getDate() - offset);
      visibleDates.add(localDateKey(date.getTime()));
    }
    for (const key of visibleDates) {
      if (!dayAccumulators.has(key)) {
        dayAccumulators.set(key, { totals: blankTotals(), models: new Map(), modelOverlaps: [] });
      }
    }
    const visibleDays = customDates
      ? [...customDates].map(date => [date, dayAccumulators.get(date)!] as const)
      : [...dayAccumulators]
      // All-history totals, models, providers, and accounts still cover every
      // retained row. Only the chart buckets are bounded so one malformed or
      // ancient timestamp cannot synthesize an enormous JSON response.
      .filter(([date]) => range !== "all"
        || (date >= firstVisibleDate && date <= lastVisibleDate))
      .sort(([a], [b]) => a.localeCompare(b));
    const days = visibleDays
      .map(([date, day]): UsageDay => ({
        date,
        requests: day.totals.requests,
        measuredRequests: day.totals.measuredRequests,
        reportedRequests: day.totals.reportedRequests,
        totalTokens: day.totals.totalTokens,
        estimatedCostUsd: day.totals.estimatedCostUsd,
        models: buildDayModels(day.models, day.modelOverlaps),
      }));

    const summary: UsageSummary = {
      range,
      surface,
      since,
      ...(this.window ? { customWindow: true as const, until: this.window.until } : {}),
      generatedAt: now,
      summary: totals,
      days,
      models: buildUsageModels(models, totals.totalTokens, modelOverlaps),
      providers: buildUsageProviders(this.mode === "row-unique" ? providers : models, totals.totalTokens),
      apps: foldUsageAppRows(apps, totals.totalTokens),
      accounts: buildUsageAccounts(accounts),
      ...(this.filter?.sourceFilter ? { sourceFilter: { client: this.filter.sourceFilter.client,
        device: { ...this.filter.sourceFilter.device } }, legacyUnclassifiedRequests } : this.filter ? {} : { legacyUnclassifiedRequests }),
    };
    if (!this.filter) return summary;
    const matches = (provider: string, model: string): boolean =>
      filterMatchesAttribution(this.filter!, provider, model);
    const retainedModels = summary.models.filter(row => matches(row.provider, row.model));
    const retainedProviders = new Set(retainedModels.map(row => row.provider));
    return {
      ...summary,
      days: summary.days.map(day => ({
        ...day,
        models: day.models.filter(row => matches(row.provider, row.model)),
      })),
      models: retainedModels,
      providers: summary.providers.filter(row => retainedProviders.has(row.provider)),
      accounts: this.filter.provider === null && this.filter.model === null
        ? summary.accounts
        : [],
      filter: {
        provider: this.filter.provider,
        model: this.filter.model,
        apiKeyId: this.filter.apiKeyId,
        ...(this.filter.classifierStage !== undefined ? { classifierStage: this.filter.classifierStage } : {}),
        matched: summary.summary.requests > 0,
        comboOverlap: this.comboOverlap,
      },
    };
  }
}

export function createUsageSummaryAccumulator(options?: {
  filter?: UsageSummaryFilterInput;
  mode?: UsageAccumulatorMode;
  window?: UsageTimeWindow;
}): UsageSummaryAccumulator {
  return new StreamingUsageSummaryAccumulator(options);
}

/** Rebuild whole-ledger totals from the lines the same code saved; the caller has checked they are intact. */
export function restoreUsageSummaryAccumulator(lines: readonly string[]): UsageSummaryAccumulator {
  return new StreamingUsageSummaryAccumulator({ mode: "row-unique" }).restoreLines(lines);
}

export function summarizeUsage(
  entries: PersistedUsageEntry[],
  range: UsageRange,
  now: number,
  surface: UsageSurface = "all",
): UsageSummary {
  const accumulator = createUsageSummaryAccumulator();
  for (const entry of entries) accumulator.add(entry);
  return accumulator.summarize(range, now, surface);
}

function normalizeFilterValue(input: string | null | undefined): string | null {
  const trimmed = typeof input === "string" ? input.trim() : "";
  return trimmed === "" ? null : trimmed.toLowerCase();
}

function normalizeExactFilterValue(input: string | null | undefined): string | null {
  const trimmed = typeof input === "string" ? input.trim() : "";
  return trimmed === "" ? null : trimmed;
}

/**
 * Narrow an already-summarised window to one provider and/or model.
 *
 * The compatibility wrapper feeds source rows through a filter-bound streaming
 * accumulator. The management route can use the same accumulator directly and
 * still keep filtered results outside its unfiltered `range:surface` cache.
 *
 * Totals are recomputed from the retained rows. For combo traffic a request is
 * counted once per participating model, so a filtered request count can exceed
 * the number of distinct requests; `comboOverlap` reports when that is
 * possible. Cost is unaffected — combo cost is attributed per attempt, so it
 * partitions across models rather than repeating.
 *
 * `accounts` is emptied whenever a filter is active: account rows are not
 * provider-partitioned in a way this projection could honestly re-derive, and
 * unfiltered account totals sitting beside filtered model totals would invite
 * exactly the wrong reading.
 */
export function projectUsageSummary<T extends UsageSummary>(
  summary: T,
  filter: UsageSummaryFilterInput,
  entries?: PersistedUsageEntry[],
): T & { filter?: UsageFilterEcho } {
  const provider = normalizeFilterValue(filter.provider);
  const model = normalizeFilterValue(filter.model);
  const apiKeyId = normalizeExactFilterValue(filter.apiKeyId);
  if (provider === null && model === null && apiKeyId === null && !filter.sourceFilter && filter.classifierStage === undefined) return summary;
  const accumulator = createUsageSummaryAccumulator({
    filter: { provider, model, apiKeyId, ...(filter.classifierStage !== undefined ? { classifierStage: filter.classifierStage } : {}), ...(filter.sourceFilter ? { sourceFilter: filter.sourceFilter } : {}),
      ...(filter.configuredApiKeyIds ? { configuredApiKeyIds: filter.configuredApiKeyIds } : {}) },
    ...(summary.customWindow && summary.since !== null && summary.until !== undefined
      ? { window: { since: summary.since, until: summary.until } } : {}),
  });
  for (const entry of entries ?? []) accumulator.add(entry);
  const projected = accumulator.summarize(summary.range, summary.generatedAt, summary.surface);
  // The unfiltered count describes every row; a filtered projection carries it only when the
  // filter is a source filter that recounted it, exactly as the accumulator's own output does.
  const { legacyUnclassifiedRequests: _unfilteredLegacy, ...unfiltered } = summary;
  return {
    ...unfiltered as T,
    summary: projected.summary,
    days: projected.days,
    models: projected.models,
    providers: projected.providers,
    apps: projected.apps,
    accounts: projected.accounts,
    ...(projected.sourceFilter ? { sourceFilter: projected.sourceFilter, legacyUnclassifiedRequests: projected.legacyUnclassifiedRequests } : {}),
    filter: projected.filter,
  };
}
