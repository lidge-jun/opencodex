//! PRD P13-13 & P13-14 integration tests:
//! - Contract-driven management router (`contracts/management-routes.json`)
//! - Exact request order: Auth (401) -> Origin (403) -> Body Size (413, incl. chunked 3 MiB)
//!   -> Sibling Conflict (409) -> Route Auth (403) -> Handler / 501 / 404
//! - Ollama 5 data-auth paths bypass management auth
//! - `/v1/responses` WebSocket upgrade returns 426 (`upgrade_required`)
//! - Security headers (`X-Frame-Options`, CSP) match TS
//! - Real OS `/api/system/memory` metrics and package-replacement 503 guard

mod common;

use std::fs;
use std::path::PathBuf;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::header::{AUTHORIZATION, CONTENT_LENGTH, HOST, ORIGIN, RETRY_AFTER, UPGRADE};
use hyper::{HeaderMap, Method, Request, StatusCode};
use hyper_util::rt::TokioIo;
use ocx_host::attestation;
use ocx_host::config::HostConfig;
use ocx_host::router::ManagementRouteTable;
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use common::{TestHome, get_admin_json, make_host_config, spawn_host};

const ADMIN: (&str, &str) = ("authorization", "Bearer test-admin-token");

async fn send_custom(
    port: u16,
    method: Method,
    path: &str,
    headers: &[(&str, &str)],
    body: Bytes,
) -> (StatusCode, HeaderMap, Bytes) {
    let stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .unwrap();
    common::spawn_fixture(conn);
    let mut builder = Request::builder().method(method).uri(path);
    if !headers.iter().any(|(k, _)| k.eq_ignore_ascii_case("host")) {
        builder = builder.header(HOST, format!("127.0.0.1:{port}"));
    }
    for (k, v) in headers {
        builder = builder.header(*k, *v);
    }
    let resp = sender
        .send_request(builder.body(Full::new(body)).unwrap())
        .await
        .unwrap();
    let (status, hdrs) = (resp.status(), resp.headers().clone());
    let bytes = resp.into_body().collect().await.unwrap().to_bytes();
    (status, hdrs, bytes)
}

async fn send_raw_chunked(
    port: u16,
    method: &str,
    path: &str,
    extra_headers: &str,
    total_bytes: usize,
) -> String {
    let mut sock = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let head = format!(
        "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n{extra_headers}\r\n"
    );
    sock.write_all(head.as_bytes()).await.unwrap();
    let chunk_size = 64 * 1024;
    let payload = vec![b'a'; chunk_size];
    let mut sent = 0usize;
    while sent < total_bytes {
        let n = (total_bytes - sent).min(chunk_size);
        let prefix = format!("{n:x}\r\n");
        if sock.write_all(prefix.as_bytes()).await.is_err() {
            break;
        }
        if sock.write_all(&payload[..n]).await.is_err() {
            break;
        }
        if sock.write_all(b"\r\n").await.is_err() {
            break;
        }
        sent += n;
    }
    let _ = sock.write_all(b"0\r\n\r\n").await;
    let _ = sock.flush().await;
    let mut out = String::new();
    let _ = sock.read_to_string(&mut out).await;
    out
}

#[test]
fn embedded_route_table_matches_disk_contract_exactly() {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let contract_path = manifest_dir.join("../../contracts/management-routes.json");
    let raw = fs::read_to_string(&contract_path).expect("read contracts/management-routes.json");
    let disk_table = ManagementRouteTable::from_json(&raw).expect("parse disk contract");
    let global = ManagementRouteTable::global();
    assert_eq!(global.len(), disk_table.len());
    assert_eq!(global.schema_version(), 1);
}

#[tokio::test]
async fn p13_13_strict_precedence_auth_origin_body_size_sibling_then_501_or_404() {
    let home = TestHome::new("p13_13_order");
    let server = spawn_host(&home, make_host_config(1, 1)).await;
    let port = server.port();
    // Mark as sibling so `/api/sync` would return 409 when reached.
    server.state.set_sibling_mode(true);

    // 1. Auth (401) BEFORE Origin (403) BEFORE Body Size (413) BEFORE Sibling (409):
    // Unauthenticated + evil Origin + 3 MiB Content-Length on sibling path -> 401!
    let (st, hdrs, body) = send_custom(
        port,
        Method::POST,
        "/api/sync",
        &[
            (ORIGIN.as_str(), "https://evil.example"),
            (CONTENT_LENGTH.as_str(), "3145728"),
        ],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    assert_eq!(hdrs["x-frame-options"], "DENY");
    assert_eq!(hdrs["content-security-policy"], "frame-ancestors 'none'");
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"],
        "opencodex admin token required"
    );

    // 2. Origin (403) BEFORE Body Size (413) BEFORE Sibling (409):
    // Authenticated + evil Origin + 3 MiB Content-Length on sibling path -> 403!
    let (st, hdrs, body) = send_custom(
        port,
        Method::POST,
        "/api/sync",
        &[
            ADMIN,
            (ORIGIN.as_str(), "https://evil.example"),
            (CONTENT_LENGTH.as_str(), "3145728"),
        ],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);
    assert_eq!(hdrs["x-frame-options"], "DENY");
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"],
        "cross-origin request blocked"
    );

    // 3. Body Size (413) BEFORE Sibling (409) — declared Content-Length > 2 MiB:
    let three_mib = 3 * 1024 * 1024;
    let raw_cl = {
        let mut sock = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let req = format!(
            "POST /api/sync HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer test-admin-token\r\nContent-Length: {three_mib}\r\nConnection: close\r\n\r\n"
        );
        sock.write_all(req.as_bytes()).await.unwrap();
        let mut resp = String::new();
        let _ = sock.read_to_string(&mut resp).await;
        resp
    };
    assert!(raw_cl.starts_with("HTTP/1.1 413"), "{raw_cl}");
    assert!(raw_cl.contains("request body too large"), "{raw_cl}");

    // 4. Body Size (413) BEFORE Sibling (409) — CHUNKED 3 MiB!
    let raw_chunked = send_raw_chunked(
        port,
        "POST",
        "/api/sync",
        "Authorization: Bearer test-admin-token\r\n",
        three_mib,
    )
    .await;
    assert!(raw_chunked.starts_with("HTTP/1.1 413"), "{raw_chunked}");
    assert!(
        raw_chunked.contains("request body too large"),
        "{raw_chunked}"
    );

    // 5. Sibling Conflict (409) BEFORE Handler / 501:
    let (st, hdrs, body) = send_custom(
        port,
        Method::POST,
        "/api/sync",
        &[ADMIN],
        Bytes::from_static(b"{}"),
    )
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(hdrs["x-frame-options"], "DENY");
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["code"],
        "sibling_instance"
    );

    // 6. Registered unported route -> 501 `engine_route_unported`, NO Retry-After:
    server.state.set_sibling_mode(false);
    for (method, path) in [
        (Method::POST, "/api/sync"),
        (Method::PUT, "/api/providers/openai/price-multiplier"),
        (Method::GET, "/api/session-inspector/sessions/s1/turns/t2"),
    ] {
        let (st, hdrs, body) = send_custom(
            port,
            method.clone(),
            path,
            &[ADMIN],
            Bytes::from_static(b"{}"),
        )
        .await;
        assert_eq!(st, StatusCode::NOT_IMPLEMENTED, "{method} {path}");
        assert!(
            !hdrs.contains_key(RETRY_AFTER),
            "501 must never set Retry-After on {method} {path}"
        );
        assert_eq!(hdrs["x-frame-options"], "DENY");
        assert_eq!(hdrs["content-security-policy"], "frame-ancestors 'none'");
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["error"]["code"], "engine_route_unported");
    }

    // 7. Unregistered route -> 404 `not_found`:
    let (st, _, body) = send_custom(
        port,
        Method::GET,
        "/api/__totally_unregistered__",
        &[ADMIN],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"]["code"],
        "not_found"
    );

    server.shutdown().await;
}

#[tokio::test]
async fn p13_13_ollama_5_paths_bypass_management_auth_and_ws_returns_426() {
    let home = TestHome::new("p13_13_ollama_ws");
    let server = spawn_host(&home, make_host_config(1, 1)).await;
    let port = server.port();

    // Ollama 5 data-auth paths MUST NOT return 401 management auth on loopback!
    let (st, hdrs, body) = send_custom(port, Method::GET, "/api/version", &[], Bytes::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(hdrs["x-frame-options"], "DENY");
    assert!(
        serde_json::from_slice::<Value>(&body).unwrap()["version"]
            .as_str()
            .is_some()
    );

    for (method, path) in [
        (Method::GET, "/api/tags"),
        (Method::POST, "/api/show"),
        (Method::POST, "/api/chat"),
        (Method::POST, "/api/generate"),
    ] {
        let (st, _, body) =
            send_custom(port, method.clone(), path, &[], Bytes::from_static(b"{}")).await;
        assert_ne!(
            st,
            StatusCode::UNAUTHORIZED,
            "Ollama path {method} {path} must bypass management auth"
        );
        assert_eq!(st, StatusCode::NOT_IMPLEMENTED, "{method} {path}");
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap()["error"]["code"],
            "engine_route_unported"
        );
    }

    // Wrong method on Ollama path -> 405 with Allow header.
    let (st, hdrs, _) = send_custom(port, Method::POST, "/api/version", &[], Bytes::new()).await;
    assert_eq!(st, StatusCode::METHOD_NOT_ALLOWED);
    assert_eq!(hdrs["allow"], "GET");

    // `/v1/responses` WebSocket upgrade -> 426 `upgrade_required` so Codex falls back to HTTP.
    let (st, hdrs, body) = send_custom(
        port,
        Method::GET,
        "/v1/responses",
        &[(UPGRADE.as_str(), "websocket")],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::UPGRADE_REQUIRED);
    assert_eq!(hdrs["x-frame-options"], "DENY");
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"]["code"],
        "upgrade_required"
    );

    // OPTIONS preflight on management path allows matching origin and blocks evil origin.
    let origin = format!("http://127.0.0.1:{port}");
    let (st, hdrs, _) = send_custom(
        port,
        Method::OPTIONS,
        "/api/config",
        &[(ORIGIN.as_str(), &origin)],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    assert_eq!(hdrs["access-control-allow-origin"], origin.as_str());
    assert_eq!(hdrs["x-frame-options"], "DENY");
    assert_eq!(hdrs["content-security-policy"], "frame-ancestors 'none'");

    let (st, _, _) = send_custom(
        port,
        Method::OPTIONS,
        "/api/config",
        &[(ORIGIN.as_str(), "https://evil.example")],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    server.shutdown().await;
}

#[tokio::test]
async fn p13_14_memory_metrics_and_package_replacement_guard() {
    let home = TestHome::new("p13_14_mem_guard");
    let server = spawn_host(&home, HostConfig::default()).await;
    let port = server.port();

    // Real memory metrics on `/api/system/memory` (scalar-only, no secrets/paths).
    let mem = get_admin_json(port, "/api/system/memory").await;
    assert_eq!(mem["pid"], std::process::id());
    assert_eq!(mem["isDraining"], false);
    assert_eq!(mem["activeTurnCount"], 0);
    assert!(mem["uptimeSeconds"].as_f64().is_some());
    assert!(mem["requestBodyBudgetBytes"].as_u64().unwrap_or(0) > 0);
    #[cfg(target_os = "linux")]
    {
        let rss = mem["rss"].as_u64().unwrap_or(0);
        assert!(rss > 0, "expected real nonzero RSS on Linux: {mem}");
        assert!(mem["observedBytes"].as_u64().unwrap_or(0) >= rss);
    }
    let raw_mem = mem.to_string().to_ascii_lowercase();
    assert!(!raw_mem.contains("test-admin-token"));

    // Arm package-replacement guard on a synthetic manifest file.
    let manifest = home.dir.join("package.json");
    fs::write(&manifest, r#"{"version":"2.100.0"}"#).unwrap();
    server.state.package_guard().watch_path(manifest.clone(), 0);

    let (st, hdrs, _) = send_custom(port, Method::GET, "/healthz", &[], Bytes::new()).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(hdrs["x-frame-options"], "DENY");
    assert_eq!(hdrs["content-security-policy"], "frame-ancestors 'none'");

    // Atomically replace the manifest -> /healthz, /readyz, /v1/responses, /api/version return 503 + Retry-After: 5.
    let tmp = home.dir.join("package.json.new");
    fs::write(&tmp, r#"{"version":"2.101.0"}"#).unwrap();
    fs::rename(&tmp, &manifest).unwrap();

    let challenge = attestation::create_secret().unwrap();
    let secret = fs::read_to_string(home.dir.join(attestation::SECRET_FILE)).unwrap();
    let (st, hdrs, body) = send_custom(
        port,
        Method::GET,
        "/healthz",
        &[(attestation::CHALLENGE_HEADER, &challenge)],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(hdrs[RETRY_AFTER], "5");
    // Identity remains attestable while fenced!
    let expected_proof = attestation::proof(&secret, &challenge, std::process::id(), port).unwrap();
    assert_eq!(hdrs[attestation::PROOF_HEADER], expected_proof.as_str());
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["status"], "restart_required");
    assert_eq!(v["error"]["code"], "package_tree_changed");
    assert_eq!(v["installedVersion"], "2.101.0");

    for (method, path) in [
        (Method::GET, "/readyz"),
        (Method::POST, "/v1/responses"),
        (Method::GET, "/api/version"),
    ] {
        let (st, hdrs, _) = send_custom(port, method.clone(), path, &[], Bytes::new()).await;
        assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE, "{method} {path}");
        assert_eq!(hdrs[RETRY_AFTER], "5", "{method} {path}");
    }

    // Management auth endpoints remain reachable so operators can inspect/restart.
    let (st, hdrs, _) = send_custom(
        port,
        Method::GET,
        "/api/system/memory",
        &[(AUTHORIZATION.as_str(), "Bearer test-admin-token")],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(hdrs.contains_key("access-control-allow-origin"));
    assert!(hdrs.contains_key("access-control-allow-headers"));
    assert_eq!(hdrs["vary"], "Origin, Access-Control-Request-Headers");
    assert_eq!(hdrs["x-frame-options"], "DENY");
    assert_eq!(hdrs["content-security-policy"], "frame-ancestors 'none'");

    server.shutdown().await;
}

#[tokio::test]
async fn p13_13_management_cors_and_responses_preflight_preserve_allowed_origin() {
    let home = TestHome::new("p13_13_cors_origin");
    let cfg = HostConfig {
        cors_allow_origins: vec!["tauri://localhost".to_owned()],
        ..HostConfig::default()
    };
    let server = spawn_host(&home, cfg).await;
    let port = server.port();

    // Actual `/api/*` responses (both 401 and 200) must echo allowed Origin & management CORS headers.
    let (st, hdrs, _) = send_custom(
        port,
        Method::GET,
        "/api/system/memory",
        &[(ORIGIN.as_str(), "tauri://localhost")],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::UNAUTHORIZED);
    assert_eq!(hdrs["access-control-allow-origin"], "tauri://localhost");
    assert!(
        hdrs["access-control-allow-headers"]
            .to_str()
            .unwrap()
            .contains("X-OpenCodex-CSRF-Token")
    );

    let (st, hdrs, _) = send_custom(
        port,
        Method::GET,
        "/api/system/memory",
        &[
            (AUTHORIZATION.as_str(), "Bearer test-admin-token"),
            (ORIGIN.as_str(), "tauri://localhost"),
        ],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(hdrs["access-control-allow-origin"], "tauri://localhost");

    // `OPTIONS /v1/responses` must preserve validated Origin (not overwrite with http://localhost:<port>).
    let origin_127 = format!("http://127.0.0.1:{port}");
    let (st, hdrs, _) = send_custom(
        port,
        Method::OPTIONS,
        "/v1/responses",
        &[(ORIGIN.as_str(), origin_127.as_str())],
        Bytes::new(),
    )
    .await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    assert_eq!(hdrs["access-control-allow-origin"], origin_127.as_str());
    assert_eq!(
        hdrs["access-control-expose-headers"],
        "x-opencodex-request-id"
    );

    server.shutdown().await;
}
