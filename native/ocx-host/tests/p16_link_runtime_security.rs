//! Security, CAS, symlink refusal, and parser edge-case regressions for Wave 6K (`link_runtime`).

mod common;

use std::fs;

use common::TestHome;
use ocx_host::link_runtime::{
    LinkChildKind, LinkDirection, LinkRecord, LinkStore, LinkStoreError, LinkStoreHandle,
    RemotePlatform, StrictSemver, parse_link_store, write_link_store,
};
#[cfg(unix)]
use ocx_host::link_runtime::{PrivateFsError, read_link_store};

fn hub_record(id: &str, alias: &str) -> LinkRecord {
    LinkRecord {
        id: id.to_owned(),
        alias: alias.to_owned(),
        direction: LinkDirection::HubInitiated,
        host_key_fingerprint: Some("SHA256:ABCDEFGHIJKLMNOPQRSTUV".to_owned()),
        tunnel_port: 20_100,
        api_key_id: "key-ref-001".to_owned(),
        created_at: "2027-01-02T12:00:00.000Z".to_owned(),
        remote_platform: Some(RemotePlatform::Posix),
        child_kind: Some(LinkChildKind::Full),
        routes: None,
        explicit_route: None,
        exclusive: None,
        lease: None,
        overrides: None,
    }
}

#[test]
fn store_enforces_ref_only_api_key_id_cas_non_ascii_safety_and_symlink_refusal() {
    let home = TestHome::new("p16_store_security_cas");
    let link_dir = home.dir.join("link");
    let store_path = link_dir.join("links.json");
    let handle = LinkStoreHandle::new(&store_path);

    let mut bad_record = hub_record("lnk_0123456789abcdef", "alpha.test");
    bad_record.api_key_id = format!("ocx_data_{}", "ab".repeat(20));
    let bad_store = LinkStore {
        version: 1,
        listener_port: Some(20_100),
        links: vec![bad_record],
    };
    assert!(matches!(
        write_link_store(&store_path, &bad_store),
        Err(LinkStoreError::InvalidSchema(_))
    ));

    let rev0 = handle.load().expect("load missing store");
    let store_v1 = LinkStore {
        version: 1,
        listener_port: Some(20_100),
        links: vec![hub_record("lnk_0123456789abcdef", "alpha.test")],
    };
    let rev1 = handle.compare_and_swap(rev0.revision, &store_v1).unwrap();
    assert!(rev1.seq > rev0.revision.seq);

    let store_v2 = LinkStore {
        version: 1,
        listener_port: Some(20_100),
        links: vec![hub_record("lnk_1111111111111111", "beta.test")],
    };
    assert!(matches!(
        handle.compare_and_swap(rev0.revision, &store_v2),
        Err(LinkStoreError::RevisionConflict { .. })
    ));

    let external_v2 = LinkStore {
        version: 1,
        listener_port: Some(20_200),
        links: vec![hub_record("lnk_2222222222222222", "gamma.test")],
    };
    write_link_store(&store_path, &external_v2).unwrap();
    assert!(matches!(
        handle.compare_and_swap(rev1, &store_v2),
        Err(LinkStoreError::RevisionConflict { .. })
    ));

    // Non-ASCII ISO-8601 timestamps must fail cleanly (never panic on UTF-8 slicing).
    for bad_ts in [
        "2027-01-aé",
        "2027-01-02T12:00:aé",
        "2027-01-02T12:00:00+0é:00",
    ] {
        let json = format!(
            r#"{{"version":1,"listenerPort":null,"links":[{{"id":"lnk_0123456789abcdef","alias":"a.test","direction":"hub-initiated","hostKeyFingerprint":"SHA256:ABCDEFGHIJKLMNOP","tunnelPort":20100,"apiKeyId":"k1","createdAt":"{bad_ts}"}}]}}"#
        );
        assert!(matches!(
            parse_link_store(&json),
            Err(LinkStoreError::InvalidSchema(_))
        ));
    }

    // 0-byte corrupt file on disk must conflict with a missing-file CAS revision.
    let zero_path = link_dir.join("zero-cas.json");
    let zero_handle = LinkStoreHandle::new(&zero_path);
    let zero_rev = zero_handle.load().unwrap();
    fs::create_dir_all(&link_dir).unwrap();
    fs::write(&zero_path, b"").unwrap();
    assert!(matches!(
        zero_handle.compare_and_swap(zero_rev.revision, &store_v1),
        Err(LinkStoreError::RevisionConflict { .. })
    ));

    // SemVer Ord/Eq consistency across build metadata (SemVer 2.0.0 §10).
    let a = StrictSemver::parse("2.100.0+sha1").unwrap();
    let b = StrictSemver::parse("2.100.0+sha2").unwrap();
    assert_eq!(a.cmp(&b), std::cmp::Ordering::Equal);
    assert_eq!(a, b);

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let decoy = home.dir.join("decoy.json");
        fs::write(&decoy, "{}").unwrap();
        let sym_path = link_dir.join("links-sym.json");
        symlink(&decoy, &sym_path).unwrap();
        assert!(matches!(
            read_link_store(&sym_path),
            Err(LinkStoreError::Fs(PrivateFsError::SymlinkRefused(_)))
        ));
        assert!(matches!(
            write_link_store(&sym_path, &store_v1),
            Err(LinkStoreError::Fs(PrivateFsError::SymlinkRefused(_)))
        ));
    }
}

#[test]
fn liveness_post_sleep_probe_failure_heartbeat_and_degraded_miss_sync() {
    use ocx_host::link_runtime::{
        LinkHealthState, LivenessConfig, LivenessTracker, ManualLinkClock,
    };

    let clock = ManualLinkClock::new(10_000, 1_800_000_000_000);
    let mut tracker = LivenessTracker::new(clock, LivenessConfig::default());
    let link1 = "lnk_0000000000000011";
    let link2 = "lnk_0000000000000012";
    tracker.register_link(link1);
    tracker.register_link(link2);

    // Push link1 to Degraded with 4 misses (1 away from Offline threshold 5).
    for _ in 0..4 {
        tracker.record_probe_failure(link1);
    }
    assert_eq!(tracker.snapshot(link1).unwrap().consecutive_misses, 4);

    // Host sleeps, then a stale socket immediately reports probe failure BEFORE tick().
    tracker.clock().simulate_sleep(300_000, 500);
    let actions = tracker.record_probe_failure(link1);
    assert!(!actions.is_empty());
    assert!(matches!(
        tracker.snapshot(link1).unwrap().state,
        LinkHealthState::GraceProbe { .. }
    ));
    assert!(matches!(
        tracker.snapshot(link2).unwrap().state,
        LinkHealthState::GraceProbe { .. }
    ));

    // Recover both, sleep again, then heartbeat arrives on link1 BEFORE tick().
    tracker.record_heartbeat(link1);
    tracker.record_heartbeat(link2);
    tracker.clock().simulate_sleep(300_000, 500);
    let _ = tracker.record_heartbeat(link1);
    assert!(matches!(
        tracker.snapshot(link1).unwrap().state,
        LinkHealthState::Healthy { .. }
    ));
    assert!(matches!(
        tracker.snapshot(link2).unwrap().state,
        LinkHealthState::GraceProbe { .. }
    ));
    // Subsequent tick must NOT bounce freshly confirmed link1 into GraceProbe.
    tracker.clock().advance(1_000);
    let _ = tracker.tick();
    assert!(matches!(
        tracker.snapshot(link1).unwrap().state,
        LinkHealthState::Healthy { .. }
    ));

    // Silence -> Degraded must keep snapshot.consecutive_misses in sync with state.
    tracker.clock().advance(45_000);
    let _ = tracker.tick();
    let snap = tracker.snapshot(link1).unwrap();
    assert_eq!(snap.consecutive_misses, 1);
    assert!(matches!(
        snap.state,
        LinkHealthState::Degraded {
            consecutive_misses: 1,
            ..
        }
    ));
}

#[test]
fn child_update_journal_cross_version_lock_monotonic_phases_and_pruning() {
    use ocx_host::link_runtime::child_update_journal::{
        MAX_RETAINED_SETTLED_ENTRIES, read_dispatch_journal,
    };
    use ocx_host::link_runtime::{
        AccountAuthKind, CODEX_APP_SERVER_PROVIDER_ID, CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED,
        ChildUpdateCandidate, ChildUpdateCoordinator, ChildUpdateError, ChildUpdateMode,
        DispatchContext, DispatchOutcome, DispatchPhaseKind, FailoverTrigger,
        OPENAI_CODEX_POOL_PROVIDER_ID, PrepareDispatchResult, RouteAccountTarget,
        SiwcFailoverPolicy, SiwcFailoverVerdict, UpdateBackoffConfig, UpdateRefusalReason,
        UpdateTrigger, evaluate_siwc_failover,
    };

    let home = TestHome::new("p16_journal_hardening");
    let journal_path = home.dir.join("link").join("child-update-dispatch.json");
    let mut coord =
        ChildUpdateCoordinator::open(&journal_path, UpdateBackoffConfig::default()).unwrap();
    let link_a = "lnk_00000000000000aa";
    let cand_v1 = ChildUpdateCandidate {
        link_id: link_a.to_owned(),
        current_version: "2.99.0".to_owned(),
        target_version: "2.100.0".to_owned(),
        platform: RemotePlatform::Posix,
        idle: true,
    };
    let cand_v2 = ChildUpdateCandidate {
        target_version: "2.101.0".to_owned(),
        ..cand_v1.clone()
    };

    // Unsettled dispatch for 2.100.0 blocks cross-version dispatch for 2.101.0 on same link.
    let PrepareDispatchResult::ReadyToSend(permit) = coord
        .prepare_dispatch(
            DispatchContext {
                batch_id: "b1",
                home_version: "2.100.0",
                mode: ChildUpdateMode::AutoWhenIdle,
                trigger: UpdateTrigger::Auto,
                now_ms: 1_000,
            },
            &cand_v1,
        )
        .unwrap()
    else {
        panic!("expected permit");
    };
    assert_eq!(
        coord
            .prepare_dispatch(
                DispatchContext {
                    batch_id: "b2",
                    home_version: "2.101.0",
                    mode: ChildUpdateMode::AutoWhenIdle,
                    trigger: UpdateTrigger::Auto,
                    now_ms: 2_000,
                },
                &cand_v2,
            )
            .unwrap(),
        PrepareDispatchResult::Skipped(UpdateRefusalReason::AlreadyJournaled {
            phase: DispatchPhaseKind::IntentPersisted,
        })
    );

    // Duplicate settle_dispatch is idempotent (no double backoff) and mark_dispatched cannot regress.
    coord
        .settle_dispatch(&permit, DispatchOutcome::Offline, 3_000)
        .unwrap();
    let after_first = coord.backoff_for(link_a).unwrap().clone();
    coord
        .settle_dispatch(&permit, DispatchOutcome::Offline, 4_000)
        .unwrap();
    assert_eq!(coord.backoff_for(link_a).unwrap(), &after_first);
    assert!(matches!(
        coord.mark_dispatched(&permit, 5_000),
        Err(ChildUpdateError::InvalidPhaseTransition {
            from: DispatchPhaseKind::Settled,
            to: DispatchPhaseKind::Dispatched,
            ..
        })
    ));

    // Settled entry cap prunes oldest settled rows while keeping unsettled ones.
    let link_b = "lnk_00000000000000bb";
    let cand_b = ChildUpdateCandidate {
        link_id: link_b.to_owned(),
        current_version: "2.99.0".to_owned(),
        target_version: "2.100.0".to_owned(),
        platform: RemotePlatform::Posix,
        idle: true,
    };
    for i in 0..(MAX_RETAINED_SETTLED_ENTRIES + 5) {
        let PrepareDispatchResult::ReadyToSend(p) = coord
            .prepare_dispatch(
                DispatchContext {
                    batch_id: &format!("prune-{i}"),
                    home_version: "2.100.0",
                    mode: ChildUpdateMode::AutoWhenIdle,
                    trigger: UpdateTrigger::Manual,
                    now_ms: 10_000 + i as i64,
                },
                &cand_b,
            )
            .unwrap()
        else {
            panic!("expected permit for prune-{i}");
        };
        coord
            .settle_dispatch(&p, DispatchOutcome::Succeeded, 10_000 + i as i64)
            .unwrap();
    }
    assert_eq!(coord.journal().entries.len(), MAX_RETAINED_SETTLED_ENTRIES);

    // Forged idempotency_key in journal fails validation on read.
    let mut forged = coord.journal().clone();
    forged.entries[0].idempotency_key = "0".repeat(64);
    let forged_path = home.dir.join("link").join("forged-journal.json");
    fs::write(&forged_path, serde_json::to_vec(&forged).unwrap()).unwrap();
    assert!(matches!(
        read_dispatch_journal(&forged_path),
        Err(ChildUpdateError::InvalidJournal(_))
    ));

    // P2-1: codex-app-server (even ApiKey) never falls back to openai-codex OAuth pool.
    let cas_api = RouteAccountTarget {
        provider_id: CODEX_APP_SERVER_PROVIDER_ID.to_owned(),
        account_id: "cas-apikey".to_owned(),
        auth_kind: AccountAuthKind::ApiKey,
        is_explicit_combo_target: false,
    };
    let oauth_pool = RouteAccountTarget {
        provider_id: OPENAI_CODEX_POOL_PROVIDER_ID.to_owned(),
        account_id: "pool-1".to_owned(),
        auth_kind: AccountAuthKind::OAuthPool,
        is_explicit_combo_target: true,
    };
    assert!(matches!(
        evaluate_siwc_failover(
            &cas_api,
            &oauth_pool,
            FailoverTrigger::RateLimit,
            SiwcFailoverPolicy::default(),
        ),
        SiwcFailoverVerdict::Blocked {
            status: 403,
            code: CODEX_APP_SERVER_SIWC_ROTATION_BLOCKED,
            ..
        }
    ));
}
