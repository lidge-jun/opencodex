import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { hashLogConversationQuery } from "../../log-conversation-id";
import { readSessionListCache, writeSessionListCache } from "../../session-list-cache";
import { readUsageMetadata, type UsageReadMetadata } from "../../usage-summary-resource";
import {
  normalizeClientDeliveryLiveSnapshot,
  type ClientDeliveryLiveSnapshot,
} from "../../../../src/usage/client-delivery-live";
import { logsClockAnchor, logsClockNow, type LogsClockAnchor } from "../../pages/logs-clock";
import {
  DEFAULT_LOG_FILTER_STATE,
  extractLogFilterOptions,
  type LogFilterState,
} from "../../pages/logs-filter";
import { readTabFromHash, type LogsTab } from "../../pages/logs-tab-keydown";
import { sanitizeLogEntryRouteDecision } from "../../pages/log-route-decision";
import { mergeLogDelta, parseLogPollResponse } from "../../pages/log-poll";
import {
  ClassifierStageUnavailableError,
  LOGS_FILTER_CLOCK_INTERVAL_MS,
  LOGS_POLL_BACKOFF_MAX_EXPONENT,
  LOGS_POLL_INTERVAL_MS,
  logsCacheKey,
  validCachedLogs,
  type LogEntry,
} from "./logs-entry-model";

const EMPTY_ACTIVE: ClientDeliveryLiveSnapshot[] = [];

export type LogSnapshot = { logs: LogEntry[] } & Pick<UsageReadMetadata, "usageLedgerFull" | "usageSummaryOnlyRequests">;

function logSnapshot(logs: LogEntry[], source: unknown): LogSnapshot {
  const { usageLedgerFull, usageSummaryOnlyRequests } = readUsageMetadata(source);
  return { logs, usageLedgerFull, usageSummaryOnlyRequests };
}

function readLogSnapshot(key: string): LogSnapshot | null {
  const cached = readSessionListCache<LogEntry[] | LogSnapshot>(key);
  const logs = validCachedLogs(Array.isArray(cached) ? cached : cached?.logs ?? null);
  return logs && logSnapshot(logs, cached);
}

function useServerTimeZone(apiBase: string) {
  const [serverTimeZone, setServerTimeZone] = useState<string | undefined>();
  useEffect(() => {
    const controller = new AbortController();
    let cancelled = false;
    fetch(`${apiBase}/api/settings`, { signal: controller.signal })
      .then(res => (res.ok ? res.json() as Promise<{ timeZone?: unknown }> : null))
      .then(body => {
        if (cancelled || !body) return;
        if (typeof body.timeZone === "string" && body.timeZone.trim()) {
          setServerTimeZone(body.timeZone.trim());
        }
      })
      .catch(() => {
        // Offline or older proxy without timeZone keeps browser-local formatting.
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [apiBase]);

  return serverTimeZone;
}

function useConversationFilters(rawFilters: LogFilterState, conversationQuery: string) {
  const [convHashState, setConvHashState] = useState<{ query: string; hashes?: string[] }>({ query: "" });

  useEffect(() => {
    if (!conversationQuery) return;
    let cancelled = false;
    void hashLogConversationQuery(conversationQuery).then(hashes => {
      if (!cancelled) {
        setConvHashState(prev =>
          prev.query === conversationQuery && prev.hashes?.join(" ") === hashes.join(" ")
            ? prev
            : { query: conversationQuery, hashes });
      }
    });
    return () => { cancelled = true; };
  }, [conversationQuery]);

  return useMemo<LogFilterState>(() => ({
    ...rawFilters,
    conversationQueryHash: conversationQuery && convHashState.query === conversationQuery
      ? convHashState.hashes
      : undefined,
  }), [rawFilters, conversationQuery, convHashState]);
}

export function useLogsFeed(apiBase: string) {
  const [rawFilters, setRawFilters] = useState<LogFilterState>(DEFAULT_LOG_FILTER_STATE);
  const rawFiltersRef = useRef<LogFilterState>(rawFilters);
  const resourceKey = rawFilters.classifierStage
    ? JSON.stringify([logsCacheKey(apiBase), rawFilters.classifierStage])
    : logsCacheKey(apiBase);
  const cachedLogs = useMemo(() => readLogSnapshot(resourceKey), [resourceKey]);
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [prevResourceKey, setPrevResourceKey] = useState(resourceKey);
  const [activeRequests, setActiveRequests] = useState<ClientDeliveryLiveSnapshot[]>(EMPTY_ACTIVE);
  const [liveDetail, setLiveDetail] = useState<ClientDeliveryLiveSnapshot | null>(null);
  const [filterClockNow, setFilterClockNow] = useState(() => Date.now());
  if (prevResourceKey !== resourceKey) {
    setPrevResourceKey(resourceKey);
    setActiveRequests(EMPTY_ACTIVE);
    setLiveDetail(null);
  }
  const filterClockRef = useRef<{
    key: string; anchor?: LogsClockAnchor; active: boolean; request: number;
  }>({ key: resourceKey, active: false, request: 0 });
  const logPollRef = useRef<{ key: string; cursor: string | null; rows: LogEntry[] }>(
    { key: resourceKey, cursor: null, rows: [] },
  );
  const logRetryRef = useRef<{ key: string; failures: number; nextAttemptAt: number; error: unknown }>(
    { key: resourceKey, failures: 0, nextAttemptAt: 0, error: null },
  );
  const [tab, setTab] = useState<LogsTab>(readTabFromHash);
  const [debugMounted, setDebugMounted] = useState(() => readTabFromHash() === "debug");

  if (tab === "debug" && !debugMounted) {
    setDebugMounted(true);
  }

  useLayoutEffect(() => {
    rawFiltersRef.current = rawFilters;
  }, [rawFilters]);

  useLayoutEffect(() => {
    const clock = { key: resourceKey, active: true, request: 0 };
    filterClockRef.current = clock;
    logPollRef.current = { key: resourceKey, cursor: null, rows: [] };
    return () => { clock.active = false; };
  }, [resourceKey]);

  const readFilterClockNow = useCallback(() => {
    const clock = filterClockRef.current;
    return logsClockNow(clock.key === resourceKey ? clock.anchor : undefined, performance.now(), Date.now());
  }, [resourceKey]);
  const readFilterClockNowRef = useRef(readFilterClockNow);
  useLayoutEffect(() => {
    readFilterClockNowRef.current = readFilterClockNow;
  }, [readFilterClockNow]);

  const serverTimeZone = useServerTimeZone(apiBase);

  useEffect(() => {
    const onHash = () => {
      const nextTab = readTabFromHash();
      setTab(nextTab);
      if (nextTab === "logs" && rawFiltersRef.current.timeWindow !== "all") {
        setFilterClockNow(readFilterClockNowRef.current());
      }
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  const conversationQuery = rawFilters.conversationId.trim();

  useEffect(() => {
    if (rawFilters.timeWindow === "all" || tab !== "logs") return;
    const resample = window.setTimeout(() => setFilterClockNow(readFilterClockNow()), 0);
    const timer = window.setInterval(
      () => setFilterClockNow(readFilterClockNow()),
      LOGS_FILTER_CLOCK_INTERVAL_MS,
    );
    return () => {
      window.clearTimeout(resample);
      window.clearInterval(timer);
    };
  }, [rawFilters.timeWindow, tab, readFilterClockNow]);

  const lastResampledKeyRef = useRef(resourceKey);
  useEffect(() => {
    if (lastResampledKeyRef.current === resourceKey) return;
    lastResampledKeyRef.current = resourceKey;
    const resample = window.setTimeout(() => setFilterClockNow(readFilterClockNowRef.current()), 0);
    return () => window.clearTimeout(resample);
  }, [resourceKey]);

  const setFilters = useCallback((next: LogFilterState | ((prev: LogFilterState) => LogFilterState)) => {
    const prev = rawFiltersRef.current;
    const resolved = typeof next === "function" ? next(prev) : next;
    rawFiltersRef.current = resolved;
    setRawFilters(resolved);
    if (resolved.classifierStage !== prev.classifierStage) {
      setFilterClockNow(Date.now());
    } else if (resolved.timeWindow !== "all" && resolved.timeWindow !== prev.timeWindow) {
      setFilterClockNow(readFilterClockNow());
    }
  }, [readFilterClockNow]);

  const filters = useConversationFilters(rawFilters, conversationQuery);

  const loadLogs = useCallback(async (signal: AbortSignal): Promise<LogSnapshot> => {
    const clock = filterClockRef.current;
    if (signal.aborted || !clock.active || clock.key !== resourceKey) {
      throw signal.reason ?? new DOMException("Obsolete log request", "AbortError");
    }
    const request = ++clock.request;
    const isCurrent = () => !signal.aborted && clock.active
      && filterClockRef.current === clock && clock.request === request;
    let retry = logRetryRef.current;
    if (retry.key !== resourceKey) {
      retry = { key: resourceKey, failures: 0, nextAttemptAt: 0, error: null };
      logRetryRef.current = retry;
    }
    if (retry.failures > 0 && Date.now() < retry.nextAttemptAt) throw retry.error;
    const poll = logPollRef.current;
    const cursor = poll.key === resourceKey ? poll.cursor : null;
    const url = `${apiBase}/api/logs?limit=2000${rawFilters.classifierStage ? `&classifierStage=${rawFilters.classifierStage}` : ""}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
    try {
      const res = await fetch(url, { signal });
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`.trim());
      const body: unknown = await res.json();
      if (rawFilters.classifierStage && (!body || typeof body !== "object" || Array.isArray(body)
        || (body as Record<string, unknown>).classifierStage !== rawFilters.classifierStage)) {
        throw new ClassifierStageUnavailableError();
      }
      const receivedAt = performance.now();
      const parsed = parseLogPollResponse<LogEntry>(body);
      const incoming = parsed.rows.map(sanitizeLogEntryRouteDecision);
      const next = cursor && parsed.cursor && !parsed.reset
        ? mergeLogDelta(poll.rows, incoming) : incoming;
      if (!isCurrent()) throw signal.reason ?? new DOMException("Obsolete log request", "AbortError");
      logPollRef.current = { key: resourceKey, cursor: parsed.cursor, rows: next };
      const live = (parsed.active ?? [])
        .map(normalizeClientDeliveryLiveSnapshot)
        .filter((item): item is ClientDeliveryLiveSnapshot => item !== undefined);
      setActiveRequests(previous => (live.length === 0 && previous.length === 0 ? previous : live));
      const options = extractLogFilterOptions(next);
      setRawFilters(previous => {
        const model = previous.model.trim().toLowerCase();
        const provider = previous.provider.trim().toLowerCase();
        const nextModel = model
          ? options.models.find(option => option.trim().toLowerCase() === model) ?? ""
          : "";
        const nextProvider = provider
          ? options.providers.find(option => option.trim().toLowerCase() === provider) ?? ""
          : "";
        if (previous.model === nextModel && previous.provider === nextProvider) return previous;
        return { ...previous, model: nextModel, provider: nextProvider };
      });
      const sample = logsClockAnchor(parsed.generatedAt, receivedAt);
      if (sample) clock.anchor = sample;
      setFilterClockNow(logsClockNow(clock.anchor, receivedAt, Date.now()));
      logRetryRef.current = { key: resourceKey, failures: 0, nextAttemptAt: 0, error: null };
      // Keep warnings and rows in one write. A clean response replaces both with the legacy array.
      const snapshot = logSnapshot(next, body);
      writeSessionListCache(resourceKey, snapshot.usageLedgerFull || snapshot.usageSummaryOnlyRequests ? snapshot : next);
      return snapshot;
    } catch (error) {
      if (!isCurrent()) throw error;
      const normalized = error ?? new Error("log request failed");
      const failures = retry.failures + 1;
      const backoffMs = LOGS_POLL_INTERVAL_MS * (2 ** Math.min(
        failures,
        LOGS_POLL_BACKOFF_MAX_EXPONENT,
      ));
      logRetryRef.current = { key: resourceKey, failures, nextAttemptAt: Date.now() + backoffMs, error: normalized };
      throw normalized;
    }
  }, [apiBase, resourceKey, rawFilters.classifierStage]);

  const resetPollAndRetry = useCallback(() => {
    logRetryRef.current = { key: resourceKey, failures: 0, nextAttemptAt: 0, error: null };
    logPollRef.current = { key: resourceKey, cursor: null, rows: [] };
  }, [resourceKey]);

  return {
    filters,
    setFilters,
    resourceKey,
    cachedLogs,
    autoRefresh,
    setAutoRefresh,
    activeRequests,
    liveDetail,
    setLiveDetail,
    filterClockNow,
    serverTimeZone,
    tab,
    debugMounted,
    conversationQuery,
    loadLogs,
    resetPollAndRetry,
  };
}
