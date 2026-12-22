import { mutatePersistedConfig } from "../config";
import { applyStartupConfigRepairs } from "../providers/model-rename-startup";
import { projectStaleReasoningLists } from "../providers/stale-reasoning-list-migration";
import { migrateZaiResponsesDefault, ZAI_PROVIDER_ID } from "../providers/zai-responses-migration";
import type { OcxConfig } from "../types";

/**
 * Move the row, then correct its saved reasoning metadata. The general startup repair ran before
 * the move and skipped the row, because it only accepts the current address and adapter.
 */
function moveZaiRow(config: OcxConfig): { changed: boolean; warnings: string[] } {
  if (!migrateZaiResponsesDefault(config)) return { changed: false, warnings: [] };
  const row = structuredClone(config.providers[ZAI_PROVIDER_ID]!);
  config.providers = { ...config.providers, [ZAI_PROVIDER_ID]: row };
  const { warnings } = projectStaleReasoningLists({ ...config, providers: { [ZAI_PROVIDER_ID]: row } });
  return { changed: true, warnings };
}

/** Rebase the one-time Z.AI wire upgrade before initializing any live config consumers. */
export function migrateStartupZaiResponses(config: OcxConfig): OcxConfig {
  const projection = { ...config };
  const moved = moveZaiRow(projection);
  if (!moved.changed) return config;
  let warnings = moved.warnings;
  try {
    const outcome = mutatePersistedConfig(fresh => {
      const next = moveZaiRow(fresh);
      // The returned document replaces the live config. Repairs whose own save failed earlier are
      // only in memory, so they are applied again here.
      const repaired = applyStartupConfigRepairs(fresh);
      return { changed: next.changed || repaired, value: { config: fresh, warnings: next.warnings } };
    });
    if (outcome.status !== "unavailable") {
      warnings = outcome.value.warnings;
      return outcome.value.config;
    }
    console.warn(`[zai-responses-migration] Persistence unavailable (${outcome.reason}); using Responses in memory only.`);
  } catch {
    // Filesystem errors can carry private paths. Startup must still remain available.
    console.warn("[zai-responses-migration] Persistence failed; using Responses in memory only.");
  } finally {
    for (const warning of warnings) console.warn(`[zai-responses-migration] ${warning}`);
  }
  return projection;
}
