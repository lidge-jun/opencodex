#![forbid(unsafe_code)]

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

use ocx_host::oauth_refresh::chatgpt::{ChatGptRefreshConfig, refresh_chatgpt_token};
use ocx_host::oauth_refresh::coordinator::GrantWalRecord;
use ocx_host::oauth_refresh::google_and_other::{
    GoogleAntigravityRefreshConfig, OAuthRefreshDiagnostic,
};
use ocx_host::oauth_refresh::transport::{
    BoxFuture, HostPinPolicy, HyperOAuthTransport, OAuthHttpRequest, OAuthHttpResponse,
    OAuthHttpTransport, TransportError, validate_pinned_url,
};
use ocx_host::oauth_refresh::{KiroRefreshMetadata, OAuthCredentials};
use ocx_host::secret::SecretString;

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
        SecretString::new("Bearer CANARY_REDIRECT_SECRET_1"),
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
    let google_cfg = GoogleAntigravityRefreshConfig::new("cid", SecretString::new(canaries[2]));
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
        format!("{req:?}"),
        format!("{resp:?}"),
        format!("{wal_rec:?}"),
        format!("{google_cfg:?}"),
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
