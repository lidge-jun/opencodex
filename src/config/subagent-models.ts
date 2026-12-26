import type { OcxConfig } from "../types";
import {
  NATIVE_GPT6_ASTRA_MODEL,
  NATIVE_GPT6_LUNA_MODEL,
  NATIVE_GPT6_SOL_MODEL,
  NATIVE_GPT61_SOL_MODEL,
  NATIVE_GPT62_ASTRA_MODEL,
  NATIVE_GPT62_SOL_MODEL,
  NATIVE_GPT63_ASTRA_MODEL,
} from "../codex/catalog/native-models";

export const SUBAGENT_MODELS_VERSION = 5;

/**
 * Roster cap, matching the `spawn_agent` override window of Codex 0.171 and later
 * (`MAX_SPAWN_AGENT_MODEL_OVERRIDES`, codex-rs core/src/agent/child_config.rs). Codex up to 0.170
 * shows the first five rows of a longer roster and still accepts the others by exact id.
 */
export const MAX_SUBAGENT_MODELS = 16;

/** Native featured defaults: GPT-6.3 Astra, GPT-6.2 Sol and GPT-6 Luna. */
export const DEFAULT_SUBAGENT_MODELS = [NATIVE_GPT63_ASTRA_MODEL, NATIVE_GPT62_SOL_MODEL, NATIVE_GPT6_LUNA_MODEL];

/** Bare native families the version-2 upgrade removes from a roster. */
const RETIRED_ROSTER_FAMILY = /^gpt-5\.[56](?:-|$)/;
/** Retired rows whose GPT-6 successor takes their place. */
const ROSTER_SUCCESSORS: ReadonlyMap<string, string> = new Map([
  ["gpt-5.6-sol", NATIVE_GPT6_SOL_MODEL],
  ["gpt-5.6-luna", NATIVE_GPT6_LUNA_MODEL],
]);
const SUCCESSOR_IDS = new Set(ROSTER_SUCCESSORS.values());

/**
 * Replace Sol/Luna with their GPT-6 rows and drop every other bare 5.5/5.6 id, in place order.
 * Ids with a "/" name a routed or account-qualified target and keep their exact spelling.
 * A list that only held retired rows receives the defaults instead of becoming empty.
 */
function upgradeRetiredRosterRows(models: readonly string[]): string[] {
  const upgraded: string[] = [];
  for (const model of models) {
    const next = model.includes("/")
      ? model
      : ROSTER_SUCCESSORS.get(model) ?? (RETIRED_ROSTER_FAMILY.test(model) ? null : model);
    if (next === null || (SUCCESSOR_IDS.has(next) && upgraded.includes(next))) continue;
    upgraded.push(next);
  }
  return upgraded.length === 0 && models.length > 0 ? [...DEFAULT_SUBAGENT_MODELS] : upgraded;
}

/**
 * Version 3: GPT-6 Sol gives its roster slot to GPT-6.1 Sol, in place, once. Only the bare id
 * moves; a routed or account-qualified id keeps its exact spelling. GPT-6 Sol stays a supported
 * model, so a user who adds it back afterwards keeps it.
 */
const ROSTER_V3_SUCCESSORS = new Map([[NATIVE_GPT6_SOL_MODEL, NATIVE_GPT61_SOL_MODEL]]);

// V4 replaces the prior bare defaults. Qualified targets and earlier user re-selections keep their ids.
const ROSTER_V4_SUCCESSORS = new Map([
  [NATIVE_GPT6_ASTRA_MODEL, NATIVE_GPT62_ASTRA_MODEL],
  [NATIVE_GPT61_SOL_MODEL, NATIVE_GPT62_SOL_MODEL],
]);

// V5 advances bare GPT-6.2 Astra to GPT-6.3 Astra while keeping qualified ids and earlier user re-selections.
const ROSTER_V5_SUCCESSORS = new Map([
  [NATIVE_GPT62_ASTRA_MODEL, NATIVE_GPT63_ASTRA_MODEL],
]);

function upgradeRosterRows(models: readonly string[], successors: ReadonlyMap<string, string>): string[] {
  return [...new Set(models.map(model => successors.get(model) ?? model))];
}

/** One-time upgrades; later user edits (including removing Astra) remain authoritative. */
export function migrateSubagentModels(config: OcxConfig): boolean {
  const version = config.subagentModelsVersion ?? 0;
  if (version >= SUBAGENT_MODELS_VERSION) return false;
  if (version < 1) {
    if (config.subagentModels === undefined) {
      config.subagentModels = [...DEFAULT_SUBAGENT_MODELS];
    } else {
      const retained = [...new Set([NATIVE_GPT6_ASTRA_MODEL, ...config.subagentModels])].slice(0, 5);
      // Cap first: do not rescue a fifth old choice. Retained 5.5 belongs at the bottom.
      config.subagentModels = retained.filter(model => model !== "gpt-5.5");
      if (retained.includes("gpt-5.5")) config.subagentModels.push("gpt-5.5");
    }
  }
  if (version < 2 && config.subagentModels !== undefined) {
    config.subagentModels = upgradeRetiredRosterRows(config.subagentModels);
  }
  if (config.subagentModels !== undefined) {
    if (version < 3) config.subagentModels = upgradeRosterRows(config.subagentModels, ROSTER_V3_SUCCESSORS);
    if (version < 4) config.subagentModels = upgradeRosterRows(config.subagentModels, ROSTER_V4_SUCCESSORS);
    config.subagentModels = upgradeRosterRows(config.subagentModels, ROSTER_V5_SUCCESSORS);
  }
  config.subagentModelsVersion = SUBAGENT_MODELS_VERSION;
  return true;
}

export const SAFE_AGENT_MODEL_ID = /^[a-z0-9][a-z0-9._:/@+\[\]~-]*$/i;

export function isSubagentModelEntry(value: unknown): value is string {
  return typeof value === "string" && SAFE_AGENT_MODEL_ID.test(value);
}

export function rawSubagentModelForce(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const cc = (value as Record<string, unknown>).claudeCode;
  return cc && typeof cc === "object" && !Array.isArray(cc) ? (cc as Record<string, unknown>).subagentModelForce : undefined;
}
