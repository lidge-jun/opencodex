//! PR #9876 round 2: CodeRabbit R2 and the independent C-Gate findings, one
//! regression per finding on the path the finding describes.

mod common;

use std::fs;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use bytes::Bytes;
use hyper::{Method, StatusCode};
use ocx_host::config::{ComboTarget, HostConfig};
use ocx_host::peer_scope::parse_dashboard_trusted_proxy;
use ocx_host::state::{RequestLogEntry, SpendSummary};
use ocx_host::{HostState, attestation, start_server};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;

use common::{
    TestHome, finish_chunked, get_admin_json, make_host_config, send_http, spawn_host,
    start_raw_upstream, write_chunk,
};

/// A combo whose only target is p1; p2 is unreachable and unused.
fn single_target_config(p1: u16) -> HostConfig {
    let mut config = make_host_config(p1, 1);
    config.combos.get_mut("fast").unwrap().targets = vec![ComboTarget {
        provider: "p1".to_owned(),
        model: "m1".to_owned(),
    }];
    config
}

/// HTTP 200 SSE with optional extra headers and the given event frames, counting hits.
async fn sse_upstream(
    hits: Arc<AtomicUsize>,
    extra_headers: &'static str,
    frames: &'static [&'static [u8]],
) -> u16 {
    start_raw_upstream(move |mut sock, _req| {
        let hits = Arc::clone(&hits);
        async move {
            hits.fetch_add(1, Ordering::SeqCst);
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n{extra_headers}Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
            );
            sock.write_all(head.as_bytes()).await.unwrap();
            for frame in frames {
                let _ = write_chunk(&mut sock, frame).await;
            }
            let _ = finish_chunked(&mut sock).await;
        }
    })
    .await
}

async fn stream_turn(port: u16) -> (StatusCode, Bytes) {
    let body =
        Bytes::from(json!({ "model": "combo-fast", "input": "hi", "stream": true }).to_string());
    let (st, _, bytes) = send_http(port, Method::POST, "/v1/responses", None, Some(body)).await;
    (st, bytes)
}

const BARE_OVERLOAD: &[u8] = b"event: error\ndata: {\"type\":\"error\",\"status\":503,\"error\":{\"type\":\"server_error\",\"code\":\"server_is_overloaded\",\"message\":\"busy\"}}\n\n";

// C-Gate P1: a second host on the same home and another port.
#[tokio::test]
async fn r2_c1_same_home_second_host_on_another_port_is_refused() {
    let home = TestHome::new("r2_home_lock");
    let first = spawn_host(&home, make_host_config(1, 1)).await;
    let secret_path = home.dir.join(attestation::SECRET_FILE);
    let published = fs::read_to_string(&secret_path).unwrap();

    let second = HostState::new(
        make_host_config(1, 1),
        home.dir.clone(),
        "test-admin-token".to_owned(),
        0,
    );
    let err = start_server(second, "127.0.0.1", 0)
        .await
        .err()
        .expect("refused");
    assert!(err.to_string().contains("already serving"), "{err}");
    assert_eq!(fs::read_to_string(&secret_path).unwrap(), published);

    // The running host's proofs still verify against the file.
    let challenge = attestation::create_secret().unwrap();
    let (st, headers) = healthz(first.port(), &challenge).await;
    assert_eq!(st, StatusCode::OK);
    let expected =
        attestation::proof(&published, &challenge, std::process::id(), first.port()).unwrap();
    assert_eq!(headers[attestation::PROOF_HEADER], expected.as_str());

    // Ownership ends with the first host: the home can be served again.
    first.shutdown().await;
    let third = spawn_host(&home, make_host_config(1, 1)).await;
    assert_ne!(fs::read_to_string(&secret_path).unwrap(), published);
    third.shutdown().await;
}

async fn healthz(port: u16, challenge: &str) -> (StatusCode, hyper::HeaderMap) {
    use http_body_util::Full;
    let stream = tokio::net::TcpStream::connect(("127.0.0.1", port))
        .await
        .unwrap();
    let (mut sender, conn) =
        hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(stream))
            .await
            .unwrap();
    common::spawn_fixture(conn);
    let req = hyper::Request::builder()
        .method(Method::GET)
        .uri("/healthz")
        .header(hyper::header::HOST, format!("127.0.0.1:{port}"))
        .header(attestation::CHALLENGE_HEADER, challenge)
        .body(Full::new(Bytes::new()))
        .unwrap();
    let resp = sender.send_request(req).await.unwrap();
    (resp.status(), resp.headers().clone())
}

// C-Gate P2: the writer must not append to a tail it could not frame.
#[cfg(unix)]
#[tokio::test]
async fn r2_c2_unframed_tail_is_never_appended_to() {
    use std::os::unix::fs::PermissionsExt;

    let home = TestHome::new("r2_tail_failclosed");
    let usage = home.dir.join("usage.jsonl");
    fs::write(&usage, "partial").unwrap();
    // Write-only: appending works but the tail cannot be read back to frame it.
    fs::set_permissions(&usage, fs::Permissions::from_mode(0o200)).unwrap();
    let server = spawn_host(&home, make_host_config(1, 1)).await;
    let body = Bytes::from(json!({ "model": "p1/m1", "input": "hi" }).to_string());
    let _ = send_http(
        server.port(),
        Method::POST,
        "/v1/responses",
        None,
        Some(body),
    )
    .await;
    let _ = get_admin_json(server.port(), "/api/logs").await; // flushes the writer
    server.shutdown().await;
    fs::set_permissions(&usage, fs::Permissions::from_mode(0o600)).unwrap();
    let text = fs::read_to_string(&usage).unwrap();
    assert!(
        !text.contains("partial{"),
        "record joined the unframed tail: {text}"
    );
}

// C-Gate R2 P2: framing is checked on every append, so a usage.jsonl replaced (or
// left unterminated by a partial write) while the host runs is still framed.
#[tokio::test]
async fn r2_c3_tail_is_reframed_after_the_file_changes_under_the_writer() {
    let home = TestHome::new("r2_tail_reframe");
    let usage = home.dir.join("usage.jsonl");
    let server = spawn_host(&home, make_host_config(1, 1)).await;
    let turn = || async {
        let body = Bytes::from(json!({ "model": "p1/m1", "input": "hi" }).to_string());
        let _ = send_http(
            server.port(),
            Method::POST,
            "/v1/responses",
            None,
            Some(body),
        )
        .await;
        let _ = get_admin_json(server.port(), "/api/logs").await; // flushes the writer
    };
    turn().await;
    fs::write(&usage, "cut").unwrap();
    turn().await;
    server.shutdown().await;
    let text = fs::read_to_string(&usage).unwrap();
    assert!(text.starts_with("cut\n{"), "{text}");
    assert!(!text.contains("cut{"), "{text}");
}

// CodeRabbit R2 #1: valid IDNA origins canonicalize like new URL.
#[test]
fn r2_01_idna_origins_are_accepted_in_canonical_punycode() {
    let proxy = |origin: &str| {
        parse_dashboard_trusted_proxy(&json!({ "origin": origin, "proxyAddresses": ["127.0.0.1"] }))
    };
    assert_eq!(
        proxy("https://b\u{fc}cher.example").unwrap().origin,
        "https://xn--bcher-kva.example"
    );
    assert_eq!(
        proxy("https://B\u{dc}CHER.example:8443").unwrap().origin,
        "https://xn--bcher-kva.example:8443"
    );
    assert_eq!(
        proxy("https://xn--bcher-kva.example:443").unwrap().origin,
        "https://xn--bcher-kva.example"
    );
    for bad in [
        "https://foo:bar:443",
        "https://foo^bar",
        "https://b\u{fc}^cher.example",
        "https://foo|bar",
    ] {
        assert!(proxy(bad).is_err(), "{bad}");
    }
}

// CodeRabbit R2 #2: a header-vetoed error on a one-target combo is not cooled.
#[tokio::test]
async fn r2_02_header_vetoed_error_does_not_cool_the_target() {
    let home = TestHome::new("r2_veto");
    let hits = Arc::new(AtomicUsize::new(0));
    let p1 = sse_upstream(
        Arc::clone(&hits),
        "x-should-retry: false\r\n",
        &[b"event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"output\":[],\"error\":{\"code\":\"server_is_overloaded\"}}}\n\n"],
    )
    .await;
    let server = spawn_host(&home, single_target_config(p1)).await;
    let (st, _) = stream_turn(server.port()).await;
    assert_eq!(st, StatusCode::OK);
    let (st, _) = stream_turn(server.port()).await;
    assert_eq!(st, StatusCode::OK, "the vetoed target must stay eligible");
    assert_eq!(hits.load(Ordering::SeqCst), 2);
    server.shutdown().await;
}

// CodeRabbit R2 #3: output after the error clears cooldown eligibility; a bare
// overload followed directly by EOF still cools.
#[tokio::test]
async fn r2_03_output_after_a_retryable_error_is_not_cooled() {
    let home = TestHome::new("r2_output_after_error");
    let hits = Arc::new(AtomicUsize::new(0));
    let p1 = sse_upstream(
        Arc::clone(&hits),
        "",
        &[
            BARE_OVERLOAD,
            b"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\n",
            b"event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"output\":[],\"error\":{\"code\":\"server_is_overloaded\"}}}\n\n",
        ],
    )
    .await;
    let server = spawn_host(&home, retry_config(p1)).await;
    let (st, body) = stream_turn(server.port()).await;
    assert_eq!(st, StatusCode::OK);
    assert!(String::from_utf8_lossy(&body).contains("\"delta\":\"hi\""));
    let (st, _) = stream_turn(server.port()).await;
    assert_eq!(st, StatusCode::OK, "output was delivered: no cooldown");
    assert_eq!(hits.load(Ordering::SeqCst), 2);
    server.shutdown().await;

    let home = TestHome::new("r2_error_then_eof");
    let hits = Arc::new(AtomicUsize::new(0));
    let p1 = sse_upstream(Arc::clone(&hits), "", &[BARE_OVERLOAD]).await;
    let server = spawn_host(&home, single_target_config(p1)).await;
    let (st, body) = stream_turn(server.port()).await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"]["code"],
        "server_is_overloaded"
    );
    let (st, _) = stream_turn(server.port()).await;
    assert_eq!(
        st,
        StatusCode::SERVICE_UNAVAILABLE,
        "pre-output overload cools"
    );
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    server.shutdown().await;
}

// CodeRabbit R2 #4: a future-day bucket stays stored but outside today's window.
#[tokio::test]
async fn r2_04_future_day_records_are_outside_bounded_ranges() {
    let home = TestHome::new("r2_future_bucket");
    let now = SystemTime::now();
    let lines = [
        entry("now", now),
        entry("tomorrow", now + Duration::from_secs(86_400)),
    ]
    .iter()
    .map(|e| serde_json::to_string(e).unwrap() + "\n")
    .collect::<String>();
    fs::write(home.dir.join("usage.jsonl"), lines).unwrap();
    let server = spawn_host(&home, make_host_config(1, 1)).await;
    for (range, expected) in [("today", 1), ("7d", 1), ("30d", 1), ("all", 2)] {
        let v: Value = get_admin_json(server.port(), &format!("/api/usage?range={range}")).await;
        assert_eq!(v["summary"]["requests"], expected, "{range}: {v}");
    }
    server.shutdown().await;
}

fn entry(id: &str, at: SystemTime) -> RequestLogEntry {
    let ms = at.duration_since(UNIX_EPOCH).unwrap().as_millis() as i64;
    let (secs, millis) = (ms.div_euclid(1000), ms.rem_euclid(1000));
    let days = secs.div_euclid(86_400);
    let sod = secs.rem_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    RequestLogEntry {
        request_id: id.to_owned(),
        logical_request_id: id.to_owned(),
        timestamp: format!(
            "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{millis:03}Z",
            sod / 3600,
            sod % 3600 / 60,
            sod % 60
        ),
        provider: "p1".to_owned(),
        model: "m1".to_owned(),
        requested_model: "p1/m1".to_owned(),
        status: 200,
        terminal_status: Some("completed".to_owned()),
        close_reason: "terminal".to_owned(),
        error_code: None,
        terminal_source: Some("upstream".to_owned()),
        usage_status: "unreported".to_owned(),
        usage: None,
        total_tokens: None,
        attempts: vec![],
        spend: Some(SpendSummary {
            sends: 1,
            settled: 1,
            unresolved: 0,
        }),
    }
}

#[tokio::test]
async fn final_overload_settles_while_the_stream_stays_open() {
    for tail in [b"data: [DONE]\n\n".as_slice(), b": ping\n\n"] {
        let home = TestHome::new("open_overload");
        let p1 = start_raw_upstream(move |mut sock, _| async move {
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n").await.unwrap();
            write_chunk(&mut sock, BARE_OVERLOAD).await.unwrap();
            while write_chunk(&mut sock, tail).await.is_ok() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }).await;
        let server = spawn_host(&home, single_target_config(p1)).await;
        let (st, _) = tokio::time::timeout(Duration::from_secs(2), stream_turn(server.port()))
            .await
            .unwrap();
        assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
        server.shutdown().await;
    }
}

fn retry_config(port: u16) -> HostConfig {
    let mut config = single_target_config(port);
    config
        .providers
        .get_mut("p1")
        .unwrap()
        .transient_retry_on_5xx = Some(ocx_host::config::TransientRetryConfig {
        enabled: true,
        attempts: 2,
    });
    config
}

#[tokio::test]
async fn metered_failure_retains_usage_in_attempt_and_final_log() {
    let home = TestHome::new("metered_failure");
    let p1 = sse_upstream(Arc::default(), "", &[br#"event: response.failed
data: {"type":"response.failed","response":{"status":"failed","output":[],"error":{"code":"server_is_overloaded"},"usage":{"input_tokens":17,"output_tokens":3,"total_tokens":20}}}

"#]).await;
    let server = spawn_host(&home, retry_config(p1)).await;
    let (st, body) = stream_turn(server.port()).await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert!(
        serde_json::from_slice::<Value>(&body)
            .unwrap()
            .get("usage")
            .is_none()
    );
    let logs = get_admin_json(server.port(), "/api/logs").await;
    let row = &logs["logs"][0];
    assert_eq!(row["attempts"][0]["usage"]["totalTokens"], 20);
    assert_eq!(row["attempts"][1]["usage"]["totalTokens"], 20);
    assert_eq!(row["usage"]["totalTokens"], 40);
    assert_eq!(row["usageStatus"], "reported");
    assert_eq!(row["totalTokens"], 40);
    let usage = get_admin_json(server.port(), "/api/usage?range=all&surface=all").await;
    assert_eq!(usage["summary"]["inputTokens"], 34);
    assert_eq!(usage["summary"]["outputTokens"], 6);
    assert_eq!(usage["summary"]["totalTokens"], 40);
    assert_eq!(row["terminalSource"], "upstream");
    server.shutdown().await;

    let partial = TestHome::new("partial_usage");
    let p2 = sse_upstream(Arc::default(), "", &[BARE_OVERLOAD]).await;
    let server = spawn_host(&partial, make_host_config(p1, p2)).await;
    assert_eq!(
        stream_turn(server.port()).await.0,
        StatusCode::SERVICE_UNAVAILABLE
    );
    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["logs"][0]["usageStatus"], "unreported");
    assert_eq!(logs["logs"][0]["totalTokens"], 20);
    let usage = get_admin_json(server.port(), "/api/usage?range=all&surface=all").await;
    assert_eq!(usage["summary"]["totalTokens"], 20);
    assert_eq!(usage["summary"]["unreportedRequests"], 1);
    server.shutdown().await;
}

#[tokio::test]
async fn ambiguous_bare_errors_cannot_dispatch_the_next_target() {
    const AMBIGUOUS: &[&[&[u8]]] = &[
        &[b"event: response.output_text.delta\ndata: {\"type\":\"error\",\"status\":503,\"extra\":1e400}\n\n"],
        &[b"event: error\ndata: {\"status\":503}\n\n"],
    ];
    for frames in AMBIGUOUS {
        let home = TestHome::new("ambiguous_bare");
        let hits = Arc::new(AtomicUsize::new(0));
        let p1 = sse_upstream(Arc::default(), "", frames).await;
        let p2 = sse_upstream(hits.clone(), "", &[BARE_OVERLOAD]).await;
        let server = spawn_host(&home, make_host_config(p1, p2)).await;
        let (status, body) = stream_turn(server.port()).await;
        assert_eq!(hits.load(Ordering::SeqCst), 0);
        assert_eq!(status, StatusCode::OK);
        assert!(body.starts_with(frames[0]));
        server.shutdown().await;
    }
}

#[tokio::test]
async fn a_genuine_terminal_supersedes_provisional_overload_cooldown() {
    let home = TestHome::new("superseded_overload");
    let hits = Arc::new(AtomicUsize::new(0));
    let p1 = sse_upstream(hits.clone(), "", &[BARE_OVERLOAD,
        b"data: {\"type\":\"response.incomplete\",\"response\":{\"incomplete_details\":{\"reason\":\"max_output_tokens\"}}}\n\n"
    ]).await;
    let server = spawn_host(&home, single_target_config(p1)).await;
    for _ in 0..2 {
        let (status, body) = stream_turn(server.port()).await;
        assert_eq!(status, StatusCode::OK);
        assert!(String::from_utf8_lossy(&body).contains("max_output_tokens"));
    }
    assert_eq!(hits.load(Ordering::SeqCst), 2);
    server.shutdown().await;
}

#[tokio::test]
async fn policy_terminal_logs_only_status_surviving_the_rewrite() {
    let home = TestHome::new("policy_status");
    let p1 = sse_upstream(Arc::default(), "", &[
        b"data: {\"type\":\"error\",\"error\":{\"type\":\"invalid_request_error\",\"code\":\"cyber_policy\",\"status\":503}}\n\n"
    ]).await;
    let server = spawn_host(&home, single_target_config(p1)).await;
    let (_, body) = stream_turn(server.port()).await;
    assert!(String::from_utf8_lossy(&body).contains("response.failed"));
    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["logs"][0]["status"], 400);
    server.shutdown().await;
}

#[tokio::test]
async fn same_target_sse_retries_only_transient_statuses() {
    for (status, attempts) in [(429, 1), (507, 1), (529, 1), (503, 2)] {
        let home = TestHome::new("sse_retry");
        let hits = Arc::new(AtomicUsize::new(0));
        let observed = hits.clone();
        let p1 = start_raw_upstream(move |mut sock, _| {
            observed.fetch_add(1, Ordering::SeqCst);
            async move {
                let frame = format!("event: error\ndata: {{\"type\":\"error\",\"status\":{status}}}\n\n");
                let head = format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n\r\n", frame.len());
                sock.write_all(head.as_bytes()).await.unwrap();
                sock.write_all(frame.as_bytes()).await.unwrap();
            }
        }).await;
        let server = spawn_host(&home, retry_config(p1)).await;
        let (st, _) = stream_turn(server.port()).await;
        assert_eq!(st.as_u16(), status);
        assert_eq!(hits.load(Ordering::SeqCst), attempts, "status {status}");
        server.shutdown().await;
    }
}

#[tokio::test]
async fn truncated_overload_cools_without_retrying_the_interrupted_post() {
    let home = TestHome::new("truncated_overload");
    let hits = Arc::new(AtomicUsize::new(0));
    let observed = hits.clone();
    let p1 = start_raw_upstream(move |mut sock, _| {
        observed.fetch_add(1, Ordering::SeqCst);
        async move {
            sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n").await.unwrap();
            write_chunk(&mut sock, BARE_OVERLOAD).await.unwrap();
            sock.shutdown().await.unwrap();
        }
    }).await;
    let server = spawn_host(&home, retry_config(p1)).await;
    let (first, _) = stream_turn(server.port()).await;
    let (next, body) = stream_turn(server.port()).await;
    assert_eq!(hits.load(Ordering::SeqCst), 1);
    assert_eq!(first, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(next, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["error"]["code"],
        "combo_unavailable"
    );
    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["logs"][0]["attempts"][0]["streamAborted"], true);
    server.shutdown().await;
}

#[tokio::test]
async fn premature_done_does_not_discard_output_after_an_overload() {
    let home = TestHome::new("early_done");
    let p1 = start_raw_upstream(|mut sock, _| async move {
        sock.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n").await.unwrap();
        write_chunk(&mut sock, b"data: [DONE]\n\n").await.unwrap();
        write_chunk(&mut sock, BARE_OVERLOAD).await.unwrap();
        tokio::time::sleep(Duration::from_millis(10)).await;
        let _ = write_chunk(&mut sock, b"data: {\"type\":\"response.output_text.delta\",\"delta\":\"hi\"}\n\ndata: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n").await;
        let _ = finish_chunked(&mut sock).await;
    }).await;
    let server = spawn_host(&home, single_target_config(p1)).await;
    let (st, body) = stream_turn(server.port()).await;
    assert_eq!(st, StatusCode::OK);
    let text = String::from_utf8(body.to_vec()).unwrap();
    assert!(text.contains("\"delta\":\"hi\""));
    assert!(text.find("response.completed").unwrap() < text.find("[DONE]").unwrap());
    assert_eq!(text.matches("[DONE]").count(), 1);
    server.shutdown().await;
}
