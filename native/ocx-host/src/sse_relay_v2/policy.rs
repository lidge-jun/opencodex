//! Local/loopback stall policy, passthrough header hygiene, bare SSE error
//! classification (aligned with `combo-stream-preflight.ts`), and heartbeat rules.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::time::Duration;

use hyper::HeaderMap;
use hyper::header::{CONNECTION, HeaderName};
use ocx_protocol::{ObservedFrame, is_body_replay_veto};
use serde_json::Value;

pub const DEFAULT_UPSTREAM_STALL_TIMEOUT: Duration = Duration::from_secs(300);

const STRIPPED_PASSTHROUGH_HEADERS: &[&str] = &[
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
    "content-encoding",
    "content-length",
    "set-cookie",
    "set-cookie2",
    "x-opencodex-estimated-usage",
];

const NON_REPLAYABLE_BARE_CODES: &[&str] = &[
    "upstream_no_response",
    "upstream_closed_before_response",
    "upstream_reset_replay_refused",
    "upstream_response_refused",
    "invalid_request_error",
    "context_length_exceeded",
    "content_policy_violation",
    "cyber_policy",
    "origin_rejected",
    "required_tool_not_called",
];

const RETRYABLE_BARE_CODES: &[&str] = &[
    "server_is_overloaded",
    "overloaded",
    "rate_limit_exceeded",
    "too_many_requests",
    "service_unavailable",
    "internal_error",
    "upstream_overloaded",
    "temporarily_unavailable",
];

/// Resolve upstream stall timeout matching `src/stall-timeout.ts`.
pub fn resolve_upstream_stall_timeout(
    configured: Option<Duration>,
    upstream_url: Option<&str>,
) -> Option<Duration> {
    if let Some(d) = configured {
        return (!d.is_zero()).then_some(d);
    }
    if upstream_url.is_some_and(is_local_upstream) {
        None
    } else {
        Some(DEFAULT_UPSTREAM_STALL_TIMEOUT)
    }
}

/// Lexical local/loopback upstream detector matching `src/lib/local-upstream.ts`.
pub fn is_local_upstream(destination: &str) -> bool {
    let trimmed = destination.trim();
    if trimmed.is_empty() {
        return false;
    }
    let bare_zone = trimmed.split('%').next().unwrap_or(trimmed);
    if let Ok(ip) = bare_zone.parse::<IpAddr>() {
        return is_local_ip(ip);
    }
    let Some(host) = extract_http_host(trimmed) else {
        return false;
    };
    let unbracketed = host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(&host);
    let normalized = unbracketed
        .split('%')
        .next()
        .unwrap_or(unbracketed)
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if normalized.is_empty() {
        return false;
    }
    if normalized == "localhost" || normalized.ends_with(".local") || normalized.ends_with(".lan") {
        return true;
    }
    normalized.parse::<IpAddr>().is_ok_and(is_local_ip)
}

fn extract_http_host(raw: &str) -> Option<String> {
    let rest = if let Some(after) = raw.strip_prefix("http://") {
        after
    } else if let Some(after) = raw.strip_prefix("https://") {
        after
    } else if raw.contains("://") {
        return None;
    } else {
        raw
    };
    let authority = rest.split(['/', '?', '#']).next()?;
    if authority.is_empty() || authority.contains('@') {
        return None;
    }
    if authority.starts_with('[') {
        let end = authority.find(']')?;
        return Some(authority[..=end].to_owned());
    }
    match authority.rsplit_once(':') {
        Some((host, port)) if !host.is_empty() && port.chars().all(|c| c.is_ascii_digit()) => {
            Some(host.to_owned())
        }
        _ => Some(authority.to_owned()),
    }
}

fn is_local_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_local_ipv4(v4),
        IpAddr::V6(v6) => is_local_ipv6(v6),
    }
}

fn is_local_ipv4(v4: Ipv4Addr) -> bool {
    let [a, b, ..] = v4.octets();
    v4.is_unspecified()
        || v4.is_loopback()
        || a == 10
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
}

fn is_local_ipv6(v6: Ipv6Addr) -> bool {
    if v6.is_loopback() {
        return true;
    }
    if let Some(mapped) = v6.to_ipv4_mapped() {
        return is_local_ipv4(mapped);
    }
    let first = v6.segments()[0];
    (first & 0xffc0) == 0xfe80 || (first & 0xfe00) == 0xfc00
}

/// Strip hop-by-hop headers (including tokens listed in `Connection`),
/// `content-encoding`, `content-length`, `set-cookie`, and `set-cookie2`.
pub fn sanitize_passthrough_headers(upstream: &HeaderMap) -> HeaderMap {
    let mut connection_tokens: Vec<String> = Vec::new();
    for val in upstream.get_all(CONNECTION) {
        if let Ok(s) = val.to_str() {
            for token in s.split(',') {
                let trimmed = token.trim().to_ascii_lowercase();
                if !trimmed.is_empty() {
                    connection_tokens.push(trimmed);
                }
            }
        }
    }
    let mut out = HeaderMap::new();
    for (name, value) in upstream {
        let lower = name.as_str().to_ascii_lowercase();
        if STRIPPED_PASSTHROUGH_HEADERS.contains(&lower.as_str())
            || connection_tokens.iter().any(|tok| tok == &lower)
        {
            continue;
        }
        if let Ok(valid_name) = HeaderName::from_bytes(name.as_str().as_bytes()) {
            out.append(valid_name, value.clone());
        }
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BareSseErrorVerdict {
    pub status: u16,
    pub code: Option<String>,
    pub error_type: Option<String>,
    pub message: String,
    pub retryable: bool,
}

/// Classify a bare SSE `{"type":"error", ...}` payload with a narrow retryable
/// status table aligned with `src/server/responses/combo-stream-preflight.ts`.
pub fn classify_bare_sse_error(payload: &str) -> Option<BareSseErrorVerdict> {
    let root: Value = serde_json::from_str(payload).ok()?;
    let obj = root.as_object()?;
    if obj.get("type").and_then(Value::as_str) != Some("error") {
        return None;
    }
    let nested = obj.get("error").and_then(Value::as_object);
    let err_obj = nested.unwrap_or(obj);

    let explicit_status = extract_explicit_error_status(obj, err_obj);
    let parse_code = |val: Option<&Value>| -> Option<String> {
        match val? {
            Value::String(s) if !s.trim().is_empty() => Some(s.trim().to_owned()),
            Value::Number(n) => Some(n.to_string()),
            _ => None,
        }
    };
    let root_raw_code = obj.get("code");
    let nested_raw_code = nested.and_then(|e| e.get("code"));
    let raw_code = nested_raw_code.or(root_raw_code);
    let numeric_code_status = raw_code
        .and_then(Value::as_u64)
        .filter(|n| (400..=599).contains(n))
        .map(|n| n as u16);
    let root_code = parse_code(root_raw_code);
    let nested_code = parse_code(nested_raw_code);
    let code = nested_code.clone().or_else(|| root_code.clone());
    let error_type = err_obj
        .get("type")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty() && !s.eq_ignore_ascii_case("error"))
        .map(|s| s.trim().to_owned());
    let message = err_obj
        .get("message")
        .or_else(|| obj.get("message"))
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .unwrap_or("Upstream stream error")
        .to_owned();

    let root_code_lower = root_code.as_deref().map(str::to_ascii_lowercase);
    let nested_code_lower = nested_code.as_deref().map(str::to_ascii_lowercase);
    let code_lower = code.as_deref().map(str::to_ascii_lowercase);
    // Check both root and nested codes so a root hard stop can never be shadowed by a nested retryable code.
    let has_non_replayable_code = [root_code_lower.as_deref(), nested_code_lower.as_deref()]
        .into_iter()
        .flatten()
        .any(|c| NON_REPLAYABLE_BARE_CODES.contains(&c));
    let explicit_veto = is_body_replay_veto(payload) || has_non_replayable_code;

    let is_invalid_request = root_code_lower.as_deref() == Some("invalid_request_error")
        || nested_code_lower.as_deref() == Some("invalid_request_error");
    let status = explicit_status
        .or_else(|| is_invalid_request.then_some(400))
        .or(numeric_code_status)
        .unwrap_or_else(|| infer_bare_status(error_type.as_deref(), code_lower.as_deref()));

    let narrow_retryable_status = matches!(
        status,
        408 | 425 | 429 | 500 | 502 | 503 | 504 | 520 | 521 | 522 | 529
    );
    let retryable_code = code_lower
        .as_deref()
        .is_some_and(|c| RETRYABLE_BARE_CODES.contains(&c));
    let retryable =
        !explicit_veto && (narrow_retryable_status || (retryable_code && status >= 500));

    Some(BareSseErrorVerdict {
        status,
        code,
        error_type,
        message,
        retryable,
    })
}

fn extract_explicit_error_status(
    root: &serde_json::Map<String, Value>,
    err: &serde_json::Map<String, Value>,
) -> Option<u16> {
    let parse = |val: Option<&Value>| -> Option<u16> {
        let v = val?;
        if let Some(n) = v.as_u64() {
            return ((400..=599).contains(&n)).then_some(n as u16);
        }
        if let Some(s) = v.as_str() {
            let t = s.trim();
            if t.len() == 3 && t.bytes().all(|b| b.is_ascii_digit()) {
                let n: u16 = t.parse().ok()?;
                return ((400..=599).contains(&n)).then_some(n);
            }
        }
        None
    };
    [
        root.get("status"),
        root.get("status_code"),
        root.get("http_status"),
        err.get("status"),
        err.get("status_code"),
        err.get("http_status"),
    ]
    .into_iter()
    .find_map(parse)
}

fn infer_bare_status(error_type: Option<&str>, code_lower: Option<&str>) -> u16 {
    let ty = error_type.unwrap_or("").to_ascii_lowercase();
    match code_lower.unwrap_or("") {
        "invalid_request_error"
        | "context_length_exceeded"
        | "content_policy_violation"
        | "cyber_policy"
        | "model_not_found" => 400,
        "invalid_api_key" | "authentication_error" | "unauthorized" => 401,
        "permission_denied" | "forbidden" => 403,
        "rate_limit_exceeded"
        | "too_many_requests"
        | "insufficient_quota"
        | "upstream_reset_replay_refused"
        | "upstream_response_refused" => 429,
        "server_is_overloaded" | "overloaded" | "service_unavailable" => 503,
        "upstream_stall_timeout" => 504,
        _ if ty == "invalid_request_error" => 400,
        _ if ty == "authentication_error" => 401,
        _ if ty == "permission_error" => 403,
        _ if ty == "rate_limit_error" => 429,
        _ => 502,
    }
}

pub(crate) fn extract_sse_data(block: &[u8]) -> Option<String> {
    let text = std::str::from_utf8(block).ok()?;
    let mut parts = Vec::new();
    for line in text.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        if let Some(val) = ocx_protocol::sse_field_value(line, "data") {
            parts.push(val);
        }
    }
    (!parts.is_empty()).then(|| parts.join("\n"))
}

/// True when the SSE block carries an adapter heartbeat event
/// (`response.heartbeat`, `{"type":"heartbeat"}`, or `{"type":"keepalive"}`).
pub fn is_adapter_heartbeat_block(block: &[u8]) -> bool {
    let Some(joined) = extract_sse_data(block) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<Value>(&joined) else {
        return false;
    };
    matches!(
        val.get("type").and_then(Value::as_str),
        Some("response.heartbeat" | "heartbeat" | "keepalive")
    )
}

/// Comment-only SSE frames (`: ping\n\n`) do NOT reset the upstream stall clock.
/// Adapter heartbeat events and all real protocol SSE events DO reset it.
pub fn frame_resets_stall_clock(frame: &ObservedFrame) -> bool {
    if frame.event.is_some() || is_adapter_heartbeat_block(&frame.frame.block) {
        return true;
    }
    extract_sse_data(&frame.frame.block).is_some_and(|v| v.trim() == "[DONE]")
}

#[cfg(test)]
mod tests {
    use super::*;
    use hyper::header::HeaderValue;

    #[test]
    fn header_sanitization_local_upstream_and_bare_sse_error_verdict_parity() {
        let mut raw = HeaderMap::new();
        for (k, v) in [
            ("connection", "keep-alive, x-custom-hop"),
            ("x-custom-hop", "secret"),
            ("keep-alive", "timeout=5"),
            ("transfer-encoding", "chunked"),
            ("content-encoding", "gzip"),
            ("content-length", "999"),
            ("set-cookie", "sid=abc"),
            ("x-ratelimit-remaining", "42"),
            ("cache-control", "no-cache"),
        ] {
            raw.insert(HeaderName::from_static(k), HeaderValue::from_static(v));
        }
        let clean = sanitize_passthrough_headers(&raw);
        for stripped in [
            "connection",
            "x-custom-hop",
            "keep-alive",
            "transfer-encoding",
            "content-encoding",
            "content-length",
            "set-cookie",
        ] {
            assert!(clean.get(stripped).is_none(), "{stripped} must be stripped");
        }
        assert_eq!(clean.get("x-ratelimit-remaining").unwrap(), "42");
        assert_eq!(clean.get("cache-control").unwrap(), "no-cache");

        for local in [
            "http://127.0.0.1:11434/v1",
            "http://localhost:8080/v1",
            "http://[::1]:8080/v1",
            "http://192.168.1.20:8000/v1",
            "http://ollama.local:11434",
        ] {
            assert!(is_local_upstream(local), "{local}");
            assert_eq!(resolve_upstream_stall_timeout(None, Some(local)), None);
        }
        assert!(!is_local_upstream("https://api.openai.com/v1"));
        assert_eq!(
            resolve_upstream_stall_timeout(None, Some("https://api.openai.com/v1")),
            Some(DEFAULT_UPSTREAM_STALL_TIMEOUT)
        );
        assert_eq!(
            resolve_upstream_stall_timeout(
                Some(Duration::from_secs(45)),
                Some("http://127.0.0.1:8080")
            ),
            Some(Duration::from_secs(45))
        );
        assert_eq!(
            resolve_upstream_stall_timeout(Some(Duration::ZERO), Some("https://api.openai.com/v1")),
            None
        );

        for (raw_err, exp_status, exp_retryable) in [
            (
                r#"{"type":"error","status":"503","error":{"code":"server_is_overloaded","message":"busy"}}"#,
                503,
                true,
            ),
            (
                r#"{"type":"error","error":{"code":"invalid_request_error","message":"bad"}}"#,
                400,
                false,
            ),
            (
                r#"{"type":"error","status":503,"retryable":false,"error":{"code":"server_is_overloaded"}}"#,
                503,
                false,
            ),
            (r#"{"type":"error","message":"mystery"}"#, 502, true),
            (
                r#"{"type":"error","code":"upstream_no_response","error":{"code":"server_is_overloaded"}}"#,
                503,
                false,
            ),
            (
                r#"{"type":"error","code":"invalid_request_error","error":{"code":"server_is_overloaded"}}"#,
                400,
                false,
            ),
        ] {
            let v = classify_bare_sse_error(raw_err).unwrap();
            assert_eq!(
                (v.status, v.retryable),
                (exp_status, exp_retryable),
                "{raw_err}"
            );
        }
        for (block, is_hb) in [
            (&br#"data: {"type":"response.heartbeat"}"#[..], true),
            (&br#"data: {"type":"heartbeat"}"#[..], true),
            (&br#"data: {"type":"keepalive"}"#[..], true),
            (&b": keepalive comment"[..], false),
        ] {
            assert_eq!(is_adapter_heartbeat_block(block), is_hb);
        }
    }
}
