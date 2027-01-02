use bytes::Bytes;
use ocx_protocol::{EventError, ObservedFrame, TerminalKind};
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
    pub detail: Option<String>,
    pub is_bare: bool,
}

pub fn is_retryable_http_status(status: u16) -> bool {
    status == 429 || status == 529 || (500..=599).contains(&status)
}

pub fn is_retryable_error_code(code: &str) -> bool {
    let lower = code.trim().to_ascii_lowercase();
    RETRYABLE_ERROR_CODES.iter().any(|c| *c == lower)
}

#[derive(Debug)]
pub struct HeldFrame {
    pub bytes: Bytes,
    pub terminal: bool,
}

impl From<ObservedFrame> for HeldFrame {
    fn from(frame: ObservedFrame) -> Self {
        let mut block = frame.frame.block;
        block.extend_from_slice(frame.frame.delimiter);
        Self {
            bytes: Bytes::from(block),
            terminal: frame.terminal.is_some(),
        }
    }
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

/// P1-HOST-4: Exact terminal HTTP status mapping matching `src/server/request-log.ts:1138-1159`
/// and `src/lib/errors.ts:786-825`.
pub fn status_for_terminal(
    kind: TerminalKind,
    explicit_status: Option<u16>,
    error_type: Option<&str>,
    error_code: Option<&str>,
    incomplete_reason: Option<&str>,
) -> u16 {
    match kind {
        TerminalKind::Completed => 200,
        TerminalKind::Incomplete => {
            if matches!(explicit_status, Some(429 | 402)) {
                return explicit_status.unwrap_or(502);
            }
            if incomplete_reason.is_some_and(|r| r == "max_output_tokens") {
                200
            } else {
                502
            }
        }
        TerminalKind::Failed => {
            if let Some(st) = explicit_status {
                return st;
            }
            classify_terminal_error_status(error_type, error_code)
        }
    }
}

fn classify_terminal_error_status(error_type: Option<&str>, error_code: Option<&str>) -> u16 {
    let ty = error_type.unwrap_or("").trim().to_ascii_lowercase();
    let code = error_code.unwrap_or("").trim().to_ascii_lowercase();
    if matches!(code.as_str(), "client_closed_request" | "client_cancelled") {
        return 499;
    }
    if matches!(
        code.as_str(),
        "upstream_response_refused"
            | "upstream_reset_replay_refused"
            | "rate_limit_exceeded"
            | "insufficient_quota"
    ) || matches!(ty.as_str(), "rate_limit_error" | "insufficient_quota")
    {
        return 429;
    }
    if ty == "authentication_error"
        || matches!(
            code.as_str(),
            "invalid_api_key" | "authentication_error" | "unauthorized"
        )
    {
        return 401;
    }
    if ty == "permission_error"
        || matches!(
            code.as_str(),
            "permission_denied" | "subscription_required" | "forbidden"
        )
    {
        return 403;
    }
    if matches!(
        code.as_str(),
        "server_is_overloaded" | "overloaded" | "service_unavailable"
    ) {
        return 503;
    }
    if code == "upstream_stall_timeout" {
        return 504;
    }
    if ty == "invalid_request_error"
        || matches!(
            code.as_str(),
            "invalid_request_error"
                | "context_length_exceeded"
                | "content_policy_violation"
                | "model_not_found"
                | "invalid_value"
                | "missing_required_parameter"
        )
    {
        return 400;
    }
    if ty == "proxy_error" {
        return 500;
    }
    502
}

pub fn extract_bare_error_evidence(error: &EventError) -> Option<BareErrorEvidence> {
    if !error.bare {
        return None;
    }
    let code = error.code.as_deref().unwrap_or("upstream_error");
    let error_type = error.error_type.as_deref().unwrap_or("server_error");
    Some(BareErrorEvidence {
        status: error
            .status
            .unwrap_or_else(|| classify_terminal_error_status(Some(error_type), Some(code))),
        error_type: error_type.to_owned(),
        code: code.to_owned(),
        message: error
            .message
            .as_deref()
            .unwrap_or("Upstream stream error")
            .to_owned(),
    })
}

pub fn classify_pre_output_sse_error(error: &EventError) -> Option<PreOutputSseError> {
    if error.has_output {
        return None;
    }
    let code = error.code.clone();
    let explicit_status = error.status;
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

    let detail = error.detail.as_deref().and_then(sanitize_reset_detail);
    Some(PreOutputSseError {
        is_bare: error.bare,
        detail,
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

pub fn synthetic_upstream_reset_sse(detail: Option<&str>, include_done: bool) -> Bytes {
    let message = match detail.and_then(sanitize_reset_detail) {
        Some(clean) => format!("Upstream stream terminated unexpectedly: {clean}"),
        None => "Upstream stream terminated unexpectedly".to_owned(),
    };
    let payload = json!({
        "type": "response.failed",
        "response": {
            "status": "failed",
            "error": {
                "type": "upstream_error",
                "code": "upstream_reset",
                "message": message
            },
            "last_error": {
                "type": "upstream_error",
                "code": "upstream_reset",
                "message": message
            }
        }
    });
    format_sse_event("response.failed", &payload.to_string(), include_done)
}

fn sanitize_reset_detail(raw: &str) -> Option<String> {
    let single_line: String = raw
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = single_line.trim();
    if trimmed.is_empty() {
        return None;
    }
    let redacted = crate::secret::redact_text(&redact_secret_tokens(trimmed));
    let mut out = String::new();
    for ch in redacted.chars().take(256) {
        out.push(ch);
    }
    Some(out)
}

fn redact_secret_tokens(input: &str) -> String {
    let mut out = Vec::new();
    let mut prev_bearer = false;
    for word in input.split_whitespace() {
        if prev_bearer {
            out.push("[redacted]");
            prev_bearer = false;
            continue;
        }
        if word.eq_ignore_ascii_case("bearer") {
            out.push(word);
            prev_bearer = true;
            continue;
        }
        if word.starts_with("sk-") && word.len() > 8 {
            out.push("[redacted]");
            continue;
        }
        out.push(word);
    }
    out.join(" ")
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

pub fn synthetic_stall_timeout_sse(include_done: bool) -> Bytes {
    let message = "Upstream stream stalled before terminal event";
    let payload = json!({
        "type": "response.failed",
        "response": {
            "status": "failed",
            "error": {
                "type": "upstream_error",
                "code": "upstream_stall_timeout",
                "message": message
            },
            "last_error": {
                "type": "upstream_error",
                "code": "upstream_stall_timeout",
                "message": message
            }
        }
    });
    format_sse_event("response.failed", &payload.to_string(), include_done)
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
        let error = |payload| {
            ocx_protocol::TerminalBoundary::new()
                .feed_observed(format!("data: {payload}\n\n").as_bytes())
                .unwrap()
                .remove(0)
                .event
                .unwrap()
                .error
                .unwrap()
        };
        let pre = classify_pre_output_sse_error(&error(overload)).unwrap();
        assert!(pre.retryable);
        assert_eq!(pre.status, 503);
        assert_eq!(pre.code.as_deref(), Some("server_is_overloaded"));

        let non_retryable = r#"{"type":"response.failed","response":{"status":"failed","output":[],"error":{"code":"invalid_request_error","message":"bad"}}}"#;
        let pre_bad = classify_pre_output_sse_error(&error(non_retryable)).unwrap();
        assert!(!pre_bad.retryable);
        assert_eq!(pre_bad.status, 400);

        let bare = extract_bare_error_evidence(&error(overload)).unwrap();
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
        let reset = String::from_utf8(
            synthetic_upstream_reset_sse(Some("connection reset by peer"), true).to_vec(),
        )
        .unwrap();
        assert!(reset.contains("event: response.failed\n"));
        assert!(reset.contains("upstream_reset"));
        assert!(
            reset.contains("Upstream stream terminated unexpectedly: connection reset by peer")
        );
        assert_eq!(reset.matches("data: [DONE]\n\n").count(), 1);

        let redacted = String::from_utf8(
            synthetic_upstream_reset_sse(Some("failed with Bearer tok_secret_123"), true).to_vec(),
        )
        .unwrap();
        assert!(!redacted.contains("tok_secret_123"));
        assert!(redacted.contains("Bearer [redacted]"));

        let eof = String::from_utf8(synthetic_adapter_eof_sse(true).to_vec()).unwrap();
        assert!(eof.contains("event: response.incomplete\n"));
        assert!(eof.contains("adapter_eof"));
        assert_eq!(eof.matches("data: [DONE]\n\n").count(), 1);
    }
}
