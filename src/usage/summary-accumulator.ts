/**
 * Streaming usage accumulator and the fold it owns.
 */
import {
  baseProviderLabel,
} from "../providers/label";
import {
  canonicalAntigravityUsageModel,
} from "../providers/antigravity-models";
import {
  usageDisplayTotalTokens,
} from "./totals";
import {
  foldUsageAppRows,
  MAX_PARTITION_APP_KEYS,
  usageAppIdentity,
  usageAppKey,
} from "./app-breakdown";
import {
  isLegacyCodexUsage,
  matchesUsageSource,
  snapshotConfiguredKeyIds,
  type UsageSourceFilter,
} from "./source-filter";
import {
  UsageTimeWindow,
} from "./time-range";
import {
  isUnresolvedRequestedModel,
} from "./model-identity";
import {
  cacheObservationFromUsage,
  cacheTokensFromUsage,
} from "./cache-provenance";
import {
  isCodexUsageAccountLogLabel,
  type CacheTelemetryProvenance,
  type PersistedUsageEntry,
  type UsageStatus,
} from "./log";
import {
  addEstimatedCost,
  calculateCacheHitRate,
  computeEntryCost,
  spentNothing,
} from "./entry-cost";
import {
  type AttemptCostEstimate,
  type CostEstimate,
  isMeasuredStatus,
  tokensPerSecond,
} from "./cost";
import type {
  UsageRange,
  UsageSurface,
  UsageSummaryTotals,
  UsageDay,
  UsageDayModel,
  UsageModel,
  UsageProvider,
  UsageAccount,
  UsageSummary,
  UsageSummaryFilterInput,
  UsageFilterEcho,
} from "./summary";
import {
  customWindowDates,
  dayCountForAllRange,
  localDateKey,
  parseRange,
  parseUsageSurface,
  rangeWindow,
  startOfLocalDay,
} from "./summary-window";
/** Bumped when accumulator output adds fields cached aggregates cannot reconstruct. */
export const USAGE_SUMMARY_SHAPE_VERSION = 2;

export { parseRange, parseUsageSurface, rangeWindow };
import {
  blankTotals,
  UsageAttribution,
  usageModelIdentity,
  usageModelKey,
  usageAttributions,
  projectedComboUsage,
  bumpStatus,
  addTokens,
  addSpendTotals,
  addCacheProvenanceTotals,
  finalizeCoverage,
  addThroughputTotals,
  finalizeThroughput,
  REQUEST_REPORTED,
  REQUEST_ESTIMATED,
  REQUEST_UNREPORTED,
  REQUEST_UNSUPPORTED,
  REQUEST_PRICED,
  REQUEST_UNPRICED,
  REQUEST_MEASURED,
  REQUEST_STATUS_MASK,
  UsagePartitionSurface,
  UsageAccumulatorMode,
  UsageRequestCounts,
  UsageModelOverlap,
  UsageModelAccumulator,
  UsageAccountAccumulator,
  UsagePartition,
  UsageDayAccumulator,
  NormalizedUsageFilter,
  UsageSummaryAccumulator,
  requestStatusFact,
  statusFromRequestFacts,
  attemptStatusFact,
  blankRequestCounts,
  bumpRequestCounts,
  mergeRequestCounts,
  mergeRequestFacts,
  requestCountsFor,
  mergeTotals,
  mergeOptionalTotal,
  blankModelAccumulator,
  cloneModelAccumulator,
  mergeModelAccumulator,
  mergeModelMaps,
  cloneAccountAccumulator,
  mergeAccountAccumulator,
  usagePartitionSurface,
  usageSurfaceMatches,
  LEGACY_AMBIGUOUS_ACCOUNT_LABEL,
  legacyCodexAccountLabel,
  accountLabelForAttribution,
  filterMatchesAttribution,
  projectedEntryForFilter,
  overflowModelAccumulator,
  retainedModelAccumulators,
  buildDayModels,
  buildUsageModels,
  buildUsageProviders,
  buildUsageAccounts,
  ESTIMATED_ACCUMULATOR_BASE_BYTES,
  ESTIMATED_PARTITION_BYTES,
  ESTIMATED_BREAKDOWN_BYTES,
  ESTIMATED_EXACT_REQUEST_ID_BYTES,
  ESTIMATED_REQUEST_FACT_BYTES,
  ESTIMATED_ACCOUNT_REQUEST_BYTES,
  ESTIMATED_OVERLAP_BYTES,
  ESTIMATED_OVERLAP_MODEL_BYTES,
  MAX_USAGE_MODEL_BREAKDOWN_ROWS,
} from "./summary-accumulator-fold";
export { MAX_USAGE_MODEL_BREAKDOWN_ROWS };
export { usageAttributions, type UsageAttribution, type UsageAccumulatorMode, type UsageSummaryAccumulator };

export class StreamingUsageSummaryAccumulator implements UsageSummaryAccumulator {
  private readonly partitions = new Map<string, UsagePartition>();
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
    this.filter = provider === null && model === null && apiKeyId === null && !sourceFilter
      ? null
      : { provider, model, apiKeyId, ...(sourceFilter ? { sourceFilter } : {}),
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
    breakdown.attemptCount += 1;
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
        breakdown.throughputSamples += 1;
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
      breakdown.summaryMeasuredAttempts += 1;
      breakdown.summaryMeasuredTotalTokens += displayTotal!;
    }
    breakdown.dayTotalTokens += displayTotal ?? 0;
    if (measured) {
      breakdown.dayMeasuredAttempts += 1;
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
    account.attemptCount += 1;
    const displayTotal = usageDisplayTotalTokens(attribution.usage, attribution.totalTokens);
    if (displayTotal !== undefined) account.totalTokens += displayTotal;
    if (!isMeasuredStatus(attribution.usageStatus) || displayTotal === undefined) {
      account.unmeteredAttempts += 1;
      return label;
    }
    account.measuredAttempts += 1;
    if (attribution.usageStatus === "reported") account.reportedAttempts += 1;
    else if (attribution.usageStatus === "estimated") account.estimatedAttempts += 1;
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
      account.unpricedAttempts += 1;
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
    const displayTotal = usageDisplayTotalTokens(entry.usage, entry.totalTokens);
    bumpStatus(partition.totals, entry.usageStatus);
    if (isMeasuredStatus(entry.usageStatus) && displayTotal === undefined) partition.totals.measuredRequests -= 1;
    partition.totals.attemptCount += entry.attempts?.length ?? 1;
    addTokens(partition.totals, entry, displayTotal);
    addSpendTotals(partition.totals, entry);
    addCacheProvenanceTotals(partition.totals, entry);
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
      const facts = (entry.attempts?.length
        ? attemptStatusFact(entry.attempts[index]!)
        : requestStatusFact(attribution.usageStatus))
        | (measured ? REQUEST_MEASURED : 0)
        | (estimate ? REQUEST_PRICED : spentNothing(entry.attempts?.[index]) ? 0 : REQUEST_UNPRICED);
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
        matched: summary.summary.requests > 0,
        comboOverlap: this.comboOverlap,
      },
    };
  }
}

export function normalizeFilterValue(input: string | null | undefined): string | null {
  const trimmed = typeof input === "string" ? input.trim() : "";
  return trimmed === "" ? null : trimmed.toLowerCase();
}

export function normalizeExactFilterValue(input: string | null | undefined): string | null {
  const trimmed = typeof input === "string" ? input.trim() : "";
  return trimmed === "" ? null : trimmed;
}
