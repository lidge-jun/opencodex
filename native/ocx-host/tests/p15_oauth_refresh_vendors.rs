#![forbid(unsafe_code)]

use std::collections::{BTreeMap, VecDeque};
use std::sync::Mutex;

use ocx_host::oauth_refresh::anthropic::{
    AnthropicInstance, AnthropicRefreshConfig, ClaudeCliContinuityObservation,
    assert_no_cross_anthropic_registration, bind_anthropic_identity,
    evaluate_claude_cli_continuity, refresh_anthropic_token,
};
use ocx_host::oauth_refresh::chatgpt::{
    ChatGptCallerMode, ChatGptDomainClaim, ChatGptRefreshConfig, ChatGptRefreshFailureReason,
    NativeMainClaimLock, NativeMainClaimState, classify_chatgpt_refresh_failure,
    inspect_chatgpt_domain_claim, refresh_chatgpt_token,
};
use ocx_host::oauth_refresh::coordinator::AccountPoolStore;
use ocx_host::oauth_refresh::google_and_other::{
    GenericOAuth2RefreshConfig, GoogleAntigravityRefreshConfig, KiroRefreshConfig,
    normalize_kiro_region, refresh_generic_oauth2_token, refresh_google_antigravity_token,
    refresh_kiro_token,
};
use ocx_host::oauth_refresh::tier2_vendors::{
    CursorRefreshConfig, GitHubCopilotRefreshConfig, KimiRefreshConfig, NousRefreshConfig,
    XaiRefreshConfig, normalize_github_copilot_host, refresh_cursor_token,
    refresh_github_copilot_token, refresh_kimi_token, refresh_nous_token,
    refresh_xai_or_grok_legacy_token, validate_copilot_api_base_url,
};
use ocx_host::oauth_refresh::transport::{
    BoxFuture, OAuthHttpRequest, OAuthHttpResponse, OAuthHttpTransport, TransportError,
};
use ocx_host::oauth_refresh::{
    CredentialSource, KiroRefreshMetadata, OAuthCredentials, OAuthProviderId, RefreshError,
};
use ocx_host::secret::SecretString;

struct RecordingTransport {
    requests: Mutex<Vec<OAuthHttpRequest>>,
    responses: Mutex<VecDeque<Result<OAuthHttpResponse, TransportError>>>,
}

impl RecordingTransport {
    fn new(responses: Vec<Result<OAuthHttpResponse, TransportError>>) -> Self {
        Self {
            requests: Mutex::new(Vec::new()),
            responses: Mutex::new(responses.into()),
        }
    }

    fn captured(&self) -> Vec<OAuthHttpRequest> {
        self.requests.lock().unwrap().clone()
    }
}

impl OAuthHttpTransport for RecordingTransport {
    fn send(
        &self,
        request: OAuthHttpRequest,
    ) -> BoxFuture<'_, Result<OAuthHttpResponse, TransportError>> {
        self.requests.lock().unwrap().push(request);
        let resp = self
            .responses
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or(Err(TransportError::Ambiguous("no scripted response")));
        Box::pin(async move { resp })
    }
}

fn b64url(data: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = *chunk.get(1).unwrap_or(&0) as u32;
        let b2 = *chunk.get(2).unwrap_or(&0) as u32;
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 63) as usize] as char);
        out.push(TABLE[((n >> 12) & 63) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 63) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 63) as usize] as char);
        }
    }
    out
}

fn fake_jwt(payload: &serde_json::Value) -> String {
    let hdr = b64url(br#"{"alg":"none"}"#);
    let body = b64url(payload.to_string().as_bytes());
    format!("{hdr}.{body}.sig")
}

fn ok_json(body: &str) -> Result<OAuthHttpResponse, TransportError> {
    Ok(OAuthHttpResponse::new(200, BTreeMap::new(), body))
}

fn err_status(status: u16, body: &str) -> Result<OAuthHttpResponse, TransportError> {
    Ok(OAuthHttpResponse::new(status, BTreeMap::new(), body))
}

#[tokio::test]
async fn p15_03_chatgpt_pool_workspace_and_native_main_claim_lock() {
    // Nested error.code & code-only vs pool description-only 400.
    let nested = classify_chatgpt_refresh_failure(
        401,
        br#"{"error":{"code":"refresh_token_reused","message":"secret-ignored"}}"#,
        false,
    );
    assert_eq!(nested.reason, ChatGptRefreshFailureReason::Revoked);
    assert_eq!(nested.code, Some("refresh_token_reused"));

    let desc_only = br#"{"error_description":"Refresh token has been revoked"}"#;
    assert_eq!(
        classify_chatgpt_refresh_failure(400, desc_only, false).reason,
        ChatGptRefreshFailureReason::Unknown
    );
    assert_eq!(
        classify_chatgpt_refresh_failure(400, desc_only, true).reason,
        ChatGptRefreshFailureReason::Revoked
    );

    // Conflicting top-level vs namespaced chatgpt_account_id -> Invalid.
    let conflict_jwt = fake_jwt(&serde_json::json!({
        "chatgpt_account_id": "ws-a",
        "https://api.openai.com/auth": { "chatgpt_account_id": "ws-b" },
        "exp": 1_800_000_000
    }));
    assert_eq!(
        inspect_chatgpt_domain_claim(&conflict_jwt),
        ChatGptDomainClaim::Invalid
    );

    // Pool refresh workspace mismatch preserves rotated RT via callback before erroring.
    let other_ws_jwt = fake_jwt(&serde_json::json!({
        "https://api.openai.com/auth": { "chatgpt_account_id": "ws-other" },
        "exp": 1_800_000_000
    }));
    let transport = RecordingTransport::new(vec![ok_json(
        &serde_json::json!({
            "access_token": other_ws_jwt,
            "refresh_token": "rt-rotated-preserved",
            "expires_in": 3600
        })
        .to_string(),
    )]);
    let mut rotated_seen = None;
    let cfg = ChatGptRefreshConfig {
        caller_mode: ChatGptCallerMode::CodexPool,
        expected_workspace: Some("ws-expected".to_owned()),
        ..Default::default()
    };
    let err = refresh_chatgpt_token(
        &SecretString::new("rt-old"),
        &cfg,
        1_750_000_000_000,
        &transport,
        Box::new(|n| {
            rotated_seen = Some(n.refresh_token.expose_secret().to_owned());
            Ok(())
        }),
    )
    .await
    .unwrap_err();
    assert!(matches!(
        err,
        RefreshError::UnusableAccess {
            rotated_preserved: true,
            ..
        }
    ));
    assert_eq!(rotated_seen.as_deref(), Some("rt-rotated-preserved"));

    // Native-main claim lock enforces shared vs exclusive semantics.
    let claim = NativeMainClaimLock::new();
    let s1 = claim.try_acquire_shared().unwrap();
    let s2 = claim.try_acquire_shared().unwrap();
    assert_eq!(claim.snapshot(), NativeMainClaimState::Shared(2));
    assert!(claim.try_acquire_exclusive().is_err());
    drop(s1);
    drop(s2);
    assert_eq!(claim.snapshot(), NativeMainClaimState::Idle);
    let ex = claim.try_acquire_exclusive().unwrap();
    assert_eq!(claim.snapshot(), NativeMainClaimState::Exclusive);
    assert!(claim.try_acquire_shared().is_err());
    drop(ex);
    assert_eq!(claim.snapshot(), NativeMainClaimState::Idle);
}

#[tokio::test]
async fn p15_03_anthropic_vs_anthropic2_scope_isolation_and_continuity() {
    let mut stored = OAuthCredentials::new(
        SecretString::new("acc-old"),
        SecretString::new("rt-shared"),
        1_750_000_000_000,
    );
    stored.source = CredentialSource::LocalCli;
    let disk = OAuthCredentials::new(
        SecretString::new("acc-disk-new"),
        SecretString::new("rt-shared"),
        1_750_005_000_000,
    );
    assert!(matches!(
        evaluate_claude_cli_continuity(
            AnthropicInstance::Anthropic,
            &stored,
            Some(&disk),
            1_750_000_000_000
        ),
        ClaudeCliContinuityObservation::Adopt { .. }
    ));
    assert_eq!(
        evaluate_claude_cli_continuity(
            AnthropicInstance::Anthropic2,
            &stored,
            Some(&disk),
            1_750_000_000_000
        ),
        ClaudeCliContinuityObservation::Absent
    );

    // Cross-instance duplicate registration blocked.
    let store = AccountPoolStore::new();
    let mut reg_creds = OAuthCredentials::new(
        SecretString::new("tok-a"),
        SecretString::new("rt-a"),
        1_800_000_000_000,
    );
    reg_creds.anthropic_identity = bind_anthropic_identity(
        &reg_creds.access,
        Some("acct-uuid-1"),
        Some("11111111-2222-3333-4444-555555555555"),
    );
    store.upsert_login(
        OAuthProviderId::Anthropic,
        "a1",
        "l1",
        1_750_000_000_000,
        reg_creds.clone(),
    );
    assert!(
        assert_no_cross_anthropic_registration(&store, AnthropicInstance::Anthropic2, &reg_creds)
            .is_err()
    );
    // Token-fingerprint collision without identity & LocalCli in anthropic2 both rejected.
    let no_id_same_rt = OAuthCredentials::new(
        SecretString::new("tok-other"),
        SecretString::new("rt-a"),
        1_800_000_000_000,
    );
    assert!(
        assert_no_cross_anthropic_registration(
            &store,
            AnthropicInstance::Anthropic2,
            &no_id_same_rt
        )
        .is_err()
    );
    let mut local_cli_a2 = OAuthCredentials::new(
        SecretString::new("tok-cli"),
        SecretString::new("rt-cli"),
        1_800_000_000_000,
    );
    local_cli_a2.source = CredentialSource::LocalCli;
    assert!(
        assert_no_cross_anthropic_registration(
            &store,
            AnthropicInstance::Anthropic2,
            &local_cli_a2
        )
        .is_err()
    );

    // Profile enrichment preserves exchange_org when profile omits org.
    let org_preserve_tr = RecordingTransport::new(vec![
        ok_json(
            r#"{"access_token":"tok-org-ok","refresh_token":"rt-org-2","expires_in":3600,"organization":{"uuid":"11111111-2222-3333-4444-555555555555"}}"#,
        ),
        ok_json(r#"{"account":{"uuid":"acct-uuid-1"}}"#),
    ]);
    let enriched = refresh_anthropic_token(
        &reg_creds,
        &AnthropicRefreshConfig::for_instance(AnthropicInstance::Anthropic),
        1_750_000_000_000,
        &org_preserve_tr,
        Box::new(|_| Ok(())),
    )
    .await
    .unwrap();
    assert_eq!(
        enriched
            .anthropic_identity
            .as_ref()
            .and_then(|id| id.organization_uuid.as_deref()),
        Some("11111111-2222-3333-4444-555555555555")
    );

    // ForeignAccount rejected when refresh returns different account UUID, while rotated RT is already saved.
    let transport = RecordingTransport::new(vec![
        ok_json(
            r#"{"access_token":"tok-foreign","refresh_token":"rt-rot-2","expires_in":3600,"account":{"uuid":"acct-uuid-DIFFERENT"}}"#,
        ),
        err_status(503, "profile down"),
    ]);
    let mut rotated_saved = false;
    let err = refresh_anthropic_token(
        &reg_creds,
        &AnthropicRefreshConfig::for_instance(AnthropicInstance::Anthropic),
        1_750_000_000_000,
        &transport,
        Box::new(|_| {
            rotated_saved = true;
            Ok(())
        }),
    )
    .await
    .unwrap_err();
    assert!(rotated_saved);
    assert!(matches!(err, RefreshError::ForeignAccount { .. }));
}

#[tokio::test]
async fn p15_04_tier2_vendors_protocols_headers_and_edge_cases() {
    // 1. xAI OIDC discovery rejects lookalike token_endpoint before sending refresh token.
    let bad_disc = RecordingTransport::new(vec![ok_json(
        r#"{"token_endpoint":"https://evil.auth.x.ai.attacker.test/oauth/token"}"#,
    )]);
    let err = refresh_xai_or_grok_legacy_token(
        &SecretString::new("rt-xai"),
        &XaiRefreshConfig::xai(),
        1_750_000_000_000,
        &bad_disc,
        Box::new(|_| Ok(())),
    )
    .await
    .unwrap_err();
    assert!(matches!(err, RefreshError::HostRejected { .. }));
    assert_eq!(
        bad_disc.captured().len(),
        1,
        "token POST must never be sent to evil host"
    );

    // 2. Cursor: Authorization Bearer header + "{}" + shouldLogout preserves rotated RT before terminal error.
    let cursor_tr = RecordingTransport::new(vec![ok_json(
        r#"{"accessToken":"","refreshToken":"rt-cursor-next","shouldLogout":true}"#,
    )]);
    let mut cursor_rot = None;
    let c_err = refresh_cursor_token(
        &SecretString::new("rt-cursor-old"),
        &CursorRefreshConfig::default(),
        1_750_000_000_000,
        &cursor_tr,
        Box::new(|n| {
            cursor_rot = Some((n.refresh_token.expose_secret().to_owned(), n.needs_login));
            Ok(())
        }),
    )
    .await
    .unwrap_err();
    assert!(matches!(
        c_err,
        RefreshError::EndpointRejected { terminal: true, .. }
    ));
    assert_eq!(cursor_rot, Some(("rt-cursor-next".to_owned(), true)));
    let c_req = &cursor_tr.captured()[0];
    assert_eq!(c_req.body.as_ref().unwrap().expose_secret(), "{}");

    // 3. Nous: x-nous-refresh-token header, 429=Ambiguous (0 retries), missing scope preserves rotated RT.
    let nous_429 = RecordingTransport::new(vec![err_status(429, r#"{"error":"rate_limit"}"#)]);
    let n_err = refresh_nous_token(
        &SecretString::new("rt-nous-1"),
        &NousRefreshConfig::default(),
        1_750_000_000_000,
        &nous_429,
        Box::new(|_| Ok(())),
    )
    .await
    .unwrap_err();
    assert!(matches!(
        n_err,
        RefreshError::Ambiguous {
            status: Some(429),
            ..
        }
    ));
    assert_eq!(nous_429.captured().len(), 1);
    assert!(
        nous_429.captured()[0]
            .headers
            .iter()
            .any(|h| h.name == "x-nous-refresh-token")
    );

    let nous_bad_scope_jwt = fake_jwt(&serde_json::json!({ "sub": "u1", "scope": "profile" }));
    let nous_scope_tr = RecordingTransport::new(vec![ok_json(
        &serde_json::json!({
            "access_token": nous_bad_scope_jwt,
            "refresh_token": "rt-nous-2"
        })
        .to_string(),
    )]);
    let mut nous_saved = None;
    let ns_err = refresh_nous_token(
        &SecretString::new("rt-nous-1"),
        &NousRefreshConfig::default(),
        1_750_000_000_000,
        &nous_scope_tr,
        Box::new(|n| {
            nous_saved = Some(n.refresh_token.expose_secret().to_owned());
            Ok(())
        }),
    )
    .await
    .unwrap_err();
    assert!(matches!(
        ns_err,
        RefreshError::EndpointRejected {
            oauth_error: Some(ref c),
            terminal: true,
            ..
        } if c == "insufficient_scope"
    ));
    assert_eq!(nous_saved.as_deref(), Some("rt-nous-2"));

    // 4. Kimi: X-Msh headers + refresh token user_id beats access token sub.
    let kimi_access = fake_jwt(&serde_json::json!({ "sub": "sub-weak" }));
    let kimi_rt =
        fake_jwt(&serde_json::json!({ "user_id": "uid-strong", "email": "ALICE@EXAMPLE.TEST" }));
    let kimi_tr = RecordingTransport::new(vec![ok_json(
        &serde_json::json!({
            "access_token": kimi_access,
            "refresh_token": kimi_rt,
            "expires_in": 3600
        })
        .to_string(),
    )]);
    let kimi_creds = refresh_kimi_token(
        &SecretString::new("rt-kimi-0"),
        &KimiRefreshConfig::default_with_device_id("dev-99"),
        1_750_000_000_000,
        &kimi_tr,
        Box::new(|_| Ok(())),
    )
    .await
    .unwrap();
    assert_eq!(kimi_creds.account_id.as_deref(), Some("uid-strong"));
    assert_eq!(kimi_creds.email.as_deref(), Some("alice@example.test"));

    // 5. GitHub Copilot host pinning & GHE tenant enforcement.
    assert_eq!(
        normalize_github_copilot_host("acme.ghe.com").as_deref(),
        Some("acme.ghe.com")
    );
    assert_eq!(normalize_github_copilot_host("a.b.ghe.com"), None);
    assert_eq!(
        validate_copilot_api_base_url("https://copilot-api.acme.ghe.com", "acme.ghe.com")
            .as_deref(),
        Some("https://copilot-api.acme.ghe.com")
    );
    assert_eq!(
        validate_copilot_api_base_url("https://api.githubcopilot.com", "acme.ghe.com"),
        None
    );

    let ghe_tr = RecordingTransport::new(vec![
        ok_json(
            r#"{"token":"cop-tok","expires_at":1800000000,"endpoints":{"api":"https://copilot-api.acme.ghe.com"}}"#,
        ),
        ok_json(r#"{"id":42,"login":"alice","email":"alice@acme.test"}"#),
    ]);
    let cop_creds = refresh_github_copilot_token(
        &SecretString::new("gho_durable_token"),
        &GitHubCopilotRefreshConfig::for_host("acme.ghe.com"),
        1_750_000_000_000,
        &ghe_tr,
        Box::new(|_| Ok(())),
    )
    .await
    .unwrap();
    assert_eq!(cop_creds.account_id.as_deref(), Some("acme.ghe.com:42"));
    assert_eq!(
        cop_creds.api_base_url.as_deref(),
        Some("https://copilot-api.acme.ghe.com")
    );
}

#[tokio::test]
async fn p15_05_06_google_kiro_m365_workbuddy_qwen_and_durable() {
    // 1. Google / Antigravity: form body with client_secret + CCA project discovery.
    let g_tr = RecordingTransport::new(vec![
        ok_json(r#"{"access_token":"g-acc","refresh_token":"g-rt2","expires_in":3600}"#),
        ok_json(r#"{"cloudaicompanionProject":{"id":"cca-proj-42"}}"#),
    ]);
    let g_creds = refresh_google_antigravity_token(
        &SecretString::new("g-rt1"),
        &GoogleAntigravityRefreshConfig::new("g-cid", SecretString::new("g-sec")),
        1_750_000_000_000,
        &g_tr,
        Box::new(|_| Ok(())),
    )
    .await
    .unwrap();
    assert_eq!(g_creds.project_id.as_deref(), Some("cca-proj-42"));

    // 2. Kiro: Desktop 401 Bad credentials -> terminal bad_credentials; SSO 400 invalid_request -> refresh_attention.
    assert_eq!(
        normalize_kiro_region(Some("eu-central-1")).as_deref(),
        Some("eu-central-1")
    );
    assert_eq!(normalize_kiro_region(Some("us-east-1.evil.com")), None);

    let kiro_desk =
        RecordingTransport::new(vec![err_status(401, r#"{"message":"Bad credentials"}"#)]);
    let kd_err = refresh_kiro_token(
        &SecretString::new("kiro-rt"),
        None,
        &KiroRefreshConfig::default(),
        1_750_000_000_000,
        &kiro_desk,
        Box::new(|_| Ok(())),
    )
    .await
    .unwrap_err();
    assert!(matches!(
        kd_err,
        RefreshError::EndpointRejected {
            oauth_error: Some(ref c),
            terminal: true,
            ..
        } if c == "bad_credentials"
    ));

    let kiro_sso = RecordingTransport::new(vec![err_status(400, r#"{"error":"invalid_request"}"#)]);
    let sso_meta = KiroRefreshMetadata {
        sso_region: Some("us-west-2".to_owned()),
        client_id: Some("sso-cid".to_owned()),
        client_secret: Some(SecretString::new("sso-sec")),
        ..Default::default()
    };
    let ks_err = refresh_kiro_token(
        &SecretString::new("kiro-rt"),
        Some(&sso_meta),
        &KiroRefreshConfig::default(),
        1_750_000_000_000,
        &kiro_sso,
        Box::new(|_| Ok(())),
    )
    .await
    .unwrap_err();
    assert!(matches!(
        ks_err,
        RefreshError::EndpointRejected {
            terminal: false,
            refresh_attention: true,
            ..
        }
    ));

    // 3. M365 Copilot JWT GUID oid@tid + Qwen RFC 6749 codec.
    let m365_jwt = fake_jwt(&serde_json::json!({
        "oid": "11111111-2222-3333-4444-555555555555",
        "tid": "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
        "exp": 1_800_000_000,
        "preferred_username": "alice@corp.test"
    }));
    let m365_tr = RecordingTransport::new(vec![ok_json(
        &serde_json::json!({ "access_token": m365_jwt, "refresh_token": "m365-rt2" }).to_string(),
    )]);
    let m365_creds = refresh_generic_oauth2_token(
        &SecretString::new("m365-rt1"),
        &GenericOAuth2RefreshConfig::m365_copilot(),
        1_750_000_000_000,
        &m365_tr,
        Box::new(|_| Ok(())),
    )
    .await
    .unwrap();
    assert_eq!(
        m365_creds.account_id.as_deref(),
        Some("11111111-2222-3333-4444-555555555555@aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee")
    );

    let qwen_tr = RecordingTransport::new(vec![ok_json(
        r#"{"access_token":"qwen-acc","refresh_token":"qwen-rt2","expires_in":7200}"#,
    )]);
    let qwen_creds = refresh_generic_oauth2_token(
        &SecretString::new("qwen-rt1"),
        &GenericOAuth2RefreshConfig::qwen("qwen-cid"),
        1_750_000_000_000,
        &qwen_tr,
        Box::new(|_| Ok(())),
    )
    .await
    .unwrap();
    assert_eq!(qwen_creds.access.expose_secret(), "qwen-acc");
}
