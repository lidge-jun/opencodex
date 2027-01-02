//! OAuth token refresh state machine, pinned HTTP transport, and vendor protocol flows.
//!
//! All token material is held in [`SecretString`] and formatted as `[REDACTED]` in
//! `Debug`/`Display` and diagnostic surfaces. No upstream response body or raw
//! `error_description` ever escapes into error messages.

pub mod anthropic;
pub mod chatgpt;
pub mod codec;
pub mod coordinator;
pub mod google_and_other;
pub mod host_pin;
pub mod store;
pub mod tier2_vendors;
pub mod transport;
pub mod wal;

use std::fmt;

use serde::{Deserialize, Serialize};

use crate::secret::{REDACTED, SecretString};

pub use codec::{
    STANDARD_REQUEST_CODES, STANDARD_TERMINAL_CODES, base64url_decode, classify_http_rejection,
    credential_generation, credential_grant_hash, credential_identity_hash, decode_jwt_payload,
    form_urlencode, hex_lower, is_valid_oauth_code, merge_refreshed_metadata,
    parse_allowlisted_oauth_error, sha256_hex, used_token_digest,
};

pub const DEFAULT_REFRESH_TIMEOUT_MS: u64 = 30_000;
pub const WORKBUDDY_REFRESH_TIMEOUT_MS: u64 = 45_000;
pub const REFRESH_SKEW_MS: u64 = 60_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum OAuthProviderId {
    ChatGpt,
    Anthropic,
    Anthropic2,
    Xai,
    GrokLegacyOAuth,
    Cursor,
    Kimi,
    Nous,
    GitHubCopilot,
    GoogleAntigravity,
    Kiro,
    M365Copilot,
    WorkBuddyAi,
    Qwen,
    Devin,
    DshAccount,
    OrcaRouterOAuth,
    CommandCode,
    MetaMuse,
    Zed,
}

impl OAuthProviderId {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::ChatGpt => "chatgpt",
            Self::Anthropic => "anthropic",
            Self::Anthropic2 => "anthropic2",
            Self::Xai => "xai",
            Self::GrokLegacyOAuth => "grok-legacy-oauth",
            Self::Cursor => "cursor",
            Self::Kimi => "kimi",
            Self::Nous => "nous",
            Self::GitHubCopilot => "github-copilot",
            Self::GoogleAntigravity => "google-antigravity",
            Self::Kiro => "kiro",
            Self::M365Copilot => "m365-copilot",
            Self::WorkBuddyAi => "workbuddy-ai",
            Self::Qwen => "qwen",
            Self::Devin => "devin",
            Self::DshAccount => "dsh-account",
            Self::OrcaRouterOAuth => "orcarouter-oauth",
            Self::CommandCode => "command-code",
            Self::MetaMuse => "meta-muse",
            Self::Zed => "zed",
        }
    }

    pub const fn policy(self) -> ProviderRefreshPolicy {
        match self {
            Self::ChatGpt => ProviderRefreshPolicy::never_replay("https://auth.openai.com"),
            Self::Anthropic | Self::Anthropic2 => {
                ProviderRefreshPolicy::never_replay("https://api.anthropic.com")
            }
            Self::Xai | Self::GrokLegacyOAuth => {
                ProviderRefreshPolicy::never_replay("https://auth.x.ai")
            }
            Self::Cursor => ProviderRefreshPolicy::never_replay("https://api2.cursor.sh"),
            Self::Kimi => ProviderRefreshPolicy::never_replay("https://auth.kimi.com"),
            Self::Nous => ProviderRefreshPolicy {
                class: CredentialPolicyClass::NeverReplay,
                issuer: "https://portal.nousresearch.com",
                omitted_refresh: OmittedRefreshPolicy::Rejected,
                rate_limited: RateLimitPolicy::Uncertain,
                refused_statuses: &[],
                terminal_codes: &["invalid_token", "insufficient_scope"],
            },
            Self::GitHubCopilot => ProviderRefreshPolicy::never_replay("https://github.com"),
            Self::GoogleAntigravity => {
                ProviderRefreshPolicy::never_replay("https://oauth2.googleapis.com")
            }
            Self::Kiro => ProviderRefreshPolicy {
                class: CredentialPolicyClass::NeverReplay,
                issuer: "https://auth.desktop.kiro.dev",
                omitted_refresh: OmittedRefreshPolicy::Reusable,
                rate_limited: RateLimitPolicy::Refused,
                refused_statuses: &[400],
                terminal_codes: &["bad_credentials"],
            },
            Self::M365Copilot => {
                ProviderRefreshPolicy::never_replay("https://login.microsoftonline.com")
            }
            Self::WorkBuddyAi => ProviderRefreshPolicy::never_replay("https://www.workbuddy.ai"),
            Self::Qwen => ProviderRefreshPolicy::never_replay("https://chat.qwen.ai"),
            Self::Devin => ProviderRefreshPolicy::durable("provider:devin"),
            Self::DshAccount => ProviderRefreshPolicy::durable("provider:dsh-account"),
            Self::OrcaRouterOAuth => ProviderRefreshPolicy::durable("provider:orcarouter-oauth"),
            Self::CommandCode => ProviderRefreshPolicy::durable("provider:command-code"),
            Self::MetaMuse => ProviderRefreshPolicy::durable("provider:meta-muse"),
            Self::Zed => ProviderRefreshPolicy::durable("provider:zed"),
        }
    }
}

impl fmt::Display for OAuthProviderId {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CredentialPolicyClass {
    NeverReplay,
    Durable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OmittedRefreshPolicy {
    Reusable,
    Rejected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RateLimitPolicy {
    Refused,
    Uncertain,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ProviderRefreshPolicy {
    pub class: CredentialPolicyClass,
    pub issuer: &'static str,
    pub omitted_refresh: OmittedRefreshPolicy,
    pub rate_limited: RateLimitPolicy,
    pub refused_statuses: &'static [u16],
    pub terminal_codes: &'static [&'static str],
}

impl ProviderRefreshPolicy {
    pub const fn never_replay(issuer: &'static str) -> Self {
        Self {
            class: CredentialPolicyClass::NeverReplay,
            issuer,
            omitted_refresh: OmittedRefreshPolicy::Reusable,
            rate_limited: RateLimitPolicy::Refused,
            refused_statuses: &[],
            terminal_codes: &[],
        }
    }

    pub const fn durable(issuer: &'static str) -> Self {
        Self {
            class: CredentialPolicyClass::Durable,
            issuer,
            omitted_refresh: OmittedRefreshPolicy::Reusable,
            rate_limited: RateLimitPolicy::Refused,
            refused_statuses: &[],
            terminal_codes: &[],
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum CredentialSource {
    #[default]
    OAuth,
    LocalCli,
    CredentialFile,
    Environment,
    Manual,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AnthropicIdentity {
    pub version: u8,
    pub account_uuid: String,
    pub bearer_sha256: String,
    pub organization_uuid: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AnthropicOrganizationScope {
    pub version: u8,
    pub organization_uuid: String,
    pub bearer_sha256: String,
}

#[derive(Clone, PartialEq, Eq, Default)]
pub struct KiroRefreshMetadata {
    pub profile_arn: Option<String>,
    pub sso_region: Option<String>,
    pub api_region: Option<String>,
    pub client_id: Option<String>,
    pub client_secret: Option<SecretString>,
}

impl fmt::Debug for KiroRefreshMetadata {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("KiroRefreshMetadata")
            .field("profile_arn", &self.profile_arn)
            .field("sso_region", &self.sso_region)
            .field("api_region", &self.api_region)
            .field("client_id", &self.client_id)
            .field(
                "client_secret",
                &self.client_secret.as_ref().map(|_| REDACTED),
            )
            .finish()
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct WorkBuddyMetadata {
    pub uid: String,
    pub domain: String,
    pub enterprise_id: Option<String>,
    pub refresh_expires_at_ms: Option<u64>,
}

#[derive(Clone, PartialEq, Eq)]
pub struct OAuthCredentials {
    pub access: SecretString,
    pub refresh: SecretString,
    pub expires_at_ms: u64,
    pub account_id: Option<String>,
    pub email: Option<String>,
    pub source: CredentialSource,
    pub plan: Option<String>,
    pub organization_name: Option<String>,
    pub project_id: Option<String>,
    pub api_base_url: Option<String>,
    pub github_copilot_host: Option<String>,
    pub anthropic_identity: Option<AnthropicIdentity>,
    pub anthropic_org_scope: Option<AnthropicOrganizationScope>,
    pub kiro: Option<KiroRefreshMetadata>,
    pub workbuddy: Option<WorkBuddyMetadata>,
}

impl OAuthCredentials {
    pub fn new(access: SecretString, refresh: SecretString, expires_at_ms: u64) -> Self {
        Self {
            access,
            refresh,
            expires_at_ms,
            account_id: None,
            email: None,
            source: CredentialSource::OAuth,
            plan: None,
            organization_name: None,
            project_id: None,
            api_base_url: None,
            github_copilot_host: None,
            anthropic_identity: None,
            anthropic_org_scope: None,
            kiro: None,
            workbuddy: None,
        }
    }
}

impl fmt::Debug for OAuthCredentials {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OAuthCredentials")
            .field("access", &REDACTED)
            .field("refresh", &REDACTED)
            .field("expires_at_ms", &self.expires_at_ms)
            .field("account_id", &self.account_id)
            .field("email", &self.email.as_ref().map(|_| REDACTED))
            .field("source", &self.source)
            .field("plan", &self.plan)
            .field("project_id", &self.project_id)
            .field("api_base_url", &self.api_base_url)
            .field("github_copilot_host", &self.github_copilot_host)
            .finish()
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ExchangeFailureKind {
    NotSent,
    Refused { terminal: bool },
    Uncertain,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RefreshError {
    NotSent {
        provider: OAuthProviderId,
        reason: &'static str,
    },
    RedirectRefused {
        provider: OAuthProviderId,
        status: u16,
    },
    HostRejected {
        provider: OAuthProviderId,
        reason: &'static str,
    },
    EndpointRejected {
        provider: OAuthProviderId,
        status: Option<u16>,
        oauth_error: Option<String>,
        terminal: bool,
        refresh_attention: bool,
    },
    Ambiguous {
        provider: OAuthProviderId,
        status: Option<u16>,
        reason: &'static str,
    },
    InvalidResponse {
        provider: OAuthProviderId,
        reason: &'static str,
    },
    ForeignAccount {
        provider: OAuthProviderId,
    },
    UnusableAccess {
        provider: OAuthProviderId,
        reason: &'static str,
        rotated_preserved: bool,
    },
    GrantHeld {
        provider: OAuthProviderId,
        reason: &'static str,
    },
    AccountUnavailable {
        provider: OAuthProviderId,
        reason: &'static str,
    },
    FlightBusy {
        provider: OAuthProviderId,
    },
    Cancelled {
        provider: OAuthProviderId,
    },
}

impl RefreshError {
    pub fn classify(&self, policy: ProviderRefreshPolicy) -> ExchangeFailureKind {
        match self {
            Self::NotSent { .. }
            | Self::HostRejected { .. }
            | Self::AccountUnavailable { .. }
            | Self::FlightBusy { .. }
            | Self::Cancelled { .. } => ExchangeFailureKind::NotSent,
            Self::RedirectRefused { .. }
            | Self::Ambiguous { .. }
            | Self::InvalidResponse { .. }
            | Self::GrantHeld { .. } => ExchangeFailureKind::Uncertain,
            Self::ForeignAccount { .. } | Self::UnusableAccess { .. } => {
                ExchangeFailureKind::Refused { terminal: true }
            }
            Self::EndpointRejected {
                status,
                oauth_error,
                terminal,
                ..
            } => classify_http_rejection(*status, oauth_error.as_deref(), *terminal, policy),
        }
    }

    pub fn is_terminal(&self, policy: ProviderRefreshPolicy) -> bool {
        matches!(
            self.classify(policy),
            ExchangeFailureKind::Refused { terminal: true }
        )
    }

    pub fn provider(&self) -> OAuthProviderId {
        match self {
            Self::NotSent { provider, .. }
            | Self::RedirectRefused { provider, .. }
            | Self::HostRejected { provider, .. }
            | Self::EndpointRejected { provider, .. }
            | Self::Ambiguous { provider, .. }
            | Self::InvalidResponse { provider, .. }
            | Self::ForeignAccount { provider }
            | Self::UnusableAccess { provider, .. }
            | Self::GrantHeld { provider, .. }
            | Self::AccountUnavailable { provider, .. }
            | Self::FlightBusy { provider }
            | Self::Cancelled { provider } => *provider,
        }
    }
}

impl fmt::Display for RefreshError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::NotSent { provider, reason } => {
                write!(f, "{provider} refresh not sent: {reason}")
            }
            Self::RedirectRefused { provider, status } => {
                write!(f, "{provider} refresh refused HTTP {status} redirect")
            }
            Self::HostRejected { provider, reason } => {
                write!(f, "{provider} refresh rejected endpoint host: {reason}")
            }
            Self::EndpointRejected {
                provider,
                status,
                oauth_error,
                ..
            } => {
                let code = oauth_error.as_deref().unwrap_or("none");
                match status {
                    Some(s) => write!(f, "{provider} refresh failed: HTTP {s} code={code}"),
                    None => write!(f, "{provider} refresh failed: code={code}"),
                }
            }
            Self::Ambiguous {
                provider,
                status,
                reason,
            } => match status {
                Some(code) => write!(f, "{provider} refresh uncertain: HTTP {code} ({reason})"),
                None => write!(f, "{provider} refresh uncertain: {reason}"),
            },
            Self::InvalidResponse { provider, reason } => {
                write!(f, "{provider} refresh invalid response: {reason}")
            }
            Self::ForeignAccount { provider } => {
                write!(
                    f,
                    "{provider} refresh returned credentials for a different account"
                )
            }
            Self::UnusableAccess {
                provider, reason, ..
            } => write!(f, "{provider} refresh returned unusable access: {reason}"),
            Self::GrantHeld { provider, reason } => {
                write!(f, "{provider} refresh grant held: {reason}")
            }
            Self::AccountUnavailable { provider, reason } => {
                write!(f, "{provider} account unavailable: {reason}")
            }
            Self::FlightBusy { provider } => {
                write!(f, "{provider} refresh flight capacity reached")
            }
            Self::Cancelled { provider } => write!(f, "{provider} refresh cancelled"),
        }
    }
}

impl std::error::Error for RefreshError {}

/// Callback invoked immediately after a vendor parses a rotated refresh token,
/// BEFORE any follow-up enrichment/profile/validation step can fail.
pub type RotatedCallback<'a> =
    Box<dyn FnMut(RotatedTokenNotice) -> Result<(), RefreshError> + Send + 'a>;

#[derive(Clone)]
pub struct RotatedTokenNotice {
    pub refresh_token: SecretString,
    pub needs_login: bool,
    pub unverified: bool,
}

impl fmt::Debug for RotatedTokenNotice {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("RotatedTokenNotice")
            .field("refresh_token", &REDACTED)
            .field("needs_login", &self.needs_login)
            .field("unverified", &self.unverified)
            .finish()
    }
}
