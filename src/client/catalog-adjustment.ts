/**
 * A copy of a downloaded catalog without the reasoning levels this Codex cannot use (#10018).
 *
 * Codex older than 0.138.0 exits on a level name it does not know, so one new model used to hold back
 * the whole catalog. #4207 permits a local copy that differs from the Hub's as long as the difference
 * is disclosed, so the copy carries a record of it. The record goes away with the next full catalog,
 * and comparing it with the previous one is what shows each change to the user once.
 *
 * Only the file written for this Codex changes. The Hub's catalog and OpenCodex's own list do not.
 */
import { readFileSync } from "node:fs";
import { hasOrdinaryNativeOpenAiRow } from "../codex/catalog/control-plane";
import { catalogEffortCompatibility, catalogEntryEfforts } from "../codex/catalog/effort";
import type { RawEntry } from "../codex/catalog/parsing";
import { isCodexControlPlaneModel } from "../codex/control-plane-models";
import { DEFAULT_CATALOG_PATH } from "../codex/paths";
import { terminalSafeText } from "../lib/terminal-safe-text";
import { codexEffortRank } from "../reasoning-effort";

/** Codex reads only `models` from this file and ignores other top-level fields. */
const RECORD_FIELD = "opencodex_adjusted";
const FALLBACK_CEILING = "medium";

export interface CatalogAdjustment {
  removedLevels: string[];
  /** `defaultLevel` is present only when the Hub's default was one of the removed levels. */
  changedModels: Array<{ model: string; defaultLevel?: string }>;
  omittedModels: string[];
}

/**
 * The default for a row that lost its own. It never exceeds the Hub's default when that has a known
 * order and a lower level remains. It is never left out: Codex shows a missing default as "none", and
 * its model picker then sends "none" to the provider.
 */
function replacementDefault(removed: string, remaining: readonly string[]): string {
  const ranked = remaining.filter(level => codexEffortRank(level) >= 0)
    .sort((a, b) => codexEffortRank(a) - codexEffortRank(b));
  const known = codexEffortRank(removed);
  const ceiling = known >= 0 ? known : codexEffortRank(FALLBACK_CEILING);
  return ranked.filter(level => codexEffortRank(level) <= ceiling).at(-1) ?? ranked[0] ?? remaining[0]!;
}

/** Undefined when no usable catalog remains, or when something other than an unknown level is wrong. */
export function adjustCatalogForCodex(
  body: string,
  supported: ReadonlySet<string>,
  version: string | null,
): string | undefined {
  const catalog = JSON.parse(body) as { models: RawEntry[] };
  const { unsupportedEfforts } = catalogEffortCompatibility(catalog.models, supported, version);
  if (unsupportedEfforts.includes("")) return undefined;
  const removed = new Set(unsupportedEfforts);
  const record: CatalogAdjustment = { removedLevels: [...unsupportedEfforts], changedModels: [], omittedModels: [] };
  let models = catalog.models.flatMap(entry => {
    const levels = catalogEntryEfforts(entry);
    const originalDefault = typeof entry.default_reasoning_level === "string" ? entry.default_reasoning_level : undefined;
    const defaultRemoved = originalDefault !== undefined && removed.has(originalDefault);
    if (!defaultRemoved && !levels.some(level => removed.has(level))) return [entry];
    const remaining = levels.filter(level => !removed.has(level));
    const model = String(entry.slug);
    if (remaining.length === 0) {
      record.omittedModels.push(model);
      return [];
    }
    const defaultLevel = defaultRemoved ? replacementDefault(originalDefault, remaining) : undefined;
    record.changedModels.push({ model, ...(defaultLevel ? { defaultLevel } : {}) });
    return [{
      ...entry,
      supported_reasoning_levels: (entry.supported_reasoning_levels as Array<{ effort?: string }>)
        .filter(level => typeof level?.effort !== "string" || !removed.has(level.effort)),
      ...(defaultLevel ? { default_reasoning_level: defaultLevel } : {}),
    }];
  });
  // Codex's reviewer rows are only useful next to an ordinary native model.
  if (hasOrdinaryNativeOpenAiRow(catalog.models) && !hasOrdinaryNativeOpenAiRow(models)) {
    models = models.filter(entry => {
      if (!isCodexControlPlaneModel(entry.slug)) return true;
      record.omittedModels.push(String(entry.slug));
      return false;
    });
  }
  if (models.length === 0 || !catalogEffortCompatibility(models, supported, version).compatible) return undefined;
  return JSON.stringify({ ...catalog, models, [RECORD_FIELD]: record });
}

/** The record a catalog carries, or undefined for the full catalog of the Hub. */
export function catalogAdjustment(body: string): CatalogAdjustment | undefined {
  try {
    const record = (JSON.parse(body) as Record<string, unknown> | null)?.[RECORD_FIELD] as CatalogAdjustment | undefined;
    return record && [record.removedLevels, record.changedModels, record.omittedModels].every(Array.isArray) ? record : undefined;
  } catch { return undefined; }
}

function names(models: readonly string[]): string {
  return models.length > 3 ? `${models.slice(0, 3).join(", ")} and ${models.length - 3} more` : models.join(", ");
}

/** What to tell the user about a catalog about to be written, or null when the installed one already says it. */
export function catalogAdjustmentNotice(nextBody: string, path = DEFAULT_CATALOG_PATH): string | null {
  const next = catalogAdjustment(nextBody);
  if (!next) return null;
  try {
    if (JSON.stringify(catalogAdjustment(readFileSync(path, "utf8"))) === JSON.stringify(next)) return null;
  } catch { /* No readable catalog, so nothing was shown yet. */ }
  const { removedLevels, changedModels, omittedModels } = next;
  const defaults = changedModels.flatMap(row => row.defaultLevel ? [`${row.model} (${row.defaultLevel})`] : []);
  // Names come from another machine.
  return terminalSafeText([
    `This Codex cannot use the reasoning ${removedLevels.length === 1 ? "level" : "levels"} ${removedLevels.join(", ")}.`,
    ...(changedModels.length ? [`Removed from ${names(changedModels.map(row => row.model))}.`] : []),
    ...(defaults.length ? [`New default level: ${names(defaults)}.`] : []),
    ...(omittedModels.length ? [`Left out, because no usable level remains: ${names(omittedModels)}.`] : []),
    "Upgrade Codex and run `ocx sync` to restore the full list.",
  ].join(" "));
}
