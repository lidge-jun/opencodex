import { mutatePersistedConfig } from "../config";
import { carryApiKeyBudgetUsage, recordApiKeyBudgetMigrationIntent } from "../server/api-key-budgets/runtime";
import { projectModelRenames } from "./model-rename-migration";
import { projectStaleContextWindows } from "./stale-context-window-migration";
import { projectStaleReasoningLists } from "./stale-reasoning-list-migration";
import { projectProviderDefaultMoves, projectStaleModelRosters } from "./stale-model-roster-migration";
import { projectStaleVisionClassifications } from "./stale-vision-classification-migration";
import { projectStaleNoVisionSeeds } from "./stale-no-vision-seed-migration";
import { projectDevinCliAuthMode } from "./devin-cli-authmode-migration";
import type { OcxConfig } from "../types";

/**
 * The startup projection: registry model renames, then the context-window, vision-classification
 * and model-roster repairs. Each fixes a saved row the registry can no longer reach on its own —
 * `enrichProviderFromRegistry` backfills a missing field and never rewrites a
 * present one — so they share this pass rather than adding a second boot step
 * with its own persistence, adopt, and failure handling.
 */
export function projectStartupConfigRepairs(config: OcxConfig): ReturnType<typeof projectModelRenames> {
  const renames = projectModelRenames(config);
  const windows = projectStaleContextWindows(renames.config);
  const reasoning = projectStaleReasoningLists(windows.config);
  const vision = projectStaleVisionClassifications(reasoning.config);
  const noVision = projectStaleNoVisionSeeds(vision.config);
  const rosters = projectStaleModelRosters(noVision.config);
  const defaults = projectProviderDefaultMoves(rosters.config);
  const devinCli = projectDevinCliAuthMode(defaults.config);
  return {
    config: devinCli.config,
    changed: renames.changed || windows.changed || reasoning.changed || vision.changed || noVision.changed || rosters.changed || defaults.changed || devinCli.changed,
    warnings: [...renames.warnings, ...windows.warnings, ...reasoning.warnings, ...vision.warnings, ...noVision.warnings, ...rosters.warnings, ...defaults.warnings, ...devinCli.warnings],
  };
}

/** Repair one config in place; an already repaired one is left unchanged. */
export function applyStartupConfigRepairs(config: OcxConfig): boolean {
  const next = projectStartupConfigRepairs(structuredClone(config));
  if (next.changed) adoptConfig(config, next.config);
  return next.changed;
}

/** A contended lock or failed write is reported like a missing file; its error text may hold private paths. */
function persistProjection(deps: ModelRenameStartupDeps, recordIntent: (before: OcxConfig, after: OcxConfig) => boolean) {
  try {
    return mutatePersistedConfig(fresh => {
      // The projection rewrites `fresh` in place; the carry needs the budgets as they were.
      const before = structuredClone(fresh);
      const next = deps.project(fresh);
      // Renames whose budget aliases cannot be recorded first are not published.
      const changed = next.changed && recordIntent(before, next.config);
      if (changed) adoptConfig(fresh, next.config);
      return { changed, value: { before, projection: next } };
    });
  } catch {
    return { status: "unavailable" as const, reason: "write failed" };
  }
}

export interface ModelRenameStartupDeps {
  project: typeof projectModelRenames;
  /** Injected writer for tests and callers that own their own persistence. */
  save?: (config: OcxConfig) => void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Recursive key-by-key adopt: descend into a changed container, replace only changed leaves. */
function adoptRecord(live: Record<string, unknown>, next: Record<string, unknown>): void {
  for (const key of Object.keys(live)) {
    if (!(key in next)) delete live[key];
  }
  for (const [key, value] of Object.entries(next)) {
    const current = live[key];
    if (JSON.stringify(current) === JSON.stringify(value)) continue;
    if (isPlainObject(current) && isPlainObject(value)) {
      adoptRecord(current, value);
      continue;
    }
    live[key] = value;
  }
}

/**
 * Copy `source` onto `target` in place, touching only the keys that actually differ.
 *
 * A clear-and-reassign preserves the top-level object identity while silently detaching every
 * nested sub-object a caller still holds a live reference to. The renames rewrite one provider
 * row at a time, so every sibling row — and the `providers` container itself — must survive
 * with its identity intact.
 */
function adoptConfig(target: OcxConfig, source: OcxConfig): void {
  if (target === source) return;
  adoptRecord(
    target as unknown as Record<string, unknown>,
    structuredClone(source) as unknown as Record<string, unknown>,
  );
}

/**
 * Apply registry model renames to the saved config at startup (issue #1610).
 *
 * No backup is taken, unlike the OpenAI tier and Alibaba region migrations: those
 * rewrite credentials and provider identity, where a bad projection is not
 * recoverable from the config alone. This one only rewrites model ids that the
 * registry itself no longer seeds, and the pre-migration value is a string this
 * file still names, so the change is reversible by hand.
 *
 * Persistence failure is not fatal. This runs inside `startServer`, so a missing, malformed or
 * contended config degrades to a warning plus the in-memory projection rather than taking the
 * boot path down.
 */
export function runModelRenameStartupMigration(
  config: OcxConfig,
  deps: ModelRenameStartupDeps = { project: projectStartupConfigRepairs },
): OcxConfig {
  const projection = deps.project(structuredClone(config));
  if (!projection.changed) {
    for (const warning of projection.warnings) console.warn(`[model-rename-migration] ${warning}`);
    return config;
  }
  // Renames are never published when the aliases keeping their budgets' consumption cannot be
  // recorded first: a stop before the carry would lose them. The run adopts them in memory instead.
  let intentRefusal: string | undefined;
  const recordIntent = (before: OcxConfig, after: OcxConfig): boolean => {
    try {
      recordApiKeyBudgetMigrationIntent(before, after);
      intentRefusal = undefined;
      return true;
    } catch (error) {
      intentRefusal = error instanceof Error ? error.message : String(error);
      return false;
    }
  };
  if (deps.save && recordIntent(config, projection.config)) {
    deps.save(projection.config);
    carryApiKeyBudgetUsage(config, projection.config);
    adoptConfig(config, projection.config);
    for (const warning of projection.warnings) console.warn(`[model-rename-migration] ${warning}`);
    return config;
  }
  const outcome = deps.save ? undefined : persistProjection(deps, recordIntent);
  if (outcome === undefined || outcome.status === "unavailable" || intentRefusal !== undefined) {
    const reason = outcome?.status === "unavailable" ? outcome.reason : intentRefusal;
    console.warn(
      `[model-rename-migration] persistence unavailable (${reason}); applying the renames `
      + "in memory for this run only.",
    );
    carryApiKeyBudgetUsage(config, projection.config);
    adoptConfig(config, projection.config);
    for (const warning of projection.warnings) console.warn(`[model-rename-migration] ${warning}`);
    return config;
  }
  if (outcome.status === "committed") carryApiKeyBudgetUsage(outcome.value.before, outcome.value.projection.config);
  adoptConfig(config, outcome.value.projection.config);
  for (const warning of outcome.value.projection.warnings) console.warn(`[model-rename-migration] ${warning}`);
  return config;
}
