#![forbid(unsafe_code)]

#[path = "ws_support/mod.rs"]
mod ws_support;

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use ocx_host::ws::codec::{
    FrameLimits, Role, WsCodecError, WsMessage, WsStream, build_client_upgrade_request,
    generate_ws_key, read_http_head,
};
use ocx_host::ws::handshake::read_http_head_with_timeout;
use ocx_host::ws::server::{
    AuthVerifier, HEADER_RESPONSES_LITE, HEADER_TURN_METADATA, HEADER_TURN_STATE,
    MAX_TRACKED_CODEX_WEBSOCKETS, MAX_WS_FRAME_BYTES, MAX_WS_WRITE_BUFFER_BYTES,
    METADATA_RESPONSES_LITE_KEY, WsConnectionConfig, WsRegistry, accept_inbound_websocket,
    build_turn_forward_headers, evaluate_upgrade_preflight,
};
use ocx_host::ws::upstream_pool::{
    AcquireResult, ExchangeError, ExchangeOutcome, FallbackReason, MAX_UPSTREAM_IDLE_REUSE_SOCKETS,
    MAX_UPSTREAM_TRACKED_SOCKETS, ManualClock, UPSTREAM_CHUNK_CAP_BYTES, UPSTREAM_IDLE_TTL,
    UPSTREAM_MAX_LIFETIME, UPSTREAM_PING_CADENCE, UPSTREAM_WRITE_QUEUE_CAP_BYTES,
    UpstreamPoolConfig, UpstreamWsPool, execute_with_http_fallback,
};
use serde_json::{Value, json};
use tokio::io::{AsyncWriteExt, duplex};
use tokio::task::JoinSet;
use ws_support::{
    MapAuthVerifier, TurnDriver, accept_upstream_101, client_upgrade, dial_duplex,
    dial_partial_fail, pool_key, preflight_cfg, read_json, send_json, spawn_session, ws_req,
};

#[test]
fn upgrade_preflight_enforces_exact_order() {
    let auth = MapAuthVerifier::new();
    let key = generate_ws_key().unwrap();
    let disabled = preflight_cfg(false, 1);
    let bad = ws_req("evil.example:8080", "https://evil.example", None, &key);

    let draining = WsRegistry::new(0);
    draining.begin_graceful_shutdown();
    let r = evaluate_upgrade_preflight(&bad, &disabled, &draining, auth.as_ref()).unwrap_err();
    assert_eq!(
        (r.status, r.code, r.retry_after),
        (503, "server_restarting", Some("5"))
    );

    let zero_reg = WsRegistry::new(0);
    let r = evaluate_upgrade_preflight(&bad, &disabled, &zero_reg, auth.as_ref()).unwrap_err();
    assert_eq!((r.status, r.code), (401, "invalid_api_key"));

    let forbid = ws_req(
        "evil.example:8080",
        "https://evil.example",
        Some("sk-forbid"),
        &key,
    );
    let r = evaluate_upgrade_preflight(&forbid, &disabled, &zero_reg, auth.as_ref()).unwrap_err();
    assert_eq!((r.status, r.code), (403, "forbidden"));

    let bad_origin = ws_req(
        "127.0.0.1:8080",
        "https://attacker.example",
        Some("sk-live"),
        &key,
    );
    let r =
        evaluate_upgrade_preflight(&bad_origin, &disabled, &zero_reg, auth.as_ref()).unwrap_err();
    assert_eq!((r.status, r.code), (403, "origin_rejected"));

    let valid = ws_req(
        "127.0.0.1:8080",
        "http://127.0.0.1:8080",
        Some("sk-live"),
        &key,
    );
    let r = evaluate_upgrade_preflight(&valid, &disabled, &zero_reg, auth.as_ref()).unwrap_err();
    assert_eq!((r.status, r.code), (426, "upgrade_required"));

    let enabled = preflight_cfg(true, 1);
    let r = evaluate_upgrade_preflight(&valid, &enabled, &zero_reg, auth.as_ref()).unwrap_err();
    assert_eq!(
        (r.status, r.code, r.retry_after),
        (503, "server_busy", Some("1"))
    );

    let open = WsRegistry::new(MAX_TRACKED_CODEX_WEBSOCKETS);
    let admitted = evaluate_upgrade_preflight(&valid, &enabled, &open, auth.as_ref()).unwrap();
    assert_eq!(open.active_count(), 1);
    // Stricter cfg.max_sockets (1) caps admissions below WsRegistry capacity (128).
    let capped = evaluate_upgrade_preflight(&valid, &enabled, &open, auth.as_ref()).unwrap_err();
    assert_eq!((capped.status, capped.code), (503, "server_busy"));
    admitted.lease.release();
    assert_eq!(open.active_count(), 0);
}

#[test]
fn per_turn_headers_strip_previous_turn_state_and_reject_crlf() {
    let mut base = BTreeMap::new();
    base.insert(HEADER_TURN_STATE.to_owned(), "state-1".to_owned());
    base.insert(
        HEADER_TURN_METADATA.to_owned(),
        r#"{"turn_id":"t1"}"#.to_owned(),
    );
    base.insert(HEADER_RESPONSES_LITE.to_owned(), "true".to_owned());

    let f1 = json!({"model": "gpt-5.4"}).as_object().unwrap().clone();
    let h1 = build_turn_forward_headers(&base, &f1, false, None).unwrap();
    assert_eq!(
        h1.get(HEADER_TURN_STATE).map(String::as_str),
        Some("state-1")
    );

    let f2 = json!({"model": "gpt-5.4-mini"})
        .as_object()
        .unwrap()
        .clone();
    let h2 = build_turn_forward_headers(&base, &f2, true, Some("gpt-5.4")).unwrap();
    assert!(!h2.contains_key(HEADER_TURN_STATE));
    assert!(!h2.contains_key(HEADER_TURN_METADATA));
    assert!(!h2.contains_key(HEADER_RESPONSES_LITE));

    let f3 = json!({
        "model": "gpt-5.4-mini",
        "client_metadata": { HEADER_TURN_STATE: "state-3", METADATA_RESPONSES_LITE_KEY: "false" }
    })
    .as_object()
    .unwrap()
    .clone();
    let h3 = build_turn_forward_headers(&base, &f3, true, Some("gpt-5.4-mini")).unwrap();
    assert_eq!(
        h3.get(HEADER_TURN_STATE).map(String::as_str),
        Some("state-3")
    );
    assert_eq!(
        h3.get(HEADER_RESPONSES_LITE).map(String::as_str),
        Some("false")
    );

    let bad = json!({"client_metadata": { HEADER_TURN_STATE: "bad\r\nX-Evil: 1" }})
        .as_object()
        .unwrap()
        .clone();
    assert!(build_turn_forward_headers(&base, &bad, true, None).is_err());
}

#[tokio::test]
async fn two_turn_interleaving_drops_superseded_frames_and_supports_prewarm() {
    let auth = MapAuthVerifier::new();
    let registry = WsRegistry::new(16);
    let handler = TurnDriver::new();
    let (client_io, server_io) = duplex(128 * 1024);
    let mut tasks = JoinSet::new();
    spawn_session(
        &mut tasks,
        server_io,
        preflight_cfg(true, 16),
        WsConnectionConfig::default(),
        Arc::clone(&registry),
        auth,
        Arc::clone(&handler),
    );

    let mut client = client_upgrade(
        client_io,
        &[
            ("x-opencodex-api-key", "sk-live"),
            (HEADER_TURN_STATE, "t1"),
        ],
    )
    .await
    .unwrap();

    client.send_text("{{{not-json").await.unwrap();
    send_json(
        &mut client,
        json!({"type":"response.create","model":"gpt-5.4"}),
    )
    .await;
    assert_eq!(read_json(&mut client).await["turn"], 1);
    handler.turn1_started.notified().await;

    send_json(
        &mut client,
        json!({"type":"response.create","model":"gpt-5.4"}),
    )
    .await;
    for _ in 0..2 {
        let v = read_json(&mut client).await;
        assert_ne!(v.get("late").and_then(Value::as_bool), Some(true));
        assert_eq!(v["turn"], 2);
    }
    assert!(handler.turn1_cancelled.load(Ordering::Acquire));
    {
        let seen = handler.headers.lock().unwrap();
        assert_eq!(
            seen[0].get(HEADER_TURN_STATE).map(String::as_str),
            Some("t1")
        );
        assert!(!seen[1].contains_key(HEADER_TURN_STATE));
    }

    let before = handler.calls.load(Ordering::Acquire);
    send_json(
        &mut client,
        json!({"type":"response.create","model":"gpt-5.4","generate":false}),
    )
    .await;
    assert_eq!(read_json(&mut client).await["type"], "response.created");
    assert_eq!(read_json(&mut client).await["type"], "response.completed");
    assert_eq!(handler.calls.load(Ordering::Acquire), before);

    client.send_close(1000, "done").await.unwrap();
    let metrics = tasks.join_next().await.unwrap().unwrap();
    assert_eq!(metrics.unparseable_frames_ignored, 1);
    assert!(metrics.superseded_frames_dropped >= 1);
}

#[tokio::test]
async fn revoked_key_refuses_new_turn_while_inflight_turn_finishes_cleanly() {
    let auth = MapAuthVerifier::new();
    let registry = WsRegistry::new(16);
    let handler = TurnDriver::new();
    let (client_io, server_io) = duplex(128 * 1024);
    let mut tasks = JoinSet::new();
    spawn_session(
        &mut tasks,
        server_io,
        preflight_cfg(true, 16),
        WsConnectionConfig::default(),
        Arc::clone(&registry),
        auth.clone(),
        Arc::clone(&handler),
    );

    let mut client = client_upgrade(client_io, &[("x-opencodex-api-key", "sk-live")])
        .await
        .unwrap();
    send_json(
        &mut client,
        json!({"type":"response.create","model":"gpt-5.4"}),
    )
    .await;
    let _ = read_json(&mut client).await;
    handler.turn1_started.notified().await;

    auth.revoke("principal-1");
    send_json(&mut client, json!({"type":"response.processed"})).await;
    send_json(
        &mut client,
        json!({"type":"response.create","model":"gpt-5.4"}),
    )
    .await;
    let err = read_json(&mut client).await;
    assert_eq!(
        (err["status"].as_u64(), err["error"]["code"].as_str()),
        (Some(401), Some("invalid_api_key"))
    );
    assert!(!handler.turn1_cancelled.load(Ordering::Acquire));

    handler.turn1_release.notify_one();
    let mut completed = false;
    for _ in 0..2 {
        let v = read_json(&mut client).await;
        if v["type"] == "response.completed" && v["turn"] == 1 {
            completed = true;
        }
    }
    assert!(completed);
    assert_eq!(handler.calls.load(Ordering::Acquire), 1);

    client.send_close(1000, "done").await.unwrap();
    let metrics = tasks.join_next().await.unwrap().unwrap();
    assert_eq!(metrics.revoked_frames_rejected, 1);
}

#[tokio::test]
async fn enforces_50mib_8mib_caps_container_budget_and_graceful_shutdown() {
    assert_eq!(MAX_WS_FRAME_BYTES, 50 * 1024 * 1024);
    assert_eq!(MAX_WS_WRITE_BUFFER_BYTES, 8 * 1024 * 1024);

    let (io_a, _io_b) = duplex(1024);
    let mut ws = WsStream::new(io_a, Role::Server, FrameLimits::default(), Vec::new());
    let chunk = "a".repeat(4 * 1024 * 1024 - 64);
    ws.queue_text(&chunk).unwrap();
    ws.queue_text(&chunk).unwrap();
    assert!(matches!(
        ws.queue_text(&"x".repeat(256)),
        Err(WsCodecError::WriteBufferExceeded { .. })
    ));

    let auth = MapAuthVerifier::new();
    let registry = WsRegistry::new(8);
    let (c_dis, s_dis) = duplex(16 * 1024);
    let mut tasks = JoinSet::new();
    let dis_cfg = preflight_cfg(false, 8);
    let auth_dis: Arc<dyn AuthVerifier> = auth.clone();
    let (srv_res, cli_res) = tokio::join!(
        accept_inbound_websocket(
            s_dis,
            &dis_cfg,
            WsConnectionConfig::default(),
            Arc::clone(&registry),
            auth_dis,
        ),
        client_upgrade(c_dis, &[("x-opencodex-api-key", "sk-live")])
    );
    assert!(srv_res.unwrap().is_none());
    assert!(matches!(
        cli_res,
        Err(WsCodecError::HandshakeRejected { status: 426, .. })
    ));

    let preflight = preflight_cfg(true, 8);
    let handler = TurnDriver::new();
    let small_cfg = WsConnectionConfig {
        max_frame_bytes: 256,
        max_write_buffer_bytes: MAX_WS_WRITE_BUFFER_BYTES,
        max_json_containers: 4,
        handshake_timeout: Duration::from_secs(2),
        shutdown_close_wait: Duration::from_millis(200),
    };
    let (c1, s1) = duplex(64 * 1024);
    spawn_session(
        &mut tasks,
        s1,
        preflight.clone(),
        small_cfg,
        Arc::clone(&registry),
        auth.clone(),
        Arc::clone(&handler),
    );
    let mut client = client_upgrade(c1, &[("x-opencodex-api-key", "sk-live")])
        .await
        .unwrap();

    client.send_text("[[[[[]]]]]").await.unwrap();
    let c_err = read_json(&mut client).await;
    assert_eq!(
        (c_err["status"].as_u64(), c_err["error"]["code"].as_str()),
        (Some(413), Some("inbound_body_too_large"))
    );

    client.send_text(&"x".repeat(300)).await.unwrap();
    assert_eq!(read_json(&mut client).await["status"], 413);
    assert!(matches!(
        client.read_message().await.unwrap(),
        Some(WsMessage::Close(Some(cf))) if cf.code == 1009
    ));
    let _ = tasks.join_next().await;

    let (c2, s2) = duplex(64 * 1024);
    spawn_session(
        &mut tasks,
        s2,
        preflight,
        WsConnectionConfig::default(),
        Arc::clone(&registry),
        auth,
        handler,
    );
    let mut client2 = client_upgrade(c2, &[("x-opencodex-api-key", "sk-live")])
        .await
        .unwrap();
    assert_eq!(registry.active_count(), 1);

    let (report, _) = tokio::join!(registry.drain_until_closed(Duration::from_secs(1)), async {
        assert!(matches!(
            client2.read_message().await.unwrap(),
            Some(WsMessage::Close(Some(cf))) if cf.code == 1001
        ));
        client2.send_close(1001, "ack").await.unwrap();
    });
    assert_eq!(report.sockets_notified, 1);
    assert!(report.close_frames_sent >= 1);
    assert!(report.close_acks_received >= 1);
    assert_eq!(report.remaining_active, 0);
    let _ = tasks.join_next().await;
}

#[tokio::test]
async fn upstream_pool_enforces_reuse_idle_ttl_max_age_and_ping_cadence() {
    assert_eq!(MAX_UPSTREAM_TRACKED_SOCKETS, 128);
    assert_eq!(MAX_UPSTREAM_IDLE_REUSE_SOCKETS, 32);
    assert_eq!(UPSTREAM_IDLE_TTL, Duration::from_secs(30));
    assert_eq!(UPSTREAM_MAX_LIFETIME, Duration::from_secs(300));
    assert_eq!(UPSTREAM_PING_CADENCE, Duration::from_secs(15));
    assert_eq!(UPSTREAM_CHUNK_CAP_BYTES, 4 * 1024 * 1024);
    assert_eq!(UPSTREAM_WRITE_QUEUE_CAP_BYTES, 8 * 1024 * 1024);

    let clock = ManualClock::new();
    let cfg = UpstreamPoolConfig {
        max_tracked_sockets: 4,
        max_idle_reuse_sockets: 2,
        ..UpstreamPoolConfig::default()
    };
    let pool = UpstreamWsPool::with_clock(cfg, clock.clone());
    let mut peers = JoinSet::new();

    let key_a = pool_key("a");
    let sock = dial_duplex(&pool, key_a.clone(), &mut peers).await;
    let first_id = sock.id;
    let mut peer_a = peers.join_next().await.unwrap().unwrap();
    assert!(pool.release(sock, true));

    clock.advance(Duration::from_secs(15));
    let ping_res = pool.ping_due_idle_sockets().await;
    assert_eq!((ping_res.pings_sent, ping_res.failed_evicted), (1, 0));
    assert!(matches!(
        peer_a.read_message().await.unwrap(),
        Some(WsMessage::Ping(_))
    ));

    clock.advance(Duration::from_secs(14));
    let AcquireResult::Reused(mut sock_reused) = pool.acquire(&key_a) else {
        panic!("expected reuse before 30s TTL");
    };
    assert_eq!(sock_reused.id, first_id);
    // Idle liveness ping must not taint the reused socket's 0-byte turn fallback proof.
    assert!(sock_reused.current_proof().can_fallback_to_http());
    let oversized_err = sock_reused
        .queue_request_frame(&"p".repeat(UPSTREAM_CHUNK_CAP_BYTES + 1), &cfg)
        .unwrap_err();
    assert!(
        execute_with_http_fallback(oversized_err, |r| async move {
            assert_eq!(r, FallbackReason::ChunkCapExceeded);
            Ok(())
        })
        .await
        .is_ok()
    );

    assert!(pool.release(*sock_reused, true));
    clock.advance(Duration::from_secs(20));
    let AcquireResult::Reused(sock_old) = pool.acquire(&key_a) else {
        panic!("expected reuse before max lifetime");
    };
    clock.advance(Duration::from_secs(260));
    assert!(!pool.release(*sock_old, true));
    assert_eq!(pool.snapshot().evicted_max_lifetime, 1);

    let sock_ttl = dial_duplex(&pool, key_a, &mut peers).await;
    let _p = peers.join_next().await.unwrap().unwrap();
    assert!(pool.release(sock_ttl, true));
    clock.advance(Duration::from_secs(30));
    assert_eq!(pool.sweep_expired(), 1);
    assert_eq!(pool.snapshot().evicted_idle_ttl, 1);

    let s1 = dial_duplex(&pool, pool_key("1"), &mut peers).await;
    let s2 = dial_duplex(&pool, pool_key("2"), &mut peers).await;
    let s3 = dial_duplex(&pool, pool_key("3"), &mut peers).await;
    while peers.join_next().await.is_some() {}
    assert!(pool.release(s1, true));
    assert!(pool.release(s2, true));
    assert!(pool.release(s3, true));
    assert_eq!(
        (pool.snapshot().idle, pool.snapshot().evicted_capacity),
        (2, 1)
    );
    pool.shutdown_all_idle();
}

#[tokio::test]
async fn http_fallback_allowed_only_on_zero_bytes_sent_never_after_write() {
    let cfg = UpstreamPoolConfig::default();
    let pool = UpstreamWsPool::with_clock(cfg, ManualClock::new());
    let key = pool_key("fb");
    let mut tasks = JoinSet::new();
    let mut peer_tasks = JoinSet::new();

    // 1. Handshake rejected (426) -> 0 turn bytes sent -> HTTP fallback ALLOWED.
    let (c_io, mut s_io) = duplex(16 * 1024);
    tasks.spawn(async move {
        let _ = read_http_head(&mut s_io).await;
        let _ = s_io
            .write_all(b"HTTP/1.1 426 Upgrade Required\r\nContent-Length: 0\r\n\r\n")
            .await;
    });
    let dial_res = dial_partial_fail(
        &pool,
        key.clone(),
        c_io,
        Arc::new(AtomicBool::new(false)),
        0,
    )
    .await;
    let called = Arc::new(AtomicBool::new(false));
    let c_flag = Arc::clone(&called);
    let _ = execute_with_http_fallback(dial_res, move |reason| async move {
        assert_eq!(reason, FallbackReason::HandshakeRejected(426));
        c_flag.store(true, Ordering::Release);
        Err("served-via-http".to_owned())
    })
    .await;
    assert!(called.load(Ordering::Acquire));
    let _ = tasks.join_next().await;

    // 2. 4 MiB chunk cap and 8 MiB write queue cap -> 0 bytes sent -> HTTP fallback ALLOWED.
    let (c_io, s_io) = duplex(64 * 1024);
    peer_tasks.spawn(accept_upstream_101(s_io));
    let ExchangeOutcome::Completed(mut sock) = dial_partial_fail(
        &pool,
        key.clone(),
        c_io,
        Arc::new(AtomicBool::new(false)),
        0,
    )
    .await
    else {
        panic!("expected 101");
    };
    let _peer = peer_tasks.join_next().await.unwrap().unwrap();
    let chunk_err = sock
        .send_request_frame(&"z".repeat(UPSTREAM_CHUNK_CAP_BYTES + 1), &cfg)
        .await
        .unwrap_err();
    assert!(
        execute_with_http_fallback(chunk_err, |r| async move {
            assert_eq!(r, FallbackReason::ChunkCapExceeded);
            Ok(())
        })
        .await
        .is_ok()
    );
    let chunk_4m = "q".repeat(4 * 1024 * 1024);
    sock.queue_request_frame(&chunk_4m, &cfg).unwrap();
    assert!(matches!(
        sock.queue_request_frame(&chunk_4m, &cfg).unwrap_err(),
        ExchangeOutcome::FallbackAllowed {
            reason: FallbackReason::WriteQueueCapExceeded,
            ..
        }
    ));
    drop(sock);

    // 3. Partial write sends 1 byte then resets -> HTTP fallback MUST BE REFUSED.
    let (c_io, s_io) = duplex(64 * 1024);
    peer_tasks.spawn(accept_upstream_101(s_io));
    let armed_one = Arc::new(AtomicBool::new(false));
    let ExchangeOutcome::Completed(mut sock_p) =
        dial_partial_fail(&pool, key, c_io, Arc::clone(&armed_one), 1).await
    else {
        panic!("expected 101");
    };
    let _peer2 = peer_tasks.join_next().await.unwrap().unwrap();
    armed_one.store(true, Ordering::Release);
    let partial_err = sock_p
        .send_request_frame(r#"{"type":"response.create","model":"gpt-5.4"}"#, &cfg)
        .await
        .unwrap_err();
    let double_send = Arc::new(AtomicBool::new(false));
    let ds = Arc::clone(&double_send);
    let res = execute_with_http_fallback(partial_err, move |_| async move {
        ds.store(true, Ordering::Release);
        Ok(())
    })
    .await;
    assert!(!double_send.load(Ordering::Acquire));
    assert!(matches!(
        res,
        Err(ExchangeError::NoFallbackAfterWireSend { bytes_sent: 1, .. })
    ));
    // Re-calling send_request_frame or read_response_message on a dirty post-write socket
    // must keep refusing HTTP fallback (never reset proof back to zero).
    assert!(matches!(
        sock_p
            .send_request_frame(r#"{"type":"response.create"}"#, &cfg)
            .await,
        Err(ExchangeOutcome::FailedNoFallback { .. })
    ));
    drop(_peer2);
    assert!(matches!(
        sock_p.read_response_message().await,
        ExchangeOutcome::Completed(None) | ExchangeOutcome::FailedNoFallback { .. }
    ));
}

#[tokio::test]
async fn cancel_safe_split_frame_reads_and_http_handshake_hardening() {
    // 1. Cancel-safety: deliver a masked client frame in 2 pieces across an interleaved
    //    select! cancellation to prove zero stream desynchronization.
    let (mut c_raw, s_raw) = duplex(16 * 1024);
    let mut server_ws = WsStream::new(s_raw, Role::Server, FrameLimits::default(), Vec::new());
    let payload = br#"{"type":"response.create","model":"gpt-5.4"}"#;
    let mask = [0x12u8, 0x34, 0x56, 0x78];
    let mut frame = vec![0x81, 0x80 | (payload.len() as u8)];
    frame.extend_from_slice(&mask);
    for (i, &b) in payload.iter().enumerate() {
        frame.push(b ^ mask[i & 3]);
    }
    c_raw.write_all(&frame[..10]).await.unwrap();
    c_raw.flush().await.unwrap();
    let (wake_tx, wake_rx) = tokio::sync::oneshot::channel::<()>();
    let _ = wake_tx.send(());
    tokio::select! {
        biased;
        _ = server_ws.read_message() => panic!("frame is incomplete"),
        _ = wake_rx => {}
    }
    c_raw.write_all(&frame[10..]).await.unwrap();
    c_raw.flush().await.unwrap();
    match server_ws.read_message().await.unwrap().unwrap() {
        WsMessage::Text(text) => assert_eq!(text.as_bytes(), payload),
        other => panic!("expected intact text frame, got {other:?}"),
    }

    // 2. HTTP upgrade smuggling & timeout hardening.
    let key = generate_ws_key().unwrap();
    assert!(
        build_client_upgrade_request(
            "/v1/responses",
            "127.0.0.1:8080",
            &key,
            &[("Content-Length".to_owned(), "0".to_owned())],
        )
        .is_err()
    );
    assert!(
        build_client_upgrade_request("/v1/responses", "127.0.0.1:8080", "bad\r\nkey", &[]).is_err()
    );
    let (mut w, mut r) = duplex(1024);
    w.write_all(b"GET /v1/responses HTTP/1.1\r\nHost : 127.0.0.1:8080\r\n\r\n")
        .await
        .unwrap();
    assert!(read_http_head(&mut r).await.is_err());

    let (_slow_w, mut slow_r) = duplex(1024);
    assert!(
        read_http_head_with_timeout(&mut slow_r, Duration::from_millis(20))
            .await
            .is_err()
    );
}
