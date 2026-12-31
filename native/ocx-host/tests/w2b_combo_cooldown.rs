//! Wave 2B X1: multi-turn combo cooldown (`src/combos/failover.ts:35,227-244`).

mod common;

use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use bytes::Bytes;
use hyper::header::RETRY_AFTER;
use hyper::{Method, StatusCode};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;

use common::{
    TestHome, get_admin_json, make_host_config, send_http, spawn_host, start_raw_upstream,
};

/// An upstream that answers 503 (with an optional Retry-After) for the first `fail_first`
/// requests and 200 JSON afterwards.
async fn upstream(
    hits: Arc<AtomicUsize>,
    fail_first: usize,
    retry_after: Option<&'static str>,
) -> u16 {
    start_raw_upstream(move |mut sock, _req| {
        let hits = Arc::clone(&hits);
        async move {
            let n = hits.fetch_add(1, Ordering::SeqCst);
            let resp = if n < fail_first {
                let body = r#"{"error":{"type":"server_error","code":"server_is_overloaded","message":"busy"}}"#;
                let extra = retry_after.map(|v| format!("Retry-After: {v}\r\n")).unwrap_or_default();
                format!(
                    "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
            } else {
                let body = r#"{"id":"resp_ok","object":"response","status":"completed","output":[]}"#;
                format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )
            };
            let _ = sock.write_all(resp.as_bytes()).await;
        }
    })
    .await
}

async fn post_turn(port: u16, model: &str) -> (StatusCode, hyper::HeaderMap, Value) {
    let body = Bytes::from(json!({ "model": model, "input": "hi", "stream": false }).to_string());
    let (st, headers, bytes) =
        send_http(port, Method::POST, "/v1/responses", None, Some(body)).await;
    (
        st,
        headers,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    )
}

#[tokio::test]
async fn an_oversized_first_target_does_not_block_host_startup_or_the_fallback() {
    let home = TestHome::new("combo_oversize");
    let skipped = Arc::new(AtomicUsize::new(0));
    let valid = Arc::new(AtomicUsize::new(0));
    let p1 = upstream(Arc::clone(&skipped), 0, None).await;
    let p2 = upstream(Arc::clone(&valid), 0, None).await;
    let mut cfg = make_host_config(p1, p2);
    let combo = cfg.combos.get_mut("fast").unwrap();
    combo.targets[0].model = "界".repeat(342);
    let mut invalid = combo.clone();
    invalid.alias = None;
    invalid.targets.truncate(1);
    cfg.combos.insert("invalid".into(), invalid);
    let server = spawn_host(&home, cfg).await;

    let (bad, _, response) = post_turn(server.port(), "combo/invalid").await;
    assert_eq!(bad, StatusCode::BAD_REQUEST);
    assert!(!response.to_string().contains('界'));
    assert_eq!(skipped.load(Ordering::SeqCst), 0);
    assert_eq!(valid.load(Ordering::SeqCst), 0);
    assert_eq!(
        post_turn(server.port(), "combo-fast").await.0,
        StatusCode::OK
    );
    assert_eq!(skipped.load(Ordering::SeqCst), 0);
    assert_eq!(valid.load(Ordering::SeqCst), 1);
    server.shutdown().await;
}

#[tokio::test]
async fn x1_failed_combo_target_is_skipped_on_the_next_turn_and_retried_after_expiry() {
    let home = TestHome::new("w2b_x1");
    let p1_hits = Arc::new(AtomicUsize::new(0));
    let p2_hits = Arc::new(AtomicUsize::new(0));
    // p1 fails once with Retry-After: 1, then recovers.
    let p1 = upstream(Arc::clone(&p1_hits), 1, Some("1")).await;
    let p2 = upstream(Arc::clone(&p2_hits), 0, None).await;
    let server = spawn_host(&home, make_host_config(p1, p2)).await;

    let (st, _, _) = post_turn(server.port(), "combo-fast").await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        (
            p1_hits.load(Ordering::SeqCst),
            p2_hits.load(Ordering::SeqCst)
        ),
        (1, 1)
    );

    // Next turn: p1 is cooling, so the turn starts on p2 without touching p1.
    let (st, _, _) = post_turn(server.port(), "combo-fast").await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        (
            p1_hits.load(Ordering::SeqCst),
            p2_hits.load(Ordering::SeqCst)
        ),
        (1, 2)
    );

    // The alias and the canonical selector share one cooldown.
    let (st, _, _) = post_turn(server.port(), "combo/fast").await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        (
            p1_hits.load(Ordering::SeqCst),
            p2_hits.load(Ordering::SeqCst)
        ),
        (1, 3)
    );

    // After Retry-After expires p1 is offered again and, now healthy, serves the turn.
    tokio::time::sleep(Duration::from_millis(1_200)).await;
    let (st, _, _) = post_turn(server.port(), "combo-fast").await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(
        (
            p1_hits.load(Ordering::SeqCst),
            p2_hits.load(Ordering::SeqCst)
        ),
        (2, 3)
    );
    server.shutdown().await;
}

#[tokio::test]
async fn x1_all_targets_cooling_refuses_without_sending_and_direct_routes_are_unaffected() {
    let home = TestHome::new("w2b_x1_all");
    let p1_hits = Arc::new(AtomicUsize::new(0));
    let p2_hits = Arc::new(AtomicUsize::new(0));
    let p1 = upstream(Arc::clone(&p1_hits), usize::MAX, None).await;
    let p2 = upstream(Arc::clone(&p2_hits), usize::MAX, None).await;
    let server = spawn_host(&home, make_host_config(p1, p2)).await;

    let (st, _, _) = post_turn(server.port(), "combo-fast").await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        (
            p1_hits.load(Ordering::SeqCst),
            p2_hits.load(Ordering::SeqCst)
        ),
        (1, 1)
    );

    // Both targets now cool for the 60 s default: refused locally with the earliest recovery.
    let (st, headers, body) = post_turn(server.port(), "combo-fast").await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body["error"]["code"], "combo_unavailable");
    assert_eq!(body["error"]["type"], "server_error");
    let retry: u64 = headers[RETRY_AFTER].to_str().unwrap().parse().unwrap();
    assert!((55..=60).contains(&retry), "Retry-After {retry}");
    // `comboUnavailable`: exclusion reasons, retry advice and the `combo` diagnostics.
    // The advice is built from the same Retry-After: a slow run that leaves 58 s reads "~58s".
    let advice = if retry < 60 {
        format!("{retry}s")
    } else {
        "1m".to_owned()
    };
    assert_eq!(
        body["error"]["message"],
        format!(
            "No available targets for combo (2 targets; target 1 (p1): cooldown; target 2 (p2): cooldown) (retry in ~{advice})"
        )
    );
    assert_eq!(
        body["error"]["combo"],
        json!({ "cause": "transient", "targets": 2, "attempted": 0, "causes": { "transient": 2 } })
    );
    // The refusal carries the same request id header as every other turn, and its
    // zero-attempt row is logged with no spend.
    let request_id = headers["x-opencodex-request-id"]
        .to_str()
        .unwrap()
        .to_owned();
    assert!(!headers.contains_key("x-request-id"));
    let logs = get_admin_json(server.port(), "/api/logs").await;
    let row = logs["logs"]
        .as_array()
        .unwrap()
        .iter()
        .find(|row| row["requestId"] == request_id.as_str())
        .cloned()
        .expect("refusal row logged");
    assert_eq!(row["status"], 503);
    assert_eq!(row["attempts"], json!([]), "{row}");
    assert_eq!(row["closeReason"], "non_stream", "{row}");
    assert!(row.get("spend").is_none(), "{row}");
    assert_eq!(
        (
            p1_hits.load(Ordering::SeqCst),
            p2_hits.load(Ordering::SeqCst)
        ),
        (1, 1)
    );

    // A direct provider route is not a combo and still reaches the upstream.
    let (st, _, _) = post_turn(server.port(), "p1/m1").await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(p1_hits.load(Ordering::SeqCst), 2);
    let before = server.state.snapshot_logs().0;
    server.state.start_draining();
    let response = ocx_host::turn::handle_post_responses(
        Arc::clone(&server.state),
        Bytes::from_static(br#"{"model":"combo-fast"}"#),
    )
    .await;
    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert!(!response.headers().contains_key(RETRY_AFTER));
    assert_eq!(server.state.snapshot_logs().0, before);
    server.shutdown().await;
}
