//! Deterministic observed-state catalog merge (sync and convergence core).

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Value, json};

use super::build::clone_for_selector;
use super::derive::{
    has_ocx_combo_authorship, is_exact_combo_catalog_entry, is_native_alias_catalog_entry,
    is_ocx_authored_routed_entry, is_reserve_catalog_projection,
};
use super::merge_native::{collect_preserved_routed, finalize_merged_entry, merge_native_rows};
use super::metadata::{
    CODEX_ACCOUNT_BOUND_CATALOG_KIND, CODEX_CUSTOM_MODEL_CATALOG_KIND,
    CODEX_PROVIDER_MODEL_CATALOG_KIND, COMBO_NAMESPACE, is_codex_control_plane_model,
    is_unsupported_openai_native_slug, supported_native_openai_slugs, trusted_account_bound_slug,
};
use super::multi_agent::{apply_multi_agent_mode, with_codex_control_plane_rows};
use super::priority::{apply_full_model_picker_order, apply_routed_model_picker_preset};
use super::slug_codec::{routed_slug, slug_equivalence_key};
use super::tiers::apply_configured_ultra_fast;
use super::types::{ObservedCatalogMergeInput, RawEntry, UnsupportedNativePolicy};
use super::visibility::{apply_native_visibility, is_routed_model_compatibility_excluded};

fn recoverable_native_slug(entry: &RawEntry, supported: &BTreeSet<String>) -> Option<String> {
    let slug = entry.get("slug").and_then(Value::as_str)?;
    (supported.contains(slug)
        && !is_native_alias_catalog_entry(entry)
        && entry.get("owned_by").and_then(Value::as_str) != Some(COMBO_NAMESPACE))
    .then(|| slug.to_string())
}

fn restore_native_display_name(mut entry: RawEntry, supported: &BTreeSet<String>) -> RawEntry {
    if let Some(saved) = entry.remove("opencodex_native_display_name")
        && let Some(label) = saved.as_object()
        && recoverable_native_slug(&entry, supported).as_deref()
            == label.get("slug").and_then(Value::as_str)
        && let Some(orig) = label.get("original").and_then(Value::as_str)
        && entry.get("display_name") == label.get("applied")
    {
        entry.insert("display_name".to_string(), Value::String(orig.to_string()));
    }
    entry
}

struct MergeIndexes {
    disabled_keys: BTreeSet<String>,
    legacy_custom_keys: BTreeSet<String>,
    selected_keys_by_provider: BTreeMap<String, BTreeSet<String>>,
    fresh_account_keys: BTreeSet<String>,
}

impl MergeIndexes {
    fn new(input: &ObservedCatalogMergeInput, account_bound: &[RawEntry]) -> Self {
        Self {
            disabled_keys: input
                .disabled_models
                .iter()
                .map(|s| slug_equivalence_key(s))
                .collect(),
            legacy_custom_keys: input
                .legacy_custom_model_slugs
                .iter()
                .map(|s| slug_equivalence_key(s))
                .collect(),
            selected_keys_by_provider: input
                .selected_models_by_provider
                .iter()
                .map(|(prov, models)| {
                    (
                        prov.clone(),
                        models
                            .iter()
                            .map(|m| slug_equivalence_key(&routed_slug(prov, m)))
                            .collect(),
                    )
                })
                .collect(),
            fresh_account_keys: account_bound
                .iter()
                .filter_map(|e| {
                    e.get("slug")
                        .and_then(Value::as_str)
                        .map(slug_equivalence_key)
                })
                .collect(),
        }
    }

    fn would_survive_unreplaced(
        &self,
        entry: &RawEntry,
        input: &ObservedCatalogMergeInput,
    ) -> bool {
        if entry.get("owned_by").and_then(Value::as_str) == Some(COMBO_NAMESPACE)
            || trusted_account_bound_slug(entry).is_some()
            || entry.get("opencodex_catalog_kind").and_then(Value::as_str)
                == Some(CODEX_CUSTOM_MODEL_CATALOG_KIND)
            || is_ocx_authored_routed_entry(entry)
        {
            return false;
        }
        let Some(slug) = entry.get("slug").and_then(Value::as_str) else {
            return false;
        };
        if !slug.contains('/') {
            if !input.include_native_openai
                || input.policy.native_backfill_slugs.iter().any(|s| s == slug)
            {
                return false;
            }
            return input.policy.unsupported_native_entries == UnsupportedNativePolicy::Preserve
                || !is_unsupported_openai_native_slug(slug, &input.env);
        }
        if is_routed_model_compatibility_excluded(slug)
            || (!input.has_physical_combo_provider
                && slug.starts_with(&format!("{COMBO_NAMESPACE}/")))
        {
            return false;
        }
        let key = slug_equivalence_key(slug);
        if self.fresh_account_keys.contains(&key) || self.disabled_keys.contains(&key) {
            return false;
        }
        let provider = slug.split_once('/').map_or("", |(p, _)| p);
        if input.pending_provider_names.contains(provider) {
            return false;
        }
        if self
            .selected_keys_by_provider
            .get(provider)
            .is_some_and(|sel| !sel.contains(&key))
        {
            return false;
        }
        !input.gathered_provider_names.contains(provider)
            || input.degraded_provider_names.contains(provider)
    }
}

pub fn merge_catalog_entries_from_observed_state(
    input: &ObservedCatalogMergeInput,
) -> Vec<RawEntry> {
    let supported = supported_native_openai_slugs(&input.env);
    let detached_catalog: Vec<RawEntry> = input
        .catalog_models
        .iter()
        .filter(|e| !is_codex_control_plane_model(e.get("slug").and_then(Value::as_str)))
        .cloned()
        .map(|e| restore_native_display_name(e, &supported))
        .collect();
    let detached_baseline: Vec<RawEntry> = input
        .baseline_catalog_models
        .iter()
        .filter(|e| !is_codex_control_plane_model(e.get("slug").and_then(Value::as_str)))
        .cloned()
        .map(|e| restore_native_display_name(e, &supported))
        .collect();
    let detached_routed: Vec<(RawEntry, bool)> = input
        .routed_entries
        .iter()
        .filter(|e| !is_codex_control_plane_model(e.get("slug").and_then(Value::as_str)))
        .map(|e| {
            let is_custom = e.get("opencodex_catalog_kind").and_then(Value::as_str)
                == Some(CODEX_CUSTOM_MODEL_CATALOG_KIND);
            (e.clone(), is_custom)
        })
        .collect();
    let detached_account_bound = input.account_bound_entries.clone();
    let idx = MergeIndexes::new(input, &detached_account_bound);

    let restorable_keys: BTreeSet<String> = detached_baseline
        .iter()
        .filter(|e| idx.would_survive_unreplaced(e, input))
        .filter_map(|e| {
            e.get("slug")
                .and_then(Value::as_str)
                .map(slug_equivalence_key)
        })
        .collect();
    let unrestorable_keys: BTreeSet<String> = detached_catalog
        .iter()
        .filter(|e| idx.would_survive_unreplaced(e, input))
        .filter_map(|e| {
            e.get("slug")
                .and_then(Value::as_str)
                .map(slug_equivalence_key)
        })
        .filter(|k| !restorable_keys.contains(k))
        .collect();

    let mut admitted_routed: Vec<(RawEntry, bool, bool, bool)> = detached_routed
        .into_iter()
        .filter(|(e, _)| {
            !is_exact_combo_catalog_entry(e, &input.exact_combo_slugs)
                || e.get("input_modalities")
                    .and_then(Value::as_array)
                    .is_some_and(|a| !a.is_empty())
        })
        .filter(|(e, _)| {
            !is_exact_combo_catalog_entry(e, &input.exact_combo_slugs)
                || !unrestorable_keys.contains(&slug_equivalence_key(
                    e.get("slug").and_then(Value::as_str).unwrap_or(""),
                ))
        })
        .map(|(mut e, is_custom)| {
            if let Some(slug) = e.get("slug").and_then(Value::as_str)
                && !slug.is_empty()
                && !e.contains_key("opencodex_catalog_kind")
                && e.get("owned_by").and_then(Value::as_str) != Some(COMBO_NAMESPACE)
                && is_ocx_authored_routed_entry(&e)
                && idx.legacy_custom_keys.contains(&slug_equivalence_key(slug))
            {
                e.insert(
                    "opencodex_catalog_kind".to_string(),
                    Value::String(CODEX_PROVIDER_MODEL_CATALOG_KIND.to_string()),
                );
            }
            let is_exact = is_exact_combo_catalog_entry(&e, &input.exact_combo_slugs)
                && has_ocx_combo_authorship(&e);
            (e, is_custom, is_exact, false)
        })
        .collect();

    let rank: BTreeMap<String, usize> = input
        .featured
        .iter()
        .enumerate()
        .map(|(i, s)| (s.clone(), i))
        .collect();
    let fresh_equiv_keys: BTreeSet<String> = admitted_routed
        .iter()
        .filter_map(|(e, _, _, _)| {
            e.get("slug")
                .and_then(Value::as_str)
                .map(slug_equivalence_key)
        })
        .collect();
    let fresh_bare_combo_aliases: BTreeSet<String> = admitted_routed
        .iter()
        .filter_map(|(e, _, _, _)| {
            let s = e.get("slug").and_then(Value::as_str)?;
            (!s.contains('/') && e.get("owned_by").and_then(Value::as_str) == Some(COMBO_NAMESPACE))
                .then(|| s.to_string())
        })
        .collect();
    let stale_combo_keys: BTreeSet<String> = detached_catalog
        .iter()
        .filter_map(|e| {
            let s = e.get("slug").and_then(Value::as_str)?;
            let key = slug_equivalence_key(s);
            (e.get("owned_by").and_then(Value::as_str) == Some(COMBO_NAMESPACE)
                && !fresh_equiv_keys.contains(&key))
            .then_some(key)
        })
        .collect();
    let current_non_combo_keys: BTreeSet<String> = detached_catalog
        .iter()
        .filter_map(|e| {
            (e.get("owned_by").and_then(Value::as_str) != Some(COMBO_NAMESPACE))
                .then(|| {
                    e.get("slug")
                        .and_then(Value::as_str)
                        .map(slug_equivalence_key)
                })
                .flatten()
        })
        .collect();
    let mut catalog_for_merge = detached_catalog.clone();
    catalog_for_merge.extend(
        detached_baseline
            .iter()
            .filter(|e| {
                e.get("slug").and_then(Value::as_str).is_some_and(|slug| {
                    !slug.is_empty()
                        && e.get("owned_by").and_then(Value::as_str) != Some(COMBO_NAMESPACE)
                        && stale_combo_keys.contains(&slug_equivalence_key(slug))
                        && !current_non_combo_keys.contains(&slug_equivalence_key(slug))
                })
            })
            .cloned(),
    );

    let (native, native_source_by_slug) =
        merge_native_rows(input, &catalog_for_merge, &rank, &fresh_bare_combo_aliases);
    let aligned_account_bound: Vec<RawEntry> = detached_account_bound
        .into_iter()
        .map(|entry| {
            if is_reserve_catalog_projection(&entry) {
                return entry;
            }
            let Some(native_slug) = trusted_account_bound_slug(&entry) else {
                return entry;
            };
            let Some(source) = native_source_by_slug.get(&native_slug) else {
                return entry;
            };
            let Some(slug) = entry.get("slug").and_then(Value::as_str) else {
                return entry;
            };
            let mut aligned = clone_for_selector(source, slug);
            if let Some(dn) = entry.get("display_name").cloned() {
                aligned.insert("display_name".to_string(), dn);
            }
            if let Some(p) = entry.get("priority").cloned() {
                aligned.insert("priority".to_string(), p);
            }
            aligned.insert("visibility".to_string(), Value::String("list".to_string()));
            aligned.insert(
                "opencodex_catalog_kind".to_string(),
                Value::String(CODEX_ACCOUNT_BOUND_CATALOG_KIND.to_string()),
            );
            aligned
        })
        .collect();

    let fresh_slugs: BTreeSet<String> = admitted_routed
        .iter()
        .filter_map(|(e, _, _, _)| e.get("slug").and_then(Value::as_str).map(str::to_string))
        .collect();
    let preserved_routed = collect_preserved_routed(
        input,
        &catalog_for_merge,
        &fresh_equiv_keys,
        &idx.legacy_custom_keys,
    );
    admitted_routed.extend(
        preserved_routed
            .into_iter()
            .map(|e| (e, false, false, true)),
    );
    let account_bound_slugs: BTreeSet<String> = aligned_account_bound
        .iter()
        .filter_map(|e| e.get("slug").and_then(Value::as_str).map(str::to_string))
        .collect();

    let mut final_routed: Vec<(RawEntry, bool, bool)> = admitted_routed
        .into_iter()
        .filter(|(entry, _, is_fresh_exact, _)| {
            let slug = entry.get("slug").and_then(Value::as_str).unwrap_or("");
            if slug.contains('/') {
                if idx.disabled_keys.contains(&slug_equivalence_key(slug)) {
                    return false;
                }
                if !*is_fresh_exact {
                    let prov = slug.split_once('/').map_or("", |(p, _)| p);
                    if input.pending_provider_names.contains(prov) {
                        return false;
                    }
                    if idx
                        .selected_keys_by_provider
                        .get(prov)
                        .is_some_and(|sel| !sel.contains(&slug_equivalence_key(slug)))
                    {
                        return false;
                    }
                }
            }
            let retained_alias =
                is_native_alias_catalog_entry(entry) && input.exact_combo_slugs.contains(slug);
            if !input.has_physical_combo_provider {
                let combo_owned = slug.starts_with(&format!("{COMBO_NAMESPACE}/"))
                    || entry.get("owned_by").and_then(Value::as_str) == Some(COMBO_NAMESPACE);
                if combo_owned && !fresh_slugs.contains(slug) && !retained_alias {
                    return false;
                }
            }
            if !retained_alias
                && is_exact_combo_catalog_entry(entry, &input.exact_combo_slugs)
                && entry
                    .get("input_modalities")
                    .and_then(Value::as_array)
                    .is_none_or(Vec::is_empty)
            {
                return false;
            }
            !is_routed_model_compatibility_excluded(slug) && !account_bound_slugs.contains(slug)
        })
        .map(|(e, is_custom, _, is_persisted)| (e, is_custom, is_persisted))
        .collect();

    let mut operator_rows: BTreeMap<String, Option<RawEntry>> = BTreeMap::new();
    for entry in &detached_catalog {
        let Some(slug) = entry.get("slug").and_then(Value::as_str) else {
            continue;
        };
        if operator_rows.contains_key(slug) {
            continue;
        }
        let val = (trusted_account_bound_slug(entry).is_none()
            && !is_native_alias_catalog_entry(entry)
            && entry.get("owned_by").and_then(Value::as_str) != Some(COMBO_NAMESPACE))
        .then(|| entry.clone());
        operator_rows.insert(slug.to_string(), val);
    }
    for (entry, _, is_persisted) in &mut final_routed {
        let slug = entry
            .get("slug")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if slug.contains('/')
            && !is_native_alias_catalog_entry(entry)
            && !is_exact_combo_catalog_entry(entry, &input.exact_combo_slugs)
            && trusted_account_bound_slug(entry).is_none()
        {
            apply_configured_ultra_fast(
                entry,
                operator_rows.get(&slug).and_then(Option::as_ref),
                input.configured_ultra_fast_slugs.contains(&slug),
                input.ultra_fast_tier,
            );
        }
        if *is_persisted {
            let excluded = is_native_alias_catalog_entry(entry)
                || is_exact_combo_catalog_entry(entry, &input.exact_combo_slugs);
            if excluded || input.retained_flex_policy_by_slug.get(&slug) == Some(&false) {
                if let Some(tiers) = entry.get_mut("service_tiers").and_then(Value::as_array_mut) {
                    tiers.retain(|t| t.get("id").and_then(Value::as_str) != Some("flex"));
                }
                if let Some(speeds) = entry
                    .get_mut("additional_speed_tiers")
                    .and_then(Value::as_array_mut)
                {
                    speeds.retain(|t| t.as_str() != Some("flex"));
                }
                for field in ["service_tier", "default_service_tier"] {
                    if entry.get(field).and_then(Value::as_str) == Some("flex") {
                        entry.remove(field);
                    }
                }
            }
        }
    }

    let mut observed_native_slugs: BTreeSet<String> = aligned_account_bound
        .iter()
        .filter_map(trusted_account_bound_slug)
        .collect();
    observed_native_slugs.extend(input.policy.native_backfill_slugs.iter().cloned());
    let has_account_bound = !aligned_account_bound.is_empty();
    let mut merged_entries: Vec<RawEntry> = native
        .into_iter()
        .map(|m| (m, false, false))
        .chain(final_routed.into_iter().map(|(m, is_c, _)| (m, is_c, true)))
        .chain(aligned_account_bound.into_iter().map(|m| (m, false, false)))
        .map(|(m, is_custom, is_routed)| finalize_merged_entry(m, is_custom, is_routed, input))
        .collect();

    apply_native_visibility(
        &mut merged_entries,
        &input.disabled_models,
        has_account_bound,
        &observed_native_slugs,
        &input.env,
    );
    let mut source_rows = Vec::new();
    source_rows.extend(input.catalog_models.iter().cloned());
    source_rows.extend(input.baseline_catalog_models.iter().cloned());
    source_rows.extend(input.routed_entries.iter().cloned());
    let mut versioned = with_codex_control_plane_rows(
        merged_entries,
        &source_rows,
        input.include_native_openai,
        input.ws_enabled,
        &input.env,
    );
    apply_multi_agent_mode(
        &mut versioned,
        input.multi_agent_mode,
        input.multi_agent_v2_enabled,
        input.keep_native_chat_gpt_on_v1,
        input.native_multi_agent_defaults.as_ref(),
        &input.multi_agent_mode_by_model,
        &input.env,
    );
    if !apply_routed_model_picker_preset(
        &mut versioned,
        &input.model_picker_order,
        input.model_picker_order_mode,
    ) {
        apply_full_model_picker_order(&mut versioned, &input.model_picker_order);
    }
    for entry in &mut versioned {
        entry.remove("opencodex_native_display_name");
        if let Some(slug) = recoverable_native_slug(entry, &supported)
            && let Some(label) = input
                .native_display_names
                .get(&slug)
                .map(|s| s.trim())
                .filter(|s| !s.is_empty())
            && entry.get("display_name").and_then(Value::as_str) != Some(label)
        {
            let original = entry.get("display_name").cloned().unwrap_or(Value::Null);
            entry.insert(
                "opencodex_native_display_name".to_string(),
                json!({ "slug": slug, "original": original, "applied": label }),
            );
            entry.insert("display_name".to_string(), Value::String(label.to_string()));
        }
    }
    versioned
}
