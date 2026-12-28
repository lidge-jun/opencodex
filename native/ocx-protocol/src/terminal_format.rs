//! Normalized `event: response.failed` block formatters matching
//! `policyFailurePayload` (`src/server/relay.ts:750-795`),
//! `bareUpstreamError` (`src/server/bare-upstream-error.ts:84-135`),
//! `projectNativeTerminalReplayVeto` (`src/server/responses/native-terminal-replay.ts:19-45`),
//! and `ownedChatErrorPayload` (`src/lib/client-error-body.ts:7, 113-124`).

use std::collections::HashMap;

use crate::frame_buffer::SseFrame;
use crate::json_cursor::JsonCursor;
use crate::json_terminal_scan::{
    CYBER_POLICY_ERROR_CODE, CyberPolicyMatch, NON_REPLAYABLE_COMPLETION_MESSAGE,
    is_cyber_policy_message,
};
use crate::sse_block_rewrite::rewrite_policy_terminal_block;

/// `MAX_TAIL_ERROR_MESSAGE_CHARS` in `src/server/relay.ts:54` (UTF-16 code units).
const MAX_TAIL_ERROR_MESSAGE_UTF16_UNITS: usize = 512;

const OPENAI_ERROR_TYPES: &[&str] = &[
    "invalid_request_error",
    "authentication_error",
    "permission_error",
    "not_found_error",
    "rate_limit_error",
    "server_error",
    "upstream_error",
    "insufficient_quota",
    "client_cancelled",
    "cyber_policy",
    "model_not_allowed_for_key",
    "api_error",
    "overloaded_error",
];

fn is_terminal_refusal_code(code: &str) -> bool {
    matches!(
        code,
        CYBER_POLICY_ERROR_CODE | "misalignment_policy_violation" | "invalid_prompt" | "bio_policy"
    )
}

fn is_transport_failure_code(code: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "upstream_",
        "transport_",
        "network_",
        "connection_",
        "socket_",
        "adapter_",
        "stream_",
    ];
    PREFIXES.iter().any(|prefix| code.starts_with(prefix))
}

fn safety_refusal_code_from_message(text: &str) -> Option<&'static str> {
    let lower = text.to_ascii_lowercase();
    if lower.contains("flagged for possible biological risk") {
        return Some("bio_policy");
    }
    if lower.contains("blocked by our safety systems")
        || lower.contains("limited access to this content for safety reasons")
    {
        return Some("invalid_prompt");
    }
    None
}

/// Matches `recognizedUpstreamError` in `src/lib/recognized-upstream-error.ts:10-29`.
fn recognized_upstream_http_status(error_type: Option<&str>, code: Option<&str>) -> Option<u16> {
    let client_class = code.or(error_type);
    match client_class {
        Some("invalid_request_error") => return Some(400),
        Some("authentication_error") => return Some(401),
        Some("permission_error") => return Some(403),
        Some("not_found_error") => return Some(404),
        _ => {}
    }
    if let Some(c) = code
        && !matches!(
            c,
            "rate_limit_exceeded"
                | "rate_limit_error"
                | "server_is_overloaded"
                | "overloaded_error"
        )
    {
        return None;
    }
    if matches!(code, Some("rate_limit_exceeded" | "rate_limit_error"))
        || (code.is_none() && error_type == Some("rate_limit_error"))
    {
        return Some(429);
    }
    if matches!(code, Some("server_is_overloaded" | "overloaded_error"))
        || (code.is_none() && error_type == Some("overloaded_error"))
    {
        return Some(503);
    }
    None
}

/// Matches `httpStatusFromTerminalError({ type, code })` in `src/lib/errors.ts:786-841`.
fn http_status_from_terminal_error(error_type: Option<&str>, code: Option<&str>) -> u16 {
    if code == Some("spend_ledger_storage_unavailable") {
        return 503;
    }
    if matches!(code, Some("client_closed_request" | "client_cancelled")) {
        return 499;
    }
    if matches!(
        code,
        Some("upstream_response_refused" | "upstream_reset_replay_refused")
    ) {
        return 429;
    }
    if code == Some(CYBER_POLICY_ERROR_CODE) {
        return 400;
    }
    if let Some(status) = recognized_upstream_http_status(error_type, code) {
        return status;
    }
    if error_type == Some("rate_limit_error") || code == Some("rate_limit_exceeded") {
        return 429;
    }
    if error_type == Some("authentication_error") || code == Some("invalid_api_key") {
        return 401;
    }
    if error_type == Some("permission_error")
        || matches!(code, Some("permission_denied" | "subscription_required"))
    {
        return 403;
    }
    if error_type == Some("insufficient_quota") || code == Some("insufficient_quota") {
        return 429;
    }
    if error_type == Some("server_error") && code == Some("server_is_overloaded") {
        return 503;
    }
    if error_type == Some("invalid_request_error") {
        return 400;
    }
    if error_type == Some("proxy_error") {
        return 500;
    }
    if code == Some("upstream_stall_timeout") {
        return 504;
    }
    502
}

/// Matches `ownedChatErrorPayload` type/code normalization (`src/lib/client-error-body.ts:115-116`,
/// `src/server/responses/native-terminal-replay.ts:29-36`).
fn normalize_explicit_veto_error<'a>(
    error_type: Option<&'a str>,
    code: Option<&'a str>,
) -> (&'a str, Option<&'a str>) {
    let status = http_status_from_terminal_error(error_type, code);
    let safe_type = error_type
        .filter(|t| OPENAI_ERROR_TYPES.contains(t))
        .unwrap_or(match status {
            401 => "authentication_error",
            403 => "permission_error",
            429 => "rate_limit_error",
            s if s >= 500 => "server_error",
            _ => "invalid_request_error",
        });
    let safe_code = code.or(match status {
        401 => Some("invalid_api_key"),
        404 => Some("model_not_found"),
        429 => Some("rate_limit_exceeded"),
        _ => None,
    });
    (safe_type, safe_code)
}

/// Resolve the `(error_type, code)` pair for an explicit `retryable: false`
/// veto on a bare error envelope (`src/server/bare-upstream-error.ts:123-131`).
pub(crate) fn resolve_explicit_veto_class(
    is_bare_policy_terminal: bool,
    bare_type: Option<String>,
    bare_code: Option<String>,
    bare_message: Option<&str>,
) -> (Option<String>, Option<String>) {
    let refusal_code: Option<String> = if let Some(ref code) = bare_code
        && is_terminal_refusal_code(code)
    {
        Some(code.clone())
    } else if bare_message.is_none()
        || recognized_upstream_http_status(bare_type.as_deref(), bare_code.as_deref()).is_some()
        || bare_code.as_deref().is_some_and(is_transport_failure_code)
    {
        None
    } else if let Some(msg) = bare_message {
        if is_cyber_policy_message(msg) {
            Some(CYBER_POLICY_ERROR_CODE.to_owned())
        } else {
            safety_refusal_code_from_message(msg).map(str::to_owned)
        }
    } else {
        None
    };

    let policy_code = if is_bare_policy_terminal {
        Some(CYBER_POLICY_ERROR_CODE.to_owned())
    } else {
        refusal_code
    };
    if let Some(code) = policy_code {
        return (Some("invalid_request_error".to_owned()), Some(code));
    }
    (bare_type, bare_code)
}

/// Iteratively extract top-level `(decoded_key, raw_json_value_slice)` pairs
/// from a JSON object with JS last-key-wins deduplication and NO depth/node cap.
/// A key index keeps deduplication linear; `only` restricts collection to one key
/// while still validating the whole object.
fn extract_object_spans<'a>(src: &'a str, only: Option<&str>) -> Option<Vec<(String, &'a str)>> {
    let mut cursor = JsonCursor::new(src);
    cursor.skip_ws();
    if cursor.peek() != Some(b'{') {
        return None;
    }
    cursor.advance();
    cursor.skip_ws();
    let mut entries: Vec<(String, &str)> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    if cursor.peek() == Some(b'}') {
        cursor.advance();
        cursor.skip_ws();
        return cursor.is_eof().then_some(entries);
    }
    loop {
        cursor.skip_ws();
        let key = cursor.parse_string()?;
        cursor.skip_ws();
        if cursor.peek() != Some(b':') {
            return None;
        }
        cursor.advance();
        cursor.skip_ws();
        let val_start = cursor.pos();
        cursor.skip_value()?;
        let val_end = cursor.pos();
        let raw_val = &src[val_start..val_end];
        if only.is_some_and(|wanted| wanted != key) {
            // Not collected; the value was still validated above.
        } else if let Some(&slot) = index.get(&key) {
            entries[slot].1 = raw_val;
        } else {
            index.insert(key.clone(), entries.len());
            entries.push((key, raw_val));
        }
        cursor.skip_ws();
        match cursor.peek()? {
            b',' => cursor.advance(),
            b'}' => {
                cursor.advance();
                cursor.skip_ws();
                return cursor.is_eof().then_some(entries);
            }
            _ => return None,
        }
    }
}

fn is_json_number_slice(raw: &str) -> bool {
    matches!(raw.as_bytes().first(), Some(b'-' | b'0'..=b'9'))
}

/// Append a validated raw JSON value slice compacted onto a single SSE-safe line
/// (stripping ASCII JSON whitespace outside string literals while leaving
/// string contents untouched).
fn write_compact_raw_json(raw: &str, out: &mut String) {
    let bytes = raw.as_bytes();
    let mut i = 0;
    let mut in_string = false;
    let mut escaped = false;
    let mut run_start = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            i += 1;
            continue;
        }
        if b == b'"' {
            in_string = true;
            i += 1;
        } else if matches!(b, b' ' | b'\t' | b'\r' | b'\n') {
            if i > run_start {
                out.push_str(&raw[run_start..i]);
            }
            i += 1;
            run_start = i;
        } else {
            i += 1;
        }
    }
    if bytes.len() > run_start {
        out.push_str(&raw[run_start..]);
    }
}

fn write_error_object(err_type: &str, code: Option<&str>, message: &str, out: &mut String) {
    write_error_object_with(err_type, code, out, |out| write_json_escaped(message, out));
}

fn write_error_object_with(
    err_type: &str,
    code: Option<&str>,
    out: &mut String,
    write_message: impl FnOnce(&mut String),
) {
    out.push_str("{\"type\":");
    write_json_escaped(err_type, out);
    out.push_str(",\"code\":");
    match code {
        Some(c) => write_json_escaped(c, out),
        None => out.push_str("null"),
    }
    out.push_str(",\"message\":");
    write_message(out);
    out.push('}');
}

/// Build the client block for a cyber-policy terminal. A typed source keeps its
/// own non-data lines (`rewritePolicyTerminalBlock`, `src/server/relay.ts:414-420`);
/// an untyped envelope gets a fresh block so its diagnostic lines are not forwarded.
pub(crate) fn policy_terminal_block(
    policy: &CyberPolicyMatch,
    untyped: bool,
    original_payload: &str,
    original_block: &str,
) -> Vec<u8> {
    if untyped {
        return format_policy_failed_block(policy, true, original_payload);
    }
    let payload = policy_failed_payload(policy, false, original_payload);
    rewrite_policy_terminal_block(original_block, &payload).into_bytes()
}

/// Build a normalized `event: response.failed` block for a cyber-policy terminal.
///
/// Uses an iterative raw-span extractor so valid typed JSON snapshots of
/// arbitrary depth or node count preserve `response` (`id`, `model`, `output`,
/// `usage`, etc.) and root metadata (`sequence_number`, etc.), while untyped
/// envelopes drop diagnostics and retain only numeric `sequence_number`.
pub(crate) fn format_policy_failed_block(
    policy: &CyberPolicyMatch,
    untyped: bool,
    original_payload: &str,
) -> Vec<u8> {
    let mut out = String::from("event: response.failed\ndata: ");
    out.push_str(&policy_failed_payload(policy, untyped, original_payload));
    out.into_bytes()
}

/// `policyFailurePayload` in `src/server/relay.ts:750-795`.
fn policy_failed_payload(
    policy: &CyberPolicyMatch,
    untyped: bool,
    original_payload: &str,
) -> String {
    let error_type = if untyped {
        CYBER_POLICY_ERROR_CODE
    } else {
        policy.error_type.as_str()
    };
    // The public diagnostic is bounded once and the same value fills `error` and
    // `last_error`. This crate holds no credential mask (TS `guardBareCopy`); a
    // caller that has one must apply it before this bound.
    let mut error_json = String::new();
    write_error_object_with(
        error_type,
        Some(CYBER_POLICY_ERROR_CODE),
        &mut error_json,
        |out| {
            write_json_escaped_utf16_prefix(
                &policy.message,
                MAX_TAIL_ERROR_MESSAGE_UTF16_UNITS,
                out,
            );
        },
    );

    let root_spans = extract_object_spans(original_payload, untyped.then_some("sequence_number"));
    let resp_spans = if !untyped {
        root_spans
            .as_ref()
            .and_then(|entries| entries.iter().find(|(k, _)| k == "response"))
            .and_then(|(_, raw)| extract_object_spans(raw, None))
    } else {
        None
    };

    let mut out = String::from("{");
    let mut need_comma = false;
    if let Some(entries) = root_spans.as_ref() {
        if untyped {
            if let Some((_, seq_raw)) = entries.iter().find(|(k, _)| k == "sequence_number")
                && is_json_number_slice(seq_raw)
            {
                out.push_str("\"sequence_number\":");
                write_compact_raw_json(seq_raw, &mut out);
                need_comma = true;
            }
        } else {
            for (k, raw_val) in entries {
                if matches!(
                    k.as_str(),
                    "type" | "response" | "error" | "last_error" | "retryable"
                ) {
                    continue;
                }
                if need_comma {
                    out.push(',');
                }
                write_json_escaped(k, &mut out);
                out.push(':');
                write_compact_raw_json(raw_val, &mut out);
                need_comma = true;
            }
        }
    }
    if need_comma {
        out.push(',');
    }
    out.push_str("\"type\":\"response.failed\",\"retryable\":false,\"response\":{");
    let mut resp_comma = false;
    if let Some(entries) = resp_spans.as_ref() {
        for (k, raw_val) in entries {
            if matches!(
                k.as_str(),
                "incomplete_details" | "status" | "error" | "last_error" | "retryable"
            ) {
                continue;
            }
            if resp_comma {
                out.push(',');
            }
            write_json_escaped(k, &mut out);
            out.push(':');
            write_compact_raw_json(raw_val, &mut out);
            resp_comma = true;
        }
    }
    if resp_comma {
        out.push(',');
    }
    out.push_str("\"status\":\"failed\",\"error\":");
    out.push_str(&error_json);
    out.push_str(",\"last_error\":");
    out.push_str(&error_json);
    out.push_str(",\"retryable\":false}}");
    out
}

/// Build a normalized `event: response.failed` block for a replay-refusal or
/// explicit `retryable: false` veto on a bare error envelope.
pub(crate) fn format_replay_refusal_block(
    refusal_code: Option<&str>,
    explicit_error_type: Option<&str>,
    explicit_code: Option<&str>,
) -> Vec<u8> {
    let (err_type, code, message) = match refusal_code {
        Some("upstream_response_refused") => (
            "upstream_error",
            Some("upstream_response_refused"),
            "Upstream produced a non-replayable response refused by the proxy.",
        ),
        Some("upstream_reset_replay_refused") => (
            "upstream_error",
            Some("upstream_reset_replay_refused"),
            "Upstream connection reset before response; replay refused.",
        ),
        _ => {
            let (norm_type, norm_code) =
                normalize_explicit_veto_error(explicit_error_type, explicit_code);
            (norm_type, norm_code, NON_REPLAYABLE_COMPLETION_MESSAGE)
        }
    };
    let mut error_json = String::new();
    write_error_object(err_type, code, message, &mut error_json);
    let mut out = String::from(
        "event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"status\":\"failed\",\"error\":",
    );
    out.push_str(&error_json);
    out.push_str(",\"last_error\":");
    out.push_str(&error_json);
    out.push_str(",\"retryable\":false}}");
    out.into_bytes()
}

pub(crate) fn is_bare_done_block(block: &str) -> bool {
    let trimmed = block.trim();
    let Some(rest) = trimmed.strip_prefix("data:") else {
        return false;
    };
    rest.trim_matches(|ch| ch == ' ' || ch == '\t') == "[DONE]"
}

pub(crate) fn tail_frame(block: Vec<u8>) -> SseFrame {
    let delimiter: &'static [u8] = if block.windows(2).any(|w| w == b"\r\n") {
        b"\r\n\r\n"
    } else {
        b"\n\n"
    };
    SseFrame {
        block,
        delimiter,
        continuation: false,
    }
}

fn write_json_escaped(input: &str, out: &mut String) {
    out.push('"');
    write_json_escaped_chars(input, out);
    out.push('"');
}

/// `JSON.stringify(text.slice(0, max_units))`: a slice that splits a surrogate
/// pair leaves a lone high surrogate, which `JSON.stringify` writes as `\\udXXX`.
fn write_json_escaped_utf16_prefix(input: &str, max_units: usize, out: &mut String) {
    let mut units = 0usize;
    let mut end = input.len();
    let mut lone_high: Option<u16> = None;
    for (idx, ch) in input.char_indices() {
        let width = ch.len_utf16();
        if units + width > max_units {
            end = idx;
            if units < max_units {
                let mut pair = [0u16; 2];
                lone_high = Some(ch.encode_utf16(&mut pair)[0]);
            }
            break;
        }
        units += width;
    }
    out.push('"');
    write_json_escaped_chars(&input[..end], out);
    if let Some(high) = lone_high {
        out.push_str(&format!("\\u{high:04x}"));
    }
    out.push('"');
}

fn write_json_escaped_chars(input: &str, out: &mut String) {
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
}
