//! OpenAI-Chat parallel tools, tool choice, bracketed model suffix, and structured-output quirks.
//! Mirrors `src/adapters/openai-chat/parallel-tool-calls.ts`, `src/lib/model-suffix.ts`,
//! and `src/adapters/openai-chat/passthrough.ts`.

use ocx_wire::{JsonDoc, JsonObject, JsonValue};

use crate::definition::ProviderConfig;
use crate::resolve_merge::model_in_list;

const NVIDIA_NIM_BASE_URL: &str = "https://integrate.api.nvidia.com/v1";

/// Strips one trailing `[...]` group from a wire model id after trimming trailing whitespace.
pub fn strip_bracketed_model_suffix(model_id: &str) -> &str {
    let trimmed = model_id.trim_end();
    if !trimmed.ends_with(']') {
        return model_id;
    }
    let bytes = trimmed.as_bytes();
    let mut suffix_start: Option<usize> = None;
    let mut i = bytes.len().saturating_sub(1);
    while i > 0 {
        i -= 1;
        if bytes[i] == b']' {
            break;
        }
        if bytes[i] == b'[' {
            suffix_start = Some(i);
        }
    }
    match suffix_start {
        Some(start) => &trimmed[..start],
        None => model_id,
    }
}

pub fn apply_model_suffix_strip(doc: &mut JsonDoc, provider: &ProviderConfig) -> bool {
    if provider.model_suffix_bracket_strip != Some(true) {
        return false;
    }
    let Some(current) = doc.get("model").and_then(JsonValue::as_str) else {
        return false;
    };
    let stripped = strip_bracketed_model_suffix(current);
    if stripped == current {
        return false;
    }
    let owned = stripped.to_owned();
    let _ = doc.set("model", JsonValue::from(owned));
    true
}

/// Computes the `parallel_tool_calls` wire value or `None` to omit the field.
pub fn chat_parallel_tool_calls_wire_value(
    provider: &ProviderConfig,
    requested: Option<bool>,
) -> Option<bool> {
    if provider.parallel_tool_calls == Some(false) {
        let pinned = provider.base_url == NVIDIA_NIM_BASE_URL
            || provider.pin_parallel_tool_calls_false == Some(true);
        return pinned.then_some(false);
    }
    if provider.parallel_tool_calls == Some(true) {
        return Some(requested != Some(false));
    }
    if requested == Some(false) {
        Some(false)
    } else {
        None
    }
}

/// Applies `parallel_tool_calls` policy only when tools are present in the document.
pub fn apply_parallel_tool_calls(
    doc: &mut JsonDoc,
    provider: &ProviderConfig,
    requested: Option<bool>,
) -> bool {
    let has_tools = doc
        .get("tools")
        .and_then(JsonValue::as_array)
        .is_some_and(|arr| !arr.is_empty());
    if !has_tools {
        return false;
    }
    let effective_req =
        requested.or_else(|| doc.get("parallel_tool_calls").and_then(JsonValue::as_bool));
    match chat_parallel_tool_calls_wire_value(provider, effective_req) {
        Some(val) => {
            if doc.get("parallel_tool_calls").and_then(JsonValue::as_bool) == Some(val) {
                return false;
            }
            let _ = doc.set("parallel_tool_calls", JsonValue::Bool(val));
            true
        }
        None => doc.remove("parallel_tool_calls").ok().flatten().is_some(),
    }
}

/// Downgrades non-`none` `tool_choice` to `"auto"` for `autoToolChoiceOnlyModels`.
pub fn apply_auto_tool_choice_only(
    doc: &mut JsonDoc,
    provider: &ProviderConfig,
    model_id: &str,
) -> bool {
    if !model_in_list(provider.auto_tool_choice_only_models.as_deref(), model_id) {
        return false;
    }
    let Some(current) = doc.get("tool_choice") else {
        return false;
    };
    if current.as_str() == Some("none") || current.as_str() == Some("auto") {
        return false;
    }
    let _ = doc.set("tool_choice", JsonValue::from("auto"));
    true
}

/// Applies `noStructuredOutputModels` (exact match drops `response_format`) and
/// `noJsonSchemaModels` (exact match downgrades `json_schema` to `json_object`).
pub fn apply_structured_output_policy(
    doc: &mut JsonDoc,
    provider: &ProviderConfig,
    model_id: &str,
) -> bool {
    if provider
        .no_structured_output_models
        .as_deref()
        .is_some_and(|list| list.iter().any(|m| m == model_id))
    {
        return doc.remove("response_format").ok().flatten().is_some();
    }
    if provider
        .no_json_schema_models
        .as_deref()
        .is_some_and(|list| list.iter().any(|m| m == model_id))
        && doc
            .get("response_format")
            .and_then(JsonValue::as_object)
            .and_then(|o| o.get("type"))
            .and_then(JsonValue::as_str)
            == Some("json_schema")
    {
        let mut downgraded = JsonObject::new();
        downgraded.set("type", JsonValue::from("json_object"));
        let _ = doc.set("response_format", JsonValue::Object(downgraded));
        return true;
    }
    false
}
