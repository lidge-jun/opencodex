//! P15-05/P15-06: Kiro (AWS SSO OIDC + Desktop) and WorkBuddy AI OAuth refresh codecs.

use serde::Deserialize;

use crate::secret::SecretString;

use crate::oauth_refresh::chatgpt::map_transport_err;
use crate::oauth_refresh::transport::{HostPinPolicy, OAuthHttpRequest, OAuthHttpTransport};
use crate::oauth_refresh::{
    DEFAULT_REFRESH_TIMEOUT_MS, KiroRefreshMetadata, OAuthCredentials, OAuthProviderId,
    RefreshError, RotatedCallback, RotatedTokenNotice, WORKBUDDY_REFRESH_TIMEOUT_MS,
    WorkBuddyMetadata,
};

pub const KIRO_DEFAULT_REGION: &str = "us-east-1";
const KIRO_TERMINAL_CODES: &[&str] = &[
    "invalid_grant",
    "refresh_token_reused",
    "revoked",
    "revoked_token",
    "refresh_token_revoked",
    "access_denied",
    "expired_token",
];

pub const WORKBUDDY_REFRESH_URL: &str = "https://www.workbuddy.ai/v2/plugin/auth/token/refresh";
pub const WORKBUDDY_ALLOWED_HOSTS: &[&str] = &["www.workbuddy.ai"];

/// Validate AWS/Kiro region format (`^[a-z]{2}(?:-[a-z]+)+-\d$`).
pub fn normalize_kiro_region(raw: Option<&str>) -> Option<String> {
    let region = raw?.trim().to_ascii_lowercase();
    let parts: Vec<&str> = region.split('-').collect();
    if parts.len() < 3 {
        return None;
    }
    let first = parts[0];
    let last = *parts.last()?;
    let middle = &parts[1..parts.len() - 1];
    let valid = first.len() == 2
        && first.bytes().all(|b| b.is_ascii_lowercase())
        && last.len() == 1
        && last.bytes().all(|b| b.is_ascii_digit())
        && middle
            .iter()
            .all(|seg| !seg.is_empty() && seg.bytes().all(|b| b.is_ascii_lowercase()));
    valid.then_some(region)
}

#[derive(Clone)]
pub struct KiroRefreshConfig {
    pub url_override: Option<String>,
    pub host_pin_override: Option<HostPinPolicy>,
    pub timeout_ms: u64,
}

impl std::fmt::Debug for KiroRefreshConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KiroRefreshConfig")
            .field(
                "url_override",
                &self
                    .url_override
                    .as_deref()
                    .map(crate::secret::redact_url_userinfo),
            )
            .field("host_pin_override", &self.host_pin_override)
            .field("timeout_ms", &self.timeout_ms)
            .finish()
    }
}

impl Default for KiroRefreshConfig {
    fn default() -> Self {
        Self {
            url_override: None,
            host_pin_override: None,
            timeout_ms: DEFAULT_REFRESH_TIMEOUT_MS,
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct KiroTokenResponse {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<u64>,
}

/// Refresh Kiro credentials via either AWS SSO OIDC or Kiro Desktop camelCase JSON endpoint.
pub async fn refresh_kiro_token(
    refresh_token: &SecretString,
    metadata: Option<&KiroRefreshMetadata>,
    config: &KiroRefreshConfig,
    now_ms: u64,
    transport: &dyn OAuthHttpTransport,
    mut on_rotated: RotatedCallback<'_>,
) -> Result<OAuthCredentials, RefreshError> {
    let provider = OAuthProviderId::Kiro;
    if refresh_token.is_empty() {
        return Err(RefreshError::NotSent {
            provider,
            reason: "empty refresh token",
        });
    }
    let region = metadata
        .and_then(|m| normalize_kiro_region(m.sso_region.as_deref()))
        .unwrap_or_else(|| KIRO_DEFAULT_REGION.to_owned());
    let aws_sso = metadata
        .and_then(|m| Some((m.client_id.as_deref()?, m.client_secret.as_ref()?)))
        .filter(|(id, secret)| !id.is_empty() && !secret.is_empty());

    let (default_url, default_host, body) = match aws_sso {
        Some((client_id, client_secret)) => {
            let host = format!("oidc.{region}.amazonaws.com");
            let url = format!("https://{host}/token");
            let json = serde_json::json!({
                "grantType": "refresh_token",
                "clientId": client_id,
                "clientSecret": client_secret.expose_secret(),
                "refreshToken": refresh_token.expose_secret(),
            });
            (url, host, SecretString::new(json.to_string()))
        }
        None => {
            let host = format!("prod.{region}.auth.desktop.kiro.dev");
            let url = format!("https://{host}/refreshToken");
            let json = serde_json::json!({
                "refreshToken": refresh_token.expose_secret(),
            });
            (url, host, SecretString::new(json.to_string()))
        }
    };

    let url = config.url_override.clone().unwrap_or(default_url);
    let host_pin = config
        .host_pin_override
        .clone()
        .unwrap_or_else(|| HostPinPolicy::ExactHttpsOwned(vec![default_host]));
    let req = OAuthHttpRequest::post(url, host_pin)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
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
        let parsed = serde_json::from_slice::<serde_json::Value>(resp.body_bytes()).ok();
        let err_str = parsed
            .as_ref()
            .and_then(|v| v.get("error").and_then(|e| e.as_str()));
        let msg_str = parsed
            .as_ref()
            .and_then(|v| v.get("message").and_then(|m| m.as_str()));
        let refresh_attention =
            aws_sso.is_some() && resp.status == 400 && err_str == Some("invalid_request");
        let oauth_error = if let Some(code) = err_str
            && KIRO_TERMINAL_CODES.contains(&code)
        {
            Some(code.to_owned())
        } else if aws_sso.is_none() && resp.status == 401 && msg_str == Some("Bad credentials") {
            Some("bad_credentials".to_owned())
        } else {
            None
        };
        let terminal = oauth_error.is_some();
        return Err(RefreshError::EndpointRejected {
            provider,
            status: Some(resp.status),
            oauth_error,
            terminal,
            refresh_attention,
        });
    }

    let payload: KiroTokenResponse =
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
            reason: "missing accessToken",
        })?;
    let expires_at_ms =
        now_ms.saturating_add(payload.expires_in.unwrap_or(3600).saturating_mul(1000));
    Ok(OAuthCredentials::new(
        SecretString::new(access_raw),
        rotated,
        expires_at_ms,
    ))
}

#[derive(Deserialize)]
struct WorkBuddyEnvelope {
    code: Option<serde_json::Value>,
    data: Option<WorkBuddyData>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkBuddyData {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_at: Option<u64>,
    expires_in: Option<u64>,
    domain: Option<String>,
    refresh_expires_at: Option<u64>,
    refresh_expires_in: Option<u64>,
}

const WORKBUDDY_USER_AGENT: &str = "WorkBuddy/5.5.6";

fn is_workbuddy_header_value(value: &str, max_len: usize) -> bool {
    !value.is_empty() && value.len() <= max_len && value.bytes().all(|b| (0x21..=0x7e).contains(&b))
}

/// WorkBuddy AI header-token refresh (`X-Refresh-Token` + `{code: 0, data: ...}` envelope).
pub async fn refresh_workbuddy_token(
    refresh_token: &SecretString,
    metadata: &WorkBuddyMetadata,
    url_override: Option<String>,
    host_pin_override: Option<HostPinPolicy>,
    now_ms: u64,
    transport: &dyn OAuthHttpTransport,
    mut on_rotated: RotatedCallback<'_>,
) -> Result<OAuthCredentials, RefreshError> {
    let provider = OAuthProviderId::WorkBuddyAi;
    if !is_workbuddy_header_value(refresh_token.expose_secret(), 32_768)
        || !is_workbuddy_header_value(&metadata.uid, 1024)
        || !is_workbuddy_header_value(&metadata.domain, 1024)
        || metadata
            .enterprise_id
            .as_deref()
            .is_some_and(|e| !is_workbuddy_header_value(e, 1024))
    {
        return Err(RefreshError::NotSent {
            provider,
            reason: "missing or invalid WorkBuddy credentials or metadata",
        });
    }
    if metadata
        .refresh_expires_at_ms
        .is_some_and(|exp| exp <= now_ms)
    {
        return Err(RefreshError::EndpointRejected {
            provider,
            status: Some(401),
            oauth_error: Some("expired_token".to_owned()),
            terminal: true,
            refresh_attention: false,
        });
    }
    let url = url_override.unwrap_or_else(|| WORKBUDDY_REFRESH_URL.to_owned());
    let pin = host_pin_override.unwrap_or(HostPinPolicy::ExactHttps(WORKBUDDY_ALLOWED_HOSTS));
    let mut req = OAuthHttpRequest::post(url, pin)
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .header("User-Agent", WORKBUDDY_USER_AGENT)
        .header("X-Product", "SaaS")
        .header("X-IDE-Type", "WorkBuddy")
        .header("X-IDE-Name", "WorkBuddy")
        .header("X-IDE-Version", "5.5.6")
        .header("X-Requested-With", "XMLHttpRequest")
        .header("X-Agent-Intent", "craft")
        .header("X-Agent-Purpose", "conversation")
        .header("X-Agent-Type", "main")
        .header("X-Auth-Refresh-Source", "plugin")
        .header("X-User-Id", metadata.uid.clone())
        .header("X-Domain", metadata.domain.clone())
        .secret_header("X-Refresh-Token", refresh_token.clone())
        .body(SecretString::new("{}"))
        .timeout_ms(WORKBUDDY_REFRESH_TIMEOUT_MS);
    if let Some(ent) = &metadata.enterprise_id {
        req = req
            .header("X-Enterprise-Id", ent.clone())
            .header("X-Tenant-Id", ent.clone());
    }
    let resp = transport
        .send(req)
        .await
        .map_err(|err| map_transport_err(provider, err))?;
    if !resp.is_success() {
        return Err(RefreshError::Ambiguous {
            provider,
            status: Some(resp.status),
            reason: "WorkBuddy refresh request failed",
        });
    }
    let env: WorkBuddyEnvelope =
        serde_json::from_slice(resp.body_bytes()).map_err(|_| RefreshError::Ambiguous {
            provider,
            status: Some(resp.status),
            reason: "unreadable WorkBuddy envelope",
        })?;
    let code_zero = match &env.code {
        Some(serde_json::Value::Number(n)) => n.as_u64() == Some(0),
        Some(serde_json::Value::String(s)) => s == "0",
        _ => false,
    };
    if !code_zero {
        return Err(RefreshError::Ambiguous {
            provider,
            status: Some(resp.status),
            reason: "WorkBuddy envelope returned non-zero code",
        });
    }
    let data = env.data.ok_or(RefreshError::InvalidResponse {
        provider,
        reason: "missing WorkBuddy data payload",
    })?;
    let rotated = data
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
    let access_raw = data
        .access_token
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or(RefreshError::InvalidResponse {
            provider,
            reason: "missing WorkBuddy accessToken",
        })?;
    let expires_at_ms = data
        .expires_at
        .or_else(|| {
            data.expires_in
                .map(|s| now_ms.saturating_add(s.saturating_mul(1000)))
        })
        .filter(|&exp| exp > now_ms)
        .ok_or(RefreshError::InvalidResponse {
            provider,
            reason: "invalid WorkBuddy expiry",
        })?;
    let mut creds = OAuthCredentials::new(SecretString::new(access_raw), rotated, expires_at_ms);
    creds.account_id = Some(
        serde_json::json!([
            metadata.uid,
            metadata.enterprise_id.as_deref().unwrap_or("")
        ])
        .to_string(),
    );
    creds.workbuddy = Some(WorkBuddyMetadata {
        uid: metadata.uid.clone(),
        domain: data.domain.unwrap_or_else(|| metadata.domain.clone()),
        enterprise_id: metadata.enterprise_id.clone(),
        refresh_expires_at_ms: data
            .refresh_expires_at
            .or_else(|| {
                data.refresh_expires_in
                    .map(|s| now_ms.saturating_add(s.saturating_mul(1000)))
            })
            .or(metadata.refresh_expires_at_ms),
    });
    Ok(creds)
}
