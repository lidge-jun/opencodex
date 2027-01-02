mod common;

use std::collections::BTreeMap;
use std::fs;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::header::{AUTHORIZATION, CONTENT_TYPE, HOST};
use hyper::{Method, Request, StatusCode};
use hyper_util::rt::TokioIo;
use ocx_host::config::{
    ComboConfig, ComboTarget, HostConfig, ProviderConfig, ResolvedTarget, TransientRetryConfig,
};
use ocx_host::management::BUILD_SHA_SOURCE;
use ocx_host::relay::{LiveRelayContext, run_live_sse_relay};
use ocx_host::state::UsageLogWriter;
use ocx_host::upstream_http::build_responses_url;
use ocx_host::{HostState, start_server};
use ocx_protocol::{TerminalBoundary, TurnCoordinatorState};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use tokio::sync::{Notify, mpsc};
use tokio_util::sync::CancellationToken;

use common::{
    TestHome, finish_chunked, get_admin_json, make_host_config, send_http, spawn_host,
    start_raw_upstream, write_chunk,
};

#[tokio::test]
async fn r2_01_and_x4_build_rs_scoped_dirty_and_build_sha_source() {
    let build_src = fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/build.rs"))
        .expect("read build.rs");
    assert!(build_src.contains("BUILD_INPUT_PATHS"));
    assert!(build_src.contains("\"../ocx-contracts/src\""));
    assert!(build_src.contains("\"../ocx-contracts/Cargo.toml\""));
    assert!(build_src.contains("\"../ocx-protocol/src\""));
    assert!(build_src.contains("\"../ocx-protocol/Cargo.toml\""));
    assert!(build_src.contains("OCX_BUILD_SHA_SOURCE"));
    assert!(build_src.contains("\"--untracked-files=no\", \"--\""));

    let home = TestHome::new("r2_x4");
    let server = spawn_host(&home, HostConfig::default()).await;
    let (st, _, body) = send_http(server.port(), Method::GET, "/healthz", None, None).await;
    assert_eq!(st, StatusCode::OK);
    let health: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(health["buildShaSource"], BUILD_SHA_SOURCE);
    assert!(matches!(BUILD_SHA_SOURCE, "git" | "env"));
    server.shutdown().await;
}

#[test]
fn r2_02_and_09_url_validation_rejects_raw_space_and_empty_brackets() {
    let home = TestHome::new("r2_02_09");
    for bad_url in [
        "http://127.0.0.1:9001/v1 bad",
        "http://[]?region=us",
        "http://[]/v1",
        "http://:9001/v1",
        "http://127.0.0.1:9001/v1#frag",
        "http://example.com#frag",
        "http://127.0.0.1:9001//evil.com/v1",
    ] {
        fs::write(
            home.dir.join("config.json"),
            json!({
                "providers": {
                    "p1": { "adapter": "openai-responses", "baseUrl": bad_url }
                }
            })
            .to_string(),
        )
        .unwrap();
        let err = HostConfig::load_from_home(&home.dir)
            .err()
            .unwrap_or_else(|| panic!("must reject {bad_url}"));
        assert_eq!(err.kind(), std::io::ErrorKind::InvalidInput, "{bad_url}");
    }

    // Valid percent-encoded space and valid IPv6 bracketed host with query stay accepted.
    let encoded = build_responses_url("http://127.0.0.1:9001/v1%20bad").unwrap();
    assert_eq!(encoded.path_and_query, "/v1%20bad/responses");
    let ipv6 = build_responses_url("http://[::1]?region=us").unwrap();
    assert_eq!(ipv6.host, "::1");
    assert_eq!(ipv6.path_and_query, "/responses?region=us");
}

#[tokio::test]
async fn r2_03_usage_query_decodes_percent_encoded_keys_and_values() {
    let home = TestHome::new("r2_03");
    let server = spawn_host(&home, HostConfig::default()).await;

    for bad_path in [
        "/api/usage?%72ange=24h",
        "/api/usage?%73urface=claude",
        "/api/usage?range=%ZZ",
        "/api/usage?range=24h&range=all",
        "/api/usage?range=all&range=24h",
        "/api/usage?range=",
        "/api/usage?surface=",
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

    for ok_path in [
        "/api/usage?range=%61ll",
        "/api/usage?%72ange=%61ll&%73urface=%61ll",
        "/api/usage",
    ] {
        let v = get_admin_json(server.port(), ok_path).await;
        assert_eq!(v["range"], "all", "{ok_path}");
        assert_eq!(v["surface"], "all", "{ok_path}");
    }
    server.shutdown().await;
}

#[tokio::test]
async fn r2_04_error_event_name_never_overrides_completed_response() {
    let home = TestHome::new("r2_04");
    let p1_hits = Arc::new(AtomicUsize::new(0));
    let p2_hits = Arc::new(AtomicUsize::new(0));
    let p1_c = Arc::clone(&p1_hits);
    let p2_c = Arc::clone(&p2_hits);

    let p1 = start_raw_upstream(move |mut sock, _req| {
        let h = Arc::clone(&p1_c);
        async move {
            h.fetch_add(1, Ordering::SeqCst);
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            let _ = sock.write_all(head.as_bytes()).await;
            let frame = concat!(
                "event: error\n",
                "data: {\"type\":\"response.completed\",\"status\":503,\"response\":{\"status\":\"completed\",\"output\":[{\"type\":\"message\",\"content\":[{\"type\":\"output_text\",\"text\":\"kept\"}]}],\"usage\":{\"input_tokens\":4,\"output_tokens\":6,\"total_tokens\":10}}}\n\n",
            );
            let _ = write_chunk(&mut sock, frame.as_bytes()).await;
            let _ = finish_chunked(&mut sock).await;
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
        Some(Bytes::from(
            json!({"model":"combo/fast","stream":true,"input":"mismatch"}).to_string(),
        )),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let text = String::from_utf8(body.to_vec()).unwrap();
    assert!(text.contains("response.completed"));
    assert!(text.contains("\"kept\""));
    assert_eq!(p1_hits.load(Ordering::SeqCst), 1);
    assert_eq!(p2_hits.load(Ordering::SeqCst), 0);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["logs"][0]["status"], 200);
    assert_eq!(logs["logs"][0]["terminalStatus"], "completed");
    assert_eq!(logs["logs"][0]["usage"]["totalTokens"], 10);
    server.shutdown().await;
}

#[tokio::test]
async fn r2_05_out_of_range_json_number_preserves_terminal_and_usage_on_early_close() {
    let raw = b"data: {\"type\":\"response.completed\",\"extra\":1e400}\n\n";
    assert!(
        TerminalBoundary::new().feed_observed(raw).unwrap()[0]
            .terminal
            .is_some()
    );

    let home = TestHome::new("r2_05");
    let p1 = start_raw_upstream(move |mut sock, _req| async move {
        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        let _ = sock.write_all(head.as_bytes()).await;
        let payload = concat!(
            "event: response.completed\n",
            "data: {\"type\":\"response.completed\",\"extra\":1e400,\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":8,\"output_tokens\":2,\"total_tokens\":10}}}\n\n",
        );
        let _ = write_chunk(&mut sock, payload.as_bytes()).await;
        tokio::time::sleep(Duration::from_millis(120)).await;
        let _ = write_chunk(&mut sock, b"data: [DONE]\n\n").await;
        let _ = finish_chunked(&mut sock).await;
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
        let conn_task = common::spawn_fixture(async move {
            let _ = conn.await;
        });
        let req = Request::builder()
            .method(Method::POST)
            .uri("/v1/responses")
            .header(HOST, format!("127.0.0.1:{}", server.port()))
            .header(CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from(
                json!({"model":"p1/m1","stream":true,"input":"big-num"}).to_string(),
            )))
            .unwrap();
        let mut resp = sender.send_request(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);
        let mut seen = String::new();
        while !seen.contains("response.completed") {
            let frame = resp.body_mut().frame().await.unwrap().unwrap();
            if let Some(d) = frame.data_ref() {
                seen.push_str(&String::from_utf8_lossy(d));
            }
        }
        // Close immediately after receiving response.completed, before [DONE].
        drop(resp);
        drop(sender);
        conn_task.abort();
    }

    tokio::time::sleep(Duration::from_millis(80)).await;
    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["total"], 1);
    assert_eq!(logs["logs"][0]["status"], 200);
    assert_eq!(logs["logs"][0]["terminalStatus"], "completed");
    assert_eq!(logs["logs"][0]["closeReason"], "terminal");
    assert_eq!(logs["logs"][0]["usage"]["totalTokens"], 10);

    // Also verify combo preflight path preserves usage on 1e400 terminal.
    let (st2, _, _) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model":"combo/fast","stream":true,"input":"big-num-combo"}).to_string(),
        )),
    )
    .await;
    assert_eq!(st2, StatusCode::OK);
    let logs2 = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs2["total"], 2);
    assert_eq!(logs2["logs"][1]["usage"]["totalTokens"], 10);
    server.shutdown().await;
}

#[tokio::test]
async fn r2_06_bare_error_followed_by_idle_timeout_reports_504() {
    let home = TestHome::new("r2_06");
    let p1 = start_raw_upstream(move |mut sock, _req| async move {
        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        let _ = sock.write_all(head.as_bytes()).await;
        let _ = write_chunk(
            &mut sock,
            b"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\n",
        )
        .await;
        let _ = write_chunk(
            &mut sock,
            b"event: error\ndata: {\"type\":\"error\",\"status\":503,\"error\":{\"code\":\"server_is_overloaded\",\"message\":\"busy\"}}\n\n",
        )
        .await;
        // Stay silent past sse_idle_timeout.
        tokio::time::sleep(Duration::from_secs(5)).await;
    })
    .await;

    let state = HostState::new(
        make_host_config(p1, p1),
        home.dir.clone(),
        "test-admin-token".to_owned(),
        0,
    );
    state.set_sse_idle_timeout(Duration::from_millis(120));
    let server = start_server(state, "127.0.0.1", 0).await.unwrap();

    let (st, _, body) = tokio::time::timeout(
        Duration::from_secs(2),
        send_http(
            server.port(),
            Method::POST,
            "/v1/responses",
            None,
            Some(Bytes::from(
                json!({"model":"p1/m1","stream":true,"input":"bare-then-stall"}).to_string(),
            )),
        ),
    )
    .await
    .expect("must time out promptly");
    assert_eq!(st, StatusCode::OK);
    let text = String::from_utf8(body.to_vec()).unwrap();
    assert!(text.contains("upstream_stall_timeout"), "got: {text}");

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["logs"][0]["status"], 504);
    assert_eq!(logs["logs"][0]["errorCode"], "upstream_stall_timeout");
    assert_eq!(logs["logs"][0]["attempts"][0]["streamAborted"], true);
    server.shutdown().await;
}

#[test]
fn r2_07_usage_writer_flush_and_drop_are_bounded_when_sink_stalls() {
    let gate = Arc::new((Mutex::new(false), Condvar::new()));
    let gate_c = Arc::clone(&gate);
    let writer = UsageLogWriter::spawn_with_sink(move |_req_id, _line| {
        let (lock, cv) = &*gate_c;
        let mut released = lock.lock().unwrap();
        while !*released {
            released = cv.wait(released).unwrap();
        }
        Ok(())
    });

    writer.enqueue_line("req_stall".to_owned(), "{}".to_owned());
    let flush_start = Instant::now();
    let flushed = writer.flush_bounded(Duration::from_millis(60));
    assert!(!flushed);
    assert!(flush_start.elapsed() < Duration::from_millis(400));
    assert!(writer.failures() >= 1);

    let drop_start = Instant::now();
    drop(writer);
    assert!(
        drop_start.elapsed() < Duration::from_millis(1200),
        "Drop must not hang on stalled sink"
    );

    // Release background thread cleanly so test process exits promptly.
    let (lock, cv) = &*gate;
    *lock.lock().unwrap() = true;
    cv.notify_all();
}

#[tokio::test]
async fn r2_08_combo_local_retry_streak_reserves_sends_for_later_targets() {
    let home = TestHome::new("r2_08");
    let p1_hits = Arc::new(AtomicUsize::new(0));
    let p2_hits = Arc::new(AtomicUsize::new(0));
    let p3_hits = Arc::new(AtomicUsize::new(0));
    let p1_c = Arc::clone(&p1_hits);
    let p2_c = Arc::clone(&p2_hits);
    let p3_c = Arc::clone(&p3_hits);

    let p1 = start_raw_upstream(move |mut sock, _req| {
        let h = Arc::clone(&p1_c);
        async move {
            h.fetch_add(1, Ordering::SeqCst);
            let _ = sock
                .write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                .await;
        }
    })
    .await;
    let p2 = start_raw_upstream(move |mut sock, _req| {
        let h = Arc::clone(&p2_c);
        async move {
            h.fetch_add(1, Ordering::SeqCst);
            let _ = sock
                .write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
                .await;
        }
    })
    .await;
    let p3 = start_raw_upstream(move |mut sock, _req| {
        let h = Arc::clone(&p3_c);
        async move {
            h.fetch_add(1, Ordering::SeqCst);
            let body = r#"{"id":"from-p3","usage":{"input_tokens":2,"output_tokens":3,"total_tokens":5}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    })
    .await;

    let mut providers = BTreeMap::new();
    for (id, port, attempts) in [("p1", p1, 5u32), ("p2", p2, 5u32), ("p3", p3, 1u32)] {
        providers.insert(
            id.to_owned(),
            ProviderConfig {
                adapter: "openai-responses".to_owned(),
                base_url: format!("http://127.0.0.1:{port}/v1"),
                auth_mode: Some("key".to_owned()),
                api_key: Some(format!("key-{id}").into()),
                models: None,
                transient_retry_on_5xx: Some(TransientRetryConfig {
                    enabled: attempts > 1,
                    attempts,
                }),
                allow_private_network: Some(true),
                upstream_websocket: Some(false),
                retry_on_reset: None,
            },
        );
    }
    let mut combos = BTreeMap::new();
    combos.insert(
        "trio".to_owned(),
        ComboConfig {
            alias: None,
            strategy: Some("fallback".to_owned()),
            wait_for_cooldown_ms: None,
            targets: vec![
                ComboTarget {
                    provider: "p1".to_owned(),
                    model: "m1".to_owned(),
                },
                ComboTarget {
                    provider: "p2".to_owned(),
                    model: "m2".to_owned(),
                },
                ComboTarget {
                    provider: "p3".to_owned(),
                    model: "m3".to_owned(),
                },
            ],
        },
    );
    let cfg = HostConfig {
        providers,
        combos,
        ..HostConfig::default()
    };

    let server = spawn_host(&home, cfg).await;
    let (st, _, body) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model":"combo/trio","input":"holdback"}).to_string(),
        )),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let parsed: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(parsed["id"], "from-p3");
    assert_eq!(p1_hits.load(Ordering::SeqCst), 3);
    assert_eq!(p2_hits.load(Ordering::SeqCst), 2);
    assert_eq!(p3_hits.load(Ordering::SeqCst), 1);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["logs"][0]["attempts"].as_array().unwrap().len(), 6);
    assert_eq!(logs["logs"][0]["spend"]["sends"], 6);
    assert_eq!(logs["logs"][0]["usage"]["totalTokens"], 5);
    server.shutdown().await;
}

#[tokio::test]
async fn r2_10_deterministic_cancel_and_control_at_synthetic_terminal_send() {
    let run_case = |cancel_at_synthetic: bool, tag: &'static str| async move {
        let home = TestHome::new(tag);
        let eof_sent = Arc::new(Notify::new());
        let eof_sent_c = Arc::clone(&eof_sent);
        let p1 = start_raw_upstream(move |mut sock, _req| {
            let n = Arc::clone(&eof_sent_c);
            async move {
                let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
                let _ = sock.write_all(head.as_bytes()).await;
                let _ = write_chunk(
                    &mut sock,
                    b"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\n",
                )
                .await;
                let _ = sock.write_all(b"0\r\n\r\n").await;
                let _ = sock.flush().await;
                drop(sock);
                n.notify_one();
            }
        })
        .await;

        let cfg = make_host_config(p1, p1);
        let target = ResolvedTarget {
            provider_id: "p1".to_owned(),
            model: "m1".to_owned(),
            provider: cfg.providers["p1"].clone(),
        };
        let state = HostState::new(cfg, home.dir.clone(), "test-admin-token".to_owned(), 0);
        let cancel = CancellationToken::new();
        let upstream = state
            .upstream
            .post_responses(
                &target.provider.base_url,
                target
                    .provider
                    .api_key
                    .as_ref()
                    .map(ocx_host::SecretString::expose_secret),
                Some(true),
                Bytes::from_static(b"{}"),
                &cancel,
            )
            .await
            .expect("connect upstream");

        // Capacity 1: delta `"hi"` occupies the sole slot, forcing the synthetic
        // `adapter_eof` terminal send to block until the receiver drops or drains.
        let (tx, mut rx) = mpsc::channel(1);
        let turn_guard = state.try_enter_turn().expect("admit turn");
        let handle = common::spawn_fixture(run_live_sse_relay(LiveRelayContext {
            state: Arc::clone(&state),
            turn_guard,
            request_id: format!("req_{tag}"),
            request_start: Instant::now(),
            requested_model: "p1/m1".to_owned(),
            log_provider: "p1".to_owned(),
            log_model: "m1".to_owned(),
            combo_id: None,
            prior_attempts: Vec::new(),
            target,
            attempt_ordinal: 1,
            attempt_start: Instant::now(),
            coord: TurnCoordinatorState::default(),
            boundary: TerminalBoundary::new(),
            held_frames: Vec::new(),
            evidence: Default::default(),
            preflight_eof_close: None,
            preflight_reset_detail: None,
            preflight_stall_timeout: false,
            upstream,
            cancel: cancel.clone(),
            tx,
        }));

        eof_sent.notified().await;
        tokio::time::timeout(Duration::from_secs(2), async {
            while rx.is_empty() {
                tokio::task::yield_now().await;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        })
        .await
        .expect("relay reached synthetic terminal barrier");

        if cancel_at_synthetic {
            drop(rx);
            cancel.cancel();
            handle.await.expect("relay finished");
        } else {
            let mut collected = String::new();
            while let Some(Ok(frame)) = rx.recv().await {
                if let Some(data) = frame.data_ref() {
                    collected.push_str(&String::from_utf8_lossy(data));
                }
            }
            handle.await.expect("relay finished");
            assert!(collected.contains("adapter_eof"), "got: {collected}");
        }

        let (total, logs) = state.snapshot_logs();
        assert_eq!(total, 1);
        logs[0].clone()
    };

    let cancelled = run_case(true, "r2_10_cancel").await;
    assert_eq!(cancelled.status, 499);
    assert_eq!(cancelled.close_reason.as_deref(), Some("client_cancel"));

    let control = run_case(false, "r2_10_control").await;
    assert_eq!(control.status, 502);
    assert_eq!(control.close_reason.as_deref(), Some("terminal"));
    assert_eq!(control.terminal_status.as_deref(), Some("incomplete"));
    assert_eq!(control.error_code.as_deref(), Some("adapter_eof"));
}
