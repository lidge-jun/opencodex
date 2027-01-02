//! Pure zero-I/O model catalog calculation engine for `ocx-core-wasm`.
//!
//! Ports entry derivation, effort resolution and clamping, visibility filtering,
//! native-priority and picker ordering, metadata/hints merging, and combo/alias/hidden-model
//! projection with `#![forbid(unsafe_code)]`, zero I/O, zero clock, and zero network.

pub mod build;
pub mod derive;
pub mod effort;
mod effort_clamp;
pub mod merge;
mod merge_native;
pub mod metadata;
mod multi_agent;
mod native_context;
mod persistent;
mod pinned;
pub mod priority;
mod slug_codec;
mod strict_fields;
mod subagent_roster;
mod tiers;
pub mod types;
pub mod visibility;

pub use build::{
    build_catalog_entries_from_observed_state, handle_build_entries_request,
    handle_derive_entry_request, handle_merge_entries_request,
    merge_catalog_entries_from_observed_state, resolve_slug_alias_collisions,
};
pub use derive::{
    StrictFieldOptions, account_bound_native_display_name, apply_catalog_model_metadata,
    derive_entry, ensure_strict_catalog_fields, finish_upstream_native_entry,
    normalize_routed_catalog_entry,
};
pub use effort::{
    CODEX_REASONING_LEVELS, EffortRequest, PERSISTENT_REASONING_EFFORT, PERSISTENT_WIRE_EFFORT,
    UNCLAMPABLE_REASONING_EFFORTS, apply_reasoning_levels, canonicalize_listed_reasoning_levels,
    canonicalize_reasoning_efforts, catalog_effort_compatibility,
    clamp_catalog_models_to_observed_codex_support, clamp_entry_to_codex_supported_efforts,
    clamped_default_effort, codex_version_supports_custom_efforts,
    codex_version_supports_persistent, compare_codex_versions, handle_effort_request,
    is_gpt56_native_slug, is_new_reasoning_level, native_effort_clamp,
    supported_codex_reasoning_efforts_from_observed_catalog,
};
pub use metadata::{
    ACCOUNT_GATED_NATIVE_OPENAI_MODELS, BUILT_IN_NATIVE_OPENAI_MODELS,
    CODEX_ACCOUNT_BOUND_CATALOG_KIND, CODEX_AUTO_REVIEW_MODEL, CODEX_CUSTOM_MODEL_CATALOG_KIND,
    CODEX_NATIVE_ALIAS_CATALOG_KIND, CODEX_PROVIDER_MODEL_CATALOG_KIND, COMBO_NAMESPACE,
    NATIVE_RESERVE_MODEL, NativeMetadataRequest, RETIRED_NATIVE_OPENAI_MODELS,
    apply_native_openai_context_override, clamp_auto_compact_token_limit,
    configured_native_openai_display_name, discovered_pricing_status,
    handle_native_metadata_request, has_native_openai_capability_metadata,
    is_codex_control_plane_model, is_eligible_configured_native_openai_model,
    is_unsupported_openai_native_slug, native_default_reasoning_effort, native_input_modalities,
    native_model_rows, native_multi_agent_version, native_openai_auto_compact_token_limit,
    native_openai_context_window, native_openai_max_input_tokens, native_reasoning_efforts,
    neutralize_identity, pinned_native_model_rows, should_upgrade_to_upstream_entry,
    supported_native_openai_slugs, upstream_native_entry, with_derived_base_instructions,
};
pub use multi_agent::{apply_multi_agent_mode, with_codex_control_plane_rows};
pub use priority::{
    MAX_SPAWN_AGENT_MODEL_OVERRIDES, OCX_NATIVE_SOURCE_PRIORITY_FIELD, PICKER_ORDER_PRIORITY_BASE,
    PriorityRequest, SPAWN_PRIORITY_FIELD, apply_full_model_picker_order, apply_native_priority,
    apply_routed_model_picker_preset, effective_subagent_roster, handle_priority_request,
    order_for_model_picker, order_for_subagents, resolve_model_picker_preset,
    resolve_native_source_priority, retained_native_source_priorities, routed_natural_priority,
};
pub use tiers::{
    apply_configured_ultra_fast, apply_native_ultra_fast_tier, normalize_service_tiers,
};
pub use types::{
    AntigravityEffortWireModelIds, CatalogEffortCompatibility, CatalogEnv, CatalogError,
    CatalogErrorCode, CatalogModel, ClientModelVisibility, ClientVisibilityMode,
    DeriveEntryRequest, EffectiveSubagentModel, EffectiveSubagentRoster, GeneratedModelMeta,
    InitialModelSelection, KnownModelsBaseline, ModelDiscoverySnapshot, ModelPickerPreset,
    MultiAgentMode, MultiAgentModelMode, NativeContextLimits, NativeModelRow, NativePrioritySource,
    ObservedCatalogEffortClamp, ObservedCatalogEntryBuildInput, ObservedCatalogMergeInput,
    ObservedCatalogMergePolicy, RawEntry, ReserveCatalogProjection, RoutedCatalogDefaults,
    SpawnAgentSurface, SubagentRosterExclusion, UnsupportedNativePolicy, VendorContextInference,
    VisibilityConfig, VisibilityProviderConfig,
};
pub use visibility::{
    VisibilityRequest, apply_native_visibility, catalog_model_slug,
    collapse_antigravity_public_models, encode_routed_model_id, filter_catalog_visible_models,
    filter_codex_catalog_visible_models, handle_visibility_request, has_routed_slug,
    is_dated_variant_id, is_media_generation_model_id, is_routed_model_compatibility_excluded,
    routed_slug, should_expose_provider_model, should_expose_routed_model,
    should_retain_configured_provider_model, slug_equivalence_key, slugs_equivalent,
};
