import { useDataSurface } from "./data-surface";
import type { AdvisorModelRow } from "./advisor-models";

export function useAdvisorModelCatalog(apiBase: string) {
  return useDataSurface<AdvisorModelRow[]>(
    `advisor-models:${apiBase}`,
    [apiBase],
    async signal => {
      const response = await fetch(`${apiBase}/api/models`, { signal });
      if (!response.ok) throw new Error(String(response.status));
      const rows: unknown = await response.json();
      if (!Array.isArray(rows) || !rows.every(row => row && typeof row.namespaced === "string" && row.namespaced.length > 0)) {
        throw new Error("Invalid model catalog");
      }
      return rows as AdvisorModelRow[];
    },
    { isEmpty: rows => rows.length === 0 },
  );
}
