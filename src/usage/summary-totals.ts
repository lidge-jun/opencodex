import { canonicalAntigravityUsageModel } from "../providers/antigravity-models";
import { baseProviderLabel } from "../providers/label";
import { cacheObservationFromUsage, cacheTokensFromUsage } from "./cache-provenance";
import { isMeasuredStatus, tokensPerSecond } from "./cost";
import { isCodexUsageAccountLogLabel, type PersistedUsageEntry, type UsageStatus } from "./log";
import {
  LEGACY_AMBIGUOUS_ACCOUNT_LABEL, REQUEST_ESTIMATED, REQUEST_MEASURED, REQUEST_PRICED,
  REQUEST_REPORTED, REQUEST_STATUS_MASK, REQUEST_UNPRICED, REQUEST_UNREPORTED, REQUEST_UNSUPPORTED,
  type NormalizedUsageFilter, type UsageModelAccumulator, type UsageRequestCounts, type UsageSummaryTotals,
} from "./summary-contract";

const REQUIRED_TOTAL_KEYS = [
  "requests", "attemptCount", "measuredRequests", "reportedRequests", "unreportedRequests",
  "unsupportedRequests", "estimatedRequests", "inputTokens", "outputTokens", "cachedInputTokens",
  "cacheReadInputTokens", "cacheCreationInputTokens", "reasoningOutputTokens", "totalTokens",
  "estimatedCostUsd", "pricedRequests", "unpricedRequests", "unmeteredRequests",
] as const;

const OPTIONAL_TOTAL_KEYS = [
  "sends", "settledSends", "unresolvedSends", "spendRequests", "cacheObservedInputTokens",
  "cacheObservedRequests", "cacheSynthesizedRequests", "cacheUnknownRequests",
  "nonReadInputTokens", "nonReadInputRequests", "breakdownRequests", "durationMs",
  "durationSamples", "throughputOutputTokens", "throughputDurationMs", "throughputSamples",
] as const;

export function blankTotals(): UsageSummaryTotals {
  return {
    requests: 0, attemptCount: 0, measuredRequests: 0, reportedRequests: 0, unreportedRequests: 0,
    unsupportedRequests: 0, estimatedRequests: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: 0,
    cacheReadInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0,
    coverageRatio: 0, estimatedCostUsd: 0, pricedRequests: 0, unpricedRequests: 0, unmeteredRequests: 0,
    sends: 0, settledSends: 0, unresolvedSends: 0, spendRequests: 0, cacheObservedInputTokens: 0,
    cacheObservedRequests: 0, cacheSynthesizedRequests: 0, cacheUnknownRequests: 0, nonReadInputTokens: 0,
    nonReadInputRequests: 0, breakdownRequests: 0, durationMs: 0, durationSamples: 0,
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

export function addSpendTotals(totals: UsageSummaryTotals, entry: Pick<PersistedUsageEntry, "spend">): void {
  const spend = entry.spend;
  if (!spend) return;
  totals.sends = (totals.sends ?? 0) + spend.sends;
  totals.settledSends = (totals.settledSends ?? 0) + spend.settled;
  totals.unresolvedSends = (totals.unresolvedSends ?? 0) + spend.unresolved;
  totals.spendRequests = (totals.spendRequests ?? 0) + 1;
}

export function addCacheProvenanceTotals(
  totals: UsageSummaryTotals,
  entry: Pick<PersistedUsageEntry, "usage" | "cacheProvenance">,
): void {
  const { provenance } = cacheObservationFromUsage(entry.usage, entry.cacheProvenance);
  if (provenance === "observed") {
    totals.cacheObservedRequests = (totals.cacheObservedRequests ?? 0) + 1;
    totals.cacheObservedInputTokens = (totals.cacheObservedInputTokens ?? 0) + (entry.usage?.inputTokens ?? 0);
  } else if (provenance === "synthesized") {
    totals.cacheSynthesizedRequests = (totals.cacheSynthesizedRequests ?? 0) + 1;
  } else {
    totals.cacheUnknownRequests = (totals.cacheUnknownRequests ?? 0) + 1;
  }
}

export function addRequestMetrics(totals: UsageSummaryTotals, entry: PersistedUsageEntry): void {
  if (Number.isFinite(entry.durationMs) && entry.durationMs >= 0) {
    totals.durationMs = (totals.durationMs ?? 0) + entry.durationMs;
    totals.durationSamples = (totals.durationSamples ?? 0) + 1;
  }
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

export function finalizeCoverage(totals: UsageSummaryTotals): void {
  totals.coverageRatio = totals.requests === 0 ? 0 : totals.measuredRequests / totals.requests;
}

export function addThroughputTotals(totals: UsageSummaryTotals, entry: PersistedUsageEntry): void {
  const samples = entry.attempts?.length
    ? entry.attempts : [{ usage: entry.usage, durationMs: entry.durationMs, merged: undefined }];
  for (const sample of samples) {
    if (!sample.usage || tokensPerSecond(sample.usage.outputTokens, sample.durationMs) === null) continue;
    totals.throughputOutputTokens = (totals.throughputOutputTokens ?? 0) + sample.usage.outputTokens;
    totals.throughputDurationMs = (totals.throughputDurationMs ?? 0) + sample.durationMs + (sample.merged?.durationMs ?? 0);
    totals.throughputSamples = (totals.throughputSamples ?? 0) + 1 + (sample.merged?.attempts ?? 0);
  }
}

export function finalizeThroughput(totals: UsageSummaryTotals): void {
  if ((totals.throughputDurationMs ?? 0) <= 0) return;
  totals.throughputTokensPerSec = tokensPerSecond(totals.throughputOutputTokens ?? 0, totals.throughputDurationMs!) ?? undefined;
}

function mergeOptionalTotal(target: number | undefined, source: number | undefined): number | undefined {
  return target === undefined && source === undefined ? undefined : (target ?? 0) + (source ?? 0);
}

export function mergeTotals(target: UsageSummaryTotals, source: UsageSummaryTotals): void {
  for (const key of REQUIRED_TOTAL_KEYS) target[key] += source[key];
  for (const key of OPTIONAL_TOTAL_KEYS) target[key] = mergeOptionalTotal(target[key], source[key]);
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
  return { requests: 0, measuredRequests: 0, reportedRequests: 0, estimatedRequests: 0, pricedRequests: 0, unpricedRequests: 0 };
}

export function bumpRequestCounts(counts: UsageRequestCounts, facts: number, amount = 1): void {
  counts.requests += amount;
  const status = statusFromRequestFacts(facts);
  if ((facts & REQUEST_MEASURED) !== 0) counts.measuredRequests += amount;
  if (status === "reported") counts.reportedRequests += amount;
  else if (status === "estimated") counts.estimatedRequests += amount;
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
  for (const [requestId, facts] of source) target.set(requestId, (target.get(requestId) ?? 0) | facts);
}

export function requestCountsFor(model: UsageModelAccumulator): UsageRequestCounts {
  if (!model.requestFacts) return model.requestCounts;
  const counts = blankRequestCounts();
  for (const facts of model.requestFacts.values()) bumpRequestCounts(counts, facts);
  return counts;
}

export function usageModelIdentity(
  provider: string,
  model: string,
  resolvedModel?: string,
): { model: string; resolvedModel?: string } {
  if (baseProviderLabel(provider) !== "google-antigravity") {
    return resolvedModel ? { model, resolvedModel } : { model };
  }
  const fromModel = canonicalAntigravityUsageModel(model);
  const fromResolved = resolvedModel ? canonicalAntigravityUsageModel(resolvedModel) : undefined;
  const canonical = fromModel !== model
    ? fromModel
    : (fromResolved && fromResolved !== resolvedModel ? fromResolved : fromModel);
  return { model: canonical };
}

export const usageModelKey = (providerKey: string, model: string): string => `${providerKey}\0${model}`;

function legacyCodexAccountLabel(provider: string): string | null {
  if (baseProviderLabel(provider) !== "openai") return null;
  return provider.match(/-(main|p[a-f0-9]{6})$/)?.[1] ?? LEGACY_AMBIGUOUS_ACCOUNT_LABEL;
}

/** An explicitly stamped label of EITHER family is authoritative for any provider. */
export function accountLabelForAttribution(provider: string, explicit: unknown): string | null {
  return isCodexUsageAccountLogLabel(explicit) ? explicit : legacyCodexAccountLabel(provider);
}

export function filterMatchesAttribution(filter: NormalizedUsageFilter, provider: string, model: string): boolean {
  if (filter.provider !== null && baseProviderLabel(provider).toLowerCase() !== filter.provider) return false;
  return filter.model === null || model.toLowerCase() === filter.model;
}
