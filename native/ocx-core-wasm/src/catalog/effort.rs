//! Pure reasoning-effort ladder resolution and native effort clamping.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};

pub use super::effort_clamp::{
    EffortRequest, catalog_effort_compatibility, clamp_catalog_models_to_observed_codex_support,
    clamp_entry_to_codex_supported_efforts, handle_effort_request, has_ordinary_native_row,
    supported_codex_reasoning_efforts_from_observed_catalog,
};
use super::metadata::{
    is_self_described_native_model, native_openai_capability_source_slug, upstream_native_entry_raw,
};
pub use super::persistent::{
    PERSISTENT_REASONING_EFFORT, PERSISTENT_WIRE_EFFORT, apply_routed_persistent_level,
    catalog_entry_efforts, codex_version_supports_custom_efforts,
    codex_version_supports_persistent, compare_codex_versions, native_model_supports_persistent,
    persistent_native_pin, valid_persistent_model_messages,
};
use super::types::{CatalogEnv, CatalogModel, RawEntry};

pub const UNCLAMPABLE_REASONING_EFFORTS: &[&str] = &["max", "ultra"];

pub const CODEX_REASONING_LEVELS: &[(&str, &str)] = &[
    ("low", "Fast responses with lighter reasoning"),
    (
        "medium",
        "Balances speed and reasoning depth for everyday tasks",
    ),
    ("high", "Greater reasoning depth for complex problems"),
    ("xhigh", "Extra high reasoning depth for complex problems"),
    ("max", "Maximum reasoning depth for the hardest problems"),
    ("ultra", "Maximum reasoning with automatic task delegation"),
];

const NOT_A_LEVEL: &[&str] = &[
    "enabled",
    "disabled",
    "on",
    "off",
    "true",
    "false",
    "auto",
    "default",
    PERSISTENT_REASONING_EFFORT,
];

pub fn codex_reasoning_level_object(effort: &str) -> Value {
    let desc = CODEX_REASONING_LEVELS
        .iter()
        .find(|(e, _)| *e == effort)
        .map(|(_, d)| (*d).to_string())
        .unwrap_or_else(|| format!("{effort} reasoning"));
    json!({ "effort": effort, "description": desc })
}

pub fn is_codex_reasoning_effort(effort: &str) -> bool {
    CODEX_REASONING_LEVELS.iter().any(|(e, _)| *e == effort)
}

pub fn is_declared_reasoning_effort(effort: &str) -> bool {
    effort == "none" || effort == "minimal" || is_codex_reasoning_effort(effort)
}

pub fn is_new_reasoning_level(effort: &str) -> bool {
    let bytes = effort.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 32
        && bytes[0].is_ascii_lowercase()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || *b == b'_' || *b == b'-')
        && !NOT_A_LEVEL.contains(&effort)
        && !is_declared_reasoning_effort(effort)
}

pub fn codex_effort_rank(effort: &str) -> i32 {
    CODEX_REASONING_LEVELS
        .iter()
        .position(|(e, _)| *e == effort)
        .map(|idx| idx as i32)
        .unwrap_or(-1)
}

pub fn canonicalize_reasoning_efforts(values: &[String]) -> Vec<String> {
    let seen: BTreeSet<&str> = values.iter().map(String::as_str).collect();
    let mut out = Vec::new();
    for sentinel in ["none", "minimal"] {
        if seen.contains(sentinel) {
            out.push(sentinel.to_string());
        }
    }
    for (effort, _) in CODEX_REASONING_LEVELS {
        if seen.contains(*effort) {
            out.push((*effort).to_string());
        }
    }
    out
}

pub fn canonicalize_listed_reasoning_levels(values: &[String]) -> Vec<String> {
    let mut out = canonicalize_reasoning_efforts(values);
    let mut seen_new = BTreeSet::new();
    for v in values {
        if is_new_reasoning_level(v) && seen_new.insert(v.as_str()) {
            out.push(v.clone());
        }
    }
    out
}

pub fn sanitize_codex_reasoning_efforts(values: &[String]) -> Vec<String> {
    let mut seen = BTreeSet::new();
    let mut out: Vec<String> = values
        .iter()
        .filter(|e| {
            (e.as_str() == "none" || e.as_str() == "minimal" || is_codex_reasoning_effort(e))
                && seen.insert(e.as_str())
        })
        .cloned()
        .collect();
    out.sort_by_key(|e| codex_effort_rank(e));
    out
}

pub fn keep_reasoning_levels(values: Option<&[String]>) -> Option<Vec<String>> {
    let values = values?;
    let mut out = sanitize_codex_reasoning_efforts(values);
    let mut seen_new = BTreeSet::new();
    for effort in values {
        if is_new_reasoning_level(effort) && seen_new.insert(effort.as_str()) {
            out.push(effort.clone());
        }
    }
    Some(out)
}

pub fn is_gpt56_native_slug(slug: &str, env: &CatalogEnv) -> bool {
    if slug.contains('/') {
        return false;
    }
    let source = native_openai_capability_source_slug(slug, env);
    is_self_described_native_model(source, env) || source.starts_with("gpt-5.6-")
}

fn is_max_rung_generation(slug: &str) -> bool {
    let Some(rest) = slug.strip_prefix("gpt-") else {
        return false;
    };
    let bytes = rest.as_bytes();
    let mut i = 0;
    while i < bytes.len() && bytes[i].is_ascii_digit() && i < 2 {
        i += 1;
    }
    if i == 0 {
        return false;
    }
    let major: u32 = rest[..i].parse().unwrap_or(0);
    let mut minor: u32 = 0;
    if i < bytes.len() && bytes[i] == b'.' {
        let start = i + 1;
        let mut j = start;
        while j < bytes.len() && bytes[j].is_ascii_digit() && j - start < 2 {
            j += 1;
        }
        if j == start {
            return false;
        }
        minor = rest[start..j].parse().unwrap_or(0);
        i = j;
    }
    (i == bytes.len() || bytes[i] == b'-') && (major > 5 || (major == 5 && minor >= 6))
}

pub fn native_effort_clamp(slug: &str, effort: Option<&str>, env: &CatalogEnv) -> Option<String> {
    let effort = effort.filter(|s| !s.is_empty())?;
    if slug.contains('/') {
        return None;
    }
    if effort == PERSISTENT_REASONING_EFFORT || effort == PERSISTENT_WIRE_EFFORT {
        if native_model_supports_persistent(slug, env) {
            return (effort == PERSISTENT_REASONING_EFFORT)
                .then(|| PERSISTENT_WIRE_EFFORT.to_string());
        }
        return Some(
            native_effort_clamp(slug, Some("max"), env).unwrap_or_else(|| "max".to_string()),
        );
    }
    let wire = if effort == "ultra" { "max" } else { effort };
    let levels = upstream_native_entry_raw(slug, env)
        .map(|e| catalog_entry_efforts(&e))
        .unwrap_or_default();
    if levels.is_empty() {
        if wire != "max" {
            return None;
        }
        if !is_gpt56_native_slug(slug, env) && !is_max_rung_generation(slug) {
            return Some("xhigh".to_string());
        }
        return (effort != wire).then(|| wire.to_string());
    }
    if levels.iter().any(|l| l == wire) {
        return (effort != wire).then(|| wire.to_string());
    }
    const RANK: &[&str] = &[
        "none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra",
    ];
    let req_rank = RANK.iter().position(|r| *r == wire)?;
    let mut available: Vec<(usize, &str)> = levels
        .iter()
        .filter_map(|e| {
            RANK.iter()
                .position(|r| *r == e.as_str())
                .map(|r| (r, e.as_str()))
        })
        .collect();
    available.sort_by_key(|(r, _)| *r);
    available
        .iter()
        .rfind(|(r, _)| *r <= req_rank)
        .or_else(|| available.first())
        .map(|(_, e)| (*e).to_string())
}

pub fn clamped_default_effort(original: &str, surviving: &[String]) -> String {
    if surviving.is_empty() {
        return "medium".to_string();
    }
    let mut ranked: Vec<(i32, &str)> = surviving
        .iter()
        .map(|e| (codex_effort_rank(e), e.as_str()))
        .collect();
    ranked.sort_by_key(|(rank, _)| *rank);
    let original_rank = codex_effort_rank(original);
    ranked
        .iter()
        .rfind(|(rank, _)| *rank >= 0 && *rank <= original_rank)
        .or_else(|| ranked.first())
        .map(|(_, e)| (*e).to_string())
        .unwrap_or_else(|| "medium".to_string())
}

pub fn export_reasoning_efforts(model: &CatalogModel) -> Option<Vec<String>> {
    if model.supports_reasoning == Some(false) {
        return Some(Vec::new());
    }
    let efforts = model
        .reasoning_efforts
        .as_deref()
        .map(canonicalize_listed_reasoning_levels);
    if model.supports_reasoning_effort == Some(false) {
        return Some(if model.supports_thinking_toggle == Some(true) {
            vec!["none".to_string(), "high".to_string()]
        } else {
            Vec::new()
        });
    }
    if model.supports_thinking_toggle == Some(true) {
        let strengths: Vec<String> = efforts
            .unwrap_or_default()
            .into_iter()
            .filter(|e| e != "none")
            .collect();
        return Some(if !strengths.is_empty() {
            let mut out = vec!["none".to_string()];
            out.extend(strengths);
            out
        } else {
            vec!["none".to_string(), "high".to_string()]
        });
    }
    if model.supports_thinking_toggle == Some(false) {
        return efforts.map(|list| list.into_iter().filter(|e| e != "none").collect());
    }
    efforts
}

pub fn export_default_reasoning_effort(model: &CatalogModel) -> Option<String> {
    let efforts = export_reasoning_efforts(model);
    if model.supports_thinking_toggle == Some(true) && model.supports_reasoning != Some(false) {
        if model.default_thinking_enabled == Some(false) {
            return Some("none".to_string());
        }
        let has_strength = model
            .reasoning_efforts
            .as_deref()
            .map(canonicalize_listed_reasoning_levels)
            .unwrap_or_default()
            .iter()
            .any(|e| e != "none");
        if model.supports_reasoning_effort == Some(false) || !has_strength {
            return (model.default_thinking_enabled == Some(true)).then(|| "high".to_string());
        }
        if model.default_thinking_enabled == Some(true)
            && model.default_reasoning_effort.as_deref() == Some("none")
        {
            return None;
        }
    }
    let effort = model.default_reasoning_effort.as_deref()?;
    if canonicalize_listed_reasoning_levels(&[effort.to_string()]).is_empty() {
        return None;
    }
    match &efforts {
        None => Some(effort.to_string()),
        Some(list) if list.iter().any(|e| e == effort) => Some(effort.to_string()),
        Some(_) => None,
    }
}

pub fn apply_client_reasoning_capabilities(entry: &mut RawEntry, model: &CatalogModel) {
    if model.supports_thinking_toggle.is_none()
        && model.supports_reasoning_effort != Some(false)
        && model.supports_reasoning != Some(false)
    {
        return;
    }
    let efforts = export_reasoning_efforts(model);
    if efforts.is_none() && model.supports_reasoning_effort.is_none() {
        let legacy: Vec<String> = catalog_entry_efforts(entry)
            .into_iter()
            .filter(|e| e != "none")
            .collect();
        let default = entry
            .get("default_reasoning_level")
            .and_then(Value::as_str)
            .map(str::to_string);
        apply_reasoning_levels(entry, Some(&legacy), default.as_deref(), true, false);
        return;
    }
    let declared_default = export_default_reasoning_effort(model);
    let efforts_slice = efforts.unwrap_or_default();
    apply_reasoning_levels(
        entry,
        Some(&efforts_slice),
        declared_default.as_deref(),
        true,
        false,
    );
    if model.supports_thinking_toggle == Some(true) && declared_default.is_none() {
        entry.remove("default_reasoning_level");
    }
}

pub fn apply_reasoning_levels(
    entry: &mut RawEntry,
    efforts_override: Option<&[String]>,
    default_override: Option<&str>,
    preserve_exact: bool,
    suppress_synthetic_max: bool,
) {
    let mut efforts = keep_reasoning_levels(efforts_override).unwrap_or_else(|| {
        CODEX_REASONING_LEVELS
            .iter()
            .map(|(e, _)| (*e).to_string())
            .collect()
    });
    if !preserve_exact
        && !efforts.is_empty()
        && efforts.iter().any(|e| e != "none" && e != "minimal")
    {
        let mut combined = efforts.clone();
        if !suppress_synthetic_max && !efforts.iter().any(|e| e == "max") {
            combined.push("max".to_string());
        }
        if !efforts.iter().any(|e| e == "ultra") {
            combined.push("ultra".to_string());
        }
        if combined.len() != efforts.len()
            && let Some(next) = keep_reasoning_levels(Some(&combined))
        {
            efforts = next;
        }
    }
    let mut by_effort: BTreeMap<String, Value> = BTreeMap::new();
    if let Some(existing) = entry
        .get("supported_reasoning_levels")
        .and_then(Value::as_array)
    {
        for item in existing {
            if let Some(e) = item.get("effort").and_then(Value::as_str) {
                by_effort.insert(e.to_string(), item.clone());
            }
        }
    }
    let levels: Vec<Value> = efforts
        .iter()
        .map(|effort| {
            by_effort
                .get(effort)
                .cloned()
                .unwrap_or_else(|| codex_reasoning_level_object(effort))
        })
        .collect();
    entry.insert(
        "supported_reasoning_levels".to_string(),
        Value::Array(levels),
    );
    if efforts.is_empty() {
        entry.remove("default_reasoning_level");
        return;
    }
    let default_level = if let Some(def) = default_override
        && efforts.iter().any(|e| e == def)
    {
        def.to_string()
    } else if suppress_synthetic_max && default_override == Some("max") {
        clamped_default_effort("max", &efforts)
    } else if efforts.iter().any(|e| e == "medium") {
        "medium".to_string()
    } else if efforts.iter().any(|e| e == "high") {
        "high".to_string()
    } else {
        efforts
            .iter()
            .find(|e| e.as_str() != "none" && e.as_str() != "minimal")
            .cloned()
            .unwrap_or_else(|| efforts[0].clone())
    };
    entry.insert(
        "default_reasoning_level".to_string(),
        Value::String(default_level),
    );
}

pub fn native_ladder_includes_ultra(slug: &str, env: &CatalogEnv) -> bool {
    let source = native_openai_capability_source_slug(slug, env);
    if !is_self_described_native_model(source, env) {
        return true;
    }
    upstream_native_entry_raw(source, env)
        .map(|e| catalog_entry_efforts(&e).iter().any(|l| l == "ultra"))
        .unwrap_or(false)
}

pub fn ensure_gpt56_reasoning_levels(entry: &mut RawEntry, env: &CatalogEnv) {
    let mut out = entry
        .get("supported_reasoning_levels")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    let include_ultra = entry
        .get("slug")
        .and_then(Value::as_str)
        .is_none_or(|slug| native_ladder_includes_ultra(slug, env));
    let wanted: &[&str] = if include_ultra {
        &["max", "ultra"]
    } else {
        &["max"]
    };
    for &effort in wanted {
        if !out
            .iter()
            .any(|l| l.get("effort").and_then(Value::as_str) == Some(effort))
        {
            out.push(codex_reasoning_level_object(effort));
        }
    }
    entry.insert("supported_reasoning_levels".to_string(), Value::Array(out));
}

pub fn ensure_ultra_reasoning_level(entry: &mut RawEntry) {
    let Some(mut levels) = entry
        .get("supported_reasoning_levels")
        .and_then(Value::as_array)
        .cloned()
    else {
        return;
    };
    if levels.is_empty() {
        return;
    }
    for effort in ["max", "ultra"] {
        if !levels
            .iter()
            .any(|l| l.get("effort").and_then(Value::as_str) == Some(effort))
        {
            levels.push(codex_reasoning_level_object(effort));
        }
    }
    entry.insert(
        "supported_reasoning_levels".to_string(),
        Value::Array(levels),
    );
}
