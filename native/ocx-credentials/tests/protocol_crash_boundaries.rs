#![forbid(unsafe_code)]

use ocx_credentials::auth_store::{AUTH_STORE_FILENAME, read_auth_store, write_auth_store_atomic};
use ocx_credentials::codex_store::{
    CODEX_ACCOUNTS_FILENAME, read_codex_accounts, write_codex_accounts_atomic,
};
use ocx_credentials::{
    CommitStatus, CredentialError, OwnershipClaim, RecoveryAction, RecoveryStepOutcome,
    RefreshProtocol, RefreshTarget, ReloadOutcome, SendOnceOutcome, TokenExchangeOutput,
    TransportError, WalBlockReason, WalRead, WalState, credential_generation, credential_grant,
    initialize_or_claim_ownership, is_grant_retired, provider_policy, read_wal_record,
    recover_all_wal_records, wal_dir, wal_path,
};
use serde_json::{Map, json};
use std::fs;
use std::path::Path;
use std::time::Duration;
use tempfile::TempDir;

#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;

fn seed_auth_kimi(home: &Path, account_id: &str, refresh: &str, access: &str, expires: i64) {
    let mut root = Map::new();
    root.insert(
        "kimi".to_owned(),
        json!({
            "activeAccountId": account_id,
            "selectionRevision": "sel-rev-1",
            "customProviderExt": "preserve-provider-ext",
            "accounts": [{
                "id": account_id,
                "loginId": "login-kimi-1",
                "alias": "Primary Kimi",
                "customAccountExt": { "nested": 42 },
                "credential": {
                    "refresh": refresh,
                    "access": access,
                    "expires": expires,
                    "email": "user@example.com",
                    "accountId": "acct-kimi-42",
                    "customCredExt": "preserve-cred-ext"
                }
            }]
        }),
    );
    root.insert("futureRootSection".to_owned(), json!({ "flag": true }));
    write_auth_store_atomic(home, &root).expect("seed auth.json");
}

fn seed_codex_pool(home: &Path, account_id: &str, generation: u64, refresh: &str, access: &str) {
    let mut root = Map::new();
    root.insert(
        account_id.to_owned(),
        json!({
            "generation": generation,
            "customRecordExt": "preserve-record-ext",
            "credential": {
                "accessToken": access,
                "refreshToken": refresh,
                "expiresAt": 1_700_000_000_000i64,
                "chatgptAccountId": "org-alpha-1",
                "customTokenExt": "preserve-token-ext"
            }
        }),
    );
    root.insert("otherFutureSection".to_owned(), json!({ "v": 99 }));
    write_codex_accounts_atomic(home, &root).expect("seed codex-accounts.json");
}

#[test]
fn full_nine_step_auth_refresh_preserves_unknown_fields_and_0600_mode() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();
    initialize_or_claim_ownership(home, "rust", 1).expect("claim ownership");
    seed_auth_kimi(home, "acc-1", "rt-initial-1", "at-initial-1", 1000);

    let protocol = RefreshProtocol::new(home, OwnershipClaim::new("rust", 1))
        .with_lock_timeout(Duration::from_secs(2));
    let checked = protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-1", "rt-initial-1"))
        .expect("step 1");
    let locked = checked.acquire_lock().expect("step 2");
    let recovered = match locked.recover_wal().expect("step 3") {
        RecoveryStepOutcome::Clean(clean) => *clean,
        other => panic!("expected Clean, got {other:?}"),
    };
    let verified = match recovered.reload_from_disk().expect("step 4") {
        ReloadOutcome::Ready(ready) => *ready,
        other => panic!("expected Ready, got {other:?}"),
    };
    let permit = verified.persist_dispatched_wal().expect("step 5");
    let grant = permit.base_grant().to_owned();
    assert!(matches!(
        read_wal_record(home, &grant).expect("read wal"),
        WalRead::Record(rec) if rec.state == WalState::Dispatched
    ));

    let rotated = match permit
        .send_once(|req| {
            assert_eq!(req.refresh_token, "rt-initial-1");
            Ok(TokenExchangeOutput {
                refresh_token: Some("rt-rotated-2".to_owned()),
                access_token: "at-rotated-2".to_owned(),
                expires_at: 2_000_000_000_000,
                partial: false,
                unverified: None,
                needs_login: None,
                extra: None,
            })
        })
        .expect("step 6")
    {
        SendOnceOutcome::Rotated(step) => *step,
        other => panic!("expected Rotated, got {other:?}"),
    };

    let commit_ready = rotated.persist_rotated_wal().expect("step 7");
    assert!(matches!(
        read_wal_record(home, &grant).expect("read rotated wal"),
        WalRead::Record(rec)
            if rec.state == WalState::Rotated
                && rec.next.as_ref().is_some_and(|n| n.refresh == "rt-rotated-2")
    ));

    // Enrichment happens AFTER Step 7 has durably written the rotated token to WAL.
    let mut enrichment = Map::new();
    enrichment.insert("plan".to_owned(), json!("pro"));
    let commit_ready = commit_ready
        .apply_enrichment(enrichment, None)
        .expect("enrichment after step 7");

    let cleanup = commit_ready.commit_cas().expect("step 8");
    let summary = cleanup.finish();
    assert_eq!(summary.status, CommitStatus::Committed);
    assert!(summary.cleanup_warning.is_none());
    assert_eq!(
        read_wal_record(home, &grant).expect("wal deleted"),
        WalRead::Absent
    );
    assert!(is_grant_retired(home, &grant).expect("retired check"));

    let store = read_auth_store(home).expect("re-read auth.json");
    let acc = store.find_account("kimi", "acc-1").expect("account exists");
    assert_eq!(acc.credential.refresh, "rt-rotated-2");
    assert_eq!(acc.credential.access, "at-rotated-2");
    assert_eq!(acc.credential.expires, 2_000_000_000_000);
    assert_eq!(acc.credential.plan.as_deref(), Some("pro"));
    assert_eq!(
        store.raw.get("futureRootSection"),
        Some(&json!({ "flag": true }))
    );
    assert_eq!(
        store.raw["kimi"].get("customProviderExt"),
        Some(&json!("preserve-provider-ext"))
    );
    assert_eq!(
        store.raw["kimi"]["accounts"][0].get("customAccountExt"),
        Some(&json!({ "nested": 42 }))
    );
    assert_eq!(
        store.raw["kimi"]["accounts"][0]["credential"].get("customCredExt"),
        Some(&json!("preserve-cred-ext"))
    );

    #[cfg(unix)]
    {
        let mode = fs::metadata(home.join(AUTH_STORE_FILENAME))
            .expect("auth.json stat")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }
}

#[test]
fn crash_after_step_5_dispatched_blocks_replay_and_marks_reauth() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();
    initialize_or_claim_ownership(home, "rust", 1).expect("claim");
    seed_auth_kimi(home, "acc-1", "rt-crash-5", "at-crash-5", 1000);

    let protocol = RefreshProtocol::new(home, OwnershipClaim::new("rust", 1));
    let checked = protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-1", "rt-crash-5"))
        .expect("step 1");
    let locked = checked.acquire_lock().expect("step 2");
    let clean = match locked.recover_wal().expect("step 3") {
        RecoveryStepOutcome::Clean(c) => *c,
        other => panic!("unexpected: {other:?}"),
    };
    let ready = match clean.reload_from_disk().expect("step 4") {
        ReloadOutcome::Ready(r) => *r,
        other => panic!("unexpected: {other:?}"),
    };
    let permit = ready.persist_dispatched_wal().expect("step 5");
    let grant = permit.base_grant().to_owned();
    // Simulate crash right after Step 5 by dropping permit before Step 6 completes.
    drop(permit);

    // Next attempt recovers WAL at Step 3 and refuses to re-send the token.
    let retry_checked = protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-1", "rt-crash-5"))
        .expect("step 1 retry");
    let retry_locked = retry_checked.acquire_lock().expect("step 2 retry");
    let outcome = retry_locked.recover_wal().expect("step 3 recovery");
    assert!(matches!(
        outcome,
        RecoveryStepOutcome::BlockedUncertain(RecoveryAction::BlockedUncertain { marked: 1, .. })
    ));

    assert!(is_grant_retired(home, &grant).expect("retired"));
    assert!(matches!(
        read_wal_record(home, &grant).expect("wal unknown"),
        WalRead::Record(rec) if rec.state == WalState::Unknown
    ));
    let store = read_auth_store(home).expect("auth store");
    let acc = store.find_account("kimi", "acc-1").expect("account");
    assert!(acc.needs_reauth);
    assert_eq!(acc.credential.refresh, "rt-crash-5");
}

#[test]
fn crash_after_step_7_rotated_recovers_token_without_losing_it() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();
    initialize_or_claim_ownership(home, "rust", 1).expect("claim");
    seed_codex_pool(home, "pool-1", 3, "rt-codex-3", "at-codex-3");

    let protocol = RefreshProtocol::new(home, OwnershipClaim::new("rust", 1));
    let checked = protocol
        .check_ownership(RefreshTarget::codex("pool-1", "rt-codex-3"))
        .expect("step 1");
    let locked = checked.acquire_lock().expect("step 2");
    let clean = match locked.recover_wal().expect("step 3") {
        RecoveryStepOutcome::Clean(c) => *c,
        other => panic!("unexpected: {other:?}"),
    };
    let ready = match clean.reload_from_disk().expect("step 4") {
        ReloadOutcome::Ready(r) => *r,
        other => panic!("unexpected: {other:?}"),
    };
    let permit = ready.persist_dispatched_wal().expect("step 5");
    let grant = permit.base_grant().to_owned();
    let rotated = match permit
        .send_once(|_| {
            Ok(TokenExchangeOutput {
                refresh_token: Some("rt-codex-4".to_owned()),
                access_token: "at-codex-4".to_owned(),
                expires_at: 2_500_000_000_000,
                partial: false,
                unverified: None,
                needs_login: None,
                extra: None,
            })
        })
        .expect("step 6")
    {
        SendOnceOutcome::Rotated(r) => *r,
        other => panic!("unexpected: {other:?}"),
    };
    let commit_ready = rotated.persist_rotated_wal().expect("step 7");
    // Simulate crash during profile/plan lookup BEFORE Step 8 writes codex-accounts.json.
    drop(commit_ready);

    // codex-accounts.json still has old token before recovery.
    let before = read_codex_accounts(home).expect("before recovery");
    assert_eq!(
        before
            .live_record("pool-1")
            .unwrap()
            .credential
            .as_ref()
            .unwrap()
            .refresh_token,
        "rt-codex-3"
    );

    let summary =
        recover_all_wal_records(home, &OwnershipClaim::new("rust", 1)).expect("recover all");
    assert_eq!(summary.settled, 1);
    assert_eq!(summary.blocked, 0);
    assert_eq!(
        read_wal_record(home, &grant).expect("wal gone"),
        WalRead::Absent
    );
    assert!(is_grant_retired(home, &grant).expect("old grant retired"));

    let after = read_codex_accounts(home).expect("after recovery");
    let rec = after.live_record("pool-1").expect("pool-1 live");
    assert_eq!(rec.generation, 4);
    assert_eq!(rec.credential.as_ref().unwrap().refresh_token, "rt-codex-4");
    assert_eq!(rec.credential.as_ref().unwrap().access_token, "at-codex-4");
    assert_eq!(
        after.raw["pool-1"].get("customRecordExt"),
        Some(&json!("preserve-record-ext"))
    );
    assert_eq!(
        after.raw["pool-1"]["credential"].get("customTokenExt"),
        Some(&json!("preserve-token-ext"))
    );

    #[cfg(unix)]
    {
        let mode = fs::metadata(home.join(CODEX_ACCOUNTS_FILENAME))
            .expect("codex-accounts.json stat")
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
    }
}

#[test]
fn crash_after_step_7_never_resurrects_logged_out_auth_or_tombstoned_codex_account() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();
    initialize_or_claim_ownership(home, "rust", 1).expect("claim");
    seed_auth_kimi(home, "acc-1", "rt-logout-auth", "at-1", 1000);
    seed_codex_pool(home, "pool-1", 5, "rt-logout-codex", "at-1");

    let protocol = RefreshProtocol::new(home, OwnershipClaim::new("rust", 1));

    // Crash after Step 7 for auth.json.
    let p_auth = protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-1", "rt-logout-auth"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap();
    let RecoveryStepOutcome::Clean(c_auth) = p_auth else {
        panic!("expected clean");
    };
    let ReloadOutcome::Ready(r_auth) = c_auth.reload_from_disk().unwrap() else {
        panic!("expected ready");
    };
    let permit_auth = r_auth.persist_dispatched_wal().unwrap();
    let auth_grant = permit_auth.base_grant().to_owned();
    let SendOnceOutcome::Rotated(rot_auth) = permit_auth
        .send_once(|_| {
            Ok(TokenExchangeOutput {
                refresh_token: Some("rt-logout-auth-new".to_owned()),
                access_token: "at-new".to_owned(),
                expires_at: 9_000_000_000_000,
                partial: false,
                unverified: None,
                needs_login: None,
                extra: None,
            })
        })
        .unwrap()
    else {
        panic!("expected rotated");
    };
    drop(rot_auth.persist_rotated_wal().unwrap());

    // Crash after Step 7 for codex-accounts.json.
    let p_codex = protocol
        .check_ownership(RefreshTarget::codex("pool-1", "rt-logout-codex"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap();
    let RecoveryStepOutcome::Clean(c_codex) = p_codex else {
        panic!("expected clean");
    };
    let ReloadOutcome::Ready(r_codex) = c_codex.reload_from_disk().unwrap() else {
        panic!("expected ready");
    };
    let permit_codex = r_codex.persist_dispatched_wal().unwrap();
    let codex_grant = permit_codex.base_grant().to_owned();
    let SendOnceOutcome::Rotated(rot_codex) = permit_codex
        .send_once(|_| {
            Ok(TokenExchangeOutput {
                refresh_token: Some("rt-logout-codex-new".to_owned()),
                access_token: "at-new".to_owned(),
                expires_at: 9_000_000_000_000,
                partial: false,
                unverified: None,
                needs_login: None,
                extra: None,
            })
        })
        .unwrap()
    else {
        panic!("expected rotated");
    };
    drop(rot_codex.persist_rotated_wal().unwrap());

    // User logs out both accounts BEFORE recovery runs.
    write_auth_store_atomic(home, &Map::new()).expect("remove auth account");
    let mut tombstoned = Map::new();
    tombstoned.insert(
        "pool-1".to_owned(),
        json!({ "generation": 6, "deletedAt": 1_700_000_555_000i64 }),
    );
    write_codex_accounts_atomic(home, &tombstoned).expect("tombstone codex account");

    let summary = recover_all_wal_records(home, &OwnershipClaim::new("rust", 1)).expect("recover");
    assert_eq!(summary.settled, 2);
    assert_eq!(read_wal_record(home, &auth_grant).unwrap(), WalRead::Absent);
    assert_eq!(
        read_wal_record(home, &codex_grant).unwrap(),
        WalRead::Absent
    );

    let auth_after = read_auth_store(home).unwrap();
    assert!(auth_after.find_account("kimi", "acc-1").is_none());
    let codex_after = read_codex_accounts(home).unwrap();
    assert!(codex_after.live_record("pool-1").is_none());
    assert_eq!(
        codex_after.records["pool-1"].deleted_at,
        Some(1_700_000_555_000)
    );
}

#[test]
fn step_4_reloads_from_disk_and_never_trusts_stale_memory_token() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();
    initialize_or_claim_ownership(home, "rust", 1).expect("claim");
    // Disk already holds rt-fresh-2 while caller still passes stale rt-stale-1.
    seed_auth_kimi(home, "acc-1", "rt-fresh-2", "at-fresh-2", 9_000_000_000_000);

    let protocol = RefreshProtocol::new(home, OwnershipClaim::new("rust", 1));
    let locked = protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-1", "rt-stale-1"))
        .unwrap()
        .acquire_lock()
        .unwrap();
    let RecoveryStepOutcome::Clean(clean) = locked.recover_wal().unwrap() else {
        panic!("expected clean");
    };
    match clean.reload_from_disk().unwrap() {
        ReloadOutcome::AlreadyRefreshed(fresh) => {
            assert_eq!(fresh.refresh_token, "rt-fresh-2");
            assert_eq!(fresh.access_token, "at-fresh-2");
        }
        other => panic!("expected AlreadyRefreshed, got {other:?}"),
    }
}

#[test]
fn step_6_enforces_zero_blind_retry_on_5xx_and_allows_only_presend_retry() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();
    initialize_or_claim_ownership(home, "rust", 1).expect("claim");
    seed_auth_kimi(home, "acc-1", "rt-presend-1", "at-1", 1000);
    let protocol = RefreshProtocol::new(home, OwnershipClaim::new("rust", 1));

    // Pre-send DNS/connect failure cleans up WAL so safe retry succeeds.
    let permit = match protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-1", "rt-presend-1"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap()
    {
        RecoveryStepOutcome::Clean(c) => match c.reload_from_disk().unwrap() {
            ReloadOutcome::Ready(r) => r.persist_dispatched_wal().unwrap(),
            other => panic!("{other:?}"),
        },
        other => panic!("{other:?}"),
    };
    let grant = permit.base_grant().to_owned();
    let outcome = permit
        .send_once(|_| {
            Err(TransportError::ProvenNotSent {
                message: "ECONNREFUSED before send".to_owned(),
            })
        })
        .expect("pre-send failure is retryable outcome");
    assert!(matches!(outcome, SendOnceOutcome::PreSendRetryable { .. }));
    assert_eq!(read_wal_record(home, &grant).unwrap(), WalRead::Absent);
    assert!(!is_grant_retired(home, &grant).unwrap());

    // Now simulate HTTP 502 after send -> uncertain outcome -> ZERO blind retries!
    let permit2 = match protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-1", "rt-presend-1"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap()
    {
        RecoveryStepOutcome::Clean(c) => match c.reload_from_disk().unwrap() {
            ReloadOutcome::Ready(r) => r.persist_dispatched_wal().unwrap(),
            other => panic!("{other:?}"),
        },
        other => panic!("{other:?}"),
    };
    let err = permit2
        .send_once(|_| {
            Err(TransportError::Uncertain {
                status: Some(502),
                message: "bad gateway after request sent".to_owned(),
            })
        })
        .expect_err("502 must fail as UncertainOutcome");
    assert!(matches!(err, CredentialError::UncertainOutcome { .. }));
    assert!(err.requires_relogin());
    assert!(is_grant_retired(home, &grant).unwrap());
    assert!(matches!(
        read_wal_record(home, &grant).unwrap(),
        WalRead::Record(rec) if rec.state == WalState::Unknown
    ));
}

#[test]
fn step_5_fails_closed_on_corrupt_or_newer_version_wal() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();
    initialize_or_claim_ownership(home, "rust", 1).expect("claim");
    seed_auth_kimi(home, "acc-1", "rt-corrupt-1", "at-1", 1000);
    let issuer = provider_policy("kimi").issuer;
    let grant = credential_grant(&issuer, "rt-corrupt-1").unwrap();
    fs::create_dir_all(wal_dir(home)).unwrap();
    fs::write(wal_path(home, &grant).unwrap(), b"{not-valid-json").unwrap();

    let protocol = RefreshProtocol::new(home, OwnershipClaim::new("rust", 1));
    let locked = protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-1", "rt-corrupt-1"))
        .unwrap()
        .acquire_lock()
        .unwrap();
    let err = locked
        .recover_wal()
        .expect_err("corrupt WAL must fail closed");
    assert!(matches!(
        err,
        CredentialError::WalBlocked {
            reason: WalBlockReason::Unreadable,
            ..
        }
    ));

    // Newer version WAL must also fail closed with NewerVersion.
    fs::write(
        wal_path(home, &grant).unwrap(),
        br#"{"v":2,"state":"dispatched"}"#,
    )
    .unwrap();
    let locked2 = protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-1", "rt-corrupt-1"))
        .unwrap()
        .acquire_lock()
        .unwrap();
    let err2 = locked2.recover_wal().expect_err("v2 WAL must fail closed");
    assert!(matches!(
        err2,
        CredentialError::WalBlocked {
            reason: WalBlockReason::NewerVersion,
            ..
        }
    ));
}

#[test]
fn step_9_cleanup_failure_is_non_fatal() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();
    initialize_or_claim_ownership(home, "rust", 1).expect("claim");
    seed_auth_kimi(home, "acc-1", "rt-step9-1", "at-1", 1000);

    let protocol = RefreshProtocol::new(home, OwnershipClaim::new("rust", 1));
    let RecoveryStepOutcome::Clean(clean) = protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-1", "rt-step9-1"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap()
    else {
        panic!("expected clean");
    };
    let ReloadOutcome::Ready(ready) = clean.reload_from_disk().unwrap() else {
        panic!("expected ready");
    };
    let permit = ready.persist_dispatched_wal().unwrap();
    let grant = permit.base_grant().to_owned();
    let SendOnceOutcome::Rotated(rot) = permit
        .send_once(|_| {
            Ok(TokenExchangeOutput {
                refresh_token: Some("rt-step9-2".to_owned()),
                access_token: "at-step9-2".to_owned(),
                expires_at: 3_000_000_000_000,
                partial: false,
                unverified: None,
                needs_login: None,
                extra: None,
            })
        })
        .unwrap()
    else {
        panic!("expected rotated");
    };
    let cleanup = rot.persist_rotated_wal().unwrap().commit_cas().unwrap();

    // Replace WAL file with a directory to force remove_file failure in Step 9.
    let wpath = wal_path(home, &grant).unwrap();
    fs::remove_file(&wpath).unwrap();
    fs::create_dir(&wpath).unwrap();

    let summary = cleanup.finish();
    assert_eq!(summary.status, CommitStatus::Committed);
    assert!(summary.cleanup_warning.is_some());

    // Store still has the newly committed token despite cleanup warning.
    let store = read_auth_store(home).unwrap();
    let acc = store.find_account("kimi", "acc-1").unwrap();
    assert_eq!(acc.credential.refresh, "rt-step9-2");
    assert_eq!(
        acc.generation,
        credential_generation(&acc.credential).unwrap()
    );
}

#[test]
fn step_5_fails_closed_when_wal_cannot_be_written_durably() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();
    initialize_or_claim_ownership(home, "rust", 1).expect("claim");
    seed_auth_kimi(home, "acc-1", "rt-wal-fail-1", "at-1", 1000);

    let protocol = RefreshProtocol::new(home, OwnershipClaim::new("rust", 1));
    let RecoveryStepOutcome::Clean(clean) = protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-1", "rt-wal-fail-1"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap()
    else {
        panic!("expected clean");
    };
    let ReloadOutcome::Ready(ready) = clean.reload_from_disk().unwrap() else {
        panic!("expected ready");
    };

    // Inject WAL write failure right before Step 5 by making credential-wal a regular file.
    fs::write(wal_dir(home), b"not-a-directory").unwrap();

    let err = ready
        .persist_dispatched_wal()
        .expect_err("WAL write failure must fail closed before issuing SendOncePermit");
    assert!(matches!(
        err,
        CredentialError::WalNotDurable { .. } | CredentialError::WalBlocked { .. }
    ));
    assert!(err.is_retryable());
    assert!(!err.requires_relogin());
}

#[test]
fn step_6_nous_429_is_uncertain_while_kimi_429_is_retryable_and_terminal_oauth_retires() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();
    initialize_or_claim_ownership(home, "rust", 1).expect("claim");
    let mut root = Map::new();
    root.insert(
        "nous".to_owned(),
        json!({
            "activeAccountId": "n1",
            "accounts": [{
                "id": "n1",
                "loginId": "ln-1",
                "credential": { "refresh": "rt-nous-429", "access": "at-n", "expires": 1000 }
            }]
        }),
    );
    root.insert(
        "kimi".to_owned(),
        json!({
            "activeAccountId": "k1",
            "accounts": [{
                "id": "k1",
                "loginId": "lk-1",
                "credential": { "refresh": "rt-kimi-429", "access": "at-k", "expires": 1000 }
            }]
        }),
    );
    write_auth_store_atomic(home, &root).unwrap();

    let protocol = RefreshProtocol::new(home, OwnershipClaim::new("rust", 1));

    // Kimi 429 is retryable and deletes WAL.
    let RecoveryStepOutcome::Clean(c_kimi) = protocol
        .check_ownership(RefreshTarget::auth("kimi", "k1", "rt-kimi-429"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap()
    else {
        panic!("expected clean");
    };
    let ReloadOutcome::Ready(r_kimi) = c_kimi.reload_from_disk().unwrap() else {
        panic!("expected ready");
    };
    let p_kimi = r_kimi.persist_dispatched_wal().unwrap();
    let kimi_grant = p_kimi.base_grant().to_owned();
    let kimi_out = p_kimi
        .send_once(|_| {
            Err(TransportError::RateLimited {
                retry_after_ms: Some(500),
            })
        })
        .unwrap();
    assert!(matches!(
        kimi_out,
        SendOnceOutcome::RateLimitedRetryable {
            retry_after_ms: Some(500)
        }
    ));
    assert_eq!(read_wal_record(home, &kimi_grant).unwrap(), WalRead::Absent);

    // Nous 429 is single-use uncertain -> ZERO blind retry!
    let RecoveryStepOutcome::Clean(c_nous) = protocol
        .check_ownership(RefreshTarget::auth("nous", "n1", "rt-nous-429"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap()
    else {
        panic!("expected clean");
    };
    let ReloadOutcome::Ready(r_nous) = c_nous.reload_from_disk().unwrap() else {
        panic!("expected ready");
    };
    let p_nous = r_nous.persist_dispatched_wal().unwrap();
    let nous_grant = p_nous.base_grant().to_owned();
    let nous_err = p_nous
        .send_once(|_| {
            Err(TransportError::RateLimited {
                retry_after_ms: Some(500),
            })
        })
        .expect_err("nous 429 must be UncertainOutcome");
    assert!(matches!(nous_err, CredentialError::UncertainOutcome { .. }));
    assert!(is_grant_retired(home, &nous_grant).unwrap());

    // Terminal invalid_grant on kimi marks account needsReauth, retires grant, and deletes WAL.
    let RecoveryStepOutcome::Clean(c_term) = protocol
        .check_ownership(RefreshTarget::auth("kimi", "k1", "rt-kimi-429"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap()
    else {
        panic!("expected clean");
    };
    let ReloadOutcome::Ready(r_term) = c_term.reload_from_disk().unwrap() else {
        panic!("expected ready");
    };
    let p_term = r_term.persist_dispatched_wal().unwrap();
    let term_err = p_term
        .send_once(|_| {
            Err(TransportError::TerminalOAuth {
                status: 400,
                oauth_error: Some("invalid_grant".to_owned()),
                message: "token revoked".to_owned(),
            })
        })
        .expect_err("terminal refusal");
    assert!(matches!(term_err, CredentialError::TerminalRefusal { .. }));
    assert!(term_err.requires_relogin());
    assert!(is_grant_retired(home, &kimi_grant).unwrap());
    assert_eq!(read_wal_record(home, &kimi_grant).unwrap(), WalRead::Absent);
    let after = read_auth_store(home).unwrap();
    assert!(after.find_account("kimi", "k1").unwrap().needs_reauth);
}

#[test]
fn ownership_loss_after_step_7_preserves_rotated_wal_for_new_owner_and_recovery_respects_relogin() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();
    initialize_or_claim_ownership(home, "rust", 1).expect("rust claims gen 1");
    seed_auth_kimi(home, "acc-1", "rt-handoff-1", "at-1", 1000);

    let protocol = RefreshProtocol::new(home, OwnershipClaim::new("rust", 1));
    let RecoveryStepOutcome::Clean(clean) = protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-1", "rt-handoff-1"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap()
    else {
        panic!("expected clean");
    };
    let ReloadOutcome::Ready(ready) = clean.reload_from_disk().unwrap() else {
        panic!("expected ready");
    };
    let permit = ready.persist_dispatched_wal().unwrap();
    let grant = permit.base_grant().to_owned();
    let SendOnceOutcome::Rotated(rot) = permit
        .send_once(|_| {
            Ok(TokenExchangeOutput {
                refresh_token: Some("rt-handoff-2".to_owned()),
                access_token: "at-handoff-2".to_owned(),
                expires_at: 4_000_000_000_000,
                partial: false,
                unverified: None,
                needs_login: None,
                extra: None,
            })
        })
        .unwrap()
    else {
        panic!("expected rotated");
    };
    let commit_ready = rot.persist_rotated_wal().unwrap();

    // TS takes over ownership BEFORE Step 8 commits -> Rust returns ReadOnly 503 and preserves WAL!
    initialize_or_claim_ownership(home, "ts", 2).expect("ts takes over gen 2");
    let err = commit_ready
        .commit_cas()
        .expect_err("lost ownership before step 8 must return ReadOnly");
    assert!(err.is_read_only());
    assert_eq!(err.http_status(), Some(503));
    assert!(matches!(
        read_wal_record(home, &grant).unwrap(),
        WalRead::Record(rec) if rec.state == WalState::Rotated
    ));

    // New owner recovers the rotated WAL with zero lost tokens.
    let summary = recover_all_wal_records(home, &OwnershipClaim::new("ts", 2)).unwrap();
    assert_eq!(summary.settled, 1);
    let after = read_auth_store(home).unwrap();
    assert_eq!(
        after
            .find_account("kimi", "acc-1")
            .unwrap()
            .credential
            .refresh,
        "rt-handoff-2"
    );

    // Now test crash after Step 7 + user re-logs in with a fresh login before recovery: never overwrites!
    initialize_or_claim_ownership(home, "rust", 3).expect("rust claims gen 3");
    let protocol3 = RefreshProtocol::new(home, OwnershipClaim::new("rust", 3));
    let RecoveryStepOutcome::Clean(c2) = protocol3
        .check_ownership(RefreshTarget::auth("kimi", "acc-1", "rt-handoff-2"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap()
    else {
        panic!("expected clean");
    };
    let ReloadOutcome::Ready(r2) = c2.reload_from_disk().unwrap() else {
        panic!("expected ready");
    };
    let p2 = r2.persist_dispatched_wal().unwrap();
    let g2 = p2.base_grant().to_owned();
    let SendOnceOutcome::Rotated(rot2) = p2
        .send_once(|_| {
            Ok(TokenExchangeOutput {
                refresh_token: Some("rt-handoff-3".to_owned()),
                access_token: "at-handoff-3".to_owned(),
                expires_at: 5_000_000_000_000,
                partial: false,
                unverified: None,
                needs_login: None,
                extra: None,
            })
        })
        .unwrap()
    else {
        panic!("expected rotated");
    };
    drop(rot2.persist_rotated_wal().unwrap());

    // User signs in with brand-new login before recovery runs.
    seed_auth_kimi(
        home,
        "acc-1",
        "rt-fresh-relogin",
        "at-fresh-relogin",
        8_000_000_000_000,
    );
    let summary2 = recover_all_wal_records(home, &OwnershipClaim::new("rust", 3)).unwrap();
    assert_eq!(summary2.settled, 1);
    assert_eq!(read_wal_record(home, &g2).unwrap(), WalRead::Absent);
    let after2 = read_auth_store(home).unwrap();
    assert_eq!(
        after2
            .find_account("kimi", "acc-1")
            .unwrap()
            .credential
            .refresh,
        "rt-fresh-relogin"
    );
}
