//! Serializable data types and request/response contracts for pure model-catalog calculation.

use std::collections::{BTreeMap, BTreeSet};
use std::fmt;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

/// Raw JSON catalog model entry (matches TypeScript `RawEntry = Record<string, unknown>`).
pub type RawEntry = Map<String, Value>;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CatalogErrorCode {
    InvalidInput,
    UnsupportedOperation,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogError {
    pub code: CatalogErrorCode,
    pub message: String,
}

impl CatalogError {
    pub fn invalid(message: impl Into<String>) -> Self {
        Self {
            code: CatalogErrorCode::InvalidInput,
            message: message.into(),
        }
    }

    pub fn code_str(&self) -> &'static str {
        match self.code {
            CatalogErrorCode::InvalidInput => "invalid_input",
            CatalogErrorCode::UnsupportedOperation => "unsupported_operation",
        }
    }
}

impl fmt::Display for CatalogError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for CatalogError {}

/// Optional per-request dynamic native registry snapshot (replaces ambient global mutable state).
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CatalogEnv {
    #[serde(default)]
    pub configured_native_models: Vec<String>,
    #[serde(default)]
    pub discovered_native_rows: Vec<RawEntry>,
    #[serde(default)]
    pub generated_metadata: BTreeMap<String, GeneratedModelMeta>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GeneratedModelMeta {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativeContextLimits {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cap: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_window: Option<u64>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub model_windows: BTreeMap<String, u64>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub model_auto_compact_token_limits: BTreeMap<String, u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VendorContextInference {
    pub source: String,
    pub context_window: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub matched_id: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AntigravityEffortWireModelIds {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub low: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub medium: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub high: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub xhigh: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogModel {
    pub id: String,
    pub provider: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_alias: Option<Option<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub alias: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub native_alias: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub display_name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    #[serde(default, rename = "owned_by", skip_serializing_if = "Option::is_none")]
    pub owned_by: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub agy_thought_levels: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_efforts: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub configured_persistent_reasoning: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_reasoning: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_thinking_toggle: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_reasoning_effort: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_thinking_enabled: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub antigravity_effort_wire_model_ids: Option<AntigravityEffortWireModelIds>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub suppress_synthetic_max: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_reasoning_effort: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window_inference: Option<VendorContextInference>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_compact_token_limit: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_cap: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_capped: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_modalities: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub parallel_tool_calls: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub web_search_tool_type: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex_forward_native_capability_alias: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_verbosity: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_service_tier: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_ultra_fast_tier: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_flex_tier: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub fast_tier_description: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub supports_reasoning_summaries: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub codex_tool_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quota_inactive_reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing_status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub custom: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub enum MultiAgentMode {
    #[default]
    #[serde(rename = "default")]
    Default,
    #[serde(rename = "v1")]
    V1,
    #[serde(rename = "v2")]
    V2,
    #[serde(rename = "v2-plaintext")]
    V2Plaintext,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum MultiAgentModelMode {
    #[serde(rename = "v1")]
    V1,
    #[serde(rename = "v2")]
    V2,
    #[serde(rename = "v2-plaintext")]
    V2Plaintext,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ModelPickerPreset {
    #[serde(rename = "alphabetical")]
    Alphabetical,
    #[serde(rename = "provider")]
    Provider,
    #[serde(rename = "most-used")]
    MostUsed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SpawnAgentSurface {
    V1,
    V2,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoutedCatalogDefaults {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_skills_usage_instructions: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_apps_usage_instructions: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub include_plugin_usage_instructions: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub default_verbosity: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct NativePrioritySource {
    #[serde(default)]
    pub baseline: BTreeMap<String, Value>,
    #[serde(default)]
    pub retained_by_slug: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReserveCatalogProjection {
    pub source: RawEntry,
    pub main_selectors: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum UnsupportedNativePolicy {
    Preserve,
    #[default]
    Drop,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ObservedCatalogMergePolicy {
    #[serde(default)]
    pub native_backfill_slugs: Vec<String>,
    #[serde(default)]
    pub unsupported_native_entries: UnsupportedNativePolicy,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeriveEntryRequest {
    #[serde(default)]
    pub template: Option<RawEntry>,
    pub slug: String,
    pub desc: String,
    pub priority: i64,
    #[serde(default)]
    pub model: Option<CatalogModel>,
    #[serde(default)]
    pub exact_combo_slugs: BTreeSet<String>,
    #[serde(default)]
    pub context_cap: Option<NativeContextLimits>,
    #[serde(default)]
    pub routed_defaults: Option<RoutedCatalogDefaults>,
    #[serde(default)]
    pub ultra_fast_tier_opt_in: bool,
    #[serde(default)]
    pub env: CatalogEnv,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ObservedCatalogEntryBuildInput {
    #[serde(default)]
    pub template: Option<RawEntry>,
    #[serde(default)]
    pub gpt_slugs: Vec<String>,
    #[serde(default)]
    pub go_models: Vec<CatalogModel>,
    #[serde(default)]
    pub featured: Vec<String>,
    #[serde(default)]
    pub model_picker_order: Vec<String>,
    #[serde(default)]
    pub model_picker_order_mode: Option<ModelPickerPreset>,
    #[serde(default)]
    pub ws_enabled: bool,
    #[serde(default)]
    pub multi_agent_mode: MultiAgentMode,
    #[serde(default)]
    pub exact_combo_slugs: BTreeSet<String>,
    #[serde(default)]
    pub account_selectors: Vec<String>,
    #[serde(default)]
    pub suppressed_bare_native_slugs: BTreeSet<String>,
    #[serde(default)]
    pub disabled_native_account_slugs: BTreeSet<String>,
    #[serde(default)]
    pub multi_agent_v2_enabled: bool,
    #[serde(default)]
    pub keep_native_chat_gpt_on_v1: bool,
    #[serde(default)]
    pub multi_agent_mode_by_model: BTreeMap<String, MultiAgentModelMode>,
    #[serde(default)]
    pub openai_context_cap: Option<NativeContextLimits>,
    #[serde(default)]
    pub account_native_slugs: Option<Vec<String>>,
    #[serde(default)]
    pub account_native_slugs_by_selector: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub reserve: Option<ReserveCatalogProjection>,
    #[serde(default)]
    pub native_source: Option<NativePrioritySource>,
    #[serde(default)]
    pub routed_catalog_defaults: Option<RoutedCatalogDefaults>,
    #[serde(default)]
    pub ultra_fast_tier_opt_in: bool,
    /// When true, applies live configured UltraFast and picker order/preset like `buildCatalogEntries`.
    #[serde(default)]
    pub apply_live_post_passes: bool,
    #[serde(default)]
    pub env: CatalogEnv,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ObservedCatalogMergeInput {
    #[serde(default)]
    pub ultra_fast_tier: bool,
    #[serde(default)]
    pub observed_ultra_fast_models_by_selector: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    pub configured_ultra_fast_slugs: BTreeSet<String>,
    #[serde(default)]
    pub retained_flex_policy_by_slug: BTreeMap<String, bool>,
    #[serde(default)]
    pub catalog_models: Vec<RawEntry>,
    #[serde(default)]
    pub baseline_catalog_models: Vec<RawEntry>,
    #[serde(default)]
    pub routed_entries: Vec<RawEntry>,
    #[serde(default)]
    pub baseline: BTreeMap<String, Value>,
    #[serde(default)]
    pub featured: Vec<String>,
    #[serde(default)]
    pub model_picker_order: Vec<String>,
    #[serde(default)]
    pub model_picker_order_mode: Option<ModelPickerPreset>,
    #[serde(default)]
    pub account_selectors: Vec<String>,
    #[serde(default)]
    pub ws_enabled: bool,
    #[serde(default)]
    pub template: Option<RawEntry>,
    #[serde(default)]
    pub disabled_models: BTreeSet<String>,
    #[serde(default)]
    pub selected_models_by_provider: BTreeMap<String, BTreeSet<String>>,
    #[serde(default)]
    pub gathered_provider_names: BTreeSet<String>,
    #[serde(default)]
    pub pending_provider_names: BTreeSet<String>,
    #[serde(default)]
    pub degraded_provider_names: BTreeSet<String>,
    #[serde(default)]
    pub legacy_custom_model_slugs: BTreeSet<String>,
    #[serde(default)]
    pub multi_agent_mode: MultiAgentMode,
    #[serde(default)]
    pub multi_agent_v2_enabled: bool,
    #[serde(default)]
    pub keep_native_chat_gpt_on_v1: bool,
    #[serde(default)]
    pub multi_agent_mode_by_model: BTreeMap<String, MultiAgentModelMode>,
    #[serde(default)]
    pub exact_combo_slugs: BTreeSet<String>,
    #[serde(default)]
    pub combo_descriptions: Option<BTreeMap<String, String>>,
    #[serde(default)]
    pub has_physical_combo_provider: bool,
    #[serde(default)]
    pub include_native_openai: bool,
    #[serde(default)]
    pub account_bound_entries: Vec<RawEntry>,
    #[serde(default)]
    pub suppressed_bare_native_slugs: BTreeSet<String>,
    #[serde(default)]
    pub suppressed_synthetic_max_slugs: BTreeSet<String>,
    #[serde(default)]
    pub policy: ObservedCatalogMergePolicy,
    #[serde(default)]
    pub openai_context_cap: Option<NativeContextLimits>,
    #[serde(default)]
    pub native_display_names: BTreeMap<String, String>,
    #[serde(default)]
    pub native_multi_agent_defaults: Option<BTreeMap<String, Option<String>>>,
    #[serde(default)]
    pub env: CatalogEnv,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedCatalogEffortClamp {
    pub removed_efforts: Vec<String>,
    pub affected_models: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogEffortCompatibility {
    pub compatible: bool,
    pub unsupported_efforts: Vec<String>,
    pub affected_models: Vec<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ClientVisibilityMode {
    Include,
    Exclude,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ClientModelVisibility {
    pub mode: ClientVisibilityMode,
    pub routes: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct InitialModelSelection {
    pub version: u64,
    pub registration_id: String,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_count: Option<u64>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VisibilityProviderConfig {
    #[serde(default)]
    pub disabled: Option<bool>,
    #[serde(default)]
    pub selected_models: Option<Vec<String>>,
    #[serde(default)]
    pub initial_model_selection: Option<InitialModelSelection>,
    #[serde(default)]
    pub retain_models: Option<Vec<String>>,
    #[serde(default)]
    pub embedding_models: Option<Vec<String>>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct KnownModelsBaseline {
    #[serde(default)]
    pub ids: Vec<String>,
    #[serde(default)]
    pub removed: Vec<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelDiscoverySnapshot {
    #[serde(default)]
    pub known_models: BTreeMap<String, KnownModelsBaseline>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VisibilityConfig {
    #[serde(default)]
    pub disabled_models: Vec<String>,
    #[serde(default)]
    pub providers: BTreeMap<String, VisibilityProviderConfig>,
    #[serde(default)]
    pub model_discovery: Option<ModelDiscoverySnapshot>,
    #[serde(default)]
    pub codex_model_visibility: Option<ClientModelVisibility>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeModelRow {
    pub slug: String,
    pub disabled: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_input_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_compact_token_limit: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveSubagentModel {
    pub model: String,
    pub efforts: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SubagentRosterExclusion {
    pub configured: String,
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub catalog_model: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EffectiveSubagentRoster {
    pub candidates: Vec<EffectiveSubagentModel>,
    pub advertised: Vec<EffectiveSubagentModel>,
    pub excluded: Vec<SubagentRosterExclusion>,
}
