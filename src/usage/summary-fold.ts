import { baseProviderLabel } from "../providers/label";
import { MAX_PARTITION_APP_KEYS, usageAppIdentity, usageAppKey } from "./app-breakdown";
import { cacheObservationFromUsage, cacheTokensFromUsage } from "./cache-provenance";
import { isMeasuredStatus, tokensPerSecond, type AttemptCostEstimate, type CostEstimate } from "./cost";
import { addEstimatedCost, spentNothing, type EntryCostInfo } from "./entry-cost";
import { usageAttemptCount, type PersistedUsageEntry } from "./log";
import { usageDisplayTotalTokens } from "./totals";
import {
  ESTIMATED_ACCOUNT_REQUEST_BYTES, ESTIMATED_BREAKDOWN_BYTES, ESTIMATED_OVERLAP_BYTES,
  ESTIMATED_OVERLAP_MODEL_BYTES, ESTIMATED_REQUEST_FACT_BYTES, LEGACY_AMBIGUOUS_ACCOUNT_LABEL,
  REQUEST_MEASURED, REQUEST_PRICED, REQUEST_UNPRICED,
  type UsageAccountAccumulator, type UsageAccumulatorMode, type UsageAttribution,
  type UsageModelAccumulator, type UsagePartition, type UsageSummaryTotals,
} from "./summary-contract";
import {
  accountLabelForAttribution, addCacheProvenanceTotals, addRequestMetrics, addSpendTotals,
  addThroughputTotals, addTokens, attemptStatusFact, blankRequestCounts, blankTotals,
  bumpRequestCounts, bumpStatus, mergeRequestCounts, mergeRequestFacts, requestStatusFact,
  usageModelKey,
} from "./summary-totals";

export function mapValues<K, V>(source: ReadonlyMap<K, V>, transform: (value: V) => V): Map<K, V> {
  return new Map([...source].map(([key, value]) => [key, transform(value)]));
}

export function blankModelAccumulator(
  provider: string,
  model: string,
  resolvedModel: string | undefined,
  firstSeen: number,
  mode: UsageAccumulatorMode,
): UsageModelAccumulator {
  return {
    provider, model, ...(resolvedModel ? { resolvedModel } : {}), firstSeen,
    attemptCount: 0, dayTotalTokens: 0, dayMeasuredAttempts: 0, dayMeasuredTotalTokens: 0,
    summaryTotalTokens: 0, summaryMeasuredAttempts: 0, summaryMeasuredTotalTokens: 0,
    inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
    cacheObserved: false, cacheObservedInputTokens: 0, throughputOutputTokens: 0,
    throughputDurationMs: 0, throughputSamples: 0, requestCounts: blankRequestCounts(),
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
  if (source.firstSeen < target.firstSeen) { target.firstSeen = source.firstSeen; target.resolvedModel = source.resolvedModel; }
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
  if (source.estimatedCostUsd !== undefined) target.estimatedCostUsd = (target.estimatedCostUsd ?? 0) + source.estimatedCostUsd;
  if (target.requestFacts && source.requestFacts) mergeRequestFacts(target.requestFacts, source.requestFacts);
  else mergeRequestCounts(target.requestCounts, source.requestCounts);
}

export function mergeModelMaps(target: Map<string, UsageModelAccumulator>, source: Map<string, UsageModelAccumulator>): void {
  for (const [key, model] of source) {
    const current = target.get(key);
    if (current) mergeModelAccumulator(current, model);
    else target.set(key, cloneModelAccumulator(model));
  }
}

export function cloneAccountAccumulator(source: UsageAccountAccumulator): UsageAccountAccumulator {
  return { ...source, ...(source.requestIds ? { requestIds: new Set(source.requestIds) } : {}) };
}

export function mergeAccountAccumulator(target: UsageAccountAccumulator, source: UsageAccountAccumulator): void {
  target.firstSeen = Math.min(target.firstSeen, source.firstSeen);
  if (target.requestIds && source.requestIds) {
    for (const requestId of source.requestIds) target.requestIds.add(requestId);
  } else target.requests += source.requests;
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
  if (source.estimatedCostUsd !== undefined) target.estimatedCostUsd = (target.estimatedCostUsd ?? 0) + source.estimatedCostUsd;
  target.pricedAttempts += source.pricedAttempts;
  target.unpricedAttempts += source.unpricedAttempts;
}

export function clonePartitionMap(partitions: ReadonlyMap<string, UsagePartition>): Map<string, UsagePartition> {
  return mapValues(partitions, partition => ({
    ...partition,
    totals: { ...partition.totals },
    apps: mapValues(partition.apps, totals => ({ ...totals })),
    models: mapValues(partition.models, cloneModelAccumulator),
    ...(partition.providers ? { providers: mapValues(partition.providers, cloneModelAccumulator) } : {}),
    accounts: mapValues(partition.accounts, cloneAccountAccumulator),
    modelOverlaps: mapValues(partition.modelOverlaps, overlap => ({ ...overlap })),
  }));
}

export function addAttributionMetrics(
  breakdown: UsageModelAccumulator,
  attribution: UsageAttribution,
  estimate: AttemptCostEstimate | CostEstimate | null,
): void {
  if (attribution.hasUnresolvedRequestedModel) breakdown.hasUnresolvedRequestedModel = true;
  const attempts = attribution.attempts ?? 1;
  breakdown.attemptCount += attempts;
  const displayTotal = usageDisplayTotalTokens(attribution.usage, attribution.totalTokens);
  const measured = isMeasuredStatus(attribution.usageStatus) && displayTotal !== undefined;
  if (attribution.usage) {
    breakdown.inputTokens += attribution.usage.inputTokens;
    breakdown.outputTokens += attribution.usage.outputTokens;
    if (tokensPerSecond(attribution.usage.outputTokens, attribution.durationMs ?? 0) !== null) {
      breakdown.throughputOutputTokens += attribution.usage.outputTokens;
      breakdown.throughputDurationMs += attribution.durationMs!;
      breakdown.throughputSamples += attempts;
    }
    const { read, creation, provenance } = cacheObservationFromUsage(attribution.usage, attribution.cacheProvenance);
    if (provenance === "observed") {
      breakdown.cacheObserved = true;
      breakdown.cacheObservedInputTokens += attribution.usage.inputTokens;
    }
    if (typeof read === "number") breakdown.cacheReadInputTokens += read;
    if (typeof creation === "number") breakdown.cacheCreationInputTokens += creation;
  }
  const tokens = displayTotal ?? 0;
  breakdown.summaryTotalTokens += tokens;
  breakdown.dayTotalTokens += tokens;
  if (measured) {
    breakdown.summaryMeasuredAttempts += attempts;
    breakdown.summaryMeasuredTotalTokens += displayTotal!;
    breakdown.dayMeasuredAttempts += attempts;
    breakdown.dayMeasuredTotalTokens += displayTotal!;
  }
  if (estimate) breakdown.estimatedCostUsd = (breakdown.estimatedCostUsd ?? 0) + estimate.cost.total;
}

function upsertBreakdownAttribution(
  map: Map<string, UsageModelAccumulator>,
  key: string,
  create: () => UsageModelAccumulator,
  attribution: UsageAttribution,
  estimate: AttemptCostEstimate | CostEstimate | null,
): number {
  let bytes = 0;
  let breakdown = map.get(key);
  if (!breakdown) {
    breakdown = create();
    map.set(key, breakdown);
    bytes = ESTIMATED_BREAKDOWN_BYTES + key.length * 2;
  }
  addAttributionMetrics(breakdown, attribution, estimate);
  return bytes;
}

function addBreakdownRequest(breakdown: UsageModelAccumulator, facts: number, requestKey: number | null): number {
  if (breakdown.requestFacts) {
    if (requestKey === null) throw new Error("exact accumulators require request identity");
    const previous = breakdown.requestFacts.get(requestKey);
    breakdown.requestFacts.set(requestKey, (previous ?? 0) | facts);
    return previous === undefined ? ESTIMATED_REQUEST_FACT_BYTES : 0;
  }
  bumpRequestCounts(breakdown.requestCounts, facts);
  return 0;
}

function addAccountRequest(account: UsageAccountAccumulator, requestKey: number | null): number {
  if (account.requestIds) {
    if (requestKey === null) throw new Error("exact accumulators require request identity");
    const previousSize = account.requestIds.size;
    account.requestIds.add(requestKey);
    return account.requestIds.size !== previousSize ? ESTIMATED_ACCOUNT_REQUEST_BYTES : 0;
  }
  account.requests += 1;
  return 0;
}

function addAccountAttribution(
  partition: UsagePartition,
  attribution: UsageAttribution,
  estimate: AttemptCostEstimate | CostEstimate | null,
  ordinal: number,
  mode: UsageAccumulatorMode,
): { label: string | null; bytes: number } {
  const label = accountLabelForAttribution(attribution.provider, attribution.accountLogLabel);
  if (!label) return { label: null, bytes: 0 };
  let bytes = 0;
  let account = partition.accounts.get(label);
  if (!account) {
    account = {
      accountLogLabel: label, ambiguous: label === LEGACY_AMBIGUOUS_ACCOUNT_LABEL, firstSeen: ordinal, requests: 0,
      ...(mode === "exact" ? { requestIds: new Set() } : {}),
      attemptCount: 0, measuredAttempts: 0, reportedAttempts: 0, estimatedAttempts: 0, unmeteredAttempts: 0,
      inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0,
      reasoningOutputTokens: 0, totalTokens: 0, pricedAttempts: 0, unpricedAttempts: 0,
    };
    partition.accounts.set(label, account);
    bytes = ESTIMATED_BREAKDOWN_BYTES + label.length * 2;
  }
  const attempts = attribution.attempts ?? 1;
  account.attemptCount += attempts;
  const displayTotal = usageDisplayTotalTokens(attribution.usage, attribution.totalTokens);
  if (displayTotal !== undefined) account.totalTokens += displayTotal;
  if (!isMeasuredStatus(attribution.usageStatus) || displayTotal === undefined) {
    account.unmeteredAttempts += attempts;
    return { label, bytes };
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
    if (typeof attribution.usage.reasoningOutputTokens === "number") account.reasoningOutputTokens += attribution.usage.reasoningOutputTokens;
  }
  if (estimate) {
    account.pricedAttempts += 1;
    account.estimatedCostUsd = (account.estimatedCostUsd ?? 0) + estimate.cost.total;
  } else account.unpricedAttempts += attempts;
  return { label, bytes };
}

function foldCoreTotals(
  totals: UsageSummaryTotals,
  entry: PersistedUsageEntry,
  displayTotal: number | undefined,
  costInfo: EntryCostInfo,
): void {
  bumpStatus(totals, entry.usageStatus);
  if (isMeasuredStatus(entry.usageStatus) && displayTotal === undefined) totals.measuredRequests -= 1;
  addTokens(totals, entry, displayTotal);
  addEstimatedCost(totals, entry, costInfo);
}

export function foldPartitionTotals(
  partition: UsagePartition,
  entry: PersistedUsageEntry,
  costInfo: EntryCostInfo,
): number {
  const displayTotal = usageDisplayTotalTokens(entry.usage, entry.totalTokens);
  foldCoreTotals(partition.totals, entry, displayTotal, costInfo);
  partition.totals.attemptCount += usageAttemptCount(entry) ?? 1;
  addSpendTotals(partition.totals, entry);
  addCacheProvenanceTotals(partition.totals, entry);
  addRequestMetrics(partition.totals, entry);
  addThroughputTotals(partition.totals, entry);

  const identity = usageAppIdentity(entry);
  const namedKey = usageAppKey(identity);
  const client = identity.name && !partition.apps.has(namedKey) && partition.apps.size >= MAX_PARTITION_APP_KEYS
    ? usageAppKey({ client: identity.client }) : namedKey;
  let bytes = 0;
  let app = partition.apps.get(client);
  if (!app) {
    app = blankTotals();
    partition.apps.set(client, app);
    bytes = ESTIMATED_BREAKDOWN_BYTES;
  }
  foldCoreTotals(app, entry, displayTotal, costInfo);
  return bytes;
}

export function foldEntryAttributions(
  partition: UsagePartition,
  entry: PersistedUsageEntry,
  attributions: UsageAttribution[],
  costInfo: EntryCostInfo,
  mode: UsageAccumulatorMode,
  requestKey: number | null,
  allocOrdinal: () => number,
): number {
  let bytes = 0;
  const modelFacts = new Map<string, number>();
  const providerFacts = new Map<string, number>();
  const accountLabels = new Set<string>();
  if (entry.attemptNormalizationDropped === true || entry.droppedAttempts?.some(group => group.missing)) {
    partition.hasUnpricedAttempt = true;
  }
  for (let index = 0; index < attributions.length; index++) {
    const attribution = attributions[index]!;
    const estimate = entry.attempts?.length ? costInfo.attemptEstimates?.[index] ?? null : costInfo.estimate;
    const ordinal = allocOrdinal();
    const displayTotal = usageDisplayTotalTokens(attribution.usage, attribution.totalTokens);
    const measured = isMeasuredStatus(attribution.usageStatus) && displayTotal !== undefined;
    const attempt = entry.attempts?.[index];
    const facts = (attempt ? attemptStatusFact(attempt) : requestStatusFact(attribution.usageStatus))
      | (measured ? REQUEST_MEASURED : 0)
      | (estimate ? REQUEST_PRICED : spentNothing(attempt) ? 0 : REQUEST_UNPRICED);
    if (facts & REQUEST_UNPRICED) partition.hasUnpricedAttempt = true;
    const provider = baseProviderLabel(attribution.provider);
    const modelKey = usageModelKey(provider, attribution.model);
    bytes += upsertBreakdownAttribution(
      partition.models, modelKey,
      () => blankModelAccumulator(provider, attribution.model, attribution.resolvedModel, ordinal, mode),
      attribution, estimate,
    );
    modelFacts.set(modelKey, (modelFacts.get(modelKey) ?? 0) | facts);
    if (mode === "row-unique" && partition.providers) {
      bytes += upsertBreakdownAttribution(
        partition.providers, provider,
        () => blankModelAccumulator(provider, "", undefined, ordinal, "row-unique"),
        attribution, estimate,
      );
      providerFacts.set(provider, (providerFacts.get(provider) ?? 0) | facts);
    }
    const account = addAccountAttribution(partition, attribution, estimate, ordinal, mode);
    bytes += account.bytes;
    if (account.label) accountLabels.add(account.label);
  }
  for (const [modelKey, facts] of modelFacts) bytes += addBreakdownRequest(partition.models.get(modelKey)!, facts, requestKey);
  if (partition.providers) {
    for (const [providerKey, facts] of providerFacts) bytes += addBreakdownRequest(partition.providers.get(providerKey)!, facts, null);
  }
  for (const label of accountLabels) bytes += addAccountRequest(partition.accounts.get(label)!, requestKey);
  if (mode === "row-unique" && modelFacts.size > 1) {
    const models = [...modelFacts].sort(([a], [b]) => a.localeCompare(b));
    const signature = JSON.stringify(models);
    const overlap = partition.modelOverlaps.get(signature);
    if (overlap) overlap.count += 1;
    else {
      partition.modelOverlaps.set(signature, { models, count: 1 });
      bytes += ESTIMATED_OVERLAP_BYTES + models.length * ESTIMATED_OVERLAP_MODEL_BYTES + signature.length * 2;
    }
  }
  return bytes;
}
