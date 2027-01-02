#![forbid(unsafe_code)]

use ocx_credentials::auth_store::{read_auth_store, write_auth_store_atomic};
use ocx_credentials::codex_store::{read_codex_accounts, write_codex_accounts_atomic};
use ocx_credentials::lock::credential_bundle_lock_path;
use ocx_credentials::ownership::credential_engine_path;
use ocx_credentials::{
    CommitStatus, CredentialError, OwnershipClaim, RecoveryStepOutcome, RefreshProtocol,
    RefreshTarget, ReloadOutcome, SendOnceOutcome, TokenExchangeOutput, acquire_bundle_lock,
    credential_grant, initialize_or_claim_ownership, provider_policy, read_current_owner,
    recover_all_wal_records, try_acquire_bundle_lock, verify_shared_ownership,
};
use rusqlite::{Connection, OpenFlags};
use serde_json::{Map, json};
use std::sync::{Arc, Barrier};
use std::thread;
use std::time::Duration;
use tempfile::TempDir;

#[test]
fn step_1_returns_read_only_503_retryable_on_wrong_engine_or_stale_generation() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();

    // Uninitialized home -> ReadOnly 503 retryable, never relogin.
    let err = verify_shared_ownership(home, &OwnershipClaim::new("rust", 1))
        .expect_err("missing ownership db must return ReadOnly");
    assert!(err.is_read_only());
    assert!(err.is_retryable());
    assert!(!err.requires_relogin());
    assert_eq!(err.http_status(), Some(503));

    // TS owns generation 1 -> Rust gets ReadOnly 503 retryable.
    initialize_or_claim_ownership(home, "ts", 1).expect("ts claims ownership");
    assert_eq!(
        read_current_owner(home).expect("read owner"),
        Some(OwnershipClaim::new("ts", 1))
    );
    let protocol = RefreshProtocol::new(home, OwnershipClaim::new("rust", 1));
    let err_engine = protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-1", "rt-1"))
        .expect_err("rust must be refused while ts owns");
    assert!(matches!(
        err_engine,
        CredentialError::ReadOnly {
            actual_engine: Some(ref eng),
            actual_generation: Some(1),
            ..
        } if eng == "ts"
    ));
    assert_eq!(err_engine.http_status(), Some(503));
    assert!(err_engine.is_retryable());
    assert!(!err_engine.requires_relogin());

    // Rust takes over at generation 2 -> stale Rust worker at generation 1 gets ReadOnly 503.
    initialize_or_claim_ownership(home, "rust", 2).expect("rust claims gen 2");
    let err_gen = protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-1", "rt-1"))
        .expect_err("stale generation must be refused");
    assert!(err_gen.is_read_only());
    assert_eq!(err_gen.http_status(), Some(503));

    // Current Rust owner at generation 2 succeeds.
    let current_protocol = RefreshProtocol::new(home, OwnershipClaim::new("rust", 2));
    let checked = current_protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-1", "rt-1"))
        .expect("matching owner succeeds");
    assert_eq!(checked.proof().engine(), "rust");
    assert_eq!(checked.proof().generation(), 2);

    // Concurrent shared readers succeed under shared SQLite lock.
    let conn = Connection::open_with_flags(
        credential_engine_path(home),
        OpenFlags::SQLITE_OPEN_READ_WRITE,
    )
    .expect("open shared conn");
    conn.execute_batch("BEGIN DEFERRED; SELECT engine FROM engine_ownership WHERE singleton = 1;")
        .expect("hold shared read lock");
    verify_shared_ownership(home, &OwnershipClaim::new("rust", 2))
        .expect("second shared reader must succeed");
    conn.execute_batch("ROLLBACK").expect("release shared");
}

#[test]
fn step_1_respects_writer_epoch_fence_superseded() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();
    initialize_or_claim_ownership(home, "rust", 3).expect("claim rust gen 3");

    let fence = Connection::open(home.join("config-mutation.sqlite")).expect("open fence");
    fence
        .execute_batch(
            "CREATE TABLE home_writer_epoch (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), value INTEGER NOT NULL); \
             INSERT INTO home_writer_epoch (singleton, value) VALUES (1, 10);",
        )
        .expect("seed fence");
    drop(fence);

    let stale = OwnershipClaim::new("rust", 3).with_writer_epoch(9);
    let err = verify_shared_ownership(home, &stale).expect_err("superseded epoch must fail");
    assert!(err.is_read_only());
    assert_eq!(err.http_status(), Some(503));

    let fresh = OwnershipClaim::new("rust", 3).with_writer_epoch(10);
    verify_shared_ownership(home, &fresh).expect("matching epoch succeeds");

    // Holding an exclusive write lock on config-mutation.sqlite MUST fail closed with ReadOnly 503.
    let writer = Connection::open(home.join("config-mutation.sqlite")).expect("open writer");
    writer
        .execute_batch("BEGIN EXCLUSIVE;")
        .expect("begin exclusive");
    let busy_err = verify_shared_ownership(home, &fresh)
        .expect_err("busy writer-epoch fence must fail closed, never open");
    assert!(busy_err.is_read_only());
    assert_eq!(busy_err.http_status(), Some(503));
    writer.execute_batch("ROLLBACK;").expect("rollback");

    // Ownership generation must never regress, and a different engine cannot reuse the same generation.
    let reg_err = initialize_or_claim_ownership(home, "ts", 2)
        .expect_err("generation regression must be rejected");
    assert!(matches!(reg_err, CredentialError::InvalidInput(_)));
    let reuse_err = initialize_or_claim_ownership(home, "ts", 3)
        .expect_err("different engine reusing generation must be rejected");
    assert!(matches!(reuse_err, CredentialError::InvalidInput(_)));

    // Absent config-mutation.sqlite when expected_writer_epoch is Some MUST fail closed (ReadOnly 503).
    let tmp_absent = TempDir::new().expect("tempdir");
    initialize_or_claim_ownership(tmp_absent.path(), "rust", 1).expect("claim");
    let absent_fence_err = verify_shared_ownership(
        tmp_absent.path(),
        &OwnershipClaim::new("rust", 1).with_writer_epoch(1),
    )
    .expect_err("absent fence db must fail closed when writer epoch is required");
    assert!(absent_fence_err.is_read_only());
    assert_eq!(absent_fence_err.http_status(), Some(503));

    // recover_all_wal_records without valid ownership must return ReadOnly 503.
    let rec_err = recover_all_wal_records(home, &OwnershipClaim::new("ts", 3))
        .expect_err("non-owner recovery must be refused");
    assert!(rec_err.is_read_only());
    assert_eq!(rec_err.http_status(), Some(503));
}

#[test]
fn concurrent_refreshes_on_two_accounts_never_clobber_each_other() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path().to_path_buf();
    initialize_or_claim_ownership(&home, "rust", 1).expect("claim");

    let mut auth_root = Map::new();
    auth_root.insert(
        "kimi".to_owned(),
        json!({
            "activeAccountId": "acc-a",
            "accounts": [
                {
                    "id": "acc-a",
                    "loginId": "la",
                    "credential": { "refresh": "rt-a-1", "access": "at-a-1", "expires": 1000 }
                },
                {
                    "id": "acc-b",
                    "loginId": "lb",
                    "credential": { "refresh": "rt-b-1", "access": "at-b-1", "expires": 1000 }
                }
            ]
        }),
    );
    write_auth_store_atomic(&home, &auth_root).expect("seed auth");

    let mut codex_root = Map::new();
    codex_root.insert(
        "pool-a".to_owned(),
        json!({
            "generation": 1,
            "credential": {
                "accessToken": "cat-a-1",
                "refreshToken": "crt-a-1",
                "expiresAt": 1000,
                "chatgptAccountId": "org-a"
            }
        }),
    );
    codex_root.insert(
        "pool-b".to_owned(),
        json!({
            "generation": 1,
            "credential": {
                "accessToken": "cat-b-1",
                "refreshToken": "crt-b-1",
                "expiresAt": 1000,
                "chatgptAccountId": "org-b"
            }
        }),
    );
    write_codex_accounts_atomic(&home, &codex_root).expect("seed codex");

    let barrier = Arc::new(Barrier::new(4));
    let mut handles = Vec::new();
    for (acc, old_rt, new_rt, new_at) in [
        ("acc-a", "rt-a-1", "rt-a-2", "at-a-2"),
        ("acc-b", "rt-b-1", "rt-b-2", "at-b-2"),
    ] {
        let h = home.clone();
        let b = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            let proto = RefreshProtocol::new(&h, OwnershipClaim::new("rust", 1));
            let RecoveryStepOutcome::Clean(c) = proto
                .check_ownership(RefreshTarget::auth("kimi", acc, old_rt))
                .unwrap()
                .acquire_lock()
                .unwrap()
                .recover_wal()
                .unwrap()
            else {
                panic!("clean");
            };
            let ReloadOutcome::Ready(r) = c.reload_from_disk().unwrap() else {
                panic!("ready");
            };
            let p = r.persist_dispatched_wal().unwrap();
            let SendOnceOutcome::Rotated(rot) = p
                .send_once(|_| {
                    Ok(TokenExchangeOutput {
                        refresh_token: Some(new_rt.to_owned()),
                        access_token: new_at.to_owned(),
                        expires_at: 2000,
                        partial: false,
                        unverified: None,
                        needs_login: None,
                        extra: None,
                    })
                })
                .unwrap()
            else {
                panic!("rotated");
            };
            let commit_ready = rot.persist_rotated_wal().unwrap();
            b.wait();
            let summary = commit_ready.commit_cas().unwrap().finish();
            assert_eq!(summary.status, CommitStatus::Committed);
        }));
    }
    for (acc, old_rt, new_rt, new_at) in [
        ("pool-a", "crt-a-1", "crt-a-2", "cat-a-2"),
        ("pool-b", "crt-b-1", "crt-b-2", "cat-b-2"),
    ] {
        let h = home.clone();
        let b = Arc::clone(&barrier);
        handles.push(thread::spawn(move || {
            let proto = RefreshProtocol::new(&h, OwnershipClaim::new("rust", 1));
            let RecoveryStepOutcome::Clean(c) = proto
                .check_ownership(RefreshTarget::codex(acc, old_rt))
                .unwrap()
                .acquire_lock()
                .unwrap()
                .recover_wal()
                .unwrap()
            else {
                panic!("clean");
            };
            let ReloadOutcome::Ready(r) = c.reload_from_disk().unwrap() else {
                panic!("ready");
            };
            let p = r.persist_dispatched_wal().unwrap();
            let SendOnceOutcome::Rotated(rot) = p
                .send_once(|_| {
                    Ok(TokenExchangeOutput {
                        refresh_token: Some(new_rt.to_owned()),
                        access_token: new_at.to_owned(),
                        expires_at: 2000,
                        partial: false,
                        unverified: None,
                        needs_login: None,
                        extra: None,
                    })
                })
                .unwrap()
            else {
                panic!("rotated");
            };
            let commit_ready = rot.persist_rotated_wal().unwrap();
            b.wait();
            let summary = commit_ready.commit_cas().unwrap().finish();
            assert_eq!(summary.status, CommitStatus::Committed);
        }));
    }

    for handle in handles {
        handle.join().expect("worker joined");
    }

    let auth_after = read_auth_store(&home).unwrap();
    assert_eq!(
        auth_after
            .find_account("kimi", "acc-a")
            .unwrap()
            .credential
            .refresh,
        "rt-a-2"
    );
    assert_eq!(
        auth_after
            .find_account("kimi", "acc-b")
            .unwrap()
            .credential
            .refresh,
        "rt-b-2"
    );

    let codex_after = read_codex_accounts(&home).unwrap();
    assert_eq!(
        codex_after
            .live_record("pool-a")
            .unwrap()
            .credential
            .as_ref()
            .unwrap()
            .refresh_token,
        "crt-a-2"
    );
    assert_eq!(
        codex_after
            .live_record("pool-b")
            .unwrap()
            .credential
            .as_ref()
            .unwrap()
            .refresh_token,
        "crt-b-2"
    );
}

#[test]
fn step_2_bundle_lock_is_never_stolen_by_age_and_times_out_retryable() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();
    let issuer = provider_policy("kimi").issuer;
    let grant = credential_grant(&issuer, "rt-lock-1").unwrap();

    let held = acquire_bundle_lock(home, &grant, Duration::from_secs(1)).expect("first lock");

    // Backdate lock file mtime far into the past; OS lock must still never be stolen by age.
    let lock_file = credential_bundle_lock_path(home, &grant).unwrap();
    let old_time = std::time::SystemTime::UNIX_EPOCH + Duration::from_secs(946_684_800);
    std::fs::OpenOptions::new()
        .write(true)
        .open(&lock_file)
        .expect("open lock file")
        .set_modified(old_time)
        .expect("backdate mtime");

    assert!(try_acquire_bundle_lock(home, &grant).unwrap().is_none());

    let err = acquire_bundle_lock(home, &grant, Duration::from_millis(80))
        .expect_err("contender must time out, never steal by age");
    assert!(matches!(err, CredentialError::LockTimeout { .. }));
    assert!(err.is_retryable());
    assert!(!err.requires_relogin());
    assert_eq!(err.http_status(), Some(503));

    held.release();

    // After release, contender acquires cleanly.
    let next = acquire_bundle_lock(home, &grant, Duration::from_millis(200))
        .expect("acquire after release");
    next.release();
}

#[test]
fn crate_manifest_declares_layer_2_and_zero_forbidden_dependencies() {
    let manifest_path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("Cargo.toml");
    let manifest = std::fs::read_to_string(manifest_path).expect("read Cargo.toml");
    assert!(manifest.contains("[package.metadata.ocx]"));
    assert!(manifest.contains("layer = 2"));
    assert!(manifest.contains("[lints]"));
    assert!(manifest.contains("workspace = true"));
    let workspace_manifest = std::fs::read_to_string(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../Cargo.toml"),
    )
    .expect("read native/Cargo.toml");
    assert!(workspace_manifest.contains("unsafe_code = \"forbid\""));
    assert!(workspace_manifest.contains("disallowed_methods = \"deny\""));
    for forbidden in [
        "ocx-store",
        "reqwest",
        "hyper",
        "tokio",
        "rustls",
        "native-tls",
        "openssl",
        "socket2",
        "http =",
    ] {
        assert!(
            !manifest.contains(forbidden),
            "Layer-2 ocx-credentials must not depend on {forbidden}"
        );
    }
}
