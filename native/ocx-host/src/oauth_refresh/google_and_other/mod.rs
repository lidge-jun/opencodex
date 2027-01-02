//! P15-05 & P15-06: Google / Antigravity, Qwen / generic RFC 6749 OAuth2 codec,
//! Kiro, M365 Copilot, WorkBuddy AI, durable-key handling, and secret-redacted diagnostics.

pub mod enterprise;

pub use enterprise::{
    KIRO_DEFAULT_REGION, KiroRefreshConfig, WORKBUDDY_ALLOWED_HOSTS, WORKBUDDY_REFRESH_URL,
    normalize_kiro_region, refresh_kiro_token, refresh_workbuddy_token,
};

use std::fmt;

use serde::Deserialize;

use crate::secret::{REDACTED, SecretString};

use super::chatgpt::map_transport_err;
use super::transport::{HostPinPolicy, OAuthHttpRequest, OAuthHttpTransport};
use super::{
    CredentialPolicyClass, DEFAULT_REFRESH_TIMEOUT_MS, OAuthCredentials, OAuthProviderId,
    RefreshError, RotatedCallback, RotatedTokenNotice, STANDARD_TERMINAL_CODES, decode_jwt_payload,
    form_urlencode, parse_allowlisted_oauth_error,
};

pub const GOOGLE_TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
pub const GOOGLE_ALLOWED_HOSTS: &[&str] = &["oauth2.googleapis.com"];
pub const ANTIGRAVITY_LOAD_CODE_ASSIST_URL: &str =
    "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
pub const ANTIGRAVITY_CCA_ALLOWED_HOSTS: &[&str] = &["cloudcode-pa.googleapis.com"];

pub const M365_CLIENT_ID: &str = "c0ab8ce9-e9a0-42e7-b064-33d422df41f1";
pub const M365_TOKEN_URL: &str =
    "https://login.microsoftonline.com/organizations/oauth2/v2.0/token";
pub const M365_ALLOWED_HOSTS: &[&str] = &["login.microsoftonline.com"];
pub const M365_SCOPE: &str = "openid profile offline_access https://substrate.office.com/sydney/M365Chat.Read https://substrate.office.com/sydney/sydney.readwrite";

pub const QWEN_TOKEN_URL: &str = "https://chat.qwen.ai/api/v1/oauth2/token";
pub const QWEN_ALLOWED_HOSTS: &[&str] = &["chat.qwen.ai"];

const FIVE_MIN_MS: u64 = 5 * 60 * 1000;

#[derive(Clone)]
pub struct GoogleAntigravityRefreshConfig {
    pub token_url: String,
    pub cca_url: Option<String>,
    pub token_host_pin: HostPinPolicy,
    pub cca_host_pin: HostPinPolicy,
    pub client_id: String,
    pub client_secret: SecretString,
    pub timeout_ms: u64,
}

impl fmt::Debug for GoogleAntigravityRefreshConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GoogleAntigravityRefreshConfig")
            .field(
                "token_url",
                &crate::secret::redact_url_userinfo(&self.token_url),
            )
            .field(
                "cca_url",
                &self
                    .cca_url
                    .as_deref()
                    .map(crate::secret::redact_url_userinfo),
            )
            .field("client_id", &self.client_id)
            .field("client_secret", &REDACTED)
            .field("timeout_ms", &self.timeout_ms)
            .finish()
    }
}

impl GoogleAntigravityRefreshConfig {
    pub fn new(client_id: impl Into<String>, client_secret: SecretString) -> Self {
        Self {
            token_url: GOOGLE_TOKEN_URL.to_owned(),
            cca_url: Some(ANTIGRAVITY_LOAD_CODE_ASSIST_URL.to_owned()),
            token_host_pin: HostPinPolicy::ExactHttps(GOOGLE_ALLOWED_HOSTS),
            cca_host_pin: HostPinPolicy::ExactHttps(ANTIGRAVITY_CCA_ALLOWED_HOSTS),
            client_id: client_id.into(),
            client_secret,
            timeout_ms: DEFAULT_REFRESH_TIMEOUT_MS,
        }
    }
}

#[derive(Deserialize)]
struct GoogleTokenPayload {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<f64>,
    id_token: Option<String>,
}

/// P15-05: Google / Antigravity OAuth refresh + optional CCA project discovery.
/// Persists rotated refresh token BEFORE CCA discovery so a discovery outage never loses it.
pub async fn refresh_google_antigravity_token(
    refresh_token: &SecretString,
    config: &GoogleAntigravityRefreshConfig,
    now_ms: u64,
    transport: &dyn OAuthHttpTransport,
    mut on_rotated: RotatedCallback<'_>,
) -> Result<OAuthCredentials, RefreshError> {
    let provider = OAuthProviderId::GoogleAntigravity;
    if refresh_token.is_empty() {
        return Err(RefreshError::NotSent {
            provider,
            reason: "empty refresh token",
        });
    }

    let body = form_urlencode(&[
        ("grant_type", "refresh_token"),
        ("client_id", &config.client_id),
        ("client_secret", config.client_secret.expose_secret()),
        ("refresh_token", refresh_token.expose_secret()),
    ]);
    let req = OAuthHttpRequest::post(config.token_url.clone(), config.token_host_pin.clone())
        .header("Accept", "application/json")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(body)
        .timeout_ms(config.timeout_ms);
    let resp = transport
        .send(req)
        .await
        .map_err(|err| map_transport_err(provider, err))?;

    if !resp.is_success() {
        if resp.status >= 500 {
            return Err(RefreshError::Ambiguous {
                provider,
                status: Some(resp.status),
                reason: "upstream server error",
            });
        }
        let oauth_error = parse_allowlisted_oauth_error(resp.body_bytes());
        let terminal = oauth_error
            .as_deref()
            .is_some_and(|c| STANDARD_TERMINAL_CODES.contains(&c));
        return Err(RefreshError::EndpointRejected {
            provider,
            status: Some(resp.status),
            oauth_error,
            terminal,
            refresh_attention: false,
        });
    }

    let payload: GoogleTokenPayload =
        serde_json::from_slice(resp.body_bytes()).map_err(|_| RefreshError::Ambiguous {
            provider,
            status: Some(resp.status),
            reason: "unreadable token response JSON",
        })?;
    let rotated = payload
        .refresh_token
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(SecretString::new)
        .unwrap_or_else(|| refresh_token.clone());
    on_rotated(RotatedTokenNotice {
        refresh_token: rotated.clone(),
        needs_login: false,
        unverified: false,
    })?;

    let access_raw = payload
        .access_token
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or(RefreshError::InvalidResponse {
            provider,
            reason: "missing access_token",
        })?;
    let ttl_s = payload
        .expires_in
        .filter(|&v| v.is_finite() && v >= 0.0)
        .unwrap_or(3600.0);
    let expires_at_ms = now_ms
        .saturating_add((ttl_s * 1000.0) as u64)
        .saturating_sub(FIVE_MIN_MS);

    let mut creds = OAuthCredentials::new(SecretString::new(access_raw), rotated, expires_at_ms);
    let claims = payload
        .id_token
        .as_deref()
        .and_then(decode_jwt_payload)
        .or_else(|| decode_jwt_payload(access_raw));
    if let Some(map) = claims {
        creds.account_id = map
            .get("sub")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned);
        creds.email = map
            .get("email")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_ascii_lowercase());
    }

    if let Some(cca_url) = &config.cca_url {
        let cca_req = OAuthHttpRequest::post(cca_url.clone(), config.cca_host_pin.clone())
            .secret_header(
                "Authorization",
                SecretString::new(format!("Bearer {access_raw}")),
            )
            .header("Accept", "*/*")
            .header("Content-Type", "application/json")
            .body(SecretString::new(
                r#"{"metadata":{"ideType":"ANTIGRAVITY"}}"#,
            ))
            .timeout_ms(config.timeout_ms);
        if let Ok(cca_resp) = transport.send(cca_req).await
            && cca_resp.is_success()
            && let Ok(serde_json::Value::Object(map)) =
                serde_json::from_slice::<serde_json::Value>(cca_resp.body_bytes())
        {
            creds.project_id = extract_cca_project_id(&map);
        }
    }
    Ok(creds)
}

fn extract_cca_project_id(map: &serde_json::Map<String, serde_json::Value>) -> Option<String> {
    for key in ["cloudaicompanionProject", "projectId", "project"] {
        match map.get(key) {
            Some(serde_json::Value::String(s)) if !s.is_empty() => return Some(s.clone()),
            Some(serde_json::Value::Object(obj)) => {
                if let Some(id) = obj
                    .get("id")
                    .and_then(|v| v.as_str())
                    .filter(|s| !s.is_empty())
                {
                    return Some(id.to_owned());
                }
            }
            _ => {}
        }
    }
    None
}

#[derive(Clone)]
pub struct GenericOAuth2RefreshConfig {
    pub provider: OAuthProviderId,
    pub token_url: String,
    pub host_pin: HostPinPolicy,
    pub client_id: String,
    pub client_secret: Option<SecretString>,
    pub scope: Option<String>,
    pub expiry_skew_ms: u64,
    pub timeout_ms: u64,
}

impl fmt::Debug for GenericOAuth2RefreshConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("GenericOAuth2RefreshConfig")
            .field("provider", &self.provider)
            .field(
                "token_url",
                &crate::secret::redact_url_userinfo(&self.token_url),
            )
            .field("host_pin", &self.host_pin)
            .field("client_id", &self.client_id)
            .field(
                "client_secret",
                &self.client_secret.as_ref().map(|_| REDACTED),
            )
            .field("scope", &self.scope)
            .field("expiry_skew_ms", &self.expiry_skew_ms)
            .field("timeout_ms", &self.timeout_ms)
            .finish()
    }
}

impl GenericOAuth2RefreshConfig {
    pub fn m365_copilot() -> Self {
        Self {
            provider: OAuthProviderId::M365Copilot,
            token_url: M365_TOKEN_URL.to_owned(),
            host_pin: HostPinPolicy::ExactHttps(M365_ALLOWED_HOSTS),
            client_id: M365_CLIENT_ID.to_owned(),
            client_secret: None,
            scope: Some(M365_SCOPE.to_owned()),
            expiry_skew_ms: 0,
            timeout_ms: DEFAULT_REFRESH_TIMEOUT_MS,
        }
    }

    pub fn qwen(client_id: impl Into<String>) -> Self {
        Self {
            provider: OAuthProviderId::Qwen,
            token_url: QWEN_TOKEN_URL.to_owned(),
            host_pin: HostPinPolicy::ExactHttps(QWEN_ALLOWED_HOSTS),
            client_id: client_id.into(),
            client_secret: None,
            scope: None,
            expiry_skew_ms: FIVE_MIN_MS,
            timeout_ms: DEFAULT_REFRESH_TIMEOUT_MS,
        }
    }
}

/// P15-05/P15-06: Standard RFC 6749 form-urlencoded refresh codec (M365 Copilot, Qwen,
/// and remaining OAuth2 providers) with strict host pinning and secret redaction.
pub async fn refresh_generic_oauth2_token(
    refresh_token: &SecretString,
    config: &GenericOAuth2RefreshConfig,
    now_ms: u64,
    transport: &dyn OAuthHttpTransport,
    mut on_rotated: RotatedCallback<'_>,
) -> Result<OAuthCredentials, RefreshError> {
    let provider = config.provider;
    if refresh_token.is_empty() {
        return Err(RefreshError::NotSent {
            provider,
            reason: "empty refresh token",
        });
    }
    let mut pairs: Vec<(&str, &str)> = vec![
        ("grant_type", "refresh_token"),
        ("client_id", &config.client_id),
        ("refresh_token", refresh_token.expose_secret()),
    ];
    if let Some(secret) = &config.client_secret {
        pairs.push(("client_secret", secret.expose_secret()));
    }
    if let Some(scope) = &config.scope {
        pairs.push(("scope", scope));
    }
    let req = OAuthHttpRequest::post(config.token_url.clone(), config.host_pin.clone())
        .header("Accept", "application/json")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .body(form_urlencode(&pairs))
        .timeout_ms(config.timeout_ms);
    let resp = transport
        .send(req)
        .await
        .map_err(|err| map_transport_err(provider, err))?;

    if !resp.is_success() {
        if resp.status >= 500 {
            return Err(RefreshError::Ambiguous {
                provider,
                status: Some(resp.status),
                reason: "upstream server error",
            });
        }
        let oauth_error = parse_allowlisted_oauth_error(resp.body_bytes());
        let terminal = oauth_error
            .as_deref()
            .is_some_and(|c| STANDARD_TERMINAL_CODES.contains(&c));
        return Err(RefreshError::EndpointRejected {
            provider,
            status: Some(resp.status),
            oauth_error,
            terminal,
            refresh_attention: false,
        });
    }

    let payload: GoogleTokenPayload =
        serde_json::from_slice(resp.body_bytes()).map_err(|_| RefreshError::Ambiguous {
            provider,
            status: Some(resp.status),
            reason: "unreadable token response JSON",
        })?;
    let rotated = payload
        .refresh_token
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(SecretString::new)
        .unwrap_or_else(|| refresh_token.clone());
    on_rotated(RotatedTokenNotice {
        refresh_token: rotated.clone(),
        needs_login: false,
        unverified: false,
    })?;
    let access_raw = payload
        .access_token
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or(RefreshError::InvalidResponse {
            provider,
            reason: "missing access_token",
        })?;

    if provider == OAuthProviderId::M365Copilot {
        let claims = decode_jwt_payload(access_raw).ok_or(RefreshError::InvalidResponse {
            provider,
            reason: "invalid M365 JWT access token",
        })?;
        let oid = claims
            .get("oid")
            .and_then(|v| v.as_str())
            .filter(|s| is_guid(s))
            .ok_or(RefreshError::InvalidResponse {
                provider,
                reason: "missing valid oid claim",
            })?;
        let tid = claims
            .get("tid")
            .and_then(|v| v.as_str())
            .filter(|s| is_guid(s))
            .ok_or(RefreshError::InvalidResponse {
                provider,
                reason: "missing valid tid claim",
            })?;
        let exp_s =
            claims
                .get("exp")
                .and_then(|v| v.as_u64())
                .ok_or(RefreshError::InvalidResponse {
                    provider,
                    reason: "missing exp claim",
                })?;
        let mut creds = OAuthCredentials::new(
            SecretString::new(access_raw),
            rotated,
            exp_s.saturating_mul(1000),
        );
        creds.account_id = Some(format!("{oid}@{tid}"));
        creds.email = claims
            .get("preferred_username")
            .or_else(|| claims.get("upn"))
            .and_then(|v| v.as_str())
            .map(str::to_owned);
        return Ok(creds);
    }

    let ttl_s = payload
        .expires_in
        .filter(|&v| v.is_finite() && v >= 0.0)
        .unwrap_or(3600.0);
    let expires_at_ms = now_ms
        .saturating_add((ttl_s * 1000.0) as u64)
        .saturating_sub(config.expiry_skew_ms);
    Ok(OAuthCredentials::new(
        SecretString::new(access_raw),
        rotated,
        expires_at_ms,
    ))
}

/// Durable static-key providers (Devin, DSH, OrcaRouter, Command Code, Meta Muse, Zed).
pub fn refresh_durable_provider(
    provider: OAuthProviderId,
    previous: &OAuthCredentials,
) -> Result<OAuthCredentials, RefreshError> {
    if provider.policy().class != CredentialPolicyClass::Durable {
        return Err(RefreshError::NotSent {
            provider,
            reason: "provider is not a durable static-key class",
        });
    }
    match provider {
        OAuthProviderId::Devin | OAuthProviderId::DshAccount | OAuthProviderId::OrcaRouterOAuth => {
            Err(RefreshError::EndpointRejected {
                provider,
                status: Some(401),
                oauth_error: Some("invalid_grant".to_owned()),
                terminal: true,
                refresh_attention: false,
            })
        }
        OAuthProviderId::CommandCode | OAuthProviderId::MetaMuse | OAuthProviderId::Zed => {
            if previous.refresh.is_empty() {
                return Err(RefreshError::AccountUnavailable {
                    provider,
                    reason: "durable key missing",
                });
            }
            if provider == OAuthProviderId::Zed && previous.account_id.is_none() {
                return Err(RefreshError::AccountUnavailable {
                    provider,
                    reason: "Zed credential missing account id",
                });
            }
            let mut next = previous.clone();
            next.access = previous.refresh.clone();
            next.expires_at_ms = u64::MAX;
            Ok(next)
        }
        _ => Err(RefreshError::NotSent {
            provider,
            reason: "unsupported durable provider",
        }),
    }
}

/// Secret-redacted refresh diagnostic record safe for logs and management APIs.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OAuthRefreshDiagnostic {
    pub provider: OAuthProviderId,
    pub account_label: String,
    pub ok: bool,
    pub http_status: Option<u16>,
    pub oauth_error: Option<String>,
    pub terminal: bool,
    pub outcome_tag: &'static str,
    pub recorded_at_ms: u64,
}

impl OAuthRefreshDiagnostic {
    pub fn success(
        provider: OAuthProviderId,
        account_label: impl Into<String>,
        now_ms: u64,
    ) -> Self {
        Self {
            provider,
            account_label: account_label.into(),
            ok: true,
            http_status: Some(200),
            oauth_error: None,
            terminal: false,
            outcome_tag: "refreshed",
            recorded_at_ms: now_ms,
        }
    }

    pub fn from_error(err: &RefreshError, account_label: impl Into<String>, now_ms: u64) -> Self {
        let provider = err.provider();
        let policy = provider.policy();
        let (http_status, oauth_error, outcome_tag) = match err {
            RefreshError::NotSent { .. } => (None, None, "not_sent"),
            RefreshError::RedirectRefused { status, .. } => {
                (Some(*status), None, "redirect_refused")
            }
            RefreshError::HostRejected { .. } => (None, None, "host_rejected"),
            RefreshError::EndpointRejected {
                status,
                oauth_error,
                ..
            } => (*status, oauth_error.clone(), "endpoint_rejected"),
            RefreshError::Ambiguous { status, .. } => (*status, None, "ambiguous"),
            RefreshError::InvalidResponse { .. } => (None, None, "invalid_response"),
            RefreshError::ForeignAccount { .. } => (None, None, "foreign_account"),
            RefreshError::UnusableAccess { .. } => (None, None, "unusable_access"),
            RefreshError::GrantHeld { .. } => (None, None, "grant_held"),
            RefreshError::AccountUnavailable { .. } => (None, None, "account_unavailable"),
            RefreshError::FlightBusy { .. } => (None, None, "flight_busy"),
            RefreshError::Cancelled { .. } => (None, None, "cancelled"),
        };
        Self {
            provider,
            account_label: account_label.into(),
            ok: false,
            http_status,
            oauth_error,
            terminal: err.is_terminal(policy),
            outcome_tag,
            recorded_at_ms: now_ms,
        }
    }
}

impl fmt::Display for OAuthRefreshDiagnostic {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(
            f,
            "[oauth:{}] account={} ok={} outcome={} status={} code={} terminal={}",
            self.provider,
            self.account_label,
            self.ok,
            self.outcome_tag,
            self.http_status
                .map_or_else(|| "none".to_owned(), |s| s.to_string()),
            self.oauth_error.as_deref().unwrap_or("none"),
            self.terminal
        )
    }
}

fn is_guid(s: &str) -> bool {
    let bytes = s.as_bytes();
    bytes.len() == 36
        && bytes.iter().enumerate().all(|(idx, &b)| {
            if matches!(idx, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}
