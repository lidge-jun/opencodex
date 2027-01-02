//! Pure Codex control-plane row preservation and multi-agent surface version projection.

use std::collections::BTreeMap;

use serde_json::Value;

use super::derive::{is_native_alias_catalog_entry, is_reserve_catalog_projection};
use super::effort::has_ordinary_native_row;
use super::metadata::{
    CODEX_AUTO_REVIEW_MODEL, CODEX_CUSTOM_MODEL_CATALOG_KIND, CODEX_NATIVE_ALIAS_CATALOG_KIND,
    OPENAI_CODEX_PROVIDER_ID, has_native_openai_capability_metadata, is_codex_control_plane_model,
    native_multi_agent_version, pinned_native_model_rows, supported_native_openai_slugs,
    trusted_account_bound_slug, upstream_native_entry_raw,
};
use super::slug_codec::slug_equivalence_key;
use super::types::{CatalogEnv, MultiAgentMode, MultiAgentModelMode, RawEntry};

pub const MULTI_AGENT_ORIGIN_FIELD: &str = "opencodex_multi_agent_version_origin";

pub fn with_codex_control_plane_rows(
    entries: Vec<RawEntry>,
    source_rows: &[RawEntry],
    include_native_openai: bool,
    ws_enabled: bool,
    env: &CatalogEnv,
) -> Vec<RawEntry> {
    let mut models: Vec<RawEntry> = entries
        .into_iter()
        .filter(|e| !is_codex_control_plane_model(e.get("slug").and_then(Value::as_str)))
        .collect();
    if !include_native_openai || !has_ordinary_native_row(&models, env) {
        return models;
    }
    let source = source_rows
        .iter()
        .find(|e| e.get("slug").and_then(Value::as_str) == Some(CODEX_AUTO_REVIEW_MODEL))
        .or_else(|| {
            pinned_native_model_rows()
                .iter()
                .find(|e| e.get("slug").and_then(Value::as_str) == Some(CODEX_AUTO_REVIEW_MODEL))
        });
    if let Some(src) = source {
        let mut row = src.clone();
        row.insert("visibility".to_string(), Value::String("hide".to_string()));
        if ws_enabled {
            row.insert("supports_websockets".to_string(), Value::Bool(true));
        } else {
            row.remove("supports_websockets");
            row.remove("prefer_websockets");
        }
        models.push(row);
    }
    models
}

fn catalog_entry_is_native_chatgpt(entry: &RawEntry, env: &CatalogEnv) -> bool {
    let slug = entry.get("slug").and_then(Value::as_str).unwrap_or("");
    if entry.get("opencodex_catalog_kind").and_then(Value::as_str)
        == Some(CODEX_NATIVE_ALIAS_CATALOG_KIND)
    {
        return entry.get("use_responses_lite") == Some(&Value::Bool(true));
    }
    if trusted_account_bound_slug(entry).is_some() {
        return true;
    }
    if let Some(routed_native) = slug.strip_prefix(&format!("{OPENAI_CODEX_PROVIDER_ID}/"))
        && entry.get("opencodex_catalog_kind").and_then(Value::as_str)
            == Some(CODEX_CUSTOM_MODEL_CATALOG_KIND)
        && entry.get("use_responses_lite") == Some(&Value::Bool(true))
        && has_native_openai_capability_metadata(routed_native, env)
    {
        return true;
    }
    is_codex_control_plane_model(Some(slug))
        || upstream_native_entry_raw(slug, env).is_some()
        || supported_native_openai_slugs(env).contains(slug)
}

fn record_multi_agent_origin(entry: &mut RawEntry) {
    if entry.contains_key(MULTI_AGENT_ORIGIN_FIELD) {
        return;
    }
    let val = entry
        .get("multi_agent_version")
        .and_then(Value::as_str)
        .map(|s| Value::String(s.to_string()))
        .unwrap_or(Value::Null);
    entry.insert(MULTI_AGENT_ORIGIN_FIELD.to_string(), val);
}

fn take_multi_agent_origin(entry: &mut RawEntry) -> Option<Option<String>> {
    match entry.remove(MULTI_AGENT_ORIGIN_FIELD)? {
        Value::String(s) => Some(Some(s)),
        Value::Null => Some(None),
        _ => None,
    }
}

fn apply_default_multi_agent_entry(
    entry: &mut RawEntry,
    v2_feature_enabled: bool,
    native_defaults: Option<&BTreeMap<String, Option<String>>>,
    env: &CatalogEnv,
) {
    let origin = take_multi_agent_origin(entry);
    if is_reserve_catalog_projection(entry) {
        match origin {
            Some(Some(s)) => {
                entry.insert("multi_agent_version".to_string(), Value::String(s));
            }
            Some(None) => {
                entry.remove("multi_agent_version");
            }
            None => {}
        }
        return;
    }
    let slug = entry
        .get("slug")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let native_alias = is_native_alias_catalog_entry(entry);
    let codex_fwd_alias = slug
        .strip_prefix(&format!("{OPENAI_CODEX_PROVIDER_ID}/"))
        .filter(|routed| {
            entry.get("opencodex_catalog_kind").and_then(Value::as_str)
                == Some(CODEX_CUSTOM_MODEL_CATALOG_KIND)
                && entry.get("use_responses_lite") == Some(&Value::Bool(true))
                && has_native_openai_capability_metadata(routed, env)
        })
        .map(str::to_string);
    let account_bound = trusted_account_bound_slug(entry);
    let lookup_slug = account_bound.as_deref().unwrap_or(&slug);
    let is_native_entry = account_bound.is_some() || !slug.contains('/');
    let has_native_default = !native_alias
        && codex_fwd_alias.is_none()
        && native_defaults.is_some_and(|m| m.contains_key(lookup_slug));
    let upstream_pin: Option<String> = if native_alias {
        native_multi_agent_version(&slug, env)
    } else if let Some(ref fwd) = codex_fwd_alias {
        native_multi_agent_version(fwd, env)
    } else if has_native_default {
        native_defaults
            .and_then(|m| m.get(lookup_slug))
            .and_then(Clone::clone)
    } else if native_defaults.is_none() {
        upstream_native_entry_raw(lookup_slug, env).and_then(|u| {
            u.get("multi_agent_version")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
    } else {
        None
    };
    if let Some(pin) = upstream_pin {
        entry.insert("multi_agent_version".to_string(), Value::String(pin));
    } else if native_defaults.is_some()
        && !native_alias
        && codex_fwd_alias.is_none()
        && is_native_entry
        && !has_native_default
        && entry
            .get("multi_agent_version")
            .is_some_and(Value::is_string)
    {
        match origin {
            None => {}
            Some(Some(s)) => {
                entry.insert("multi_agent_version".to_string(), Value::String(s));
            }
            Some(None) => {
                if v2_feature_enabled {
                    entry.insert(
                        "multi_agent_version".to_string(),
                        Value::String("v2".to_string()),
                    );
                } else {
                    entry.remove("multi_agent_version");
                }
            }
        }
    } else if v2_feature_enabled {
        entry.insert(
            "multi_agent_version".to_string(),
            Value::String("v2".to_string()),
        );
    } else {
        entry.remove("multi_agent_version");
    }
}

pub fn apply_multi_agent_mode(
    entries: &mut [RawEntry],
    mode: MultiAgentMode,
    v2_feature_enabled: bool,
    keep_native_chatgpt_on_v1: bool,
    native_defaults: Option<&BTreeMap<String, Option<String>>>,
    model_modes: &BTreeMap<String, MultiAgentModelMode>,
    env: &CatalogEnv,
) {
    if mode == MultiAgentMode::V2 && keep_native_chatgpt_on_v1 {
        for entry in entries.iter_mut() {
            record_multi_agent_origin(entry);
            let pin = if catalog_entry_is_native_chatgpt(entry, env) {
                "v1"
            } else {
                "v2"
            };
            entry.insert(
                "multi_agent_version".to_string(),
                Value::String(pin.to_string()),
            );
        }
    } else if mode == MultiAgentMode::Default {
        for entry in entries.iter_mut() {
            apply_default_multi_agent_entry(entry, v2_feature_enabled, native_defaults, env);
        }
    } else {
        let forced = match mode {
            MultiAgentMode::V1 => "v1",
            MultiAgentMode::V2 | MultiAgentMode::V2Plaintext | MultiAgentMode::Default => "v2",
        };
        for entry in entries.iter_mut() {
            record_multi_agent_origin(entry);
            entry.insert(
                "multi_agent_version".to_string(),
                Value::String(forced.to_string()),
            );
        }
    }
    if model_modes.is_empty() {
        return;
    }
    let mut equiv: BTreeMap<String, MultiAgentModelMode> = BTreeMap::new();
    for (k, &v) in model_modes {
        equiv.entry(slug_equivalence_key(k)).or_insert(v);
    }
    for entry in entries.iter_mut() {
        let Some(slug) = entry.get("slug").and_then(Value::as_str) else {
            continue;
        };
        let matched = model_modes
            .get(slug)
            .copied()
            .or_else(|| equiv.get(&slug_equivalence_key(slug)).copied());
        if let Some(m) = matched {
            record_multi_agent_origin(entry);
            let val = if m == MultiAgentModelMode::V1 {
                "v1"
            } else {
                "v2"
            };
            entry.insert(
                "multi_agent_version".to_string(),
                Value::String(val.to_string()),
            );
        }
    }
}
