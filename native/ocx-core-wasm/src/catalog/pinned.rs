//! Embedded built-in pinned native catalog JSON snapshots and identity neutralization.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::OnceLock;

use serde_json::Value;

use super::types::RawEntry;

const UPSTREAM_MODELS_JSON: &str = include_str!("../../../../src/codex/data/upstream-models.json");
const ROSTER_PINNED_MODELS_JSON: &str =
    include_str!("../../../../src/codex/data/roster-pinned-models.json");
const GENERATED_MODEL_METADATA_TS: &str =
    include_str!("../../../../src/generated/model-metadata.ts");

#[derive(Debug, Clone)]
pub struct BuiltinGeneratedMeta {
    pub context_window: Option<u64>,
    pub input: Option<Vec<String>>,
}

struct GeneratedMetadataTable {
    aliases: BTreeMap<String, String>,
    rows: BTreeMap<String, BTreeMap<String, BuiltinGeneratedMeta>>,
    lower_rows: BTreeMap<String, BTreeMap<String, BuiltinGeneratedMeta>>,
}

fn should_case_fold_metadata_model_id(provider: &str) -> bool {
    matches!(
        provider,
        "alibaba-token-plan-intl" | "minimax" | "minimax-cn"
    )
}

fn parse_generated_metadata_table() -> GeneratedMetadataTable {
    let mut aliases = BTreeMap::new();
    let alias_marker = "const PROVIDER_ALIASES: Record<string, string> = ";
    if let Some(start) = GENERATED_MODEL_METADATA_TS.find(alias_marker) {
        let rest = &GENERATED_MODEL_METADATA_TS[start + alias_marker.len()..];
        if let Some(end) = rest.find(" as const;")
            && let Ok(parsed) = serde_json::from_str::<BTreeMap<String, String>>(&rest[..end])
        {
            aliases = parsed;
        }
    }
    let mut rows: BTreeMap<String, BTreeMap<String, BuiltinGeneratedMeta>> = BTreeMap::new();
    let mut lower_rows: BTreeMap<String, BTreeMap<String, BuiltinGeneratedMeta>> = BTreeMap::new();
    let data_marker = "const DATA: Record<string, readonly Row[]> = {";
    if let Some(start) = GENERATED_MODEL_METADATA_TS.find(data_marker) {
        let rest = &GENERATED_MODEL_METADATA_TS[start + data_marker.len()..];
        let body = rest.split("\n};").next().unwrap_or("");
        for line in body.lines() {
            let trimmed = line.trim();
            if !trimmed.starts_with('"') {
                continue;
            }
            let Some((provider_json, array_part)) = trimmed.split_once(": ") else {
                continue;
            };
            let Ok(provider) = serde_json::from_str::<String>(provider_json) else {
                continue;
            };
            let array_json = array_part.trim_end_matches(',');
            let Ok(entries) = serde_json::from_str::<Vec<Vec<Value>>>(array_json) else {
                continue;
            };
            let mut by_id = BTreeMap::new();
            let mut by_lower = BTreeMap::new();
            for row in entries {
                let Some(id) = row.first().and_then(Value::as_str) else {
                    continue;
                };
                let context_window = row.get(1).and_then(Value::as_u64);
                let input = row
                    .get(3)
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(|s| s.split(',').map(str::to_string).collect());
                let meta = BuiltinGeneratedMeta {
                    context_window,
                    input,
                };
                by_lower
                    .entry(id.to_ascii_lowercase())
                    .or_insert_with(|| meta.clone());
                by_id.insert(id.to_string(), meta);
            }
            rows.insert(provider.clone(), by_id);
            lower_rows.insert(provider, by_lower);
        }
    }
    GeneratedMetadataTable {
        aliases,
        rows,
        lower_rows,
    }
}

pub fn generated_model_metadata(
    provider: &str,
    model_id: &str,
) -> Option<&'static BuiltinGeneratedMeta> {
    static TABLE: OnceLock<GeneratedMetadataTable> = OnceLock::new();
    let table = TABLE.get_or_init(parse_generated_metadata_table);
    let resolved = table
        .aliases
        .get(provider)
        .or_else(|| table.aliases.get(&provider.to_ascii_lowercase()))?;
    table.rows.get(resolved)?.get(model_id).or_else(|| {
        should_case_fold_metadata_model_id(provider)
            .then(|| {
                table
                    .lower_rows
                    .get(resolved)
                    .and_then(|m| m.get(&model_id.to_ascii_lowercase()))
            })
            .flatten()
    })
}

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
