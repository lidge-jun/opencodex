//! Validation for pre-output Responses lifecycle control snapshots,
//! matching `snapshotMetadataIsSafe` in `src/server/responses/combo-stream-preflight.ts`.

use crate::json_lite::JsonValue;

const PRE_OUTPUT_EVENT_FIELDS: &[&str] = &[
    "type",
    "response",
    "sequence_number",
    "replayUnsafe",
    "replay_unsafe",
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
    "replay_unsafe",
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

fn snapshot_is_safe(snapshot: &JsonValue) -> bool {
    let Some(entries) = snapshot.as_object() else {
        return false;
    };
    if entries
        .iter()
        .any(|(k, _)| !PRE_OUTPUT_SNAPSHOT_FIELDS.contains(&k.as_str()))
    {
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
    for key in PRE_OUTPUT_STRING_FIELDS {
        if let Some(val) = snapshot.get(key)
            && !val.is_null()
            && val.as_str().is_none()
        {
            return false;
        }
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

fn safe_snapshot_usage(value: &JsonValue) -> bool {
    let Some(entries) = value.as_object() else {
        return false;
    };
    const KEYS: &[&str] = &[
        "input_tokens",
        "output_tokens",
        "total_tokens",
        "input_tokens_details",
        "output_tokens_details",
    ];
    if entries.iter().any(|(k, _)| !KEYS.contains(&k.as_str())) {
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
    let Some(entries) = value.as_object() else {
        return false;
    };
    const KEYS: &[&str] = &["effort", "summary", "generate_summary"];
    const EFFORTS: &[&str] = &["none", "minimal", "low", "medium", "high", "xhigh", "max"];
    const SUMMARIES: &[&str] = &["auto", "concise", "detailed"];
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
    let Some(entries) = value.as_object() else {
        return false;
    };
    if entries
        .iter()
        .any(|(k, _)| !matches!(k.as_str(), "format" | "verbosity"))
    {
        return false;
    }
    if let Some(v) = value.get("verbosity")
        && !v.is_null()
        && v.as_str().is_none()
    {
        return false;
    }
    if let Some(fmt) = value.get("format")
        && !fmt.is_null()
    {
        let Some(fobj) = fmt.as_object() else {
            return false;
        };
        if fobj.iter().any(|(k, _)| {
            !matches!(
                k.as_str(),
                "type" | "name" | "description" | "schema" | "strict"
            )
        }) {
            return false;
        }
        if !matches!(
            fmt.get("type").and_then(JsonValue::as_str),
            Some("text" | "json_object" | "json_schema")
        ) {
            return false;
        }
    }
    true
}
