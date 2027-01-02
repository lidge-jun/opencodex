//! Native row upgrade/backfill, retained routed row filtering, and finalization for catalog merge.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Number, Value};

use super::derive::{
    StrictFieldOptions, derive_entry, ensure_strict_catalog_fields, finish_upstream_native_entry,
    has_ocx_combo_authorship, is_exact_combo_catalog_entry, is_native_alias_catalog_entry,
    is_ocx_authored_routed_entry, is_reserve_catalog_projection,
    reapply_retained_combo_description,
};
use super::effort::{
    clamped_default_effort, codex_reasoning_level_object, ensure_ultra_reasoning_level,
    is_gpt56_native_slug,
};
use super::metadata::{
    CODEX_CUSTOM_MODEL_CATALOG_KIND, COMBO_NAMESPACE, NATIVE_RESERVE_MODEL,
    apply_native_openai_context_override, is_unsupported_openai_native_slug,
    should_upgrade_to_upstream_entry, trusted_account_bound_slug, upstream_native_entry,
};
use super::priority::{
    ModelPickerRankLookup, PICKER_ORDER_PRIORITY_BASE, SPAWN_PRIORITY_FIELD, apply_native_priority,
    normalize_model_picker_order, retained_native_source_priorities, routed_natural_priority,
};
use super::slug_codec::slug_equivalence_key;
use super::tiers::{
    apply_native_ultra_fast_tier, clear_combo_service_tiers, normalize_service_tiers,
};
use super::types::{
    NativePrioritySource, ObservedCatalogMergeInput, RawEntry, UnsupportedNativePolicy,
};

pub fn native_ultra_fast_tier_enabled(
    entry: &RawEntry,
    enabled: bool,
    observed: &BTreeMap<String, Vec<String>>,
) -> bool {
    let Some(model) = trusted_account_bound_slug(entry) else {
        return enabled;
    };
    if !enabled {
        return false;
    }
    let Some(selector) = entry
        .get("slug")
        .and_then(Value::as_str)
        .and_then(|s| s.split_once('/').map(|(sel, _)| sel))
    else {
        return enabled;
    };
    observed
        .get(selector)
        .is_none_or(|models| models.iter().any(|m| m == &model))
}

pub fn merge_native_rows(
    input: &ObservedCatalogMergeInput,
    catalog_for_merge: &[RawEntry],
    rank: &BTreeMap<String, usize>,
    fresh_bare_combo_aliases: &BTreeSet<String>,
) -> (Vec<RawEntry>, BTreeMap<String, RawEntry>) {
    let native_source = NativePrioritySource {
        baseline: input.baseline.clone(),
        retained_by_slug: retained_native_source_priorities(catalog_for_merge),
    };
    let native_source_entries: Vec<RawEntry> = if input.include_native_openai {
        catalog_for_merge
            .iter()
            .filter(|m| {
                m.get("slug").and_then(Value::as_str).is_some_and(|slug| {
                    !slug.contains('/')
                        && m.get("owned_by").and_then(Value::as_str) != Some(COMBO_NAMESPACE)
                        && (input.policy.unsupported_native_entries
                            == UnsupportedNativePolicy::Preserve
                            || input.policy.native_backfill_slugs.iter().any(|s| s == slug)
                            || !is_unsupported_openai_native_slug(slug, &input.env))
                })
            })
            .map(|m| {
                let slug = m.get("slug").and_then(Value::as_str).unwrap_or("");
                if should_upgrade_to_upstream_entry(m, &input.env)
                    && let Some(upstream) = upstream_native_entry(slug, &input.env)
                {
                    let mut finished = finish_upstream_native_entry(
                        upstream,
                        9,
                        input.openai_context_cap.as_ref(),
                        &input.env,
                    );
                    apply_native_priority(
                        &mut finished,
                        slug,
                        rank,
                        input.featured.len(),
                        Some(&native_source),
                        &input.env,
                    );
                    return finished;
                }
                let mut preserved = m.clone();
                apply_native_priority(
                    &mut preserved,
                    slug,
                    rank,
                    input.featured.len(),
                    Some(&native_source),
                    &input.env,
                );
                normalize_service_tiers(&mut preserved);
                preserved.remove(SPAWN_PRIORITY_FIELD);
                if !is_gpt56_native_slug(slug, &input.env) && slug != NATIVE_RESERVE_MODEL {
                    ensure_ultra_reasoning_level(&mut preserved);
                }
                preserved
            })
            .collect()
    } else {
        Vec::new()
    };
    let mut native: Vec<RawEntry> = native_source_entries
        .iter()
        .filter(|e| {
            e.get("slug").and_then(Value::as_str).is_none_or(|s| {
                !fresh_bare_combo_aliases.contains(s)
                    && !input.suppressed_bare_native_slugs.contains(s)
            })
        })
        .cloned()
        .collect();
    let mut native_slugs: BTreeSet<String> = native
        .iter()
        .filter_map(|m| m.get("slug").and_then(Value::as_str).map(str::to_string))
        .collect();
    if input.include_native_openai {
        for slug in &input.policy.native_backfill_slugs {
            if native_slugs.contains(slug)
                || fresh_bare_combo_aliases.contains(slug)
                || input.suppressed_bare_native_slugs.contains(slug)
            {
                continue;
            }
            native_slugs.insert(slug.clone());
            let mut entry = derive_entry(
                input.template.as_ref(),
                slug,
                "OpenAI native model (Codex OAuth passthrough).",
                9,
                None,
                &BTreeSet::new(),
                input.openai_context_cap.as_ref(),
                None,
                input.ultra_fast_tier,
                &input.env,
            );
            apply_native_priority(
                &mut entry,
                slug,
                rank,
                input.featured.len(),
                Some(&native_source),
                &input.env,
            );
            native.push(entry);
        }
    }
    let mut by_slug = BTreeMap::new();
    for entry in native_source_entries.iter().chain(native.iter()) {
        if let Some(slug) = entry.get("slug").and_then(Value::as_str) {
            by_slug.insert(slug.to_string(), entry.clone());
        }
    }
    (native, by_slug)
}

pub fn collect_preserved_routed(
    input: &ObservedCatalogMergeInput,
    catalog_for_merge: &[RawEntry],
    fresh_equiv_keys: &BTreeSet<String>,
    legacy_custom_keys: &BTreeSet<String>,
) -> Vec<RawEntry> {
    let mut preserved: Vec<RawEntry> = catalog_for_merge
        .iter()
        .filter(|m| {
            let Some(slug) = m.get("slug").and_then(Value::as_str) else {
                return false;
            };
            (slug.contains('/') || is_native_alias_catalog_entry(m))
                && trusted_account_bound_slug(m).is_none()
        })
        .filter(|entry| {
            let slug = entry.get("slug").and_then(Value::as_str).unwrap_or("");
            if fresh_equiv_keys.contains(&slug_equivalence_key(slug)) {
                return false;
            }
            if is_native_alias_catalog_entry(entry) {
                return input.exact_combo_slugs.contains(slug);
            }
            if entry.get("opencodex_catalog_kind").and_then(Value::as_str)
                == Some(CODEX_CUSTOM_MODEL_CATALOG_KIND)
            {
                return false;
            }
            if !entry.contains_key("opencodex_catalog_kind")
                && entry.get("owned_by").and_then(Value::as_str) != Some(COMBO_NAMESPACE)
                && is_ocx_authored_routed_entry(entry)
                && legacy_custom_keys.contains(&slug_equivalence_key(slug))
            {
                return false;
            }
            let provider = slug.split_once('/').map_or("", |(p, _)| p);
            if input.gathered_provider_names.contains(provider) {
                input.degraded_provider_names.contains(provider)
            } else {
                !is_ocx_authored_routed_entry(entry)
            }
        })
        .cloned()
        .collect();
    let picker_order = normalize_model_picker_order(&input.model_picker_order);
    let full_picker = picker_order.iter().any(|s| !s.contains('/'));
    let rank_of = ModelPickerRankLookup::new(&picker_order);
    let featured_rank_of = ModelPickerRankLookup::new(&input.featured);
    let stride = input.account_selectors.len().max(1) as i64;
    for entry in &mut preserved {
        if is_native_alias_catalog_entry(entry) {
            clear_combo_service_tiers(entry);
        }
        if let Some(natural) = entry.get(SPAWN_PRIORITY_FIELD).and_then(Value::as_i64) {
            entry.insert("priority".to_string(), Value::Number(Number::from(natural)));
            entry.remove(SPAWN_PRIORITY_FIELD);
        }
        let slug = entry
            .get("slug")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if let Some(descs) = &input.combo_descriptions
            && input.exact_combo_slugs.contains(&slug)
            && (is_native_alias_catalog_entry(entry)
                || (entry.get("owned_by").and_then(Value::as_str) == Some(COMBO_NAMESPACE)
                    && has_ocx_combo_authorship(entry)))
        {
            reapply_retained_combo_description(entry, descs.get(&slug).map(String::as_str));
        }
        if !is_ocx_authored_routed_entry(entry) {
            continue;
        }
        entry.insert("comp_hash".to_string(), Value::Null);
        if is_native_alias_catalog_entry(entry) {
            continue;
        }
        let featured_rank = featured_rank_of.get(&slug);
        let next_prio = match featured_rank {
            Some(fr) => (fr as i64) * stride,
            None => {
                (if !input.account_selectors.is_empty() {
                    1_000
                } else {
                    0
                }) + routed_natural_priority(input.featured.len())
            }
        };
        entry.insert(
            "priority".to_string(),
            Value::Number(Number::from(next_prio)),
        );
        if featured_rank.is_none()
            && !full_picker
            && let Some(pi) = rank_of.get(&slug)
        {
            entry.insert(
                SPAWN_PRIORITY_FIELD.to_string(),
                Value::Number(Number::from(next_prio)),
            );
            entry.insert(
                "priority".to_string(),
                Value::Number(Number::from(
                    PICKER_ORDER_PRIORITY_BASE + (pi as i64) * stride,
                )),
            );
        }
    }
    preserved
}

pub fn finalize_merged_entry(
    mut m: RawEntry,
    is_fresh_custom: bool,
    is_routed: bool,
    input: &ObservedCatalogMergeInput,
) -> RawEntry {
    let reserve_proj = is_reserve_catalog_projection(&m);
    if !reserve_proj {
        normalize_service_tiers(&mut m);
        if !is_native_alias_catalog_entry(&m) {
            apply_native_openai_context_override(
                &mut m,
                input.openai_context_cap.as_ref(),
                &input.env,
            );
        }
    }
    let exact_combo = is_exact_combo_catalog_entry(&m, &input.exact_combo_slugs);
    let native_src = m
        .get("slug")
        .and_then(Value::as_str)
        .and_then(|s| s.strip_prefix("openai/"))
        .and_then(|s| upstream_native_entry(s, &input.env));
    let preserve_access = is_fresh_custom
        && m.get("owned_by").and_then(Value::as_str) != Some(COMBO_NAMESPACE)
        && native_src.as_ref().is_some_and(|src| {
            src.contains_key("available_access_programs")
                && m.get("available_access_programs") == src.get("available_access_programs")
        });
    if !reserve_proj {
        ensure_strict_catalog_fields(
            &mut m,
            StrictFieldOptions {
                preserve_exact_input_modalities: exact_combo,
                is_routed,
                preserve_native_access_programs: preserve_access,
            },
        );
    }
    let slug = m
        .get("slug")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if !is_fresh_custom
        && !exact_combo
        && !reserve_proj
        && m.get("opencodex_acp_thought_levels") != Some(&Value::Bool(true))
        && !slug.starts_with("opencode-go/")
    {
        if let Some(levels) = m
            .get_mut("supported_reasoning_levels")
            .and_then(Value::as_array_mut)
            && !levels.is_empty()
            && !input.suppressed_synthetic_max_slugs.contains(&slug)
            && !levels
                .iter()
                .any(|l| l.get("effort").and_then(Value::as_str) == Some("max"))
        {
            levels.push(codex_reasoning_level_object("max"));
        }
        let level_names: Vec<String> = m
            .get("supported_reasoning_levels")
            .and_then(Value::as_array)
            .map(|levels| {
                levels
                    .iter()
                    .filter_map(|l| l.get("effort").and_then(Value::as_str).map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        if input.suppressed_synthetic_max_slugs.contains(&slug)
            && let Some(def) = m
                .get("default_reasoning_level")
                .and_then(Value::as_str)
                .map(str::to_string)
            && !level_names.iter().any(|e| e == &def)
        {
            let clamped = clamped_default_effort(&def, &level_names);
            m.insert(
                "default_reasoning_level".to_string(),
                Value::String(clamped),
            );
        }
    }
    if !reserve_proj
        && !exact_combo
        && m.get("owned_by").and_then(Value::as_str) != Some(COMBO_NAMESPACE)
        && !is_native_alias_catalog_entry(&m)
    {
        let uf_on = native_ultra_fast_tier_enabled(
            &m,
            input.ultra_fast_tier,
            &input.observed_ultra_fast_models_by_selector,
        );
        apply_native_ultra_fast_tier(&mut m, uf_on);
    }
    if input.ws_enabled {
        m.insert("supports_websockets".to_string(), Value::Bool(true));
    } else {
        m.remove("supports_websockets");
        m.remove("prefer_websockets");
    }
    m
}
