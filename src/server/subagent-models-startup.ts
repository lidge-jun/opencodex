import { mutatePersistedConfig } from "../config";
import { runRetiredCodexModelMigration } from "../codex/retired-model-migration";
import { migrateSubagentModels } from "../config/subagent-models";
import type { OcxConfig } from "../types";

/** Rebase the upgrade on disk so another startup cannot apply it twice; an unwritable config keeps it in memory. */
function migrateStartupModels(config: OcxConfig, migrate: (config: OcxConfig) => boolean, label: string, upgraded: string): OcxConfig {
  const projection = { ...config };
  if (!migrate(projection)) return config;
  try {
    const outcome = mutatePersistedConfig(fresh => ({
      changed: migrate(fresh),
      value: fresh,
    }));
    if (outcome.status === "unavailable") {
      console.warn(`[${label}] Persistence unavailable (${outcome.reason}); using the upgraded ${upgraded} in memory only.`);
    } else {
      // Called before live consumers are initialized: later startup saves must
      // use the whole rebased document, not stale unrelated fields from loadConfig.
      return outcome.value;
    }
  } catch {
    // A contended coordinator or failed atomic write must not prevent proxy startup.
    // Do not log the exception: filesystem errors may contain private paths.
    console.warn(`[${label}] Persistence failed; using the upgraded ${upgraded} in memory only.`);
  }
  return projection;
}

export function migrateStartupSubagentModels(config: OcxConfig): OcxConfig {
  return migrateStartupModels(config, migrateSubagentModels, "subagent-models-migration", "roster");
}

/**
 * Retired and superseded Codex-login helper models (web search, vision, pool warmup). See
 * src/codex/retired-model-migration.ts for why exact equality also rewrites an explicit
 * gpt-5.4-mini. Every config records this move once, so a failed write must not stop startup.
 */
export function migrateStartupHelperModels(config: OcxConfig): OcxConfig {
  return migrateStartupModels(config, fresh => runRetiredCodexModelMigration(fresh), "helper-models-migration", "helper models");
}
