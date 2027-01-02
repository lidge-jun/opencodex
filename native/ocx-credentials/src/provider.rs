pub const CHATGPT_CREDENTIAL_ISSUER: &str = "https://auth.openai.com";
const ANTHROPIC_ISSUER: &str = "https://api.anthropic.com";
const XAI_ISSUER: &str = "https://auth.x.ai";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderClass {
    NeverReplay,
    Durable,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OmittedRefreshBehavior {
    Reusable,
    Rejected,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RateLimitedBehavior {
    Refused,
    Uncertain,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProviderPolicy {
    pub class: ProviderClass,
    pub issuer: String,
    pub omitted_refresh: OmittedRefreshBehavior,
    pub rate_limited: RateLimitedBehavior,
    pub refused_statuses: &'static [u16],
    pub terminal_codes: &'static [&'static str],
}

impl ProviderPolicy {
    pub fn is_terminal_code(&self, code: &str) -> bool {
        is_terminal_oauth_code(code) || self.terminal_codes.contains(&code)
    }

    pub fn is_refused_status(&self, status: u16) -> bool {
        self.refused_statuses.contains(&status)
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TransportError {
    ProvenNotSent {
        message: String,
    },
    RateLimited {
        retry_after_ms: Option<u64>,
    },
    TerminalOAuth {
        status: u16,
        oauth_error: Option<String>,
        message: String,
    },
    RefusedRequest {
        status: u16,
        oauth_error: Option<String>,
        message: String,
    },
    Uncertain {
        status: Option<u16>,
        message: String,
    },
}

const TERMINAL_OAUTH_CODES: &[&str] = &[
    "invalid_grant",
    "refresh_token_reused",
    "refresh_token_invalidated",
    "refresh_token_expired",
    "refresh_token_revoked",
    "revoked",
    "revoked_token",
    "expired_token",
    "access_denied",
];

const REQUEST_OAUTH_CODES: &[&str] = &[
    "invalid_request",
    "invalid_client",
    "unauthorized_client",
    "unsupported_grant_type",
    "invalid_scope",
];

pub fn is_terminal_oauth_code(code: &str) -> bool {
    TERMINAL_OAUTH_CODES.contains(&code)
}

pub fn is_request_oauth_code(code: &str) -> bool {
    REQUEST_OAUTH_CODES.contains(&code)
}

fn rotating(issuer: &str) -> ProviderPolicy {
    ProviderPolicy {
        class: ProviderClass::NeverReplay,
        issuer: issuer.to_owned(),
        omitted_refresh: OmittedRefreshBehavior::Reusable,
        rate_limited: RateLimitedBehavior::Refused,
        refused_statuses: &[],
        terminal_codes: &[],
    }
}

fn durable(id: &str) -> ProviderPolicy {
    ProviderPolicy {
        class: ProviderClass::Durable,
        issuer: format!("provider:{id}"),
        omitted_refresh: OmittedRefreshBehavior::Reusable,
        rate_limited: RateLimitedBehavior::Refused,
        refused_statuses: &[],
        terminal_codes: &[],
    }
}

pub fn provider_policy(provider: &str) -> ProviderPolicy {
    match provider {
        "anthropic" | "anthropic2" => rotating(ANTHROPIC_ISSUER),
        "chatgpt" => rotating(CHATGPT_CREDENTIAL_ISSUER),
        "nous" => ProviderPolicy {
            class: ProviderClass::NeverReplay,
            issuer: "https://portal.nousresearch.com".to_owned(),
            omitted_refresh: OmittedRefreshBehavior::Rejected,
            rate_limited: RateLimitedBehavior::Uncertain,
            refused_statuses: &[],
            terminal_codes: &[],
        },
        "xai" | "grok-legacy-oauth" => rotating(XAI_ISSUER),
        "kiro" => ProviderPolicy {
            class: ProviderClass::NeverReplay,
            issuer: "https://auth.desktop.kiro.dev".to_owned(),
            omitted_refresh: OmittedRefreshBehavior::Reusable,
            rate_limited: RateLimitedBehavior::Refused,
            refused_statuses: &[400],
            terminal_codes: &["bad_credentials"],
        },
        "kimi" => rotating("https://auth.kimi.com"),
        "cursor" => rotating("https://api2.cursor.sh"),
        "google-antigravity" => rotating("https://oauth2.googleapis.com"),
        "github-copilot" => rotating("https://github.com"),
        "m365-copilot" => rotating("https://login.microsoftonline.com"),
        "workbuddy-ai" => rotating("https://www.workbuddy.ai"),
        "command-code" | "devin" | "dsh-account" | "meta-muse" | "orcarouter-oauth" | "zed" => {
            durable(provider)
        }
        other => rotating(&format!("provider:{other}")),
    }
}
