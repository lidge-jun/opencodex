mod common;

use std::collections::BTreeMap;
use std::fs;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::header::{AUTHORIZATION, CONTENT_TYPE, HOST, ORIGIN};
use hyper::{Method, Request, StatusCode};
use hyper_util::rt::TokioIo;
use ocx_host::config::{HostConfig, ProviderConfig, load_or_create_admin_token};
use ocx_host::sse_helpers::{extract_bare_error_evidence, status_for_terminal};
use ocx_host::{HostState, start_server};
use ocx_protocol::TerminalKind;
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;

use common::{
    TestHome, finish_chunked, get_admin_json, make_host_config, send_http, spawn_host,
    start_raw_upstream, write_chunk,
};

#[tokio::test]
async fn p0_sec_1_rejects_non_loopback_bind_and_normalizes_localhost() {
    let home = TestHome::new("p0_sec_1");
    let state = HostState::new(HostConfig::default(), home.dir.clone(), "tok".to_owned(), 0);
    for bad in ["0.0.0.0", "::", "192.168.1.10", "example.com"] {
        let err = start_server(Arc::clone(&state), bad, 0)
            .await
            .err()
            .expect("must fail");
        assert_eq!(
            err.kind(),
            std::io::ErrorKind::InvalidInput,
            "bad host {bad}"
        );
    }
    let srv = start_server(Arc::clone(&state), "localhost", 0)
        .await
        .unwrap();
    assert!(srv.addr.ip().is_loopback());
    assert_eq!(srv.base_url(), format!("http://127.0.0.1:{}", srv.port()));
    srv.shutdown().await;
}

#[test]
fn p1_sec_2_admin_token_rejects_symlink_and_oversized_file() {
    let home = TestHome::new("p1_sec_2");
    let big_path = home.dir.join("admin-api-token");
    fs::write(&big_path, "a".repeat(600)).unwrap();
    let err = load_or_create_admin_token(&home.dir, None).unwrap_err();
    assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
    fs::remove_file(&big_path).unwrap();

    #[cfg(unix)]
    {
        let target = home.dir.join("other-secret");
        fs::write(&target, "real-token").unwrap();
        std::os::unix::fs::symlink(&target, &big_path).unwrap();
        let err = load_or_create_admin_token(&home.dir, None).unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidData);
        fs::remove_file(&big_path).unwrap();
    }

    let created = load_or_create_admin_token(&home.dir, None).unwrap();
    assert_eq!(created.len(), ocx_host::security::ADMIN_TOKEN_LEN);
    assert!(ocx_host::security::is_valid_admin_token(
        created.expose_secret()
    ));
    assert_eq!(
        load_or_create_admin_token(&home.dir, None).unwrap(),
        created
    );
}

#[tokio::test]
async fn p1_sec_3_ssrf_default_deny_blocks_loopback_when_allow_private_omitted() {
    let home = TestHome::new("p1_sec_3");
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&hits);
    let p1 = start_raw_upstream(move |mut sock, _req| {
        let h = Arc::clone(&hits_clone);
        async move {
            h.fetch_add(1, Ordering::SeqCst);
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}")
                .await;
        }
    })
    .await;

    let mut providers = BTreeMap::new();
    providers.insert(
        "p1".to_owned(),
        ProviderConfig {
            adapter: "openai-responses".to_owned(),
            base_url: format!("http://127.0.0.1:{p1}/v1"),
            auth_mode: None,
            api_key: None,
            models: None,
            transient_retry_on_5xx: None,
            // Omitted (None) MUST default-deny loopback/private addresses!
            allow_private_network: None,
            upstream_websocket: None,
            retry_on_reset: None,
        },
    );
    let cfg = HostConfig {
        hostname: "127.0.0.1".to_owned(),
        port: Some(0),
        default_provider: Some("p1".to_owned()),
        allow_private_network: None,
        upstream_websocket: None,
        retry_on_reset: None,
        providers,
        combos: BTreeMap::new(),
        dashboard_trusted_proxy: None,
        shutdown_timeout_ms: None,
    };
    let server = spawn_host(&home, cfg).await;
    let (st, _, body) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model":"p1/m1","input":"ssrf"}).to_string(),
        )),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
    assert_eq!(hits.load(Ordering::SeqCst), 0);
    assert!(String::from_utf8_lossy(&body).contains("invalid_upstream_url"));
    server.shutdown().await;
}

#[tokio::test]
async fn p1_sec_1_and_4_api_preauth_csrf_host_origin_and_content_type() {
    let home = TestHome::new("p1_sec_4");
    let server = spawn_host(&home, HostConfig::default()).await;
    let port = server.port();

    // P1-SEC-1: Unauthenticated `/api` and `/api/__nonexistent` both return 401.
    for path in ["/api", "/api/__nonexistent"] {
        let (st, _, _) = send_http(port, Method::GET, path, None, None).await;
        assert_eq!(st, StatusCode::UNAUTHORIZED, "{path}");
    }
    // Authenticated `/api/__nonexistent` returns 404 JSON.
    let (st, _, _) = send_http(
        port,
        Method::GET,
        "/api/__nonexistent",
        Some((AUTHORIZATION.as_str(), "Bearer test-admin-token")),
        None,
    )
    .await;
    assert_eq!(st, StatusCode::NOT_FOUND);

    // P1-SEC-4: Non-loopback Host header rejected with 403.
    let send_custom = |host: String,
                       origin: Option<&'static str>,
                       ct: &'static str,
                       path: &'static str,
                       method: Method| async move {
        let stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .unwrap();
        common::spawn_fixture(async move {
            let _ = conn.await;
        });
        let mut b = Request::builder()
            .method(method)
            .uri(path)
            .header(HOST, host)
            .header(CONTENT_TYPE, ct);
        if let Some(o) = origin {
            b = b.header(ORIGIN, o);
        }
        let req = b.body(Full::new(Bytes::from_static(b"{}"))).unwrap();
        let resp = sender.send_request(req).await.unwrap();
        let st = resp.status();
        let _ = resp.into_body().collect().await;
        st
    };

    assert_eq!(
        send_custom(
            "evil.com:8080".into(),
            None,
            "application/json",
            "/healthz",
            Method::GET
        )
        .await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        send_custom(
            format!("127.0.0.1:{port}"),
            Some("https://evil.com"),
            "application/json",
            "/v1/responses",
            Method::POST
        )
        .await,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        send_custom(
            format!("127.0.0.1:{port}"),
            None,
            "text/plain",
            "/v1/responses",
            Method::POST
        )
        .await,
        StatusCode::UNSUPPORTED_MEDIA_TYPE
    );
    // Multi-Origin header bypass must be rejected with 403.
    {
        let stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .unwrap();
        common::spawn_fixture(async move {
            let _ = conn.await;
        });
        let req = Request::builder()
            .method(Method::POST)
            .uri("/v1/responses")
            .header(HOST, format!("127.0.0.1:{port}"))
            .header(ORIGIN, "http://localhost:3000")
            .header(ORIGIN, "https://evil.com")
            .header(CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from_static(b"{}")))
            .unwrap();
        let resp = sender.send_request(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::FORBIDDEN);
    }
    // P1-HOST-6: /api/system/memory exposes isDraining.
    let mem = get_admin_json(port, "/api/system/memory").await;
    assert_eq!(mem["isDraining"], false);
    server.shutdown().await;
}

#[tokio::test]
async fn p1_host_1_lingering_upstream_after_completed_exits_promptly() {
    let home = TestHome::new("p1_host_1");
    let p1 = start_raw_upstream(move |mut sock, _req| async move {
        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        sock.write_all(head.as_bytes()).await.unwrap();
        write_chunk(
            &mut sock,
            b"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":2,\"output_tokens\":3,\"total_tokens\":5}}}\n\n",
        )
        .await
        .unwrap();
        // Deliberately linger without sending 0\r\n\r\n or closing the socket!
        tokio::time::sleep(Duration::from_secs(30)).await;
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p1)).await;
    let body = Bytes::from(json!({"model":"p1/m1","stream":true,"input":"linger"}).to_string());
    let (status, _, bytes) = tokio::time::timeout(
        Duration::from_secs(2),
        send_http(
            server.port(),
            Method::POST,
            "/v1/responses",
            None,
            Some(body),
        ),
    )
    .await
    .expect("must finish promptly once response.completed arrives");
    assert_eq!(status, StatusCode::OK);
    let text = String::from_utf8(bytes.to_vec()).unwrap();
    assert!(text.contains("response.completed"));
    assert_eq!(text.matches("data: [DONE]\n\n").count(), 1);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["logs"][0]["status"], 200);
    assert_eq!(logs["logs"][0]["terminalStatus"], "completed");
    assert_eq!(logs["logs"][0]["closeReason"], "terminal");
    server.shutdown().await;
}

#[tokio::test]
async fn p1_host_2_bare_error_followed_by_tcp_reset_preserves_bare_verdict() {
    let home = TestHome::new("p1_host_2");
    let p1 = start_raw_upstream(move |mut sock, _req| async move {
        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        sock.write_all(head.as_bytes()).await.unwrap();
        write_chunk(
            &mut sock,
            b"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\n",
        )
        .await
        .unwrap();
        write_chunk(
            &mut sock,
            b"event: error\ndata: {\"type\":\"error\",\"code\":\"server_is_overloaded\",\"message\":\"busy\"}\n\n",
        )
        .await
        .unwrap();
        // Truncated chunked encoding -> read error right after bare error!
        let _ = sock.write_all(b"ff\r\nbroken").await;
        let _ = sock.flush().await;
        drop(sock);
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p1)).await;
    let body =
        Bytes::from(json!({"model":"p1/m1","stream":true,"input":"reset-after-bare"}).to_string());
    let (status, _, bytes) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(body),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let text = String::from_utf8(bytes.to_vec()).unwrap();
    assert!(text.contains("server_is_overloaded"));
    assert!(!text.contains("upstream_reset"));
    // P1-HOST-3: flat `type: "error"` must NOT be copied into synthetic response.error.type.
    assert!(text.contains("\"type\":\"server_error\""));

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["logs"][0]["status"], 503);
    assert_eq!(logs["logs"][0]["errorCode"], "server_is_overloaded");
    server.shutdown().await;
}

#[tokio::test]
async fn p1_host_6_non_sse_200_body_reset_seals_without_p2_failover() {
    let home = TestHome::new("p1_host_6");
    let p2_hits = Arc::new(AtomicUsize::new(0));
    let p2_hits_clone = Arc::clone(&p2_hits);

    let p1 = start_raw_upstream(move |mut sock, _req| async move {
        // Advertise Content-Length: 500 on HTTP 200 JSON, then drop mid-body!
        let resp = "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 500\r\nConnection: close\r\n\r\n{\"partial\":";
        let _ = sock.write_all(resp.as_bytes()).await;
        let _ = sock.flush().await;
        drop(sock);
    })
    .await;

    let p2 = start_raw_upstream(move |mut sock, _req| {
        let h = Arc::clone(&p2_hits_clone);
        async move {
            h.fetch_add(1, Ordering::SeqCst);
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}")
                .await;
        }
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p2)).await;
    let body =
        Bytes::from(json!({"model":"combo/fast","stream":false,"input":"no-replay"}).to_string());
    let (st, _, _) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(body),
    )
    .await;
    assert_eq!(st, StatusCode::BAD_GATEWAY);
    assert_eq!(p2_hits.load(Ordering::SeqCst), 0);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["logs"][0]["status"], 502);
    assert_eq!(logs["logs"][0]["attempts"].as_array().unwrap().len(), 1);
    server.shutdown().await;
}

#[tokio::test]
async fn retryable_503_with_truncated_body_still_fails_over_to_p2() {
    let home = TestHome::new("retry_503_trunc");
    let p2_hits = Arc::new(AtomicUsize::new(0));
    let p2_hits_clone = Arc::clone(&p2_hits);

    let p1 = start_raw_upstream(move |mut sock, _req| async move {
        let resp = "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: 500\r\nConnection: close\r\n\r\n{\"err";
        let _ = sock.write_all(resp.as_bytes()).await;
        let _ = sock.flush().await;
        drop(sock);
    })
    .await;

    let p2 = start_raw_upstream(move |mut sock, _req| {
        let h = Arc::clone(&p2_hits_clone);
        async move {
            h.fetch_add(1, Ordering::SeqCst);
            let body = r#"{"id":"ok_p2","status":"completed","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p2)).await;
    let body = Bytes::from(
        json!({"model":"combo/fast","stream":false,"input":"failover-503"}).to_string(),
    );
    let (st, _, _) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(body),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(p2_hits.load(Ordering::SeqCst), 1);
    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(
        logs["logs"][0]["attempts"][0]["errorCode"],
        "upstream_body_read_error"
    );
    let (st, headers, body) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from_static(br#"{"model":"p1/m1"}"#)),
    )
    .await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(headers[CONTENT_TYPE], "application/json");
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"]["code"],
        "upstream_body_read_error"
    );
    server.shutdown().await;
}

#[test]
fn p1_host_3_and_4_flat_error_type_and_terminal_status_classification() {
    let flat = r#"{"type":"error","code":"server_is_overloaded","message":"busy"}"#;
    let event = ocx_protocol::TerminalBoundary::new()
        .feed_observed(format!("event: error\ndata: {flat}\n\n").as_bytes())
        .unwrap()
        .remove(0)
        .event
        .unwrap();
    let bare = extract_bare_error_evidence(&event.error.unwrap()).unwrap();
    assert_eq!(bare.error_type, "server_error");
    assert_eq!(bare.status, 503);

    assert_eq!(
        status_for_terminal(
            TerminalKind::Incomplete,
            None,
            None,
            None,
            Some("max_output_tokens")
        ),
        200
    );
    assert_eq!(
        status_for_terminal(
            TerminalKind::Incomplete,
            None,
            None,
            None,
            Some("adapter_eof")
        ),
        502
    );
    assert_eq!(
        status_for_terminal(TerminalKind::Incomplete, None, None, None, None),
        502
    );
    assert_eq!(
        status_for_terminal(
            TerminalKind::Failed,
            None,
            Some("invalid_request_error"),
            None,
            None
        ),
        400
    );
    assert_eq!(
        status_for_terminal(
            TerminalKind::Failed,
            None,
            Some("authentication_error"),
            None,
            None
        ),
        401
    );
    assert_eq!(
        status_for_terminal(
            TerminalKind::Failed,
            None,
            None,
            Some("permission_denied"),
            None
        ),
        403
    );
    assert_eq!(
        status_for_terminal(
            TerminalKind::Failed,
            None,
            None,
            Some("rate_limit_exceeded"),
            None
        ),
        429
    );

    let raw = b"data: {\"type\":\"response.incomplete\",\"response\":{\"incomplete_details\":{\"reason\":\"max_output_tokens\"}}}\n\n";
    let incomplete = ocx_protocol::TerminalBoundary::new()
        .feed_observed(raw)
        .unwrap()
        .remove(0);
    assert_eq!(
        incomplete
            .event
            .unwrap()
            .error
            .unwrap()
            .incomplete_reason
            .as_deref(),
        Some("max_output_tokens")
    );
}

#[tokio::test]
async fn p1_host_4_and_5_incomplete_status_and_gate_reset_across_failover() {
    let home = TestHome::new("p1_host_45");
    let p1 = start_raw_upstream(move |mut sock, _req| async move {
        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        sock.write_all(head.as_bytes()).await.unwrap();
        // Send response.created + overload error on p1.
        write_chunk(
            &mut sock,
            b"event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"r_p1\",\"status\":\"in_progress\",\"output\":[]}}\n\n",
        )
        .await
        .unwrap();
        write_chunk(
            &mut sock,
            b"event: error\ndata: {\"type\":\"error\",\"status\":503,\"error\":{\"code\":\"server_is_overloaded\",\"message\":\"busy\"}}\n\n",
        )
        .await
        .unwrap();
        finish_chunked(&mut sock).await.unwrap();
    })
    .await;

    let p2_turn = Arc::new(AtomicUsize::new(0));
    let p2_turn_clone = Arc::clone(&p2_turn);
    let p2 = start_raw_upstream(move |mut sock, _req| {
        let t = Arc::clone(&p2_turn_clone);
        async move {
            let n = t.fetch_add(1, Ordering::SeqCst) + 1;
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            sock.write_all(head.as_bytes()).await.unwrap();
            if n == 1 {
                write_chunk(
                    &mut sock,
                    b"event: response.incomplete\ndata: {\"type\":\"response.incomplete\",\"response\":{\"status\":\"incomplete\",\"incomplete_details\":{\"reason\":\"max_output_tokens\"}}}\n\n",
                )
                .await
                .unwrap();
            } else {
                write_chunk(
                    &mut sock,
                    b"event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"status\":\"failed\",\"error\":{\"type\":\"invalid_request_error\",\"code\":\"invalid_request_error\",\"message\":\"bad\"}}}\n\n",
                )
                .await
                .unwrap();
            }
            finish_chunked(&mut sock).await.unwrap();
        }
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p2)).await;
    // Turn 1: combo p1 overload -> p2 response.incomplete(max_output_tokens) => status 200.
    let (s1, _, _) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model":"combo/fast","stream":true,"input":"max-tok"}).to_string(),
        )),
    )
    .await;
    assert_eq!(s1, StatusCode::OK);

    // Turn 2: direct p2 response.failed(invalid_request_error) => logged status 400.
    let (s2, _, _) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model":"p2/m2","stream":true,"input":"bad-req"}).to_string(),
        )),
    )
    .await;
    assert_eq!(s2, StatusCode::OK);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["logs"][0]["status"], 200);
    assert_eq!(logs["logs"][0]["terminalStatus"], "incomplete");
    assert_eq!(logs["logs"][1]["status"], 400);
    assert_eq!(logs["logs"][1]["terminalStatus"], "failed");
    server.shutdown().await;
}

#[tokio::test]
async fn retries_preserve_original_bytes_and_rewrite_only_the_model() {
    let home = TestHome::new("payload_reuse");
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let p1 = start_raw_upstream(move |mut sock, req| {
        tx.send(req.body).unwrap();
        async move {
            sock.write_all(b"HTTP/1.1 503 Busy\r\nConnection: close\r\nContent-Length: 0\r\n\r\n")
                .await
                .unwrap();
        }
    })
    .await;
    let mut config = make_host_config(p1, 1);
    config
        .providers
        .get_mut("p1")
        .unwrap()
        .transient_retry_on_5xx = Some(ocx_host::config::TransientRetryConfig {
        enabled: true,
        attempts: 2,
    });
    let server = spawn_host(&home, config).await;
    for model in ["m1", " p1/m1 "] {
        let raw = format!(r#"{{ "model": "{model}", "input": [1.00, "m1"] }}"#);
        let (status, _, _) = send_http(
            server.port(),
            Method::POST,
            "/v1/responses",
            None,
            Some(Bytes::from(raw.clone())),
        )
        .await;
        assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
        let first = rx.try_recv().unwrap();
        assert_eq!(rx.try_recv().unwrap(), first);
        if model == "m1" {
            assert_eq!(first, raw.as_bytes());
        } else {
            assert_eq!(
                serde_json::from_slice::<Value>(&first).unwrap(),
                json!({"model":"m1","input":[1.0,"m1"]})
            );
        }
    }
    server.shutdown().await;
}

#[tokio::test]
async fn body_budget_covers_partial_and_chunked_uploads() {
    use tokio::io::AsyncReadExt;
    let home = TestHome::new("body_budget");
    let server = spawn_host(&home, make_host_config(1, 1)).await;
    let port = server.port();
    let request = |framing: String| async move {
        let mut sock = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let headers = format!(
            "POST /v1/responses HTTP/1.1\r\nHost: localhost:{port}\r\nContent-Type: application/json\r\nConnection: close\r\n{framing}"
        );
        sock.write_all(headers.as_bytes()).await.unwrap();
        sock
    };
    let mut held = Vec::new();
    let mut remaining = ocx_host::config::request_body_budget() - 1;
    while remaining > 0 {
        let len = remaining.min(32 * 1024 * 1024);
        remaining -= len;
        let mut sock = request(format!(
            "Content-Length: {len}\r\nExpect: 100-continue\r\n\r\n"
        ))
        .await;
        let mut interim = [0; 25];
        sock.read_exact(&mut interim).await.unwrap();
        assert_eq!(&interim, b"HTTP/1.1 100 Continue\r\n\r\n");
        held.push(sock);
    }
    let mut chunked =
        request("Transfer-Encoding: chunked\r\n\r\n1\r\n{\r\n1\r\n}\r\n0\r\n\r\n".to_owned()).await;
    let mut response = String::new();
    chunked.read_to_string(&mut response).await.unwrap();
    assert!(response.starts_with("HTTP/1.1 503"), "{response}");
    assert!(response.contains("x-opencodex-request-id"));
    assert!(response.contains("access-control-allow-origin"));
    let mut oversized =
        request("Content-Length: 33554433\r\nExpect: 100-continue\r\n\r\n".to_owned()).await;
    let mut status = [0; 12];
    oversized.read_exact(&mut status).await.unwrap();
    assert_eq!(&status, b"HTTP/1.1 413");
    drop(held);
    tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            let (st, _, _) = send_http(
                port,
                Method::POST,
                "/v1/responses",
                None,
                Some(Bytes::from_static(b"{}")),
            )
            .await;
            if st == StatusCode::BAD_REQUEST {
                break;
            }
            assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
        }
    })
    .await
    .unwrap();
    server.shutdown().await;
}
