//! Pure native priority calculation, model picker ordering, and preset resolution.

use std::cmp::Ordering;
use std::collections::{BTreeMap, BTreeSet};

use serde::Deserialize;
use serde_json::{Number, Value, json};

use super::metadata::{
    CODEX_NATIVE_ALIAS_CATALOG_KIND, discovered_native_row, is_codex_control_plane_model,
    trusted_account_bound_slug, upstream_native_entry_raw,
};
use super::slug_codec::{catalog_model_slug, routed_slug, slug_equivalence_key};
pub use super::subagent_roster::{effective_subagent_roster, spawnable_catalog_entries};
use super::types::{
    CatalogEnv, CatalogError, CatalogModel, ModelPickerPreset, NativePrioritySource, RawEntry,
    SpawnAgentSurface,
};

pub const OCX_NATIVE_SOURCE_PRIORITY_FIELD: &str = "opencodex_native_source_priority";
pub const SPAWN_PRIORITY_FIELD: &str = "opencodex_spawn_priority";
pub const PICKER_ORDER_PRIORITY_BASE: i64 = 1_000;
pub const MAX_SPAWN_AGENT_MODEL_OVERRIDES: usize = 16;
const ROUTED_NATURAL_PRIORITY: i64 = 5;
const NATIVE_SOURCE_PRIORITY_MAX: i64 = 1_000;
const ROUTED_DESCRIPTION_PREFIX: &str = "Routed via opencodex → ";
const ROUTED_ORIGIN_FIELD: &str = "opencodex_routed_origin";
const COMBO_ROUTED_ORIGIN: &str = "combo-v1";

pub fn routed_natural_priority(featured_count: usize) -> i64 {
    let count = featured_count as i64;
    if count <= ROUTED_NATURAL_PRIORITY {
        ROUTED_NATURAL_PRIORITY
    } else {
        count.max(MAX_SPAWN_AGENT_MODEL_OVERRIDES as i64)
    }
}

pub fn valid_source_priority(value: Option<&Value>) -> Option<i64> {
    let v = value?;
    if let Some(i) = v.as_i64() {
        return (0..=NATIVE_SOURCE_PRIORITY_MAX).contains(&i).then_some(i);
    }
    if let Some(f) = v.as_f64()
        && f.is_finite()
        && f.fract() == 0.0
        && (0.0..=NATIVE_SOURCE_PRIORITY_MAX as f64).contains(&f)
    {
        return Some(f as i64);
    }
    None
}

pub fn retained_native_source_priorities(rows: &[RawEntry]) -> BTreeMap<String, Value> {
    let mut map = BTreeMap::new();
    for row in rows {
        if let Some(slug) = row.get("slug").and_then(Value::as_str)
            && !slug.contains('/')
            && let Some(p) = valid_source_priority(row.get(OCX_NATIVE_SOURCE_PRIORITY_FIELD))
        {
            map.insert(slug.to_string(), Value::Number(Number::from(p)));
        }
    }
    map
}

pub fn resolve_native_source_priority(
    slug: &str,
    source: Option<&NativePrioritySource>,
    env: &CatalogEnv,
) -> i64 {
    let upstream = upstream_native_entry_raw(slug, env)
        .and_then(|entry| valid_source_priority(entry.get("priority")));
    if discovered_native_row(slug, env).is_some()
        && let Some(u) = upstream
    {
        return u;
    }
    if let Some(src) = source {
        if let Some(b) = valid_source_priority(src.baseline.get(slug)) {
            return b;
        }
        if let Some(r) = valid_source_priority(src.retained_by_slug.get(slug)) {
            return r;
        }
    }
    upstream.unwrap_or(9)
}

pub fn apply_native_priority(
    entry: &mut RawEntry,
    slug: &str,
    rank: &BTreeMap<String, usize>,
    featured_count: usize,
    source: Option<&NativePrioritySource>,
    env: &CatalogEnv,
) {
    let priority = resolve_native_source_priority(slug, source, env);
    entry.insert(
        OCX_NATIVE_SOURCE_PRIORITY_FIELD.to_string(),
        Value::Number(Number::from(priority)),
    );
    let effective = match rank.get(slug) {
        Some(&idx) => idx as i64,
        None if featured_count > 0 => featured_count as i64 + 100 + priority,
        None => priority,
    };
    entry.insert(
        "priority".to_string(),
        Value::Number(Number::from(effective)),
    );
}

const ICU_EN_ASCII_PUNCT: &[u8] = b" _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$";

fn primary_weight(ch: char) -> u32 {
    if let Some(pos) = ch
        .is_ascii()
        .then(|| ICU_EN_ASCII_PUNCT.iter().position(|&b| b == ch as u8))
        .flatten()
    {
        return 1 + (pos as u32);
    }
    match ch {
        '0'..='9' => 100 + (ch as u32 - '0' as u32),
        'a'..='z' => 200 + (ch as u32 - 'a' as u32),
        'A'..='Z' => 200 + (ch.to_ascii_lowercase() as u32 - 'a' as u32),
        c if c.is_ascii() => 60 + (c as u32),
        c => 1_000 + (c as u32),
    }
}

pub fn compare_en(a: &str, b: &str) -> Ordering {
    let mut ca = a.chars();
    let mut cb = b.chars();
    loop {
        match (ca.next(), cb.next()) {
            (Some(x), Some(y)) => {
                let ord = primary_weight(x).cmp(&primary_weight(y));
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            (None, Some(_)) => return Ordering::Less,
            (Some(_), None) => return Ordering::Greater,
            (None, None) => break,
        }
    }
    for (x, y) in a.chars().zip(b.chars()) {
        let ord = u8::from(x.is_ascii_uppercase()).cmp(&u8::from(y.is_ascii_uppercase()));
        if ord != Ordering::Equal {
            return ord;
        }
    }
    a.cmp(b)
}

fn slug_parts(slug: &str) -> (&str, &str) {
    slug.split_once('/').unwrap_or(("", slug))
}

fn by_provider(a: &str, b: &str) -> Ordering {
    let (ap, am) = slug_parts(a);
    let (bp, bm) = slug_parts(b);
    compare_en(ap, bp).then_with(|| compare_en(am, bm))
}

pub fn normalize_model_picker_order(order: &[String]) -> Vec<String> {
    order
        .iter()
        .filter(|id| !id.trim().is_empty())
        .cloned()
        .collect()
}

pub struct ModelPickerRankLookup {
    exact: BTreeMap<String, usize>,
    equivalent: BTreeMap<String, usize>,
}

impl ModelPickerRankLookup {
    pub fn new(order: &[String]) -> Self {
        let mut exact = BTreeMap::new();
        let mut equivalent = BTreeMap::new();
        for (idx, slug) in order.iter().enumerate() {
            exact.insert(slug.clone(), idx);
            equivalent.insert(slug_equivalence_key(slug), idx);
        }
        Self { exact, equivalent }
    }

    pub fn get(&self, slug: &str) -> Option<usize> {
        self.exact
            .get(slug)
            .copied()
            .or_else(|| self.equivalent.get(&slug_equivalence_key(slug)).copied())
    }
}

pub fn resolve_model_picker_preset(
    mode: Option<ModelPickerPreset>,
    saved: &[String],
    candidates: &[String],
) -> Option<Vec<String>> {
    let mode = mode?;
    let previous = normalize_model_picker_order(saved);
    if previous.iter().any(|id| !id.contains('/')) {
        return None;
    }
    let mut seen = BTreeSet::new();
    let mut current: Vec<String> = candidates
        .iter()
        .filter(|id| id.contains('/') && seen.insert((*id).clone()))
        .cloned()
        .collect();
    match mode {
        ModelPickerPreset::Provider => current.sort_by(|a, b| by_provider(a, b)),
        ModelPickerPreset::Alphabetical => current.sort_by(|a, b| {
            compare_en(slug_parts(a).1, slug_parts(b).1).then_with(|| by_provider(a, b))
        }),
        ModelPickerPreset::MostUsed => {
            let ranks: BTreeMap<&str, usize> = previous
                .iter()
                .enumerate()
                .map(|(i, id)| (id.as_str(), i))
                .collect();
            current.sort_by(|a, b| {
                let ra = ranks.get(a.as_str()).copied().unwrap_or(usize::MAX);
                let rb = ranks.get(b.as_str()).copied().unwrap_or(usize::MAX);
                ra.cmp(&rb).then_with(|| by_provider(a, b))
            });
        }
    }
    Some(current)
}

fn entry_number_field(entry: &RawEntry, key: &str) -> Option<i64> {
    let val = entry.get(key)?;
    val.as_i64()
        .or_else(|| val.as_f64().filter(|f| f.is_finite()).map(|f| f as i64))
}

fn is_ocx_authored_routed_entry(entry: &RawEntry) -> bool {
    if entry.get("opencodex_catalog_kind").and_then(Value::as_str)
        == Some(CODEX_NATIVE_ALIAS_CATALOG_KIND)
    {
        return true;
    }
    entry
        .get("slug")
        .and_then(Value::as_str)
        .is_some_and(|s| s.contains('/'))
        && (entry.get(ROUTED_ORIGIN_FIELD).and_then(Value::as_str) == Some(COMBO_ROUTED_ORIGIN)
            || entry
                .get("description")
                .and_then(Value::as_str)
                .is_some_and(|d| d.starts_with(ROUTED_DESCRIPTION_PREFIX)))
}

pub fn apply_full_model_picker_order(entries: &mut [RawEntry], order: &[String]) {
    let picker_order = normalize_model_picker_order(order);
    if !picker_order.iter().any(|s| !s.contains('/')) {
        return;
    }
    let rank_of = ModelPickerRankLookup::new(&picker_order);
    let len = picker_order.len() as i64;
    for entry in entries.iter_mut() {
        if is_codex_control_plane_model(entry.get("slug").and_then(Value::as_str)) {
            continue;
        }
        let natural = entry_number_field(entry, SPAWN_PRIORITY_FIELD)
            .or_else(|| entry_number_field(entry, "priority"))
            .unwrap_or(9);
        entry.insert(
            SPAWN_PRIORITY_FIELD.to_string(),
            Value::Number(Number::from(natural)),
        );
        let slug = entry.get("slug").and_then(Value::as_str).unwrap_or("");
        let next = rank_of.get(slug).map(|r| r as i64).unwrap_or(len + natural);
        entry.insert("priority".to_string(), Value::Number(Number::from(next)));
    }
}

pub fn apply_routed_model_picker_preset(
    entries: &mut [RawEntry],
    saved_order: &[String],
    mode: Option<ModelPickerPreset>,
) -> bool {
    let routed_indices: Vec<usize> = entries
        .iter()
        .enumerate()
        .filter_map(|(idx, entry)| {
            let slug = entry.get("slug").and_then(Value::as_str)?;
            (entry.get("visibility").and_then(Value::as_str) == Some("list")
                && slug.contains('/')
                && entry.get("opencodex_catalog_kind").and_then(Value::as_str)
                    != Some(CODEX_NATIVE_ALIAS_CATALOG_KIND)
                && trusted_account_bound_slug(entry).is_none()
                && is_ocx_authored_routed_entry(entry))
            .then_some(idx)
        })
        .collect();
    let candidates: Vec<String> = routed_indices
        .iter()
        .filter_map(|&idx| {
            entries[idx]
                .get("slug")
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .collect();
    let Some(order) = resolve_model_picker_preset(mode, saved_order, &candidates) else {
        return false;
    };
    let ranked_set: BTreeSet<usize> = routed_indices.iter().copied().collect();
    let rank_of = ModelPickerRankLookup::new(&order);
    let natural_of = |entry: &RawEntry| {
        entry_number_field(entry, SPAWN_PRIORITY_FIELD)
            .or_else(|| entry_number_field(entry, "priority"))
            .unwrap_or(9)
    };
    let mut start = PICKER_ORDER_PRIORITY_BASE;
    for (idx, entry) in entries.iter().enumerate() {
        if entry.get("visibility").and_then(Value::as_str) == Some("list")
            && !ranked_set.contains(&idx)
        {
            start = start.max(natural_of(entry) + 1);
        }
    }
    for idx in routed_indices {
        let slug = entries[idx]
            .get("slug")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
        if let Some(rank) = rank_of.get(&slug) {
            let nat = natural_of(&entries[idx]);
            entries[idx].insert(
                SPAWN_PRIORITY_FIELD.to_string(),
                Value::Number(Number::from(nat)),
            );
            entries[idx].insert(
                "priority".to_string(),
                Value::Number(Number::from(start + rank as i64)),
            );
        }
    }
    true
}

pub fn order_for_subagents(models: &[CatalogModel], featured: &[String]) -> Vec<CatalogModel> {
    if featured.is_empty() {
        return models.to_vec();
    }
    let rank: BTreeMap<&str, usize> = featured
        .iter()
        .enumerate()
        .map(|(i, id)| (id.as_str(), i))
        .collect();
    let rank_of = |m: &CatalogModel| {
        m.alias
            .as_deref()
            .and_then(|a| rank.get(a).copied())
            .or_else(|| {
                rank.get(format!("{}/{}", m.provider, m.id).as_str())
                    .copied()
            })
            .or_else(|| rank.get(routed_slug(&m.provider, &m.id).as_str()).copied())
            .unwrap_or(usize::MAX)
    };
    let mut out = models.to_vec();
    out.sort_by_key(rank_of);
    out
}

pub fn order_for_model_picker(
    models: &[CatalogModel],
    order: &[String],
    featured: &[String],
    mode: Option<ModelPickerPreset>,
) -> Vec<CatalogModel> {
    let candidates: Vec<String> = models.iter().map(catalog_model_slug).collect();
    let preset = resolve_model_picker_preset(mode, order, &candidates);
    let picker_order = preset
        .clone()
        .unwrap_or_else(|| normalize_model_picker_order(order));
    if picker_order.is_empty() {
        return models.to_vec();
    }
    let picker_rank = ModelPickerRankLookup::new(&picker_order);
    let featured_rank = ModelPickerRankLookup::new(featured);
    let complete = picker_order.iter().any(|s| !s.contains('/'));
    let rank = |model: &CatalogModel| -> i64 {
        let slug = catalog_model_slug(model);
        let raw_slug = format!("{}/{}", model.provider, model.id);
        let featured_index = featured_rank
            .get(&slug)
            .or_else(|| featured_rank.get(&raw_slug));
        let natural = featured_index
            .map(|i| i as i64)
            .unwrap_or_else(|| routed_natural_priority(featured.len()));
        let index = picker_rank
            .get(&slug)
            .or_else(|| picker_rank.get(&raw_slug));
        if preset.is_some() {
            return index.map_or(natural, |i| PICKER_ORDER_PRIORITY_BASE + i as i64);
        }
        if complete {
            return index.map_or(picker_order.len() as i64 + natural, |i| i as i64);
        }
        if featured_index.is_some() || model.native_alias == Some(true) {
            return natural;
        }
        index.map_or(natural, |i| PICKER_ORDER_PRIORITY_BASE + i as i64)
    };
    let mut out = models.to_vec();
    out.sort_by_key(rank);
    out
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum PriorityRequest {
    #[serde(rename_all = "camelCase")]
    ApplyNativePriority {
        entry: RawEntry,
        slug: String,
        #[serde(default)]
        featured: Vec<String>,
        #[serde(default)]
        source: Option<NativePrioritySource>,
        #[serde(default)]
        env: CatalogEnv,
    },
    #[serde(rename_all = "camelCase")]
    OrderForSubagents {
        models: Vec<CatalogModel>,
        #[serde(default)]
        featured: Vec<String>,
    },
    #[serde(rename_all = "camelCase")]
    OrderForModelPicker {
        models: Vec<CatalogModel>,
        #[serde(default)]
        order: Vec<String>,
        #[serde(default)]
        featured: Vec<String>,
        #[serde(default)]
        mode: Option<ModelPickerPreset>,
    },
    #[serde(rename_all = "camelCase")]
    EffectiveSubagentRoster {
        configured_models: Vec<String>,
        surface: SpawnAgentSurface,
        entries: Vec<RawEntry>,
        #[serde(default)]
        env: CatalogEnv,
    },
}

pub fn handle_priority_request(req: &PriorityRequest) -> Result<Value, CatalogError> {
    match req {
        PriorityRequest::ApplyNativePriority {
            entry,
            slug,
            featured,
            source,
            env,
        } => {
            let mut next = entry.clone();
            let rank: BTreeMap<String, usize> = featured
                .iter()
                .enumerate()
                .map(|(i, s)| (s.clone(), i))
                .collect();
            apply_native_priority(&mut next, slug, &rank, featured.len(), source.as_ref(), env);
            Ok(json!({ "entry": next }))
        }
        PriorityRequest::OrderForSubagents { models, featured } => {
            Ok(json!({ "models": order_for_subagents(models, featured) }))
        }
        PriorityRequest::OrderForModelPicker {
            models,
            order,
            featured,
            mode,
        } => Ok(json!({ "models": order_for_model_picker(models, order, featured, *mode) })),
        PriorityRequest::EffectiveSubagentRoster {
            configured_models,
            surface,
            entries,
            env,
        } => {
            let roster = effective_subagent_roster(configured_models, *surface, entries, env);
            serde_json::to_value(roster).map_err(|_| CatalogError::invalid("serialization failed"))
        }
    }
}
