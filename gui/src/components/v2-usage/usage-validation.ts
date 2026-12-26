import type { UsageResponse } from "./usage-model";
import { MAX_PARTITION_APP_KEYS, USAGE_APPS, USAGE_LEGACY_WIRES, usageAppKey, type UsageAppIdentity } from "../../../../src/usage/app-breakdown";

const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);
const integer = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const finite = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0;
const optional = (row: Record<string, unknown>, names: string[], check: (value: unknown) => boolean) => names.every(name => row[name] === undefined || check(row[name]));
const numeric = (row: Record<string, unknown>, names: string[]) => names.every(name => integer(row[name]));
const appClients = new Set<string>(USAGE_APPS);

function validApps(value: unknown): boolean {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > MAX_PARTITION_APP_KEYS) return false;
  const seen = new Set<string>();
  return value.every(row => {
    if (!record(row) || typeof row.client !== "string" || !appClients.has(row.client) || seen.has(usageAppKey(row as UsageAppIdentity))
      || !(row.name === undefined || (typeof row.name === "string" && /^[a-z0-9][a-z0-9._-]{0,39}$/.test(row.name)))
      || !(row.legacyWire === undefined || (USAGE_LEGACY_WIRES as readonly unknown[]).includes(row.legacyWire))
      || !numeric(row, ["requests", "pricedRequests", "unpricedRequests"]) || !optional(row, ["measuredRequests"], integer)
      || !finite(row.totalTokens) || !finite(row.shareRatio) || (row.shareRatio as number) > 1
      || !(row.estimatedCostUsd === undefined && row.pricedRequests === 0 || finite(row.estimatedCostUsd))) return false;
    seen.add(usageAppKey(row as UsageAppIdentity));
    return true;
  });
}

function safeNumbers(value: unknown, depth = 0): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (!value || typeof value !== "object") return true;
  if (depth >= 16) return false;
  return Object.values(value).every(child => safeNumbers(child, depth + 1));
}

/** Validate every field consumed by the Usage report before publishing a shared resource. */
export function isUsageReport(value: unknown): value is UsageResponse {
  if (!record(value) || !validApps(value.apps) || !safeNumbers(value) || !record(value.summary) || !Array.isArray(value.days) || !Array.isArray(value.models) || !Array.isArray(value.providers)
    || !integer(value.generatedAt) || (value.since !== null && !integer(value.since))
    || typeof value.historyTruncated !== "boolean" || typeof value.entriesTruncated !== "boolean"
    || !integer(value.truncatedPrefixBytes) || !integer(value.entriesDropped) || !integer(value.legacyUnclassifiedRequests)
    || !optional(value, ["snapshotWindowStart", "snapshotWindowEnd"], timestamp => timestamp === null || (typeof timestamp === "number" && Number.isSafeInteger(timestamp)))
    || (value.usageIncomplete !== undefined && typeof value.usageIncomplete !== "boolean")
    || (value.usageIncompleteReason !== undefined && (value.usageIncomplete !== true || value.usageIncompleteReason !== "oversized_rows"))) return false;
  const summary = value.summary;
  if (!numeric(summary, ["requests"]) || !optional(summary, ["measuredRequests", "breakdownRequests", "reportedRequests", "unreportedRequests", "unsupportedRequests", "estimatedRequests"], integer)
    || !["inputTokens", "outputTokens", "cachedInputTokens", "reasoningOutputTokens", "totalTokens"].every(name => finite(summary[name]))
    || !optional(summary, ["coverageRatio"], v => finite(v) && (v as number) <= 1)
    || !optional(summary, ["cacheReadInputTokens", "cacheCreationInputTokens", "cacheObservedInputTokens", "throughputOutputTokens", "throughputDurationMs", "nonReadInputTokens", "durationMs"], finite)
    || !optional(summary, ["pricedRequests", "unpricedRequests", "unmeteredRequests", "throughputSamples", "attemptCount", "sends", "settledSends", "unresolvedSends", "spendRequests", "cacheObservedRequests", "cacheSynthesizedRequests", "cacheUnknownRequests", "nonReadInputRequests", "durationSamples"], integer)
    || !optional(summary, ["estimatedCostUsd", "throughputTokensPerSec"], finite)
    || !optional(value, ["legacyUnclassifiedRequests"], integer)) return false;
  if (!value.days.every(day => record(day) && typeof day.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(day.date)
    && numeric(day, ["requests"]) && optional(day, ["measuredRequests", "reportedRequests"], integer) && finite(day.totalTokens) && optional(day, ["estimatedCostUsd"], finite)
    && Array.isArray(day.models) && day.models.every((model: unknown) => record(model) && typeof model.model === "string" && typeof model.provider === "string" && numeric(model, ["requests"]) && finite(model.totalTokens) && optional(model, ["attemptCount", "measuredAttempts"], integer) && (model.measuredAttempts === undefined || (integer(model.attemptCount) && (model.measuredAttempts as number) <= (model.attemptCount as number))) && optional(model, ["inputTokens", "outputTokens", "cacheReadInputTokens", "cacheCreationInputTokens", "cacheObservedInputTokens", "measuredTotalTokens"], finite) && (model.measuredTotalTokens === undefined || (integer(model.measuredAttempts) && (model.measuredTotalTokens as number) <= (model.totalTokens as number) && ((model.measuredAttempts as number) > 0 || model.measuredTotalTokens === 0)))))) return false;
  const validRow = (row: unknown, model: boolean) => record(row) && typeof row.provider === "string" && (!model || typeof row.model === "string")
    && numeric(row, ["requests"]) && optional(row, ["measuredRequests", "reportedRequests", "estimatedRequests"], integer) && finite(row.totalTokens)
    && (!model || (finite(row.inputTokens) && finite(row.outputTokens)))
    && finite(row.shareRatio)
    && optional(row, ["inputTokens", "outputTokens", "cachedInputTokens", "cacheReadInputTokens", "cacheCreationInputTokens", "cacheObservedInputTokens"], finite)
    && optional(row, ["pricedRequests", "unpricedRequests", "unmeteredRequests", "throughputSamples", "attemptCount", "measuredAttempts"], integer)
    && (row.measuredAttempts === undefined || (integer(row.attemptCount) && (row.measuredAttempts as number) <= (row.attemptCount as number)))
    && optional(row, ["measuredTotalTokens"], finite)
    && (row.measuredTotalTokens === undefined || (integer(row.measuredAttempts) && integer(row.totalTokens)
      && (row.measuredTotalTokens as number) <= (row.totalTokens as number)
      && (typeof row.measuredAttempts === "number" && row.measuredAttempts > 0 || row.measuredTotalTokens === 0)))
    && optional(row, ["estimatedCostUsd", "throughputTokensPerSec"], finite)
    && (row.cacheHitRate === undefined || row.cacheHitRate === null || finite(row.cacheHitRate))
    && (row.resolvedModel === undefined || typeof row.resolvedModel === "string");
  return value.models.every(model => validRow(model, true)) && value.providers.every(provider => validRow(provider, false));
}
