import { matchesLogConversationId } from "../log-conversation-id";
import type { DeliveryMode } from "../../../src/protocols/contract";
import { parseProtocolTraceV1 } from "../../../src/protocols/dto";

export type LogTimeWindow = "all" | "15m" | "1h" | "24h";
export type LogStatusFilter = "all" | "success" | "errors";
/** Final protocol delivery mode, or `none` for rows without an observed path (PF-02). */
export type LogProtocolModeFilter = "all" | DeliveryMode | "none";
export const LOG_PROTOCOL_MODE_FILTERS: readonly LogProtocolModeFilter[] = [
  "all", "native", "translated", "legacy-bridge", "blocked", "none",
];

export type ClassifierStageFilter = "all" | "stage1" | "stage2";

export interface LogFilterState {
  classifierStage?: ClassifierStageFilter;
  model: string;
  provider: string;
  status: LogStatusFilter;
  timeWindow: LogTimeWindow;
  minTokPerSec?: number;
  maxTokPerSec?: number;
  interceptedOnly: boolean;
  conversationId: string;
  conversationQueryHash?: readonly string[];
  /** Absent means "all", so filter states saved before this field existed stay valid. */
  protocolMode?: LogProtocolModeFilter;
}

export const DEFAULT_LOG_FILTER_STATE: LogFilterState = {
  model: "",
  provider: "",
  status: "all",
  timeWindow: "all",
  interceptedOnly: false,
  conversationId: "",
};

export interface FilterableLogAttempt {
  provider?: unknown;
  model?: unknown;
}

export interface FilterableLogEntry {
  classifierStage?: unknown;
  timestamp?: unknown;
  model?: unknown;
  resolvedModel?: unknown;
  servedModel?: unknown;
  provider?: unknown;
  status?: unknown;
  conversationId?: string;
  shadowCallRewrittenFrom?: unknown;
  attempts?: unknown;
  protocolTrace?: unknown;
  displayMetrics?: {
    tokPerSecond?: { kind: "value"; value: number } | { kind: "unavailable" };
  };
}

/** Return whether any filter differs from the inert default state. */
export function hasActiveLogFilters(filters: LogFilterState): boolean {
  return filters.classifierStage !== undefined
    || filters.model.trim() !== ""
    || filters.provider.trim() !== ""
    || filters.status !== "all"
    || filters.timeWindow !== "all"
    || filters.minTokPerSec !== undefined
    || filters.maxTokPerSec !== undefined
    || filters.interceptedOnly
    || filters.conversationId.trim() !== ""
    || (filters.protocolMode ?? "all") !== "all";
}

/** Safely retain only object-shaped failover attempts from untrusted log data. */
function attempts(log: FilterableLogEntry): FilterableLogAttempt[] {
  if (!Array.isArray(log.attempts)) return [];
  return log.attempts.filter(
    (attempt): attempt is FilterableLogAttempt => attempt !== null && typeof attempt === "object",
  );
}

/** Canonicalize a filter value for case-insensitive matching and deduplication. */
function normalized(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.toLowerCase() : undefined;
}

/** Resolve a relative time-window lower bound against an injected clock. */
function timeThreshold(window: LogTimeWindow, now: number): number | undefined {
  if (window === "15m") return now - 15 * 60 * 1000;
  if (window === "1h") return now - 60 * 60 * 1000;
  if (window === "24h") return now - 24 * 60 * 60 * 1000;
  return undefined;
}

/** Apply every active filter to a bounded request-log snapshot. */
export function filterLogs<T extends FilterableLogEntry>(
  logs: readonly T[],
  filters: LogFilterState,
  now: number = Date.now(),
): T[] {
  const modelQuery = filters.model.trim().toLowerCase();
  const providerQuery = filters.provider.trim().toLowerCase();
  const conversationQuery = filters.conversationId.trim();
  const since = timeThreshold(filters.timeWindow, now);
  const protocolMode = filters.protocolMode ?? "all";

  return logs.filter(log => {
    if (filters.classifierStage === "all" && log.classifierStage !== "stage1" && log.classifierStage !== "stage2") return false;
    if (filters.classifierStage && filters.classifierStage !== "all" && log.classifierStage !== filters.classifierStage) return false;
    if (filters.interceptedOnly && typeof log.shadowCallRewrittenFrom !== "string") return false;
    if (protocolMode !== "all") {
      // Validated like the detail panel, so a row the panel reports as "no path data" is the
      // row the `none` filter selects.
      const traceMode = parseProtocolTraceV1(log.protocolTrace)?.mode;
      if (protocolMode === "none" ? traceMode !== undefined : traceMode !== protocolMode) return false;
    }
    if (conversationQuery && !matchesLogConversationId(
      log.conversationId,
      conversationQuery,
      filters.conversationQueryHash,
    )) return false;

    if (filters.status === "success"
      && (typeof log.status !== "number"
        || !Number.isInteger(log.status)
        || log.status < 200
        || log.status >= 300)) return false;
    if (filters.status === "errors"
      && (typeof log.status !== "number"
        || !Number.isInteger(log.status)
        || log.status < 400
        || log.status > 599)) return false;

    const logAttempts = attempts(log);
    // Model options represent complete identities from the current log snapshot. Match
    // selections exactly (case/whitespace-insensitive), while the standalone
    // logMatchesModelQuery helper retains its free-text substring semantics.
    if (modelQuery && ![
      normalized(log.model),
      normalized(log.resolvedModel),
      normalized(log.servedModel),
      ...logAttempts.map(attempt => normalized(attempt.model)),
    ].some(value => value === modelQuery)) return false;

    if (providerQuery && ![
      normalized(log.provider),
      ...logAttempts.map(attempt => normalized(attempt.provider)),
    ].some(value => value === providerQuery)) return false;

    if (since !== undefined
      && (typeof log.timestamp !== "number" || !Number.isFinite(log.timestamp) || log.timestamp < since)) return false;

    const tokPerSecond = log.displayMetrics?.tokPerSecond?.kind === "value"
      && Number.isFinite(log.displayMetrics.tokPerSecond.value)
      ? log.displayMetrics.tokPerSecond.value
      : undefined;
    if (filters.minTokPerSec !== undefined
      && (tokPerSecond === undefined || tokPerSecond < filters.minTokPerSec)) return false;
    if (filters.maxTokPerSec !== undefined
      && (tokPerSecond === undefined || tokPerSecond >= filters.maxTokPerSec)) return false;

    return true;
  });
}

/** Keep one stable display spelling for each case-insensitive option value. */
function addOption(options: Map<string, string>, value: unknown): void {
  if (typeof value !== "string") return;
  const display = value.trim();
  const key = normalized(display);
  if (!key) return;
  const current = options.get(key);
  if (current === undefined || display < current) options.set(key, display);
}

/** Extract deterministic, selectable model and provider options from log rows. */
export function extractLogFilterOptions(logs: readonly FilterableLogEntry[]): {
  models: string[];
  providers: string[];
} {
  const models = new Map<string, string>();
  const providers = new Map<string, string>();
  for (const log of logs) {
    for (const value of [log.model, log.resolvedModel, log.servedModel, ...attempts(log).map(attempt => attempt.model)]) {
      addOption(models, value);
    }
    for (const value of [log.provider, ...attempts(log).map(attempt => attempt.provider)]) {
      addOption(providers, value);
    }
  }
  return {
    models: [...models.values()].sort(),
    providers: [...providers.values()].sort(),
  };
}
