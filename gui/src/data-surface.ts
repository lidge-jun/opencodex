import { useCallback, useMemo } from "react";
import { type ResourceSnapshot, useKeyedClientResource } from "./client-resource";
import { readSessionListCacheEntry, writeSessionListCacheEntry } from "./session-list-cache";

type DataSurfaceKind =
  | "disabled"
  | "cold"
  | "retrying-cold"
  | "loading-with-stale-data"
  | "ready-empty"
  | "ready-populated"
  | "failed-cold"
  | "failed-with-stale";

export type DataSurfaceState<T> = {
  kind: DataSurfaceKind;
  data: T | undefined;
  error: unknown;
  /** True only when the content area should be replaced by a skeleton. */
  showSkeleton: boolean;
  /** True while a request is in flight; drives the inline status line and `aria-busy`. */
  refreshing: boolean;
  /** True when the latest settled attempt failed, so the error banner must stay visible. */
  showError: boolean;
};

type DataSurfaceResource<T> = ResourceSnapshot<T> & {
  refresh: (opts?: { forceLoading?: boolean }) => void;
  state: DataSurfaceState<T>;
};

type DataSurfaceOptions<T> = {
  /** The page owns its domain-specific definition of an empty successful payload. */
  isEmpty: (data: T) => boolean;
  pollMs?: number;
  enabled?: boolean;
  /** Forwarded to the resource layer; see ClientResourceOptions.pauseWhenHidden. */
  pauseWhenHidden?: boolean;
  /** Forwarded to the resource layer; see ClientResourceOptions.initialData. */
  initialData?: T;
  /** Forwarded to the resource layer; see ClientResourceOptions.deadlineMs. */
  deadlineMs?: number;
  /** Forwarded to the resource layer; see ClientResourceOptions.staleAfterMs. */
  staleAfterMs?: number;
  /** Forwarded to the resource layer; see ClientResourceOptions.initialDataCachedAt. */
  initialDataCachedAt?: number | null;
  sessionCacheKey?: string;
};

export function classifyDataSurface<T>(
  snapshot: ResourceSnapshot<T>,
  isEmpty: (data: T) => boolean,
  enabled: boolean,
): DataSurfaceState<T> {
  if (!enabled) {
    return {
      kind: "disabled",
      data: undefined,
      error: undefined,
      showSkeleton: false,
      refreshing: false,
      showError: false,
    };
  }

  const hasData = snapshot.data !== undefined;
  const failed = !snapshot.lastAttemptOk && snapshot.error !== undefined;

  if (snapshot.refreshing) {
    if (hasData) {
      return {
        kind: "loading-with-stale-data",
        data: snapshot.data,
        error: snapshot.error,
        showSkeleton: false,
        refreshing: true,
        showError: failed,
      };
    }
    // No content to keep. A first attempt and a retry both need the skeleton; only the retry
    // carries a prior error, which the caller may surface as non-live secondary text.
    return {
      kind: failed ? "retrying-cold" : "cold",
      data: undefined,
      error: failed ? snapshot.error : undefined,
      showSkeleton: true,
      refreshing: true,
      showError: false,
    };
  }

  if (failed) {
    return hasData
      ? {
          kind: "failed-with-stale",
          data: snapshot.data,
          error: snapshot.error,
          showSkeleton: false,
          refreshing: false,
          showError: true,
        }
      : {
          kind: "failed-cold",
          data: undefined,
          error: snapshot.error,
          showSkeleton: false,
          refreshing: false,
          showError: true,
        };
  }

  if (!hasData) {
    return {
      kind: "cold",
      data: undefined,
      error: undefined,
      showSkeleton: true,
      refreshing: false,
      showError: false,
    };
  }

  return {
    kind: isEmpty(snapshot.data as T) ? "ready-empty" : "ready-populated",
    data: snapshot.data,
    error: undefined,
    showSkeleton: false,
    refreshing: false,
    showError: false,
  };
}

export function useDataSurface<T>(
  key: string,
  deps: readonly unknown[],
  load: (signal: AbortSignal) => Promise<T>,
  options: DataSurfaceOptions<T>,
): DataSurfaceResource<T> {
  const { isEmpty, sessionCacheKey, ...resourceOptions } = options;
  // The seed only applies while the store is empty, so reading it once per key is
  // enough — and a page like the Integrations overview holds eight of these, whose
  // parses would otherwise repeat on every render as each resource settles.
  const cachedEntry = useMemo(
    () => (sessionCacheKey ? readSessionListCacheEntry<T>(sessionCacheKey) : null),
    [sessionCacheKey],
  );
  const loadAndCache = useCallback(
    async (signal: AbortSignal): Promise<T> => {
      const next = await load(signal);
      if (sessionCacheKey) writeSessionListCacheEntry(sessionCacheKey, next);
      return next;
    },
    [load, sessionCacheKey],
  );
  const resource = useKeyedClientResource(key, deps, loadAndCache, {
    ...resourceOptions,
    ...(sessionCacheKey
      ? {
        initialData: resourceOptions.initialData ?? cachedEntry?.data,
        initialDataCachedAt: resourceOptions.initialDataCachedAt ?? cachedEntry?.cachedAt ?? null,
      }
      : {}),
  });
  return {
    ...resource,
    state: classifyDataSurface(resource, isEmpty, options.enabled !== false),
  };
}
