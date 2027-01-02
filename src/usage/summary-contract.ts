import type { ClassifierStageFilter } from "./classifier-stage";
import type { UsageAppSummary } from "./app-breakdown";
import type { UsageSourceFilter } from "./source-filter";
import type { UsageTimeWindow } from "./time-range";
import type { CacheTelemetryProvenance, PersistedUsageEntry, UsageStatus } from "./log";

/** Canonical range members shared by cache warm-up, invalidation, and summary APIs. */
export const USAGE_RANGES = ["today", "7d", "30d", "all"] as const;
export type UsageRange = typeof USAGE_RANGES[number];
export const USAGE_SURFACES = ["all", "codex", "claude", "grok"] as const;
export type UsageSurface = typeof USAGE_SURFACES[number];
/** Maximum number of calendar buckets returned by the all-history chart. */
export const MAX_USAGE_DAY_BUCKETS = 366;
export const DAY_MS = 86_400_000;
export const MAX_USAGE_MODEL_BREAKDOWN_ROWS = 256;
/** Bumped when cached aggregates cannot reconstruct accumulator output (`saved-totals.ts`). */
export const USAGE_SUMMARY_SHAPE_VERSION = 4;
/** Internal coverage evidence on merged totals. Keep it out of JSON and passive Link responses. */
export const HAS_UNPRICED_ATTEMPT = Symbol("hasUnpricedAttempt");
export const LEGACY_AMBIGUOUS_ACCOUNT_LABEL = "legacy-ambiguous";

export const REQUEST_REPORTED = 1 << 0;
export const REQUEST_ESTIMATED = 1 << 1;
export const REQUEST_UNREPORTED = 1 << 2;
export const REQUEST_UNSUPPORTED = 1 << 3;
export const REQUEST_PRICED = 1 << 4;
export const REQUEST_UNPRICED = 1 << 5;
export const REQUEST_MEASURED = 1 << 6;
export const REQUEST_STATUS_MASK = REQUEST_REPORTED | REQUEST_ESTIMATED | REQUEST_UNREPORTED | REQUEST_UNSUPPORTED;

// Retained-size estimates intentionally favor over-counting so memory-budget checks stay O(1).
export const ESTIMATED_ACCUMULATOR_BASE_BYTES = 2_048;
export const ESTIMATED_PARTITION_BYTES = 1_024;
export const ESTIMATED_BREAKDOWN_BYTES = 1_024;
export const ESTIMATED_EXACT_REQUEST_ID_BYTES = 1_024;
export const ESTIMATED_REQUEST_FACT_BYTES = 512;
export const ESTIMATED_ACCOUNT_REQUEST_BYTES = 256;
export const ESTIMATED_OVERLAP_BYTES = 128;
export const ESTIMATED_OVERLAP_MODEL_BYTES = 256;

export interface UsageSummaryTotals {
  [HAS_UNPRICED_ATTEMPT]?: true;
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
  estimatedCostUsd: number;
  pricedRequests: number;
  unpricedRequests: number;
  unmeteredRequests: number;
  sends?: number;
  settledSends?: number;
  unresolvedSends?: number;
  spendRequests?: number;
  cacheObservedInputTokens?: number;
  cacheObservedRequests?: number;
  cacheSynthesizedRequests?: number;
  cacheUnknownRequests?: number;
  nonReadInputTokens?: number;
  nonReadInputRequests?: number;
  breakdownRequests?: number;
  durationMs?: number;
  durationSamples?: number;
  throughputOutputTokens?: number;
  throughputDurationMs?: number;
  throughputSamples?: number;
  throughputTokensPerSec?: number;
}

export interface UsageDay {
  date: string;
  requests: number;
  measuredRequests: number;
  reportedRequests: number;
  totalTokens: number;
  estimatedCostUsd: number;
  models: UsageDayModel[];
}

export interface UsageDayModel {
  model: string;
  provider: string;
  hasUnresolvedRequestedModel?: true;
  requests: number;
  attemptCount: number;
  measuredAttempts?: number;
  measuredTotalTokens?: number;
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheHitRate?: number | null;
  cacheObservedInputTokens?: number;
  estimatedCostUsd?: number;
}

export interface UsageProvider {
  provider: string;
  requests: number;
  attemptCount: number;
  measuredAttempts?: number;
  measuredTotalTokens?: number;
  measuredRequests: number;
  reportedRequests: number;
  estimatedRequests: number;
  totalTokens: number;
  inputTokens?: number;
  outputTokens?: number;
  throughputTokensPerSec?: number;
  throughputSamples?: number;
  cachedInputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheHitRate?: number | null;
  cacheObservedInputTokens?: number;
  priceCoverageRatio?: number;
  pricedRequests?: number;
  unpricedRequests?: number;
  shareRatio: number;
  estimatedCostUsd?: number;
}

export interface UsageModel extends UsageProvider {
  model: string;
  hasUnresolvedRequestedModel?: true;
  resolvedModel?: string;
  inputTokens: number;
  outputTokens: number;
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

export interface UsageFilterEcho {
  provider: string | null;
  model: string | null;
  apiKeyId: string | null;
  classifierStage?: ClassifierStageFilter;
  matched: boolean;
  comboOverlap: boolean;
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
  durationMs?: number;
  cacheProvenance?: CacheTelemetryProvenance;
  attempts?: number;
}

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
  hasUnpricedAttempt?: true;
  date: string;
  dayStart: number;
  surface: UsagePartitionSurface;
  oldestTimestamp: number | null;
  legacyUnclassifiedRequests: number;
  totals: UsageSummaryTotals;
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
  classifierStage?: ClassifierStageFilter;
  sourceFilter?: UsageSourceFilter;
  configuredApiKeyIds?: readonly string[];
  configuredApiKeyIdSet?: ReadonlySet<string>;
}

export interface UsageSummaryAccumulator {
  add(entry: PersistedUsageEntry): void;
  clone(): UsageSummaryAccumulator;
  noteLedgerSpan(start: number | null, end: number | null): void;
  summarize(range: UsageRange, now: number, surface?: UsageSurface): UsageSummary & { filter?: UsageFilterEcho };
  readonly snapshotWindow: { start: number | null; end: number | null };
  readonly priceAnswers: ReadonlyMap<string, string>;
  saveLines(): Iterable<string>;
  readonly estimatedBytes: number;
}

export function parseRange(input: string | null | undefined): UsageRange {
  if (input === "today" || input === "1d") return "today";
  if (input === "7d" || input === "30d" || input === "all") return input;
  return "30d";
}

export function parseUsageSurface(input: string | null | undefined): UsageSurface {
  return input === "codex" || input === "claude" || input === "grok" ? input : "all";
}

export function startOfLocalDay(ts: number): number {
  const d = new Date(ts);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

export function rangeWindow(range: UsageRange, now: number): { since: number | null; days: number } {
  if (range === "today") return { since: startOfLocalDay(now), days: 1 };
  if (range === "7d" || range === "30d") {
    const days = range === "7d" ? 7 : 30;
    const start = new Date(startOfLocalDay(now));
    start.setDate(start.getDate() - (days - 1));
    return { since: start.getTime(), days };
  }
  return { since: null, days: 0 };
}

export function localDateKey(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getFullYear()).padStart(4, "0")}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function dayCountForAllRange(oldest: number | null, now: number): number {
  if (oldest === null) return 1;
  // A damaged log row can hold a timestamp outside the Date range, so bound it first.
  const first = Math.min(now, Math.max(oldest, now - MAX_USAGE_DAY_BUCKETS * DAY_MS));
  const days = Math.round((startOfLocalDay(now) - startOfLocalDay(first)) / DAY_MS) + 1;
  return Math.min(MAX_USAGE_DAY_BUCKETS, days);
}

export function customWindowDates(window: UsageTimeWindow): string[] {
  const start = startOfLocalDay(window.since);
  const date = new Date(startOfLocalDay(window.until));
  const dates: string[] = [];
  while (date.getTime() >= start && dates.length < MAX_USAGE_DAY_BUCKETS) {
    dates.push(localDateKey(date.getTime()));
    const previous = date.getTime();
    date.setDate(date.getDate() - 1);
    date.setHours(0, 0, 0, 0);
    // A skipped civil day can normalize back to this midnight; step through the prior instant.
    if (date.getTime() >= previous) { date.setTime(previous - 1); date.setHours(0, 0, 0, 0); }
  }
  return dates.reverse();
}

export function normalizeFilterValue(input: string | null | undefined, lowercase = true): string | null {
  const trimmed = typeof input === "string" ? input.trim() : "";
  return trimmed === "" ? null : lowercase ? trimmed.toLowerCase() : trimmed;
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
