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
      const response = await fetch(`${apiBase}/api/config`, { signal });
      if (!response.ok) {
        if (!signal.aborted) clearHomeConfigSummaryCache(apiBase);
        return null;
      }
      const body: unknown = await response.json();
      if (isPlainObject(body) && isPlainObject(body.providers)) {
        const summary: HomeConfigSummary = { providerCount: Object.keys(body.providers).length };
        if (!signal.aborted) writeHomeConfigSummaryCache(apiBase, summary);
        return summary;
      }
      return { providerCount: 0 };
    },
    cached ? { initialData: cached } : undefined,
  );
}
