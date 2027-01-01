mod common;

use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use bytes::Bytes;
use hyper::{Method, StatusCode};
use ocx_host::HostState;
use ocx_host::config::{ComboConfig, ComboTarget, HostConfig, ProviderConfig};
use ocx_host::state::{MAX_IN_MEMORY_LOGS, RequestLogEntry, SpendSummary, UsageTotals};
use ocx_host::turn_guard::combo_execution_budget_policy;
use ocx_protocol::{DispatchIntent, OutputCommitGateOptions, SendClass, TurnCoordinatorState};
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;

use common::{
    TestHome, finish_chunked, get_admin_json, make_host_config, send_http, spawn_host,
    start_raw_upstream, write_chunk,
};

#[test]
fn p1_h1_build_rs_watches_sources_manifests_index_and_packed_refs() {
    let src = fs::read_to_string(concat!(env!("CARGO_MANIFEST_DIR"), "/build.rs"))
        .expect("read build.rs");
    for needle in [
        "\"src\"",
        "\"Cargo.toml\"",
        "\"Cargo.lock\"",
        "\"index\"",
        "\"packed-refs\"",
    ] {
        assert!(
            src.contains(needle),
            "build.rs missing rerun hint for {needle}"
        );
    }
}

#[tokio::test]
async fn p1_h2_drain_toctou_blocks_mid_body_turn_admission() {
    let home = TestHome::new("p1_h2");
    let state = HostState::new(HostConfig::default(), home.dir.clone(), "tok".to_owned(), 0);
    let g = state.try_enter_turn().expect("admit before drain");
    assert_eq!(state.active_turn_count(), 1);
    state.start_draining();
    assert!(state.try_enter_turn().is_none(), "must reject after drain");
    drop(g);
    assert_eq!(state.active_turn_count(), 0);

    // Integration: start sending POST /v1/responses body, trigger drain mid-body,
    // then finish sending body -> must get 503 and 0 upstream dispatches.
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

    let mut server = spawn_host(&home, make_host_config(p1, p1)).await;
    let body = json!({"model":"p1/m1","stream":false,"input":"mid-body-drain"}).to_string();
    let split = body.len() / 2;

    let mut sock = TcpStream::connect(("127.0.0.1", server.port()))
        .await
        .unwrap();
    let head = format!(
        "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        server.port(),
        body.len()
    );
    sock.write_all(head.as_bytes()).await.unwrap();
    sock.write_all(&body.as_bytes()[..split]).await.unwrap();
    sock.flush().await.unwrap();

    // Give server a moment to enter body read, then initiate draining!
    tokio::time::sleep(Duration::from_millis(50)).await;
    server.begin_shutdown();

    // Finish sending remaining body bytes.
    let _ = sock.write_all(&body.as_bytes()[split..]).await;
    let _ = sock.flush().await;
    let mut resp = Vec::new();
    let _ = sock.read_to_end(&mut resp).await;
    let text = String::from_utf8_lossy(&resp);
    assert!(
        text.is_empty() || text.contains("503 Service Unavailable"),
        "expected 503 or closed during drain, got: {text}"
    );
    assert_eq!(hits.load(Ordering::SeqCst), 0);
    server.shutdown().await;
}

#[tokio::test]
async fn p1_h3_client_close_after_completed_preserves_complete_and_usage() {
    let home = TestHome::new("p1_h3");
    let p1 = start_raw_upstream(move |mut sock, _req| async move {
        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        sock.write_all(head.as_bytes()).await.unwrap();
        // Send response.completed and [DONE] together in one chunk.
        write_chunk(
            &mut sock,
            b"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":9,\"output_tokens\":6,\"total_tokens\":15}}}\n\ndata: [DONE]\n\n",
        )
        .await
        .unwrap();
        finish_chunked(&mut sock).await.unwrap();
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p1)).await;
    let body = json!({"model":"p1/m1","stream":true,"input":"close-after-completed"}).to_string();
    let mut sock = TcpStream::connect(("127.0.0.1", server.port()))
        .await
        .unwrap();
    let req = format!(
        "POST /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:{}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
        server.port(),
        body.len(),
        body
    );
    sock.write_all(req.as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    let mut tmp = [0u8; 512];
    loop {
        let n = sock.read(&mut tmp).await.unwrap();
        if n == 0 {
            break;
        }
        buf.extend_from_slice(&tmp[..n]);
        if String::from_utf8_lossy(&buf).contains("response.completed") {
            break;
        }
    }
    // Close client socket immediately upon seeing response.completed.
    drop(sock);
    tokio::time::sleep(Duration::from_millis(80)).await;

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["total"], 1);
    let row = &logs["logs"][0];
    assert_eq!(row["status"], 200);
    assert_eq!(row["terminalStatus"], "completed");
    assert_eq!(row["closeReason"], "terminal");
    assert_eq!(row["usage"]["totalTokens"], 15);
    server.shutdown().await;
}

#[tokio::test]
async fn p1_h4_combo_budget_allows_five_plus_targets() {
    let policy = combo_execution_budget_policy(5);
    assert_eq!(policy.max_total_model_sends, 8);
    assert_eq!(policy.base_send_allowance, 7);
    assert_eq!(policy.max_alternate_target_sends, 4);
    assert_eq!(policy.max_target_transitions, 4);

    let mut coord = TurnCoordinatorState::with_config(policy, OutputCommitGateOptions::default());
    for i in 0..5 {
        let cls = if i == 0 {
            SendClass::Initial
        } else {
            SendClass::ComboFailover
        };
        let p = coord
            .reserve_dispatch(&DispatchIntent::new(cls, format!("p{i}/m{i}")))
            .expect("all 5 combo targets must reserve without FinalRecoverySpent");
        assert!(coord.confirm_dispatch(&p));
    }

    // End-to-end 5-target loopback failover where targets 1..4 return 503 and target 5 succeeds.
    let home = TestHome::new("p1_h4");
    let fail_port = start_raw_upstream(move |mut sock, _req| async move {
        let _ = sock
            .write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}")
            .await;
    })
    .await;
    let ok_port = start_raw_upstream(move |mut sock, _req| async move {
        let body = r#"{"id":"ok5","status":"completed","usage":{"input_tokens":2,"output_tokens":2,"total_tokens":4}}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = sock.write_all(resp.as_bytes()).await;
    })
    .await;

    let mut providers = BTreeMap::new();
    let mut targets = Vec::new();
    for i in 1..=5 {
        let pid = format!("p{i}");
        let port = if i < 5 { fail_port } else { ok_port };
        providers.insert(
            pid.clone(),
            ProviderConfig {
                adapter: "openai-responses".to_owned(),
                base_url: format!("http://127.0.0.1:{port}/v1"),
                auth_mode: Some("key".to_owned()),
                api_key: Some("k".to_owned()),
                models: None,
                transient_retry_on_5xx: None,
                allow_private_network: Some(true),
                upstream_websocket: Some(false),
                retry_on_reset: None,
            },
        );
        targets.push(ComboTarget {
            provider: pid,
            model: format!("m{i}"),
        });
    }
    let mut combos = BTreeMap::new();
    combos.insert(
        "five".to_owned(),
        ComboConfig {
            alias: None,
            strategy: Some("failover".to_owned()),
            wait_for_cooldown_ms: Some(0),
            targets,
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
        combos,
        dashboard_trusted_proxy: None,
    };
    let server = spawn_host(&home, cfg).await;
    let (st, _, _) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model":"combo/five","stream":false,"input":"go"}).to_string(),
        )),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["logs"][0]["attempts"].as_array().unwrap().len(), 5);
    assert_eq!(logs["logs"][0]["spend"]["sends"], 5);
    server.shutdown().await;
}

#[tokio::test]
async fn p1_h5_post_200_preflight_reset_and_eof_seal_without_p2_failover() {
    let home = TestHome::new("p1_h5");
    let p1_call = Arc::new(AtomicUsize::new(0));
    let p1_call_clone = Arc::clone(&p1_call);
    let p2_hits = Arc::new(AtomicUsize::new(0));
    let p2_hits_clone = Arc::clone(&p2_hits);

    let p1 = start_raw_upstream(move |mut sock, _req| {
        let c = Arc::clone(&p1_call_clone);
        async move {
            let n = c.fetch_add(1, Ordering::SeqCst) + 1;
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            sock.write_all(head.as_bytes()).await.unwrap();
            write_chunk(
                &mut sock,
                b"event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"r1\",\"status\":\"in_progress\",\"output\":[]}}\n\n",
            )
            .await
            .unwrap();
            if n == 1 {
                // Case A: TCP reset mid-preflight.
                let _ = sock.write_all(b"ff\r\nbroken").await;
                let _ = sock.flush().await;
                drop(sock);
            } else if n == 2 {
                // Case B: Clean EOF without terminal mid-preflight.
                finish_chunked(&mut sock).await.unwrap();
            } else if n == 3 {
                // Case C: replayUnsafe: true on retryable error must NOT failover.
                write_chunk(
                    &mut sock,
                    b"event: error\ndata: {\"type\":\"error\",\"status\":503,\"replayUnsafe\":true,\"error\":{\"code\":\"server_is_overloaded\",\"message\":\"no replay\"}}\n\n",
                )
                .await
                .unwrap();
                finish_chunked(&mut sock).await.unwrap();
            } else {
                // Case D: BodyVeto (retryable: false) on response.failed with server_is_overloaded
                // must NOT failover AND must exit promptly even when upstream lingers!
                write_chunk(
                    &mut sock,
                    b"event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"status\":\"failed\",\"output\":[],\"error\":{\"code\":\"server_is_overloaded\",\"retryable\":false,\"message\":\"vetoed\"}}}\n\n",
                )
                .await
                .unwrap();
                tokio::time::sleep(Duration::from_secs(30)).await;
            }
        }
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
    for (idx, expected_needle) in [
        (1, "\"code\":\"upstream_reset\""),
        (2, "\"reason\":\"adapter_eof\""),
        (3, "\"code\":\"server_is_overloaded\""),
        (4, "\"retryable\":false"),
    ] {
        let (st, _, bytes) = tokio::time::timeout(
            Duration::from_secs(2),
            send_http(
                server.port(),
                Method::POST,
                "/v1/responses",
                None,
                Some(Bytes::from(
                    json!({"model":"combo/fast","stream":true,"input":idx}).to_string(),
                )),
            ),
        )
        .await
        .expect("preflight case must not stall");
        assert_eq!(st, StatusCode::OK);
        let text = String::from_utf8(bytes.to_vec()).unwrap();
        assert!(text.contains(expected_needle), "case {idx}: {text}");
        assert_eq!(text.matches("data: [DONE]\n\n").count(), 1);
    }
    assert_eq!(p2_hits.load(Ordering::SeqCst), 0, "p2 must never be hit");
    server.shutdown().await;
}

#[tokio::test]
async fn p1_h6_mid_stream_reset_with_buffered_terminal_preserves_usage() {
    let home = TestHome::new("p1_h6");
    let p1 = start_raw_upstream(move |mut sock, _req| async move {
        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        sock.write_all(head.as_bytes()).await.unwrap();
        // Send complete response.completed JSON WITHOUT trailing \n\n, then truncate chunked stream!
        write_chunk(
            &mut sock,
            b"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":7,\"output_tokens\":4,\"total_tokens\":11}}}",
        )
        .await
        .unwrap();
        let _ = sock.write_all(b"ff\r\n").await;
        let _ = sock.flush().await;
        drop(sock);
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p1)).await;
    let (st, _, bytes) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model":"p1/m1","stream":true,"input":"h6"}).to_string(),
        )),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    let text = String::from_utf8(bytes.to_vec()).unwrap();
    assert!(text.contains("response.completed"));
    assert_eq!(text.matches("data: [DONE]\n\n").count(), 1);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    let row = &logs["logs"][0];
    assert_eq!(row["status"], 200);
    assert_eq!(row["terminalStatus"], "completed");
    assert_eq!(row["usage"]["totalTokens"], 11);
    server.shutdown().await;
}

#[test]
fn combo_selection_skips_only_oversized_targets_and_preserves_order() {
    let config = |model: &str| {
        json!({
            "providers": {"p1": {"baseUrl": "http://127.0.0.1:9001/v1"}},
            "combos": {
                "empty": {"targets": []},
                "pair": {"strategy": "priority", "targets": [
                    {"provider": "p1", "model": "first"},
                    {"provider": "p1", "model": model},
                    {"provider": "p1", "model": "last"}
                ]}
            }
        })
        .to_string()
    };
    let exact = "é".repeat(512);
    let cfg = HostConfig::parse_and_validate(&config(&exact)).unwrap();
    assert_eq!(
        cfg.resolve_model("combo/pair").unwrap().targets[1].model,
        exact
    );
    for oversized in [format!("{exact} "), "界".repeat(342)] {
        let cfg = HostConfig::parse_and_validate(&config(&oversized)).unwrap();
        let plan = cfg.resolve_model("combo/pair").unwrap();
        assert_eq!(
            plan.targets
                .iter()
                .map(|t| t.model.as_str())
                .collect::<Vec<_>>(),
            ["first", "last"]
        );
    }
}

#[tokio::test]
async fn p1_h7_config_validation_and_top_level_allow_private_inheritance() {
    for (raw, needle) in [
        (
            r#"{"providers":{"p1":{"baseUrl":"https://api.example.com/v1"}}}"#,
            "baseUrl",
        ),
        (
            r#"{"providers":{"p1":{"baseUrl":"http://127.0.0.1:9001/v1"}},"combos":{"c":{"waitForCooldownMs":500,"targets":[{"provider":"p1","model":"m1"}]}}}"#,
            "waitForCooldownMs",
        ),
        (
            r#"{"providers":{"p1":{"baseUrl":"http://127.0.0.1:9001/v1","models":[{"id":"m1","bogus":1}]}}}"#,
            "ProviderModelSpec",
        ),
    ] {
        let err = HostConfig::parse_and_validate(raw).expect_err(raw);
        assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
        assert!(err.to_string().contains(needle), "err={err}");
    }

    // Valid models + top-level allowPrivateNetwork: true inherited by provider.
    let home = TestHome::new("p1_h7");
    let p1 = start_raw_upstream(move |mut sock, _req| async move {
        let body = r#"{"id":"ok","status":"completed","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}"#;
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let _ = sock.write_all(resp.as_bytes()).await;
    })
    .await;

    let raw_cfg = format!(
        r#"{{
            "hostname": "127.0.0.1",
            "port": 0,
            "allowPrivateNetwork": true,
            "providers": {{
                "p1": {{
                    "adapter": "openai-responses",
                    "baseUrl": "http://127.0.0.1:{p1}/v1",
                    "authMode": "key",
                    "models": ["m1", {{"id": "m2", "name": "Model Two"}}]
                }}
            }}
        }}"#
    );
    let cfg = HostConfig::parse_and_validate(&raw_cfg).expect("valid inherited config");
    let server = spawn_host(&home, cfg).await;
    let (st, _, _) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model":"p1/m1","stream":false,"input":"ok"}).to_string(),
        )),
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    server.shutdown().await;
}

#[tokio::test]
async fn model_log_budget_rejects_before_dispatch_and_usage() {
    let home = TestHome::new("model_limit");
    let hits = Arc::new(AtomicUsize::new(0));
    let observed = hits.clone();
    let provider = start_raw_upstream(move |mut sock, _| {
        observed.fetch_add(1, Ordering::SeqCst);
        async move {
            let _ = sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}").await;
        }
    }).await;
    let server = spawn_host(&home, make_host_config(provider, provider)).await;
    for model in [
        "a".repeat(1025),
        format!(" {}", "é".repeat(512)),
        "界".repeat(342),
        format!("p1/{}", "b".repeat(1022)),
    ] {
        let (status, _, data) = send_http(
            server.port(),
            Method::POST,
            "/v1/responses",
            None,
            Some(Bytes::from(
                json!({"model": model, "input":"ok"}).to_string(),
            )),
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(!String::from_utf8_lossy(&data).contains(&model));
    }
    assert_eq!(hits.load(Ordering::SeqCst), 0);
    assert_eq!(
        get_admin_json(server.port(), "/api/logs").await["logs"],
        json!([])
    );
    let (status, _, _) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model": "a".repeat(1024), "input":"ok"}).to_string(),
        )),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    server.shutdown().await;
}

#[tokio::test]
async fn p1_s2_bounded_logs_fifo_honest_total_and_async_jsonl_flush() {
    let home = TestHome::new("p1_s2");
    let state = HostState::new(HostConfig::default(), home.dir.clone(), "tok".to_owned(), 0);
    let total_inserted = MAX_IN_MEMORY_LOGS + 25;

    for i in 0..total_inserted {
        state.record_request(RequestLogEntry {
            request_id: format!("req_{i}"),
            logical_request_id: format!("req_{i}"),
            timestamp: "2026-12-19T00:00:00.000Z".to_owned(),
            provider: "p1".to_owned(),
            model: "m1".to_owned(),
            requested_model: "p1/m1".to_owned(),
            status: 200,
            terminal_status: Some("completed".to_owned()),
            close_reason: "terminal".to_owned(),
            error_code: None,
            terminal_source: Some("upstream".to_owned()),
            usage_status: "reported".to_owned(),
            usage: Some(UsageTotals::from_counts(1, 2, Some(3))),
            total_tokens: Some(3),
            attempts: vec![],
            spend: Some(SpendSummary {
                sends: 1,
                settled: 1,
                unresolved: 0,
            }),
        });
    }

    state.flush_usage_log_async().await;
    let (total, entries) = state.snapshot_logs();
    assert_eq!(total, total_inserted as u64);
    assert_eq!(entries.len(), MAX_IN_MEMORY_LOGS);
    assert_eq!(entries.first().unwrap().request_id, "req_25");
    assert_eq!(
        entries.last().unwrap().request_id,
        format!("req_{}", total_inserted - 1)
    );

    let summary = state.summarize_usage();
    assert_eq!(summary.requests, total_inserted as u64);
    assert_eq!(summary.total_tokens, (total_inserted as u64) * 3);

    let jsonl = fs::read_to_string(home.dir.join("usage.jsonl")).expect("usage.jsonl");
    assert_eq!(jsonl.lines().count(), total_inserted);
}
