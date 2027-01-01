import { foldUsageAppRows } from "./app-breakdown";
import { tokensPerSecond } from "./cost";
import { calculateCacheHitRate } from "./entry-cost";
import type { UsageTimeWindow } from "./time-range";
import {
  customWindowDates, dayCountForAllRange, HAS_UNPRICED_ATTEMPT, localDateKey, MAX_USAGE_MODEL_BREAKDOWN_ROWS, rangeWindow,
  startOfLocalDay, usageSurfaceMatches,
  type NormalizedUsageFilter, type UsageAccount, type UsageAccountAccumulator,
  type UsageAccumulatorMode, type UsageDay, type UsageDayAccumulator, type UsageDayModel,
  type UsageFilterEcho, type UsageModel, type UsageModelAccumulator, type UsageModelOverlap,
  type UsagePartition, type UsageProvider, type UsageRange, type UsageSummary,
  type UsageSummaryTotals, type UsageSurface,
} from "./summary-contract";
import {
  blankTotals, bumpRequestCounts, filterMatchesAttribution, finalizeCoverage, finalizeThroughput,
  mergeTotals, requestCountsFor, usageModelKey,
} from "./summary-totals";
import {
  blankModelAccumulator, cloneAccountAccumulator, cloneModelAccumulator, mergeAccountAccumulator,
  mergeModelAccumulator, mergeModelMaps,
} from "./summary-fold";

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

function buildBreakdownMetrics(acc: UsageModelAccumulator, totalTokens: number): UsageProvider & { inputTokens: number; outputTokens: number } {
  const counts = requestCountsFor(acc);
  const requests = counts.requests;
  return {
    provider: acc.provider,
    requests,
    attemptCount: acc.attemptCount,
    measuredAttempts: acc.summaryMeasuredAttempts,
    measuredTotalTokens: acc.summaryMeasuredTotalTokens,
    measuredRequests: counts.measuredRequests,
    reportedRequests: counts.reportedRequests,
    estimatedRequests: counts.estimatedRequests,
    totalTokens: acc.summaryTotalTokens,
    inputTokens: acc.inputTokens,
    outputTokens: acc.outputTokens,
    ...(acc.throughputDurationMs > 0
      ? {
          throughputTokensPerSec: tokensPerSecond(acc.throughputOutputTokens, acc.throughputDurationMs) ?? undefined,
          throughputSamples: acc.throughputSamples,
        }
      : {}),
    cachedInputTokens: acc.cacheReadInputTokens,
    cacheReadInputTokens: acc.cacheReadInputTokens,
    cacheCreationInputTokens: acc.cacheCreationInputTokens,
    cacheHitRate: calculateCacheHitRate(acc.cacheObserved, acc.cacheObservedInputTokens, acc.cacheReadInputTokens),
    cacheObservedInputTokens: acc.cacheObservedInputTokens,
    priceCoverageRatio: requests > 0 ? counts.pricedRequests / requests : 0,
    pricedRequests: counts.pricedRequests,
    unpricedRequests: counts.unpricedRequests,
    shareRatio: totalTokens === 0 ? 0 : acc.summaryTotalTokens / totalTokens,
    ...(acc.estimatedCostUsd !== undefined ? { estimatedCostUsd: acc.estimatedCostUsd } : {}),
  };
}

function buildDayModels(models: Map<string, UsageModelAccumulator>, overlaps: readonly UsageModelOverlap[]): UsageDayModel[] {
  const sorted = [...models.values()].sort((a, b) => requestCountsFor(b).requests - requestCountsFor(a).requests || a.firstSeen - b.firstSeen);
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
  const sorted = [...models.values()].sort((a, b) => requestCountsFor(b).requests - requestCountsFor(a).requests || a.firstSeen - b.firstSeen);
  return retainedModelAccumulators(sorted, overlaps).map(model => ({
    ...buildBreakdownMetrics(model, totalTokens),
    model: model.model,
    ...(model.hasUnresolvedRequestedModel ? { hasUnresolvedRequestedModel: true as const } : {}),
    ...(model.resolvedModel ? { resolvedModel: model.resolvedModel } : {}),
  }));
}

function buildUsageProviders(models: Map<string, UsageModelAccumulator>, totalTokens: number): UsageProvider[] {
  const providers = new Map<string, UsageModelAccumulator>();
  for (const model of models.values()) {
    const current = providers.get(model.provider);
    if (current) mergeModelAccumulator(current, model);
    else providers.set(model.provider, cloneModelAccumulator(model));
  }
  return [...providers.values()]
    .sort((a, b) => requestCountsFor(b).requests - requestCountsFor(a).requests || a.firstSeen - b.firstSeen)
    .map(provider => buildBreakdownMetrics(provider, totalTokens));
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

interface MergedPartitions {
  totals: UsageSummaryTotals;
  models: Map<string, UsageModelAccumulator>;
  providers: Map<string, UsageModelAccumulator>;
  apps: Map<string, UsageSummaryTotals>;
  accounts: Map<string, UsageAccountAccumulator>;
  dayAccumulators: Map<string, UsageDayAccumulator>;
  modelOverlaps: UsageModelOverlap[];
  oldestTimestamp: number | null;
  legacyUnclassifiedRequests: number;
}

function mergeVisiblePartitions(
  partitions: Iterable<UsagePartition>,
  surface: UsageSurface,
  since: number | null,
  hasWindow: boolean,
): MergedPartitions {
  const totals = blankTotals();
  const models = new Map<string, UsageModelAccumulator>();
  const providers = new Map<string, UsageModelAccumulator>();
  const apps = new Map<string, UsageSummaryTotals>();
  const accounts = new Map<string, UsageAccountAccumulator>();
  const dayAccumulators = new Map<string, UsageDayAccumulator>();
  const modelOverlaps: UsageModelOverlap[] = [];
  let oldestTimestamp: number | null = null;
  let legacyUnclassifiedRequests = 0;

  for (const partition of partitions) {
    if (!usageSurfaceMatches(partition.surface, surface)) continue;
    if (!hasWindow && since !== null && partition.dayStart < since) continue;
    legacyUnclassifiedRequests += partition.legacyUnclassifiedRequests;
    mergeTotals(totals, partition.totals);
    if (partition.hasUnpricedAttempt && !totals[HAS_UNPRICED_ATTEMPT]) {
      Object.defineProperty(totals, HAS_UNPRICED_ATTEMPT, { value: true });
    }
    if (partition.hasUnpricedAttempt && !partition.totals.requests) continue;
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
      oldestTimestamp = oldestTimestamp === null ? partition.oldestTimestamp : Math.min(oldestTimestamp, partition.oldestTimestamp);
    }
    let day = dayAccumulators.get(partition.date);
    if (!day) { day = { totals: blankTotals(), models: new Map(), modelOverlaps: [] }; dayAccumulators.set(partition.date, day); }
    mergeTotals(day.totals, partition.totals);
    mergeModelMaps(day.models, partition.models);
    day.modelOverlaps.push(...partition.modelOverlaps.values());
  }
  finalizeCoverage(totals);
  finalizeThroughput(totals);
  return { totals, models, providers, apps, accounts, dayAccumulators, modelOverlaps, oldestTimestamp, legacyUnclassifiedRequests };
}

function buildVisibleDays(
  dayAccumulators: Map<string, UsageDayAccumulator>,
  range: UsageRange,
  fixedDays: number,
  oldestTimestamp: number | null,
  now: number,
  window: UsageTimeWindow | undefined,
): UsageDay[] {
  const customDates = window ? new Set(customWindowDates(window)) : null;
  const dayCount = customDates?.size ?? (range === "all" ? dayCountForAllRange(oldestTimestamp, now) : fixedDays);
  const startOfToday = startOfLocalDay(window?.until ?? now);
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
    if (!dayAccumulators.has(key)) dayAccumulators.set(key, { totals: blankTotals(), models: new Map(), modelOverlaps: [] });
  }
  const visibleDays = customDates
    ? [...customDates].map(date => [date, dayAccumulators.get(date)!] as const)
    : [...dayAccumulators]
      .filter(([date]) => range !== "all" || (date >= firstVisibleDate && date <= lastVisibleDate))
      .sort(([a], [b]) => a.localeCompare(b));
  return visibleDays.map(([date, day]): UsageDay => ({
    date,
    requests: day.totals.requests,
    measuredRequests: day.totals.measuredRequests,
    reportedRequests: day.totals.reportedRequests,
    totalTokens: day.totals.totalTokens,
    estimatedCostUsd: day.totals.estimatedCostUsd,
    models: buildDayModels(day.models, day.modelOverlaps),
  }));
}

export function buildUsageSummary(
  partitions: Iterable<UsagePartition>,
  range: UsageRange,
  now: number,
  surface: UsageSurface,
  mode: UsageAccumulatorMode,
  window: UsageTimeWindow | undefined,
  filter: NormalizedUsageFilter | null,
  comboOverlap: boolean,
): UsageSummary & { filter?: UsageFilterEcho } {
  const preset = rangeWindow(range, now);
  const since = window?.since ?? preset.since;
  const merged = mergeVisiblePartitions(partitions, surface, since, Boolean(window));
  const summary: UsageSummary = {
    range, surface, since,
    ...(window ? { customWindow: true as const, until: window.until } : {}),
    generatedAt: now,
    summary: merged.totals,
    days: buildVisibleDays(merged.dayAccumulators, range, preset.days, merged.oldestTimestamp, now, window),
    models: buildUsageModels(merged.models, merged.totals.totalTokens, merged.modelOverlaps),
    providers: buildUsageProviders(mode === "row-unique" ? merged.providers : merged.models, merged.totals.totalTokens),
    apps: foldUsageAppRows(merged.apps, merged.totals.totalTokens),
    accounts: buildUsageAccounts(merged.accounts),
    ...(filter?.sourceFilter
      ? { sourceFilter: { client: filter.sourceFilter.client, device: { ...filter.sourceFilter.device } }, legacyUnclassifiedRequests: merged.legacyUnclassifiedRequests }
      : filter ? {} : { legacyUnclassifiedRequests: merged.legacyUnclassifiedRequests }),
  };
  if (!filter) return summary;
  const matches = (provider: string, model: string): boolean => filterMatchesAttribution(filter, provider, model);
  const retainedModels = summary.models.filter(row => matches(row.provider, row.model));
  const retainedProviders = new Set(retainedModels.map(row => row.provider));
  return {
    ...summary,
    days: summary.days.map(day => ({ ...day, models: day.models.filter(row => matches(row.provider, row.model)) })),
    models: retainedModels,
    providers: summary.providers.filter(row => retainedProviders.has(row.provider)),
    accounts: filter.provider === null && filter.model === null ? summary.accounts : [],
    filter: {
      provider: filter.provider, model: filter.model, apiKeyId: filter.apiKeyId,
      ...(filter.classifierStage !== undefined ? { classifierStage: filter.classifierStage } : {}),
      matched: summary.summary.requests > 0, comboOverlap,
    },
  };
}
