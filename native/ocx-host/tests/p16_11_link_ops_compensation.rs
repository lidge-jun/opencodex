use std::collections::BTreeSet;
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};

use ocx_host::link_supervisor::alias_lock::{
    ALIAS_LOCK_WAIT_MS, AliasLockErrorCode, AliasLockOptions, acquire_alias_lock,
    acquire_alias_lock_with_clock, alias_lock_path, try_acquire_alias_lock,
};
use ocx_host::link_supervisor::compensation::{
    CompensationHooks, CompensationOutcome, ReplayDecision, append_effect_mark,
    clear_compensation_failed, compensate_new_link, compensation_path, mark_compensation_failed,
    open_enroll_operation, open_revoke_operation, parse_compensation, read_compensation,
    replay_or_recover_enroll, replay_or_recover_revoke,
};
use ocx_host::link_supervisor::operations::{
    EffectMark, EffectPhase, EnrollReservation, JournalFullBound, LinkOperation,
    OPERATION_JOURNAL_MAX_RECENT_SETTLED, OPERATION_JOURNAL_MAX_SETTLED,
    OPERATION_JOURNAL_MAX_UNSETTLED, OPERATION_PRUNE_FLOOR_MS, OPERATION_REPLAY_MIN_MS,
    OPERATION_RETENTION_MS, OperationEffect, OperationKind, OperationState, OperationsJournal,
    ResolveOutcome, assert_room_for_new_operation, enroll_operation_digest, operation_digest,
    operations_journal_path, parse_operations_journal, prune_operations, read_operations_journal,
    resolve_link_operation, revoke_operation_digest, write_operations_journal,
};
use ocx_host::link_supervisor::ssh_argv::ExplicitRoute;
use ocx_host::link_supervisor::supervisor::{LinkDirection, LinkRecord, LinkStore};
use ocx_host::link_supervisor::{format_iso8601_utc, parse_iso8601_ms};
use serde_json::json;
use tokio_util::sync::CancellationToken;

const AT: &str = "2026-11-13T00:00:00.000Z";

fn temp_dir(label: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "ocx-p16-11-{label}-{}",
        ocx_host::security::generate_csprng_hex_token().unwrap()
    ));
    fs::create_dir_all(&dir).unwrap();
    dir
}

fn sample_enroll_op(id: &str) -> LinkOperation {
    LinkOperation {
        operation_id: id.to_owned(),
        kind: OperationKind::Enroll,
        alias: "pen-a".to_owned(),
        digest: "b".repeat(64),
        created_at: AT.to_owned(),
        updated_at: AT.to_owned(),
        state: OperationState::Open,
        reserved: Some(EnrollReservation {
            link_id: "lnk_00000000000000aa".to_owned(),
            api_key_id: "k-1".to_owned(),
            tunnel_port: None,
            explicit_route: None,
            exclusive: None,
        }),
        link_id: None,
        effects: Vec::new(),
        error: None,
        receipt: None,
        finished_at: None,
        resolved_at: None,
        child_residual: None,
    }
}

#[derive(Default)]
struct FakeHooks {
    keys: BTreeSet<String>,
    store: LinkStore,
    fail_revoke: bool,
    fail_stop: bool,
    fail_write: bool,
    still_valid_answer: bool,
    retirement_outstanding: bool,
    event_log: Vec<String>,
}

impl FakeHooks {
    fn new() -> Self {
        Self {
            still_valid_answer: true,
            ..Self::default()
        }
    }
}

impl CompensationHooks for FakeHooks {
    fn revoke_key_idempotent(&mut self, api_key_id: &str) -> bool {
        self.event_log.push(format!("revoke:{api_key_id}"));
        if self.fail_revoke {
            return false;
        }
        self.keys.remove(api_key_id);
        true
    }

    fn stop_link(&mut self, link_id: &str) -> Result<(), String> {
        self.event_log.push(format!("stop:{link_id}"));
        if self.fail_stop {
            Err("stop failed".to_owned())
        } else {
            Ok(())
        }
    }

    fn read_links(&self) -> Result<LinkStore, String> {
        Ok(self.store.clone())
    }

    fn write_links(&mut self, store: &LinkStore) -> Result<(), String> {
        self.event_log.push(format!("write:{}", store.links.len()));
        if self.fail_write {
            return Err("disk full".to_owned());
        }
        self.store = store.clone();
        Ok(())
    }

    fn still_valid(&self, _current: &LinkStore, _record: &LinkRecord) -> bool {
        self.still_valid_answer
    }

    fn retirement_outstanding(&self, _link_id: &str) -> bool {
        self.retirement_outstanding
    }
}

fn sample_link_record(id: &str, alias: &str, api_key_id: &str) -> LinkRecord {
    LinkRecord {
        id: id.to_owned(),
        alias: alias.to_owned(),
        direction: LinkDirection::HubInitiated,
        host_key_fingerprint: Some("SHA256:abcdefghijklmnopqrstu".to_owned()),
        tunnel_port: 19002,
        api_key_id: api_key_id.to_owned(),
        created_at: AT.to_owned(),
        routes: None,
        explicit_route: None,
        exclusive: None,
    }
}

#[test]
fn operations_journal_format_digest_validation_and_pruning() {
    let dir = temp_dir("journal");
    let path = operations_journal_path(&dir);

    // Missing file is empty; damaged file is an error.
    assert_eq!(read_operations_journal(&path).unwrap().operations.len(), 0);
    let damaged = dir.join("damaged.json");
    fs::write(&damaged, "{not json").unwrap();
    assert!(read_operations_journal(&damaged).is_err());

    // Exact TS enrollOperationDigest vector from tests/clients/link-explicit-route.test.ts:352
    let route = ExplicitRoute {
        proxy_command: "/usr/local/bin/pen pipe --node 7f3a9c --noise noise-pub-7f3a9c 22"
            .to_owned(),
        user: "ubuntu".to_owned(),
        port: 22,
        identity_file: None,
    };
    assert_eq!(
        enroll_operation_digest(
            "pen-7f3a9c",
            Some("SHA256:abcdefghijklmnopqrstu"),
            Some(&route),
            Some(true),
            false,
        ),
        "2ac5dbb274c7476f31fadaec0536751aea7dc5edb8285fb7e1df123f44236846"
    );
    assert_eq!(
        operation_digest(&json!({"b": 1, "a": {"d": 2}})),
        operation_digest(&json!({"a": {"d": 2}, "b": 1}))
    );

    // Atomic 0600 write & verbatim intent/done effect order preservation.
    let mut op = sample_enroll_op("op-1");
    op.effects = vec![
        EffectMark {
            effect: OperationEffect::KeyIssued,
            phase: EffectPhase::Intent,
            at: AT.to_owned(),
        },
        EffectMark {
            effect: OperationEffect::KeyIssued,
            phase: EffectPhase::Done,
            at: AT.to_owned(),
        },
        EffectMark {
            effect: OperationEffect::LinkRecorded,
            phase: EffectPhase::Intent,
            at: AT.to_owned(),
        },
    ];
    let journal = OperationsJournal {
        version: 1,
        operations: vec![op],
    };
    write_operations_journal(&path, &journal).unwrap();
    assert_eq!(read_operations_journal(&path).unwrap(), journal);
    let raw = fs::read_to_string(&path).unwrap();
    assert!(raw.ends_with('\n'));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            fs::metadata(&path).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    // Strict schema rejections.
    let bad_cases = [
        json!({"version": 1, "operations": [{"operationId": "op-1", "extra": 1}]}),
        json!({"version": 1, "operations": [sample_enroll_op("dup"), sample_enroll_op("dup")]}),
        json!({"version": 1, "operations": [{
            "operationId": "op-bad-port", "kind": "enroll", "alias": "pen-a",
            "digest": "b".repeat(64), "createdAt": AT, "updatedAt": AT, "state": "open",
            "reserved": {"linkId": "lnk_00000000000000aa", "apiKeyId": "k-1", "tunnelPort": 80},
            "effects": []
        }]}),
        json!({"version": 1, "operations": [{
            "operationId": "op-bad-route", "kind": "enroll", "alias": "pen-a",
            "digest": "b".repeat(64), "createdAt": AT, "updatedAt": AT, "state": "open",
            "reserved": {
                "linkId": "lnk_00000000000000aa", "apiKeyId": "k-1", "tunnelPort": 2200,
                "explicitRoute": {"proxyCommand": "/usr/bin/pen pipe", "user": "alice", "port": 22}
            },
            "effects": []
        }]}),
    ];
    for case in bad_cases {
        assert!(parse_operations_journal(&case.to_string()).is_err());
    }

    // Retention & burst bounds.
    let base_ms = parse_iso8601_ms(AT).unwrap();
    assert_eq!(OPERATION_REPLAY_MIN_MS, 2 * 3_600_000);
    assert_eq!(
        OPERATION_PRUNE_FLOOR_MS,
        2 * 3_600_000 + (ALIAS_LOCK_WAIT_MS as i64) + 60_000
    );

    let mut settled_ops = Vec::new();
    for i in 0..(OPERATION_JOURNAL_MAX_SETTLED + 3) {
        let mut entry = sample_enroll_op(&format!("done-{i}"));
        entry.state = OperationState::Committed;
        entry.finished_at = Some(format_iso8601_utc(base_ms + i as i64));
        settled_ops.push(entry);
    }
    let pruned = prune_operations(
        &OperationsJournal {
            version: 1,
            operations: settled_ops,
        },
        base_ms + OPERATION_PRUNE_FLOOR_MS + 60_000,
        |_| false,
    );
    assert_eq!(pruned.operations.len(), OPERATION_JOURNAL_MAX_SETTLED);
    assert!(pruned.operations.iter().all(|o| o.operation_id != "done-0"));
    assert!(pruned.operations.iter().any(|o| o.operation_id == "done-3"));

    let recent_burst: Vec<LinkOperation> = (0..OPERATION_JOURNAL_MAX_RECENT_SETTLED)
        .map(|i| {
            let mut e = sample_enroll_op(&format!("recent-{i}"));
            e.state = OperationState::FailedClean;
            e.finished_at = Some(format_iso8601_utc(base_ms - 60_000 + i as i64));
            e
        })
        .collect();
    let err = assert_room_for_new_operation(
        &OperationsJournal {
            version: 1,
            operations: recent_burst,
        },
        base_ms,
    )
    .unwrap_err();
    assert_eq!(err.bound, JournalFullBound::Recent);

    let unsettled_burst: Vec<LinkOperation> = (0..OPERATION_JOURNAL_MAX_UNSETTLED)
        .map(|i| sample_enroll_op(&format!("open-{i}")))
        .collect();
    let err2 = assert_room_for_new_operation(
        &OperationsJournal {
            version: 1,
            operations: unsettled_burst,
        },
        base_ms + OPERATION_RETENTION_MS,
    )
    .unwrap_err();
    assert_eq!(err2.bound, JournalFullBound::Unsettled);

    let _ = fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn alias_lock_excludes_case_insensitively_and_rejects_symlinks() {
    let dir = temp_dir("lock");
    let lock_dir = dir.join("locks");

    let mut first = try_acquire_alias_lock("pen-7f3a9c", &lock_dir)
        .unwrap()
        .expect("first acquire");
    assert!(
        try_acquire_alias_lock("PEN-7f3a9c", &lock_dir)
            .unwrap()
            .is_none()
    );

    // Distinct alias succeeds immediately.
    let mut other = try_acquire_alias_lock("pen-other", &lock_dir)
        .unwrap()
        .expect("other alias");
    other.release();

    // Deterministic wait & abort tests.
    let now = AtomicU64::new(0);
    let err = acquire_alias_lock_with_clock(
        "PEN-7f3a9c",
        &lock_dir,
        500,
        250,
        || now.load(Ordering::SeqCst),
        |ms| {
            now.fetch_add(ms, Ordering::SeqCst);
            async {}
        },
        || false,
    )
    .await
    .err()
    .expect("must time out busy");
    assert_eq!(err.code, AliasLockErrorCode::LinkAliasLockBusy);

    let aborted = AtomicBool::new(false);
    let ticks = AtomicUsize::new(0);
    let err_abort = acquire_alias_lock_with_clock(
        "pen-7f3a9c",
        &lock_dir,
        10_000,
        250,
        || (ticks.load(Ordering::SeqCst) as u64) * 250,
        |_| {
            if ticks.fetch_add(1, Ordering::SeqCst) + 1 == 2 {
                aborted.store(true, Ordering::SeqCst);
            }
            async {}
        },
        || aborted.load(Ordering::SeqCst),
    )
    .await
    .err()
    .expect("must abort");
    assert_eq!(err_abort.code, AliasLockErrorCode::LinkAliasLockAborted);

    // Release is idempotent and lets next holder succeed.
    first.release();
    first.release();
    let cancel = CancellationToken::new();
    let mut opts = AliasLockOptions::new(&lock_dir);
    opts.wait_ms = 0;
    opts.cancel = Some(cancel);
    let mut again = acquire_alias_lock("pen-7f3a9c", &opts).await.unwrap();
    again.release();

    // Symlinked lock path is refused, never followed.
    #[cfg(unix)]
    {
        let target = dir.join("elsewhere");
        fs::write(&target, "").unwrap();
        std::os::unix::fs::symlink(&target, alias_lock_path("pen-symlink", &lock_dir)).unwrap();
        let sym_err = try_acquire_alias_lock("pen-symlink", &lock_dir)
            .err()
            .expect("symlink refused");
        assert_eq!(sym_err.code, AliasLockErrorCode::LinkAliasLockFailed);
    }

    let _ = fs::remove_dir_all(&dir);
}

#[test]
fn deterministic_compensation_revokes_key_first_and_leaves_zero_orphans() {
    let dir = temp_dir("comp");
    let comp_file = compensation_path(&dir);
    let journal_path = operations_journal_path(&dir);
    let base_ms = parse_iso8601_ms(AT).unwrap();

    // Compensation store strict parse + fail-closed read.
    mark_compensation_failed("lnk_0123456789abcdef", AT, &comp_file).unwrap();
    assert_eq!(read_compensation(&comp_file).entries.len(), 1);
    clear_compensation_failed("lnk_0123456789abcdef", &comp_file).unwrap();
    assert!(read_compensation(&comp_file).entries.is_empty());
    assert!(parse_compensation(r#"{"version":1,"entries":{},"extra":true}"#).is_err());

    // 1. Key revocation MUST run before stopping/removing the link record; zero orphaned keys.
    let link = sample_link_record("lnk_0123456789abcdef", "pen-a", "key-new-1");
    let mut hooks = FakeHooks::new();
    hooks.keys.insert("key-new-1".to_owned());
    hooks.store.links.push(link.clone());
    assert_eq!(
        compensate_new_link(&mut hooks, &link, &comp_file, base_ms),
        CompensationOutcome::Clean
    );
    assert!(hooks.keys.is_empty());
    assert!(hooks.store.links.is_empty());
    assert_eq!(
        hooks.event_log,
        vec!["revoke:key-new-1", "stop:lnk_0123456789abcdef", "write:0"]
    );

    // 2. If key revoke fails, record is retained and compensation_failed is persisted.
    let mut fail_hooks = FakeHooks::new();
    fail_hooks.fail_revoke = true;
    fail_hooks.keys.insert("key-stuck".to_owned());
    let stuck = sample_link_record("lnk_fedcba9876543210", "pen-b", "key-stuck");
    assert_eq!(
        compensate_new_link(&mut fail_hooks, &stuck, &comp_file, base_ms),
        CompensationOutcome::CompensationFailed { phase: "revoke" }
    );
    assert_eq!(fail_hooks.store.links.len(), 1);
    assert!(
        read_compensation(&comp_file)
            .entries
            .contains_key("lnk_fedcba9876543210")
    );

    // 3. Idempotent resume across crash boundaries:
    // Crash after key_issued:done + link_recorded:done (before child_enrolled) -> failed_clean, 0 orphan keys.
    let digest = enroll_operation_digest(
        "pen-c",
        Some("SHA256:abcdefghijklmnopqrstu"),
        None,
        None,
        false,
    );
    open_enroll_operation(
        &journal_path,
        "op-crash-clean",
        "pen-c",
        &digest,
        EnrollReservation {
            link_id: "lnk_1111111111111111".to_owned(),
            api_key_id: "key-crash-1".to_owned(),
            tunnel_port: Some(20001),
            explicit_route: None,
            exclusive: None,
        },
        base_ms,
    )
    .unwrap();
    append_effect_mark(
        &journal_path,
        "op-crash-clean",
        OperationEffect::KeyIssued,
        EffectPhase::Intent,
        base_ms + 1,
    )
    .unwrap();
    append_effect_mark(
        &journal_path,
        "op-crash-clean",
        OperationEffect::KeyIssued,
        EffectPhase::Done,
        base_ms + 2,
    )
    .unwrap();
    append_effect_mark(
        &journal_path,
        "op-crash-clean",
        OperationEffect::LinkRecorded,
        EffectPhase::Intent,
        base_ms + 3,
    )
    .unwrap();
    append_effect_mark(
        &journal_path,
        "op-crash-clean",
        OperationEffect::LinkRecorded,
        EffectPhase::Done,
        base_ms + 4,
    )
    .unwrap();

    let mut rec_hooks = FakeHooks::new();
    rec_hooks.keys.insert("key-crash-1".to_owned());
    rec_hooks.store.links.push(sample_link_record(
        "lnk_1111111111111111",
        "pen-c",
        "key-crash-1",
    ));

    // Mismatched digest is refused before touching state.
    assert_eq!(
        replay_or_recover_enroll(
            &journal_path,
            &comp_file,
            &mut rec_hooks,
            "op-crash-clean",
            &"0".repeat(64),
            base_ms + 10
        )
        .unwrap(),
        ReplayDecision::Mismatch
    );
    assert_eq!(rec_hooks.keys.len(), 1);

    let ReplayDecision::Replayed(settled) = replay_or_recover_enroll(
        &journal_path,
        &comp_file,
        &mut rec_hooks,
        "op-crash-clean",
        &digest,
        base_ms + 20,
    )
    .unwrap() else {
        panic!("expected replayed settled op");
    };
    assert_eq!(settled.state, OperationState::FailedClean);
    assert!(rec_hooks.keys.is_empty());
    assert!(rec_hooks.store.links.is_empty());

    // Second replay is pure idempotent read (no extra hook calls).
    let calls_before = rec_hooks.event_log.len();
    let ReplayDecision::Replayed(again) = replay_or_recover_enroll(
        &journal_path,
        &comp_file,
        &mut rec_hooks,
        "op-crash-clean",
        &digest,
        base_ms + 30,
    )
    .unwrap() else {
        panic!("expected idempotent replay");
    };
    assert_eq!(again.state, OperationState::FailedClean);
    assert_eq!(rec_hooks.event_log.len(), calls_before);

    // 4. Revoke crash recovery: record removed after record_removed:intent -> committed;
    // unresolved residual/unknown can be resolved.
    let rev_digest = revoke_operation_digest("lnk_2222222222222222", false, false);
    open_revoke_operation(
        &journal_path,
        "op-rev-1",
        "pen-d",
        "lnk_2222222222222222",
        &rev_digest,
        base_ms + 40,
    )
    .unwrap();
    append_effect_mark(
        &journal_path,
        "op-rev-1",
        OperationEffect::RecordRemoved,
        EffectPhase::Intent,
        base_ms + 41,
    )
    .unwrap();
    let ReplayDecision::Replayed(rev_settled) = replay_or_recover_revoke(
        &journal_path,
        &rec_hooks,
        "op-rev-1",
        &rev_digest,
        base_ms + 50,
    )
    .unwrap() else {
        panic!("expected revoke replay");
    };
    assert_eq!(rev_settled.state, OperationState::Committed);
    assert_eq!(
        resolve_link_operation(&journal_path, "op-rev-1", base_ms + 60, |_| false).unwrap(),
        ResolveOutcome::NotResolvable
    );

    let _ = fs::remove_dir_all(&dir);
}
