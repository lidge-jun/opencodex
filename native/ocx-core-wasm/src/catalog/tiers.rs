//! Pure catalog service-tier normalization, configured/operator UltraFast, and native UltraFast.

use std::collections::BTreeSet;

use serde_json::{Value, json};

use super::metadata::{
    NATIVE_GPT6_ASTRA_MODEL, NATIVE_ULTRAFAST_MODELS, trusted_account_bound_slug,
};
use super::types::RawEntry;

pub const MANAGED_ULTRAFAST_FIELD: &str = "opencodex_managed_ultrafast";
pub const NATIVE_ULTRAFAST_PROVENANCE_FIELD: &str = "opencodex_generated_service_tiers";

pub fn is_ultrafast_str(v: Option<&Value>) -> bool {
    v.and_then(Value::as_str)
        .is_some_and(|s| s.trim().eq_ignore_ascii_case("ultrafast"))
}

pub fn is_ultrafast_descriptor(v: &Value) -> bool {
    v.as_object()
        .is_some_and(|obj| is_ultrafast_str(obj.get("id")))
}

pub fn entry_declares_ultrafast(entry: &RawEntry) -> bool {
    entry
        .get("service_tiers")
        .and_then(Value::as_array)
        .is_some_and(|arr| arr.iter().any(is_ultrafast_descriptor))
        || entry
            .get("additional_speed_tiers")
            .and_then(Value::as_array)
            .is_some_and(|arr| arr.iter().any(|v| is_ultrafast_str(Some(v))))
}

pub fn retain_only_ultrafast_tier(entry: &mut RawEntry) {
    let kept_tiers: Vec<Value> = entry
        .get("service_tiers")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter(|v| is_ultrafast_descriptor(v))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    if !kept_tiers.is_empty() {
        entry.insert("service_tiers".to_string(), Value::Array(kept_tiers));
    } else {
        entry.remove("service_tiers");
    }
    let kept_speeds: Vec<Value> = entry
        .get("additional_speed_tiers")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter(|v| is_ultrafast_str(Some(v)))
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    if !kept_speeds.is_empty() {
        entry.insert(
            "additional_speed_tiers".to_string(),
            Value::Array(kept_speeds),
        );
    } else {
        entry.remove("additional_speed_tiers");
    }
    if !is_ultrafast_str(entry.get("service_tier")) {
        entry.remove("service_tier");
    }
    if !is_ultrafast_str(entry.get("default_service_tier")) {
        entry.remove("default_service_tier");
    }
}

pub fn normalize_service_tiers(entry: &mut RawEntry) {
    let native_slug = trusted_account_bound_slug(entry).or_else(|| {
        entry
            .get("slug")
            .and_then(Value::as_str)
            .map(str::to_string)
    });
    if native_slug.as_deref() == Some(NATIVE_GPT6_ASTRA_MODEL)
        && let Some(tiers) = entry.get_mut("service_tiers").and_then(Value::as_array_mut)
    {
        for tier in tiers.iter_mut() {
            if let Some(obj) = tier.as_object_mut()
                && obj.get("id").and_then(Value::as_str) == Some("priority")
                && obj.get("description").and_then(Value::as_str)
                    == Some("1.5x speed, increased usage")
            {
                obj.insert(
                    "description".to_string(),
                    Value::String("2x speed, increased usage".to_string()),
                );
            }
        }
    }
    if entry.get("service_tier").and_then(Value::as_str) == Some("fast") {
        entry.insert(
            "service_tier".to_string(),
            Value::String("priority".to_string()),
        );
    }
    if let Some(tiers) = entry.get_mut("service_tiers").and_then(Value::as_array_mut) {
        for tier in tiers.iter_mut() {
            if let Some(obj) = tier.as_object_mut()
                && obj.get("id").and_then(Value::as_str) == Some("fast")
            {
                obj.insert("id".to_string(), Value::String("priority".to_string()));
            }
        }
    }
}

pub fn clear_combo_service_tiers(entry: &mut RawEntry) {
    entry.remove("service_tiers");
    entry.remove("additional_speed_tiers");
    entry.remove("service_tier");
    entry.remove("default_service_tier");
    entry.remove(MANAGED_ULTRAFAST_FIELD);
    entry.remove(NATIVE_ULTRAFAST_PROVENANCE_FIELD);
}

pub fn preserve_operator_ultra_fast_tiers(
    entry: &mut RawEntry,
    previous: Option<&RawEntry>,
    enabled: bool,
) {
    for (field, is_desc) in [("service_tiers", true), ("additional_speed_tiers", false)] {
        let matches = |v: &Value| {
            if is_desc {
                is_ultrafast_descriptor(v)
            } else {
                is_ultrafast_str(Some(v))
            }
        };
        let current = entry.get(field).and_then(Value::as_array).cloned();
        let fresh: Vec<Value> = current
            .as_ref()
            .map(|arr| arr.iter().filter(|v| !matches(v)).cloned().collect())
            .unwrap_or_default();
        let supplied = if enabled {
            previous
                .and_then(|p| p.get(field))
                .and_then(Value::as_array)
                .and_then(|arr| arr.iter().find(|v| matches(v)).cloned())
        } else {
            None
        };
        if let Some(sup) = supplied {
            let mut next = fresh;
            next.push(sup);
            entry.insert(field.to_string(), Value::Array(next));
        } else if let Some(curr) = current
            && fresh.len() != curr.len()
        {
            if !fresh.is_empty() {
                entry.insert(field.to_string(), Value::Array(fresh));
            } else {
                entry.remove(field);
            }
        }
    }
    let has_decl = entry_declares_ultrafast(entry);
    for field in ["service_tier", "default_service_tier"] {
        if enabled
            && has_decl
            && let Some(prev_val) = previous.and_then(|p| p.get(field))
            && is_ultrafast_str(Some(prev_val))
        {
            entry.insert(field.to_string(), prev_val.clone());
        } else if is_ultrafast_str(entry.get(field)) {
            entry.remove(field);
        }
    }
}

pub fn apply_configured_ultra_fast(
    entry: &mut RawEntry,
    previous: Option<&RawEntry>,
    configured: bool,
    retain_operator_tier: bool,
) {
    let was_managed = previous.and_then(|p| p.get(MANAGED_ULTRAFAST_FIELD)) == entry.get("slug")
        && entry.get("slug").is_some();
    preserve_operator_ultra_fast_tiers(
        entry,
        if was_managed || configured {
            None
        } else {
            previous
        },
        retain_operator_tier,
    );
    entry.remove(MANAGED_ULTRAFAST_FIELD);
    if !configured {
        return;
    }
    let mut tiers = entry
        .get("service_tiers")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    tiers.push(json!({
        "id": "ultrafast",
        "name": "Ultrafast",
        "description": "Higher speed and usage; provider access required",
    }));
    entry.insert("service_tiers".to_string(), Value::Array(tiers));
    let mut speeds = entry
        .get("additional_speed_tiers")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    speeds.push(Value::String("ultrafast".to_string()));
    entry.insert("additional_speed_tiers".to_string(), Value::Array(speeds));
    if let Some(slug) = entry.get("slug").cloned() {
        entry.insert(MANAGED_ULTRAFAST_FIELD.to_string(), slug);
    }
}

pub fn apply_native_ultra_fast_tier(entry: &mut RawEntry, enabled: bool) {
    let mut owned: BTreeSet<String> = entry
        .get(NATIVE_ULTRAFAST_PROVENANCE_FIELD)
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .filter(|s| *s == "service_tiers" || *s == "additional_speed_tiers")
                .map(str::to_string)
                .collect()
        })
        .unwrap_or_default();
    let eligible_slug = trusted_account_bound_slug(entry).or_else(|| {
        entry
            .get("slug")
            .and_then(Value::as_str)
            .filter(|s| !s.contains('/'))
            .map(str::to_string)
    });
    if !eligible_slug
        .as_deref()
        .is_some_and(|s| NATIVE_ULTRAFAST_MODELS.contains(&s))
    {
        entry.remove(NATIVE_ULTRAFAST_PROVENANCE_FIELD);
        return;
    }
    let tiers = entry
        .get("service_tiers")
        .and_then(Value::as_array)
        .cloned();
    let speeds = entry
        .get("additional_speed_tiers")
        .and_then(Value::as_array)
        .cloned();
    if enabled {
        if !tiers
            .as_ref()
            .is_some_and(|a| a.iter().any(is_ultrafast_descriptor))
        {
            let mut next = tiers.unwrap_or_default();
            next.push(json!({
                "id": "ultrafast",
                "name": "Ultrafast",
                "description": "Lower latency, increased usage; requires an eligible plan",
            }));
            entry.insert("service_tiers".to_string(), Value::Array(next));
            owned.insert("service_tiers".to_string());
        }
        if !speeds
            .as_ref()
            .is_some_and(|a| a.iter().any(|v| is_ultrafast_str(Some(v))))
        {
            let mut next = speeds.unwrap_or_default();
            next.push(Value::String("ultrafast".to_string()));
            entry.insert("additional_speed_tiers".to_string(), Value::Array(next));
            owned.insert("additional_speed_tiers".to_string());
        }
        if !owned.is_empty() {
            entry.insert(
                NATIVE_ULTRAFAST_PROVENANCE_FIELD.to_string(),
                Value::Array(owned.into_iter().map(Value::String).collect()),
            );
        }
        return;
    }
    entry.remove(NATIVE_ULTRAFAST_PROVENANCE_FIELD);
    if owned.contains("service_tiers")
        && let Some(tiers) = tiers
    {
        let kept: Vec<Value> = tiers
            .into_iter()
            .filter(|v| {
                !v.as_object().is_some_and(|o| {
                    o.len() == 3
                        && o.get("id").and_then(Value::as_str) == Some("ultrafast")
                        && o.get("name").and_then(Value::as_str) == Some("Ultrafast")
                        && o.get("description").and_then(Value::as_str)
                            == Some("Lower latency, increased usage; requires an eligible plan")
                })
            })
            .collect();
        if !kept.is_empty() {
            entry.insert("service_tiers".to_string(), Value::Array(kept));
        } else {
            entry.remove("service_tiers");
        }
    }
    if owned.contains("additional_speed_tiers")
        && let Some(speeds) = speeds
    {
        let kept: Vec<Value> = speeds
            .into_iter()
            .filter(|v| !is_ultrafast_str(Some(v)))
            .collect();
        if !kept.is_empty() {
            entry.insert("additional_speed_tiers".to_string(), Value::Array(kept));
        } else {
            entry.remove("additional_speed_tiers");
        }
    }
}
