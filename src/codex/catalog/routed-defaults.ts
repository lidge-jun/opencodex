import type { RoutedCatalogDefaults } from "../../config/schema/routed-catalog-defaults";
import type { RawEntry } from "./parsing";

/** Project operator `routedCatalogDefaults` onto a freshly derived routed row. */
export function applyRoutedCatalogDefaults(
  entry: RawEntry,
  defaults: Readonly<RoutedCatalogDefaults> | undefined,
): void {
  if (!defaults) return;
  if (typeof defaults.includeSkillsUsageInstructions === "boolean") {
    entry.include_skills_usage_instructions = defaults.includeSkillsUsageInstructions;
  }
  if (typeof defaults.includeAppsUsageInstructions === "boolean") {
    entry.include_apps_usage_instructions = defaults.includeAppsUsageInstructions;
  }
  if (typeof defaults.includePluginUsageInstructions === "boolean") {
    entry.include_plugin_usage_instructions = defaults.includePluginUsageInstructions;
  }
  if (defaults.defaultVerbosity === "low" || defaults.defaultVerbosity === "medium" || defaults.defaultVerbosity === "high") {
    entry.default_verbosity = defaults.defaultVerbosity;
  }
}
