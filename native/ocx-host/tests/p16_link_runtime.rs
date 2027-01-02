//! PRD Phase 16b (P16-04..09 & P16-14) core integration tests:
//! - Live TS <-> Rust links.json and tombstones.json round-trip + atomic 0o600 permissions.
//! - Sleep-aware liveness grace probe vs genuine failure and zero-timer-when-0-links guarantee.
//! - Child-never-ahead-of-home version guard, failed-target suppression, bounded backoff,
//!   and crash-before/after-dispatch journal idempotency.

mod common;

use std::path::{Path, PathBuf};

use common::TestHome;
use ocx_host::link_runtime::{
    BACKOFF_MAX_MS, BACKOFF_MIN_MS, ChildUpdateCandidate, ChildUpdateCoordinator, ChildUpdateMode,
    DispatchContext, DispatchOutcome, DispatchPhaseKind, ExplicitRoute, LinkChildKind,
    LinkDirection, LinkHealthState, LinkLease, LinkOverrides, LinkRecord, LinkStore, LinkTombstone,
    LivenessAction, LivenessConfig, LivenessTracker, ManualLinkClock, OfflineReason,
    PrepareDispatchResult, ProbeReason, RecordTombstoneOutcome, RemotePlatform,
    TombstoneStoreHandle, UpdateBackoffConfig, UpdateRefusalReason, UpdateTrigger,
    VersionGuardOutcome, check_child_update_version, has_links, read_link_store, read_tombstones,
    write_link_store,
};
use serde_json::{Map, json};

fn repo_root() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .expect("native/")
        .parent()
        .expect("repo root")
        .to_path_buf()
}

fn sample_hub_record(id: &str, alias: &str) -> LinkRecord {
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
        routes: Some(vec![alias.to_owned(), format!("relay-{alias}")]),
        explicit_route: None,
        exclusive: None,
        lease: None,
        overrides: None,
    }
}

fn sample_tombstone(link_id: &str, alias: &str, attempt: Option<&str>) -> LinkTombstone {
    let mut ext = Map::new();
    ext.insert("futureField".to_owned(), json!({ "preserved": true }));
    LinkTombstone {
        link_id: link_id.to_owned(),
        alias: alias.to_owned(),
        host_key_fingerprint: "SHA256:ABCDEFGHIJKLMNOPQRSTUV".to_owned(),
        remote_platform: Some(RemotePlatform::Posix),
        routes: Some(vec![alias.to_owned(), format!("relay-{alias}")]),
        explicit_route: None,
        exclusive: None,
        revoked_at: "2027-01-02T12:30:00.000Z".to_owned(),
        attempt: attempt.map(str::to_owned),
        ext: Some(ext),
    }
}

fn cand(id: &str, cur: &str, target: &str) -> ChildUpdateCandidate {
    ChildUpdateCandidate {
        link_id: id.to_owned(),
        current_version: cur.to_owned(),
        target_version: target.to_owned(),
        platform: RemotePlatform::Posix,
        idle: true,
    }
}

#[test]
fn store_and_tombstones_live_ts_rust_round_trip_and_permissions() {
    let home = TestHome::new("p16_ts_rust_roundtrip");
    let link_dir = home.dir.join("link");
    let store_path = link_dir.join("links.json");
    let tomb_path = link_dir.join("tombstones.json");

    let exclusive_link = LinkRecord {
        id: "lnk_1111222233334444".to_owned(),
        alias: "workstation-1".to_owned(),
        direction: LinkDirection::HubInitiated,
        host_key_fingerprint: Some("SHA256:ZYXWVUTSRQPONMLKJIHGFEDCBA".to_owned()),
        tunnel_port: 20_222,
        api_key_id: "data-key-ref-exclusive".to_owned(),
        created_at: "2027-01-02T12:05:00.000Z".to_owned(),
        remote_platform: Some(RemotePlatform::Posix),
        child_kind: Some(LinkChildKind::Ephemeral),
        routes: None,
        explicit_route: Some(ExplicitRoute {
            proxy_command: "/usr/bin/nc -X connect proxy.internal 443".to_owned(),
            user: "ubuntu".to_owned(),
            port: 2222,
            identity_file: Some("/home/ubuntu/.ssh/id_link".to_owned()),
        }),
        exclusive: Some(true),
        lease: None,
        overrides: Some(LinkOverrides {
            codex_desktop_authless: Some(true),
        }),
    };
    let leased_link = LinkRecord {
        id: "lnk_aaaabbbbccccdddd".to_owned(),
        alias: "vm-ephemeral-01".to_owned(),
        direction: LinkDirection::ClientInitiated,
        host_key_fingerprint: None,
        tunnel_port: 20_333,
        api_key_id: "lease-key-id-01".to_owned(),
        created_at: "2027-01-02T12:10:00.000Z".to_owned(),
        remote_platform: None,
        child_kind: Some(LinkChildKind::Ephemeral),
        routes: None,
        explicit_route: None,
        exclusive: None,
        lease: Some(LinkLease {
            instance_id: "vm-ephemeral-01".to_owned(),
            generation: 3,
            expires_at: "2027-01-03T12:10:00.000Z".to_owned(),
            key_fingerprint: "a".repeat(64),
        }),
        overrides: None,
    };

    let initial_store = LinkStore {
        version: 1,
        listener_port: Some(20_199),
        links: vec![
            sample_hub_record("lnk_0123456789abcdef", "alpha.example.test"),
            exclusive_link,
            leased_link,
        ],
    };
    write_link_store(&store_path, &initial_store).expect("rust write links.json");
    assert!(has_links(&store_path));

    let tomb_handle = TombstoneStoreHandle::new(&tomb_path);
    assert_eq!(
        tomb_handle
            .record_tombstone(sample_tombstone(
                "lnk_fedcba9876543210",
                "retired.example.test",
                Some("0123456789abcdef"),
            ))
            .expect("rust record tombstone"),
        RecordTombstoneOutcome::Recorded
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::symlink_metadata(&link_dir)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o700
        );
        assert_eq!(
            std::fs::symlink_metadata(&store_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
        assert_eq!(
            std::fs::symlink_metadata(&tomb_path)
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }

    let ts_script = r#"
import { readLinkStore, writeLinkStore } from "./src/link/store.ts";
import { readTombstones, recordTombstone } from "./src/link/tombstones.ts";

const storePath = process.env.TEST_STORE_PATH!;
const tombPath = process.env.TEST_TOMB_PATH!;

const store = readLinkStore(storePath);
if (store.links.length !== 3 || store.listenerPort !== 20199) {
  throw new Error(`unexpected links from Rust: ${JSON.stringify(store)}`);
}
store.links.push({
  id: "lnk_9999888877776666",
  alias: "ts-added.example.test",
  direction: "hub-initiated",
  hostKeyFingerprint: "SHA256:TSADDEDFINGERPRINT123456",
  tunnelPort: 20444,
  apiKeyId: "ts-key-ref-4",
  createdAt: "2027-01-02T12:15:00.000Z",
  remotePlatform: "windows",
});
writeLinkStore(storePath, store);

const tombs = readTombstones(tombPath);
if (tombs.tombstones.length !== 1 || tombs.tombstones[0]?.ext?.futureField?.preserved !== true) {
  throw new Error(`unexpected tombstones from Rust: ${JSON.stringify(tombs)}`);
}
const rec = recordTombstone({
  linkId: "lnk_5555666677778888",
  alias: "ts-tomb.example.test",
  hostKeyFingerprint: "SHA256:TSTOMBFINGERPRINT1234567",
  revokedAt: "2027-01-02T12:35:00.000Z",
  attempt: "abcdef0123456789",
  ext: { tsTag: 42 },
}, tombPath);
if (rec !== "recorded") throw new Error(`expected recorded, got ${rec}`);
"#;

    let out = common::process::command("bun")
        .current_dir(repo_root())
        .env("OPENCODEX_HOME", &home.dir)
        .env("TEST_STORE_PATH", &store_path)
        .env("TEST_TOMB_PATH", &tomb_path)
        .args(["-e", ts_script])
        .output()
        .expect("run bun TS round-trip");
    assert!(
        out.status.success(),
        "TS round-trip failed:\nstdout: {}\nstderr: {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );

    let reread_store = read_link_store(&store_path).expect("rust re-read TS links.json");
    assert_eq!(reread_store.links.len(), 4);
    assert_eq!(reread_store.links[3].id, "lnk_9999888877776666");
    assert_eq!(
        reread_store.links[3].remote_platform,
        Some(RemotePlatform::Windows)
    );

    let reread_tombs = read_tombstones(&tomb_path).expect("rust re-read TS tombstones.json");
    assert_eq!(reread_tombs.tombstones.len(), 2);
    assert_eq!(
        reread_tombs.tombstones[0].ext.as_ref().unwrap()["futureField"]["preserved"],
        json!(true)
    );
    assert_eq!(
        reread_tombs.tombstones[1].ext.as_ref().unwrap()["tsTag"],
        json!(42)
    );
}

#[test]
fn sleep_jump_enters_grace_probe_instead_of_false_failing_and_zero_links_spawn_zero_timers() {
    let clock = ManualLinkClock::new(10_000, 1_800_000_000_000);
    let mut tracker = LivenessTracker::new(clock, LivenessConfig::default());

    assert_eq!(tracker.link_count(), 0);
    assert!(!tracker.timer_active());
    assert_eq!(tracker.driver().total_armed(), 0);
    assert!(tracker.tick().is_empty());
    assert_eq!(tracker.driver().total_armed(), 0);

    tracker.register_link("lnk_0000000000000001");
    tracker.register_link("lnk_0000000000000002");
    assert!(tracker.timer_active());
    assert_eq!(tracker.driver().total_armed(), 1);

    tracker.clock().simulate_sleep(600_000, 1_000);
    let actions = tracker.tick();
    assert_eq!(tracker.sleep_jumps_detected(), 1);
    for id in ["lnk_0000000000000001", "lnk_0000000000000002"] {
        assert!(matches!(
            tracker.snapshot(id).unwrap().state,
            LinkHealthState::GraceProbe { .. }
        ));
        assert!(actions.contains(&LivenessAction::SendProbe {
            link_id: id.to_owned(),
            reason: ProbeReason::PostSleepGrace,
        }));
    }

    tracker.clock().advance(5_000);
    assert!(!tracker.record_heartbeat("lnk_0000000000000001").is_empty());
    assert!(matches!(
        tracker.snapshot("lnk_0000000000000001").unwrap().state,
        LinkHealthState::Healthy { .. }
    ));

    tracker.clock().advance(25_000);
    tracker.tick();
    assert!(matches!(
        tracker.snapshot("lnk_0000000000000002").unwrap().state,
        LinkHealthState::Offline {
            reason: OfflineReason::GraceProbeExpired,
            ..
        }
    ));

    tracker.clock().advance(45_000);
    tracker.tick();
    assert!(matches!(
        tracker.snapshot("lnk_0000000000000001").unwrap().state,
        LinkHealthState::Degraded { .. }
    ));
    tracker.clock().advance(260_000);
    tracker.tick();
    assert!(matches!(
        tracker.snapshot("lnk_0000000000000001").unwrap().state,
        LinkHealthState::Offline {
            reason: OfflineReason::HeartbeatTimeout,
            ..
        }
    ));

    tracker.sync_links(std::iter::empty::<&str>());
    assert!(!tracker.timer_active());
    assert_eq!(tracker.driver().active_count(), 0);
    assert_eq!(tracker.driver().total_disarmed(), 1);
}

#[test]
fn child_update_version_guard_failed_suppression_backoff_and_crash_idempotency() {
    assert_eq!(
        check_child_update_version("2.100.0", "2.99.0", "2.100.0"),
        Ok(VersionGuardOutcome::Eligible)
    );
    assert_eq!(
        check_child_update_version("2.100.0", "2.100.0", "2.100.0"),
        Ok(VersionGuardOutcome::UpToDate)
    );
    assert_eq!(
        check_child_update_version("2.100.0+sha1", "2.100.0+sha2", "2.100.0+sha1"),
        Ok(VersionGuardOutcome::UpToDate)
    );
    assert_eq!(
        check_child_update_version("2.100.0", "2.99.0", "2.99.0"),
        Err(UpdateRefusalReason::TargetMismatchWithHome)
    );
    assert_eq!(
        check_child_update_version("2.100.0", "2.99.0", "2.101.0"),
        Err(UpdateRefusalReason::TargetAheadOfHome)
    );
    assert_eq!(
        check_child_update_version("2.100.0", "2.101.0", "2.100.0"),
        Err(UpdateRefusalReason::ChildAheadOfHome)
    );
    assert_eq!(
        check_child_update_version("2.100.0", "2.99.5", "2.99.0"),
        Err(UpdateRefusalReason::DowngradeRefused)
    );

    let home = TestHome::new("p16_child_update_journal");
    let journal_path = home.dir.join("link").join("child-update-dispatch.json");
    let (link_a, link_b, link_c) = (
        "lnk_000000000000000a",
        "lnk_000000000000000b",
        "lnk_000000000000000c",
    );

    {
        let mut coord =
            ChildUpdateCoordinator::open(&journal_path, UpdateBackoffConfig::default()).unwrap();
        let ctx = DispatchContext {
            batch_id: "batch-001",
            home_version: "2.100.0",
            mode: ChildUpdateMode::AutoWhenIdle,
            trigger: UpdateTrigger::Auto,
            now_ms: 1_000_000,
        };
        let PrepareDispatchResult::ReadyToSend(_) = coord
            .prepare_dispatch(ctx, &cand(link_a, "2.99.0", "2.100.0"))
            .unwrap()
        else {
            panic!("expected permit for link_a");
        };
        let PrepareDispatchResult::ReadyToSend(permit_b) = coord
            .prepare_dispatch(ctx, &cand(link_b, "2.99.0", "2.100.0"))
            .unwrap()
        else {
            panic!("expected permit for link_b");
        };
        coord.mark_dispatched(&permit_b, 1_000_100).unwrap();
    }

    let mut coord2 =
        ChildUpdateCoordinator::open(&journal_path, UpdateBackoffConfig::default()).unwrap();
    let unsettled = coord2.unsettled_dispatches_for_recovery();
    assert_eq!(unsettled.len(), 2);
    assert_eq!(unsettled[0].phase, DispatchPhaseKind::IntentPersisted);
    assert_eq!(unsettled[1].phase, DispatchPhaseKind::Dispatched);

    let mut wire_sends = Vec::new();
    let summary = coord2
        .dispatch_batch(
            DispatchContext {
                batch_id: "batch-001",
                home_version: "2.100.0",
                mode: ChildUpdateMode::AutoWhenIdle,
                trigger: UpdateTrigger::Auto,
                now_ms: 1_005_000,
            },
            &[
                cand(link_a, "2.99.0", "2.100.0"),
                cand(link_b, "2.99.0", "2.100.0"),
                cand(link_c, "2.99.0", "2.100.0"),
            ],
            |permit| {
                wire_sends.push(permit.link_id.clone());
                Some(DispatchOutcome::Failed {
                    suppress_target: true,
                })
            },
        )
        .unwrap();
    assert_eq!(wire_sends, vec![link_c.to_owned()]);
    assert_eq!(summary.dispatched_links, vec![link_c.to_owned()]);
    assert_eq!(
        summary.skipped,
        vec![
            (
                link_a.to_owned(),
                UpdateRefusalReason::AlreadyJournaled {
                    phase: DispatchPhaseKind::IntentPersisted
                }
            ),
            (
                link_b.to_owned(),
                UpdateRefusalReason::AlreadyJournaled {
                    phase: DispatchPhaseKind::Dispatched
                }
            ),
        ]
    );

    let mut coord3 =
        ChildUpdateCoordinator::open(&journal_path, UpdateBackoffConfig::default()).unwrap();
    assert_eq!(coord3.suppressed_target(link_c), Some("2.100.0"));
    assert_eq!(
        coord3
            .prepare_dispatch(
                DispatchContext {
                    batch_id: "batch-002",
                    home_version: "2.100.0",
                    mode: ChildUpdateMode::AutoWhenIdle,
                    trigger: UpdateTrigger::Auto,
                    now_ms: 99_000_000,
                },
                &cand(link_c, "2.99.0", "2.100.0"),
            )
            .unwrap(),
        PrepareDispatchResult::Skipped(UpdateRefusalReason::TargetFailedBefore)
    );

    let link_d = "lnk_000000000000000d";
    let mut now = 2_000_000i64;
    let mut delays = Vec::new();
    for step in 0..3 {
        let PrepareDispatchResult::ReadyToSend(permit) = coord3
            .prepare_dispatch(
                DispatchContext {
                    batch_id: &format!("backoff-{step}"),
                    home_version: "2.101.0",
                    mode: ChildUpdateMode::AutoWhenIdle,
                    trigger: UpdateTrigger::Auto,
                    now_ms: now,
                },
                &cand(link_d, "2.99.0", "2.101.0"),
            )
            .unwrap()
        else {
            panic!("expected permit on attempt {step}");
        };
        coord3
            .settle_dispatch(&permit, DispatchOutcome::Offline, now)
            .unwrap();
        let rec = coord3.backoff_for(link_d).unwrap().clone();
        delays.push(rec.delay_ms);
        assert!(rec.delay_ms <= BACKOFF_MAX_MS);
        if step < 2 {
            assert!(matches!(
                coord3
                    .prepare_dispatch(
                        DispatchContext {
                            batch_id: &format!("backoff-early-{step}"),
                            home_version: "2.101.0",
                            mode: ChildUpdateMode::AutoWhenIdle,
                            trigger: UpdateTrigger::Auto,
                            now_ms: now + 1_000,
                        },
                        &cand(link_d, "2.99.0", "2.101.0"),
                    )
                    .unwrap(),
                PrepareDispatchResult::Skipped(UpdateRefusalReason::BackoffActive { .. })
            ));
        }
        now = rec.next_eligible_at_ms;
    }
    assert_eq!(
        delays,
        vec![BACKOFF_MIN_MS, BACKOFF_MIN_MS * 2, BACKOFF_MIN_MS * 4]
    );
    assert_eq!(
        coord3
            .prepare_dispatch(
                DispatchContext {
                    batch_id: "backoff-cap",
                    home_version: "2.101.0",
                    mode: ChildUpdateMode::AutoWhenIdle,
                    trigger: UpdateTrigger::Auto,
                    now_ms: now + 100_000,
                },
                &cand(link_d, "2.99.0", "2.101.0"),
            )
            .unwrap(),
        PrepareDispatchResult::Skipped(UpdateRefusalReason::AttemptLimitReached)
    );
}
