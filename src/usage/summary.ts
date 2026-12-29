import { cacheObservationFromUsage, cacheTokensFromUsage } from "./cache-provenance";
import { matchesClassifierStage } from "./classifier-stage";
import { calculateCacheHitRate, computeEntryCost, type EntryCostInfo } from "./entry-cost";
import type { PersistedUsageEntry } from "./log";
import { isUnresolvedRequestedModel } from "./model-identity";
import { noteUsagePriceAnswers } from "./price-answers";
import { isLegacyCodexUsage, matchesUsageSource, snapshotConfiguredKeyIds } from "./source-filter";
import {
  ESTIMATED_ACCUMULATOR_BASE_BYTES, ESTIMATED_EXACT_REQUEST_ID_BYTES, ESTIMATED_PARTITION_BYTES,
  localDateKey, normalizeFilterValue, startOfLocalDay, usagePartitionSurface,
  type NormalizedUsageFilter, type UsageAccumulatorMode, type UsageAttribution, type UsageFilterEcho,
  type UsagePartition, type UsageRange, type UsageSummary, type UsageSummaryAccumulator,
  type UsageSummaryFilterInput, type UsageSurface,
} from "./summary-contract";
import { clonePartitionMap, foldEntryAttributions, foldPartitionTotals } from "./summary-fold";
import { buildUsageSummary } from "./summary-rows";
import {
  attemptStatusFact, blankTotals, filterMatchesAttribution, statusFromRequestFacts, usageModelIdentity,
} from "./summary-totals";
import type { UsageTimeWindow } from "./time-range";
import { usageDisplayTotalTokens } from "./totals";

export { calculateCacheHitRate, computeEntryCost, type EntryCostInfo };
export { cacheObservationFromUsage, cacheTokensFromUsage };
export {
  MAX_USAGE_DAY_BUCKETS, MAX_USAGE_MODEL_BREAKDOWN_ROWS, USAGE_RANGES, USAGE_SUMMARY_SHAPE_VERSION,
  USAGE_SURFACES, parseRange, parseUsageSurface, rangeWindow,
  type UsageAccount, type UsageAccumulatorMode, type UsageAttribution, type UsageDay, type UsageDayModel,
  type UsageFilterEcho, type UsageModel, type UsageProvider, type UsageRange, type UsageSummary,
  type UsageSummaryAccumulator, type UsageSummaryFilterInput, type UsageSummaryTotals, type UsageSurface,
} from "./summary-contract";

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
      if (typeof cache.read === "number") { cachedInputTokens += cache.read; cacheReadInputTokens += cache.read; }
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
    if (attemptTotal !== undefined) { hasTotalTokens = true; totalTokens += attemptTotal; }
  }

  if (!hasUsage && !hasTotalTokens) return {};
  const usage = hasUsage
    ? {
      inputTokens, outputTokens,
      ...(hasCacheTelemetry ? { cachedInputTokens, cacheReadInputTokens, cacheCreationInputTokens } : {}),
      ...(hasCacheWrite1h ? { cacheCreation1hInputTokens } : {}),
      ...(hasReasoningTelemetry ? { reasoningOutputTokens } : {}),
      ...(estimated ? { estimated: true } : {}),
    }
    : undefined;
  return { ...(usage ? { usage } : {}), ...(hasTotalTokens ? { totalTokens } : {}) };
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
    return filterMatchesAttribution(filter, entry.provider, identity.model) ? { entry, comboOverlap: false } : null;
  }
  if (filter.classifierStage !== undefined && filter.provider === null && filter.model === null) {
    return { entry, comboOverlap: entry.attempts.length > 1 };
  }
  const attempts = entry.attempts.filter(attempt =>
    filterMatchesAttribution(filter, attempt.provider, usageModelIdentity(attempt.provider, attempt.model).model));
  const droppedAttempts = entry.droppedAttempts?.filter(group =>
    filterMatchesAttribution(filter, group.provider, usageModelIdentity(group.provider, group.model).model));
  const missing = droppedAttempts?.find(group => group.missing);
  if (attempts.length === 0 && !missing) return null;
  const projectedStatus = attempts.length !== entry.attempts.length;
  const { usage: _parentUsage, droppedAttempts: _parentDropped, totalTokens: _parentTotalTokens, spend: parentSpend, ...withoutParentUsage } = entry;
  return {
    entry: {
      ...withoutParentUsage,
      ...(entry.attemptNormalizationDropped === true ? { attemptNormalizationDropped: true } : {}),
      ...(parentSpend && attempts.length === entry.attempts.length && droppedAttempts?.length === entry.droppedAttempts?.length ? { spend: parentSpend } : {}),
      ...(attempts.length > 0 ? { attempts } : { attempts: undefined, provider: missing!.provider, model: missing!.model, resolvedModel: undefined }),
      ...(droppedAttempts?.length ? { droppedAttempts } : {}),
      ...(projectedStatus ? { usageStatus: statusFromRequestFacts(attempts.reduce((facts, attempt) => facts | attemptStatusFact(attempt), 0)) } : {}),
      ...projectedComboUsage(attempts),
      ...(missing ? { usageStatus: "unreported" as const } : {}),
    },
    comboOverlap: entry.attempts.length > 1,
  };
}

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

  constructor(options?: { filter?: UsageSummaryFilterInput; mode?: UsageAccumulatorMode; window?: UsageTimeWindow }) {
    const provider = normalizeFilterValue(options?.filter?.provider);
    const model = normalizeFilterValue(options?.filter?.model);
    const apiKeyId = normalizeFilterValue(options?.filter?.apiKeyId, false);
    const inputSource = options?.filter?.sourceFilter;
    const sourceFilter = inputSource ? { client: inputSource.client, device: { ...inputSource.device } } : undefined;
    const configuredApiKeyIds = options?.filter?.configuredApiKeyIds
      ? snapshotConfiguredKeyIds(options.filter.configuredApiKeyIds) : undefined;
    if (sourceFilter?.device.kind === "unconfigured" && !configuredApiKeyIds) throw new Error("configured key snapshot required");
    const classifierStage = options?.filter?.classifierStage;
    this.filter = provider === null && model === null && apiKeyId === null && !sourceFilter && classifierStage === undefined
      ? null
      : {
          provider, model, apiKeyId,
          ...(classifierStage !== undefined ? { classifierStage } : {}),
          ...(sourceFilter ? { sourceFilter } : {}),
          ...(configuredApiKeyIds ? { configuredApiKeyIds, configuredApiKeyIdSet: new Set(configuredApiKeyIds) } : {}),
        };
    this.mode = options?.mode ?? "exact";
    this.window = options?.window ? Object.freeze({ ...options.window }) : undefined;
    this.requestIds = this.mode === "exact" ? new Map() : null;
    if (configuredApiKeyIds) {
      this.estimatedRetainedBytes += configuredApiKeyIds.reduce((bytes, id) => bytes + 128 + id.length * 8, 0);
    }
  }

  get snapshotWindow(): { start: number | null; end: number | null } {
    return { start: this.snapshotStart, end: this.snapshotEnd };
  }

  noteLedgerSpan(start: number | null, end: number | null): void {
    if (start !== null && Number.isFinite(start)) this.snapshotStart = this.snapshotStart === null ? start : Math.min(this.snapshotStart, start);
    if (end !== null && Number.isFinite(end)) this.snapshotEnd = this.snapshotEnd === null ? end : Math.max(this.snapshotEnd, end);
  }

  get estimatedBytes(): number { return this.estimatedRetainedBytes; }

  clone(): UsageSummaryAccumulator {
    const cloned = new StreamingUsageSummaryAccumulator({
      ...(this.filter ? { filter: this.filter } : {}), mode: this.mode, window: this.window,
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
    for (const [key, partition] of clonePartitionMap(this.partitions)) cloned.partitions.set(key, partition);
    return cloned;
  }

  *saveLines(): Generator<string> {
    if (this.filter || this.window || this.mode !== "row-unique") throw new Error("only whole-ledger totals are saved");
    const exact = (_key: string, value: unknown): unknown => {
      if (typeof value === "number" && !Number.isFinite(value)) throw new RangeError("usage totals are not finite");
      return value;
    };
    yield JSON.stringify([this.nextOrdinal, this.snapshotStart, this.snapshotEnd, this.estimatedRetainedBytes, [...this.priceAnswers]], exact);
    for (const partition of this.partitions.values()) {
      const { apps, models, providers, accounts, modelOverlaps } = partition;
      yield JSON.stringify({
        ...partition, apps: [...apps], models: [...models], providers: [...providers ?? []],
        accounts: [...accounts], modelOverlaps: [...modelOverlaps],
      }, exact);
    }
  }

  restoreLines([head, ...partitions]: readonly string[]): this {
    let answers: Array<[string, string]>;
    [this.nextOrdinal, this.snapshotStart, this.snapshotEnd, this.estimatedRetainedBytes, answers] = JSON.parse(head!);
    for (const [key, answer] of answers) this.priceAnswers.set(key, answer);
    for (const line of partitions) {
      const saved = JSON.parse(line);
      this.partitions.set(`${saved.date}\0${saved.surface}`, {
        ...saved, apps: new Map(saved.apps), models: new Map(saved.models),
        providers: new Map(saved.providers), accounts: new Map(saved.accounts), modelOverlaps: new Map(saved.modelOverlaps),
      });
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
        date, dayStart, surface, oldestTimestamp: null, legacyUnclassifiedRequests: 0, totals: blankTotals(),
        apps: new Map(), models: new Map(), ...(this.mode === "row-unique" ? { providers: new Map() } : {}),
        accounts: new Map(), modelOverlaps: new Map(),
      };
      this.partitions.set(key, partition);
      this.estimatedRetainedBytes += ESTIMATED_PARTITION_BYTES;
    }
    if (Number.isFinite(entry.timestamp)) {
      partition.oldestTimestamp = partition.oldestTimestamp === null ? entry.timestamp : Math.min(partition.oldestTimestamp, entry.timestamp);
    }
    return partition;
  }

  private noteSnapshot(sourceEntry: PersistedUsageEntry): void {
    if (Number.isFinite(sourceEntry.timestamp)) {
      this.snapshotStart = this.snapshotStart === null ? sourceEntry.timestamp : Math.min(this.snapshotStart, sourceEntry.timestamp);
      this.snapshotEnd = this.snapshotEnd === null ? sourceEntry.timestamp : Math.max(this.snapshotEnd, sourceEntry.timestamp);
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
    this.estimatedRetainedBytes += foldPartitionTotals(partition, entry, costInfo);
    const requestKey = this.mode === "exact" ? this.requestKey(entry.requestId) : null;
    this.estimatedRetainedBytes += foldEntryAttributions(
      partition, entry, usageAttributions(entry), costInfo, this.mode, requestKey, () => this.nextOrdinal++,
    );
  }

  summarize(range: UsageRange, now: number, surface: UsageSurface = "all"): UsageSummary & { filter?: UsageFilterEcho } {
    return buildUsageSummary(this.partitions.values(), range, now, surface, this.mode, this.window, this.filter, this.comboOverlap);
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

/** Narrow an already-summarised window to one provider and/or model. */
export function projectUsageSummary<T extends UsageSummary>(
  summary: T,
  filter: UsageSummaryFilterInput,
  entries?: PersistedUsageEntry[],
): T & { filter?: UsageFilterEcho } {
  const provider = normalizeFilterValue(filter.provider);
  const model = normalizeFilterValue(filter.model);
  const apiKeyId = normalizeFilterValue(filter.apiKeyId, false);
  if (provider === null && model === null && apiKeyId === null && !filter.sourceFilter && filter.classifierStage === undefined) return summary;
  const accumulator = createUsageSummaryAccumulator({
    filter: {
      provider, model, apiKeyId,
      ...(filter.classifierStage !== undefined ? { classifierStage: filter.classifierStage } : {}),
      ...(filter.sourceFilter ? { sourceFilter: filter.sourceFilter } : {}),
      ...(filter.configuredApiKeyIds ? { configuredApiKeyIds: filter.configuredApiKeyIds } : {}),
    },
    ...(summary.customWindow && summary.since !== null && summary.until !== undefined
      ? { window: { since: summary.since, until: summary.until } } : {}),
  });
  for (const entry of entries ?? []) accumulator.add(entry);
  const projected = accumulator.summarize(summary.range, summary.generatedAt, summary.surface);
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
