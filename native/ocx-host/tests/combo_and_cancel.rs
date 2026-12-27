mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::header::{CONTENT_TYPE, HOST};
use hyper::{Method, Request, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::json;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio::sync::Notify;

use common::{
    TestHome, finish_chunked, get_admin_json, make_host_config, send_http, spawn_host,
    start_raw_upstream, write_chunk,
};

#[tokio::test]
async fn r04_client_cancel_aborts_upstream_no_p2_and_clears_active_turns() {
    let home = TestHome::new("r04");
    let upstream_closed = Arc::new(Notify::new());
    let upstream_closed_clone = Arc::clone(&upstream_closed);
    let p1_hits = Arc::new(AtomicUsize::new(0));
    let p1_hits_clone = Arc::clone(&p1_hits);
    let p2_hits = Arc::new(AtomicUsize::new(0));
    let p2_hits_clone = Arc::clone(&p2_hits);

    let p1 = start_raw_upstream(move |mut sock, _req| {
        let closed = Arc::clone(&upstream_closed_clone);
        let hits = Arc::clone(&p1_hits_clone);
        async move {
            hits.fetch_add(1, Ordering::SeqCst);
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            sock.write_all(head.as_bytes()).await.unwrap();
            write_chunk(
                &mut sock,
                b"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"partial-before-cancel\"}\n\n",
            )
            .await
            .unwrap();
            // Wait until proxy closes the upstream TCP connection!
            let mut probe = [0u8; 16];
            let _ = sock.read(&mut probe).await;
            closed.notify_one();
        }
    })
    .await;

    let p2 = start_raw_upstream(move |mut sock, _req| {
        let hits = Arc::clone(&p2_hits_clone);
        async move {
            hits.fetch_add(1, Ordering::SeqCst);
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}")
                .await;
        }
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p2)).await;

    // Open client connection and drop it right after reading first delta.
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

        let body = Bytes::from(
            json!({ "model": "combo/fast", "stream": true, "input": "cancel me" }).to_string(),
        );
        let req = Request::builder()
            .method(Method::POST)
            .uri("/v1/responses")
            .header(HOST, format!("127.0.0.1:{}", server.port()))
            .header(CONTENT_TYPE, "application/json")
            .body(Full::new(body))
            .unwrap();
        let mut resp = sender.send_request(req).await.unwrap();
        assert_eq!(resp.status(), StatusCode::OK);

        // CR#19: Accumulate body frames under a timeout instead of assuming one TCP frame.
        let mut received = String::new();
        tokio::time::timeout(Duration::from_secs(2), async {
            while !received.contains("partial-before-cancel") {
                let frame = resp
                    .body_mut()
                    .frame()
                    .await
                    .expect("expected SSE frame before EOF")
                    .expect("valid SSE frame");
                if let Some(data) = frame.data_ref() {
                    received.push_str(&String::from_utf8_lossy(data));
                }
            }
        })
        .await
        .expect("timed out waiting for partial-before-cancel delta");

        let mem = get_admin_json(server.port(), "/api/system/memory").await;
        assert_eq!(mem["activeTurnCount"], 1);

        // Abort client TCP connection immediately.
        drop(resp);
        drop(sender);
        conn_task.abort();
    }

    tokio::time::timeout(Duration::from_secs(2), upstream_closed.notified())
        .await
        .expect("upstream TCP connection must close promptly on client cancel");

    // Wait briefly to guarantee no detached retry hits p2.
    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(p1_hits.load(Ordering::SeqCst), 1);
    assert_eq!(p2_hits.load(Ordering::SeqCst), 0);

    let mem = get_admin_json(server.port(), "/api/system/memory").await;
    assert_eq!(mem["activeTurnCount"], 0);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["total"], 1);
    let row = &logs["logs"][0];
    assert_eq!(row["status"], 499);
    assert_eq!(row["requestedModel"], "combo/fast");
    assert!(row.get("usage").is_none());
    assert_eq!(row["closeReason"], "client_cancel");
    assert_eq!(row["spend"]["sends"], 1);
    assert_eq!(row["spend"]["settled"], 1);
    assert_eq!(row["spend"]["unresolved"], 0);
    assert_eq!(row["attempts"].as_array().unwrap().len(), 1);
    assert_eq!(row["attempts"][0]["streamAborted"], true);

    let usage = get_admin_json(server.port(), "/api/usage?range=all&surface=all").await;
    assert_eq!(usage["summary"]["settledSends"], 1);
    assert_eq!(usage["summary"]["unresolvedSends"], 0);
    server.shutdown().await;
}

#[tokio::test]
async fn r04_client_cancel_during_preflight_aborts_p1_and_skips_p2() {
    let home = TestHome::new("r04_pre");
    let p1_entered = Arc::new(Notify::new());
    let p1_entered_clone = Arc::clone(&p1_entered);
    let p1_closed = Arc::new(Notify::new());
    let p1_closed_clone = Arc::clone(&p1_closed);
    let p2_hits = Arc::new(AtomicUsize::new(0));
    let p2_hits_clone = Arc::clone(&p2_hits);

    let p1 = start_raw_upstream(move |mut sock, _req| {
        let entered = Arc::clone(&p1_entered_clone);
        let closed = Arc::clone(&p1_closed_clone);
        async move {
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            sock.write_all(head.as_bytes()).await.unwrap();
            write_chunk(
                &mut sock,
                b"event: codex.rate_limits\ndata: {\"type\":\"codex.rate_limits\"}\n\n",
            )
            .await
            .unwrap();
            entered.notify_one();
            let mut buf = [0u8; 16];
            let _ = sock.read(&mut buf).await;
            closed.notify_one();
        }
    })
    .await;

    let p2 = start_raw_upstream(move |mut sock, _req| {
        let hits = Arc::clone(&p2_hits_clone);
        async move {
            hits.fetch_add(1, Ordering::SeqCst);
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}")
                .await;
        }
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p2)).await;
    let port = server.port();

    let client_task = common::spawn_fixture(async move {
        let stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .unwrap();
        let conn_task = common::spawn_fixture(async move {
            let _ = conn.await;
        });
        let req = Request::builder()
            .method(Method::POST)
            .uri("/v1/responses")
            .header(HOST, format!("127.0.0.1:{port}"))
            .header(CONTENT_TYPE, "application/json")
            .body(Full::new(Bytes::from(
                json!({ "model": "combo/fast", "stream": true, "input": "pre-cancel" }).to_string(),
            )))
            .unwrap();
        let _ = sender.send_request(req).await;
        conn_task.abort();
    });

    tokio::time::timeout(Duration::from_secs(2), p1_entered.notified())
        .await
        .expect("p1 entered preflight");
    client_task.abort();

    tokio::time::timeout(Duration::from_secs(2), p1_closed.notified())
        .await
        .expect("p1 TCP closed when client cancelled during preflight");

    tokio::time::sleep(Duration::from_millis(120)).await;
    assert_eq!(p2_hits.load(Ordering::SeqCst), 0);
    let mem = get_admin_json(server.port(), "/api/system/memory").await;
    assert_eq!(mem["activeTurnCount"], 0);
    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["total"], 1);
    assert_eq!(logs["logs"][0]["status"], 499);
    assert_eq!(logs["logs"][0]["closeReason"], "client_cancel");
    server.shutdown().await;
}

#[tokio::test]
async fn r05_combo_preflight_overload_failover_leaks_zero_bytes() {
    let home = TestHome::new("r05");
    let p1_hits = Arc::new(AtomicUsize::new(0));
    let p1_hits_clone = Arc::clone(&p1_hits);
    let p2_hits = Arc::new(AtomicUsize::new(0));
    let p2_hits_clone = Arc::clone(&p2_hits);

    let p1 = start_raw_upstream(move |mut sock, _req| {
        let hits = Arc::clone(&p1_hits_clone);
        async move {
            hits.fetch_add(1, Ordering::SeqCst);
            let head = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: text/event-stream\r\n",
                "x-ratelimit-remaining-requests: 0\r\n",
                "Transfer-Encoding: chunked\r\n",
                "Connection: close\r\n\r\n"
            );
            sock.write_all(head.as_bytes()).await.unwrap();
            write_chunk(
                &mut sock,
                b"event: codex.rate_limits\ndata: {\"type\":\"codex.rate_limits\",\"primary\":{\"used_percent\":100}}\n\n",
            )
            .await
            .unwrap();
            write_chunk(
                &mut sock,
                b"event: codex.response.metadata\ndata: {\"type\":\"codex.response.metadata\",\"provider\":\"p1\"}\n\n",
            )
            .await
            .unwrap();
            write_chunk(
                &mut sock,
                b"event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"r_p1\",\"status\":\"in_progress\",\"output\":[]}}\n\n",
            )
            .await
            .unwrap();
            write_chunk(
                &mut sock,
                b"event: error\ndata: {\"type\":\"error\",\"status\":503,\"error\":{\"type\":\"server_error\",\"code\":\"server_is_overloaded\",\"message\":\"p1 busy\"}}\n\n",
            )
            .await
            .unwrap();
            finish_chunked(&mut sock).await.unwrap();
        }
    })
    .await;

    let p2 = start_raw_upstream(move |mut sock, _req| {
        let hits = Arc::clone(&p2_hits_clone);
        async move {
            hits.fetch_add(1, Ordering::SeqCst);
            let head = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: text/event-stream\r\n",
                "x-ratelimit-remaining-requests: 100\r\n",
                "Transfer-Encoding: chunked\r\n",
                "Connection: close\r\n\r\n"
            );
            sock.write_all(head.as_bytes()).await.unwrap();
            write_chunk(
                &mut sock,
                b"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"from-p2-clean\"}\n\n",
            )
            .await
            .unwrap();
            write_chunk(
                &mut sock,
                b"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"r_p2\",\"status\":\"completed\",\"usage\":{\"input_tokens\":14,\"output_tokens\":9,\"total_tokens\":23}}}\n\n",
            )
            .await
            .unwrap();
            finish_chunked(&mut sock).await.unwrap();
        }
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p2)).await;
    let body = Bytes::from(
        json!({ "model": "combo-fast", "stream": true, "input": "failover please" }).to_string(),
    );
    let (status, headers, bytes) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(body),
    )
    .await;

    assert_eq!(status, StatusCode::OK);
    // Winner p2's safe x-ratelimit-* header is forwarded; rejected p1's `0` never leaks!
    assert_eq!(
        headers
            .get("x-ratelimit-remaining-requests")
            .and_then(|v| v.to_str().ok()),
        Some("100")
    );
    let text = String::from_utf8(bytes.to_vec()).unwrap();
    assert!(!text.contains("codex.rate_limits"));
    assert!(!text.contains("codex.response.metadata"));
    assert!(!text.contains("server_is_overloaded"));
    assert!(!text.contains("r_p1"));
    assert!(text.contains("from-p2-clean"));
    assert_eq!(text.matches("data: [DONE]\n\n").count(), 1);

    assert_eq!(p1_hits.load(Ordering::SeqCst), 1);
    assert_eq!(p2_hits.load(Ordering::SeqCst), 1);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["total"], 1);
    let row = &logs["logs"][0];
    assert_eq!(row["provider"], "combo");
    assert_eq!(row["status"], 200);
    assert_eq!(row["attempts"].as_array().unwrap().len(), 2);
    assert_eq!(row["attempts"][0]["provider"], "p1");
    assert_eq!(row["attempts"][0]["status"], 503);
    assert_eq!(row["attempts"][1]["provider"], "p2");
    assert_eq!(row["attempts"][1]["status"], 200);
    assert_eq!(row["spend"]["sends"], 2);
    assert_eq!(row["spend"]["settled"], 2);
    assert_eq!(row["spend"]["unresolved"], 0);
    assert_eq!(row["usage"]["inputTokens"], 14);
    assert_eq!(row["usage"]["outputTokens"], 9);
    assert_eq!(row["usage"]["totalTokens"], 23);
    server.shutdown().await;
}

#[tokio::test]
async fn r06_post_output_overload_seals_turn_and_synthesizes_failed() {
    let home = TestHome::new("r06");
    let p2_hits = Arc::new(AtomicUsize::new(0));
    let p2_hits_clone = Arc::clone(&p2_hits);

    let p1 = start_raw_upstream(move |mut sock, _req| async move {
        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        sock.write_all(head.as_bytes()).await.unwrap();
        write_chunk(
            &mut sock,
            b"event: response.output_item.added\ndata: {\"type\":\"response.output_item.added\",\"item\":{\"type\":\"message\"}}\n\n",
        )
        .await
        .unwrap();
        write_chunk(
            &mut sock,
            b"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"committed-chunk\"}\n\n",
        )
        .await
        .unwrap();
        write_chunk(
            &mut sock,
            b"event: error\ndata: {\"type\":\"error\",\"status\":503,\"error\":{\"type\":\"server_error\",\"code\":\"server_is_overloaded\",\"message\":\"overloaded mid-stream\"}}\n\n",
        )
        .await
        .unwrap();
        finish_chunked(&mut sock).await.unwrap();
    })
    .await;

    let p2 = start_raw_upstream(move |mut sock, _req| {
        let hits = Arc::clone(&p2_hits_clone);
        async move {
            hits.fetch_add(1, Ordering::SeqCst);
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}")
                .await;
        }
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p2)).await;
    let body = Bytes::from(
        json!({ "model": "combo/fast", "stream": true, "input": "post output error" }).to_string(),
    );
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
    let idx_delta = text.find("committed-chunk").expect("delta present");
    let idx_bare_err = text.find("event: error").expect("bare error relayed");
    let idx_synth_fail = text
        .find("event: response.failed")
        .expect("synthetic response.failed emitted");
    assert!(idx_delta < idx_bare_err && idx_bare_err < idx_synth_fail);
    assert!(text[idx_synth_fail..].contains("\"status\":\"failed\""));
    assert!(text[idx_synth_fail..].contains("\"code\":\"server_is_overloaded\""));
    assert_eq!(text.matches("data: [DONE]\n\n").count(), 1);
    assert_eq!(p2_hits.load(Ordering::SeqCst), 0);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["total"], 1);
    let row = &logs["logs"][0];
    assert_eq!(row["status"], 503);
    assert_eq!(row["terminalStatus"], "failed");
    assert_eq!(row["terminalSource"], "synthetic");
    assert_eq!(row["closeReason"], "terminal");
    assert_eq!(row["errorCode"], "server_is_overloaded");
    assert_eq!(row["attempts"].as_array().unwrap().len(), 1);
    assert_eq!(row["spend"]["sends"], 1);
    server.shutdown().await;
}

#[tokio::test]
async fn p1_regressions_non_retryable_sse_error_and_unterminated_eof_completed() {
    let home = TestHome::new("p1_reg");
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
            if n == 1 {
                // Non-retryable SSE response.failed without numeric status must NOT failover to p2.
                write_chunk(
                    &mut sock,
                    b"event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"status\":\"failed\",\"output\":[],\"error\":{\"code\":\"invalid_request_error\",\"message\":\"bad input\"}}}\n\n",
                )
                .await
                .unwrap();
            } else {
                // Unterminated response.completed at clean EOF must NOT failover to p2.
                write_chunk(
                    &mut sock,
                    b"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":3,\"output_tokens\":2,\"total_tokens\":5}}}",
                )
                .await
                .unwrap();
            }
            finish_chunked(&mut sock).await.unwrap();
        }
    })
    .await;

    let p2 = start_raw_upstream(move |mut sock, _req| {
        let hits = Arc::clone(&p2_hits_clone);
        async move {
            hits.fetch_add(1, Ordering::SeqCst);
            let _ = sock
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}")
                .await;
        }
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p2)).await;

    let (s1, _, b1) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model":"combo/fast","stream":true,"input":"bad"}).to_string(),
        )),
    )
    .await;
    assert_eq!(s1, StatusCode::OK);
    assert!(String::from_utf8_lossy(&b1).contains("invalid_request_error"));
    assert_eq!(p2_hits.load(Ordering::SeqCst), 0);

    let (s2, _, b2) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(
            json!({"model":"combo/fast","stream":true,"input":"eof"}).to_string(),
        )),
    )
    .await;
    assert_eq!(s2, StatusCode::OK);
    let t2 = String::from_utf8_lossy(&b2);
    assert!(t2.contains("response.completed"));
    assert_eq!(t2.matches("data: [DONE]\n\n").count(), 1);
    assert_eq!(p2_hits.load(Ordering::SeqCst), 0);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["logs"][1]["usage"]["totalTokens"], 5);
    server.shutdown().await;
}
