mod common;

use std::fs;
use std::io::{BufRead, BufReader};
use std::process::Stdio;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use bytes::Bytes;
use hyper::header::{AUTHORIZATION, CONTENT_TYPE};
use hyper::{Method, StatusCode};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::sync::Notify;

use common::{
    TestHome, finish_chunked, get_admin_json, make_host_config, send_http, spawn_host,
    start_raw_upstream, write_chunk,
};

#[tokio::test]
async fn r07a_mid_stream_reset_synthesizes_failed_no_resend() {
    let home = TestHome::new("r07a");
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&hits);

    let p1 = start_raw_upstream(move |mut sock, _req| {
        let h = Arc::clone(&hits_clone);
        async move {
            h.fetch_add(1, Ordering::SeqCst);
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            sock.write_all(head.as_bytes()).await.unwrap();
            write_chunk(
                &mut sock,
                b"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"before-rst\"}\n\n",
            )
            .await
            .unwrap();
            // Truncate chunked encoding abruptly (no 0\r\n\r\n) to simulate mid-stream RST / read error.
            let _ = sock.write_all(b"ff\r\npartial").await;
            let _ = sock.flush().await;
            drop(sock);
        }
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p1)).await;
    let body = Bytes::from(json!({ "model": "p1/m1", "stream": true, "input": "rst" }).to_string());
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
    assert!(text.contains("before-rst"));
    assert!(text.contains("event: response.failed\n"));
    assert!(text.contains("\"code\":\"upstream_reset\""));
    assert!(text.contains("Upstream stream terminated unexpectedly: "));
    assert_eq!(text.matches("data: [DONE]\n\n").count(), 1);
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    let mem = get_admin_json(server.port(), "/api/system/memory").await;
    assert_eq!(mem["activeTurnCount"], 0);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    let row = &logs["logs"][0];
    assert_eq!(row["status"], 502);
    assert_eq!(row["terminalStatus"], "failed");
    assert_eq!(row["terminalSource"], "synthetic");
    assert_eq!(row["closeReason"], "terminal");
    assert_eq!(row["errorCode"], "upstream_reset");
    server.shutdown().await;
}

#[tokio::test]
async fn r07b_truncated_sse_clean_eof_flushes_tail_and_synthesizes_incomplete() {
    let home = TestHome::new("r07b");
    let hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&hits);

    let p1 = start_raw_upstream(move |mut sock, _req| {
        let h = Arc::clone(&hits_clone);
        async move {
            h.fetch_add(1, Ordering::SeqCst);
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            sock.write_all(head.as_bytes()).await.unwrap();
            write_chunk(
                &mut sock,
                b"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"chunk-1\"}\n\ndata: {\"type\":\"truncated_tail\"",
            )
            .await
            .unwrap();
            finish_chunked(&mut sock).await.unwrap();
        }
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p1)).await;
    let body = Bytes::from(json!({ "model": "p1/m1", "stream": true, "input": "eof" }).to_string());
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
    assert!(text.contains("chunk-1"));
    assert!(text.contains("data: {\"type\":\"truncated_tail\"\n\n"));
    assert!(text.contains("event: response.incomplete\n"));
    assert!(text.contains("\"reason\":\"adapter_eof\""));
    assert_eq!(text.matches("data: [DONE]\n\n").count(), 1);
    assert_eq!(hits.load(Ordering::SeqCst), 1);

    let mem = get_admin_json(server.port(), "/api/system/memory").await;
    assert_eq!(mem["activeTurnCount"], 0);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    let row = &logs["logs"][0];
    assert_eq!(row["status"], 502);
    assert_eq!(row["terminalStatus"], "incomplete");
    assert_eq!(row["terminalSource"], "synthetic");
    assert_eq!(row["closeReason"], "terminal");
    assert_eq!(row["requestedModel"], "p1/m1");
    assert!(row.get("usage").is_none());
    server.shutdown().await;
}

fn assert_data_plane_headers(headers: &hyper::HeaderMap, port: u16, is_sse: bool) {
    let hdr = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or_default()
            .to_owned()
    };
    assert_eq!(
        hdr("access-control-allow-origin"),
        format!("http://localhost:{port}")
    );
    assert_eq!(
        hdr("access-control-allow-methods"),
        "GET, POST, PUT, PATCH, DELETE, OPTIONS"
    );
    assert_eq!(
        hdr("access-control-allow-headers"),
        "Content-Type, Authorization, X-OpenCodex-API-Key, X-Api-Key, Anthropic-Version, Anthropic-Beta, ChatGPT-Account-Id, OpenAI-Alpha, X-Session-Id, Session-Id, Thread-Id, Originator, X-OAI-Attestation"
    );
    assert_eq!(hdr("vary"), "Origin, Access-Control-Request-Headers");
    assert_eq!(
        hdr("access-control-expose-headers"),
        "x-opencodex-request-id"
    );
    assert_eq!(hdr("x-frame-options"), "DENY");
    assert_eq!(hdr("content-security-policy"), "frame-ancestors 'none'");
    if is_sse {
        assert_eq!(hdr("cache-control"), "no-cache, no-transform");
        assert!(hdr("content-type").contains("text/event-stream"));
    }
}

#[tokio::test]
async fn r08_usage_settlement_management_auth_and_usage_jsonl() {
    let home = TestHome::new("r08");
    let p1_count = Arc::new(AtomicUsize::new(0));
    let p1_clone = Arc::clone(&p1_count);

    let p1 = start_raw_upstream(move |mut sock, _req| {
        let c = Arc::clone(&p1_clone);
        async move {
            let n = c.fetch_add(1, Ordering::SeqCst) + 1;
            if n == 1 {
                let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
                sock.write_all(head.as_bytes()).await.unwrap();
                write_chunk(
                    &mut sock,
                    b"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":20,\"output_tokens\":10,\"total_tokens\":30}}}\n\n",
                )
                .await
                .unwrap();
                finish_chunked(&mut sock).await.unwrap();
            } else if n == 2 {
                let err_body = r#"{"error":{"type":"invalid_request_error","code":"bad_param","message":"bad"}}"#;
                let resp = format!(
                    "HTTP/1.1 400 Bad Request\r\nContent-Type: application/json\r\nRetry-After: 7\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    err_body.len(),
                    err_body
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            } else {
                let err_body = r#"{"error":{"code":"rate_limit_exceeded","message":"429"}}"#;
                let resp = format!(
                    "HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    err_body.len(),
                    err_body
                );
                sock.write_all(resp.as_bytes()).await.unwrap();
            }
        }
    })
    .await;

    let p2 = start_raw_upstream(move |mut sock, _req| async move {
        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        sock.write_all(head.as_bytes()).await.unwrap();
        write_chunk(
            &mut sock,
            b"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":5,\"output_tokens\":4,\"total_tokens\":9}}}\n\n",
        )
        .await
        .unwrap();
        finish_chunked(&mut sock).await.unwrap();
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p2)).await;

    // 1) Auth check: missing/wrong token returns 401 JSON.
    for path in ["/api/logs", "/api/usage", "/api/system/memory"] {
        let (st, _, _) = send_http(server.port(), Method::GET, path, None, None).await;
        assert_eq!(st, StatusCode::UNAUTHORIZED);
        let (st2, _, _) = send_http(
            server.port(),
            Method::GET,
            path,
            Some((AUTHORIZATION.as_str(), "Bearer wrong")),
            None,
        )
        .await;
        assert_eq!(st2, StatusCode::UNAUTHORIZED);
    }
    // x-opencodex-api-key auth succeeds.
    let (st_key, _, _) = send_http(
        server.port(),
        Method::GET,
        "/api/system/memory",
        Some(("x-opencodex-api-key", "test-admin-token")),
        None,
    )
    .await;
    assert_eq!(st_key, StatusCode::OK);

    // 2) Turn 1: completed SSE.
    let (s1, h1, _) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model":"p1/m1","stream":true,"input":"a"}).to_string(),
        )),
    )
    .await;
    assert_eq!(s1, StatusCode::OK);
    assert_data_plane_headers(&h1, server.port(), true);

    // 3) Turn 2: HTTP 400 error.
    let (s2, h2, _) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model":"p1/m1","stream":true,"input":"b"}).to_string(),
        )),
    )
    .await;
    assert_eq!(s2, StatusCode::BAD_REQUEST);
    assert_data_plane_headers(&h2, server.port(), false);
    assert!(h2.get("cache-control").is_none());
    assert_eq!(
        h2.get("retry-after").and_then(|v| v.to_str().ok()),
        Some("7")
    );

    // 4) Turn 3: combo failover (p1 429 -> p2 200).
    let (s3, h3, _) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model":"combo/fast","stream":true,"input":"c"}).to_string(),
        )),
    )
    .await;
    assert_eq!(s3, StatusCode::OK);
    assert_data_plane_headers(&h3, server.port(), true);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["total"], 3);
    assert_eq!(logs["logs"][0]["requestedModel"], "p1/m1");
    assert_eq!(logs["logs"][0]["usage"]["totalTokens"], 30);
    assert_eq!(logs["logs"][1]["requestedModel"], "p1/m1");
    assert_eq!(logs["logs"][1]["status"], 400);
    assert_eq!(logs["logs"][1]["usageStatus"], "unreported");
    assert!(logs["logs"][1].get("usage").is_none());
    assert!(logs["logs"][1].get("totalTokens").is_none());
    assert!(logs["logs"][1]["attempts"][0].get("usage").is_none());
    assert_eq!(logs["logs"][1]["spend"]["sends"], 1);
    assert_eq!(logs["logs"][2]["provider"], "combo");
    assert_eq!(logs["logs"][2]["requestedModel"], "combo/fast");
    assert_eq!(logs["logs"][2]["attempts"].as_array().unwrap().len(), 2);
    assert!(logs["logs"][2]["attempts"][0].get("usage").is_none());
    assert_eq!(logs["logs"][2]["attempts"][1]["usage"]["totalTokens"], 9);
    assert_eq!(logs["logs"][2]["usageStatus"], "unreported");
    assert_eq!(logs["logs"][2]["totalTokens"], 9);
    assert_eq!(logs["logs"][2]["spend"]["sends"], 2);
    assert_eq!(logs["logs"][2]["spend"]["settled"], 2);

    let usage = get_admin_json(server.port(), "/api/usage?range=all&surface=all").await;
    assert_eq!(usage["range"], "all");
    assert_eq!(usage["surface"], "all");
    let sum = &usage["summary"];
    assert_eq!(sum["requests"], 3);
    assert_eq!(sum["attemptCount"], 4);
    assert_eq!(sum["sends"], 4);
    assert_eq!(sum["settledSends"], 4);
    assert_eq!(sum["unresolvedSends"], 0);
    assert_eq!(sum["reportedRequests"], 1);
    assert_eq!(sum["measuredRequests"], 1);
    assert_eq!(sum["unreportedRequests"], 2);
    assert_eq!(sum["inputTokens"], 25);
    assert_eq!(sum["outputTokens"], 14);
    assert_eq!(sum["totalTokens"], 39);

    let jsonl = fs::read_to_string(home.dir.join("usage.jsonl")).expect("usage.jsonl exists");
    let lines: Vec<&str> = jsonl.lines().collect();
    assert_eq!(lines.len(), 3);
    for line in lines {
        let _: Value = serde_json::from_str(line).expect("valid jsonl row");
    }
    server.shutdown().await;
}

#[tokio::test]
async fn aside_5_health_ready_404_drain_and_binary_ready() {
    let home = TestHome::new("aside5");
    let release = Arc::new(Notify::new());
    let release_clone = Arc::clone(&release);
    let entered = Arc::new(Notify::new());
    let entered_clone = Arc::clone(&entered);

    let p1 = start_raw_upstream(move |mut sock, _req| {
        let r = Arc::clone(&release_clone);
        let e = Arc::clone(&entered_clone);
        async move {
            e.notify_one();
            r.notified().await;
            let body = r#"{"id":"r1","status":"completed","usage":{"input_tokens":1,"output_tokens":1,"total_tokens":2}}"#;
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    })
    .await;

    let mut server = spawn_host(&home, make_host_config(p1, p1)).await;

    let (hs, _, hb) = send_http(server.port(), Method::GET, "/healthz", None, None).await;
    assert_eq!(hs, StatusCode::OK);
    let health: Value = serde_json::from_slice(&hb).unwrap();
    assert_eq!(health["status"], "ok");
    assert_eq!(health["service"], "opencodex");
    assert_eq!(health["engine"], "rust-m1");
    assert_eq!(health["port"], server.port());

    let (rs, _, rb) = send_http(server.port(), Method::GET, "/readyz", None, None).await;
    assert_eq!(rs, StatusCode::OK);
    assert_eq!(
        serde_json::from_slice::<Value>(&rb).unwrap()["status"],
        "ready"
    );

    // Aside #5 + P1-SEC-1: POST /readyz, GET /readyz/, unknown non-api paths -> 404 JSON;
    // unauthenticated /api/* -> 401 JSON (no route oracle); authenticated unknown /api/* -> 404 JSON.
    for (method, path) in [
        (Method::POST, "/readyz"),
        (Method::GET, "/readyz/"),
        (Method::GET, "/unknown-path"),
    ] {
        let (st, hdrs, body) = send_http(server.port(), method, path, None, None).await;
        assert_eq!(st, StatusCode::NOT_FOUND, "path {path}");
        assert_eq!(
            hdrs.get(CONTENT_TYPE).and_then(|v| v.to_str().ok()),
            Some("application/json")
        );
        let parsed: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(parsed["error"]["type"], "not_found");
    }
    let (unauth_st, _, _) = send_http(
        server.port(),
        Method::GET,
        "/api/does-not-exist",
        None,
        None,
    )
    .await;
    assert_eq!(unauth_st, StatusCode::UNAUTHORIZED);
    let (auth_nf_st, auth_nf_hdrs, auth_nf_body) = send_http(
        server.port(),
        Method::GET,
        "/api/does-not-exist",
        Some((AUTHORIZATION.as_str(), "Bearer test-admin-token")),
        None,
    )
    .await;
    assert_eq!(auth_nf_st, StatusCode::NOT_FOUND);
    assert_eq!(
        auth_nf_hdrs.get(CONTENT_TYPE).and_then(|v| v.to_str().ok()),
        Some("application/json")
    );
    assert_eq!(
        serde_json::from_slice::<Value>(&auth_nf_body).unwrap()["error"]["type"],
        "not_found"
    );

    // Drain test: start an active turn, trigger shutdown -> /readyz must return 503 pending.
    let port = server.port();
    let in_flight = common::spawn_fixture(async move {
        send_http(
            port,
            Method::POST,
            "/v1/responses",
            None,
            Some(Bytes::from(
                json!({"model":"p1/m1","stream":false,"input":"hold"}).to_string(),
            )),
        )
        .await
    });
    tokio::time::timeout(Duration::from_secs(2), entered.notified())
        .await
        .expect("upstream entered");
    server.begin_shutdown();

    let (ds, _, db) = send_http(port, Method::GET, "/readyz", None, None).await;
    assert_eq!(ds, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        serde_json::from_slice::<Value>(&db).unwrap()["status"],
        "pending"
    );

    release.notify_one();
    let (turn_st, _, _) = in_flight.await.unwrap();
    assert_eq!(turn_st, StatusCode::OK);
    server.shutdown().await;

    // Binary READY stdout & admin-api-token creation smoke test.
    let bin_home = TestHome::new("bin_ready");
    let mut child = common::process::command(env!("CARGO_BIN_EXE_ocx-host"))
        .args(["start", "--port", "0"])
        .env("OPENCODEX_HOME", &bin_home.dir)
        .env_remove("OPENCODEX_ADMIN_AUTH_TOKEN")
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn ocx-host");

    let mut reader = BufReader::new(child.stdout.take().unwrap());
    let mut line = String::new();
    reader.read_line(&mut line).expect("read READY line");
    let json_part = line
        .trim()
        .strip_prefix("READY ")
        .expect("stdout starts with READY ");
    let ready: Value = serde_json::from_str(json_part).expect("READY valid json");
    let bin_port = ready["port"].as_u64().unwrap() as u16;
    assert!(bin_port > 0);
    assert_eq!(ready["pid"].as_u64().unwrap(), child.id() as u64);
    let token_path = bin_home.dir.join("admin-api-token");
    assert!(token_path.exists());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = fs::metadata(&token_path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "admin-api-token must have 0600 permissions");
    }

    let (st, _, _) = send_http(bin_port, Method::GET, "/healthz", None, None).await;
    assert_eq!(st, StatusCode::OK);

    #[cfg(unix)]
    {
        let status = common::process::command("kill")
            .args(["-TERM", &child.id().to_string()])
            .status()
            .expect("send SIGTERM");
        assert!(status.success());
        let exit = child.wait().expect("wait for graceful exit");
        assert!(
            exit.success(),
            "ocx-host must exit 0 on SIGTERM, got {exit}"
        );
    }
    #[cfg(not(unix))]
    {
        let _ = child.kill();
        let _ = child.wait();
    }
}
