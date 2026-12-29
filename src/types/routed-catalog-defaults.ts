/** Operator defaults for routed Codex catalog rows, stored as top-level `routedCatalogDefaults` in config.json. */
export interface OcxRoutedCatalogDefaultsConfig {
  /** Serialized as `include_skills_usage_instructions`. */
  includeSkillsUsageInstructions?: boolean;
  /** Serialized as `include_apps_usage_instructions`. */
  includeAppsUsageInstructions?: boolean;
  /** Serialized as `include_plugin_usage_instructions`. */
  includePluginUsageInstructions?: boolean;
  /** Serialized as `default_verbosity`; applies only to rows that support verbosity, and never turns support on. */
  defaultVerbosity?: "low" | "medium" | "high";
}
