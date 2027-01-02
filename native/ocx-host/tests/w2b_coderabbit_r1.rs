//! PR #9876 CodeRabbit round 1: one regression per finding, each asserting the fixed
//! behavior on the path the finding describes.

mod common;

use std::fs;
use std::io::{BufReader, Cursor, Read};
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant, UNIX_EPOCH};

use bytes::Bytes;
use hyper::header::{AUTHORIZATION, RETRY_AFTER};
use hyper::{Method, StatusCode};
use ocx_host::combo_cooldown::{ComboCooldowns, MAX_SERVER_DELAY, parse_retry_after};
use ocx_host::config::{ProviderConfig, ResolvedTarget, RoutePlan};
use ocx_host::peer_scope::parse_dashboard_trusted_proxy;
use ocx_host::state::{RequestLogEntry, SpendSummary};
use ocx_host::usage_store::discard_through_newline;
use ocx_host::{HostState, attestation, start_server};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;

use common::{
    TestHome, finish_chunked, get_admin_json, make_host_config, send_http, spawn_host,
    start_raw_upstream, write_chunk,
};

const ADMIN: (&str, &str) = ("authorization", "Bearer test-admin-token");

fn target(provider_id: &str, model: &str) -> ResolvedTarget {
    let provider: ProviderConfig =
        serde_json::from_value(json!({ "baseUrl": "http://127.0.0.1:1/v1" })).unwrap();
    ResolvedTarget {
        provider_id: provider_id.to_owned(),
        model: model.to_owned(),
        provider,
    }
}

/// 503 JSON with an optional Retry-After, counting hits.
async fn http_503(hits: Arc<AtomicUsize>, retry_after: Option<&'static str>) -> u16 {
    start_raw_upstream(move |mut sock, _req| {
        let hits = Arc::clone(&hits);
        async move {
            hits.fetch_add(1, Ordering::SeqCst);
            let body = r#"{"error":{"type":"server_error","code":"server_is_overloaded","message":"busy"}}"#;
            let extra = retry_after
                .map(|v| format!("Retry-After: {v}\r\n"))
                .unwrap_or_default();
            let resp = format!(
                "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    })
    .await
}

/// HTTP 200 SSE whose only event is a retryable overload error.
async fn sse_overload(hits: Arc<AtomicUsize>, retry_after: Option<&'static str>) -> u16 {
    start_raw_upstream(move |mut sock, _req| {
        let hits = Arc::clone(&hits);
        async move {
            hits.fetch_add(1, Ordering::SeqCst);
            let extra = retry_after
                .map(|v| format!("Retry-After: {v}\r\n"))
                .unwrap_or_default();
            let head = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n{extra}Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n"
            );
            sock.write_all(head.as_bytes()).await.unwrap();
            let _ = write_chunk(
                &mut sock,
                b"event: error\ndata: {\"type\":\"error\",\"status\":503,\"error\":{\"type\":\"server_error\",\"code\":\"server_is_overloaded\",\"message\":\"busy\"}}\n\n",
            )
            .await;
            let _ = finish_chunked(&mut sock).await;
        }
    })
    .await
}

/// 200 JSON that echoes the upstream request's model.
async fn echo_model(hits: Arc<AtomicUsize>) -> u16 {
    start_raw_upstream(move |mut sock, req| {
        let hits = Arc::clone(&hits);
        async move {
            hits.fetch_add(1, Ordering::SeqCst);
            let model = serde_json::from_slice::<Value>(&req.body)
                .ok()
                .and_then(|v| v["model"].as_str().map(str::to_owned))
                .unwrap_or_default();
            let body = json!({ "id": "r", "object": "response", "status": "completed",
                "output": [], "model": model })
            .to_string();
            let resp = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    })
    .await
}

async fn post_turn(port: u16, model: &str, stream: bool) -> (StatusCode, hyper::HeaderMap, Bytes) {
    let body = Bytes::from(json!({ "model": model, "input": "hi", "stream": stream }).to_string());
    send_http(port, Method::POST, "/v1/responses", None, Some(body)).await
}

fn hits(a: &AtomicUsize, b: &AtomicUsize) -> (usize, usize) {
    (a.load(Ordering::SeqCst), b.load(Ordering::SeqCst))
}

// #1 combo_cooldown.rs:35
#[test]
fn r1_01_cooldown_key_keeps_provider_and_model_apart() {
    let cooldowns = ComboCooldowns::default();
    let now = Instant::now();
    // ("a/b", "c") and ("a", "b/c") both join to "a/b/c".
    cooldowns.cool("fast", &target("a/b", "c"), None, None, now);
    let mut plan = RoutePlan {
        requested_model: "combo/fast".to_owned(),
        log_provider: "combo".to_owned(),
        log_model: "fast".to_owned(),
        is_combo: true,
        combo_id: Some("fast".to_owned()),
        targets: vec![target("a/b", "c"), target("a", "b/c")],
    };
    assert!(cooldowns.filter_plan("fast", &mut plan, now).is_ok());
    let left: Vec<_> = plan
        .targets
        .iter()
        .map(|t| (t.provider_id.as_str(), t.model.as_str()))
        .collect();
    assert_eq!(left, [("a", "b/c")]);
}

// #2 combo_cooldown.rs:165
#[test]
fn r1_02_imf_fixdate_rejects_impossible_dates_and_signed_clock_fields() {
    let now = UNIX_EPOCH + Duration::from_secs(1_797_638_400); // Sat, 19 Dec 2026 00:00:00 GMT
    for bad in [
        "Sun, 31 Feb 2027 00:00:00 GMT",
        "Mon, 29 Feb 2027 00:00:00 GMT",
        "Thu, 31 Apr 2027 00:00:00 GMT",
        "Sun, 00 Jan 2027 00:00:00 GMT",
        "Sun, 01 Jan 2027 -1:00:00 GMT",
        "Sun, 01 Jan 2027 +1:00:00 GMT",
        "Sun, 01 Jan 2027 00:-1:00 GMT",
        "Sun, 01 Jan 2027 00:00:+1 GMT",
        "Sun, 01 Jan 2027 23:59:60 GMT",
        "Sun, +1 Jan 2027 00:00:00 GMT",
        "Sun, 01 Jan +027 00:00:00 GMT",
        "Sun, 01 Jan 0099 00:00:00 GMT",
        "Xyz, 01 Jan 2027 00:00:00 GMT",
    ] {
        assert_eq!(parse_retry_after(bad, now), None, "{bad:?}");
    }
    assert_eq!(
        parse_retry_after("Sat, 19 Dec 2026 00:01:00 GMT", now),
        Some(Duration::from_secs(60))
    );
    // The legacy TS branch is case-insensitive.
    assert_eq!(
        parse_retry_after("sat, 19 DEC 2026 00:01:00 gmt", now),
        Some(Duration::from_secs(60))
    );
    assert_eq!(
        parse_retry_after("Tue, 29 Feb 2028 00:00:00 GMT", now),
        Some(MAX_SERVER_DELAY)
    );
}

// #3 dashboard.rs:148
#[tokio::test]
async fn r1_03_padded_alias_resolves_as_advertised() {
    let home = TestHome::new("r1_alias");
    let (h1, h2) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let p1 = echo_model(Arc::clone(&h1)).await;
    let p2 = echo_model(Arc::clone(&h2)).await;
    let mut config = make_host_config(p1, p2);
    config.combos.get_mut("fast").unwrap().alias = Some(" quick ".to_owned());
    let server = spawn_host(&home, config).await;

    let combos = get_admin_json(server.port(), "/api/combos").await;
    let advertised = combos.to_string();
    assert!(advertised.contains("\"model\":\"quick\""), "{advertised}");
    let (st, _, body) = post_turn(server.port(), "quick", false).await;
    assert_eq!(st, StatusCode::OK);
    // The combo's first target (p1/m1), not defaultProvider p1 with model "quick".
    let v: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(v["model"], "m1");
    server.shutdown().await;
}

// #4 management.rs:227
#[tokio::test]
async fn r1_04_every_range_occurrence_is_validated() {
    let home = TestHome::new("r1_range");
    let server = spawn_host(&home, make_host_config(1, 1)).await;
    let get = |q: &'static str| {
        let port = server.port();
        async move {
            send_http(
                port,
                Method::GET,
                &format!("/api/usage{q}"),
                Some(ADMIN),
                None,
            )
            .await
            .0
        }
    };
    for q in [
        "?range=7d&range=90d",
        "?range=today&range=",
        "?range=all&range=bogus",
        "?range=7d&range=30d",
        "?surface=all&surface=codex",
    ] {
        assert_eq!(get(q).await, StatusCode::BAD_REQUEST, "{q}");
    }
    for q in [
        "",
        "?range=7d",
        "?range=7d&range=7d",
        "?range=all&surface=all",
    ] {
        assert_eq!(get(q).await, StatusCode::OK, "{q}");
    }
    server.shutdown().await;
}

// #5 peer_scope.rs:178
#[test]
fn r1_05_unbracketed_origin_host_must_be_a_url_host() {
    let proxy = |origin: &str| {
        parse_dashboard_trusted_proxy(&json!({ "origin": origin, "proxyAddresses": ["127.0.0.1"] }))
    };
    for bad in [
        "https://foo:bar:443",
        "https://foo^bar",
        "https://foo|bar",
        "https://foo<bar",
    ] {
        assert!(proxy(bad).is_err(), "{bad}");
    }
    assert_eq!(
        proxy("https://Dash.Example.com:443").unwrap().origin,
        "https://dash.example.com"
    );
    assert_eq!(
        proxy("https://dash.example.com:8443").unwrap().origin,
        "https://dash.example.com:8443"
    );
    assert_eq!(
        proxy("https://[::1]:8443").unwrap().origin,
        "https://[::1]:8443"
    );
}

// #6 server.rs:296
#[tokio::test]
async fn r1_06_dashboard_reads_refuse_a_relayed_loopback_request() {
    let home = TestHome::new("r1_local");
    let server = spawn_host(&home, make_host_config(1, 1)).await;
    let port = server.port();
    for path in [
        "/api/system/health",
        "/api/config",
        "/api/providers",
        "/api/models",
        "/api/combos",
        "/api/settings",
    ] {
        let (st, _, _) = send_http(port, Method::GET, path, Some(ADMIN), None).await;
        assert_eq!(st, StatusCode::OK, "{path} local");
        let (st, _, body) = relayed_get(port, path).await;
        assert_eq!(st, StatusCode::FORBIDDEN, "{path} relayed");
        let v: Value = serde_json::from_slice(&body).unwrap();
        assert_eq!(v["error"]["type"], "forbidden_peer", "{path}");
    }
    // Token-only routes keep their existing contract.
    let (st, _, _) = relayed_get(port, "/api/logs").await;
    assert_eq!(st, StatusCode::OK);
    server.shutdown().await;
}

async fn relayed_get(port: u16, path: &str) -> (StatusCode, hyper::HeaderMap, Bytes) {
    use http_body_util::{BodyExt, Full};
    let stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let (mut sender, conn) =
        hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(stream))
            .await
            .unwrap();
    common::spawn_fixture(conn);
    let req = hyper::Request::builder()
        .method(Method::GET)
        .uri(path)
        .header(hyper::header::HOST, format!("127.0.0.1:{port}"))
        .header(AUTHORIZATION, "Bearer test-admin-token")
        .header("x-forwarded-for", "203.0.113.7")
        .body(Full::new(Bytes::new()))
        .unwrap();
    let resp = sender.send_request(req).await.unwrap();
    let (st, headers) = (resp.status(), resp.headers().clone());
    (
        st,
        headers,
        resp.into_body().collect().await.unwrap().to_bytes(),
    )
}

// #7 state.rs:351 (Major)
#[tokio::test]
async fn r1_07_failed_start_leaves_the_running_hosts_secret_in_place() {
    let home = TestHome::new("r1_secret");
    let first = spawn_host(&home, make_host_config(1, 1)).await;
    let published = ocx_host::identity::read_runtime_port(&home.dir)
        .expect("runtime-port.json")
        .attestation_secret;

    // A second host with the same home cannot bind the occupied port.
    let second = HostState::new(
        make_host_config(1, 1),
        home.dir.clone(),
        "test-admin-token".to_owned(),
        first.port(),
    );
    assert!(
        start_server(second, "127.0.0.1", first.port())
            .await
            .is_err()
    );
    assert_eq!(
        ocx_host::identity::read_runtime_port(&home.dir)
            .expect("runtime-port.json")
            .attestation_secret,
        published
    );

    // The running host's proofs still verify against the published file.
    let challenge = attestation::create_secret().unwrap();
    let (st, headers, _) =
        send_http_with(first.port(), &[(attestation::CHALLENGE_HEADER, &challenge)]).await;
    assert_eq!(st, StatusCode::OK);
    let expected =
        attestation::proof(&published, &challenge, std::process::id(), first.port()).unwrap();
    assert_eq!(headers[attestation::PROOF_HEADER], expected.as_str());
    first.shutdown().await;
}

async fn send_http_with(
    port: u16,
    extra: &[(&str, &str)],
) -> (StatusCode, hyper::HeaderMap, Bytes) {
    use http_body_util::{BodyExt, Full};
    let stream = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let (mut sender, conn) =
        hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(stream))
            .await
            .unwrap();
    common::spawn_fixture(conn);
    let mut builder = hyper::Request::builder()
        .method(Method::GET)
        .uri("/healthz")
        .header(hyper::header::HOST, format!("127.0.0.1:{port}"));
    for (k, v) in extra {
        builder = builder.header(*k, *v);
    }
    let resp = sender
        .send_request(builder.body(Full::new(Bytes::new())).unwrap())
        .await
        .unwrap();
    let (st, headers) = (resp.status(), resp.headers().clone());
    (
        st,
        headers,
        resp.into_body().collect().await.unwrap().to_bytes(),
    )
}

// #8 turn.rs:557 (live relay)
#[tokio::test]
async fn r1_08_final_target_pre_output_sse_failure_cools_it() {
    let home = TestHome::new("r1_relay_cool");
    let (h1, h2) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let p1 = http_503(Arc::clone(&h1), None).await;
    let p2 = sse_overload(Arc::clone(&h2), None).await;
    let server = spawn_host(&home, make_host_config(p1, p2)).await;

    let (st, headers, body) = post_turn(server.port(), "combo-fast", true).await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(headers["content-type"], "application/json");
    let error = &serde_json::from_slice::<Value>(&body).unwrap()["error"];
    assert_eq!(error["code"], "server_is_overloaded");
    assert_eq!(error["type"], "server_error");
    assert!(error["message"].as_str().unwrap().contains("busy"));
    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["logs"][0]["terminalSource"], "synthetic");
    assert_eq!(hits(&h1, &h2), (1, 1));

    // Both pre-output failures cooled: refused locally with no upstream send.
    let (st, headers, body) = post_turn(server.port(), "combo-fast", true).await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE, "{body:?}");
    assert!(headers.contains_key(RETRY_AFTER));
    assert_eq!(hits(&h1, &h2), (1, 1));
    server.shutdown().await;
}

// #9 turn.rs:557 (preflight Retry-After)
#[tokio::test]
async fn r1_09_failed_sse_preflight_keeps_its_retry_after_for_the_cooldown() {
    let home = TestHome::new("r1_preflight_ra");
    let (h1, h2) = (Arc::new(AtomicUsize::new(0)), Arc::new(AtomicUsize::new(0)));
    let p1 = sse_overload(Arc::clone(&h1), Some("3600")).await;
    let p2 = http_503(Arc::clone(&h2), Some("7200")).await;
    let server = spawn_host(&home, make_host_config(p1, p2)).await;

    let (st, headers, _) = post_turn(server.port(), "combo-fast", true).await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    // The final response is p2's own; p1's Retry-After is not forwarded.
    assert_eq!(headers[RETRY_AFTER], "7200");
    assert_eq!(hits(&h1, &h2), (1, 1));

    // The earliest recovery is p1's server delay (3600 s), not the 60 s default.
    let (st, headers, _) = post_turn(server.port(), "combo-fast", true).await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    let retry: u64 = headers[RETRY_AFTER].to_str().unwrap().parse().unwrap();
    assert!((3590..=3600).contains(&retry), "Retry-After {retry}");
    assert_eq!(hits(&h1, &h2), (1, 1));
    server.shutdown().await;
}

// #10 usage_store.rs:130
#[test]
fn r1_10_oversized_line_is_discarded_in_bounded_chunks() {
    let mut input = vec![b'x'; 9 * 1024 * 1024];
    input.extend_from_slice(b"\nnext\n");
    let mut reader = BufReader::with_capacity(8 * 1024, Cursor::new(input));
    assert_eq!(
        discard_through_newline(&mut reader).unwrap(),
        9 * 1024 * 1024 + 1
    );
    let mut rest = String::new();
    reader.read_to_string(&mut rest).unwrap();
    assert_eq!(rest, "next\n");
    let mut eof = BufReader::new(Cursor::new(b"tail".to_vec()));
    assert_eq!(discard_through_newline(&mut eof).unwrap(), 4);
}

#[tokio::test]
async fn r1_10_oversized_line_does_not_hide_the_next_record() {
    let home = TestHome::new("r1_oversize");
    let mut text = "x".repeat(5 * 1024 * 1024);
    text.push('\n');
    text.push_str(&serde_json::to_string(&entry("after-oversize")).unwrap());
    text.push('\n');
    fs::write(home.dir.join("usage.jsonl"), text).unwrap();
    let server = spawn_host(&home, make_host_config(1, 1)).await;
    let logs = get_admin_json(server.port(), "/api/logs").await;
    assert_eq!(logs["total"], 1);
    server.shutdown().await;
}

// #11 usage_store.rs:140
#[tokio::test]
async fn r1_11_unterminated_tail_is_framed_before_new_records() {
    for (name, tail, survivors) in [
        (
            "complete",
            serde_json::to_string(&entry("tail-a")).unwrap(),
            2,
        ),
        ("truncated", r#"{"requestId":"cut-"#.to_owned(), 1),
    ] {
        let home = TestHome::new(&format!("r1_tail_{name}"));
        fs::write(home.dir.join("usage.jsonl"), &tail).unwrap();
        let server = spawn_host(&home, make_host_config(1, 1)).await;
        // One new logged record: a direct route to an unreachable upstream (port 1).
        let (st, _, _) = post_turn(server.port(), "p1/m1", false).await;
        assert_ne!(st, StatusCode::OK);
        let _ = get_admin_json(server.port(), "/api/logs").await; // flushes the writer
        server.shutdown().await;

        let restarted = spawn_host(&home, make_host_config(1, 1)).await;
        let logs = get_admin_json(restarted.port(), "/api/logs").await;
        assert_eq!(logs["total"], survivors, "{name}: {logs}");
        restarted.shutdown().await;
    }
}

fn entry(id: &str) -> RequestLogEntry {
    RequestLogEntry {
        request_id: id.to_owned(),
        logical_request_id: Some(id.to_owned()),
        timestamp: 1_797_638_400_000,
        provider: "p1".to_owned(),
        model: "m1".to_owned(),
        requested_model: Some("p1/m1".to_owned()),
        status: 200,
        duration_ms: 0,
        terminal_status: Some("completed".to_owned()),
        close_reason: Some("terminal".to_owned()),
        error_code: None,
        terminal_source: Some("upstream".to_owned()),
        usage_status: "unreported".to_owned(),
        usage: None,
        total_tokens: None,
        attempts: vec![],
        spend: Some(SpendSummary::new(1, 1, 0)),
        extra: Default::default(),
    }
}
