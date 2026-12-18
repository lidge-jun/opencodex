mod common;

use std::collections::BTreeMap;
use std::fs;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::header::{
    ACCESS_CONTROL_ALLOW_HEADERS, ACCESS_CONTROL_ALLOW_METHODS, ACCESS_CONTROL_ALLOW_ORIGIN,
    ACCESS_CONTROL_EXPOSE_HEADERS, AUTHORIZATION, CONTENT_TYPE, HOST, VARY,
};
use hyper::{Method, Request, StatusCode};
use hyper_util::rt::TokioIo;
use ocx_host::config::{
    HostConfig, ProviderConfig, TransientRetryConfig, load_or_create_admin_token,
    resolve_opencodex_home_from,
};
use ocx_host::upstream_http::{UpstreamError, build_responses_url, post_responses};
use ocx_host::{HostState, start_server};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use tokio_util::sync::CancellationToken;

use common::{
    TestHome, get_admin_json, make_host_config, send_http, spawn_host, start_raw_upstream,
    write_chunk,
};

#[test]
fn cr04_missing_default_provider_rejected_at_startup_and_resolve() {
    let home = TestHome::new("cr04");
    fs::write(
        home.dir.join("config.json"),
        r#"{
            "defaultProvider": "missing",
            "providers": {
                "p1": { "adapter": "openai-responses", "baseUrl": "http://127.0.0.1:9001/v1" }
            }
        }"#,
    )
    .unwrap();
    let err = HostConfig::load_from_home(&home.dir).unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput);
    assert!(err.to_string().contains("defaultProvider"));

    let mut providers = BTreeMap::new();
    providers.insert(
        "p1".to_owned(),
        ProviderConfig {
            adapter: "openai-responses".to_owned(),
            base_url: "http://127.0.0.1:9001/v1".to_owned(),
            auth_mode: None,
            api_key: None,
            models: vec![],
            transient_retry_on_5xx: None,
            allow_private_network: Some(true),
            upstream_websocket: None,
            retry_on_reset: None,
        },
    );
    let cfg = HostConfig {
        default_provider: Some("missing".to_owned()),
        providers,
        ..HostConfig::default()
    };
    let resolve_err = cfg.resolve_model("bare-model").unwrap_err();
    assert!(resolve_err.contains("missing"));
}

#[tokio::test]
async fn cr05_usage_rejects_unsupported_filters() {
    let home = TestHome::new("cr05");
    let server = spawn_host(&home, HostConfig::default()).await;

    for bad_path in [
        "/api/usage?range=24h&surface=all",
        "/api/usage?range=all&surface=claude",
        "/api/usage?range=7d",
    ] {
        let (st, _, body) = send_http(
            server.port(),
            Method::GET,
            bad_path,
            Some((AUTHORIZATION.as_str(), "Bearer test-admin-token")),
            None,
        )
        .await;
        assert_eq!(st, StatusCode::BAD_REQUEST, "{bad_path}");
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["error"]["type"], "unsupported_filter");
    }

    let ok = get_admin_json(server.port(), "/api/usage?range=all&surface=all").await;
    assert_eq!(ok["range"], "all");
    assert_eq!(ok["surface"], "all");
    server.shutdown().await;
}

#[tokio::test]
async fn cr07_sse_idle_timeout_emits_504_in_preflight_and_live_without_failover() {
    let home = TestHome::new("cr07");
    let p2_hits = Arc::new(AtomicUsize::new(0));
    let p2_hits_c = Arc::clone(&p2_hits);

    let p1 = start_raw_upstream(move |mut sock, req| async move {
        let body_str = String::from_utf8_lossy(&req.body);
        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        let _ = sock.write_all(head.as_bytes()).await;
        if body_str.contains("preflight-stall") {
            let _ = write_chunk(
                &mut sock,
                b"event: codex.rate_limits\ndata: {\"type\":\"codex.rate_limits\"}\n\n",
            )
            .await;
        } else {
            let _ = write_chunk(
                &mut sock,
                b"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\n",
            )
            .await;
        }
        tokio::time::sleep(Duration::from_secs(5)).await;
    })
    .await;

    let p2 = start_raw_upstream(move |mut sock, _req| {
        let h = Arc::clone(&p2_hits_c);
        async move {
            h.fetch_add(1, Ordering::SeqCst);
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}")
                .await;
        }
    })
    .await;

    let state = HostState::new(
        make_host_config(p1, p2),
        home.dir.clone(),
        "test-admin-token".to_owned(),
        0,
    );
    state.set_sse_idle_timeout(Duration::from_millis(120));
    let server = start_server(state, "127.0.0.1", 0).await.unwrap();

    // Case A: preflight stall on combo must emit 504 upstream_stall_timeout with 0 p2 failover.
    let (st_a, _, bytes_a) = tokio::time::timeout(
        Duration::from_secs(2),
        send_http(
            server.port(),
            Method::POST,
            "/v1/responses",
            None,
            Some(Bytes::from(
                json!({"model":"combo/fast","stream":true,"input":"preflight-stall"}).to_string(),
            )),
        ),
    )
    .await
    .expect("preflight stall must time out promptly");
    assert_eq!(st_a, StatusCode::OK);
    let text_a = String::from_utf8(bytes_a.to_vec()).unwrap();
    assert!(text_a.contains("upstream_stall_timeout"), "got: {text_a}");
    assert_eq!(text_a.matches("data: [DONE]\n\n").count(), 1);
    assert_eq!(p2_hits.load(Ordering::SeqCst), 0);

    // Case B: live relay stall on single target must emit 504 upstream_stall_timeout.
    let (st_b, _, bytes_b) = tokio::time::timeout(
        Duration::from_secs(2),
        send_http(
            server.port(),
            Method::POST,
            "/v1/responses",
            None,
            Some(Bytes::from(
                json!({"model":"p1/m1","stream":true,"input":"live-stall"}).to_string(),
            )),
        ),
    )
    .await
    .expect("live stall must time out promptly");
    assert_eq!(st_b, StatusCode::OK);
    let text_b = String::from_utf8(bytes_b.to_vec()).unwrap();
    assert!(text_b.contains("\"delta\":\"hi\""));
    assert!(text_b.contains("upstream_stall_timeout"), "got: {text_b}");
    assert_eq!(text_b.matches("data: [DONE]\n\n").count(), 1);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["total"], 2);
    for idx in [0, 1] {
        assert_eq!(logs["logs"][idx]["status"], 504);
        assert_eq!(logs["logs"][idx]["errorCode"], "upstream_stall_timeout");
        assert_eq!(logs["logs"][idx]["attempts"][0]["streamAborted"], true);
    }
    server.shutdown().await;
}

#[tokio::test]
async fn cr09_client_disconnect_before_synthetic_terminal_records_499() {
    let home = TestHome::new("cr09");
    let p1 = start_raw_upstream(move |mut sock, _req| async move {
        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        let _ = sock.write_all(head.as_bytes()).await;
        // Send enough chunks to fill the mpsc channel (cap 32) and end cleanly without terminal.
        for i in 0..48 {
            let chunk = format!(
                "event: response.output_text.delta\ndata: {{\"type\":\"response.output_text.delta\",\"delta\":\"c{i}\"}}\n\n"
            );
            if write_chunk(&mut sock, chunk.as_bytes()).await.is_err() {
                return;
            }
        }
        let _ = sock.write_all(b"0\r\n\r\n").await;
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p1)).await;
    {
        let stream = TcpStream::connect(("127.0.0.1", server.port()))
            .await
            .unwrap();
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .unwrap();
        let conn_task = tokio::spawn(async move {
            let _ = conn.await;
        });
        let req = Request::builder()
            .method(Method::POST)
            .uri("/v1/responses")
            .header(HOST, format!("127.0.0.1:{}", server.port()))
            .header(CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from(
                json!({"model":"p1/m1","stream":true,"input":"backpressure"}).to_string(),
            )))
            .unwrap();
        let mut resp = sender.send_request(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let _ = resp.body_mut().frame().await;
        // Disconnect immediately while the relay is trying to enqueue remaining chunks/synthetic terminal.
        drop(resp);
        drop(sender);
        conn_task.abort();
    }

    tokio::time::sleep(Duration::from_millis(120)).await;
    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["total"], 1);
    assert_eq!(logs["logs"][0]["status"], 499);
    assert_eq!(logs["logs"][0]["closeReason"], "client_cancel");
    server.shutdown().await;
}

#[test]
fn cr10_cr11_admin_token_rejects_header_unsafe_chars_and_broad_unix_mode() {
    let home = TestHome::new("cr10_11");
    assert_eq!(
        load_or_create_admin_token(&home.dir, Some("bad\ntoken"))
            .unwrap_err()
            .kind(),
        std::io::ErrorKind::InvalidData
    );
    assert_eq!(
        load_or_create_admin_token(&home.dir, Some("bad token"))
            .unwrap_err()
            .kind(),
        std::io::ErrorKind::InvalidData
    );
    assert_eq!(
        load_or_create_admin_token(&home.dir, Some("good-token\n")).unwrap(),
        "good-token"
    );

    let tok_path = home.dir.join("admin-api-token");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::write(&tok_path, "valid-token\n").unwrap();
        fs::set_permissions(&tok_path, fs::Permissions::from_mode(0o644)).unwrap();
        assert_eq!(
            load_or_create_admin_token(&home.dir, None)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::PermissionDenied
        );

        fs::write(&tok_path, "line1\nline2\n").unwrap();
        fs::set_permissions(&tok_path, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(
            load_or_create_admin_token(&home.dir, None)
                .unwrap_err()
                .kind(),
            std::io::ErrorKind::InvalidData
        );

        fs::write(&tok_path, "valid-token\n").unwrap();
        fs::set_permissions(&tok_path, fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(
            load_or_create_admin_token(&home.dir, None).unwrap(),
            "valid-token"
        );
    }
}

#[tokio::test]
async fn cr12_options_preflight_on_v1_responses_returns_204_with_cors_headers() {
    let home = TestHome::new("cr12");
    let server = spawn_host(&home, HostConfig::default()).await;
    let (st, hdrs, body) = send_http(server.port(), Method::OPTIONS, "/v1/responses", None, None).await;
    assert_eq!(st, StatusCode::NO_CONTENT);
    assert!(body.is_empty());
    assert_eq!(
        hdrs.get(ACCESS_CONTROL_ALLOW_ORIGIN).unwrap().to_str().unwrap(),
        format!("http://localhost:{}", server.port())
    );
    assert!(hdrs.get(ACCESS_CONTROL_ALLOW_METHODS).is_some());
    assert!(hdrs.get(ACCESS_CONTROL_ALLOW_HEADERS).is_some());
    assert_eq!(
        hdrs.get(ACCESS_CONTROL_EXPOSE_HEADERS).unwrap().to_str().unwrap(),
        "x-opencodex-request-id"
    );
    assert!(hdrs.get(VARY).is_some());
    server.shutdown().await;
}

#[tokio::test]
async fn cr14_cr15_usage_write_failure_counted_and_default_home_isolated() {
    let isolated = resolve_opencodex_home_from(None, Some("/tmp/mock-user-home"));
    assert_eq!(isolated, std::path::PathBuf::from("/tmp/mock-user-home/.opencodex-rust-m1"));
    let explicit = resolve_opencodex_home_from(Some("/tmp/custom-ocx"), Some("/tmp/mock-user-home"));
    assert_eq!(explicit, std::path::PathBuf::from("/tmp/custom-ocx"));

    let home = TestHome::new("cr14");
    // Place a directory where usage.jsonl should be to force OpenOptions error.
    fs::create_dir_all(home.dir.join("usage.jsonl")).unwrap();
    let p1 = start_raw_upstream(move |mut sock, _req| async move {
        let body = r#"{"id":"resp_1","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = sock.write_all(resp.as_bytes()).await;
    })
    .await;
    let state = HostState::new(
        make_host_config(p1, p1),
        home.dir.clone(),
        "test-admin-token".to_owned(),
        0,
    );
    let server = start_server(Arc::clone(&state), "127.0.0.1", 0).await.unwrap();
    let (st, _, _) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(json!({"model":"p1/m1","input":"ok"}).to_string())),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    state.flush_usage_log_async().await;
    assert!(state.usage_write_failures() >= 1);
    server.shutdown().await;
}

#[tokio::test]
async fn cr16_policy_rejection_does_not_count_as_upstream_send() {
    let home = TestHome::new("cr16");
    let mut cfg = make_host_config(9999, 9999);
    cfg.providers.get_mut("p1").unwrap().allow_private_network = None;
    let server = spawn_host(&home, cfg).await;

    let (st, _, body) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(json!({"model":"p1/m1","input":"blocked"}).to_string())),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
    assert!(String::from_utf8_lossy(&body).contains("invalid_upstream_url"));

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["total"], 1);
    assert_eq!(logs["logs"][0]["attempts"].as_array().unwrap().len(), 1);
    assert_eq!(logs["logs"][0]["attempts"][0]["sendCount"], 0);
    assert_eq!(logs["logs"][0]["spend"]["sends"], 0);
    assert_eq!(logs["logs"][0]["spend"]["settled"], 0);
    assert_eq!(logs["logs"][0]["spend"]["unresolved"], 0);

    let usage = get_admin_json(server.port(), "/api/usage?range=all&surface=all").await;
    assert_eq!(usage["summary"]["sends"], 0);
    assert_eq!(usage["summary"]["settledSends"], 0);
    assert_eq!(usage["summary"]["unresolvedSends"], 0);
    server.shutdown().await;
}

#[tokio::test]
async fn cr17_ambiguous_send_seals_turn_and_never_fails_over_to_p2() {
    let home = TestHome::new("cr17");
    let p1_hits = Arc::new(AtomicUsize::new(0));
    let p2_hits = Arc::new(AtomicUsize::new(0));
    let p1_c = Arc::clone(&p1_hits);
    let p2_c = Arc::clone(&p2_hits);

    let p1 = start_raw_upstream(move |sock, _req| {
        let h = Arc::clone(&p1_c);
        async move {
            // POST was fully received; drop socket immediately without sending HTTP response headers!
            h.fetch_add(1, Ordering::SeqCst);
            drop(sock);
        }
    })
    .await;
    let p2 = start_raw_upstream(move |mut sock, _req| {
        let h = Arc::clone(&p2_c);
        async move {
            h.fetch_add(1, Ordering::SeqCst);
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}")
                .await;
        }
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p2)).await;
    let (st, _, body) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(json!({"model":"combo/fast","input":"ambiguous"}).to_string())),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
    assert!(String::from_utf8_lossy(&body).contains("upstream_ambiguous_send"));
    assert_eq!(p1_hits.load(Ordering::SeqCst), 1);
    assert_eq!(p2_hits.load(Ordering::SeqCst), 0);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["logs"][0]["attempts"].as_array().unwrap().len(), 1);
    assert_eq!(logs["logs"][0]["errorCode"], "upstream_ambiguous_send");
    server.shutdown().await;
}

#[tokio::test]
async fn cr18_retry_exhaustion_preserves_upstream_content_type() {
    let home = TestHome::new("cr18");
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_c = Arc::clone(&hits);
    let p1 = start_raw_upstream(move |mut sock, _req| {
        let h = Arc::clone(&hits_c);
        async move {
            h.fetch_add(1, Ordering::SeqCst);
            let _ = sock
                .write_all(
                    b"HTTP/1.1 503 Service Unavailable\r\nContent-Type: text/plain; charset=utf-8\r\nRetry-After: 7\r\nContent-Length: 16\r\nConnection: close\r\n\r\ntemporarily down",
                )
                .await;
        }
    })
    .await;

    let mut cfg = make_host_config(p1, p1);
    // Use attempts=4 so codex_text_guarded's base_send_allowance=3 denies the 4th send
    // and exercises the `last_error_response` budget-exhaustion return path.
    cfg.providers.get_mut("p1").unwrap().transient_retry_on_5xx = Some(TransientRetryConfig {
        enabled: true,
        attempts: 4,
    });
    let server = spawn_host(&home, cfg).await;
    let (st, hdrs, body) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(json!({"model":"p1/m1","input":"retry"}).to_string())),
    )
    .await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        hdrs.get(CONTENT_TYPE).unwrap().to_str().unwrap(),
        "text/plain; charset=utf-8"
    );
    assert_eq!(hdrs.get("retry-after").unwrap().to_str().unwrap(), "7");
    assert_eq!(&body[..], b"temporarily down");
    assert_eq!(hits.load(Ordering::SeqCst), 3);
    server.shutdown().await;
}

#[tokio::test]
async fn cr21_cr22_cr23_url_query_media_type_and_cleartext_credential_guard() {
    let u = build_responses_url("http://example.com?region=us").unwrap();
    assert_eq!(u.host, "example.com");
    assert_eq!(u.port, 80);
    assert_eq!(u.path_and_query, "/responses?region=us");

    // CR#23: Credentialed cleartext HTTP to non-loopback rejected at startup and connect.
    let home = TestHome::new("cr23");
    fs::write(
        home.dir.join("config.json"),
        r#"{
            "providers": {
                "remote": {
                    "adapter": "openai-responses",
                    "baseUrl": "http://example.com/v1",
                    "apiKey": "sk-secret"
                }
            }
        }"#,
    )
    .unwrap();
    let cfg_err = HostConfig::load_from_home(&home.dir).unwrap_err();
    assert_eq!(cfg_err.kind(), std::io::ErrorKind::InvalidInput);
    assert!(cfg_err.to_string().contains("cleartext HTTP"));

    let cancel = CancellationToken::new();
    let send_err = post_responses(
        "http://8.8.8.8:80/v1",
        Some("sk-secret"),
        Some(true),
        Bytes::from_static(b"{}"),
        false,
        &cancel,
    )
    .await
    .err()
    .expect("must refuse credential over non-loopback cleartext HTTP");
    assert!(matches!(send_err, UpstreamError::InvalidUrl(_)));

    // CR#22: Parameter mentioning text/event-stream is NOT treated as SSE.
    let p1 = start_raw_upstream(move |mut sock, _req| async move {
        let body = r#"{"id":"resp_json","usage":{"input_tokens":3,"output_tokens":4,"total_tokens":7}}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json; profile=\"text/event-stream\"\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = sock.write_all(resp.as_bytes()).await;
    })
    .await;
    let server = spawn_host(&home, make_host_config(p1, p1)).await;
    let (st, hdrs, body) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(json!({"model":"p1/m1","input":"json-not-sse"}).to_string())),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        hdrs.get(CONTENT_TYPE)
            .unwrap()
            .to_str()
            .unwrap()
            .starts_with("application/json")
    );
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["id"], "resp_json");
    server.shutdown().await;
}
