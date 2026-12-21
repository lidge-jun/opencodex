/**
 * One-time migration off Codex-login models that upstream has retired.
 *
 * Originally this only moved the two sidecar defaults, and it was written when
 * `gpt-5.4-mini` was merely superseded rather than withdrawn. Once OpenAI retired the
 * model the same stored value stopped being a stale preference and became a guaranteed
 * 404 on every web-search, vision and pool-warmup call, so the pool warmup slug joined
 * the set.
 *
 * The match is exact equality, which means an explicitly chosen `gpt-5.4-mini` is
 * rewritten too. That is deliberate: there is no configuration in which continuing to
 * send a withdrawn model is what the operator wanted. Any other value is left alone.
 */
import type { OcxConfig } from "../types";

/** July 9 21:00 UTC = KST July 10 06:00. */
export const RETIRED_MODEL_MIGRATION_CUTOFF = Date.UTC(2026, 6, 9, 21, 0);

const RETIRED_SIDECAR_MODEL = "gpt-5.4-mini";
const REPLACEMENT_MODEL = "gpt-6-luna";

/**
 * Owner decision 2026-12-22: the Codex-login helper fallback moved from GPT-5.6 Luna to GPT-6
 * Luna (ungated on the ChatGPT plans, same 373,000 Codex window, lower price). A stored
 * `gpt-5.6-luna` in the three helper slots is the value this file used to write, so it moves too,
 * once. The marker keeps a later deliberate choice of GPT-5.6 Luna.
 */
export const HELPER_MODEL_DEFAULTS_VERSION = 1;
const PREVIOUS_HELPER_MODEL = "gpt-5.6-luna";

function runHelperModelDefaultsMigration(config: OcxConfig): boolean {
  if ((config.helperModelDefaultsVersion ?? 0) >= HELPER_MODEL_DEFAULTS_VERSION) return false;
  const present = config.webSearchSidecar?.model !== undefined
    || config.visionSidecar?.model !== undefined
    || config.tokenGuardian?.codexWarmupModel !== undefined;
  if (!present) return false;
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

/**
 * @returns true when the config changed and the caller should persist it.
 */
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
