//! P15-04: Nous Portal (single-use rotating header grant) and GitHub Copilot
//! (two-step OAuth + tenant-pinned Copilot token exchange).

use serde::Deserialize;

use crate::secret::SecretString;

use super::{StandardTokenPayload, claim_str};
use crate::oauth_refresh::chatgpt::map_transport_err;
use crate::oauth_refresh::transport::{
    HostPinPolicy, OAuthHttpRequest, OAuthHttpTransport, normalize_url_host, validate_pinned_url,
};
use crate::oauth_refresh::{
    DEFAULT_REFRESH_TIMEOUT_MS, OAuthCredentials, OAuthProviderId, RefreshError, RotatedCallback,
    RotatedTokenNotice, decode_jwt_payload, form_urlencode, parse_allowlisted_oauth_error,
};

pub const NOUS_CLIENT_ID: &str = "hermes-cli";
pub const NOUS_DEFAULT_ORIGIN: &str = "https://portal.nousresearch.com";
pub const NOUS_ALLOWED_HOSTS: &[&str] = &["portal.nousresearch.com"];
pub const NOUS_REQUIRED_SCOPE: &str = "inference:invoke";
const NOUS_DEFAULT_TTL_MS: u64 = 12 * 60 * 60 * 1000;
const NOUS_MAX_LIFETIME_MS: u64 = 30 * 24 * 60 * 60 * 1000;

pub const GITHUB_COPILOT_CLIENT_ID: &str = "Iv1.b507a08c87ecfe98";
pub const GITHUB_COPILOT_DEFAULT_HOST: &str = "github.com";
pub const GITHUB_COPILOT_DEFAULT_API_BASE: &str = "https://api.githubcopilot.com";
const GITHUB_COPILOT_TERMINAL_CODES: &[&str] = &["invalid_grant", "access_denied", "expired_token"];
const TWO_MIN_MS: u64 = 2 * 60 * 1000;

#[derive(Clone)]
pub struct NousRefreshConfig {
    pub token_url: String,
    pub host_pin: HostPinPolicy,
    pub timeout_ms: u64,
}

impl std::fmt::Debug for NousRefreshConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NousRefreshConfig")
            .field(
                "token_url",
                &crate::secret::redact_url_userinfo(&self.token_url),
            )
            .field("host_pin", &self.host_pin)
            .field("timeout_ms", &self.timeout_ms)
            .finish()
    }
}

impl Default for NousRefreshConfig {
    fn default() -> Self {
        Self {
            token_url: format!("{NOUS_DEFAULT_ORIGIN}/api/oauth/token"),
            host_pin: HostPinPolicy::ExactHttps(NOUS_ALLOWED_HOSTS),
            timeout_ms: DEFAULT_REFRESH_TIMEOUT_MS,
        }
    }
}

/// Refresh Nous Portal single-use token (`x-nous-refresh-token` header).
/// Rejects omitted or unchanged refresh tokens and verifies `inference:invoke` scope.
pub async fn refresh_nous_token(
    refresh_token: &SecretString,
    config: &NousRefreshConfig,
    now_ms: u64,
    transport: &dyn OAuthHttpTransport,
    mut on_rotated: RotatedCallback<'_>,
) -> Result<OAuthCredentials, RefreshError> {
    let provider = OAuthProviderId::Nous;
    if refresh_token.is_empty() {
        return Err(RefreshError::NotSent {
            provider,
            reason: "empty refresh token",
        });
    }

    let body = form_urlencode(&[
        ("grant_type", "refresh_token"),
        ("client_id", NOUS_CLIENT_ID),
    ]);
    let req = OAuthHttpRequest::post(config.token_url.clone(), config.host_pin.clone())
        .header("Accept", "application/json")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .secret_header("x-nous-refresh-token", refresh_token.clone())
        .body(body)
        .timeout_ms(config.timeout_ms);
    let resp = transport
        .send(req)
        .await
        .map_err(|err| map_transport_err(provider, err))?;

    if !resp.is_success() {
        if resp.status >= 500 || resp.status == 429 {
            return Err(RefreshError::Ambiguous {
                provider,
                status: Some(resp.status),
                reason: "single-use token outcome uncertain after upstream error",
            });
        }
        let oauth_error = parse_allowlisted_oauth_error(resp.body_bytes());
        let terminal = oauth_error.as_deref().is_some_and(|c| {
            matches!(
                c,
                "invalid_token" | "invalid_grant" | "revoked" | "revoked_token"
            )
        });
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

    let rotated_raw = payload
        .refresh_token
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or(RefreshError::EndpointRejected {
            provider,
            status: None,
            oauth_error: Some("refresh_token_reused".to_owned()),
            terminal: true,
            refresh_attention: false,
        })?;
    if rotated_raw == refresh_token.expose_secret() {
        return Err(RefreshError::EndpointRejected {
            provider,
            status: None,
            oauth_error: Some("refresh_token_reused".to_owned()),
            terminal: true,
            refresh_attention: false,
        });
    }
    let rotated = SecretString::new(rotated_raw);
    on_rotated(RotatedTokenNotice {
        refresh_token: rotated.clone(),
        needs_login: false,
        unverified: false,
    })?;

    let access_raw = payload
        .access_token
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or(RefreshError::EndpointRejected {
            provider,
            status: None,
            oauth_error: Some("invalid_token".to_owned()),
            terminal: true,
            refresh_attention: false,
        })?;
    let claims = decode_jwt_payload(access_raw);
    let has_scope = claims
        .as_ref()
        .and_then(|m| m.get("scope").and_then(|v| v.as_str()))
        .is_some_and(|s| s.split_whitespace().any(|tok| tok == NOUS_REQUIRED_SCOPE));
    if !has_scope {
        return Err(RefreshError::EndpointRejected {
            provider,
            status: None,
            oauth_error: Some("insufficient_scope".to_owned()),
            terminal: true,
            refresh_attention: false,
        });
    }

    let jwt_exp_ms = claims
        .as_ref()
        .and_then(|m| m.get("exp").and_then(|v| v.as_u64()))
        .map(|s| s.saturating_mul(1000))
        .filter(|&ms| ms > now_ms && ms <= now_ms.saturating_add(NOUS_MAX_LIFETIME_MS));
    let raw_exp = jwt_exp_ms.unwrap_or_else(|| {
        payload
            .expires_in
            .filter(|&s| s.is_finite() && s > 0.0)
            .map(|s| now_ms.saturating_add((s * 1000.0) as u64))
            .unwrap_or_else(|| now_ms.saturating_add(NOUS_DEFAULT_TTL_MS))
    });
    let mut creds = OAuthCredentials::new(
        SecretString::new(access_raw),
        rotated,
        raw_exp.saturating_sub(TWO_MIN_MS),
    );
    creds.account_id = claim_str(&claims, "sub");
    creds.email = claim_str(&claims, "email").map(|s| s.to_ascii_lowercase());
    Ok(creds)
}

/// Normalize GitHub Copilot sign-in host: `github.com` or single-subdomain `<tenant>.ghe.com`.
pub fn normalize_github_copilot_host(raw: &str) -> Option<String> {
    let host = normalize_url_host(raw.trim())?;
    if host == GITHUB_COPILOT_DEFAULT_HOST {
        return Some(host);
    }
    let tenant = host.strip_suffix(".ghe.com")?;
    is_valid_single_label(tenant).then_some(host)
}

/// Validate Copilot inference `endpoints.api` origin against tenant allowlist.
pub fn validate_copilot_api_base_url(raw: &str, host: &str) -> Option<String> {
    let normalized_host = normalize_github_copilot_host(host)?;
    let endpoint = validate_pinned_url(raw, &HostPinPolicy::PublicHttpsOriginOnly).ok()?;
    if normalized_host == GITHUB_COPILOT_DEFAULT_HOST {
        let prefix = endpoint.host.strip_suffix(".githubcopilot.com")?;
        if prefix.is_empty() || !prefix.split('.').all(is_valid_single_label) {
            return None;
        }
    } else if endpoint.host != format!("copilot-api.{normalized_host}")
        && endpoint.host != format!("copilot-proxy.{normalized_host}")
    {
        return None;
    }
    Some(format!("https://{}", endpoint.host))
}

fn is_valid_single_label(label: &str) -> bool {
    let bytes = label.as_bytes();
    !bytes.is_empty()
        && bytes.len() <= 63
        && bytes[0].is_ascii_alphanumeric()
        && bytes[bytes.len() - 1].is_ascii_alphanumeric()
        && bytes
            .iter()
            .all(|&b| b.is_ascii_alphanumeric() || b == b'-')
}

#[derive(Clone)]
pub struct GitHubCopilotRefreshConfig {
    pub host: String,
    pub access_token_url_override: Option<String>,
    pub copilot_token_url_override: Option<String>,
    pub user_url_override: Option<String>,
    pub host_pin_override: Option<HostPinPolicy>,
    pub timeout_ms: u64,
}

impl std::fmt::Debug for GitHubCopilotRefreshConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("GitHubCopilotRefreshConfig")
            .field("host", &self.host)
            .field(
                "access_token_url_override",
                &self
                    .access_token_url_override
                    .as_deref()
                    .map(crate::secret::redact_url_userinfo),
            )
            .field(
                "copilot_token_url_override",
                &self
                    .copilot_token_url_override
                    .as_deref()
                    .map(crate::secret::redact_url_userinfo),
            )
            .field(
                "user_url_override",
                &self
                    .user_url_override
                    .as_deref()
                    .map(crate::secret::redact_url_userinfo),
            )
            .field("timeout_ms", &self.timeout_ms)
            .finish()
    }
}

impl GitHubCopilotRefreshConfig {
    pub fn for_host(host: impl Into<String>) -> Self {
        Self {
            host: host.into(),
            access_token_url_override: None,
            copilot_token_url_override: None,
            user_url_override: None,
            host_pin_override: None,
            timeout_ms: DEFAULT_REFRESH_TIMEOUT_MS,
        }
    }
}

#[derive(Deserialize)]
struct CopilotExchangeResponse {
    token: Option<String>,
    expires_at: Option<u64>,
    refresh_in: Option<u64>,
    endpoints: Option<CopilotEndpointsField>,
}

#[derive(Deserialize)]
struct CopilotEndpointsField {
    api: Option<String>,
}

#[derive(Deserialize)]
struct GitHubUserResponse {
    id: Option<u64>,
    login: Option<String>,
    email: Option<String>,
}

/// Two-step GitHub Copilot refresh: (1) `ghr_` OAuth refresh + immediate WAL rotation,
/// (2) `copilot_internal/v2/token` exchange (`Authorization: token <gh>`) + `/user` identity.
pub async fn refresh_github_copilot_token(
    refresh_token: &SecretString,
    config: &GitHubCopilotRefreshConfig,
    now_ms: u64,
    transport: &dyn OAuthHttpTransport,
    mut on_rotated: RotatedCallback<'_>,
) -> Result<OAuthCredentials, RefreshError> {
    let provider = OAuthProviderId::GitHubCopilot;
    let host = normalize_github_copilot_host(&config.host).ok_or(RefreshError::HostRejected {
        provider,
        reason: "invalid GitHub Copilot host",
    })?;
    let api_host = format!("api.{host}");
    let auth_pin = config
        .host_pin_override
        .clone()
        .unwrap_or_else(|| HostPinPolicy::ExactHttpsOwned(vec![host.clone()]));
    let api_pin = config
        .host_pin_override
        .clone()
        .unwrap_or_else(|| HostPinPolicy::ExactHttpsOwned(vec![api_host.clone()]));

    let (gh_access, durable_refresh) = if refresh_token.expose_secret().starts_with("ghr_") {
        refresh_github_oauth_step(
            &host,
            refresh_token,
            config,
            auth_pin,
            transport,
            &mut on_rotated,
        )
        .await?
    } else {
        (refresh_token.clone(), refresh_token.clone())
    };

    let copilot_url = config
        .copilot_token_url_override
        .clone()
        .unwrap_or_else(|| format!("https://{api_host}/copilot_internal/v2/token"));
    let ex_req = OAuthHttpRequest::get(copilot_url, api_pin.clone())
        .secret_header(
            "Authorization",
            SecretString::new(format!("token {}", gh_access.expose_secret())),
        )
        .header("Accept", "application/json")
        .header("Editor-Version", "opencodex/0.1.0")
        .header("Editor-Plugin-Version", "opencodex/0.1.0")
        .header("Copilot-Integration-Id", "vscode-chat")
        .header("User-Agent", "opencodex")
        .timeout_ms(config.timeout_ms);
    let ex_resp = transport
        .send(ex_req)
        .await
        .map_err(|err| map_transport_err(provider, err))?;
    if !ex_resp.is_success() {
        return Err(RefreshError::Ambiguous {
            provider,
            status: Some(ex_resp.status),
            reason: "Copilot token exchange failed",
        });
    }
    let copilot: CopilotExchangeResponse =
        serde_json::from_slice(ex_resp.body_bytes()).map_err(|_| {
            RefreshError::InvalidResponse {
                provider,
                reason: "unreadable Copilot exchange JSON",
            }
        })?;
    let copilot_token = copilot.token.as_deref().filter(|s| !s.is_empty()).ok_or(
        RefreshError::InvalidResponse {
            provider,
            reason: "missing Copilot token",
        },
    )?;
    let expires_at_ms = if let Some(exp_s) = copilot.expires_at {
        exp_s.saturating_mul(1000).saturating_sub(TWO_MIN_MS)
    } else if let Some(refresh_s) = copilot.refresh_in.filter(|&s| s > 0) {
        now_ms
            .saturating_add(refresh_s.saturating_mul(1000))
            .saturating_sub(TWO_MIN_MS)
    } else {
        now_ms.saturating_add(23 * 60 * 1000)
    };
    let default_api_base = if host == GITHUB_COPILOT_DEFAULT_HOST {
        GITHUB_COPILOT_DEFAULT_API_BASE.to_owned()
    } else {
        format!("https://copilot-api.{host}")
    };
    let api_base_url = match copilot
        .endpoints
        .and_then(|e| e.api)
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty())
    {
        Some(raw_api) => match validate_copilot_api_base_url(&raw_api, &host) {
            Some(valid) => valid,
            None if host == GITHUB_COPILOT_DEFAULT_HOST => default_api_base,
            None => {
                return Err(RefreshError::HostRejected {
                    provider,
                    reason: "Copilot inference endpoint outside enterprise tenant",
                });
            }
        },
        None => default_api_base,
    };

    let user_url = config
        .user_url_override
        .clone()
        .unwrap_or_else(|| format!("https://{api_host}/user"));
    let user_req = OAuthHttpRequest::get(user_url, api_pin)
        .secret_header(
            "Authorization",
            SecretString::new(format!("Bearer {}", gh_access.expose_secret())),
        )
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "opencodex")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .timeout_ms(config.timeout_ms);
    let user_resp = transport
        .send(user_req)
        .await
        .map_err(|err| map_transport_err(provider, err))?;
    if !user_resp.is_success() {
        return Err(RefreshError::Ambiguous {
            provider,
            status: Some(user_resp.status),
            reason: "GitHub identity lookup failed",
        });
    }
    let user: GitHubUserResponse =
        serde_json::from_slice(user_resp.body_bytes()).map_err(|_| {
            RefreshError::InvalidResponse {
                provider,
                reason: "unreadable GitHub user response",
            }
        })?;
    let raw_id = user
        .id
        .map(|n| n.to_string())
        .or_else(|| user.login.filter(|s| !s.is_empty()))
        .ok_or(RefreshError::InvalidResponse {
            provider,
            reason: "missing GitHub account identity",
        })?;
    let account_id = Some(if host == GITHUB_COPILOT_DEFAULT_HOST {
        raw_id
    } else {
        format!("{host}:{raw_id}")
    });

    let mut creds = OAuthCredentials::new(
        SecretString::new(copilot_token),
        durable_refresh,
        expires_at_ms,
    );
    creds.api_base_url = Some(api_base_url);
    creds.github_copilot_host = Some(host);
    creds.account_id = account_id;
    creds.email = user.email.filter(|e| e.contains('@'));
    Ok(creds)
}

async fn refresh_github_oauth_step(
    host: &str,
    refresh_token: &SecretString,
    config: &GitHubCopilotRefreshConfig,
    auth_pin: HostPinPolicy,
    transport: &dyn OAuthHttpTransport,
    on_rotated: &mut RotatedCallback<'_>,
) -> Result<(SecretString, SecretString), RefreshError> {
    let provider = OAuthProviderId::GitHubCopilot;
    let token_url = config
        .access_token_url_override
        .clone()
        .unwrap_or_else(|| format!("https://{host}/login/oauth/access_token"));
    let body = form_urlencode(&[
        ("client_id", GITHUB_COPILOT_CLIENT_ID),
        ("grant_type", "refresh_token"),
        ("refresh_token", refresh_token.expose_secret()),
    ]);
    let req = OAuthHttpRequest::post(token_url, auth_pin)
        .header("Accept", "application/json")
        .header("Content-Type", "application/x-www-form-urlencoded")
        .header("User-Agent", "opencodex")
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
        let code = parse_allowlisted_oauth_error(resp.body_bytes())
            .filter(|c| GITHUB_COPILOT_TERMINAL_CODES.contains(&c.as_str()));
        let terminal = code.is_some();
        return Err(RefreshError::EndpointRejected {
            provider,
            status: Some(resp.status),
            oauth_error: code,
            terminal,
            refresh_attention: false,
        });
    }
    let parsed: StandardTokenPayload =
        serde_json::from_slice(resp.body_bytes()).map_err(|_| RefreshError::Ambiguous {
            provider,
            status: Some(resp.status),
            reason: "unreadable GitHub token response",
        })?;
    let next_rt = parsed
        .refresh_token
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(SecretString::new)
        .unwrap_or_else(|| refresh_token.clone());
    on_rotated(RotatedTokenNotice {
        refresh_token: next_rt.clone(),
        needs_login: false,
        unverified: false,
    })?;
    let access = parsed
        .access_token
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(SecretString::new)
        .ok_or(RefreshError::InvalidResponse {
            provider,
            reason: "missing GitHub access_token",
        })?;
    Ok((access, next_rt))
}
