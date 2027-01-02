//! Model reasoning capability resolution and Responses compatibility origin tracking.
//! Mirrors `src/providers/reasoning-capabilities.ts` and `src/providers/declared-model-capabilities.ts`.

use std::collections::HashMap;

use crate::definition::{ModelCapabilities, ProviderConfig};
use crate::ordered_map::OrderedMap;
use crate::resolve_merge::{legacy_model_value, model_in_list};

pub const REASONING_CAPABILITY_FIELDS: &[&str] = &[
    "supportsReasoning",
    "supportsThinkingToggle",
    "supportsReasoningEffort",
    "defaultThinkingEnabled",
];

pub const RESPONSE_COMPATIBILITY_CAPABILITY_FIELDS: &[&str] = &[
    "responsesOutputEncryptedContent",
    "responsesWebSearchContentTypes",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ReasoningCapabilities {
    pub supports_reasoning: Option<bool>,
    pub supports_thinking_toggle: Option<bool>,
    pub supports_reasoning_effort: Option<bool>,
    pub default_thinking_enabled: Option<bool>,
}

impl ReasoningCapabilities {
    pub fn field(&self, name: &str) -> Option<bool> {
        match name {
            "supportsReasoning" => self.supports_reasoning,
            "supportsThinkingToggle" => self.supports_thinking_toggle,
            "supportsReasoningEffort" => self.supports_reasoning_effort,
            "defaultThinkingEnabled" => self.default_thinking_enabled,
            _ => None,
        }
    }
}

/// Tracks which exact-model Responses compatibility fields were inherited from the registry.
#[derive(Debug, Clone, Default)]
pub struct CapabilityOriginMap {
    inherited: HashMap<(String, &'static str), bool>,
}

impl CapabilityOriginMap {
    pub fn mark_inherited(&mut self, model_id: &str, field: &'static str, value: bool) {
        self.inherited.insert((model_id.to_owned(), field), value);
    }

    pub fn is_inherited(&self, model_id: &str, field: &'static str, current: Option<bool>) -> bool {
        match current {
            Some(val) => self.inherited.get(&(model_id.to_owned(), field)) == Some(&val),
            None => false,
        }
    }
}

pub fn exact_model_capability(
    rows: Option<&OrderedMap<ModelCapabilities>>,
    model_id: &str,
    field: &str,
) -> Option<bool> {
    let row = rows?.get(model_id)?;
    match field {
        "responsesOutputEncryptedContent" => row.responses_output_encrypted_content,
        "responsesWebSearchContentTypes" => row.responses_web_search_content_types,
        _ => None,
    }
}

/// Match legacy fields case-insensitively while keeping Responses declarations on exact rows.
pub fn declared_model_capabilities(
    rows: Option<&OrderedMap<ModelCapabilities>>,
    model_id: &str,
) -> Option<ModelCapabilities> {
    let rows = rows?;
    if let Some(exact) = rows.get(model_id) {
        if exact.has_legacy_capability_field() || !exact.has_response_compatibility_field() {
            return Some(exact.clone());
        }
        let lower = model_id.to_lowercase();
        let folded = rows
            .iter()
            .find(|(id, row)| {
                *id != model_id
                    && id.to_lowercase() == lower
                    && (row.has_legacy_capability_field()
                        || !row.has_response_compatibility_field())
            })
            .map(|(_, row)| row);
        return Some(match folded {
            Some(f) => {
                let mut combined = f.legacy_only();
                if exact.responses_output_encrypted_content.is_some() {
                    combined.responses_output_encrypted_content =
                        exact.responses_output_encrypted_content;
                }
                if exact.responses_web_search_content_types.is_some() {
                    combined.responses_web_search_content_types =
                        exact.responses_web_search_content_types;
                }
                combined
            }
            None => exact.clone(),
        });
    }
    let lower = model_id.to_lowercase();
    let folded = rows
        .iter()
        .find(|(id, row)| {
            id.to_lowercase() == lower
                && (row.has_legacy_capability_field() || !row.has_response_compatibility_field())
        })
        .map(|(_, row)| row)?;
    if !folded.has_response_compatibility_field() {
        return Some(folded.clone());
    }
    let legacy = folded.legacy_only();
    if legacy.has_legacy_capability_field() {
        Some(legacy)
    } else {
        None
    }
}

/// Keep legacy fields on the folded row and overlay Responses declarations at exact model ids.
pub fn merge_reasoning_model_capabilities(
    registry: Option<&OrderedMap<ModelCapabilities>>,
    explicit: Option<&OrderedMap<ModelCapabilities>>,
) -> (Option<OrderedMap<ModelCapabilities>>, CapabilityOriginMap) {
    let mut origins = CapabilityOriginMap::default();
    if registry.is_none() && explicit.is_none() {
        return (None, origins);
    }

    struct LegacyBucket {
        key: String,
        capabilities: ModelCapabilities,
        has_legacy_row: bool,
    }
    let mut legacy_order: Vec<String> = Vec::new();
    let mut legacy_by_model: HashMap<String, LegacyBucket> = HashMap::new();
    let mut exact_rows: OrderedMap<(Option<bool>, Option<bool>)> = OrderedMap::new();

    for rows in [registry, explicit].into_iter().flatten() {
        for (id, row) in rows.iter() {
            let normalized_id = id.to_lowercase();
            let legacy = row.legacy_only();
            let row_is_legacy = row.is_legacy_row();
            if let Some(prev) = legacy_by_model.get_mut(&normalized_id) {
                if !prev.has_legacy_row && row_is_legacy {
                    prev.key = id.to_owned();
                }
                prev.capabilities.merge_legacy_from(&legacy);
                prev.has_legacy_row = prev.has_legacy_row || row_is_legacy;
            } else {
                legacy_order.push(normalized_id.clone());
                legacy_by_model.insert(
                    normalized_id,
                    LegacyBucket {
                        key: id.to_owned(),
                        capabilities: legacy,
                        has_legacy_row: row_is_legacy,
                    },
                );
            }
            if row.responses_output_encrypted_content.is_some()
                || row.responses_web_search_content_types.is_some()
            {
                let mut pair = exact_rows.get(id).copied().unwrap_or((None, None));
                if row.responses_output_encrypted_content.is_some() {
                    pair.0 = row.responses_output_encrypted_content;
                }
                if row.responses_web_search_content_types.is_some() {
                    pair.1 = row.responses_web_search_content_types;
                }
                exact_rows.insert(id.to_owned(), pair);
            }
        }
    }

    let mut merged = OrderedMap::new();
    for norm in legacy_order {
        if let Some(bucket) = legacy_by_model.remove(&norm) {
            merged.insert(bucket.key, bucket.capabilities);
        }
    }
    for (id, &(enc, ws)) in exact_rows.iter() {
        let mut row = merged.get(id).cloned().unwrap_or_default();
        if let Some(v) = enc {
            row.responses_output_encrypted_content = Some(v);
            if exact_model_capability(explicit, id, "responsesOutputEncryptedContent").is_none() {
                origins.mark_inherited(id, "responsesOutputEncryptedContent", v);
            }
        }
        if let Some(v) = ws {
            row.responses_web_search_content_types = Some(v);
            if exact_model_capability(explicit, id, "responsesWebSearchContentTypes").is_none() {
                origins.mark_inherited(id, "responsesWebSearchContentTypes", v);
            }
        }
        merged.insert(id.to_owned(), row);
    }

    (Some(merged), origins)
}

const STRENGTHS: &[&str] = &["minimal", "low", "medium", "high", "xhigh", "max", "ultra"];

pub fn reasoning_capabilities_from_config(
    provider: &ProviderConfig,
    model_id: &str,
    model_capabilities_override: Option<&ModelCapabilities>,
) -> ReasoningCapabilities {
    if model_in_list(provider.no_reasoning_models.as_deref(), model_id) {
        return ReasoningCapabilities {
            supports_reasoning: Some(false),
            supports_thinking_toggle: Some(false),
            supports_reasoning_effort: Some(false),
            default_thinking_enabled: Some(false),
        };
    }

    let declared = match model_capabilities_override {
        Some(ov) => {
            let mut base =
                declared_model_capabilities(provider.model_capabilities.as_ref(), model_id)
                    .unwrap_or_default();
            base.merge_legacy_from(ov);
            if ov.responses_output_encrypted_content.is_some() {
                base.responses_output_encrypted_content = ov.responses_output_encrypted_content;
            }
            if ov.responses_web_search_content_types.is_some() {
                base.responses_web_search_content_types = ov.responses_web_search_content_types;
            }
            Some(base)
        }
        None => declared_model_capabilities(provider.model_capabilities.as_ref(), model_id),
    };

    let mut result = ReasoningCapabilities {
        supports_reasoning: declared.as_ref().and_then(|d| d.supports_reasoning),
        supports_thinking_toggle: declared.as_ref().and_then(|d| d.supports_thinking_toggle),
        supports_reasoning_effort: declared.as_ref().and_then(|d| d.supports_reasoning_effort),
        default_thinking_enabled: declared.as_ref().and_then(|d| d.default_thinking_enabled),
    };

    let efforts = legacy_model_value(provider.model_reasoning_efforts.as_ref(), model_id)
        .map(Vec::as_slice)
        .or(provider.reasoning_efforts.as_deref());
    let effort_map = legacy_model_value(provider.model_reasoning_effort_map.as_ref(), model_id)
        .or(provider.reasoning_effort_map.as_ref());

    let effective_efforts: Option<Vec<&str>> = efforts.map(|list| {
        list.iter()
            .filter(|e| e.as_str() != "none")
            .map(|e| {
                effort_map
                    .and_then(|m| m.get(e.as_str()).map(String::as_str))
                    .unwrap_or(e.as_str())
            })
            .collect()
    });

    if result.supports_reasoning_effort.is_none()
        && effective_efforts
            .as_ref()
            .is_some_and(|list| list.iter().any(|e| STRENGTHS.contains(e)))
    {
        result.supports_reasoning_effort = Some(true);
    }

    if result.supports_reasoning.is_none()
        && (result.supports_thinking_toggle == Some(true)
            || result.supports_reasoning_effort == Some(true)
            || effective_efforts.as_ref().is_some_and(|list| {
                list.iter()
                    .any(|e| STRENGTHS.contains(e) || *e == "enabled" || *e == "adaptive")
            })
            || model_in_list(provider.thinking_budget_models.as_deref(), model_id))
    {
        result.supports_reasoning = Some(true);
    }

    if result.supports_reasoning == Some(false) {
        result.supports_thinking_toggle = Some(false);
        result.supports_reasoning_effort = Some(false);
        result.default_thinking_enabled = Some(false);
    }

    result
}
