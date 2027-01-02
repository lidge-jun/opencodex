//! Pure catalog entry construction from observed state and ABI dispatch handlers.

use std::collections::{BTreeMap, BTreeSet};

use serde_json::{Number, Value, json};

use super::derive::{
    ROUTED_DESCRIPTION_PREFIX, account_bound_native_display_name, derive_entry,
    is_exact_combo_catalog_entry, is_native_alias_catalog_entry,
};
pub use super::merge::merge_catalog_entries_from_observed_state;
use super::metadata::{
    CODEX_ACCOUNT_BOUND_CATALOG_KIND, CODEX_NATIVE_ALIAS_CATALOG_KIND, COMBO_NAMESPACE,
    NATIVE_RESERVE_MODEL, is_codex_control_plane_model, trusted_account_bound_slug,
};
use super::multi_agent::{apply_multi_agent_mode, with_codex_control_plane_rows};
use super::priority::{
    PICKER_ORDER_PRIORITY_BASE, SPAWN_PRIORITY_FIELD, apply_full_model_picker_order,
    apply_native_priority, apply_routed_model_picker_preset, normalize_model_picker_order,
    routed_natural_priority,
};
use super::slug_codec::catalog_model_slug;
use super::tiers::apply_configured_ultra_fast;
use super::types::{
    CatalogError, CatalogModel, DeriveEntryRequest, ObservedCatalogEntryBuildInput,
    ObservedCatalogMergeInput, RawEntry,
};

pub fn resolve_slug_alias_collisions(go_models: &[CatalogModel]) -> BTreeSet<usize> {
    let mut skipped = BTreeSet::new();
    let mut winner_by_alias: BTreeMap<String, usize> = BTreeMap::new();
    for (idx, m) in go_models.iter().enumerate() {
        if m.provider == COMBO_NAMESPACE {
            continue;
        }
        let key = catalog_model_slug(m);
        let Some(&winner_idx) = winner_by_alias.get(&key) else {
            winner_by_alias.insert(key, idx);
            continue;
        };
        let winner_plain = !go_models[winner_idx].id.contains('/');
        let current_plain = !m.id.contains('/');
        if current_plain && !winner_plain {
            skipped.insert(winner_idx);
            winner_by_alias.insert(key, idx);
        } else {
            skipped.insert(idx);
        }
    }
    skipped
}

pub(crate) fn clone_for_selector(source: &RawEntry, slug: &str) -> RawEntry {
    let mut entry = source.clone();
    let source_slug = source.get("slug").cloned();
    entry.insert("slug".to_string(), Value::String(slug.to_string()));
    if let Some(reduction) = entry
        .get_mut("opencodex_native_compaction")
        .and_then(Value::as_object_mut)
        && reduction.get("slug") == source_slug.as_ref()
    {
        reduction.insert("slug".to_string(), Value::String(slug.to_string()));
    } else {
        entry.remove("opencodex_native_compaction");
    }
    entry
}

fn configured_ultra_fast_slugs(models: &[CatalogModel]) -> BTreeSet<String> {
    let mut decls: BTreeMap<String, bool> = BTreeMap::new();
    for model in models {
        let slug = catalog_model_slug(model);
        let supported = model.provider != COMBO_NAMESPACE
            && model.native_alias != Some(true)
            && model.supports_service_tier == Some(true)
            && model.supports_ultra_fast_tier == Some(true);
        let prev = decls.get(&slug).copied();
        decls.insert(slug, supported && prev != Some(false));
    }
    decls
        .into_iter()
        .filter_map(|(slug, ok)| ok.then_some(slug))
        .collect()
}

pub fn build_catalog_entries_from_observed_state(
    input: &ObservedCatalogEntryBuildInput,
) -> Vec<RawEntry> {
    let rank: BTreeMap<String, usize> = input
        .featured
        .iter()
        .enumerate()
        .map(|(i, s)| (s.clone(), i))
        .collect();
    let priority_stride = input.account_selectors.len().max(1) as i64;
    let routed_priority = routed_natural_priority(input.featured.len());
    let picker_order = normalize_model_picker_order(&input.model_picker_order);
    let picker_order_rank: BTreeMap<&str, usize> = picker_order
        .iter()
        .enumerate()
        .map(|(i, s)| (s.as_str(), i))
        .collect();
    let picker_order_priority = |slug: &str, alt_slug: Option<&str>| -> Option<i64> {
        if picker_order.is_empty() {
            return None;
        }
        let hit = picker_order_rank
            .get(slug)
            .copied()
            .or_else(|| alt_slug.and_then(|a| picker_order_rank.get(a).copied()))?;
        Some(PICKER_ORDER_PRIORITY_BASE + (hit as i64) * priority_stride)
    };
    let mut out: Vec<RawEntry> = Vec::new();
    let mut native_entries: Vec<RawEntry> = Vec::new();
    let mut collision_skipped = resolve_slug_alias_collisions(&input.go_models);
    let mut emitted_native_aliases: BTreeSet<usize> = BTreeSet::new();
    let mut emitted_native_alias_slugs: BTreeSet<String> = BTreeSet::new();
    let mut native_aliases_by_slug: BTreeMap<String, usize> = BTreeMap::new();
    for (idx, model) in input.go_models.iter().enumerate() {
        if model.provider != COMBO_NAMESPACE || model.native_alias != Some(true) {
            continue;
        }
        let Some(alias) = model.alias.as_deref() else {
            continue;
        };
        if alias.contains('/') {
            continue;
        }
        if native_aliases_by_slug.contains_key(alias) {
            collision_skipped.insert(idx);
            continue;
        }
        native_aliases_by_slug.insert(alias.to_string(), idx);
    }
    let combo_public_slugs: BTreeSet<String> = input
        .go_models
        .iter()
        .filter(|m| m.provider == COMBO_NAMESPACE)
        .map(catalog_model_slug)
        .collect();
    for slug in input
        .gpt_slugs
        .iter()
        .filter(|s| !is_codex_control_plane_model(Some(s.as_str())))
    {
        let mut native = derive_entry(
            input.template.as_ref(),
            slug,
            "OpenAI native model (Codex OAuth passthrough).",
            9,
            None,
            &BTreeSet::new(),
            input.openai_context_cap.as_ref(),
            None,
            input.ultra_fast_tier_opt_in,
            &input.env,
        );
        apply_native_priority(
            &mut native,
            slug,
            &rank,
            input.featured.len(),
            input.native_source.as_ref(),
            &input.env,
        );
        native_entries.push(native.clone());
        let Some(alias_idx) = native_aliases_by_slug
            .get(slug.as_str())
            .copied()
            .filter(|idx| !collision_skipped.contains(idx))
        else {
            if !input.suppressed_bare_native_slugs.contains(slug) {
                out.push(native);
            }
            continue;
        };
        let alias_model = &input.go_models[alias_idx];
        let owned = alias_model
            .owned_by
            .as_deref()
            .unwrap_or(&alias_model.provider);
        let desc = format!(
            "{ROUTED_DESCRIPTION_PREFIX}{} ({owned}).",
            alias_model.provider
        );
        let mut routed = derive_entry(
            input.template.as_ref(),
            slug,
            &desc,
            routed_priority,
            Some(alias_model),
            &input.exact_combo_slugs,
            None,
            input.routed_catalog_defaults.as_ref(),
            input.ultra_fast_tier_opt_in,
            &input.env,
        );
        routed.insert(
            "opencodex_catalog_kind".to_string(),
            Value::String(CODEX_NATIVE_ALIAS_CATALOG_KIND.to_string()),
        );
        let rank_hit = rank.get(slug.as_str()).copied().or_else(|| {
            rank.get(&format!("{}/{}", alias_model.provider, alias_model.id))
                .copied()
        });
        if let Some(r) = rank_hit {
            routed.insert(
                "priority".to_string(),
                Value::Number(Number::from((r as i64) * priority_stride)),
            );
        } else if !input.account_selectors.is_empty() {
            let cur = routed
                .get("priority")
                .and_then(Value::as_i64)
                .unwrap_or(routed_priority);
            routed.insert(
                "priority".to_string(),
                Value::Number(Number::from(1_000 + cur)),
            );
        }
        out.push(routed);
        emitted_native_aliases.insert(alias_idx);
        emitted_native_alias_slugs.insert(slug.clone());
    }
    let native_by_slug: BTreeMap<String, RawEntry> = native_entries
        .iter()
        .filter_map(|e| {
            e.get("slug")
                .and_then(Value::as_str)
                .map(|s| (s.to_string(), e.clone()))
        })
        .collect();
    for (selector_index, selector) in input.account_selectors.iter().enumerate() {
        let selector_slugs: &[String] = input
            .account_native_slugs_by_selector
            .get(selector)
            .map(Vec::as_slice)
            .or(input.account_native_slugs.as_deref())
            .unwrap_or(&input.gpt_slugs);
        let mut account_entries: Vec<RawEntry> = selector_slugs
            .iter()
            .filter(|s| {
                s.as_str() != NATIVE_RESERVE_MODEL && !is_codex_control_plane_model(Some(s))
            })
            .map(|slug| {
                native_by_slug.get(slug).cloned().unwrap_or_else(|| {
                    let mut entry = derive_entry(
                        input.template.as_ref(),
                        slug,
                        "OpenAI native model (Codex OAuth passthrough).",
                        9,
                        None,
                        &BTreeSet::new(),
                        input.openai_context_cap.as_ref(),
                        None,
                        input.ultra_fast_tier_opt_in,
                        &input.env,
                    );
                    apply_native_priority(
                        &mut entry,
                        slug,
                        &rank,
                        input.featured.len(),
                        input.native_source.as_ref(),
                        &input.env,
                    );
                    entry
                })
            })
            .collect();
        if let Some(reserve) = &input.reserve
            && reserve.main_selectors.iter().any(|s| s == selector)
        {
            account_entries.push(reserve.source.clone());
        }
        for (native_index, native) in account_entries.iter().enumerate() {
            let native_slug = native
                .get("slug")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            if input.disabled_native_account_slugs.contains(&native_slug) {
                continue;
            }
            let catalog_slug = format!("{selector}/{native_slug}");
            if native_slug == NATIVE_RESERVE_MODEL
                && input.disabled_native_account_slugs.contains(&catalog_slug)
            {
                continue;
            }
            let mut e = clone_for_selector(native, &catalog_slug);
            e.insert(
                "display_name".to_string(),
                Value::String(account_bound_native_display_name(selector, native)),
            );
            e.insert(
                "opencodex_catalog_kind".to_string(),
                Value::String(CODEX_ACCOUNT_BOUND_CATALOG_KIND.to_string()),
            );
            let exact_rank = rank.get(&catalog_slug).copied();
            let inherited_rank = (!emitted_native_alias_slugs.contains(&native_slug))
                .then(|| rank.get(&native_slug).copied())
                .flatten();
            let prio = match exact_rank.or(inherited_rank) {
                Some(fr) => (fr as i64) * priority_stride + (selector_index as i64),
                None => {
                    ((input.featured.len() + native_index) * input.account_selectors.len()
                        + selector_index) as i64
                }
            };
            e.insert("priority".to_string(), Value::Number(Number::from(prio)));
            e.insert("visibility".to_string(), Value::String("list".to_string()));
            out.push(e);
        }
    }
    for (idx, m) in input.go_models.iter().enumerate() {
        if collision_skipped.contains(&idx) || emitted_native_aliases.contains(&idx) {
            continue;
        }
        let slug = catalog_model_slug(m);
        if m.provider != COMBO_NAMESPACE && combo_public_slugs.contains(&slug) {
            continue;
        }
        let owned = m.owned_by.as_deref().unwrap_or(&m.provider);
        let desc = format!("{ROUTED_DESCRIPTION_PREFIX}{} ({owned}).", m.provider);
        let mut e = derive_entry(
            input.template.as_ref(),
            &slug,
            &desc,
            routed_priority,
            Some(m),
            &input.exact_combo_slugs,
            None,
            input.routed_catalog_defaults.as_ref(),
            input.ultra_fast_tier_opt_in,
            &input.env,
        );
        if m.provider == COMBO_NAMESPACE && m.native_alias == Some(true) && !slug.contains('/') {
            e.insert(
                "opencodex_catalog_kind".to_string(),
                Value::String(CODEX_NATIVE_ALIAS_CATALOG_KIND.to_string()),
            );
        }
        let raw_pair = format!("{}/{}", m.provider, m.id);
        let rank_hit = rank
            .get(&slug)
            .copied()
            .or_else(|| rank.get(&raw_pair).copied());
        if let Some(r) = rank_hit {
            e.insert(
                "priority".to_string(),
                Value::Number(Number::from((r as i64) * priority_stride)),
            );
        } else if !input.account_selectors.is_empty() {
            let cur = e
                .get("priority")
                .and_then(Value::as_i64)
                .unwrap_or(routed_priority);
            e.insert(
                "priority".to_string(),
                Value::Number(Number::from(1_000 + cur)),
            );
        }
        if rank_hit.is_none()
            && let Some(picker_prio) = picker_order_priority(&slug, Some(&raw_pair))
        {
            let natural = e
                .get("priority")
                .and_then(Value::as_i64)
                .unwrap_or(routed_priority);
            e.insert(
                SPAWN_PRIORITY_FIELD.to_string(),
                Value::Number(Number::from(natural)),
            );
            e.insert(
                "priority".to_string(),
                Value::Number(Number::from(picker_prio)),
            );
        }
        out.push(e);
    }
    for entry in &mut out {
        if input.ws_enabled {
            entry.insert("supports_websockets".to_string(), Value::Bool(true));
        } else {
            entry.remove("supports_websockets");
            entry.remove("prefer_websockets");
        }
    }
    let template_slice: Vec<RawEntry> = input.template.iter().cloned().collect();
    let mut entries =
        with_codex_control_plane_rows(out, &template_slice, true, input.ws_enabled, &input.env);
    apply_multi_agent_mode(
        &mut entries,
        input.multi_agent_mode,
        input.multi_agent_v2_enabled,
        input.keep_native_chat_gpt_on_v1,
        None,
        &input.multi_agent_mode_by_model,
        &input.env,
    );
    if input.apply_live_post_passes {
        let configured = configured_ultra_fast_slugs(&input.go_models);
        for entry in &mut entries {
            let Some(slug) = entry
                .get("slug")
                .and_then(Value::as_str)
                .map(str::to_string)
            else {
                continue;
            };
            if !slug.contains('/')
                || is_native_alias_catalog_entry(entry)
                || is_exact_combo_catalog_entry(entry, &input.exact_combo_slugs)
                || trusted_account_bound_slug(entry).is_some()
            {
                continue;
            }
            apply_configured_ultra_fast(entry, None, configured.contains(&slug), false);
        }
        if !apply_routed_model_picker_preset(
            &mut entries,
            &input.model_picker_order,
            input.model_picker_order_mode,
        ) {
            apply_full_model_picker_order(&mut entries, &input.model_picker_order);
        }
    }
    entries
}

pub fn handle_derive_entry_request(req: &DeriveEntryRequest) -> Result<Value, CatalogError> {
    let entry = derive_entry(
        req.template.as_ref(),
        &req.slug,
        &req.desc,
        req.priority,
        req.model.as_ref(),
        &req.exact_combo_slugs,
        req.context_cap.as_ref(),
        req.routed_defaults.as_ref(),
        req.ultra_fast_tier_opt_in,
        &req.env,
    );
    Ok(json!({ "entry": entry }))
}

pub fn handle_build_entries_request(
    req: &ObservedCatalogEntryBuildInput,
) -> Result<Value, CatalogError> {
    Ok(json!({ "entries": build_catalog_entries_from_observed_state(req) }))
}

pub fn handle_merge_entries_request(
    req: &ObservedCatalogMergeInput,
) -> Result<Value, CatalogError> {
    Ok(json!({ "entries": merge_catalog_entries_from_observed_state(req) }))
}
