mod common;

use std::fs;
use std::io;
use std::process::Stdio;

use hyper::{Method, StatusCode};
use ocx_host::config::HostConfig;
use serde_json::Value;

use common::{TestHome, send_http, spawn_host};

#[tokio::test]
async fn e1_healthz_exposes_build_sha_and_build_dirty() {
    let home = TestHome::new("e1_healthz");
    let server = spawn_host(&home, HostConfig::default()).await;

    let (status, _, body) = send_http(server.port(), Method::GET, "/healthz", None, None).await;
    assert_eq!(status, StatusCode::OK);
    let parsed: Value = serde_json::from_slice(&body).expect("valid healthz json");
    assert_eq!(parsed["status"], "ok");
    assert_eq!(parsed["engine"], "rust-m1");

    let build_sha = parsed["buildSha"]
        .as_str()
        .expect("buildSha must be string");
    assert!(
        build_sha == "unknown"
            || (build_sha.len() == 40 && build_sha.bytes().all(|b| b.is_ascii_hexdigit())),
        "unexpected buildSha: {build_sha}"
    );
    let build_sha_source = parsed["buildShaSource"]
        .as_str()
        .expect("buildShaSource must be string");
    assert!(
        matches!(build_sha_source, "git" | "env"),
        "unexpected buildShaSource: {build_sha_source}"
    );
    assert!(
        parsed["buildDirty"].is_boolean(),
        "buildDirty must be boolean: {parsed}"
    );
    server.shutdown().await;
}

#[test]
fn e5_config_rejects_unsupported_and_unknown_fields_fail_closed() {
    let cases = [
        (r#"{"upstreamWebsocket": true}"#, "upstreamWebsocket"),
        (r#"{"retryOnReset": true}"#, "retryOnReset"),
        (
            r#"{"retryOnReset": {"enabled": true, "replacements": 1}}"#,
            "retryOnReset",
        ),
        (r#"{"bogusUnsupportedKey": 1}"#, "unknown field"),
        (
            r#"{"providers": {"p1": {"baseUrl": "http://127.0.0.1:9001/v1", "bogusProviderKey": true}}}"#,
            "unknown field",
        ),
        (
            r#"{"providers": {"p1": {"baseUrl": "http://127.0.0.1:9001/v1", "authMode": "oauth"}}}"#,
            "authMode",
        ),
        (
            r#"{"providers": {"p1": {"baseUrl": "http://127.0.0.1:9001/v1", "adapter": "anthropic"}}}"#,
            "adapter",
        ),
        (
            r#"{"providers": {"p1": {"baseUrl": "http://127.0.0.1:9001/v1", "upstreamWebsocket": true}}}"#,
            "upstreamWebsocket",
        ),
        (
            r#"{"providers": {"p1": {"baseUrl": "http://127.0.0.1:9001/v1", "retryOnReset": true}}}"#,
            "retryOnReset",
        ),
        (
            r#"{"providers": {"p1": {"baseUrl": "http://127.0.0.1:9001/v1", "transientRetryOn5xx": {"attempts": 0}}}}"#,
            "attempts",
        ),
        (
            r#"{"providers": {"p1": {"baseUrl": "http://127.0.0.1:9001/v1", "transientRetryOn5xx": {"attempts": 11}}}}"#,
            "attempts",
        ),
        (
            r#"{"providers": {"p1": {"baseUrl": "http://127.0.0.1:9001/v1", "transientRetryOn5xx": {"bogus": 1}}}}"#,
            "unknown field",
        ),
    ];

    for (raw, expected_substr) in cases {
        let err = HostConfig::parse_and_validate(raw)
            .expect_err(&format!("expected failure for config: {raw}"));
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput, "config: {raw}");
        assert!(
            err.to_string().contains(expected_substr),
            "expected '{expected_substr}' in error '{err}' for config: {raw}"
        );
    }
}

#[test]
fn e5_config_accepts_legitimate_m1_engine_runner_config() {
    // Matches native/ocx-e2e/verifier/engine-runner.ts `buildIsolatedConfig`.
    let valid_m1 = r#"{
        "hostname": "127.0.0.1",
        "port": 0,
        "defaultProvider": "p1",
        "providers": {
            "p1": {
                "adapter": "openai-responses",
                "baseUrl": "http://127.0.0.1:18080/p1/v1",
                "authMode": "key",
                "apiKey": "synth-key",
                "allowPrivateNetwork": true,
                "upstreamWebsocket": false,
                "transientRetryOn5xx": {
                    "enabled": true,
                    "attempts": 1
                }
            },
            "p2": {
                "adapter": "openai-responses",
                "baseUrl": "http://127.0.0.1:18080/p2/v1",
                "authMode": "key",
                "apiKey": "synth-key",
                "allowPrivateNetwork": true,
                "upstreamWebsocket": false,
                "retryOnReset": false,
                "transientRetryOn5xx": {
                    "enabled": true,
                    "attempts": 3
                }
            }
        },
        "combos": {
            "ov": {
                "strategy": "failover",
                "waitForCooldownMs": 0,
                "targets": [
                    { "provider": "p1", "model": "m-combo-fail" },
                    { "provider": "p2", "model": "m2" }
                ]
            }
        }
    }"#;

    let cfg = HostConfig::parse_and_validate(valid_m1).expect("valid M1 config must succeed");
    assert_eq!(cfg.default_provider.as_deref(), Some("p1"));
    assert_eq!(cfg.providers.len(), 2);
    assert_eq!(cfg.combos.len(), 1);
}

#[test]
fn e5_binary_refuses_startup_on_unsupported_config_json() {
    let home = TestHome::new("e5_bin_fail");
    fs::write(
        home.dir.join("config.json"),
        r#"{"upstreamWebsocket": true}"#,
    )
    .unwrap();

    let out = common::process::command(env!("CARGO_BIN_EXE_ocx-host"))
        .args(["--port", "0"])
        .env("OPENCODEX_HOME", &home.dir)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .output()
        .expect("run ocx-host");

    assert!(!out.status.success(), "ocx-host must exit non-zero");
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("upstreamWebsocket"),
        "stderr should explain rejection: {stderr}"
    );
}
