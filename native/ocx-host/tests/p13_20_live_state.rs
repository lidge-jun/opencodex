mod common;

use std::fs;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

use ocx_config::{
    CONFIG_FILENAME, ConfigMutationLock, GenerationObservation, LoadSource,
    OPENAI_PROVIDER_TIER_VERSION, WriteOptions, mutate_config_file_str,
};
use ocx_host::live_state::{LiveConfigState, ReloadErrorKind, ReloadOutcome};
use tokio_util::sync::CancellationToken;

use common::TestHome;

fn sample_config(port: u16, extra_key: &str) -> String {
    format!(
        r#"{{
  "port": {port},
  "defaultProvider": "openai",
  "openaiProviderTierVersion": {OPENAI_PROVIDER_TIER_VERSION},
  "providers": {{
    "openai": {{
      "adapter": "openai-responses",
      "baseUrl": "https://chatgpt.com/backend-api/codex",
      "authMode": "forward",
      "codexAccountMode": "pool"
    }}
  }},
  "xPreserveMe": "{extra_key}"
}}
"#
    )
}

#[test]
fn loads_default_when_missing_and_skips_noop_reloads() {
    let home = TestHome::new("p13_20_default_noop");
    let state = LiveConfigState::load(&home.dir).expect("absent config loads default");

    let snap1 = state.snapshot();
    assert_eq!(snap1.revision, 1);
    assert_eq!(snap1.source, LoadSource::Default);
    assert_eq!(snap1.generation, GenerationObservation::Absent);
    assert_eq!(snap1.view.port, 10100);
    assert!(snap1.raw_sha256.is_none());

    let outcome = state.reload_if_changed();
    assert_eq!(
        outcome,
        ReloadOutcome::Unchanged {
            revision: 1,
            generation: GenerationObservation::Absent,
        }
    );
    let snap2 = state.snapshot();
    assert!(Arc::ptr_eq(&snap1, &snap2));
    assert_eq!(state.status().noop_count, 1);
    assert_eq!(state.status().reload_count, 0);
}

#[test]
fn in_flight_reader_sees_consistent_snapshot_across_atomic_reload() {
    let home = TestHome::new("p13_20_atomic_arc");
    let cfg_path = home.dir.join(CONFIG_FILENAME);
    fs::write(&cfg_path, sample_config(10101, "v1")).expect("write v1");

    let state = Arc::new(LiveConfigState::load(&home.dir).expect("load v1"));
    let in_flight = state.snapshot();
    assert_eq!(in_flight.revision, 1);
    assert_eq!(in_flight.view.port, 10101);

    let write_outcome = mutate_config_file_str(
        &home.dir,
        r#"{"port": 10202, "xPreserveMe": "v2"}"#,
        WriteOptions::default(),
    )
    .expect("mutate to v2");
    assert_eq!(write_outcome.generation(), 1);

    let reload = state.reload_if_changed();
    assert_eq!(
        reload,
        ReloadOutcome::Reloaded {
            previous_revision: 1,
            revision: 2,
            generation: GenerationObservation::Ready(1),
        }
    );

    // Existing in-flight Arc retains v1 completely untouched.
    assert_eq!(in_flight.revision, 1);
    assert_eq!(in_flight.view.port, 10101);

    // New readers observe v2 and no-op reloads keep the same Arc pointer.
    let updated = state.snapshot();
    assert_eq!(updated.revision, 2);
    assert_eq!(updated.view.port, 10202);
    assert_eq!(updated.generation, GenerationObservation::Ready(1));
    assert!(!Arc::ptr_eq(&in_flight, &updated));

    assert_eq!(
        state.reload_if_changed(),
        ReloadOutcome::Unchanged {
            revision: 2,
            generation: GenerationObservation::Ready(1),
        }
    );
    assert!(Arc::ptr_eq(&updated, &state.snapshot()));
}

#[test]
fn detects_same_length_in_place_edit_even_without_generation_bump() {
    let home = TestHome::new("p13_20_same_len_sha256");
    let cfg_path = home.dir.join(CONFIG_FILENAME);
    let raw_v1 = sample_config(10101, "alpha");
    let raw_v2 = sample_config(10102, "alpha");
    assert_eq!(raw_v1.len(), raw_v2.len());

    fs::write(&cfg_path, &raw_v1).expect("write v1");
    let state = LiveConfigState::load(&home.dir).expect("load v1");
    assert_eq!(state.snapshot().view.port, 10101);

    // Back-to-back write of identical byte length may share filesystem mtime.
    fs::write(&cfg_path, &raw_v2).expect("write v2");
    let reload = state.reload_if_changed();
    assert_eq!(
        reload,
        ReloadOutcome::Reloaded {
            previous_revision: 1,
            revision: 2,
            generation: GenerationObservation::Absent,
        }
    );
    assert_eq!(state.snapshot().view.port, 10102);
}

#[test]
fn keeps_last_known_good_on_corrupt_json_and_newer_tier_version_without_touching_disk() {
    let home = TestHome::new("p13_20_fail_closed_lkg");
    let cfg_path = home.dir.join(CONFIG_FILENAME);
    let valid_v1 = sample_config(10303, "good");
    fs::write(&cfg_path, &valid_v1).expect("write valid v1");

    let state = LiveConfigState::load(&home.dir).expect("load valid v1");
    let lkg = state.snapshot();
    assert_eq!(lkg.view.port, 10303);

    // Corrupt JSON: keep last-known-good, record CorruptJson, leave file bytes/mtime intact.
    let corrupt_text = r#"{"port": 10999, "providers": {"#;
    fs::write(&cfg_path, corrupt_text).expect("write corrupt");
    let corrupt_mtime = fs::metadata(&cfg_path).unwrap().modified().unwrap();

    match state.reload_if_changed() {
        ReloadOutcome::KeptLastKnownGood { revision, error } => {
            assert_eq!(revision, 1);
            assert_eq!(error.kind, ReloadErrorKind::CorruptJson);
            assert!(error.observed_sha256.is_some());
        }
        other => panic!("expected KeptLastKnownGood on corrupt JSON, got {other:?}"),
    }
    assert!(Arc::ptr_eq(&lkg, &state.snapshot()));
    assert_eq!(fs::read_to_string(&cfg_path).unwrap(), corrupt_text);
    assert_eq!(
        fs::metadata(&cfg_path).unwrap().modified().unwrap(),
        corrupt_mtime
    );

    // Newer openaiProviderTierVersion: keep last-known-good, record NewerVersion, leave disk untouched.
    let newer_text = format!(
        r#"{{
  "port": 10404,
  "openaiProviderTierVersion": {},
  "providers": {{}}
}}
"#,
        OPENAI_PROVIDER_TIER_VERSION + 5
    );
    fs::write(&cfg_path, &newer_text).expect("write newer version");
    let newer_mtime = fs::metadata(&cfg_path).unwrap().modified().unwrap();

    match state.reload_if_changed() {
        ReloadOutcome::KeptLastKnownGood { revision, error } => {
            assert_eq!(revision, 1);
            assert_eq!(
                error.kind,
                ReloadErrorKind::NewerVersion {
                    field: "openaiProviderTierVersion".to_owned(),
                    found: (OPENAI_PROVIDER_TIER_VERSION + 5).to_string(),
                    supported: OPENAI_PROVIDER_TIER_VERSION,
                }
            );
            assert!(error.message.contains("was not changed"));
        }
        other => panic!("expected KeptLastKnownGood on newer version, got {other:?}"),
    }
    assert!(Arc::ptr_eq(&lkg, &state.snapshot()));
    assert_eq!(fs::read_to_string(&cfg_path).unwrap(), newer_text);
    assert_eq!(
        fs::metadata(&cfg_path).unwrap().modified().unwrap(),
        newer_mtime
    );
    assert_eq!(state.status().error_count, 2);
    assert!(state.status().last_error.is_some());

    // Restoring exact original valid bytes clears last_error without bumping revision.
    fs::write(&cfg_path, &valid_v1).expect("restore valid v1");
    assert_eq!(
        state.reload_if_changed(),
        ReloadOutcome::Unchanged {
            revision: 1,
            generation: GenerationObservation::Absent,
        }
    );
    assert!(state.status().last_error.is_none());
    assert!(Arc::ptr_eq(&lkg, &state.snapshot()));

    // Writing a new valid version transitions cleanly to revision 2.
    fs::write(&cfg_path, sample_config(10505, "recovered")).expect("write v2");
    assert_eq!(
        state.reload_if_changed(),
        ReloadOutcome::Reloaded {
            previous_revision: 1,
            revision: 2,
            generation: GenerationObservation::Absent,
        }
    );
    assert_eq!(state.snapshot().view.port, 10505);
    assert!(state.status().last_error.is_none());
}

#[test]
fn load_or_default_survives_corrupt_initial_file_without_modifying_disk() {
    let home = TestHome::new("p13_20_load_or_default");
    let cfg_path = home.dir.join(CONFIG_FILENAME);
    let broken = "{not valid json";
    fs::write(&cfg_path, broken).expect("write broken");

    let state = LiveConfigState::load_or_default(&home.dir);
    assert_eq!(state.snapshot().source, LoadSource::Default);
    assert_eq!(state.status().error_count, 1);
    assert_eq!(
        state.status().last_error.as_ref().map(|e| &e.kind),
        Some(&ReloadErrorKind::CorruptJson)
    );
    assert_eq!(fs::read_to_string(&cfg_path).unwrap(), broken);
}

#[test]
fn defers_reload_when_mutation_db_is_unavailable_and_recovers_after_commit() {
    let home = TestHome::new("p13_20_lock_busy");
    let cfg_path = home.dir.join(CONFIG_FILENAME);
    fs::write(&cfg_path, sample_config(10601, "before")).expect("write initial");

    let state = LiveConfigState::load(&home.dir).expect("load initial");
    let lkg = state.snapshot();

    // Uncommitted initial mutation transaction makes generation observation unavailable.
    let lock = ConfigMutationLock::acquire(&home.dir).expect("acquire mutation lock");
    let next_gen = lock.bump_generation().expect("bump gen");
    assert_eq!(next_gen, 1);

    match state.reload_if_changed() {
        ReloadOutcome::KeptLastKnownGood { revision, error } => {
            assert_eq!(revision, 1);
            assert!(matches!(
                error.kind,
                ReloadErrorKind::GenerationUnavailable { .. }
            ));
        }
        other => panic!("expected unavailable KeptLastKnownGood, got {other:?}"),
    }
    assert!(Arc::ptr_eq(&lkg, &state.snapshot()));

    fs::write(&cfg_path, sample_config(10602, "after")).expect("write committed config");
    lock.commit().expect("commit mutation lock");

    assert_eq!(
        state.reload_if_changed(),
        ReloadOutcome::Reloaded {
            previous_revision: 1,
            revision: 2,
            generation: GenerationObservation::Ready(1),
        }
    );
    assert_eq!(state.snapshot().view.port, 10602);
    assert!(state.status().last_error.is_none());
}

#[test]
fn concurrent_readers_never_observe_torn_snapshot_during_reloads() {
    let home = TestHome::new("p13_20_concurrent_readers");
    let cfg_path = home.dir.join(CONFIG_FILENAME);
    fs::write(&cfg_path, sample_config(10700, "p10700")).expect("write initial");

    let state = Arc::new(LiveConfigState::load(&home.dir).expect("load initial"));
    let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));

    let mut handles = Vec::new();
    for _ in 0..4 {
        let reader_state = Arc::clone(&state);
        let reader_stop = Arc::clone(&stop);
        handles.push(thread::spawn(move || {
            let mut reads = 0u64;
            while !reader_stop.load(std::sync::atomic::Ordering::Relaxed) {
                let snap = reader_state.snapshot();
                let port = snap.view.port;
                let tag = snap
                    .document
                    .doc()
                    .root()
                    .as_object()
                    .and_then(|o| o.get("xPreserveMe"))
                    .and_then(|v| v.as_str())
                    .expect("xPreserveMe present");
                assert_eq!(tag, format!("p{port}"));
                reads += 1;
            }
            reads
        }));
    }

    for step in 1..=15u16 {
        let port = 10700 + step;
        fs::write(&cfg_path, sample_config(port, &format!("p{port}"))).expect("write step");
        let outcome = state.reload_if_changed();
        assert!(matches!(outcome, ReloadOutcome::Reloaded { .. }));
    }

    stop.store(true, std::sync::atomic::Ordering::Relaxed);
    for handle in handles {
        let reads = handle.join().expect("reader thread joined");
        assert!(reads > 0);
    }
    assert_eq!(state.snapshot().view.port, 10715);
    assert_eq!(state.snapshot().revision, 16);
}

#[tokio::test]
async fn watch_until_cancelled_reloads_and_stops_cleanly() {
    let home = TestHome::new("p13_20_watch_cancel");
    let cfg_path = home.dir.join(CONFIG_FILENAME);
    fs::write(&cfg_path, sample_config(10801, "w1")).expect("write w1");

    let state = Arc::new(LiveConfigState::load(&home.dir).expect("load w1"));
    let cancel = CancellationToken::new();

    let watch_state = Arc::clone(&state);
    let watch_cancel = cancel.clone();
    let watch_fut = async move {
        watch_state
            .watch_until_cancelled(Duration::from_millis(20), watch_cancel)
            .await;
    };

    let driver_fut = async {
        tokio::time::sleep(Duration::from_millis(30)).await;
        mutate_config_file_str(&home.dir, r#"{"port": 10802}"#, WriteOptions::default())
            .expect("mutate w2");

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        while state.snapshot().view.port != 10802 && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
        assert_eq!(state.snapshot().view.port, 10802);
        assert_eq!(state.snapshot().generation, GenerationObservation::Ready(1));
        cancel.cancel();
    };

    tokio::join!(watch_fut, driver_fut);
}

#[tokio::test]
async fn watch_until_cancelled_clamps_zero_interval_without_panicking() {
    let home = TestHome::new("p13_20_watch_zero");
    let state = Arc::new(LiveConfigState::load(&home.dir).expect("load default"));
    let cancel = CancellationToken::new();
    cancel.cancel();
    state.watch_until_cancelled(Duration::ZERO, cancel).await;
}

#[test]
fn refreshes_snapshot_generation_after_recovery_even_when_config_bytes_match() {
    let home = TestHome::new("p13_20_gen_refresh");
    let cfg_path = home.dir.join(CONFIG_FILENAME);
    fs::write(&cfg_path, sample_config(10901, "same")).expect("write cfg");

    let lock = ConfigMutationLock::acquire(&home.dir).expect("acquire lock");
    let state = LiveConfigState::load_or_default(&home.dir);
    assert!(matches!(
        state.snapshot().generation,
        GenerationObservation::Unavailable { .. }
    ));

    lock.bump_generation().expect("bump");
    lock.commit().expect("commit");

    assert_eq!(
        state.reload_if_changed(),
        ReloadOutcome::Reloaded {
            previous_revision: 1,
            revision: 2,
            generation: GenerationObservation::Ready(1),
        }
    );
    assert_eq!(state.snapshot().generation, GenerationObservation::Ready(1));

    // Generation-only bump without changing config.json bytes updates snapshot.generation on no-op.
    let lock2 = ConfigMutationLock::acquire(&home.dir).expect("acquire lock 2");
    lock2.bump_generation().expect("bump 2");
    lock2.commit().expect("commit 2");
    assert_eq!(
        state.reload_if_changed(),
        ReloadOutcome::Unchanged {
            revision: 2,
            generation: GenerationObservation::Ready(2),
        }
    );
    assert_eq!(state.snapshot().generation, GenerationObservation::Ready(2));
}

#[cfg(unix)]
#[test]
fn dangling_symlink_keeps_last_known_good_instead_of_resetting_to_default() {
    let home = TestHome::new("p13_20_dangling_symlink");
    let cfg_path = home.dir.join(CONFIG_FILENAME);
    fs::write(&cfg_path, sample_config(10911, "valid")).expect("write cfg");

    let state = LiveConfigState::load(&home.dir).expect("load cfg");
    let lkg = state.snapshot();
    assert_eq!(lkg.view.port, 10911);

    fs::remove_file(&cfg_path).expect("remove cfg");
    std::os::unix::fs::symlink(home.dir.join("missing-target.json"), &cfg_path)
        .expect("create dangling symlink");

    match state.reload_if_changed() {
        ReloadOutcome::KeptLastKnownGood { revision, error } => {
            assert_eq!(revision, 1);
            assert_eq!(error.kind, ReloadErrorKind::Io);
            assert!(error.message.contains("dangling symlink"));
        }
        other => panic!("expected KeptLastKnownGood on dangling symlink, got {other:?}"),
    }
    assert!(Arc::ptr_eq(&lkg, &state.snapshot()));
}
