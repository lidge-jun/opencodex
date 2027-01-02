#![forbid(unsafe_code)]

use ocx_credentials::auth_store::{
    AuthCasOutcome, AuthCasUpdate, OAuthCredentials, cas_update_auth_account, read_auth_store,
    write_auth_store_atomic,
};
use ocx_credentials::codex_store::{
    CodexAccountCredentials, CodexCasOutcome, CodexCasUpdate, cas_update_codex_account,
    read_codex_accounts, write_codex_accounts_atomic,
};
use ocx_credentials::{
    CredentialRecordNext, SecretString, credential_generation, credential_grant,
    is_forbidden_secret_key, redact_auth_store_json, redact_codex_accounts_json,
    refresh_grant_fingerprint,
};
use serde_json::{Map, json};
use tempfile::TempDir;

#[test]
fn secret_redaction_strips_all_tokens_and_debug_never_leaks() {
    let secret = SecretString::new("rt-super-sensitive-value-999");
    assert!(!format!("{secret:?}").contains("super-sensitive"));
    assert!(!format!("{secret}").contains("super-sensitive"));
    assert_eq!(secret.expose(), "rt-super-sensitive-value-999");

    let oauth_cred = OAuthCredentials {
        refresh: "rt-never-print-me".to_owned(),
        access: "at-never-print-me".to_owned(),
        expires: 1_700_000_000_000,
        email: Some("dev@example.com".to_owned()),
        account_id: Some("acct-1".to_owned()),
        source: Some("oauth".to_owned()),
        plan: Some("pro".to_owned()),
        organization_name: None,
        project_id: None,
        api_base_url: None,
        github_copilot_host: None,
        workbuddy: None,
        m365: None,
        anthropic_identity: None,
        extra: Map::new(),
    };
    let oauth_dbg = format!("{oauth_cred:?}");
    assert!(!oauth_dbg.contains("rt-never-print-me"));
    assert!(!oauth_dbg.contains("at-never-print-me"));
    assert!(oauth_dbg.contains("[REDACTED]"));

    let codex_cred = CodexAccountCredentials {
        access_token: "codex-at-secret".to_owned(),
        refresh_token: "codex-rt-secret".to_owned(),
        expires_at: 1_700_000_000_000,
        chatgpt_account_id: "org-1".to_owned(),
        source_auth_path: None,
        source_subject: None,
        extra: Map::new(),
    };
    let codex_dbg = format!("{codex_cred:?}");
    assert!(!codex_dbg.contains("codex-at-secret"));
    assert!(!codex_dbg.contains("codex-rt-secret"));

    let wal_next = CredentialRecordNext {
        refresh: "wal-rt-secret".to_owned(),
        access: "wal-at-secret".to_owned(),
        expires: 1_700_000_000_000,
        partial: false,
        unverified: None,
        needs_login: None,
        extra: None,
    };
    let wal_dbg = format!("{wal_next:?}");
    assert!(!wal_dbg.contains("wal-rt-secret"));
    assert!(!wal_dbg.contains("wal-at-secret"));

    let auth_raw = json!({
        "kiro": {
            "activeAccountId": "acc-1",
            "accounts": [{
                "id": "acc-1",
                "credential": {
                    "refresh": "rt-kiro-raw",
                    "access": "at-kiro-raw",
                    "expires": 1_700_000_000_000i64,
                    "kiro": {
                        "clientId": "pub-client-id",
                        "clientSecret": "kiro-client-secret-raw"
                    },
                    "m365": {
                        "cookie": "OhpAuth=raw-cookie",
                        "accountId": "guid@tenant"
                    }
                }
            }]
        }
    });
    let redacted_auth = redact_auth_store_json(&auth_raw);
    let redacted_text = serde_json::to_string(&redacted_auth).unwrap();
    assert!(!redacted_text.contains("rt-kiro-raw"));
    assert!(!redacted_text.contains("at-kiro-raw"));
    assert!(!redacted_text.contains("kiro-client-secret-raw"));
    assert!(!redacted_text.contains("raw-cookie"));
    assert!(redacted_text.contains("pub-client-id"));

    let codex_raw = json!({
        "pool-1": {
            "generation": 2,
            "credential": {
                "accessToken": "codex-raw-access",
                "refreshToken": "codex-raw-refresh",
                "expiresAt": 1_700_000_000_000i64,
                "chatgptAccountId": "org-safe-visible"
            }
        }
    });
    let redacted_codex = redact_codex_accounts_json(&codex_raw);
    let redacted_codex_text = serde_json::to_string(&redacted_codex).unwrap();
    assert!(!redacted_codex_text.contains("codex-raw-access"));
    assert!(!redacted_codex_text.contains("codex-raw-refresh"));
    assert!(redacted_codex_text.contains("org-safe-visible"));

    assert!(is_forbidden_secret_key("accessToken"));
    assert!(is_forbidden_secret_key("refreshToken"));
    assert!(is_forbidden_secret_key("IDToken"));
    assert!(is_forbidden_secret_key("apiKey"));
    assert!(is_forbidden_secret_key("headers"));
    assert!(is_forbidden_secret_key("password"));
    assert!(is_forbidden_secret_key("bearer"));
    assert!(is_forbidden_secret_key("clientSecret"));
    assert!(is_forbidden_secret_key("device_auth_id"));
    assert!(!is_forbidden_secret_key("chatgptAccountId"));
    assert!(!is_forbidden_secret_key("generation"));

    let target = ocx_credentials::RefreshTarget::auth("kimi", "acc-1", "rt-must-never-leak-dbg");
    assert!(!format!("{target:?}").contains("rt-must-never-leak-dbg"));
    assert!(format!("{target:?}").contains("[REDACTED]"));
}

#[test]
fn cas_rejects_stale_generation_and_preserves_unknown_fields_for_both_stores() {
    let tmp = TempDir::new().expect("tempdir");
    let home = tmp.path();

    let mut auth_root = Map::new();
    auth_root.insert(
        "kimi".to_owned(),
        json!({
            "activeAccountId": "a1",
            "unknownSetField": 123,
            "accounts": [{
                "id": "a1",
                "loginId": "login-1",
                "unknownAccountField": "keep-me",
                "credential": {
                    "refresh": "rt-1",
                    "access": "at-1",
                    "expires": 1000,
                    "unknownCredField": [1, 2, 3]
                }
            }]
        }),
    );
    write_auth_store_atomic(home, &auth_root).unwrap();
    let snap = read_auth_store(home).unwrap();
    let snap_dbg = format!("{snap:?}");
    assert!(!snap_dbg.contains("rt-1"));
    assert!(!snap_dbg.contains("at-1"));
    let gen1 = snap.find_account("kimi", "a1").unwrap().generation.clone();
    assert_eq!(gen1.len(), 64);

    // Wrong generation is refused without writing.
    let mismatch = cas_update_auth_account(
        home,
        &AuthCasUpdate {
            provider: "kimi",
            account_id: "a1",
            expected_login_id: Some("login-1"),
            expected_generation: "0000000000000000000000000000000000000000000000000000000000000000",
            expected_base_grant: None,
            new_refresh: "rt-2",
            new_access: "at-2",
            new_expires: 2000,
            partial: false,
            clear_mark: true,
            needs_login: false,
            extra: None,
            ownership: None,
        },
    )
    .unwrap();
    assert!(matches!(
        mismatch,
        AuthCasOutcome::GenerationMismatch { .. }
    ));

    // Matching generation succeeds and preserves unknown fields.
    let applied = cas_update_auth_account(
        home,
        &AuthCasUpdate {
            provider: "kimi",
            account_id: "a1",
            expected_login_id: Some("login-1"),
            expected_generation: &gen1,
            expected_base_grant: None,
            new_refresh: "rt-2",
            new_access: "at-2",
            new_expires: 2000,
            partial: false,
            clear_mark: true,
            needs_login: false,
            extra: None,
            ownership: None,
        },
    )
    .unwrap();
    assert!(matches!(applied, AuthCasOutcome::Applied { .. }));
    let snap2 = read_auth_store(home).unwrap();
    assert_eq!(snap2.raw["kimi"]["unknownSetField"], json!(123));
    assert_eq!(
        snap2.raw["kimi"]["accounts"][0]["unknownAccountField"],
        json!("keep-me")
    );
    assert_eq!(
        snap2.raw["kimi"]["accounts"][0]["credential"]["unknownCredField"],
        json!([1, 2, 3])
    );

    // Codex CAS check.
    let mut codex_root = Map::new();
    codex_root.insert(
        "c1".to_owned(),
        json!({
            "generation": 7,
            "unknownRecordField": "stay",
            "credential": {
                "accessToken": "cat-7",
                "refreshToken": "crt-7",
                "expiresAt": 7000,
                "chatgptAccountId": "org-7",
                "unknownCredField": true
            }
        }),
    );
    write_codex_accounts_atomic(home, &codex_root).unwrap();
    let cmismatch = cas_update_codex_account(
        home,
        &CodexCasUpdate {
            account_id: "c1",
            expected_generation: 6,
            expected_base_grant: None,
            new_access_token: "cat-8",
            new_refresh_token: "crt-8",
            new_expires_at: 8000,
            needs_login: false,
            ownership: None,
        },
    )
    .unwrap();
    assert_eq!(
        cmismatch,
        CodexCasOutcome::GenerationMismatch {
            current_generation: 7
        }
    );

    let capplied = cas_update_codex_account(
        home,
        &CodexCasUpdate {
            account_id: "c1",
            expected_generation: 7,
            expected_base_grant: None,
            new_access_token: "cat-8",
            new_refresh_token: "crt-8",
            new_expires_at: 8000,
            needs_login: false,
            ownership: None,
        },
    )
    .unwrap();
    assert_eq!(capplied, CodexCasOutcome::Applied { new_generation: 8 });
    let csnap = read_codex_accounts(home).unwrap();
    let csnap_dbg = format!("{csnap:?}");
    assert!(!csnap_dbg.contains("cat-8"));
    assert!(!csnap_dbg.contains("crt-8"));
    assert_eq!(csnap.raw["c1"]["unknownRecordField"], json!("stay"));
    assert_eq!(
        csnap.raw["c1"]["credential"]["unknownCredField"],
        json!(true)
    );
    assert_eq!(
        csnap.records["c1"].refresh_grant_fingerprint.as_deref(),
        Some(refresh_grant_fingerprint("crt-8").as_str())
    );
    assert_eq!(
        credential_grant("https://auth.kimi.com", "rt-2")
            .unwrap()
            .len(),
        64
    );
    assert_eq!(
        credential_generation(&snap2.find_account("kimi", "a1").unwrap().credential)
            .unwrap()
            .len(),
        64
    );
}
