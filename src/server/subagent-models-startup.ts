import { mutatePersistedConfig } from "../config";
import { runRetiredCodexModelMigration } from "../codex/retired-model-migration";
import { migrateSubagentModels } from "../config/subagent-models";
import { applyStartupConfigRepairs } from "../providers/model-rename-startup";
import type { OcxConfig } from "../types";

type Migration = (config: OcxConfig) => boolean;

/**
 * Rebase the upgrade on disk so another startup cannot apply it twice; an unwritable config keeps it in memory.
 * The returned document replaces the live one, and the file does not hold an `earlier` move whose own write
 * failed, so those run again on it first (#10029). Each is a no-op once the file has it.
 */
function migrateStartupModels(config: OcxConfig, earlier: readonly Migration[], migrate: Migration, label: string, upgraded: string): OcxConfig {
  const projection = { ...config };
  if (!migrate(projection)) return config;
  try {
    const outcome = mutatePersistedConfig(fresh => {
      let changed = false;
      for (const step of [...earlier, migrate]) changed = step(fresh) || changed;
      return { changed, value: fresh };
    });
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
  return migrateStartupModels(config, [applyStartupConfigRepairs], migrateSubagentModels, "subagent-models-migration", "roster");
}

/**
 * Retired and superseded Codex-login helper models (web search, vision, pool warmup). See
 * src/codex/retired-model-migration.ts for why exact equality also rewrites an explicit
 * gpt-5.4-mini. Every config records this move once, so a failed write must not stop startup.
 */
export function migrateStartupHelperModels(config: OcxConfig): OcxConfig {
  return migrateStartupModels(config, [applyStartupConfigRepairs, migrateSubagentModels],
    fresh => runRetiredCodexModelMigration(fresh), "helper-models-migration", "helper models");
}
