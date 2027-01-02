#![forbid(unsafe_code)]

use ocx_credentials::lock::credential_bundle_lock_path;
use ocx_credentials::ownership::credential_engine_path;
use ocx_credentials::{
    CredentialError, OwnershipClaim, RefreshProtocol, RefreshTarget, acquire_bundle_lock,
    credential_grant, initialize_or_claim_ownership, provider_policy, read_current_owner,
    try_acquire_bundle_lock, verify_shared_ownership,
};
use rusqlite::{Connection, OpenFlags};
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
    assert!(manifest.contains("unsafe_code = \"forbid\""));
    assert!(manifest.contains("disallowed_methods = \"deny\""));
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
