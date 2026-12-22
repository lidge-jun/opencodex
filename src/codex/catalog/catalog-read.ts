import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { COMBO_NAMESPACE } from "../../combos/identifiers";
import { getConfigDir } from "../../config";
import { trustedAccountBoundNativeCatalogSlug } from "./account-models";
import { CODEX_NATIVE_ALIAS_CATALOG_KIND } from "./kinds";
import { retainedNativeInheritanceTemplate } from "./native-template";
import { hasOcxRoutedAuthorship } from "./ownership";
import { isDefaultCatalogPath } from "../paths";
import type { RawCatalog, RawEntry } from "./parsing";

/**
 * Catalog file reads and the strict-field normalizer.
 *
 * `bundled.ts` needs these, and `parsing.ts` imports `metadata.ts`, which imports
 * `bundled.ts`. Keeping the reads here lets bundled avoid that cycle. `parsing.ts`
 * re-exports every name so existing callers stay on the same import.
 */

export function legacyCatalogBackupPath(): string {
  return join(getConfigDir(), "catalog-backup.json");
}

export function catalogBackupPathFor(catalogPath: string): string {
  const normalized = process.platform === "win32" ? resolve(catalogPath).toLowerCase() : resolve(catalogPath);
  const id = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
  return join(getConfigDir(), `catalog-backup-${id}.json`);
}

export function parseCatalogJson(raw: string): RawCatalog | null {
  try {
    const cat = JSON.parse(raw);
    return (cat && Array.isArray(cat.models)) ? cat : null;
  } catch { return null; }
}

export function readCatalog(path: string, requireReadable = false): RawCatalog | null {
  try {
    const catalog = parseCatalogJson(readFileSync(path, "utf-8"));
    if (requireReadable && !catalog) throw new Error("Invalid preserved catalog");
    return catalog;
  } catch (error) {
    if (requireReadable && (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return null;
  }
}

export function findNativeTemplate(catalog: RawCatalog | null): RawEntry | null {
  return catalog?.models?.find(
    m => typeof m.slug === "string"
      && !m.slug.includes("/")
      && "base_instructions" in m
      && m.opencodex_catalog_kind !== CODEX_NATIVE_ALIAS_CATALOG_KIND
      && m.owned_by !== COMBO_NAMESPACE
      && !hasOcxRoutedAuthorship(m),
  ) ?? retainedNativeInheritanceTemplate(catalog);
}

export function ensureAutoCompactTokenLimit(entry: RawEntry): RawEntry {
  if (
    typeof entry.context_window === "number"
    && entry.context_window > 0
    && typeof entry.auto_compact_token_limit !== "number"
  ) {
    entry.auto_compact_token_limit = Math.floor(entry.context_window * 0.9);
  }
  return entry;
}

export function isNativeOpenAiEntry(entry: RawEntry): boolean {
  return typeof entry.slug === "string" && !entry.slug.includes("/");
}

/** Normalize a row for Codex's catalog parser, stripping native eligibility from routed rows unless explicitly preserved. */
export function ensureStrictCatalogFields(
  entry: RawEntry,
  options: { preserveExactInputModalities?: boolean; isRouted?: boolean; preserveNativeAccessPrograms?: boolean } = {},
): RawEntry {
  if (options.isRouted) delete entry.opencodex_native_compaction;
  if (entry.shell_type === "default" || entry.shell_type === "local" || entry.shell_type === "shell_command") {
    entry.shell_type = "unified_exec";
  }
  if (typeof entry.node_repl_disabled !== "boolean") entry.node_repl_disabled = false;
  if (typeof entry.node_repl_auto_review_required !== "boolean") entry.node_repl_auto_review_required = false;
  if (typeof entry.include_plugin_usage_instructions !== "boolean") entry.include_plugin_usage_instructions = false;
  if (typeof entry.include_apps_usage_instructions !== "boolean") entry.include_apps_usage_instructions = true;
  if (typeof entry.supports_reasoning_summaries !== "boolean") entry.supports_reasoning_summaries = false;
  if (typeof entry.default_reasoning_summary !== "string") entry.default_reasoning_summary = "none";
  if (typeof entry.support_verbosity !== "boolean") entry.support_verbosity = true;
  // A row that has declared it does NOT support verbosity must not also ship a default for the
  // control it just disowned: Codex seeds its picker from `default_verbosity`, so leaving the
  // strict-fields fallback in place re-creates the dead toggle the explicit opt-out removed.
  // Scoped to an explicit `false`, so rows that never declare a capability keep the default.
  if (entry.support_verbosity === false) delete entry.default_verbosity;
  else if (typeof entry.default_verbosity !== "string") entry.default_verbosity = "low";
  if (typeof entry.apply_patch_tool_type !== "string") entry.apply_patch_tool_type = "freeform";
  if (!entry.truncation_policy || typeof entry.truncation_policy !== "object" || Array.isArray(entry.truncation_policy)) {
    entry.truncation_policy = { mode: "tokens", limit: 10000 };
  }
  if (typeof entry.supports_parallel_tool_calls !== "boolean") entry.supports_parallel_tool_calls = true;
  if (typeof entry.supports_image_detail_original !== "boolean") entry.supports_image_detail_original = false;
  if (!Array.isArray(entry.experimental_supported_tools)) entry.experimental_supported_tools = [];
  if (!Array.isArray(entry.input_modalities) && !options.preserveExactInputModalities) {
    entry.input_modalities = ["text"];
  }
  // Codex parses `input_modalities` as a closed enum. One out-of-enum value (zenmux advertises
  // "video") makes its config loader reject the entire catalog, which takes down plugins, apps and
  // MCP servers — not just that model. Normalize at the single point every entry passes through,
  // because provider metadata, jawcode metadata and effort sync each write this field.
  if (Array.isArray(entry.input_modalities)) {
    const accepted = entry.input_modalities.filter(value =>
      value === "text" || value === "image" || value === "audio");
    // Never leave it empty: an entry with no modality at all is worse than a text-only one.
    entry.input_modalities = accepted.length > 0 ? accepted : ["text"];
  }
  const contextWindow = typeof entry.context_window === "number" && entry.context_window > 0 ? entry.context_window : 128000;
  entry.context_window = contextWindow;
  if (
    typeof entry.max_context_window !== "number"
    || entry.max_context_window <= 0
    || ((options.isRouted === true || (!isNativeOpenAiEntry(entry)
      && trustedAccountBoundNativeCatalogSlug(entry) === undefined)) && entry.max_context_window > contextWindow)
  ) {
    entry.max_context_window = contextWindow;
  }
  if (typeof entry.effective_context_window_percent !== "number") entry.effective_context_window_percent = 95;
  // Unknown compatibility is not an incompatibility marker. Codex compares hashes only
  // when both turns supply one; a synthetic value forces native/routed switches to compact
  // even below the token limit. Keep authoritative strings and represent unknown as null.
  if (typeof entry.comp_hash !== "string") entry.comp_hash = null;
  // Routed rows must not carry NATIVE eligibility metadata. `deriveEntry` deep-clones a
  // native template and deletes a fixed denylist, so these eligibility fields survive onto rows backed
  // by unrelated provider credentials — advertising ChatGPT plan eligibility for a model
  // that never touches a ChatGPT account (#2813).
  //
  // This lives here rather than only in `normalizeRoutedCatalogEntry` because that runs on
  // freshly derived rows only. Degraded-provider and foreign routed rows are preserved
  // from disk and reach the merge through this function alone, so sanitizing there would
  // leave already-contaminated rows contaminated forever.
  if (options.isRouted === true) {
    entry.supported_in_api = true;
    // Exact Codex-forward aliases still use a ChatGPT credential and may retain their native
    // source metadata. Other routed rows cannot claim that account's access programs.
    if (!options.preserveNativeAccessPrograms) delete entry.available_access_programs;
    delete entry.available_in_plans;
    delete entry.minimal_client_version;
    delete entry.availability_nux;
    delete entry.upgrade;
  }
  return ensureAutoCompactTokenLimit(entry);
}

export function readCatalogBackup(catalogPath: string): RawCatalog | null {
  return readCatalog(catalogBackupPathFor(catalogPath))
    ?? (isDefaultCatalogPath(catalogPath) ? readCatalog(legacyCatalogBackupPath()) : null);
}
