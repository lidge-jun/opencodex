#![forbid(unsafe_code)]

use std::fs;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicUsize, Ordering};
use std::time::Duration;

use http_body_util::BodyExt;
use hyper::header::{CACHE_CONTROL, CONTENT_TYPE, HeaderMap, HeaderValue, RETRY_AFTER};
use hyper::{Method, Response, StatusCode};
use ocx_host::auth::principal::ManagementPrincipal;
use ocx_host::management::RespBody;
use ocx_host::mgmt_routes_b2::events::{AccountEventsHub, MAX_SELECTION_STREAMS};
use ocx_host::mgmt_routes_b2::lifecycle::{
    ClientConnectionRole, CodexRestartResult, ServiceRespawnRisk, SharedTeardownStatus,
    UpdateCheckSnapshot, UpdateRunOutcome,
};
use ocx_host::mgmt_routes_b2::{Batch2Context, Batch2Request, dispatch};
use serde_json::{Value, json};

fn fresh_temp_dir(tag: &str) -> PathBuf {
    static SEQ: AtomicUsize = AtomicUsize::new(1);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("ocx-w6c-31-32-{tag}-{}-{n}", std::process::id()));
    let _ = fs::remove_dir_all(&dir);
    fs::create_dir_all(&dir).expect("create temp dir");
    dir
}

async fn read_json(resp: Response<RespBody>) -> (StatusCode, Value) {
    let status = resp.status();
    let bytes = resp.into_body().collect().await.expect("body").to_bytes();
    let val: Value = serde_json::from_slice(&bytes).expect("valid json");
    (status, val)
}

fn call_b2(
    ctx: &Batch2Context,
    method: Method,
    path: &str,
    query: Option<&str>,
    body: Value,
    principal: ManagementPrincipal,
) -> Response<RespBody> {
    let raw = if body.is_null() && method == Method::GET {
        Vec::new()
    } else {
        serde_json::to_vec(&body).unwrap()
    };
    let headers = HeaderMap::new();
    let req = Batch2Request {
        method: &method,
        path,
        query,
        headers: &headers,
        body: &raw,
        principal,
        session_validator: None,
    };
    dispatch(ctx, &req).unwrap()
}

#[tokio::test]
async fn p13_31_lifecycle_roles_reply_before_shutdown_worker_and_update() {
    let home = fresh_temp_dir("p13-31");
    let mut ctx = Batch2Context::new(home.clone());
    ctx.lifecycle.pid = 4242;
    ctx.lifecycle.port = 8787;

    let shutdown_code = Arc::new(AtomicI32::new(-1));
    let shutdown_code_clone = Arc::clone(&shutdown_code);
    ctx.lifecycle.schedule_shutdown = Arc::new(move |code| {
        shutdown_code_clone.store(code, Ordering::SeqCst);
    });

    // 1. GET /api/stop
    let resp = call_b2(
        &ctx,
        Method::GET,
        "/api/stop",
        None,
        Value::Null,
        ManagementPrincipal::AdminToken,
    );
    assert_eq!(resp.headers().get(CACHE_CONTROL).unwrap(), "no-store");
    let (st, v) = read_json(resp).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["schema"], "ocx-stop-capabilities/1");
    assert_eq!(v["pid"], 4242);

    // 2. POST /api/stop desktop supervised refusal for GUI session
    ctx.lifecycle.desktop_supervised = true;
    let (st, v) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/stop",
        None,
        json!({}),
        ManagementPrincipal::GuiSession,
    ))
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(v["code"], "desktop_supervised");
    assert_eq!(shutdown_code.load(Ordering::SeqCst), -1);

    // Service self-unload refusal
    ctx.lifecycle.desktop_supervised = false;
    ctx.lifecycle.respawn_risk = ServiceRespawnRisk::SelfUnload;
    let (st, v) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/stop",
        None,
        json!({}),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(v["code"], "self_unload_service");

    // Receipt-verified deferral succeeds with exit code 0
    ctx.lifecycle.owns_receipt = Arc::new(|nonce| nonce == Some("nonce-123"));
    let (st, v) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/stop",
        Some("deferSharedTeardown=1&teardownNonce=nonce-123"),
        json!({}),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["sharedTeardown"], "deferred");
    assert_eq!(shutdown_code.load(Ordering::SeqCst), 0);

    // Failed teardown schedules exit code 1 (never 0)
    ctx.lifecycle.respawn_risk = ServiceRespawnRisk::None;
    ctx.lifecycle.perform_teardown = Arc::new(|| SharedTeardownStatus::Performed {
        success: false,
        message: "restore failed".to_owned(),
    });
    let (st, v) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/stop",
        None,
        json!({}),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["success"], false);
    assert_eq!(shutdown_code.load(Ordering::SeqCst), 1);

    // Connected non-link client role preserves routing
    ctx.lifecycle.connection_role = ClientConnectionRole::ConnectedNonLink;
    let (st, v) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/stop",
        None,
        json!({}),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["sharedTeardown"], "not-owned");

    // 3. POST /api/system/restart PID guard (exact header name + strict grammar) + role exit code + 202
    let mut bad_pid_hdr = HeaderMap::new();
    bad_pid_hdr.insert(
        "x-opencodex-restart-expected-pid",
        HeaderValue::from_static("9999"),
    );
    let req = Batch2Request {
        method: &Method::POST,
        path: "/api/system/restart",
        query: None,
        headers: &bad_pid_hdr,
        body: b"{}",
        principal: ManagementPrincipal::AdminToken,
        session_validator: None,
    };
    let (st, _) = read_json(dispatch(&ctx, &req).unwrap()).await;
    assert_eq!(st, StatusCode::CONFLICT);

    let mut leading_zero_hdr = HeaderMap::new();
    leading_zero_hdr.insert(
        "x-opencodex-restart-expected-pid",
        HeaderValue::from_static("04242"),
    );
    let req_lz = Batch2Request {
        method: &Method::POST,
        path: "/api/system/restart",
        query: None,
        headers: &leading_zero_hdr,
        body: b"{}",
        principal: ManagementPrincipal::AdminToken,
        session_validator: None,
    };
    let (st, _) = read_json(dispatch(&ctx, &req_lz).unwrap()).await;
    assert_eq!(st, StatusCode::BAD_REQUEST);

    let (st, _) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/system/restart",
        None,
        json!({"drainGraceMs": 5000}),
        ManagementPrincipal::SystemRestartCapability,
    ))
    .await;
    assert_eq!(st, StatusCode::FORBIDDEN);

    ctx.lifecycle.desktop_supervised = true;
    let restart_exit = Arc::new(AtomicI32::new(-1));
    let re_clone = Arc::clone(&restart_exit);
    ctx.lifecycle.schedule_restart = Arc::new(move |plan| {
        re_clone.store(plan.exit_code, Ordering::SeqCst);
    });
    let (st, v) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/system/restart",
        None,
        json!({"drainGraceMs": 5000}),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::ACCEPTED);
    assert_eq!(v["drainTimeoutMs"], 5000);
    assert_eq!(v["alreadyDraining"], false);
    assert_eq!(
        restart_exit.load(Ordering::SeqCst),
        ocx_host::mgmt_routes_b2::lifecycle::DESKTOP_RESTART_EXIT_CODE
    );

    // 4. POST /api/system/codex-restart delegates via NDJSON worker contract
    let worker_saw_op = Arc::new(AtomicBool::new(false));
    let saw_clone = Arc::clone(&worker_saw_op);
    ctx.lifecycle.codex_restart_worker = Some(Arc::new(move |wreq| {
        if wreq.version == 1
            && wreq.op == "codex-app.restart"
            && wreq.params.mode == "full"
            && wreq.params.port == Some(8787)
        {
            saw_clone.store(true, Ordering::SeqCst);
        }
        Ok(CodexRestartResult {
            success: true,
            state_before: "stale".to_owned(),
            synced: true,
            requested: vec![7001],
            stopped: vec![7001],
            surviving: vec![],
            failed: vec![],
            code: "stopped".to_owned(),
        })
    }));
    let (st, v) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/system/codex-restart",
        None,
        json!({}),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(worker_saw_op.load(Ordering::SeqCst));
    assert_eq!(v["code"], "stopped");

    // 5. POST /api/update/run unsupervised 409 + accepted job
    ctx.lifecycle.update_check = Some(Arc::new(|_| {
        Ok(UpdateCheckSnapshot {
            can_update: true,
            unsupervised_refusal: Some("unsupervised process".to_owned()),
        })
    }));
    ctx.lifecycle.update_start = Some(Arc::new(|ch, restart| {
        UpdateRunOutcome::Started(json!({ "id": "job-1", "channel": ch, "restart": restart }))
    }));
    let (st, v) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/update/run",
        None,
        json!({"tag":"preview","restart":true}),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::CONFLICT);
    assert_eq!(v["code"], "update_restart_unsupervised");

    ctx.lifecycle.update_check = Some(Arc::new(|_| {
        Ok(UpdateCheckSnapshot {
            can_update: true,
            unsupervised_refusal: None,
        })
    }));
    let (st, v) = read_json(call_b2(
        &ctx,
        Method::POST,
        "/api/update/run",
        None,
        json!({"tag":"preview","restart":false}),
        ManagementPrincipal::AdminToken,
    ))
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(v["ok"], true);
    assert_eq!(v["job"]["channel"], "preview");

    let _ = fs::remove_dir_all(&home);
}

#[tokio::test]
async fn p13_32_sse_cap_64_heartbeat_immediate_revocation_and_slow_reader_drop_16() {
    let hub = Arc::new(AccountEventsHub::with_heartbeat(Duration::from_millis(60)));
    let ok_auth = Arc::new(|| true);

    // 1. Admit 64 streams; 65th gets 429 + Retry-After: 15
    let mut active = Vec::with_capacity(MAX_SELECTION_STREAMS);
    for _ in 0..MAX_SELECTION_STREAMS {
        let resp = hub.subscribe(ok_auth.clone());
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(
            resp.headers().get(CONTENT_TYPE).unwrap(),
            "text/event-stream; charset=utf-8"
        );
        active.push(resp);
    }
    assert_eq!(hub.subscriber_count(), MAX_SELECTION_STREAMS);

    let overflow = hub.subscribe(ok_auth.clone());
    assert_eq!(overflow.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(overflow.headers().get(RETRY_AFTER).unwrap(), "15");

    active.clear();
    assert_eq!(hub.subscriber_count(), 0);

    // 2. Ready event + broadcast event + keepalive heartbeat
    let mut stream = hub.subscribe(ok_auth.clone()).into_body();
    let ready = stream.frame().await.unwrap().unwrap().into_data().unwrap();
    assert!(String::from_utf8_lossy(&ready).starts_with("event: ready\n"));

    hub.publish_selection(&json!({"provider":"openai","accountId":"acct-1"}));
    let evt = stream.frame().await.unwrap().unwrap().into_data().unwrap();
    let evt_txt = String::from_utf8_lossy(&evt);
    assert!(evt_txt.contains("event: account-selection\n"));
    assert!(evt_txt.contains("acct-1"));

    let hb = tokio::time::timeout(Duration::from_millis(300), stream.frame())
        .await
        .expect("heartbeat arrived")
        .unwrap()
        .unwrap()
        .into_data()
        .unwrap();
    assert_eq!(&hb[..], b": heartbeat\n\n");
    drop(stream);

    // 3. Session revocation closes stream BEFORE next 15s heartbeat without draining queued frames
    let slow_hb_hub = Arc::new(AccountEventsHub::with_heartbeat(Duration::from_secs(15)));
    let valid = Arc::new(AtomicBool::new(true));
    let valid_check = Arc::clone(&valid);
    let mut rev_stream = slow_hb_hub
        .subscribe(Arc::new(move || valid_check.load(Ordering::Acquire)))
        .into_body();
    let _ = rev_stream.frame().await.unwrap().unwrap();

    slow_hb_hub.publish_selection(&json!({"secret":"must-not-drain"}));
    valid.store(false, Ordering::Release);
    slow_hb_hub.notify_session_revoked();
    let next = tokio::time::timeout(Duration::from_millis(200), rev_stream.frame())
        .await
        .expect("revoked stream closed well before 15s heartbeat");
    assert!(matches!(next, None | Some(Err(_))));

    // 4. Slow reader dropped when queue depth exceeds 16
    let mut slow_reader = slow_hb_hub.subscribe(ok_auth.clone()).into_body();
    assert_eq!(slow_hb_hub.subscriber_count(), 1);
    for i in 0..16 {
        slow_hb_hub.publish_selection(&json!({"seq": i}));
    }
    assert_eq!(slow_hb_hub.subscriber_count(), 0);
    let closed = tokio::time::timeout(Duration::from_millis(200), slow_reader.frame())
        .await
        .expect("evicted slow reader terminates immediately");
    assert!(closed.is_none());
}
