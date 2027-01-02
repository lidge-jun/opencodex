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
import { clearProviderPersistentLevel, hasProviderPersistentLevel } from "../codex/catalog/persistent-reasoning";
import { hasOrdinaryNativeOpenAiRow } from "../codex/catalog/control-plane";
import { catalogEffortCompatibility, catalogEntryEfforts, EVERY_KNOWN_EFFORT } from "../codex/catalog/effort";
import type { RawEntry } from "../codex/catalog/parsing";
import { isCodexControlPlaneModel } from "../codex/control-plane-models";
import { DEFAULT_CATALOG_PATH } from "../codex/paths";
import { jsonUtf8Bytes } from "../lib/json-byte-size";
import { terminalSafeText } from "../lib/terminal-safe-text";
import { TranslatorBudgetExceededError } from "../lib/translator-budget";
import { codexEffortRank } from "../reasoning-effort";
import { MAX_REMOTE_CATALOG_BYTES } from "../server/catalog-download";
import { HubClientError } from "./hub-client";

/** Codex reads only `models` from this file and ignores other top-level fields. */
export const CATALOG_ADJUSTMENT_RECORD_FIELD = "opencodex_adjusted";
const RECORD_FIELD = CATALOG_ADJUSTMENT_RECORD_FIELD;
const FALLBACK_CEILING = "medium";

export interface CatalogAdjustment {
  removedLevels: string[];
  /** `defaultLevel` is present only when the Hub's default was one of the removed levels. */
  changedModels: Array<{ model: string; defaultLevel?: string }>;
  omittedModels: string[];
  /** Context windows of omitted models so Claude Code still knows their context sizes (#10035). */
  omittedContextWindows?: Record<string, number>;
  /** Models no Codex can read, because their level list is missing or malformed. Present only when there are any. */
  unreadableModels?: string[];
  /** Present when the levels were removed because the local Codex could not be asked what it supports. */
  unknownCodex?: true;
}

/** False when the level list is missing or malformed. Codex then rejects the whole file, in every version. */
export function readableCatalogRow(entry: RawEntry): boolean {
  return !catalogEffortCompatibility([entry], new Set(), "0.138.0").unsupportedEfforts.includes("");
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

/**
 * Undefined when no usable catalog remains. A `null` ladder belongs to a Codex that could not be asked:
 * it loses only levels that are new to OpenCodex, unless its version is known to read them.
 */
export function adjustCatalogForCodex(
  body: string,
  observed: ReadonlySet<string> | null,
  version: string | null,
): { body: string; adjustment: CatalogAdjustment } | undefined {
  const supported = observed ?? EVERY_KNOWN_EFFORT;
  const catalog = JSON.parse(body) as { models: RawEntry[] };
  const unreadable: string[] = [];
  const readable = catalog.models.filter(entry => readableCatalogRow(entry) || !unreadable.push(String(entry.slug)));
  const { unsupportedEfforts } = catalogEffortCompatibility(readable, supported, version);
  const allRemoved = new Set(unsupportedEfforts);
  const withoutProxy = new Set(unsupportedEfforts.filter(level => level !== "persistent" || !supported.has(level)));
  const record: CatalogAdjustment = {
    removedLevels: [...unsupportedEfforts], changedModels: [], omittedModels: [],
    ...(unreadable.length ? { unreadableModels: unreadable } : {}),
    ...(!observed && unsupportedEfforts.length ? { unknownCodex: true as const } : {}),
  };
  const omittedContextWindows: Record<string, number> = Object.create(null);
  const recordOmitted = (entry: RawEntry): void => {
    const model = String(entry.slug);
    record.omittedModels.push(model);
    const contextWindow = (entry as Record<string, unknown>).context_window;
    if (
      typeof contextWindow === "number"
      && Number.isFinite(contextWindow)
      && contextWindow > 0
      && omittedContextWindows[model] === undefined
    ) {
      omittedContextWindows[model] = contextWindow;
    }
  };
  let models = readable.flatMap(entry => {
    const removed = hasProviderPersistentLevel(entry) ? allRemoved : withoutProxy;
    const levels = catalogEntryEfforts(entry);
    const originalDefault = typeof entry.default_reasoning_level === "string" ? entry.default_reasoning_level : undefined;
    const defaultRemoved = originalDefault !== undefined && removed.has(originalDefault);
    if (!defaultRemoved && !levels.some(level => removed.has(level))) return [entry];
    const remaining = levels.filter(level => !removed.has(level));
    const model = String(entry.slug);
    if (remaining.length === 0) {
      recordOmitted(entry);
      return [];
    }
    const defaultLevel = defaultRemoved ? replacementDefault(originalDefault, remaining) : undefined;
    record.changedModels.push({ model, ...(defaultLevel ? { defaultLevel } : {}) });
    const adjusted = { ...entry };
    // The paired labels may be all that identifies a damaged proxy row. Clear before filtering.
    if (removed.has("persistent")) clearProviderPersistentLevel(adjusted);
    adjusted.supported_reasoning_levels = (adjusted.supported_reasoning_levels as Array<{ effort?: string }>)
      .filter(level => typeof level?.effort !== "string" || !removed.has(level.effort));
    if (defaultLevel) adjusted.default_reasoning_level = defaultLevel;
    return [adjusted];
  });
  // Codex's reviewer rows are only useful next to an ordinary native model.
  if (hasOrdinaryNativeOpenAiRow(catalog.models) && !hasOrdinaryNativeOpenAiRow(models)) {
    models = models.filter(entry => {
      if (!isCodexControlPlaneModel(entry.slug)) return true;
      recordOmitted(entry);
      return false;
    });
  }
  if (Object.keys(omittedContextWindows).length > 0) {
    record.omittedContextWindows = { ...omittedContextWindows };
  }
  if (models.length === 0 || !catalogEffortCompatibility(models, supported, version).compatible) return undefined;
  const copy = { ...catalog, models, [RECORD_FIELD]: record };
  // The record counts toward the same limit as the rows. Measure before allocating the final string.
  try {
    jsonUtf8Bytes(copy, MAX_REMOTE_CATALOG_BYTES);
  } catch (error) {
    if (!(error instanceof TranslatorBudgetExceededError)) throw error;
    throw new HubClientError("body_too_large", "The adjusted Hub catalog exceeds the allowed size");
  }
  return { body: JSON.stringify(copy), adjustment: record };
}

function label(name: string): string {
  // Keep surrogate pairs together. Escaping belongs to the terminal renderer.
  return name.length <= 96 ? name : name.slice(0, 96).replace(/[\uD800-\uDBFF]$/, "") + "…";
}

function summarize<T>(items: readonly T[], format: (item: T) => string): string {
  const first = items.slice(0, 3).map(format).join(", ");
  return items.length > 3 ? `${first} and ${items.length - 3} more` : first;
}

export function catalogNames(items: readonly string[], missing = ""): string {
  return summarize(items, name => label(name || missing));
}

function noticeComparisonView(value: unknown): unknown {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const { omittedContextWindows: _omittedContextWindows, ...rest } = value as Record<string, unknown>;
  return rest;
}

/** What to tell the user about the copy about to be written, or null when the installed one already says it. */
export function catalogAdjustmentNotice(next: CatalogAdjustment | undefined, path = DEFAULT_CATALOG_PATH): string | null {
  if (!next) return null;
  try {
    const installed = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> | null;
    if (Bun.deepEquals(noticeComparisonView(installed?.[RECORD_FIELD]), noticeComparisonView(next), true)) return null;
  } catch { /* No readable catalog, so nothing was shown yet. */ }
  const { removedLevels, changedModels, omittedModels, unreadableModels = [], unknownCodex } = next;
  const defaults = changedModels.filter(row => row.defaultLevel);
  return terminalSafeText([
    ...(removedLevels.length ? [`${unknownCodex ? "OpenCodex could not find out whether this Codex can use" : "This Codex cannot use"} the reasoning ${removedLevels.length === 1 ? "level" : "levels"} ${catalogNames(removedLevels)}.`] : []),
    ...(changedModels.length ? [`Removed from ${summarize(changedModels, row => label(row.model))}.`] : []),
    ...(defaults.length ? [`New default level: ${summarize(defaults, row => `${label(row.model)} (${label(row.defaultLevel!)})`)}.`] : []),
    ...(omittedModels.length ? [`Left out, because no usable level remains: ${catalogNames(omittedModels)}.`] : []),
    ...(removedLevels.length ? [unknownCodex ? "Run `ocx doctor` to see which Codex was found, then `ocx sync` to restore the full list."
      : "Upgrade Codex and run `ocx sync` to restore the full list."] : []),
    ...(unreadableModels.length ? [`Left out, because Codex cannot read ${unreadableModels.length === 1 ? "its" : "their"} reasoning levels: ${catalogNames(unreadableModels)}. `
      + `Correct or remove ${unreadableModels.length === 1 ? "it" : "them"} on the Hub, then run \`ocx sync\`.`] : []),
  ].join(" "));
}
