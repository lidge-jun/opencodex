//! PRD P13-05 verification: secret redaction across Debug, Display, errors,
//! panic hook, and diagnostics logs; exhaustive typed `HostError` mapping; and
//! modular `listener` / `router` / `drain` server lifecycle.

mod common;

use std::collections::BTreeMap;
use std::fs;
use std::sync::Arc;

use bytes::Bytes;
use hyper::{Method, StatusCode};
use ocx_host::config::{HostConfig, ProviderConfig};
use ocx_host::diagnostics;
use ocx_host::errors::{
    AuthError, BindError, ConfigError, HostError, RequestBodyError, RouteError, UsageLogError,
};
use ocx_host::secret::{
    REDACTED, SecretString, format_redacted_panic, install_redacting_panic_hook, redact_text,
    redact_url_userinfo,
};
use ocx_host::upstream_http::{ParsedHttpUrl, UpstreamError, build_responses_url};
use ocx_host::{HostState, start_server};
use serde_json::json;
use tokio::io::AsyncWriteExt;

use common::{
    TestHome, get_admin_json, make_host_config, send_http, spawn_host, start_raw_upstream,
};

const API_KEY_SENTINEL: &str = concat!("sk-", "p1305-sentinel-apikey-9f8e7d6c5b");
const ADMIN_TOKEN_SENTINEL: &str = "p1305-sentinel-admin-token-4a3b2c1d";
const PROXY_PASS_SENTINEL: &str = "p1305-sentinel-proxy-pass-778899";
const TRUSTED_PROXY_PASS_SENTINEL: &str = "p1305-sentinel-dash-proxy-556677";

fn assert_zero_sentinels(surface: &str, text: &str, sentinels: &[&str]) {
    for sentinel in sentinels {
        assert!(
            !text.contains(sentinel),
            "secret sentinel leaked on {surface}: found {sentinel:?} in {text:?}"
        );
    }
}

#[test]
fn secret_sentinels_never_leak_in_debug_display_errors_diagnostics_or_panic() {
    let home = TestHome::new("p1305_sentinels");

    let mut providers = BTreeMap::new();
    providers.insert(
        "p1".to_owned(),
        ProviderConfig {
            adapter: "openai-responses".to_owned(),
            base_url: format!("http://proxyuser:{PROXY_PASS_SENTINEL}@127.0.0.1:9001/v1?api_key={API_KEY_SENTINEL}#frag"),
            auth_mode: Some("key".to_owned()),
            api_key: Some(SecretString::new(API_KEY_SENTINEL)),
            models: None,
            transient_retry_on_5xx: None,
            allow_private_network: Some(true),
            upstream_websocket: Some(false),
            retry_on_reset: None,
        },
    );
    let cfg = HostConfig {
        hostname: "127.0.0.1".to_owned(),
        port: Some(0),
        default_provider: Some("p1".to_owned()),
        allow_private_network: Some(true),
        upstream_websocket: None,
        retry_on_reset: None,
        providers,
        combos: BTreeMap::new(),
        dashboard_trusted_proxy: Some(json!({
            "origin": format!("https://dash:{TRUSTED_PROXY_PASS_SENTINEL}@dash.example.test"),
            "proxyAddresses": ["127.0.0.1"],
        })),
        shutdown_timeout_ms: None,
    };

    let plan = cfg.resolve_model("p1/m1").expect("resolve plan");
    let state = HostState::new(cfg.clone(), home.dir.clone(), ADMIN_TOKEN_SENTINEL, 10100);
    state.publish_attestation_secret();
    let att_secret = state
        .attestation_secret()
        .expect("attestation secret published")
        .to_owned();

    let sentinels = [
        API_KEY_SENTINEL,
        ADMIN_TOKEN_SENTINEL,
        PROXY_PASS_SENTINEL,
        TRUSTED_PROXY_PASS_SENTINEL,
        att_secret.as_str(),
    ];

    // 1. SecretString Debug and Display
    let secret = SecretString::new(API_KEY_SENTINEL);
    assert_eq!(format!("{secret:?}"), REDACTED);
    assert_eq!(format!("{secret}"), REDACTED);

    // 2. Debug output of every struct holding keys/tokens/proxy URLs/secrets
    let debug_surfaces = [
        (
            "ProviderConfig",
            format!("{:?} {:#?}", cfg.providers["p1"], cfg.providers["p1"]),
        ),
        ("HostConfig", format!("{cfg:?} {cfg:#?}")),
        ("RoutePlan", format!("{plan:?}")),
        ("ResolvedTarget", format!("{:?}", plan.targets[0])),
        ("HostState", format!("{state:?} {state:#?}")),
        (
            "ParsedHttpUrl",
            format!(
                "{:?}",
                ParsedHttpUrl {
                    https: false,
                    host: "127.0.0.1".to_owned(),
                    port: 9001,
                    host_header: "127.0.0.1:9001".to_owned(),
                    path_and_query: format!(
                        "/v1/responses?api_key={API_KEY_SENTINEL}&token={ADMIN_TOKEN_SENTINEL}"
                    ),
                }
            ),
        ),
    ];
    for (name, output) in debug_surfaces {
        assert_zero_sentinels(name, &output, &sentinels);
        assert!(
            output.contains(REDACTED),
            "{name} debug should include {REDACTED}: {output}"
        );
    }

    // 3. Validation, URL parsing, UpstreamError, and HostError Display + Debug
    let cfg_err = cfg
        .validate()
        .expect_err("userinfo base_url must fail validation");
    let url_err = build_responses_url(&format!(
        "http://proxyuser:{PROXY_PASS_SENTINEL}@127.0.0.1:9001/v1"
    ))
    .expect_err("userinfo URL must fail");
    let upstream_err = UpstreamError::Protocol(format!(
        "Authorization: Bearer {API_KEY_SENTINEL} x-opencodex-api-key: {ADMIN_TOKEN_SENTINEL}"
    ));
    let host_err = HostError::from(ConfigError::InvalidProviderUrl {
        provider: "p1".to_owned(),
        detail: format!(
            "bad url http://u:{PROXY_PASS_SENTINEL}@host key={API_KEY_SENTINEL} att={att_secret}"
        ),
    });

    for (name, text) in [
        ("HostConfig::validate Display", cfg_err.to_string()),
        ("HostConfig::validate Debug", format!("{cfg_err:?}")),
        ("build_responses_url Display", url_err.to_string()),
        ("build_responses_url Debug", format!("{url_err:?}")),
        ("UpstreamError Display", upstream_err.to_string()),
        ("UpstreamError Debug", format!("{upstream_err:?}")),
        ("HostError Display", host_err.to_string()),
        ("HostError Debug", format!("{host_err:?}")),
        (
            "redact_url_userinfo",
            redact_url_userinfo(&format!(
                "https://user:{PROXY_PASS_SENTINEL}@example.test/v1?token={ADMIN_TOKEN_SENTINEL}#secret"
            )),
        ),
    ] {
        assert_zero_sentinels(name, &text, &sentinels);
    }

    // 4. Diagnostics sanitizer
    let raw_diag = format!(
        "request failed bearer {API_KEY_SENTINEL} token={ADMIN_TOKEN_SENTINEL} url=http://u:{PROXY_PASS_SENTINEL}@127.0.0.1/v1 att={att_secret}"
    );
    let sanitized_diag = diagnostics::sanitize_diagnostic(&raw_diag);
    assert_zero_sentinels(
        "diagnostics::sanitize_diagnostic",
        &sanitized_diag,
        &sentinels,
    );
    assert!(sanitized_diag.contains(REDACTED));

    // 5. Panic hook formatting and live panic hook installation
    let raw_panic = format!(
        "unexpected state: {API_KEY_SENTINEL} {ADMIN_TOKEN_SENTINEL} http://u:{PROXY_PASS_SENTINEL}@127.0.0.1/v1 {att_secret}"
    );
    let formatted_panic =
        format_redacted_panic("test-worker", Some(("src/turn.rs", 42, 7)), &raw_panic);
    assert_zero_sentinels("format_redacted_panic", &formatted_panic, &sentinels);
    assert!(formatted_panic.contains(REDACTED));

    install_redacting_panic_hook();
    let caught = std::panic::catch_unwind(|| {
        panic!("panic sentinel check {API_KEY_SENTINEL} {ADMIN_TOKEN_SENTINEL}");
    });
    assert!(caught.is_err());

    let redacted = redact_text(&raw_panic);
    assert_zero_sentinels("redact_text", &redacted, &sentinels);
}

#[test]
fn binary_startup_errors_redact_proxy_passwords_and_api_keys_on_stderr() {
    let home = TestHome::new("p1305_bin_stderr");
    let config_json = json!({
        "hostname": "127.0.0.1",
        "port": 0,
        "providers": {
            "p1": {
                "adapter": "openai-responses",
                "baseUrl": format!("http://proxyuser:{PROXY_PASS_SENTINEL}@127.0.0.1:9001/v1"),
                "apiKey": API_KEY_SENTINEL,
                "allowPrivateNetwork": true
            }
        }
    });
    fs::write(home.dir.join("config.json"), config_json.to_string()).unwrap();

    let output = common::process::command(env!("CARGO_BIN_EXE_ocx-host"))
        .env("OPENCODEX_HOME", &home.dir)
        .env("OPENCODEX_ADMIN_AUTH_TOKEN", ADMIN_TOKEN_SENTINEL)
        .output()
        .expect("run ocx-host binary");
    assert!(
        !output.status.success(),
        "invalid userinfo baseUrl must exit nonzero"
    );
    let combined = format!(
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    assert_zero_sentinels(
        "ocx-host binary stderr/stdout",
        &combined,
        &[API_KEY_SENTINEL, ADMIN_TOKEN_SENTINEL, PROXY_PASS_SENTINEL],
    );
    assert!(
        combined.contains(REDACTED),
        "expected redacted placeholder in stderr: {combined}"
    );
}

#[test]
fn binary_handles_multibyte_utf8_diagnostics_without_double_panic_abort() {
    let home = TestHome::new("p1305_utf8_diag");
    let mut child = common::process::command(env!("CARGO_BIN_EXE_ocx-host"))
        .env("OPENCODEX_HOME", &home.dir)
        .env("OCX_MAX_IN_FLIGHT_BODY_BYTES", "bad")
        .args(["--port", "0"])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn ocx-host");

    let stdout = child.stdout.take().expect("stdout pipe");
    let mut reader = std::io::BufReader::new(stdout);
    let mut ready_line = String::new();
    use std::io::BufRead;
    reader.read_line(&mut ready_line).expect("read READY line");
    assert!(
        ready_line.starts_with("READY "),
        "expected clean READY startup without UTF-8 panic abort, got: {ready_line:?}"
    );
    let _ = child.kill();
    let _ = child.wait();
}

#[test]
fn host_error_exhaustive_status_codes_and_http_responses() {
    let cases: Vec<(HostError, StatusCode, &str)> = vec![
        (
            ConfigError::EmptyModel.into(),
            StatusCode::BAD_REQUEST,
            "empty_model",
        ),
        (
            ConfigError::UnknownProvider {
                provider: "missing".to_owned(),
            }
            .into(),
            StatusCode::BAD_REQUEST,
            "unknown_provider",
        ),
        (
            AuthError::Unauthorized.into(),
            StatusCode::UNAUTHORIZED,
            "unauthorized",
        ),
        (
            AuthError::ForbiddenHost.into(),
            StatusCode::FORBIDDEN,
            "forbidden_host",
        ),
        (
            AuthError::ForbiddenOrigin.into(),
            StatusCode::FORBIDDEN,
            "forbidden_origin",
        ),
        (
            AuthError::ForbiddenPeer.into(),
            StatusCode::FORBIDDEN,
            "forbidden_peer",
        ),
        (
            BindError::NonLoopbackAddress {
                host: "0.0.0.0".to_owned(),
            }
            .into(),
            StatusCode::SERVICE_UNAVAILABLE,
            "non_loopback_bind",
        ),
        (
            BindError::HomeAlreadyLocked.into(),
            StatusCode::SERVICE_UNAVAILABLE,
            "home_already_locked",
        ),
        (
            RequestBodyError::Draining.into(),
            StatusCode::SERVICE_UNAVAILABLE,
            "server_draining",
        ),
        (
            RequestBodyError::UnsupportedMediaType.into(),
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "unsupported_media_type",
        ),
        (
            RequestBodyError::TooLarge.into(),
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
        ),
        (
            RequestBodyError::CapacityExhausted.into(),
            StatusCode::SERVICE_UNAVAILABLE,
            "server_overloaded",
        ),
        (
            RequestBodyError::ReadTimeout.into(),
            StatusCode::REQUEST_TIMEOUT,
            "request_timeout",
        ),
        (
            RouteError::NotFound {
                method: "GET".to_owned(),
                path: "/unknown".to_owned(),
            }
            .into(),
            StatusCode::NOT_FOUND,
            "not_found",
        ),
        (
            RouteError::MalformedUsageQuery.into(),
            StatusCode::BAD_REQUEST,
            "malformed_usage_query",
        ),
        (
            UpstreamError::Cancelled.into(),
            StatusCode::from_u16(499).unwrap(),
            "client_cancel",
        ),
        (
            UsageLogError::FlushTimeout { unconfirmed: 2 }.into(),
            StatusCode::INTERNAL_SERVER_ERROR,
            "usage_log_flush_timeout",
        ),
    ];

    for (err, expected_status, expected_code) in cases {
        assert_eq!(err.status_code(), expected_status, "{err:?}");
        assert_eq!(err.error_code(), expected_code, "{err:?}");
        let resp = err.to_http_response(Some("req_test_1"));
        assert_eq!(resp.status(), expected_status, "{err:?}");
    }
}

#[tokio::test]
async fn modular_listener_router_and_drain_release_home_lock_on_shutdown() {
    let home = TestHome::new("p1305_modular_drain");
    let upstream = start_raw_upstream(|mut sock, _| async move {
        let body = r#"{"id":"r1","status":"completed","usage":{"input_tokens":3,"output_tokens":4,"total_tokens":7}}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = sock.write_all(resp.as_bytes()).await;
    })
    .await;

    let server = spawn_host(&home, make_host_config(upstream, upstream)).await;
    let (status, _, _) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model": "p1/m1", "stream": false, "input": "ping"}).to_string(),
        )),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["total"], 1);
    server.shutdown().await;

    // After drain completes, the home lock is released and a new listener can bind.
    let second_state = HostState::new(
        make_host_config(upstream, upstream),
        home.dir.clone(),
        "test-admin-token",
        0,
    );
    let second = start_server(Arc::clone(&second_state), "127.0.0.1", 0)
        .await
        .expect("rebind after graceful drain");
    let logs2 = get_admin_json(second.port(), "/api/logs").await;
    assert_eq!(logs2["total"], 1);
    second.shutdown().await;
}
