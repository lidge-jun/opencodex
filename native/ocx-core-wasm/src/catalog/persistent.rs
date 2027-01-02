//! Pure Codex version comparison and Persistent reasoning metadata validation.

use std::cmp::Ordering;

use serde_json::{Map, Value, json};

use super::metadata::upstream_native_entry_raw;
use super::types::{CatalogEnv, RawEntry};

pub const PERSISTENT_REASONING_EFFORT: &str = "persistent";
pub const PERSISTENT_WIRE_EFFORT: &str = "disabled";

#[derive(Debug, Clone, PartialEq, Eq)]
enum PrePart<'a> {
    Num(u64),
    Text(&'a str),
}

fn parse_version(v: &str) -> (Vec<u64>, Vec<PrePart<'_>>) {
    let (core, pre) = v.split_once('-').unwrap_or((v, ""));
    let parts = core
        .split('.')
        .map(|p| {
            let digits: String = p.chars().take_while(char::is_ascii_digit).collect();
            digits.parse::<u64>().unwrap_or(0)
        })
        .collect();
    let pre_parts = if pre.is_empty() {
        Vec::new()
    } else {
        pre.split('.')
            .map(|p| {
                if !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit()) {
                    PrePart::Num(p.parse::<u64>().unwrap_or(0))
                } else {
                    PrePart::Text(p)
                }
            })
            .collect()
    };
    (parts, pre_parts)
}

pub fn compare_codex_versions(a: Option<&str>, b: Option<&str>) -> Ordering {
    match (a.filter(|s| !s.is_empty()), b.filter(|s| !s.is_empty())) {
        (None, None) => Ordering::Equal,
        (None, Some(_)) => Ordering::Less,
        (Some(_), None) => Ordering::Greater,
        (Some(a), Some(b)) => {
            let (la, lpre) = parse_version(a);
            let (rb, rpre) = parse_version(b);
            for i in 0..la.len().max(rb.len()) {
                let ord = la
                    .get(i)
                    .copied()
                    .unwrap_or(0)
                    .cmp(&rb.get(i).copied().unwrap_or(0));
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            match (lpre.is_empty(), rpre.is_empty()) {
                (true, false) => return Ordering::Greater,
                (false, true) => return Ordering::Less,
                _ => {}
            }
            for i in 0..lpre.len().max(rpre.len()) {
                let ord = match (lpre.get(i), rpre.get(i)) {
                    (None, Some(_)) => Ordering::Less,
                    (Some(_), None) => Ordering::Greater,
                    (Some(PrePart::Num(x)), Some(PrePart::Num(y))) => x.cmp(y),
                    (Some(PrePart::Num(_)), Some(PrePart::Text(_))) => Ordering::Less,
                    (Some(PrePart::Text(_)), Some(PrePart::Num(_))) => Ordering::Greater,
                    (Some(PrePart::Text(x)), Some(PrePart::Text(y))) => x.cmp(y),
                    (None, None) => Ordering::Equal,
                };
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            Ordering::Equal
        }
    }
}

pub fn codex_version_supports_persistent(version: Option<&str>) -> bool {
    compare_codex_versions(version, Some("0.177.0")) != Ordering::Less
}

pub fn codex_version_supports_custom_efforts(version: Option<&str>) -> bool {
    compare_codex_versions(version, Some("0.138.0")) != Ordering::Less
}

pub fn catalog_entry_efforts(entry: &RawEntry) -> Vec<String> {
    entry
        .get("supported_reasoning_levels")
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(|item| {
                    item.get("effort")
                        .and_then(Value::as_str)
                        .map(str::to_string)
                })
                .collect()
        })
        .unwrap_or_default()
}

fn is_valid_persistent_turn_budget(value: Option<&Value>) -> bool {
    let Some(obj) = value.and_then(Value::as_object) else {
        return false;
    };
    let non_empty = |k: &str| {
        obj.get(k)
            .and_then(Value::as_str)
            .is_some_and(|s| !s.trim().is_empty())
    };
    let pos_finite = |k: &str| {
        obj.get(k)
            .and_then(Value::as_f64)
            .is_some_and(|v| v.is_finite() && v > 0.0)
    };
    non_empty("instructions")
        && non_empty("deadline_template")
        && pos_finite("budget_seconds")
        && (obj.get("refresh_interval_seconds").is_none() || pos_finite("refresh_interval_seconds"))
}

pub fn valid_persistent_model_messages(value: Option<&Value>) -> Option<Map<String, Value>> {
    let obj = value.and_then(Value::as_object)?;
    let instructions = obj
        .get("persistent_instructions")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())?;
    let budget = obj.get("persistent_turn_budget")?;
    if !is_valid_persistent_turn_budget(Some(budget)) {
        return None;
    }
    let mut out = Map::new();
    out.insert(
        "persistent_instructions".to_string(),
        Value::String(instructions.to_string()),
    );
    out.insert("persistent_turn_budget".to_string(), budget.clone());
    Some(out)
}

pub fn persistent_native_pin(slug: &str, env: &CatalogEnv) -> Option<RawEntry> {
    let pin = upstream_native_entry_raw(slug, env)?;
    if !catalog_entry_efforts(&pin)
        .iter()
        .any(|e| e == PERSISTENT_REASONING_EFFORT)
    {
        return None;
    }
    valid_persistent_model_messages(pin.get("model_messages"))?;
    Some(pin)
}

pub fn native_model_supports_persistent(slug: &str, env: &CatalogEnv) -> bool {
    persistent_native_pin(slug, env).is_some()
}

pub fn apply_routed_persistent_level(entry: &mut RawEntry, model_id: &str, env: &CatalogEnv) {
    let Some(pin) = persistent_native_pin(model_id, env) else {
        return;
    };
    let Some(messages) = valid_persistent_model_messages(pin.get("model_messages")) else {
        return;
    };
    let Some(levels) = entry
        .get_mut("supported_reasoning_levels")
        .and_then(Value::as_array_mut)
    else {
        return;
    };
    if !levels
        .iter()
        .any(|l| l.get("effort").and_then(Value::as_str) == Some(PERSISTENT_REASONING_EFFORT))
    {
        levels.push(json!({
            "effort": PERSISTENT_REASONING_EFFORT,
            "description": "Keep working on long-running tasks",
        }));
    }
    entry.insert("model_messages".to_string(), Value::Object(messages));
}
