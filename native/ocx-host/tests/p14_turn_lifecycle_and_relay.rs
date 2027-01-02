use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::task::{Context, Poll};
use std::time::Duration;

use bytes::Bytes;
use hyper::header::{HeaderValue, RETRY_AFTER};
use hyper::{HeaderMap, StatusCode};
use ocx_protocol::{BudgetDenial, DispatchIntent, OutputCommitGateOptions, SealReason, SendClass};
use tokio::sync::{Mutex, mpsc};
use tokio_util::sync::CancellationToken;

use ocx_host::sse_relay_v2::{
    ByteQueueRx, ChannelUpstreamStream, DEFAULT_BACKPRESSURE_CAP_BYTES,
    POST_CANCEL_DRAIN_MAX_BYTES, POST_CANCEL_DRAIN_TIMEOUT, RelayConfig, RelaySettlementGuard,
    UpstreamByteStream, byte_bounded_channel, drive_sse_relay,
};
use ocx_host::turn_budget::{
    AmbiguousResetOutcome, HEADER_X_SHOULD_RETRY, RetryDirective, TurnBudgetOrchestrator,
    TurnBudgetPolicy, TurnSettlement, UsageOutcome,
};
use ocx_host::turn_lifecycle::{
    AdmissionRefusal, MAX_ACTIVE_SESSION_LANES, MAX_ACTIVE_TURNS, ReplayProof, Turn,
    TurnAdmissionGate, TurnStage,
};

async fn drain_rx_string(rx: &mut ByteQueueRx) -> String {
    let mut out = Vec::new();
    while let Some(c) = rx.recv().await {
        out.extend_from_slice(&c);
    }
    String::from_utf8(out).unwrap()
}

fn delta_sse(text: &str) -> Bytes {
    Bytes::from(format!(
        "data: {{\"type\":\"response.output_text.delta\",\"delta\":\"{text}\"}}\n\n"
    ))
}

fn completed_sse(input: u64, output: u64, total: u64) -> Bytes {
    Bytes::from(format!(
        "data: {{\"type\":\"response.completed\",\"response\":{{\"status\":\"completed\",\"usage\":{{\"input_tokens\":{input},\"output_tokens\":{output},\"total_tokens\":{total}}}}}}}\n\n"
    ))
}

fn setup_channel_relay(
    gate: &TurnAdmissionGate,
    lane: Option<&str>,
    cfg: RelayConfig,
    up_cap: usize,
) -> (
    mpsc::Sender<Result<Bytes, String>>,
    Arc<AtomicBool>,
    ByteQueueRx,
    impl Future<Output = TurnSettlement>,
) {
    let (up_tx, up_rx) = mpsc::channel(up_cap);
    let (upstream, aborted) = ChannelUpstreamStream::new(up_rx);
    let (q_tx, q_rx) = byte_bounded_channel(cfg.backpressure_cap_bytes.min(64 * 1024));
    let fut = drive_sse_relay(
        upstream,
        q_tx,
        gate.try_admit(lane).unwrap(),
        TurnBudgetOrchestrator::new(),
        cfg,
        CancellationToken::new(),
        |_| {},
    );
    (up_tx, aborted, q_rx, fut)
}

fn confirm_send(orch: &mut TurnBudgetOrchestrator, cls: SendClass, target: &str) {
    let p = orch
        .reserve_dispatch(&DispatchIntent::new(cls, target))
        .unwrap();
    orch.confirm_wire_send(p).unwrap();
}

#[test]
fn admission_enforces_256_turns_and_64_lanes_with_503_retry_after_and_raii_release() {
    let gate = TurnAdmissionGate::new();
    let lane_permits: Vec<_> = (0..MAX_ACTIVE_SESSION_LANES)
        .map(|i| gate.try_admit(Some(&format!("session-lane-{i}"))).unwrap())
        .collect();
    assert_eq!((gate.active_lanes(), gate.active_turns()), (64, 64));

    let lane_err = gate.try_admit(Some("session-lane-64")).unwrap_err();
    assert_eq!(
        lane_err,
        AdmissionRefusal::LaneCapExceeded {
            retry_after_secs: 1
        }
    );
    let lane_resp = lane_err.into_http_response("req-lane");
    assert_eq!(lane_resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(lane_resp.headers().get(RETRY_AFTER).unwrap(), "1");

    let extra_permits: Vec<_> = (MAX_ACTIVE_SESSION_LANES..MAX_ACTIVE_TURNS)
        .map(|_| gate.try_admit(Some("session-lane-0")).unwrap())
        .collect();
    assert_eq!((gate.active_turns(), gate.active_lanes()), (256, 64));

    let turn_err = gate.try_admit(Some("session-lane-0")).unwrap_err();
    assert_eq!(
        turn_err,
        AdmissionRefusal::TurnCapExceeded {
            retry_after_secs: 1
        }
    );
    let turn_resp = turn_err.into_http_response("req-turn");
    assert_eq!(turn_resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(turn_resp.headers().get(RETRY_AFTER).unwrap(), "1");

    drop(extra_permits);
    drop(lane_permits);
    assert_eq!(
        (
            gate.active_turns(),
            gate.active_lanes(),
            gate.metrics().total_releases
        ),
        (0, 0, 256)
    );

    gate.start_draining();
    assert_eq!(
        gate.try_admit(None).unwrap_err(),
        AdmissionRefusal::ServerDraining {
            retry_after_secs: 1
        }
    );
}

#[test]
fn lifecycle_state_machine_enforces_exact_stages_unsealed_proof_and_late_permit_release() {
    let gate = TurnAdmissionGate::new();
    let accepted = Turn::accept("req-lifecycle-1");
    assert!(!accepted.holds_permit());
    let mut dispatching = accepted
        .admit(&gate, Some("lane-a"))
        .unwrap()
        .begin_reading()
        .plan()
        .begin_dispatching();
    assert_eq!(gate.active_turns(), 1);
    assert!(dispatching.authorize_failover(|_| true).is_ok());
    let settling = dispatching
        .begin_holding()
        .retry_dispatch()
        .unwrap()
        .begin_holding()
        .commit_streaming()
        .begin_draining()
        .begin_settling();
    let active_in_settle = Arc::new(AtomicUsize::new(0));
    let probe = Arc::clone(&active_in_settle);
    let (released, ()) = settling.settle_and_release(|| {
        probe.store(gate.active_turns(), Ordering::SeqCst);
    });
    assert_eq!(
        (
            active_in_settle.load(Ordering::SeqCst),
            released.is_released(),
            gate.active_turns()
        ),
        (1, true, 0)
    );
    assert_eq!(
        released.history(),
        &[
            TurnStage::Accepted,
            TurnStage::Admitted,
            TurnStage::Reading,
            TurnStage::Planned,
            TurnStage::Dispatching,
            TurnStage::Holding,
            TurnStage::Dispatching,
            TurnStage::Holding,
            TurnStage::Streaming,
            TurnStage::Draining,
            TurnStage::Settling,
            TurnStage::Released,
        ]
    );

    for reason in [
        SealReason::NonReplayable,
        SealReason::HeaderVeto,
        SealReason::BodyVeto,
        SealReason::CommittedOutput,
    ] {
        let mut proof = ReplayProof::new();
        assert_eq!(proof.seal(reason), reason);
        assert_eq!(proof.seal(SealReason::CommittedOutput), reason);
        assert_eq!(proof.as_unsealed_mut().unwrap_err(), reason);

        let mut d = Turn::accept("req-seal")
            .admit(&gate, None)
            .unwrap()
            .begin_reading()
            .plan()
            .begin_dispatching();
        d.seal(reason);
        assert_eq!(d.authorize_failover(|_| ()), Err(reason));
        let (_, denied) = d.begin_holding().retry_dispatch().unwrap_err();
        assert_eq!(denied, reason);
    }
    assert_eq!(gate.active_turns(), 0);
}

#[test]
fn budget_orchestrator_enforces_4_3_1_caps_preconnect_refund_and_status_rules() {
    let mut orch = TurnBudgetOrchestrator::new();
    let p = orch.policy().budget;
    assert_eq!(
        (
            p.max_total_model_sends,
            p.base_send_allowance,
            p.final_recovery_allowance
        ),
        (4, 3, 1)
    );

    let p0 = orch
        .reserve_dispatch(&DispatchIntent::new(SendClass::Initial, "p1/m1"))
        .unwrap();
    assert!(orch.refund_pre_connect(p0));
    assert_eq!((orch.budget().spent(), orch.sends_confirmed()), (0, 0));

    for cls in [
        SendClass::Initial,
        SendClass::Transient,
        SendClass::Transient,
    ] {
        confirm_send(&mut orch, cls, "p1/m1");
    }
    assert_eq!(
        orch.reserve_dispatch(&DispatchIntent::new(SendClass::Transient, "p1/m1"))
            .unwrap_err(),
        BudgetDenial::BaseAllowanceExhausted
    );
    confirm_send(&mut orch, SendClass::ComboFailover, "p2/m2");
    assert_eq!(orch.budget().spent(), 4);
    assert_eq!(
        orch.reserve_dispatch(&DispatchIntent::new(SendClass::AccountFailover, "p3/m3"))
            .unwrap_err(),
        BudgetDenial::TotalExhausted
    );

    let default_orch = TurnBudgetOrchestrator::new();
    for st in [500, 502, 503, 504, 520, 521, 522] {
        assert_eq!(
            default_orch.classify_http_status(st, Duration::from_secs(1), None),
            RetryDirective::RetrySameTarget
        );
    }
    assert_eq!(
        default_orch.classify_http_status(502, Duration::from_secs(16), None),
        RetryDirective::Stop
    );
    assert_eq!(
        default_orch.classify_http_status(
            503,
            Duration::from_secs(1),
            Some(Duration::from_secs(61))
        ),
        RetryDirective::Stop
    );
    assert_eq!(
        default_orch.classify_http_status(429, Duration::from_secs(1), None),
        RetryDirective::FailoverOnly
    );
    assert_eq!(
        default_orch.classify_http_status(529, Duration::from_secs(1), None),
        RetryDirective::FailoverOnly
    );

    let retry429 = TurnBudgetOrchestrator::with_policy(TurnBudgetPolicy {
        retry_on_429: true,
        ..Default::default()
    });
    assert_eq!(
        retry429.classify_http_status(429, Duration::from_secs(1), None),
        RetryDirective::RetrySameTarget
    );
    assert_eq!(
        retry429.classify_http_status(529, Duration::from_secs(1), None),
        RetryDirective::FailoverOnly
    );

    // BOM-prefixed mismatched event name commits; comment frames count toward byte/chunk caps.
    let mut bom_orch = TurnBudgetOrchestrator::new();
    bom_orch
        .feed_sse_chunk(
            "\u{feff}event: wrong\ndata: {\"type\":\"response.created\"}\n\n".as_bytes(),
        )
        .unwrap();
    assert!(!bom_orch.can_replay());

    let mut capped = TurnBudgetOrchestrator::with_policy(TurnBudgetPolicy {
        gate: OutputCommitGateOptions {
            max_buffered_bytes: 32,
            max_buffered_chunks: 4,
        },
        ..Default::default()
    });
    capped
        .feed_sse_chunk(b": ping 1234567890\n\n: ping 1234567890\n\n")
        .unwrap();
    assert!(!capped.can_replay());
}

#[test]
fn non_replayable_reset_policy_and_unresolved_usage_contract() {
    let mut default_orch = TurnBudgetOrchestrator::new();
    let AmbiguousResetOutcome::Refuse(dir) = default_orch.handle_ambiguous_reset(true, false)
    else {
        panic!("expected 429 refusal");
    };
    assert_eq!(
        (dir.status, dir.should_retry_header),
        (StatusCode::TOO_MANY_REQUESTS, "false")
    );
    let mut headers = HeaderMap::new();
    headers.insert(RETRY_AFTER, HeaderValue::from_static("10"));
    dir.apply_headers(&mut headers);
    assert!(headers.get(RETRY_AFTER).is_none());
    assert_eq!(headers.get(&HEADER_X_SHOULD_RETRY).unwrap(), "false");
    assert_eq!(
        default_orch.seal().refusal(),
        Some(SealReason::NonReplayable)
    );

    let retryable_pol = TurnBudgetPolicy {
        replay_refusal_retryable: true,
        ..Default::default()
    };
    assert!(matches!(
        TurnBudgetOrchestrator::with_policy(retryable_pol).handle_ambiguous_reset(true, false),
        AmbiguousResetOutcome::Refuse(d) if d.status == StatusCode::BAD_GATEWAY && d.should_retry_header == "true"
    ));
    assert!(matches!(
        TurnBudgetOrchestrator::with_policy(retryable_pol).handle_ambiguous_reset(true, true),
        AmbiguousResetOutcome::Refuse(d) if d.status == StatusCode::TOO_MANY_REQUESTS && d.should_retry_header == "false"
    ));

    let reset_pol = TurnBudgetPolicy {
        retry_on_reset: true,
        ..Default::default()
    };
    assert!(matches!(
        TurnBudgetOrchestrator::with_policy(reset_pol).handle_ambiguous_reset(false, false),
        AmbiguousResetOutcome::Refuse(_)
    ));

    let mut reset_orch = TurnBudgetOrchestrator::with_policy(reset_pol);
    assert_eq!(
        reset_orch.handle_ambiguous_reset(true, false),
        AmbiguousResetOutcome::AllowSingleReplacement
    );
    assert!(matches!(
        reset_orch.handle_ambiguous_reset(true, false),
        AmbiguousResetOutcome::Refuse(d) if d.status == StatusCode::TOO_MANY_REQUESTS
    ));

    // Once the single retryOnReset replacement dispatches and gets 200, no 3rd send is ever allowed.
    let mut rep_orch = TurnBudgetOrchestrator::with_policy(reset_pol);
    confirm_send(&mut rep_orch, SendClass::Initial, "p1/m1");
    assert_eq!(
        rep_orch.handle_ambiguous_reset(true, false),
        AmbiguousResetOutcome::AllowSingleReplacement
    );
    confirm_send(&mut rep_orch, SendClass::Transient, "p1/m1");
    assert!(
        rep_orch
            .settle_operator_replacement_status(200, false)
            .is_none()
    );
    assert!(!rep_orch.can_replay());
    assert_eq!(
        rep_orch
            .reserve_dispatch(&DispatchIntent::new(SendClass::Transient, "p1/m1"))
            .unwrap_err(),
        BudgetDenial::TurnSealed(SealReason::NonReplayable)
    );

    let settled = reset_orch
        .settle_once(429, Some("failed".into()), "replay_refused", None, false)
        .unwrap();
    assert_eq!(
        (&settled.usage, settled.usage.status_str()),
        (&UsageOutcome::Unresolved, "unresolved")
    );
    assert!(settled.usage.totals().is_none());
    assert!(
        reset_orch
            .settle_once(429, None, "duplicate", None, false)
            .is_none()
    );
}

#[tokio::test]
async fn byte_counted_8mib_backpressure_pauses_upstream_without_dropping_frames() {
    let gate = TurnAdmissionGate::new();
    let cap = DEFAULT_BACKPRESSURE_CAP_BYTES;
    assert_eq!(cap, 8 * 1024 * 1024);

    let (up_tx, up_rx) = mpsc::channel::<Result<Bytes, String>>(1);
    let (upstream, _) = ChannelUpstreamStream::new(up_rx);
    let (q_tx, mut q_rx) = byte_bounded_channel(cap);
    let q_tx_probe = q_tx.clone();
    let cfg = RelayConfig {
        configured_stall_timeout: Some(Duration::from_millis(80)),
        slow_client_timeout: Some(Duration::from_secs(5)),
        ..Default::default()
    };
    let settled = Arc::new(Mutex::new(Vec::<TurnSettlement>::new()));
    let sink = Arc::clone(&settled);
    let pad = "a".repeat(2 * 1024 * 1024 + 512 * 1024);
    let make_delta = |idx: usize| -> Bytes {
        Bytes::from(format!(
            "data: {{\"type\":\"response.output_text.delta\",\"output_index\":7,\"sequence_number\":{idx},\"delta\":\"{pad}\"}}\n\n"
        ))
    };

    let relay = drive_sse_relay(
        upstream,
        q_tx,
        gate.try_admit(Some("lane-bp")).unwrap(),
        TurnBudgetOrchestrator::new(),
        cfg,
        CancellationToken::new(),
        move |s| sink.try_lock().unwrap().push(s),
    );
    let io = async {
        for i in 0..4 {
            up_tx.send(Ok(make_delta(i))).await.unwrap();
        }
        // Sleep 140ms (> 80ms stall timeout) while queue is full: stall clock must NOT fire!
        tokio::time::sleep(Duration::from_millis(140)).await;
        let buffered = q_tx_probe.buffered_bytes();
        drop(q_tx_probe);
        assert!(buffered <= cap && buffered > 7 * 1024 * 1024);
        up_tx
            .send(Ok(delta_sse("queued-behind-cap")))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        assert!(up_tx.try_send(Ok(delta_sse("blocked"))).is_err());

        let terminal = Bytes::from(
            "data: {\"type\":\"response.completed\",\"sequence_number\":99,\"response\":{\"status\":\"completed\",\"usage\":{\"input_tokens\":10,\"output_tokens\":20,\"total_tokens\":30}}}\n\n",
        );
        let mut received = Vec::new();
        {
            let send_term = up_tx.send(Ok(terminal));
            tokio::pin!(send_term);
            loop {
                tokio::select! {
                    res = &mut send_term => { res.unwrap(); break; }
                    maybe = q_rx.recv() => received.extend_from_slice(&maybe.unwrap()),
                }
            }
        }
        drop(up_tx);
        received.extend_from_slice(drain_rx_string(&mut q_rx).await.as_bytes());
        String::from_utf8(received).unwrap()
    };

    let (settlement, wire) = tokio::join!(relay, io);
    assert_eq!(
        (
            settlement.status,
            settlement.usage.totals().unwrap().total_tokens
        ),
        (200, 30)
    );
    for i in 0..4 {
        assert!(wire.contains(&format!("\"output_index\":7,\"sequence_number\":{i},")));
    }
    assert!(wire.contains("\"sequence_number\":99,"));
    assert_eq!(wire.matches("data: [DONE]").count(), 1);
    assert_eq!((gate.active_turns(), settled.lock().await.len()), (0, 1));
}

#[tokio::test]
async fn comment_heartbeats_do_not_reset_stall_clock_while_adapter_heartbeats_do() {
    let gate = TurnAdmissionGate::new();
    let stall_cfg = RelayConfig {
        configured_stall_timeout: Some(Duration::from_millis(110)),
        slow_client_timeout: Some(Duration::from_secs(5)),
        ..Default::default()
    };

    // Case 1: `: ping\n\n` every 40ms with 110ms stall timeout -> stalls with 504.
    let (up_tx, aborted, mut q_rx, relay) = setup_channel_relay(&gate, None, stall_cfg.clone(), 8);
    let io = async {
        for _ in 0..5 {
            tokio::time::sleep(Duration::from_millis(40)).await;
            if up_tx
                .send(Ok(Bytes::from_static(b": ping\n\n")))
                .await
                .is_err()
            {
                break;
            }
        }
        drain_rx_string(&mut q_rx).await
    };
    let (s, wire) = tokio::join!(relay, io);
    assert_eq!(
        (s.status, s.error_code.as_deref()),
        (504, Some("upstream_stall_timeout"))
    );
    assert!(aborted.load(Ordering::Acquire) && wire.contains("upstream_stall_timeout"));
    assert_eq!(wire.matches("data: [DONE]").count(), 1);

    // Case 2: Adapter heartbeat events every 55ms with 110ms stall timeout -> completes cleanly.
    let (up_tx, _, mut q_rx, relay) = setup_channel_relay(&gate, None, stall_cfg, 8);
    let io = async {
        for hb in [
            "data: {\"type\":\"response.heartbeat\"}\n\n",
            "data: {\"type\":\"heartbeat\"}\n\n",
            "data: {\"type\":\"keepalive\"}\n\n",
        ] {
            tokio::time::sleep(Duration::from_millis(55)).await;
            up_tx.send(Ok(Bytes::from(hb))).await.unwrap();
        }
        tokio::time::sleep(Duration::from_millis(55)).await;
        up_tx.send(Ok(completed_sse(3, 4, 7))).await.unwrap();
        drop(up_tx);
        drain_rx_string(&mut q_rx).await
    };
    let (s, wire) = tokio::join!(relay, io);
    assert_eq!((s.status, s.usage.totals().unwrap().total_tokens), (200, 7));
    assert_eq!(wire.matches("data: [DONE]").count(), 1);

    // Case 3: Separate slow-client write timeout fires without misclassifying as upstream 504.
    let slow_cfg = RelayConfig {
        backpressure_cap_bytes: 128,
        configured_stall_timeout: Some(Duration::from_secs(300)),
        slow_client_timeout: Some(Duration::from_millis(80)),
        ..Default::default()
    };
    let (up_tx, aborted, _held_unread, relay) = setup_channel_relay(&gate, None, slow_cfg, 4);
    let feed = async {
        let _ = up_tx.send(Ok(delta_sse(&"x".repeat(200)))).await;
        let _ = up_tx.send(Ok(delta_sse("more"))).await;
    };
    let (s, ()) = tokio::join!(relay, feed);
    assert_eq!(
        (s.status, s.close_reason.as_str()),
        (499, "slow_client_timeout")
    );
    assert!(aborted.load(Ordering::Acquire));
    assert_eq!(gate.active_turns(), 0);
}

#[tokio::test]
async fn post_cancel_drain_salvages_terminal_within_15s_or_32mib_and_caps_runaway_streams() {
    let gate = TurnAdmissionGate::new();
    assert_eq!(POST_CANCEL_DRAIN_TIMEOUT, Duration::from_secs(15));
    assert_eq!(POST_CANCEL_DRAIN_MAX_BYTES, 32 * 1024 * 1024);

    // Case 1: Terminal arrives after client disconnect -> upgrades 499 to 200 with salvaged usage.
    {
        let (up_tx, up_rx) = mpsc::channel(8);
        let (upstream, aborted) = ChannelUpstreamStream::new(up_rx);
        let (q_tx, mut q_rx) = byte_bounded_channel(64 * 1024);
        let sink = Arc::new(Mutex::new(Vec::new()));
        let s_ref = Arc::clone(&sink);
        let relay = drive_sse_relay(
            upstream,
            q_tx,
            gate.try_admit(Some("lane-salvage")).unwrap(),
            TurnBudgetOrchestrator::new(),
            RelayConfig::default(),
            CancellationToken::new(),
            move |s| s_ref.try_lock().unwrap().push(s),
        );
        let io = async {
            up_tx.send(Ok(delta_sse("hi"))).await.unwrap();
            assert!(!q_rx.recv().await.unwrap().is_empty());
            drop(q_rx);
            tokio::time::sleep(Duration::from_millis(50)).await;
            assert_eq!(gate.active_turns(), 1);
            up_tx.send(Ok(completed_sse(100, 50, 150))).await.unwrap();
            drop(up_tx);
        };
        let (s, ()) = tokio::join!(relay, io);
        assert_eq!(
            (
                s.status,
                s.salvaged_after_cancel,
                s.usage.totals().unwrap().total_tokens
            ),
            (200, true, 150)
        );
        assert!(aborted.load(Ordering::Acquire));
        assert_eq!((sink.lock().await.len(), gate.active_turns()), (1, 0));
    }

    // Case 2: Silent post-cancel upstream hits drain timeout -> settles 499 + Unresolved.
    {
        let cfg = RelayConfig {
            post_cancel_drain_timeout: Duration::from_millis(80),
            ..Default::default()
        };
        let (up_tx, aborted, mut q_rx, relay) = setup_channel_relay(&gate, None, cfg, 4);
        let io = async {
            up_tx.send(Ok(delta_sse("start"))).await.unwrap();
            let _ = q_rx.recv().await.unwrap();
            drop(q_rx);
            tokio::time::sleep(Duration::from_millis(160)).await;
            drop(up_tx);
        };
        let (s, ()) = tokio::join!(relay, io);
        assert_eq!(
            (s.status, s.salvaged_after_cancel, &s.usage),
            (499, false, &UsageOutcome::Unresolved)
        );
        assert!(aborted.load(Ordering::Acquire));
    }

    // Case 3: Flood > 32 MiB after cancel without terminal -> hits 32 MiB cap, settles 499.
    {
        let (up_tx, aborted, mut q_rx, relay) =
            setup_channel_relay(&gate, None, RelayConfig::default(), 4);
        let io = async {
            up_tx.send(Ok(delta_sse("start"))).await.unwrap();
            let _ = q_rx.recv().await.unwrap();
            drop(q_rx);
            let filler = delta_sse(&"z".repeat(1024 * 1024));
            for _ in 0..40 {
                if up_tx.send(Ok(filler.clone())).await.is_err() {
                    break;
                }
            }
        };
        let (s, ()) = tokio::join!(relay, io);
        assert_eq!((s.status, &s.usage), (499, &UsageOutcome::Unresolved));
        assert!(aborted.load(Ordering::Acquire));
    }

    // Case 4: Mid-chunk disconnect still observes trailing terminal metadata (429 / rate_limit_exceeded).
    {
        let cfg = RelayConfig {
            backpressure_cap_bytes: 64,
            ..Default::default()
        };
        let (up_tx, _, q_rx, relay) = setup_channel_relay(&gate, None, cfg, 4);
        let io = async {
            let combined = concat!(
                "data: {\"type\":\"response.output_text.delta\",\"delta\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\"}\n\n",
                "data: {\"type\":\"response.failed\",\"response\":{\"status\":\"failed\",\"error\":{\"code\":\"rate_limit_exceeded\",\"message\":\"busy\"}}}\n\n",
            );
            up_tx
                .send(Ok(Bytes::from_static(combined.as_bytes())))
                .await
                .unwrap();
            tokio::time::sleep(Duration::from_millis(30)).await;
            drop(q_rx);
            drop(up_tx);
        };
        let (s, ()) = tokio::join!(relay, io);
        assert_eq!(
            (s.status, s.salvaged_after_cancel, s.error_code.as_deref()),
            (429, true, Some("rate_limit_exceeded"))
        );
    }

    // wait_until_drained wakes reliably when the last permit drops concurrently.
    let p = gate.try_admit(None).unwrap();
    tokio::join!(gate.wait_until_drained(), async {
        tokio::time::sleep(Duration::from_millis(20)).await;
        drop(p);
    });
    assert_eq!(gate.active_turns(), 0);
}

struct PanickingUpstream;

impl UpstreamByteStream for PanickingUpstream {
    fn poll_next_chunk(
        self: Pin<&mut Self>,
        _cx: &mut Context<'_>,
    ) -> Poll<Option<Result<Bytes, String>>> {
        panic!("simulated upstream poll panic");
    }

    fn abort_upstream(&mut self) {}
}

#[tokio::test]
async fn panic_safe_guard_emits_failure_tail_single_settlement_and_releases_permit() {
    let gate = TurnAdmissionGate::new();
    let (q_tx, mut q_rx) = byte_bounded_channel(64 * 1024);
    let sink = Arc::new(Mutex::new(Vec::<TurnSettlement>::new()));
    let s_ref = Arc::clone(&sink);
    let permit = gate.try_admit(Some("lane-panic")).unwrap();

    let mut set = tokio::task::JoinSet::new();
    set.spawn(async move {
        drive_sse_relay(
            PanickingUpstream,
            q_tx,
            permit,
            TurnBudgetOrchestrator::new(),
            RelayConfig::default(),
            CancellationToken::new(),
            move |s| s_ref.try_lock().unwrap().push(s),
        )
        .await
    });
    assert!(set.join_next().await.unwrap().unwrap_err().is_panic());

    let wire = drain_rx_string(&mut q_rx).await;
    assert!(wire.contains("event: response.failed") && wire.contains("internal_relay_error"));
    assert_eq!(wire.matches("data: [DONE]").count(), 1);
    let rows = sink.lock().await;
    assert_eq!(
        (rows.len(), rows[0].status, &rows[0].usage),
        (1, 500, &UsageOutcome::Unresolved)
    );
    assert_eq!((gate.active_turns(), gate.metrics().total_releases), (0, 1));

    let (up_tx, _, mut q_rx2, relay) = setup_channel_relay(&gate, None, RelayConfig::default(), 4);
    let io = async {
        up_tx.send(Ok(delta_sse("partial"))).await.unwrap();
        drop(up_tx);
        drain_rx_string(&mut q_rx2).await
    };
    let (eof, eof_wire) = tokio::join!(relay, io);
    assert_eq!(
        (eof.status, eof.terminal_status.as_deref()),
        (502, Some("incomplete"))
    );
    assert!(eof_wire.contains("event: response.incomplete") && eof_wire.contains("adapter_eof"));
    assert_eq!(eof_wire.matches("data: [DONE]").count(), 1);

    let (q_tx3, mut q_rx3) = byte_bounded_channel(1024);
    let count = Arc::new(AtomicUsize::new(0));
    let c = Arc::clone(&count);
    {
        let _guard = RelaySettlementGuard::new(
            gate.try_admit(None).unwrap(),
            TurnBudgetOrchestrator::new(),
            q_tx3,
            move |_| {
                c.fetch_add(1, Ordering::SeqCst);
            },
        );
    }
    assert_eq!((count.load(Ordering::SeqCst), gate.active_turns()), (1, 0));
    assert!(
        drain_rx_string(&mut q_rx3)
            .await
            .contains("internal_relay_error")
    );
}
