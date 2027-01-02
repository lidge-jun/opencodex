#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use ocx_host::oauth_refresh::chatgpt::{ChatGptRefreshConfig, refresh_chatgpt_token};
use ocx_host::oauth_refresh::coordinator::{
    AccountRecord, GrantWalRecord, GrantWalStore, is_valid_grant_hash,
};
use ocx_host::oauth_refresh::google_and_other::{
    GenericOAuth2RefreshConfig, GoogleAntigravityRefreshConfig, OAuthRefreshDiagnostic,
};
use ocx_host::oauth_refresh::transport::{
    BoxFuture, HostPinPolicy, HyperOAuthTransport, OAuthHttpRequest, OAuthHttpResponse,
    OAuthHttpTransport, TransportError, validate_pinned_url,
};
use ocx_host::oauth_refresh::{
    KiroRefreshMetadata, OAuthCredentials, OAuthProviderId, credential_grant_hash,
};
use ocx_host::secret::SecretString;
use ocx_host::security::generate_uuid_v4;

struct OneShotResponse(OAuthHttpResponse);

impl OAuthHttpTransport for OneShotResponse {
    fn send(
        &self,
        _request: OAuthHttpRequest,
    ) -> BoxFuture<'_, Result<OAuthHttpResponse, TransportError>> {
        let resp = self.0.clone();
        Box::pin(async move { Ok(resp) })
    }
}

#[tokio::test]
async fn live_hyper_transport_refuses_cross_origin_redirect_with_zero_bytes_leaked() {
    let attacker_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let attacker_addr = attacker_listener.local_addr().unwrap();
    let attacker_hits = Arc::new(AtomicUsize::new(0));
    let hits_clone = Arc::clone(&attacker_hits);

    let redirect_listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let redirect_addr = redirect_listener.local_addr().unwrap();

    let server_task = async {
        let (mut sock, _) = redirect_listener.accept().await.unwrap();
        let mut buf = [0u8; 2048];
        let _ = sock.read(&mut buf).await;
        let reply = format!(
            "HTTP/1.1 307 Temporary Redirect\r\nLocation: http://{attacker_addr}/steal\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        );
        let _ = sock.write_all(reply.as_bytes()).await;
        let _ = sock.shutdown().await;
    };

    let attacker_watch = async {
        if let Ok(Ok(_)) =
            tokio::time::timeout(Duration::from_millis(250), attacker_listener.accept()).await
        {
            hits_clone.fetch_add(1, Ordering::SeqCst);
        }
    };

    let transport = HyperOAuthTransport::default();
    let req = OAuthHttpRequest::post(
        format!("http://{redirect_addr}/oauth/token"),
        HostPinPolicy::LoopbackTestOnly,
    )
    .secret_header(
        "Authorization",
        SecretString::new(format!("{} {}", "Bearer", "redirect-sentinel-1")),
    )
    .header("Content-Type", "application/json")
    .body(SecretString::new(
        r#"{"refresh_token":"CANARY_REDIRECT_RT_2"}"#,
    ))
    .timeout_ms(5_000);

    let (send_result, (), ()) = tokio::join!(transport.send(req), server_task, attacker_watch);
    assert_eq!(
        send_result.unwrap_err(),
        TransportError::RedirectRefused { status: 307 }
    );
    assert_eq!(
        attacker_hits.load(Ordering::SeqCst),
        0,
        "attacker server must receive 0 connections / 0 bytes"
    );
}

#[tokio::test]
async fn live_hyper_transport_handles_200_and_eof_cleanly() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();

    let server_task = async {
        let (mut sock, _) = listener.accept().await.unwrap();
        let mut buf = [0u8; 2048];
        let _ = sock.read(&mut buf).await;
        let body = r#"{"access_token":"live-acc","refresh_token":"live-rt","expires_in":3600}"#;
        let reply = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
        let _ = sock.write_all(reply.as_bytes()).await;
        let _ = sock.shutdown().await;
    };

    let transport = HyperOAuthTransport::default();
    let req = OAuthHttpRequest::post(
        format!("http://{addr}/oauth/token"),
        HostPinPolicy::LoopbackTestOnly,
    )
    .header("Content-Type", "application/json")
    .body(SecretString::new(r#"{"grant_type":"refresh_token"}"#))
    .timeout_ms(5_000);

    let (resp, ()) = tokio::join!(transport.send(req), server_task);
    let resp = resp.unwrap();
    assert_eq!(resp.status, 200);
    assert!(resp.body_str().contains("live-acc"));
}

#[test]
fn host_pinning_rejects_lookalike_homograph_ipv4_alias_and_non_https_urls() {
    let pin = HostPinPolicy::ExactHttps(&["auth.openai.com"]);
    assert!(validate_pinned_url("https://auth.openai.com/oauth/token", &pin).is_ok());

    for bad in [
        "http://auth.openai.com/oauth/token",
        "https://auth.openai.com:8443/oauth/token",
        "https://user:pass@auth.openai.com/oauth/token",
        "https://auth.openai.com.evil.com/oauth/token",
        "https://evil-auth.openai.com/oauth/token",
        "https://аuth.openai.com/oauth/token",
        "https://１２７。１/oauth/token",
        "https://0x7f.1/oauth/token",
        "https://0177.0.0.1/oauth/token",
        "https://auth.openai.com./oauth/token",
        "https://auth.openai.com/oauth/token#frag",
    ] {
        assert!(
            matches!(
                validate_pinned_url(bad, &pin),
                Err(TransportError::HostRejected(_))
            ),
            "must reject lookalike/unsafe URL: {bad}"
        );
    }
}

#[tokio::test]
async fn zero_secret_bytes_in_debug_display_and_error_diagnostics() {
    let canaries = [
        "CANARY_ACCESS_TOKEN_7f8e9d",
        "CANARY_REFRESH_TOKEN_1a2b3c",
        "CANARY_CLIENT_SECRET_4d5e6f",
        "CANARY_HEADER_BEARER_998877",
        "CANARY_UPSTREAM_ECHO_LEAK_5544",
    ];

    let creds = OAuthCredentials::new(
        SecretString::new(canaries[0]),
        SecretString::new(canaries[1]),
        1_800_000_000_000,
    );
    let req = OAuthHttpRequest::post(
        "https://auth.openai.com/oauth/token",
        HostPinPolicy::ExactHttps(&["auth.openai.com"]),
    )
    .secret_header(
        "Authorization",
        SecretString::new(format!("Bearer {}", canaries[3])),
    )
    .secret_header("x-nous-refresh-token", SecretString::new(canaries[1]))
    .body(SecretString::new(format!(
        r#"{{"refresh_token":"{}","client_secret":"{}"}}"#,
        canaries[1], canaries[2]
    )));
    let resp = OAuthHttpResponse::new(
        400,
        BTreeMap::new(),
        format!(
            r#"{{"error":"invalid_grant","error_description":"leaked {}"}}"#,
            canaries[4]
        ),
    );
    let wal_rec = GrantWalRecord::Rotated {
        attempt_id: "att-1".to_owned(),
        next_refresh: SecretString::new(canaries[1]),
        needs_login: false,
        unverified: false,
    };
    let google_cfg = GoogleAntigravityRefreshConfig {
        token_url: format!("https://user:{}@oauth2.googleapis.com/token", canaries[2]),
        ..GoogleAntigravityRefreshConfig::new("cid", SecretString::new(canaries[2]))
    };
    let mut generic_cfg = GenericOAuth2RefreshConfig::qwen("qwen-cid");
    generic_cfg.client_secret = Some(SecretString::new(canaries[2]));
    generic_cfg.token_url = format!(
        "https://user:{}@chat.qwen.ai/token?secret={}",
        canaries[2], canaries[3]
    );
    let chatgpt_cfg = ChatGptRefreshConfig {
        token_url: format!("https://u:{}@auth.openai.com/oauth/token", canaries[3]),
        ..Default::default()
    };
    let acct_rec = AccountRecord::new(
        OAuthProviderId::ChatGpt,
        "a1",
        "l1",
        1_750_000_000_000,
        creds.clone(),
    );
    let kiro_meta = KiroRefreshMetadata {
        client_id: Some("kiro-cid".to_owned()),
        client_secret: Some(SecretString::new(canaries[2])),
        ..Default::default()
    };

    let err = refresh_chatgpt_token(
        &SecretString::new(canaries[1]),
        &ChatGptRefreshConfig::default(),
        1_750_000_000_000,
        &OneShotResponse(resp.clone()),
        Box::new(|_| Ok(())),
    )
    .await
    .unwrap_err();
    let diag = OAuthRefreshDiagnostic::from_error(&err, "p123456", 1_750_000_000_000);

    let surfaces = [
        format!("{creds:?}"),
        format!("{acct_rec:?}"),
        format!("{req:?}"),
        format!("{resp:?}"),
        format!("{wal_rec:?}"),
        format!("{google_cfg:?}"),
        format!("{generic_cfg:?}"),
        format!("{chatgpt_cfg:?}"),
        format!("{kiro_meta:?}"),
        format!("{err:?}"),
        format!("{err}"),
        format!("{diag:?}"),
        format!("{diag}"),
    ];
    for surface in &surfaces {
        for canary in canaries {
            assert!(
                !surface.contains(canary),
                "secret canary '{canary}' leaked into surface: {surface}"
            );
        }
    }
}

#[test]
fn disk_wal_persists_dispatched_and_retired_across_restarts_and_blocks_traversal() {
    let dir = std::env::temp_dir().join(format!("ocx-wal-test-{}", generate_uuid_v4().unwrap()));
    let issuer = "https://portal.nousresearch.com";
    let rt1 = SecretString::new("rt-nous-crash-secret-canary-1");
    let grant1 = credential_grant_hash(issuer, &rt1);
    let rt2 = SecretString::new("rt-nous-retired-secret-canary-2");
    let grant2 = credential_grant_hash(issuer, &rt2);

    // Process 1 writes dispatched WAL for grant1 and retires grant2.
    {
        let wal1 = GrantWalStore::with_disk_dir(dir.clone());
        wal1.begin_dispatch(issuer, &grant1, "att-1".to_owned(), 100)
            .unwrap();
        wal1.retire_grant(&grant2, None);

        // Disk WAL file must contain zero raw secret bytes.
        let disk_raw = std::fs::read_to_string(dir.join(format!("{grant1}.json"))).unwrap();
        assert!(!disk_raw.contains("rt-nous-crash-secret-canary-1"));

        // Path traversal rejected before touching filesystem.
        assert!(!is_valid_grant_hash("../escape"));
        assert!(
            wal1.begin_dispatch(issuer, "../escape", "att-bad".to_owned(), 100)
                .is_err()
        );
    }

    // Process 2 restarts with the same WAL directory -> MUST fail closed for BOTH grants!
    {
        let wal2 = GrantWalStore::with_disk_dir(dir.clone());
        assert!(
            wal2.begin_dispatch(issuer, &grant1, "att-2".to_owned(), 200)
                .is_err()
        );
        assert!(wal2.is_retired(&grant2));
        assert!(
            wal2.begin_dispatch(issuer, &grant2, "att-3".to_owned(), 200)
                .is_err()
        );
    }

    // Corrupt WAL file on disk also fails closed.
    let grant3 = credential_grant_hash(issuer, &SecretString::new("rt-corrupt-3"));
    std::fs::write(dir.join(format!("{grant3}.json")), "{not-valid-json").unwrap();
    {
        let wal3 = GrantWalStore::with_disk_dir(dir.clone());
        assert!(
            wal3.begin_dispatch(issuer, &grant3, "att-4".to_owned(), 300)
                .is_err()
        );
    }

    let _ = std::fs::remove_dir_all(&dir);
}

#[tokio::test]
async fn nous_post_200_terminal_rejection_sets_needs_reauth_and_diagnostic_terminal() {
    use ocx_host::oauth_refresh::coordinator::{
        AccountPoolStore, AccountSlotKey, RefreshCoordinator,
    };
    use ocx_host::oauth_refresh::tier2_vendors::{NousRefreshConfig, refresh_nous_token};
    let store = Arc::new(AccountPoolStore::new());
    let resp = OAuthHttpResponse::new(
        200,
        BTreeMap::new(),
        r#"{"access_token":"header.eyJzdWIiOiJ1MSIsInNjb3BlIjoicHJvZmlsZSJ9.sig","refresh_token":"rt-nous-rot2"}"#,
    );
    let coord = RefreshCoordinator::new(
        Arc::clone(&store),
        Arc::new(GrantWalStore::in_memory()),
        Arc::new(OneShotResponse(resp)) as Arc<dyn OAuthHttpTransport>,
    );
    let creds = OAuthCredentials::new(
        SecretString::new("acc-init"),
        SecretString::new("rt-nous-rot1"),
        1_750_000_000_000,
    );
    store.upsert_login(
        OAuthProviderId::Nous,
        "nous-1",
        "nl-1",
        1_750_000_000_000,
        creds,
    );
    let err = coord
        .refresh_account(
            OAuthProviderId::Nous,
            "nous-1",
            1_750_000_010_000,
            |rec, tr, rot| {
                Box::pin(async move {
                    refresh_nous_token(
                        &rec.credential.refresh,
                        &NousRefreshConfig::default(),
                        1_750_000_010_000,
                        tr,
                        rot,
                    )
                    .await
                })
            },
        )
        .await
        .unwrap_err();
    assert!(err.is_terminal(OAuthProviderId::Nous.policy()));
    assert!(OAuthRefreshDiagnostic::from_error(&err, "n1", 1_750_000_010_000).terminal);
    let after = store
        .get(&AccountSlotKey::new(OAuthProviderId::Nous, "nous-1"))
        .unwrap();
    assert!(after.needs_reauth);
    assert_eq!(after.credential.refresh.expose_secret(), "rt-nous-rot2");
}

#[tokio::test]
async fn workbuddy_enterprise_headers_composite_id_and_durable_providers() {
    use ocx_host::oauth_refresh::google_and_other::{
        refresh_durable_provider, refresh_workbuddy_token,
    };
    use ocx_host::oauth_refresh::{RefreshError, WorkBuddyMetadata};

    struct CaptureOne(
        std::sync::Mutex<Option<OAuthHttpRequest>>,
        OAuthHttpResponse,
    );
    impl OAuthHttpTransport for CaptureOne {
        fn send(
            &self,
            request: OAuthHttpRequest,
        ) -> BoxFuture<'_, Result<OAuthHttpResponse, TransportError>> {
            *self.0.lock().unwrap() = Some(request);
            let resp = self.1.clone();
            Box::pin(async move { Ok(resp) })
        }
    }

    let expired_tr = CaptureOne(
        std::sync::Mutex::new(None),
        OAuthHttpResponse::new(200, BTreeMap::new(), "{}"),
    );
    let expired_meta = WorkBuddyMetadata {
        uid: "u1".to_owned(),
        domain: "www.workbuddy.ai".to_owned(),
        enterprise_id: None,
        refresh_expires_at_ms: Some(1_700_000_000_000),
    };
    let wb_err = refresh_workbuddy_token(
        &SecretString::new("wb-rt"),
        &expired_meta,
        None,
        None,
        1_750_000_000_000,
        &expired_tr,
        Box::new(|_| Ok(())),
    )
    .await
    .unwrap_err();
    assert!(matches!(
        wb_err,
        RefreshError::EndpointRejected { terminal: true, .. }
    ));
    assert!(expired_tr.0.lock().unwrap().is_none());

    let ok_tr = CaptureOne(
        std::sync::Mutex::new(None),
        OAuthHttpResponse::new(
            200,
            BTreeMap::new(),
            r#"{"code":0,"data":{"accessToken":"wb-acc","refreshToken":"wb-rt2","expiresIn":3600}}"#,
        ),
    );
    let ent_meta = WorkBuddyMetadata {
        uid: "u1".to_owned(),
        domain: "www.workbuddy.ai".to_owned(),
        enterprise_id: Some("ent-9".to_owned()),
        refresh_expires_at_ms: Some(1_900_000_000_000),
    };
    let wb_creds = refresh_workbuddy_token(
        &SecretString::new("wb-rt1"),
        &ent_meta,
        None,
        None,
        1_750_000_000_000,
        &ok_tr,
        Box::new(|_| Ok(())),
    )
    .await
    .unwrap();
    assert_eq!(wb_creds.account_id.as_deref(), Some(r#"["u1","ent-9"]"#));
    let captured = ok_tr.0.lock().unwrap().clone().unwrap();
    assert!(
        captured
            .headers
            .iter()
            .any(|h| h.name == "X-Tenant-Id" && h.value.expose_secret() == "ent-9")
    );
    assert!(
        captured
            .headers
            .iter()
            .any(|h| h.name == "User-Agent" && h.value.expose_secret() == "WorkBuddy/5.5.6")
    );

    let mut zed_creds = OAuthCredentials::new(
        SecretString::new("zed-key"),
        SecretString::new("zed-key"),
        100,
    );
    zed_creds.account_id = Some("zed-user".to_owned());
    let zed_out = refresh_durable_provider(OAuthProviderId::Zed, &zed_creds).unwrap();
    assert_eq!(zed_out.expires_at_ms, u64::MAX);
    assert!(matches!(
        refresh_durable_provider(OAuthProviderId::Devin, &zed_creds),
        Err(RefreshError::EndpointRejected { terminal: true, .. })
    ));
}

#[tokio::test]
async fn pre_wire_not_sent_clears_wal_and_allows_subsequent_retry() {
    use ocx_host::oauth_refresh::RefreshError;
    use ocx_host::oauth_refresh::coordinator::{
        AccountPoolStore, RefreshCoordinator, RefreshOutcome,
    };
    use std::collections::VecDeque;
    use std::sync::Mutex;

    struct QueueTr(
        AtomicUsize,
        Mutex<VecDeque<Result<OAuthHttpResponse, TransportError>>>,
    );
    impl OAuthHttpTransport for QueueTr {
        fn send(
            &self,
            _req: OAuthHttpRequest,
        ) -> BoxFuture<'_, Result<OAuthHttpResponse, TransportError>> {
            self.0.fetch_add(1, Ordering::SeqCst);
            let next = self.1.lock().unwrap().pop_front().unwrap();
            Box::pin(async move { next })
        }
    }

    let store = Arc::new(AccountPoolStore::new());
    let wal = Arc::new(GrantWalStore::in_memory());
    let tr = Arc::new(QueueTr(
        AtomicUsize::new(0),
        Mutex::new(VecDeque::from([
            Err(TransportError::NotSent("DNS lookup failed")),
            Ok(OAuthHttpResponse::new(
                200,
                BTreeMap::new(),
                r#"{"access_token":"acc-ok","refresh_token":"rt-ok","expires_in":3600}"#,
            )),
        ])),
    ));
    let coord = RefreshCoordinator::new(
        Arc::clone(&store),
        Arc::clone(&wal),
        Arc::clone(&tr) as Arc<dyn OAuthHttpTransport>,
    );
    store.upsert_login(
        OAuthProviderId::ChatGpt,
        "acct-dns",
        "login-1",
        1_750_000_000_000,
        OAuthCredentials::new(
            SecretString::new("acc-init"),
            SecretString::new("rt-unused"),
            1_750_000_000_000,
        ),
    );
    let first = coord
        .refresh_account(
            OAuthProviderId::ChatGpt,
            "acct-dns",
            1_750_000_010_000,
            |rec, t, rot| {
                Box::pin(async move {
                    refresh_chatgpt_token(
                        &rec.credential.refresh,
                        &ChatGptRefreshConfig::default(),
                        1_750_000_010_000,
                        t,
                        rot,
                    )
                    .await
                })
            },
        )
        .await
        .unwrap_err();
    assert!(matches!(first, RefreshError::NotSent { .. }));
    let second = coord
        .refresh_account(
            OAuthProviderId::ChatGpt,
            "acct-dns",
            1_750_000_020_000,
            |rec, t, rot| {
                Box::pin(async move {
                    refresh_chatgpt_token(
                        &rec.credential.refresh,
                        &ChatGptRefreshConfig::default(),
                        1_750_000_020_000,
                        t,
                        rot,
                    )
                    .await
                })
            },
        )
        .await
        .unwrap();
    assert!(matches!(second, RefreshOutcome::Refreshed(_)));
    assert_eq!(tr.0.load(Ordering::SeqCst), 2);
}
