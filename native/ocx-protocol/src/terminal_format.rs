//! Normalized `event: response.failed` block formatters matching
//! `policyFailurePayload` (`src/server/relay.ts:750-795`) and
//! `projectNativeTerminalReplayVeto` (`src/server/responses/native-terminal-replay.ts:19-45`).

use crate::json_lite::{JsonValue, parse_json};
use crate::json_terminal_scan::{
    CYBER_POLICY_ERROR_CODE, CyberPolicyMatch, NON_REPLAYABLE_COMPLETION_MESSAGE,
};

/// Resolve the `(error_type, code)` pair for an explicit `retryable: false`
/// veto on a bare error envelope (`bare-upstream-error.ts:123-131`).
pub(crate) fn resolve_explicit_veto_class(
    is_policy: bool,
    bare_type: Option<String>,
    bare_code: Option<String>,
) -> (Option<String>, Option<String>) {
    if is_policy {
        return (
            Some("invalid_request_error".to_owned()),
            Some(CYBER_POLICY_ERROR_CODE.to_owned()),
        );
    }
    if let Some(ref code) = bare_code
        && matches!(
            code.as_str(),
            CYBER_POLICY_ERROR_CODE
                | "misalignment_policy_violation"
                | "invalid_prompt"
                | "bio_policy"
        )
    {
        return (Some("invalid_request_error".to_owned()), bare_code);
    }
    (bare_type, bare_code)
}

/// Deduplicate an object entry list with JS last-key-wins semantics while
/// filtering out keys that will be replaced.
fn copy_filtered_entries(
    entries: &[(String, JsonValue)],
    excluded: &[&str],
) -> Vec<(String, JsonValue)> {
    let mut out: Vec<(String, JsonValue)> = Vec::new();
    for (k, v) in entries {
        if excluded.contains(&k.as_str()) {
            continue;
        }
        if let Some(existing) = out.iter_mut().find(|(ek, _)| ek == k) {
            existing.1 = v.clone();
        } else {
            out.push((k.clone(), v.clone()));
        }
    }
    out
}

/// Build a normalized `event: response.failed` block for a cyber-policy terminal.
///
/// - For **untyped** envelopes: uses the default `cyber_policy` error type and
///   discards untyped diagnostic fields (retaining only numeric `sequence_number`
///   if present).
/// - For **typed** events (`response.incomplete` / `error`): preserves the
///   structured `error.type`, top-level metadata (such as `sequence_number`),
///   and the typed `response` snapshot (`id`, `model`, `output`, `usage`, etc.)
///   while stripping `incomplete_details` and replacing terminal/error fields.
pub(crate) fn format_policy_failed_block(
    policy: &CyberPolicyMatch,
    untyped: bool,
    original_payload: &str,
) -> Vec<u8> {
    let error_type = if untyped {
        CYBER_POLICY_ERROR_CODE
    } else {
        policy.error_type.as_str()
    };
    let error_obj = JsonValue::Object(vec![
        ("type".to_owned(), JsonValue::String(error_type.to_owned())),
        (
            "code".to_owned(),
            JsonValue::String(CYBER_POLICY_ERROR_CODE.to_owned()),
        ),
        (
            "message".to_owned(),
            JsonValue::String(policy.message.clone()),
        ),
    ]);

    let parsed = parse_json(original_payload);
    let root_entries = parsed.as_ref().and_then(JsonValue::as_object);

    let mut response_entries: Vec<(String, JsonValue)> = if !untyped
        && let Some(orig_resp) = parsed
            .as_ref()
            .and_then(|v| v.get("response"))
            .and_then(JsonValue::as_object)
    {
        copy_filtered_entries(
            orig_resp,
            &[
                "incomplete_details",
                "status",
                "error",
                "last_error",
                "retryable",
            ],
        )
    } else {
        Vec::new()
    };
    response_entries.push(("status".to_owned(), JsonValue::String("failed".to_owned())));
    response_entries.push(("error".to_owned(), error_obj.clone()));
    response_entries.push(("last_error".to_owned(), error_obj));
    response_entries.push(("retryable".to_owned(), JsonValue::Bool(false)));

    let mut out_root: Vec<(String, JsonValue)> = if let Some(entries) = root_entries {
        if untyped {
            if let Some(seq) = parsed.as_ref().and_then(|v| v.get("sequence_number"))
                && seq.as_f64().is_some()
            {
                vec![("sequence_number".to_owned(), seq.clone())]
            } else {
                Vec::new()
            }
        } else {
            copy_filtered_entries(
                entries,
                &["type", "response", "error", "last_error", "retryable"],
            )
        }
    } else {
        Vec::new()
    };
    out_root.push((
        "type".to_owned(),
        JsonValue::String("response.failed".to_owned()),
    ));
    out_root.push(("retryable".to_owned(), JsonValue::Bool(false)));
    out_root.push(("response".to_owned(), JsonValue::Object(response_entries)));

    let mut block = String::from("event: response.failed\ndata: ");
    serialize_json_value(&JsonValue::Object(out_root), &mut block);
    block.into_bytes()
}

/// Build a normalized `event: response.failed` block for a replay-refusal or
/// explicit `retryable: false` veto on a bare error envelope.
///
/// Keeps fixed diagnostics for the two configured replay-refusal codes, and
/// preserves the independently classified error identity (such as `cyber_policy`)
/// on explicit vetoes (`bare-upstream-error.ts:127-131`,
/// `native-terminal-replay.ts:27-39`).
pub(crate) fn format_replay_refusal_block(
    refusal_code: Option<&str>,
    explicit_error_type: Option<&str>,
    explicit_code: Option<&str>,
) -> Vec<u8> {
    let (err_type, code, message) = match refusal_code {
        Some("upstream_response_refused") => (
            "upstream_error",
            "upstream_response_refused",
            "Upstream produced a non-replayable response refused by the proxy.",
        ),
        Some("upstream_reset_replay_refused") => (
            "upstream_error",
            "upstream_reset_replay_refused",
            "Upstream connection reset before response; replay refused.",
        ),
        _ => (
            explicit_error_type.unwrap_or("upstream_error"),
            explicit_code.unwrap_or("upstream_server_error"),
            NON_REPLAYABLE_COMPLETION_MESSAGE,
        ),
    };
    let error_obj = JsonValue::Object(vec![
        ("type".to_owned(), JsonValue::String(err_type.to_owned())),
        ("code".to_owned(), JsonValue::String(code.to_owned())),
        ("message".to_owned(), JsonValue::String(message.to_owned())),
    ]);
    let response_obj = JsonValue::Object(vec![
        ("status".to_owned(), JsonValue::String("failed".to_owned())),
        ("error".to_owned(), error_obj.clone()),
        ("last_error".to_owned(), error_obj),
        ("retryable".to_owned(), JsonValue::Bool(false)),
    ]);
    let root_obj = JsonValue::Object(vec![
        (
            "type".to_owned(),
            JsonValue::String("response.failed".to_owned()),
        ),
        ("response".to_owned(), response_obj),
    ]);
    let mut block = String::from("event: response.failed\ndata: ");
    serialize_json_value(&root_obj, &mut block);
    block.into_bytes()
}

fn serialize_json_value(value: &JsonValue, out: &mut String) {
    match value {
        JsonValue::Null => out.push_str("null"),
        JsonValue::Bool(true) => out.push_str("true"),
        JsonValue::Bool(false) => out.push_str("false"),
        JsonValue::Number(n) => {
            if !n.is_finite() {
                out.push_str("null");
            } else if *n == 0.0 {
                out.push('0');
            } else {
                out.push_str(&n.to_string());
            }
        }
        JsonValue::String(s) => write_json_escaped(s, out),
        JsonValue::Array(items) => {
            out.push('[');
            for (idx, item) in items.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                serialize_json_value(item, out);
            }
            out.push(']');
        }
        JsonValue::Object(entries) => {
            out.push('{');
            for (idx, (key, val)) in entries.iter().enumerate() {
                if idx > 0 {
                    out.push(',');
                }
                write_json_escaped(key, out);
                out.push(':');
                serialize_json_value(val, out);
            }
            out.push('}');
        }
    }
}

fn write_json_escaped(input: &str, out: &mut String) {
    out.push('"');
    for ch in input.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\u{0008}' => out.push_str("\\b"),
            '\u{000C}' => out.push_str("\\f"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => {
                let code = c as u32;
                out.push_str(&format!("\\u{code:04x}"));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}
