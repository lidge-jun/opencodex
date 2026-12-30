import type {
  AttemptRecoveryKind,
  RequestFailureCause,
  RequestFailureStage,
  RequestSpendTotals,
  ResendPermission,
} from "../../../../src/usage/telemetry-contract";
import {
  classifyRequestOutcome,
  type RequestOutcomeClass,
} from "../../../../src/usage/request-outcome";
import type { ModelTitleTierOutcome } from "../../pages/logs-model-title";
import type { LogAttemptWire } from "../../pages/logs-attempt-wire";
import {
  summarizeEstimatedCosts,
  type CostBilling,
  type CostEstimateReason as BillingEstimateReason,
  type PartialCostResult,
} from "../../pages/logs-cost-format";
import { validCachedRouteDecision } from "../../pages/log-route-decision";

export function logsCacheKey(apiBase: string): string {
  return `ocx.logs.list.v1:${apiBase}`;
}

export const EMPTY_LOGS: LogEntry[] = [];

export interface UsageBreakdown {
  inputTokens: number;
  outputTokens: number;
  contextTotalTokens?: number;
  totalTokens?: number;
  cachedInputTokens?: number;
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  reasoningOutputTokens?: number;
  estimated?: boolean;
}

export type LogUsageStatus = "reported" | "unreported" | "unsupported" | "estimated";

export type MetricUnavailableReason =
  | "usage_missing" | "usage_unsupported" | "output_missing" | "invalid_duration"
  | "price_unmatched" | "pricing_inputs_missing" | "invalid_cache_breakdown"
  | "invalid_usage" | "combo_attempt_unavailable"
  | "ttft_missing" | "decode_window_missing" | "decode_window_too_short"
  | "credit_cost_unrepresentable";

export type CostEstimateReason = BillingEstimateReason;

export type TokPerSecondResult =
  | { kind: "value"; value: number; estimated: boolean }
  | { kind: "unavailable"; reason: MetricUnavailableReason };

export type DecodeTokPerSecondResult =
  | (Extract<TokPerSecondResult, { kind: "value" }> & { timingBasis?: string })
  | Extract<TokPerSecondResult, { kind: "unavailable" }>;

export interface MatchedPriceInfo {
  provider: string;
  modelId: string;
  jawcodeProvider?: string;
  source: "jawcode" | "expected" | "user" | "models-dev" | "openrouter";
  sourceRef?: string;
  verifiedAt?: string;
  status: "verified" | "verified-derived";
}

export type CostResult =
  | {
    kind: "value";
    estimate: {
      cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
      estimated: boolean;
      priorityLowerBound?: boolean;
      price?: MatchedPriceInfo;
      billing?: CostBilling;
      attempts?: Array<{ ordinal: number; price: MatchedPriceInfo; billing?: CostBilling }>;
    };
    estimateReasons: CostEstimateReason[];
  }
  | PartialCostResult
  | { kind: "unavailable"; reason: MetricUnavailableReason };

export interface LogDisplayMetrics {
  tokPerSecond: TokPerSecondResult;
  decodeTokPerSecond?: DecodeTokPerSecondResult;
  cost: CostResult;
}

export interface LogFailureAttribution {
  failureStage?: RequestFailureStage;
  failureCause?: RequestFailureCause;
  resendPermission?: ResendPermission;
}

export interface LogAttempt extends LogFailureAttribution {
  tierOutcome?: ModelTitleTierOutcome;
  codexWsStage?: {
    sent: boolean;
    closeCode: number | null;
    relayedEvents: number;
    terminalEvent: string | null;
  };
  wire?: LogAttemptWire;
  ordinal: number;
  provider: string;
  model: string;
  adapter: string;
  accountLogLabel?: string;
  inferenceProvider?: string;
  status: number;
  durationMs: number;
  sendCount: number;
  recoveryKinds: AttemptRecoveryKind[];
  usageStatus: LogUsageStatus;
  inputTokenEstimate?: number;
  usage?: UsageBreakdown;
  totalTokens?: number;
  errorCode?: string;
  firstOutputMs?: number;
  requestedEffort?: string;
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number | boolean;
  displayMetrics?: LogDisplayMetrics;
}

export interface LogEntry extends LogFailureAttribution {
  classifierStage?: "stage1" | "stage2";
  requestId?: string;
  timestamp: number;
  model: string;
  provider: string;
  client?: unknown;
  conversationId?: string;
  shadowCallRewrittenFrom?: string;
  requestedEffort?: string;
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number | boolean;
  requestedServiceTier?: string;
  requestedSpeedLabel?: string;
  configuredServiceTier?: string;
  configuredSpeedLabel?: string;
  responseServiceTier?: string;
  tierOutcome?: ModelTitleTierOutcome;
  resolvedModel?: string;
  servedModel?: string;
  inferenceProvider?: string;
  wireModel?: string;
  daybreakProgramOutcome?: "unconfirmed" | "confirmed_blue" | "reported_standard" | "conflicting";
  daybreakProgramReason?: "not_requested" | "standard_requested" | "no_eligible_account" | "not_dispatched" | "not_forwarded";
  modelSupportsServiceTier?: boolean;
  status: number;
  durationMs: number;
  errorCode?: string;
  upstreamCondition?: string;
  failureDetail?: unknown;
  terminalStatus?: string;
  terminalSource?: string;
  transportPhase?: string;
  closeReason?: "terminal" | "client_cancel" | "non_stream" | "body_stall" | "body_overflow";
  spend?: RequestSpendTotals;
  usageStatus?: LogUsageStatus;
  usage?: UsageBreakdown;
  totalTokens?: number;
  firstOutputMs?: number;
  requestBody?: { receiveMs?: number };
  attempts?: LogAttempt[];
  attemptNormalizationDropped?: boolean;
  displayMetrics?: LogDisplayMetrics;
  routeDecision?: {
    routeKind?: string;
    profile?: { id?: string; revision?: string };
    selected?: { provider?: string; model?: string; reason?: string };
    candidates?: Array<{ provider?: string; model?: string; eligible?: boolean; exclusions?: Array<{ code?: string }> }>;
  };
  protocolTrace?: unknown;
  clientDelivery?: unknown;
}

export function validCachedLogs(cached: LogEntry[] | null): LogEntry[] | null {
  if (!Array.isArray(cached)) return null;
  for (const entry of cached) {
    if (
      !entry
      || typeof entry !== "object"
      || typeof entry.timestamp !== "number"
      || typeof entry.model !== "string"
      || typeof entry.provider !== "string"
      || typeof entry.status !== "number"
      || typeof entry.durationMs !== "number"
      || (entry.shadowCallRewrittenFrom !== undefined && typeof entry.shadowCallRewrittenFrom !== "string")
      || !validCachedRouteDecision(entry.routeDecision)
    ) {
      return null;
    }
  }
  return cached;
}

export function displayTokenTotal(log: LogEntry): number | undefined {
  if (!log.usage) return typeof log.totalTokens === "number" ? log.totalTokens : undefined;
  const baseTotal = log.usage.inputTokens + log.usage.outputTokens;
  const explicitTotal = log.usage.totalTokens ?? log.totalTokens;
  return typeof explicitTotal === "number" ? Math.max(explicitTotal, baseTotal) : baseTotal;
}

export function displayContextTokenTotal(log: LogEntry): number | undefined {
  const base = displayTokenTotal(log);
  const contextTotal = log.usage?.contextTotalTokens;
  if (typeof contextTotal !== "number") return base;
  return Math.max(base ?? 0, contextTotal) || undefined;
}

export function formatTokPerSecond(result: TokPerSecondResult | undefined, localeTag?: string): string {
  if (!result || result.kind === "unavailable" || !Number.isFinite(result.value) || result.value <= 0) return "\u2014";
  const digits = result.value >= 100 ? 0 : 1;
  const value = new Intl.NumberFormat(localeTag, {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  }).format(result.value);
  return `${result.estimated ? "~" : ""}${value}`;
}

export const LOGS_POLL_INTERVAL_MS = 2000;
export const LOGS_FILTER_CLOCK_INTERVAL_MS = 30_000;
export const LOGS_POLL_BACKOFF_MAX_EXPONENT = 4;
export const STALE_POLL_FAILURE_LIMIT = 3;

const METRIC_REASON_KEYS = {
  usage_missing: "logs.detail.reason.usage_missing",
  usage_unsupported: "logs.detail.reason.usage_unsupported",
  output_missing: "logs.detail.reason.output_missing",
  invalid_duration: "logs.detail.reason.invalid_duration",
  price_unmatched: "logs.detail.reason.price_unmatched",
  pricing_inputs_missing: "logsV2.pricingInputsMissing",
  invalid_cache_breakdown: "logs.detail.reason.invalid_cache_breakdown",
  invalid_usage: "logs.detail.reason.invalid_usage",
  combo_attempt_unavailable: "logs.detail.reason.combo_attempt_unavailable",
  ttft_missing: "logs.detail.reason.ttft_missing",
  decode_window_missing: "logs.detail.reason.decode_window_missing",
  decode_window_too_short: "logs.detail.reason.decode_window_too_short",
  credit_cost_unrepresentable: "logs.detail.reason.credit_cost_unrepresentable",
} as const satisfies Record<MetricUnavailableReason, string>;

const ESTIMATE_REASON_KEYS = {
  usage_estimated: "logs.detail.estimate.usage_estimated",
  cache_detail_missing: "logs.detail.estimate.cache_detail_missing",
  expected_price_overlay: "logs.detail.estimate.expected_price_overlay",
  provider_cost_overlay: "logs.detail.estimate.provider_cost_overlay",
  priority_lower_bound: "logs.detail.estimate.priority_lower_bound",
  online_price_catalog: "logs.detail.estimate.online_price_catalog",
  relay_price_multiplier: "logs.detail.estimate.relay_price_multiplier",
  subscription_api_equivalent: "logs.detail.estimate.subscription_api_equivalent",
  service_tier_transmitted: "logs.detail.estimate.service_tier_transmitted",
} as const satisfies Record<CostEstimateReason, string>;

export function metricReasonKey(reason: MetricUnavailableReason) {
  return METRIC_REASON_KEYS[reason];
}

export function estimateReasonKey(reason: CostEstimateReason) {
  return ESTIMATE_REASON_KEYS[reason];
}

export function verificationKey(
  status: MatchedPriceInfo["status"],
): "logs.detail.verification.verified" | "logs.detail.verification.derived" {
  return status === "verified" ? "logs.detail.verification.verified" : "logs.detail.verification.derived";
}

const OUTCOME_KEYS = {
  completed: "logs.detail.outcome.completed",
  failed: "logs.detail.outcome.failed",
  incomplete: "logs.detail.outcome.incomplete",
  aborted: "logs.detail.outcome.aborted",
} as const satisfies Record<RequestOutcomeClass, string>;

export function outcomeKey(entry: Pick<LogEntry, "status" | "terminalStatus" | "closeReason">) {
  return OUTCOME_KEYS[classifyRequestOutcome(entry)];
}

export function formatLogDateParts(ts: number, localeTag?: string, timeZone?: string): { date: string; time: string } {
  const zone = timeZone ? { timeZone } : undefined;
  try {
    return {
      date: new Date(ts).toLocaleDateString(localeTag, zone),
      time: new Date(ts).toLocaleTimeString(localeTag, zone),
    };
  } catch {
    return {
      date: new Date(ts).toLocaleDateString(localeTag),
      time: new Date(ts).toLocaleTimeString(localeTag),
    };
  }
}

export function formatLogDateTime(ts: number, localeTag?: string, timeZone?: string): string {
  const { date, time } = formatLogDateParts(ts, localeTag, timeZone);
  return `${date} ${time}`;
}

export interface FilteredLogsSummary {
  requests: number;
  totalTokens: number;
  estimatedCostUsd: number;
  priorityLowerBound: boolean;
  unpricedRequests: number;
  unmeteredRequests: number;
}

export function summarizeFilteredLogs(entries: LogEntry[]): FilteredLogsSummary {
  let totalTokens = 0;
  for (const entry of entries) {
    const tokens = displayTokenTotal(entry);
    if (tokens !== undefined) totalTokens += tokens;
  }
  return {
    requests: entries.length,
    totalTokens,
    ...summarizeEstimatedCosts(entries),
  };
}

export class ClassifierStageUnavailableError extends Error {}
