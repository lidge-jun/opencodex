/**
 * Unified countdown clock & polling cadence for every quota surface.
 *
 * Solves two long-standing inconsistencies:
 * 1. Multiple independent `setInterval` timers per chip/table row — replaced with one shared
 *    visibility-aware clock bucket per granularity (`1s`, `30s`, `60s`) plus bounded reset-boundary
 *    wakeups so countdowns and reset transitions stay synchronized across the dashboard.
 * 2. Hardcoded 15s / 30s / 60s polling split — `useQuotaPollingCadence` reads the user's
 *    `QuotaLiveRefreshSetting` (`quota-live-refresh-pref.ts`) so turning live updates off stops
 *    polling everywhere and dialing the interval adjusts cadence uniformly (with optional per-route
 *    safety floors for legacy uncached endpoints).
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useDataSurface } from "../data-surface";
import {
  QUOTA_LIVE_REFRESH_MIN_SECONDS,
  useQuotaLiveRefreshPref,
  type QuotaLiveRefreshPref,
} from "../quota-live-refresh-pref";
import { parseUnifiedQuotaSnapshot, type UnifiedQuotaSnapshotView } from "./unified-model";

const MAX_TIMEOUT_MS = 2_147_483_647;

interface SharedClockBucket {
  intervalMs: number;
  now: number;
  timer: ReturnType<typeof window.setInterval> | null;
  listeners: Set<(now: number) => void>;
  visibilityCleanup: (() => void) | null;
}

const clockBuckets = new Map<number, SharedClockBucket>();

function isDocumentHidden(): boolean {
  return typeof document !== "undefined" && document.visibilityState === "hidden";
}

function startBucketTimer(bucket: SharedClockBucket): void {
  if (bucket.timer !== null || typeof window === "undefined" || isDocumentHidden()) return;
  bucket.timer = window.setInterval(() => {
    if (isDocumentHidden()) {
      stopBucketTimer(bucket);
      return;
    }
    bucket.now = Date.now();
    for (const listener of bucket.listeners) listener(bucket.now);
  }, bucket.intervalMs);
}

function stopBucketTimer(bucket: SharedClockBucket): void {
  if (bucket.timer === null || typeof window === "undefined") return;
  window.clearInterval(bucket.timer);
  bucket.timer = null;
}

function subscribeSharedClock(intervalMs: number, listener: (now: number) => void): () => void {
  let bucket = clockBuckets.get(intervalMs);
  if (!bucket) {
    bucket = {
      intervalMs,
      now: Date.now(),
      timer: null,
      listeners: new Set(),
      visibilityCleanup: null,
    };
    const onVisibility = () => {
      if (!bucket) return;
      if (isDocumentHidden()) {
        stopBucketTimer(bucket);
      } else {
        bucket.now = Date.now();
        for (const cb of bucket.listeners) cb(bucket.now);
        startBucketTimer(bucket);
      }
    };
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility);
      bucket.visibilityCleanup = () => document.removeEventListener("visibilitychange", onVisibility);
    }
    clockBuckets.set(intervalMs, bucket);
  }
  bucket.listeners.add(listener);
  startBucketTimer(bucket);

  return () => {
    const current = clockBuckets.get(intervalMs);
    if (!current) return;
    current.listeners.delete(listener);
    if (current.listeners.size === 0) {
      stopBucketTimer(current);
      current.visibilityCleanup?.();
      clockBuckets.delete(intervalMs);
    }
  };
}

/** Tear down all shared clock timers between test cases. */
export function resetSharedQuotaClocksForTests(): void {
  for (const bucket of clockBuckets.values()) {
    stopBucketTimer(bucket);
    bucket.visibilityCleanup?.();
  }
  clockBuckets.clear();
}

export interface UseQuotaClockOptions {
  /** Shared tick granularity in ms (default 30_000; pass 1000 for live second countdowns). */
  tickMs?: number;
  /** Disable ticking (e.g. when a deterministic `overrideNow` is supplied in tests). */
  enabled?: boolean;
  /** Optional upcoming reset epoch (ms); schedules one exact wakeup when that instant passes. */
  nextResetAt?: number;
  /** Optional list of candidate reset timestamps (ms); the hook wakes at the earliest future one. */
  resetAtCandidates?: readonly number[];
  /** Deterministic override for snapshot/unit tests. */
  overrideNow?: number;
}

/**
 * Subscribe to the single shared quota clock plus an optional exact reset-boundary wakeup.
 */
export function useQuotaClock(options: UseQuotaClockOptions = {}): number {
  const { tickMs = 30_000, enabled = true, nextResetAt, resetAtCandidates, overrideNow } = options;
  const [now, setNow] = useState<number>(() => overrideNow ?? Date.now());

  const candidateKey = resetAtCandidates && resetAtCandidates.length > 0
    ? resetAtCandidates.join(",")
    : "";

  useEffect(() => {
    if (overrideNow !== undefined || !enabled) return;
    return subscribeSharedClock(Math.max(1000, tickMs), tickNow => setNow(tickNow));
  }, [enabled, tickMs, overrideNow]);

  useEffect(() => {
    if (overrideNow !== undefined || !enabled || typeof window === "undefined") return;
    const allTargets: number[] = [];
    if (nextResetAt !== undefined) allTargets.push(nextResetAt);
    if (candidateKey) {
      for (const part of candidateKey.split(",")) {
        const value = Number(part);
        if (Number.isFinite(value)) allTargets.push(value);
      }
    }
    if (allTargets.length === 0) return;
    let timer: ReturnType<typeof window.setTimeout> | undefined;
    const arm = () => {
      const current = Date.now();
      const upcoming = allTargets.filter(target => target > current);
      if (upcoming.length === 0) {
        setNow(current);
        return;
      }
      const earliest = Math.min(...upcoming);
      timer = window.setTimeout(() => {
        setNow(Date.now());
        arm();
      }, Math.min(MAX_TIMEOUT_MS, earliest - current));
    };
    const initialFuture = allTargets.filter(target => target > Date.now());
    if (initialFuture.length === 0) return;
    arm();
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [enabled, nextResetAt, candidateKey, overrideNow]);

  return overrideNow ?? now;
}

/**
 * Pure cadence resolver honoring `QuotaLiveRefreshSetting`.
 * Returns `undefined` when live updates are disabled, or `max(floorSeconds, intervalSeconds) * 1000`.
 */
export function resolveQuotaPollIntervalMs(
  pref: QuotaLiveRefreshPref,
  options: { floorSeconds?: number } = {},
): number | undefined {
  if (!pref.enabled) return undefined;
  const floor = Math.max(QUOTA_LIVE_REFRESH_MIN_SECONDS, options.floorSeconds ?? QUOTA_LIVE_REFRESH_MIN_SECONDS);
  return Math.max(floor, pref.intervalSeconds) * 1000;
}

/**
 * Unified polling cadence hook honoring `QuotaLiveRefreshSetting`.
 * Surfaces reading cache-backed `/api/unified-quotas` use the user's exact interval (5–600s,
 * default 15s); legacy endpoints can pass a safety `floorSeconds` while still honoring off/slower choices.
 */
export function useQuotaPollingCadence(options: { floorSeconds?: number } = {}): number | undefined {
  const pref = useQuotaLiveRefreshPref();
  return resolveQuotaPollIntervalMs(pref, options);
}

/**
 * Read `GET /api/unified-quotas` through the shared data-surface cache with unified polling cadence
 * and an explicit `refresh()` action that requests `?refresh=1`.
 */
export function useUnifiedQuotaSnapshot(
  apiBase: string,
  options: { provider?: string; enabled?: boolean; floorSeconds?: number } = {},
) {
  const { provider, enabled = true, floorSeconds } = options;
  const pollMs = useQuotaPollingCadence({ floorSeconds });
  const query = provider ? `?provider=${encodeURIComponent(provider)}` : "";
  const key = `ocx.unified-quotas.v1:${apiBase}:${provider ?? "*"}`;

  const load = useCallback(async (signal: AbortSignal): Promise<UnifiedQuotaSnapshotView> => {
    const response = await fetch(`${apiBase}/api/unified-quotas${query}`, { signal });
    if (!response.ok) throw new Error("unified quota load failed");
    const parsed = parseUnifiedQuotaSnapshot(await response.json());
    if (!parsed) throw new Error("invalid unified quota payload");
    return parsed;
  }, [apiBase, query]);

  const resource = useDataSurface<UnifiedQuotaSnapshotView>(key, [apiBase, query], load, {
    enabled,
    isEmpty: data => data.providers.length === 0 && data.passiveKeyLimits.length === 0,
    pollMs,
    pauseWhenHidden: true,
  });

  const [forcedState, setForcedState] = useState<{ key: string; snapshot: UnifiedQuotaSnapshotView } | null>(null);
  const refreshAbortRef = useRef<AbortController | null>(null);
  const refreshSeqRef = useRef(0);

  // Abort any in-flight forced refresh when the target key changes or the hook unmounts.
  useEffect(() => {
    return () => {
      refreshAbortRef.current?.abort();
      refreshAbortRef.current = null;
    };
  }, [key]);

  const refresh = useCallback(async (): Promise<boolean> => {
    refreshAbortRef.current?.abort();
    const controller = new AbortController();
    refreshAbortRef.current = controller;
    const seq = ++refreshSeqRef.current;
    const activeKey = key;
    try {
      const separator = query ? "&" : "?";
      const response = await fetch(`${apiBase}/api/unified-quotas${query}${separator}refresh=1`, {
        signal: controller.signal,
      });
      if (!response.ok || controller.signal.aborted || refreshSeqRef.current !== seq) return false;
      const parsed = parseUnifiedQuotaSnapshot(await response.json());
      if (!parsed || controller.signal.aborted || refreshSeqRef.current !== seq) return false;
      setForcedState({ key: activeKey, snapshot: parsed });
      return true;
    } catch {
      return false;
    } finally {
      if (refreshAbortRef.current === controller) refreshAbortRef.current = null;
    }
  }, [apiBase, query, key]);

  const forcedData = forcedState?.key === key ? forcedState.snapshot : undefined;
  const data = forcedData && (!resource.data || forcedData.generatedAt >= resource.data.generatedAt)
    ? forcedData
    : resource.data;

  return { ...resource, data, pollMs, refresh };
}
