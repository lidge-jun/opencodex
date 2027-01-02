//! Pure subagent roster ranking and exclusion diagnostics from catalog entries.

use std::collections::BTreeSet;

use serde_json::Value;

use super::effort::catalog_entry_efforts;
use super::metadata::{supported_native_openai_slugs, trusted_account_bound_slug};
use super::priority::{MAX_SPAWN_AGENT_MODEL_OVERRIDES, SPAWN_PRIORITY_FIELD};
use super::slug_codec::slugs_equivalent;
use super::types::{
    CatalogEnv, EffectiveSubagentModel, EffectiveSubagentRoster, RawEntry, SpawnAgentSurface,
    SubagentRosterExclusion,
};

fn is_eligible_v2_subagent_entry(entry: &RawEntry) -> bool {
    entry.get("multi_agent_version").and_then(Value::as_str) != Some("disabled")
}

fn entry_f64_field(entry: &RawEntry, key: &str) -> Option<f64> {
    entry
        .get(key)
        .and_then(Value::as_f64)
        .filter(|f| f.is_finite())
}

pub fn spawnable_catalog_entries(
    entries: &[RawEntry],
    surface: SpawnAgentSurface,
) -> Vec<(usize, &RawEntry)> {
    let mut indexed: Vec<(usize, &RawEntry)> = entries
        .iter()
        .enumerate()
        .filter(|(_, e)| e.get("slug").and_then(Value::as_str).is_some())
        .filter(|(_, e)| e.get("visibility").and_then(Value::as_str) == Some("list"))
        .filter(|(_, e)| surface != SpawnAgentSurface::V2 || is_eligible_v2_subagent_entry(e))
        .collect();
    indexed.sort_by(|(li, le), (ri, re)| {
        let lp = entry_f64_field(le, SPAWN_PRIORITY_FIELD)
            .or_else(|| entry_f64_field(le, "priority"))
            .unwrap_or(f64::MAX);
        let rp = entry_f64_field(re, SPAWN_PRIORITY_FIELD)
            .or_else(|| entry_f64_field(re, "priority"))
            .unwrap_or(f64::MAX);
        lp.total_cmp(&rp).then_with(|| li.cmp(ri))
    });
    indexed
}

fn configured_subagent_model_matches(
    configured: &str,
    entry: &RawEntry,
    supported: &BTreeSet<String>,
) -> bool {
    let Some(slug) = entry.get("slug").and_then(Value::as_str) else {
        return false;
    };
    if slugs_equivalent(configured, slug) {
        return true;
    }
    if !configured.contains('/')
        && let Some(native_slug) = trusted_account_bound_slug(entry)
    {
        return supported.contains(&native_slug) && slugs_equivalent(configured, &native_slug);
    }
    false
}

pub fn effective_subagent_roster(
    configured_models: &[String],
    surface: SpawnAgentSurface,
    entries: &[RawEntry],
    env: &CatalogEnv,
) -> EffectiveSubagentRoster {
    let mut configured: Vec<String> = Vec::new();
    for m in configured_models {
        if !m.trim().is_empty() && !configured.iter().any(|prev| slugs_equivalent(prev, m)) {
            configured.push(m.clone());
        }
    }
    let supported = supported_native_openai_slugs(env);
    let ordered: Vec<(usize, &RawEntry)> = spawnable_catalog_entries(entries, surface)
        .into_iter()
        .take(MAX_SPAWN_AGENT_MODEL_OVERRIDES)
        .collect();
    let ordered_indices: BTreeSet<usize> = ordered.iter().map(|(i, _)| *i).collect();
    let to_model = |entry: &RawEntry| EffectiveSubagentModel {
        model: entry
            .get("slug")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        efforts: catalog_entry_efforts(entry),
    };
    let candidates = ordered.iter().map(|(_, e)| to_model(e)).collect();
    let advertised = ordered
        .iter()
        .filter(|(_, e)| {
            configured
                .iter()
                .any(|m| configured_subagent_model_matches(m, e, &supported))
        })
        .map(|(_, e)| to_model(e))
        .collect();
    let mut excluded = Vec::new();
    for model in &configured {
        let matching: Vec<(usize, &RawEntry)> = entries
            .iter()
            .enumerate()
            .filter(|(_, e)| configured_subagent_model_matches(model, e, &supported))
            .collect();
        if matching.iter().any(|(i, _)| ordered_indices.contains(i)) {
            continue;
        }
        if matching.is_empty() {
            excluded.push(SubagentRosterExclusion {
                configured: model.clone(),
                reason: "missing_catalog_entry".to_string(),
                catalog_model: None,
            });
            continue;
        }
        if let Some((_, vis_compat)) = matching.iter().find(|(_, e)| {
            e.get("visibility").and_then(Value::as_str) == Some("list")
                && (surface != SpawnAgentSurface::V2 || is_eligible_v2_subagent_entry(e))
        }) {
            excluded.push(SubagentRosterExclusion {
                configured: model.clone(),
                reason: "outside_display_limit".to_string(),
                catalog_model: vis_compat
                    .get("slug")
                    .and_then(Value::as_str)
                    .map(str::to_string),
            });
            continue;
        }
        if let Some((_, vis)) = matching
            .iter()
            .find(|(_, e)| e.get("visibility").and_then(Value::as_str) == Some("list"))
        {
            excluded.push(SubagentRosterExclusion {
                configured: model.clone(),
                reason: "surface_incompatible".to_string(),
                catalog_model: vis.get("slug").and_then(Value::as_str).map(str::to_string),
            });
            continue;
        }
        let hidden = entries
            .iter()
            .find(|e| e.get("slug").and_then(Value::as_str) == Some(model.as_str()))
            .or_else(|| {
                entries.iter().find(|e| {
                    e.get("slug")
                        .and_then(Value::as_str)
                        .is_some_and(|s| slugs_equivalent(model, s))
                })
            })
            .unwrap_or(matching[0].1);
        excluded.push(SubagentRosterExclusion {
            configured: model.clone(),
            reason: "picker_hidden".to_string(),
            catalog_model: hidden
                .get("slug")
                .and_then(Value::as_str)
                .map(str::to_string),
        });
    }
    EffectiveSubagentRoster {
        candidates,
        advertised,
        excluded,
    }
}
