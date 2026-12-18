//! Validation for pre-output Responses lifecycle control snapshots,
//! matching `snapshotMetadataIsSafe` in `src/server/responses/combo-stream-preflight.ts`.

use crate::json_lite::JsonValue;

const MAX_TOOL_NODES: usize = 4096;
const MAX_TOOL_DEPTH: usize = 4;

const PRE_OUTPUT_EVENT_FIELDS: &[&str] = &[
    "type",
    "response",
    "sequence_number",
    "replayUnsafe",
    "error",
    "last_error",
    "incomplete_details",
    "status",
    "output",
    "item",
    "delta",
    "content",
    "message",
    "code",
];

const PRE_OUTPUT_SNAPSHOT_FIELDS: &[&str] = &[
    "id",
    "object",
    "created_at",
    "completed_at",
    "status",
    "model",
    "output",
    "error",
    "last_error",
    "incomplete_details",
    "usage",
    "background",
    "instructions",
    "max_output_tokens",
    "max_tool_calls",
    "metadata",
    "parallel_tool_calls",
    "previous_response_id",
    "prompt",
    "prompt_cache_key",
    "prompt_cache_retention",
    "reasoning",
    "safety_identifier",
    "service_tier",
    "store",
    "temperature",
    "text",
    "tool_choice",
    "tools",
    "top_p",
    "top_logprobs",
    "truncation",
    "user",
    "end_turn",
    "replayUnsafe",
];

const PRE_OUTPUT_STRING_FIELDS: &[&str] = &[
    "id",
    "object",
    "model",
    "prompt_cache_key",
    "prompt_cache_retention",
    "safety_identifier",
    "service_tier",
    "truncation",
    "user",
    "instructions",
];

const PRE_OUTPUT_NUMBER_FIELDS: &[&str] = &[
    "created_at",
    "max_output_tokens",
    "max_tool_calls",
    "temperature",
    "top_p",
    "top_logprobs",
];

pub(crate) fn output_field_is_empty(field: Option<&JsonValue>) -> bool {
    match field {
        None => true,
        Some(v) => v.as_array().is_some_and(|arr| arr.is_empty()),
    }
}

pub(crate) fn pre_output_control_is_safe(payload: &JsonValue) -> bool {
    let Some(entries) = payload.as_object() else {
        return false;
    };
    if entries
        .iter()
        .any(|(k, _)| !PRE_OUTPUT_EVENT_FIELDS.contains(&k.as_str()))
    {
        return false;
    }
    if let Some(seq) = payload.get("sequence_number") {
        let Some(n) = seq.as_f64() else {
            return false;
        };
        if n < 0.0 || n.fract() != 0.0 || n > 9_007_199_254_740_991.0 {
            return false;
        }
    }
    for forbidden in [
        "error",
        "last_error",
        "incomplete_details",
        "item",
        "delta",
        "content",
        "message",
        "code",
    ] {
        if payload.get(forbidden).is_some_and(|v| !v.is_null()) {
            return false;
        }
    }
    if conflicting_status(payload.get("status")) || !output_field_is_empty(payload.get("output")) {
        return false;
    }
    match payload.get("response") {
        None | Some(JsonValue::Null) => true,
        Some(snapshot) => snapshot_is_safe(snapshot),
    }
}

fn conflicting_status(status: Option<&JsonValue>) -> bool {
    match status {
        None | Some(JsonValue::Null) => false,
        Some(v) => !matches!(v.as_str(), Some("queued" | "in_progress")),
    }
}

fn record_with_only(value: &JsonValue, allowed: &[&str]) -> bool {
    value
        .as_object()
        .is_some_and(|entries| entries.iter().all(|(k, _)| allowed.contains(&k.as_str())))
}

fn optional_str(obj: &JsonValue, key: &str) -> bool {
    obj.get(key)
        .is_none_or(|v| v.is_null() || v.as_str().is_some())
}

fn snapshot_is_safe(snapshot: &JsonValue) -> bool {
    if !record_with_only(snapshot, PRE_OUTPUT_SNAPSHOT_FIELDS) {
        return false;
    }
    if !output_field_is_empty(snapshot.get("output")) || conflicting_status(snapshot.get("status"))
    {
        return false;
    }
    for forbidden in [
        "error",
        "last_error",
        "incomplete_details",
        "completed_at",
        "previous_response_id",
    ] {
        if snapshot.get(forbidden).is_some_and(|v| !v.is_null()) {
            return false;
        }
    }
    for false_only in ["end_turn", "background", "store"] {
        if let Some(val) = snapshot.get(false_only)
            && !val.is_null()
            && val.as_bool() != Some(false)
        {
            return false;
        }
    }
    if let Some(obj) = snapshot.get("object")
        && !obj.is_null()
        && obj.as_str() != Some("response")
    {
        return false;
    }
    if PRE_OUTPUT_STRING_FIELDS
        .iter()
        .any(|k| !optional_str(snapshot, k))
    {
        return false;
    }
    for key in PRE_OUTPUT_NUMBER_FIELDS {
        if let Some(val) = snapshot.get(key)
            && !val.is_null()
            && val.as_f64().is_none()
        {
            return false;
        }
    }
    if let Some(val) = snapshot.get("parallel_tool_calls")
        && !val.is_null()
        && val.as_bool().is_none()
    {
        return false;
    }
    if let Some(tools) = snapshot.get("tools")
        && !tools.is_null()
    {
        let mut remaining = MAX_TOOL_NODES;
        if !safe_snapshot_tools(tools, &mut remaining, 0) {
            return false;
        }
    }
    if let Some(prompt) = snapshot.get("prompt")
        && !prompt.is_null()
        && !safe_snapshot_prompt(prompt)
    {
        return false;
    }
    if let Some(choice) = snapshot.get("tool_choice")
        && !choice.is_null()
        && !safe_snapshot_tool_choice(choice)
    {
        return false;
    }
    if let Some(meta) = snapshot.get("metadata")
        && !meta.is_null()
        && meta
            .as_object()
            .is_none_or(|m| m.iter().any(|(_, v)| v.as_str().is_none()))
    {
        return false;
    }
    if let Some(usage) = snapshot.get("usage")
        && !usage.is_null()
        && !safe_snapshot_usage(usage)
    {
        return false;
    }
    if let Some(reasoning) = snapshot.get("reasoning")
        && !reasoning.is_null()
        && !safe_snapshot_reasoning(reasoning)
    {
        return false;
    }
    if let Some(text) = snapshot.get("text")
        && !text.is_null()
        && !safe_snapshot_text(text)
    {
        return false;
    }
    true
}

fn safe_snapshot_tools(value: &JsonValue, remaining: &mut usize, depth: usize) -> bool {
    if depth > MAX_TOOL_DEPTH {
        return false;
    }
    let Some(items) = value.as_array() else {
        return false;
    };
    for tool in items {
        if *remaining == 0 {
            return false;
        }
        *remaining -= 1;
        if tool.as_object().is_none() {
            return false;
        }
        match tool.get("type").and_then(JsonValue::as_str) {
            Some("function") => {
                let ok = record_with_only(
                    tool,
                    &["type", "name", "description", "parameters", "strict"],
                ) && tool.get("name").and_then(JsonValue::as_str).is_some()
                    && optional_str(tool, "description")
                    && tool
                        .get("parameters")
                        .is_none_or(|v| v.is_null() || v.as_object().is_some())
                    && tool
                        .get("strict")
                        .is_none_or(|v| v.is_null() || v.as_bool().is_some());
                if !ok {
                    return false;
                }
            }
            Some("custom") => {
                if !record_with_only(tool, &["type", "name", "description", "format"])
                    || tool.get("name").and_then(JsonValue::as_str).is_none()
                    || !optional_str(tool, "description")
                {
                    return false;
                }
                if let Some(fmt) = tool.get("format")
                    && !fmt.is_null()
                {
                    let ok = record_with_only(fmt, &["type", "syntax", "definition"])
                        && matches!(
                            fmt.get("type").and_then(JsonValue::as_str),
                            Some("text" | "grammar")
                        )
                        && optional_str(fmt, "syntax")
                        && optional_str(fmt, "definition");
                    if !ok {
                        return false;
                    }
                }
            }
            Some("tool_search") => {
                let ok = record_with_only(tool, &["type", "execution", "description"])
                    && tool.get("execution").and_then(JsonValue::as_str) == Some("client")
                    && optional_str(tool, "description");
                if !ok {
                    return false;
                }
            }
            Some("namespace") => {
                let ok = record_with_only(tool, &["type", "name", "description", "tools"])
                    && tool.get("name").and_then(JsonValue::as_str).is_some()
                    && optional_str(tool, "description")
                    && tool
                        .get("tools")
                        .is_some_and(|t| safe_snapshot_tools(t, remaining, depth + 1));
                if !ok {
                    return false;
                }
            }
            _ => return false,
        }
    }
    true
}

fn safe_snapshot_prompt(value: &JsonValue) -> bool {
    if !record_with_only(value, &["id", "version", "variables"])
        || value.get("id").and_then(JsonValue::as_str).is_none()
        || !optional_str(value, "version")
    {
        return false;
    }
    if let Some(vars) = value.get("variables")
        && !vars.is_null()
        && vars
            .as_object()
            .is_none_or(|m| m.iter().any(|(_, v)| v.as_str().is_none()))
    {
        return false;
    }
    true
}

fn safe_snapshot_tool_choice(value: &JsonValue) -> bool {
    if let Some(s) = value.as_str() {
        return matches!(s, "none" | "auto" | "required");
    }
    if !record_with_only(value, &["type", "name", "namespace", "function"])
        || !matches!(
            value.get("type").and_then(JsonValue::as_str),
            Some("function" | "custom" | "tool_search")
        )
        || !optional_str(value, "name")
        || !optional_str(value, "namespace")
    {
        return false;
    }
    if let Some(func) = value.get("function")
        && !func.is_null()
        && (!record_with_only(func, &["name"])
            || func.get("name").and_then(JsonValue::as_str).is_none())
    {
        return false;
    }
    true
}

fn safe_snapshot_usage(value: &JsonValue) -> bool {
    const KEYS: &[&str] = &[
        "input_tokens",
        "output_tokens",
        "total_tokens",
        "input_tokens_details",
        "output_tokens_details",
    ];
    if !record_with_only(value, KEYS) {
        return false;
    }
    for k in ["input_tokens", "output_tokens", "total_tokens"] {
        if let Some(v) = value.get(k)
            && !v.is_null()
            && !v.as_f64().is_some_and(|n| n >= 0.0)
        {
            return false;
        }
    }
    for (k, sub) in [
        ("input_tokens_details", "cached_tokens"),
        ("output_tokens_details", "reasoning_tokens"),
    ] {
        if let Some(d) = value.get(k)
            && !d.is_null()
            && d.as_object().is_none_or(|obj| {
                obj.iter()
                    .any(|(fk, fv)| fk != sub || !fv.as_f64().is_some_and(|n| n >= 0.0))
            })
        {
            return false;
        }
    }
    true
}

fn safe_snapshot_reasoning(value: &JsonValue) -> bool {
    const KEYS: &[&str] = &["effort", "summary", "generate_summary"];
    const EFFORTS: &[&str] = &["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    const SUMMARIES: &[&str] = &["auto", "concise", "detailed"];
    let Some(entries) = value.as_object() else {
        return false;
    };
    entries.iter().all(|(k, v)| {
        KEYS.contains(&k.as_str())
            && (v.is_null()
                || v.as_str().is_some_and(|s| match k.as_str() {
                    "effort" => EFFORTS.contains(&s),
                    _ => SUMMARIES.contains(&s),
                }))
    })
}

fn safe_snapshot_text(value: &JsonValue) -> bool {
    if !record_with_only(value, &["format", "verbosity"]) || !optional_str(value, "verbosity") {
        return false;
    }
    if let Some(fmt) = value.get("format")
        && !fmt.is_null()
    {
        if !record_with_only(fmt, &["type", "name", "description", "schema", "strict"]) {
            return false;
        }
        if !matches!(
            fmt.get("type").and_then(JsonValue::as_str),
            Some("text" | "json_object" | "json_schema")
        ) {
            return false;
        }
        if !optional_str(fmt, "name") || !optional_str(fmt, "description") {
            return false;
        }
        if let Some(schema) = fmt.get("schema")
            && !schema.is_null()
            && schema.as_object().is_none()
        {
            return false;
        }
        if let Some(strict) = fmt.get("strict")
            && !strict.is_null()
            && strict.as_bool().is_none()
        {
            return false;
        }
    }
    true
}
