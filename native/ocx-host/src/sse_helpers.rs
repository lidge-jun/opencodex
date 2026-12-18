use bytes::{Bytes, BytesMut};
use ocx_protocol::{SseFrame, TerminalKind};
use serde_json::{Value, json};

use crate::state::UsageTotals;

const RETRYABLE_ERROR_CODES: &[&str] = &[
    "server_is_overloaded",
    "overloaded",
    "rate_limit_exceeded",
    "too_many_requests",
    "service_unavailable",
    "internal_error",
    "upstream_overloaded",
    "temporarily_unavailable",
];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BareErrorEvidence {
    pub status: u16,
    pub error_type: String,
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreOutputSseError {
    pub status: u16,
    pub code: Option<String>,
    pub retryable: bool,
}

pub fn is_retryable_http_status(status: u16) -> bool {
    status == 429 || status == 529 || (500..=599).contains(&status)
}

pub fn is_retryable_error_code(code: &str) -> bool {
    let lower = code.trim().to_ascii_lowercase();
    RETRYABLE_ERROR_CODES.iter().any(|c| *c == lower)
}

pub fn frame_to_bytes(frame: &SseFrame) -> Bytes {
    let mut buf = BytesMut::with_capacity(frame.block.len() + frame.delimiter.len());
    buf.extend_from_slice(&frame.block);
    buf.extend_from_slice(frame.delimiter);
    buf.freeze()
}

pub fn extract_usage_from_json(value: &Value) -> Option<UsageTotals> {
    let usage = value
        .get("response")
        .and_then(|r| r.get("usage"))
        .or_else(|| value.get("usage"))?;
    let obj = usage.as_object()?;
    let input = obj.get("input_tokens").and_then(Value::as_u64);
    let output = obj.get("output_tokens").and_then(Value::as_u64);
    let total = obj.get("total_tokens").and_then(Value::as_u64);
    if input.is_none() && output.is_none() && total.is_none() {
        return None;
    }
    Some(UsageTotals::from_counts(
        input.unwrap_or(0),
        output.unwrap_or(0),
        total,
    ))
}

pub fn extract_error_code_from_json(value: &Value) -> Option<String> {
    let candidates = [
        value
            .get("response")
            .and_then(|r| r.get("error"))
            .and_then(|e| e.get("code")),
        value
            .get("response")
            .and_then(|r| r.get("last_error"))
            .and_then(|e| e.get("code")),
        value.get("error").and_then(|e| e.get("code")),
        value.get("code"),
    ];
    for candidate in candidates {
        if let Some(code) = candidate.and_then(Value::as_str)
            && !code.trim().is_empty()
        {
            return Some(code.trim().to_owned());
        }
    }
    None
}

pub fn extract_error_status_from_json(value: &Value) -> Option<u16> {
    let candidates = [
        value.get("status"),
        value.get("error").and_then(|e| e.get("status")),
        value
            .get("response")
            .and_then(|r| r.get("error"))
            .and_then(|e| e.get("status")),
    ];
    for candidate in candidates {
        if let Some(num) = candidate.and_then(Value::as_u64)
            && (400..=599).contains(&num)
        {
            return Some(num as u16);
        }
    }
    None
}

pub fn extract_bare_error_evidence(
    event_name: Option<&str>,
    data: &str,
) -> Option<BareErrorEvidence> {
    let parsed: Value = serde_json::from_str(data).ok()?;
    let ev_type = parsed.get("type").and_then(Value::as_str);
    if ev_type != Some("error") && event_name != Some("error") {
        return None;
    }
    let err_obj = parsed.get("error").filter(|v| v.is_object()).unwrap_or(&parsed);
    let code = extract_error_code_from_json(&parsed).unwrap_or_else(|| "upstream_error".to_owned());
    let error_type = err_obj
        .get("type")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("server_error")
        .to_owned();
    let message = err_obj
        .get("message")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .unwrap_or("Upstream stream error")
        .to_owned();
    let status = extract_error_status_from_json(&parsed).unwrap_or_else(|| {
        if code.eq_ignore_ascii_case("server_is_overloaded") {
            503
        } else if code.eq_ignore_ascii_case("rate_limit_exceeded") {
            429
        } else {
            502
        }
    });
    Some(BareErrorEvidence {
        status,
        error_type,
        code,
        message,
    })
}

pub fn classify_pre_output_sse_error(
    event_name: Option<&str>,
    data: &str,
) -> Option<PreOutputSseError> {
    let parsed: Value = serde_json::from_str(data).ok()?;
    let ev_type = parsed.get("type").and_then(Value::as_str);
    let is_error_event = ev_type == Some("error") || event_name == Some("error");
    let is_failed_event = ev_type == Some("response.failed");
    if !is_error_event && !is_failed_event {
        return None;
    }

    if is_failed_event {
        let root_has_output = parsed
            .get("output")
            .and_then(Value::as_array)
            .is_some_and(|arr| !arr.is_empty());
        let nested_has_output = parsed
            .get("response")
            .and_then(|r| r.get("output"))
            .and_then(Value::as_array)
            .is_some_and(|arr| !arr.is_empty());
        if root_has_output || nested_has_output {
            return None;
        }
    }

    let code = extract_error_code_from_json(&parsed);
    let explicit_status = extract_error_status_from_json(&parsed);
    let retryable = explicit_status.is_some_and(is_retryable_http_status)
        || code.as_deref().is_some_and(is_retryable_error_code);
    let status = explicit_status.unwrap_or_else(|| {
        if code
            .as_deref()
            .is_some_and(|c| c.eq_ignore_ascii_case("server_is_overloaded"))
        {
            503
        } else if code
            .as_deref()
            .is_some_and(|c| c.eq_ignore_ascii_case("rate_limit_exceeded"))
        {
            429
        } else if retryable {
            502
        } else {
            400
        }
    });

    Some(PreOutputSseError {
        status,
        code,
        retryable,
    })
}

pub fn terminal_kind_str(kind: TerminalKind) -> &'static str {
    match kind {
        TerminalKind::Completed => "completed",
        TerminalKind::Failed => "failed",
        TerminalKind::Incomplete => "incomplete",
    }
}

pub fn synthetic_upstream_reset_sse(include_done: bool) -> Bytes {
    let payload = json!({
        "type": "response.failed",
        "response": {
            "status": "failed",
            "error": {
                "type": "upstream_error",
                "code": "upstream_reset",
                "message": "Upstream stream terminated unexpectedly"
            },
            "last_error": {
                "type": "upstream_error",
                "code": "upstream_reset",
                "message": "Upstream stream terminated unexpectedly"
            }
        }
    });
    format_sse_event("response.failed", &payload.to_string(), include_done)
}

pub fn synthetic_bare_error_failed_sse(err: &BareErrorEvidence, include_done: bool) -> Bytes {
    let payload = json!({
        "type": "response.failed",
        "response": {
            "status": "failed",
            "error": {
                "type": err.error_type,
                "code": err.code,
                "message": err.message
            },
            "last_error": {
                "type": err.error_type,
                "code": err.code,
                "message": err.message
            }
        }
    });
    format_sse_event("response.failed", &payload.to_string(), include_done)
}

pub fn synthetic_adapter_eof_sse(include_done: bool) -> Bytes {
    let payload = json!({
        "type": "response.incomplete",
        "response": {
            "status": "incomplete",
            "incomplete_details": {
                "reason": "adapter_eof"
            }
        }
    });
    format_sse_event("response.incomplete", &payload.to_string(), include_done)
}

fn format_sse_event(event_name: &str, json_payload: &str, include_done: bool) -> Bytes {
    let mut out = format!("event: {event_name}\ndata: {json_payload}\n\n");
    if include_done {
        out.push_str("data: [DONE]\n\n");
    }
    Bytes::from(out)
}

#[cfg(test)]
mod tests {
    use super::{
        classify_pre_output_sse_error, extract_bare_error_evidence, extract_usage_from_json,
        synthetic_adapter_eof_sse, synthetic_upstream_reset_sse,
    };

    #[test]
    fn classifies_pre_output_overload_and_extracts_usage() {
        let overload = r#"{"type":"error","status":503,"error":{"type":"server_error","code":"server_is_overloaded","message":"busy"}}"#;
        let pre = classify_pre_output_sse_error(Some("error"), overload).unwrap();
        assert!(pre.retryable);
        assert_eq!(pre.status, 503);
        assert_eq!(pre.code.as_deref(), Some("server_is_overloaded"));

        let non_retryable = r#"{"type":"response.failed","response":{"status":"failed","output":[],"error":{"code":"invalid_request_error","message":"bad"}}}"#;
        let pre_bad = classify_pre_output_sse_error(Some("response.failed"), non_retryable).unwrap();
        assert!(!pre_bad.retryable);
        assert_eq!(pre_bad.status, 400);

        let bare = extract_bare_error_evidence(Some("error"), overload).unwrap();
        assert_eq!(bare.status, 503);
        assert_eq!(bare.code, "server_is_overloaded");

        let completed: serde_json::Value = serde_json::from_str(
            r#"{"type":"response.completed","response":{"usage":{"input_tokens":12,"output_tokens":7,"total_tokens":19}}}"#,
        )
        .unwrap();
        let usage = extract_usage_from_json(&completed).unwrap();
        assert_eq!(usage.input_tokens, 12);
        assert_eq!(usage.output_tokens, 7);
        assert_eq!(usage.total_tokens, 19);
    }

    #[test]
    fn builds_synthetic_terminals_with_single_done() {
        let reset = String::from_utf8(synthetic_upstream_reset_sse(true).to_vec()).unwrap();
        assert!(reset.contains("event: response.failed\n"));
        assert!(reset.contains("upstream_reset"));
        assert_eq!(reset.matches("data: [DONE]\n\n").count(), 1);

        let eof = String::from_utf8(synthetic_adapter_eof_sse(true).to_vec()).unwrap();
        assert!(eof.contains("event: response.incomplete\n"));
        assert!(eof.contains("adapter_eof"));
        assert_eq!(eof.matches("data: [DONE]\n\n").count(), 1);
    }
}
