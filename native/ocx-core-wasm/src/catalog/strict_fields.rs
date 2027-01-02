//! Pure strict Codex catalog field normalization, ownership markers, and routed defaults.

use std::collections::BTreeSet;

use serde_json::{Number, Value, json};

use super::metadata::{
    CODEX_ACCOUNT_BOUND_CATALOG_KIND, CODEX_NATIVE_ALIAS_CATALOG_KIND, COMBO_NAMESPACE,
    NATIVE_RESERVE_MODEL, positive_u64_field, trusted_account_bound_slug,
};
use super::slug_codec::catalog_model_slug;
use super::tiers::{entry_declares_ultrafast, retain_only_ultrafast_tier};
use super::types::{CatalogModel, RawEntry, RoutedCatalogDefaults};

pub const ROUTED_DESCRIPTION_PREFIX: &str = "Routed via opencodex → ";
pub const ROUTED_ORIGIN_FIELD: &str = "opencodex_routed_origin";
pub const COMBO_ROUTED_ORIGIN: &str = "combo-v1";
pub const CATALOG_INACTIVE_REASON_FIELD: &str = "opencodex_inactive_reason";
pub const ROUTED_CODEX_TOOL_MODE: &str = "code_mode_only";
pub const RESERVE_METADATA_SOURCE_FIELD: &str = "opencodex_reserve_metadata_source";
pub const RESERVE_LUNA_METADATA_SOURCE: &str = "gpt-5.6-luna";

pub fn is_native_alias_catalog_entry(entry: &RawEntry) -> bool {
    entry.get("opencodex_catalog_kind").and_then(Value::as_str)
        == Some(CODEX_NATIVE_ALIAS_CATALOG_KIND)
}

pub fn has_combo_routed_origin_marker(entry: &RawEntry) -> bool {
    entry.get(ROUTED_ORIGIN_FIELD).and_then(Value::as_str) == Some(COMBO_ROUTED_ORIGIN)
}

pub fn has_ocx_routed_authorship(entry: &RawEntry) -> bool {
    has_combo_routed_origin_marker(entry)
        || entry
            .get("description")
            .and_then(Value::as_str)
            .is_some_and(|d| d.starts_with(ROUTED_DESCRIPTION_PREFIX))
}

pub fn has_ocx_combo_authorship(entry: &RawEntry) -> bool {
    has_combo_routed_origin_marker(entry)
        || entry
            .get("description")
            .and_then(Value::as_str)
            .is_some_and(|d| {
                d.starts_with(&format!("{ROUTED_DESCRIPTION_PREFIX}{COMBO_NAMESPACE} ("))
            })
}

pub fn is_ocx_authored_routed_entry(entry: &RawEntry) -> bool {
    if is_native_alias_catalog_entry(entry) {
        return true;
    }
    entry
        .get("slug")
        .and_then(Value::as_str)
        .is_some_and(|s| s.contains('/'))
        && has_ocx_routed_authorship(entry)
}

pub fn is_exact_combo_catalog_model(
    model: Option<&CatalogModel>,
    exact_combo_slugs: &BTreeSet<String>,
) -> bool {
    model.is_some_and(|m| {
        m.provider == COMBO_NAMESPACE && exact_combo_slugs.contains(&catalog_model_slug(m))
    })
}

pub fn is_exact_combo_catalog_entry(
    entry: &RawEntry,
    exact_combo_slugs: &BTreeSet<String>,
) -> bool {
    entry.get("owned_by").and_then(Value::as_str) == Some(COMBO_NAMESPACE)
        && entry
            .get("slug")
            .and_then(Value::as_str)
            .is_some_and(|s| exact_combo_slugs.contains(s))
}

pub fn is_reserve_catalog_projection(entry: &RawEntry) -> bool {
    if entry.get("opencodex_catalog_kind").and_then(Value::as_str)
        != Some(CODEX_ACCOUNT_BOUND_CATALOG_KIND)
    {
        return false;
    }
    let Some(slug) = entry.get("slug").and_then(Value::as_str) else {
        return false;
    };
    let Some(slash) = slug.find('/') else {
        return false;
    };
    slash > 0
        && slug.rfind('/') == Some(slash)
        && slug.ends_with(&format!("/{NATIVE_RESERVE_MODEL}"))
        && matches!(
            entry
                .get(RESERVE_METADATA_SOURCE_FIELD)
                .and_then(Value::as_str),
            Some(NATIVE_RESERVE_MODEL | RESERVE_LUNA_METADATA_SOURCE)
        )
}

pub fn account_bound_native_display_name(selector: &str, native: &RawEntry) -> String {
    let raw = native
        .get("display_name")
        .and_then(Value::as_str)
        .or_else(|| native.get("slug").and_then(Value::as_str))
        .unwrap_or("");
    let stripped = if raw.len() >= 4 && raw[..4].eq_ignore_ascii_case("gpt-") {
        &raw[4..]
    } else {
        raw
    };
    let model = stripped
        .split('-')
        .filter(|part| !part.is_empty())
        .map(|part| {
            let mut chars = part.chars();
            match chars.next() {
                Some(first) if first.is_ascii_lowercase() => {
                    format!("{}{}", first.to_ascii_uppercase(), chars.as_str())
                }
                _ => part.to_string(),
            }
        })
        .collect::<Vec<_>>()
        .join(" ");
    format!("{selector} / {model}")
}

pub fn apply_routed_description(
    entry: &mut RawEntry,
    generated: &str,
    model: Option<&CatalogModel>,
) {
    let override_desc = model
        .filter(|m| m.provider == COMBO_NAMESPACE)
        .and_then(|m| m.description.as_deref())
        .map(str::trim)
        .filter(|s| !s.is_empty());
    entry.insert(
        "description".to_string(),
        Value::String(override_desc.unwrap_or(generated).to_string()),
    );
    if override_desc.is_some() {
        entry.insert(
            ROUTED_ORIGIN_FIELD.to_string(),
            Value::String(COMBO_ROUTED_ORIGIN.to_string()),
        );
    } else {
        entry.remove(ROUTED_ORIGIN_FIELD);
    }
}

pub fn reapply_retained_combo_description(entry: &mut RawEntry, current: Option<&str>) {
    if let Some(desc) = current.map(str::trim).filter(|s| !s.is_empty()) {
        entry.insert("description".to_string(), Value::String(desc.to_string()));
        entry.insert(
            ROUTED_ORIGIN_FIELD.to_string(),
            Value::String(COMBO_ROUTED_ORIGIN.to_string()),
        );
    } else if has_combo_routed_origin_marker(entry) {
        entry.insert(
            "description".to_string(),
            Value::String(format!(
                "{ROUTED_DESCRIPTION_PREFIX}{COMBO_NAMESPACE} ({COMBO_NAMESPACE})."
            )),
        );
        entry.remove(ROUTED_ORIGIN_FIELD);
    }
}

pub fn apply_routed_codex_tool_mode(entry: &mut RawEntry, tool_mode: Option<&str>) {
    if tool_mode == Some("shell") {
        entry.remove("tool_mode");
    } else {
        entry.insert(
            "tool_mode".to_string(),
            Value::String(ROUTED_CODEX_TOOL_MODE.to_string()),
        );
    }
}

pub fn apply_routed_catalog_defaults(
    entry: &mut RawEntry,
    defaults: Option<&RoutedCatalogDefaults>,
) {
    let Some(defaults) = defaults else {
        return;
    };
    if let Some(v) = defaults.include_skills_usage_instructions {
        entry.insert(
            "include_skills_usage_instructions".to_string(),
            Value::Bool(v),
        );
    }
    if let Some(v) = defaults.include_apps_usage_instructions {
        entry.insert(
            "include_apps_usage_instructions".to_string(),
            Value::Bool(v),
        );
    }
    if let Some(v) = defaults.include_plugin_usage_instructions {
        entry.insert(
            "include_plugin_usage_instructions".to_string(),
            Value::Bool(v),
        );
    }
    if let Some(v) = defaults.default_verbosity.as_deref()
        && matches!(v, "low" | "medium" | "high")
    {
        entry.insert(
            "default_verbosity".to_string(),
            Value::String(v.to_string()),
        );
    }
}

pub fn ensure_auto_compact_token_limit(entry: &mut RawEntry) {
    if let Some(cw) = positive_u64_field(entry, "context_window")
        && !entry
            .get("auto_compact_token_limit")
            .is_some_and(Value::is_number)
    {
        let limit = ((cw as f64) * 0.9).floor() as u64;
        entry.insert(
            "auto_compact_token_limit".to_string(),
            Value::Number(Number::from(limit)),
        );
    }
}

#[derive(Debug, Clone, Copy, Default)]
pub struct StrictFieldOptions {
    pub preserve_exact_input_modalities: bool,
    pub is_routed: bool,
    pub preserve_native_access_programs: bool,
}

pub fn ensure_strict_catalog_fields(entry: &mut RawEntry, options: StrictFieldOptions) {
    if options.is_routed {
        entry.remove("opencodex_native_compaction");
    }
    if matches!(
        entry.get("shell_type").and_then(Value::as_str),
        Some("default" | "local" | "shell_command")
    ) {
        entry.insert(
            "shell_type".to_string(),
            Value::String("unified_exec".to_string()),
        );
    }
    for (key, default_val) in [
        ("node_repl_disabled", false),
        ("node_repl_auto_review_required", false),
        ("include_plugin_usage_instructions", false),
        ("include_apps_usage_instructions", true),
        ("supports_reasoning_summaries", false),
        ("support_verbosity", true),
        ("supports_parallel_tool_calls", true),
        ("supports_image_detail_original", false),
    ] {
        if !entry.get(key).is_some_and(Value::is_boolean) {
            entry.insert(key.to_string(), Value::Bool(default_val));
        }
    }
    if !entry
        .get("default_reasoning_summary")
        .is_some_and(Value::is_string)
    {
        entry.insert(
            "default_reasoning_summary".to_string(),
            Value::String("none".to_string()),
        );
    }
    if entry.get("support_verbosity") == Some(&Value::Bool(false)) {
        entry.remove("default_verbosity");
    } else if !entry.get("default_verbosity").is_some_and(Value::is_string) {
        entry.insert(
            "default_verbosity".to_string(),
            Value::String("low".to_string()),
        );
    }
    if !entry
        .get("apply_patch_tool_type")
        .is_some_and(Value::is_string)
    {
        entry.insert(
            "apply_patch_tool_type".to_string(),
            Value::String("freeform".to_string()),
        );
    }
    if !entry.get("truncation_policy").is_some_and(Value::is_object) {
        entry.insert(
            "truncation_policy".to_string(),
            json!({ "mode": "tokens", "limit": 10000 }),
        );
    }
    if !entry
        .get("experimental_supported_tools")
        .is_some_and(Value::is_array)
    {
        entry.insert(
            "experimental_supported_tools".to_string(),
            Value::Array(Vec::new()),
        );
    }
    if !entry.get("input_modalities").is_some_and(Value::is_array)
        && !options.preserve_exact_input_modalities
    {
        entry.insert("input_modalities".to_string(), json!(["text"]));
    }
    if let Some(arr) = entry.get("input_modalities").and_then(Value::as_array) {
        let accepted: Vec<Value> = arr
            .iter()
            .filter(|v| matches!(v.as_str(), Some("text" | "image" | "audio")))
            .cloned()
            .collect();
        entry.insert(
            "input_modalities".to_string(),
            if accepted.is_empty() {
                json!(["text"])
            } else {
                Value::Array(accepted)
            },
        );
    }
    let context_window = positive_u64_field(entry, "context_window").unwrap_or(128_000);
    entry.insert(
        "context_window".to_string(),
        Value::Number(Number::from(context_window)),
    );
    let is_native_entry = entry
        .get("slug")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.contains('/'));
    let max_ctx = positive_u64_field(entry, "max_context_window");
    if max_ctx.is_none()
        || ((options.is_routed
            || (!is_native_entry && trusted_account_bound_slug(entry).is_none()))
            && max_ctx.is_some_and(|m| m > context_window))
    {
        entry.insert(
            "max_context_window".to_string(),
            Value::Number(Number::from(context_window)),
        );
    }
    if !entry
        .get("effective_context_window_percent")
        .is_some_and(Value::is_number)
    {
        entry.insert(
            "effective_context_window_percent".to_string(),
            Value::Number(Number::from(95)),
        );
    }
    if !entry.get("comp_hash").is_some_and(Value::is_string) {
        entry.insert("comp_hash".to_string(), Value::Null);
    }
    if options.is_routed {
        entry.insert("supported_in_api".to_string(), Value::Bool(true));
        if !options.preserve_native_access_programs {
            entry.remove("available_access_programs");
        }
        for key in [
            "available_in_plans",
            "minimal_client_version",
            "availability_nux",
            "upgrade",
        ] {
            entry.remove(key);
        }
    }
    ensure_auto_compact_token_limit(entry);
}

pub fn normalize_routed_catalog_entry(
    entry: &mut RawEntry,
    parallel_tool_calls: bool,
    tool_mode: Option<&str>,
    ultra_fast_tier_opt_in: bool,
    web_search_tool_type: Option<&str>,
) {
    for key in [
        "model_messages",
        "tool_mode",
        "multi_agent_version",
        "multi_agent_reasoning_effort",
        "use_responses_lite",
        "supports_reasoning_effort_updates",
        "supports_websockets",
        "supports_experimental_context",
        "supports_reasoning_summaries",
    ] {
        entry.remove(key);
    }
    apply_routed_codex_tool_mode(entry, tool_mode);
    if ultra_fast_tier_opt_in && entry_declares_ultrafast(entry) {
        retain_only_ultrafast_tier(entry);
    } else {
        for key in [
            "additional_speed_tiers",
            "service_tier",
            "service_tiers",
            "default_service_tier",
        ] {
            entry.remove(key);
        }
    }
    let is_cursor = entry
        .get("slug")
        .and_then(Value::as_str)
        .is_some_and(|s| s.starts_with("cursor/"));
    if is_cursor {
        entry.remove("web_search_tool_type");
    } else {
        entry.insert(
            "web_search_tool_type".to_string(),
            Value::String(web_search_tool_type.unwrap_or("text_and_image").to_string()),
        );
    }
    entry.insert("supports_search_tool".to_string(), Value::Bool(true));
    entry.insert(
        "supports_parallel_tool_calls".to_string(),
        Value::Bool(is_cursor || parallel_tool_calls),
    );
    ensure_strict_catalog_fields(
        entry,
        StrictFieldOptions {
            is_routed: true,
            ..Default::default()
        },
    );
}
