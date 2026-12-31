mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::header::{CONTENT_TYPE, HOST};
use hyper::{Method, Request, StatusCode};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use tokio::sync::{Mutex, Notify};

use common::{
    TestHome, finish_chunked, get_admin_json, make_host_config, send_http, spawn_host,
    start_raw_upstream, write_chunk,
};

#[tokio::test]
async fn r01_realtime_first_delta_gate_rejects_buffering() {
    let home = TestHome::new("r01");
    let release_completion = Arc::new(Notify::new());
    let release_clone = Arc::clone(&release_completion);
    let dispatches = Arc::new(AtomicUsize::new(0));
    let dispatches_clone = Arc::clone(&dispatches);

    let p1 = start_raw_upstream(move |mut sock, req| {
        let gate = Arc::clone(&release_clone);
        let count = Arc::clone(&dispatches_clone);
        async move {
            assert_eq!(req.headers.get("accept").map(String::as_str), Some("*/*"));
            count.fetch_add(1, Ordering::SeqCst);
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            sock.write_all(head.as_bytes()).await.unwrap();
            write_chunk(
                &mut sock,
                b"event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"r1\",\"status\":\"in_progress\",\"output\":[]}}\n\n",
            )
            .await
            .unwrap();
            write_chunk(
                &mut sock,
                b"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"live-first\"}\n\n",
            )
            .await
            .unwrap();

            // Block completion until the client proves it received the first delta!
            gate.notified().await;

            write_chunk(
                &mut sock,
                b"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"id\":\"r1\",\"status\":\"completed\",\"usage\":{\"input_tokens\":11,\"output_tokens\":4,\"total_tokens\":15}}}\n\n",
            )
            .await
            .unwrap();
            finish_chunked(&mut sock).await.unwrap();
        }
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p1)).await;
    let stream = TcpStream::connect(("127.0.0.1", server.port()))
        .await
        .unwrap();
    let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .unwrap();
    common::spawn_fixture(async move {
        let _ = conn.await;
    });

    let body =
        Bytes::from(json!({ "model": "p1/m1", "stream": true, "input": "ping" }).to_string());
    let req = Request::builder()
        .method(Method::POST)
        .uri("/v1/responses")
        .header(HOST, format!("127.0.0.1:{}", server.port()))
        .header(CONTENT_TYPE, "application/json")
        .body(Full::new(body))
        .unwrap();

    let mut resp = sender.send_request(req).await.unwrap();
    assert_eq!(resp.status(), StatusCode::OK);
    assert!(resp.headers().contains_key("x-opencodex-request-id"));

    let mut seen_text = String::new();
    let mut saw_first_delta = false;
    while !saw_first_delta {
        let next = tokio::time::timeout(Duration::from_millis(800), resp.body_mut().frame())
            .await
            .expect("first delta must arrive before upstream completes");
        let chunk = next.unwrap().unwrap().into_data().unwrap();
        seen_text.push_str(&String::from_utf8_lossy(&chunk));
        if seen_text.contains("live-first") {
            saw_first_delta = true;
        }
    }
    release_completion.notify_one();

    while let Some(frame) = resp.body_mut().frame().await {
        let chunk = frame.unwrap().into_data().unwrap();
        seen_text.push_str(&String::from_utf8_lossy(&chunk));
    }
    assert!(seen_text.contains("response.completed"));
    assert_eq!(seen_text.matches("data: [DONE]\n\n").count(), 1);
    assert_eq!(dispatches.load(Ordering::SeqCst), 1);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["total"], 1);
    let row = &logs["logs"][0];
    assert_eq!(row["status"], 200);
    assert_eq!(row["terminalStatus"], "completed");
    assert_eq!(row["closeReason"], "terminal");
    assert_eq!(row["usage"]["inputTokens"], 11);
    assert_eq!(row["usage"]["outputTokens"], 4);
    assert_eq!(row["usage"]["totalTokens"], 15);
    server.shutdown().await;
}

#[tokio::test]
async fn r02_byte_split_utf8_crlf_and_spaceless_data() {
    let home = TestHome::new("r02");
    let p1 = start_raw_upstream(move |mut sock, _req| async move {
        let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
        sock.write_all(head.as_bytes()).await.unwrap();
        let payload = concat!(
            "event: response.output_text.delta\r\n",
            "data:{\"type\":\"response.output_text.delta\",\"delta\":\"한글🚀테스트\"}\r\n\r\n",
            "data:{\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":8,\"output_tokens\":6,\"total_tokens\":14}}}\r\n\r\n"
        );
        for b in payload.as_bytes() {
            write_chunk(&mut sock, std::slice::from_ref(b)).await.unwrap();
        }
        finish_chunked(&mut sock).await.unwrap();
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p1)).await;
    let body =
        Bytes::from(json!({ "model": "p1/m1", "stream": true, "input": "utf8" }).to_string());
    let (status, _, bytes) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(body),
    )
    .await;
    assert_eq!(status, StatusCode::OK);
    let text = String::from_utf8(bytes.to_vec()).expect("valid utf8 stream");
    assert!(text.contains("한글🚀테스트"));
    assert!(text.contains("response.completed"));
    assert_eq!(text.matches("data: [DONE]\n\n").count(), 1);

    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["logs"][0]["usage"]["inputTokens"], 8);
    assert_eq!(logs["logs"][0]["usage"]["outputTokens"], 6);
    assert_eq!(logs["logs"][0]["usage"]["totalTokens"], 14);
    server.shutdown().await;
}

#[tokio::test]
async fn r03_multiturn_tool_loop_preserves_input_order_and_call_ids() {
    let home = TestHome::new("r03");
    let seen_bodies: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
    let seen_clone = Arc::clone(&seen_bodies);

    let p1 = start_raw_upstream(move |mut sock, req| {
        let seen = Arc::clone(&seen_clone);
        async move {
            let auth = req.headers.get("authorization").cloned().unwrap_or_default();
            let parsed: Value = serde_json::from_slice(&req.body).unwrap();
            let turn = {
                let mut g = seen.lock().await;
                g.push((auth, parsed));
                g.len()
            };
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            sock.write_all(head.as_bytes()).await.unwrap();
            if turn == 1 {
                write_chunk(
                    &mut sock,
                    b"event: response.output_item.added\ndata: {\"type\":\"response.output_item.added\",\"item\":{\"type\":\"function_call\",\"call_id\":\"call_abc_123\",\"name\":\"get_weather\",\"arguments\":\"{\\\"city\\\":\\\"Seoul\\\"}\"}}\n\n",
                )
                .await
                .unwrap();
                write_chunk(
                    &mut sock,
                    b"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":10,\"output_tokens\":5,\"total_tokens\":15}}}\n\n",
                )
                .await
                .unwrap();
            } else {
                write_chunk(
                    &mut sock,
                    b"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"Sunny 22C\"}\n\n",
                )
                .await
                .unwrap();
                write_chunk(
                    &mut sock,
                    b"event: response.completed\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":20,\"output_tokens\":7,\"total_tokens\":27}}}\n\n",
                )
                .await
                .unwrap();
            }
            finish_chunked(&mut sock).await.unwrap();
        }
    })
    .await;

    let server = spawn_host(&home, make_host_config(p1, p1)).await;
    let tools =
        json!([{ "type": "function", "name": "get_weather", "parameters": { "type": "object" } }]);

    let turn1 = json!({
        "model": "p1/m1",
        "stream": true,
        "tools": tools,
        "input": [{ "type": "message", "role": "user", "content": "Weather?" }]
    });
    let (s1, _, b1) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(turn1.to_string())),
    )
    .await;
    assert_eq!(s1, StatusCode::OK);
    assert!(String::from_utf8_lossy(&b1).contains("call_abc_123"));

    let turn2 = json!({
        "model": "p1/m1",
        "stream": true,
        "store": false,
        "tools": tools,
        "input": [
            { "type": "message", "role": "user", "content": "Weather?" },
            { "type": "function_call", "call_id": "call_abc_123", "name": "get_weather", "arguments": "{\"city\":\"Seoul\"}" },
            { "type": "function_call_output", "call_id": "call_abc_123", "output": "{\"temp\":22}" }
        ]
    });
    let (s2, _, b2) = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(Bytes::from(turn2.to_string())),
    )
    .await;
    assert_eq!(s2, StatusCode::OK);
    assert!(String::from_utf8_lossy(&b2).contains("Sunny 22C"));

    let recorded = seen_bodies.lock().await;
    assert_eq!(recorded.len(), 2);
    assert_eq!(recorded[0].0, "Bearer key-p1");
    assert_eq!(recorded[0].1["model"], "m1");
    assert_eq!(recorded[1].1["model"], "m1");
    assert_eq!(recorded[1].1["store"], false);
    assert_eq!(recorded[1].1["input"][0]["type"], "message");
    assert_eq!(recorded[1].1["input"][1]["type"], "function_call");
    assert_eq!(recorded[1].1["input"][1]["call_id"], "call_abc_123");
    assert_eq!(recorded[1].1["input"][2]["type"], "function_call_output");
    assert_eq!(recorded[1].1["input"][2]["call_id"], "call_abc_123");
    assert_eq!(recorded[1].1["tools"][0]["name"], "get_weather");
    server.shutdown().await;
}
