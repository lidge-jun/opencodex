import type { OcxConfig } from "../types";
import { HELPER_MODEL_DEFAULTS_VERSION } from "../config/default-model-versions";

/** July 9 21:00 UTC = KST July 10 06:00. */
export const RETIRED_MODEL_MIGRATION_CUTOFF = Date.UTC(2026, 6, 9, 21, 0);

const RETIRED_SIDECAR_MODEL = "gpt-5.4-mini";
const REPLACEMENT_MODEL = "gpt-6-luna";

export { HELPER_MODEL_DEFAULTS_VERSION };
const PREVIOUS_HELPER_MODEL = "gpt-5.6-luna";

function runHelperModelDefaultsMigration(config: OcxConfig): boolean {
  if ((config.helperModelDefaultsVersion ?? 0) >= HELPER_MODEL_DEFAULTS_VERSION) return false;
  if (config.webSearchSidecar?.model === PREVIOUS_HELPER_MODEL) {
    config.webSearchSidecar = { ...config.webSearchSidecar, model: REPLACEMENT_MODEL };
  }
  if (config.visionSidecar?.model === PREVIOUS_HELPER_MODEL) {
    config.visionSidecar = { ...config.visionSidecar, model: REPLACEMENT_MODEL };
  }
  if (config.tokenGuardian?.codexWarmupModel === PREVIOUS_HELPER_MODEL) {
    config.tokenGuardian = { ...config.tokenGuardian, codexWarmupModel: REPLACEMENT_MODEL };
  }
  config.helperModelDefaultsVersion = HELPER_MODEL_DEFAULTS_VERSION;
  return true;
}

export function runRetiredCodexModelMigration(config: OcxConfig, now = Date.now()): boolean {
  if (now < RETIRED_MODEL_MIGRATION_CUTOFF) return runHelperModelDefaultsMigration(config);
  let migrated = false;
  if (config.webSearchSidecar?.model === RETIRED_SIDECAR_MODEL) {
    config.webSearchSidecar = { ...config.webSearchSidecar, model: REPLACEMENT_MODEL };
    migrated = true;
  }
  if (config.visionSidecar?.model === RETIRED_SIDECAR_MODEL) {
    config.visionSidecar = { ...config.visionSidecar, model: REPLACEMENT_MODEL };
    migrated = true;
  }
  if (config.tokenGuardian?.codexWarmupModel === RETIRED_SIDECAR_MODEL) {
    config.tokenGuardian = { ...config.tokenGuardian, codexWarmupModel: REPLACEMENT_MODEL };
    migrated = true;
  }
  return runHelperModelDefaultsMigration(config) || migrated;
}
