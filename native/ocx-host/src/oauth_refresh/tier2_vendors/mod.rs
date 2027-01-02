//! P15-04: Tier-2 vendor OAuth refresh protocol flows.
//!
//! Covers xAI, Legacy Grok (`grok-legacy-oauth`), Cursor, Kimi, Nous Portal,
//! and GitHub Copilot (public + GHE tenant host pinning).

pub mod copilot_nous;

pub use copilot_nous::{
    GITHUB_COPILOT_CLIENT_ID, GITHUB_COPILOT_DEFAULT_API_BASE, GITHUB_COPILOT_DEFAULT_HOST,
    GitHubCopilotRefreshConfig, NOUS_ALLOWED_HOSTS, NOUS_CLIENT_ID, NOUS_DEFAULT_ORIGIN,
    NOUS_REQUIRED_SCOPE, NousRefreshConfig, normalize_github_copilot_host,
    refresh_github_copilot_token, refresh_nous_token, validate_copilot_api_base_url,
};

use serde::Deserialize;

use crate::secret::SecretString;

use super::chatgpt::map_transport_err;
use super::transport::{
    HostPinPolicy, OAuthHttpRequest, OAuthHttpTransport, TransportError, validate_pinned_url,
};
use super::{
    DEFAULT_REFRESH_TIMEOUT_MS, OAuthCredentials, OAuthProviderId, RefreshError, RotatedCallback,
    RotatedTokenNotice, STANDARD_TERMINAL_CODES, decode_jwt_payload, form_urlencode,
    parse_allowlisted_oauth_error,
};

pub const XAI_CLIENT_ID: &str = "b1a00492-073a-47ea-816f-4c329264a828";
pub const XAI_DISCOVERY_URL: &str = "https://auth.x.ai/.well-known/openid-configuration";
pub const XAI_ALLOWED_HOSTS: &[&str] = &["auth.x.ai", "accounts.x.ai"];
const GROK_LEGACY_TERMINAL_CODES: &[&str] = &[
    "invalid_grant",
    "refresh_token_reused",
    "revoked_token",
    "access_denied",
    "expired_token",
];

pub const CURSOR_REFRESH_URL: &str = "https://api2.cursor.sh/auth/exchange_user_api_key";
pub const CURSOR_ALLOWED_HOSTS: &[&str] = &["api2.cursor.sh"];

pub const KIMI_CLIENT_ID: &str = "17e5f671-d194-4dfb-9706-5516cb48c098";
pub const KIMI_DEFAULT_ORIGIN: &str = "https://auth.kimi.com";
pub const KIMI_ALLOWED_HOSTS: &[&str] = &["auth.kimi.com"];
pub const KIMI_CLI_VERSION: &str = "0.14.0";

const TWO_MIN_MS: u64 = 2 * 60 * 1000;
const FIVE_MIN_MS: u64 = 5 * 60 * 1000;
const ONE_HOUR_MS: u64 = 60 * 60 * 1000;

#[derive(Clone)]
pub struct XaiRefreshConfig {
    pub provider: OAuthProviderId,
    pub discovery_url: String,
    pub host_pin: HostPinPolicy,
    pub client_id: String,
    pub timeout_ms: u64,
}

impl std::fmt::Debug for XaiRefreshConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("XaiRefreshConfig")
            .field("provider", &self.provider)
            .field(
                "discovery_url",
                &crate::secret::redact_url_userinfo(&self.discovery_url),
            )
            .field("host_pin", &self.host_pin)
            .field("client_id", &self.client_id)
            .field("timeout_ms", &self.timeout_ms)
            .finish()
    }
}

impl XaiRefreshConfig {
    pub fn xai() -> Self {
        Self {
            provider: OAuthProviderId::Xai,
            discovery_url: XAI_DISCOVERY_URL.to_owned(),
            host_pin: HostPinPolicy::ExactHttps(XAI_ALLOWED_HOSTS),
            client_id: XAI_CLIENT_ID.to_owned(),
            timeout_ms: DEFAULT_REFRESH_TIMEOUT_MS,
        }
    }

    pub fn grok_legacy() -> Self {
        Self {
            provider: OAuthProviderId::GrokLegacyOAuth,
            ..Self::xai()
        }
    }
}

#[derive(Deserialize)]
struct OidcDiscoveryPayload {
    token_endpoint: Option<String>,
}

#[derive(Deserialize)]
pub(crate) struct StandardTokenPayload {
    pub access_token: Option<String>,
    pub refresh_token: Option<String>,
    pub expires_in: Option<f64>,
    pub id_token: Option<String>,
}

/// Refresh xAI or Legacy Grok token via OIDC discovery + host-pinned form-urlencoded POST.
/// Discovery failure is classified `NotSent`; post-send failures NEVER retransmit.
pub async fn refresh_xai_or_grok_legacy_token(
    refresh_token: &SecretString,
    config: &XaiRefreshConfig,
    now_ms: u64,
    transport: &dyn OAuthHttpTransport,
    mut on_rotated: RotatedCallback<'_>,
) -> Result<OAuthCredentials, RefreshError> {
    let provider = config.provider;
    if refresh_token.trim_non_empty().is_none() {
        return Err(RefreshError::NotSent {
            provider,
            reason: "empty refresh token",
        });
    }

    let disc_req = OAuthHttpRequest::get(config.discovery_url.clone(), config.host_pin.clone())
        .header("Accept", "application/json")
        .timeout_ms(config.timeout_ms);
    let disc_resp = transport.send(disc_req).await.map_err(|err| match err {
        TransportError::HostRejected(reason) => RefreshError::HostRejected { provider, reason },
        TransportError::RedirectRefused { .. } => RefreshError::NotSent {
            provider,
            reason: "OIDC discovery redirected before token send",
        },
        _ => RefreshError::NotSent {
            provider,
            reason: "OIDC discovery failed before token send",
        },
    })?;
    if !disc_resp.is_success() {
        return Err(RefreshError::NotSent {
            provider,
            reason: "OIDC discovery returned non-2xx before token send",
        });
    }
    let discovery: OidcDiscoveryPayload =
        serde_json::from_slice(disc_resp.body_bytes()).map_err(|_| RefreshError::NotSent {
            provider,
            reason: "OIDC discovery returned invalid JSON",
        })?;
    let token_endpoint = discovery
        .token_endpoint
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or(RefreshError::NotSent {
            provider,
            reason: "OIDC discovery missing token_endpoint",
        })?;
    validate_pinned_url(token_endpoint, &config.host_pin)
        .map_err(|err| map_transport_err(provider, err))?;

    let body = form_urlencode(&[
        ("grant_type", "refresh_token"),
        ("client_id", &config.client_id),
        ("refresh_token", refresh_token.expose_secret()),
    ]);
    let req = OAuthHttpRequest::post(token_endpoint.to_owned(), config.host_pin.clone())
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
        let terminal = if provider == OAuthProviderId::GrokLegacyOAuth {
            resp.status == 401
                || oauth_error
                    .as_deref()
                    .is_some_and(|c| GROK_LEGACY_TERMINAL_CODES.contains(&c))
        } else {
            oauth_error
                .as_deref()
                .is_some_and(|c| STANDARD_TERMINAL_CODES.contains(&c))
        };
        return Err(RefreshError::EndpointRejected {
            provider,
            status: Some(resp.status),
            oauth_error,
            terminal,
            refresh_attention: false,
        });
    }

    let payload: StandardTokenPayload =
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
        .filter(|&v| v.is_finite() && v > 0.0)
        .unwrap_or(3600.0);
    let expires_at_ms = now_ms
        .saturating_add((ttl_s * 1000.0) as u64)
        .saturating_sub(TWO_MIN_MS);
    let mut creds = OAuthCredentials::new(SecretString::new(access_raw), rotated, expires_at_ms);
    let claims = payload
        .id_token
        .as_deref()
        .and_then(decode_jwt_payload)
        .or_else(|| decode_jwt_payload(access_raw));
    creds.account_id = claim_str(&claims, "sub");
    creds.email = claim_str(&claims, "email").map(|s| s.to_ascii_lowercase());
    Ok(creds)
}

#[derive(Clone)]
pub struct CursorRefreshConfig {
    pub refresh_url: String,
    pub host_pin: HostPinPolicy,
    pub timeout_ms: u64,
}

impl std::fmt::Debug for CursorRefreshConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CursorRefreshConfig")
            .field(
                "refresh_url",
                &crate::secret::redact_url_userinfo(&self.refresh_url),
            )
            .field("host_pin", &self.host_pin)
            .field("timeout_ms", &self.timeout_ms)
            .finish()
    }
}

impl Default for CursorRefreshConfig {
    fn default() -> Self {
        Self {
            refresh_url: CURSOR_REFRESH_URL.to_owned(),
            host_pin: HostPinPolicy::ExactHttps(CURSOR_ALLOWED_HOSTS),
            timeout_ms: DEFAULT_REFRESH_TIMEOUT_MS,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct CursorTokenResponse {
    access_token: Option<String>,
    refresh_token: Option<String>,
    should_logout: Option<bool>,
}

/// Refresh Cursor credentials via `Authorization: Bearer <rt>` + `"{}"` body.
/// Preserves rotated refresh token before rejecting on `shouldLogout: true`.
pub async fn refresh_cursor_token(
    refresh_token: &SecretString,
    config: &CursorRefreshConfig,
    now_ms: u64,
    transport: &dyn OAuthHttpTransport,
    mut on_rotated: RotatedCallback<'_>,
) -> Result<OAuthCredentials, RefreshError> {
    let provider = OAuthProviderId::Cursor;
    if refresh_token.is_empty() {
        return Err(RefreshError::NotSent {
            provider,
            reason: "empty refresh token",
        });
    }

    let req = OAuthHttpRequest::post(config.refresh_url.clone(), config.host_pin.clone())
        .secret_header(
            "Authorization",
            SecretString::new(format!("Bearer {}", refresh_token.expose_secret())),
        )
        .header("Content-Type", "application/json")
        .body(SecretString::new("{}"))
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
        let terminal = matches!(resp.status, 400 | 401 | 403);
        return Err(RefreshError::EndpointRejected {
            provider,
            status: Some(resp.status),
            oauth_error: terminal.then(|| "invalid_grant".to_owned()),
            terminal,
            refresh_attention: false,
        });
    }

    let parsed: CursorTokenResponse =
        serde_json::from_slice(resp.body_bytes()).map_err(|_| RefreshError::Ambiguous {
            provider,
            status: Some(resp.status),
            reason: "unreadable response JSON",
        })?;
    if parsed.should_logout == Some(true) {
        if let Some(next_rt) = parsed
            .refresh_token
            .as_deref()
            .filter(|s| !s.is_empty() && *s != refresh_token.expose_secret())
        {
            on_rotated(RotatedTokenNotice {
                refresh_token: SecretString::new(next_rt),
                needs_login: true,
                unverified: false,
            })?;
        }
        return Err(RefreshError::EndpointRejected {
            provider,
            status: Some(401),
            oauth_error: Some("invalid_grant".to_owned()),
            terminal: true,
            refresh_attention: false,
        });
    }

    let rotated = parsed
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

    let access_raw = parsed
        .access_token
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or(RefreshError::InvalidResponse {
            provider,
            reason: "missing accessToken",
        })?;
    let claims =
        decode_jwt_payload(access_raw).or_else(|| decode_jwt_payload(rotated.expose_secret()));
    let expires_at_ms = decode_jwt_payload(access_raw)
        .and_then(|c| c.get("exp").and_then(|v| v.as_u64()))
        .map(|exp| exp.saturating_mul(1000).saturating_sub(FIVE_MIN_MS))
        .unwrap_or_else(|| now_ms.saturating_add(ONE_HOUR_MS));
    let mut creds = OAuthCredentials::new(SecretString::new(access_raw), rotated, expires_at_ms);
    if let Some(map) = claims {
        creds.account_id = map.get("sub").and_then(|v| {
            v.as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
                .or_else(|| v.as_i64().map(|n| n.to_string()))
        });
        creds.email = map
            .get("email")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| s.to_ascii_lowercase());
    }
    Ok(creds)
}

#[derive(Clone)]
pub struct KimiRefreshConfig {
    pub token_url: String,
    pub host_pin: HostPinPolicy,
    pub device_id: String,
    pub timeout_ms: u64,
}

impl std::fmt::Debug for KimiRefreshConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KimiRefreshConfig")
            .field(
                "token_url",
                &crate::secret::redact_url_userinfo(&self.token_url),
            )
            .field("host_pin", &self.host_pin)
            .field("device_id", &self.device_id)
            .field("timeout_ms", &self.timeout_ms)
            .finish()
    }
}

impl KimiRefreshConfig {
    pub fn default_with_device_id(device_id: impl Into<String>) -> Self {
        Self {
            token_url: format!("{KIMI_DEFAULT_ORIGIN}/api/oauth/token"),
            host_pin: HostPinPolicy::ExactHttps(KIMI_ALLOWED_HOSTS),
            device_id: device_id.into(),
            timeout_ms: DEFAULT_REFRESH_TIMEOUT_MS,
        }
    }
}

pub async fn refresh_kimi_token(
    refresh_token: &SecretString,
    config: &KimiRefreshConfig,
    now_ms: u64,
    transport: &dyn OAuthHttpTransport,
    mut on_rotated: RotatedCallback<'_>,
) -> Result<OAuthCredentials, RefreshError> {
    let provider = OAuthProviderId::Kimi;
    if refresh_token.is_empty() {
        return Err(RefreshError::NotSent {
            provider,
            reason: "empty refresh token",
        });
    }

    let body = form_urlencode(&[
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token.expose_secret()),
        ("client_id", KIMI_CLIENT_ID),
    ]);
    let req = OAuthHttpRequest::post(config.token_url.clone(), config.host_pin.clone())
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("Accept", "application/json")
        .header("User-Agent", format!("KimiCLI/{KIMI_CLI_VERSION}"))
        .header("X-Msh-Platform", "kimi_code_cli")
        .header("X-Msh-Version", KIMI_CLI_VERSION)
        .header("X-Msh-Device-Id", config.device_id.clone())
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

    let payload: StandardTokenPayload =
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
    let expires_in = payload
        .expires_in
        .filter(|&v| v.is_finite() && (0.0..=31_536_000.0).contains(&v))
        .ok_or(RefreshError::InvalidResponse {
            provider,
            reason: "missing or invalid expires_in",
        })?;
    let expires_at_ms = now_ms
        .saturating_add((expires_in * 1000.0) as u64)
        .saturating_sub(FIVE_MIN_MS);

    let access_claims = decode_jwt_payload(access_raw);
    let refresh_claims = decode_jwt_payload(rotated.expose_secret());
    let mut creds = OAuthCredentials::new(SecretString::new(access_raw), rotated, expires_at_ms);
    creds.account_id = claim_str(&access_claims, "user_id")
        .or_else(|| claim_str(&refresh_claims, "user_id"))
        .or_else(|| claim_str(&access_claims, "sub"))
        .or_else(|| claim_str(&refresh_claims, "sub"));
    creds.email = claim_str(&access_claims, "email")
        .or_else(|| claim_str(&refresh_claims, "email"))
        .map(|s| s.to_ascii_lowercase());
    Ok(creds)
}

pub(crate) fn claim_str(
    claims: &Option<serde_json::Map<String, serde_json::Value>>,
    key: &str,
) -> Option<String> {
    claims
        .as_ref()?
        .get(key)?
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}
