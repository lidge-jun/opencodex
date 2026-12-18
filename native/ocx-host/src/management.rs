use bytes::Bytes;
use http_body_util::combinators::BoxBody;
use http_body_util::{BodyExt, Full};
use hyper::header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE};
use hyper::{HeaderMap, Response, StatusCode, Uri};
use serde_json::{Value, json};

use crate::state::{HostState, now_iso8601_utc};

pub type RespBody = BoxBody<Bytes, std::io::Error>;

pub fn full_bytes_body(bytes: Bytes) -> RespBody {
    Full::new(bytes).map_err(|never| match never {}).boxed()
}

pub fn json_response(status: StatusCode, value: &Value) -> Response<RespBody> {
    let body = serde_json::to_vec(value).unwrap_or_else(|_| b"{}".to_vec());
    Response::builder()
        .status(status)
        .header(CONTENT_TYPE, "application/json")
        .header(CACHE_CONTROL, "no-store")
        .body(full_bytes_body(Bytes::from(body)))
        .expect("valid json response")
}

pub fn error_json_response(status: StatusCode, err_type: &str, message: &str) -> Response<RespBody> {
    json_response(
        status,
        &json!({
            "error": {
                "type": err_type,
                "message": message,
            }
        }),
    )
}

pub fn not_found_response(method: &str, path: &str) -> Response<RespBody> {
    error_json_response(
        StatusCode::NOT_FOUND,
        "not_found",
        &format!("Route not found: {method} {path}"),
    )
}

pub const BUILD_SHA: &str = env!("OCX_BUILD_SHA");

pub fn build_dirty() -> bool {
    !matches!(option_env!("OCX_BUILD_DIRTY"), Some("false"))
}

pub fn handle_healthz(state: &HostState) -> Response<RespBody> {
    json_response(
        StatusCode::OK,
        &json!({
            "status": "ok",
            "service": "opencodex",
            "version": "0.1.0-rust-m1",
            "pid": std::process::id(),
            "port": state.port(),
            "engine": "rust-m1",
            "buildSha": BUILD_SHA,
            "buildDirty": build_dirty(),
        }),
    )
}

pub fn handle_readyz(state: &HostState) -> Response<RespBody> {
    if state.is_draining() {
        json_response(
            StatusCode::SERVICE_UNAVAILABLE,
            &json!({ "status": "pending" }),
        )
    } else {
        json_response(StatusCode::OK, &json!({ "status": "ready" }))
    }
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
    let len_diff = a.len() ^ b.len();
    let max_len = a.len().max(b.len());
    let mut diff = len_diff;
    for i in 0..max_len {
        let ab = a.get(i).copied().unwrap_or(0);
        let bb = b.get(i).copied().unwrap_or(0);
        diff |= (ab ^ bb) as usize;
    }
    diff == 0
}

pub fn unauthorized_response() -> Response<RespBody> {
    error_json_response(
        StatusCode::UNAUTHORIZED,
        "unauthorized",
        "Invalid or missing admin API token",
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
            "generatedAt": now_iso8601_utc(),
            "total": total,
            "logs": logs,
        }),
    )
}

pub fn handle_usage(state: &HostState, uri: &Uri) -> Response<RespBody> {
    let (range, surface) = parse_usage_query(uri.query());
    // CR#5: Do not return unfiltered usage labeled with an unsupported filter.
    if range != "all" || surface != "all" {
        return error_json_response(
            StatusCode::BAD_REQUEST,
            "unsupported_filter",
            "ocx-host M1 /api/usage only supports range=all and surface=all",
        );
    }
    let summary = state.summarize_usage();
    json_response(
        StatusCode::OK,
        &json!({
            "range": range,
            "surface": surface,
            "generatedAt": now_iso8601_utc(),
            "summary": summary,
        }),
    )
}

fn parse_usage_query(query: Option<&str>) -> (String, String) {
    let mut range = "all".to_owned();
    let mut surface = "all".to_owned();
    if let Some(q) = query {
        for pair in q.split('&') {
            if let Some((k, v)) = pair.split_once('=') {
                match k {
                    "range" if !v.is_empty() => range = v.to_owned(),
                    "surface" if !v.is_empty() => surface = v.to_owned(),
                    _ => {}
                }
            }
        }
    }
    (range, surface)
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
