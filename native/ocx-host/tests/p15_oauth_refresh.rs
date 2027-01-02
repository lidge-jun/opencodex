#![forbid(unsafe_code)]

use std::collections::{BTreeMap, VecDeque};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use tokio::sync::Notify;

use ocx_host::oauth_refresh::anthropic::{
    AnthropicInstance, AnthropicRefreshConfig, refresh_anthropic_token,
};
use ocx_host::oauth_refresh::chatgpt::{ChatGptRefreshConfig, refresh_chatgpt_token};
use ocx_host::oauth_refresh::coordinator::{
    AccountPoolStore, AccountSlotKey, GrantWalRecord, GrantWalStore, RefreshCoordinator,
    RefreshOutcome,
};
use ocx_host::oauth_refresh::google_and_other::{
    GenericOAuth2RefreshConfig, GoogleAntigravityRefreshConfig, KiroRefreshConfig,
    refresh_generic_oauth2_token, refresh_google_antigravity_token, refresh_kiro_token,
    refresh_workbuddy_token,
};
use ocx_host::oauth_refresh::tier2_vendors::{
    CursorRefreshConfig, GitHubCopilotRefreshConfig, KimiRefreshConfig, NousRefreshConfig,
    XaiRefreshConfig, refresh_cursor_token, refresh_github_copilot_token, refresh_kimi_token,
    refresh_nous_token, refresh_xai_or_grok_legacy_token,
};
use ocx_host::oauth_refresh::transport::{
    BoxFuture, OAuthHttpRequest, OAuthHttpResponse, OAuthHttpTransport, TransportError,
};
use ocx_host::oauth_refresh::{
    OAuthCredentials, OAuthProviderId, RefreshError, WorkBuddyMetadata, credential_grant_hash,
};
use ocx_host::secret::SecretString;

struct ScriptedTransport {
    calls: AtomicUsize,
    responses: Mutex<VecDeque<Result<OAuthHttpResponse, TransportError>>>,
}

impl ScriptedTransport {
    fn new(responses: Vec<Result<OAuthHttpResponse, TransportError>>) -> Self {
        Self {
            calls: AtomicUsize::new(0),
            responses: Mutex::new(responses.into()),
        }
    }

    fn call_count(&self) -> usize {
        self.calls.load(Ordering::SeqCst)
    }
}

impl OAuthHttpTransport for ScriptedTransport {
    fn send(
        &self,
        _request: OAuthHttpRequest,
    ) -> BoxFuture<'_, Result<OAuthHttpResponse, TransportError>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        let next = self
            .responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Err(TransportError::Ambiguous("unexpected extra call")));
        Box::pin(async move { next })
    }
}

struct GatedTransport {
    calls: AtomicUsize,
    entered: Arc<Notify>,
    release: Arc<Notify>,
    reply: Mutex<Option<Result<OAuthHttpResponse, TransportError>>>,
}

impl OAuthHttpTransport for GatedTransport {
    fn send(
        &self,
        _request: OAuthHttpRequest,
    ) -> BoxFuture<'_, Result<OAuthHttpResponse, TransportError>> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Box::pin(async move {
            self.entered.notify_one();
            self.release.notified().await;
            self.reply.lock().unwrap().take().unwrap()
        })
    }
}

fn ok_json(body: &str) -> Result<OAuthHttpResponse, TransportError> {
    Ok(OAuthHttpResponse::new(200, BTreeMap::new(), body))
}

fn err_status(status: u16, body: &str) -> Result<OAuthHttpResponse, TransportError> {
    Ok(OAuthHttpResponse::new(status, BTreeMap::new(), body))
}

fn sample_creds(rt: &str) -> OAuthCredentials {
    let mut creds = OAuthCredentials::new(
        SecretString::new("access-initial-token"),
        SecretString::new(rt),
        1_750_000_000_000,
    );
    creds.workbuddy = Some(WorkBuddyMetadata {
        uid: "wb-uid-1".to_owned(),
        domain: "www.workbuddy.ai".to_owned(),
        enterprise_id: None,
        refresh_expires_at_ms: Some(1_900_000_000_000),
    });
    creds
}

async fn run_vendor_refresh(
    coord: &RefreshCoordinator,
    provider: OAuthProviderId,
    account_id: &str,
    now_ms: u64,
) -> Result<RefreshOutcome, RefreshError> {
    coord
        .refresh_account(provider, account_id, now_ms, |rec, tr, on_rot| {
            Box::pin(async move {
                let rt = &rec.credential.refresh;
                match provider {
                    OAuthProviderId::ChatGpt => {
                        refresh_chatgpt_token(
                            rt,
                            &ChatGptRefreshConfig::default(),
                            now_ms,
                            tr,
                            on_rot,
                        )
                        .await
                    }
                    OAuthProviderId::Anthropic => {
                        let cfg =
                            AnthropicRefreshConfig::for_instance(AnthropicInstance::Anthropic);
                        refresh_anthropic_token(&rec.credential, &cfg, now_ms, tr, on_rot).await
                    }
                    OAuthProviderId::Anthropic2 => {
                        let cfg =
                            AnthropicRefreshConfig::for_instance(AnthropicInstance::Anthropic2);
                        refresh_anthropic_token(&rec.credential, &cfg, now_ms, tr, on_rot).await
                    }
                    OAuthProviderId::Xai => {
                        refresh_xai_or_grok_legacy_token(
                            rt,
                            &XaiRefreshConfig::xai(),
                            now_ms,
                            tr,
                            on_rot,
                        )
                        .await
                    }
                    OAuthProviderId::GrokLegacyOAuth => {
                        refresh_xai_or_grok_legacy_token(
                            rt,
                            &XaiRefreshConfig::grok_legacy(),
                            now_ms,
                            tr,
                            on_rot,
                        )
                        .await
                    }
                    OAuthProviderId::Cursor => {
                        refresh_cursor_token(
                            rt,
                            &CursorRefreshConfig::default(),
                            now_ms,
                            tr,
                            on_rot,
                        )
                        .await
                    }
                    OAuthProviderId::Kimi => {
                        let cfg = KimiRefreshConfig::default_with_device_id("dev-1");
                        refresh_kimi_token(rt, &cfg, now_ms, tr, on_rot).await
                    }
                    OAuthProviderId::Nous => {
                        refresh_nous_token(rt, &NousRefreshConfig::default(), now_ms, tr, on_rot)
                            .await
                    }
                    OAuthProviderId::GitHubCopilot => {
                        let cfg = GitHubCopilotRefreshConfig::for_host("github.com");
                        refresh_github_copilot_token(rt, &cfg, now_ms, tr, on_rot).await
                    }
                    OAuthProviderId::GoogleAntigravity => {
                        let cfg =
                            GoogleAntigravityRefreshConfig::new("cid", SecretString::new("csec"));
                        refresh_google_antigravity_token(rt, &cfg, now_ms, tr, on_rot).await
                    }
                    OAuthProviderId::Kiro => {
                        refresh_kiro_token(
                            rt,
                            rec.credential.kiro.as_ref(),
                            &KiroRefreshConfig::default(),
                            now_ms,
                            tr,
                            on_rot,
                        )
                        .await
                    }
                    OAuthProviderId::M365Copilot => {
                        refresh_generic_oauth2_token(
                            rt,
                            &GenericOAuth2RefreshConfig::m365_copilot(),
                            now_ms,
                            tr,
                            on_rot,
                        )
                        .await
                    }
                    OAuthProviderId::WorkBuddyAi => {
                        let meta = rec.credential.workbuddy.as_ref().unwrap();
                        refresh_workbuddy_token(rt, meta, None, None, now_ms, tr, on_rot).await
                    }
                    OAuthProviderId::Qwen => {
                        refresh_generic_oauth2_token(
                            rt,
                            &GenericOAuth2RefreshConfig::qwen("qwen-cid"),
                            now_ms,
                            tr,
                            on_rot,
                        )
                        .await
                    }
                    _ => unreachable!(),
                }
            })
        })
        .await
}

#[tokio::test]
async fn zero_retransmissions_on_503_and_disconnect_across_every_vendor() {
    let vendors = [
        (OAuthProviderId::ChatGpt, "rt-chatgpt-1", false),
        (OAuthProviderId::Anthropic, "rt-anthropic-1", false),
        (OAuthProviderId::Anthropic2, "rt-anthropic2-1", false),
        (OAuthProviderId::Xai, "rt-xai-1", true),
        (OAuthProviderId::GrokLegacyOAuth, "rt-grok-1", true),
        (OAuthProviderId::Cursor, "rt-cursor-1", false),
        (OAuthProviderId::Kimi, "rt-kimi-1", false),
        (OAuthProviderId::Nous, "rt-nous-1", false),
        (OAuthProviderId::GitHubCopilot, "ghr_copilot_1", false),
        (OAuthProviderId::GoogleAntigravity, "rt-google-1", false),
        (OAuthProviderId::Kiro, "rt-kiro-1", false),
        (OAuthProviderId::M365Copilot, "rt-m365-1", false),
        (OAuthProviderId::WorkBuddyAi, "rt-wb-1", false),
        (OAuthProviderId::Qwen, "rt-qwen-1", false),
    ];

    for (provider, rt, has_discovery) in vendors {
        for failure in [
            err_status(503, r#"{"error":"server_error"}"#),
            Err(TransportError::Ambiguous("connection reset after write")),
        ] {
            let store = Arc::new(AccountPoolStore::new());
            let wal = Arc::new(GrantWalStore::in_memory());
            let mut responses = Vec::new();
            if has_discovery {
                responses.push(ok_json(
                    r#"{"token_endpoint":"https://auth.x.ai/oauth/token"}"#,
                ));
            }
            responses.push(failure);
            let transport = Arc::new(ScriptedTransport::new(responses));
            let coord = RefreshCoordinator::new(
                Arc::clone(&store),
                Arc::clone(&wal),
                Arc::clone(&transport) as Arc<dyn OAuthHttpTransport>,
            );
            store.upsert_login(
                provider,
                "acct-1",
                "login-1",
                1_750_000_000_000,
                sample_creds(rt),
            );

            let first = run_vendor_refresh(&coord, provider, "acct-1", 1_750_000_010_000).await;
            assert!(
                matches!(first, Err(RefreshError::Ambiguous { .. })),
                "{provider} expected Ambiguous on first failure, got {first:?}"
            );
            let expected_wire_calls = if has_discovery { 2 } else { 1 };
            assert_eq!(transport.call_count(), expected_wire_calls);

            // Second attempt with the SAME refresh token MUST be held with 0 wire calls.
            let second = run_vendor_refresh(&coord, provider, "acct-1", 1_750_000_020_000).await;
            assert!(matches!(second, Err(RefreshError::GrantHeld { .. })));
            assert_eq!(transport.call_count(), expected_wire_calls);
        }
    }
}

#[tokio::test]
async fn rotate_then_downstream_503_preserves_rotated_token_and_blocks_old_replay() {
    let store = Arc::new(AccountPoolStore::new());
    let wal = Arc::new(GrantWalStore::in_memory());
    let transport = Arc::new(ScriptedTransport::new(vec![
        ok_json(r#"{"access_token":"ghu_fresh","refresh_token":"ghr_new_rotated"}"#),
        err_status(503, r#"{"message":"unavailable"}"#),
    ]));
    let coord = RefreshCoordinator::new(
        Arc::clone(&store),
        Arc::clone(&wal),
        Arc::clone(&transport) as Arc<dyn OAuthHttpTransport>,
    );
    let old_rt = SecretString::new("ghr_old_consumed");
    store.upsert_login(
        OAuthProviderId::GitHubCopilot,
        "cop-1",
        "login-1",
        1_750_000_000_000,
        sample_creds("ghr_old_consumed"),
    );

    let first = run_vendor_refresh(
        &coord,
        OAuthProviderId::GitHubCopilot,
        "cop-1",
        1_750_000_010_000,
    )
    .await;
    assert!(matches!(
        first,
        Err(RefreshError::Ambiguous {
            status: Some(503),
            ..
        })
    ));
    assert_eq!(transport.call_count(), 2);

    let old_grant = credential_grant_hash(OAuthProviderId::GitHubCopilot.policy().issuer, &old_rt);
    assert!(wal.is_retired(&old_grant));
    match wal.record_of(&old_grant) {
        Some(GrantWalRecord::Rotated { next_refresh, .. }) => {
            assert_eq!(next_refresh.expose_secret(), "ghr_new_rotated");
        }
        other => panic!("expected rotated WAL preserving new token, got {other:?}"),
    }

    let second = run_vendor_refresh(
        &coord,
        OAuthProviderId::GitHubCopilot,
        "cop-1",
        1_750_000_020_000,
    )
    .await;
    assert!(matches!(second, Err(RefreshError::GrantHeld { .. })));
    assert_eq!(transport.call_count(), 2);
}

#[tokio::test]
async fn pre_wire_not_sent_clears_wal_and_allows_subsequent_retry() {
    let store = Arc::new(AccountPoolStore::new());
    let wal = Arc::new(GrantWalStore::in_memory());
    let transport = Arc::new(ScriptedTransport::new(vec![
        Err(TransportError::NotSent("DNS lookup failed")),
        ok_json(r#"{"access_token":"acc-ok","refresh_token":"rt-ok","expires_in":3600}"#),
    ]));
    let coord = RefreshCoordinator::new(
        Arc::clone(&store),
        Arc::clone(&wal),
        Arc::clone(&transport) as Arc<dyn OAuthHttpTransport>,
    );
    store.upsert_login(
        OAuthProviderId::ChatGpt,
        "acct-dns",
        "login-1",
        1_750_000_000_000,
        sample_creds("rt-unused"),
    );

    let first = run_vendor_refresh(
        &coord,
        OAuthProviderId::ChatGpt,
        "acct-dns",
        1_750_000_010_000,
    )
    .await
    .unwrap_err();
    assert!(matches!(first, RefreshError::NotSent { .. }));

    let second = run_vendor_refresh(
        &coord,
        OAuthProviderId::ChatGpt,
        "acct-dns",
        1_750_000_020_000,
    )
    .await
    .unwrap();
    assert!(matches!(second, RefreshOutcome::Refreshed(_)));
    assert_eq!(transport.call_count(), 2);
}

#[tokio::test]
async fn concurrent_relogin_is_preserved_against_stale_success_and_stale_terminal_failure() {
    let store = Arc::new(AccountPoolStore::new());
    let wal = Arc::new(GrantWalStore::in_memory());
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let transport = Arc::new(GatedTransport {
        calls: AtomicUsize::new(0),
        entered: Arc::clone(&entered),
        release: Arc::clone(&release),
        reply: Mutex::new(Some(ok_json(
            r#"{"access_token":"stale-access","refresh_token":"stale-rt","expires_in":3600}"#,
        ))),
    });
    let coord = Arc::new(RefreshCoordinator::new(
        Arc::clone(&store),
        Arc::clone(&wal),
        transport as Arc<dyn OAuthHttpTransport>,
    ));
    store.upsert_login(
        OAuthProviderId::ChatGpt,
        "acct-race",
        "login-old",
        1_750_000_000_000,
        sample_creds("rt-old-1"),
    );

    let coord_bg = Arc::clone(&coord);
    let bg_fut = async move {
        run_vendor_refresh(
            &coord_bg,
            OAuthProviderId::ChatGpt,
            "acct-race",
            1_750_000_005_000,
        )
        .await
    };
    let relogin_fut = async {
        entered.notified().await;
        let fresh_creds = OAuthCredentials::new(
            SecretString::new("fresh-user-login-access"),
            SecretString::new("fresh-user-login-rt"),
            1_750_010_000_000,
        );
        store.upsert_login(
            OAuthProviderId::ChatGpt,
            "acct-race",
            "login-new",
            1_750_000_006_000,
            fresh_creds,
        );
        release.notify_one();
    };
    let (outcome, ()) = tokio::join!(bg_fut, relogin_fut);
    assert!(matches!(
        outcome,
        Ok(RefreshOutcome::SupersededByRelogin(_))
    ));

    let current = store
        .get(&AccountSlotKey::new(OAuthProviderId::ChatGpt, "acct-race"))
        .unwrap();
    assert_eq!(current.login_id, "login-new");
    assert_eq!(
        current.credential.access.expose_secret(),
        "fresh-user-login-access"
    );
    assert_eq!(
        current.credential.refresh.expose_secret(),
        "fresh-user-login-rt"
    );
    assert!(!current.needs_reauth);

    // Stale terminal invalid_grant must NOT mark the newer concurrent login needs_reauth.
    let entered2 = Arc::new(Notify::new());
    let release2 = Arc::new(Notify::new());
    let transport2 = Arc::new(GatedTransport {
        calls: AtomicUsize::new(0),
        entered: Arc::clone(&entered2),
        release: Arc::clone(&release2),
        reply: Mutex::new(Some(err_status(400, r#"{"error":"invalid_grant"}"#))),
    });
    let coord2 = Arc::new(RefreshCoordinator::new(
        Arc::clone(&store),
        Arc::new(GrantWalStore::in_memory()),
        transport2 as Arc<dyn OAuthHttpTransport>,
    ));
    let bg_fut2 = async {
        run_vendor_refresh(
            &coord2,
            OAuthProviderId::ChatGpt,
            "acct-race",
            1_750_000_015_000,
        )
        .await
    };
    let relogin_fut2 = async {
        entered2.notified().await;
        let newer = OAuthCredentials::new(
            SecretString::new("newest-access-v3"),
            SecretString::new("newest-rt-v3"),
            1_750_020_000_000,
        );
        store.upsert_login(
            OAuthProviderId::ChatGpt,
            "acct-race",
            "login-v3",
            1_750_000_016_000,
            newer,
        );
        release2.notify_one();
    };
    let (err_res, ()) = tokio::join!(bg_fut2, relogin_fut2);
    assert!(matches!(
        err_res,
        Err(RefreshError::EndpointRejected { terminal: true, .. })
    ));

    let after = store
        .get(&AccountSlotKey::new(OAuthProviderId::ChatGpt, "acct-race"))
        .unwrap();
    assert_eq!(after.login_id, "login-v3");
    assert!(!after.needs_reauth);
}

#[tokio::test]
async fn single_flight_coalescing_config_lock_independence_and_sibling_isolation() {
    // Hold an unrelated async config lock across all refresh persistence operations.
    let unrelated_config_lock = tokio::sync::Mutex::new("config-locked");
    let _held_config_guard = unrelated_config_lock.lock().await;

    // 1. Single-flight coalescing: two concurrent refresh callers share one wire call.
    let store = Arc::new(AccountPoolStore::new());
    let wal = Arc::new(GrantWalStore::in_memory());
    let entered = Arc::new(Notify::new());
    let release = Arc::new(Notify::new());
    let gated = Arc::new(GatedTransport {
        calls: AtomicUsize::new(0),
        entered: Arc::clone(&entered),
        release: Arc::clone(&release),
        reply: Mutex::new(Some(ok_json(
            r#"{"access_token":"shared-acc","refresh_token":"shared-rt","expires_in":3600}"#,
        ))),
    });
    let coord = Arc::new(RefreshCoordinator::new(
        Arc::clone(&store),
        Arc::clone(&wal),
        Arc::clone(&gated) as Arc<dyn OAuthHttpTransport>,
    ));
    store.upsert_login(
        OAuthProviderId::ChatGpt,
        "acct-coal",
        "login-1",
        1_750_000_000_000,
        sample_creds("rt-coal-1"),
    );

    let c1 = Arc::clone(&coord);
    let c2 = Arc::clone(&coord);
    let f1 = async move {
        run_vendor_refresh(
            &c1,
            OAuthProviderId::ChatGpt,
            "acct-coal",
            1_750_000_010_000,
        )
        .await
    };
    let f2 = async move {
        entered.notified().await;
        let waiter = run_vendor_refresh(
            &c2,
            OAuthProviderId::ChatGpt,
            "acct-coal",
            1_750_000_010_000,
        );
        tokio::pin!(waiter);
        // Yield once so waiter registers on the in-flight entry before releasing leader.
        let _ = tokio::time::timeout(std::time::Duration::from_millis(5), &mut waiter).await;
        release.notify_one();
        waiter.await
    };
    let (r1, r2) = tokio::join!(f1, f2);
    assert!(matches!(r1, Ok(RefreshOutcome::Refreshed(_))));
    assert!(matches!(r2, Ok(RefreshOutcome::Coalesced(_))));
    assert_eq!(gated.calls.load(Ordering::SeqCst), 1);

    // 2. Sibling failure isolation: terminal failure on A leaves sibling B healthy and refreshable.
    let store2 = Arc::new(AccountPoolStore::new());
    let transport2 = Arc::new(ScriptedTransport::new(vec![
        err_status(400, r#"{"error":"invalid_grant"}"#),
        ok_json(
            r#"{"access_token":"acct-b-fresh","refresh_token":"rt-b-fresh","expires_in":3600}"#,
        ),
    ]));
    let coord2 = RefreshCoordinator::new(
        Arc::clone(&store2),
        Arc::new(GrantWalStore::in_memory()),
        transport2 as Arc<dyn OAuthHttpTransport>,
    );
    store2.upsert_login(
        OAuthProviderId::ChatGpt,
        "acct-a",
        "la",
        1_750_000_000_000,
        sample_creds("rt-a"),
    );
    store2.upsert_login(
        OAuthProviderId::ChatGpt,
        "acct-b",
        "lb",
        1_750_000_000_000,
        sample_creds("rt-b"),
    );

    let res_a = run_vendor_refresh(
        &coord2,
        OAuthProviderId::ChatGpt,
        "acct-a",
        1_750_000_010_000,
    )
    .await;
    assert!(matches!(
        res_a,
        Err(RefreshError::EndpointRejected { terminal: true, .. })
    ));
    assert!(
        store2
            .get(&AccountSlotKey::new(OAuthProviderId::ChatGpt, "acct-a"))
            .unwrap()
            .needs_reauth
    );
    assert!(
        !store2
            .get(&AccountSlotKey::new(OAuthProviderId::ChatGpt, "acct-b"))
            .unwrap()
            .needs_reauth
    );

    let res_b = run_vendor_refresh(
        &coord2,
        OAuthProviderId::ChatGpt,
        "acct-b",
        1_750_000_010_000,
    )
    .await
    .unwrap();
    assert!(matches!(
        res_b,
        RefreshOutcome::Refreshed(ref rec) if rec.credential.access.expose_secret() == "acct-b-fresh"
    ));
}
