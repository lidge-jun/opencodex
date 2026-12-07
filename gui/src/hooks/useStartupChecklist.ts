import { usageSessionSnapshot } from "../api";
import { homeSessionCurrent } from "../home-session-cache";
import { useMemo } from "react";
import { useClientResource, useKeyedClientResource } from "../client-resource";
import {
  clearStartupChecklistCache,
  readStartupChecklistCache,
  writeStartupChecklistCache,
} from "../home-session-cache";
import { STARTUP_HEALTH_STALE_RETRY_MS, type StartupChecklistBody } from "../startup-health-ui";

type StartupBody = StartupChecklistBody;

export function useStartupChecklist(apiBase: string, options?: { enabled?: boolean }) {
  const enabled = options?.enabled !== false;
  const key = `home-startup:${apiBase}`;
  const cached = useMemo(() => (enabled ? readStartupChecklistCache(apiBase) : null), [apiBase, enabled]);
  const load = async (signal: AbortSignal): Promise<StartupBody | null> => {
    const sessionGeneration = usageSessionSnapshot().generation;
    try {
      const response = await fetch(`${apiBase}/api/startup-health`, { signal });
      if (!response.ok) {
        if (!signal.aborted && homeSessionCurrent(sessionGeneration)) clearStartupChecklistCache(apiBase);
        return null;
      }
      const next = (await response.json()) as StartupBody | null;
      if (!signal.aborted && homeSessionCurrent(sessionGeneration) && next && next.diagnosticStale !== true) {
        writeStartupChecklistCache(apiBase, next);
      }
      return next;
    } catch (error) {
      if (!signal.aborted && homeSessionCurrent(sessionGeneration)) clearStartupChecklistCache(apiBase);
      throw error;
    }
  };
  const resource = useKeyedClientResource(key, [apiBase], load, {
    enabled,
    ...(cached ? { initialData: cached } : {}),
  });
  // A second subscription delegates scheduling and in-flight deduplication to the
  // shared resource. Remove it after a fresh result or any failed attempt.
  useClientResource(key, load, {
    enabled: enabled && resource.lastAttemptOk && resource.data?.diagnosticStale === true,
    pollMs: STARTUP_HEALTH_STALE_RETRY_MS,
  });
  // When the latest check failed, do not let retained/cached data mark autostart done
  // or show a stale Desktop hint; keep `error` intact for callers.
  return resource.error != null ? { ...resource, data: undefined } : resource;
}
