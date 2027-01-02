//! PRD Phase 16b (P16-01 & P16-07..09) routing, quota propagation, fallback, and SIWC tests:
//! - Child-reported ACP quota HMAC verification (live TS parity), full snapshot preservation
//!   on Home, LRU cap, and freshness clock-rollback handling.
//! - Multi-link circuit breaker / per-route cooldown progression and half-open probe recovery.
//! - Opt-in-only Child local fallback (strictly OFF by default, HomeUnreachable-only).
//! - D8 SIWC isolation: SIWC never fails over to sibling SIWC or openai-codex OAuth pool,
//!   while allowing explicit user-configured cross-provider combo targets.

mod common;

use std::fs;
use std::path::{Path, PathBuf};

use common::TestHome;
use ocx_host::link_runtime::{
    AccountAuthKind, CHILD_ACP_QUOTA_FRESH_MS, CHILD_ACP_QUOTA_SCHEMA,
    CODEX_APP_SERVER_PROVIDER_ID, CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED, ChildAcpQuotaAdvert,
    ChildAcpQuotaBucket, ChildAcpQuotaGroup, ChildFallbackPolicy, ChildQuotaBook,
    ChildUpdateCandidate, ChildUpdateCoordinator, ChildUpdateMode, DispatchContext,
    FailoverTrigger, FallbackDenyReason, FallbackTurnEligibility, FallbackVerdict,
    ForgetTombstoneOutcome, HomeFailureKind, LINK_RELAY_ACP_QUOTA_HEADER,
    LINK_RELAY_ACP_QUOTA_PROOF_HEADER, LinkCircuitState, LinkSelection, LinkTombstone,
    LinkTombstoneStore, LivenessConfig, LivenessTracker, MAX_TOMBSTONES, ManualLinkClock,
    MultiLinkRouter, OPENAI_CODEX_POOL_PROVIDER_ID, PrepareDispatchResult, QuotaFamily,
    QuotaSource, QuotaStatus, QuotaWindow, RecordTombstoneOutcome, RemotePlatform,
    RouteAccountTarget, RouteOutcomeClass, SiwcFailoverPolicy, SiwcFailoverVerdict,
    TombstoneStoreError, TombstoneStoreHandle, TunnelFailure, UpdateBackoffConfig,
    UpdateRefusalReason, UpdateTrigger, child_acp_quota_proof, encode_child_acp_quota,
    evaluate_child_local_fallback, evaluate_siwc_failover, home_failed_retry_delay_ms,
    tombstone_names_alias, verify_child_acp_quota_headers,
};
use serde_json::Value;

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("native/")
        .parent()
        .expect("repo root")
        .to_path_buf()
}

#[test]
fn child_quota_propagation_matches_ts_hmac_and_preserves_all_values_on_home() {
    let advert = ChildAcpQuotaAdvert {
        schema: CHILD_ACP_QUOTA_SCHEMA.to_owned(),
        provider: "antigravity".to_owned(),
        status: QuotaStatus::Ok,
        source: Some(QuotaSource::AgyUsageJson),
        checked_at_ms: 1_800_000_000_000,
        groups: vec![ChildAcpQuotaGroup {
            family: QuotaFamily::Gemini,
            name: "Gemini Models".to_owned(),
            informational: false,
            buckets: vec![
                ChildAcpQuotaBucket {
                    id: "gemini-5h".to_owned(),
                    window: QuotaWindow::FiveHour,
                    remaining_fraction: 0.42,
                    reset_at_ms: Some(1_800_018_000_000),
                },
                ChildAcpQuotaBucket {
                    id: "gemini-weekly".to_owned(),
                    window: QuotaWindow::Weekly,
                    remaining_fraction: 0.875,
                    reset_at_ms: None,
                },
            ],
        }],
        detail: Some("healthy-probe".to_owned()),
    };

    let fp = "a".repeat(64);
    let nonce = "b".repeat(64);
    let key_id = "link-key-01";
    let link_id = "lnk_0123456789abcdef";
    let encoded = encode_child_acp_quota(&advert).expect("encode quota advert");
    let proof = child_acp_quota_proof(&fp, key_id, link_id, &nonce, &encoded).expect("proof");

    // Cross-check HMAC proof & base64url decoding directly against TS src/link/child-quota-advert.ts.
    let ts_script = r#"
import { childAcpQuotaProof, decodeChildAcpQuota } from "./src/link/child-quota-advert.ts";
const encoded = process.env.TEST_ENCODED!;
const proof = childAcpQuotaProof(process.env.TEST_FP!, process.env.TEST_KEY_ID!, process.env.TEST_LINK_ID!, process.env.TEST_NONCE!, encoded);
const decoded = decodeChildAcpQuota(encoded);
console.log(JSON.stringify({ proof, decoded }));
"#;
    let out = common::process::command("bun")
        .current_dir(repo_root())
        .env("TEST_ENCODED", &encoded)
        .env("TEST_FP", &fp)
        .env("TEST_KEY_ID", key_id)
        .env("TEST_LINK_ID", link_id)
        .env("TEST_NONCE", &nonce)
        .args(["-e", ts_script])
        .output()
        .expect("run bun quota parity");
    assert!(
        out.status.success(),
        "TS quota parity failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let ts_json: Value = serde_json::from_slice(&out.stdout).expect("parse TS output");
    assert_eq!(ts_json["proof"].as_str(), Some(proof.as_str()));
    assert_eq!(
        ts_json["decoded"]["groups"][0]["buckets"][0]["remainingFraction"],
        0.42
    );

    // Home verifies headers and stores exact quota snapshot without dropping values.
    let headers = vec![
        (LINK_RELAY_ACP_QUOTA_HEADER.to_owned(), encoded.clone()),
        (LINK_RELAY_ACP_QUOTA_PROOF_HEADER.to_owned(), proof.clone()),
    ];
    let verified =
        verify_child_acp_quota_headers(&headers, &fp, key_id, link_id, &nonce).expect("verify");
    assert_eq!(verified, advert);

    // Duplicate header must be refused.
    let dup_headers = vec![
        (LINK_RELAY_ACP_QUOTA_HEADER.to_owned(), encoded),
        (LINK_RELAY_ACP_QUOTA_HEADER.to_owned(), "extra".to_owned()),
        (LINK_RELAY_ACP_QUOTA_PROOF_HEADER.to_owned(), proof),
    ];
    assert!(verify_child_acp_quota_headers(&dup_headers, &fp, key_id, link_id, &nonce).is_none());

    let mut book = ChildQuotaBook::default();
    assert!(book.record(link_id, verified, 1_800_000_010_000));
    let status = book.status(link_id, 1_800_000_020_000).expect("status");
    assert!(status.fresh);
    assert_eq!(status.age_ms, 10_000);
    assert_eq!(status.groups[0].buckets.len(), 2);
    assert_eq!(status.groups[0].buckets[0].remaining_fraction, 0.42);
    assert_eq!(
        status.groups[0].buckets[0].reset_at_ms,
        Some(1_800_018_000_000)
    );
    assert_eq!(status.groups[0].buckets[1].remaining_fraction, 0.875);
    assert_eq!(status.detail.as_deref(), Some("healthy-probe"));

    // Past freshness window -> stale, but snapshot values are still preserved.
    let stale = book
        .status(link_id, 1_800_000_010_000 + CHILD_ACP_QUOTA_FRESH_MS + 1)
        .unwrap();
    assert!(!stale.fresh);
    assert_eq!(stale.groups[0].buckets[0].remaining_fraction, 0.42);

    // Backward Home clock -> age 0, fresh false.
    let rolled_back = book.status(link_id, 1_800_000_000_000).unwrap();
    assert_eq!(rolled_back.age_ms, 0);
    assert!(!rolled_back.fresh);
}

#[test]
fn multi_link_router_cooldowns_circuit_breaker_and_half_open_probe() {
    let mut router = MultiLinkRouter::default();
    let links = vec![
        "lnk_0000000000000001".to_owned(),
        "lnk_0000000000000002".to_owned(),
    ];

    assert_eq!(
        router.select_link(&links, 1_000),
        LinkSelection::Selected {
            link_id: links[0].clone(),
            half_open_probe: false,
        }
    );

    // Fail primary with transient -> 1s cooldown, routes immediately to secondary.
    let open = router.record_failure(&links[0], RouteOutcomeClass::Transient, 1_000);
    assert!(matches!(
        open,
        LinkCircuitState::Open {
            cooldown_until_ms: 2_000,
            consecutive_failures: 1,
            ..
        }
    ));
    assert_eq!(
        router.select_link(&links, 1_500),
        LinkSelection::Selected {
            link_id: links[1].clone(),
            half_open_probe: false,
        }
    );

    // Fail secondary with forward (60s cooldown) -> both unavailable until earliest (2_000).
    router.record_failure(&links[1], RouteOutcomeClass::Forward, 1_500);
    assert_eq!(
        router.select_link(&links, 1_600),
        LinkSelection::AllUnavailable {
            earliest_retry_at_ms: Some(2_000),
        }
    );

    // Once primary cooldown elapses -> enters HalfOpen probe; concurrent call does not stampede.
    assert_eq!(
        router.select_link(&links, 2_000),
        LinkSelection::Selected {
            link_id: links[0].clone(),
            half_open_probe: true,
        }
    );
    assert_eq!(
        router.select_link(&links, 2_000),
        LinkSelection::AllUnavailable {
            earliest_retry_at_ms: Some(61_500),
        }
    );

    // Probe succeeds -> closes circuit.
    router.record_success(&links[0]);
    assert_eq!(router.circuit_state(&links[0]), LinkCircuitState::Closed);
}

#[test]
fn child_local_fallback_is_opt_in_only_and_siwc_isolation_holds() {
    let eligible = FallbackTurnEligibility {
        text_only: true,
        eligible_model: true,
    };

    // PRD Section 15 Q6: default OFF!
    assert!(!ChildFallbackPolicy::default().enabled);
    assert_eq!(
        evaluate_child_local_fallback(
            ChildFallbackPolicy::default(),
            HomeFailureKind::HomeUnreachable,
            eligible,
        ),
        FallbackVerdict::Denied(FallbackDenyReason::DisabledByDefault)
    );

    // Opt-in enabled: allowed ONLY on HomeUnreachable + eligible text-only turn.
    let opted_in = ChildFallbackPolicy { enabled: true };
    assert_eq!(
        evaluate_child_local_fallback(opted_in, HomeFailureKind::HomeUnreachable, eligible),
        FallbackVerdict::AllowLocalFallback
    );
    assert_eq!(
        evaluate_child_local_fallback(opted_in, HomeFailureKind::RelayAuthFailed, eligible),
        FallbackVerdict::Denied(FallbackDenyReason::NonFallbackFailure)
    );
    assert_eq!(
        evaluate_child_local_fallback(
            opted_in,
            HomeFailureKind::HomeUnreachable,
            FallbackTurnEligibility {
                text_only: false,
                eligible_model: true,
            },
        ),
        FallbackVerdict::Denied(FallbackDenyReason::IneligibleTurn)
    );

    // D8 SIWC isolation rules:
    let siwc_a = RouteAccountTarget {
        provider_id: CODEX_APP_SERVER_PROVIDER_ID.to_owned(),
        account_id: "siwc-profile-a".to_owned(),
        auth_kind: AccountAuthKind::Siwc,
        is_explicit_combo_target: false,
    };
    let siwc_b = RouteAccountTarget {
        provider_id: CODEX_APP_SERVER_PROVIDER_ID.to_owned(),
        account_id: "siwc-profile-b".to_owned(),
        auth_kind: AccountAuthKind::Siwc,
        is_explicit_combo_target: true,
    };
    let openai_oauth = RouteAccountTarget {
        provider_id: OPENAI_CODEX_POOL_PROVIDER_ID.to_owned(),
        account_id: "oauth-acct-1".to_owned(),
        auth_kind: AccountAuthKind::OAuthPool,
        is_explicit_combo_target: true,
    };
    let explicit_claude = RouteAccountTarget {
        provider_id: "anthropic".to_owned(),
        account_id: "claude-key-1".to_owned(),
        auth_kind: AccountAuthKind::ApiKey,
        is_explicit_combo_target: true,
    };
    let implicit_claude = RouteAccountTarget {
        is_explicit_combo_target: false,
        ..explicit_claude.clone()
    };

    // 1. SIWC NEVER fails over to sibling SIWC account (even if marked combo).
    let sibling_verdict = evaluate_siwc_failover(
        &siwc_a,
        &siwc_b,
        FailoverTrigger::RateLimit,
        SiwcFailoverPolicy::default(),
    );
    assert!(matches!(
        sibling_verdict,
        SiwcFailoverVerdict::Blocked {
            status: 403,
            code: CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED,
            retryable: false,
            ..
        }
    ));

    // 2. SIWC NEVER falls back to openai-codex OAuth pool.
    assert!(matches!(
        evaluate_siwc_failover(
            &siwc_a,
            &openai_oauth,
            FailoverTrigger::QuotaExhausted,
            SiwcFailoverPolicy::default(),
        ),
        SiwcFailoverVerdict::Blocked {
            status: 403,
            code: CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED,
            retryable: false,
            ..
        }
    ));

    // 3. Explicit user-configured cross-provider combo target IS allowed when policy permits.
    assert_eq!(
        evaluate_siwc_failover(
            &siwc_a,
            &explicit_claude,
            FailoverTrigger::RateLimit,
            SiwcFailoverPolicy {
                allow_explicit_cross_provider_combo: true,
            },
        ),
        SiwcFailoverVerdict::AllowedExplicitCrossProviderCombo
    );

    // 4. Implicit cross-provider target or policy disabled is blocked.
    assert!(matches!(
        evaluate_siwc_failover(
            &siwc_a,
            &implicit_claude,
            FailoverTrigger::RateLimit,
            SiwcFailoverPolicy::default(),
        ),
        SiwcFailoverVerdict::Blocked { status: 403, .. }
    ));
    assert!(matches!(
        evaluate_siwc_failover(
            &siwc_a,
            &explicit_claude,
            FailoverTrigger::RateLimit,
            SiwcFailoverPolicy {
                allow_explicit_cross_provider_combo: false,
            },
        ),
        SiwcFailoverVerdict::Blocked { status: 403, .. }
    ));

    // 5. Non-SIWC account NEVER auto-rotates INTO a SIWC account.
    assert!(matches!(
        evaluate_siwc_failover(
            &explicit_claude,
            &siwc_a,
            FailoverTrigger::ErrorFailover,
            SiwcFailoverPolicy::default(),
        ),
        SiwcFailoverVerdict::Blocked {
            status: 403,
            code: CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED,
            ..
        }
    ));
}

#[test]
fn tombstones_cap_attempt_ownership_and_corrupt_fail_closed() {
    let home = TestHome::new("p16_tombstones_cap_edges");
    let tomb_path = home.dir.join("link").join("tombstones.json");
    let handle = TombstoneStoreHandle::new(&tomb_path);

    let make = |id: &str, alias: &str, attempt: Option<&str>| LinkTombstone {
        link_id: id.to_owned(),
        alias: alias.to_owned(),
        host_key_fingerprint: "SHA256:ABCDEFGHIJKLMNOPQRSTUV".to_owned(),
        remote_platform: Some(RemotePlatform::Posix),
        routes: None,
        explicit_route: None,
        exclusive: None,
        revoked_at: "2027-01-02T12:30:00.000Z".to_owned(),
        attempt: attempt.map(str::to_owned),
        ext: None,
    };

    let mut full = LinkTombstoneStore::empty();
    for i in 0..MAX_TOMBSTONES {
        full.tombstones.push(make(
            &format!("lnk_{i:016x}"),
            &format!("host-{i}.test"),
            Some(&format!("{i:016x}")),
        ));
    }
    let rev0 = handle.load().unwrap();
    handle.compare_and_swap(rev0.revision, &full).unwrap();

    assert_eq!(
        handle
            .record_tombstone(make("lnk_0000000000000000", "host-0.test", None))
            .unwrap(),
        RecordTombstoneOutcome::Kept
    );
    assert!(matches!(
        handle.record_tombstone(make("lnk_ffffffffffffffff", "overflow.test", None)),
        Err(TombstoneStoreError::LimitExceeded)
    ));
    assert!(tombstone_names_alias(&tomb_path, "HOST-0.TEST"));

    // remove_own_tombstone only deletes matching attempt while link still exists.
    assert!(
        !handle
            .remove_own_tombstone(
                &make(
                    "lnk_0000000000000000",
                    "host-0.test",
                    Some("aaaaaaaaaaaaaaaa")
                ),
                true
            )
            .unwrap()
    );
    assert!(
        handle
            .remove_own_tombstone(
                &make(
                    "lnk_0000000000000000",
                    "host-0.test",
                    Some("0000000000000000")
                ),
                true
            )
            .unwrap()
    );

    assert_eq!(
        handle
            .forget_tombstone("lnk_0000000000000001", true)
            .unwrap(),
        ForgetTombstoneOutcome::LinkPresent
    );
    assert_eq!(
        handle
            .forget_tombstone("lnk_0000000000000001", false)
            .unwrap(),
        ForgetTombstoneOutcome::Forgotten
    );

    // Damaged tombstones.json fails closed to true for tombstone_names_alias.
    fs::write(&tomb_path, "{corrupt").unwrap();
    assert!(tombstone_names_alias(&tomb_path, "any-host.test"));
}

#[test]
fn liveness_wall_clock_rollback_tunnel_retry_and_windows_manual_update_policy() {
    let clock = ManualLinkClock::new(1_000, 1_800_000_000_000);
    let mut tracker = LivenessTracker::new(clock, LivenessConfig::default());
    tracker.register_link("lnk_0000000000000009");

    // Backward NTP clock adjustment must never panic or false-fail a healthy link.
    tracker.clock().adjust_wall_only(-120_000);
    tracker.clock().advance(5_000);
    let _ = tracker.tick();
    assert_eq!(tracker.sleep_jumps_detected(), 0);
    assert!(matches!(
        tracker.snapshot("lnk_0000000000000009").unwrap().state,
        ocx_host::link_runtime::LinkHealthState::Healthy { .. }
    ));

    // Home -R retry delays match HOME_TUNNEL_RETRY_POLICY in src/link/tunnel-state.ts.
    assert_eq!(
        home_failed_retry_delay_ms(TunnelFailure::Timeout, 0),
        Some(60_000)
    );
    assert_eq!(
        home_failed_retry_delay_ms(TunnelFailure::Forward, 3),
        Some(60_000)
    );
    assert_eq!(
        home_failed_retry_delay_ms(TunnelFailure::Auth, 0),
        Some(300_000)
    );
    assert_eq!(home_failed_retry_delay_ms(TunnelFailure::Hostkey, 0), None);

    // Windows auto-update is refused as WindowsManualOnly; manual update is admitted.
    let home = TestHome::new("p16_windows_update_policy");
    let mut coord = ChildUpdateCoordinator::open(
        home.dir.join("link").join("child-update-dispatch.json"),
        UpdateBackoffConfig::default(),
    )
    .unwrap();
    let win_cand = ChildUpdateCandidate {
        link_id: "lnk_000000000000000e".to_owned(),
        current_version: "2.99.0".to_owned(),
        target_version: "2.100.0".to_owned(),
        platform: RemotePlatform::Windows,
        idle: true,
    };
    assert_eq!(
        coord
            .prepare_dispatch(
                DispatchContext {
                    batch_id: "win-auto",
                    home_version: "2.100.0",
                    mode: ChildUpdateMode::AutoWhenIdle,
                    trigger: UpdateTrigger::Auto,
                    now_ms: 1_000,
                },
                &win_cand,
            )
            .unwrap(),
        PrepareDispatchResult::Skipped(UpdateRefusalReason::WindowsManualOnly)
    );
    assert!(matches!(
        coord
            .prepare_dispatch(
                DispatchContext {
                    batch_id: "win-manual",
                    home_version: "2.100.0",
                    mode: ChildUpdateMode::AutoWhenIdle,
                    trigger: UpdateTrigger::Manual,
                    now_ms: 2_000,
                },
                &win_cand,
            )
            .unwrap(),
        PrepareDispatchResult::ReadyToSend(_)
    ));
}
