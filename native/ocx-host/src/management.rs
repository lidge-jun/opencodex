use bytes::Bytes;
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full};
use hyper::header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE, HOST, HeaderValue, RETRY_AFTER};
use hyper::{HeaderMap, Response, StatusCode, Uri};
use ocx_contracts::{
    ApiErrorEnvelope, HealthStatus, HealthzResponse, ManagementErrorEnvelope, ReadyzResponse,
    ReadyzStatus,
};
use serde::Serialize;
use serde_json::json;

use crate::attestation;
use crate::errors::{HostError, RouteError};
use crate::state::{HostState, unix_now_ms};
use crate::usage_store::UsageRange;

pub const VERSION: &str = "0.1.0-rust-m1";

pub type RespBody = BoxBody<Bytes, std::io::Error>;

pub fn full_bytes_body(bytes: Bytes) -> RespBody {
    Full::new(bytes).map_err(|never| match never {}).boxed()
}

pub fn json_response(status: StatusCode, value: &impl Serialize) -> Response<RespBody> {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json")
        .header(CACHE_CONTROL, "no-store")
        .body(full_bytes_body(Bytes::from(body)))
        .expect("valid json response")
}

pub fn contract_json_response(status: StatusCode, value: &impl Serialize) -> Response<RespBody> {
    let canonical = serde_json::to_value(value).unwrap_or_else(|_| json!({}));
    json_response(status, &canonical)
}

pub fn error_json_response(
    status: StatusCode,
    err_type: &str,
    message: &str,
) -> Response<RespBody> {
    contract_json_response(status, &ApiErrorEnvelope::new(err_type, message))
}

pub fn not_found_response(method: &str, path: &str) -> Response<RespBody> {
    // The fallback route's body (`src/lib/messages-error-body.ts` messagesUnknownEndpointMessage).
    contract_json_response(
        StatusCode::NOT_FOUND,
        &ApiErrorEnvelope::with_code(
            "not_found",
            "not_found",
            format!("Unknown endpoint: {method} {path}"),
        ),
    )
}

pub const BUILD_SHA: &str = env!("OCX_BUILD_SHA");
pub const BUILD_SHA_SOURCE: &str = env!("OCX_BUILD_SHA_SOURCE");

pub fn build_dirty() -> bool {
    !matches!(option_env!("OCX_BUILD_DIRTY"), Some("false"))
}

/// `GET /healthz`. A valid `x-opencodex-attestation-challenge` adds
/// `x-opencodex-attestation-proof`; an invalid one is ignored (`serve-options.ts:612-636`).
pub fn handle_healthz(state: &HostState, headers: &HeaderMap) -> Response<RespBody> {
    let payload = HealthzResponse {
        status: HealthStatus::Ok,
        service: "opencodex".to_owned(),
        version: VERSION.to_owned(),
        uptime: state.uptime_secs(),
        pid: std::process::id(),
        port: state.port(),
        engine: Some("rust-m1".to_owned()),
        build_sha: Some(BUILD_SHA.to_owned()),
        build_sha_source: Some(BUILD_SHA_SOURCE.to_owned()),
        build_dirty: Some(build_dirty()),
        instance_id: None,
        boot_id: None,
        state_schema: None,
    };
    let mut resp = contract_json_response(StatusCode::OK, &payload);
    let challenge = headers
        .get(attestation::CHALLENGE_HEADER)
        .and_then(|v| v.to_str().ok());
    if let (Some(secret), Some(challenge)) = (state.attestation_secret(), challenge)
        && let Some(proof) = attestation::proof(secret, challenge, std::process::id(), state.port())
        && let Ok(value) = HeaderValue::from_str(&proof)
    {
        resp.headers_mut().insert(attestation::PROOF_HEADER, value);
    }
    resp
}

/// The decoded readiness path (`/readyz` or `/readyz/`), compared after
/// `decodeURIComponent` so `/readyz%2F` cannot reach another route. Malformed
/// encoding is not a readiness path (`serve-options.ts:359-369`).
pub fn readyz_path(raw_path: &str) -> Option<&'static str> {
    let decoded = percent_decode_path(raw_path)?;
    match decoded.as_str() {
        "/readyz" => Some("/readyz"),
        "/readyz/" => Some("/readyz/"),
        _ => None,
    }
}

fn percent_decode_path(raw: &str) -> Option<String> {
    if !raw.contains('%') {
        return Some(raw.to_owned());
    }
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' {
            let hi = hex_nibble(*bytes.get(i + 1)?)?;
            let lo = hex_nibble(*bytes.get(i + 2)?)?;
            out.push((hi << 4) | lo);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// `GET /readyz`: `ready` is 200; `pending` (draining) is 503 with `Retry-After: 1`.
/// This host has no startup sync gate, so it is ready once it serves requests.
pub fn handle_readyz(state: &HostState, headers: &HeaderMap) -> Response<RespBody> {
    let draining = state.is_draining();
    let management_url = headers
        .get(HOST)
        .and_then(|v| v.to_str().ok())
        .map(|host| format!("http://{host}"));
    let payload = ReadyzResponse {
        service: "opencodex".to_owned(),
        version: VERSION.to_owned(),
        uptime: state.uptime_secs(),
        pid: std::process::id(),
        port: state.port(),
        status: if draining {
            ReadyzStatus::Pending
        } else {
            ReadyzStatus::Ready
        },
        protocol: 1,
        minimum_client_protocol: 1,
        management_url,
        features: Vec::new(),
    };
    let mut resp = contract_json_response(
        if draining {
            StatusCode::SERVICE_UNAVAILABLE
        } else {
            StatusCode::OK
        },
        &payload,
    );
    if draining {
        resp.headers_mut()
            .insert(RETRY_AFTER, HeaderValue::from_static("1"));
    }
    resp
}

pub fn is_authorized(headers: &HeaderMap, expected_token: &str) -> bool {
    if let Some(auth_val) = headers.get(AUTHORIZATION).and_then(|v| v.to_str().ok()) {
        let trimmed = auth_val.trim();
        if trimmed.len() >= 7 && trimmed[..7].eq_ignore_ascii_case("bearer ") {
            let candidate = trimmed[7..].trim();
            if constant_time_eq(candidate.as_bytes(), expected_token.as_bytes()) {
                return true;
            }
        }
    }
    if let Some(key_val) = headers
        .get("x-opencodex-api-key")
        .and_then(|v| v.to_str().ok())
        && constant_time_eq(key_val.trim().as_bytes(), expected_token.as_bytes())
    {
        return true;
    }
    false
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    crate::secret::constant_time_eq_bytes(a, b)
}

pub fn unauthorized_response() -> Response<RespBody> {
    // `requireManagementAuth` (`src/server/management-auth.ts`): a bare string `error`.
    contract_json_response(
        StatusCode::UNAUTHORIZED,
        &ManagementErrorEnvelope::new("opencodex admin token required"),
    )
}

pub fn handle_system_memory(state: &HostState) -> Response<RespBody> {
    json_response(
        StatusCode::OK,
        &json!({
            "activeTurnCount": state.active_turn_count(),
            "pid": std::process::id(),
            "isDraining": state.is_draining(),
        }),
    )
}

pub fn handle_logs(state: &HostState) -> Response<RespBody> {
    let (total, logs) = state.snapshot_logs();
    json_response(
        StatusCode::OK,
        &json!({
            "timeZone": "UTC",
            "generatedAt": unix_now_ms(),
            "total": total,
            "logs": logs,
        }),
    )
}

pub fn handle_usage(state: &HostState, uri: &Uri) -> Response<RespBody> {
    let Ok((ranges, surfaces)) = parse_usage_query(uri.query()) else {
        return HostError::from(RouteError::MalformedUsageQuery).to_http_response(None);
    };
    // CR#5 & CR-R2#3: Validate decoded filters; do not return unfiltered usage under another filter.
    // Every occurrence counts: a duplicate must repeat the same supported value.
    let surface = single_query_value(&surfaces, "all");
    let Some(parsed_range) = single_query_value(&ranges, "all")
        .and_then(UsageRange::parse)
        .filter(|_| surface == Some("all"))
    else {
        return HostError::from(RouteError::UnsupportedUsageFilter).to_http_response(None);
    };
    let (summary, since) = state.summarize_usage_range(parsed_range);
    json_response(
        StatusCode::OK,
        &json!({
            "range": parsed_range.as_str(),
            "surface": "all",
            "since": since,
            "generatedAt": unix_now_ms(),
            "summary": summary,
        }),
    )
}

/// The one value a parameter names: `default` when absent, `None` when occurrences disagree.
fn single_query_value<'a>(values: &'a [String], default: &'a str) -> Option<&'a str> {
    let first = values.first().map_or(default, String::as_str);
    values.iter().all(|v| v == first).then_some(first)
}

/// Every decoded `range` and `surface` occurrence, in order.
fn parse_usage_query(query: Option<&str>) -> Result<(Vec<String>, Vec<String>), ()> {
    let mut ranges = Vec::new();
    let mut surfaces = Vec::new();
    if let Some(q) = query {
        for pair in q.split('&') {
            if pair.is_empty() {
                continue;
            }
            let (raw_k, raw_v) = pair.split_once('=').unwrap_or((pair, ""));
            let k = percent_decode_query_component(raw_k).ok_or(())?;
            let v = percent_decode_query_component(raw_v).ok_or(())?;
            match k.as_str() {
                "range" => ranges.push(v),
                "surface" => surfaces.push(v),
                _ => {}
            }
        }
    }
    Ok((ranges, surfaces))
}

fn percent_decode_query_component(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b'%' => {
                if i + 2 >= bytes.len() {
                    return None;
                }
                let hi = hex_nibble(bytes[i + 1])?;
                let lo = hex_nibble(bytes[i + 2])?;
                out.push((hi << 4) | lo);
                i += 3;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8(out).ok()
}

fn hex_nibble(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use hyper::HeaderMap;
    use hyper::header::{AUTHORIZATION, HeaderValue};

    use super::{constant_time_eq, is_authorized};

    #[test]
    fn checks_bearer_and_api_key_headers_in_constant_time() {
        assert!(constant_time_eq(b"secret", b"secret"));
        assert!(!constant_time_eq(b"secret", b"secreX"));
        assert!(!constant_time_eq(b"secret", b"short"));

        let mut h1 = HeaderMap::new();
        h1.insert(AUTHORIZATION, HeaderValue::from_static("Bearer tok123"));
        assert!(is_authorized(&h1, "tok123"));
        assert!(!is_authorized(&h1, "wrong"));

        let mut h2 = HeaderMap::new();
        h2.insert("x-opencodex-api-key", HeaderValue::from_static("tok123"));
        assert!(is_authorized(&h2, "tok123"));
    }
}
