#![forbid(unsafe_code)]

use ocx_credentials::auth_store::{
    AUTH_STORE_FILENAME, AuthCasOutcome, AuthCasUpdate, cas_update_auth_account, read_auth_store,
    write_auth_store_atomic,
};
use ocx_credentials::codex_store::{
    CODEX_ACCOUNTS_FILENAME, read_codex_accounts, write_codex_accounts_atomic,
};
use ocx_credentials::{
    BaseGeneration, CREDENTIAL_RETIRED_FILENAME, CommitStatus, CredentialError, CredentialRecord,
    CredentialRecordNext, CredentialRecordTarget, CredentialStoreKind, OwnershipClaim,
    RecoveryStepOutcome, RefreshProtocol, RefreshTarget, ReloadOutcome, SendOnceOutcome,
    TokenExchangeOutput, TransportError, WalBlockReason, WalRead, WalState, create_wal_record,
    credential_grant, initialize_or_claim_ownership, is_grant_retired, provider_policy,
    read_wal_record, recover_all_wal_records, wal_path,
};
use serde_json::{Map, json};
use std::fs;
use std::path::Path;
use tempfile::TempDir;

fn seed_auth_kimi(home: &Path, account_id: &str, refresh: &str, access: &str, expires: i64) {
    let mut root = Map::new();
    root.insert(
        "kimi".to_owned(),
        json!({
            "activeAccountId": account_id,
            "accounts": [{
                "id": account_id,
                "loginId": "login-kimi-1",
                "credential": {
                    "refresh": refresh,
                    "access": access,
                    "expires": expires,
                    "accountId": "acct-kimi-42"
                }
            }]
        }),
    );
    write_auth_store_atomic(home, &root).expect("seed auth.json");
}

#[test]
fn recovery_keeps_native_and_empty_target_wals_and_handles_v2_float_and_dangling_symlinks() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();
    initialize_or_claim_ownership(home, "rust", 1).expect("claim");
    let claim = OwnershipClaim::new("rust", 1);

    let native_grant = credential_grant("https://auth.openai.com", "rt-native-1").unwrap();
    create_wal_record(
        home,
        &CredentialRecord {
            v: 1,
            state: WalState::Rotated,
            attempt: "att-native-1".to_owned(),
            engine: "ts".to_owned(),
            epoch: 1,
            issuer: "https://auth.openai.com".to_owned(),
            base_grant: native_grant.clone(),
            started_at: 1_700_000_000_000,
            targets: vec![CredentialRecordTarget {
                store: CredentialStoreKind::Native,
                provider: "chatgpt".to_owned(),
                account: "/tmp/codex/auth.json".to_owned(),
                login_id: None,
                base_gen: BaseGeneration::String("gen-native".to_owned()),
                held_grant: None,
                identity: None,
                marked: None,
            }],
            origin: None,
            next: Some(CredentialRecordNext {
                refresh: "rt-native-2".to_owned(),
                access: "at-native-2".to_owned(),
                expires: 2_000_000_000_000,
                partial: false,
                unverified: None,
                needs_login: None,
                extra: None,
            }),
        },
    )
    .unwrap();

    let cli_grant = credential_grant("https://auth.kimi.com", "rt-cli-1").unwrap();
    create_wal_record(
        home,
        &CredentialRecord {
            v: 1,
            state: WalState::Rotated,
            attempt: "att-cli-1".to_owned(),
            engine: "ts".to_owned(),
            epoch: 1,
            issuer: "https://auth.kimi.com".to_owned(),
            base_grant: cli_grant.clone(),
            started_at: 1_700_000_000_000,
            targets: vec![],
            origin: Some("cli".to_owned()),
            next: Some(CredentialRecordNext {
                refresh: "rt-cli-2".to_owned(),
                access: "at-cli-2".to_owned(),
                expires: 2_000_000_000_000,
                partial: false,
                unverified: None,
                needs_login: None,
                extra: None,
            }),
        },
    )
    .unwrap();

    let summary = recover_all_wal_records(home, &claim).unwrap();
    assert_eq!(summary.settled, 0);
    assert_eq!(summary.held, 2);
    assert!(matches!(
        read_wal_record(home, &native_grant).unwrap(),
        WalRead::Record(_)
    ));
    assert!(matches!(
        read_wal_record(home, &cli_grant).unwrap(),
        WalRead::Record(_)
    ));

    let float_grant = credential_grant("https://auth.kimi.com", "rt-float-v2").unwrap();
    fs::write(
        wal_path(home, &float_grant).unwrap(),
        br#"{"v":2.0,"state":"dispatched"}"#,
    )
    .unwrap();
    assert_eq!(
        read_wal_record(home, &float_grant).unwrap(),
        WalRead::Blocked {
            grant: float_grant,
            reason: WalBlockReason::NewerVersion,
        }
    );

    #[cfg(unix)]
    {
        use std::os::unix::fs::symlink;
        let sym_tmp = TempDir::new().unwrap();
        let shome = sym_tmp.path();
        symlink(shome.join("missing"), shome.join(AUTH_STORE_FILENAME)).unwrap();
        symlink(shome.join("missing"), shome.join(CODEX_ACCOUNTS_FILENAME)).unwrap();
        symlink(
            shome.join("missing"),
            shome.join(CREDENTIAL_RETIRED_FILENAME),
        )
        .unwrap();

        assert!(read_auth_store(shome).is_err());
        assert!(read_codex_accounts(shome).is_err());
        assert!(is_grant_retired(shome, &cli_grant).is_err());
    }
}

#[test]
fn step_4_skips_linked_codex_and_step_8_handles_drift_unverified_and_terminal_retire_failure() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();
    initialize_or_claim_ownership(home, "rust", 1).expect("claim");
    let protocol = RefreshProtocol::new(home, OwnershipClaim::new("rust", 1));

    let mut codex_root = Map::new();
    codex_root.insert(
        "linked-1".to_owned(),
        json!({
            "generation": 1,
            "credential": {
                "accessToken": "at-linked",
                "refreshToken": "rt-linked-1",
                "expiresAt": 1000,
                "chatgptAccountId": "org-linked",
                "sourceAuthPath": "/tmp/external-cli/auth.json",
                "sourceSubject": "sub-1"
            }
        }),
    );
    write_codex_accounts_atomic(home, &codex_root).unwrap();
    let RecoveryStepOutcome::Clean(c_linked) = protocol
        .check_ownership(RefreshTarget::codex("linked-1", "rt-linked-1"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap()
    else {
        panic!("expected clean");
    };
    assert!(matches!(
        c_linked.reload_from_disk().unwrap(),
        ReloadOutcome::SkippedLinkedAccount
    ));

    // Unverified rotated token MUST be refused by commit_cas until verified.
    seed_auth_kimi(home, "acc-1", "rt-unv-1", "at-unv-1", 1000);
    let RecoveryStepOutcome::Clean(c_unv) = protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-1", "rt-unv-1"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap()
    else {
        panic!("expected clean");
    };
    let ReloadOutcome::Ready(r_unv) = c_unv.reload_from_disk().unwrap() else {
        panic!("expected ready");
    };
    let p_unv = r_unv.persist_dispatched_wal().unwrap();
    let SendOnceOutcome::Rotated(rot_unv) = p_unv
        .send_once(|_| {
            Ok(TokenExchangeOutput {
                refresh_token: Some("rt-unv-2".to_owned()),
                access_token: "at-unv-2".to_owned(),
                expires_at: 5000,
                partial: false,
                unverified: Some(true),
                needs_login: None,
                extra: None,
            })
        })
        .unwrap()
    else {
        panic!("expected rotated");
    };
    let err_unv = rot_unv
        .persist_rotated_wal()
        .unwrap()
        .commit_cas()
        .expect_err("unverified token must not commit");
    assert!(err_unv.is_retryable());

    // Step 8 commits rotated auth token even if expires changed while same login holds base_grant.
    seed_auth_kimi(home, "acc-2", "rt-drift-b1", "at-drift-b1", 1000);
    let RecoveryStepOutcome::Clean(c_b) = protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-2", "rt-drift-b1"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap()
    else {
        panic!("expected clean");
    };
    let ReloadOutcome::Ready(r_b) = c_b.reload_from_disk().unwrap() else {
        panic!("expected ready");
    };
    let p_b = r_b.persist_dispatched_wal().unwrap();
    let SendOnceOutcome::Rotated(rot_b) = p_b
        .send_once(|_| {
            seed_auth_kimi(home, "acc-2", "rt-drift-b1", "at-drift-b1", 1500);
            Ok(TokenExchangeOutput {
                refresh_token: Some("rt-drift-b2".to_owned()),
                access_token: "at-drift-b2".to_owned(),
                expires_at: 6000,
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
    let summary_b = rot_b
        .persist_rotated_wal()
        .unwrap()
        .commit_cas()
        .unwrap()
        .finish();
    assert_eq!(summary_b.status, CommitStatus::Committed);
    assert_eq!(
        read_auth_store(home)
            .unwrap()
            .find_account("kimi", "acc-2")
            .unwrap()
            .credential
            .refresh,
        "rt-drift-b2"
    );

    // Kiro policy parity checks.
    let kiro = provider_policy("kiro");
    assert!(kiro.is_terminal_code("bad_credentials"));
    assert!(kiro.is_refused_status(400));

    // TerminalOAuth MUST keep WAL on disk if credential-retired.sqlite cannot be updated.
    let tmp2 = TempDir::new().unwrap();
    let home2 = tmp2.path();
    initialize_or_claim_ownership(home2, "rust", 1).unwrap();
    seed_auth_kimi(home2, "acc-t", "rt-term-keep-wal", "at-t", 1000);
    let proto2 = RefreshProtocol::new(home2, OwnershipClaim::new("rust", 1));
    let RecoveryStepOutcome::Clean(c_t) = proto2
        .check_ownership(RefreshTarget::auth("kimi", "acc-t", "rt-term-keep-wal"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap()
    else {
        panic!("expected clean");
    };
    let ReloadOutcome::Ready(r_t) = c_t.reload_from_disk().unwrap() else {
        panic!("expected ready");
    };
    let p_t = r_t.persist_dispatched_wal().unwrap();
    let term_grant = p_t.base_grant().to_owned();
    fs::create_dir(home2.join(CREDENTIAL_RETIRED_FILENAME)).unwrap();
    let err_t = p_t
        .send_once(|_| {
            Err(TransportError::TerminalOAuth {
                status: 400,
                oauth_error: Some("invalid_grant".to_owned()),
                message: "revoked".to_owned(),
            })
        })
        .expect_err("terminal refusal");
    assert!(matches!(err_t, CredentialError::TerminalRefusal { .. }));
    assert!(matches!(
        read_wal_record(home2, &term_grant).unwrap(),
        WalRead::Record(rec) if rec.state == WalState::Unknown
    ));
}

#[test]
fn cgate_r2_refused_request_partial_same_token_and_retained_wal_regressions() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();
    initialize_or_claim_ownership(home, "rust", 1).unwrap();
    let protocol = RefreshProtocol::new(home, OwnershipClaim::new("rust", 1));

    // 1) RefusedRequest with 500 or unknown 400 code MUST fail closed as UncertainOutcome (no WAL delete).
    seed_auth_kimi(home, "acc-r1", "rt-refuse-uncertain", "at-1", 1000);
    let RecoveryStepOutcome::Clean(c1) = protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-r1", "rt-refuse-uncertain"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap()
    else {
        panic!("clean");
    };
    let ReloadOutcome::Ready(r1) = c1.reload_from_disk().unwrap() else {
        panic!("ready");
    };
    let p1 = r1.persist_dispatched_wal().unwrap();
    let g1 = p1.base_grant().to_owned();
    let err1 = p1
        .send_once(|_| {
            Err(TransportError::RefusedRequest {
                status: 400,
                oauth_error: Some("unknown_custom_error".to_owned()),
                message: "ambiguous 400".to_owned(),
            })
        })
        .expect_err("ambiguous RefusedRequest must fail uncertain");
    assert!(matches!(err1, CredentialError::UncertainOutcome { .. }));
    assert!(is_grant_retired(home, &g1).unwrap());
    assert!(matches!(
        read_wal_record(home, &g1).unwrap(),
        WalRead::Record(rec) if rec.state == WalState::Unknown
    ));

    // 2) partial=true with unchanged refresh token MUST keep WAL in Dispatched (not overwrite live access with "").
    seed_auth_kimi(home, "acc-p1", "rt-partial-same", "at-live-keep", 9000);
    let RecoveryStepOutcome::Clean(c2) = protocol
        .check_ownership(RefreshTarget::auth("kimi", "acc-p1", "rt-partial-same"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap()
    else {
        panic!("clean");
    };
    let ReloadOutcome::Ready(r2) = c2.reload_from_disk().unwrap() else {
        panic!("ready");
    };
    let p2 = r2.persist_dispatched_wal().unwrap();
    let g2 = p2.base_grant().to_owned();
    let SendOnceOutcome::Rotated(rot2) = p2
        .send_once(|_| {
            Ok(TokenExchangeOutput {
                refresh_token: Some("rt-partial-same".to_owned()),
                access_token: String::new(),
                expires_at: 0,
                partial: true,
                unverified: None,
                needs_login: None,
                extra: None,
            })
        })
        .unwrap()
    else {
        panic!("rotated");
    };
    let commit_ready2 = rot2.persist_rotated_wal().unwrap();
    // WAL on disk MUST still be Dispatched (next=None), not Rotated with access="".
    assert!(matches!(
        read_wal_record(home, &g2).unwrap(),
        WalRead::Record(rec) if rec.state == WalState::Dispatched && rec.next.is_none()
    ));
    // Completing enrichment with the final access token then transitions WAL to Rotated and commits cleanly.
    let summary2 = commit_ready2
        .apply_enrichment(Map::new(), Some(("at-final-2".to_owned(), 99_000)))
        .unwrap()
        .commit_cas()
        .unwrap()
        .finish();
    assert_eq!(summary2.status, CommitStatus::Committed);
    assert!(!summary2.wal_retained);
    assert_eq!(
        read_auth_store(home)
            .unwrap()
            .find_account("kimi", "acc-p1")
            .unwrap()
            .credential
            .access,
        "at-final-2"
    );

    // 3) Step 8/9 retains rotated WAL when a sibling account still holds base_grant (never drops next.refresh).
    let mut sibling_root = Map::new();
    sibling_root.insert(
        "kimi".to_owned(),
        json!({
            "activeAccountId": "sib-1",
            "accounts": [
                {
                    "id": "sib-1",
                    "loginId": "ls-1",
                    "credential": { "refresh": "rt-shared-1", "access": "at-1", "expires": 1000 }
                },
                {
                    "id": "sib-2",
                    "loginId": "ls-2",
                    "credential": { "refresh": "rt-shared-1", "access": "at-1", "expires": 1000 }
                }
            ]
        }),
    );
    write_auth_store_atomic(home, &sibling_root).unwrap();
    let RecoveryStepOutcome::Clean(c3) = protocol
        .check_ownership(RefreshTarget::auth("kimi", "sib-1", "rt-shared-1"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap()
    else {
        panic!("clean");
    };
    let ReloadOutcome::Ready(r3) = c3.reload_from_disk().unwrap() else {
        panic!("ready");
    };
    let p3 = r3.persist_dispatched_wal().unwrap();
    let g3 = p3.base_grant().to_owned();
    let SendOnceOutcome::Rotated(rot3) = p3
        .send_once(|_| {
            Ok(TokenExchangeOutput {
                refresh_token: Some("rt-shared-2".to_owned()),
                access_token: "at-shared-2".to_owned(),
                expires_at: 88_000,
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
    let summary3 = rot3
        .persist_rotated_wal()
        .unwrap()
        .commit_cas()
        .unwrap()
        .finish();
    assert_eq!(summary3.status, CommitStatus::Committed);
    assert!(summary3.wal_retained);
    assert!(matches!(
        read_wal_record(home, &g3).unwrap(),
        WalRead::Record(rec) if rec.state == WalState::Rotated
    ));

    // 4) R3 P1 #1: Rotating an account with a pre-OCP1 synthetic usedTokenPause clears synthetic needsReauth.
    let old_rt = "rt-used-pause-1";
    let digest = ocx_credentials::used_token_digest(old_rt);
    let mut paused_root = Map::new();
    paused_root.insert(
        "kimi".to_owned(),
        json!({
            "activeAccountId": "up-1",
            "accounts": [{
                "id": "up-1",
                "loginId": "lup-1",
                "needsReauth": true,
                "paused": true,
                "pauseDetails": { "reason": "account_permission_denied", "pausedAt": 1000 },
                "pauseRevision": format!("ocx-used-token:{digest}::"),
                "credential": { "refresh": old_rt, "access": "at-up-1", "expires": 1000 }
            }]
        }),
    );
    write_auth_store_atomic(home, &paused_root).unwrap();
    let up_snap = read_auth_store(home).unwrap();
    let up_acc = up_snap.find_account("kimi", "up-1").unwrap();
    assert!(!up_acc.needs_reauth);
    assert!(!up_acc.paused);
    let up_grant = credential_grant("https://auth.kimi.com", old_rt).unwrap();
    create_wal_record(
        home,
        &CredentialRecord {
            v: 1,
            state: WalState::Rotated,
            attempt: "att-up-1".to_owned(),
            engine: "ts".to_owned(),
            epoch: 1,
            issuer: "https://auth.kimi.com".to_owned(),
            base_grant: up_grant.clone(),
            started_at: 1_700_000_000_000,
            targets: vec![CredentialRecordTarget {
                store: CredentialStoreKind::Auth,
                provider: "kimi".to_owned(),
                account: "up-1".to_owned(),
                login_id: Some("lup-1".to_owned()),
                base_gen: BaseGeneration::String(up_acc.generation.clone()),
                held_grant: None,
                identity: None,
                marked: None,
            }],
            origin: None,
            next: Some(CredentialRecordNext {
                refresh: "rt-used-pause-2".to_owned(),
                access: "at-up-2".to_owned(),
                expires: 50_000,
                partial: false,
                unverified: None,
                needs_login: None,
                extra: None,
            }),
        },
    )
    .unwrap();
    let up_rec = recover_all_wal_records(home, &OwnershipClaim::new("rust", 1)).unwrap();
    assert!(up_rec.settled >= 1);
    assert_eq!(read_wal_record(home, &up_grant).unwrap(), WalRead::Absent);
    let up_after = read_auth_store(home).unwrap();
    assert_eq!(
        up_after
            .find_account("kimi", "up-1")
            .unwrap()
            .credential
            .refresh,
        "rt-used-pause-2"
    );
    assert!(!up_after.find_account("kimi", "up-1").unwrap().needs_reauth);
    assert!(
        up_after.raw["kimi"]["accounts"][0]
            .get("needsReauth")
            .is_none()
    );

    // 5) R3 P1 #2: Kiro TransportError::Uncertain(Some(400)) MUST fail closed (never delete WAL or retry).
    let mut kiro_root = Map::new();
    kiro_root.insert(
        "kiro".to_owned(),
        json!({
            "activeAccountId": "kiro-1",
            "accounts": [{
                "id": "kiro-1",
                "loginId": "lk-1",
                "credential": { "refresh": "rt-kiro-uncertain", "access": "at-k", "expires": 1000 }
            }]
        }),
    );
    write_auth_store_atomic(home, &kiro_root).unwrap();
    let RecoveryStepOutcome::Clean(c_k) = protocol
        .check_ownership(RefreshTarget::auth("kiro", "kiro-1", "rt-kiro-uncertain"))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap()
    else {
        panic!("clean");
    };
    let ReloadOutcome::Ready(r_k) = c_k.reload_from_disk().unwrap() else {
        panic!("ready");
    };
    let p_k = r_k.persist_dispatched_wal().unwrap();
    let k_grant = p_k.base_grant().to_owned();
    let k_err = p_k
        .send_once(|_| {
            Err(TransportError::Uncertain {
                status: Some(400),
                message: "truncated body".to_owned(),
            })
        })
        .expect_err("Uncertain 400 on kiro must fail closed");
    assert!(matches!(k_err, CredentialError::UncertainOutcome { .. }));
    assert!(is_grant_retired(home, &k_grant).unwrap());
    assert!(matches!(
        read_wal_record(home, &k_grant).unwrap(),
        WalRead::Record(rec) if rec.state == WalState::Unknown
    ));

    // 6) R3 P1 #3: HeldNativeTarget & HeldUnverified retire base_grant before early return.
    let unv_grant = credential_grant("https://auth.kimi.com", "rt-unv-retire-1").unwrap();
    create_wal_record(
        home,
        &CredentialRecord {
            v: 1,
            state: WalState::Rotated,
            attempt: "att-unv-retire".to_owned(),
            engine: "ts".to_owned(),
            epoch: 1,
            issuer: "https://auth.kimi.com".to_owned(),
            base_grant: unv_grant.clone(),
            started_at: 1_700_000_000_000,
            targets: vec![CredentialRecordTarget {
                store: CredentialStoreKind::Auth,
                provider: "kimi".to_owned(),
                account: "up-1".to_owned(),
                login_id: Some("lup-1".to_owned()),
                base_gen: BaseGeneration::String("a".repeat(64)),
                held_grant: None,
                identity: None,
                marked: None,
            }],
            origin: None,
            next: Some(CredentialRecordNext {
                refresh: "rt-unv-retire-2".to_owned(),
                access: "at-unv-2".to_owned(),
                expires: 50_000,
                partial: false,
                unverified: Some(true),
                needs_login: None,
                extra: None,
            }),
        },
    )
    .unwrap();
    let _ = recover_all_wal_records(home, &OwnershipClaim::new("rust", 1)).unwrap();
    assert!(is_grant_retired(home, &unv_grant).unwrap());

    // 7) R4 P1 #1: Marking needsReauth on an account with synthetic usedTokenPause sets the `l` bit
    // so subsequent reads see needs_reauth == true and TerminalOAuth cleanly settles the WAL.
    let tmp3 = TempDir::new().unwrap();
    let home3 = tmp3.path();
    initialize_or_claim_ownership(home3, "rust", 1).unwrap();
    let shim_rt = "rt-shim-terminal-1";
    let shim_digest = ocx_credentials::used_token_digest(shim_rt);
    let mut shim_root = Map::new();
    shim_root.insert(
        "kimi".to_owned(),
        json!({
            "activeAccountId": "sh-1",
            "accounts": [{
                "id": "sh-1",
                "loginId": "lsh-1",
                "needsReauth": true,
                "paused": true,
                "pauseDetails": { "reason": "account_permission_denied", "pausedAt": 1000 },
                "pauseRevision": format!("ocx-used-token:{shim_digest}::orig-rev"),
                "credential": { "refresh": shim_rt, "access": "at-sh-1", "expires": 1000 }
            }]
        }),
    );
    write_auth_store_atomic(home3, &shim_root).unwrap();
    assert!(
        !read_auth_store(home3)
            .unwrap()
            .find_account("kimi", "sh-1")
            .unwrap()
            .needs_reauth
    );

    let proto3 = RefreshProtocol::new(home3, OwnershipClaim::new("rust", 1));
    let RecoveryStepOutcome::Clean(c_sh) = proto3
        .check_ownership(RefreshTarget::auth("kimi", "sh-1", shim_rt))
        .unwrap()
        .acquire_lock()
        .unwrap()
        .recover_wal()
        .unwrap()
    else {
        panic!("clean");
    };
    let ReloadOutcome::Ready(r_sh) = c_sh.reload_from_disk().unwrap() else {
        panic!("ready");
    };
    let p_sh = r_sh.persist_dispatched_wal().unwrap();
    let sh_grant = p_sh.base_grant().to_owned();
    let sh_err = p_sh
        .send_once(|_| {
            Err(TransportError::TerminalOAuth {
                status: 400,
                oauth_error: Some("invalid_grant".to_owned()),
                message: "revoked".to_owned(),
            })
        })
        .expect_err("terminal refusal");
    assert!(matches!(sh_err, CredentialError::TerminalRefusal { .. }));
    let sh_after = read_auth_store(home3).unwrap();
    assert!(sh_after.find_account("kimi", "sh-1").unwrap().needs_reauth);
    assert_eq!(
        sh_after.raw["kimi"]["accounts"][0]["pauseRevision"],
        json!(format!("ocx-used-token:{shim_digest}:l:orig-rev"))
    );
    assert_eq!(read_wal_record(home3, &sh_grant).unwrap(), WalRead::Absent);

    // 8) R4 P1 #1b: cas_update_auth_account with same token + needs_login=true must clear synthetic
    // usedTokenPause rather than returning AlreadyApplied with effective needs_reauth == false.
    let cas_rt = "rt-shim-cas-1";
    let cas_digest = ocx_credentials::used_token_digest(cas_rt);
    let mut cas_root = Map::new();
    cas_root.insert(
        "kimi".to_owned(),
        json!({
            "activeAccountId": "sc-1",
            "accounts": [{
                "id": "sc-1",
                "loginId": "lsc-1",
                "needsReauth": true,
                "paused": true,
                "pauseRevision": format!("ocx-used-token:{cas_digest}::"),
                "credential": { "refresh": cas_rt, "access": "at-sc-1", "expires": 1000 }
            }]
        }),
    );
    write_auth_store_atomic(home3, &cas_root).unwrap();
    let cas_snap = read_auth_store(home3).unwrap();
    let cas_acc = cas_snap.find_account("kimi", "sc-1").unwrap();
    assert!(!cas_acc.needs_reauth);
    let cas_out = cas_update_auth_account(
        home3,
        &AuthCasUpdate {
            provider: "kimi",
            account_id: "sc-1",
            expected_login_id: Some("lsc-1"),
            expected_generation: &cas_acc.generation,
            expected_base_grant: None,
            new_refresh: cas_rt,
            new_access: "at-sc-1",
            new_expires: 1000,
            partial: false,
            clear_mark: false,
            needs_login: true,
            extra: None,
            ownership: None,
        },
    )
    .unwrap();
    assert!(matches!(cas_out, AuthCasOutcome::Applied { .. }));
    assert!(
        read_auth_store(home3)
            .unwrap()
            .find_account("kimi", "sc-1")
            .unwrap()
            .needs_reauth
    );
}
