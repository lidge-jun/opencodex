import { isPlainObject } from "../../lib/plain-data";
import type { RawCatalog, RawEntry } from "./parsing";

/**
 * Backfill `base_instructions` from `model_messages.instructions_template` when upstream ships
 * only the latter.
 *
 * openai/codex moved the prompt into `model_messages` (#36787) and no longer ships the top-level
 * field in models.json. Its `models_cache.json` writer omits the field as well: only the `/models`
 * response and `codex debug models` still mirror it for older clients. The field is not decorative
 * here: the row-shape check, `findNativeTemplate` and `findSupportedNativeTemplate` all test for it,
 * and a Codex client that predates the move rejects a catalog row without it. Both fields hold the
 * same prompt upstream, so deriving one from the other preserves upstream's content. The source row
 * is never mutated.
 */
export function withDerivedBaseInstructions(entry: RawEntry): RawEntry {
  if (typeof entry.base_instructions === "string" && entry.base_instructions.length > 0) return entry;
  const messages = entry.model_messages;
  const template = messages && typeof messages === "object" && !Array.isArray(messages)
    ? (messages as Record<string, unknown>).instructions_template
    : undefined;
  if (typeof template !== "string" || template.length === 0) return entry;
  return { ...entry, base_instructions: template };
}

/** Apply the same backfill to a catalog read from `models_cache.json` before it is judged or built on. */
export function withDerivedCatalogInstructions(catalog: RawCatalog | null): RawCatalog | null {
  if (!catalog?.models) return catalog;
  return { ...catalog, models: catalog.models.map(row => isPlainObject(row) ? withDerivedBaseInstructions(row) : row) };
}

/**
 * Shape/plausibility filter for a candidate account-native row. **This is not a trust control.**
 *
 * It checks that a row carries the field shape a real Codex catalog row has, which rejects
 * malformed and minimal hand-written rows. It cannot distinguish a genuine upstream observation
 * from a complete row typed by hand into `$CODEX_HOME/models_cache.json`: there is no signature,
 * source identity, or server attestation to check. A full-shape forged row is accepted, and
 * the "full-shape unified_exec and legacy shell_command rows are accepted" case in
 * tests/codex-integration/native-model-toggle.test.ts pins that so nobody later mistakes this
 * predicate for a security boundary.
 *
 * That is acceptable here because the file is user-owned and written by Codex itself: anyone
 * able to rewrite it can already edit `config.json` or run `ocx` directly, and `router.ts`
 * accepts any bare `gpt-*` id under an account namespace regardless of this catalog. What the
 * filter buys is that garbage rows do not get advertised through discovery — not that an
 * advertised row is proven genuine.
 *
 * The prompt may arrive in either field (see `withDerivedBaseInstructions`), and Codex omits
 * `comp_hash` when the model has none, so an absent hash means the same as `null`.
 */
export function hasNativeCatalogRowShape(entry: RawEntry): boolean {
  const levels = entry.supported_reasoning_levels;
  const messages = entry.model_messages;
  const instructions = withDerivedBaseInstructions(entry).base_instructions;
  return typeof instructions === "string"
    && instructions.length > 0
    && (typeof entry.comp_hash === "string" || entry.comp_hash === null || entry.comp_hash === undefined)
    && (entry.shell_type === "unified_exec" || entry.shell_type === "shell_command")
    && Array.isArray(levels)
    && levels.length > 0
    && levels.every(level => typeof level === "object" && level !== null
      && typeof (level as { effort?: unknown }).effort === "string")
    && typeof messages === "object"
    && messages !== null
    && !Array.isArray(messages);
}
