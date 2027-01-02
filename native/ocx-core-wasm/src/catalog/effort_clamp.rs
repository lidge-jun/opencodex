//! Observed Codex runtime effort clamping and downloaded-catalog effort compatibility checks.

use std::collections::BTreeSet;

use serde::Deserialize;
use serde_json::{Value, json};

use super::effort::{
    CODEX_REASONING_LEVELS, PERSISTENT_REASONING_EFFORT, UNCLAMPABLE_REASONING_EFFORTS,
    catalog_entry_efforts, clamped_default_effort, codex_reasoning_level_object,
    codex_version_supports_custom_efforts, codex_version_supports_persistent,
    is_new_reasoning_level, native_effort_clamp, persistent_native_pin,
    valid_persistent_model_messages,
};
use super::metadata::{
    CODEX_ACCOUNT_BOUND_CATALOG_KIND, CODEX_NATIVE_ALIAS_CATALOG_KIND, COMBO_NAMESPACE,
    NATIVE_RESERVE_MODEL, is_codex_control_plane_model, supported_native_openai_slugs,
    trusted_account_bound_slug,
};
use super::types::{
    CatalogEffortCompatibility, CatalogEnv, CatalogError, ObservedCatalogEffortClamp, RawEntry,
};

const CODEX_PARSER_SENTINEL_EFFORTS: &[&str] = &["none", "minimal"];

pub fn supported_codex_reasoning_efforts_from_observed_catalog(
    models: Option<&[RawEntry]>,
    version: Option<&str>,
) -> Option<BTreeSet<String>> {
    let models = models?;
    let mut efforts = BTreeSet::new();
    for model in models {
        let Some(slug) = model.get("slug").and_then(Value::as_str) else {
            continue;
        };
        if slug.contains('/') {
            continue;
        }
        if let Some(levels) = model
            .get("supported_reasoning_levels")
            .and_then(Value::as_array)
        {
            for level in levels {
                if let Some(e) = level.get("effort").and_then(Value::as_str)
                    && !e.trim().is_empty()
                {
                    efforts.insert(e.to_string());
                }
            }
        }
        if let Some(def) = model.get("default_reasoning_level").and_then(Value::as_str)
            && !def.trim().is_empty()
        {
            efforts.insert(def.to_string());
        }
    }
    if efforts.is_empty() {
        return None;
    }
    if codex_version_supports_persistent(version) {
        efforts.insert(PERSISTENT_REASONING_EFFORT.to_string());
    }
    Some(efforts)
}

fn every_known_effort() -> BTreeSet<String> {
    let mut set: BTreeSet<String> = CODEX_REASONING_LEVELS
        .iter()
        .map(|(e, _)| (*e).to_string())
        .collect();
    set.insert("none".to_string());
    set.insert("minimal".to_string());
    set.insert(PERSISTENT_REASONING_EFFORT.to_string());
    set
}

fn names_new_level(entry: &RawEntry) -> bool {
    entry
        .get("default_reasoning_level")
        .and_then(Value::as_str)
        .is_some_and(is_new_reasoning_level)
        || catalog_entry_efforts(entry)
            .iter()
            .any(|e| is_new_reasoning_level(e))
}

fn is_reserve_projection(entry: &RawEntry) -> bool {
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
                .get("opencodex_reserve_metadata_source")
                .and_then(Value::as_str),
            Some(NATIVE_RESERVE_MODEL | "gpt-5.6-luna")
        )
}

fn requires_exact_reserve_efforts(entry: &RawEntry) -> bool {
    entry.get("slug").and_then(Value::as_str) == Some(NATIVE_RESERVE_MODEL)
        || is_reserve_projection(entry)
}

fn repair_persistent_level(
    entry: &RawEntry,
    supported: &BTreeSet<String>,
    kept: &mut Vec<Value>,
    env: &CatalogEnv,
) {
    if !supported.contains(PERSISTENT_REASONING_EFFORT)
        || entry.get("owned_by").and_then(Value::as_str) == Some(COMBO_NAMESPACE)
    {
        return;
    }
    let slug = trusted_account_bound_slug(entry).or_else(|| {
        if entry.get("opencodex_catalog_kind").is_none() {
            entry
                .get("slug")
                .and_then(Value::as_str)
                .filter(|s| !s.contains('/'))
                .map(str::to_string)
        } else {
            None
        }
    });
    let Some(pin) = slug.as_deref().and_then(|s| persistent_native_pin(s, env)) else {
        return;
    };
    if valid_persistent_model_messages(entry.get("model_messages")).is_none() {
        return;
    }
    let actual = catalog_entry_efforts(entry);
    if actual.iter().any(|e| e == PERSISTENT_REASONING_EFFORT) {
        return;
    }
    let expected: BTreeSet<String> = catalog_entry_efforts(&pin)
        .into_iter()
        .filter(|e| e != PERSISTENT_REASONING_EFFORT)
        .collect();
    if actual.iter().cloned().collect::<BTreeSet<_>>() != expected {
        return;
    }
    if let Some(level) = pin
        .get("supported_reasoning_levels")
        .and_then(Value::as_array)
        .and_then(|arr| {
            arr.iter().find(|l| {
                l.get("effort").and_then(Value::as_str) == Some(PERSISTENT_REASONING_EFFORT)
            })
        })
    {
        kept.push(level.clone());
    }
}

pub fn clamp_entry_to_codex_supported_efforts(
    entry: &mut RawEntry,
    supported: Option<&BTreeSet<String>>,
    version: Option<&str>,
    env: &CatalogEnv,
) {
    let Some(supported) = supported else {
        return;
    };
    let control_plane = is_codex_control_plane_model(entry.get("slug").and_then(Value::as_str));
    if control_plane && !names_new_level(entry) {
        return;
    }
    let known = every_known_effort();
    let usable = |effort: &str| -> bool {
        supported.contains(effort)
            || (control_plane && known.contains(effort))
            || (is_new_reasoning_level(effort) && codex_version_supports_custom_efforts(version))
    };
    if let Some(levels) = entry
        .get("supported_reasoning_levels")
        .and_then(Value::as_array)
        .filter(|a| !a.is_empty())
    {
        let mut kept: Vec<Value> = levels
            .iter()
            .filter(|level| {
                level
                    .get("effort")
                    .and_then(Value::as_str)
                    .is_some_and(|e| usable(e) || UNCLAMPABLE_REASONING_EFFORTS.contains(&e))
            })
            .cloned()
            .collect();
        repair_persistent_level(entry, supported, &mut kept, env);
        let acp_thought = entry.get("opencodex_acp_thought_levels") == Some(&Value::Bool(true));
        if requires_exact_reserve_efforts(entry) || acp_thought {
            let kept_efforts: Vec<String> = kept
                .iter()
                .filter_map(|l| l.get("effort").and_then(Value::as_str).map(str::to_string))
                .collect();
            entry.insert("supported_reasoning_levels".to_string(), Value::Array(kept));
            if kept_efforts.is_empty() {
                entry.remove("default_reasoning_level");
            } else {
                let current_def = entry
                    .get("default_reasoning_level")
                    .and_then(Value::as_str)
                    .map(str::to_string);
                if (!acp_thought || current_def.is_some())
                    && !current_def
                        .as_deref()
                        .is_some_and(|d| kept_efforts.iter().any(|e| e == d))
                {
                    let clamped =
                        clamped_default_effort(current_def.as_deref().unwrap_or(""), &kept_efforts);
                    entry.insert(
                        "default_reasoning_level".to_string(),
                        Value::String(clamped),
                    );
                }
            }
            return;
        }
        let final_levels = if !kept.is_empty() {
            kept
        } else {
            ["low", "medium", "high"]
                .into_iter()
                .map(codex_reasoning_level_object)
                .collect()
        };
        entry.insert(
            "supported_reasoning_levels".to_string(),
            Value::Array(final_levels),
        );
    }
    let surviving = catalog_entry_efforts(entry);
    if let Some(current_def) = entry
        .get("default_reasoning_level")
        .and_then(Value::as_str)
        .map(str::to_string)
        && !usable(&current_def)
    {
        let exempt_and_advertised = UNCLAMPABLE_REASONING_EFFORTS.contains(&current_def.as_str())
            && surviving.iter().any(|e| e == &current_def);
        if !exempt_and_advertised {
            let clamped = clamped_default_effort(&current_def, &surviving);
            entry.insert(
                "default_reasoning_level".to_string(),
                Value::String(clamped),
            );
        }
    }
}

pub fn catalog_effort_compatibility(
    models: &[RawEntry],
    supported: Option<&BTreeSet<String>>,
    version: Option<&str>,
) -> CatalogEffortCompatibility {
    let Some(supported) = supported else {
        return CatalogEffortCompatibility {
            compatible: true,
            unsupported_efforts: Vec::new(),
            affected_models: Vec::new(),
        };
    };
    let mut unsupported = BTreeSet::new();
    let mut affected = Vec::new();
    let accepts = |effort: &str| -> bool {
        !effort.is_empty()
            && (supported.contains(effort)
                || CODEX_PARSER_SENTINEL_EFFORTS.contains(&effort)
                || (effort != PERSISTENT_REASONING_EFFORT
                    && codex_version_supports_custom_efforts(version)))
    };
    for entry in models {
        let mut rejected: Vec<String> = match entry
            .get("supported_reasoning_levels")
            .and_then(Value::as_array)
        {
            Some(listed) => listed
                .iter()
                .map(|l| l.get("effort").and_then(Value::as_str).unwrap_or(""))
                .filter(|e| !accepts(e))
                .map(str::to_string)
                .collect(),
            None => vec![String::new()],
        };
        if let Some(def) = entry.get("default_reasoning_level")
            && !def.is_null()
        {
            let name = def.as_str().unwrap_or("");
            if !accepts(name) {
                rejected.push(name.to_string());
            }
        }
        if rejected.is_empty() {
            continue;
        }
        for e in rejected {
            unsupported.insert(e);
        }
        if let Some(slug) = entry.get("slug").and_then(Value::as_str) {
            affected.push(slug.to_string());
        }
    }
    CatalogEffortCompatibility {
        compatible: unsupported.is_empty(),
        unsupported_efforts: unsupported.into_iter().collect(),
        affected_models: affected,
    }
}

pub fn has_ordinary_native_row(entries: &[RawEntry], env: &CatalogEnv) -> bool {
    let supported = supported_native_openai_slugs(env);
    entries.iter().any(|entry| {
        entry
            .get("slug")
            .and_then(Value::as_str)
            .is_some_and(|slug| {
                !slug.contains('/')
                    && supported.contains(slug)
                    && slug != NATIVE_RESERVE_MODEL
                    && !is_reserve_projection(entry)
                    && entry.get("opencodex_catalog_kind").and_then(Value::as_str)
                        != Some(CODEX_NATIVE_ALIAS_CATALOG_KIND)
                    && entry.get("owned_by").and_then(Value::as_str) != Some(COMBO_NAMESPACE)
            })
    })
}

pub fn clamp_catalog_models_to_observed_codex_support(
    models: &mut Vec<RawEntry>,
    supported: Option<&BTreeSet<String>>,
    version: Option<&str>,
    env: &CatalogEnv,
) -> ObservedCatalogEffortClamp {
    if supported.is_none()
        && (codex_version_supports_custom_efforts(version) || !models.iter().any(names_new_level))
    {
        return ObservedCatalogEffortClamp {
            removed_efforts: Vec::new(),
            affected_models: Vec::new(),
        };
    }
    let fallback_supported = every_known_effort();
    let effective_supported = supported.unwrap_or(&fallback_supported);
    let mut removed = BTreeSet::new();
    let mut affected = Vec::new();
    let mut omitted_row = false;
    let mut index = 0;
    while index < models.len() {
        if supported.is_none() && !names_new_level(&models[index]) {
            index += 1;
            continue;
        }
        let had_ladder = models[index]
            .get("supported_reasoning_levels")
            .and_then(Value::as_array)
            .is_some_and(|a| !a.is_empty());
        let before: BTreeSet<String> = catalog_entry_efforts(&models[index]).into_iter().collect();
        let before_def = models[index]
            .get("default_reasoning_level")
            .and_then(Value::as_str)
            .map(str::to_string);
        clamp_entry_to_codex_supported_efforts(
            &mut models[index],
            Some(effective_supported),
            version,
            env,
        );
        let after: BTreeSet<String> = catalog_entry_efforts(&models[index]).into_iter().collect();
        let after_def = models[index]
            .get("default_reasoning_level")
            .and_then(Value::as_str)
            .map(str::to_string);
        let lost: Vec<String> = before
            .iter()
            .filter(|e| !after.contains(*e))
            .cloned()
            .collect();
        let default_clamped = before_def.is_some() && before_def != after_def;
        let omitted =
            requires_exact_reserve_efforts(&models[index]) && had_ladder && after.is_empty();
        if !lost.is_empty() || default_clamped || omitted {
            removed.extend(lost);
            if default_clamped
                && let Some(bd) = &before_def
                && !UNCLAMPABLE_REASONING_EFFORTS.contains(&bd.as_str())
            {
                removed.insert(bd.clone());
            }
            if let Some(slug) = models[index].get("slug").and_then(Value::as_str) {
                affected.push(slug.to_string());
            }
        }
        omitted_row |= omitted;
        if omitted {
            models.remove(index);
        } else {
            index += 1;
        }
    }
    if (supported.is_some() || omitted_row) && !has_ordinary_native_row(models, env) {
        models.retain(|e| !is_codex_control_plane_model(e.get("slug").and_then(Value::as_str)));
    }
    ObservedCatalogEffortClamp {
        removed_efforts: removed.into_iter().collect(),
        affected_models: affected,
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum EffortRequest {
    #[serde(rename_all = "camelCase")]
    NativeEffortClamp {
        slug: String,
        #[serde(default)]
        effort: Option<String>,
        #[serde(default)]
        env: CatalogEnv,
    },
    #[serde(rename_all = "camelCase")]
    ClampCatalog {
        models: Vec<RawEntry>,
        #[serde(default)]
        observed_catalog_models: Option<Vec<RawEntry>>,
        #[serde(default)]
        supported_efforts: Option<BTreeSet<String>>,
        #[serde(default)]
        version: Option<String>,
        #[serde(default)]
        env: CatalogEnv,
    },
    #[serde(rename_all = "camelCase")]
    CheckCompatibility {
        models: Vec<RawEntry>,
        #[serde(default)]
        observed_catalog_models: Option<Vec<RawEntry>>,
        #[serde(default)]
        supported_efforts: Option<BTreeSet<String>>,
        #[serde(default)]
        version: Option<String>,
    },
}

pub fn handle_effort_request(req: &EffortRequest) -> Result<Value, CatalogError> {
    match req {
        EffortRequest::NativeEffortClamp { slug, effort, env } => {
            Ok(json!({ "clampedEffort": native_effort_clamp(slug, effort.as_deref(), env) }))
        }
        EffortRequest::ClampCatalog {
            models,
            observed_catalog_models,
            supported_efforts,
            version,
            env,
        } => {
            let derived = supported_efforts.clone().or_else(|| {
                supported_codex_reasoning_efforts_from_observed_catalog(
                    observed_catalog_models.as_deref(),
                    version.as_deref(),
                )
            });
            let mut next = models.clone();
            let clamp = clamp_catalog_models_to_observed_codex_support(
                &mut next,
                derived.as_ref(),
                version.as_deref(),
                env,
            );
            Ok(json!({
                "models": next,
                "removedEfforts": clamp.removed_efforts,
                "affectedModels": clamp.affected_models,
            }))
        }
        EffortRequest::CheckCompatibility {
            models,
            observed_catalog_models,
            supported_efforts,
            version,
        } => {
            let derived = supported_efforts.clone().or_else(|| {
                supported_codex_reasoning_efforts_from_observed_catalog(
                    observed_catalog_models.as_deref(),
                    version.as_deref(),
                )
            });
            let result = catalog_effort_compatibility(models, derived.as_ref(), version.as_deref());
            serde_json::to_value(result).map_err(|_| CatalogError::invalid("serialization failed"))
        }
    }
}
