//! Native model catalog registry, upstream entry synthesis, and capability accessors.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub use super::native_context::{
    NativeContextOverride, apply_native_compaction_budget, apply_native_openai_context_override,
    apply_provider_context_cap, clamp_auto_compact_token_limit, discovered_pricing_status,
    narrow_native_openai_context_window, native_context_override,
    native_openai_auto_compact_token_limit, native_openai_configured_context_limit,
    native_openai_context_window, native_openai_max_input_tokens, positive_u64_field,
    positive_u64_value, resolve_unknown_routed_context_window,
};
pub use super::pinned::{
    NEUTRAL_IDENTITY_LINE, neutralize_borrowed_instructions, neutralize_identity,
    pinned_native_model_rows, pinned_upstream_models_map, with_derived_base_instructions,
};
use super::types::{CatalogEnv, CatalogError, NativeContextLimits, NativeModelRow, RawEntry};

pub const COMBO_NAMESPACE: &str = "combo";
pub const OPENAI_CODEX_PROVIDER_ID: &str = "openai";
pub const CODEX_NATIVE_ALIAS_CATALOG_KIND: &str = "combo-native-alias-v1";
pub const CODEX_ACCOUNT_BOUND_CATALOG_KIND: &str = "account-selector-v1";
pub const CODEX_CUSTOM_MODEL_CATALOG_KIND: &str = "custom-model-v1";
pub const CODEX_PROVIDER_MODEL_CATALOG_KIND: &str = "provider-model-v1";

pub const NATIVE_RESERVE_MODEL: &str = "gpt-reserve";
pub const NATIVE_DAYBREAK_BLUE_MODEL: &str = "gpt-daybreak-blue-latest";
pub const NATIVE_GPT6_ASTRA_MODEL: &str = "gpt-6-astra";
pub const NATIVE_GPT6_SOL_MODEL: &str = "gpt-6-sol";
pub const NATIVE_GPT6_LUNA_MODEL: &str = "gpt-6-luna";
pub const NATIVE_GPT61_SOL_MODEL: &str = "gpt-6.1-sol";
pub const NATIVE_GPT61_TERRA_MODEL: &str = "gpt-6.1-terra";
pub const NATIVE_GPT62_SOL_MODEL: &str = "gpt-6.2-sol";
pub const NATIVE_GPT62_ASTRA_MODEL: &str = "gpt-6.2-astra";
pub const NATIVE_GPT63_ASTRA_MODEL: &str = "gpt-6.3-astra";
pub const NATIVE_GPT6_ASTRA_MINOR_MODEL: &str = "gpt-6-astra-minor";
pub const CONFIGURED_NATIVE_OPENAI_TEMPLATE_MODEL: &str = NATIVE_GPT62_SOL_MODEL;
pub const CODEX_AUTO_REVIEW_MODEL: &str = "codex-auto-review";

pub const NATIVE_GPT56_CONTEXT_WINDOW: u64 = 272_000;
pub const NATIVE_GPT56_MAX_INPUT_TOKENS: u64 = 872_000;
pub const NATIVE_GPT6_DEFAULT_CONTEXT: u64 = 272_000;
pub const NATIVE_GPT6_MAX_CONTEXT: u64 = 872_000;
pub const NATIVE_GPT61_DEFAULT_CONTEXT: u64 = 500_000;

pub const BUILT_IN_NATIVE_OPENAI_MODELS: &[&str] = &[
    "gpt-5.5",
    "gpt-5.6-sol",
    "gpt-5.6-terra",
    "gpt-5.6-luna",
    NATIVE_DAYBREAK_BLUE_MODEL,
    NATIVE_GPT6_ASTRA_MODEL,
    NATIVE_GPT6_SOL_MODEL,
    NATIVE_GPT6_LUNA_MODEL,
    NATIVE_GPT61_SOL_MODEL,
    NATIVE_GPT61_TERRA_MODEL,
    NATIVE_GPT62_SOL_MODEL,
    NATIVE_GPT62_ASTRA_MODEL,
    NATIVE_GPT63_ASTRA_MODEL,
    NATIVE_GPT6_ASTRA_MINOR_MODEL,
];

pub const ACCOUNT_GATED_NATIVE_OPENAI_MODELS: &[&str] =
    &[NATIVE_DAYBREAK_BLUE_MODEL, NATIVE_GPT6_ASTRA_MINOR_MODEL];

pub const RETIRED_NATIVE_OPENAI_MODELS: &[&str] =
    &["gpt-5.4", "gpt-5.4-mini", "gpt-5.3-codex-spark"];

pub const BUILT_IN_SELF_DESCRIBED_NATIVE_MODELS: &[&str] = &[
    NATIVE_GPT6_ASTRA_MODEL,
    NATIVE_GPT6_SOL_MODEL,
    NATIVE_GPT6_LUNA_MODEL,
    NATIVE_GPT61_SOL_MODEL,
    NATIVE_GPT61_TERRA_MODEL,
    NATIVE_GPT62_SOL_MODEL,
    NATIVE_GPT62_ASTRA_MODEL,
    NATIVE_GPT63_ASTRA_MODEL,
];

pub const NATIVE_ULTRAFAST_MODELS: &[&str] = &[
    NATIVE_GPT6_ASTRA_MODEL,
    NATIVE_GPT61_SOL_MODEL,
    NATIVE_GPT62_ASTRA_MODEL,
    NATIVE_GPT62_SOL_MODEL,
];

const HISTORICAL_CONFIGURED_TEMPLATES: &[&str] = &[
    NATIVE_GPT62_SOL_MODEL,
    NATIVE_GPT61_SOL_MODEL,
    NATIVE_GPT6_SOL_MODEL,
];

pub fn is_codex_control_plane_model(slug: Option<&str>) -> bool {
    slug == Some(CODEX_AUTO_REVIEW_MODEL)
}

pub fn is_eligible_configured_native_openai_model(id: &str) -> bool {
    let Some(rest) = id.strip_prefix("gpt-") else {
        return false;
    };
    let bytes = rest.as_bytes();
    !bytes.is_empty()
        && (bytes[0].is_ascii_lowercase() || bytes[0].is_ascii_digit())
        && bytes
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'.' || *b == b'-')
        && !BUILT_IN_NATIVE_OPENAI_MODELS.contains(&id)
        && !RETIRED_NATIVE_OPENAI_MODELS.contains(&id)
        && id != NATIVE_RESERVE_MODEL
}

pub fn discovered_native_row<'a>(slug: &str, env: &'a CatalogEnv) -> Option<&'a RawEntry> {
    env.discovered_native_rows.iter().rfind(|row| {
        row.get("slug")
            .and_then(Value::as_str)
            .is_some_and(|s| s == slug && is_eligible_configured_native_openai_model(s))
    })
}

pub fn is_configured_native_model(slug: &str, env: &CatalogEnv) -> bool {
    is_eligible_configured_native_openai_model(slug)
        && env.configured_native_models.iter().any(|s| s == slug)
}

pub fn supported_native_openai_slugs(env: &CatalogEnv) -> BTreeSet<String> {
    all_native_openai_models_ordered(env).into_iter().collect()
}

pub fn all_native_openai_models_ordered(env: &CatalogEnv) -> Vec<String> {
    let mut out: Vec<String> = BUILT_IN_NATIVE_OPENAI_MODELS
        .iter()
        .map(|s| (*s).to_string())
        .collect();
    let mut seen: BTreeSet<String> = out.iter().cloned().collect();
    for id in &env.configured_native_models {
        if is_eligible_configured_native_openai_model(id) && seen.insert(id.clone()) {
            out.push(id.clone());
        }
    }
    for row in &env.discovered_native_rows {
        if let Some(slug) = row.get("slug").and_then(Value::as_str)
            && is_eligible_configured_native_openai_model(slug)
            && seen.insert(slug.to_string())
        {
            out.push(slug.to_string());
        }
    }
    out
}

pub fn is_self_described_native_model(slug: &str, env: &CatalogEnv) -> bool {
    BUILT_IN_SELF_DESCRIBED_NATIVE_MODELS.contains(&slug)
        || discovered_native_row(slug, env).is_some()
}

pub fn is_native_openai_capability_alias_model(slug: &str, env: &CatalogEnv) -> bool {
    matches!(
        slug,
        NATIVE_DAYBREAK_BLUE_MODEL | NATIVE_GPT6_ASTRA_MINOR_MODEL
    ) || (is_configured_native_model(slug, env) && discovered_native_row(slug, env).is_none())
}

pub fn has_native_openai_capability_metadata(slug: &str, env: &CatalogEnv) -> bool {
    is_native_openai_capability_alias_model(slug, env) || is_self_described_native_model(slug, env)
}

pub fn native_openai_capability_source_slug<'a>(slug: &'a str, env: &CatalogEnv) -> &'a str {
    match slug {
        NATIVE_DAYBREAK_BLUE_MODEL => "gpt-5.6-sol",
        NATIVE_GPT6_ASTRA_MINOR_MODEL => NATIVE_GPT6_ASTRA_MODEL,
        _ if is_configured_native_model(slug, env)
            && discovered_native_row(slug, env).is_none() =>
        {
            CONFIGURED_NATIVE_OPENAI_TEMPLATE_MODEL
        }
        _ => slug,
    }
}

pub fn configured_native_openai_display_name(slug: &str) -> String {
    slug.split('-')
        .enumerate()
        .map(|(idx, part)| {
            if idx == 0 {
                part.to_ascii_uppercase()
            } else {
                let mut chars = part.chars();
                match chars.next() {
                    Some(first) => format!("{}{}", first.to_uppercase(), chars.as_str()),
                    None => String::new(),
                }
            }
        })
        .collect::<Vec<_>>()
        .join("-")
}

pub fn native_openai_alias_presentation(slug: &str, env: &CatalogEnv) -> Option<(String, String)> {
    match slug {
        NATIVE_DAYBREAK_BLUE_MODEL => Some((
            "Daybreak Blue".to_string(),
            "Frontier general-purpose model with safeguards for defensive cybersecurity work."
                .to_string(),
        )),
        NATIVE_GPT6_ASTRA_MINOR_MODEL => Some((
            "GPT-6-Astra-Minor".to_string(),
            "Unreleased GPT-6 Astra variant; shown only when your account's Codex roster lists it."
                .to_string(),
        )),
        _ if is_configured_native_model(slug, env) && discovered_native_row(slug, env).is_none() => {
            Some((
                configured_native_openai_display_name(slug),
                "OpenAI native model added through providers.openai.models; uses GPT-6.2-Sol capabilities."
                    .to_string(),
            ))
        }
        _ => None,
    }
}

pub fn is_unsupported_openai_native_slug(slug: &str, env: &CatalogEnv) -> bool {
    !slug.contains('/')
        && !supported_native_openai_slugs(env).contains(slug)
        && (slug.starts_with("gpt-") || slug.starts_with("codex-"))
}

fn discovered_native_capability_entry(row: &RawEntry) -> RawEntry {
    let mut entry = with_derived_base_instructions(row);
    entry.remove("available_access_programs");
    entry.remove("availability_nux");
    entry
}

pub fn upstream_native_entry_raw(slug: &str, env: &CatalogEnv) -> Option<RawEntry> {
    if let Some(discovered) = discovered_native_row(slug, env) {
        return Some(discovered_native_capability_entry(discovered));
    }
    let source_slug = native_openai_capability_source_slug(slug, env);
    if !source_slug.starts_with("gpt-5.6-")
        && !is_self_described_native_model(source_slug, env)
        && !is_configured_native_model(slug, env)
    {
        return None;
    }
    let source = pinned_upstream_models_map().get(source_slug)?;
    if slug == source_slug {
        return Some(with_derived_base_instructions(source));
    }
    let mut alias = with_derived_base_instructions(source);
    alias.insert("slug".to_string(), Value::String(slug.to_string()));
    let (display_name, description) = native_openai_alias_presentation(slug, env)?;
    alias.insert("display_name".to_string(), Value::String(display_name));
    alias.insert("description".to_string(), Value::String(description));
    neutralize_borrowed_instructions(&mut alias);
    alias.remove("availability_nux");
    Some(alias)
}

pub fn upstream_native_entry(slug: &str, env: &CatalogEnv) -> Option<RawEntry> {
    let mut entry = upstream_native_entry_raw(slug, env)?;
    entry.remove("minimal_client_version");
    Some(entry)
}

pub fn pinned_native_capability_entry(slug: &str, env: &CatalogEnv) -> Option<RawEntry> {
    if let Some(discovered) = discovered_native_row(slug, env) {
        return Some(discovered_native_capability_entry(discovered));
    }
    pinned_upstream_models_map()
        .get(native_openai_capability_source_slug(slug, env))
        .cloned()
}

pub fn trusted_account_bound_slug(entry: &RawEntry) -> Option<String> {
    if entry.get("opencodex_catalog_kind").and_then(Value::as_str)
        != Some(CODEX_ACCOUNT_BOUND_CATALOG_KIND)
    {
        return None;
    }
    let slug = entry.get("slug").and_then(Value::as_str)?;
    let slash = slug.find('/')?;
    if slash == 0 || slug.rfind('/') != Some(slash) || slash == slug.len() - 1 {
        return None;
    }
    Some(slug[slash + 1..].to_string())
}

pub fn native_input_modalities(slug: &str, env: &CatalogEnv) -> Vec<String> {
    if let Some(entry) = pinned_native_capability_entry(slug, env)
        && let Some(arr) = entry.get("input_modalities").and_then(Value::as_array)
    {
        let mods: Vec<String> = arr
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect();
        if !mods.is_empty() {
            return mods;
        }
    }
    vec!["text".to_string(), "image".to_string()]
}

pub fn native_reasoning_efforts(slug: &str, env: &CatalogEnv) -> Vec<String> {
    let levels: Vec<String> = pinned_native_capability_entry(slug, env)
        .and_then(|e| {
            e.get("supported_reasoning_levels")
                .and_then(Value::as_array)
                .cloned()
        })
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    item.get("effort")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .collect()
        })
        .unwrap_or_default();
    if !levels.is_empty() || discovered_native_row(slug, env).is_some() {
        return levels;
    }
    vec!["low", "medium", "high", "xhigh"]
        .into_iter()
        .map(str::to_string)
        .collect()
}

pub fn native_default_reasoning_effort(slug: &str, env: &CatalogEnv) -> Option<String> {
    pinned_native_capability_entry(slug, env)?
        .get("default_reasoning_level")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub fn native_multi_agent_version(slug: &str, env: &CatalogEnv) -> Option<String> {
    pinned_native_capability_entry(slug, env)?
        .get("multi_agent_version")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

pub fn should_upgrade_to_upstream_entry(entry: &RawEntry, env: &CatalogEnv) -> bool {
    let Some(slug) = entry.get("slug").and_then(Value::as_str) else {
        return false;
    };
    let Some(upstream) = upstream_native_entry_raw(slug, env) else {
        return false;
    };
    if discovered_native_row(slug, env).is_some()
        || entry.get("display_name").and_then(Value::as_str) == Some(slug)
        || is_unchanged_historical_configured_fallback(entry, slug, env)
    {
        return true;
    }
    slug == NATIVE_GPT6_ASTRA_MODEL && entry.get("display_name") != upstream.get("display_name")
}

fn is_historical_configured_description(desc: &str) -> bool {
    let Some(ver) = desc
        .strip_prefix("OpenAI native model added through providers.openai.models; uses GPT-")
        .and_then(|rest| rest.strip_suffix("-Sol capabilities."))
    else {
        return false;
    };
    !ver.is_empty() && ver.bytes().all(|b| b.is_ascii_digit() || b == b'.')
}

fn is_unchanged_historical_configured_fallback(
    entry: &RawEntry,
    slug: &str,
    env: &CatalogEnv,
) -> bool {
    if entry.get("display_name").and_then(Value::as_str)
        != Some(configured_native_openai_display_name(slug).as_str())
    {
        return false;
    }
    let Some(desc) = entry.get("description").and_then(Value::as_str) else {
        return false;
    };
    if !is_historical_configured_description(desc) {
        return false;
    }
    HISTORICAL_CONFIGURED_TEMPLATES.iter().any(|&template| {
        if template == slug {
            return false;
        }
        let Some(mut borrowed) = upstream_native_entry(template, env) else {
            return false;
        };
        neutralize_borrowed_instructions(&mut borrowed);
        let keys: BTreeSet<&str> = entry
            .keys()
            .chain(borrowed.keys())
            .map(String::as_str)
            .collect();
        keys.into_iter().all(|field| match field {
            "slug" | "display_name" | "description" => true,
            "shell_type" => entry.get(field) == Some(&json!("unified_exec")),
            "effective_context_window_percent" => positive_u64_field(entry, field) == Some(95),
            "opencodex_native_source_priority" => positive_u64_field(entry, field) == Some(1),
            "context_window" => {
                positive_u64_field(entry, field) == Some(NATIVE_GPT6_DEFAULT_CONTEXT)
            }
            "auto_compact_token_limit" => positive_u64_field(entry, field) == Some(244_800),
            "prefer_websockets" => {
                entry.get(field).is_none() || entry.get(field) == Some(&Value::Bool(true))
            }
            "availability_nux" => entry.get(field).is_none(),
            _ => entry.get(field) == borrowed.get(field),
        })
    })
}

pub fn native_model_rows(
    disabled_models: &BTreeSet<String>,
    shadowed_native_aliases: &BTreeSet<String>,
    available_gated: &BTreeSet<String>,
    limits: Option<&NativeContextLimits>,
    env: &CatalogEnv,
) -> Vec<NativeModelRow> {
    let disabled_bare: BTreeSet<&str> = disabled_models
        .iter()
        .filter(|id| !id.contains('/'))
        .map(String::as_str)
        .collect();
    all_native_openai_models_ordered(env)
        .into_iter()
        .filter(|slug| {
            !ACCOUNT_GATED_NATIVE_OPENAI_MODELS.contains(&slug.as_str())
                || available_gated.contains(slug)
        })
        .filter(|slug| !shadowed_native_aliases.contains(slug))
        .map(|slug| NativeModelRow {
            disabled: disabled_bare.contains(slug.as_str()),
            context_window: native_openai_context_window(&slug, limits, env),
            max_input_tokens: native_openai_max_input_tokens(&slug, limits, env),
            auto_compact_token_limit: native_openai_auto_compact_token_limit(&slug, limits, env),
            slug,
        })
        .collect()
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum NativeMetadataRequest {
    #[serde(rename_all = "camelCase")]
    PinnedSlugs {},
    #[serde(rename_all = "camelCase")]
    UpstreamEntry {
        slug: String,
        #[serde(default)]
        env: CatalogEnv,
    },
    #[serde(rename_all = "camelCase")]
    NativeModelRows {
        #[serde(default)]
        disabled_models: BTreeSet<String>,
        #[serde(default)]
        shadowed_native_aliases: BTreeSet<String>,
        #[serde(default)]
        available_gated: BTreeSet<String>,
        #[serde(default)]
        limits: Option<NativeContextLimits>,
        #[serde(default)]
        env: CatalogEnv,
    },
    #[serde(rename_all = "camelCase")]
    NativeCapabilities {
        slug: String,
        #[serde(default)]
        limits: Option<NativeContextLimits>,
        #[serde(default)]
        env: CatalogEnv,
    },
    #[serde(rename_all = "camelCase")]
    PricingStatus {
        item: RawEntry,
        #[serde(default)]
        provider_name: Option<String>,
    },
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeCapabilitiesResponse {
    pub slug: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_input_tokens: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub auto_compact_token_limit: Option<u64>,
    pub input_modalities: Vec<String>,
    pub reasoning_efforts: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_reasoning_effort: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub multi_agent_version: Option<String>,
}

pub fn handle_native_metadata_request(req: &NativeMetadataRequest) -> Result<Value, CatalogError> {
    match req {
        NativeMetadataRequest::PinnedSlugs {} => {
            let slugs: Vec<String> = pinned_native_model_rows()
                .iter()
                .filter_map(|row| row.get("slug").and_then(Value::as_str).map(str::to_string))
                .collect();
            Ok(json!({ "slugs": slugs }))
        }
        NativeMetadataRequest::UpstreamEntry { slug, env } => {
            Ok(json!({ "entry": upstream_native_entry(slug, env) }))
        }
        NativeMetadataRequest::NativeModelRows {
            disabled_models,
            shadowed_native_aliases,
            available_gated,
            limits,
            env,
        } => Ok(json!({
            "rows": native_model_rows(
                disabled_models,
                shadowed_native_aliases,
                available_gated,
                limits.as_ref(),
                env,
            )
        })),
        NativeMetadataRequest::NativeCapabilities { slug, limits, env } => {
            let resp = NativeCapabilitiesResponse {
                slug: slug.clone(),
                context_window: native_openai_context_window(slug, limits.as_ref(), env),
                max_input_tokens: native_openai_max_input_tokens(slug, limits.as_ref(), env),
                auto_compact_token_limit: native_openai_auto_compact_token_limit(
                    slug,
                    limits.as_ref(),
                    env,
                ),
                input_modalities: native_input_modalities(slug, env),
                reasoning_efforts: native_reasoning_efforts(slug, env),
                default_reasoning_effort: native_default_reasoning_effort(slug, env),
                multi_agent_version: native_multi_agent_version(slug, env),
            };
            serde_json::to_value(resp).map_err(|_| CatalogError::invalid("serialization failed"))
        }
        NativeMetadataRequest::PricingStatus {
            item,
            provider_name,
        } => Ok(json!({
            "pricingStatus": discovered_pricing_status(item, provider_name.as_deref())
        })),
    }
}
