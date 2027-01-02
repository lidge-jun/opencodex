//! P15-03: ChatGPT Codex pool & native-main claim continuity refresh protocol.
//!
//! Mirrors `src/oauth/chatgpt.ts`, `src/oauth/chatgpt-tokens.ts`,
//! `src/codex/chatgpt-refresh-failure.ts`, `src/codex/token-expiry.ts`,
//! `src/codex/pool-token-exchange.ts`, and `src/codex/native-main-claim.ts`.

use std::sync::{Arc, Mutex};

use serde::Deserialize;

use crate::secret::SecretString;

use super::transport::{HostPinPolicy, OAuthHttpRequest, OAuthHttpTransport, TransportError};
use super::{
    DEFAULT_REFRESH_TIMEOUT_MS, OAuthCredentials, OAuthProviderId, RefreshError, RotatedCallback,
    RotatedTokenNotice, decode_jwt_payload,
};

pub const CHATGPT_CLIENT_ID: &str = "app_EMoamEEZ73f0CkXaXp7hrann";
pub const CHATGPT_TOKEN_URL: &str = "https://auth.openai.com/oauth/token";
pub const CHATGPT_ALLOWED_HOSTS: &[&str] = &["auth.openai.com"];

const CHATGPT_AUTH_NAMESPACE: &str = "https://api.openai.com/auth";
const CHATGPT_PROFILE_NAMESPACE: &str = "https://api.openai.com/profile";
const CHATGPT_SUCCESS_BODY_MAX_BYTES: usize = 64 * 1024;
const CHATGPT_ERROR_BODY_MAX_BYTES: usize = 16 * 1024;

const MIN_EXP_SECONDS: i64 = 1_700_000_000;
const MAX_EXP_SECONDS: i64 = 4_102_444_800;
const DEFAULT_LIFETIME_MS: u64 = 3_600_000;
pub const CODEX_TOKEN_MAX_LIFETIME_MS: u64 = 14 * 24 * 60 * 60 * 1000;

/// Closed diagnostic vocabulary matching `src/codex/chatgpt-refresh-failure.ts`.
pub const CHATGPT_DIAGNOSTIC_CODES: &[&str] = &[
    "invalid_grant",
    "refresh_token_invalidated",
    "token_invalidated",
    "refresh_token_reused",
    "refresh_token_expired",
    "account_deactivated",
    "deactivated_workspace",
    "invalid_client",
    "invalid_request",
    "server_error",
    "temporarily_unavailable",
    "rate_limit_exceeded",
    "unsupported_grant_type",
    "invalid_scope",
];

const CHATGPT_REVOKED_CODES: &[&str] = &[
    "invalid_grant",
    "refresh_token_invalidated",
    "token_invalidated",
    "refresh_token_reused",
    "account_deactivated",
    "deactivated_workspace",
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatGptRefreshFailureReason {
    Expired,
    Revoked,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChatGptRefreshFailure {
    pub reason: ChatGptRefreshFailureReason,
    pub code: Option<&'static str>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ChatGptDomainClaim {
    Absent,
    Invalid,
    Valid { account_id: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChatGptCallerMode {
    /// `src/oauth/chatgpt.ts`: code-only terminal classification (no description fallback).
    OAuthSlot,
    /// `src/codex/pool-token-exchange.ts`: preserves description-only 400 compatibility & workspace check.
    CodexPool,
    /// `src/codex/native-main-claim.ts`: native-main exclusive claim continuity refresh.
    NativeMain,
}

#[derive(Clone)]
pub struct ChatGptRefreshConfig {
    pub token_url: String,
    pub host_pin: HostPinPolicy,
    pub timeout_ms: u64,
    pub caller_mode: ChatGptCallerMode,
    pub expected_workspace: Option<String>,
}

impl std::fmt::Debug for ChatGptRefreshConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChatGptRefreshConfig")
            .field(
                "token_url",
                &crate::secret::redact_url_userinfo(&self.token_url),
            )
            .field("host_pin", &self.host_pin)
            .field("timeout_ms", &self.timeout_ms)
            .field("caller_mode", &self.caller_mode)
            .field("expected_workspace", &self.expected_workspace)
            .finish()
    }
}

impl Default for ChatGptRefreshConfig {
    fn default() -> Self {
        Self {
            token_url: CHATGPT_TOKEN_URL.to_owned(),
            host_pin: HostPinPolicy::ExactHttps(CHATGPT_ALLOWED_HOSTS),
            timeout_ms: DEFAULT_REFRESH_TIMEOUT_MS,
            caller_mode: ChatGptCallerMode::OAuthSlot,
            expected_workspace: None,
        }
    }
}

/// Classify a ChatGPT token-endpoint error strictly within the closed vocabulary.
/// Raw response bodies and `error_description` strings never escape this function.
pub fn classify_chatgpt_refresh_failure(
    status: u16,
    body: &[u8],
    allow_description_fallback: bool,
) -> ChatGptRefreshFailure {
    if body.len() > CHATGPT_ERROR_BODY_MAX_BYTES {
        return ChatGptRefreshFailure {
            reason: ChatGptRefreshFailureReason::Unknown,
            code: None,
        };
    }
    let Ok(serde_json::Value::Object(row)) = serde_json::from_slice::<serde_json::Value>(body)
    else {
        return ChatGptRefreshFailure {
            reason: ChatGptRefreshFailureReason::Unknown,
            code: None,
        };
    };

    let mut exact_code: Option<&str> = None;
    let mut description = row
        .get("error_description")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("")
        .to_owned();

    match row.get("error") {
        Some(serde_json::Value::String(s)) => {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                exact_code = Some(trimmed);
            }
        }
        Some(serde_json::Value::Object(err_obj)) => {
            if let Some(code_val) = err_obj.get("code") {
                let Some(s) = code_val.as_str() else {
                    return ChatGptRefreshFailure {
                        reason: ChatGptRefreshFailureReason::Unknown,
                        code: None,
                    };
                };
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    exact_code = Some(trimmed);
                }
            }
            if let Some(msg) = err_obj.get("message").and_then(serde_json::Value::as_str) {
                description = format!("{msg} {description}");
            }
        }
        Some(_) => {
            return ChatGptRefreshFailure {
                reason: ChatGptRefreshFailureReason::Unknown,
                code: None,
            };
        }
        None => {}
    }

    let allowlisted = exact_code.and_then(|c| {
        CHATGPT_DIAGNOSTIC_CODES
            .iter()
            .copied()
            .find(|known| *known == c)
    });

    let mut reason = ChatGptRefreshFailureReason::Unknown;
    if matches!(status, 400 | 401 | 403) {
        if let Some(code) = exact_code {
            if CHATGPT_REVOKED_CODES.contains(&code) {
                reason = ChatGptRefreshFailureReason::Revoked;
            } else if code == "refresh_token_expired" {
                reason = ChatGptRefreshFailureReason::Expired;
            }
        } else if allow_description_fallback && status == 400 {
            if description.contains("invalidated") || description.contains("revoked") {
                reason = ChatGptRefreshFailureReason::Revoked;
            } else if description.contains("expired") {
                reason = ChatGptRefreshFailureReason::Expired;
            }
        }
    }

    ChatGptRefreshFailure {
        reason,
        code: allowlisted,
    }
}

pub fn inspect_chatgpt_domain_claim(token: &str) -> ChatGptDomainClaim {
    let Some(claims) = decode_jwt_payload(token) else {
        return ChatGptDomainClaim::Absent;
    };
    let top_present = claims.contains_key("chatgpt_account_id");
    let ns_present = claims.contains_key(CHATGPT_AUTH_NAMESPACE);
    if !top_present && !ns_present {
        return ChatGptDomainClaim::Absent;
    }

    let top_id = if top_present {
        let id = claims
            .get("chatgpt_account_id")
            .and_then(usable_non_empty_str);
        if id.is_none() {
            return ChatGptDomainClaim::Invalid;
        }
        id
    } else {
        None
    };

    let ns_id = if ns_present {
        let id = claims
            .get(CHATGPT_AUTH_NAMESPACE)
            .and_then(serde_json::Value::as_object)
            .and_then(|ns| ns.get("chatgpt_account_id"))
            .and_then(usable_non_empty_str);
        if id.is_none() {
            return ChatGptDomainClaim::Invalid;
        }
        id
    } else {
        None
    };

    if let (Some(a), Some(b)) = (top_id, ns_id)
        && a != b
    {
        return ChatGptDomainClaim::Invalid;
    }

    match top_id.or(ns_id) {
        Some(account_id) => ChatGptDomainClaim::Valid {
            account_id: account_id.to_owned(),
        },
        None => ChatGptDomainClaim::Invalid,
    }
}

pub fn extract_chatgpt_account_id(id_token: Option<&str>, access_token: &str) -> Option<String> {
    for token in [id_token, Some(access_token)].into_iter().flatten() {
        let Some(claims) = decode_jwt_payload(token) else {
            continue;
        };
        if let Some(top) = claims
            .get("chatgpt_account_id")
            .and_then(usable_non_empty_str)
        {
            return Some(top.to_owned());
        }
        if let Some(ns) = claims
            .get(CHATGPT_AUTH_NAMESPACE)
            .and_then(serde_json::Value::as_object)
            .and_then(|obj| obj.get("chatgpt_account_id"))
            .and_then(usable_non_empty_str)
        {
            return Some(ns.to_owned());
        }
        if let Some(orgs) = claims
            .get("organizations")
            .and_then(serde_json::Value::as_array)
            && orgs.len() == 1
            && let Some(id) = orgs[0].get("id").and_then(usable_non_empty_str)
        {
            return Some(id.to_owned());
        }
    }
    None
}

pub fn extract_chatgpt_email(id_token: Option<&str>, access_token: &str) -> Option<String> {
    for token in [id_token, Some(access_token)].into_iter().flatten() {
        let Some(claims) = decode_jwt_payload(token) else {
            continue;
        };
        if let Some(email) = claims.get("email").and_then(usable_non_empty_str) {
            return Some(email.to_ascii_lowercase());
        }
        if let Some(email) = claims
            .get(CHATGPT_PROFILE_NAMESPACE)
            .and_then(serde_json::Value::as_object)
            .and_then(|obj| obj.get("email"))
            .and_then(usable_non_empty_str)
        {
            return Some(email.to_ascii_lowercase());
        }
    }
    None
}

pub fn strict_jwt_expiry_ms(token: &str, now_ms: u64) -> Option<u64> {
    let claims = decode_jwt_payload(token)?;
    let exp = claims.get("exp")?.as_i64()?;
    if !(MIN_EXP_SECONDS..=MAX_EXP_SECONDS).contains(&exp) {
        return None;
    }
    let exp_ms = u64::try_from(exp).ok()?.saturating_mul(1000);
    Some(exp_ms.min(now_ms.saturating_add(CODEX_TOKEN_MAX_LIFETIME_MS)))
}

pub fn issued_token_expires_at_ms(access_token: &str, expires_in: Option<f64>, now_ms: u64) -> u64 {
    let declared = expires_in.and_then(|secs| {
        if secs.is_finite() && secs >= 0.0 {
            let ms = (secs * 1000.0).min(CODEX_TOKEN_MAX_LIFETIME_MS as f64) as u64;
            Some(now_ms.saturating_add(ms))
        } else {
            None
        }
    });
    let claimed = strict_jwt_expiry_ms(access_token, now_ms).filter(|&t| t > now_ms);
    match (declared, claimed) {
        (Some(d), Some(c)) => d.min(c),
        (Some(d), None) => d,
        (None, Some(c)) => c,
        (None, None) => now_ms.saturating_add(DEFAULT_LIFETIME_MS),
    }
}

pub fn bearer_fits_workspace(access_token: &str, expected_workspace: &str) -> bool {
    match inspect_chatgpt_domain_claim(access_token) {
        ChatGptDomainClaim::Valid { account_id } => account_id == expected_workspace,
        ChatGptDomainClaim::Absent => true,
        ChatGptDomainClaim::Invalid => false,
    }
}

fn usable_non_empty_str(v: &serde_json::Value) -> Option<&str> {
    let trimmed = v.as_str()?.trim();
    (!trimmed.is_empty()).then_some(trimmed)
}

#[derive(Deserialize)]
struct ChatGptTokenResponse {
    access_token: Option<String>,
    refresh_token: Option<String>,
    id_token: Option<String>,
    expires_in: Option<f64>,
}

pub fn build_chatgpt_refresh_request(
    refresh_token: &SecretString,
    config: &ChatGptRefreshConfig,
) -> OAuthHttpRequest {
    let body = serde_json::json!({
        "client_id": CHATGPT_CLIENT_ID,
        "grant_type": "refresh_token",
        "refresh_token": refresh_token.expose_secret(),
    });
    OAuthHttpRequest::post(config.token_url.clone(), config.host_pin.clone())
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .body(SecretString::new(body.to_string()))
        .timeout_ms(config.timeout_ms)
        .max_response_bytes(CHATGPT_SUCCESS_BODY_MAX_BYTES)
}

/// Execute a single ChatGPT token refresh (never retries after wire write).
pub async fn refresh_chatgpt_token(
    refresh_token: &SecretString,
    config: &ChatGptRefreshConfig,
    now_ms: u64,
    transport: &dyn OAuthHttpTransport,
    mut on_rotated: RotatedCallback<'_>,
) -> Result<OAuthCredentials, RefreshError> {
    let provider = OAuthProviderId::ChatGpt;
    if refresh_token.is_empty() {
        return Err(RefreshError::NotSent {
            provider,
            reason: "empty refresh token",
        });
    }

    let req = build_chatgpt_refresh_request(refresh_token, config);
    let resp = transport
        .send(req)
        .await
        .map_err(|err| map_transport_err(provider, err))?;

    if !resp.is_success() {
        let allow_desc = config.caller_mode != ChatGptCallerMode::OAuthSlot;
        let failure = classify_chatgpt_refresh_failure(resp.status, resp.body_bytes(), allow_desc);
        let terminal = failure.reason != ChatGptRefreshFailureReason::Unknown;
        if resp.status >= 500 {
            return Err(RefreshError::Ambiguous {
                provider,
                status: Some(resp.status),
                reason: "upstream server error",
            });
        }
        return Err(RefreshError::EndpointRejected {
            provider,
            status: Some(resp.status),
            oauth_error: failure.code.map(str::to_owned),
            terminal,
            refresh_attention: false,
        });
    }

    let parsed: ChatGptTokenResponse =
        serde_json::from_slice(resp.body_bytes()).map_err(|_| RefreshError::Ambiguous {
            provider,
            status: Some(resp.status),
            reason: "unreadable token response JSON",
        })?;

    let rotated_refresh = parsed
        .refresh_token
        .as_deref()
        .filter(|s| !s.is_empty())
        .map(SecretString::new)
        .unwrap_or_else(|| refresh_token.clone());

    on_rotated(RotatedTokenNotice {
        refresh_token: rotated_refresh.clone(),
        needs_login: false,
        unverified: false,
    })?;

    let access_raw = parsed
        .access_token
        .as_deref()
        .filter(|s| !s.trim().is_empty())
        .ok_or(RefreshError::InvalidResponse {
            provider,
            reason: "missing access_token",
        })?;

    if let Some(workspace) = &config.expected_workspace
        && !bearer_fits_workspace(access_raw, workspace)
    {
        return Err(RefreshError::UnusableAccess {
            provider,
            reason: "access token belongs to a different workspace",
            rotated_preserved: true,
        });
    }

    let expires_at_ms = issued_token_expires_at_ms(access_raw, parsed.expires_in, now_ms);
    let mut creds = OAuthCredentials::new(
        SecretString::new(access_raw),
        rotated_refresh,
        expires_at_ms,
    );
    creds.account_id = extract_chatgpt_account_id(parsed.id_token.as_deref(), access_raw);
    creds.email = extract_chatgpt_email(parsed.id_token.as_deref(), access_raw);
    Ok(creds)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum NativeMainClaimState {
    #[default]
    Idle,
    Shared(u32),
    Exclusive,
}

/// In-process native-main claim coordinator modeling `withNativeMainSharedClaim`
/// and `withNativeMainExclusiveClaim` continuity without touching unrelated config locks.
#[derive(Default, Clone)]
pub struct NativeMainClaimLock {
    state: Arc<Mutex<NativeMainClaimState>>,
}

impl NativeMainClaimLock {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn try_acquire_shared(&self) -> Result<NativeMainClaimGuard, RefreshError> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        match *guard {
            NativeMainClaimState::Idle => {
                *guard = NativeMainClaimState::Shared(1);
                Ok(NativeMainClaimGuard {
                    state: Arc::clone(&self.state),
                    exclusive: false,
                })
            }
            NativeMainClaimState::Shared(n) => {
                *guard = NativeMainClaimState::Shared(n.saturating_add(1));
                Ok(NativeMainClaimGuard {
                    state: Arc::clone(&self.state),
                    exclusive: false,
                })
            }
            NativeMainClaimState::Exclusive => Err(RefreshError::AccountUnavailable {
                provider: OAuthProviderId::ChatGpt,
                reason: "native-main credentials are changing",
            }),
        }
    }

    pub fn try_acquire_exclusive(&self) -> Result<NativeMainClaimGuard, RefreshError> {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if *guard != NativeMainClaimState::Idle {
            return Err(RefreshError::AccountUnavailable {
                provider: OAuthProviderId::ChatGpt,
                reason: "native-main credentials are in use",
            });
        }
        *guard = NativeMainClaimState::Exclusive;
        Ok(NativeMainClaimGuard {
            state: Arc::clone(&self.state),
            exclusive: true,
        })
    }

    pub fn snapshot(&self) -> NativeMainClaimState {
        *self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
}

pub struct NativeMainClaimGuard {
    state: Arc<Mutex<NativeMainClaimState>>,
    exclusive: bool,
}

impl Drop for NativeMainClaimGuard {
    fn drop(&mut self) {
        let mut guard = self.state.lock().unwrap_or_else(|e| e.into_inner());
        if self.exclusive {
            *guard = NativeMainClaimState::Idle;
        } else if let NativeMainClaimState::Shared(n) = *guard {
            *guard = if n <= 1 {
                NativeMainClaimState::Idle
            } else {
                NativeMainClaimState::Shared(n - 1)
            };
        }
    }
}

pub(crate) fn map_transport_err(provider: OAuthProviderId, err: TransportError) -> RefreshError {
    match err {
        TransportError::NotSent(reason) => RefreshError::NotSent { provider, reason },
        TransportError::HostRejected(reason) => RefreshError::HostRejected { provider, reason },
        TransportError::RedirectRefused { status } => {
            RefreshError::RedirectRefused { provider, status }
        }
        TransportError::Ambiguous(reason) => RefreshError::Ambiguous {
            provider,
            status: None,
            reason,
        },
    }
}
