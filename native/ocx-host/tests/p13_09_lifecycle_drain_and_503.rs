//! PRD P13-09: Lifecycle state flow, /readyz 503 before Ready & during Draining,
//! TS-matched shutdown budget, canonical U-09c exit-code parity, server task failure
//! exit code 1, and explicit HTTP 503 for the 257th concurrent connection.

mod common;

use std::fs;
use std::path::{Path, PathBuf};
use std::process::ExitCode;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use bytes::Bytes;
use http_body_util::{BodyExt, Full};
use hyper::header::{HOST, RETRY_AFTER};
use hyper::{Method, Request, StatusCode};
use hyper_util::rt::TokioIo;
use ocx_host::HostState;
use ocx_host::config::HostConfig;
use ocx_host::identity::RUNTIME_PORT_FILE;
use ocx_host::lifecycle::{
    DEFAULT_SHUTDOWN_TIMEOUT_MS, EXIT_CAPABILITY_MISSING, EXIT_CLI_USAGE, EXIT_CODEX_SHIM_REENTRY,
    EXIT_DESKTOP_RESTART, EXIT_ERROR, EXIT_EX_USAGE, EXIT_OK, EXIT_SECOND_SIGNAL_FORCE,
    EXIT_STOP_HISTORY_DEFERRED, EXIT_STOP_HISTORY_INCOMPLETE, EXIT_STOP_TEARDOWN_HANDED_OVER,
    EXIT_UPDATE_PACKAGE_ONLY, EXIT_WINDOWS_WRAPPER_STAY_OUT, LifecyclePhase,
    OPTIONAL_SHUTDOWN_GRACE_MS, PROXY_STOP_EXIT_GRACE_MS, ShutdownBudget, ShutdownSignal,
};
use ocx_host::listener::{MAX_CONCURRENT_CONNECTIONS, RunningServer, start_server_bound};
use ocx_host::state::RequestLogEntry;
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::net::TcpStream;
use tokio::sync::{Notify, mpsc, oneshot};

use common::{TestHome, make_host_config, send_http, spawn_host, start_raw_upstream, write_chunk};

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("workspace root")
        .to_path_buf()
}

fn eval_ts_lifecycle_contracts(bun: &Path) -> Value {
    let script = r#"
const stop = await import("./src/update/stop-contract.mjs");
const restart = await import("./src/lib/system-restart-contract.ts");
const svcPolicy = await import("./src/update/service-home-policy.mjs");
const winWrap = await import("./src/service/windows-wrapper-exit.ts");
const shim = await import("./src/codex/shim-templates.ts");
const budget = await import("./src/lib/shutdown-budget.ts");
const winBudget = await import("./src/service/windows-stop-budget.ts");
const baseInput = {
  managers: { scheduler: false, winsw: false, stray: false },
  enumerationReused: true,
  orphanDiscovery: false,
};
const defaultChildExit = winBudget
  .windowsStopWorstCase(baseInput)
  .rows.find((row) => row.step === "child-exit")?.ms;
const zeroChildExit = winBudget
  .windowsStopWorstCase({ ...baseInput, shutdownTimeoutMs: 0 })
  .rows.find((row) => row.step === "child-exit")?.ms;
console.log(JSON.stringify({
  stopHistoryIncomplete: stop.STOP_HISTORY_INCOMPLETE_EXIT_CODE,
  stopHistoryDeferred: stop.STOP_HISTORY_DEFERRED_EXIT_CODE,
  stopTeardownHandedOver: stop.STOP_TEARDOWN_HANDED_OVER_EXIT_CODE,
  desktopRestart: restart.DESKTOP_RESTART_EXIT_CODE,
  updatePackageOnly: svcPolicy.UPDATE_PACKAGE_ONLY_EXIT_CODE,
  windowsWrapperStayOut: winWrap.WINDOWS_WRAPPER_STAY_OUT_EXIT_CODE,
  codexShimReentry: shim.CODEX_SHIM_REENTRY_EXIT_CODE,
  proxyStopExitGraceMs: budget.PROXY_STOP_EXIT_GRACE_MS,
  optionalShutdownGraceMs: budget.OPTIONAL_SHUTDOWN_GRACE_MS,
  defaultShutdownTimeoutMs: defaultChildExit - zeroChildExit,
}));
"#;
    let output = common::process::command(bun)
        .current_dir(repo_root())
        .args(["-e", script])
        .output()
        .expect("execute bun to evaluate TS/MJS lifecycle contracts");
    assert!(
        output.status.success(),
        "bun contract evaluation failed: stderr={}",
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_slice(&output.stdout).expect("parse evaluated TS contract JSON")
}

#[test]
fn p13_09_cross_language_exit_codes_and_shutdown_budget_match_ts_contracts() {
    assert_eq!(EXIT_OK, 0);
    assert_eq!(EXIT_ERROR, 1);
    assert_eq!(EXIT_CLI_USAGE, 2);
    assert_eq!(EXIT_CAPABILITY_MISSING, 4);
    assert_eq!(EXIT_EX_USAGE, 64);
    assert_eq!(EXIT_SECOND_SIGNAL_FORCE, 130);

    let Some(bun) = common::find_bun() else {
        eprintln!("skipping cross-language TS contract evaluation: bun not found");
        return;
    };
    let ts = eval_ts_lifecycle_contracts(&bun);
    assert_eq!(
        u64::from(EXIT_STOP_HISTORY_INCOMPLETE),
        ts["stopHistoryIncomplete"].as_u64().unwrap()
    );
    assert_eq!(
        u64::from(EXIT_STOP_HISTORY_DEFERRED),
        ts["stopHistoryDeferred"].as_u64().unwrap()
    );
    assert_eq!(
        u64::from(EXIT_STOP_TEARDOWN_HANDED_OVER),
        ts["stopTeardownHandedOver"].as_u64().unwrap()
    );
    assert_eq!(
        u64::from(EXIT_DESKTOP_RESTART),
        ts["desktopRestart"].as_u64().unwrap()
    );
    assert_eq!(
        u64::from(EXIT_UPDATE_PACKAGE_ONLY),
        ts["updatePackageOnly"].as_u64().unwrap()
    );
    assert_eq!(
        u64::from(EXIT_WINDOWS_WRAPPER_STAY_OUT),
        ts["windowsWrapperStayOut"].as_u64().unwrap()
    );
    assert_eq!(
        u64::from(EXIT_CODEX_SHIM_REENTRY),
        ts["codexShimReentry"].as_u64().unwrap()
    );
    assert_eq!(
        PROXY_STOP_EXIT_GRACE_MS,
        ts["proxyStopExitGraceMs"].as_u64().unwrap()
    );
    assert_eq!(
        OPTIONAL_SHUTDOWN_GRACE_MS,
        ts["optionalShutdownGraceMs"].as_u64().unwrap()
    );
    assert_eq!(
        DEFAULT_SHUTDOWN_TIMEOUT_MS,
        ts["defaultShutdownTimeoutMs"].as_u64().unwrap()
    );
}

#[tokio::test]
async fn p13_09_lifecycle_flow_and_readyz_503_before_ready_and_during_draining() {
    let home = TestHome::new("p13_09_lifecycle");
    let state = HostState::new(
        HostConfig::default(),
        home.dir.clone(),
        "test-admin-token",
        0,
    );
    assert_eq!(state.lifecycle_phase(), LifecyclePhase::Starting);
    assert!(!state.is_ready());

    // Bind without marking Ready yet: transitions Starting -> LeaseHeld -> StateChecked -> Bound.
    let mut server = start_server_bound(Arc::clone(&state), "127.0.0.1", 0)
        .await
        .expect("start_server_bound");
    assert_eq!(state.lifecycle_phase(), LifecyclePhase::Bound);
    assert!(!state.is_ready());

    // Before Ready, /readyz MUST return 503 with Retry-After: 1 and status "pending".
    let (st, headers, body) = send_http(server.port(), Method::GET, "/readyz", None, None).await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(headers[RETRY_AFTER], "1");
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["status"],
        "pending"
    );

    // Bound -> Ready: /readyz flips to 200 "ready" without Retry-After.
    state.mark_ready().expect("Bound -> Ready");
    assert_eq!(state.lifecycle_phase(), LifecyclePhase::Ready);
    assert!(state.is_ready());
    let (st, headers, body) = send_http(server.port(), Method::GET, "/readyz", None, None).await;
    assert_eq!(st, StatusCode::OK);
    assert!(!headers.contains_key(RETRY_AFTER));
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["status"],
        "ready"
    );

    // Hold an in-flight turn so serve_loop stays in Draining while answering /readyz.
    let active_turn = state.try_enter_turn().expect("admit active turn");

    // Ready -> Draining: /readyz returns 503 "pending" with Retry-After: 1.
    server.begin_shutdown();
    assert_eq!(state.lifecycle_phase(), LifecyclePhase::Draining);
    let (st, headers, body) = send_http(server.port(), Method::GET, "/readyz", None, None).await;
    assert_eq!(st, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(headers[RETRY_AFTER], "1");
    assert_eq!(
        serde_json::from_slice::<Value>(&body).unwrap()["status"],
        "pending"
    );

    // Finish the active turn and complete shutdown -> Flushing -> Stopped.
    drop(active_turn);
    assert!(server.shutdown_checked().await);
    assert_eq!(state.lifecycle_phase(), LifecyclePhase::Stopped);
}

#[tokio::test]
async fn p13_09_shutdown_budget_honors_configured_timeout_instead_of_fixed_10s() {
    let home = TestHome::new("p13_09_budget");
    let entered = Arc::new(Notify::new());
    let entered_clone = Arc::clone(&entered);

    let p1 = start_raw_upstream(move |mut sock, _req| {
        let entered = Arc::clone(&entered_clone);
        async move {
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            let _ = sock.write_all(head.as_bytes()).await;
            let _ = write_chunk(
                &mut sock,
                b"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"slow\"}\n\n",
            )
            .await;
            entered.notify_one();
            // Linger much longer than both 250ms and 10s so drain deadline decides exit.
            tokio::time::sleep(Duration::from_secs(30)).await;
        }
    })
    .await;

    let mut cfg = make_host_config(p1, p1);
    cfg.shutdown_timeout_ms = Some(250);
    assert_eq!(
        ShutdownBudget::from_config(&cfg).drain_timeout,
        Duration::from_millis(250)
    );

    let server = spawn_host(&home, cfg).await;
    let port = server.port();
    let _in_flight = common::spawn_fixture(async move {
        let _ = send_http(
            port,
            Method::POST,
            "/v1/responses",
            None,
            Some(Bytes::from(
                json!({"model": "p1/m1", "stream": true, "input": "hang"}).to_string(),
            )),
        )
        .await;
    });
    tokio::time::timeout(Duration::from_secs(3), entered.notified())
        .await
        .expect("upstream entered");

    let started = Instant::now();
    server.shutdown().await;
    let elapsed = started.elapsed();
    assert!(
        elapsed >= Duration::from_millis(200) && elapsed < Duration::from_secs(3),
        "shutdown must honor configured 250ms budget (not fixed 10s), elapsed={elapsed:?}"
    );
}

#[tokio::test]
async fn p13_09_server_task_panic_and_unexpected_exit_return_exit_code_1_without_zombie() {
    // Case 1: Server task panics from Ready while main waits for OS signal.
    let home1 = TestHome::new("p13_09_task_panic");
    let state1 = HostState::new(HostConfig::default(), home1.dir.clone(), "tok", 10101);
    state1.acquire_home_lock().unwrap();
    state1
        .advance_lifecycle(LifecyclePhase::StateChecked)
        .unwrap();
    state1.publish_attestation_secret();
    state1.advance_lifecycle(LifecyclePhase::Bound).unwrap();
    state1.mark_ready().unwrap();
    assert!(state1.is_ready());
    assert!(home1.dir.join(RUNTIME_PORT_FILE).exists());

    let (tx1, _rx1) = oneshot::channel::<()>();
    let panic_task = common::spawn_fixture(async move {
        panic!("simulated serve_loop fatal failure");
        #[allow(unreachable_code)]
        true
    });
    let server1 = RunningServer::from_parts_for_test(
        "127.0.0.1:10101".parse().unwrap(),
        Arc::clone(&state1),
        tx1,
        panic_task,
    );
    let (_sig_tx1, sig_rx1) = mpsc::channel(4);
    let code1 = tokio::time::timeout(
        Duration::from_secs(2),
        server1.run_until_signals(sig_rx1, false, false),
    )
    .await
    .expect("must exit promptly on task panic without waiting for signal");
    assert_eq!(code1, ExitCode::from(EXIT_ERROR));
    assert_eq!(state1.lifecycle_phase(), LifecyclePhase::Stopped);
    assert!(!state1.is_ready());
    assert!(state1.is_draining());
    assert!(!state1.has_writer_lease());
    assert!(!home1.dir.join(RUNTIME_PORT_FILE).exists());

    // Case 2: Server task exits unexpectedly from Ready without a shutdown signal.
    let home2 = TestHome::new("p13_09_task_early_exit");
    let state2 = HostState::new(HostConfig::default(), home2.dir.clone(), "tok", 10102);
    state2.acquire_home_lock().unwrap();
    state2
        .advance_lifecycle(LifecyclePhase::StateChecked)
        .unwrap();
    state2.publish_attestation_secret();
    state2.advance_lifecycle(LifecyclePhase::Bound).unwrap();
    state2.mark_ready().unwrap();
    assert!(state2.is_ready());
    let (tx2, _rx2) = oneshot::channel::<()>();
    let early_task = common::spawn_fixture(async move { true });
    let server2 = RunningServer::from_parts_for_test(
        "127.0.0.1:10102".parse().unwrap(),
        Arc::clone(&state2),
        tx2,
        early_task,
    );
    let (_sig_tx2, sig_rx2) = mpsc::channel(4);
    let code2 = tokio::time::timeout(
        Duration::from_secs(2),
        server2.run_until_signals(sig_rx2, false, false),
    )
    .await
    .expect("must exit promptly on unexpected task exit");
    assert_eq!(code2, ExitCode::from(EXIT_ERROR));
    assert_eq!(state2.lifecycle_phase(), LifecyclePhase::Stopped);
    assert!(!state2.is_ready());
    assert!(state2.is_draining());
    assert!(!state2.has_writer_lease());
    assert!(!home2.dir.join(RUNTIME_PORT_FILE).exists());

    // Case 3: Dropping a Ready RunningServer without calling shutdown() transitions
    // Ready -> Draining -> Flushing -> Stopped and releases WriterLease cleanly.
    let home3 = TestHome::new("p13_09_drop_ready");
    let server3 = spawn_host(&home3, HostConfig::default()).await;
    let state3 = Arc::clone(&server3.state);
    assert_eq!(state3.lifecycle_phase(), LifecyclePhase::Ready);
    assert!(state3.is_ready());
    drop(server3);
    assert_eq!(state3.lifecycle_phase(), LifecyclePhase::Stopped);
    assert!(!state3.is_ready());
    assert!(state3.is_draining());
    assert!(!state3.has_writer_lease());
    assert!(!home3.dir.join(RUNTIME_PORT_FILE).exists());
}

#[tokio::test]
async fn p13_09_second_signal_during_drain_force_exits_130() {
    let home = TestHome::new("p13_09_second_signal");
    let cfg = HostConfig {
        shutdown_timeout_ms: Some(10_000),
        ..HostConfig::default()
    };
    let server = spawn_host(&home, cfg).await;
    let state = Arc::clone(&server.state);

    // Hold an in-flight turn so drain would wait 10s unless a second signal force-exits.
    let _active_turn = state.try_enter_turn().expect("admit active turn");
    let (sig_tx, sig_rx) = mpsc::channel(4);

    let sender_task = common::spawn_fixture(async move {
        sig_tx.send(ShutdownSignal::SigInt).await.unwrap();
        // Immediate duplicate (<500ms) must be ignored.
        tokio::time::sleep(Duration::from_millis(50)).await;
        sig_tx.send(ShutdownSignal::SigInt).await.unwrap();
        // Second signal >= 500ms later must force-exit 130.
        tokio::time::sleep(Duration::from_millis(550)).await;
        sig_tx.send(ShutdownSignal::SigInt).await.unwrap();
    });

    let started = Instant::now();
    let code = tokio::time::timeout(
        Duration::from_secs(3),
        server.run_until_signals(sig_rx, false, false),
    )
    .await
    .expect("second signal must force-exit well before 10s drain timeout");
    let elapsed = started.elapsed();
    let _ = sender_task.await;

    assert_eq!(code, ExitCode::from(EXIT_SECOND_SIGNAL_FORCE));
    assert!(
        elapsed >= Duration::from_millis(500) && elapsed < Duration::from_secs(3),
        "must ignore <500ms duplicate and force-exit on second signal, elapsed={elapsed:?}"
    );
    assert_eq!(state.lifecycle_phase(), LifecyclePhase::Stopped);
    assert!(!home.dir.join(RUNTIME_PORT_FILE).exists());
}

#[tokio::test]
async fn p13_09_forced_shutdown_terminates_active_tasks_before_lease_release_and_blocks_post_release_writes()
 {
    struct LeaseWitness {
        state: Arc<HostState>,
        lease_held_on_drop: Arc<AtomicBool>,
    }

    impl Drop for LeaseWitness {
        fn drop(&mut self) {
            self.lease_held_on_drop
                .store(self.state.has_writer_lease(), Ordering::SeqCst);
        }
    }

    let home = TestHome::new("p13_09_force_order");
    let entered = Arc::new(Notify::new());
    let entered_clone = Arc::clone(&entered);

    let p1 = start_raw_upstream(move |mut sock, _req| {
        let entered = Arc::clone(&entered_clone);
        async move {
            let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n";
            let _ = sock.write_all(head.as_bytes()).await;
            let _ = write_chunk(
                &mut sock,
                b"event: response.output_text.delta\ndata: {\"type\":\"response.output_text.delta\",\"delta\":\"live\"}\n\n",
            )
            .await;
            entered.notify_one();
            tokio::time::sleep(Duration::from_secs(30)).await;
        }
    })
    .await;

    let mut cfg = make_host_config(p1, p1);
    cfg.shutdown_timeout_ms = Some(10_000);
    let server = spawn_host(&home, cfg.clone()).await;
    let port = server.port();
    let state = Arc::clone(&server.state);

    // Track a witness task whose Drop verifies `WriterLease` is STILL held while
    // connection & SSE relay tasks are being terminated on forced shutdown.
    let lease_held_on_drop = Arc::new(AtomicBool::new(false));
    let witness_state = Arc::clone(&state);
    let witness_flag = Arc::clone(&lease_held_on_drop);
    state.connections().spawn_tracked(async move {
        let _witness = LeaseWitness {
            state: witness_state,
            lease_held_on_drop: witness_flag,
        };
        std::future::pending::<()>().await;
    });

    // Open a real streaming HTTP/1 SSE connection so both `spawn_connection` and
    // `start_sse_response` relay tasks are live when the second signal fires.
    let client_task = common::spawn_fixture(async move {
        let _ = send_http(
            port,
            Method::POST,
            "/v1/responses",
            None,
            Some(Bytes::from(
                json!({"model": "p1/m1", "stream": true, "input": "hang"}).to_string(),
            )),
        )
        .await;
    });
    tokio::time::timeout(Duration::from_secs(3), entered.notified())
        .await
        .expect("upstream SSE stream started");
    let wait_deadline = Instant::now() + Duration::from_secs(3);
    while state.connections().active_count() < 3 && Instant::now() < wait_deadline {
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    assert!(
        state.connections().active_count() >= 3 && state.active_turn_count() >= 1,
        "expected connection + SSE relay + witness tasks active before forced shutdown (active_connections={}, active_turns={})",
        state.connections().active_count(),
        state.active_turn_count()
    );

    let (sig_tx, sig_rx) = mpsc::channel(4);
    let sender_task = common::spawn_fixture(async move {
        sig_tx.send(ShutdownSignal::SigInt).await.unwrap();
        tokio::time::sleep(Duration::from_millis(550)).await;
        sig_tx.send(ShutdownSignal::SigInt).await.unwrap();
    });

    let code = tokio::time::timeout(
        Duration::from_secs(3),
        server.run_until_signals(sig_rx, false, false),
    )
    .await
    .expect("forced shutdown must complete well before 10s drain timeout");
    let _ = sender_task.await;
    let _ = tokio::time::timeout(Duration::from_secs(2), client_task).await;

    assert_eq!(code, ExitCode::from(EXIT_SECOND_SIGNAL_FORCE));
    assert!(
        lease_held_on_drop.load(Ordering::SeqCst),
        "WriterLease MUST remain held until tracked connection & relay tasks terminate"
    );
    assert_eq!(
        state.connections().active_count(),
        0,
        "all connection & SSE relay tasks must be terminated before forced shutdown returns"
    );
    assert_eq!(
        state.active_turn_count(),
        0,
        "all active turn guards must be dropped before forced shutdown returns"
    );
    assert!(!state.has_writer_lease());
    assert_eq!(state.lifecycle_phase(), LifecyclePhase::Stopped);
    assert!(!home.dir.join(RUNTIME_PORT_FILE).exists());

    // Snapshot usage.jsonl right after lease release, then verify a replacement host
    // can acquire ownership and late `record_request` calls on the stopped state
    // NEVER mutate usage.jsonl on disk.
    let usage_path = home.dir.join("usage.jsonl");
    let bytes_after_release = fs::read(&usage_path).unwrap_or_default();

    let replacement = spawn_host(&home, cfg).await;
    state.record_request(RequestLogEntry {
        request_id: "late-post-release-write".to_owned(),
        timestamp: 1_797_638_400_000,
        provider: "p1".to_owned(),
        model: "m1".to_owned(),
        status: 200,
        usage_status: "unreported".to_owned(),
        ..RequestLogEntry::default()
    });
    tokio::time::sleep(Duration::from_millis(100)).await;
    let bytes_after_late_attempt = fs::read(&usage_path).unwrap_or_default();
    assert_eq!(
        bytes_after_late_attempt, bytes_after_release,
        "stopped host must never append to usage.jsonl after releasing WriterLease"
    );
    replacement.shutdown().await;
}

#[tokio::test]
async fn p13_09_257th_concurrent_connection_returns_explicit_http_503() {
    let home = TestHome::new("p13_09_conn_limit");
    let server = spawn_host(&home, HostConfig::default()).await;
    let port = server.port();

    // Occupy all MAX_CONCURRENT_CONNECTIONS (256) keep-alive slots.
    let mut held = Vec::with_capacity(MAX_CONCURRENT_CONNECTIONS);
    for _ in 0..MAX_CONCURRENT_CONNECTIONS {
        let stream = TcpStream::connect(("127.0.0.1", port))
            .await
            .expect("connect slot");
        let (mut sender, conn) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
            .await
            .expect("handshake slot");
        let conn_task = common::spawn_fixture(async move {
            let _ = conn.await;
        });
        let req = Request::builder()
            .method(Method::GET)
            .uri("/healthz")
            .header(HOST, format!("127.0.0.1:{port}"))
            .body(Full::new(Bytes::new()))
            .unwrap();
        let resp = sender.send_request(req).await.expect("warm keep-alive");
        assert_eq!(resp.status(), StatusCode::OK);
        let _ = resp.into_body().collect().await.unwrap();
        held.push((sender, conn_task));
    }

    // 257th concurrent connection MUST receive an explicit HTTP 503 JSON response, not a silent drop.
    let (status, headers, body) = tokio::time::timeout(
        Duration::from_secs(3),
        send_http(port, Method::GET, "/healthz", None, None),
    )
    .await
    .expect("257th connection must respond promptly with HTTP 503");
    assert_eq!(status, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(
        headers.get(RETRY_AFTER).and_then(|v| v.to_str().ok()),
        Some("1")
    );
    let parsed: Value = serde_json::from_slice(&body).expect("503 JSON body");
    assert_eq!(parsed["error"]["type"], "server_overloaded");
    assert_eq!(parsed["error"]["code"], "server_busy");

    // Releasing one connection frees a slot so a subsequent request returns 200 OK.
    let (sender, conn_task) = held.pop().unwrap();
    drop(sender);
    let _ = conn_task.await;
    tokio::time::sleep(Duration::from_millis(50)).await;

    let (ok_status, _, _) = send_http(port, Method::GET, "/healthz", None, None).await;
    assert_eq!(ok_status, StatusCode::OK);

    drop(held);
    server.shutdown().await;
}
