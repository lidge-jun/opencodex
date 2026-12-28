import { mutatePersistedConfig } from "../config";
import { applyStartupConfigRepairs } from "../providers/model-rename-startup";
import { migrateXaiResponsesDefault } from "../providers/xai-responses-opt-in";
import type { OcxConfig } from "../types";

/** Rebase the one-time wire upgrade before initializing any live config consumers. */
export function migrateStartupXaiResponses(config: OcxConfig): OcxConfig {
  const projection = { ...config };
  if (!migrateXaiResponsesDefault(projection)) return config;
  try {
    const outcome = mutatePersistedConfig(fresh => {
      const moved = migrateXaiResponsesDefault(fresh);
      // The returned document replaces the live config. Repairs whose own save failed earlier are
      // only in memory, so they are applied again here.
      const repaired = applyStartupConfigRepairs(fresh);
      return { changed: moved || repaired, value: fresh };
    });
    if (outcome.status !== "unavailable") return outcome.value;
    console.warn(`[xai-responses-migration] Persistence unavailable (${outcome.reason}); using Responses in memory only.`);
  } catch {
    // Filesystem errors can carry private paths. Startup must still remain available.
    console.warn("[xai-responses-migration] Persistence failed; using Responses in memory only.");
  }
  return projection;
}
