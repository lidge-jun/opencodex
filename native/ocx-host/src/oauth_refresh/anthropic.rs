//! P15-03: Anthropic OAuth continuity refresh protocol (`anthropic` vs `anthropic2`).
//!
//! Mirrors `src/oauth/anthropic.ts`, `src/oauth/anthropic-continuity.ts`,
//! `src/oauth/anthropic-identity.ts`, and `src/oauth/anthropic-oauth-definitions.ts`.

use serde::Deserialize;

use crate::secret::SecretString;

use super::chatgpt::map_transport_err;
use super::coordinator::{AccountPoolStore, AccountRecord, AccountSlotKey};
use super::transport::{HostPinPolicy, OAuthHttpRequest, OAuthHttpTransport};
use super::{
    AnthropicIdentity, AnthropicOrganizationScope, CredentialSource, DEFAULT_REFRESH_TIMEOUT_MS,
    OAuthCredentials, OAuthProviderId, REFRESH_SKEW_MS, RefreshError, RotatedCallback,
    RotatedTokenNotice, credential_generation, parse_allowlisted_oauth_error, sha256_hex,
};

pub const ANTHROPIC_CLIENT_ID: &str = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
pub const ANTHROPIC_TOKEN_URL: &str = "https://api.anthropic.com/v1/oauth/token";
pub const ANTHROPIC_PROFILE_URL: &str = "https://api.anthropic.com/api/oauth/profile";
pub const ANTHROPIC_ALLOWED_HOSTS: &[&str] = &["api.anthropic.com"];
pub const ANTHROPIC_OAUTH_BETA: &str = "oauth-2025-04-20";

const ANTHROPIC_EXPIRY_SKEW_MS: u64 = 5 * 60 * 1000;
const ANTHROPIC_DEFAULT_TTL_SECS: f64 = 3600.0;
const ANTHROPIC_PROFILE_TIMEOUT_MS: u64 = 2_000;
const ANTHROPIC_PROFILE_MAX_BYTES: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AnthropicInstance {
    Anthropic,
    Anthropic2,
}

impl AnthropicInstance {
    pub const fn provider_id(self) -> OAuthProviderId {
        match self {
            Self::Anthropic => OAuthProviderId::Anthropic,
            Self::Anthropic2 => OAuthProviderId::Anthropic2,
        }
    }

    pub const fn sibling(self) -> Self {
        match self {
            Self::Anthropic => Self::Anthropic2,
            Self::Anthropic2 => Self::Anthropic,
        }
    }

    /// Only primary `anthropic` may adopt local Claude CLI credentials;
    /// `anthropic2` is strictly isolated from local CLI continuity.
    pub const fn allows_local_cli_adoption(self) -> bool {
        matches!(self, Self::Anthropic)
    }
}

#[derive(Clone)]
pub struct AnthropicRefreshConfig {
    pub instance: AnthropicInstance,
    pub token_url: String,
    pub profile_url: Option<String>,
    pub host_pin: HostPinPolicy,
    pub timeout_ms: u64,
    pub profile_timeout_ms: u64,
}

impl std::fmt::Debug for AnthropicRefreshConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("AnthropicRefreshConfig")
            .field("instance", &self.instance)
            .field(
                "token_url",
                &crate::secret::redact_url_userinfo(&self.token_url),
            )
            .field(
                "profile_url",
                &self
                    .profile_url
                    .as_deref()
                    .map(crate::secret::redact_url_userinfo),
            )
            .field("host_pin", &self.host_pin)
            .field("timeout_ms", &self.timeout_ms)
            .field("profile_timeout_ms", &self.profile_timeout_ms)
            .finish()
    }
}

impl AnthropicRefreshConfig {
    pub fn for_instance(instance: AnthropicInstance) -> Self {
        Self {
            instance,
            token_url: ANTHROPIC_TOKEN_URL.to_owned(),
            profile_url: Some(ANTHROPIC_PROFILE_URL.to_owned()),
            host_pin: HostPinPolicy::ExactHttps(ANTHROPIC_ALLOWED_HOSTS),
            timeout_ms: DEFAULT_REFRESH_TIMEOUT_MS,
            profile_timeout_ms: ANTHROPIC_PROFILE_TIMEOUT_MS,
        }
    }
}

pub fn normalize_organization_uuid(raw: Option<&str>) -> Option<String> {
    let text = raw?.trim();
    if text.len() != 36 {
        return None;
    }
    let bytes = text.as_bytes();
    for (idx, &b) in bytes.iter().enumerate() {
        if matches!(idx, 8 | 13 | 18 | 23) {
            if b != b'-' {
                return None;
            }
        } else if !b.is_ascii_hexdigit() {
            return None;
        }
    }
    Some(text.to_ascii_lowercase())
}

pub fn bind_anthropic_identity(
    access: &SecretString,
    account_uuid: Option<&str>,
    organization_uuid: Option<&str>,
) -> Option<AnthropicIdentity> {
    if access.is_empty() {
        return None;
    }
    let uuid = account_uuid?;
    if uuid.is_empty()
        || uuid.len() > 128
        || uuid != uuid.trim()
        || uuid.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return None;
    }
    Some(AnthropicIdentity {
        version: 1,
        account_uuid: uuid.to_owned(),
        bearer_sha256: sha256_hex(access.expose_secret().as_bytes()),
        organization_uuid: normalize_organization_uuid(organization_uuid),
    })
}

pub fn verify_anthropic_identity(
    identity: Option<&AnthropicIdentity>,
    access: &SecretString,
) -> Option<AnthropicIdentity> {
    let proof = identity?;
    if proof.version != 1 {
        return None;
    }
    let bound = bind_anthropic_identity(
        access,
        Some(proof.account_uuid.as_str()),
        proof.organization_uuid.as_deref(),
    )?;
    (proof.bearer_sha256 == bound.bearer_sha256).then_some(bound)
}

pub fn bind_organization_scope(
    access: &SecretString,
    organization_uuid: Option<&str>,
) -> Option<AnthropicOrganizationScope> {
    if access.is_empty() {
        return None;
    }
    let org = normalize_organization_uuid(organization_uuid)?;
    Some(AnthropicOrganizationScope {
        version: 1,
        organization_uuid: org,
        bearer_sha256: sha256_hex(access.expose_secret().as_bytes()),
    })
}

pub fn anthropic_organization(creds: &OAuthCredentials) -> Option<String> {
    if let Some(scope) = &creds.anthropic_org_scope
        && scope.version == 1
        && scope.bearer_sha256 == sha256_hex(creds.access.expose_secret().as_bytes())
    {
        return Some(scope.organization_uuid.clone());
    }
    verify_anthropic_identity(creds.anthropic_identity.as_ref(), &creds.access)
        .and_then(|id| id.organization_uuid)
}

/// Merge Anthropic identity across a refresh of the same grant.
/// Rejects an upstream answer that proves a DIFFERENT account UUID (`ForeignAccount`).
pub fn merge_anthropic_identity(
    provider: OAuthProviderId,
    fresh: &mut OAuthCredentials,
    previous: &OAuthCredentials,
) -> Result<(), RefreshError> {
    let before = verify_anthropic_identity(previous.anthropic_identity.as_ref(), &previous.access);
    let after = verify_anthropic_identity(fresh.anthropic_identity.as_ref(), &fresh.access);
    if let (Some(b), Some(a)) = (&before, &after)
        && b.account_uuid != a.account_uuid
    {
        return Err(RefreshError::ForeignAccount { provider });
    }
    let same_bearer = fresh.access == previous.access;
    let previous_org = if after
        .as_ref()
        .and_then(|a| a.organization_uuid.as_ref())
        .is_none()
        && fresh.anthropic_org_scope.is_none()
    {
        anthropic_organization(previous)
    } else {
        None
    };

    if let Some(mut after_id) = after {
        if after_id.organization_uuid.is_none() {
            after_id.organization_uuid = previous_org;
        }
        fresh.anthropic_identity = Some(after_id);
        fresh.anthropic_org_scope = None;
    } else if same_bearer {
        fresh.anthropic_identity = before;
        if fresh.anthropic_org_scope.is_none() {
            fresh
                .anthropic_org_scope
                .clone_from(&previous.anthropic_org_scope);
        }
    } else {
        fresh.anthropic_identity = None;
        if fresh.anthropic_org_scope.is_none()
            && let Some(org) = previous_org
        {
            fresh.anthropic_org_scope = bind_organization_scope(&fresh.access, Some(&org));
        }
    }
    Ok(())
}

/// Ensure an account registered in `anthropic` is never silently duplicated into
/// `anthropic2` (and vice versa), and forbid local CLI credentials in `anthropic2`.
pub fn assert_no_cross_anthropic_registration(
    store: &AccountPoolStore,
    instance: AnthropicInstance,
    candidate: &OAuthCredentials,
) -> Result<(), RefreshError> {
    if !instance.allows_local_cli_adoption() && candidate.source == CredentialSource::LocalCli {
        return Err(RefreshError::AccountUnavailable {
            provider: instance.provider_id(),
            reason: "anthropic2 forbids local CLI credential import",
        });
    }
    let cand_access_fp = (!candidate.access.is_empty())
        .then(|| sha256_hex(candidate.access.expose_secret().as_bytes()));
    let cand_refresh_fp = (!candidate.refresh.is_empty())
        .then(|| sha256_hex(candidate.refresh.expose_secret().as_bytes()));
    let cand_id =
        verify_anthropic_identity(candidate.anthropic_identity.as_ref(), &candidate.access);

    let sibling_accounts = store.list_provider(instance.sibling().provider_id());
    for row in sibling_accounts {
        let row_access_fp = (!row.credential.access.is_empty())
            .then(|| sha256_hex(row.credential.access.expose_secret().as_bytes()));
        let row_refresh_fp = (!row.credential.refresh.is_empty())
            .then(|| sha256_hex(row.credential.refresh.expose_secret().as_bytes()));
        let token_collision = (cand_access_fp.is_some()
            && (cand_access_fp == row_access_fp || cand_access_fp == row_refresh_fp))
            || (cand_refresh_fp.is_some()
                && (cand_refresh_fp == row_refresh_fp || cand_refresh_fp == row_access_fp));
        if token_collision {
            return Err(RefreshError::AccountUnavailable {
                provider: instance.provider_id(),
                reason: "credential token already registered in sibling anthropic instance",
            });
        }
        let row_id = verify_anthropic_identity(
            row.credential.anthropic_identity.as_ref(),
            &row.credential.access,
        );
        if let (Some(c_id), Some(r_id)) = (&cand_id, &row_id)
            && c_id.account_uuid == r_id.account_uuid
        {
            let distinct_known_orgs = matches!(
                (&c_id.organization_uuid, &r_id.organization_uuid),
                (Some(co), Some(ro)) if co != ro
            );
            if !distinct_known_orgs {
                return Err(RefreshError::AccountUnavailable {
                    provider: instance.provider_id(),
                    reason: "account already registered in sibling anthropic instance",
                });
            }
        }
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ClaudeCliContinuityObservation {
    Absent,
    Unresolved,
    DifferentAccount,
    Adopt { credential: Box<OAuthCredentials> },
}

/// Evaluate whether a local Claude Code CLI credential may be adopted for `instance`.
/// Enforces strict `anthropic` vs `anthropic2` separation: `anthropic2` ALWAYS returns `Absent`.
pub fn evaluate_claude_cli_continuity(
    instance: AnthropicInstance,
    stored: &OAuthCredentials,
    disk: Option<&OAuthCredentials>,
    now_ms: u64,
) -> ClaudeCliContinuityObservation {
    if !instance.allows_local_cli_adoption() {
        return ClaudeCliContinuityObservation::Absent;
    }
    if stored.source != CredentialSource::LocalCli {
        return ClaudeCliContinuityObservation::Absent;
    }
    let Some(disk) = disk else {
        return ClaudeCliContinuityObservation::Absent;
    };
    if disk.expires_at_ms <= now_ms.saturating_add(REFRESH_SKEW_MS)
        || credential_generation(disk) == credential_generation(stored)
    {
        return ClaudeCliContinuityObservation::Absent;
    }
    // Shared-token continuity: same refresh token or same access token.
    if disk.refresh == stored.refresh || disk.access == stored.access {
        let mut adopted = disk.clone();
        adopted.source = CredentialSource::LocalCli;
        if disk.access == stored.access {
            adopted
                .anthropic_identity
                .clone_from(&stored.anthropic_identity);
            adopted
                .anthropic_org_scope
                .clone_from(&stored.anthropic_org_scope);
        }
        return ClaudeCliContinuityObservation::Adopt {
            credential: Box::new(adopted),
        };
    }

    let old_id = verify_anthropic_identity(stored.anthropic_identity.as_ref(), &stored.access);
    let new_id = verify_anthropic_identity(disk.anthropic_identity.as_ref(), &disk.access);
    let (Some(old_id), Some(new_id)) = (old_id, new_id) else {
        return ClaudeCliContinuityObservation::Unresolved;
    };
    if old_id.account_uuid != new_id.account_uuid {
        return ClaudeCliContinuityObservation::DifferentAccount;
    }
    let old_org = anthropic_organization(stored).or(old_id.organization_uuid);
    let new_org = new_id.organization_uuid.clone();
    if let (Some(o), Some(n)) = (&old_org, &new_org)
        && o != n
    {
        return ClaudeCliContinuityObservation::DifferentAccount;
    }

    let mut adopted = disk.clone();
    adopted.source = CredentialSource::LocalCli;
    adopted.account_id = Some(new_id.account_uuid.clone());
    adopted.anthropic_identity = Some(new_id);
    ClaudeCliContinuityObservation::Adopt {
        credential: Box::new(adopted),
    }
}

/// Ownership snapshot for `anthropic`/`anthropic2` adoption & refresh concurrency fencing.
#[derive(Debug, Clone)]
pub struct AnthropicCredentialOwner {
    pub instance: AnthropicInstance,
    pub account_id: String,
    pub login_id: String,
    pub generation: u64,
    pub cred_fingerprint: String,
    pub needs_reauth: bool,
}

impl AnthropicCredentialOwner {
    pub fn capture(instance: AnthropicInstance, record: &AccountRecord) -> Self {
        Self {
            instance,
            account_id: record.account_id.clone(),
            login_id: record.login_id.clone(),
            generation: record.generation,
            cred_fingerprint: record.cred_fingerprint.clone(),
            needs_reauth: record.needs_reauth,
        }
    }

    pub fn is_still_current(&self, store: &AccountPoolStore, allow_paused: bool) -> bool {
        let key = AccountSlotKey::new(self.instance.provider_id(), self.account_id.clone());
        let Some(current) = store.get(&key) else {
            return false;
        };
        if !allow_paused && current.paused {
            return false;
        }
        current.login_id == self.login_id
            && current.generation == self.generation
            && current.cred_fingerprint == self.cred_fingerprint
            && current.needs_reauth == self.needs_reauth
    }
}

#[derive(Deserialize)]
struct AnthropicTokenResponse {
    access_token: Option<String>,
    refresh_token: Option<String>,
    expires_in: Option<f64>,
    account: Option<AnthropicAccountField>,
    organization: Option<AnthropicOrgField>,
}

#[derive(Deserialize)]
struct AnthropicAccountField {
    uuid: Option<String>,
    email_address: Option<String>,
}

#[derive(Deserialize)]
struct AnthropicOrgField {
    uuid: Option<String>,
}

#[derive(Deserialize)]
struct AnthropicProfileResponse {
    account: Option<AnthropicAccountField>,
    organization: Option<AnthropicProfileOrgField>,
}

#[derive(Deserialize)]
struct AnthropicProfileOrgField {
    uuid: Option<String>,
    name: Option<String>,
}

pub fn build_anthropic_refresh_request(
    refresh_token: &SecretString,
    config: &AnthropicRefreshConfig,
) -> OAuthHttpRequest {
    let body = serde_json::json!({
        "grant_type": "refresh_token",
        "client_id": ANTHROPIC_CLIENT_ID,
        "refresh_token": refresh_token.expose_secret(),
    });
    OAuthHttpRequest::post(config.token_url.clone(), config.host_pin.clone())
        .header("Content-Type", "application/json")
        .header("Accept", "application/json")
        .body(SecretString::new(body.to_string()))
        .timeout_ms(config.timeout_ms)
}

/// Execute an Anthropic continuity refresh (`anthropic` or `anthropic2`).
/// Persists any rotated refresh token via `on_rotated` BEFORE profile enrichment
/// or identity verification, and never leaks raw response bodies in errors.
pub async fn refresh_anthropic_token(
    previous: &OAuthCredentials,
    config: &AnthropicRefreshConfig,
    now_ms: u64,
    transport: &dyn OAuthHttpTransport,
    mut on_rotated: RotatedCallback<'_>,
) -> Result<OAuthCredentials, RefreshError> {
    let provider = config.instance.provider_id();
    if previous.refresh.is_empty() {
        return Err(RefreshError::NotSent {
            provider,
            reason: "empty refresh token",
        });
    }

    let req = build_anthropic_refresh_request(&previous.refresh, config);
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
            .is_some_and(|c| super::STANDARD_TERMINAL_CODES.contains(&c));
        return Err(RefreshError::EndpointRejected {
            provider,
            status: Some(resp.status),
            oauth_error,
            terminal,
            refresh_attention: false,
        });
    }

    let parsed: AnthropicTokenResponse =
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
        .unwrap_or_else(|| previous.refresh.clone());

    // WAL-before-enrichment: persist the rotated grant immediately before any profile call.
    on_rotated(RotatedTokenNotice {
        refresh_token: rotated_refresh.clone(),
        needs_login: false,
        unverified: false,
    })?;

    let access_raw = parsed
        .access_token
        .as_deref()
        .filter(|s| !s.is_empty())
        .ok_or(RefreshError::InvalidResponse {
            provider,
            reason: "missing access_token",
        })?;
    let access = SecretString::new(access_raw);

    let ttl_secs = parsed
        .expires_in
        .filter(|&s| s.is_finite() && (0.0..=31_536_000.0).contains(&s))
        .unwrap_or(ANTHROPIC_DEFAULT_TTL_SECS);
    let expires_at_ms = now_ms
        .saturating_add((ttl_secs * 1000.0) as u64)
        .saturating_sub(ANTHROPIC_EXPIRY_SKEW_MS);

    let account_uuid = parsed
        .account
        .as_ref()
        .and_then(|a| a.uuid.as_deref())
        .filter(|s| !s.is_empty());
    let email = parsed
        .account
        .as_ref()
        .and_then(|a| a.email_address.as_deref())
        .filter(|s| !s.is_empty());
    let exchange_org = parsed.organization.as_ref().and_then(|o| o.uuid.as_deref());

    let mut creds = OAuthCredentials::new(access.clone(), rotated_refresh, expires_at_ms);
    creds.account_id = account_uuid.map(str::to_owned);
    creds.email = email.map(str::to_owned);
    creds.anthropic_identity = bind_anthropic_identity(&access, account_uuid, exchange_org);
    if creds.anthropic_identity.is_none() {
        creds.anthropic_org_scope = bind_organization_scope(&access, exchange_org);
    }

    // Best-effort profile enrichment (short deadline; failure never loses rotated RT).
    if let Some(profile_url) = &config.profile_url {
        let profile_req = OAuthHttpRequest::get(profile_url.clone(), config.host_pin.clone())
            .secret_header(
                "Authorization",
                SecretString::new(format!("Bearer {}", access.expose_secret())),
            )
            .header("Accept", "application/json")
            .header("anthropic-beta", ANTHROPIC_OAUTH_BETA)
            .header("Cache-Control", "no-cache")
            .timeout_ms(config.profile_timeout_ms)
            .max_response_bytes(ANTHROPIC_PROFILE_MAX_BYTES);

        if let Ok(profile_resp) = transport.send(profile_req).await
            && profile_resp.is_success()
            && let Ok(profile) =
                serde_json::from_slice::<AnthropicProfileResponse>(profile_resp.body_bytes())
        {
            let p_uuid = profile.account.as_ref().and_then(|a| a.uuid.as_deref());
            let p_org = profile
                .organization
                .as_ref()
                .and_then(|o| o.uuid.as_deref());
            if let Some(mut profile_id) = bind_anthropic_identity(&access, p_uuid, p_org) {
                let exchange_account_conflict = creds
                    .anthropic_identity
                    .as_ref()
                    .is_some_and(|ex| ex.account_uuid != profile_id.account_uuid);
                let exchange_norm_org = normalize_organization_uuid(exchange_org);
                let org_conflict = exchange_norm_org.is_some()
                    && profile_id.organization_uuid.is_some()
                    && exchange_norm_org != profile_id.organization_uuid;
                if !exchange_account_conflict && !org_conflict {
                    if profile_id.organization_uuid.is_none() {
                        profile_id.organization_uuid = exchange_norm_org;
                    }
                    creds.account_id = Some(profile_id.account_uuid.clone());
                    creds.anthropic_identity = Some(profile_id);
                    creds.anthropic_org_scope = None;
                    if let Some(name) = profile
                        .organization
                        .as_ref()
                        .and_then(|o| o.name.as_deref())
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                    {
                        creds.organization_name = Some(name.to_owned());
                    }
                }
            }
        }
    }

    merge_anthropic_identity(provider, &mut creds, previous)?;
    Ok(creds)
}
