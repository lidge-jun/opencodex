//! Pure catalog entry derivation and model-metadata projection.

use std::collections::BTreeSet;

use serde_json::{Map, Number, Value, json};

use super::effort::{
    apply_client_reasoning_capabilities, apply_reasoning_levels, apply_routed_persistent_level,
    ensure_gpt56_reasoning_levels, ensure_ultra_reasoning_level, is_gpt56_native_slug,
};
use super::metadata::{
    CODEX_CUSTOM_MODEL_CATALOG_KIND, COMBO_NAMESPACE, apply_native_openai_context_override,
    apply_provider_context_cap, clamp_auto_compact_token_limit,
    has_native_openai_capability_metadata, neutralize_identity, positive_u64_field,
    resolve_unknown_routed_context_window, upstream_native_entry,
};
use super::priority::{OCX_NATIVE_SOURCE_PRIORITY_FIELD, SPAWN_PRIORITY_FIELD};
pub use super::strict_fields::{
    CATALOG_INACTIVE_REASON_FIELD, ROUTED_DESCRIPTION_PREFIX, StrictFieldOptions,
    account_bound_native_display_name, apply_routed_catalog_defaults, apply_routed_codex_tool_mode,
    apply_routed_description, ensure_strict_catalog_fields, has_ocx_combo_authorship,
    is_exact_combo_catalog_entry, is_exact_combo_catalog_model, is_native_alias_catalog_entry,
    is_ocx_authored_routed_entry, is_reserve_catalog_projection, normalize_routed_catalog_entry,
    reapply_retained_combo_description,
};
use super::tiers::{
    apply_configured_ultra_fast, clear_combo_service_tiers, normalize_service_tiers,
};
use super::types::{
    CatalogEnv, CatalogModel, NativeContextLimits, RawEntry, RoutedCatalogDefaults,
};

fn routed_display_name(slug: &str, model: Option<&CatalogModel>) -> String {
    let Some((provider, mut model_id)) = slug.split_once('/') else {
        return slug.to_string();
    };
    if provider.is_empty() {
        return slug.to_string();
    }
    if provider == "google-antigravity" {
        if let Some(Some(None)) = model.map(|m| &m.provider_alias) {
            return slug.to_string();
        }
        let alias = model
            .and_then(|m| m.provider_alias.as_ref())
            .and_then(|a| a.as_deref())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or("agy");
        return format!("{alias}/{model_id}");
    }
    if provider == "command-code" || provider == "commandcode" {
        if let Some((prefix, rest)) = model_id.split_once('-') {
            let valid = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_alphanumeric());
            if valid(prefix)
                && rest.contains('-')
                && rest.split('-').all(valid)
                && model_id.starts_with(&format!("{prefix}-{prefix}-"))
            {
                model_id = &model_id[prefix.len() + 1..];
            }
        }
        let ns = if provider == "command-code" {
            "commandcode-auth"
        } else {
            "commandcode-api"
        };
        return format!("{ns}/{model_id}");
    }
    slug.to_string()
}

pub fn finish_upstream_native_entry(
    mut clone: RawEntry,
    priority: i64,
    context_cap: Option<&NativeContextLimits>,
    env: &CatalogEnv,
) -> RawEntry {
    if priority != 9 {
        clone.insert(
            "priority".to_string(),
            Value::Number(Number::from(priority)),
        );
    }
    apply_native_openai_context_override(&mut clone, context_cap, env);
    let slug = clone
        .get("slug")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if !is_gpt56_native_slug(&slug, env) {
        ensure_ultra_reasoning_level(&mut clone);
    }
    normalize_service_tiers(&mut clone);
    ensure_strict_catalog_fields(&mut clone, StrictFieldOptions::default());
    clone
}

fn apply_catalog_metadata(
    entry: &mut RawEntry,
    provider: &str,
    model_id: &str,
    context_cap: Option<u64>,
    env: &CatalogEnv,
) {
    let Some(meta) = env
        .generated_metadata
        .get(&format!("{provider}/{model_id}"))
    else {
        return;
    };
    if let Some(cw) = meta.context_window.filter(|v| *v > 0) {
        let eff = apply_provider_context_cap(Some(cw), context_cap).unwrap_or(cw);
        entry.insert(
            "context_window".to_string(),
            Value::Number(Number::from(eff)),
        );
        entry.insert(
            "max_context_window".to_string(),
            Value::Number(Number::from(eff)),
        );
        let compact = ((eff as f64) * 0.9).floor() as u64;
        entry.insert(
            "auto_compact_token_limit".to_string(),
            Value::Number(Number::from(compact)),
        );
    }
    if let Some(input) = meta.input.as_ref().filter(|v| !v.is_empty()) {
        entry.insert(
            "input_modalities".to_string(),
            Value::Array(input.iter().cloned().map(Value::String).collect()),
        );
    }
}

fn stamp_capability_provenance(entry: &mut RawEntry, model: &CatalogModel, env: &CatalogEnv) {
    if model.provider == COMBO_NAMESPACE {
        return;
    }
    let meta = env
        .generated_metadata
        .get(&format!("{}/{}", model.provider, model.id));
    let meta_ctx = meta
        .and_then(|m| m.context_window.filter(|v| *v > 0))
        .map(|cw| apply_provider_context_cap(Some(cw), model.context_cap).unwrap_or(cw));
    let context_window = model.context_window.filter(|v| *v > 0).or(meta_ctx);
    let input_modalities = model
        .input_modalities
        .as_ref()
        .filter(|v| !v.is_empty())
        .or_else(|| {
            meta.and_then(|m| m.input.as_ref())
                .filter(|v| !v.is_empty())
        });
    let mut prov = Map::new();
    prov.insert(
        "provider".to_string(),
        Value::String(model.provider.clone()),
    );
    prov.insert("model_id".to_string(), Value::String(model.id.clone()));
    if let Some(cw) = context_window {
        if let Some(inf) = &model.context_window_inference {
            prov.insert(
                "inferred_context_window".to_string(),
                Value::Number(Number::from(cw)),
            );
            if let Ok(v) = serde_json::to_value(inf) {
                prov.insert("context_window_inference".to_string(), v);
            }
        } else {
            prov.insert(
                "context_window".to_string(),
                Value::Number(Number::from(cw)),
            );
        }
    }
    if let Some(mods) = input_modalities {
        prov.insert(
            "input_modalities".to_string(),
            Value::Array(mods.iter().cloned().map(Value::String).collect()),
        );
    }
    if let Some(caps) = model.capabilities.as_ref().filter(|c| !c.is_empty()) {
        prov.insert(
            "capabilities".to_string(),
            Value::Array(caps.iter().cloned().map(Value::String).collect()),
        );
    }
    entry.insert(
        "opencodex_capability_provenance".to_string(),
        Value::Object(prov),
    );
}

pub fn apply_catalog_model_metadata(
    entry: &mut RawEntry,
    model: &CatalogModel,
    exact_combo: bool,
    env: &CatalogEnv,
) {
    apply_client_reasoning_capabilities(entry, model);
    if model.agy_thought_levels.is_some() {
        entry.insert(
            "opencodex_acp_thought_levels".to_string(),
            Value::Bool(true),
        );
        if model.default_reasoning_effort.is_none() {
            entry.remove("default_reasoning_level");
        }
    } else {
        entry.remove("opencodex_acp_thought_levels");
    }
    if model.supports_thinking_toggle == Some(true)
        && model.supports_reasoning_effort == Some(false)
        && let Some(levels) = entry
            .get_mut("supported_reasoning_levels")
            .and_then(Value::as_array_mut)
    {
        for level in levels.iter_mut() {
            if let Some(obj) = level.as_object_mut() {
                let desc = if obj.get("effort").and_then(Value::as_str) == Some("none") {
                    "Thinking off"
                } else {
                    "Thinking on"
                };
                obj.insert("description".to_string(), Value::String(desc.to_string()));
            }
        }
    }
    if model.provider == COMBO_NAMESPACE {
        entry.insert(
            "owned_by".to_string(),
            Value::String(
                model
                    .owned_by
                    .clone()
                    .unwrap_or_else(|| COMBO_NAMESPACE.to_string()),
            ),
        );
    }
    if let Some(dn) = model
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        entry.insert("display_name".to_string(), Value::String(dn.to_string()));
    }
    let resolved_ctx = model.context_window.filter(|v| *v > 0).or_else(|| {
        model
            .context_cap
            .map(|c| resolve_unknown_routed_context_window(Some(c)))
    });
    if let Some(cw) = resolved_ctx.filter(|v| *v > 0) {
        entry.insert(
            "context_window".to_string(),
            Value::Number(Number::from(cw)),
        );
        entry.insert(
            "max_context_window".to_string(),
            Value::Number(Number::from(cw)),
        );
        let compact = clamp_auto_compact_token_limit(
            cw,
            model.max_input_tokens,
            model.auto_compact_token_limit,
        );
        entry.insert(
            "auto_compact_token_limit".to_string(),
            Value::Number(Number::from(compact)),
        );
    } else if let Some(cw) = positive_u64_field(entry, "context_window")
        && let Some(max_in) = model.max_input_tokens.filter(|v| *v > 0)
    {
        let compact = clamp_auto_compact_token_limit(cw, Some(max_in), None);
        entry.insert(
            "auto_compact_token_limit".to_string(),
            Value::Number(Number::from(compact)),
        );
    }
    if let Some(mods) = model.input_modalities.as_ref().filter(|v| !v.is_empty()) {
        entry.insert(
            "input_modalities".to_string(),
            Value::Array(mods.iter().cloned().map(Value::String).collect()),
        );
    }
    if let Some(v) = model.supports_verbosity {
        entry.insert("support_verbosity".to_string(), Value::Bool(v));
    }
    if let Some(v) = model.supports_reasoning_summaries {
        entry.insert("supports_reasoning_summaries".to_string(), Value::Bool(v));
    }
    if exact_combo {
        clear_combo_service_tiers(entry);
    }
    if model.supports_service_tier == Some(true) {
        let eligible_flex = model.supports_flex_tier == Some(true)
            && model.provider != COMBO_NAMESPACE
            && model.native_alias != Some(true);
        let native_fast_desc = if model.codex_forward_native_capability_alias == Some(true) {
            entry
                .get("service_tiers")
                .and_then(Value::as_array)
                .and_then(|arr| {
                    arr.iter()
                        .find(|t| t.get("id").and_then(Value::as_str) == Some("priority"))
                })
                .and_then(|t| t.get("description").and_then(Value::as_str))
                .map(str::to_string)
        } else {
            None
        };
        let fast_desc = if exact_combo {
            "Increased speed and usage".to_string()
        } else {
            model
                .fast_tier_description
                .clone()
                .or(native_fast_desc)
                .unwrap_or_else(|| "1.5x speed, increased usage".to_string())
        };
        entry.insert("default_service_tier".to_string(), Value::Null);
        let mut tiers = vec![json!({ "id": "priority", "name": "Fast", "description": fast_desc })];
        if eligible_flex {
            tiers.push(json!({
                "id": "flex",
                "name": "Flex",
                "description": "Capacity-dependent processing; availability and latency may vary",
            }));
        }
        entry.insert("service_tiers".to_string(), Value::Array(tiers));
        entry.insert(
            "additional_speed_tiers".to_string(),
            if eligible_flex {
                json!(["fast", "flex"])
            } else {
                json!(["fast"])
            },
        );
    }
    if exact_combo && model.supports_ultra_fast_tier == Some(true) {
        entry.insert("default_service_tier".to_string(), Value::Null);
        apply_configured_ultra_fast(entry, None, true, false);
    }
    stamp_capability_provenance(entry, model, env);
}

#[allow(clippy::too_many_arguments)]
pub fn derive_entry(
    template: Option<&RawEntry>,
    slug: &str,
    desc: &str,
    priority: i64,
    model: Option<&CatalogModel>,
    exact_combo_slugs: &BTreeSet<String>,
    context_cap: Option<&NativeContextLimits>,
    routed_defaults: Option<&RoutedCatalogDefaults>,
    ultra_fast_tier_opt_in: bool,
    env: &CatalogEnv,
) -> RawEntry {
    let preserve_exact = is_exact_combo_catalog_model(model, exact_combo_slugs);
    let preserve_exact_reasoning =
        preserve_exact || model.is_some_and(|m| m.provider == "opencode-go");
    let codex_fwd_alias = model
        .filter(|m| m.codex_forward_native_capability_alias == Some(true))
        .and_then(|m| upstream_native_entry(&m.id, env));
    let preserve_pinned_custom = model.is_some_and(|m| {
        m.catalog_kind.as_deref() == Some(CODEX_CUSTOM_MODEL_CATALOG_KIND)
            && has_native_openai_capability_metadata(&m.id, env)
            && m.reasoning_efforts.is_some()
    });
    let is_routed = model.is_some();
    if !is_routed
        && !slug.contains('/')
        && let Some(upstream) = upstream_native_entry(slug, env)
    {
        return finish_upstream_native_entry(upstream, priority, context_cap, env);
    }
    let mut e = if let Some(base) = codex_fwd_alias.as_ref().or(template) {
        let mut cloned = base.clone();
        for key in [
            "opencodex_native_display_name",
            "opencodex_native_compaction",
            SPAWN_PRIORITY_FIELD,
            OCX_NATIVE_SOURCE_PRIORITY_FIELD,
            "availability_nux",
        ] {
            cloned.remove(key);
        }
        cloned.insert("slug".to_string(), Value::String(slug.to_string()));
        cloned.insert(
            "display_name".to_string(),
            Value::String(routed_display_name(slug, model)),
        );
        apply_routed_description(&mut cloned, desc, model);
        cloned.insert(
            "priority".to_string(),
            Value::Number(Number::from(priority)),
        );
        cloned.insert("visibility".to_string(), Value::String("list".to_string()));
        if cloned.contains_key("upgrade") {
            cloned.insert("upgrade".to_string(), Value::Null);
        }
        if let Some(m) = model {
            if codex_fwd_alias.is_none() {
                for key in [
                    "context_window",
                    "max_context_window",
                    "auto_compact_token_limit",
                    "comp_hash",
                ] {
                    cloned.remove(key);
                }
            }
            if let Some(base_instr) = cloned.get("base_instructions").and_then(Value::as_str) {
                let neutralized = neutralize_identity(base_instr);
                cloned.insert("base_instructions".to_string(), Value::String(neutralized));
            }
            apply_reasoning_levels(
                &mut cloned,
                m.reasoning_efforts.as_deref(),
                m.default_reasoning_effort.as_deref(),
                preserve_exact_reasoning || codex_fwd_alias.is_some() || preserve_pinned_custom,
                m.suppress_synthetic_max == Some(true),
            );
            if codex_fwd_alias.is_none() {
                normalize_routed_catalog_entry(
                    &mut cloned,
                    m.parallel_tool_calls == Some(true),
                    m.codex_tool_mode.as_deref(),
                    ultra_fast_tier_opt_in,
                    m.web_search_tool_type.as_deref(),
                );
                apply_routed_catalog_defaults(&mut cloned, routed_defaults);
            } else if let Some(tm) = m.codex_tool_mode.as_deref() {
                apply_routed_codex_tool_mode(&mut cloned, Some(tm));
            }
        } else {
            apply_native_openai_context_override(&mut cloned, context_cap, env);
            if is_gpt56_native_slug(slug, env) {
                ensure_gpt56_reasoning_levels(&mut cloned, env);
            } else {
                ensure_ultra_reasoning_level(&mut cloned);
                cloned.remove("use_responses_lite");
                cloned.remove("supports_websockets");
            }
        }
        cloned
    } else {
        let mut entry = RawEntry::new();
        entry.insert("slug".to_string(), Value::String(slug.to_string()));
        entry.insert(
            "display_name".to_string(),
            Value::String(routed_display_name(slug, model)),
        );
        entry.insert("description".to_string(), Value::String(desc.to_string()));
        entry.insert(
            "shell_type".to_string(),
            Value::String("unified_exec".to_string()),
        );
        entry.insert("visibility".to_string(), Value::String("list".to_string()));
        entry.insert("supported_in_api".to_string(), Value::Bool(true));
        entry.insert(
            "priority".to_string(),
            Value::Number(Number::from(priority)),
        );
        entry.insert(
            "base_instructions".to_string(),
            Value::String("You are a helpful coding assistant.".to_string()),
        );
        if let Some(m) = model {
            if m.provider != "cursor" {
                entry.insert(
                    "web_search_tool_type".to_string(),
                    Value::String(
                        m.web_search_tool_type
                            .as_deref()
                            .unwrap_or("text_and_image")
                            .to_string(),
                    ),
                );
            }
            entry.insert("supports_search_tool".to_string(), Value::Bool(true));
            apply_routed_description(&mut entry, desc, model);
            apply_routed_codex_tool_mode(&mut entry, m.codex_tool_mode.as_deref());
            if m.codex_forward_native_capability_alias != Some(true) {
                apply_routed_catalog_defaults(&mut entry, routed_defaults);
            }
            apply_reasoning_levels(
                &mut entry,
                m.reasoning_efforts.as_deref(),
                m.default_reasoning_effort.as_deref(),
                preserve_exact_reasoning || preserve_pinned_custom,
                m.suppress_synthetic_max == Some(true),
            );
        } else {
            apply_routed_description(&mut entry, desc, None);
            let base_efforts = (!is_gpt56_native_slug(slug, env)).then(|| {
                vec!["low", "medium", "high", "xhigh"]
                    .into_iter()
                    .map(str::to_string)
                    .collect::<Vec<_>>()
            });
            apply_reasoning_levels(&mut entry, base_efforts.as_deref(), None, false, false);
            if is_gpt56_native_slug(slug, env) {
                ensure_gpt56_reasoning_levels(&mut entry, env);
            }
            apply_native_openai_context_override(&mut entry, context_cap, env);
        }
        entry
    };
    if let Some(m) = model {
        apply_catalog_metadata(&mut e, &m.provider, &m.id, m.context_cap, env);
        apply_catalog_model_metadata(&mut e, m, preserve_exact, env);
        if m.configured_persistent_reasoning == Some(true)
            && m.provider != COMBO_NAMESPACE
            && codex_fwd_alias.is_none()
            && m.codex_forward_native_capability_alias != Some(true)
        {
            apply_routed_persistent_level(&mut e, &m.id, env);
        }
        if let Some(kind) = &m.catalog_kind {
            e.insert(
                "opencodex_catalog_kind".to_string(),
                Value::String(kind.clone()),
            );
        }
        if let Some(reason) = &m.quota_inactive_reason {
            e.insert(
                CATALOG_INACTIVE_REASON_FIELD.to_string(),
                Value::String(reason.clone()),
            );
        }
    }
    normalize_service_tiers(&mut e);
    ensure_strict_catalog_fields(
        &mut e,
        StrictFieldOptions {
            preserve_exact_input_modalities: preserve_exact,
            is_routed,
            preserve_native_access_programs: codex_fwd_alias.is_some(),
        },
    );
    e
}
