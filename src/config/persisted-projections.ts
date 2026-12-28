import type { OcxConfig } from "../types";
import { adoptCustomModelCatalogMigration, projectCustomModelCatalogMigration } from "../codex/custom-model-catalog-migration";
import { oneTimeConfigMigrationsAllowed } from "./migration-gate";
import { adoptReserveCapabilityMigration, isReserveCapabilityMigrated, projectReserveCapabilityMigration } from "./reserve-capability";

/**
 * Every one-time migration a whole-config write must carry, projected against the same pre-write
 * document. Writers call this once instead of each migration separately, so a new migration cannot
 * be wired into some write paths and silently missed by others.
 *
 * While an update may still be rolled back, no migration starts here. State an earlier write already
 * recorded is still carried, because dropping it would undo that migration.
 */
export function projectPersistedConfigMigrations(persisted: unknown, candidate: OcxConfig): OcxConfig {
  const allowed = oneTimeConfigMigrationsAllowed();
  const recorded = persisted !== null && typeof persisted === "object" && Object.hasOwn(persisted, "customModelCatalogMigration");
  const projected = allowed || recorded ? projectCustomModelCatalogMigration(persisted, candidate) : candidate;
  return allowed || isReserveCapabilityMigrated(persisted) ? projectReserveCapabilityMigration(persisted, projected) : projected;
}

/** Copy the migration state a successful projected write established onto the live object. */
export function adoptPersistedConfigMigrations(target: OcxConfig, projected: OcxConfig): void {
  adoptCustomModelCatalogMigration(target, projected);
  adoptReserveCapabilityMigration(target, projected);
}
