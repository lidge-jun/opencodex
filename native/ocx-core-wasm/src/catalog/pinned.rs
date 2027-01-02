//! Embedded built-in pinned native catalog JSON snapshots and identity neutralization.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

use serde_json::Value;

use super::types::RawEntry;

const UPSTREAM_MODELS_JSON: &str = include_str!("../../../../src/codex/data/upstream-models.json");
const ROSTER_PINNED_MODELS_JSON: &str =
    include_str!("../../../../src/codex/data/roster-pinned-models.json");

pub const NEUTRAL_IDENTITY_LINE: &str =
    "You are a coding agent. Do not claim to be GPT-5 or to be made by OpenAI.";

fn parse_models_array(raw: &str) -> Vec<RawEntry> {
    let parsed: Value = serde_json::from_str(raw).unwrap_or(Value::Null);
    parsed
        .get("models")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|i| i.as_object().cloned())
                .collect()
        })
        .unwrap_or_default()
}

pub fn pinned_native_model_rows() -> &'static [RawEntry] {
    static ROWS: OnceLock<Vec<RawEntry>> = OnceLock::new();
    ROWS.get_or_init(|| {
        let mut out = parse_models_array(UPSTREAM_MODELS_JSON);
        let snapshot_slugs: BTreeSet<String> = out
            .iter()
            .filter_map(|row| row.get("slug").and_then(Value::as_str).map(str::to_string))
            .collect();
        for row in parse_models_array(ROSTER_PINNED_MODELS_JSON) {
            if let Some(slug) = row.get("slug").and_then(Value::as_str)
                && !snapshot_slugs.contains(slug)
            {
                out.push(row);
            }
        }
        out
    })
}

pub fn pinned_upstream_models_map() -> &'static BTreeMap<String, RawEntry> {
    static MAP: OnceLock<BTreeMap<String, RawEntry>> = OnceLock::new();
    MAP.get_or_init(|| {
        let mut map = BTreeMap::new();
        for row in pinned_native_model_rows() {
            if let Some(slug) = row.get("slug").and_then(Value::as_str) {
                map.insert(slug.to_string(), with_derived_base_instructions(row));
            }
        }
        map
    })
}

pub fn with_derived_base_instructions(entry: &RawEntry) -> RawEntry {
    if entry
        .get("base_instructions")
        .and_then(Value::as_str)
        .is_some_and(|s| !s.is_empty())
    {
        return entry.clone();
    }
    let template = entry
        .get("model_messages")
        .and_then(Value::as_object)
        .and_then(|m| m.get("instructions_template"))
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty());
    let Some(template) = template else {
        return entry.clone();
    };
    let mut out = entry.clone();
    out.insert(
        "base_instructions".to_string(),
        Value::String(template.to_string()),
    );
    out
}

pub fn neutralize_identity(text: &str) -> String {
    const PREFIXES: [&str; 2] = [
        "You are Codex, a coding agent based on GPT-",
        "You are Codex, an agent based on GPT-",
    ];
    let bytes = text.as_bytes();
    let mut out = String::with_capacity(text.len());
    let mut i = 0;
    while i < bytes.len() {
        let mut matched_end = None;
        for prefix in PREFIXES {
            if text[i..].starts_with(prefix) {
                let mut pos = i + prefix.len();
                let start = pos;
                while pos < bytes.len() && bytes[pos].is_ascii_digit() {
                    pos += 1;
                }
                if pos > start {
                    while pos + 1 < bytes.len()
                        && bytes[pos] == b'.'
                        && bytes[pos + 1].is_ascii_digit()
                    {
                        pos += 1;
                        while pos < bytes.len() && bytes[pos].is_ascii_digit() {
                            pos += 1;
                        }
                    }
                    if pos < bytes.len() && bytes[pos] == b'.' {
                        matched_end = Some(pos + 1);
                        break;
                    }
                }
            }
        }
        if let Some(end) = matched_end {
            out.push_str(NEUTRAL_IDENTITY_LINE);
            i = end;
        } else {
            let ch = text[i..].chars().next().unwrap_or('\0');
            out.push(ch);
            i += ch.len_utf8();
        }
    }
    out
}

pub fn neutralize_borrowed_instructions(alias: &mut RawEntry) {
    if let Some(base) = alias.get("base_instructions").and_then(Value::as_str) {
        let neutralized = neutralize_identity(base);
        alias.insert("base_instructions".to_string(), Value::String(neutralized));
    }
    if let Some(messages) = alias
        .get_mut("model_messages")
        .and_then(Value::as_object_mut)
        && let Some(template) = messages
            .get("instructions_template")
            .and_then(Value::as_str)
    {
        let neutralized = neutralize_identity(template);
        messages.insert(
            "instructions_template".to_string(),
            Value::String(neutralized),
        );
    }
}
