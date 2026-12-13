import { usageSessionSnapshot } from "../api";
import { homeSessionCurrent } from "../home-session-cache";
import { useMemo } from "react";
import { useKeyedClientResource } from "../client-resource";
import {
  clearHomeConfigSummaryCache,
  readHomeConfigSummaryCache,
  writeHomeConfigSummaryCache,
  type HomeConfigSummary,
} from "../home-session-cache";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function useHomeConfigSummary(apiBase: string) {
  const cached = useMemo(() => readHomeConfigSummaryCache(apiBase), [apiBase]);
  return useKeyedClientResource<HomeConfigSummary | null>(
    `home-config:${apiBase}`,
    [apiBase],
    async (signal) => {
      const sessionGeneration = usageSessionSnapshot().generation;
      const response = await fetch(`${apiBase}/api/config`, { signal });
      if (!response.ok) {
        if (!signal.aborted && homeSessionCurrent(sessionGeneration)) clearHomeConfigSummaryCache(apiBase);
        return null;
      }
      const body: unknown = await response.json();
      if (isPlainObject(body) && isPlainObject(body.providers)) {
        const summary: HomeConfigSummary = { providerCount: Object.keys(body.providers).length };
        if (!signal.aborted && homeSessionCurrent(sessionGeneration)) writeHomeConfigSummaryCache(apiBase, summary);
        return summary;
      }
      return { providerCount: 0 };
    },
    cached ? { initialData: cached } : undefined,
  );
}
